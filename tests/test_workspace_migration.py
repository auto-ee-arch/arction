"""Schema upgrade preview, exact recovery copies and transactional application."""

import shutil
from pathlib import Path

import pytest

from arction.editor import persistence
from arction.editor.documents import parse
from arction.editor.migration import apply_migration, preview_migration
from arction.editor.persistence import read_sources

EXAMPLE = Path(__file__).parents[1] / "examples/auto_headlight_poc"


@pytest.fixture
def project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "profile"))
    root = shutil.copytree(EXAMPLE, tmp_path / "legacy")
    (root / ".layout").write_bytes(b"layout\x00data")
    return root


def test_preview_is_read_only_and_requires_confirmation(project: Path) -> None:
    original = read_sources(project)
    plan = preview_migration(project)
    assert plan.from_version == "1.1"
    assert plan.removed
    assert "arction.yaml" in plan.changed_files
    assert read_sources(project) == original
    with pytest.raises(ValueError, match="Confirm"):
        apply_migration(plan)
    assert not project.with_name("legacy-backups").exists()


def test_migration_backs_up_original_and_archives(project: Path) -> None:
    original = read_sources(project)
    plan = preview_migration(project / "arction.yaml")
    backup = apply_migration(plan, confirmed=True)
    assert backup.parent == project.with_name("legacy-backups")
    assert read_sources(project) == plan.proposed
    assert read_sources(backup / "original-project") == original
    assert (backup / "original-project/.layout").read_bytes() == b"layout\x00data"
    assert (project / ".layout").read_bytes() == b"layout\x00data"
    for filename in plan.removed:
        assert (backup / "electrical-data" / filename).read_bytes() == original[filename].encode()
    assert "migration-report.json" in (backup / "manifest.sha256").read_text(encoding="utf-8")
    assert parse(read_sources(project)["arction.yaml"])["schema_version"] == "1.2"


def test_reject_stale_preview_and_future_schema(project: Path) -> None:
    plan = preview_migration(project)
    config = project / "arction.yaml"
    config.write_text('schema_version: "2.0"\n', encoding="utf-8")
    with pytest.raises(ValueError, match="changed after preview"):
        apply_migration(plan, confirmed=True)
    with pytest.raises(ValueError, match=r"expected 1\.0 or 1\.1"):
        preview_migration(project)


def test_failed_second_write_rolls_back_first(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    original = read_sources(project)
    plan = preview_migration(project)
    real_replace = persistence._replace
    outcome = {"failure_injected": False}

    def fail_once(path: Path, text: str) -> None:
        if (
            path.is_relative_to(project)
            and path.name != "arction.yaml"
            and not outcome["failure_injected"]
        ):
            outcome["failure_injected"] = True
            raise OSError("test interruption")
        real_replace(path, text)

    monkeypatch.setattr(persistence, "_replace", fail_once)
    with pytest.raises(OSError, match="test interruption"):
        apply_migration(plan, confirmed=True)
    assert read_sources(project) == original
    assert list(project.with_name("legacy-backups").glob("*/manifest.sha256"))
