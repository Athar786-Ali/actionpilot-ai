# ═══════════════════════════════════════════════════════════════
# ActionPilot AI — Lightweight Production Dockerfile (Agent Worker)
# ═══════════════════════════════════════════════════════════════
# Designed for Railway Free Plan (512MB RAM) using Browserless.io
# for remote Chromium over CDP (BROWSER_WS_ENDPOINT).
# Do NOT install Chromium binaries in this image.

FROM python:3.11-slim

WORKDIR /app

# Install CA certificates for TLS connections (rediss:// and wss://)
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# Prevent Playwright/pip/telemetry overhead inside the slim worker image
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    MALLOC_ARENA_MAX=2 \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
    BROWSER_USE_DISABLE_EXTENSIONS=1 \
    ANONYMIZED_TELEMETRY=false \
    BROWSER_HEADLESS=true

# Install Python dependencies (cache-friendly layer)
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

# Copy application source
COPY src ./src/

# The worker is a long-running BullMQ consumer process
CMD ["python", "-m", "src.main"]
