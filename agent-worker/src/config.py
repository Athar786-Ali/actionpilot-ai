"""
ActionPilot AI — Agent Worker Configuration
~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
Loads and validates all environment variables using Pydantic Settings.
Supports up to 5 Gemini API keys for multi-key failover rotation.
"""

from __future__ import annotations

import logging
import os
from pathlib import Path
from urllib.parse import parse_qsl, urlencode, urlparse, urlunparse

from dotenv import load_dotenv
from pydantic import Field, field_validator
from pydantic_settings import BaseSettings

# ── Load .env from project root ──────────────────────────────────
_env_path = Path(__file__).resolve().parent.parent / ".env"
load_dotenv(dotenv_path=_env_path)

# ── Load Render Secret Files (/etc/secrets/<KEY>) if env var unset ──
_render_secrets_dir = Path("/etc/secrets")
for _secret_name in ("GEMINI_API_KEY", "REDIS_URL", "BROWSER_WS_ENDPOINT"):
    if not os.environ.get(_secret_name, "").strip():
        _secret_file = _render_secrets_dir / _secret_name
        if _secret_file.is_file():
            _val = _secret_file.read_text(encoding="utf-8").strip()
            if _val.startswith(f"{_secret_name}="):
                _val = _val.split("=", 1)[1].strip()
            if _val:
                os.environ[_secret_name] = _val


def mask_secret_url(url: str) -> str:
    """Redact passwords and query tokens from URLs (or bare tokens) before logging."""
    if not url:
        return ""
    if "://" not in url:
        return "***"
    try:
        parsed = urlparse(url)
        netloc = parsed.netloc
        if parsed.password:
            user = parsed.username or ""
            host = parsed.hostname or ""
            port = f":{parsed.port}" if parsed.port else ""
            netloc = f"{user}:***@{host}{port}"
        query = parsed.query
        if query:
            params = [
                (k, "***" if k.lower() in ("token", "api_key", "apikey", "key", "password") else v)
                for k, v in parse_qsl(query, keep_blank_values=True)
            ]
            query = urlencode(params)
        return urlunparse((parsed.scheme, netloc, parsed.path, parsed.params, query, parsed.fragment))
    except Exception:
        return "***"


class Settings(BaseSettings):
    """Validated configuration for the Agent Worker."""

    # ── Redis (prefer single REDIS_URL; host/port kept for local dev) ──
    redis_url_override: str = Field(default="", alias="REDIS_URL")
    redis_host: str = Field(default="localhost", alias="REDIS_HOST")
    redis_port: int = Field(default=6379, alias="REDIS_PORT")
    redis_password: str = Field(default="", alias="REDIS_PASSWORD")

    # ── Gemini API Keys (GEMINI_API_KEY or up to 5 keys for rotation) ──
    gemini_api_key: str = Field(default="", alias="GEMINI_API_KEY")
    gemini_api_key_1: str = Field(default="", alias="GEMINI_API_KEY_1")
    gemini_api_key_2: str = Field(default="", alias="GEMINI_API_KEY_2")
    gemini_api_key_3: str = Field(default="", alias="GEMINI_API_KEY_3")
    gemini_api_key_4: str = Field(default="", alias="GEMINI_API_KEY_4")
    gemini_api_key_5: str = Field(default="", alias="GEMINI_API_KEY_5")

    # ── Webhook (Node.js API Backend) ────────────────────────────
    webhook_url: str = Field(
        default="http://localhost:3001/api/webhooks/logs",
        alias="WEBHOOK_URL",
    )
    webhook_secret: str = Field(
        default="your-webhook-secret-key",
        alias="WEBHOOK_SECRET",
    )

    # ── BullMQ ───────────────────────────────────────────────────
    bullmq_queue_name: str = Field(
        default="actionpilot_jobs",
        alias="BULLMQ_QUEUE_NAME",
    )

    # ── HITL ─────────────────────────────────────────────────────
    redis_hitl_channel_prefix: str = Field(
        default="actionpilot:hitl:",
        alias="REDIS_HITL_CHANNEL_PREFIX",
    )
    hitl_timeout_seconds: int = Field(default=300, alias="HITL_TIMEOUT_SECONDS")

    # ── Browser ──────────────────────────────────────────────────
    browser_ws_endpoint: str = Field(default="", alias="BROWSER_WS_ENDPOINT")
    browser_headless: bool = Field(default=True, alias="BROWSER_HEADLESS")

    @property
    def gemini_api_keys(self) -> list[str]:
        """Return a deduplicated list of all non-empty Gemini API keys."""
        all_keys = [
            self.gemini_api_key_1,
            self.gemini_api_key_2,
            self.gemini_api_key_3,
            self.gemini_api_key_4,
            self.gemini_api_key_5,
            self.gemini_api_key,
        ]
        seen: set[str] = set()
        result: list[str] = []
        for raw_key in all_keys:
            key = raw_key.strip()
            if key and not key.startswith("your-") and key not in seen:
                seen.add(key)
                result.append(key)
        return result

    @field_validator(
        "gemini_api_key",
        "gemini_api_key_1",
        "gemini_api_key_2",
        "gemini_api_key_3",
        "gemini_api_key_4",
        "gemini_api_key_5",
        "redis_url_override",
        "browser_ws_endpoint",
        mode="before",
    )
    @classmethod
    def _normalize_empty_strings(cls, v: str | None) -> str:
        """Normalize None/whitespace-only optional env vars to empty string."""
        return (v or "").strip()

    @field_validator("browser_ws_endpoint", mode="after")
    @classmethod
    def _normalize_browser_ws_endpoint(cls, v: str) -> str:
        """Accept either a full ws(s)/http(s) CDP URL or a bare Browserless token."""
        if not v:
            return ""
        if v.startswith(("ws://", "wss://", "http://", "https://")):
            return v
        return f"wss://production-sfo.browserless.io?token={v}"

    @property
    def redis_url(self) -> str:
        """Return REDIS_URL if provided, otherwise build from host/port/password."""
        if self.redis_url_override:
            return self.redis_url_override
        auth = f":{self.redis_password}@" if self.redis_password else ""
        return f"redis://{auth}{self.redis_host}:{self.redis_port}/0"

    model_config = {
        "env_file": ".env",
        "populate_by_name": True,
        "extra": "ignore",
    }


# ── Singleton ────────────────────────────────────────────────────
settings = Settings()  # type: ignore[call-arg]

# ── Validate at least one key is present ─────────────────────────
if not settings.gemini_api_keys:
    raise ValueError(
        "At least GEMINI_API_KEY or GEMINI_API_KEY_1 must be set to a valid API key. "
        "Get one at https://aistudio.google.com/apikey"
    )

if not settings.redis_url.startswith(("redis://", "rediss://")):
    raise ValueError("REDIS_URL must start with redis:// or rediss://")

# ── Logging Setup ────────────────────────────────────────────────
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s │ %(name)-24s │ %(levelname)-7s │ %(message)s",
    datefmt="%Y-%m-%d %H:%M:%S",
)

logger = logging.getLogger("actionpilot.worker")
logger.info("✅ Configuration loaded successfully")
logger.info("   Redis: %s", mask_secret_url(settings.redis_url))
logger.info("   Webhook: %s", settings.webhook_url)
logger.info("   Queue: %s", settings.bullmq_queue_name)
if settings.browser_ws_endpoint:
    logger.info("   Browser: remote CDP (%s)", mask_secret_url(settings.browser_ws_endpoint))
else:
    logger.info("   Browser: local Chromium (headless=%s)", settings.browser_headless)
logger.info("   Gemini API keys loaded: %d", len(settings.gemini_api_keys))

if settings.browser_ws_endpoint and ("localhost" in settings.webhook_url or "127.0.0.1" in settings.webhook_url):
    logger.warning(
        "⚠️ WEBHOOK_URL points to localhost (%s) while BROWSER_WS_ENDPOINT is set. "
        "Set WEBHOOK_URL to your deployed API gateway URL in production.",
        settings.webhook_url,
    )
