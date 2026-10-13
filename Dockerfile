# syntax=docker/dockerfile:1
# One image, one replica (ADR-0002). Build: `docker compose build`, or
#   docker build --build-arg BASE_URL=https://store.example.com -t store-manager .
# BASE_URL is baked into the server-action allowed origins at build time (next.config.ts); the runtime BASE_URL
# env var is still required for invite links and cookies.

FROM node:22-bookworm-slim AS deps
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml .npmrc ./
# better-sqlite3 and @node-rs/argon2 ship prebuilt glibc binaries: no compiler needed
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store pnpm install --frozen-lockfile

FROM node:22-bookworm-slim AS build
WORKDIR /app
RUN corepack enable
COPY --from=deps /app/node_modules ./node_modules
COPY . .
ARG BASE_URL=""
ENV NEXT_TELEMETRY_DISABLED=1 BASE_URL=${BASE_URL}
RUN mkdir -p public && pnpm build

FROM node:22-bookworm-slim AS run
WORKDIR /app
ENV NODE_ENV=production PORT=3000 HOSTNAME=0.0.0.0 NEXT_TELEMETRY_DISABLED=1 DATABASE_PATH=/data/store-manager.db
COPY --from=build /app/.next/standalone ./
COPY --from=build /app/.next/static ./.next/static
COPY --from=build /app/public ./public
# migrations are applied at boot from ./drizzle (cwd = /app); the healthcheck script is plain node
COPY --from=build /app/drizzle ./drizzle
COPY --from=build /app/scripts/healthcheck.mjs ./scripts/healthcheck.mjs
RUN mkdir -p /data && chown -R node:node /data /app
USER node
VOLUME /data
EXPOSE 3000
# /api/health checks the database only, never the scheduler
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 CMD ["node", "scripts/healthcheck.mjs"]
CMD ["node", "server.js"]
