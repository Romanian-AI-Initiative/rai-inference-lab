# Deterministic Agent Tool-Call Validator

`tools/tool_call_validator/` is a standalone Python package for validating
proposed agent tool calls **before execution**. It is a pure, offline policy
gate: it never executes tools, touches the filesystem or network, or calls
external services.

## Scope and non-goals

The validator enforces an approved-tool allowlist, strict JSON-like argument
schemas, configurable structural limits and default-deny decisions with a
structured result. It returns a deterministic `ALLOW` or `DENY` for the same
input and configuration.

It is **not** an authorisation system and does not make an approved tool safe.
An `ALLOW` means only that the proposed call is on the allowlist and matches its
schema. Callers and executors must still enforce tool-specific path, URL,
command and permission policy, and must execute the exact validated object
without mutation or reparsing. Invalid validator configuration raises
`ValueError` at construction; malformed runtime tool calls never raise and
return `DENY` instead.

## Usage

```python
from tools.tool_call_validator import ToolCallValidator, ValidationLimits

validator = ToolCallValidator(
    tools={
        'search_docs': {
            'required': ['query'],
            'properties': {
                'query': {
                    'type': 'string',
                    'min_length': 1,
                    'max_length': 200,
                    'pattern': r'[a-z0-9 ]+',
                },
                'limit': {'type': 'integer', 'minimum': 1, 'maximum': 10},
                'mode': {'type': 'string', 'enum': ['fast', 'accurate']},
            },
        },
    },
    limits=ValidationLimits(max_depth=8, max_string_length=512),
)

result = validator.validate('search_docs', {'query': 'agent tools', 'limit': 5})
if not result.allowed:
    print(result.code, result.reason, result.field)

print(result.to_dict())
# {'decision': 'ALLOW', 'tool': 'search_docs', 'code': 'allowed',
#  'reason': 'Tool call matches the approved schema.', 'field': None}
```

### Validating raw JSON text

Agent frameworks deliver `arguments` as a JSON **string**. `validate_json`
performs the single strict decode and then applies the same structural and
schema checks:

```python
result = validator.validate_json(
    'search_docs',
    '{"query": "agent tools", "limit": 5}',
)
```

The strict parser rejects malformed or lenient JSON (comments, trailing commas,
single quotes, unquoted keys), **duplicate object keys** (RFC 8259 leaves their
meaning unpredictable; I-JSON forbids them) and the `NaN`/`Infinity`/
`-Infinity` constants. Parse failures return a `DENY` with code `invalid_json`
and never raise. A non-string `raw_arguments` value is rejected before decoding
with code `invalid_arguments` (field `arguments`), matching the object API's
input-type rule. Tool-name resolution happens before decoding, so an unknown
tool is reported without parsing its arguments. Callers should execute the
decoded object that was validated rather than re-parsing the text.
`validate_json` accepts a `str`; HTTP callers should decode and size-cap request
bytes at the transport layer before extracting the `arguments` string.

`ValidationResult` has `decision` (`ALLOW` or `DENY`), `tool`, stable `code`,
short generic `reason`, optional `field` path (for example `arguments.query` or
`arguments.filters.tags[0]`), and `to_dict()`. Reason strings never echo raw
argument values.

## Input contract

- `tool_name` must be a non-empty exact string matching an allowlisted tool name.
  Matching is exact: no trimming, case folding or fuzzy matching. Names longer
  than `max_tool_name_length` or containing non-printable characters (control
  characters, ANSI escapes, line/paragraph separators, format controls or
  unpaired surrogates) are denied with `invalid_tool_name` and are not echoed
  back in the result.
- `arguments` must be a plain Python `dict` containing only JSON-compatible
  Python values: exact `dict`, `list`, `str`, `int`, finite `float`, `bool` and
  `None`. Dict keys must be strings. Subclasses, cycles, sets, tuples, bytes,
  non-finite floats, unpaired Unicode surrogates and custom objects are denied.
- **Integers** are bounded to the JavaScript-safe range `±(2^53 - 1)` by default
  (`max_integer_abs`). A Python integer outside that range is denied with
  `limit_exceeded`, because a Node gateway's `JSON.parse` would round it and the
  tool could execute a different number than the one approved. Carry large
  identifiers or account numbers as JSON strings, or set `max_integer_abs=None`
  for a Python-only call path that never crosses a JSON-number boundary.
- The keys `__proto__`, `constructor` and `prototype` are always denied with
  code `reserved_key`, even when present in a valid-looking object; schemas that
  declare these names are rejected at construction. This blocks
  prototype-pollution / constructor-gadget keys at the Node.js boundary.
- Unpaired Unicode surrogates (`U+D800`–`U+DFFF`) are denied because they are not
  valid UTF-8/JSON scalars. Ordinary Unicode (including emoji and both
  precomposed and decomposed text) is accepted; string length counts code
  points, not UTF-8 bytes.
- The tool schema configuration is trusted, source-controlled policy. Every
  schema keyword is validated at construction; unknown keywords are rejected so
  a typo cannot silently disable a constraint. Schema property names must be
  non-empty printable strings no longer than `max_string_length`, and the
  reserved keys cannot be declared as properties.

## Limit configuration

`ValidationLimits` fields. Count/length fields are positive integers and also
have hard upper bounds, so a large configuration value cannot silently disable a
limit; `max_integer_abs` may be `None` to opt out of the integer range check.

| Field | Default | Meaning |
| --- | --- | --- |
| `max_depth` | `8` | Maximum node depth; the root object is depth 1 and every container **and scalar leaf** counts. Hard max `64`. |
| `max_object_keys` | `32` | Maximum keys in any one object (hard max `10000`). |
| `max_array_items` | `32` | Maximum items in any one array (hard max `100000`). |
| `max_string_length` | `512` | Maximum length of any string value or object key, in code points (hard max `1000000`). |
| `max_total_nodes` | `256` | Maximum total containers and scalars in the arguments value (hard max `1000000`). |
| `max_tool_name_length` | `128` | Maximum tool-name length before allowlist lookup (hard max `1024`). |
| `max_json_length` | `1000000` | Maximum length of a JSON string passed to `validate_json` (hard max `10000000`). |
| `max_integer_abs` | `2^53 - 1` | Maximum absolute integer value; `None` allows arbitrary-precision Python ints. |

The structural limits bound the decoded value, while `max_json_length` bounds the
text before parsing. Apply an HTTP request body-size limit at the transport
layer as well, since parsing cost precedes the structural checks.

## Supported schemas

A tool schema is a mapping with `properties` (required; may be `{}`) and an
optional `required` list/tuple of property names. Any property not listed is
rejected. Property names must be non-empty printable strings no longer than
`max_string_length`.

Each property schema requires `type` and supports only the keywords listed here;
unknown keywords raise `ValueError`.

| `type` | Supported keywords |
| --- | --- |
| `string` | `min_length`, `max_length`, `pattern` (`re.fullmatch`), `enum` |
| `integer` | `minimum`, `maximum`, `enum` |
| `number` | `minimum`, `maximum`, `enum` (accepts int or finite float, not bool) |
| `boolean` | `enum` |
| `array` | `items` (required property schema), `min_items`, `max_items` |
| `object` | `properties` (required), `required` |
| `null` | none |

Patterns are matched with `re.fullmatch`, so `'abc\n'` does not match `abc$`.
No type coercion, defaults or implicit nullability are applied.

## Result codes and order

For `validate`, decisions are made in this deterministic order:

1. `invalid_tool_name` (non-string, empty, non-printable or over-length name)
   or `unknown_tool`
2. `invalid_arguments` (arguments not an object)
3. Structural pass: `limit_exceeded` (depth/width/node/string/integer-magnitude
   limits) or `invalid_arguments` (cycles, non-finite numbers, unsupported
   types, non-string keys, unpaired surrogates)
4. Schema checks: `reserved_key`, then `unexpected_property`, then
   `missing_required`, then properties in sorted-name order (`invalid_type`,
   `constraint_failed`), with array items in index order.

`validate_json` adds a strict decode before step 2: malformed or lenient JSON,
duplicate keys and non-finite constants return `invalid_json`; a non-string
`raw_arguments` value returns `invalid_arguments`. Tool-name resolution
(step 1) still happens first, so an unknown tool is reported without parsing
its arguments.

On success the result is `ALLOW` with code `allowed`. The full code set is
`allowed`, `invalid_tool_name`, `unknown_tool`, `invalid_json`,
`invalid_arguments`, `limit_exceeded`, `reserved_key`, `unexpected_property`,
`missing_required`, `invalid_type` and `constraint_failed`.

## Tests

The suite uses only the Python standard library (`unittest`). The first test
class contains the required ten call tests (five valid and five
invalid/malicious); additional classes cover boundary values, schema
configuration, nested paths, determinism/purity, strict JSON parsing, safe
integers, reserved keys, Unicode surrogates, non-printable tool/schema names,
the hard limit caps and the loopback PDP adapter — **49 test methods in
total**. Run from the repository root (Python 3.12 is the version used by the
CPU service in `cpu/Dockerfile` and is the version tested in CI):

```bash
npm run test:python
# or directly when python is on PATH:
python -B -X utf8 -m unittest discover -s tools/tool_call_validator -t . -p 'test_*.py' -v
python -B -X utf8 -m unittest tools/tool_call_validator/test_tool_call_validator.py -v
# or as a module:
python -B -X utf8 -m unittest tools.tool_call_validator.test_tool_call_validator -v
```

`npm run test:python` uses `scripts/run-python.mjs`, which finds `py -3`,
`python` or `python3` as appropriate for Windows, macOS and Linux, forces
UTF-8 mode and runs from the repository root. `-B` avoids writing
`__pycache__` files, and the repository `.gitignore` also ignores them.
Running the test file directly as a script
(`python tools/tool_call_validator/test_tool_call_validator.py`) is not
supported because the tests import the `tools` package; use one of the
invocations above. The workflow `.github/workflows/ci.yml` runs the Python
suite on Ubuntu, Windows and macOS with Python 3.12, and the Node suite on the
same three operating systems.

The repository-root `pyproject.toml` describes the distribution
`rai-tool-call-validator` (currently `0.1.0`, Python `>=3.12`, no runtime
dependencies), and `tools/tool_call_validator/py.typed` marks the package as
typed. The canonical import path remains `tools.tool_call_validator`.

## Live Tool Guard diagnostic (optional)

The validator remains a library first. For local UI/gateway integration, the
repository also includes a stdlib-only loopback PDP adapter:

```bash
npm run tool-guard:pdp
# equivalent to:
python -B -X utf8 -m tools.tool_call_validator.pdp \
  --policy tools/tool_call_validator/examples/demo_policy.json
```

It binds `127.0.0.1:8799` and exposes internal `/health`, `/policy`,
`/validate` and `/validate_tool_calls` routes. The Node gateway exposes only
two same-origin browser routes:

- `POST /api/tool-guard/validate` — validate one object or raw JSON call.
- `POST /api/tool-guard/probe` — ask direct HTTP Ollama for a tool call, then
  validate the returned call.

Start Ollama, the PDP, an inference-enabled gateway and the UI:

```bash
ollama serve
npm run tool-guard:pdp
RAI_GATEWAY_ENABLE_INFERENCE=true npm run gateway
npm run dev
```

Then open `http://localhost:5173/#/tool-guard`. On Windows PowerShell, set the
environment variable with `$env:RAI_GATEWAY_ENABLE_INFERENCE='true'` before
`npm run gateway`; on `cmd.exe`, use `set RAI_GATEWAY_ENABLE_INFERENCE=true`.

This panel is **shadow evaluation only**. It does not execute tools, and an
`ALLOW` is not enforcement. The future tool wrapper/executor remains the
Policy Enforcement Point and must re-validate the exact call before execution.
The production container sets `RAI_GATEWAY_TOOL_GUARD_PDP_URL=off` because its
runtime image intentionally contains neither Python nor this development PDP.

Coverage includes deterministic repeated results, input immutability, unknown
tools, missing/extra/reserved properties, type confusion (including
bool-for-integer and non-finite floats), `fullmatch` pattern behaviour, every
limit and its hard ceiling, the JavaScript-safe integer range, duplicate JSON
keys and non-finite constants through `validate_json`, lone surrogates,
non-printable tool and schema names, cycles, unsupported types and rejected
schema configurations.

## Open integration questions

Decisions for the G5 integration review — enforcement-point location,
single-parse/TOCTOU guarantees, fail-closed behaviour, integer/ID encoding,
reserved-key policy, Unicode/regex and schema sharing, semantic-check scope,
and Python packaging/namespace decisions — are listed with their implications in
[OPEN_QUESTIONS.md](OPEN_QUESTIONS.md). Those questions concern the future tool
executor/policy enforcement point; this module is the policy decision point
only and performs no execution.
