"""Loopback HTTP Policy Decision Point (PDP) for the G5 validator.

This is a local, stdlib-only adapter around :class:`ToolCallValidator`. It lets
the Node gateway (and local integration tools) validate Ollama/OpenAI-shaped
tool calls without spawning a Python process per request.

It is a decision service only: it never executes tools and does not enforce a
decision. The enforcement point remains the future tool wrapper/executor.

The server is bound to loopback only and is intended as a local/diagnostic
adapter. It has no authentication and no connection/rate limit; do not expose it
beyond 127.0.0.1.
"""

from __future__ import annotations

import argparse
import json
import sys
import threading
from dataclasses import asdict
from enum import StrEnum
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from .tool_call_validator import (
    ALLOW,
    DENY,
    ToolCallValidator,
    ValidationLimits,
    loads_strict_json,
)

DEFAULT_HOST = '127.0.0.1'
DEFAULT_PORT = 8799
MAX_BODY_BYTES = 2_000_000
MAX_DRAIN_BYTES = 16 * 1024 * 1024
DEFAULT_POLICY_PATH = Path(__file__).resolve().parent / 'examples' / 'demo_policy.json'
JSON_CONTENT_TYPE = 'application/json; charset=utf-8'
ALLOWED_HOSTS = frozenset({'127.0.0.1', 'localhost', '::1'})


class PdpRoute(StrEnum):
    HEALTH = '/health'
    POLICY = '/policy'
    VALIDATE = '/validate'
    VALIDATE_BATCH = '/validate_tool_calls'


class PdpErrorCode(StrEnum):
    NOT_FOUND = 'not_found'
    INVALID_JSON = 'invalid_json_body'
    BODY_SIZE_LIMIT = 'body_size_limit'
    INVALID_REQUEST = 'invalid_request'
    BODY_NOT_OBJECT = 'body_must_be_object'
    INVALID_TOOL_CALLS = 'invalid_tool_calls'
    PDP_ERROR = 'pdp_error'
    PDP_INTERNAL_ERROR = 'pdp_internal_error'


class PdpService(StrEnum):
    NAME = 'rai-tool-guard-pdp'
    VERSION = '0.1'


def load_policy(path: str | Path | None = None) -> dict[str, Any]:
    policy_path = Path(path) if path is not None else DEFAULT_POLICY_PATH
    with policy_path.open('r', encoding='utf-8') as handle:
        policy = json.load(handle)
    if not isinstance(policy, dict):
        raise ValueError('Policy file must contain a JSON object of tool schemas.')
    return policy


def validate_one(
    validator: ToolCallValidator, tool_name: Any, arguments: Any
) -> dict[str, Any]:
    if isinstance(arguments, str):
        result = validator.validate_json(tool_name, arguments)
    else:
        result = validator.validate(tool_name, arguments)
    return result.to_dict()


def extract_calls(payload: Any) -> tuple[list[tuple[str, Any, Any]] | None, str | None]:
    if not isinstance(payload, dict):
        return None, PdpErrorCode.BODY_NOT_OBJECT

    raw_calls = payload.get('tool_calls')
    if raw_calls is None and isinstance(payload.get('message'), dict):
        raw_calls = payload['message'].get('tool_calls')
    if not isinstance(raw_calls, list) or len(raw_calls) == 0:
        return None, PdpErrorCode.INVALID_TOOL_CALLS

    calls: list[tuple[str, Any, Any]] = []
    for index, call in enumerate(raw_calls):
        if not isinstance(call, dict):
            return None, f'tool_calls[{index}] must be an object'
        function = call.get('function', call)
        if not isinstance(function, dict):
            return None, f'tool_calls[{index}].function must be an object'
        call_id = call.get('id') or function.get('id') or f'call_{index}'
        calls.append((str(call_id), function.get('name'), function.get('arguments')))
    return calls, None


def create_handler(
    validator: ToolCallValidator,
    limits: ValidationLimits,
    policy_document: dict[str, Any],
) -> type[BaseHTTPRequestHandler]:
    class PDPHandler(BaseHTTPRequestHandler):
        server_version = f'{PdpService.NAME}/{PdpService.VERSION}'
        protocol_version = 'HTTP/1.1'

        def log_message(self, fmt: str, *args: Any) -> None:
            # Access logs contain the request line only, never bodies/arguments.
            sys.stderr.write(f'[tool-guard-pdp] {self.address_string()} {fmt % args}\n')

        def _send_json(
            self, status: HTTPStatus, body: dict[str, Any], *, close: bool = False
        ) -> None:
            encoded = json.dumps(body, ensure_ascii=False).encode('utf-8')
            self.send_response(status)
            self.send_header('Content-Type', JSON_CONTENT_TYPE)
            self.send_header('Content-Length', str(len(encoded)))
            self.send_header('Cache-Control', 'no-store')
            if close:
                self.send_header('Connection', 'close')
            self.end_headers()
            self.wfile.write(encoded)

        def _read_json(self) -> Any:
            try:
                length = int(self.headers.get('Content-Length', '0'))
            except ValueError as exc:
                raise ValueError(PdpErrorCode.INVALID_REQUEST) from exc
            if length <= 0 or length > MAX_BODY_BYTES:
                if length > MAX_BODY_BYTES:
                    # Drain the declared body (bounded) so a clean close does not
                    # reset the response on Windows before the client reads it.
                    remaining = min(length, MAX_DRAIN_BYTES)
                    while remaining > 0:
                        chunk = self.rfile.read(min(remaining, 64 * 1024))
                        if not chunk:
                            break
                        remaining -= len(chunk)
                raise ValueError(PdpErrorCode.BODY_SIZE_LIMIT)
            raw = self.rfile.read(length)
            try:
                text = raw.decode('utf-8')
            except UnicodeDecodeError:
                raise
            try:
                return loads_strict_json(text)
            except RecursionError as exc:
                raise json.JSONDecodeError('JSON nesting too deep.', text, 0) from exc
            except json.JSONDecodeError:
                raise
            except ValueError as exc:
                raise json.JSONDecodeError(str(exc), text, 0) from exc

        def do_GET(self) -> None:  # noqa: N802 - stdlib API
            path = urlsplit(self.path).path
            if path == PdpRoute.HEALTH:
                self._send_json(
                    HTTPStatus.OK,
                    {'status': 'ok', 'service': PdpService.NAME},
                )
                return
            if path == PdpRoute.POLICY:
                self._send_json(
                    HTTPStatus.OK,
                    {'policy': policy_document, 'limits': asdict(limits)},
                )
                return
            self._send_json(HTTPStatus.NOT_FOUND, {'error': PdpErrorCode.NOT_FOUND})

        def do_POST(self) -> None:  # noqa: N802 - stdlib API
            path = urlsplit(self.path).path
            if path not in (PdpRoute.VALIDATE, PdpRoute.VALIDATE_BATCH):
                self._send_json(HTTPStatus.NOT_FOUND, {'error': PdpErrorCode.NOT_FOUND})
                return
            try:
                payload = self._read_json()
            except (UnicodeDecodeError, json.JSONDecodeError):
                self._send_json(
                    HTTPStatus.BAD_REQUEST,
                    {'error': PdpErrorCode.INVALID_JSON},
                )
                return
            except ValueError as exc:
                if str(exc) == PdpErrorCode.BODY_SIZE_LIMIT:
                    # The body was rejected before being read, so close the
                    # connection rather than risk a corrupted keep-alive channel.
                    self.close_connection = True
                    self._send_json(
                        HTTPStatus.REQUEST_ENTITY_TOO_LARGE,
                        {'error': PdpErrorCode.BODY_SIZE_LIMIT},
                        close=True,
                    )
                else:
                    self._send_json(
                        HTTPStatus.BAD_REQUEST,
                        {'error': PdpErrorCode.INVALID_REQUEST},
                    )
                return

            if not isinstance(payload, dict):
                self._send_json(
                    HTTPStatus.BAD_REQUEST,
                    {'error': PdpErrorCode.BODY_NOT_OBJECT},
                )
                return

            try:
                if path == PdpRoute.VALIDATE:
                    result = validate_one(
                        validator, payload.get('tool'), payload.get('arguments')
                    )
                    self._send_json(HTTPStatus.OK, {'result': result})
                    return

                calls, error = extract_calls(payload)
                if error is not None or calls is None:
                    self._send_json(
                        HTTPStatus.BAD_REQUEST,
                        {
                            'error': error or PdpErrorCode.INVALID_TOOL_CALLS,
                            'decision': DENY,
                        },
                    )
                    return

                results: list[dict[str, Any]] = []
                for call_id, name, arguments in calls:
                    try:
                        decision = validate_one(validator, name, arguments)
                    except Exception as exc:  # fail closed at the PDP boundary
                        decision = {
                            'decision': DENY,
                            'tool': None,
                            'code': PdpErrorCode.PDP_ERROR,
                            'reason': f'Validator error: {type(exc).__name__}',
                            'field': None,
                        }
                    decision['call_id'] = call_id
                    results.append(decision)

                # An empty batch must not become ALLOW via vacuous truth.
                if not results:
                    self._send_json(
                        HTTPStatus.BAD_REQUEST,
                        {
                            'decision': DENY,
                            'error': PdpErrorCode.INVALID_TOOL_CALLS,
                        },
                    )
                    return

                allowed = all(item['decision'] == ALLOW for item in results)
                self._send_json(
                    HTTPStatus.OK,
                    {'decision': ALLOW if allowed else DENY, 'results': results},
                )
            except Exception as exc:  # never crash the connection on a request
                self._send_json(
                    HTTPStatus.INTERNAL_SERVER_ERROR,
                    {
                        'decision': DENY,
                        'code': PdpErrorCode.PDP_INTERNAL_ERROR,
                        'error': type(exc).__name__,
                    },
                )

    return PDPHandler


def create_server(
    policy: dict[str, Any] | None = None,
    *,
    host: str = DEFAULT_HOST,
    port: int = DEFAULT_PORT,
    limits: ValidationLimits | None = None,
) -> ThreadingHTTPServer:
    policy_document = policy if policy is not None else load_policy()
    effective_limits = limits or ValidationLimits()
    validator = ToolCallValidator(policy_document, limits=effective_limits)
    handler = create_handler(validator, effective_limits, policy_document)
    return ThreadingHTTPServer((host, port), handler)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description='RAI Tool Guard validator PDP')
    parser.add_argument('--host', default=DEFAULT_HOST, help='Loopback bind host')
    parser.add_argument('--port', type=int, default=DEFAULT_PORT, help='Loopback TCP port')
    parser.add_argument('--policy', default=str(DEFAULT_POLICY_PATH), help='Trusted policy JSON')
    args = parser.parse_args(argv)

    if args.host not in ALLOWED_HOSTS:
        print('Refusing to bind a non-loopback host.', file=sys.stderr)
        return 2

    policy = load_policy(args.policy)
    server = create_server(policy, host=args.host, port=args.port)
    print(f'[tool-guard-pdp] listening on http://{args.host}:{args.port}', flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
