"""Regression tests for the pilot, using only synthetic inputs."""
from contextlib import redirect_stdout
import hashlib
from http.server import BaseHTTPRequestHandler, HTTPServer
import io
import json
from pathlib import Path
import runpy
from tempfile import TemporaryDirectory
from threading import Thread
from types import SimpleNamespace
import unittest
from unittest.mock import Mock

pilot = SimpleNamespace(**runpy.run_path(
    str(Path(__file__).resolve().parents[1] / "scripts" / "ro-gsm8k-pilot.py")
))


class PilotTests(unittest.TestCase):
    def test_hash_verified_cache_and_offline_miss(self):
        text = "synthetic input\n"
        digest = hashlib.sha256(text.encode()).hexdigest()
        url = "https://example.invalid/input"
        source = Mock(return_value=text)
        scorer = SimpleNamespace(fetch=source)
        scorer.load_inputs = lambda: scorer.fetch(url, digest)

        with TemporaryDirectory() as directory:
            cache = Path(directory)
            with self.assertRaisesRegex(ValueError, "Missing cached input"):
                pilot.load_inputs(scorer, cache, allow_download=False)
            source.assert_not_called()
            self.assertEqual(pilot.load_inputs(scorer, cache, allow_download=True), text)
            source.assert_called_once_with(url, digest)
            source.reset_mock()
            self.assertEqual(pilot.load_inputs(scorer, cache, allow_download=False), text)
            (cache / digest).write_bytes(b"corrupt")
            with self.assertRaisesRegex(ValueError, "Cached input hash mismatch"):
                pilot.load_inputs(scorer, cache, allow_download=False)
            source.assert_not_called()

    def test_bad_http_and_missing_answers_fail_only_their_own_cases(self):
        start = {
            "kind": "completion", "provider": "cpu", "model": pilot.MODEL,
            "revision": pilot.MODEL_REVISION, "params": {"temperature": 0, "topP": 1, "maxTokens": 128, "seed": 42},
        }
        responses = iter([
            b"malformed HTTP status line\r\n\r\n",
            ("diagnostic text", "no-final-answer"),
            (" \t", "final-answer"),
            ("#### 42", "final-answer"),
        ])

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                self.rfile.read(int(self.headers["Content-Length"]))
                reply = next(responses)
                if isinstance(reply, bytes):
                    self.wfile.write(reply)
                    return
                text, outcome = reply
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                events = (
                    ("start", start), ("delta", {"text": text}),
                    ("done", {"finishReason": "stop", "outcome": outcome}),
                )
                for event, body in events:
                    self.wfile.write(f"event: {event}\ndata: {json.dumps(body)}\n\n".encode())

            def log_message(self, *_):
                pass

        with HTTPServer(("127.0.0.1", 0), Handler) as server:
            worker = Thread(target=server.serve_forever)
            worker.start()
            try:
                cases = [(i, f"prompt {i}", "solution\n#### 42") for i in range(4)]
                with redirect_stdout(io.StringIO()):
                    run = pilot.generate(f"http://127.0.0.1:{server.server_port}/api/completion", cases)
            finally:
                server.shutdown()
                worker.join()

        self.assertEqual([row["status"] for row in run["rows"]],
                         ["failed", "failed", "failed", "completed"])
        self.assertEqual(run["rows"][0]["failure_reason"], "Malformed HTTP response: BadStatusLine")
        self.assertEqual(run["rows"][1]["raw_answer"], "diagnostic text")
        self.assertEqual(run["rows"][2]["failure_reason"], "Completion returned no final answer")
        self.assertEqual(run["rows"][3]["raw_answer"], "#### 42")
        scorer = SimpleNamespace(
            make_scorer=lambda _: lambda answer, reference: reference.endswith(answer),
            make_extractor=lambda _: lambda answer: answer.removeprefix("#### "),
            split_reference=lambda answer: answer.rpartition("#### "),
            numeric_verdict=lambda answer, reference, _: "equal" if answer == reference else "different",
        )
        scores = pilot.score(scorer, {"generation_kwargs": {"until": []}}, run, cases)
        self.assertEqual(scores["totals"]["failed"], 3)
        self.assertEqual(scores["scores"], [{"case_id": 3, "strict_match": True, "numeric_verdict": "equal"}])

        # Older pilot files could record an empty response as completed.
        run["rows"][3]["raw_answer"] = ""
        scores = pilot.score(scorer, {"generation_kwargs": {"until": []}}, run, cases)
        self.assertEqual(scores["totals"]["failed"], 4)
        self.assertEqual(scores["scores"], [])
        self.assertEqual(run["rows"][3]["status"], "failed")

    def test_rescore_rejects_mismatched_metadata(self):
        with redirect_stdout(io.StringIO()):
            run = pilot.generate("http://127.0.0.1:1/api/completion", [])
        for key, changed in (
            ("provider", "ollama"), ("prompt_template", "different"),
            ("parameters", {**pilot.PARAMETERS, "seed": 43}),
            ("parameters", {**pilot.PARAMETERS, "temperature": False}),
        ):
            with self.subTest(key=key, changed=changed):
                with self.assertRaisesRegex(ValueError, "Unsupported run metadata"):
                    pilot.score(Mock(), None, {**run, key: changed}, [])


if __name__ == "__main__":
    unittest.main()
