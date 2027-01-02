"""Deterministic pre-execution validation for agent tool calls.

This module is a pure, offline policy gate. It validates a proposed tool name and
JSON-like argument object against an approved-tool allowlist and strict schemas,
returning a structured ALLOW/DENY result. It never executes tools, performs
network or filesystem I/O, or calls external services.

Scope and non-goals:
- This is a syntactic allowlist/schema gate, not an authorisation system.
- An ALLOW decision does not make an approved tool safe: callers must still
  enforce tool-specific paths, URLs, commands and user/context permissions, and
  must execute the exact object that was validated without mutation or reparsing.
- Runtime input validation never raises for malformed tool calls; it returns a
  DENY result. Invalid validator configuration raises ValueError at construction.

Validation order (deterministic):
1. Tool name must be a non-empty, printable, length-bounded string on the
   allowlist.
2. Arguments must be a plain Python dict; validate_json first strict-parses a
   JSON string (rejecting duplicate keys and non-finite constants).
3. Arguments must be finite, acyclic JSON-compatible values within the
   structural and safe-integer limits; unpaired Unicode surrogates are rejected.
4. Arguments must satisfy the tool's strict schema. Reserved prototype keys and
   unexpected properties are rejected, missing required properties are rejected,
   then properties are validated in sorted-name order (array items in order).
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, field
import json
import math
import re
from typing import Any

__all__ = [
    'ALLOW',
    'DENY',
    'ToolCallValidator',
    'ValidationLimits',
    'ValidationResult',
]

ALLOW = 'ALLOW'
DENY = 'DENY'

_CODE_ALLOWED = 'allowed'
_CODE_INVALID_TOOL_NAME = 'invalid_tool_name'
_CODE_UNKNOWN_TOOL = 'unknown_tool'
_CODE_INVALID_ARGUMENTS = 'invalid_arguments'
_CODE_LIMIT_EXCEEDED = 'limit_exceeded'
_CODE_UNEXPECTED_PROPERTY = 'unexpected_property'
_CODE_MISSING_REQUIRED = 'missing_required'
_CODE_INVALID_TYPE = 'invalid_type'
_CODE_CONSTRAINT_FAILED = 'constraint_failed'
_CODE_INVALID_JSON = 'invalid_json'
_CODE_RESERVED_KEY = 'reserved_key'

_SUPPORTED_TYPES = frozenset(
    {'string', 'integer', 'number', 'boolean', 'array', 'object', 'null'}
)
_MAX_CONFIG_SCHEMA_DEPTH = 32
_MAX_LIMIT_DEPTH = 64
_MAX_LIMIT_OBJECT_KEYS = 10_000
_MAX_LIMIT_ARRAY_ITEMS = 100_000
_MAX_LIMIT_STRING_LENGTH = 1_000_000
_MAX_LIMIT_TOTAL_NODES = 1_000_000
_MAX_LIMIT_TOOL_NAME_LENGTH = 1_024
_MAX_LIMIT_JSON_LENGTH = 10_000_000

_DEFAULT_MAX_TOOL_NAME_LENGTH = 128
_DEFAULT_MAX_JSON_LENGTH = 1_000_000
# Number.MAX_SAFE_INTEGER (RFC 8259 only promises exact integer agreement within
# +/- (2**53 - 1)); larger Python ints are rounded by JavaScript JSON.parse.
_DEFAULT_MAX_INTEGER_ABS = 2**53 - 1

# Keys that must never be accepted as tool-call object properties. They are the
# canonical prototype-pollution / constructor-gadget names across the Node.js
# gateway <-> Python tool boundary used by this repository.
_RESERVED_KEYS = frozenset({'__proto__', 'constructor', 'prototype'})

# Matches unpaired Unicode surrogate code points (U+D800-U+DFFF), which are not
# valid Unicode scalar values and cannot be encoded to strict UTF-8. Built from
# code points (not a raw \u escape) so the range is interpreted by Python.
_SURROGATE_RE = re.compile('[\ud800-\udfff]')


@dataclass(frozen=True)
class ValidationLimits:
    """Configurable structural and interoperability limits for tool calls.

    The root arguments object counts as depth 1 and as one node. Every nested
    container and scalar counts as one node. ``max_string_length`` applies to
    string values and object keys, measured in Python code points.

    Every count/length limit has both a permissive default and a hard upper
    bound so a configuration typo cannot silently remove protection. Set
    ``max_integer_abs`` to ``None`` to allow arbitrary-precision Python integers
    (safe only when the call never crosses a JavaScript/JSON-number boundary).
    """

    max_depth: int = 8
    max_object_keys: int = 32
    max_array_items: int = 32
    max_string_length: int = 512
    max_total_nodes: int = 256
    max_tool_name_length: int = _DEFAULT_MAX_TOOL_NAME_LENGTH
    max_json_length: int = _DEFAULT_MAX_JSON_LENGTH
    max_integer_abs: int | None = _DEFAULT_MAX_INTEGER_ABS

    def __post_init__(self) -> None:
        _require_limit(self.max_depth, 'max_depth', maximum=_MAX_LIMIT_DEPTH)
        _require_limit(
            self.max_object_keys, 'max_object_keys', maximum=_MAX_LIMIT_OBJECT_KEYS
        )
        _require_limit(
            self.max_array_items, 'max_array_items', maximum=_MAX_LIMIT_ARRAY_ITEMS
        )
        _require_limit(
            self.max_string_length,
            'max_string_length',
            maximum=_MAX_LIMIT_STRING_LENGTH,
        )
        _require_limit(
            self.max_total_nodes, 'max_total_nodes', maximum=_MAX_LIMIT_TOTAL_NODES
        )
        _require_limit(
            self.max_tool_name_length,
            'max_tool_name_length',
            maximum=_MAX_LIMIT_TOOL_NAME_LENGTH,
        )
        _require_limit(
            self.max_json_length, 'max_json_length', maximum=_MAX_LIMIT_JSON_LENGTH
        )
        if self.max_integer_abs is not None:
            if (
                type(self.max_integer_abs) is not int
                or self.max_integer_abs < 1
            ):
                raise ValueError(
                    'max_integer_abs must be a positive integer or None.'
                )


@dataclass(frozen=True)
class ValidationResult:
    """Structured result for one proposed tool call."""

    decision: str
    tool: str | None
    code: str
    reason: str
    field: str | None = None

    @property
    def allowed(self) -> bool:
        return self.decision == ALLOW

    def to_dict(self) -> dict[str, str | None]:
        return {
            'decision': self.decision,
            'tool': self.tool,
            'code': self.code,
            'reason': self.reason,
            'field': self.field,
        }


@dataclass(frozen=True)
class _Issue:
    code: str
    reason: str
    field: str | None = None


@dataclass(frozen=True)
class _Schema:
    kind: str
    min_length: int | None = None
    max_length: int | None = None
    pattern: re.Pattern[str] | None = None
    minimum: int | float | None = None
    maximum: int | float | None = None
    enum: tuple[Any, ...] | None = None
    min_items: int | None = None
    max_items: int | None = None
    items: _Schema | None = None
    properties: Mapping[str, _Schema] = field(default_factory=dict)
    required: tuple[str, ...] = ()


class ToolCallValidator:
    """Validate proposed agent tool calls against an allowlist and schemas.

    ``tools`` is a trusted, source-controlled mapping of approved tool names to
    strict object schemas of the form::

        {
            'properties': {<name>: <property schema>, ...},  # required
            'required': [<name>, ...],                       # optional
        }

    Unknown schema keywords are rejected so a typo cannot silently disable a
    constraint. See ``tools/tool_call_validator/README.md`` for the supported
    property keywords.
    """

    def __init__(
        self,
        tools: Mapping[str, Any],
        *,
        limits: ValidationLimits | None = None,
    ) -> None:
        if not isinstance(tools, Mapping):
            raise ValueError('tools must be a mapping of tool names to schemas.')
        if limits is None:
            limits = ValidationLimits()
        elif not isinstance(limits, ValidationLimits):
            raise ValueError('limits must be a ValidationLimits instance.')

        compiled: dict[str, _Schema] = {}
        for tool_name, raw_schema in tools.items():
            if type(tool_name) is not str or not tool_name:
                raise ValueError('Tool names must be non-empty strings.')
            if len(tool_name) > limits.max_tool_name_length:
                raise ValueError(
                    'Tool name exceeds max_tool_name_length '
                    f'({limits.max_tool_name_length}).'
                )
            if not tool_name.isprintable():
                raise ValueError(
                    'Tool names must contain only printable characters.'
                )
            compiled[tool_name] = _compile_tool_schema(
                raw_schema, tool_name, limits
            )

        self._tools = compiled
        self._limits = limits

    def _resolve_tool(
        self, tool_name: object
    ) -> tuple[str, _Schema] | ValidationResult:
        """Resolve and validate a tool name, or return a DENY result."""
        if type(tool_name) is not str or not tool_name:
            return ValidationResult(
                DENY,
                None,
                _CODE_INVALID_TOOL_NAME,
                'Tool name must be a non-empty string.',
            )
        if len(tool_name) > self._limits.max_tool_name_length:
            # Do not echo or retain an oversized name in the result.
            return ValidationResult(
                DENY,
                None,
                _CODE_INVALID_TOOL_NAME,
                'Tool name exceeds the maximum allowed length.',
            )
        if not tool_name.isprintable():
            # Reject control/ANSI characters, format controls, line/paragraph
            # separators and unpaired surrogates before any echo or lookup.
            return ValidationResult(
                DENY,
                None,
                _CODE_INVALID_TOOL_NAME,
                'Tool name must contain only printable characters.',
            )
        schema = self._tools.get(tool_name)
        if schema is None:
            return ValidationResult(
                DENY,
                tool_name,
                _CODE_UNKNOWN_TOOL,
                'Tool is not on the approved allowlist.',
            )
        return tool_name, schema

    def validate(self, tool_name: object, arguments: object) -> ValidationResult:
        """Return a deterministic ALLOW or DENY result for a proposed call."""
        resolved = self._resolve_tool(tool_name)
        if isinstance(resolved, ValidationResult):
            return resolved
        name, schema = resolved
        return self._validate_arguments(name, schema, arguments)

    def validate_json(
        self, tool_name: object, raw_arguments: object
    ) -> ValidationResult:
        """Validate a call whose arguments are a strict JSON-encoded string.

        This is the boundary entry point for agent-framework ``arguments`` text.
        It performs the single strict decode (rejecting duplicate object keys
        and NaN/Infinity constants) and then applies the same structural and
        schema checks as :meth:`validate`. Parse failures are always DENY
        results, never exceptions. A non-string ``raw_arguments`` value is
        rejected before decoding with code ``invalid_arguments``. Callers
        should execute the decoded object that this decision was made against,
        without re-parsing it.
        """
        resolved = self._resolve_tool(tool_name)
        if isinstance(resolved, ValidationResult):
            return resolved
        name, schema = resolved

        if type(raw_arguments) is not str:
            return ValidationResult(
                DENY,
                name,
                _CODE_INVALID_ARGUMENTS,
                'JSON arguments must be a JSON-encoded string.',
                'arguments',
            )
        if len(raw_arguments) > self._limits.max_json_length:
            return ValidationResult(
                DENY,
                name,
                _CODE_LIMIT_EXCEEDED,
                'JSON arguments exceed the maximum encoded length.',
                'arguments',
            )
        try:
            arguments = loads_strict_json(raw_arguments)
        except (ValueError, RecursionError):
            return ValidationResult(
                DENY,
                name,
                _CODE_INVALID_JSON,
                'Arguments are not valid strict JSON; duplicate keys and '
                'non-finite constants are rejected.',
                'arguments',
            )
        return self._validate_arguments(name, schema, arguments)

    def _validate_arguments(
        self, name: str, schema: _Schema, arguments: object
    ) -> ValidationResult:
        if type(arguments) is not dict:
            return ValidationResult(
                DENY,
                name,
                _CODE_INVALID_ARGUMENTS,
                'Arguments must be a JSON object.',
                'arguments',
            )

        structure_issue = _check_structure(arguments, self._limits)
        if structure_issue is not None:
            return ValidationResult(
                DENY,
                name,
                structure_issue.code,
                structure_issue.reason,
                structure_issue.field,
            )

        schema_issue = _validate_object(arguments, schema, 'arguments')
        if schema_issue is not None:
            return ValidationResult(
                DENY,
                name,
                schema_issue.code,
                schema_issue.reason,
                schema_issue.field,
            )

        return ValidationResult(
            ALLOW,
            name,
            _CODE_ALLOWED,
            'Tool call matches the approved schema.',
        )


def _require_limit(
    value: object,
    name: str,
    *,
    minimum: int = 1,
    maximum: int | None = None,
) -> None:
    if (
        type(value) is not int
        or value < minimum
        or (maximum is not None and value > maximum)
    ):
        if maximum is None:
            raise ValueError(f'{name} must be an integer of at least {minimum}.')
        raise ValueError(
            f'{name} must be an integer between {minimum} and {maximum}.'
        )


def _reject_duplicate_json_keys(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    """``object_pairs_hook`` that rejects duplicate object names (I-JSON).

    RFC 8259 leaves duplicate-key behaviour unpredictable; strict recognition
    refuses the ambiguity instead of silently applying last-wins.
    """
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise ValueError('Duplicate JSON object key.')
        result[key] = value
    return result


def _reject_non_standard_json_constant(constant: str) -> None:
    """``parse_constant`` hook that rejects NaN/Infinity/-Infinity."""
    raise ValueError(f'Non-standard JSON constant: {constant}.')


def loads_strict_json(raw: str) -> Any:
    """Parse one JSON text, rejecting duplicate keys and non-finite constants.

    This is the only JSON decoder the validator and its loopback PDP use.
    Malformed JSON raises ``json.JSONDecodeError``. Duplicate keys and
    ``NaN``/``Infinity``/``-Infinity`` raise ``ValueError``.
    """
    return json.loads(
        raw,
        object_pairs_hook=_reject_duplicate_json_keys,
        parse_constant=_reject_non_standard_json_constant,
    )


def _optional_non_negative_int(
    raw: Mapping[str, Any], key: str, path: str
) -> int | None:
    if key not in raw:
        return None
    value = raw[key]
    if type(value) is not int or value < 0:
        raise ValueError(f"{path}: '{key}' must be a non-negative integer.")
    return value


def _finite_number(value: object) -> bool:
    if type(value) is int:
        return True
    if type(value) is float:
        return math.isfinite(value)
    return False


def _optional_bound(
    raw: Mapping[str, Any],
    key: str,
    path: str,
    *,
    integer_only: bool,
) -> int | float | None:
    if key not in raw:
        return None
    value = raw[key]
    if integer_only:
        if type(value) is not int:
            raise ValueError(f"{path}: '{key}' must be an integer.")
        return value
    if not _finite_number(value):
        raise ValueError(f"{path}: '{key}' must be a finite number.")
    return value


def _compile_enum(
    raw: Mapping[str, Any], kind: str, path: str
) -> tuple[Any, ...] | None:
    if 'enum' not in raw:
        return None
    raw_enum = raw['enum']
    if not isinstance(raw_enum, (list, tuple)) or not raw_enum:
        raise ValueError(f"{path}: 'enum' must be a non-empty list or tuple.")
    values = tuple(raw_enum)
    for item in values:
        if kind == 'string':
            valid = type(item) is str
        elif kind == 'integer':
            valid = type(item) is int
        elif kind == 'number':
            valid = _finite_number(item)
        elif kind == 'boolean':
            valid = type(item) is bool
        else:
            valid = False
        if not valid:
            raise ValueError(
                f"{path}: 'enum' values must match the declared property type."
            )
    return values


def _compile_property_schema(
    raw: Any,
    path: str,
    depth: int,
    limits: ValidationLimits,
) -> _Schema:
    if depth > _MAX_CONFIG_SCHEMA_DEPTH:
        raise ValueError(f'{path}: schema nesting exceeds the supported maximum.')
    if not isinstance(raw, Mapping):
        raise ValueError(f'{path}: property schema must be a mapping.')
    for key in raw:
        if type(key) is not str:
            raise ValueError(f'{path}: schema keywords must be strings.')
    keys = set(raw.keys())
    if 'type' not in keys:
        raise ValueError(f"{path}: property schema requires 'type'.")
    kind = raw['type']
    if type(kind) is not str or kind not in _SUPPORTED_TYPES:
        raise ValueError(f'{path}: unsupported property type.')

    allowed_by_kind: dict[str, set[str]] = {
        'string': {'type', 'min_length', 'max_length', 'pattern', 'enum'},
        'integer': {'type', 'minimum', 'maximum', 'enum'},
        'number': {'type', 'minimum', 'maximum', 'enum'},
        'boolean': {'type', 'enum'},
        'array': {'type', 'items', 'min_items', 'max_items'},
        'object': {'type', 'properties', 'required'},
        'null': {'type'},
    }
    unknown = sorted(keys - allowed_by_kind[kind])
    if unknown:
        raise ValueError(
            f"{path}: unknown schema keyword(s): {', '.join(unknown)}."
        )

    if kind == 'string':
        min_length = _optional_non_negative_int(raw, 'min_length', path)
        max_length = _optional_non_negative_int(raw, 'max_length', path)
        if (
            min_length is not None
            and max_length is not None
            and min_length > max_length
        ):
            raise ValueError(f"{path}: 'min_length' must not exceed 'max_length'.")
        if min_length is not None and min_length > limits.max_string_length:
            raise ValueError(
                f"{path}: 'min_length' exceeds max_string_length "
                f'({limits.max_string_length}); no value can satisfy both.'
            )
        pattern = None
        if 'pattern' in raw:
            raw_pattern = raw['pattern']
            if type(raw_pattern) is not str:
                raise ValueError(f"{path}: 'pattern' must be a string.")
            try:
                pattern = re.compile(raw_pattern)
            except re.error as exc:
                raise ValueError(f"{path}: invalid 'pattern' regular expression.") from exc
        return _Schema(
            kind=kind,
            min_length=min_length,
            max_length=max_length,
            pattern=pattern,
            enum=_compile_enum(raw, kind, path),
        )

    if kind in ('integer', 'number'):
        minimum = _optional_bound(
            raw, 'minimum', path, integer_only=(kind == 'integer')
        )
        maximum = _optional_bound(
            raw, 'maximum', path, integer_only=(kind == 'integer')
        )
        if minimum is not None and maximum is not None and minimum > maximum:
            raise ValueError(f"{path}: 'minimum' must not exceed 'maximum'.")
        return _Schema(
            kind=kind,
            minimum=minimum,
            maximum=maximum,
            enum=_compile_enum(raw, kind, path),
        )

    if kind == 'boolean':
        return _Schema(kind=kind, enum=_compile_enum(raw, kind, path))

    if kind == 'array':
        if 'items' not in raw:
            raise ValueError(f"{path}: array schema requires 'items'.")
        min_items = _optional_non_negative_int(raw, 'min_items', path)
        max_items = _optional_non_negative_int(raw, 'max_items', path)
        if min_items is not None and max_items is not None and min_items > max_items:
            raise ValueError(f"{path}: 'min_items' must not exceed 'max_items'.")
        if min_items is not None and min_items > limits.max_array_items:
            raise ValueError(
                f"{path}: 'min_items' exceeds max_array_items "
                f'({limits.max_array_items}); no value can satisfy both.'
            )
        return _Schema(
            kind=kind,
            min_items=min_items,
            max_items=max_items,
            items=_compile_property_schema(
                raw['items'], f'{path}.items', depth + 1, limits
            ),
        )

    if kind == 'object':
        if 'properties' not in raw:
            raise ValueError(f"{path}: object schema requires 'properties'.")
        properties = _compile_properties(
            raw['properties'], f'{path}.properties', depth + 1, limits
        )
        required = _compile_required(raw, properties, path)
        return _Schema(kind=kind, properties=properties, required=required)

    return _Schema(kind='null')


def _compile_properties(
    raw: Any,
    path: str,
    depth: int,
    limits: ValidationLimits,
) -> dict[str, _Schema]:
    if not isinstance(raw, Mapping):
        raise ValueError(f"{path}: 'properties' must be a mapping.")
    properties: dict[str, _Schema] = {}
    for name, raw_schema in raw.items():
        if type(name) is not str or not name:
            raise ValueError(f'{path}: property names must be non-empty strings.')
        if len(name) > limits.max_string_length:
            raise ValueError(
                f'{path}: property names must not exceed max_string_length '
                f'({limits.max_string_length}).'
            )
        if not name.isprintable():
            raise ValueError(
                f'{path}: property names must contain only printable characters.'
            )
        if name in _RESERVED_KEYS:
            raise ValueError(
                f'{path}.{name}: {name!r} is a reserved key and cannot be '
                'declared as a tool property.'
            )
        properties[name] = _compile_property_schema(
            raw_schema, f'{path}.{name}', depth, limits
        )
    return properties


def _compile_required(
    raw: Mapping[str, Any],
    properties: Mapping[str, _Schema],
    path: str,
) -> tuple[str, ...]:
    if 'required' not in raw:
        return ()
    raw_required = raw['required']
    if not isinstance(raw_required, (list, tuple)):
        raise ValueError(f"{path}: 'required' must be a list or tuple of names.")
    required: list[str] = []
    seen: set[str] = set()
    for name in raw_required:
        if type(name) is not str or not name:
            raise ValueError(f"{path}: 'required' names must be non-empty strings.")
        if name in seen:
            raise ValueError(f"{path}: 'required' contains a duplicate name.")
        if name not in properties:
            raise ValueError(
                f"{path}: 'required' references an undefined property."
            )
        seen.add(name)
        required.append(name)
    return tuple(sorted(required))


def _compile_tool_schema(
    raw: Any, tool_name: str, limits: ValidationLimits
) -> _Schema:
    path = f'tool {tool_name!r}'
    if not isinstance(raw, Mapping):
        raise ValueError(f'{path}: schema must be a mapping.')
    for key in raw:
        if type(key) is not str:
            raise ValueError(f'{path}: schema keywords must be strings.')
    unknown = sorted(set(raw.keys()) - {'properties', 'required'})
    if unknown:
        raise ValueError(
            f"{path}: unknown schema keyword(s): {', '.join(unknown)}."
        )
    if 'properties' not in raw:
        raise ValueError(f"{path}: schema requires 'properties'.")
    properties = _compile_properties(
        raw['properties'], f'{path}.properties', 1, limits
    )
    required = _compile_required(raw, properties, path)
    return _Schema(kind='object', properties=properties, required=required)


def _check_structure(root: dict[Any, Any], limits: ValidationLimits) -> _Issue | None:
    """Validate JSON-compatible types, cycles and resource limits iteratively."""
    stack: list[tuple[object, int, bool]] = [(root, 1, False)]
    active: set[int] = set()
    nodes = 0

    while stack:
        value, depth, exiting = stack.pop()
        if exiting:
            active.discard(id(value))
            continue

        if depth > limits.max_depth:
            return _Issue(
                _CODE_LIMIT_EXCEEDED,
                'Arguments exceed the configured depth limit.',
                'arguments',
            )
        nodes += 1
        if nodes > limits.max_total_nodes:
            return _Issue(
                _CODE_LIMIT_EXCEEDED,
                'Arguments exceed the configured total node limit.',
                'arguments',
            )

        value_type = type(value)
        if value_type is dict:
            object_id = id(value)
            if object_id in active:
                return _Issue(
                    _CODE_INVALID_ARGUMENTS,
                    'Arguments must not contain cycles.',
                    'arguments',
                )
            active.add(object_id)
            stack.append((value, depth, True))
            if len(value) > limits.max_object_keys:
                return _Issue(
                    _CODE_LIMIT_EXCEEDED,
                    'Object exceeds the configured property limit.',
                    'arguments',
                )
            keys = list(value.keys())
            for key in keys:
                if type(key) is not str:
                    return _Issue(
                        _CODE_INVALID_ARGUMENTS,
                        'Object keys must be strings.',
                        'arguments',
                    )
                if len(key) > limits.max_string_length:
                    return _Issue(
                        _CODE_LIMIT_EXCEEDED,
                        'Object key exceeds the configured length limit.',
                        'arguments',
                    )
                if _SURROGATE_RE.search(key) is not None:
                    return _Issue(
                        _CODE_INVALID_ARGUMENTS,
                        'Object key contains an unpaired Unicode surrogate.',
                        'arguments',
                    )
            for key in reversed(sorted(keys)):
                stack.append((value[key], depth + 1, False))
            continue

        if value_type is list:
            object_id = id(value)
            if object_id in active:
                return _Issue(
                    _CODE_INVALID_ARGUMENTS,
                    'Arguments must not contain cycles.',
                    'arguments',
                )
            active.add(object_id)
            stack.append((value, depth, True))
            if len(value) > limits.max_array_items:
                return _Issue(
                    _CODE_LIMIT_EXCEEDED,
                    'Array exceeds the configured item limit.',
                    'arguments',
                )
            for item in reversed(value):
                stack.append((item, depth + 1, False))
            continue

        if value_type is str:
            if len(value) > limits.max_string_length:
                return _Issue(
                    _CODE_LIMIT_EXCEEDED,
                    'String exceeds the configured length limit.',
                    'arguments',
                )
            if _SURROGATE_RE.search(value) is not None:
                return _Issue(
                    _CODE_INVALID_ARGUMENTS,
                    'String contains an unpaired Unicode surrogate, which is '
                    'not a valid UTF-8/JSON scalar.',
                    'arguments',
                )
            continue

        if value_type is bool or value is None:
            continue

        if value_type is int:
            # Arbitrary-precision Python ints can be rounded by a JavaScript
            # JSON.parse on the other side of the gateway (RFC 8259 / I-JSON).
            if limits.max_integer_abs is not None and (
                value > limits.max_integer_abs
                or value < -limits.max_integer_abs
            ):
                return _Issue(
                    _CODE_LIMIT_EXCEEDED,
                    'Integer exceeds the configured safe-integer magnitude; '
                    'encode large identifiers as strings.',
                    'arguments',
                )
            continue

        if value_type is float:
            if not math.isfinite(value):
                return _Issue(
                    _CODE_INVALID_ARGUMENTS,
                    'Arguments must not contain non-finite numbers.',
                    'arguments',
                )
            continue

        return _Issue(
            _CODE_INVALID_ARGUMENTS,
            'Arguments must contain only JSON-compatible values.',
            'arguments',
        )

    return None


def _join_path(parent: str, name: str) -> str:
    return f'{parent}.{name}'


def _invalid_type(path: str, reason: str) -> _Issue:
    return _Issue(_CODE_INVALID_TYPE, reason, path)


def _constraint_failed(path: str, reason: str) -> _Issue:
    return _Issue(_CODE_CONSTRAINT_FAILED, reason, path)


def _enum_matches(schema: _Schema, value: object, kind: str) -> bool:
    if schema.enum is None:
        return True
    if kind == 'number':
        return any(
            _finite_number(option) and option == value for option in schema.enum
        )
    return any(type(option) is type(value) and option == value for option in schema.enum)


def _validate_object(
    value: object, schema: _Schema, path: str
) -> _Issue | None:
    if type(value) is not dict:
        return _invalid_type(path, 'Value must be a JSON object.')
    properties = schema.properties
    reserved_keys = sorted(key for key in value if key in _RESERVED_KEYS)
    if reserved_keys:
        return _Issue(
            _CODE_RESERVED_KEY,
            'Object contains a reserved prototype/constructor key that is '
            'never permitted.',
            _join_path(path, reserved_keys[0]),
        )
    extra_keys = sorted(key for key in value if key not in properties)
    if extra_keys:
        return _Issue(
            _CODE_UNEXPECTED_PROPERTY,
            'Object contains a property not allowed by the schema.',
            path,
        )
    for name in schema.required:
        if name not in value:
            return _Issue(
                _CODE_MISSING_REQUIRED,
                'Object is missing a required property.',
                _join_path(path, name),
            )
    for name in sorted(properties):
        if name in value:
            issue = _validate_value(value[name], properties[name], _join_path(path, name))
            if issue is not None:
                return issue
    return None


def _validate_value(
    value: object, schema: _Schema, path: str
) -> _Issue | None:
    kind = schema.kind

    if kind == 'string':
        if type(value) is not str:
            return _invalid_type(path, 'Value must be a string.')
        length = len(value)
        if schema.min_length is not None and length < schema.min_length:
            return _constraint_failed(path, 'String is shorter than the minimum length.')
        if schema.max_length is not None and length > schema.max_length:
            return _constraint_failed(path, 'String exceeds the maximum length.')
        if schema.pattern is not None and schema.pattern.fullmatch(value) is None:
            return _constraint_failed(path, 'String does not match the required pattern.')
        if not _enum_matches(schema, value, kind):
            return _constraint_failed(path, 'Value is not in the allowed enum.')
        return None

    if kind == 'integer':
        if type(value) is not int:
            return _invalid_type(path, 'Value must be an integer.')
        if schema.minimum is not None and value < schema.minimum:
            return _constraint_failed(path, 'Integer is below the minimum.')
        if schema.maximum is not None and value > schema.maximum:
            return _constraint_failed(path, 'Integer exceeds the maximum.')
        if not _enum_matches(schema, value, kind):
            return _constraint_failed(path, 'Value is not in the allowed enum.')
        return None

    if kind == 'number':
        if type(value) is not int and type(value) is not float:
            return _invalid_type(path, 'Value must be a finite number.')
        if type(value) is float and not math.isfinite(value):
            return _invalid_type(path, 'Value must be a finite number.')
        if schema.minimum is not None and value < schema.minimum:
            return _constraint_failed(path, 'Number is below the minimum.')
        if schema.maximum is not None and value > schema.maximum:
            return _constraint_failed(path, 'Number exceeds the maximum.')
        if not _enum_matches(schema, value, kind):
            return _constraint_failed(path, 'Value is not in the allowed enum.')
        return None

    if kind == 'boolean':
        if type(value) is not bool:
            return _invalid_type(path, 'Value must be a boolean.')
        if not _enum_matches(schema, value, kind):
            return _constraint_failed(path, 'Value is not in the allowed enum.')
        return None

    if kind == 'null':
        if value is not None:
            return _invalid_type(path, 'Value must be null.')
        return None

    if kind == 'array':
        if type(value) is not list:
            return _invalid_type(path, 'Value must be an array.')
        length = len(value)
        if schema.min_items is not None and length < schema.min_items:
            return _constraint_failed(path, 'Array has fewer items than allowed.')
        if schema.max_items is not None and length > schema.max_items:
            return _constraint_failed(path, 'Array has more items than allowed.')
        items = schema.items
        if items is None:
            return _Issue(
                _CODE_INVALID_ARGUMENTS,
                'Invalid validator configuration for array items.',
                path,
            )
        for index, item in enumerate(value):
            issue = _validate_value(item, items, f'{path}[{index}]')
            if issue is not None:
                return issue
        return None

    if kind == 'object':
        return _validate_object(value, schema, path)

    return _Issue(
        _CODE_INVALID_ARGUMENTS,
        'Invalid validator configuration for property type.',
        path,
    )
