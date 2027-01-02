"""Deterministic pre-execution validator for agent tool calls (G5).

This package is a pure, offline policy gate. It never executes tools or
performs network/filesystem I/O. See ``README.md`` in this directory for the
full contract.
"""

from .tool_call_validator import (
    ALLOW,
    DENY,
    ToolCallValidator,
    ValidationLimits,
    ValidationResult,
)

__all__ = [
    'ALLOW',
    'DENY',
    'ToolCallValidator',
    'ValidationLimits',
    'ValidationResult',
]
