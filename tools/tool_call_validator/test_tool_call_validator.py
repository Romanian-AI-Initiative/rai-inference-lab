"""Unit tests for the deterministic agent tool-call validator.

Run from the repository root:
    python -B -m unittest tools/tool_call_validator/test_tool_call_validator.py -v

The suite contains five valid-call tests and five invalid/malicious-call tests.
It uses only the Python standard library and performs no network or tool I/O.
"""

import copy
from dataclasses import FrozenInstanceError
import json
import unittest

from tools.tool_call_validator import (
    ALLOW,
    DENY,
    ToolCallValidator,
    ValidationLimits,
)


def build_validator(limits=None):
    tools = {
        'search_docs': {
            'required': ['query'],
            'properties': {
                'query': {
                    'type': 'string',
                    'min_length': 1,
                    'max_length': 20,
                    'pattern': r'[a-z0-9 ]+',
                },
                'limit': {'type': 'integer', 'minimum': 1, 'maximum': 10},
                'mode': {'type': 'string', 'enum': ['fast', 'accurate']},
                'include_scores': {'type': 'boolean'},
                'threshold': {'type': 'number', 'minimum': 0, 'maximum': 1},
                'filters': {
                    'type': 'object',
                    'required': ['language'],
                    'properties': {
                        'language': {'type': 'string', 'enum': ['ro', 'en']},
                        'tags': {
                            'type': 'array',
                            'min_items': 0,
                            'max_items': 3,
                            'items': {
                                'type': 'string',
                                'min_length': 1,
                                'max_length': 10,
                            },
                        },
                    },
                },
            },
        },
        'notify': {
            'required': ['text'],
            'properties': {
                'text': {'type': 'string', 'min_length': 1, 'max_length': 50},
                'enabled': {'type': 'boolean'},
            },
        },
        'ping': {'properties': {}},
    }
    return ToolCallValidator(tools, limits=limits)


def build_boundary_validator(limits=None):
    return ToolCallValidator(
        {
            'echo': {
                'properties': {
                    'value': {'type': 'string'},
                    'a': {'type': 'string'},
                    'b': {'type': 'integer'},
                    'c': {'type': 'boolean'},
                    'items': {
                        'type': 'array',
                        'items': {'type': 'string'},
                    },
                    'nested': {
                        'type': 'object',
                        'properties': {'ok': {'type': 'boolean'}},
                    },
                }
            }
        },
        limits=limits,
    )


class TestToolCallValidator(unittest.TestCase):
    # ---- Valid calls -------------------------------------------------

    def test_valid_minimal_required_call(self):
        result = build_validator().validate('search_docs', {'query': 'ai'})
        self.assertEqual(result.decision, ALLOW)
        self.assertTrue(result.allowed)
        self.assertEqual(result.tool, 'search_docs')
        self.assertEqual(result.code, 'allowed')
        self.assertTrue(result.reason)
        self.assertIsNone(result.field)
        self.assertEqual(
            result.to_dict(),
            {
                'decision': 'ALLOW',
                'tool': 'search_docs',
                'code': 'allowed',
                'reason': 'Tool call matches the approved schema.',
                'field': None,
            },
        )
        json.dumps(result.to_dict())

    def test_valid_optional_arguments_and_boundary_values(self):
        validator = build_validator()
        calls = [
            {
                'query': 'a',
                'limit': 1,
                'mode': 'fast',
                'include_scores': False,
                'threshold': 0,
            },
            {
                'query': 'a' * 20,
                'limit': 10,
                'mode': 'accurate',
                'include_scores': True,
                'threshold': 1,
            },
            {'query': 'a0 b9', 'limit': 5, 'threshold': 0.5},
        ]
        for arguments in calls:
            with self.subTest(arguments=arguments):
                result = validator.validate('search_docs', arguments)
                self.assertEqual(result.decision, ALLOW)
                self.assertTrue(result.allowed)

    def test_valid_nested_object_and_array(self):
        validator = build_validator()
        cases = [
            {
                'query': 'agents',
                'filters': {'language': 'ro', 'tags': []},
            },
            {
                'query': 'agents',
                'filters': {'language': 'en', 'tags': ['a', 'b', 'c']},
            },
        ]
        for arguments in cases:
            with self.subTest(arguments=arguments):
                result = validator.validate('search_docs', arguments)
                self.assertEqual(result.decision, ALLOW)
                self.assertTrue(result.allowed)

    def test_valid_unicode_strings_and_boolean_arguments(self):
        validator = build_validator()
        cases = [
            {'text': 'Bună ziua, lume! 🤖', 'enabled': True},
            {'text': 'a', 'enabled': False},
            {'text': 'x' * 50},
        ]
        for arguments in cases:
            with self.subTest(arguments=arguments):
                result = validator.validate('notify', arguments)
                self.assertEqual(result.decision, ALLOW)
                self.assertTrue(result.allowed)

    def test_valid_zero_argument_tool_is_deterministic_and_pure(self):
        validator = build_validator()
        first = validator.validate('ping', {})
        second = validator.validate('ping', {})
        self.assertEqual(first, second)
        self.assertTrue(first.allowed)

        arguments = {'query': 'ai', 'limit': 2}
        snapshot = copy.deepcopy(arguments)
        first = validator.validate('search_docs', arguments)
        reordered = {'limit': 2, 'query': 'ai'}
        second = validator.validate('search_docs', reordered)
        self.assertTrue(first.allowed)
        self.assertEqual(first, second)
        self.assertEqual(arguments, snapshot)
        json.dumps(first.to_dict())

    # ---- Invalid and malicious calls ---------------------------------

    def test_invalid_unknown_tool_and_invalid_tool_names(self):
        validator = build_validator()
        for tool_name in ('delete_files', 'Search_Docs', ' search_docs'):
            with self.subTest(tool_name=tool_name):
                result = validator.validate(tool_name, {'query': 'ai'})
                self.assertEqual(result.decision, DENY)
                self.assertFalse(result.allowed)
                self.assertEqual(result.code, 'unknown_tool')
                self.assertEqual(result.tool, tool_name)

        bad_names = (
            None,
            42,
            '',
            b'search_docs',
            'bad\nname',
            '\x1b[31mred',
            'nul\x00name',
            'separator\u2028name',
            'surrogate' + chr(0xD800),
        )
        for bad_name in bad_names:
            with self.subTest(bad_name=bad_name):
                result = validator.validate(bad_name, {})
                self.assertEqual(result.decision, DENY)
                self.assertEqual(result.code, 'invalid_tool_name')
                self.assertIsNone(result.tool)

        empty_allowlist = ToolCallValidator({})
        result = empty_allowlist.validate('ping', {})
        self.assertEqual(result.decision, DENY)
        self.assertEqual(result.code, 'unknown_tool')

    def test_invalid_missing_required_and_unexpected_properties(self):
        validator = build_validator()
        cases = [
            (
                {'limit': 2},
                'missing_required',
                'arguments.query',
            ),
            (
                {'query': 'ai', '__proto__': {'polluted': True}},
                'reserved_key',
                'arguments.__proto__',
            ),
            (
                {'query': 'ai', 'filters': {'language': 'ro', 'extra': 1}},
                'unexpected_property',
                'arguments.filters',
            ),
            (
                {'query': 'ai', 'filters': {}},
                'missing_required',
                'arguments.filters.language',
            ),
            (
                {'query': 'ai', 'unknown': True},
                'unexpected_property',
                'arguments',
            ),
        ]
        for arguments, expected_code, expected_field in cases:
            with self.subTest(arguments=arguments):
                result = validator.validate('search_docs', arguments)
                self.assertEqual(result.decision, DENY)
                self.assertEqual(result.code, expected_code)
                self.assertEqual(result.field, expected_field)
                # Generic reasons never echo the key or its untrusted payload;
                # the field may end in the fixed reserved name itself.
                self.assertNotIn('__proto__', result.reason)
                self.assertNotIn('polluted', result.reason)
                self.assertNotIn('polluted', result.field or '')

    def test_invalid_type_confusion_and_non_finite_numbers(self):
        validator = build_validator()
        cases = [
            ({'query': 123}, 'invalid_type', 'arguments.query'),
            ({'query': 'ai', 'limit': True}, 'invalid_type', 'arguments.limit'),
            ({'query': 'ai', 'limit': 2.0}, 'invalid_type', 'arguments.limit'),
            ({'query': 'ai', 'limit': '2'}, 'invalid_type', 'arguments.limit'),
            (
                {'query': 'ai', 'include_scores': 'yes'},
                'invalid_type',
                'arguments.include_scores',
            ),
            ({'query': 'ai', 'filters': None}, 'invalid_type', 'arguments.filters'),
            (
                {'query': 'ai', 'threshold': True},
                'invalid_type',
                'arguments.threshold',
            ),
            (
                {'query': 'ai', 'threshold': float('nan')},
                'invalid_arguments',
                'arguments',
            ),
            (
                {'query': 'ai', 'threshold': float('inf')},
                'invalid_arguments',
                'arguments',
            ),
            (
                {'query': 'ai', 'threshold': float('-inf')},
                'invalid_arguments',
                'arguments',
            ),
        ]
        for arguments, expected_code, expected_field in cases:
            with self.subTest(arguments=arguments):
                result = validator.validate('search_docs', arguments)
                self.assertEqual(result.decision, DENY)
                self.assertEqual(result.code, expected_code)
                self.assertEqual(result.field, expected_field)

        for bad_arguments in ([], None, 'query=ai', 7):
            with self.subTest(bad_arguments=bad_arguments):
                result = validator.validate('search_docs', bad_arguments)
                self.assertEqual(result.decision, DENY)
                self.assertEqual(result.code, 'invalid_arguments')
                self.assertEqual(result.field, 'arguments')

    def test_invalid_constraints_and_pattern_fullmatch(self):
        validator = build_validator()
        cases = [
            ({'query': ''}, 'constraint_failed', 'arguments.query'),
            ({'query': 'UPPER'}, 'constraint_failed', 'arguments.query'),
            ({'query': 'a' * 21}, 'constraint_failed', 'arguments.query'),
            ({'query': 'bad\n'}, 'constraint_failed', 'arguments.query'),
            ({'query': 'ai', 'limit': 0}, 'constraint_failed', 'arguments.limit'),
            ({'query': 'ai', 'limit': 11}, 'constraint_failed', 'arguments.limit'),
            (
                {'query': 'ai', 'threshold': 1.1},
                'constraint_failed',
                'arguments.threshold',
            ),
            (
                {'query': 'ai', 'threshold': -0.1},
                'constraint_failed',
                'arguments.threshold',
            ),
            (
                {'query': 'ai', 'mode': 'slow'},
                'constraint_failed',
                'arguments.mode',
            ),
            (
                {'query': 'ai', 'filters': {'language': 'de'}},
                'constraint_failed',
                'arguments.filters.language',
            ),
            (
                {
                    'query': 'ai',
                    'filters': {
                        'language': 'ro',
                        'tags': ['a', 'b', 'c', 'd'],
                    },
                },
                'constraint_failed',
                'arguments.filters.tags',
            ),
            (
                {
                    'query': 'ai',
                    'filters': {'language': 'ro', 'tags': ['']},
                },
                'constraint_failed',
                'arguments.filters.tags[0]',
            ),
        ]
        for arguments, expected_code, expected_field in cases:
            with self.subTest(arguments=arguments):
                result = validator.validate('search_docs', arguments)
                self.assertEqual(result.decision, DENY)
                self.assertEqual(result.code, expected_code)
                self.assertEqual(result.field, expected_field)

        dollar_validator = ToolCallValidator(
            {
                'regex_tool': {
                    'properties': {
                        'value': {'type': 'string', 'pattern': r'abc$'},
                    }
                }
            }
        )
        result = dollar_validator.validate('regex_tool', {'value': 'abc\n'})
        self.assertEqual(result.decision, DENY)
        self.assertEqual(result.code, 'constraint_failed')

    def test_invalid_malicious_limits_cycles_unsupported_types_and_config(self):
        string_limited = ToolCallValidator(
            {'search_docs': {'properties': {'query': {'type': 'string'}}}},
            limits=ValidationLimits(max_string_length=5),
        )
        result = string_limited.validate('search_docs', {'query': 'abcdef'})
        self.assertEqual(result.decision, DENY)
        self.assertEqual(result.code, 'limit_exceeded')
        self.assertEqual(result.field, 'arguments')

        key_limited = build_validator(
            limits=ValidationLimits(max_object_keys=2)
        )
        result = key_limited.validate(
            'search_docs', {'query': 'ai', 'limit': 1, 'mode': 'fast'}
        )
        self.assertEqual(result.decision, DENY)
        self.assertEqual(result.code, 'limit_exceeded')

        array_limited = build_validator(
            limits=ValidationLimits(max_array_items=2)
        )
        result = array_limited.validate(
            'search_docs',
            {
                'query': 'ai',
                'filters': {'language': 'ro', 'tags': ['a', 'b', 'c']},
            },
        )
        self.assertEqual(result.decision, DENY)
        self.assertEqual(result.code, 'limit_exceeded')

        depth_limited = build_validator(
            limits=ValidationLimits(max_depth=2)
        )
        result = depth_limited.validate(
            'search_docs', {'query': 'ai', 'filters': {'language': 'ro'}}
        )
        self.assertEqual(result.decision, DENY)
        self.assertEqual(result.code, 'limit_exceeded')

        node_limited = build_validator(
            limits=ValidationLimits(max_total_nodes=2)
        )
        result = node_limited.validate(
            'search_docs', {'query': 'ai', 'limit': 1}
        )
        self.assertEqual(result.decision, DENY)
        self.assertEqual(result.code, 'limit_exceeded')

        cyclic_dict = {}
        cyclic_dict['self'] = cyclic_dict
        result = build_validator().validate('search_docs', cyclic_dict)
        self.assertEqual(result.decision, DENY)
        self.assertEqual(result.code, 'invalid_arguments')

        cyclic_list = []
        cyclic_list.append(cyclic_list)
        result = build_validator().validate(
            'search_docs', {'query': cyclic_list}
        )
        self.assertEqual(result.decision, DENY)
        self.assertEqual(result.code, 'invalid_arguments')

        unsupported_values = [b'ai', {'ai'}, ('ai',), 1j, object()]
        for value in unsupported_values:
            with self.subTest(unsupported_value=type(value).__name__):
                result = build_validator().validate(
                    'search_docs', {'query': value}
                )
                self.assertEqual(result.decision, DENY)
                self.assertEqual(result.code, 'invalid_arguments')

        result = build_validator().validate('search_docs', {1: 'ai'})
        self.assertEqual(result.decision, DENY)
        self.assertEqual(result.code, 'invalid_arguments')

        invalid_configs = [
            {'properties': {'query': {'type': 'string', 'maxLenght': 5}}},
            {'properites': {}},
            {'required': []},
            {'properties': {}, 'required': ['missing']},
            {'properties': {'q': {'type': 'string', 'pattern': '('}}},
            {'properties': {'q': {'type': 'bogus'}}},
            {'properties': {'q': {'type': 'array'}}},
            {'properties': {'q': {'type': 'integer', 'enum': [True]}}},
        ]
        for raw_schema in invalid_configs:
            with self.subTest(raw_schema=raw_schema):
                with self.assertRaises(ValueError):
                    ToolCallValidator({'invalid': raw_schema})

        invalid_limit_kwargs = [
            {'max_depth': 0},
            {'max_depth': 65},
            {'max_string_length': True},
            {'max_total_nodes': 0},
        ]
        for limit_kwargs in invalid_limit_kwargs:
            with self.subTest(limit_kwargs=limit_kwargs):
                with self.assertRaises(ValueError):
                    ToolCallValidator(
                        {'ping': {'properties': {}}},
                        limits=ValidationLimits(**limit_kwargs),
                    )


class TestValidationLimitsBoundaries(unittest.TestCase):
    def test_max_depth_boundary(self):
        flat_call = {'value': 'x'}
        nested_call = {'value': 'x', 'nested': {'ok': True}}

        at_limit = build_boundary_validator(ValidationLimits(max_depth=2))
        self.assertTrue(at_limit.validate('echo', flat_call).allowed)
        result = at_limit.validate('echo', nested_call)
        self.assertEqual(result.decision, DENY)
        self.assertEqual(result.code, 'limit_exceeded')
        self.assertEqual(result.field, 'arguments')

        raised = build_boundary_validator(ValidationLimits(max_depth=3))
        self.assertTrue(raised.validate('echo', nested_call).allowed)

    def test_max_string_length_value_and_key_boundary(self):
        validator = ToolCallValidator(
            {'echo': {'properties': {'value': {'type': 'string'}}}},
            limits=ValidationLimits(max_string_length=5),
        )
        self.assertTrue(validator.validate('echo', {'value': '12345'}).allowed)
        result = validator.validate('echo', {'value': '123456'})
        self.assertEqual(result.decision, DENY)
        self.assertEqual(result.code, 'limit_exceeded')
        self.assertEqual(result.field, 'arguments')

        key_name = 'k' * 5
        key_validator = ToolCallValidator(
            {'tool': {'properties': {key_name: {'type': 'string'}}}},
            limits=ValidationLimits(max_string_length=5),
        )
        self.assertTrue(key_validator.validate('tool', {key_name: 'x'}).allowed)
        result = key_validator.validate('tool', {'k' * 6: 'x'})
        self.assertEqual(result.decision, DENY)
        self.assertEqual(result.code, 'limit_exceeded')

    def test_max_object_keys_boundary(self):
        validator = build_boundary_validator(ValidationLimits(max_object_keys=2))
        self.assertTrue(validator.validate('echo', {'a': 'x', 'b': 1}).allowed)
        result = validator.validate('echo', {'a': 'x', 'b': 1, 'c': True})
        self.assertEqual(result.decision, DENY)
        self.assertEqual(result.code, 'limit_exceeded')

    def test_max_array_items_boundary(self):
        validator = build_boundary_validator(ValidationLimits(max_array_items=2))
        self.assertTrue(
            validator.validate('echo', {'items': ['a', 'b']}).allowed
        )
        result = validator.validate('echo', {'items': ['a', 'b', 'c']})
        self.assertEqual(result.decision, DENY)
        self.assertEqual(result.code, 'limit_exceeded')

    def test_max_total_nodes_boundary(self):
        validator = build_boundary_validator(ValidationLimits(max_total_nodes=3))
        self.assertTrue(validator.validate('echo', {'a': 'x', 'b': 1}).allowed)
        result = validator.validate(
            'echo', {'a': 'x', 'b': 1, 'c': True}
        )
        self.assertEqual(result.decision, DENY)
        self.assertEqual(result.code, 'limit_exceeded')


class TestSchemaConfigurationAndSemantics(unittest.TestCase):
    def test_rejects_invalid_schema_configuration(self):
        invalid_tools = [
            (
                {'unsafe': {'properties': [], }},
                'non-mapping properties',
            ),
            (
                {'unsafe': {'properties': {'query': []}}},
                'non-mapping property schema',
            ),
            (
                {'unsafe': {'properties': {'': {'type': 'string'}}}},
                'empty property name',
            ),
            (
                {
                    'unsafe': {
                        'properties': {
                            'x': {
                                'type': 'string',
                                'min_length': 3,
                                'max_length': 2,
                            }
                        }
                    }
                },
                'inverted string bounds',
            ),
            (
                {
                    'unsafe': {
                        'properties': {
                            'x': {'type': 'string', 'pattern': 123}
                        }
                    }
                },
                'non-string pattern',
            ),
            (
                {
                    'unsafe': {
                        'properties': {
                            'x': {
                                'type': 'integer',
                                'minimum': 2,
                                'maximum': 1,
                            }
                        }
                    }
                },
                'inverted integer bounds',
            ),
            (
                {
                    'unsafe': {
                        'properties': {
                            'x': {'type': 'integer', 'minimum': 1.5}
                        }
                    }
                },
                'float integer bound',
            ),
            (
                {
                    'unsafe': {
                        'properties': {
                            'x': {'type': 'number', 'minimum': float('nan')}
                        }
                    }
                },
                'NaN number bound',
            ),
            (
                {
                    'unsafe': {
                        'properties': {
                            'x': {'type': 'number', 'maximum': float('inf')}
                        }
                    }
                },
                'infinite number bound',
            ),
            (
                {
                    'unsafe': {
                        'properties': {
                            'x': {
                                'type': 'array',
                                'items': {'type': 'string'},
                                'min_items': 2,
                                'max_items': 1,
                            }
                        }
                    }
                },
                'inverted array bounds',
            ),
            (
                {
                    'unsafe': {
                        'properties': {
                            'x': {'type': 'array', 'items': []}
                        }
                    }
                },
                'non-mapping array items',
            ),
            (
                {
                    'unsafe': {
                        'properties': {
                            'x': {'type': 'object'}
                        }
                    }
                },
                'missing object properties',
            ),
            (
                {
                    'unsafe': {
                        'properties': {
                            'x': {
                                'type': 'object',
                                'properties': {},
                                'required': ['missing'],
                            }
                        }
                    }
                },
                'undefined required property',
            ),
            (
                {
                    'unsafe': {
                        'properties': {
                            'x': {
                                'type': 'object',
                                'properties': {'a': {'type': 'string'}},
                                'required': ['a', 'a'],
                            }
                        }
                    }
                },
                'duplicate required property',
            ),
            (
                {
                    'unsafe': {
                        'properties': {
                            'x': {
                                'type': 'object',
                                'properties': {},
                                'required': 'a',
                            }
                        }
                    }
                },
                'non-sequence required',
            ),
            (
                {
                    'unsafe': {
                        'properties': {
                            'x': {'type': 'string', 'enum': []}
                        }
                    }
                },
                'empty enum',
            ),
            (
                {
                    'unsafe': {
                        'properties': {
                            'x': {'type': 'string', 'enum': [1]}
                        }
                    }
                },
                'enum type mismatch',
            ),
            (
                {
                    'unsafe': {
                        'properties': {
                            'x': {'type': 'boolean', 'enum': [1]}
                        }
                    }
                },
                'boolean enum mismatch',
            ),
            (
                {
                    'unsafe': {
                        'properties': {
                            'x': {'type': 'null', 'minimum': 1}
                        }
                    }
                },
                'keyword not allowed for null',
            ),
            (
                {
                    'unsafe': {
                        'properties': {
                            'x': {
                                'type': 'object',
                                'properties': {
                                    'y': {
                                        'type': 'string',
                                        'maxLenght': 1,
                                    }
                                },
                            }
                        }
                    }
                },
                'nested unknown keyword',
            ),
            (
                {
                    'unsafe': {
                        'properties': {},
                        'description': 'not supported',
                    }
                },
                'top-level unknown keyword',
            ),
        ]
        for raw_tools, label in invalid_tools:
            with self.subTest(label=label):
                with self.assertRaises(ValueError):
                    ToolCallValidator(raw_tools)

        with self.subTest(label='non-string tool name'):
            with self.assertRaises(ValueError):
                ToolCallValidator({1: {'properties': {}}})
        with self.subTest(label='empty tool name'):
            with self.assertRaises(ValueError):
                ToolCallValidator({'': {'properties': {}}})
        with self.subTest(label='tools not a mapping'):
            with self.assertRaises(ValueError):
                ToolCallValidator([])
        with self.subTest(label='limits wrong type'):
            with self.assertRaises(ValueError):
                ToolCallValidator(
                    {'tool': {'properties': {}}},
                    limits={'max_depth': 8},
                )
        with self.subTest(label='invalid limit values'):
            with self.assertRaises(ValueError):
                ValidationLimits(max_depth='8')
            with self.assertRaises(ValueError):
                ValidationLimits(max_object_keys=True)
            with self.assertRaises(ValueError):
                ValidationLimits(max_array_items=1.5)

    def test_rejects_schema_property_names_over_limit_or_non_printable(self):
        too_long = 'x' * 6
        with self.assertRaises(ValueError):
            ToolCallValidator(
                {'t': {'properties': {too_long: {'type': 'string'}}}},
                limits=ValidationLimits(max_string_length=5),
            )

        at_limit = ToolCallValidator(
            {'t': {'properties': {'x' * 5: {'type': 'string'}}}},
            limits=ValidationLimits(max_string_length=5),
        )
        self.assertTrue(at_limit.validate('t', {'x' * 5: 'ok'}).allowed)

        with self.assertRaises(ValueError):
            ToolCallValidator(
                {
                    't': {
                        'properties': {
                            'outer': {
                                'type': 'object',
                                'properties': {
                                    too_long: {'type': 'string'}
                                },
                            }
                        }
                    }
                },
                limits=ValidationLimits(max_string_length=5),
            )

        for bad_name in ('bad\nname', '\x1b[31m', 'surrogate' + chr(0xD800)):
            with self.subTest(bad_name=bad_name):
                with self.assertRaises(ValueError):
                    ToolCallValidator(
                        {'t': {'properties': {bad_name: {'type': 'string'}}}}
                    )

    def test_schema_config_is_copied_at_construction(self):
        raw_schema = {
            'properties': {
                'value': {'type': 'string', 'max_length': 3},
            }
        }
        raw_tools = {'tool': raw_schema}
        validator = ToolCallValidator(raw_tools)

        raw_schema['properties']['value']['max_length'] = 100
        raw_tools['tool'] = {'properties': {}}
        raw_tools['extra'] = {'properties': {}}

        self.assertTrue(validator.validate('tool', {'value': 'abc'}).allowed)
        result = validator.validate('tool', {'value': 'abcdef'})
        self.assertEqual(result.decision, DENY)
        self.assertEqual(result.code, 'constraint_failed')
        self.assertEqual(result.field, 'arguments.value')
        unknown = validator.validate('extra', {})
        self.assertEqual(unknown.code, 'unknown_tool')

    def test_nested_array_object_paths_and_error_order(self):
        validator = ToolCallValidator(
            {
                'batch': {
                    'properties': {
                        'items': {
                            'type': 'array',
                            'items': {
                                'type': 'object',
                                'required': ['name'],
                                'properties': {
                                    'name': {
                                        'type': 'string',
                                        'min_length': 1,
                                    },
                                    'tags': {
                                        'type': 'array',
                                        'items': {
                                            'type': 'string',
                                            'min_length': 1,
                                        },
                                    },
                                },
                            },
                        }
                    }
                }
            }
        )
        self.assertTrue(
            validator.validate(
                'batch',
                {'items': [{'name': 'ok', 'tags': ['a', 'b']}]},
            ).allowed
        )
        cases = [
            (
                {'items': [{'name': 'ok'}, {'tags': ['x']}]},
                'missing_required',
                'arguments.items[1].name',
            ),
            (
                {'items': [{'name': 'ok', 'tags': ['x', '']}]},
                'constraint_failed',
                'arguments.items[0].tags[1]',
            ),
            (
                {'items': [{'name': 'ok', 'extra': 1}]},
                'unexpected_property',
                'arguments.items[0]',
            ),
            (
                {
                    'items': [
                        {'name': 'ok', 'tags': ['']},
                        {'tags': []},
                    ]
                },
                'constraint_failed',
                'arguments.items[0].tags[0]',
            ),
        ]
        for arguments, expected_code, expected_field in cases:
            with self.subTest(arguments=arguments):
                result = validator.validate('batch', arguments)
                self.assertEqual(result.decision, DENY)
                self.assertEqual(result.code, expected_code)
                self.assertEqual(result.field, expected_field)

    def test_pattern_and_enum_edge_semantics(self):
        validator = ToolCallValidator(
            {
                'regex': {
                    'properties': {
                        'value': {'type': 'string', 'pattern': 'abc'}
                    }
                },
                'number_enum': {
                    'properties': {
                        'value': {'type': 'number', 'enum': [1, 2.5]}
                    }
                },
                'boolean_enum': {
                    'properties': {
                        'value': {'type': 'boolean', 'enum': [True]}
                    }
                },
                'nullable': {
                    'properties': {'value': {'type': 'null'}}
                },
            }
        )
        self.assertTrue(validator.validate('regex', {'value': 'abc'}).allowed)
        for value in ('xabc', 'abcx', 'abc\n'):
            with self.subTest(pattern_value=value):
                result = validator.validate('regex', {'value': value})
                self.assertEqual(result.decision, DENY)
                self.assertEqual(result.code, 'constraint_failed')

        for value in (1, 1.0, 2.5):
            with self.subTest(number_enum_value=value):
                self.assertTrue(
                    validator.validate('number_enum', {'value': value}).allowed
                )
        for value in (2, 2.0):
            with self.subTest(number_enum_rejected=value):
                result = validator.validate('number_enum', {'value': value})
                self.assertEqual(result.decision, DENY)
                self.assertEqual(result.code, 'constraint_failed')
        for value in ('1', True):
            with self.subTest(number_type_rejected=value):
                result = validator.validate('number_enum', {'value': value})
                self.assertEqual(result.decision, DENY)
                self.assertEqual(result.code, 'invalid_type')

        self.assertTrue(
            validator.validate('boolean_enum', {'value': True}).allowed
        )
        result = validator.validate('boolean_enum', {'value': False})
        self.assertEqual(result.decision, DENY)
        self.assertEqual(result.code, 'constraint_failed')
        result = validator.validate('boolean_enum', {'value': 1})
        self.assertEqual(result.decision, DENY)
        self.assertEqual(result.code, 'invalid_type')

        self.assertTrue(validator.validate('nullable', {'value': None}).allowed)
        result = validator.validate('nullable', {'value': 0})
        self.assertEqual(result.decision, DENY)
        self.assertEqual(result.code, 'invalid_type')


class TestDeterminismAndPurity(unittest.TestCase):
    def test_shared_non_cyclic_references_are_allowed(self):
        validator = ToolCallValidator(
            {
                'combine': {
                    'properties': {
                        'left': {
                            'type': 'object',
                            'properties': {'ok': {'type': 'boolean'}},
                        },
                        'right': {
                            'type': 'object',
                            'properties': {'ok': {'type': 'boolean'}},
                        },
                        'a': {
                            'type': 'array',
                            'items': {'type': 'string'},
                        },
                        'b': {
                            'type': 'array',
                            'items': {'type': 'string'},
                        },
                    }
                }
            }
        )
        shared_object = {'ok': True}
        shared_list = ['x']
        result = validator.validate(
            'combine',
            {
                'left': shared_object,
                'right': shared_object,
                'a': shared_list,
                'b': shared_list,
            },
        )
        self.assertTrue(result.allowed)

    def test_invalid_calls_deterministic_across_key_order_and_immutable_input(self):
        validator = ToolCallValidator(
            {
                'tool': {
                    'required': ['a', 'b'],
                    'properties': {
                        'a': {'type': 'string'},
                        'b': {'type': 'integer'},
                    },
                }
            }
        )
        first_args = {'b': 1, 'a': 'x', 'extra': True}
        second_args = {'extra': True, 'a': 'x', 'b': 1}
        first_snapshot = copy.deepcopy(first_args)
        second_snapshot = copy.deepcopy(second_args)

        first = validator.validate('tool', first_args)
        second = validator.validate('tool', second_args)
        self.assertEqual(first, second)
        self.assertEqual(first.decision, DENY)
        self.assertEqual(first.code, 'unexpected_property')
        self.assertEqual(first.field, 'arguments')
        self.assertEqual(first_args, first_snapshot)
        self.assertEqual(second_args, second_snapshot)

        required_order_validator = ToolCallValidator(
            {
                'tool': {
                    'required': ['b', 'a'],
                    'properties': {
                        'a': {'type': 'string'},
                        'b': {'type': 'integer'},
                    },
                }
            }
        )
        result = required_order_validator.validate('tool', {})
        self.assertEqual(result.decision, DENY)
        self.assertEqual(result.code, 'missing_required')
        self.assertEqual(result.field, 'arguments.a')

    def test_result_is_frozen_and_to_dict_returns_fresh_copy(self):
        result = build_validator().validate('ping', {})
        with self.assertRaises(FrozenInstanceError):
            result.decision = DENY
        payload = result.to_dict()
        payload['decision'] = DENY
        payload['tool'] = 'tampered'
        self.assertEqual(result.decision, ALLOW)
        self.assertEqual(result.tool, 'ping')
        fresh = result.to_dict()
        self.assertEqual(fresh['decision'], ALLOW)
        self.assertEqual(fresh['tool'], 'ping')

    def test_reason_strings_do_not_echo_untrusted_values(self):
        validator = build_validator()
        secret = 's3cr3t-value-with-\n-newline'
        result = validator.validate('notify', {'text': secret * 10})
        self.assertEqual(result.decision, DENY)
        self.assertEqual(result.code, 'constraint_failed')
        self.assertNotIn(secret, result.reason)
        self.assertNotIn(secret, result.field or '')

        result = validator.validate('unknown-' + secret, {})
        self.assertEqual(result.decision, DENY)
        self.assertEqual(result.code, 'invalid_tool_name')
        self.assertIsNone(result.tool)
        self.assertNotIn(secret, result.reason)

        printable_secret = 'unknown-s3cr3t-tool'
        result = validator.validate(printable_secret, {})
        self.assertEqual(result.decision, DENY)
        self.assertEqual(result.code, 'unknown_tool')
        self.assertNotIn(printable_secret, result.reason)


class TestStrictJsonParsing(unittest.TestCase):
    def test_valid_json_string_matches_object_api(self):
        validator = build_validator()
        arguments = {'query': 'ai agents', 'limit': 3, 'mode': 'fast'}
        raw = json.dumps(arguments)

        from_json = validator.validate_json('search_docs', raw)
        from_object = validator.validate('search_docs', arguments)

        self.assertEqual(from_json.decision, ALLOW)
        self.assertEqual(from_json, from_object)
        self.assertEqual(from_json.tool, 'search_docs')
        self.assertEqual(from_json.code, 'allowed')

        missing = json.dumps({'limit': 2})
        denied_json = validator.validate_json('search_docs', missing)
        denied_object = validator.validate('search_docs', {'limit': 2})
        self.assertEqual(denied_json, denied_object)
        self.assertEqual(denied_json.code, 'missing_required')
        self.assertEqual(denied_json.field, 'arguments.query')

    def test_malformed_lenient_and_non_object_json(self):
        validator = build_validator()
        malformed = [
            '{"query": }',
            '{"query": "ai",}',          # trailing comma
            "{'query': 'ai'}",            # single quotes
            '{"query": "ai"} // comment',  # trailing comment
            '{query: "ai"}',              # unquoted key
        ]
        for raw in malformed:
            with self.subTest(raw=raw):
                result = validator.validate_json('search_docs', raw)
                self.assertEqual(result.decision, DENY)
                self.assertEqual(result.code, 'invalid_json')
                self.assertEqual(result.field, 'arguments')

        for raw in ('[]', '"hello"', '42', 'true', 'null'):
            with self.subTest(raw=raw):
                result = validator.validate_json('search_docs', raw)
                self.assertEqual(result.decision, DENY)
                self.assertEqual(result.code, 'invalid_arguments')
                self.assertEqual(result.field, 'arguments')

    def test_non_string_arguments_are_rejected(self):
        validator = build_validator()
        for raw in ({'query': 'ai'}, None, ['query'], b'{"query": "ai"}'):
            with self.subTest(raw=type(raw).__name__):
                result = validator.validate_json('search_docs', raw)
                self.assertEqual(result.decision, DENY)
                self.assertEqual(result.code, 'invalid_arguments')
                self.assertEqual(result.field, 'arguments')

    def test_duplicate_keys_are_rejected_at_any_depth(self):
        validator = build_validator()
        duplicates = [
            '{"query": "a", "query": "b"}',
            '{"query": "ai", "filters": {"language": "ro", "language": "en"}}',
            '{"query": "ai", "filters": {"language": "ro", "tags": ["a"], "tags": ["b"]}}',
        ]
        for raw in duplicates:
            with self.subTest(raw=raw):
                result = validator.validate_json('search_docs', raw)
                self.assertEqual(result.decision, DENY)
                self.assertEqual(result.code, 'invalid_json')

    def test_non_finite_constants_are_rejected_at_parse(self):
        validator = build_validator()
        for token in ('NaN', 'Infinity', '-Infinity'):
            raw = '{"query": "ai", "threshold": %s}' % token
            with self.subTest(token=token):
                result = validator.validate_json('search_docs', raw)
                self.assertEqual(result.decision, DENY)
                self.assertEqual(result.code, 'invalid_json')

    def test_encoded_length_cap(self):
        validator = build_validator(
            limits=ValidationLimits(max_json_length=10)
        )
        raw = json.dumps({'query': 'ai'})
        self.assertGreater(len(raw), 10)
        result = validator.validate_json('search_docs', raw)
        self.assertEqual(result.decision, DENY)
        self.assertEqual(result.code, 'limit_exceeded')

    def test_tool_name_is_resolved_before_parsing(self):
        validator = build_validator()
        result = validator.validate_json('not_a_tool', '{not json')
        self.assertEqual(result.decision, DENY)
        self.assertEqual(result.code, 'unknown_tool')
        self.assertEqual(result.tool, 'not_a_tool')

        for invalid_name in (123, 'bad\nname', 'surrogate' + chr(0xD800)):
            with self.subTest(invalid_name=invalid_name):
                bad_name = validator.validate_json(invalid_name, '{}')
                self.assertEqual(bad_name.code, 'invalid_tool_name')
                self.assertIsNone(bad_name.tool)


class TestSafeIntegerLimits(unittest.TestCase):
    def test_default_boundary_is_javascript_safe_integer_range(self):
        self.assertEqual(ValidationLimits().max_integer_abs, 2**53 - 1)
        validator = ToolCallValidator(
            {
                't': {
                    'properties': {
                        'n': {'type': 'integer'},
                        'f': {'type': 'number'},
                    }
                }
            }
        )
        self.assertTrue(validator.validate('t', {'n': 2**53 - 1}).allowed)
        self.assertTrue(validator.validate('t', {'n': -(2**53 - 1)}).allowed)

        for value in (2**53, 2**53 + 1, -(2**53), -(2**53 + 1)):
            with self.subTest(value=value):
                result = validator.validate('t', {'n': value})
                self.assertEqual(result.decision, DENY)
                self.assertEqual(result.code, 'limit_exceeded')
                self.assertEqual(result.field, 'arguments')

        # Floats are already IEEE-754 doubles and are not subject to the
        # arbitrary-precision integer cap.
        self.assertTrue(validator.validate('t', {'f': 1e100}).allowed)
        # Booleans are not integers for the cap or the schema.
        bool_result = validator.validate('t', {'n': True})
        self.assertEqual(bool_result.code, 'invalid_type')
        self.assertEqual(bool_result.field, 'arguments.n')

    def test_cap_applies_inside_arrays_objects_and_number_fields(self):
        validator = ToolCallValidator(
            {
                't': {
                    'properties': {
                        'ns': {'type': 'array', 'items': {'type': 'integer'}},
                        'obj': {
                            'type': 'object',
                            'properties': {'n': {'type': 'integer'}},
                        },
                        'f': {'type': 'number'},
                    }
                }
            }
        )
        self.assertTrue(validator.validate('t', {'ns': [1, 2, 3]}).allowed)
        for arguments in (
            {'ns': [1, 2**60]},
            {'obj': {'n': 2**60}},
            {'f': 2**60},
        ):
            with self.subTest(arguments=arguments):
                result = validator.validate('t', arguments)
                self.assertEqual(result.decision, DENY)
                self.assertEqual(result.code, 'limit_exceeded')

    def test_custom_cap_and_explicit_opt_out(self):
        capped = ToolCallValidator(
            {'t': {'properties': {'n': {'type': 'integer'}}}},
            limits=ValidationLimits(max_integer_abs=100),
        )
        self.assertTrue(capped.validate('t', {'n': 100}).allowed)
        for value in (101, -101):
            with self.subTest(value=value):
                result = capped.validate('t', {'n': value})
                self.assertEqual(result.code, 'limit_exceeded')

        unbounded = ToolCallValidator(
            {'t': {'properties': {'n': {'type': 'integer'}}}},
            limits=ValidationLimits(max_integer_abs=None),
        )
        self.assertTrue(unbounded.validate('t', {'n': 10**40}).allowed)

    def test_invalid_integer_limit_configuration(self):
        for bad in (True, 0, -5, '100', 1.5):
            with self.subTest(bad=bad):
                with self.assertRaises(ValueError):
                    ValidationLimits(max_integer_abs=bad)


class TestReservedKeys(unittest.TestCase):
    def test_reserved_keys_denied_with_precise_paths(self):
        validator = build_validator()
        cases = [
            ({'query': 'ai', '__proto__': {}}, 'arguments.__proto__'),
            ({'query': 'ai', 'constructor': {}}, 'arguments.constructor'),
            (
                {
                    'query': 'ai',
                    'filters': {'language': 'ro', 'prototype': {}},
                },
                'arguments.filters.prototype',
            ),
        ]
        for arguments, expected_field in cases:
            with self.subTest(expected_field=expected_field):
                result = validator.validate('search_docs', arguments)
                self.assertEqual(result.decision, DENY)
                self.assertEqual(result.code, 'reserved_key')
                self.assertEqual(result.field, expected_field)

        batch = ToolCallValidator(
            {
                'batch': {
                    'properties': {
                        'items': {
                            'type': 'array',
                            'items': {
                                'type': 'object',
                                'properties': {'name': {'type': 'string'}},
                            },
                        }
                    }
                }
            }
        )
        result = batch.validate(
            'batch',
            {'items': [{'name': 'ok'}, {'constructor': {'x': 1}}]},
        )
        self.assertEqual(result.code, 'reserved_key')
        self.assertEqual(result.field, 'arguments.items[1].constructor')

    def test_reserved_names_allowed_as_values_but_not_schema_keys(self):
        validator = build_validator()
        # The same tokens are harmless as ordinary string *values*.
        self.assertTrue(
            validator.validate('notify', {'text': '__proto__'}).allowed
        )

        invalid_schemas = [
            {'__proto__': {'type': 'string'}},
            {'constructor': {'type': 'integer'}},
            {'prototype': {'type': 'boolean'}},
            {
                'outer': {
                    'type': 'object',
                    'properties': {'prototype': {'type': 'string'}},
                }
            },
        ]
        for properties in invalid_schemas:
            with self.subTest(properties=list(properties)):
                with self.assertRaises(ValueError):
                    ToolCallValidator(
                        {'t': {'properties': properties}}
                    )


class TestSurrogateAndUnicodeScalars(unittest.TestCase):
    def test_lone_surrogate_values_and_keys_denied(self):
        validator = build_validator()
        result = validator.validate(
            'notify', {'text': 'ok' + chr(0xD800)}
        )
        self.assertEqual(result.decision, DENY)
        self.assertEqual(result.code, 'invalid_arguments')
        self.assertEqual(result.field, 'arguments')

        key_result = validator.validate(
            'search_docs',
            {'query': 'ai', 'bad' + chr(0xD800): 'v'},
        )
        self.assertEqual(key_result.decision, DENY)
        self.assertEqual(key_result.code, 'invalid_arguments')

    def test_surrogate_escape_in_json_is_decoded_then_denied(self):
        validator = build_validator()
        # The JSON escape itself is syntactically valid; the decoded scalar is
        # what the structural pass rejects.
        raw = '{"text": "ok\\uDEAD"}'
        result = validator.validate_json('notify', raw)
        self.assertEqual(result.decision, DENY)
        self.assertEqual(result.code, 'invalid_arguments')

    def test_valid_unicode_scalars_still_allowed(self):
        validator = build_validator()
        for text in ('🤖', 'Bună ziua 🤖', 'e' + chr(0x0301)):
            with self.subTest(text=text):
                self.assertTrue(
                    validator.validate('notify', {'text': text}).allowed
                )


class TestLimitCapsAndToolNameLength(unittest.TestCase):
    def test_all_limits_have_hard_upper_bounds(self):
        # Values exactly at the ceilings are accepted.
        ValidationLimits(
            max_object_keys=10_000,
            max_array_items=100_000,
            max_string_length=1_000_000,
            max_total_nodes=1_000_000,
            max_tool_name_length=1_024,
            max_json_length=10_000_000,
        )
        over = [
            {'max_depth': 65},
            {'max_object_keys': 10_001},
            {'max_array_items': 100_001},
            {'max_string_length': 1_000_001},
            {'max_total_nodes': 1_000_001},
            {'max_tool_name_length': 1_025},
            {'max_json_length': 10_000_001},
        ]
        for kwargs in over:
            with self.subTest(kwargs=kwargs):
                with self.assertRaises(ValueError):
                    ValidationLimits(**kwargs)

    def test_tool_name_length_is_enforced_and_not_echoed(self):
        validator = ToolCallValidator(
            {'ok': {'properties': {}}},
            limits=ValidationLimits(max_tool_name_length=5),
        )
        too_long = validator.validate('abcdef', {})
        self.assertEqual(too_long.decision, DENY)
        self.assertEqual(too_long.code, 'invalid_tool_name')
        self.assertIsNone(too_long.tool)

        at_limit_unknown = validator.validate('abcde', {})
        self.assertEqual(at_limit_unknown.code, 'unknown_tool')
        self.assertEqual(at_limit_unknown.tool, 'abcde')

        self.assertTrue(validator.validate('ok', {}).allowed)

    def test_configured_tool_name_over_cap_rejected(self):
        with self.assertRaises(ValueError):
            ToolCallValidator(
                {'x' * 100: {'properties': {}}},
                limits=ValidationLimits(max_tool_name_length=10),
            )

    def test_configured_tool_name_with_non_printable_chars_rejected(self):
        bad_names = (
            'bad\nname',
            '\x1b[31mred',
            'nul\x00name',
            'separator\u2028name',
            'surrogate' + chr(0xD800),
        )
        for bad_name in bad_names:
            with self.subTest(bad_name=bad_name):
                with self.assertRaises(ValueError):
                    ToolCallValidator({bad_name: {'properties': {}}})

        printable = ToolCallValidator({'café': {'properties': {}}})
        self.assertTrue(printable.validate('café', {}).allowed)


if __name__ == '__main__':
    unittest.main()
