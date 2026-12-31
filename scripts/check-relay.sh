#!/usr/bin/env bash
# Local Linux Docker fixture only. No host service, host paths or published ports.
set -euo pipefail
cd "$(dirname "$0")/.."
export MSYS_NO_PATHCONV=1
npm run build:relay
image=rai-g5-node18:local
tar -cf - -C tests relay-node18.Dockerfile relay-socket.py -C ../.tmp/relay relay.mjs rai-ollama.service rai-ollama.socket rai-ollama.conf rai-ollama.models.json SHA256SUMS |
  docker build -t "$image" -f relay-node18.Dockerfile -
docker run --rm --network none "$image" sh -ec '
  /usr/bin/node --version
  systemd-analyze --version | head -1
  systemd-analyze verify rai-ollama.service rai-ollama.socket
  systemd-analyze security --offline=yes rai-ollama.service > /tmp/offline-report
  tail -1 /tmp/offline-report
'
# Test supervisor only: owns the listener, changes UID/GID and terminates its child.
# The relay child has no capabilities; the real systemd service grants none either.
docker run --rm --network none --read-only --tmpfs /run:mode=755 --tmpfs /tmp:size=8m \
  --security-opt no-new-privileges --cap-drop ALL --cap-add CHOWN --cap-add SETUID --cap-add SETGID --cap-add KILL \
  --memory 128m --cpus 0.25 --pids-limit 32 "$image"

# Optional argument: an already built local RAI app image. Use a fresh shared
# volume to exercise the actual non-root gateway and Docker supplemental group.
if [[ $# == 1 ]]; then
  app=$1
  docker image inspect "$app" >/dev/null
  volume=$(docker volume create)
  relay=''
  cleanup() {
    if [[ -n $relay ]]; then docker rm -f "$relay" >/dev/null; fi
    docker volume rm "$volume" >/dev/null
  }
  trap cleanup EXIT
  relay=$(docker run -d --network none --read-only --tmpfs /tmp:size=8m \
    --security-opt no-new-privileges --cap-drop ALL --cap-add CHOWN --cap-add SETUID --cap-add SETGID --cap-add KILL \
    -v "$volume:/run/rai-ollama" "$image" python3 -B /test.py shared)
  for i in {1..15}; do
    if docker logs "$relay" | grep -q READY; then break; fi
    sleep 1
  done
  docker logs "$relay" | grep -q READY
  gid=$(docker exec "$relay" stat -c %g /run/rai-ollama/relay.sock)
  [[ $gid =~ ^[1-9][0-9]*$ ]]
  opts=(--rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges -v "$volume:/run/rai-ollama:ro" --entrypoint node)
  docker run "${opts[@]}" "$app" --input-type=module -e '
    import assert from "node:assert/strict"
    import { createConnection } from "node:net"
    assert.equal(process.getuid(), 10001)
    const socket = createConnection("/run/rai-ollama/relay.sock")
    socket.once("error", e => { assert.equal(e.code, "EACCES"); console.log("PASS no group: EACCES") })
    socket.once("connect", () => { throw Error("Unexpected access") })'
  docker run "${opts[@]}" --group-add "$gid" "$app" --input-type=module -e '
    import assert from "node:assert/strict"
    import { PrivateOllamaAdapter } from "./server/adapters/privateOllama.ts"
    import { MODEL_DIGEST } from "./server/privateOllamaPolicy.ts"
    assert.equal(process.getuid(), 10001)
    const result = await new PrivateOllamaAdapter().discover(AbortSignal.timeout(3000))
    assert.equal(result.enabled, false)
    assert.equal(result.models.length, 1)
    assert.equal(result.models[0].revision, MODEL_DIGEST)
    console.log("PASS supplemental group: read-only mount and private adapter discovery")'
fi
