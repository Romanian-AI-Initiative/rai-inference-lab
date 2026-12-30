"""One local, pinned causal LM. No network listener, model downloads or request logs."""
import hashlib
import json
import logging
import math
import os
from pathlib import Path
import select
import socket
import socketserver
import sys
import threading
import time

SOCKET = '/ipc/rai.sock'
MODEL = 'rai-llm/rai-150m-base'
REVISION = '9f8cf0dc50568a07ee6d65f01e64c20fe9cd6a6a'
FILES = {
    'model.safetensors': 'c945b45443bcb005807c3696cd3a5eb93f6bf4ecaa54282ad9cee8dfd35dde7e',
    'tokenizer.json': 'ff8c655d120cee11d2414599a857ce5b5d1ec8c0736a1dadccde7e72114d7d1a',
    'config.json': '37c6352de9a953c356489ca520b4bbd946952a2eec2b4b0269fe234164587404',
    'generation_config.json': '2c1780a4d8bd74d6ce82f75384ba09a8359360b3785fb12f424c96895dc22cf7',
    'tokenizer_config.json': 'cedc6528b716622c1eebde16782d357266f5d497a0d7e44d30d1f72a93e33901',
}
READY = {'model': MODEL, 'revision': REVISION, 'ready': True}


def load():
    root = Path('/model')
    if {p.name for p in root.iterdir()} != FILES.keys():
        raise ValueError()
    for name, digest in FILES.items():
        path = root / name
        if path.is_symlink() or not path.is_file():
            raise ValueError()
        with path.open('rb') as f:
            if hashlib.file_digest(f, 'sha256').hexdigest() != digest:
                raise ValueError()
    import torch
    from transformers import AutoTokenizer, Qwen3ForCausalLM
    torch.set_num_threads(1)
    torch.set_num_interop_threads(1)
    tok = AutoTokenizer.from_pretrained(root, local_files_only=True, trust_remote_code=False)
    model = Qwen3ForCausalLM.from_pretrained(root, local_files_only=True, use_safetensors=True,
                                            dtype=torch.float32).eval()
    if model.num_parameters() != 239890432 or tok.eos_token_id != 1 or len(tok) != 96000:
        raise ValueError()
    return tok, model


def valid(data):
    if not isinstance(data, dict) or data.keys() != {'model', 'prompt', 'params'} or data['model'] != MODEL:
        return False
    p, text = data['params'], data['prompt']
    if not isinstance(text, str) or not text.strip() or len(text.encode('utf-16-le')) > 16000:
        return False
    if not isinstance(p, dict) or p.keys() - {'maxTokens', 'seed', 'topP', 'temperature'}:
        return False
    for key, high in [('topP', 1), ('temperature', 2)]:
        v = p.get(key)
        if type(v) not in (float, int) or not 0 <= v <= high or not math.isfinite(v):
            return False
    return (type(p.get('maxTokens')) is int and 1 <= p['maxTokens'] <= 128 and
            type(p.get('seed', 0)) is int and 0 <= p.get('seed', 0) <= 2147483647)


class InvalidPrefix(Exception):
    pass


def generate(engine, data, emit, cancelled):
    import torch
    from transformers import StoppingCriteria, TextStreamer
    tok, model = engine
    p = data['params']
    inputs = tok(data['prompt'], return_tensors='pt', add_special_tokens=False, return_token_type_ids=False)
    n = inputs.input_ids.shape[1]
    if not 1 <= n <= 512:
        raise InvalidPrefix()

    class Stop(StoppingCriteria):
        def __call__(self, input_ids, scores, **kwargs):
            return cancelled()

    class Output(TextStreamer):
        def on_finalized_text(self, text, stream_end=False):
            if text and not cancelled():
                emit({'delta': text})

    if cancelled():
        return
    sample = p['temperature'] > 0 and p['topP'] > 0
    options = dict(temperature=p['temperature'], top_p=p['topP'], top_k=0) if sample else {}
    if 'seed' in p:
        torch.manual_seed(p['seed'])
    else:
        torch.seed()
    with torch.inference_mode():
        out = model.generate(**inputs, do_sample=sample, **options, max_new_tokens=p['maxTokens'],
                             pad_token_id=tok.pad_token_id, stopping_criteria=[Stop()],
                             streamer=Output(tok, skip_prompt=True, skip_special_tokens=True,
                                             clean_up_tokenization_spaces=False))
    if not cancelled():
        emit({'finish': 'stop' if out[0, -1].item() == tok.eos_token_id else 'length',
              'tokens': out.shape[1] - n})


class Handler(socketserver.StreamRequestHandler):
    timeout = 3

    def emit(self, frame):
        self.wfile.write(json.dumps(frame, ensure_ascii=False).encode() + b'\n')

    def handle(self):
        try:
            line = self.rfile.readline(65537)
            if not line.endswith(b'\n') or len(line) > 65536:
                return
            data = json.loads(line)
            if data == {'health': True}:
                return self.emit(READY)
            if not valid(data):
                return self.emit({'error': 'invalid'})
            if not self.server.slot.acquire(False):
                return self.emit({'error': 'busy'})
            deadline = time.monotonic() + 110
            watchdog = threading.Timer(125, os._exit, args=(1,))
            try:
                watchdog.start()

                def cancelled():
                    return time.monotonic() >= deadline or bool(select.select([self.connection], [], [], 0)[0])

                generate(self.server.engine, data, self.emit, cancelled)
                if time.monotonic() >= deadline:
                    self.emit({'error': 'timeout'})
            finally:
                watchdog.cancel()
                self.server.slot.release()
        except InvalidPrefix:
            self.emit({'error': 'invalid'})
        except Exception:
            # EOF without a finish frame is a failure, never a successful answer.
            return


class Server(socketserver.ThreadingUnixStreamServer):
    daemon_threads = True
    request_queue_size = 8

    def __init__(self, path, engine):
        self.engine = engine
        self.slot = threading.Lock()
        self.clients = threading.BoundedSemaphore(8)
        super().__init__(path, Handler)

    def process_request(self, request, address):
        if not self.clients.acquire(False):
            return self.shutdown_request(request)
        try:
            super().process_request(request, address)
        except Exception:
            self.clients.release()
            raise

    def process_request_thread(self, request, address):
        try:
            super().process_request_thread(request, address)
        finally:
            self.clients.release()

    def handle_error(self, request, address):
        pass  # Never print a payload or traceback.


def main():
    if sys.argv[1:] == ['health']:
        with socket.socket(socket.AF_UNIX) as s:
            s.settimeout(2)
            s.connect(SOCKET)
            s.sendall(b'{"health":true}\n')
            return int(json.loads(s.makefile('rb').readline(512)) != READY)
    os.umask(0o077)
    logging.disable(logging.CRITICAL)
    engine = load()
    Path(SOCKET).unlink(missing_ok=True)
    with Server(SOCKET, engine) as server:
        server.serve_forever()


if __name__ == '__main__':
    try:
        sys.exit(main())
    except Exception:
        sys.exit('CPU service unavailable: check pinned files and runtime.')
