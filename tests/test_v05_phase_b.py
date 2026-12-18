"""Phase B tests for Arction v0.5: VAL01, VAL02, VAL03, ARC04, and SAF04."""

from __future__ import annotations

import json
import shutil
from datetime import date
from pathlib import Path
from typing import Any

import pytest
from typer.testing import CliRunner

from arction.analysis.safety import analyze_safety, compare_safety_reports
from arction.cli import app
from arction.core.graph import build_graph
from arction.core.loader import load_project
from arction.core.readiness import assess_architecture, require_release_ready
from arction.core.resource_reports import build_resource_report
from arction.core.slicer import slice_project_variant
from arction.editor.delivery import release
from arction.editor.persistence import read_sources
from arction.editor.session import ProjectSession
from arction.exporters.graph_json import build_graph_json_payload
from arction.initialize import initialize_project

EXAMPLE = Path(__file__).parents[1] / "examples/auto_headlight_poc"


def _find_ee_arch_example1() -> Path | None:
    for candidate in (
        Path("/ee-arch-example1"),
        Path(__file__).parents[2] / "ee-arch-example1",
    ):
        if (candidate / "arction.yaml").is_file():
            return candidate
    return None


def _rpc(session: ProjectSession, method: str, **kwargs: Any) -> Any:
    return session.call(method, {"version": session.version, **kwargs})


# ---------------------------------------------------------------------------
# VAL01: Five-Dimension HealthSummary
# ---------------------------------------------------------------------------


def test_val01_topology_only_never_100_percent_and_empty_shows_na(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """VAL01-AC1 & VAL01-AC2: Topology-only fixture never shows 100%; empty sets show N/A."""
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "profile"))
    proj_dir = initialize_project(
        tmp_path / "topo_only",
        name="Topology Only",
        architecture="zonal",
        zones=2,
    )
    session = ProjectSession(proj_dir)
    state = session.state()
    hs_map = state["health_summary"]
    hs = next(iter(hs_map.values()))
    dims = hs["dimensions"]

    assert set(dims) == {
        "model_validity",
        "design_completeness",
        "engineering_rules",
        "safety_review",
        "release_readiness",
    }
    comp = dims["design_completeness"]
    # Topology-only has missing requirements/functions/deployments -> never 100%
    assert comp["status"] != "passed"
    assert "100%" not in comp["display"]
    # Empty requirement set displays N/A rather than passing
    assert comp["metrics"]["direct_requirement_links"]["display"] == "N/A"
    assert comp["metrics"]["full_e2e_requirement_trace"]["display"] == "N/A"
    # No ASIL A-D chains -> safety_review shows N/A, not passed
    assert dims["safety_review"]["display"] == "N/A"
    assert dims["safety_review"]["status"] == "not_applicable"
    assert hs["analyzed_revision"] == session.version


def test_val01_health_summary_parity_across_cli_graph_json_and_session(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """VAL01-AC4: CLI architecture-report, graph_json, and ProjectSession expose equal health."""
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "profile"))
    root = shutil.copytree(EXAMPLE, tmp_path / "headlight")
    session = ProjectSession(root)
    s_hs = session.state()["health_summary"]["flagship_ev"]

    loaded = load_project(root)
    graph, _ = build_graph(slice_project_variant(loaded, "flagship_ev"))
    g_payload = build_graph_json_payload(graph, variant="flagship_ev", plugins=False)
    g_hs = g_payload["health_summary"]

    runner = CliRunner()
    cli_res = runner.invoke(app, ["architecture-report", str(root), "--variant", "flagship_ev"])
    assert cli_res.exit_code == 0
    cli_hs = json.loads(cli_res.stdout)[0]["health_summary"]

    for key in ("model_validity", "design_completeness", "engineering_rules", "safety_review"):
        assert s_hs["dimensions"][key]["display"] == g_hs["dimensions"][key]["display"]
        assert s_hs["dimensions"][key]["display"] == cli_hs["dimensions"][key]["display"]


# ---------------------------------------------------------------------------
# VAL02 & REG-012: Maturity Release Policy & Auditable Waivers
# ---------------------------------------------------------------------------


def _make_no_io_project(tmp_path: Path, maturity_stage: str, waivers_yaml: str = "") -> Path:
    root = tmp_path / f"mat_{maturity_stage}_{abs(hash(waivers_yaml)) % 10000}"
    (root / "requirements").mkdir(parents=True)
    (root / "functional").mkdir(parents=True)
    (root / "topology").mkdir(parents=True)
    (root / "deployment").mkdir(parents=True)
    (root / "variants").mkdir(parents=True)

    waiver_block = f"  waivers:\n{waivers_yaml}\n" if waivers_yaml else ""
    (root / "arction.yaml").write_text(
        f"""project_name: Maturity Test
schema_version: "1.2"
default_variant: default
release_policy:
  maturity_stage: {maturity_stage}
  policy_version: "2.0"
  rule_overrides:
    power_architecture: optional
{waiver_block}""",
        encoding="utf-8",
    )
    (root / "requirements/reqs.yaml").write_text(
        """requirements:
  - id: REQ-001
    title: Core function
    asil: QM
""",
        encoding="utf-8",
    )
    (root / "functional/fn.yaml").write_text(
        """functions:
  - id: fn:core
    name: CoreFn
    req_refs: [REQ-001]
    component_refs: [comp:core]
logical_components:
  - id: comp:core
    name: CoreComp
    asil: QM
    req_refs: [REQ-001]
""",
        encoding="utf-8",
    )
    (root / "topology/topo.yaml").write_text(
        """ecus:
  - id: ecu:main
    name: MainECU
    ecu_type: CENTRAL_COMPUTE
    asil_capability: ASIL_B
    os_platform: AUTOSAR_CP
    power_in:
      source_ref: pwr:main.ch1
      nominal_voltage_v: 12.0
      max_current_a: 2.0
networks:
  - id: bus:can1
    name: MainCAN
    bus_type: CAN
    bitrate_kbps: 500
    modeling_stage: physical
    nodes: [ecu:main]
power_domains:
  - id: pwr:main
    name: Main12V
    supply_voltage_v: 12.0
    channels:
      - id: pwr:main.ch1
        name: Ch1
        rated_current_a: 10.0
""",
        encoding="utf-8",
    )
    (root / "deployment/dep.yaml").write_text(
        """software_allocations:
  - id: alloc:core
    component_ref: comp:core
    ecu_ref: ecu:main
""",
        encoding="utf-8",
    )
    (root / "variants/v.yaml").write_text(
        """variants:
  - id: default
    name: Default
    features: {}
""",
        encoding="utf-8",
    )
    return root


def test_val02_maturity_stages_and_waiver_governance(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """VAL02-AC1/AC2/AC3 & REG-012: Concept allows missing I/O; detailed_design blocks; waivers."""
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "profile"))
    out_dir = tmp_path / "releases"
    out_dir.mkdir()

    # 1. Concept stage allows missing hardware I/O with disclosure and produces release metadata
    concept_root = _make_no_io_project(tmp_path, "concept")
    concept_sess = ProjectSession(concept_root)
    rel = release(concept_sess, {"version": concept_sess.version, "out": str(out_dir)})
    rel_dir = Path(rel["path"])
    meta_file = rel_dir / "default" / "release_metadata.json"
    assert meta_file.is_file()
    meta = json.loads(meta_file.read_text(encoding="utf-8"))
    assert meta["maturity_stage"] == "concept"
    assert meta["policy_version"] == "2.0"
    assert meta["variant"] == "default"
    assert any("hardware_io" in s for s in meta["not_assessed"])
    assert "release_metadata.json" in (rel_dir / "default" / "manifest.sha256").read_text()
    first_release_snapshot = {
        p.relative_to(rel_dir).as_posix(): p.read_bytes()
        for p in sorted(rel_dir.rglob("*"))
        if p.is_file()
    }

    # 2. Same fixture lacking I/O under detailed_design MUST block release
    dd_root = _make_no_io_project(tmp_path, "detailed_design")
    dd_sess = ProjectSession(dd_root)
    with pytest.raises(ValueError, match="Release blocked"):
        release(dd_sess, {"version": dd_sess.version, "out": str(out_dir)})

    # REG-012: First release remains byte-identical after second blocked release attempt
    after_snapshot = {
        p.relative_to(rel_dir).as_posix(): p.read_bytes()
        for p in sorted(rel_dir.rglob("*"))
        if p.is_file()
    }
    assert after_snapshot == first_release_snapshot

    # 3. Draft, revoked, and expired waivers MUST NOT unblock detailed_design
    bad_waivers = """    - id: wv:draft
      rule_id: RELEASE-HARDWARE-IO
      reason: "Still draft"
      approver: "lead@oem.example"
      expires_at: "2099-01-01"
      status: draft
    - id: wv:expired
      rule_id: RELEASE-HARDWARE-IO
      reason: "Old approval"
      approver: "lead@oem.example"
      expires_at: "2020-01-01"
      status: approved
    - id: wv:revoked
      rule_id: RELEASE-HARDWARE-IO
      reason: "Revoked"
      approver: "lead@oem.example"
      expires_at: "2099-01-01"
      status: revoked"""
    bad_root = _make_no_io_project(tmp_path, "detailed_design", bad_waivers)
    loaded = load_project(bad_root)
    graph, _ = build_graph(slice_project_variant(loaded, "default"))
    readiness = assess_architecture(
        graph,
        "default",
        resources=build_resource_report(graph),
        check_date=date(2026, 12, 18),
    )
    assert readiness.blockers
    diag_codes = {d["code"] for d in readiness.waiver_diagnostics}
    assert diag_codes == {"WAIVER-UNAPPROVED", "WAIVER-EXPIRED", "WAIVER-REVOKED"}
    with pytest.raises(ValueError, match="Release blocked"):
        require_release_ready(graph, "default", check_date=date(2026, 12, 18))

    # 4. Approved non-expired waiver unblocks release and records approver in metadata
    good_waiver = """    - id: wv:ok
      rule_id: RELEASE-HARDWARE-IO
      variant: default
      reason: "Hardware pinout deferred to B-sample"
      approver: "chief.architect@oem.example"
      approved_at: "2026-12-18"
      expires_at: "2099-01-31"
      status: approved"""
    good_root = _make_no_io_project(tmp_path, "detailed_design", good_waiver)
    good_sess = ProjectSession(good_root)
    rel2 = release(good_sess, {"version": good_sess.version, "out": str(out_dir)})
    meta2 = json.loads((Path(rel2["path"]) / "default" / "release_metadata.json").read_text())
    assert "chief.architect@oem.example" in meta2["approvers"]
    assert any(w["code"] == "RELEASE-HARDWARE-IO" for w in meta2["waived_items"])


# ---------------------------------------------------------------------------
# VAL03 & ARC04 & REG-006: Structured Diagnostics, Quick-Fixes & FFI Review
# ---------------------------------------------------------------------------


def test_val03_structured_fields_for_all_required_rules_and_quickfix_lifecycle(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """VAL03-AC1/AC2/AC3 & REG-006: Required rules expose field+issue_key; preview/apply/undo."""
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "profile"))
    root = tmp_path / "diag_suite"
    (root / "requirements").mkdir(parents=True)
    (root / "functional").mkdir(parents=True)
    (root / "interfaces").mkdir(parents=True)
    (root / "topology").mkdir(parents=True)
    (root / "deployment").mkdir(parents=True)
    (root / "variants").mkdir(parents=True)

    (root / "arction.yaml").write_text(
        'project_name: DiagSuite\nschema_version: "1.2"\ndefault_variant: default\n',
        encoding="utf-8",
    )
    (root / "requirements/reqs.yaml").write_text(
        "requirements:\n  - id: REQ-1\n    title: Safety brake\n    asil: ASIL_D\n",
        encoding="utf-8",
    )
    (root / "functional/fn.yaml").write_text(
        """logical_components:
  - id: comp:brake
    name: BrakeCtrl
    asil: ASIL_D
    period_ms: 50
    outputs: [{name: cmd, interface_ref: sig:brake_cmd}]
    req_refs: [REQ-1]
  - id: comp:act
    name: BrakeAct
    asil: ASIL_D
    period_ms: 50
    inputs: [{name: cmd, interface_ref: sig:brake_cmd}]
  - id: comp:log
    name: QmLogger
    asil: QM
    period_ms: 50
    outputs: [{name: orphan, interface_ref: sig:orphan_sig}]
functional_chains:
  - id: fc:brake
    name: BrakeChain
    asil: ASIL_D
    e2e_latency_budget_ms: 5
    steps:
      - from: comp:brake.out.cmd
        to: comp:act.in.cmd
        interface: sig:brake_cmd
""",
        encoding="utf-8",
    )
    (root / "interfaces/if.yaml").write_text(
        """signals:
  - id: sig:brake_cmd
    name: BrakeCmd
    datatype: uint16
    bit_length: 16
    asil: ASIL_D
    e2e_profile: PROFILE_01
  - id: sig:orphan_sig
    name: OrphanSig
    datatype: uint8
    bit_length: 8
    asil: QM
frames:
  - id: frm:brake
    name: BrakeFrame
    bus_type: LIN
    can_id: 0x10
    dlc: 8
    send_type: cyclic
    cycle_time_ms: 1
    signals:
      - signal_ref: sig:brake_cmd
        start_bit: 16
services:
  - id: svc:diag
    name: DiagSvc
    service_id: 0x1000
""",
        encoding="utf-8",
    )
    (root / "topology/topo.yaml").write_text(
        """ecus:
  - id: ecu:adas
    name: ADAS
    ecu_type: DOMAIN
    asil_capability: ASIL_D
    os_platform: AUTOSAR_CP
  - id: ecu:esc
    name: ESC
    ecu_type: ACTUATOR
    asil_capability: ASIL_D
    os_platform: AUTOSAR_CP
    ip_address: 10.0.10.2
networks:
  - id: bus:lin_slow
    name: SlowLIN
    bus_type: LIN
    bitrate_kbps: 19
    modeling_stage: physical
    nodes: [ecu:adas, ecu:esc]
  - id: bus:eth
    name: EthBackbone
    bus_type: AUTOMOTIVE_ETHERNET
    bitrate_kbps: 100000
    vlan_id: 20
    modeling_stage: logical
    nodes: [ecu:adas, ecu:esc]
""",
        encoding="utf-8",
    )
    (root / "deployment/dep.yaml").write_text(
        """software_allocations:
  - id: alloc:brake
    component_ref: comp:brake
    ecu_ref: ecu:adas
  - id: alloc:log
    component_ref: comp:log
    ecu_ref: ecu:adas
  - id: alloc:act
    component_ref: comp:act
    ecu_ref: ecu:esc
communication_bindings:
  - id: bind:brake
    frame_binding:
      frame_ref: frm:brake
      bus_ref: bus:lin_slow
      tx_ecu_ref: ecu:adas
      rx_ecu_refs: [ecu:esc]
  - id: bind:diag
    service_binding:
      service_ref: svc:diag
      bus_ref: bus:eth
      provider_ecu_ref: ecu:adas
      consumer_ecu_refs: [ecu:esc]
      vlan_id: 99
      protocol: UDP
      port: 30500
""",
        encoding="utf-8",
    )
    (root / "variants/v.yaml").write_text(
        "variants:\n  - id: default\n    name: Default\n    features: {}\n",
        encoding="utf-8",
    )

    session = ProjectSession(root)
    issues = session.state()["issues"]
    by_code: dict[str, list[dict[str, Any]]] = {}
    for issue in issues:
        by_code.setdefault(issue["code"], []).append(issue)

    # VAL03-AC1 & AC2: Every required DRC code emits stable issue_key + non-empty field
    for code in (
        "DRC-SAF-002",
        "DRC-SAF-003",
        "DRC-SAF-004",
        "DRC-NET-002",
        "DRC-NET-003",
        "DRC-NET-004",
    ):
        assert code in by_code, f"Missing expected diagnostic {code}; got {sorted(by_code)}"
        assert all(i.get("issue_key") for i in by_code[code])
        assert all(i.get("field") for i in by_code[code])

    # VAL03-AC3: Preview Quick-Fix does NOT mutate session state
    saf003 = next(i for i in by_code["DRC-SAF-003"] if i["id"] == "alloc:brake")
    fix_id = saf003["quick_fixes"][0]["fix_id"]
    before_sources = session.sources.copy()
    preview = _rpc(session, "diagnostic.previewFix", issue_key=saf003["issue_key"], fix_id=fix_id)
    assert preview["diff"]
    assert "alloc:brake" in preview["affected_ids"]
    assert session.sources == before_sources  # Cancelling causes zero mutation

    # Apply Quick-Fix for both mixed-ASIL allocations on ecu:adas
    _rpc(session, "diagnostic.applyFix", issue_key=saf003["issue_key"], fix_id=fix_id)
    saf003_rem = [i for i in session.state()["issues"] if i["code"] == "DRC-SAF-003"]
    if saf003_rem:
        _rpc(
            session,
            "diagnostic.applyFix",
            issue_key=saf003_rem[0]["issue_key"],
            fix_id=saf003_rem[0]["quick_fixes"][0]["fix_id"],
        )
    assert not any(i["code"] == "DRC-SAF-003" for i in session.state()["issues"])
    # Component ASIL must never be downgraded
    assert _rpc(session, "entity.get", id="comp:brake")["data"]["asil"] == "ASIL_D"

    # ARC04-AC3: DRC-SAF-003 passes, yet missing FFI evidence remains flagged in safety_review!
    hs = session.state()["health_summary"]["default"]
    pending_ffi = hs["dimensions"]["safety_review"]["metrics"]["pending_ffi_allocations"]
    assert "alloc:brake" in pending_ffi["affected_ids"]

    # Supplying approved FFI evidence clears alloc:brake from pending review
    alloc_row = _rpc(session, "entity.get", id="alloc:brake")
    alloc_row["data"]["ffi_evidence"] = "MPU region isolation report #42"
    alloc_row["data"]["ffi_review_status"] = "approved"
    _rpc(session, "entity.update", **alloc_row)
    hs2 = session.state()["health_summary"]["default"]
    assert (
        "alloc:brake"
        not in hs2["dimensions"]["safety_review"]["metrics"]["pending_ffi_allocations"][
            "affected_ids"
        ]
    )

    # Apply Quick-Fix for DRC-SAF-002 (Frame E2E CRC + Counter) and verify single-step undo!
    saf002 = next(i for i in session.state()["issues"] if i["code"] == "DRC-SAF-002")
    _rpc(
        session,
        "diagnostic.applyFix",
        issue_key=saf002["issue_key"],
        fix_id=saf002["quick_fixes"][0]["fix_id"],
    )
    assert not any(i["code"] == "DRC-SAF-002" for i in session.state()["issues"])
    _rpc(session, "history.undo")
    assert any(i["code"] == "DRC-SAF-002" for i in session.state()["issues"])

    # Also verify GRAPH-REF and LOAD-SCHEMA produce issue_key + field
    bad_alloc = _rpc(session, "entity.get", id="alloc:act")
    bad_alloc["data"]["ecu_ref"] = "ecu:does_not_exist"
    _rpc(session, "entity.update", **bad_alloc)
    gref = next(i for i in session.state()["issues"] if i["code"] == "GRAPH-REF")
    assert gref["issue_key"] and gref["field"] == "ecu_ref"

    bad_sig = _rpc(session, "entity.get", id="sig:orphan_sig")
    bad_sig["data"]["bit_length"] = -5
    _rpc(session, "entity.update", **bad_sig)
    lschema = next(i for i in session.state()["issues"] if i["code"] == "LOAD-SCHEMA")
    assert lschema["issue_key"] and lschema["field"] == "bit_length"


# ---------------------------------------------------------------------------
# SAF04, REG-004, REG-016: B1/B2 exact verification on isolated copy of ee-arch-example1
# ---------------------------------------------------------------------------


def test_saf04_and_reg004_reg016_on_ee_arch_example1_copy(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """VAL01-AC3, REG-004, SAF04-AC1..AC4, REG-016 on isolated copy of ee-arch-example1."""
    ee_src = _find_ee_arch_example1()
    if ee_src is None:
        pytest.skip("ee-arch-example1 reference repository not mounted")

    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "profile"))
    b2_copy = shutil.copytree(ee_src, tmp_path / "ee_b2_copy")

    # 1. Verify B2 exact counts (120 all-ASIL, 68 unique, 114 ASIL B-D, 66 unique B-D, 149 multi-pt)
    p2 = load_project(b2_copy)
    g2, errs2 = build_graph(slice_project_variant(p2, "default"))
    assert not errs2
    r2 = analyze_safety(g2, variant="default", fta_safety_only=True)
    assert r2.summary.total_fault_trees == 20
    assert r2.summary.all_asil_spf_records == 120
    assert r2.summary.unique_failure_mode_count == 68
    assert r2.summary.asil_b_to_d_spf_records == 114
    assert r2.summary.unique_asil_b_to_d_count == 66
    assert r2.summary.multi_point_cut_set_count == 149
    # Click-to-drill-down breakdowns sum consistently to exact totals
    assert sum(item.record_count for item in r2.summary.by_asil) == 120
    assert sum(item.record_count for item in r2.summary.by_chain) == 120
    assert len(r2.summary.by_failure_mode) == 68

    # 2. Reconstruct B1 in memory from B2 isolated copy and verify exact B1 + B1->B2 comparison
    p1 = load_project(b2_copy)
    added_chains = {
        "fc:cruisetorquerequest",
        "fc:directbrakerequest",
        "fc:directspeedfeedback",
        "fc:directsteerinhibit",
    }
    b1_chains = []
    for chain in p1.functional_chains:
        if chain.id in added_chains:
            continue
        if chain.id in {"fc:brakeintervention", "fc:steeringinhibit"}:
            kept = [
                step.model_copy(update={"redundancy_group": None})
                for step in chain.steps
                if "direct" not in step.interface.lower()
            ]
            b1_chains.append(chain.model_copy(update={"steps": kept}))
        else:
            b1_chains.append(chain)
    p1.functional_chains = b1_chains
    p1.ecus = [ecu.model_copy(update={"power_in_redundant": None}) for ecu in p1.ecus]
    g1, errs1 = build_graph(slice_project_variant(p1, "default"))
    assert not errs1
    r1 = analyze_safety(g1, variant="default", fta_safety_only=True)
    assert r1.summary.total_fault_trees == 16
    assert r1.summary.all_asil_spf_records == 146
    assert r1.summary.unique_failure_mode_count == 71
    assert r1.summary.asil_b_to_d_spf_records == 138
    assert r1.summary.unique_asil_b_to_d_count == 69

    cmp = compare_safety_reports(r1, r2)
    assert cmp.asil_b_to_d.same_scope_base == 138
    assert cmp.asil_b_to_d.same_scope_head == 90
    assert cmp.asil_b_to_d.same_scope_delta == -48
    assert cmp.asil_b_to_d.same_scope_reduction_pct == 34.8
    assert cmp.asil_b_to_d.added_scope_count == 24
    assert cmp.asil_b_to_d.head_total == 114
    assert "Diagnostic Coverage" in cmp.metric_disclaimer

    # 3. VAL01-AC3 & REG-004: 51/51 req links, 79/79 deployments; removing 1 flags gap
    session = ProjectSession(b2_copy)
    hs = session.state()["health_summary"]["default"]
    dc = hs["dimensions"]["design_completeness"]["metrics"]
    assert dc["direct_requirement_links"]["numerator"] == 51
    assert dc["direct_requirement_links"]["denominator"] == 51
    assert dc["component_deployment"]["numerator"] == 79
    assert dc["component_deployment"]["denominator"] == 79

    # Remove one unique software allocation and verify undeployed component is flagged
    first_alloc = next(r for r in session.rows if r["kind"] == "software_allocations")
    target_comp = first_alloc["data"]["component_ref"]
    _rpc(session, "entity.delete", id=first_alloc["id"])
    hs_after = session.state()["health_summary"]["default"]
    dc_after = hs_after["dimensions"]["design_completeness"]["metrics"]
    assert dc_after["component_deployment"]["numerator"] == 78
    assert target_comp in dc_after["component_deployment"]["affected_ids"]
    # Original ee-arch-example1 directory remains completely untouched
    assert read_sources(ee_src) != session.sources
