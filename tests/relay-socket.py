"""Simulate systemd activation of the bundled service in network-isolated Docker only."""
import grp
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

if not Path('/.dockerenv').exists() or os.listdir('/sys/class/net') != ['lo']:
    raise SystemExit('Requires isolated Docker network none')

MODEL = 'rai-robaselm-125m-q5:latest'
DIGEST = 'cf2e8a114c8a95cb36a621339852d1de3f78dc9679369c195c7f6004d00ac783'
PATH = '/run/rai-ollama/relay.sock'
GROUP = grp.getgrnam('rai-ollama-client').gr_gid
CMD = ['/usr/bin/node', '/opt/rai-ollama/relay.mjs']
SAMPLE = {'model': MODEL, 'prompt': '  țară \n', 'params': {'maxTokens': 8, 'temperature': 0.7, 'topP': 0.9}}


class Mock(BaseHTTPRequestHandler):
    digest = DIGEST
    calls = []

    def do_GET(self):
        self.calls.append(self.path)
        assert self.path == '/api/tags'
        self.send_response(200)
        self.end_headers()
        self.wfile.write(json.dumps({'models': [{'name': MODEL, 'digest': self.digest,
            'details': {'family': 'llama', 'quantization_level': 'Q5_K_M'}}]}).encode())

    def do_POST(self):
        self.calls.append(self.path)
        assert self.path == '/api/generate'
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        assert body == {'model': MODEL, 'prompt': SAMPLE['prompt'], 'raw': True, 'stream': True,
                       'options': {'num_ctx': 4096, 'num_predict': 8, 'temperature': 0.7, 'top_p': 0.9, 'num_thread': 2}}
        self.send_response(200)
        self.send_header('Content-Type', 'application/x-ndjson')
        self.end_headers()
        for frame in [{'response': ' test', 'done': False},
                      {'response': '', 'done': True, 'done_reason': 'stop', 'eval_count': 1}]:
            self.wfile.write(json.dumps(dict(model=MODEL, **frame)).encode() + b'\n')

    def log_message(self, *args):
        pass


def exchange(payload):
    with socket.socket(socket.AF_UNIX) as client:
        client.settimeout(5)
        client.connect(PATH)
        client.sendall(json.dumps(payload).encode() + b'\n')
        with client.makefile('rb') as stream:
            return [json.loads(line) for line in stream]


def start(**overrides):
    env = dict(line.split('=', 1) for line in Path('/etc/rai-ollama.conf').read_text().splitlines())
    env.update(overrides)
    # exec preserves PID and fd 3, like systemd. Run as an unprivileged UID with no group access.
    return subprocess.Popen(['/bin/sh', '-c', 'export LISTEN_PID=$$; exec "$@"', 'relay', *CMD],
        pass_fds=(3,), env={**env, 'LISTEN_FDS': '1'}, user=65534, group=65534, extra_groups=[],
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT)


def stop(process):
    process.terminate()
    log, _ = process.communicate(timeout=5)
    assert log == b'', log


def check_permissions():
    for groups in [[], [GROUP]]:
        proc = subprocess.run([sys.executable, '-B', '/test.py', 'client'], user=10001, group=10001,
                              extra_groups=groups, timeout=8)
        assert proc.returncode == (0 if groups else 13)


if sys.argv[1:] == ['client']:
    try:
        assert exchange({'discover': True})[0]['installed']['digest'] == DIGEST
    except PermissionError:
        sys.exit(13)
    sys.exit(0)

assert subprocess.check_output([CMD[0], '-v']).strip() == b'v18.19.1'
unit = Path('/etc/systemd/system/rai-ollama.service').read_text()
assert 'ExecStart=' + ' '.join(CMD) + '\n' in unit
assert {p.name for p in Path.cwd().iterdir()} == {'relay.mjs'}
assert subprocess.run(CMD, capture_output=True, timeout=4).returncode != 0
with socket.socket() as tcp:
    assert tcp.fileno() == 3
    tcp.bind(('127.0.0.1', 0))
    tcp.listen()
    assert start().wait(timeout=5) != 0
print('PASS Node 18.19.1: no activation and inherited TCP rejected')

with socket.socket(socket.AF_UNIX) as listener:
    assert listener.fileno() == 3
    Path(PATH).parent.mkdir(mode=0o755, exist_ok=True)
    listener.bind(PATH)
    os.chown(PATH, 0, GROUP)
    os.chmod(PATH, 0o660)
    listener.listen(8)
    assert start(RAI_OLLAMA_DIGEST='a' * 64).wait(timeout=5) != 0
    with ThreadingHTTPServer(('127.0.0.1', 11434), Mock) as mock:
        threading.Thread(target=mock.serve_forever, daemon=True).start()
        process = start()
        try:
            check_permissions()
            status = Path(f'/proc/{process.pid}/status').read_text()
            assert 'CapEff:\t0000000000000000' in status and 'NoNewPrivs:\t1' in status
            info = exchange({'discover': True})[0]
            if sys.argv[1:] == ['shared']:
                print('READY', flush=True)
                time.sleep(45)
                sys.exit(0)
            assert not info['enabled'] and info['installed']['digest'] == DIGEST
            assert exchange(SAMPLE) == [{'error': 'denied'}]
            assert '/api/generate' not in Mock.calls
        finally:
            stop(process)
        print('PASS fd 3, UID 10001 group required, pinned discovery, disabled default')
        process = start(RAI_RELAY_ALLOW_GENERATION='true')
        try:
            assert exchange({'discover': True})[0]['installed']['digest'] == DIGEST
            Mock.digest = 'a' * 64
            assert exchange(SAMPLE) == [{'error': 'missing'}]
            assert exchange({'discover': True})[0]['installed'] is None
            assert '/api/generate' not in Mock.calls
            Mock.digest = DIGEST
            frames = exchange(SAMPLE)
            assert frames == [{'response': ' test', 'done': False},
                              {'response': '', 'done': True, 'done_reason': 'stop', 'eval_count': 1}]
            assert Mock.calls[-2:] == ['/api/tags', '/api/generate'] and Mock.calls.count('/api/generate') == 1
        finally:
            stop(process)
            mock.shutdown()
        print('PASS changed tag denied before POST, matching digest streamed only from isolated mock; empty relay logs')
