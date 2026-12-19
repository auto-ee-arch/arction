"""Typed exception hierarchy for the local Arction Python SDK (COL04-SDK, ADR 0051)."""

from __future__ import annotations


class ArctionSdkError(Exception):
    """Base error for local Arction Python SDK operations."""


class StaleRevisionError(ArctionSdkError):
    """Raised when `expected_revision` does not match the current canonical snapshot hash."""


class ReadOnlyBaselineError(ArctionSdkError):
    """Raised when attempting to mutate a read-only, future-schema, or immutable baseline."""


class BatchRollbackError(ArctionSdkError):
    """Raised when a transactional batch fails and rolls back with zero partial disk writes."""
