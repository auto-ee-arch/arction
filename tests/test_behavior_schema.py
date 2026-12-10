"""Stage 1 tests: Phase 3 schemas (behavior, harness, safety, redundancy), loader, graph, slicer."""

from __future__ import annotations

import shutil
from pathlib import Path

import pytest
from pydantic import ValidationError

from arction.core.diff import diff_architectures
from arction.core.graph import build_graph
from arction.core.loader import export_json_schemas, load_project
from arction.core.slicer import slice_ecu_graph, slice_project_variant
from arction.schema.behavior import State, StateMachine, TimingConstraint
from arction.schema.common import parse_state_ref
from arction.schema.functional import LogicalComponent
from arction.schema.harness import (
    EcuPinEndpoint,
    FuseEndpoint,
    Harness,
    InlineConnector,
    InlineEndpoint,
    Splice,
    SpliceEndpoint,
    Wire,
)
from arction.schema.safety import FmeaRating
from arction.schema.topology import ECU, PowerInput


def _copy_poc(tmp_path: Path, poc_path: Path) -> Path:
    dst = tmp_path / "arch"
    shutil.copytree(poc_path, dst)
    for sub in ("functional/behavior", "safety", "topology/harness"):
        p = dst / sub
        if p.exists():
            shutil.rmtree(p)
    return dst


def test_parse_state_ref() -> None:
    assert parse_state_ref("sm:vehicle.power_mode::drive") == ("sm:vehicle.power_mode", "drive")
    with pytest.raises(ValueError, match="Invalid StateRef"):
        parse_state_ref("sm:vehicle.power_mode")


def test_component_wcet_bcet_validation() -> None:
    comp = LogicalComponent(id="comp:a.b", name="Comp", period_ms=10.0, wcet_ms=3.0, bcet_ms=1.0)
    assert comp.wcet_ms == 3.0
    assert comp.bcet_ms == 1.0

    with pytest.raises(ValidationError, match="cannot exceed period_ms"):
        LogicalComponent(id="comp:a.b", name="Comp", period_ms=10.0, wcet_ms=12.0)

    with pytest.raises(ValidationError, match="bcet_ms without wcet_ms"):
        LogicalComponent(id="comp:a.b", name="Comp", period_ms=10.0, bcet_ms=1.0)

    with pytest.raises(ValidationError, match="cannot exceed wcet_ms"):
        LogicalComponent(id="comp:a.b", name="Comp", period_ms=10.0, wcet_ms=2.0, bcet_ms=3.0)


def test_state_machine_and_timing_constraint_validators() -> None:
    with pytest.raises(ValidationError, match="must specify 'owner_ref'"):
        StateMachine(
            id="sm:comp.ctrl",
            name="CtrlSM",
            kind="COMPONENT",
            initial_state="idle",
            states=[State(name="idle")],
        )

    with pytest.raises(ValidationError, match="cannot specify 'owner_ref'"):
        StateMachine(
            id="sm:sys.pwr",
            name="PwrSM",
            kind="SYSTEM_POWER",
            owner_ref="comp:logic.lighting_ctrl",
            initial_state="sleep",
            states=[State(name="sleep", power_class="SLEEP")],
        )

    with pytest.raises(ValidationError, match="duplicate state name"):
        StateMachine(
            id="sm:sys.pwr",
            name="PwrSM",
            kind="SYSTEM_POWER",
            initial_state="sleep",
            states=[State(name="sleep"), State(name="sleep")],
        )

    with pytest.raises(ValidationError, match="must specify 'chain_ref'"):
        TimingConstraint(id="tc:bad", name="Bad", kind="E2E_LATENCY", max_ms=50.0)

    with pytest.raises(ValidationError, match="transition_from"):
        TimingConstraint(id="tc:bad_mode", name="BadMode", kind="MODE_TRANSITION", max_ms=100.0)


def test_ecu_power_in_redundant_validation() -> None:
    with pytest.raises(ValidationError, match="without 'power_in'"):
        ECU(
            id="ecu:test",
            name="Test",
            ecu_type="CENTRAL_COMPUTE",
            asil_capability="ASIL_D",
            os_platform="AUTOSAR_AP",
            power_in_redundant=PowerInput(source_ref="pwr:backup.f1", max_current_a=10.0),
        )

    with pytest.raises(ValidationError, match=r"must differ from power_in\.source_ref"):
        ECU(
            id="ecu:test",
            name="Test",
            ecu_type="CENTRAL_COMPUTE",
            asil_capability="ASIL_D",
            os_platform="AUTOSAR_AP",
            power_in=PowerInput(source_ref="pwr:main.f1", max_current_a=10.0),
            power_in_redundant=PowerInput(source_ref="pwr:main.f1", max_current_a=10.0),
        )

    with pytest.raises(ValidationError, match="both 'connector_id' and 'pin'"):
        PowerInput(source_ref="pwr:main.f1", max_current_a=10.0, connector_id="conn:c1")


def test_harness_and_fmea_rating_models() -> None:
    w = Wire(
        id="wire:eth.pair_1",
        from_end=EcuPinEndpoint(ecu_ref="ecu:a", connector_id="conn:a1", pin="1"),
        to_end=InlineEndpoint(inline_ref="inl:bulkhead", cavity="C1"),
        cross_section_mm2=0.35,
    )
    h = Harness(
        id="hrn:front",
        name="FrontHarness",
        splices=[Splice(id="splice:can_h", name="CAN_H_Splice")],
        inline_connectors=[InlineConnector(id="inl:bulkhead", name="Bulkhead", cavities=["C1"])],
        wires=[w],
    )
    assert h.wires[0].from_end.kind == "ecu_pin"
    assert SpliceEndpoint(splice_ref="splice:can_h").kind == "splice"
    assert FuseEndpoint(fuse_ref="pwr:pdc.f1").kind == "fuse"

    rating = FmeaRating(
        failure_mode_id="fm:pwr.pdc_main.efuse_04::open",
        severity=8,
        occurrence=3,
        detection=2,
    )
    assert rating.rpn == 48


def test_loader_graph_slicer_and_diff_phase3(tmp_path: Path, example_poc_dir: Path) -> None:
    repo = _copy_poc(tmp_path, example_poc_dir)
    # Upgrade schema_version to 1.1 and add behavior + safety + harness files
    cfg_path = repo / "arction.yaml"
    cfg_text = cfg_path.read_text(encoding="utf-8")
    cfg_path.write_text(
        cfg_text.replace('schema_version: "1.0"', 'schema_version: "1.1"'),
        encoding="utf-8",
    )

    beh_dir = repo / "functional" / "behavior"
    beh_dir.mkdir(parents=True)
    (beh_dir / "power_modes.yaml").write_text(
        """state_machines:
  - id: sm:vehicle.power_mode
    name: VehiclePowerMode
    kind: SYSTEM_POWER
    req_refs: [REQ-EXT-LIGHT-025]
    initial_state: sleep
    states:
      - name: sleep
        power_class: SLEEP
      - name: standby
        power_class: STANDBY
        active_chains: [fc:lighting.rear_tail_light]
      - name: drive
        power_class: ACTIVE
        active_chains: [fc:lighting.auto_headlight, fc:lighting.rear_tail_light]
    transitions:
      - from: sleep
        to: standby
        max_duration_ms: 150
      - from: standby
        to: drive
        guard: "ignition == ON"
      - from: drive
        to: standby
        guard: "ignition == OFF"
      - from: standby
        to: sleep
        guard: "timeout"

sequences:
  - id: seq:lighting.auto_headlight_flow
    name: AutoHeadlightSequence
    chain_ref: fc:lighting.auto_headlight
    in_state: sm:vehicle.power_mode::drive
    req_refs: [REQ-EXT-LIGHT-012]
    messages:
      - from: comp:sensor.ambient_light.out.lux_value
        to: comp:logic.lighting_ctrl.in.ambient_lux
        interface: sig:body.ambient_light_lux
        kind: async
      - from: comp:logic.lighting_ctrl.out.beam_cmd
        to: comp:gateway.front_light_bridge.in.beam_cmd
        interface: svc:lighting.set_beam_state
        kind: sync_call
      - from: comp:gateway.front_light_bridge.out.can_matrix_mask
        to: comp:actuator.headlight_driver.in.can_matrix_mask
        interface: sig:body.matrix_zone_mask
        variants: "headlight_type == 'MATRIX_LED' && has_matrix_led"

timing_constraints:
  - id: tc:lighting.auto_headlight_e2e
    name: AutoHeadlightE2ELatency
    kind: E2E_LATENCY
    chain_ref: fc:lighting.auto_headlight
    max_ms: 100
    max_jitter_ms: 80
  - id: tc:power.sleep_to_standby
    name: SleepToStandbyWakeTime
    kind: MODE_TRANSITION
    transition_from: sm:vehicle.power_mode::sleep
    transition_to: sm:vehicle.power_mode::standby
    max_ms: 200
""",
        encoding="utf-8",
    )

    safety_dir = repo / "safety"
    safety_dir.mkdir()
    (safety_dir / "fmea_ratings.yaml").write_text(
        """fmea_ratings:
  - failure_mode_id: fm:pwr.pdc_main.efuse_04::open
    severity: 8
    occurrence: 2
    detection: 3
    recommended_action: "Add redundant power feed for front zone"
    status: open
""",
        encoding="utf-8",
    )

    hrn_dir = repo / "topology" / "harness"
    hrn_dir.mkdir()
    (hrn_dir / "backbone.yaml").write_text(
        """harnesses:
  - id: hrn:eth_backbone
    name: EthBackboneHarness
    wires:
      - id: wire:eth.cc_to_zf
        from:
          kind: ecu_pin
          ecu_ref: ecu:central_compute
          connector_id: conn:cc_eth
          pin: "E1"
        to:
          kind: ecu_pin
          ecu_ref: ecu:zonal_front
          connector_id: conn:zf_a
          pin: "A20"
        bus_ref: bus:eth_backbone
        cross_section_mm2: 0.35
        color: "YE/GN"
        length_mm: 2400
""",
        encoding="utf-8",
    )

    loaded = load_project(repo)
    assert loaded.errors == []
    graph, diags = build_graph(loaded)
    assert diags == []
    assert "sm:vehicle.power_mode" in graph.state_machines
    assert "seq:lighting.auto_headlight_flow" in graph.sequences
    assert "tc:power.sleep_to_standby" in graph.timing_constraints
    assert "wire:eth.cc_to_zf" in graph.wires
    assert "fm:pwr.pdc_main.efuse_04::open" in graph.fmea_ratings
    standby = graph.standby_active_chains()
    assert "sm:vehicle.power_mode::standby" in standby["fc:lighting.rear_tail_light"]

    # Variant slicing strips matrix_zone_mask message in base_ev
    base_sliced = slice_project_variant(loaded, "base_ev")
    base_graph, base_diags = build_graph(base_sliced)
    assert base_diags == []
    assert len(base_graph.sequences["seq:lighting.auto_headlight_flow"].messages) == 2

    flagship_sliced = slice_project_variant(loaded, "flagship_ev")
    flagship_graph, flagship_diags = build_graph(flagship_sliced)
    assert flagship_diags == []
    assert len(flagship_graph.sequences["seq:lighting.auto_headlight_flow"].messages) == 3

    # ECU slice preserves valid graph
    ecu_sliced = slice_ecu_graph(flagship_graph, "ecu:zonal_front")
    assert "ecu:zonal_front" in ecu_sliced.ecus

    # Diff detects tightened timing constraint and removed state
    repo_head = tmp_path / "arch_head"
    shutil.copytree(repo, repo_head)
    pm_head = repo_head / "functional" / "behavior" / "power_modes.yaml"
    pm_head.write_text(
        pm_head.read_text(encoding="utf-8").replace("max_ms: 100", "max_ms: 60"),
        encoding="utf-8",
    )
    report = diff_architectures(str(repo), str(repo_head), variant="flagship_ev")
    assert report.has_breaking_changes
    assert any(bc.kind == "TIMING_CONSTRAINT_TIGHTENED" for bc in report.breaking_changes)


def test_cross_layer_rejection_and_schema_export(tmp_path: Path, example_poc_dir: Path) -> None:
    repo = _copy_poc(tmp_path, example_poc_dir)
    (repo / "topology" / "bad_behavior.yaml").write_text(
        "state_machines: []\n", encoding="utf-8"
    )
    loaded = load_project(repo)
    assert any(e.code == "LOAD-LAYER" and "functional/" in e.message for e in loaded.errors)

    schema_out = tmp_path / "schemas"
    written = export_json_schemas(schema_out)
    names = {p.name for p in written}
    assert "safety.schema.json" in names
    assert "functional.schema.json" in names
    assert "topology.schema.json" in names
