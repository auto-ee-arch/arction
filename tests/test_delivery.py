"""Offline release must never clear a user directory or reuse a stale preview."""

import shutil
from pathlib import Path

import pytest

from arction.editor.delivery import release
from arction.editor.session import ProjectSession
from arction.initialize import initialize_project


def test_release_requires_current_saved_design(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path))
    path = tmp_path / "source"
    shutil.copytree("examples/auto_headlight_poc", path)
    editor = ProjectSession(path)
    params = {"version": 0, "out": str(tmp_path), "variants": ["flagship_ev"]}

    def reject_plugins(*args: object) -> None:
        pytest.fail("Attempted to load external rules")

    monkeypatch.setattr("arction.drc.load_plugin_rules", reject_plugins)
    result = release(editor, params)
    output = Path(result["path"])
    assert (output / "flagship_ev" / "manifest.sha256").is_file()
    assert len(list(output.iterdir())) == 1
    manifest = path / "arction.yaml"
    manifest.write_text(manifest.read_text() + "\n")
    with pytest.raises(ValueError, match="changed on disk"):
        release(editor, params)


def test_no_release_on_empty_or_dirty_project(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path))
    editor = ProjectSession(initialize_project(tmp_path / "new"))
    with pytest.raises(ValueError, match="No requirements authored"):
        release(editor, {"version": 0, "out": str(tmp_path)})
    editor.call(
        "entity.create",
        {
            "version": 0,
            "kind": "requirements",
            "file": "requirements/new.yaml",
            "data": {"title": "Light"},
        },
    )
    with pytest.raises(ValueError, match="save"):
        release(editor, {"version": 1, "out": str(tmp_path)})
    assert not list(tmp_path.glob("release-*"))
