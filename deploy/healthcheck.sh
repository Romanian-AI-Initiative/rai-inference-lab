#!/bin/sh
# Container health check: nginx liveness plus gateway readiness through the
# loopback-only internal probe. Exits non-zero if either process is unhealthy.
set -eu
wget -q -T 4 -O /dev/null http://127.0.0.1:8080/healthz
wget -q -T 4 -O /dev/null http://127.0.0.1:8080/internal/gateway-health
