"""Linux Docker --network none only. Simulate systemd fd 3, not the VPS."""
import json
import os
from pathlib import Path
import socket
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

if not Path('/.dockerenv').exists() or os.listdir('/sys/class/net') != ['lo']:
    raise SystemExit('Requires isolated Docker network none')

MODEL = 'rai-robaselm-125m-q5:latest'
DIGEST = 'd' * 64
PATH = '/tmp/test.sock'


class Mock(BaseHTTPRequestHandler):
    def do_GET(self):
        assert self.path == '/api/tags'
        self.send_response(200)
        self.end_headers()
        self.wfile.write(json.dumps({'models': [{'name': MODEL, 'digest': DIGEST,
            'details': {'family': 'llama', 'quantization_level': 'Q5_K_M'}}]}).encode())

    def log_message(self, *args):
        pass


def exchange(payload):
    with socket.socket(socket.AF_UNIX) as client:
        client.settimeout(4)
        client.connect(PATH)
        client.sendall(json.dumps(payload).encode() + b'\n')
        return json.loads(client.makefile('rb').readline())


with socket.socket(socket.AF_UNIX) as listener:
    assert listener.fileno() == 3
    listener.bind(PATH)
    listener.listen()
    with ThreadingHTTPServer(('127.0.0.1', 11434), Mock) as mock:
        threading.Thread(target=mock.serve_forever, daemon=True).start()
        process = subprocess.Popen(['sh', '-c', 'export LISTEN_PID=$$; exec node deploy/ollama-relay.ts'],
            pass_fds=(3,), env={'PATH': os.environ['PATH'], 'LISTEN_FDS': '1', 'RAI_OLLAMA_DIGEST': DIGEST})
        try:
            info = exchange({'discover': True})
            assert info['enabled'] is False and info['installed']['digest'] == DIGEST
            assert exchange({'model': MODEL, 'prompt': 'test', 'params': {'maxTokens': 8,
                'temperature': 0.7, 'topP': 0.9}}) == {'error': 'denied'}
            print('PASS: Linux inherited Unix socket, discovery allowed and generation disabled')
        finally:
            process.terminate()
            process.wait(timeout=5)
            mock.shutdown()
