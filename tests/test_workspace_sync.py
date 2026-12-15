"""Public editor protocol regression tests for externally changed source files."""

import shutil
from pathlib import Path
from typing import Any

import pytest

from arction.editor.persistence import read_sources
from arction.editor.session import ProjectSession
from arction.editor.sync import merge_sources

EXAMPLE = Path(__file__).parents[1] / "examples/auto_headlight_poc"
FRAME = "frm:front_can.sensor_cluster_01"


@pytest.fixture
def project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> ProjectSession:
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path))
    return ProjectSession(shutil.copytree(EXAMPLE, tmp_path / "vehicle"))


def rpc(project: ProjectSession, method: str, **kwargs: Any) -> Any:
    return project.call(method, {"version": project.version, **kwargs})


def test_external_rename_requires_explicit_reload(project: ProjectSession) -> None:
    name = next(name for name in project.sources if name != "arction.yaml")
    src = project.root / name
    dst = src.with_name("relocated.yaml")
    src.rename(dst)
    relative = dst.relative_to(project.root).as_posix()
    change = rpc(project, "project.externalStatus")
    assert change["changed"]
    assert {"path": name, "kind": "deleted"} in change["files"]
    assert {"path": relative, "kind": "added"} in change["files"]
    assert name in project.sources
    rpc(project, "project.externalApply", revision=change["revision"])
    assert relative in project.sources
    assert not rpc(project, "project.externalStatus")["changed"]


def test_conflicts_and_stale_review_keep_both_copies(project: ProjectSession) -> None:
    record = rpc(project, "entity.get", id=FRAME)
    name = record["file"]
    path = project.root / name
    original = project.base[name]
    rpc(project, "entity.update", **{**record, "data": {**record["data"], "cycle_time_ms": 25}})
    disk = original.replace("cycle_time_ms: 20", "cycle_time_ms: 30", 1)
    path.write_text(disk, encoding="utf-8")
    change = rpc(project, "project.externalStatus")
    report = rpc(project, "project.externalReview", revision=change["revision"])
    assert report["files"][0]["conflict"]
    with pytest.raises(ValueError, match="Resolve"):
        rpc(project, "project.externalApply", revision=change["revision"])
    path.write_text(disk + "\n# update\n", encoding="utf-8")
    with pytest.raises(ValueError, match="Disk changed again"):
        rpc(project, "project.externalApply", revision=change["revision"])
    change = rpc(project, "project.externalStatus")
    rpc(project, "project.externalApply", revision=change["revision"], resolutions={name: "studio"})
    assert "cycle_time_ms: 25" in project.sources[name]
    assert "cycle_time_ms: 30" in read_sources(project.root)[name]
    assert rpc(project, "history.undo")["dirty"] == []


def test_invalid_disk_yaml_never_replaces_session(project: ProjectSession) -> None:
    path = project.root / "arction.yaml"
    path.write_text("invalid: [", encoding="utf-8")
    change = rpc(project, "project.externalStatus")
    old = project.sources.copy()
    with pytest.raises(ValueError, match="Cannot reload"):
        rpc(project, "project.externalApply", revision=change["revision"])
    assert project.sources == old


def test_independent_edits_in_one_document_merge() -> None:
    merged, conflicts = merge_sources(
        {"p": "a: 1\nb: 2\nc: 3\n"},
        {"p": "a: 5\nb: 2\nc: 3\n"},
        {"p": "a: 1\nb: 2\nc: 7\n"},
    )
    assert conflicts == []
    assert merged == {"p": "a: 5\nb: 2\nc: 7\n"}
