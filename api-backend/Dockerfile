# ═══════════════════════════════════════════════════════════════
# ActionPilot AI — Node.js API Gateway Dockerfile
# ═══════════════════════════════════════════════════════════════
# Multi-stage build: compile TypeScript → slim production image

# ── Stage 1: Build ──────────────────────────────────────────────
FROM node:18-alpine AS builder

WORKDIR /app

# Copy package files first (cache-friendly layer)
COPY package.json package-lock.json* ./
COPY prisma ./prisma/

# Install ALL dependencies (including devDependencies for tsc)
RUN npm ci

# Generate Prisma client
RUN npx prisma generate

# Copy source code
COPY tsconfig.json ./
COPY src ./src/

# Compile TypeScript → dist/
RUN npm run build

# ── Stage 2: Production ────────────────────────────────────────
FROM node:18-alpine AS production

WORKDIR /app

# Add curl for health checks
RUN apk add --no-cache curl

# Copy package files and install production-only deps
COPY package.json package-lock.json* ./
COPY prisma ./prisma/
RUN npm ci --omit=dev

# Generate Prisma client in production image
RUN npx prisma generate

# Copy compiled JS from builder
COPY --from=builder /app/dist ./dist/

# Default environment (overridden by docker-compose / Azure)
ENV NODE_ENV=production
ENV PORT=3001

EXPOSE 3001

# Health check: hit /health every 30s
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD curl -f http://localhost:3001/health || exit 1

# Start the compiled server
CMD ["node", "dist/index.js"]
