"""Tests for the loopback Tool Guard PDP adapter."""

from __future__ import annotations

import json
import threading
import unittest
import urllib.error
import urllib.request
from http import HTTPStatus
from typing import Any

from tools.tool_call_validator.pdp import (
    MAX_BODY_BYTES,
    PdpErrorCode,
    PdpRoute,
    create_server,
    extract_calls,
)


class TestPDP(unittest.TestCase):
    server = None
    thread: threading.Thread | None = None
    base_url = ''

    @classmethod
    def setUpClass(cls) -> None:
        cls.server = create_server(port=0)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.base_url = f'http://127.0.0.1:{cls.server.server_port}'

    @classmethod
    def tearDownClass(cls) -> None:
        if cls.server is not None:
            cls.server.shutdown()
            cls.server.server_close()
        if cls.thread is not None:
            cls.thread.join(timeout=2)

    def request(
        self,
        method: str,
        path: PdpRoute | str,
        body: Any = None,
        *,
        raw: bytes | None = None,
        content_type: str = 'application/json',
    ) -> tuple[int, Any]:
        data: bytes | None
        if raw is not None:
            data = raw
        elif body is not None:
            data = json.dumps(body, ensure_ascii=False).encode('utf-8')
        else:
            data = None
        request = urllib.request.Request(
            self.base_url + str(path),
            data=data,
            method=method,
            headers={'Content-Type': content_type},
        )
        try:
            with urllib.request.urlopen(request, timeout=5) as response:
                return response.status, json.loads(response.read().decode('utf-8'))
        except urllib.error.HTTPError as error:
            return error.code, json.loads(error.read().decode('utf-8'))

    def test_health_and_policy(self) -> None:
        status, payload = self.request('GET', PdpRoute.HEALTH)
        self.assertEqual(status, HTTPStatus.OK)
        self.assertEqual(payload['status'], 'ok')

        status, payload = self.request('GET', PdpRoute.POLICY)
        self.assertEqual(status, HTTPStatus.OK)
        self.assertIn('get_weather', payload['policy'])
        self.assertIn('max_depth', payload['limits'])

    def test_validate_object_and_json_string(self) -> None:
        status, payload = self.request(
            'POST',
            PdpRoute.VALIDATE,
            {'tool': 'get_weather', 'arguments': {'city': 'Bucharest', 'units': 'celsius'}},
        )
        self.assertEqual(status, HTTPStatus.OK)
        self.assertEqual(payload['result']['decision'], 'ALLOW')

        status, payload = self.request(
            'POST',
            PdpRoute.VALIDATE,
            {'tool': 'get_weather', 'arguments': '{"city":"Bucharest"}'},
        )
        self.assertEqual(status, HTTPStatus.OK)
        self.assertEqual(payload['result']['decision'], 'ALLOW')

        status, payload = self.request(
            'POST',
            PdpRoute.VALIDATE,
            {'tool': 'get_weather', 'arguments': '{"city":"A","city":"B"}'},
        )
        self.assertEqual(status, HTTPStatus.OK)
        self.assertEqual(payload['result']['code'], 'invalid_json')

    def test_validate_batch_and_fail_closed_results(self) -> None:
        status, payload = self.request(
            'POST',
            PdpRoute.VALIDATE_BATCH,
            {
                'tool_calls': [
                    {
                        'id': 'call_ok',
                        'function': {
                            'name': 'search_docs',
                            'arguments': {'query': 'gpu memory', 'limit': 3},
                        },
                    },
                    {
                        'id': 'call_bad',
                        'function': {'name': 'delete_everything', 'arguments': {}},
                    },
                ]
            },
        )
        self.assertEqual(status, HTTPStatus.OK)
        self.assertEqual(payload['decision'], 'DENY')
        self.assertEqual([item['call_id'] for item in payload['results']], ['call_ok', 'call_bad'])
        self.assertEqual(payload['results'][0]['decision'], 'ALLOW')
        self.assertEqual(payload['results'][1]['code'], 'unknown_tool')

    def test_malformed_and_oversized_bodies(self) -> None:
        status, payload = self.request('POST', PdpRoute.VALIDATE, raw=b'{not json')
        self.assertEqual(status, HTTPStatus.BAD_REQUEST)
        self.assertEqual(payload['error'], PdpErrorCode.INVALID_JSON)

        oversized = b'{"tool":"x","arguments":"' + b'a' * (MAX_BODY_BYTES + 10) + b'"}'
        status, payload = self.request('POST', PdpRoute.VALIDATE, raw=oversized)
        self.assertEqual(status, HTTPStatus.REQUEST_ENTITY_TOO_LARGE)
        self.assertEqual(payload['error'], PdpErrorCode.BODY_SIZE_LIMIT)

    def test_duplicate_object_keys_are_rejected_before_a_decision(self) -> None:
        status, payload = self.request(
            'POST',
            PdpRoute.VALIDATE,
            raw=b'{"tool":"get_weather","arguments":{"city":"A","city":"Bucharest"}}',
        )
        self.assertEqual(status, HTTPStatus.BAD_REQUEST)
        self.assertEqual(payload['error'], PdpErrorCode.INVALID_JSON)
        self.assertNotIn('decision', payload)

    def test_empty_batch_is_rejected(self) -> None:
        status, payload = self.request(
            'POST',
            PdpRoute.VALIDATE_BATCH,
            {'tool_calls': []},
        )
        self.assertEqual(status, HTTPStatus.BAD_REQUEST)
        self.assertEqual(payload['error'], PdpErrorCode.INVALID_TOOL_CALLS)
        self.assertEqual(payload.get('decision'), 'DENY')

        calls, error = extract_calls({'tool_calls': []})
        self.assertIsNone(calls)
        self.assertEqual(error, PdpErrorCode.INVALID_TOOL_CALLS)

    def test_extract_calls_accepts_message_wrapper(self) -> None:
        calls, error = extract_calls(
            {'message': {'tool_calls': [{'function': {'name': 'ping', 'arguments': {}}}]}}
        )
        self.assertIsNone(error)
        self.assertIsNotNone(calls)
        assert calls is not None
        self.assertEqual(calls[0][1], 'ping')


if __name__ == '__main__':
    unittest.main()
