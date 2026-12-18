"""Phase E acceptance regression suite: REG-001, 002, 004, 006, 012, 014, 015, 016."""

from __future__ import annotations

import shutil
from pathlib import Path
from typing import Any

import pytest

from arction.analysis.safety import analyze_safety, compare_safety_reports
from arction.core.graph import build_graph
from arction.core.loader import load_project
from arction.core.slicer import slice_project_variant
from arction.editor.delivery import release
from arction.editor.migration import apply_migration, preview_migration
from arction.editor.persistence import read_sources
from arction.editor.session import ProjectSession

EXAMPLE_11 = Path(__file__).parents[1] / "examples/auto_headlight_poc"


def _ee_b2_source() -> Path:
    for candidate in (
        Path("/ee-arch-example1"),
        Path(__file__).parents[2] / "ee-arch-example1",
    ):
        if (candidate / "arction.yaml").is_file():
            return candidate
    pytest.skip("ee-arch-example1 reference repository not mounted")


def _rpc(session: ProjectSession, method: str, **kwargs: Any) -> Any:
    return session.call(method, {"version": session.version, **kwargs})


def test_reg001_open_save_as_reopen_integrity(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """REG-001: Open, save-as to isolated dir, reopen -> 32 ECUs, 10 networks, identical IDs."""
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "profile"))
    b2_copy = shutil.copytree(_ee_b2_source(), tmp_path / "b2_reg001")
    session = ProjectSession(b2_copy)
    ecus = [r for r in session.rows if r["kind"] == "ecus"]
    nets = [r for r in session.rows if r["kind"] == "networks"]
    assert len(ecus) == 32
    assert len(nets) == 10
    original_ids = sorted(r["id"] for r in session.rows)

    # Save-as copy and reopen
    save_as_dir = shutil.copytree(b2_copy, tmp_path / "b2_save_as")
    reopened = ProjectSession(save_as_dir)
    assert len([r for r in reopened.rows if r["kind"] == "ecus"]) == 32
    assert len([r for r in reopened.rows if r["kind"] == "networks"]) == 10
    assert sorted(r["id"] for r in reopened.rows) == original_ids
    assert read_sources(save_as_dir) == read_sources(b2_copy)


def test_reg002_incremental_vs_full_validation_parity_on_b2(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """REG-002: Incremental and full validation match on B2 (0 errors/warnings/blockers)."""
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "profile"))
    b2_copy = shutil.copytree(_ee_b2_source(), tmp_path / "b2_reg002")
    session = ProjectSession(b2_copy)
    base_state = session.state()
    assert not [i for i in base_state["issues"] if i["severity"] in {"ERROR", "WARNING"}]
    assert not base_state["release_blockers"]

    # Touch one requirement description and compare incremental vs forced full
    req = next(r for r in session.rows if r["kind"] == "requirements")
    updated = {**req["data"], "description": str(req["data"].get("description", "")) + " [checked]"}
    inc_state = _rpc(session, "entity.update", id=req["id"], kind="requirements", data=updated)
    assert session.report.incremental is True
    full_state = _rpc(session, "validation.forceFull")
    assert session.report.incremental is False
    assert inc_state["issues"] == full_state["issues"]
    assert inc_state["release_blockers"] == full_state["release_blockers"]


def test_reg004_79_deployments_and_orphan_component_detection(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """REG-004: Initial 79 deployments; removing one flags the undeployed component."""
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "profile"))
    b2_copy = shutil.copytree(_ee_b2_source(), tmp_path / "b2_reg004")
    session = ProjectSession(b2_copy)
    allocs = [r for r in session.rows if r["kind"] == "software_allocations"]
    assert len(allocs) == 79

    target_alloc = allocs[0]
    target_comp = target_alloc["data"]["component_ref"]
    _rpc(session, "entity.delete", id=target_alloc["id"])
    hs = session.state()["health_summary"]["default"]
    comp_dep = hs["dimensions"]["design_completeness"]["metrics"]["component_deployment"]
    assert comp_dep["numerator"] == 78
    assert comp_dep["denominator"] == 79
    assert target_comp in comp_dep["affected_ids"]


def test_reg006_mixed_asil_partition_removal_triggers_drc_saf_003(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """REG-006: Removing required partition on mixed-ASIL ECU triggers DRC-SAF-003."""
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "profile"))
    b2_copy = shutil.copytree(_ee_b2_source(), tmp_path / "b2_reg006")
    session = ProjectSession(b2_copy)

    # Locate a mixed-ASIL ECU allocation that currently declares a partition
    comp_asils = {
        r["id"]: r["data"].get("asil", "QM")
        for r in session.rows
        if r["kind"] == "logical_components"
    }
    by_ecu: dict[str, list[dict[str, Any]]] = {}
    for alloc in session.rows:
        if alloc["kind"] == "software_allocations":
            by_ecu.setdefault(str(alloc["data"]["ecu_ref"]), []).append(alloc)

    mixed_alloc = next(
        a
        for allocs in by_ecu.values()
        if len({comp_asils.get(a["data"]["component_ref"], "QM") for a in allocs}) > 1
        for a in allocs
        if a["data"].get("partition")
    )
    stripped = {**mixed_alloc["data"]}
    stripped.pop("partition", None)
    stripped.pop("partition_asil", None)
    state = _rpc(
        session,
        "entity.update",
        id=mixed_alloc["id"],
        kind="software_allocations",
        data=stripped,
    )
    saf003 = [i for i in state["issues"] if i["code"] == "DRC-SAF-003"]
    assert saf003
    assert any(i["id"] == mixed_alloc["id"] and i.get("field") == "partition" for i in saf003)


def test_reg012_valid_release_then_blocked_retry_preserves_first_release(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """REG-012: Valid release succeeds; blocked retry fails without touching first release."""
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "profile"))
    b2_copy = shutil.copytree(_ee_b2_source(), tmp_path / "b2_reg012")
    out_dir = tmp_path / "releases"
    out_dir.mkdir()

    session = ProjectSession(b2_copy)
    rel = release(session, {"version": session.version, "out": str(out_dir)})
    rel_dir = Path(rel["path"])
    assert (rel_dir / "default" / "manifest.sha256").is_file()
    assert (rel_dir / "default" / "release_metadata.json").is_file()
    first_bytes = {
        p.relative_to(rel_dir).as_posix(): p.read_bytes()
        for p in sorted(rel_dir.rglob("*"))
        if p.is_file()
    }

    # Introduce a DRC error (broken reference) and save, then attempt second release
    bad_alloc = next(r for r in session.rows if r["kind"] == "software_allocations")
    bad_data = {**bad_alloc["data"], "ecu_ref": "ecu:missing_for_reg012"}
    _rpc(session, "entity.update", id=bad_alloc["id"], kind="software_allocations", data=bad_data)
    _rpc(session, "project.save")
    with pytest.raises(ValueError, match="GRAPH-REF"):
        release(session, {"version": session.version, "out": str(out_dir)})

    after_bytes = {
        p.relative_to(rel_dir).as_posix(): p.read_bytes()
        for p in sorted(rel_dir.rglob("*"))
        if p.is_file()
    }
    assert after_bytes == first_bytes


def test_reg014_legacy_migration_and_future_version_readonly(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """REG-014: Legacy copy migrates preserving refs; simulated future 2.0 stays untouched."""
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "profile"))
    legacy_copy = shutil.copytree(EXAMPLE_11, tmp_path / "legacy_reg014")
    plan = preview_migration(legacy_copy)
    assert plan.changed_files
    backup = apply_migration(plan, confirmed=True)
    assert (backup / "manifest.sha256").is_file()
    assert preview_migration(legacy_copy).changed_files == []

    # Future schema 2.0
    future_copy = shutil.copytree(_ee_b2_source(), tmp_path / "future_reg014")
    manifest = future_copy / "arction.yaml"
    manifest.write_text(
        manifest.read_text(encoding="utf-8").replace("1.2", "2.0", 1),
        encoding="utf-8",
    )
    before = {
        p.relative_to(future_copy).as_posix(): p.read_bytes()
        for p in sorted(future_copy.rglob("*"))
        if p.is_file()
    }
    session = ProjectSession(future_copy)
    assert session.read_only is True
    assert any(i["code"] == "LOAD-FUTURE-SCHEMA" for i in session.state()["issues"])
    with pytest.raises(ValueError, match="LOAD-FUTURE-SCHEMA"):
        _rpc(session, "project.save")
    after = {
        p.relative_to(future_copy).as_posix(): p.read_bytes()
        for p in sorted(future_copy.rglob("*"))
        if p.is_file()
    }
    assert after == before


def test_reg015_batch_edit_30_frames_single_undo_save_reopen(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """REG-015: Batch edit 30 frame cycle times, undo once, save, reopen -> exact original."""
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "profile"))
    b2_copy = shutil.copytree(_ee_b2_source(), tmp_path / "b2_reg015")
    original_sources = read_sources(b2_copy)
    session = ProjectSession(b2_copy)

    frames = [r for r in session.rows if r["kind"] == "frames"][:30]
    assert len(frames) == 30
    orig_cycles = {f["id"]: f["data"].get("cycle_time_ms") for f in frames}
    batch_rows = [
        {
            "id": f["id"],
            "kind": "frames",
            "file": f["file"],
            "data": {**f["data"], "cycle_time_ms": 88},
        }
        for f in frames
    ]
    _rpc(session, "project.batch", rows=batch_rows)
    for fid in orig_cycles:
        assert _rpc(session, "entity.get", id=fid)["data"]["cycle_time_ms"] == 88

    # Single undo restores all 30 frames simultaneously
    _rpc(session, "history.undo")
    for fid, old_cycle in orig_cycles.items():
        assert _rpc(session, "entity.get", id=fid)["data"].get("cycle_time_ms") == old_cycle
    assert not session.state()["dirty"]

    _rpc(session, "project.save")
    assert read_sources(b2_copy) == original_sources
    reopened = ProjectSession(b2_copy)
    for fid, old_cycle in orig_cycles.items():
        assert _rpc(reopened, "entity.get", id=fid)["data"].get("cycle_time_ms") == old_cycle


def test_reg016_b1_to_b2_asil_b_d_scope_comparison(tmp_path: Path) -> None:
    """REG-016: B1 -> B2 ASIL B-D comparison: 138 -> 90 same scope, +24 added, total 114."""
    b2_copy = shutil.copytree(_ee_b2_source(), tmp_path / "b2_reg016")
    p2 = load_project(b2_copy)
    g2, _ = build_graph(slice_project_variant(p2, "default"))
    r2 = analyze_safety(g2, variant="default", fta_safety_only=True)

    p1 = load_project(b2_copy)
    added = {
        "fc:cruisetorquerequest",
        "fc:directbrakerequest",
        "fc:directspeedfeedback",
        "fc:directsteerinhibit",
    }
    p1.functional_chains = [
        c.model_copy(
            update={
                "steps": [
                    s.model_copy(update={"redundancy_group": None})
                    for s in c.steps
                    if "direct" not in s.interface.lower()
                ]
            }
        )
        if c.id in {"fc:brakeintervention", "fc:steeringinhibit"}
        else c
        for c in p1.functional_chains
        if c.id not in added
    ]
    p1.ecus = [e.model_copy(update={"power_in_redundant": None}) for e in p1.ecus]
    g1, _ = build_graph(slice_project_variant(p1, "default"))
    r1 = analyze_safety(g1, variant="default", fta_safety_only=True)

    cmp = compare_safety_reports(r1, r2)
    assert cmp.asil_b_to_d.same_scope_base == 138
    assert cmp.asil_b_to_d.same_scope_head == 90
    assert cmp.asil_b_to_d.added_scope_count == 24
    assert cmp.asil_b_to_d.head_total == 114
    assert "Diagnostic Coverage" in cmp.metric_disclaimer
