"""Stage 2 tests: DRC-BEH-001/002, DRC-TIM-001, power-mode DRC-HW-002, and behavior diagrams."""

from __future__ import annotations

import shutil
from pathlib import Path

from arction.core.graph import build_graph
from arction.core.loader import load_project
from arction.core.slicer import slice_project_variant
from arction.drc import (
    SequenceConsistencyRule,
    Severity,
    StateMachineWellFormednessRule,
    TimingConstraintRule,
    WakeupPathConsistencyRule,
)
from arction.exporters.diagram import export_d2, export_mermaid


def _clone(tmp_path: Path, example_poc_dir: Path) -> Path:
    dst = tmp_path / "poc"
    shutil.copytree(example_poc_dir, dst)
    beh = dst / "functional" / "behavior"
    if beh.exists():
        shutil.rmtree(beh)
    return dst


def test_drc_beh_001_unreachable_deadend_and_nondeterminism(
    tmp_path: Path, example_poc_dir: Path
) -> None:
    repo = _clone(tmp_path, example_poc_dir)
    beh = repo / "functional" / "behavior"
    beh.mkdir(parents=True)
    (beh / "sm.yaml").write_text(
        """state_machines:
  - id: sm:vehicle.power_mode
    name: PowerMode
    kind: SYSTEM_POWER
    initial_state: sleep
    states:
      - name: sleep
        power_class: SLEEP
      - name: standby
        power_class: STANDBY
      - name: drive
        power_class: ACTIVE
      - name: ghost
        power_class: ACTIVE
    transitions:
      - from: sleep
        to: standby
      - from: sleep
        to: drive
""",
        encoding="utf-8",
    )
    loaded = load_project(repo)
    graph, diags = build_graph(slice_project_variant(loaded, "flagship_ev"))
    assert diags == []
    findings = StateMachineWellFormednessRule().check(graph)
    assert any(
        f.severity == Severity.ERROR and "ghost" in f.message and "unreachable" in f.message
        for f in findings
    )
    assert any(
        f.severity == Severity.WARNING and "dead-end" in f.message for f in findings
    )
    assert any(
        f.severity == Severity.WARNING and "non-deterministic" in f.message for f in findings
    )


def test_drc_beh_002_sequence_consistency(tmp_path: Path, example_poc_dir: Path) -> None:
    repo = _clone(tmp_path, example_poc_dir)
    beh = repo / "functional" / "behavior"
    beh.mkdir(parents=True)
    # Sequence omits steps from fc:lighting.auto_headlight
    (beh / "seq.yaml").write_text(
        """sequences:
  - id: seq:lighting.partial
    name: PartialSeq
    chain_ref: fc:lighting.auto_headlight
    messages:
      - from: comp:sensor.ambient_light.out.lux_value
        to: comp:logic.lighting_ctrl.in.ambient_lux
        interface: sig:body.ambient_light_lux
""",
        encoding="utf-8",
    )
    loaded = load_project(repo)
    graph, diags = build_graph(slice_project_variant(loaded, "base_ev"))
    assert diags == []
    findings = SequenceConsistencyRule().check(graph)
    assert any(f.rule_id == "DRC-BEH-002" and "omits step" in f.message for f in findings)


def test_drc_tim_001_e2e_jitter_and_mode_transition(
    tmp_path: Path, example_poc_dir: Path
) -> None:
    repo = _clone(tmp_path, example_poc_dir)
    beh = repo / "functional" / "behavior"
    beh.mkdir(parents=True)
    (beh / "timing.yaml").write_text(
        """state_machines:
  - id: sm:vehicle.power_mode
    name: PowerMode
    kind: SYSTEM_POWER
    initial_state: sleep
    states:
      - name: sleep
        power_class: SLEEP
      - name: standby
        power_class: STANDBY
    transitions:
      - from: sleep
        to: standby
        max_duration_ms: 250
      - from: standby
        to: sleep

timing_constraints:
  - id: tc:tight_e2e
    name: TightE2E
    kind: E2E_LATENCY
    chain_ref: fc:lighting.auto_headlight
    max_ms: 50
    max_jitter_ms: 10
  - id: tc:tight_wake
    name: TightWake
    kind: MODE_TRANSITION
    transition_from: sm:vehicle.power_mode::sleep
    transition_to: sm:vehicle.power_mode::standby
    max_ms: 100
""",
        encoding="utf-8",
    )
    loaded = load_project(repo)
    graph, diags = build_graph(slice_project_variant(loaded, "flagship_ev"))
    assert diags == []
    findings = TimingConstraintRule().check(graph)
    assert any(f.entity_id == "tc:tight_e2e" and f.severity == Severity.ERROR for f in findings)
    assert any(
        f.entity_id == "tc:tight_e2e" and f.severity == Severity.WARNING and "jitter" in f.message
        for f in findings
    )
    assert any(f.entity_id == "tc:tight_wake" and f.severity == Severity.ERROR for f in findings)


def test_drc_hw_002_triggered_by_system_power_state_machine(
    tmp_path: Path, example_poc_dir: Path
) -> None:
    repo = _clone(tmp_path, example_poc_dir)
    beh = repo / "functional" / "behavior"
    beh.mkdir(parents=True)
    # Mark auto_headlight (uses non-wake-capable sensor/headlight) active in STANDBY via SM!
    (beh / "power_modes.yaml").write_text(
        """state_machines:
  - id: sm:vehicle.power_mode
    name: PowerMode
    kind: SYSTEM_POWER
    initial_state: sleep
    states:
      - name: sleep
        power_class: SLEEP
      - name: standby
        power_class: STANDBY
        active_chains: [fc:lighting.auto_headlight]
    transitions:
      - from: sleep
        to: standby
      - from: standby
        to: sleep
""",
        encoding="utf-8",
    )
    loaded = load_project(repo)
    graph, diags = build_graph(slice_project_variant(loaded, "flagship_ev"))
    assert diags == []
    findings = WakeupPathConsistencyRule().check(graph)
    assert any(
        f.entity_id == "fc:lighting.auto_headlight"
        and "sm:vehicle.power_mode::standby" in f.message
        for f in findings
    )


def test_behavior_diagram_exporters(tmp_path: Path, example_poc_dir: Path) -> None:
    repo = _clone(tmp_path, example_poc_dir)
    beh = repo / "functional" / "behavior"
    beh.mkdir(parents=True)
    (beh / "beh.yaml").write_text(
        """state_machines:
  - id: sm:vehicle.power_mode
    name: PowerMode
    kind: SYSTEM_POWER
    initial_state: sleep
    states:
      - name: sleep
        power_class: SLEEP
      - name: drive
        power_class: ACTIVE
        active_chains: [fc:lighting.auto_headlight]
    transitions:
      - from: sleep
        to: drive
        guard: "ign == ON"
      - from: drive
        to: sleep

sequences:
  - id: seq:lighting.flow
    name: LightingFlow
    messages:
      - from: comp:sensor.ambient_light.out.lux_value
        to: comp:logic.lighting_ctrl.in.ambient_lux
        interface: sig:body.ambient_light_lux
""",
        encoding="utf-8",
    )
    loaded = load_project(repo)
    graph, diags = build_graph(slice_project_variant(loaded, "flagship_ev"))
    assert diags == []
    mmd_files = export_mermaid(graph, tmp_path / "mmd", views=("behavior",))
    assert any("stateDiagram-v2" in p.read_text(encoding="utf-8") for p in mmd_files)
    assert any("sequenceDiagram" in p.read_text(encoding="utf-8") for p in mmd_files)

    d2_files = export_d2(graph, tmp_path / "d2", views=("behavior",))
    d2_text = d2_files[0].read_text(encoding="utf-8")
    assert "shape: sequence_diagram" in d2_text
    assert "PowerMode" in d2_text
