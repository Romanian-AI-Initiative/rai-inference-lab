"""Generate and independently rescore ten preliminary ro_gsm8k cases."""
import argparse
from collections import Counter
from datetime import datetime, timezone
import hashlib
from http.client import HTTPException
import importlib.util
import json
from pathlib import Path
import subprocess
from tempfile import NamedTemporaryFile
from time import monotonic
from urllib.error import URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener
from uuid import uuid4

MODEL = "cpu:rai-llm/rai-150m-base"
MODEL_REVISION = "9f8cf0dc50568a07ee6d65f01e64c20fe9cd6a6a"
SCORER_REVISION = "d061b1aefb50751504dc56a40e3f209eac56e315"
DATASET_REVISION = "0e764eeab70a865dac5fc0aefeb84dbaf27de7df"
CASE_IDS = range(10)
PROVIDER = "cpu"
PROMPT_TEMPLATE = "pinned-config/train-id-0/v1"
PARAMETERS = {"temperature": 0, "top_p": 1, "max_new_tokens": 128, "seed": 42}
GATEWAY_PARAMETERS = {"temperature": 0, "topP": 1, "maxTokens": 128, "seed": 42}
NUMERIC_RULE = "unspecified"


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def load_scorer(checkout):
    path = "scripts/ro_gsm8k.py"
    source = subprocess.check_output(
        ["git", "-C", str(checkout), "show", f"{SCORER_REVISION}:{path}"]
    )
    script = checkout / path
    if script.read_bytes() != source:
        raise ValueError(f"Check out the pinned scorer revision {SCORER_REVISION}")
    spec = importlib.util.spec_from_file_location("ro_gsm8k", script)
    scorer = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(scorer)
    return scorer


def load_inputs(scorer, cache, allow_download):
    fetch = scorer.fetch

    def cached_fetch(url, digest):
        path = cache / digest
        try:
            raw = path.read_bytes()
            downloaded = False
        except FileNotFoundError:
            if not allow_download:
                raise ValueError(f"Missing cached input {digest}. Populate the cache through --gateway.") from None
            raw = fetch(url, digest).encode("utf-8")
            downloaded = True

        if hashlib.sha256(raw).hexdigest() != digest:
            raise ValueError(f"Cached input hash mismatch: {path}")
        if downloaded:
            cache.mkdir(parents=True, exist_ok=True)
            pending = NamedTemporaryFile(dir=cache, delete=False)
            temp = Path(pending.name)
            try:
                with pending:
                    pending.write(raw)
                temp.replace(path)
            finally:
                temp.unlink(missing_ok=True)
        return raw.decode("utf-8")

    # The pinned scorer owns the URLs and digests for every evaluation input.
    scorer.fetch = cached_fetch
    try:
        return scorer.load_inputs()
    finally:
        scorer.fetch = fetch


def parameters_match(actual, expected):
    return actual == expected and all(type(value) in (int, float) for value in actual.values())


def completion(endpoint, prompt, row):
    body = {"model": MODEL, "prompt": prompt, "parameters": PARAMETERS}
    headers = {"Content-Type": "application/json", "Accept": "text/event-stream"}
    request = Request(endpoint, json.dumps(body).encode(), headers)
    opener = build_opener(ProxyHandler({}), NoRedirect())
    started = False
    with opener.open(request, timeout=130) as response:
        if response.headers.get_content_type() != "text/event-stream":
            raise ValueError("Expected an SSE response")
        event = None
        for line in response:
            line = line.decode("utf-8").rstrip("\r\n")
            if line.startswith("event:"):
                event = line[6:].strip()
            elif line.startswith("data:"):
                data = json.loads(line[5:])
                if event == "start":
                    if (started or data["kind"] != "completion" or data["provider"] != PROVIDER
                            or data["model"] != MODEL or data["revision"] != MODEL_REVISION
                            or not parameters_match(data["params"], GATEWAY_PARAMETERS)):
                        raise ValueError("Unexpected gateway completion metadata")
                    started = True
                elif event == "error":
                    raise ValueError(f"Gateway stream error: {data['error']['code']}")
                elif event == "delta" and started:
                    if not isinstance(data["text"], str):
                        raise ValueError("Invalid completion delta")
                    row["raw_answer"] += data["text"]
                elif event == "done" and started:
                    if data["finishReason"] not in {"stop", "length"}:
                        raise ValueError("Unexpected completion finish reason")
                    row["finish_reason"] = data["finishReason"]
                    if data["outcome"] != "final-answer" or not row["raw_answer"].strip():
                        raise ValueError("Completion returned no final answer")
                    return
            elif not line:
                event = None
    raise ValueError("Completion stream ended before done")


def inputs(config, train, test):
    template = config["doc_to_text"]
    example = template.replace("{{question}}", train[0]["question"]) + train[0]["answer"]
    for case_id in CASE_IDS:
        record = test[case_id]
        if record["id"] != case_id:
            raise ValueError(f"Dataset ID mismatch at row {case_id}")
        prompt = example + "\n\n" + template.replace("{{question}}", record["question"])
        yield case_id, prompt, record["answer"]


def prompt_digest(prompt):
    return hashlib.sha256(prompt.encode()).hexdigest()


def generate(endpoint, cases):
    url = urlsplit(endpoint)
    if (url.scheme, url.hostname, url.path) != ("http", "127.0.0.1", "/api/completion") or (
        url.username is not None or url.query or url.fragment
    ):
        raise ValueError("Use a local http://127.0.0.1 gateway /api/completion endpoint")
    rows = []
    for case_id, prompt, _ in cases:
        row = {"case_id": case_id, "prompt_sha256": prompt_digest(prompt), "raw_answer": ""}
        start = monotonic()
        try:
            completion(endpoint, prompt, row)
            row["status"] = "completed"
        except HTTPException as error:
            # Protocol exceptions may contain arbitrary response bytes.
            row.update(status="failed", failure_reason=f"Malformed HTTP response: {type(error).__name__}")
        except (URLError, OSError, ValueError, KeyError, TypeError) as error:
            row.update(status="failed", failure_reason=str(error))
        row["duration_ms"] = round((monotonic() - start) * 1000)
        rows.append(row)
        print(f"Case {case_id}: {row['status']}", flush=True)
    return {
        "schema_version": 1, "run_id": str(uuid4()),
        "timestamp_utc": datetime.now(timezone.utc).isoformat(),
        "provider": PROVIDER, "model": MODEL, "model_revision": MODEL_REVISION,
        "dataset_revision": DATASET_REVISION, "scorer_revision": SCORER_REVISION,
        "prompt_template": PROMPT_TEMPLATE, "parameters": PARAMETERS,
        "rows": rows,
    }


def score(scorer, config, run, cases):
    expected = {
        "schema_version": 1, "model": MODEL, "model_revision": MODEL_REVISION,
        "dataset_revision": DATASET_REVISION, "scorer_revision": SCORER_REVISION,
        "provider": PROVIDER, "prompt_template": PROMPT_TEMPLATE,
    }
    if (any(run.get(key) != value for key, value in expected.items())
            or not parameters_match(run.get("parameters"), PARAMETERS)):
        raise ValueError("Unsupported run metadata")
    strict = scorer.make_scorer(config)
    extract = scorer.make_extractor(config)
    summary = Counter(completed=0, failed=0, strict_correct=0,
                      numeric_equal=0, numeric_different=0, numeric_review=0)
    scores = []
    for row, (case_id, prompt, reference) in zip(run["rows"], cases, strict=True):
        if row["case_id"] != case_id or row["prompt_sha256"] != prompt_digest(prompt):
            raise ValueError(f"Run does not match pinned case {case_id}")
        if row["status"] == "failed":
            summary["failed"] += 1
            continue
        if row["status"] != "completed" or row["finish_reason"] not in {"stop", "length"}:
            raise ValueError(f"Invalid completion status for case {case_id}")
        answer = row["raw_answer"]
        if not answer.strip():
            row.update(status="failed", failure_reason="Completion returned no final answer")
            summary["failed"] += 1
            continue
        for stop in config["generation_kwargs"]["until"]:
            answer = answer.partition(stop)[0]
        label = scorer.split_reference(reference)[2]
        strict_match = strict(answer, reference)
        verdict = scorer.numeric_verdict(extract(answer), label, NUMERIC_RULE)
        summary.update({"completed": 1, "strict_correct": int(strict_match), f"numeric_{verdict}": 1})
        scores.append({"case_id": case_id, "strict_match": strict_match, "numeric_verdict": verdict})
    return {"numeric_rule": NUMERIC_RULE, "totals": dict(summary), "scores": scores}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--evaluation", required=True, type=Path)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--gateway", help="Full loopback /api/completion endpoint")
    mode.add_argument("--rescore", type=Path, help="Existing pilot JSON")
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--input-cache", type=Path, help="Override the local input cache directory")
    args = parser.parse_args()
    scorer = load_scorer(args.evaluation)
    run_path = args.rescore or args.output
    cache = args.input_cache or run_path.parent / "ro-gsm8k-inputs"
    config, train, test, _ = load_inputs(scorer, cache, allow_download=bool(args.gateway))
    cases = list(inputs(config, train, test))
    if args.gateway:
        run = generate(args.gateway, cases)
    else:
        run = json.loads(args.rescore.read_text(encoding="utf-8"))
    results = score(scorer, config, run, cases)
    with args.output.open("x", encoding="utf-8") as output:
        json.dump({**run, "scoring": results}, output, ensure_ascii=False, indent=2)
        output.write("\n")
    print(json.dumps(results["totals"]))
    return int(results["totals"]["failed"] > 0)


if __name__ == "__main__":
    raise SystemExit(main())
