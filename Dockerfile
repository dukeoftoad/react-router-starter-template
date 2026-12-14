# syntax=docker/dockerfile:1
# ============================================================
# Nebula — self-hosted image (recommended for 4K streaming)
# Uses Next.js standalone output for a minimal runtime.
# ============================================================
FROM node:24-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci

FROM node:24-alpine AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
# Build-time env (demo/tmdb behavior is resolved at RUNTIME, so no secrets needed here)
ENV NEXT_TELEMETRY_DISABLED=1
ENV DOCKER_BUILD=1
RUN npm run build

FROM node:24-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=3000
ENV HOSTNAME=0.0.0.0
ENV DATA_DIR=/app/data

RUN addgroup -S nebula && adduser -S nebula -G nebula && mkdir -p /app/data && chown -R nebula:nebula /app

COPY --from=builder --chown=nebula:nebula /app/.next/standalone ./
COPY --from=builder --chown=nebula:nebula /app/.next/static ./.next/static
COPY --from=builder --chown=nebula:nebula /app/public ./public

USER nebula
EXPOSE 3000
VOLUME ["/app/data"]
CMD ["node", "server.js"]
