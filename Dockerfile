# syntax=docker/dockerfile:1.7
#
# RAI Inference Lab — CPU-only production image (Coolify-compatible).
#
# Single container, two processes:
#   - nginx :8080  (public-facing ingress: static frontend, Basic Auth, TLS-
#                   terminated upstream proxy, security headers)
#   - Node gateway 127.0.0.1:8787 (loopback-only; never exposed)
#
# Inference is disabled by default; no model providers are configured.

# --- Build stage: install locked dependencies and produce the static bundle ---
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build

# --- Runtime stage: minimal Node + nginx, non-root, no dependencies needed ---
FROM node:24-alpine AS runtime
RUN apk add --no-cache nginx openssl bash \
    && addgroup -S -g 10001 rai \
    && adduser -S -u 10001 -G rai -h /app -s /sbin/nologin rai \
    && mkdir -p /app /usr/share/nginx/html /etc/nginx/snippets \
    && chown -R rai:rai /app /usr/share/nginx/html

WORKDIR /app
ENV NODE_ENV=production
# The production image intentionally contains no Python validator PDP.
ENV RAI_GATEWAY_TOOL_GUARD_PDP_URL=off

# Runtime code: the gateway has no npm runtime dependencies, so node_modules
# and dev tooling are intentionally absent from the final image.
COPY --from=build --chown=rai:rai /app/package.json /app/package-lock.json ./
COPY --from=build --chown=rai:rai /app/server ./server
COPY --from=build --chown=rai:rai /app/benchmarks ./benchmarks
COPY --from=build --chown=rai:rai /app/src/lib ./src/lib
COPY --from=build --chown=rai:rai /app/vite.headers.ts ./vite.headers.ts
COPY --from=build --chown=rai:rai /app/dist /usr/share/nginx/html

COPY --chown=rai:rai deploy/nginx.conf /etc/nginx/nginx.conf
COPY --chown=rai:rai deploy/nginx-auth /app/deploy/nginx-auth
COPY --chown=rai:rai deploy/security-headers.conf /etc/nginx/snippets/rai-security-headers.conf
COPY --chown=rai:rai deploy/docker-entrypoint.sh /app/deploy/docker-entrypoint.sh
COPY --chown=rai:rai deploy/healthcheck.sh /app/deploy/healthcheck.sh
RUN chmod 0755 /app/deploy/docker-entrypoint.sh /app/deploy/healthcheck.sh

USER 10001:10001

# Public ingress only. The gateway port 8787 is never exposed.
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["/app/deploy/healthcheck.sh"]

ENTRYPOINT ["/app/deploy/docker-entrypoint.sh"]
