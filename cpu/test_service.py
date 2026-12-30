import json
import os
import socket
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
import service

REQUEST = {'model': service.MODEL, 'prompt': ' hello ', 'params': {'temperature': 0, 'topP': 0.9, 'maxTokens': 8}}


class TestCPU(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import torch
        from tokenizers import Tokenizer, models, pre_tokenizers
        from transformers import Qwen3Config, Qwen3ForCausalLM, PreTrainedTokenizerFast
        torch.manual_seed(17)
        raw = Tokenizer(models.WordLevel({'[PAD]': 0, '[UNK]': 1, 'hello': 2, 'world': 3}, unk_token='[UNK]'))
        raw.pre_tokenizer = pre_tokenizers.Whitespace()
        tok = PreTrainedTokenizerFast(tokenizer_object=raw, pad_token='[PAD]', unk_token='[UNK]')
        config = Qwen3Config(vocab_size=4, hidden_size=16, num_hidden_layers=1, num_attention_heads=2,
                             num_key_value_heads=1, head_dim=8, intermediate_size=32, eos_token_id=None)
        cls.temp = tempfile.TemporaryDirectory()
        cls.path = cls.temp.name + '/test.sock'
        cls.server = service.Server(cls.path, (tok, Qwen3ForCausalLM(config).eval()))
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.temp.cleanup()

    def connect(self, request):
        s = socket.socket(socket.AF_UNIX)
        s.settimeout(12)
        s.connect(self.path)
        s.sendall(json.dumps(request).encode() + b'\n')
        return s

    def frames(self, request):
        with self.connect(request) as s, s.makefile('rb') as f:
            return [json.loads(line) for line in f]

    def test_limits(self):
        self.assertEqual(os.getuid(), 10001)
        for key, value in [('temperature', None), ('temperature', 3), ('maxTokens', 129), ('maxTokens', True),
                           ('topP', -1), ('seed', -1), ('url', 'invalid')]:
            self.assertEqual(self.frames(dict(REQUEST, params=dict(REQUEST['params'], **{key: value}))), [{'error': 'invalid'}])
        for text in [' ', 'x'*8001, 'hello '*513]:
            self.assertEqual(self.frames(dict(REQUEST, prompt=text)), [{'error': 'invalid'}])
        self.assertFalse(service.valid(dict(REQUEST, model='other')))
        with self.assertRaises(OSError):
            service.load()

    def test_tiny_qwen(self):
        for t in [0, 0.7]:
            data = dict(REQUEST, params=dict(REQUEST['params'], temperature=t, seed=1))
            frames = self.frames(data)
            self.assertEqual(frames[-1], {'finish': 'length', 'tokens': 8})
            self.assertTrue(any('delta' in frame for frame in frames))
            self.assertEqual(self.frames(data), frames)

    def test_stop_and_busy(self):
        started, stopped = threading.Event(), threading.Event()

        def slow(engine, data, emit, cancelled):
            started.set()
            while not cancelled():
                time.sleep(0.01)
            stopped.set()

        with patch.object(service, 'generate', slow):
            with self.connect(REQUEST):
                self.assertTrue(started.wait(2))
                self.assertEqual(self.frames(REQUEST), [{'error': 'busy'}])
                self.assertEqual(self.frames({'health': True}), [service.READY])
            self.assertTrue(stopped.wait(2))

    def test_failure(self):
        with patch.object(service, 'generate', side_effect=RuntimeError('private')):
            self.assertEqual(self.frames(REQUEST), [])
