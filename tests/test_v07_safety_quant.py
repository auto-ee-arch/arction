"""Arction 0.7: DFA, FMEDA, fault scenarios and FMEA closure (SAF05-SAF08, ADR 0041).

Example-based acceptance tests run on isolated copies of the B2 reference project
(``/ee-arch-example1``); the mounted reference data is never modified.
"""

from __future__ import annotations

import copy
import json
import shutil
from datetime import date
from fractions import Fraction
from pathlib import Path
from typing import Any

import pytest

from arction.analysis import fmea_closure
from arction.analysis.dfa import DFA_CATEGORIES, analyze_dfa
from arction.analysis.fault_scenarios import (
    EVENT_TYPES,
    analyze_trajectory,
    ftti_verdict,
    parse_trajectory,
)
from arction.analysis.fmea_closure import analyze_fmea_closure, resolve_today
from arction.analysis.fmeda import FORMULA_VERSION, compute_fmeda, parse_fmeda_table
from arction.analysis.safety import analyze_safety
from arction.analysis.safety_evidence_export import export_safety_quant_payload
from arction.core.graph import ArchitectureGraph, build_graph
from arction.core.loader import load_project
from arction.drc import create_default_engine
from arction.drc.safety import RedundancyIndependenceRule
from arction.drc.safety_quant import (
    DependentFailureRule,
    FmeaEvidenceExpiryRule,
    FmedaInputGapRule,
)
from arction.editor.migration import apply_migration, preview_migration
from arction.editor.persistence import read_sources
from arction.editor.session import ProjectSession
from arction.schema.safety import FaultScenario, FmeaRating, FmedaEntry

EXAMPLE1_DIR = Path("/ee-arch-example1")
FIX = Path(__file__).parent / "fixtures" / "v07_quant"
TODAY = date(2026, 12, 18)
BRAKE_GROUP = "fc:brakeintervention#brake_paths"
ESC_LOSS = "fm:ecu.ecu_1_2::loss_of_function"
BRAKE_GOAL = "req:adas_brake_for_imminent_frontal_collision"
LANE_GOAL = "req:adas_correct_lane_departure"


# --------------------------------------------------------------------------------------
# Helpers
# --------------------------------------------------------------------------------------


def _copy_b2(tmp_path: Path, name: str = "b2", *, upgrade: bool = True) -> Path:
    if not EXAMPLE1_DIR.is_dir():
        pytest.skip("/ee-arch-example1 not mounted")
    dst = tmp_path / name
    shutil.copytree(EXAMPLE1_DIR, dst, ignore=shutil.ignore_patterns(".git"))
    if upgrade:
        plan = preview_migration(dst, target_version="1.4")
        apply_migration(plan, confirmed=True)
    return dst


def _graph(root: Path) -> ArchitectureGraph:
    graph, errors = build_graph(load_project(root))
    assert not errors, [e.message for e in errors]
    return graph


def _call(session: ProjectSession, method: str, **params: Any) -> dict[str, Any]:
    version = session.version
    result = session.call(method, {"version": version, **params})
    if method in {
        "safety.importFmeda", "safety.recordFaultRun", "fmea.addAction", "fmea.updateAction",
        "fmea.setRatings", "fmea.reconcileExpiry",
    }:
        assert result["version"] == session.version == version + int(result["applied"])
        assert result["state"] == session.state()
    return result


def _row(session: ProjectSession, entity_id: str) -> dict[str, Any]:
    row = next(r for r in session.rows if r["id"] == entity_id)
    return json.loads(json.dumps(row["data"]))  # type: ignore[no-any-return]


def _update(session: ProjectSession, entity_id: str, data: dict[str, Any]) -> None:
    row = next(r for r in session.rows if r["id"] == entity_id)
    _call(session, "entity.update", id=entity_id, kind=row["kind"], file=row["file"], data=data)


def _create(session: ProjectSession, rows: list[tuple[str, str, dict[str, Any]]]) -> None:
    _call(
        session,
        "project.batch",
        rows=[{"create": True, "kind": k, "file": f, "data": d} for k, f, d in rows],
    )


def _issues(session: ProjectSession, code: str) -> list[dict[str, Any]]:
    return [i for i in session.report.issues if i.get("code") == code]


@pytest.fixture(autouse=True)
def _fixed_clock(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(fmea_closure, "today_provider", lambda: TODAY)


# --------------------------------------------------------------------------------------
# SAF05 DFA
# --------------------------------------------------------------------------------------


def test_dfa_b2_brake_paths_keep_endpoint_spfs_and_pending_decision_source(
    tmp_path: Path,
) -> None:
    graph = _graph(_copy_b2(tmp_path, upgrade=False))
    safety = analyze_safety(graph)
    report = analyze_dfa(graph, safety)
    group = report.group(BRAKE_GROUP)

    # SAF05-AC1: ESC and RequestTorqueReduction remain the true single points.
    assert {s.failure_mode_id for s in group.single_points} == {
        "fm:comp.requesttorquereduction::omission",
        ESC_LOSS,
    }
    assert group.common_endpoints == ["comp:requesttorquereduction", "ecu:ecu_1_2"]
    assert [c.category for c in group.categories] == list(DFA_CATEGORIES)

    # SAF05-AC2: shared AEB decision source without redundant upstream -> pending.
    software = group.category("software")
    assert software.status == "pending_confirmation"
    assert software.reason == "shared_decision_source"
    assert software.shared_refs == ["fn:automaticemergencybraking"]
    sensor = group.category("sensor")
    assert sensor.status == "pending_confirmation"
    assert "comp:relaybrakerequest: no modeled inputs" in sensor.paths
    [decision] = group.decision_sources
    assert decision.function_id == "fn:automaticemergencybraking"
    assert decision.status == "pending_confirmation"
    assert "ecu:domain_controller_1" in decision.ecus

    # Unmodeled categories are explicit, never silently independent.
    for cat in ("clock", "return_path", "harness"):
        assert group.category(cat).status == "pending_confirmation"
    assert group.category("bus").status == "independent"
    assert group.category("power").status == "independent"
    assert group.overall_status == "pending_confirmation"
    assert group.auto_certified is False
    assert all(c.confirmation == "none" for g in report.groups for c in g.categories)

    # Chain inventory keeps the same single points; read-only analysis is deterministic.
    chain = next(c for c in report.chains if c.chain_id == "fc:brakeintervention")
    assert chain.redundancy_groups == [BRAKE_GROUP]
    assert len(chain.single_points) == 2
    again = analyze_dfa(graph, analyze_safety(graph))
    assert again.model_dump() == report.model_dump()


def test_dfa_without_safety_report_and_power_feed_groups(tmp_path: Path) -> None:
    graph = _graph(_copy_b2(tmp_path, upgrade=False))
    report = analyze_dfa(graph)
    assert report.single_points_evaluated is False
    assert report.group(BRAKE_GROUP).single_points == []
    feeds = [g for g in report.groups if g.kind == "power_feed"]
    assert len(feeds) == sum(1 for e in graph.ecus.values() if e.power_in_redundant)
    gw = report.group("ecu:central_computer_1#power")
    assert gw.category("power").status == "independent"
    assert gw.category("clock").status == "not_applicable"
    assert gw.category("return_path").status == "pending_confirmation"
    # B2 baseline: no DFA common-cause findings.
    assert DependentFailureRule().check(graph) == []


def test_backup_power_repointed_to_primary_source_reports_common_cause(tmp_path: Path) -> None:
    session = ProjectSession(_copy_b2(tmp_path))
    assert not [i for i in _issues(session, "DRC-SAF-008") if i["severity"] == "ERROR"]
    before = read_sources(session.root)

    reserve = _row(session, "pwr:reserve12v")
    _update(session, "pwr:reserve12v", {**reserve, "source_ref": "pwr:auxiliary12v"})

    # SAF05-AC3: the backup domain now hangs off the primary source.
    errors = [i for i in _issues(session, "DRC-SAF-008") if i["severity"] == "ERROR"]
    ids = {i["id"] for i in errors}
    assert "ecu:central_computer_1" in ids  # dual feed of the gateway
    assert "fc:brakeintervention" in ids  # both brake branches share pwr:auxiliary12v
    assert all("pwr:auxiliary12v" in i["message"] for i in errors)
    # Boundary: DRC-SAF-005 compares direct deps only and stays silent here.
    assert not [i for i in _issues(session, "DRC-SAF-005") if i["id"] in ids]
    graph = session.report.graphs[next(iter(session.report.graphs))]
    gw_power = analyze_dfa(graph).group("ecu:central_computer_1#power").category("power")
    assert gw_power.status == "shared"
    assert gw_power.shared_refs == ["pwr:auxiliary12v"]

    _call(session, "history.undo")
    assert not [i for i in _issues(session, "DRC-SAF-008") if i["severity"] == "ERROR"]
    assert read_sources(session.root) == before  # nothing saved


def test_direct_shared_feed_is_left_to_drc_saf_005(tmp_path: Path) -> None:
    session = ProjectSession(_copy_b2(tmp_path))
    esc = _row(session, "ecu:ecu_1_2")
    # Backup feed moved to another fuse of the primary domain: a direct shared dependency.
    esc["power_in_redundant"]["source_ref"] = "pwr:core"
    _update(session, "ecu:ecu_1_2", esc)
    graph = session.report.graphs[next(iter(session.report.graphs))]
    saf005 = [f for f in RedundancyIndependenceRule().check(graph) if f.entity_id == "ecu:ecu_1_2"]
    assert saf005
    saf008 = DependentFailureRule().check(graph)
    assert not [f for f in saf008 if f.dependency_chain[0]["group"] == "ecu:ecu_1_2#power"]
    assert analyze_dfa(graph).group("ecu:ecu_1_2#power").overall_status == "shared"


def test_decomposition_independence_is_never_auto_certified(tmp_path: Path) -> None:
    session = ProjectSession(_copy_b2(tmp_path))
    ev = {"id": "evid:dfa.isolation", "title": "Isolation review", "kind": "review",
          "status": "valid"}
    _create(
        session,
        [
            ("verification_evidences", "safety/evidence.yaml", ev),
            (
                "asil_decompositions",
                "safety/asil.yaml",
                {
                    "id": "adec:aeb.split",
                    "parent_ref": "fc:brakeintervention",
                    "original_asil": "ASIL_D",
                    "decomposition_scheme": "ASIL_B(D) + ASIL_B(D)",
                    "element_refs": ["comp:automaticemergencybraking", "comp:relaybrakerequest"],
                },
            ),
            (
                "asil_decompositions",
                "safety/asil.yaml",
                {
                    "id": "adec:gw.radar",
                    "parent_ref": "fc:brakeintervention",
                    "original_asil": "ASIL_D",
                    "decomposition_scheme": "ASIL_B(D) + ASIL_B(D)",
                    "element_refs": ["ecu:central_computer_1", "ecu:ecu_1_3"],
                },
            ),
        ],
    )
    graph = session.report.graphs[next(iter(session.report.graphs))]
    report = analyze_dfa(graph)
    for gid in ("adec:aeb.split", "adec:gw.radar"):
        assert report.group(gid).decomposition_independence == "not_confirmed"
        assert report.group(gid).auto_certified is False

    # Human records: decomposition confirmed with evidence + DFA reviews for pending categories.
    for gid in ("adec:aeb.split", "adec:gw.radar"):
        data = _row(session, gid)
        _update(session, gid, {**data, "independence_status": "confirmed",
                               "independence_evidence_ref": "evid:dfa.isolation"})
    reviews = [
        ("dfa_reviews", "safety/dfa.yaml", {
            "id": f"dfa:{gid.split(':')[1].replace('.', '_')}.{cat}",
            "subject_ref": gid, "category": cat, "independence_status": "confirmed",
            "isolation_evidence_refs": ["evid:dfa.isolation"], "reviewer": "Safety Manager",
        })
        for gid in ("adec:aeb.split", "adec:gw.radar")
        for cat in ("sensor", "software", "clock", "return_path", "harness")
    ]
    _create(session, reviews)
    graph = session.report.graphs[next(iter(session.report.graphs))]
    report = analyze_dfa(graph)
    radar = report.group("adec:gw.radar")
    assert radar.category("clock").confirmation == "review"
    assert radar.decomposition_independence == "confirmed_by_review"
    split = report.group("adec:aeb.split")
    # ADAS and Gateway share modeled buses: a review never hides a computed shared result.
    assert split.category("bus").status == "shared"
    assert split.category("bus").confirmation == "none"
    assert split.decomposition_independence == "not_confirmed"
    findings = DependentFailureRule().check(graph)
    assert any(f.entity_id == "adec:aeb.split" and f.field == "bus" for f in findings)


def test_reg011_removing_redundant_brake_path_recomputes_cut_sets(tmp_path: Path) -> None:
    session = ProjectSession(_copy_b2(tmp_path))
    variant = next(iter(session.report.graphs))

    def tree() -> tuple[list[list[str]], list[str]]:
        graph = session.report.graphs[variant]
        ft = next(
            t for t in analyze_safety(graph).fault_trees if t.chain_id == "fc:brakeintervention"
        )
        return ft.minimal_cut_sets, ft.single_point_faults

    base_mcs, base_spf = tree()
    chain = _row(session, "fc:brakeintervention")
    reduced = copy.deepcopy(chain)
    reduced["steps"] = [s for s in chain["steps"] if s["interface"] != "sig:directbrakerequest"]
    _update(session, "fc:brakeintervention", reduced)

    mcs, spf = tree()
    added = set(spf) - set(base_spf)
    assert set(base_spf) <= set(spf)
    assert {
        "fm:comp.relaybrakerequest::omission",
        "fm:ecu.central_computer_1::loss_of_function",
        "fm:frm.brakeintervention::loss",
    } <= added
    assert all(len(cs) >= 1 for cs in mcs)
    graph = session.report.graphs[variant]
    assert BRAKE_GROUP not in {g.id for g in analyze_dfa(graph).groups}

    _call(session, "history.undo")
    assert tree() == (base_mcs, base_spf)


# --------------------------------------------------------------------------------------
# SAF06 FMEDA
# --------------------------------------------------------------------------------------


def _reference_entries() -> list[FmedaEntry]:
    parsed = parse_fmeda_table((FIX / "fmeda_reference.csv").read_text(encoding="utf-8"))
    assert parsed.errors == []
    return parsed.entries


def _independent_sums(rows: list[dict[str, str]]) -> dict[str, Fraction]:
    """Reference calculation from the raw CSV cells, written independently of the engine."""
    s = {k: Fraction(0) for k in ("total", "s", "spf", "rf", "mpf_d", "mpf_l", "pv")}
    seen: set[str] = set()
    for r in rows:
        lam = Fraction(r["total_fit"])
        if r["entry_id"] not in seen:
            seen.add(r["entry_id"])
            s["total"] += lam
        part = lam * Fraction(r["distribution_pct"]) / 100
        cls = r["classification"]
        dc = Fraction(r["dc_pct"] or "0") / 100
        ldc = Fraction(r["latent_dc_pct"] or "0") / 100
        if cls == "safe":
            s["s"] += part
        elif cls == "single_point":
            s["spf"] += part
            s["pv"] += part
        elif cls == "residual":
            s["pv"] += part
            s["rf"] += part - part * dc
            s["mpf_d"] += part * dc * ldc
            s["mpf_l"] += part * dc - part * dc * ldc
        elif cls == "latent":
            s["mpf_l"] += part
        elif cls == "multipoint":
            s["mpf_d"] += part * ldc
            s["mpf_l"] += part - part * ldc
    return s


def _assert_scope(metrics: Any, expected: dict[str, Fraction]) -> None:
    hundred = Fraction(100)
    viol = expected["spf"] + expected["rf"]
    want = {
        "lambda_total": expected["total"],
        "lambda_s": expected["s"],
        "lambda_spf": expected["spf"],
        "lambda_rf": expected["rf"],
        "lambda_mpf_d": expected["mpf_d"],
        "lambda_mpf_l": expected["mpf_l"],
        "lambda_pv": expected["pv"],
        "spfm_pct": hundred - hundred * viol / expected["total"],
        "lfm_pct": hundred - hundred * expected["mpf_l"] / (expected["total"] - viol),
        "dc_pct": hundred - hundred * viol / expected["pv"],
        "pmhf_fit": viol,
    }
    for key, value in want.items():
        got = getattr(metrics, key)
        assert got == pytest.approx(float(value), rel=0, abs=1e-9), key


def test_fmeda_reference_dataset_matches_independent_calculation() -> None:
    import csv

    rows = list(csv.DictReader((FIX / "fmeda_reference.csv").open(encoding="utf-8")))
    report = compute_fmeda(_reference_entries())
    assert report.formula_version == FORMULA_VERSION == "ISO26262-5-2018-v1"
    assert report.units["lambda"].startswith("FIT")
    assert report.units["spfm_pct"] == "%"
    assert report.pmhf_method == "first_order_spf_rf"
    assert report.gap_count == 0

    by_id = {e.id: e for e in report.entries}
    # Hand-calculated literals (FIT): ESC MCU 100 FIT -> RF 0.4 + 0.3, MPF,L 3.96 + 10.
    mcu = by_id["fmeda:ref.esc_mcu"].metrics
    assert mcu.lambda_rf == pytest.approx(0.7, abs=1e-12)
    assert mcu.lambda_mpf_d == pytest.approx(65.34, abs=1e-12)
    assert mcu.lambda_mpf_l == pytest.approx(13.96, abs=1e-12)
    assert mcu.spfm_pct == pytest.approx(99.3, abs=1e-12)
    assert mcu.dc_pct == pytest.approx(99.0, abs=1e-12)
    radar = by_id["fmeda:ref.front_radar"].metrics
    assert (radar.spfm_pct, radar.lfm_pct, radar.dc_pct, radar.pmhf_fit) == pytest.approx(
        (40.0, 60.0, 0.0, 30.0), abs=1e-12
    )
    pmic = by_id["fmeda:ref.eps_pmic"].metrics
    assert (pmic.spfm_pct, pmic.dc_pct, pmic.pmhf_fit) == pytest.approx(
        (95.0, 90.0, 1.0), abs=1e-12
    )

    for entry_id in by_id:
        _assert_scope(
            by_id[entry_id].metrics,
            _independent_sums([r for r in rows if r["entry_id"] == entry_id]),
        )
    goals = {g.scope: g for g in report.goals}
    assert set(goals) == {BRAKE_GOAL, LANE_GOAL}
    for goal, scope in goals.items():
        assert scope.status == "computed"
        _assert_scope(scope.metrics, _independent_sums([r for r in rows
                                                         if r["safety_goal_ref"] == goal]))
    _assert_scope(report.overall.metrics, _independent_sums(rows))
    assert report.overall.provenance.entry_fit_provenance == {
        "estimated": 1, "supplier": 1, "verified": 1,
    }
    assert compute_fmeda(_reference_entries()).model_dump() == report.model_dump()


def test_fmeda_blocks_on_missing_inputs_and_open_distribution() -> None:
    parsed = parse_fmeda_table((FIX / "fmeda_gaps.json").read_text(encoding="utf-8"))
    assert parsed.errors == []
    report = compute_fmeda(parsed.entries)
    unknown = next(e for e in report.entries if e.id == "fmeda:gap.unknown_fit")
    assert unknown.status == "blocked"
    codes = {g.code for g in unknown.gaps}
    # SAF06-AC1: missing FIT, unknown provenance and missing DC are gaps, never zeros.
    assert {"total_fit_missing", "fit_provenance_unknown", "dc_missing",
            "mode_provenance_unknown"} <= codes
    assert unknown.metrics.spfm_pct is None and unknown.metrics.lambda_spf is None
    opened = next(e for e in report.entries if e.id == "fmeda:gap.open_distribution")
    # SAF06-AC2: 99.9 % distribution blocks the calculation.
    assert [g.code for g in opened.gaps] == ["distribution_sum"]
    assert opened.metrics.dc_pct is None
    assert report.overall.status == "blocked"
    assert report.overall.blocked_entries == ["fmeda:gap.open_distribution",
                                              "fmeda:gap.unknown_fit"]

    # Within 1e-6 the distribution closes; a mechanism DC is never inherited as mode DC.
    ok = FmedaEntry.model_validate({
        "id": "fmeda:ok.tolerance", "element_ref": "x", "total_fit": 3,
        "fit_provenance": "supplier",
        "failure_modes": [
            {"mode": "a", "distribution_pct": 33.3333333, "classification": "safe",
             "provenance": "supplier"},
            {"mode": "b", "distribution_pct": 33.3333333, "classification": "safe",
             "provenance": "supplier"},
            {"mode": "c", "distribution_pct": 33.3333339, "classification": "single_point",
             "provenance": "supplier"},
        ],
    })
    assert compute_fmeda([ok]).entries[0].status == "computed"
    late = FmedaEntry.model_validate({
        "id": "fmeda:bad.interval", "element_ref": "x", "total_fit": 1,
        "fit_provenance": "supplier",
        "failure_modes": [{"mode": "a", "distribution_pct": 100, "classification": "residual",
                           "dc_pct": 90, "latent_dc_pct": 0, "mechanism_ref": "smech:m",
                           "diagnostic_interval_ms": 200, "ftti_ms": 100,
                           "provenance": "verified"}],
    })
    assert [g.code for g in compute_fmeda([late]).entries[0].gaps] == [
        "diagnostic_interval_exceeds_ftti"
    ]


def test_fmeda_import_csv_cells_unknown_are_none() -> None:
    text = (
        "entry_id,element_ref,total_fit,fit_provenance,mode,distribution_pct,classification,"
        "dc_pct,provenance\n"
        "fmeda:x.a,ecu:a,unknown,supplier,m1,100,residual,,supplier\n"
        "fmeda:x.b,ecu:b,abc,supplier,m1,100,safe,,supplier\n"
    )
    parsed = parse_fmeda_table(text, "csv")
    assert parsed.errors == ["Line 3: total_fit 'abc' is not a number"]
    [entry] = parsed.entries
    assert entry.total_fit is None and entry.failure_modes[0].dc_pct is None


def test_fmeda_import_rpc_preview_apply_undo_and_drc(tmp_path: Path) -> None:
    root = _copy_b2(tmp_path)
    session = ProjectSession(root)
    content = (FIX / "fmeda_reference.csv").read_text(encoding="utf-8")

    blocked = _call(session, "safety.importFmedaPreview", content=content)
    assert blocked["can_apply"] is False
    assert any("smech:ref.ecc" in e for e in blocked["errors"])
    with pytest.raises(ValueError, match="FMEDA import errors"):
        _call(session, "safety.importFmeda", content=content)

    _create(session, [
        ("safety_mechanisms", "safety/mechanisms.yaml", {"id": f"smech:ref.{m}", "name": m})
        for m in ("ecc", "lockstep", "ovp")
    ])
    disk = read_sources(root)
    preview = _call(session, "safety.importFmedaPreview", content=content, format="csv")
    assert preview["errors"] == [] and preview["can_apply"] is True
    assert preview["created"] == ["fmeda:ref.eps_pmic", "fmeda:ref.esc_mcu",
                                  "fmeda:ref.front_radar"]
    assert "safety/fmeda.yaml" in preview["diff"]
    assert preview["metrics"]["overall"]["status"] == "computed"
    assert read_sources(root) == disk and "safety/fmeda.yaml" not in session.sources

    result = _call(session, "safety.importFmeda", content=content)
    assert result["applied"] is True
    fmeda = _call(session, "safety.analyzeFmeda")
    assert fmeda["formula_version"] == FORMULA_VERSION
    assert fmeda["overall"]["metrics"]["pmhf_fit"] == pytest.approx(31.7, abs=1e-9)
    # Re-import is idempotent.
    again = _call(session, "safety.importFmedaPreview", content=content)
    assert again["created"] == [] and again["updated"] == [] and again["can_apply"] is False

    # An unknown distribution makes DRC-SAF-009 list the gap.
    gap_csv = content.replace(",io_safe,20,", ",io_safe,,")
    _call(session, "safety.importFmeda", content=gap_csv)
    gaps = _issues(session, "DRC-SAF-009")
    assert any(i["id"] == "fmeda:ref.esc_mcu" and "distribution_pct" in i["message"]
               for i in gaps)

    _call(session, "project.save")
    reopened = ProjectSession(root)
    assert _call(reopened, "safety.analyzeFmeda")["overall"]["status"] == "blocked"
    _call(session, "history.undo")
    _call(session, "history.undo")
    assert "safety/fmeda.yaml" not in session.sources


def test_drc_saf_009_severities() -> None:
    graph = ArchitectureGraph.__new__(ArchitectureGraph)
    parsed = parse_fmeda_table((FIX / "fmeda_gaps.json").read_text(encoding="utf-8"))
    graph.fmeda_entries = {e.id: e for e in parsed.entries}
    graph.locations = {}
    findings = FmedaInputGapRule().check(graph)
    by_entry = {(f.entity_id, f.severity.value) for f in findings}
    assert ("fmeda:gap.open_distribution", "ERROR") in by_entry
    assert ("fmeda:gap.unknown_fit", "WARNING") in by_entry


# --------------------------------------------------------------------------------------
# SAF07 fault scenarios and trajectories
# --------------------------------------------------------------------------------------


def _events(name: str, **kw: Any) -> Any:
    parsed = parse_trajectory((FIX / name).read_text(encoding="utf-8"), **kw)
    assert parsed.errors == []
    return parsed.events


def test_trajectory_duplicate_actuation_detected() -> None:
    analysis = analyze_trajectory(_events("dual_brake_duplicate.csv"), gateway_sources=["Gateway"])
    sim = analysis.analyses["simulation"]
    [dup] = sim.duplicate_actuations
    assert (dup.actuator, dup.request_id, dup.count) == ("ESC", "brake-1", 2)
    assert dup.channels == ["sig:brakeintervention", "sig:directbrakerequest"]
    assert [d.request_id for d in sim.deduplicated_requests] == ["brake-2"]
    assert sim.ftti.verdict == "undetermined"
    assert analysis.event_vocabulary == list(EVENT_TYPES)


def test_trajectory_gateway_loss_and_receiver_failure_are_distinct() -> None:
    gw = analyze_trajectory(
        _events("gateway_loss_bench.json"),
        scenario=FaultScenario(id="fsc:gw.loss", name="GW", fault_type="power_branch_open",
                               approved_ftti_ms=100),
        gateway_sources=["Gateway"],
    ).analyses["bench_hil"]
    assert gw.failure_classification == "gateway_loss"
    assert [(s.kind, s.source) for s in gw.signatures] == [("gateway_loss", "Gateway")]
    assert gw.receiver_timeouts == ["ESC:sig:brakeintervention"]
    assert (gw.reaction_time_ms, gw.detection_latency_ms) == (30.0, 20.0)
    assert gw.ftti.verdict == "pass"

    rx = analyze_trajectory(
        _events("receiver_failure_sim.csv"),
        gateway_sources=["Gateway"],
        receiver_sources=["ESC"],
        approved_ftti_ms=20,
    ).analyses["simulation"]
    assert rx.failure_classification == "receiver_failure"
    assert [(s.kind, s.source) for s in rx.signatures] == [("receiver_failure", "ESC")]
    assert rx.ftti.verdict == "fail" and rx.ftti.reason == "exceeds_ftti"


def test_ftti_verdict_rules_and_source_kind_separation() -> None:
    assert ftti_verdict(0, 10, None).verdict == "undetermined"  # SAF07-AC3
    assert ftti_verdict(None, None, 50).reason == "no_injection"
    assert ftti_verdict(0, None, 50).verdict == "fail"
    mixed = (FIX / "receiver_failure_sim.csv").read_text(encoding="utf-8") + "".join(
        f"{t},ESC,,heartbeat,,bench_hil\n" for t in (0, 60)
    )
    parsed = parse_trajectory(mixed)
    analysis = analyze_trajectory(parsed.events, receiver_sources=["ESC"],
                                  gateway_sources=["Gateway"])
    assert analysis.source_kinds == ["bench_hil", "simulation"]  # SAF07-AC4
    assert analysis.analyses["bench_hil"].injected_at_ms is None
    assert analysis.analyses["bench_hil"].failure_classification == "no_injection"
    assert analysis.analyses["simulation"].failure_classification == "receiver_failure"
    bad = parse_trajectory("timestamp_ms,source,event_type\n1,x,explode\n")
    assert bad.errors and "event_type" in bad.errors[0]
    assert parse_trajectory("timestamp_ms,source,event_type\n1,x,inject\n").errors  # no kind
    assert not parse_trajectory(
        "timestamp_ms,source,event_type\n1,x,inject\n", default_source_kind="simulation"
    ).errors


def test_fault_run_rpcs_record_label_and_undo(tmp_path: Path) -> None:
    root = _copy_b2(tmp_path)
    session = ProjectSession(root)
    _create(session, [
        ("fault_scenarios", "safety/fault_scenarios.yaml", {
            "id": "fsc:gateway.power_loss", "name": "Gateway power loss",
            "fault_type": "power_branch_open", "targets": ["ecu:central_computer_1"],
            "approved_ftti_ms": 100,
        }),
        ("fault_scenarios", "safety/fault_scenarios.yaml", {
            "id": "fsc:esc.stall", "name": "ESC task stall", "fault_type": "task_stall",
            "targets": ["ecu:ecu_1_2"],
        }),
        ("verification_evidences", "safety/evidence.yaml", {
            "id": "evid:sim.report", "title": "SIL report", "kind": "simulation",
            "status": "valid",
        }),
    ])
    trace = (FIX / "gateway_loss_bench.json").read_text(encoding="utf-8")
    analysis = _call(session, "safety.analyzeTrajectory", content=trace,
                     scenario_ref="fsc:gateway.power_loss")
    bench = analysis["analysis"]["analyses"]["bench_hil"]
    assert bench["failure_classification"] == "gateway_loss"  # gateways from graph routings
    assert bench["ftti"]["verdict"] == "pass"

    disk = read_sources(root)
    preview = _call(session, "safety.recordFaultRunPreview", content=trace,
                    scenario_ref="fsc:gateway.power_loss", source_kind="bench_hil")
    assert preview["run"]["id"] == "frun:gateway.power_loss.r1"
    assert preview["run"]["injected_at_ms"] == 50 and preview["run"]["reacted_at_ms"] == 80
    assert preview["verdict"]["verdict"] == "pass"
    assert read_sources(root) == disk and "fault_runs" not in json.dumps(session.rows)

    with pytest.raises(ValueError, match="cannot back a bench_hil run"):
        _call(session, "safety.recordFaultRun", content=trace, source_kind="bench_hil",
              scenario_ref="fsc:gateway.power_loss", evidence_ref="evid:sim.report")
    with pytest.raises(ValueError, match="no 'simulation' events"):
        _call(session, "safety.recordFaultRun", content=trace, source_kind="simulation",
              scenario_ref="fsc:gateway.power_loss")

    _call(session, "safety.recordFaultRun", content=trace, source_kind="bench_hil",
          scenario_ref="fsc:gateway.power_loss")
    _call(session, "safety.recordFaultRun", scenario_ref="fsc:gateway.power_loss",
          source_kind="simulation", injected_at_ms=0, reacted_at_ms=150,
          evidence_ref="evid:sim.report")
    _call(session, "safety.recordFaultRun", scenario_ref="fsc:esc.stall",
          source_kind="simulation", injected_at_ms=0, reacted_at_ms=5)
    report = _call(session, "safety.analyzeFaultScenarios")
    gw = next(s for s in report["scenarios"] if s["id"] == "fsc:gateway.power_loss")
    assert gw["verdicts_by_source_kind"]["bench_hil"]["verdict"] == "pass"
    assert gw["verdicts_by_source_kind"]["simulation"]["verdict"] == "fail"
    stall = next(s for s in report["scenarios"] if s["id"] == "fsc:esc.stall")
    assert stall["verdicts_by_source_kind"]["simulation"]["verdict"] == "undetermined"

    _call(session, "history.undo")
    _call(session, "history.undo")
    report = _call(session, "safety.analyzeFaultScenarios")
    assert [r["id"] for s in report["scenarios"] for r in s["runs"]] == [
        "frun:gateway.power_loss.r1"
    ]
    _call(session, "project.save")
    assert "frun:gateway.power_loss.r1" in (root / "safety/fault_scenarios.yaml").read_text(
        encoding="utf-8"
    )


# --------------------------------------------------------------------------------------
# SAF08 FMEA closure
# --------------------------------------------------------------------------------------


def _ratings(session: ProjectSession, fm_id: str) -> list[dict[str, Any]]:
    return [r for r in session.rows
            if r["kind"] == "fmea_ratings" and r["data"].get("failure_mode_id") == fm_id]


def test_fmea_actions_multi_chain_in_place_owner_change_and_null_rpn(tmp_path: Path) -> None:
    root = _copy_b2(tmp_path)
    session = ProjectSession(root)
    with pytest.raises(ValueError, match="Unknown failure mode"):
        _call(session, "fmea.addAction", failure_mode_id="fm:nope::x",
              action={"description": "x"})

    preview = _call(session, "fmea.addActionPreview", failure_mode_id=ESC_LOSS,
                    action={"description": "Add independent brake actuator monitor",
                            "owner": "Alice"})
    assert preview["created_rating"] is True and not _ratings(session, ESC_LOSS)

    added = _call(session, "fmea.addAction", failure_mode_id=ESC_LOSS,
                  action={"description": "Add independent brake actuator monitor",
                          "owner": "Alice", "due_date": "2027-03-31"},
                  actor="lead", timestamp="2026-12-18T10:00:00Z")
    action_id = added["action"]["id"]
    assert action_id == "act:ecu.ecu_1_2.loss_of_function.a1"

    closure = _call(session, "fmea.closure")
    item = next(i for i in closure["items"] if i["failure_mode_id"] == ESC_LOSS)
    chains = [c["chain_id"] for c in item["affected_chains"]]
    assert len(chains) >= 2 and "fc:brakeintervention" in chains
    for cid in chains:  # SAF08-AC1
        assert [a["action_id"] for a in closure["chain_actions"][cid]
                if a["failure_mode_id"] == ESC_LOSS] == [action_id]
    assert item["rpn"] is None and item["review_status"] == "open"

    # SAF08-AC3: owner change in place, no duplicate failure mode/rating/action.
    upd = _call(session, "fmea.updateAction", failure_mode_id=ESC_LOSS, action_id=action_id,
                changes={"owner": "Bob"}, actor="lead", reason="Reassigned",
                timestamp="2026-12-18T11:00:00Z")
    assert upd["changed_fields"] == ["owner"]
    [row] = _ratings(session, ESC_LOSS)
    assert [a["owner"] for a in row["data"]["actions"]] == ["Bob"]
    last = row["data"]["history"][-1]
    assert (last["field"], last["from_value"], last["to_value"]) == (
        f"actions[{action_id}].owner", "Alice", "Bob")
    graph = session.report.graphs[next(iter(session.report.graphs))]
    safety = analyze_safety(graph)
    assert sum(1 for r in safety.fmea if r.failure_mode_id == ESC_LOSS) == 1
    noop = _call(session, "fmea.updateAction", failure_mode_id=ESC_LOSS, action_id=action_id,
                 changes={"owner": "Bob"})
    assert noop["applied"] is False

    # SAF08-AC2: partial S/O/D never yields an RPN.
    partial = _call(session, "fmea.setRatings", failure_mode_id=ESC_LOSS, severity=9,
                    occurrence=None, detection=4, timestamp="2026-12-18T12:00:00Z")
    assert partial["rpn"] is None
    full = _call(session, "fmea.setRatings", failure_mode_id=ESC_LOSS, occurrence=2)
    assert full["rpn"] == 72
    cleared = _call(session, "fmea.setRatings", failure_mode_id=ESC_LOSS, detection=None)
    assert cleared["rpn"] is None
    assert len(_ratings(session, ESC_LOSS)) == 1

    # Undo the last edit restores the full rating; save and reopen keeps everything.
    _call(session, "history.undo")
    assert FmeaRating.model_validate(_ratings(session, ESC_LOSS)[0]["data"]).rpn == 72
    _call(session, "project.save")
    reopened = ProjectSession(root)
    item2 = next(i for i in _call(reopened, "fmea.closure")["items"]
                 if i["failure_mode_id"] == ESC_LOSS)
    assert item2["rpn"] == 72 and item2["actions"][0]["owner"] == "Bob"


def test_expired_evidence_reopens_review_with_queryable_reason(tmp_path: Path) -> None:
    root = _copy_b2(tmp_path)
    session = ProjectSession(root)
    _create(session, [
        ("verification_evidences", "safety/evidence.yaml", {
            "id": "evid:hil.esc", "title": "ESC HIL", "kind": "bench_hil", "status": "valid",
            "expires_at": "2026-06-30",
        }),
    ])
    added = _call(session, "fmea.addAction", failure_mode_id=ESC_LOSS,
                  action={"description": "Verify monitor on HIL", "status": "closed",
                          "evidence_refs": ["evid:hil.esc"]})
    _call(session, "fmea.setRatings", failure_mode_id=ESC_LOSS, review_status="closed")

    before_expiry = _call(session, "fmea.closure", today="2026-06-30")
    item = next(i for i in before_expiry["items"] if i["failure_mode_id"] == ESC_LOSS)
    assert item["effective_status"] == "closed"

    closure = _call(session, "fmea.closure")  # injected clock: 2026-12-18
    item = next(i for i in closure["items"] if i["failure_mode_id"] == ESC_LOSS)
    assert item["review_status"] == "closed" and item["effective_status"] == "reopened"
    [reason] = item["reopen_reasons"]
    assert (reason["code"], reason["evidence_ref"], reason["action_id"]) == (
        "evidence_expired", "evid:hil.esc", added["action"]["id"])
    assert item["actions"][0]["expired_evidence"] == ["evid:hil.esc"]
    drc = _issues(session, "DRC-SAF-010")
    assert [i["id"] for i in drc] == [ESC_LOSS] and drc[0]["severity"] == "ERROR"

    disk = dict(session.sources)
    preview = _call(session, "fmea.reconcileExpiryPreview")
    assert preview["count"] == 1 and "reopened" in preview["diff"]
    assert session.sources == disk

    done = _call(session, "fmea.reconcileExpiry", actor="lead",
                 timestamp="2026-12-18T09:00:00Z")
    assert done["applied"] is True
    [row] = _ratings(session, ESC_LOSS)
    assert row["data"]["review_status"] == "reopened"
    hist = row["data"]["history"][-1]
    assert hist["action"] == "review_reopened" and "evid:hil.esc" in hist["reason"]
    assert _issues(session, "DRC-SAF-010") == []
    assert _call(session, "fmea.reconcileExpiry")["applied"] is False  # idempotent

    _call(session, "history.undo")
    assert _ratings(session, ESC_LOSS)[0]["data"]["review_status"] == "closed"


def test_action_evidence_expiry_and_legacy_rating_view(tmp_path: Path) -> None:
    graph = _graph(_copy_b2(tmp_path, upgrade=False))
    graph.fmea_ratings = {
        ESC_LOSS: FmeaRating.model_validate({
            "failure_mode_id": ESC_LOSS, "severity": 8, "occurrence": 2, "detection": 3,
            "recommended_action": "Legacy monitor", "owner": "Carol",
        }),
        "fm:comp.requesttorquereduction::omission": FmeaRating.model_validate({
            "failure_mode_id": "fm:comp.requesttorquereduction::omission",
            "review_status": "pending_verification",
            "actions": [{"id": "act:rtr.a1", "description": "Bench test",
                         "evidence_expires_at": "2026-12-17"}],
        }),
    }
    safety = analyze_safety(graph)
    closure = analyze_fmea_closure(graph, safety)
    legacy = next(i for i in closure.items if i.failure_mode_id == ESC_LOSS)
    assert legacy.rpn == 48 and legacy.actions[0].legacy is True
    assert legacy.actions[0].owner == "Carol"
    rtr = next(i for i in closure.items
               if i.failure_mode_id == "fm:comp.requesttorquereduction::omission")
    assert rtr.effective_status == "reopened"
    assert rtr.reopen_reasons[0].code == "action_evidence_expired"
    assert FmeaEvidenceExpiryRule(today=date(2026, 12, 17)).check(graph) == []
    assert len(FmeaEvidenceExpiryRule().check(graph)) == 1
    assert resolve_today("2026-01-02T03:04:05Z") == date(2026, 1, 2)


def test_fmea_writes_require_schema_1_4(tmp_path: Path) -> None:
    session = ProjectSession(_copy_b2(tmp_path, upgrade=False))
    with pytest.raises(ValueError, match=r"requires Schema 1\.4"):
        _call(session, "fmea.addAction", failure_mode_id=ESC_LOSS, action={"description": "x"})
    assert _call(session, "fmea.closure")["items"]  # read-only view still works


# --------------------------------------------------------------------------------------
# Export payload and engine registration
# --------------------------------------------------------------------------------------


def test_export_payload_is_deterministic_and_json_serializable(tmp_path: Path) -> None:
    graph = _graph(_copy_b2(tmp_path, upgrade=False))
    safety = analyze_safety(graph)
    payload = export_safety_quant_payload(graph, safety)
    text = json.dumps(payload, sort_keys=True)
    assert text == json.dumps(export_safety_quant_payload(graph, safety), sort_keys=True)
    assert set(payload) == {"format", "reference_date", "dfa", "fmeda", "fault_scenarios",
                            "fmea_closure"}
    assert payload["reference_date"] == TODAY.isoformat()
    assert payload["dfa"]["group_count"] == len(payload["dfa"]["groups"])
    assert payload["fmeda"]["formula_version"] == FORMULA_VERSION
    assert payload["fmeda"]["overall"]["status"] == "empty"
    assert payload["fault_scenarios"]["event_vocabulary"] == list(EVENT_TYPES)
    brake = next(g for g in payload["dfa"]["groups"] if g["id"] == BRAKE_GROUP)
    assert len(brake["single_points"]) == 2
    assert payload["fmea_closure"]["unrated_count"] > 0


def test_rules_registered_in_default_engine() -> None:
    ids = {r.rule_id for r in create_default_engine(plugins=False).rules}
    assert {"DRC-SAF-008", "DRC-SAF-009", "DRC-SAF-010"} <= ids
