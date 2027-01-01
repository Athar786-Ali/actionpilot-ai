"""
ActionPilot AI — Agent Worker Entry Point
~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
Initializes a BullMQ Worker that listens to the `actionpilot:jobs` Redis
queue. When a job arrives, it extracts jobId and prompt, runs the
browser-use agent, and reports status back to the Node.js API via webhooks.

Usage:
    python -m src.main
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import signal
import sys
import threading
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

from bullmq import Worker

from .agent_runner import JobCancelledError, run_agent
from .config import mask_secret_url, settings
from .webhook_client import WebhookClient

logger = logging.getLogger("actionpilot.main")

# ── Global shutdown flag ─────────────────────────────────────────
_shutdown_event = asyncio.Event()


class _HealthHandler(BaseHTTPRequestHandler):
    """Minimal healthcheck server for free Web Service hosts (Render/Koyeb)."""

    def do_GET(self) -> None:  # noqa: N802
        if self.path in ("/", "/health"):
            body = json.dumps(
                {"status": "ok", "service": "actionpilot-agent-worker"}
            ).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        else:
            self.send_response(404)
            self.end_headers()

    def log_message(self, format: str, *args: Any) -> None:
        # Silence noisy healthcheck probe logs
        return


def _start_health_server_if_needed() -> ThreadingHTTPServer | None:
    """Start HTTP healthcheck server only when PORT is set (e.g. Render/Koyeb)."""
    raw_port = os.environ.get("PORT", "").strip()
    if not raw_port:
        return None
    try:
        port = int(raw_port)
    except ValueError:
        logger.warning("⚠️ Ignoring invalid PORT value: %s", raw_port)
        return None

    server = ThreadingHTTPServer(("0.0.0.0", port), _HealthHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    logger.info("🩺 Healthcheck server listening on http://0.0.0.0:%d/health", port)
    return server


async def process_job(job: Any, token: str | None = None) -> Any:
    """
    BullMQ job processor. Called for each job consumed from the queue.

    The job.data payload matches the BullMQJobData interface from the
    Node.js API:
        { "jobId": "uuid", "prompt": "natural language task" }
    """
    webhook = WebhookClient()

    # ── Extract job data ─────────────────────────────────────────
    job_data: dict[str, Any] = job.data if isinstance(job.data, dict) else {}
    job_id: str = job_data.get("jobId", "")
    prompt: str = job_data.get("prompt", "")

    if not job_id or not prompt:
        logger.error(
            "❌ Invalid job data received: %s. Expected {jobId, prompt}.",
            job_data,
        )
        raise ValueError(f"Invalid job payload: missing jobId or prompt in {job_data}")

    logger.info(
        "━" * 60 + "\n"
        "📥 Job received: %s\n"
        "   Prompt: %s\n"
        "━" * 60,
        job_id,
        prompt[:120],
    )

    # ── Mark job as RUNNING ──────────────────────────────────────
    webhook.send_status_running(job_id)

    try:
        # ── Run the browser-use agent ────────────────────────────
        result_data = await run_agent(job_id=job_id, prompt=prompt)

        # ── Mark job as COMPLETED ────────────────────────────────
        webhook.send_status_completed(job_id, result_data=result_data)

        logger.info("✅ Job %s completed successfully", job_id)
        return result_data

    except JobCancelledError:
        # API gateway already marked this job as cancelled (FAILED);
        # do NOT re-raise so BullMQ will NOT retry a user-stopped job.
        logger.info("🛑 Job %s cancelled cleanly by user (no retry)", job_id)
        return {"cancelled": True}

    except Exception as err:
        # ── Mark job as FAILED ───────────────────────────────────
        error_message = f"{type(err).__name__}: {err}"
        logger.error(
            "❌ Job %s failed: %s\n%s",
            job_id,
            error_message,
            traceback.format_exc(),
        )
        webhook.send_status_failed(job_id, error_message)

        # Re-raise so BullMQ marks the job as failed and can retry
        raise


async def start_worker() -> None:
    """
    Initialize and start the BullMQ Worker.

    The worker connects to Redis and continuously polls the
    `actionpilot:jobs` queue for new jobs to process.
    """
    browser_mode = "Remote CDP" if settings.browser_ws_endpoint else "Local Chromium"
    logger.info(
        "\n"
        "  ╔══════════════════════════════════════════════╗\n"
        "  ║   🤖 ActionPilot AI — Agent Worker           ║\n"
        "  ║   📡 Queue: %-30s  ║\n"
        "  ║   🔗 Redis: %-30s  ║\n"
        "  ║   🌐 Browser: %-28s  ║\n"
        "  ╚══════════════════════════════════════════════╝\n",
        settings.bullmq_queue_name,
        mask_secret_url(settings.redis_url)[:30],
        browser_mode,
    )

    # ── Create the BullMQ Worker using REDIS_URL (supports redis:// & rediss://) ──
    worker = Worker(
        name=settings.bullmq_queue_name,
        processor=process_job,
        opts={
            "connection": settings.redis_url,
            "concurrency": 1,  # Process one browser session at a time
            "autorun": True,
        },
    )

    # Optional HTTP health server for free Web Service platforms (Render/Koyeb)
    health_server = _start_health_server_if_needed()

    logger.info("🟢 Worker started, waiting for jobs...")

    # ── Wait for shutdown signal ─────────────────────────────────
    await _shutdown_event.wait()

    # ── Graceful shutdown ────────────────────────────────────────
    logger.info("📴 Shutting down worker...")
    await worker.close()
    if health_server is not None:
        health_server.shutdown()
        health_server.server_close()
    logger.info("✅ Worker shut down cleanly")


def _handle_signal(sig: signal.Signals) -> None:
    """Handle OS signals for graceful shutdown."""
    logger.info("📴 Received signal %s, initiating shutdown...", sig.name)
    _shutdown_event.set()


def main() -> None:
    """Entry point for the agent worker process."""
    # ── Register signal handlers ─────────────────────────────────
    loop = asyncio.new_event_loop()
    asyncio.set_event_loop(loop)

    for sig in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(sig, _handle_signal, sig)

    try:
        loop.run_until_complete(start_worker())
    except KeyboardInterrupt:
        logger.info("📴 Worker interrupted by keyboard")
    finally:
        loop.close()
        logger.info("👋 Agent worker process exited")
        sys.exit(0)


if __name__ == "__main__":
    main()
