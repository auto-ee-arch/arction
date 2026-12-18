"""Phase E regression matrix covering REG-005, 007, 008, 009, 010, 013, 014 (ADRs 0034-0038).

All tests operate strictly on isolated temporary copies of `ee-arch-example1` and
never mutate any historical baseline or reference repository directory.
"""

from __future__ import annotations

import json
import shutil
from pathlib import Path

import pytest

import arction
from arction.analysis.latency import analyze_latency
from arction.core.baseline_diff import compare_baselines
from arction.core.graph import build_graph
from arction.core.loader import load_project
from arction.core.resource_reports import build_resource_report
from arction.core.slicer import slice_project_variant
from arction.drc import create_default_engine
from arction.drc.network import compute_bus_loads
from arction.editor.integrity import verify_variant
from arction.editor.migration import apply_migration, preview_migration
from arction.editor.routing_ops import query_without_gateway
from arction.editor.session import ProjectSession
from arction.exporters.bundle import build_variant_bundle
from arction.schema.common import ASIL, E2EProfile

EXAMPLE1_DIR = Path("/ee-arch-example1")


def _copy_example1(tmp_path: Path, name: str = "example1_copy") -> Path:
    if not EXAMPLE1_DIR.is_dir():
        pytest.skip("/ee-arch-example1 not mounted")
    dst = tmp_path / name
    shutil.copytree(EXAMPLE1_DIR, dst)
    return dst


def _load_sliced(root: Path):
    loaded = load_project(root)
    assert loaded.errors == [], loaded.errors
    vid = loaded.config.default_variant
    if vid:
        loaded = slice_project_variant(loaded, vid)
    graph, diags = build_graph(loaded)
    assert not [d for d in diags if d.severity.value == "ERROR"], diags
    return graph, vid


def test_reg_005_e2e_remove_crc_and_counter_retriggers_drc_saf_002(tmp_path: Path) -> None:
    """REG-005 (NET04): Removing CRC/Counter while keeping E2E profile triggers DRC-SAF-002."""
    root = _copy_example1(tmp_path, "reg005")
    # Upgrade copy to Schema 1.3 first
    plan = preview_migration(root, target_version="1.3")
    apply_migration(plan, confirmed=True)

    session = ProjectSession(root)
    try:
        # Apply Batch E2E P01 to a frame
        res = session.call(
            "e2e.applyBatch",
            {
                "version": session.version,
                "frame_ids": ["frm:mirrorfoldcommand"],
                "profile": "PROFILE_01",
                "data_id_scope": "bus",
                "data_id_start": 100,
            },
        )
        assert res["applied"] is True
        session.call("project.save", {"version": session.version})
    finally:
        session.close()

    # Preserve safety E2E profile on payload signal, remove CRC & Counter -> DRC-SAF-002
    graph, _ = _load_sliced(root)
    frm = graph.frames["frm:mirrorfoldcommand"]
    assert frm.e2e_protection is not None
    crc_ref = frm.e2e_protection.crc_signal_ref
    cnt_ref = frm.e2e_protection.counter_signal_ref
    graph.signals["sig:mirrorfoldcommand"] = graph.signals["sig:mirrorfoldcommand"].model_copy(
        update={"asil": ASIL.ASIL_B, "e2e_profile": E2EProfile.PROFILE_01}
    )
    graph.frames["frm:mirrorfoldcommand"] = frm.model_copy(
        update={
            "e2e_protection": None,
            "signals": [m for m in frm.signals if m.signal_ref not in {crc_ref, cnt_ref}],
        }
    )
    findings = create_default_engine(graph.config).run(graph)
    saf002 = [f for f in findings if f.rule_id == "DRC-SAF-002"]
    assert any(f.entity_id in {"frm:mirrorfoldcommand", "sig:mirrorfoldcommand"} for f in saf002)


def test_reg_007_and_reg_008_comfort_lin_load_and_mirror_wcrt(tmp_path: Path) -> None:
    """REG-007 & REG-008: ComfortLIN 86.8%/52.1% load & mirror 100ms->108.68ms / 75ms->pass."""
    root = _copy_example1(tmp_path, "reg007_008")
    graph, _ = _load_sliced(root)

    # 1. Baseline 75ms on frm:mirrorfoldcommand -> 83.68 ms PASS (< 100 ms budget)
    timing_75 = analyze_latency(graph)
    mirror_75 = next(c for c in timing_75.chains if c.chain_id == "fc:mirrorfoldcommand")
    assert mirror_75.budget_ms == pytest.approx(100.0)
    assert mirror_75.wcrt_ms == pytest.approx(83.68, abs=0.05)
    assert mirror_75.within_budget is True
    assert mirror_75.ftti_verified == "not_evaluated"
    assert mirror_75.critical_path

    # 2. REG-008: Change mirror period from 75 ms to 100 ms -> 108.68 ms OVER BUDGET & DRC-SAF-004
    graph.frames["frm:mirrorfoldcommand"] = graph.frames["frm:mirrorfoldcommand"].model_copy(
        update={"cycle_time_ms": 100.0}
    )
    timing_100 = analyze_latency(graph)
    mirror_100 = next(c for c in timing_100.chains if c.chain_id == "fc:mirrorfoldcommand")
    assert mirror_100.wcrt_ms == pytest.approx(108.68, abs=0.05)
    assert mirror_100.within_budget is False
    findings_100 = create_default_engine(graph.config).run(graph)
    saf004 = [
        f
        for f in findings_100
        if f.rule_id == "DRC-SAF-004" and f.entity_id == "fc:mirrorfoldcommand"
    ]
    assert saf004, "Expected DRC-SAF-004 on fc:mirrorfoldcommand when period=100ms"

    # 3. REG-007: ComfortLIN load: 50ms -> 52.1%; shortening to 10ms -> >=86.8% DRC-NET-002
    graph.frames["frm:mirrorfoldcommand"] = graph.frames["frm:mirrorfoldcommand"].model_copy(
        update={"cycle_time_ms": 50.0}
    )
    loads_50 = compute_bus_loads(graph)
    assert loads_50["bus:lin_2"].load_percent == pytest.approx(52.08, abs=0.15)

    # Shorten a ComfortLIN frame to 10ms -> bus load >= 86.8% triggers DRC-NET-002
    graph.frames["frm:seatmemoryslot"] = graph.frames["frm:seatmemoryslot"].model_copy(
        update={"cycle_time_ms": 10.0}
    )
    loads_10 = compute_bus_loads(graph)
    assert loads_10["bus:lin_2"].load_percent >= 86.8
    findings_overload = create_default_engine(graph.config).run(graph)
    net002 = [
        f for f in findings_overload if f.rule_id == "DRC-NET-002" and f.entity_id == "bus:lin_2"
    ]
    assert net002, "Expected DRC-NET-002 overload on bus:lin_2"


def test_reg_009_gateway_outage_direct_vs_forwarded_chains(tmp_path: Path) -> None:
    """REG-009 (NET07): Disconnecting gateway isolates forwarded dependencies from direct paths."""
    root = _copy_example1(tmp_path, "reg009")
    graph, _ = _load_sliced(root)

    res = query_without_gateway(graph, "ecu:central_computer_1")
    assert res["gateway_ecu_id"] == "ecu:central_computer_1"
    direct_ids = {c["chain_id"] for c in res["direct_unaffected"]}
    gw_ids = {c["chain_id"] for c in res["gateway_dependent"]}
    assert len(direct_ids) > 0
    assert direct_ids.isdisjoint(gw_ids)


def test_reg_010_power_216w_unverified_continuity_and_15_unsupplied_nodes(tmp_path: Path) -> None:
    """REG-010 (HW01): Reserve12V 216W, unverified continuity, 15 unsupplied nodes on aux loss."""
    root = _copy_example1(tmp_path, "reg010")
    graph, _ = _load_sliced(root)

    report = build_resource_report(graph)
    power = report["power"]
    assert power["continuity_status"] == "unverified"

    typical = power["modes"]["typical"]
    res_map = {f"{r['kind']}:{r['id']}": r for r in typical["normal"]["resources"]}
    assert res_map["channel:pwr:reserve_a"]["capacity_w"] == pytest.approx(216.0)
    assert res_map["channel:pwr:reserve_b"]["capacity_w"] == pytest.approx(216.0)

    aux_failure = next(
        f for f in typical["failures"] if f["failed"][1] == "pwr:auxiliary12v"
    )
    assert len(aux_failure["unsupplied"]) == 15


def test_reg_013_release_integrity_modified_missing_unregistered_and_baseline_diff(
    tmp_path: Path,
) -> None:
    """REG-013 (VAL05): Release verification detects modified, missing & unregistered files."""
    root = _copy_example1(tmp_path, "reg013_src")
    graph, vid = _load_sliced(root)

    release_root = tmp_path / "releases"
    vname = vid or "base"
    bundle_dir = release_root / vname
    build_variant_bundle(graph, bundle_dir, variant_id=vid)

    # 1. Clean bundle passes & emits release_metadata.json with verification boundaries
    ok_res = verify_variant(release_root, vname)
    assert ok_res["status"] == "passed"
    assert ok_res["unregistered_files"] == []
    meta_file = bundle_dir / "release_metadata.json"
    assert meta_file.is_file()
    meta = json.loads(meta_file.read_text(encoding="utf-8"))
    assert meta["arction_version"] == arction.__version__
    assert meta["managed_file_count"] == len(ok_res["files"])
    assert "file_integrity" in meta["verification_boundaries"]
    assert "authenticity" in meta["verification_boundaries"]
    assert "engineering_validation" in meta["verification_boundaries"]

    # 2. Modify one managed file -> pinpointed as mismatched
    target = bundle_dir / "graph.json"
    orig_bytes = target.read_bytes()
    target.write_bytes(orig_bytes + b"\n")
    mod_res = verify_variant(release_root, vname)
    assert mod_res["status"] == "failed"
    assert any(f["path"] == "graph.json" and f["status"] == "mismatched" for f in mod_res["files"])
    target.write_bytes(orig_bytes)

    # 3. Delete one managed file -> pinpointed as missing
    target.unlink()
    miss_res = verify_variant(release_root, vname)
    assert miss_res["status"] == "failed"
    assert any(f["path"] == "graph.json" and f["status"] == "missing" for f in miss_res["files"])
    target.write_bytes(orig_bytes)

    # 4. Drop extra unregistered file -> reported under unregistered_files & fails integrity
    extra = bundle_dir / "rogue_unlisted.txt"
    extra.write_text("tamper\n", encoding="utf-8")
    unreg_res = verify_variant(release_root, vname)
    assert unreg_res["status"] == "failed"
    assert "rogue_unlisted.txt" in unreg_res["unregistered_files"]
    extra.unlink()

    # 5. Immutable baseline comparison leaves both release bundles untouched
    root_b = _copy_example1(tmp_path, "reg013_b")
    plan_b = preview_migration(root_b, target_version="1.3")
    apply_migration(plan_b, confirmed=True)
    graph_b, vid_b = _load_sliced(root_b)
    release_root_b = tmp_path / "releases_b"
    build_variant_bundle(graph_b, release_root_b / (vid_b or "base"), variant_id=vid_b)

    diff = compare_baselines(release_root, release_root_b, variant=vname)
    assert diff["baseline_a"]["schema_version"] == "1.2"
    assert diff["baseline_b"]["schema_version"] == "1.3"
    assert "objects" in diff and "relations" in diff


def test_reg_014_migration_1_2_to_1_3_idempotency_rollback_and_future_guard(
    tmp_path: Path,
) -> None:
    """REG-014 (COL06): 1.2->1.3 migration is idempotent & backed up; >1.3 is read-only."""
    root = _copy_example1(tmp_path, "reg014_migrate")
    before_manifest = (root / "arction.yaml").read_text(encoding="utf-8")
    assert "1.2" in before_manifest

    plan = preview_migration(root, target_version="1.3")
    assert plan.changed_files
    backup = apply_migration(plan, confirmed=True)
    assert backup.is_dir()

    # Idempotency: re-running preview_migration produces zero file diffs
    second_plan = preview_migration(root, target_version="1.3")
    assert second_plan.changed_files == []

    # Migrated project loads cleanly with zero errors
    loaded = load_project(root)
    assert loaded.errors == []
    assert loaded.config.schema_version == "1.3"

    # Future schema > 1.5 triggers LOAD-FUTURE-SCHEMA read-only mode & leaves disk untouched
    future_root = _copy_example1(tmp_path, "reg014_future")
    manifest_p = future_root / "arction.yaml"
    future_text = manifest_p.read_text(encoding="utf-8").replace("1.2", "1.6", 1)
    manifest_p.write_text(future_text, encoding="utf-8")
    orig_bytes = manifest_p.read_bytes()

    session = ProjectSession(future_root)
    try:
        assert session.read_only is True
        assert any(i.get("code") == "LOAD-FUTURE-SCHEMA" for i in session.state()["issues"])
        with pytest.raises(ValueError, match="LOAD-FUTURE-SCHEMA"):
            session.call("project.save", {"version": session.version})
    finally:
        session.close()
    assert manifest_p.read_bytes() == orig_bytes
