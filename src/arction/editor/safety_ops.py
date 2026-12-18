"""Arction 0.7 RPC handlers (placeholder registry; populated during Phase B/C)."""

from __future__ import annotations

from collections.abc import Callable
from typing import TYPE_CHECKING

from arction.editor.documents import Record

if TYPE_CHECKING:
    from arction.editor.session import ProjectSession

Handler = Callable[["ProjectSession", Record], Record]

# Method name -> handler. Read-only handlers must not call project.batch.
METHODS: dict[str, Handler] = {}
