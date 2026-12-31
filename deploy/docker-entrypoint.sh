#!/usr/bin/env bash
# RAI Inference Lab container entrypoint.
#
# Validates the deployment environment (fail closed), generates the runtime
# deployment config and Basic Auth credentials on tmpfs, then supervises the
# loopback-only Node gateway and the nginx ingress in one container.
set -Eeuo pipefail

log() { printf '[rai-entrypoint] %s\n' "$*"; }
fail() { printf '[rai-entrypoint] ERROR: %s\n' "$*" >&2; exit 1; }

# --- Public origin (required, validated with the shared boundary validator) ---
[[ -n "${RAI_PUBLIC_ORIGIN:-}" ]] || fail "RAI_PUBLIC_ORIGIN is required (canonical https:// origin, e.g. https://rai.example.com)."
PUBLIC_ORIGIN="$(node --input-type=module -e '
import { pathToFileURL } from "node:url"
const { validatePublicOrigin } = await import(pathToFileURL("/app/src/lib/networkBoundary.ts").href)
const result = validatePublicOrigin(process.argv[1] ?? "")
if (!result.ok) { console.error(result.reason); process.exit(1) }
console.log(result.origin)
' "$RAI_PUBLIC_ORIGIN")" || fail "RAI_PUBLIC_ORIGIN must be a canonical https:// origin without path, query or credentials."

# --- Authentication mode (default: current Basic Auth deployment) ---
AUTH_MODE="$(printf '%s' "${RAI_AUTH_MODE:-basic}" | tr '[:upper:]' '[:lower:]')"
case "$AUTH_MODE" in
  basic|github|github-basic) ;;
  *) fail "RAI_AUTH_MODE must be one of: basic, github, github-basic." ;;
esac
export RAI_AUTH_MODE="$AUTH_MODE"

# --- Basic Auth credentials (required for basic and github-basic modes) ---
if [[ "$AUTH_MODE" == "basic" || "$AUTH_MODE" == "github-basic" ]]; then
  AUTH_USER="${RAI_BASIC_AUTH_USER:-}"
  AUTH_PASSWORD="${RAI_BASIC_AUTH_PASSWORD:-}"
  [[ "$AUTH_USER" =~ ^[A-Za-z0-9._-]{1,64}$ ]] || fail "RAI_BASIC_AUTH_USER must be 1-64 characters of [A-Za-z0-9._-]."
  [[ ${#AUTH_PASSWORD} -ge 16 ]] || fail "RAI_BASIC_AUTH_PASSWORD must be at least 16 characters."
  case "$AUTH_PASSWORD" in
    *$'\n'*|*$'\r'*) fail "RAI_BASIC_AUTH_PASSWORD must not contain newline characters." ;;
  esac
fi

# --- GitHub OAuth credentials (required for github and github-basic modes) ---
if [[ "$AUTH_MODE" == "github" || "$AUTH_MODE" == "github-basic" ]]; then
  [[ -n "${RAI_AUTH_GITHUB_CLIENT_ID:-}" ]] || fail "RAI_AUTH_GITHUB_CLIENT_ID is required when RAI_AUTH_MODE=$AUTH_MODE."
  [[ -n "${RAI_AUTH_GITHUB_CLIENT_SECRET:-}" ]] || fail "RAI_AUTH_GITHUB_CLIENT_SECRET is required when RAI_AUTH_MODE=$AUTH_MODE."
fi

# --- Inference remains double-gated: explicit deployment approval is required ---
case "${RAI_GATEWAY_ENABLE_INFERENCE:-false}" in
  0|false|no) ;;
  1|true|yes)
    [[ "$AUTH_MODE" != "basic" ]] || fail "Inference requires GitHub OAuth."
    if [[ "${RAI_DEPLOY_ALLOW_INFERENCE:-false}" != "true" ]]; then
      fail "Inference is disabled for this deployment. RAI_DEPLOY_ALLOW_INFERENCE=true is required after explicit approval."
    fi
    ;;
  *) fail "Invalid inference flag." ;;
esac

# --- Private relay socket group validation ---
if [[ "${RAI_GATEWAY_PRIVATE_OLLAMA:-false}" == "true" ]]; then
  [[ "${RAI_RELAY_CLIENT_GID:-}" =~ ^[1-9][0-9]*$ ]] || fail "RAI_RELAY_CLIENT_GID must be a positive numeric host GID for private relay discovery."
fi

# --- Fixed internal wiring and secure defaults ---
export NODE_ENV=production
export RAI_GATEWAY_PORT=8787
export RAI_GATEWAY_PUBLIC_ORIGIN="$PUBLIC_ORIGIN"
export RAI_GATEWAY_ENABLE_INFERENCE="${RAI_GATEWAY_ENABLE_INFERENCE:-false}"
export RAI_GATEWAY_OLLAMA_URL="${RAI_GATEWAY_OLLAMA_URL:-off}"
export RAI_GATEWAY_LMSTUDIO_URL="${RAI_GATEWAY_LMSTUDIO_URL:-off}"
export RAI_GATEWAY_RECORD_PROMPTS="${RAI_GATEWAY_RECORD_PROMPTS:-false}"

# --- Ephemeral runtime files on tmpfs (root filesystem stays read-only) ---
umask 077
mkdir -p /tmp/rai-auth /tmp/rai-nginx

if [[ "$AUTH_MODE" == "basic" || "$AUTH_MODE" == "github-basic" ]]; then
  AUTH_HASH="$(printf '%s' "$AUTH_PASSWORD" | openssl passwd -apr1 -stdin)" || fail "Could not hash the Basic Auth password."
  printf '%s:%s\n' "$AUTH_USER" "$AUTH_HASH" > /tmp/rai-auth/htpasswd
  chmod 600 /tmp/rai-auth/htpasswd
fi

# Select nginx authentication snippets for the chosen mode.
cp "/app/deploy/nginx-auth/${AUTH_MODE}-server.conf" /tmp/rai-nginx/auth-server.conf
if [[ "$AUTH_MODE" == "basic" ]]; then
  : > /tmp/rai-nginx/auth-static.conf
  : > /tmp/rai-nginx/auth-named.conf
else
  cp /app/deploy/nginx-auth/github-static.conf /tmp/rai-nginx/auth-static.conf
  cp /app/deploy/nginx-auth/github-named.conf /tmp/rai-nginx/auth-named.conf
fi

node --input-type=module -e '
import { writeFileSync } from "node:fs"
const origin = process.argv[1]
writeFileSync("/tmp/rai-deploy-config.js", `globalThis.__RAI_DEPLOYMENT_CONFIG__ = ${JSON.stringify({ publicOrigin: origin })};\n`)
' "$PUBLIC_ORIGIN"

nginx -t -q -e /dev/stderr -c /etc/nginx/nginx.conf || fail "nginx configuration test failed."

# --- Supervision: both processes must stay alive; signals are forwarded ---
GATEWAY_PID=""
NGINX_PID=""

shutdown() {
  trap - TERM INT
  log "shutting down"
  [[ -n "$NGINX_PID" ]] && kill -TERM "$NGINX_PID" 2>/dev/null || true
  [[ -n "$GATEWAY_PID" ]] && kill -TERM "$GATEWAY_PID" 2>/dev/null || true
  wait 2>/dev/null || true
  exit 0
}
trap shutdown TERM INT

log "starting gateway on 127.0.0.1:8787 (public origin: $PUBLIC_ORIGIN, auth mode: $AUTH_MODE, inference: ${RAI_GATEWAY_ENABLE_INFERENCE})"
node /app/server/index.ts &
GATEWAY_PID=$!

log "starting nginx ingress on 0.0.0.0:8080 (auth mode: $AUTH_MODE)"
nginx -e /dev/stderr -c /etc/nginx/nginx.conf -g 'daemon off;' &
NGINX_PID=$!

set +e
wait -n "$GATEWAY_PID" "$NGINX_PID"
status=$?
set -e
trap - TERM INT
log "a child process exited (status $status); stopping the container"
kill -TERM "$GATEWAY_PID" 2>/dev/null || true
kill -TERM "$NGINX_PID" 2>/dev/null || true
wait 2>/dev/null || true
[[ $status -eq 0 ]] && status=1
exit "$status"
