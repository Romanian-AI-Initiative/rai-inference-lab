# Coolify private socket integration — Founder review

**Status: locally prepared integration candidate. No VPS, Coolify, host relay, Ollama or DNS/firewall change was performed by this task.**

This document covers the minimal production Compose integration for the already installed private host Ollama relay. The relay has passed a real discovery test on the host:

- Socket: `/run/rai-ollama/relay.sock`
- Dedicated relay client group: `rai-ollama-client`, GID `986`
- Approved model: `rai-robaselm-125m-q5:latest`
- Digest verified: `cf2e8a114c8a95cb36a621339852d1de3f78dc9679369c195c7f6004d00ac783`
- Host generation: disabled (`RAI_RELAY_ALLOW_GENERATION=false`)

The application gateway remains **discovery-only** and generation stays disabled on both sides.

## Production Compose change

The previous `compose.ollama-review.yaml` overlay could not be assumed to be loaded by Coolify's Git-based Docker Compose resource. The minimal reviewed settings are therefore declared directly in `/compose.yaml`, which Coolify already deploys:

- `RAI_GATEWAY_PRIVATE_OLLAMA=true`
- `RAI_GATEWAY_ENABLE_INFERENCE=false` (pinned literal)
- `RAI_DEPLOY_ALLOW_INFERENCE=false` (pinned literal)
- `RAI_GATEWAY_OLLAMA_URL=off` and `RAI_GATEWAY_LMSTUDIO_URL=off`
- Fixed single allowlist: `RAI_GATEWAY_ALLOWED_MODELS=ollama:rai-robaselm-125m-q5:latest`
- Bounded private limits/timeouts: max/default output `128`, concurrency `1`, discovery `2500 ms`, first token `60000 ms`, idle `30000 ms`, total `120000 ms`
- Recording remains off: `RAI_GATEWAY_RECORD_RUNS=false`, `RAI_GATEWAY_RECORD_PROMPTS=false`
- Read-only long-syntax bind mount of `/run/rai-ollama` to `/run/rai-ollama`, with `bind.create_host_path: false`
- Required interpolation variable `RAI_RELAY_CLIENT_GID` in `group_add`, so rendering fails closed rather than silently using a hard-coded group assumption

All existing controls are preserved unchanged: no published host ports, `expose: 8080`, single `rai-lab-internal` bridge network, read-only root filesystem, `/tmp` tmpfs, `cap_drop: ALL`, `no-new-privileges:true`, `mem_limit: 256m`, `cpus: 0.50`, `pids_limit: 128`, health check, nginx ingress and GitHub OAuth/organisation enforcement. No Docker socket, host network or writable host mount is added.

`compose.ollama-review.yaml` is reduced to a separate **generation-approval overlay** only. It is not loaded by the production deployment; combining it with `compose.yaml` still defaults both generation gates to `false`.

## Exact Coolify configuration changes

For the existing RAI Docker Compose resource, after Founder approval:

1. Add this non-secret environment variable in Coolify:

   ```text
   RAI_RELAY_CLIENT_GID=986
   ```

   Confirm on the VPS that `rai-ollama-client` still has GID `986` before setting it. Never use GID `0`, `10001` or a shared group. If Docker user namespace remapping/rootless mode is active, stop and review the actual `gid_map` rather than assuming host and container numbers match.

2. Confirm the existing authentication variables remain unchanged and satisfy private mode:
   - `RAI_AUTH_MODE=github` (or `github-basic` if that is the existing approved mode)
   - `RAI_AUTH_GITHUB_ORG=Romanian-AI-Initiative`
   - existing `RAI_AUTH_GITHUB_CLIENT_ID`, `RAI_AUTH_GITHUB_CLIENT_SECRET`
   - existing `RAI_PUBLIC_ORIGIN` and domain/HTTPS configuration
   - existing Basic Auth variables only if `github-basic` is used

   Private mode fails closed for `basic` mode or another organisation.

3. Keep the Compose file path `/compose.yaml`, base directory `/`, existing `SERVICE_FQDN_APP_8080` routing, health check, resource limits and single-replica deployment. Do not add a Coolify UI persistent volume, extra group, Docker socket or host path. The socket mount and supplemental group come from the repository Compose file, so no manual modification of Coolify's generated Compose output is required.

4. Leave generation flags unset/false. Do not set `RAI_GATEWAY_ENABLE_INFERENCE=true`, `RAI_DEPLOY_ALLOW_INFERENCE=true`, or `RAI_PRIVATE_ENABLE_INFERENCE=true`. Do not apply `compose.cpu-review.yaml` or the generation overlay.

5. Do not restart, rebind or unload the shared Ollama daemon; no DNS/firewall change is part of this integration.

## Coolify compatibility assessment

- Coolify's Git-based Docker Compose deployment consumes the repository Compose file as a single file. `group_add` and long-syntax read-only bind mounts with `bind.create_host_path: false` are standard Docker Compose fields; they were verified locally with Docker Compose `v5.8.1` (`docker compose config --format json`) with `RAI_RELAY_CLIENT_GID=986`. The canonical render retained the read-only mount, `create_host_path: false`, `group_add: ["986"]`, no ports, all limits and all pinned private flags.
- Missing `RAI_RELAY_CLIENT_GID` fails interpolation before deployment. This is intentional fail-closed behaviour.
- The live Coolify version and its generated output on the VPS were **not** exercised by this task (no VPS/Coolify access authorised). Post-deploy `docker inspect` is mandatory; if Coolify drops, rewrites or broadens the mount/group, stop and roll back. No generated-file editing is required or permitted.
- The host directory `/run/rai-ollama` must already exist with the socket (created by the installed `rai-ollama.socket` unit). With `create_host_path: false`, a missing host directory makes container creation fail rather than silently creating an empty directory.
- Read-only mount compatibility and Unix socket group access were verified by the existing isolated Docker fixture (`scripts/check-relay.sh`): UID 10001 receives `EACCES` without the relay group, and succeeds with the supplemental group on a read-only socket volume. No real model or external provider was used in automated tests.

## Failure behaviour

- **Host path missing:** Docker Compose/Engine refuses the bind because `create_host_path: false`; deployment does not create an empty host path.
- **Relay/socket unavailable while host directory exists:** the gateway still starts healthy, reports the private provider unreachable/disconnected, offers zero private models, and remains fail-closed. It never synthesises results or falls back to another provider.
- **Wrong or missing supplemental GID:** the app cannot connect to the socket (`EACCES`), discovery is unavailable, and no model is advertised. The app does not add other groups.
- **Generation requested while disabled:** the gateway refuses authorisation (403/503 path) and the host relay denies generation; host `RAI_RELAY_ALLOW_GENERATION=false` is unchanged.
- **Other host models:** the relay admits only the pinned name, llama family, Q5_K_M and digest; the gateway admits only `ollama:rai-robaselm-125m-q5:latest`; direct Ollama/LM Studio URLs are `off`. No other installed model is discoverable or selectable.

## Founder deployment procedure (approval-only, not executed)

1. Record the current RAI Coolify revision/image and existing environment privately. Confirm the host relay is still installed and generation-disabled:

   ```bash
   getent group rai-ollama-client
   stat -c '%A %U:%G %a' /run/rai-ollama /run/rai-ollama/relay.sock
   grep -Fx 'RAI_RELAY_ALLOW_GENERATION=false' /etc/rai-ollama.conf
   systemctl is-active rai-ollama.socket ollama.service
   ss -lx | grep -F /run/rai-ollama/relay.sock
   ss -ltn 'sport = :11434'
   ```

   The expected host group is GID `986`; stop if it differs or if the socket is not `root:rai-ollama-client` mode `660`.

2. Confirm the reviewed commit is published and the Coolify resource points at `/compose.yaml` with GitHub OAuth mode/org unchanged. Add `RAI_RELAY_CLIENT_GID=986` to the existing resource. Do not change other secrets.

3. Trigger a normal Controlled Coolify redeploy of the RAI application only. Wait for the health check. Do not deploy the CPU overlay, generation overlay or any unrelated service.

4. Verify the rendered runtime using the exact RAI container ID (never a wildcard):

   ```bash
   : "${RAI_APP_ID:?Set only the verified RAI app container ID}"
   docker inspect --format '{{.Config.User}} {{json .HostConfig.GroupAdd}} {{range .Mounts}}{{if eq .Destination "/run/rai-ollama"}}{{.Source}} rw={{.RW}} {{end}}{{end}}' "$RAI_APP_ID"
   docker exec "$RAI_APP_ID" sh -ec 'id; cat /proc/self/gid_map; test -S /run/rai-ollama/relay.sock; stat -c "%a %g" /run/rai-ollama/relay.sock'
   ```

   Expected: UID/GID `10001:10001`, supplemental GID `986` (matching the host mapping), mount source `/run/rai-ollama`, `rw=false`, socket present with mode `660`.

5. Verify discovery and disabled generation without prompting a model:

   ```bash
   docker exec "$RAI_APP_ID" node --input-type=module -e '
   import { PrivateOllamaAdapter } from "/app/server/adapters/privateOllama.ts";
   const r = await new PrivateOllamaAdapter().discover(AbortSignal.timeout(3000));
   if (r.enabled !== false || r.models.length !== 1) process.exit(1);
   console.log("Private discovery OK; generation disabled");
   '
   ```

   Check the authenticated UI shows gateway connected, inference disabled, provider connected/disconnected honestly, only the approved completion model if available, no provider URLs, no other model names and sending/run disabled. Anonymous `/api/health` or `/api/completion` remains guarded by the existing OAuth/ingress controls. Do not perform generation.

6. Confirm existing services, `ollama.service` PID/listener and host resource usage are unchanged. Keep the host relay generation disabled.

## Rollback procedure

1. **Application rollback (fastest, no host change):** in Coolify redeploy the RAI resource from the previous immutable verified release `085e63b82f2f146452740737cb60a5467dd3cd71` (or restore the saved previous image/config). That release's `compose.yaml` has no socket mount, no supplemental group and private mode disabled. Preserve the OAuth credentials, domain, `RAI_PUBLIC_ORIGIN` and other unrelated settings. The `RAI_RELAY_CLIENT_GID` variable is harmless and may remain or be removed after rollback.
2. Verify the RAI app returns to the inference-disabled state: `/api/health` healthy with `inferenceEnabled:false` and `providers:[]`, authenticated UI locked, anonymous access denied, and no `/run/rai-ollama` mount/group in the RAI container inspect output.
3. **Host relay rollback only if separately approved:** stop/disable the dedicated relay socket/unit (`systemctl disable --now rai-ollama.socket` and `systemctl stop rai-ollama.service`) per [RELAY-INSTALL.md](RELAY-INSTALL.md). Never stop or reconfigure `ollama.service` as part of RAI rollback. Do not delete models, prune Docker or modify unrelated services.
4. If rollback was due to a missing/incorrect mount or group, do not patch generated Compose files in Coolify; stop and return to Founder review. Do not force-push or rewrite Git history in rollback; use a normal revert/redeploy.

## Local verification evidence

- `docker compose -f compose.yaml config -q` without `RAI_RELAY_CLIENT_GID`: fails closed with required-variable error.
- `RAI_PUBLIC_ORIGIN=https://rai.example.com RAI_RELAY_CLIENT_GID=986 docker compose -f compose.yaml config --format json`: PASS; canonical render confirms read-only `/run/rai-ollama` bind with `create_host_path:false`, `group_add:["986"]`, `RAI_GATEWAY_PRIVATE_OLLAMA=true`, `RAI_GATEWAY_ENABLE_INFERENCE=false`, direct providers `off`, allowlist single model, limits/timeouts, no ports, existing network/health/security controls.
- Base + `compose.ollama-review.yaml`: PASS with generation gates still `false`; no duplicate group/mount in the base overlay.
- `npm run typecheck`, `npm run lint`, `npm test`, production build and browser tests: recorded in the final report for this change.
- No VPS, Coolify, real model weights, real Ollama request, generation or DNS/firewall change was used.
