"""Stage 3 tests: FMEA, compact DAG FTA/MOCUS, LOST vs DEGRADED, DRC-SAF-005, impact query."""

from __future__ import annotations

import shutil
from pathlib import Path

import pytest

from arction.analysis.safety import (
    analyze_safety,
    export_safety_artifacts,
    make_failure_mode_id,
    query_entity_impact,
)
from arction.core.graph import build_graph
from arction.core.loader import load_project
from arction.core.slicer import slice_project_variant
from arction.drc import RedundancyIndependenceRule, Severity
from arction.schema.common import ASIL


def _clone(tmp_path: Path, example_poc_dir: Path, name: str = "poc") -> Path:
    dst = tmp_path / name
    shutil.copytree(example_poc_dir, dst)
    return dst


def test_fmea_fta_impact_and_determinism(tmp_path: Path, example_poc_dir: Path) -> None:
    loaded = load_project(example_poc_dir)
    graph, diags = build_graph(slice_project_variant(loaded, "flagship_ev"))
    assert diags == []

    report = analyze_safety(graph, variant="flagship_ev")
    assert len(report.fmea) > 10
    assert len(report.fault_trees) == 2
    assert len(report.single_point_faults) > 0

    # efuse_04 feeds ecu:zonal_front -> auto_headlight LOST, rear_tail_light UNAFFECTED
    ef4 = query_entity_impact(graph, "pwr:pdc_main.efuse_04", min_asil=ASIL.ASIL_B)
    assert len(ef4) == 1
    impacts = {ci.chain_id: ci.impact for ci in ef4[0].affected_chains}
    assert impacts["fc:lighting.auto_headlight"] == "LOST"
    assert "fc:lighting.rear_tail_light" not in impacts

    # Byte-identical determinism across two exports
    out1 = tmp_path / "s1"
    out2 = tmp_path / "s2"
    files1 = export_safety_artifacts(graph, out1, variant="flagship_ev")
    files2 = export_safety_artifacts(graph, out2, variant="flagship_ev")
    assert [p.relative_to(out1) for p in files1] == [p.relative_to(out2) for p in files2]
    for p1, p2 in zip(files1, files2, strict=True):
        assert p1.read_bytes() == p2.read_bytes()


def test_drc_saf_005_common_cause_vs_independent_power_domain(
    tmp_path: Path, example_poc_dir: Path
) -> None:
    # Case A: power_in_redundant on SAME PowerDomain (pwr:pdc_main) -> DRC-SAF-005 ERROR
    repo_bad = _clone(tmp_path, example_poc_dir, "bad")
    cc_bad = repo_bad / "topology" / "ecus" / "central_compute.yaml"
    cc_bad.write_text(
        cc_bad.read_text(encoding="utf-8").replace(
            "      max_current_a: 25.0",
            "      max_current_a: 25.0\n    power_in_redundant:\n"
            "      source_ref: pwr:pdc_main.efuse_04\n      nominal_voltage_v: 12.0\n"
            "      max_current_a: 5.0",
        ),
        encoding="utf-8",
    )
    g_bad, diags = build_graph(slice_project_variant(load_project(repo_bad), "flagship_ev"))
    assert diags == []
    f_bad = RedundancyIndependenceRule().check(g_bad)
    assert any(
        f.rule_id == "DRC-SAF-005"
        and f.severity == Severity.ERROR
        and "pwr:pdc_main" in f.message
        for f in f_bad
    )

    # Case B: power_in_redundant on SEPARATE PowerDomain (pwr:pdc_backup) -> PASS + DEGRADED
    repo_ok = _clone(tmp_path, example_poc_dir, "ok")
    pdc_ok = repo_ok / "topology" / "power" / "pdc_distribution.yaml"
    pdc_ok.write_text(
        pdc_ok.read_text(encoding="utf-8")
        + """
  - id: pwr:pdc_backup
    name: BackupPowerDistributionCenter
    description: Independent secondary 12V backup PDC for central compute redundancy.
    supply_voltage_v: 12.0
    channels:
      - id: pwr:pdc_backup.efuse_01
        name: eFuse_Backup_CentralCompute
        rated_current_a: 40.0
        wire_gauge_mm2: 4.0
        wake_capable: true
""",
        encoding="utf-8",
    )
    cc_ok = repo_ok / "topology" / "ecus" / "central_compute.yaml"
    cc_ok.write_text(
        cc_ok.read_text(encoding="utf-8").replace(
            "      max_current_a: 25.0",
            "      max_current_a: 25.0\n    power_in_redundant:\n"
            "      source_ref: pwr:pdc_backup.efuse_01\n      nominal_voltage_v: 12.0\n"
            "      max_current_a: 25.0",
        ),
        encoding="utf-8",
    )
    g_ok, diags_ok = build_graph(slice_project_variant(load_project(repo_ok), "flagship_ev"))
    assert diags_ok == []
    assert RedundancyIndependenceRule().check(g_ok) == []

    # Now losing primary efuse_01 makes chains DEGRADED (NOT LOST), and NOT an order-1 SPF!
    ef1 = query_entity_impact(g_ok, "pwr:pdc_main.efuse_01", min_asil=ASIL.ASIL_B)
    impacts = {ci.chain_id: ci.impact for ci in ef1[0].affected_chains}
    assert impacts["fc:lighting.auto_headlight"] == "DEGRADED"
    assert impacts["fc:lighting.rear_tail_light"] == "DEGRADED"

    rep_ok = analyze_safety(g_ok, variant="flagship_ev")
    ef1_fm = make_failure_mode_id("pwr:pdc_main.efuse_01", "open")
    ef1_bkp_fm = make_failure_mode_id("pwr:pdc_backup.efuse_01", "open")
    ft_auto = next(ft for ft in rep_ok.fault_trees if ft.chain_id == "fc:lighting.auto_headlight")
    assert ef1_fm not in ft_auto.single_point_faults
    # Order-2 minimal cut set [efuse_01 open, backup efuse_01 open] must appear
    assert sorted([ef1_fm, ef1_bkp_fm]) in ft_auto.minimal_cut_sets


def test_fmea_ratings_overlay_and_unmatched_warning(
    tmp_path: Path, example_poc_dir: Path
) -> None:
    repo = _clone(tmp_path, example_poc_dir)
    sdir = repo / "safety"
    sdir.mkdir()
    (sdir / "fmea_ratings.yaml").write_text(
        """fmea_ratings:
  - failure_mode_id: fm:pwr.pdc_main.efuse_04::open
    severity: 8
    occurrence: 3
    detection: 2
    recommended_action: "Add redundant front zone feed"
    owner: "safety-team"
    status: in_progress
  - failure_mode_id: fm:nonexistent.entity::open
    severity: 5
    occurrence: 5
    detection: 5
""",
        encoding="utf-8",
    )
    g, diags = build_graph(slice_project_variant(load_project(repo), "flagship_ev"))
    assert diags == []
    rep = analyze_safety(g, variant="flagship_ev")
    row = next(r for r in rep.fmea if r.failure_mode_id == "fm:pwr.pdc_main.efuse_04::open")
    assert row.rpn == 48
    assert row.status == "in_progress"
    assert rep.unmatched_rating_ids == ["fm:nonexistent.entity::open"]

    findings = RedundancyIndependenceRule().check(g)
    assert any(f.rule_id == "SAF-FMEA-001" and f.severity == Severity.WARNING for f in findings)

    with pytest.raises(ValueError, match="No analyzable safety element"):
        query_entity_impact(g, "ecu:does_not_exist")
