# ═══════════════════════════════════════════════════════════════
# ActionPilot AI — Python Agent Worker Dockerfile
# ═══════════════════════════════════════════════════════════════
# Uses Microsoft's official Playwright image with Chromium
# pre-installed — no need to run `playwright install` separately.

FROM mcr.microsoft.com/playwright/python:v1.52.0-noble

WORKDIR /app

# Copy requirements first (cache-friendly layer)
COPY requirements.txt ./

# Install Python dependencies
RUN pip install --no-cache-dir -r requirements.txt

# Copy application source
COPY src ./src/

# Default environment (overridden by docker-compose / Azure)
ENV BROWSER_HEADLESS=true
ENV PYTHONDONTWRITEBYTECODE=1
ENV PYTHONUNBUFFERED=1

# The worker is a long-running BullMQ consumer process
CMD ["python", "-m", "src.main"]
