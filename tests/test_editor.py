"""Integration tests against an isolated copy of the complete reference architecture."""

import json
import shutil
from pathlib import Path
from typing import Any

import pytest

from arction.core.graph import ArchitectureGraph
from arction.core.loader import Diagnostic, LoadedProject
from arction.editor import persistence, validation
from arction.editor.documents import merge, parse, render
from arction.editor.persistence import Store, read_sources
from arction.editor.session import ProjectSession

EXAMPLE = Path(__file__).parents[1] / "examples/auto_headlight_poc"
FRAME = "frm:front_can.sensor_cluster_01"


@pytest.fixture
def project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> ProjectSession:
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path))
    return ProjectSession(shutil.copytree(EXAMPLE, tmp_path / "Vehicle 01") / "arction.yaml")


def rpc(s: ProjectSession, method: str, **kwargs: Any) -> Any:
    return json.loads(json.dumps(s.call(method, {"version": s.version, **kwargs})))


def test_studio_graph_builds_match_variant_count(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[bool] = []
    original = validation.build_graph

    def count(
        loaded: LoadedProject, *, enforce_slot_uniqueness: bool = True,
    ) -> tuple[ArchitectureGraph, list[Diagnostic]]:
        calls.append(enforce_slot_uniqueness)
        return original(loaded, enforce_slot_uniqueness=enforce_slot_uniqueness)

    monkeypatch.setattr(validation, "build_graph", count)
    basic = validation.validate(tmp_path, {"arction.yaml": "project_name: Test\n"})
    assert set(basic.graphs) == set(basic.previews) == {""}
    assert not basic.issues
    assert any(row["key"] == "schema" and row["status"] == "passed" for row in basic.coverage)

    calls_without_variants = calls.copy()
    calls.clear()
    variants = validation.validate(EXAMPLE, read_sources(EXAMPLE))
    assert variants.graphs and "" not in variants.graphs
    assert variants.graphs.keys() == variants.previews.keys()
    assert all(any(row["variant"] == key for row in variants.coverage) for key in variants.graphs)
    assert calls == [False] + [True] * len(variants.graphs)
    assert calls_without_variants == [True]


def test_edit_save_reopen(project: ProjectSession) -> None:
    original = read_sources(project.root)
    row = rpc(project, "entity.get", id=FRAME)
    row["data"]["cycle_time_ms"] = 25
    assert rpc(project, "entity.update", **row)["dirty"] == [row["file"]]
    assert "cycle_time_ms: 25" in rpc(project, "project.diff")["diff"]
    assert read_sources(project.root) == original
    assert rpc(project, "history.undo")["dirty"] == []
    rpc(project, "history.redo")
    with pytest.raises(ValueError, match="stale"):
        project.call("project.save", {"version": 0})
    rpc(project, "project.save")
    original[row["file"]] = original[row["file"]].replace(
        "cycle_time_ms: 20", "cycle_time_ms: 25", 1
    )
    assert read_sources(project.root) == original
    reopened = ProjectSession(project.root)
    assert not reopened.report.issues
    for v in ("base_ev", "flagship_ev"):
        assert rpc(reopened, "project.getGraph", variant=v)["preview"][FRAME]["cycle_time_ms"] == 25


def test_references_and_rollback(project: ProjectSession, monkeypatch: pytest.MonkeyPatch) -> None:
    old = "ecu:zonal_front"
    p = {"id": old, "new": "ecu:front_zone"}
    assert len(rpc(project, "entity.rename", **p, preview=True)["references"]) > 3
    with pytest.raises(ValueError, match="Referenced"):
        rpc(project, "entity.delete", id=old)
    assert not project.state()["dirty"]
    state = rpc(project, "entity.rename", **p)
    assert len(state["dirty"]) > 3
    assert not state["issues"]
    assert old not in "".join(project.sources.values())
    original = persistence._replace

    def fail(path: Path, text: str) -> None:
        if path.name == Path(state["dirty"][1]).name:
            raise OSError("Locked file")
        original(path, text)

    monkeypatch.setattr(persistence, "_replace", fail)
    with pytest.raises(OSError, match="Locked"):
        rpc(project, "project.save")
    assert project.base == read_sources(project.root)
    monkeypatch.setattr(persistence, "_replace", original)
    rpc(project, "project.save")
    assert not ProjectSession(project.root).report.issues


def test_design_errors_survive_save_but_external_changes_block(project: ProjectSession) -> None:
    row = rpc(project, "entity.get", id=FRAME)
    row["data"]["signals"][0]["signal_ref"] = "sig:missing"
    rpc(project, "entity.update", **row)
    rpc(project, "project.save")
    with pytest.raises(ValueError, match="GRAPH"):
        ProjectSession(project.root).report.check()
    rpc(project, "history.undo")
    row = rpc(project, "entity.get", id=FRAME)
    row["data"]["signals"][0]["start_bit"] = 15
    state = rpc(project, "entity.update", **row)
    assert any(i.get("drc") and i["severity"] == "ERROR" for i in state["issues"])
    rpc(project, "project.save")
    with pytest.raises(ValueError, match="DRC"):
        ProjectSession(project.root).report.check()
    rpc(project, "history.undo")
    (project.root / "arction.yaml").write_text("# changed", encoding="utf-8")
    with pytest.raises(ValueError, match="outside"):
        rpc(project, "project.save")


def test_batch_rollback_and_undo_after_save(project: ProjectSession) -> None:
    original = read_sources(project.root)
    updated = rpc(project, "entity.get", id="@project")
    updated["data"]["description"] = "New description"
    created = {
        "create": True,
        "kind": "requirements",
        "data": {"title": "In progress"},
        "file": "requirements/draft.yaml",
    }
    with pytest.raises(ValueError, match="layer"):
        rpc(project, "project.batch", rows=[updated, created, {**created, "file": "safety/x.yaml"}])
    assert project.sources == original and project.version == 0
    rpc(project, "project.batch", rows=[updated, created])
    assert project.version == 1
    assert len(rpc(project, "history.undo")["dirty"]) == 0
    rpc(project, "history.redo")
    rpc(project, "project.save")
    assert (project.root / created["file"]).is_file()
    assert len(rpc(project, "history.undo")["dirty"]) == 2
    assert "-  - title: In progress" in rpc(project, "project.diff")["diff"]
    rpc(project, "project.save")
    assert read_sources(project.root) == original


def test_repair_draft_ids_and_incomplete_objects(project: ProjectSession) -> None:
    path = "requirements/draft.yaml"
    entry = {"file": path, "kind": "requirements"}
    for data in [
        {},
        {"id": "REQ-A", "title": "Original"},
        {"id": "REQ-A", "title": "Duplicate"},
    ]:
        rpc(project, "entity.create", **entry, data=data)
    rpc(project, "project.save")
    assert "@draft:" not in (project.root / path).read_text()
    opened = ProjectSession(project.root)
    rows = [r for r in opened.rows if r["file"] == path]
    assert len({r["id"] for r in rows}) == 3
    assert {issue["field"] for issue in opened.report.issues} == {"id", "title"}
    assert all(issue["id"] == rows[0]["id"] for issue in opened.report.issues)
    rpc(opened, "entity.update", id=rows[0]["id"], data={"id": "REQ-B", "title": "New"})
    assert any(
        i["code"] == "GRAPH-DUP-ID" and i["id"] == rows[2]["id"] for i in opened.report.issues
    )
    rpc(opened, "entity.delete", id=rows[2]["id"])
    assert rpc(opened, "entity.get", id="REQ-A")["data"]["title"] == "Original"
    rpc(opened, "project.save")
    assert not ProjectSession(project.root).report.issues


def test_create_delete_paths_and_plugins(project: ProjectSession) -> None:
    entry = {"kind": "requirements", "data": {"id": "REQ-DEMO", "title": "Test"}}
    for path in ["requirements/../other.yaml", "requirements/x:evil.yaml", "topology/x.yaml"]:
        with pytest.raises(ValueError):
            rpc(project, "entity.create", file=path, **entry)
    rpc(project, "entity.create", file="requirements/sub/demo.yml", **entry)
    rpc(project, "entity.delete", id="REQ-DEMO")
    config = rpc(project, "entity.get", id="@project")
    config["data"]["drc"]["plugins"] = ["missing:Rule"]
    assert rpc(project, "entity.update", **config)["issues"][0]["code"] == "PLUGIN"
    rpc(project, "project.getGraph", variant="base_ev")
    rpc(project, "project.save")


def test_recovery(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path))
    store = Store(tmp_path)
    store.journal.parent.mkdir(parents=True)
    store.journal.write_text(json.dumps({"arction.yaml": ["old", "new"]}))
    (tmp_path / "arction.yaml").write_text("new")
    store.recover()
    assert (tmp_path / "arction.yaml").read_text() == "old"


def test_scalar_styles() -> None:
    original = 'key: 0x2A0  # can id\r\nname: "Sample"\r\n'
    doc = parse(original)
    merge(doc, {"key": 0x2B0, "name": "Other"})
    assert render(doc, original) == original.replace("2A0", "2B0").replace("Sample", "Other")


def test_nested_rename_and_feature_expression(project: ProjectSession) -> None:
    old = "pwr:pdc_main.efuse_04"
    new = "pwr:pdc_main.efuse_front"
    changed = rpc(project, "entity.rename", id=old, new=new)
    assert not changed["issues"]
    assert "fm:pwr.pdc_main.efuse_front::open" in project.sources["safety/fmea_ratings.yaml"]
    rpc(project, "entity.rename", id="headlight_type", new="lamp_type")
    assert not project.report.issues
    assert "headlight_type" not in "".join(project.sources.values())
    rpc(project, "project.save")


def test_local_draft_restore_and_discard(project: ProjectSession) -> None:
    before = read_sources(project.root)
    rpc(project, "entity.create", kind="requirements", file="requirements/draft.yaml", data={})
    assert read_sources(project.root) == before
    restarted = ProjectSession(project.root)
    assert restarted.state()["recovery"] == "available"
    with pytest.raises(ValueError, match="Restore or discard"):
        rpc(restarted, "project.save")
    restored = rpc(restarted, "project.restore")
    assert restored["dirty"] == ["requirements/draft.yaml"]
    assert restored["issues"] and restored["undo"]
    rpc(restarted, "history.undo")
    assert not restarted.store.snapshot.exists()
    rpc(restarted, "history.redo")
    rpc(restarted, "project.save")
    assert not restarted.store.snapshot.exists()
    rpc(restarted, "history.undo")
    after = ProjectSession(project.root)
    assert after.state()["recovery"] == "available"
    assert not rpc(after, "project.discard")["dirty"]
    assert not after.store.snapshot.exists()
    assert after.report.issues


def test_recovery_conflict_never_overwrites(project: ProjectSession) -> None:
    rpc(project, "entity.create", kind="requirements", file="requirements/new.yaml", data={})
    manifest = project.root / "arction.yaml"
    manifest.write_bytes(manifest.read_bytes() + b"\n")
    saved = read_sources(project.root)
    restarted = ProjectSession(project.root)
    assert restarted.state()["recovery"] == "conflict"
    with pytest.raises(ValueError, match="conflict"):
        rpc(restarted, "project.restore")
    rpc(restarted, "project.discard")
    assert read_sources(project.root) == saved
