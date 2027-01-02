# Local ro_gsm8k pipeline pilot

Scope is technical validation for [G5-008](https://github.com/Romanian-AI-Initiative/rai-inference-lab/issues/4). The pilot sends test IDs 0–9 through the existing loopback `/api/completion` route and saves a JSON file with raw continuations, finish reasons, settings, case and run IDs, prompt hashes, durations and failures. G4 owns the evaluation methodology. Ten consecutive cases give no basis for ranking models.

The script uses the pinned [OpenLLM-Ro Romanian GSM8K dataset](https://huggingface.co/datasets/OpenLLM-Ro/ro_gsm8k/tree/0e764eeab70a865dac5fc0aefeb84dbaf27de7df) (CC BY-NC 4.0) and imports the scorer from a separate checkout of [evaluation PR #14](https://github.com/Romanian-AI-Initiative/evaluation/pull/14) at `d061b1aefb50751504dc56a40e3f209eac56e315`. Dataset content, weights and generated continuations stay local.

## Prepare the local runtime

Run from the root of this repository with Python 3.12 and Node 26. The instructions use the existing CPU worker and gateway with a temporary Unix socket on a developer machine.

```sh
export PILOT_DIR="$(mktemp -d /tmp/rai-gsm8k.XXXXXX)"
python3.12 -m venv "$PILOT_DIR/venv"
"$PILOT_DIR/venv/bin/python" -m pip install torch==2.10.0 transformers==5.27.1 PyYAML==6.0.3

git clone https://github.com/Romanian-AI-Initiative/evaluation.git "$PILOT_DIR/evaluation"
git -C "$PILOT_DIR/evaluation" fetch origin refs/pull/14/head
git -C "$PILOT_DIR/evaluation" checkout --detach d061b1aefb50751504dc56a40e3f209eac56e315

model_revision=9f8cf0dc50568a07ee6d65f01e64c20fe9cd6a6a
mkdir "$PILOT_DIR/model"
for file in model.safetensors tokenizer.json config.json generation_config.json tokenizer_config.json; do
  curl -fsSL "https://huggingface.co/rai-llm/rai-150m-base/resolve/$model_revision/$file" \
    -o "$PILOT_DIR/model/$file" || break
done
```

Start the worker in one terminal. It verifies all five pinned file hashes and loads the model on CPU.

```sh
PYTHONDONTWRITEBYTECODE=1 HF_HUB_OFFLINE=1 "$PILOT_DIR/venv/bin/python" - <<'PY'
import os
from pathlib import Path
import cpu.service as service

root = Path(os.environ["PILOT_DIR"])
service.SOCKET = str(root / "rai.sock")
service.Path = lambda value: root / "model" if value == "/model" else Path(value)
service.main()
PY
```

With the same `PILOT_DIR` and working directory, start the gateway in a second terminal. This loopback-only run uses the production CPU adapter through the gateway's adapter injection point. It verifies the local inference path separately from deployment and ingress authentication.

```sh
node --input-type=module - <<'JS'
import { CpuAdapter } from './server/adapters/cpu.ts'
import { loadConfigFromEnv } from './server/config.ts'
import { createGateway } from './server/gateway.ts'

const config = loadConfigFromEnv({
  RAI_GATEWAY_PORT: '18787',
  RAI_GATEWAY_ENABLE_INFERENCE: 'true',
  RAI_GATEWAY_ALLOWED_MODELS: 'cpu:rai-llm/rai-150m-base',
  RAI_GATEWAY_MAX_OUTPUT_TOKENS: '128',
  RAI_GATEWAY_MAX_CONCURRENT_RUNS: '1',
  RAI_GATEWAY_REQUIRE_RESIDENT_MODEL: 'true',
  RAI_GATEWAY_FIRST_TOKEN_TIMEOUT_MS: '60000',
  RAI_GATEWAY_IDLE_TIMEOUT_MS: '30000',
  RAI_GATEWAY_TOTAL_TIMEOUT_MS: '120000',
  RAI_GATEWAY_OLLAMA_URL: 'off',
  RAI_GATEWAY_LMSTUDIO_URL: 'off',
})
createGateway(config, { adapters: [new CpuAdapter(process.env.PILOT_DIR + '/rai.sock')] })
  .listen(config.port, '127.0.0.1')
JS
```

## Generate and rescore

```sh
"$PILOT_DIR/venv/bin/python" scripts/ro-gsm8k-pilot.py \
  --evaluation "$PILOT_DIR/evaluation" \
  --gateway http://127.0.0.1:18787/api/completion --output "$PILOT_DIR/run.json"

"$PILOT_DIR/venv/bin/python" scripts/ro-gsm8k-pilot.py \
  --evaluation "$PILOT_DIR/evaluation" \
  --rescore "$PILOT_DIR/run.json" --output "$PILOT_DIR/rescored.json"
cmp "$PILOT_DIR/run.json" "$PILOT_DIR/rescored.json"
```

The live command populates `ro-gsm8k-inputs/` next to the run file using the pinned scorer's input digests. The rescore command uses that cache without making network requests. Keep the cache with the run or specify its directory with `--input-cache`. Missing or changed inputs cause rescoring to fail. If rescoring an older run, populate a cache through a live run with the same pins and point `--input-cache` to it. Keep dataset files and raw continuations local. For cross-machine comparisons, share continuation SHA-256 hashes and per-case status, finish reason and scores.

Run the pilot regression tests with `python3.12 -m unittest discover -s tests -p test_ro_gsm8k_pilot.py -v`. The tests use synthetic inputs and a local HTTP server.

Each prompt uses the first training example because the CPU worker accepts at most 512 input tokens. Generation is greedy with a 128-token cap. Scoring trims the continuation at the pinned task's stop strings, while the file retains the full raw output. The strict score uses the pinned G4 proposal. The numeric diagnostic uses its `unspecified` period convention to preserve ambiguous results as `review`. A failed request, malformed HTTP response, or completion without usable text appears as a per-case failure in the artifact, and the command exits 1 after the full run. Rescoring also checks the fixed provider, generation settings and prompt template before grading. Read the completion counts separately from the scoring counts.

To repeat live, start fresh worker and gateway processes with a new run directory. Compare case IDs, prompt hashes, raw continuations, finish reasons and scores. Run IDs, timestamps and durations will differ.

## Recorded local result

On 1 January 2027, two fresh CPU worker and gateway processes on the same macOS 27.2.1 arm64 machine generated identical continuations and scores. The gateway base was `8d8734c`, running Node 26.13.1. The worker used Python 3.12.12, PyTorch 2.10.0 and Transformers 5.27.1.

| Check | Result |
| --- | ---: |
| Completed requests | 10/10 |
| Generation hit the 128-token cap | 9/10 |
| Continuations with a `####` answer marker | 0/10 |
| Strict matches | 0/10 |
| Numeric diagnostic | 0 equal, 10 different, 0 review |

Offline rescoring reproduced the saved JSON byte-for-byte. The existing gateway completion and CPU suites reported 16 passes and zero failures or skips. An unreachable gateway produced 10 recorded failures and exit status 1. Rescoring rejected a file with a changed prompt hash. G4 methodology acceptance remains pending.

[Independent Ubuntu x86-64 / WSL2 reproduction](https://github.com/Romanian-AI-Initiative/rai-inference-lab/issues/4#issuecomment-8291272044) reported three identical fresh-process runs and the same aggregate scores as macOS on the original PR revision. [Native Windows verification](https://github.com/Romanian-AI-Initiative/rai-inference-lab/issues/4#issuecomment-8291906869) passed all 16 Node completion and CPU gateway tests. The live pilot stopped before model load because Windows Python does not expose `socketserver.ThreadingUnixStreamServer`. Use WSL2 for local Windows-hosted runs. Retest the updated PR revision independently before merge.
