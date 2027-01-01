"""
ActionPilot AI — Agent Runner
~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
Initializes and executes the browser-use Agent with Google Gemini 2.0 Flash
and a **multi-key failover rotation** system to handle rate limits seamlessly.

Architecture:
  1. GeminiKeyPool loads up to 5 Gemini API keys and creates a ChatGoogle
     instance for each.  When a 429 / rate-limit error is raised (after
     ChatGoogle's own internal retries are exhausted), the pool catches it,
     logs a warning, rotates to the next key, and transparently retries.
  2. A custom `Tools` controller exposes an `ask_human_for_otp` HITL tool.
  3. A `register_new_step_callback` hook streams every action to the
     Node.js API via webhook.

Compatible with browser-use >= 0.13.x
"""

from __future__ import annotations

import asyncio
import base64
import gc
import logging
import os
import threading
import time
import traceback
from typing import Any, TypeVar, overload

import redis

from browser_use.agent.service import Agent
from browser_use.agent.views import AgentOutput
from browser_use.browser.profile import BrowserProfile
from browser_use.browser.session import BrowserSession
from browser_use.browser.views import BrowserStateSummary
from browser_use.llm.exceptions import ModelProviderError, ModelRateLimitError
from browser_use.llm.google.chat import ChatGoogle
from browser_use.llm.messages import BaseMessage
from browser_use.tools.service import Tools
from browser_use.llm.views import ChatInvokeCompletion

from .config import mask_secret_url, settings
from .hitl_handler import HITLTimeoutError, wait_for_human_input
from .webhook_client import WebhookClient

logger = logging.getLogger("actionpilot.agent")

T = TypeVar("T")

CANCEL_SENTINEL = "__ACTIONPILOT_CANCEL__"


class JobCancelledError(Exception):
    """Raised when a user cancels/stops a running job."""

    pass


# ═══════════════════════════════════════════════════════════════════
# GEMINI MULTI-KEY FAILOVER POOL
# ═══════════════════════════════════════════════════════════════════

DEFAULT_GEMINI_MODELS: tuple[str, ...] = (
    "gemini-3.5-flash-lite",
    "gemini-3.5-flash",
    "gemini-flash-lite-latest",
    "gemini-flash-latest",
    "gemini-3.6-flash",
)


def _resolve_model_list(primary_model: str | None = None) -> list[str]:
    """Build a deduplicated Gemini model fallback chain."""
    env_model = os.environ.get("GEMINI_MODEL", "").strip()
    candidates = [
        *([] if not env_model else [env_model]),
        *([] if not primary_model else [primary_model]),
        *DEFAULT_GEMINI_MODELS,
    ]
    seen: set[str] = set()
    models: list[str] = []
    for m in candidates:
        if m and m not in seen:
            seen.add(m)
            models.append(m)
    return models


class GeminiKeyPool:
    """
    A pool of (model, API key) pairs that automatically fails over on
    rate-limit (429), high-demand (503), timeout, server (5xx), or
    unavailable-model (404) errors.

    Implements the browser-use ``BaseChatModel`` protocol so it can be
    passed directly to ``Agent(llm=...)``.
    """

    def __init__(
        self,
        api_keys: list[str],
        model: str | None = None,
        models: list[str] | None = None,
        temperature: float = 0.1,
        max_output_tokens: int = 8192,
        per_call_timeout: float = 25.0,
    ) -> None:
        if not api_keys:
            raise ValueError("GeminiKeyPool requires at least one API key")

        self._models = models or _resolve_model_list(model)
        self.model: str = self._models[0]
        self._keys = api_keys
        self._current_idx = 0
        self._temperature = temperature
        self._max_output_tokens = max_output_tokens
        self._per_call_timeout = per_call_timeout

        # Build (model, key_label, ChatGoogle) ordered so each model is tried
        # before moving to the next fallback model (fast failover: max_retries=1).
        self._clients: list[tuple[str, int, ChatGoogle]] = [
            (
                m,
                key_idx + 1,
                ChatGoogle(
                    model=m,
                    api_key=key,
                    temperature=temperature,
                    max_output_tokens=max_output_tokens,
                    max_retries=1,
                    retry_base_delay=0.5,
                    retry_max_delay=2.0,
                ),
            )
            for m in self._models
            for key_idx, key in enumerate(api_keys)
        ]

        logger.info(
            "🔑 GeminiKeyPool initialised with %d key(s) × %d model(s): %s",
            len(api_keys),
            len(self._models),
            ", ".join(self._models),
        )

    # ── BaseChatModel protocol attributes ────────────────────────
    @property
    def provider(self) -> str:
        return "google"

    @property
    def name(self) -> str:
        active_model = self._clients[self._current_idx][0]
        return f"gemini-pool-{active_model}"

    @property
    def model_name(self) -> str:
        return self._clients[self._current_idx][0]

    # ── Failover helpers ─────────────────────────────────────────
    def _rotate(self) -> None:
        """Advance to the next (model, key) pair in the pool."""
        prev_model, prev_key, _ = self._clients[self._current_idx]
        self._current_idx = (self._current_idx + 1) % len(self._clients)
        next_model, next_key, _ = self._clients[self._current_idx]
        self.model = next_model
        logger.warning(
            "🔄 Switching Gemini client: %s (Key %d) → %s (Key %d)",
            prev_model,
            prev_key,
            next_model,
            next_key,
        )

    @staticmethod
    def _is_retryable(err: Exception) -> bool:
        """Check whether an error should trigger key/model failover."""
        if isinstance(err, (ModelRateLimitError, asyncio.TimeoutError, TimeoutError)):
            return True
        if isinstance(err, ModelProviderError) and err.status_code in (
            404,
            429,
            500,
            502,
            503,
            504,
        ):
            return True
        err_str = str(err).lower()
        return any(
            kw in err_str
            for kw in (
                "429",
                "503",
                "500",
                "502",
                "504",
                "404",
                "resource exhausted",
                "rate limit",
                "quota",
                "unavailable",
                "high demand",
                "overloaded",
                "deadline exceeded",
                "timed out",
                "timeout",
                "not found",
                "internal",
            )
        )

    # ── Core ainvoke with multi-model + multi-key failover ───────
    @overload
    async def ainvoke(
        self,
        messages: list[BaseMessage],
        output_format: None = None,
        **kwargs: Any,
    ) -> ChatInvokeCompletion[str]: ...

    @overload
    async def ainvoke(
        self,
        messages: list[BaseMessage],
        output_format: type[T] = ...,
        **kwargs: Any,
    ) -> ChatInvokeCompletion[T]: ...

    async def ainvoke(
        self,
        messages: list[BaseMessage],
        output_format: type[T] | None = None,
        **kwargs: Any,
    ) -> ChatInvokeCompletion[T] | ChatInvokeCompletion[str]:
        """
        Call Gemini with automatic failover across models and API keys.
        Each attempt is capped by ``per_call_timeout`` so a stalled or
        overloaded model never hangs the whole step.
        """
        last_error: Exception | None = None
        attempts = len(self._clients)

        for attempt in range(attempts):
            active_model, key_num, client = self._clients[self._current_idx]
            try:
                return await asyncio.wait_for(
                    client.ainvoke(messages, output_format, **kwargs),
                    timeout=self._per_call_timeout,
                )

            except Exception as err:
                if self._is_retryable(err) and attempt < attempts - 1:
                    last_error = err
                    logger.warning(
                        "⚠️ Gemini %s (Key %d) failed (%s: %s) — failing over",
                        active_model,
                        key_num,
                        type(err).__name__,
                        str(err)[:160],
                    )
                    self._rotate()
                    await asyncio.sleep(0.3)
                    continue
                raise

        raise last_error or RuntimeError("GeminiKeyPool: all models/keys exhausted")


# ═══════════════════════════════════════════════════════════════════
# AGENT RUNNER
# ═══════════════════════════════════════════════════════════════════

async def run_agent(job_id: str, prompt: str) -> dict[str, Any]:
    """
    Execute a browser-use agent session for the given job.

    Parameters:
        job_id: UUID of the job being processed.
        prompt: Natural language task description from the user.

    Returns:
        A dict with the agent's result data including extracted content
        and action history.

    Raises:
        Exception: Any unhandled error during agent execution.
    """
    webhook = WebhookClient()
    controller = Tools()

    # ── Register the HITL tool on the controller ─────────────────
    @controller.action(
        description=(
            "Use this tool when you encounter an OTP input field, CAPTCHA, "
            "two-factor authentication prompt, or any verification screen "
            "that requires a code from the human user. This will pause "
            "execution and wait for the human to provide the code. "
            "Returns the OTP/code as a string that you should type into "
            "the appropriate field."
        ),
    )
    async def ask_human_for_otp(
        reason: str = "OTP or verification code required",
    ) -> str:
        """Pause the agent and wait for human-provided OTP via Redis Pub/Sub."""
        logger.info("🛑 HITL tool invoked for job %s: %s", job_id, reason)

        # 1. Notify the API that we need human input
        webhook.send_status_paused_for_hitl(job_id, reason)

        # 2. Wait for the OTP on Redis Pub/Sub (blocking call offloaded to thread)
        try:
            loop = asyncio.get_running_loop()
            otp = await loop.run_in_executor(
                None,  # default ThreadPoolExecutor
                wait_for_human_input,
                job_id,
            )
            if otp == CANCEL_SENTINEL:
                logger.info("🛑 HITL: Job %s cancelled while waiting for OTP", job_id)
                raise JobCancelledError(f"Job {job_id} cancelled by user")
            logger.info("✅ HITL: Received OTP for job %s, resuming agent", job_id)

            # 3. Notify the API that we're resuming
            webhook.send_agent_action(
                job_id=job_id,
                action_type="HITL_RESUMED",
                description=f"Agent resumed after receiving human input for: {reason}",
            )

            return otp

        except HITLTimeoutError:
            logger.error("⏰ HITL: Timeout waiting for human input on job %s", job_id)
            webhook.send_status_failed(
                job_id,
                f"Human input timeout: No response within {settings.hitl_timeout_seconds}s",
            )
            raise

    # ── Telemetry: Redis connection for live screenshot streaming (supports redis:// & rediss://) ──
    telemetry_channel = f"agent-telemetry:{job_id}"
    telemetry_redis = redis.Redis.from_url(settings.redis_url)
    last_frame_time: float = -10.0  # ensure very first frame is never throttled

    # ── Step callback for real-time webhook logging ──────────────
    def _on_step(
        browser_state: BrowserStateSummary,
        agent_output: AgentOutput,
        step_number: int,
    ) -> None:
        """Called by browser-use after every agent step with action details."""
        nonlocal last_frame_time

        try:
            # Log each action from the agent's output
            if agent_output.action:
                for action_model in agent_output.action:
                    action_dict = action_model.model_dump(exclude_none=True)

                    # Determine action type from the action dict keys
                    action_type = "AGENT_ACTION"
                    description = str(action_dict)

                    if isinstance(action_dict, dict):
                        action_keys = [
                            k
                            for k in action_dict.keys()
                            if k not in ("interacted_element",)
                            and action_dict[k] is not None
                        ]
                        if action_keys:
                            action_type = action_keys[0].upper()
                            action_value = action_dict[action_keys[0]]
                            description = str(action_value)

                    webhook.send_agent_action(
                        job_id=job_id,
                        action_type=action_type,
                        description=(
                            f"[Step {step_number}] {description[:500]}"
                        ),
                    )

            # Also log the agent's thinking/goal if present
            if agent_output.next_goal:
                webhook.send_agent_action(
                    job_id=job_id,
                    action_type="AGENT_GOAL",
                    description=(
                        f"[Step {step_number}] Goal: {agent_output.next_goal[:300]}"
                    ),
                )

        except Exception as log_err:
            # Never let logging failures crash the agent
            logger.warning("⚠️ Failed to log step via webhook: %s", log_err)

        # ── Telemetry: Capture screenshot & publish to Redis ─────
        try:
            now = time.monotonic()
            if now - last_frame_time < 1.0:
                return  # Throttle: skip if <1s since last frame

            # browser_state.screenshot is the base64-encoded page screenshot
            # that browser-use already captures each step for the LLM
            screenshot_b64 = getattr(browser_state, "screenshot", None)
            if screenshot_b64:
                telemetry_redis.publish(telemetry_channel, screenshot_b64)
                last_frame_time = now
                logger.debug(
                    "📸 Telemetry: Published frame for job %s (step %d)",
                    job_id,
                    step_number,
                )
        except Exception as telem_err:
            # Never let telemetry failures crash the agent
            logger.warning("⚠️ Telemetry publish error: %s", telem_err)

    # ── Execute the Agent (guarantee full cleanup on exit/failure) ──
    browser_session: BrowserSession | None = None
    screenshot_task: asyncio.Task[None] | None = None
    agent_task: asyncio.Task[Any] | None = None
    agent_ref: Agent | None = None
    stop_stream = asyncio.Event()
    cancel_requested = threading.Event()
    cancel_stop_thread = threading.Event()
    loop = asyncio.get_running_loop()

    def _trigger_cancel() -> None:
        if agent_ref is not None:
            try:
                agent_ref.stop()
            except Exception:
                pass
        if agent_task is not None and not agent_task.done():
            agent_task.cancel()

    def _listen_for_cancel() -> None:
        """Dedicated Redis Pub/Sub listener for user-initiated stop requests."""
        cancel_channel = f"actionpilot:cancel:{job_id}"
        cancel_redis = None
        pubsub = None
        try:
            cancel_redis = redis.Redis.from_url(
                settings.redis_url,
                decode_responses=True,
                socket_timeout=2.0,
            )
            pubsub = cancel_redis.pubsub()
            pubsub.subscribe(cancel_channel)
            logger.info("🛑 Cancel listener subscribed to '%s'", cancel_channel)
            while not cancel_stop_thread.is_set():
                try:
                    msg = pubsub.get_message(ignore_subscribe_messages=True, timeout=1.0)
                except Exception:
                    continue
                if msg and msg.get("type") == "message":
                    logger.info("🛑 Cancel signal received for job %s!", job_id)
                    cancel_requested.set()
                    loop.call_soon_threadsafe(_trigger_cancel)
                    break
        except Exception as cancel_err:
            logger.debug("⚠️ Cancel listener error for %s: %s", job_id, cancel_err)
        finally:
            if pubsub is not None:
                try:
                    pubsub.unsubscribe(cancel_channel)
                    pubsub.close()
                except Exception:
                    pass
            if cancel_redis is not None:
                try:
                    cancel_redis.close()
                except Exception:
                    pass

    cancel_thread = threading.Thread(target=_listen_for_cancel, daemon=True)
    cancel_thread.start()

    async def _stream_screenshots() -> None:
        """Continuously publish remote browser frames so Live Feed works even while LLM retries."""
        nonlocal last_frame_time
        while not stop_stream.is_set():
            try:
                if (
                    browser_session is not None
                    and not getattr(browser_session, "_reconnecting", False)
                    and not getattr(browser_session, "_intentional_stop", False)
                    and getattr(browser_session, "_cdp_client_root", None) is not None
                    and getattr(browser_session, "agent_focus_target_id", None) is not None
                ):
                    raw_jpeg = await asyncio.wait_for(
                        browser_session.take_screenshot(format="jpeg", quality=55),
                        timeout=8.0,
                    )
                    if raw_jpeg:
                        data_uri = (
                            "data:image/jpeg;base64,"
                            + base64.b64encode(raw_jpeg).decode("ascii")
                        )
                        telemetry_redis.publish(telemetry_channel, data_uri)
                        last_frame_time = time.monotonic()
            except asyncio.CancelledError:
                break
            except Exception as stream_err:
                logger.debug("📸 Background screenshot skipped: %s", stream_err)

            try:
                await asyncio.wait_for(stop_stream.wait(), timeout=3.5)
            except asyncio.TimeoutError:
                continue

    try:
        # ── Initialize the LLM (Gemini Multi-Model + Multi-Key Pool) ──
        llm = GeminiKeyPool(
            api_keys=settings.gemini_api_keys,
            temperature=0.1,
            max_output_tokens=8192,
            per_call_timeout=25.0,
        )

        # ── Configure browser profile & session ──────────────────
        # Use remote Chromium over CDP (e.g. Browserless.io) when
        # BROWSER_WS_ENDPOINT is configured; otherwise launch locally.
        if settings.browser_ws_endpoint:
            logger.info(
                "🌐 Connecting to remote Chromium via CDP: %s",
                mask_secret_url(settings.browser_ws_endpoint),
            )
            browser_profile = BrowserProfile(
                cdp_url=settings.browser_ws_endpoint,
                is_local=False,
                headless=settings.browser_headless,
                keep_alive=False,
                enable_default_extensions=False,
            )
        else:
            logger.info(
                "🖥️  Launching local Chromium browser (headless=%s)",
                settings.browser_headless,
            )
            browser_profile = BrowserProfile(
                headless=settings.browser_headless,
                is_local=True,
                keep_alive=False,
            )

        browser_session = BrowserSession(
            browser_profile=browser_profile,
        )

        # ── Build the Agent (tuned for 512MB RAM containers) ─────
        agent = Agent(
            task=prompt,
            llm=llm,
            browser_session=browser_session,
            controller=controller,
            register_new_step_callback=_on_step,
            max_actions_per_step=5,
            use_vision=True,
            vision_detail_level="low",
            llm_screenshot_size=(1024, 640),
            max_history_items=6,
            max_clickable_elements_length=15000,
            generate_gif=False,
            llm_timeout=120,
        )
        agent_ref = agent

        if cancel_requested.is_set():
            raise JobCancelledError(f"Job {job_id} cancelled before start")

        logger.info("▶️  Starting agent for job %s with prompt: %s", job_id, prompt[:100])
        webhook.send_agent_action(
            job_id=job_id,
            action_type="AGENT_INITIALIZED",
            description=f"Agent initialized with prompt: {prompt[:200]}",
        )

        max_steps = max(1, int(os.environ.get("AGENT_MAX_STEPS", "15")))
        job_timeout = max(30, int(os.environ.get("AGENT_JOB_TIMEOUT_SECONDS", "180")))
        screenshot_task = asyncio.create_task(_stream_screenshots())
        agent_task = asyncio.create_task(agent.run(max_steps=max_steps))
        try:
            result = await asyncio.wait_for(agent_task, timeout=job_timeout)
        except asyncio.CancelledError:
            if cancel_requested.is_set():
                raise JobCancelledError(f"Job {job_id} cancelled by user")
            raise
        except asyncio.TimeoutError:
            if cancel_requested.is_set():
                raise JobCancelledError(f"Job {job_id} cancelled by user")
            raise TimeoutError(
                f"Agent exceeded maximum runtime of {job_timeout}s (max_steps={max_steps})"
            )

        if cancel_requested.is_set():
            raise JobCancelledError(f"Job {job_id} cancelled by user")

        # ── Extract result data from AgentHistoryList ────────────
        result_data: dict[str, Any] = {
            "final_result": result.final_result(),
            "is_done": result.is_done(),
            "total_actions": result.number_of_steps(),
        }

        if result.errors():
            result_data["errors"] = [str(e) for e in result.errors()]

        if result.is_successful() is not None:
            result_data["is_successful"] = result.is_successful()

        if result.extracted_content():
            result_data["extracted_content"] = result.extracted_content()

        logger.info(
            "✅ Agent completed job %s successfully. Result: %s",
            job_id,
            str(result_data)[:200],
        )

        return result_data

    except JobCancelledError:
        logger.info("🛑 Job %s stopped by user request", job_id)
        raise

    except Exception as agent_err:
        if cancel_requested.is_set():
            logger.info("🛑 Job %s stopped by user request", job_id)
            raise JobCancelledError(f"Job {job_id} cancelled by user") from agent_err
        logger.error(
            "❌ Agent execution failed for job %s: %s\n%s",
            job_id,
            agent_err,
            traceback.format_exc(),
        )
        raise

    finally:
        # Stop cancel listener thread and background telemetry streamer
        cancel_stop_thread.set()
        stop_stream.set()
        if screenshot_task is not None:
            screenshot_task.cancel()
            try:
                await screenshot_task
            except (asyncio.CancelledError, Exception):
                pass
        # Strictly disconnect/close browser session so remote Browserless
        # sessions never leak or consume free-tier quota.
        if browser_session is not None:
            try:
                await browser_session.kill()
                logger.info("🧹 Browser session closed for job %s", job_id)
            except Exception as close_err:
                logger.warning("⚠️ Error closing browser session: %s", close_err)
            # Safety net if the event bus was already stopped before kill()
            if getattr(browser_session, "_cdp_client_root", None) is not None:
                try:
                    await browser_session.reset()
                    logger.info("🧹 CDP client reset completed for job %s", job_id)
                except Exception as reset_err:
                    logger.warning("⚠️ Error resetting CDP client: %s", reset_err)
        try:
            telemetry_redis.close()
        except Exception:
            pass
        gc.collect()
