"""Arction v0.9 Phase D tests: HW03 BOM cost, ALT03 Pareto optimizer, SEC02 offline OTA."""

from __future__ import annotations

import itertools
import json
from pathlib import Path

import pytest
from typer.testing import CliRunner

from arction.analysis.bom import analyze_bom, compare_bom_network_addition
from arction.analysis.optimizer import (
    OptimizationConstraints,
    adopt_optimization_candidate,
    optimize_architecture,
    pareto_filter,
)
from arction.analysis.ota import analyze_ota, simulate_ota_campaign
from arction.cli import app
from arction.core.graph import build_graph
from arction.core.loader import load_project
from arction.drc import create_default_engine
from arction.editor.persistence import read_sources
from arction.editor.session import ProjectSession
from arction.exporters.graph_json import build_graph_json_payload

runner = CliRunner()


def _write(root: Path, rel: str, content: str) -> None:
    target = root / rel
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(content.lstrip("\n"), encoding="utf-8")


# --------------------------------------------------------------------------------------
# HW03: Hardware BOM resource & cost accounting
# --------------------------------------------------------------------------------------


def _bom_project(root: Path, *, with_motion_bus: bool = False, tja_price: float = 0.85) -> Path:
    _write(root, "arction.yaml", "project_name: BomDemo\nschema_version: '1.6'\n")
    extra_bus = ""
    extra_bms_bom = "[bom:shared_pmic, bom:tja1044]"
    if with_motion_bus:
        extra_bms_bom = "[bom:shared_pmic, bom:tja1044, bom:motion_conn]"
        extra_bus = """
  - id: bus:motion_canfd
    name: MotionCANFD
    bus_type: CAN_FD
    bitrate_bps: 500000
    data_bitrate_bps: 2000000
    nodes: [ecu:gw, ecu:bms, ecu:esc]
    bom_refs: [bom:motion_harness, bom:unknown_choke]
    wire_length_m: 6.5
    wire_cross_section_mm2: 0.5
"""
    _write(
        root,
        "topology/hw.yaml",
        f"""
bom_catalog:
  - id: bom:shared_pmic
    part_number: FS8500
    category: power
    unit_cost: 12.50
    currency: USD
    weight_g: 25.0
    estimate_source: supplier_quote
    shared_unit: true
  - id: bom:tja1044
    part_number: TJA1044GT
    category: transceiver
    unit_cost: {tja_price}
    currency: USD
    weight_g: 1.2
    estimate_source: catalog
  - id: bom:motion_conn
    part_number: AMP-16P
    category: connector
    unit_cost: 3.20
    currency: USD
    weight_g: 18.0
    estimate_source: catalog
  - id: bom:motion_harness
    part_number: HRN-MOT-01
    category: harness
    unit_cost: 15.00
    currency: USD
    weight_g: 240.0
    estimate_source: estimated
  - id: bom:unknown_choke
    part_number: ACT45B-TBD
    category: harness
    unit_cost: null
    currency: USD
    estimate_source: unknown
ecus:
  - id: ecu:gw
    name: Gateway
    ecu_type: CENTRAL_COMPUTE
    asil_capability: ASIL_D
    os_platform: AUTOSAR_AP
    bom_refs: [bom:shared_pmic, bom:tja1044, bom:tja1044]
    weight_g: 400.0
  - id: ecu:bms
    name: BMS
    ecu_type: DOMAIN
    asil_capability: ASIL_D
    os_platform: AUTOSAR_CP
    bom_refs: {extra_bms_bom}
    weight_g: 300.0
  - id: ecu:esc
    name: ESC
    ecu_type: DOMAIN
    asil_capability: ASIL_D
    os_platform: AUTOSAR_CP
    bom_refs: [bom:shared_pmic, bom:tja1044]
    weight_g: 350.0
networks:
  - id: bus:body_can
    name: BodyCAN
    bus_type: CAN
    bitrate_bps: 500000
    nodes: [ecu:gw, ecu:bms]
    wire_length_m: 3.0
{extra_bus}
""",
    )
    return root


def test_hw03_bom_dedup_unknown_separation_price_sensitivity_and_added_network(
    tmp_path: Path,
) -> None:
    """HW03-AC1..AC4: Added network inventory, known vs unknown, isolated price delta, dedup."""
    base_root = _bom_project(tmp_path / "base", with_motion_bus=False, tja_price=0.85)
    head_root = _bom_project(tmp_path / "head", with_motion_bus=True, tja_price=0.85)
    reprice_root = _bom_project(tmp_path / "reprice", with_motion_bus=True, tja_price=1.85)

    g_base, d1 = build_graph(load_project(base_root))
    g_head, d2 = build_graph(load_project(head_root))
    g_reprice, d3 = build_graph(load_project(reprice_root))
    assert d1 == [] and d2 == [] and d3 == []

    rep_head = analyze_bom(g_head)
    by_id = {item.bom_id: item for item in rep_head.line_items}

    # HW03-AC4: shared_pmic counted ONCE across 3 ECUs; duplicate bom:tja1044 on ecu:gw deduped
    assert by_id["bom:shared_pmic"].counted_quantity == 1
    assert by_id["bom:shared_pmic"].deduplicated is True
    assert by_id["bom:shared_pmic"].line_cost == pytest.approx(12.50)

    assert by_id["bom:tja1044"].counted_quantity == 3
    assert by_id["bom:tja1044"].raw_reference_count == 4
    assert by_id["bom:tja1044"].deduplicated is True
    assert by_id["bom:tja1044"].line_cost == pytest.approx(2.55)

    # HW03-AC2: Missing unit_cost is in unknown_items and NEVER treated as 0
    assert [u["bom_id"] for u in rep_head.unknown_items] == ["bom:unknown_choke"]
    assert by_id["bom:unknown_choke"].line_cost is None
    assert rep_head.known_subtotal_by_currency["USD"] == pytest.approx(12.50 + 2.55 + 3.20 + 15.00)

    # HW03-AC3: Changing tja1044 unit_cost (+1.00 * 3 = +3.00) affects ONLY tja1044 and USD subtotal
    rep_reprice = analyze_bom(g_reprice)
    reprice_by_id = {item.bom_id: item for item in rep_reprice.line_items}
    assert reprice_by_id["bom:tja1044"].line_cost == pytest.approx(5.55)
    assert reprice_by_id["bom:shared_pmic"].line_cost == by_id["bom:shared_pmic"].line_cost
    assert reprice_by_id["bom:motion_conn"].line_cost == by_id["bom:motion_conn"].line_cost
    assert rep_reprice.known_subtotal_by_currency["USD"] == pytest.approx(
        rep_head.known_subtotal_by_currency["USD"] + 3.00
    )

    # HW03-AC1: Adding MotionCANFD lists endpoints and newly added device counts
    delta = compare_bom_network_addition(g_base, g_head, "bus:motion_canfd")
    assert delta["endpoints"] == ["ecu:bms", "ecu:esc", "ecu:gw"]
    assert delta["endpoint_count"] == 3
    added_ids = {d["bom_id"] for d in delta["added_devices"]}
    assert added_ids == {"bom:motion_conn", "bom:motion_harness", "bom:unknown_choke"}
    assert delta["wire_length_delta_m"] == pytest.approx(6.5)

    # Additive graph.json v09_views export includes BOM & OTA for Web Explorer 2.6.0
    payload = build_graph_json_payload(g_head)
    assert payload["v09_views"]["bom"]["known_subtotal_by_currency"]["USD"] == pytest.approx(33.25)


# --------------------------------------------------------------------------------------
# ALT03: Constraint-separated multi-objective Pareto optimizer
# --------------------------------------------------------------------------------------


def _optimizer_fixture(root: Path) -> Path:
    """Small exhaustively enumerable fixture (2 components x 3 ECUs = 9 combinations)."""
    _write(
        root,
        "arction.yaml",
        """
project_name: ParetoSmall
schema_version: '1.6'
release_policy:
  maturity_stage: concept
""",
    )
    _write(
        root,
        "requirements/reqs.yaml",
        """
requirements:
  - id: REQ-OPT-1
    title: Brake Chain Requirement
    asil: ASIL_B
""",
    )
    _write(
        root,
        "interfaces/if.yaml",
        """
signals:
  - id: sig:cmd
    datatype: uint16
    bit_length: 16
frames:
  - id: frm:cmd
    bus_type: CAN_FD
    can_id: 0x101
    dlc: 8
    send_type: cyclic
    cycle_time_ms: 10
    signals:
      - signal_ref: sig:cmd
        start_bit: 0
""",
    )
    _write(
        root,
        "functional/fn.yaml",
        """
functions:
  - id: fn:brake
    name: Brake Ctrl
    asil: ASIL_B
    req_refs: [REQ-OPT-1]
    component_refs: [comp:sensor, comp:ctrl]
logical_components:
  - id: comp:sensor
    name: Sensor SWC
    asil: QM
    wcet_ms: 1.0
    period_ms: 10.0
    req_refs: [REQ-OPT-1]
    outputs:
      - name: cmd
        interface_ref: sig:cmd
  - id: comp:ctrl
    name: Controller SWC
    asil: ASIL_B
    wcet_ms: 2.0
    period_ms: 10.0
    req_refs: [REQ-OPT-1]
    inputs:
      - name: cmd
        interface_ref: sig:cmd
functional_chains:
  - id: fc:brake
    name: Brake Chain
    asil: ASIL_B
    e2e_latency_budget_ms: 50.0
    req_refs: [REQ-OPT-1]
    steps:
      - from: comp:sensor.out.cmd
        to: comp:ctrl.in.cmd
        interface: sig:cmd
""",
    )
    _write(
        root,
        "topology/hw.yaml",
        """
bom_catalog:
  - id: bom:ecu_cheap_qm
    part_number: MCU-QM
    category: ecu
    unit_cost: 10.0
    weight_g: 100.0
    estimate_source: catalog
  - id: bom:ecu_mid_asilb
    part_number: MCU-B
    category: ecu
    unit_cost: 25.0
    weight_g: 180.0
    estimate_source: catalog
  - id: bom:ecu_high_asild
    part_number: SOC-D
    category: ecu
    unit_cost: 60.0
    weight_g: 250.0
    estimate_source: catalog
ecus:
  - id: ecu:cheap_qm
    name: Cheap QM ECU
    ecu_type: DOMAIN
    asil_capability: QM
    os_platform: AUTOSAR_CP
    bom_refs: [bom:ecu_cheap_qm]
    wire_length_m: 1.0
  - id: ecu:mid_b
    name: Mid ASIL-B ECU
    ecu_type: DOMAIN
    asil_capability: ASIL_B
    os_platform: AUTOSAR_CP
    bom_refs: [bom:ecu_mid_asilb]
    wire_length_m: 2.0
  - id: ecu:high_d
    name: High ASIL-D ECU
    ecu_type: CENTRAL_COMPUTE
    asil_capability: ASIL_D
    os_platform: AUTOSAR_AP
    bom_refs: [bom:ecu_high_asild]
    wire_length_m: 3.0
networks:
  - id: bus:can1
    name: CAN1
    bus_type: CAN_FD
    bitrate_bps: 500000
    data_bitrate_bps: 2000000
    nodes: [ecu:cheap_qm, ecu:mid_b, ecu:high_d]
""",
    )
    _write(
        root,
        "deployment/deploy.yaml",
        """
software_allocations:
  - id: alloc:sensor
    name: Sensor Alloc
    component_ref: comp:sensor
    ecu_ref: ecu:cheap_qm
    partition: qm_app
  - id: alloc:ctrl
    name: Ctrl Alloc
    component_ref: comp:ctrl
    ecu_ref: ecu:high_d
    partition: asil_b_app
""",
    )
    return root


def test_alt03_exact_pareto_infeasible_conflict_and_validate_gated_adoption(
    tmp_path: Path,
) -> None:
    """ALT03-AC1..AC3: Exact Pareto matches enumeration, conflicts on infeasible, Validate gate."""
    root = _optimizer_fixture(tmp_path / "opt_proj")
    before = read_sources(root)

    # ALT03-AC1: Small fixture (3x3 = 9 states) -> exact search matches exhaustive enumeration!
    objectives = ["min_known_cost", "min_weight_g"]
    report = optimize_architecture(
        root,
        constraints=OptimizationConstraints(enforce_asil=True),
        objectives=objectives,  # type: ignore[arg-type]
    )
    assert report.feasible is True
    assert report.search_mode == "exact"
    assert report.search_space_size == 9
    assert report.evaluated_count == 9
    # Every returned candidate passed same-version Validate (ALT03-AC3)
    assert report.pareto_frontier
    assert all(c.validation_passed for c in report.pareto_frontier)

    # Exhaustive reference check: comp:ctrl (ASIL_B) cannot be on ecu:cheap_qm (QM).
    # Consolidating both onto ecu:mid_b gives cost=25.0, weight=180.0 (dominates all feasible)
    feasible_pairs: list[tuple[str, str, float, float]] = []
    ecus = [
        ("ecu:cheap_qm", 0, 10.0, 100.0),
        ("ecu:mid_b", 2, 25.0, 180.0),
        ("ecu:high_d", 4, 60.0, 250.0),
    ]
    for e_s, e_c in itertools.product(ecus, ecus):
        if e_c[1] < 2:  # ASIL_B hard constraint
            continue
        active = {e_s[0]: (e_s[2], e_s[3]), e_c[0]: (e_c[2], e_c[3])}
        cost = sum(v[0] for v in active.values())
        weight = sum(v[1] for v in active.values())
        feasible_pairs.append((e_s[0], e_c[0], cost, weight))
    min_cost = min(p[2] for p in feasible_pairs)
    expected_optimal = {(p[0], p[1]) for p in feasible_pairs if p[2] == min_cost}
    actual_optimal = {
        (c.assignments["comp:sensor"], c.assignments["comp:ctrl"]) for c in report.pareto_frontier
    }
    assert actual_optimal == expected_optimal
    assert actual_optimal == {("ecu:mid_b", "ecu:mid_b")}
    assert pareto_filter(report.pareto_frontier, report.objectives) == report.pareto_frontier

    # ALT03-AC2: Infeasible constraints (max_known_cost=5.0) list conflicts & never mutate model
    infeas = optimize_architecture(
        root,
        constraints=OptimizationConstraints(enforce_asil=True, max_known_cost=5.0),
        objectives=objectives,  # type: ignore[arg-type]
    )
    assert infeas.feasible is False
    assert infeas.pareto_frontier == []
    conflict_names = {c["constraint"] for c in infeas.conflicting_constraints}
    assert "max_known_cost" in conflict_names
    assert read_sources(root) == before  # zero mutation!

    # ALT03-AC3: Adopting a Pareto candidate creates an isolated alternative with provenance
    adopted = adopt_optimization_candidate(root, report, report.pareto_frontier[0].candidate_id)
    alt_id = adopted["alternative"]["alt_id"]
    prov_file = root / ".arction" / "alternatives" / alt_id / "optimization_provenance.json"
    assert prov_file.is_file()
    prov_data = json.loads(prov_file.read_text(encoding="utf-8"))
    assert prov_data["validation_passed"] is True
    assert prov_data["objectives"] == objectives
    assert prov_data["constraints"]["enforce_asil"] is True
    assert prov_data["rationale"]
    # Main project sources remain completely untouched after adopting into alternative!
    assert read_sources(root) == before

    # CLI `arction optimize` smoke test
    cli_res = runner.invoke(
        app,
        ["optimize", str(root), "--objective", "min_known_cost", "--objective", "min_weight_g"],
    )
    assert cli_res.exit_code == 0, cli_res.output
    cli_json = json.loads(cli_res.output)
    assert cli_json["feasible"] is True


# --------------------------------------------------------------------------------------
# SEC02: Offline OTA orchestration, interlocks, cycle detection, power-loss rollback
# --------------------------------------------------------------------------------------


def _ota_project(
    root: Path,
    *,
    cyclic: bool = False,
    missing_interlocks: bool = False,
    missing_recovery: bool = False,
) -> Path:
    _write(root, "arction.yaml", "project_name: OtaDemo\nschema_version: '1.6'\n")
    _write(
        root,
        "functional/sm.yaml",
        """
state_machines:
  - id: sm:ota
    name: OTA Lifecycle
    kind: SYSTEM_POWER
    initial_state: idle
    states:
      - name: idle
      - name: downloading
      - name: consent_pending
      - name: ready_to_flash
      - name: flashing
      - name: verifying
      - name: rollback
      - name: recovered
      - name: aborted
    transitions:
      - from: idle
        to: downloading
      - from: downloading
        to: consent_pending
      - from: consent_pending
        to: ready_to_flash
      - from: ready_to_flash
        to: flashing
      - from: flashing
        to: verifying
      - from: flashing
        to: rollback
""",
    )
    _write(
        root,
        "interfaces/if.yaml",
        """
signals:
  - id: sig:s1
    datatype: uint8
    bit_length: 8
dids:
  - id: diag:ver
    did: 0xF189
    name: Ver
    data_length_bytes: 4
    signal_refs: [sig:s1]
diagnostic_services:
  - id: uds:rdbi
    sid: 0x22
    name: RDBI
    did_refs: [diag:ver]
""",
    )
    _write(
        root,
        "topology/hw.yaml",
        """
ecus:
  - id: ecu:gw
    name: Gateway
    ecu_type: CENTRAL_COMPUTE
    asil_capability: ASIL_D
    os_platform: AUTOSAR_AP
  - id: ecu:tbox
    name: TBox
    ecu_type: DOMAIN
    asil_capability: QM
    os_platform: LINUX
  - id: ecu:bms
    name: BMS
    ecu_type: DOMAIN
    asil_capability: ASIL_D
    os_platform: AUTOSAR_CP
  - id: ecu:inv
    name: Inverter
    ecu_type: DOMAIN
    asil_capability: ASIL_D
    os_platform: AUTOSAR_CP
networks:
  - id: bus:diag
    name: DiagCAN
    bus_type: CAN_FD
    bitrate_bps: 500000
    data_bitrate_bps: 2000000
    nodes: [ecu:gw, ecu:tbox, ecu:bms, ecu:inv]
""",
    )
    _write(
        root,
        "deployment/deploy.yaml",
        """
diagnostic_paths:
  - id: dpath:obd_bms
    name: OBD BMS
    requester_ecu_ref: ecu:gw
    target_ecu_ref: ecu:bms
    request_bus_refs: [bus:diag]
    response_bus_refs: [bus:diag]
    tx_address: '0x7E0'
    rx_address: '0x7E8'
    service_refs: [uds:rdbi]
""",
    )
    gw_deps = "[ecu:inv]" if cyclic else "[]"
    bms_rec = "" if missing_recovery else "        power_loss_recovery_state: rollback\n"
    park_flag = "false" if missing_interlocks else "true"
    diag_flag = "false" if missing_interlocks else "true"
    _write(
        root,
        "security/ota.yaml",
        f"""
security_controls:
  - id: sctrl:ota_sig
    name: OTA Ed25519 Signature
    control_type: authentication
    protected_refs: [ecu:gw, ecu:bms, ecu:inv]
    status: verified
ota_campaigns:
  - id: ota:r2
    name: R2 Campaign
    master_ecu_ref: ecu:gw
    downloader_ecu_ref: ecu:tbox
    state_machine_ref: sm:ota
    diagnostic_interlock_path_refs: [dpath:obd_bms]
    packages:
      - target_ecu_ref: ecu:gw
        target_version: 2.0.0
        depends_on_ecu_refs: {gw_deps}
        rollback_supported: true
        power_loss_recovery_state: rollback
        signature_control_ref: sctrl:ota_sig
      - target_ecu_ref: ecu:bms
        target_version: 1.5.0
        depends_on_ecu_refs: [ecu:gw]
        rollback_supported: true
{bms_rec}        signature_control_ref: sctrl:ota_sig
      - target_ecu_ref: ecu:inv
        target_version: 1.2.0
        depends_on_ecu_refs: [ecu:bms]
        rollback_supported: true
        power_loss_recovery_state: recovered
        signature_control_ref: sctrl:ota_sig
    transition_conditions:
      - from_state: ready_to_flash
        to_state: flashing
        requires_park_confirmed: {park_flag}
        requires_driver_consent: true
        blocks_if_diag_active: {diag_flag}
""",
    )
    return root


def test_sec02_ota_interlocks_cycle_detection_power_loss_and_drc_sec_002(tmp_path: Path) -> None:
    """SEC02-AC1..AC4: Interlocks, exact cycle path, power-loss trace, strictly offline."""
    # 1. Valid campaign
    ok_root = _ota_project(tmp_path / "ota_ok")
    g_ok, d_ok = build_graph(load_project(ok_root))
    assert d_ok == []
    drc_findings = create_default_engine(g_ok.config, plugins=False).run(g_ok)
    sec002_ok = [f for f in drc_findings if f.rule_id == "DRC-SEC-002"]
    assert sec002_ok == []

    ota_rep = analyze_ota(g_ok)
    assert ota_rep.offline_only is True
    camp = ota_rep.campaigns[0]
    assert camp.flashing_order == ["ecu:gw", "ecu:bms", "ecu:inv"]
    assert camp.dependency_cycles == []
    assert all(row["passed"] for row in camp.interlock_matrix)

    # SEC02-AC1: Missing park_confirmed, driver_consent, or active diagnostics MUST block flashing
    sim_no_park = simulate_ota_campaign(
        g_ok, "ota:r2", park_confirmed=False, driver_consent=True, diag_active=False
    )
    assert sim_no_park["allowed_to_flash"] is False
    assert sim_no_park["final_state"] == "aborted"
    assert sim_no_park["offline_only"] is True

    sim_no_consent = simulate_ota_campaign(
        g_ok, "ota:r2", park_confirmed=True, driver_consent=False, diag_active=False
    )
    assert sim_no_consent["allowed_to_flash"] is False

    sim_diag_busy = simulate_ota_campaign(
        g_ok, "ota:r2", park_confirmed=True, driver_consent=True, diag_active=True
    )
    assert sim_diag_busy["allowed_to_flash"] is False

    # SEC02-AC3: Simulated power loss during flashing traces deterministic recovery/rollback state
    sim_pwr_loss = simulate_ota_campaign(
        g_ok,
        "ota:r2",
        park_confirmed=True,
        driver_consent=True,
        diag_active=False,
        inject_power_loss_ecu="ecu:bms",
    )
    assert sim_pwr_loss["allowed_to_flash"] is True
    assert sim_pwr_loss["recovery_state"] == "rollback"
    assert sim_pwr_loss["final_state"] == "rollback"
    assert "power_loss_during:ecu:bms" in sim_pwr_loss["state_trace"]
    assert "ecu_reboot" in sim_pwr_loss["state_trace"]

    # 2. SEC02-AC2: Circular dependency emits exact cycle path via DRC-SEC-002
    cyc_root = _ota_project(tmp_path / "ota_cyc", cyclic=True)
    g_cyc, _ = build_graph(load_project(cyc_root))
    cyc_rep = analyze_ota(g_cyc)
    assert cyc_rep.campaigns[0].dependency_cycles
    cycle = cyc_rep.campaigns[0].dependency_cycles[0]
    assert cycle[0] == cycle[-1]
    assert set(cycle) == {"ecu:gw", "ecu:bms", "ecu:inv"}
    cyc_findings = [
        f for f in create_default_engine(g_cyc.config, plugins=False).run(g_cyc)
        if f.rule_id == "DRC-SEC-002"
    ]
    assert any("->" in f.message and "circular" in f.message.lower() for f in cyc_findings)

    # 3. Missing interlocks & missing power_loss_recovery_state flagged by DRC-SEC-002
    bad_root = _ota_project(tmp_path / "ota_bad", missing_interlocks=True, missing_recovery=True)
    g_bad, _ = build_graph(load_project(bad_root))
    bad_findings = [
        f for f in create_default_engine(g_bad.config, plugins=False).run(g_bad)
        if f.rule_id == "DRC-SEC-002"
    ]
    assert any("parking confirmation" in f.message for f in bad_findings)
    assert any("diagnostic busy interlock" in f.message for f in bad_findings)
    assert any("power_loss_recovery_state" in f.message for f in bad_findings)

    # Studio RPC `ota.report`, `ota.simulate`, `bom.report` smoke check
    session = ProjectSession(ok_root)
    try:
        rpc_ota = session.call("ota.report", {"version": session.version})
        assert rpc_ota["offline_only"] is True
        assert rpc_ota["campaign_count"] == 1
        rpc_sim = session.call(
            "ota.simulate",
            {
                "version": session.version,
                "campaign_id": "ota:r2",
                "park_confirmed": False,
            },
        )
        assert rpc_sim["allowed_to_flash"] is False
    finally:
        session.close()
