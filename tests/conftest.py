"""Shared pytest fixtures for Arction tests."""

from __future__ import annotations

import shutil
from collections.abc import Callable
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parent.parent
EXAMPLE_POC = REPO_ROOT / "examples" / "auto_headlight_poc"


@pytest.fixture
def example_poc_dir() -> Path:
    """Path to the bundled examples/auto_headlight_poc repository."""
    return EXAMPLE_POC


@pytest.fixture
def clone_poc(tmp_path: Path) -> Callable[[], Path]:
    """Return a factory that clones auto_headlight_poc into a writable temp directory."""

    def _clone() -> Path:
        dst = tmp_path / "poc"
        shutil.copytree(EXAMPLE_POC, dst)
        return dst

    return _clone
