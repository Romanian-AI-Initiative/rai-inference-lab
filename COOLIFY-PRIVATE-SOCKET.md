# Coolify private socket integration — Founder review

**Status: locally prepared integration candidate. No VPS, Coolify, host relay, Ollama or DNS/firewall change was performed by this task.**

This document covers the minimal production Compose integration for the already installed private host Ollama relay. The relay has passed a real discovery test on the host:

- Socket: `/run/rai-ollama/relay.sock`
- Dedicated relay client group: `rai-ollama-client`, GID `986`
- Approved models (host policy `/etc/rai-ollama.models.json`; five-model candidate at `/root/rai-ollama.models.candidate.json`):
  - default `rai-150m-base:latest` — `RAI 150M Base — Experimental`, GGUF F16, digest `01c3ddc89d83c2df9415b72921e264432b4fe903d3104b080cfe5d388bec8324`, `num_thread=2`
  - `rai-robaselm-125m-q5:latest` — `RoBaseLM 125M Q5`, llama Q5_K_M, digest `cf2e8a114c8a95cb36a621339852d1de3f78dc9679369c195c7f6004d00ac783`
  - `rai-robaselm-125m-f16:latest` — `RoBaseLM 125M F16`, llama F16, digest `b21df6bad712cb109dcd24c2d710915d9811bda355a5d2bdf192aa933bf8867e`
  - `rai-robaselm-260m-q5:latest` — `RoBaseLM 260M Q5`, llama Q5_K_M, digest `13c4b5a9e856ae768b335c42a2adc415767580d5d08f8e3f08f83fa8c1ec09b2`
  - `rai-robaselm-260m-f16:latest` — `RoBaseLM 260M F16`, llama F16, digest `b47296ee160c37453d37531633c5d6039c217064fb5e75b2b2fb42171f8922b8`
- Host generation: disabled (`RAI_RELAY_ALLOW_GENERATION=false`)

The application gateway remains **discovery-only** and generation stays disabled on both sides.

## Production Compose change

The previous `compose.ollama-review.yaml` overlay could not be assumed to be loaded by Coolify's Git-based Docker Compose resource. The minimal reviewed settings are therefore declared directly in `/compose.yaml`, which Coolify already deploys:

- `RAI_GATEWAY_PRIVATE_OLLAMA=true`
- `RAI_GATEWAY_ENABLE_INFERENCE=true` (approved LIVE-002 application gate; host relay gate remains separately disabled until approved after redeploy)
- `RAI_DEPLOY_ALLOW_INFERENCE=true` (approved LIVE-002 application gate)
- `RAI_GATEWAY_OLLAMA_URL=off` and `RAI_GATEWAY_LMSTUDIO_URL=off`
- Explicit approved allowlist: `RAI_GATEWAY_ALLOWED_MODELS=ollama:rai-150m-base:latest,ollama:rai-robaselm-125m-q5:latest,ollama:rai-robaselm-125m-f16:latest,ollama:rai-robaselm-260m-q5:latest,ollama:rai-robaselm-260m-f16:latest` (RAI 150M default; RoBaseLM switchable)
- Bounded private limits/timeouts: max/default output `1024`/`128`, context `4096`, concurrency `1`, discovery `2500 ms`, first token `60000 ms`, idle `30000 ms`, total `120000 ms`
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
- **Other host models:** the relay admits only entries in `/etc/rai-ollama.models.json` (name, family, quantisation and exact digest per entry); the gateway admits only `ollama:rai-150m-base:latest` and `ollama:rai-robaselm-125m-q5:latest`; direct Ollama/LM Studio URLs are `off`. No other installed model is discoverable or selectable. Approved entries with `executable:false` are discoverable but generation is denied by the relay.
- **RAI 150M unavailable:** discovery returns it with `available:false` (or omits it from operational models); Raw Completion keeps `RAI 150M Base — Experimental` selected as the unavailable default and does not silently switch to another model.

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


## RAI-G5-MODELS-004 update — prepared locally, not deployed

The repository now includes dynamic multi-model discovery and switching. **Nothing in this section has been applied to the VPS relay or production Coolify resource.**

### VPS model preparation already performed (Step 1D, VPS Ollama only)

- Previous `rai-150m-base:latest` (safetensors/mlx, digest `eac7201adfb786e8a9a6702872a8a28c158d81b41ae5e9dd6d19a9d03ba74d63`) was preserved as rollback tag `rai-150m-base:rollback-eac720` and manifest copy `/srv/rai-models/rollback/rai-150m-base-latest-eac720….manifest.json`.
- New `rai-150m-base:latest` uses the F16 GGUF blob (`2ba642f535162d2940fcea7f38e8a1ecbf020db94e6b06a577ee7a223e57ef3b`) with Modelfile `TEMPLATE {{ .Prompt }}`, `num_thread=2`, `num_ctx=1024`, `num_predict=128`, `temperature=0.7`, `top_p=0.9`; digest `01c3ddc89d83c2df9415b72921e264432b4fe903d3104b080cfe5d388bec8324`. Existing six models and the production relay were not changed.

### Production deployment sequence (separate Founder approval; not executed)

1. Approve and publish the reviewed `feature/models-004-discovery` commit; keep Auto Deploy off.
2. On the VPS, stage the new relay bundle (`relay.mjs`, `rai-ollama.service`, `rai-ollama.socket`, `rai-ollama.conf`, `rai-ollama.models.json`, `SHA256SUMS`) from `npm run build:relay` in root-only staging. Verify `sha256sum --strict -c SHA256SUMS` and `/usr/bin/node --check relay.mjs`.
3. Install `/etc/rai-ollama.models.json` (root:root 0644) and updated `/etc/rai-ollama.conf` (root:root 0600, `RAI_RELAY_ALLOW_GENERATION=false`, `RAI_RELAY_MODELS_FILE=/etc/rai-ollama.models.json`) and `/opt/rai-ollama/relay.mjs`; keep generation disabled. `systemctl daemon-reload` only if unit files changed; restart only the dedicated `rai-ollama.socket`/`rai-ollama.service`, never `ollama.service`.
4. Verify relay discovery over the socket for UID 10001 with the supplemental group: `enabled:false`, two approved models with expected digests/default/capabilities, no unapproved host models, group-less access still `EACCES`, and no relay logs.
5. Deploy the reviewed app commit through Coolify (generation still pinned false). Verify `/api/health` (`inferenceEnabled:false`, private reachable, `defaultCompletionModel: ollama:rai-150m-base:latest`), `/api/models` (two approved models in policy order, no other host models, catalogue suppressed for connected RAI model), authenticated member Settings, and 503/401/403 for disabled generation/unauthorised paths.
6. Only under separate real-model smoke approval: set host `RAI_RELAY_ALLOW_GENERATION=true` and the restricted staging app's two approval flags; run short Romanian raw completions with RAI 150M default, switch explicitly to RoBaseLM, verify streaming, telemetry, cancellation, quota and logs; then revert all gates to disabled.

### Rollback

1. Revert the Coolify app resource to the previous verified release (`88e024a` release 002) with generation disabled; if needed, restore previous `compose.yaml` allowlist `ollama:rai-robaselm-125m-q5:latest`.
2. Restore the previous relay bundle/config (`/opt/rai-ollama/relay.mjs`, `/etc/rai-ollama.conf`; remove `/etc/rai-ollama.models.json`) and restart only the dedicated relay. The previous relay and app remain compatible.
3. Roll back the VPS model tag only if required: `OLLAMA_HOST=127.0.0.1:11434 ollama cp rai-150m-base:rollback-eac720 rai-150m-base:latest` (do not restart Ollama; rollback manifest/digest backup remains under `/srv/rai-models/rollback/`). Do not delete the promoted F16 tag or other installed models unless separately approved.
