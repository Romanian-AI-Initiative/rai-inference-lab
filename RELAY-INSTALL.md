# RAI Ollama relay — controlled first installation, discovery only

**Review only. No host or Coolify changes authorised by this document.** Use [the private architecture](PRIVATE-OLLAMA.md) for the request boundary and residual trust. Do not run these host steps until separately approved. No changes to `ollama.service`, host Node, ingress, firewall, Docker daemon or the existing app are needed for the host-only stage.

## Policy and runtime

* Approved models come from the host policy file `/etc/rai-ollama.models.json` (path set by `RAI_RELAY_MODELS_FILE`). Default: `rai-150m-base:latest` — label `RAI 150M Base — Experimental`, qwen3, F16 GGUF, digest `01c3ddc89d83c2df9415b72921e264432b4fe903d3104b080cfe5d388bec8324`, `num_thread=2`, `num_ctx=4096`, `maxOutput=1024` (LIVE-005 raised ceiling). Existing model: `rai-robaselm-125m-q5:latest` — llama, Q5_K_M, digest `cf2e8a114c8a95cb36a621339852d1de3f78dc9679369c195c7f6004d00ac783`, `num_thread=2`, `num_ctx=4096`, `maxOutput=1024` (LIVE-005 raised ceiling). - Additional approved completion-only models (llama, num_thread=2, num_ctx=4096, maxOutput=1024, executable=true, default=false): `rai-robaselm-125m-f16:latest` — `RoBaseLM 125M F16`, digest `b21df6bad712cb109dcd24c2d710915d9811bda355a5d2bdf192aa933bf8867e`; `rai-robaselm-260m-q5:latest` — `RoBaseLM 260M Q5`, digest `13c4b5a9e856ae768b335c42a2adc415767580d5d08f8e3f08f83fa8c1ec09b2`; `rai-robaselm-260m-f16:latest` — `RoBaseLM 260M F16`, digest `b47296ee160c37453d37531633c5d6039c217064fb5e75b2b2fb42171f8922b8`. The operator must compare live `/api/tags` records with these pinned values before admission; discovery rechecks the exact row and digest immediately before `/api/generate`. The relay reads `/api/tags` on every discovery request and exposes only policy entries, with name, label, availability and verified capabilities; unapproved installed models never leave the relay. Newly installed approved entries become discoverable without code changes after updating `/etc/rai-ollama.models.json` and the gateway allowlist; `executable:false` entries stay discoverable but generation is denied until authorised. An old conflicting `RAI_OLLAMA_DIGEST` prevents startup; do not configure this variable. Changing approved models requires operator policy review/update and a restricted relay restart, not an app rebuild. The relay never substitutes another model on failure.
* The host runs `/usr/bin/node /opt/rai-ollama/relay.mjs` with systemd fd 3. No npm, TS runtime, app sources, npm packages or model files are installed. The standalone ES module uses `node:fs`, `node:http`, `node:net`. Systemd must pass the exact Unix socket and make `/proc/self/net/unix` readable. Launching the command manually without socket activation intentionally fails. Node 18 is upstream end-of-life; compatibility is not patch assurance. Review distro support/security status for the installed package before production authorisation. Do not change global Node as part of this procedure.

## Local build and evidence

On the **development machine**, use the repository's existing Node >=22.18 and locked dependencies, not the host runtime. In Bash at the repository root:

```bash
npm ci
npm run typecheck && npm run lint && npm test && npm run build && npm run test:browser
docker build -t rai-ollama-review:local .
bash scripts/check-relay.sh rai-ollama-review:local
```

`npm run build:relay` alone recreates the separate `.tmp/relay/` bundle and SHA256SUMS. This directory is ignored by Git and excluded from the application Docker context. The script above builds it and runs the dedicated Ubuntu test fixture. Transport **only** the six files named below and `SHA256SUMS` intact via approved secure staging. Use a fresh root-controlled `/root/rai-relay-stage` (0700). Pin the manifest independently; an accompanying checksum alone cannot authenticate its own payload. If a rebuild differs, stop, review and test the exact new bytes, and issue a new manifest pin before installation.

Verified development bundle SHA-256:

```text
2d94a6b155d2986ebb75f390f6755460f60a1d576fc8ba8f69cf4c7dc8481a33  SHA256SUMS
bbb0200e6123186d3a32b5e973dfeadff3e8f6b56142a9196e8c8ee746df577d  relay.mjs
ae8825451c6306f5fc77adbfe4b1a7003e148a0e1fe5730a3435412e0a55be0a  rai-ollama.socket
6b515bcffc8af79c4a730cf6b5db297dfd8b441ae6402223f2e1f2d0c6b4dfe8  rai-ollama.service
ac74f1ee7733df975483e6a4dd6b9b8828864c9d6b84539add8020711ccbac3c  rai-ollama.conf
3672df8b45353987b05b58e7ff0fc8776927974dbad13de377007957ad49484a  rai-ollama.models.json
```

Observed locally: Node 24.22.1 development checks, 467/467 Node tests, zero lint warnings/errors, production build and 32/32 browser scenarios. Both base and opt-in Compose render with generation disabled; app image built, health passed, anonymous completion 401. Ubuntu 24.04 Linux amd64 container `/usr/bin/node` v18.19.1 (`18.19.1+dfsg-6ubuntu5`), systemd 255 (`255.4-1ubuntu8.19`). `node --check`, manifest, `systemd-analyze verify` and `systemd-analyze security --offline=yes` passed; exposure 2.9 OK is a static heuristic, not a sandbox guarantee. Network-disabled fixture simulated socket activation, non-root child, zero effective capabilities, no new privileges, no activation/TCP/incorrect digest denial, default discovery only, digest change before POST rejected, raw synthetic stream success and empty relay logs. Two containers using a temporary volume proved non-root UID 10001 EACCES without the socket group and successful discovery with `--group-add` on the read-only side. No live systemd manager, host bind, Coolify or VPS Ollama was exercised.

## Host preflight — operator only

Run in an approved **root Bash** session on the target, after staging. This is a first-install procedure: abort on collisions, unexpected output, paths or failed checks. Do not run it as an upgrade. Record existing RAI app config/revision and the active Ollama PID privately. Do not print credentials.

```bash
set -euo pipefail
cd /root/rai-relay-stage
test "$(id -u)" = 0
test "$(/usr/bin/node --version)" = v18.19.1
systemd-analyze --version | head -1
test "$(systemd-analyze --version | awk 'NR==1 { print $2 }')" = 255
dpkg-query -W nodejs systemd
systemctl is-active ollama.service
systemctl show -p MainPID ollama.service
ss -ltn 'sport = :11434'
test "$(ss -H -ltn 'sport = :11434' | awk '{print $4}')" = '127.0.0.1:11434'
test -r /proc/self/net/unix
for f in SHA256SUMS relay.mjs rai-ollama.service rai-ollama.socket rai-ollama.conf rai-ollama.models.json; do
  test -f "$f" && test ! -L "$f" || exit 1
done
printf '%s  SHA256SUMS\n' 2d94a6b155d2986ebb75f390f6755460f60a1d576fc8ba8f69cf4c7dc8481a33 | sha256sum -c -
sha256sum --strict -c SHA256SUMS
/usr/bin/node --check relay.mjs
grep -Fx 'RAI_RELAY_ALLOW_GENERATION=false' rai-ollama.conf
grep -Fx 'RAI_RELAY_MODELS_FILE=/etc/rai-ollama.models.json' rai-ollama.conf
for path in /opt/rai-ollama /etc/rai-ollama.conf /etc/rai-ollama.models.json /run/rai-ollama /etc/systemd/system/rai-ollama.{service,socket}; do
  test ! -e "$path" && test ! -L "$path" || exit 1
done
for unit in rai-ollama.socket rai-ollama.service; do
  test "$(systemctl show "$unit" -p LoadState --value)" = not-found
  test -z "$(systemctl show "$unit" -p DropInPaths --value)"
done
if getent group rai-ollama-client || getent group rai-ollama || getent passwd rai-ollama; then exit 1; fi
curl --noproxy '*' -fsS --max-time 5 http://127.0.0.1:11434/api/tags | /usr/bin/node --input-type=module -e '
import {readFileSync} from "node:fs";
const rows=JSON.parse(readFileSync(0,"utf8")).models;
const expected=[
 ["rai-150m-base:latest","qwen3","F16","01c3ddc89d83c2df9415b72921e264432b4fe903d3104b080cfe5d388bec8324"],
 ["rai-robaselm-125m-q5:latest","llama","Q5_K_M","cf2e8a114c8a95cb36a621339852d1de3f78dc9679369c195c7f6004d00ac783"]
];
for (const [name,family,quant,digest] of expected) {
 const ms=rows.filter(m=>m.name===name||m.model===name); const m=ms[0];
 if(ms.length!==1||m.name!==name||(m.model!==undefined&&m.model!==name)||m.details?.family!==family||m.details?.quantization_level!==quant||m.digest!==digest) process.exit(1);
}
console.log("Approved model metadata matches");'
```

Verify `runuser`, `groupadd`, `curl`, `ss`, cgroup resource controls, IP filtering and LSM policy are available. Inspect Docker user namespace remapping/rootless mode and the actual RAI app identity before relying on numeric group equality. Stop if any prerequisite is missing. Keep a record of exactly which resources this installation created, including the group GID. No privileged container, host network, Docker socket, global Node upgrade or host firewall change is a fallback.

## Host install — separate explicit approval required

Continue in the verified staging directory. Only a dedicated group with no login members is required. The socket owner is root; the dynamic service does **not** need group membership because systemd passes a listening FD. The unit starts on demand, not as a second independently enabled service.

```bash
set -euo pipefail
cd /root/rai-relay-stage
groupadd --system rai-ollama-client
relay_gid=$(getent group rai-ollama-client | cut -d: -f3)
test "$relay_gid" -gt 0
printf 'Dedicated group GID: %s\n' "$relay_gid"
install -d -o root -g root -m 0755 /opt/rai-ollama
install -o root -g root -m 0644 relay.mjs /opt/rai-ollama/relay.mjs
install -o root -g root -m 0600 rai-ollama.conf /etc/rai-ollama.conf
install -o root -g root -m 0644 rai-ollama.models.json /etc/rai-ollama.models.json
install -o root -g root -m 0644 rai-ollama.service rai-ollama.socket /etc/systemd/system/
for unit in rai-ollama.service rai-ollama.socket; do cmp "$unit" "/etc/systemd/system/$unit"; done
cmp relay.mjs /opt/rai-ollama/relay.mjs
cmp rai-ollama.conf /etc/rai-ollama.conf
cmp rai-ollama.models.json /etc/rai-ollama.models.json
/usr/bin/node --check /opt/rai-ollama/relay.mjs
systemd-analyze verify /etc/systemd/system/rai-ollama.{socket,service}
systemd-analyze security --offline=yes rai-ollama.service
systemctl daemon-reload
systemctl cat rai-ollama.socket rai-ollama.service
```

Pause before enabling. Confirm no injected drop-ins, other listeners or conflicting service user. Require `Type=exec`, `DynamicUser=yes`, empty capability set, no new privileges, `SocketBindDeny=any`, loopback IP exception only, strict filesystem protection, 128 MiB / 25% CPU / 32 tasks. These settings constrain the relay, **not Ollama**. Confirm the host permits these controls. Do not weaken socket permissions or disable security controls to resolve an error.

```bash
systemctl enable --now rai-ollama.socket
systemctl is-active rai-ollama.socket
stat -c '%A %U:%G %n' /run/rai-ollama /run/rai-ollama/relay.sock
test "$(stat -c %U:%G:%a /run/rai-ollama)" = root:root:755
test -S /run/rai-ollama/relay.sock
test "$(stat -c %U:%G:%a /run/rai-ollama/relay.sock)" = root:rai-ollama-client:660
```

## Verify without generation

Keep `/etc/rai-ollama.conf` at `RAI_RELAY_ALLOW_GENERATION=false`. The following probes send only `discover` or test a denied connection. Use an unprivileged account that is not a member of the new group. Do not send generation requests.

```bash
cd /
runuser -u nobody -- /usr/bin/node -e '
const s=require("node:net").connect("/run/rai-ollama/relay.sock");
s.setTimeout(5000,()=>process.exit(1)); s.on("connect",()=>process.exit(1));
s.on("error",e=>process.exit(e.code==="EACCES"?0:1))'
runuser -u nobody -G rai-ollama-client -- /usr/bin/node -e '
const s=require("node:net").connect("/run/rai-ollama/relay.sock");let buf="";
s.setTimeout(5000,()=>process.exit(1));s.on("connect",()=>s.write(JSON.stringify({discover:true})+"\n"));
s.on("data",b=>buf+=b);s.on("end",()=>{const r=JSON.parse(buf);
if(r.enabled!==false||!Array.isArray(r.models)||r.models.length!==2||r.models[0].model!=="rai-150m-base:latest"||!r.models[0].default||r.models[0].digest!=="01c3ddc89d83c2df9415b72921e264432b4fe903d3104b080cfe5d388bec8324"||r.models[1].model!=="rai-robaselm-125m-q5:latest"||r.models[1].digest!=="cf2e8a114c8a95cb36a621339852d1de3f78dc9679369c195c7f6004d00ac783")process.exit(1);
console.log("Discovery OK; generation disabled")})'
systemctl is-active rai-ollama.service
systemctl show rai-ollama.service -p ExecStart -p DynamicUser -p NoNewPrivileges -p MemoryMax -p CPUQuotaPerSecUSec -p TasksMax
systemd-analyze security rai-ollama.service
ss -lx | grep -F /run/rai-ollama/relay.sock
ss -ltn 'sport = :11434'
systemctl show -p MainPID ollama.service
```

Compare the original Ollama PID/listener, check dedicated-unit logs locally for sandbox or startup errors, and confirm no extra TCP listener or inferred generation. A successful static verify is not proof of cgroup/BPF enforcement. Stop on unexpected results.

## Docker and Coolify — subsequent approval only

The discovery-only socket integration is now part of production `/compose.yaml`; see [COOLIFY-PRIVATE-SOCKET.md](COOLIFY-PRIVATE-SOCKET.md). Coolify does not need to combine an overlay for discovery; no CPU worker overlay. It preserves the existing app group, port, HTTPS, GitHub OAuth and org, pins private discovery only with generation disabled, the explicit five-model allowlist (`ollama:rai-150m-base:latest,ollama:rai-robaselm-125m-q5:latest,ollama:rai-robaselm-125m-f16:latest,ollama:rai-robaselm-260m-q5:latest,ollama:rai-robaselm-260m-f16:latest`), requires `RAI_RELAY_CLIENT_GID` set to the verified numeric GID (`986` on the current VPS; confirm identity mapping), and adds `group_add` for that group only. For remapped/rootless Docker, stop and review the actual `gid_map` rather than assuming host and container numbers match. Never use GID 0 or shared groups. The app is UID:GID 10001:10001. Mount **only** `/run/rai-ollama` to the same path read-only with `create_host_path:false`; mounting the directory permits socket recreation. Ensure the socket unit creates this directory before container start, including after reboot. Do not edit shared Docker/systemd startup ordering. If Coolify cannot retain these requirements, stop.

Render on a trusted local machine with placeholder GID for review only:

```bash
RAI_AUTH_MODE=github RAI_PUBLIC_ORIGIN=https://rai.example.com RAI_RELAY_CLIENT_GID=986 docker compose -f compose.yaml config -q
```

After a separately approved deployment, run on the host with the exact RAI container ID, not a wildcard. These commands do not dump application secrets:

```bash
: "${RAI_APP_ID:?Set only the verified RAI app container ID}"
docker inspect --format '{{.Config.User}} {{json .HostConfig.GroupAdd}} {{range .Mounts}}{{if eq .Destination "/run/rai-ollama"}}{{.Source}} rw={{.RW}}{{end}}{{end}}' "$RAI_APP_ID"
docker exec "$RAI_APP_ID" sh -ec 'id; cat /proc/self/gid_map; test -S /run/rai-ollama/relay.sock; stat -c "%a %g" /run/rai-ollama/relay.sock'
docker exec "$RAI_APP_ID" node --input-type=module -e 'import {PrivateOllamaAdapter} from "/app/server/adapters/privateOllama.ts"; const r=await new PrivateOllamaAdapter().discover(AbortSignal.timeout(3000)); if(r.enabled!==false||r.models.length!==2)process.exit(1);console.log("Private discovery OK; generation disabled")'
```

Verify only the two approved models are discovered, the RAI 150M default is selected in Raw Completion, member Settings shows connected but disabled, and anonymous access is denied. This procedure **ends with generation disabled**. A real-model smoke test and user rollout require further approvals.

## Rollback — only the dedicated resources created above

1. Stop admission immediately with `systemctl disable --now rai-ollama.socket` and `systemctl stop rai-ollama.service`. Do not stop `ollama.service`. If installation was partial, skip absent units. Verify `systemctl is-active rai-ollama.socket rai-ollama.service` reports inactive (nonzero expected).
2. If the app was separately changed, revert that RAI resource only to its saved pre-integration release/image under approval, removing the private socket mount and `group_add` from RAI and keeping both inference gates false. Confirm no running or saved container configuration references this group/directory. Check healthy authenticated gateway and disabled generation. Otherwise no app action.
3. Only after confirming first-install ownership, no consumers and approval for removal, compare the files with staging. If modified, stop and inspect. Do not delete unrelated files or recursively remove directories.

```bash
set -euo pipefail
cd /root/rai-relay-stage
cmp rai-ollama.socket /etc/systemd/system/rai-ollama.socket
cmp rai-ollama.service /etc/systemd/system/rai-ollama.service
cmp rai-ollama.conf /etc/rai-ollama.conf
cmp rai-ollama.models.json /etc/rai-ollama.models.json
cmp relay.mjs /opt/rai-ollama/relay.mjs
rm /etc/systemd/system/rai-ollama.socket /etc/systemd/system/rai-ollama.service
systemctl daemon-reload
rm /etc/rai-ollama.conf /etc/rai-ollama.models.json /opt/rai-ollama/relay.mjs
rmdir /opt/rai-ollama
if test -d /run/rai-ollama; then rmdir /run/rai-ollama; fi
getent group rai-ollama-client
# Only if still unused and its GID matches the first-install record:
# groupdel rai-ollama-client
systemctl is-active ollama.service
ss -ltn 'sport = :11434'
```
