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


@pytest.mark.parametrize(
    ("schema", "variant", "drc", "blocked"),
    [
        ("1.2", "base_ev", True, False),
        ("1.2", "flagship_ev", True, True),
        ("1.2", "", True, True),
        ("1.2", "base_ev", False, True),
        ("1.1", "base_ev", True, True),
    ],
)
def test_release_checks_relevant_diagnostics(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
    schema: str, variant: str, drc: bool, blocked: bool,
) -> None:
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path))
    editor = ProjectSession(shutil.copytree("examples/auto_headlight_poc", tmp_path / "source"))
    # Isolate delivery filtering from validation and bundle construction.
    for graph in editor.report.graphs.values():
        graph.config = graph.config.model_copy(update={"schema_version": schema})
    editor.report.issues = [{
        "severity": "ERROR", "code": "TEST", "message": "Diagnostic",
        "variant": variant, "drc": drc,
    }]
    monkeypatch.setattr(editor, "call", lambda *_: editor.state())
    monkeypatch.setattr("arction.editor.delivery.require_release_ready", lambda *_: None)
    monkeypatch.setattr(
        "arction.editor.delivery.build_variant_bundle",
        lambda _, path, **kwargs: path.mkdir(parents=True),
    )
    params = {"version": 0, "out": str(tmp_path), "variants": ["flagship_ev"]}
    if blocked:
        with pytest.raises(ValueError, match="TEST: Diagnostic"):
            release(editor, params)
    else:
        assert release(editor, params)["variants"] == ["flagship_ev"]
