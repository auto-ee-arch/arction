"""Comprehensive positive and negative tests for all 11 Phase 1 DRC rules + plugins."""

from __future__ import annotations

from collections.abc import Callable
from pathlib import Path

import pytest

from arction.core.graph import build_graph
from arction.core.loader import load_project
from arction.core.slicer import slice_project_variant
from arction.drc import (
    Severity,
    create_default_engine,
)


def test_expanded_poc_passes_all_11_drc_rules_across_all_variants(example_poc_dir: Path) -> None:
    loaded = load_project(example_poc_dir)
    for vid in ("base_ev", "flagship_ev"):
        graph, diags = build_graph(slice_project_variant(loaded, vid))
        assert diags == [], f"Unexpected graph errors for {vid}: {diags}"
        engine = create_default_engine(graph.config)
        assert len(engine.rules) == 11
        findings = engine.run(graph)
        formatted = [f.format() for f in findings]
        assert findings == [], f"Unexpected DRC findings for {vid}: {formatted}"


def test_drc_net_002_bus_load_error(clone_poc: Callable[[], Path]) -> None:
    poc = clone_poc()
    # Set rear_can bitrate very low so 20ms frame exceeds 70% bus load
    net_file = poc / "topology" / "networks" / "front_can.yaml"
    text = net_file.read_text(encoding="utf-8").replace(
        "bus_type: CAN\n    bitrate_kbps: 500",
        "bus_type: CAN\n    bitrate_kbps: 5",
    )
    net_file.write_text(text, encoding="utf-8")

    graph, diags = build_graph(load_project(poc))
    assert diags == []
    findings = create_default_engine(graph.config).run(graph)
    assert any(
        f.rule_id == "DRC-NET-002" and f.severity == Severity.ERROR and "bus:rear_can" in f.message
        for f in findings
    )


def test_drc_net_003_orphan_and_unrouted_signal(clone_poc: Callable[[], Path]) -> None:
    poc = clone_poc()
    # Remove signal routing for ambient_light_lux so cross-ECU path breaks
    route_file = poc / "deployment" / "signal_routing.yaml"
    route_file.write_text("signal_routings: []\n", encoding="utf-8")

    graph, diags = build_graph(load_project(poc))
    assert diags == []
    findings = create_default_engine(graph.config).run(graph)
    assert any(
        f.rule_id == "DRC-NET-003"
        and f.severity == Severity.WARNING
        and "sig:body.ambient_light_lux" in f.message
        for f in findings
    )


def test_drc_net_004_ethernet_vlan_and_port_collision(clone_poc: Callable[[], Path]) -> None:
    poc = clone_poc()
    bind_file = poc / "deployment" / "comm_binding.yaml"
    text = bind_file.read_text(encoding="utf-8").replace("port: 30502", "port: 30501")
    text = text.replace(
        "vlan_id: 10\n      protocol: UDP\n      port: 30501",
        "vlan_id: 99\n      protocol: UDP\n      port: 30501",
        1,
    )
    bind_file.write_text(text, encoding="utf-8")

    graph, diags = build_graph(load_project(poc))
    assert diags == []
    findings = create_default_engine(graph.config).run(graph)
    net004 = [f for f in findings if f.rule_id == "DRC-NET-004"]
    assert any("vlan_id=99" in f.message for f in net004)
    assert any("conflicts on UDP port 30501" in f.message for f in net004)


def test_drc_hw_001_pin_capability_and_current_limit(clone_poc: Callable[[], Path]) -> None:
    poc = clone_poc()
    pin_file = poc / "deployment" / "pinout_mapping.yaml"
    text = pin_file.read_text(encoding="utf-8") + (
        "\n  - id: pinout:zf.bad_hsd\n"
        "    ecu_ref: ecu:zonal_front\n"
        "    connector_id: conn:zf_a\n"
        '    pin: "A10"\n'
        "    logical_ref: bus:front_can\n"
        "    expected_role: CAN_H\n"
        "    load_current_a: 15.0\n"
    )
    pin_file.write_text(text, encoding="utf-8")

    graph, diags = build_graph(load_project(poc))
    assert diags == []
    findings = create_default_engine(graph.config).run(graph)
    hw001 = [f for f in findings if f.rule_id == "DRC-HW-001"]
    assert any("expects role 'CAN_H'" in f.message for f in hw001)
    assert any("incompatible pin role 'HSD_OUT'" in f.message for f in hw001)
    assert any("exceeds pin" in f.message for f in hw001)


def test_drc_pwr_001_fuse_overcurrent_with_derating(clone_poc: Callable[[], Path]) -> None:
    poc = clone_poc()
    ecu_file = poc / "topology" / "ecus" / "central_compute.yaml"
    # efuse_01 is 40A * 0.8 = 32A derated; 35A must fail DRC-PWR-001
    updated_ecu = ecu_file.read_text(encoding="utf-8").replace(
        "max_current_a: 25.0", "max_current_a: 35.0"
    )
    ecu_file.write_text(updated_ecu, encoding="utf-8")

    graph, diags = build_graph(load_project(poc))
    assert diags == []
    findings = create_default_engine(graph.config).run(graph)
    assert any(
        f.rule_id == "DRC-PWR-001"
        and f.severity == Severity.ERROR
        and "pwr:pdc_main.efuse_01" in f.message
        for f in findings
    )


def test_drc_hw_002_wakeup_path_consistency(clone_poc: Callable[[], Path]) -> None:
    poc = clone_poc()
    # Disable wake_capable on RearZoneController used by standby-active rear_tail_light chain
    rear_file = poc / "topology" / "ecus" / "zonal_rear.yaml"
    updated_rear = rear_file.read_text(encoding="utf-8").replace(
        "wake_capable: true", "wake_capable: false", 1
    )
    rear_file.write_text(updated_rear, encoding="utf-8")

    graph, diags = build_graph(load_project(poc))
    assert diags == []
    findings = create_default_engine(graph.config).run(graph)
    assert any(
        f.rule_id == "DRC-HW-002"
        and "ecu:zonal_rear" in f.message
        and "wake_capable=false" in f.message
        for f in findings
    )


def test_drc_saf_001_asil_ecu_and_partition_capability(clone_poc: Callable[[], Path]) -> None:
    poc = clone_poc()
    alloc_file = poc / "deployment" / "sw_allocation.yaml"
    # Lower partition_asil to ASIL_A for an ASIL_B component
    text = alloc_file.read_text(encoding="utf-8").replace(
        "partition: safety_asil_b\n    partition_asil: ASIL_B",
        "partition: safety_asil_b\n    partition_asil: ASIL_A",
        1,
    )
    alloc_file.write_text(text, encoding="utf-8")

    graph, diags = build_graph(load_project(poc))
    assert diags == []
    findings = create_default_engine(graph.config).run(graph)
    assert any(
        f.rule_id == "DRC-SAF-001" and "partition_asil" in f.message for f in findings
    )


def test_drc_saf_002_missing_e2e_protection(clone_poc: Callable[[], Path]) -> None:
    poc = clone_poc()
    sig_file = poc / "interfaces" / "signals" / "body_signals.yaml"
    old_block = (
        "unit: lx\n    asil: ASIL_B\n    req_refs:\n"
        "      - REQ-EXT-LIGHT-012\n      - REQ-SAF-LIGHT-001\n"
        "    e2e_profile: PROFILE_01"
    )
    new_block = (
        "unit: lx\n    asil: ASIL_B\n    req_refs:\n"
        "      - REQ-EXT-LIGHT-012\n      - REQ-SAF-LIGHT-001\n"
        "    e2e_profile: NONE"
    )
    text = sig_file.read_text(encoding="utf-8").replace(old_block, new_block)
    sig_file.write_text(text, encoding="utf-8")

    graph, diags = build_graph(load_project(poc))
    assert diags == []
    findings = create_default_engine(graph.config).run(graph)
    assert any(
        f.rule_id == "DRC-SAF-002" and "sig:body.ambient_light_lux" in f.message for f in findings
    )


def test_drc_saf_003_ffi_shared_partition_violation(clone_poc: Callable[[], Path]) -> None:
    poc = clone_poc()
    alloc_file = poc / "deployment" / "sw_allocation.yaml"
    # Put QM welcome_animation into the same partition as ASIL_B lighting_ctrl on central_compute
    text = alloc_file.read_text(encoding="utf-8").replace(
        "partition: comfort_qm",
        "partition: safety_asil_b",
    )
    alloc_file.write_text(text, encoding="utf-8")

    graph, diags = build_graph(load_project(poc))
    assert diags == []
    findings = create_default_engine(graph.config).run(graph)
    assert any(
        f.rule_id == "DRC-SAF-003" and "violating FFI" in f.message for f in findings
    )


def test_drc_saf_004_latency_budget_exceeded(clone_poc: Callable[[], Path]) -> None:
    poc = clone_poc()
    chain_file = poc / "functional" / "chains" / "auto_headlight.yaml"
    text = chain_file.read_text(encoding="utf-8").replace(
        "e2e_latency_budget_ms: 100",
        "e2e_latency_budget_ms: 30",
    )
    chain_file.write_text(text, encoding="utf-8")

    graph, diags = build_graph(load_project(poc))
    assert diags == []
    findings = create_default_engine(graph.config).run(graph)
    assert any(
        f.rule_id == "DRC-SAF-004" and "exceeds budget 30ms" in f.message for f in findings
    )


def test_custom_drc_plugin_loading_via_arction_yaml(
    clone_poc: Callable[[], Path],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    plugin_dir = tmp_path / "oem_plugins"
    plugin_dir.mkdir()
    (plugin_dir / "custom_oem_rules.py").write_text(
        "from typing import ClassVar\n"
        "from arction.core.graph import ArchitectureGraph\n"
        "from arction.drc.base import BaseRule, Finding, Severity\n\n"
        "class SampleCustomPluginRule(BaseRule):\n"
        "    rule_id: ClassVar[str] = 'DRC-OEM-999'\n"
        "    description: ClassVar[str] = 'Sample custom OEM rule'\n"
        "    default_severity: ClassVar[Severity] = Severity.WARNING\n"
        "    def check(self, graph: ArchitectureGraph) -> list[Finding]:\n"
        "        return [Finding(rule_id=self.rule_id, severity=self.default_severity,\n"
        "                        message=f'Checked {len(graph.ecus)} ECUs')]\n",
        encoding="utf-8",
    )
    monkeypatch.syspath_prepend(str(plugin_dir))

    poc = clone_poc()
    cfg_file = poc / "arction.yaml"
    cfg_file.write_text(
        cfg_file.read_text(encoding="utf-8")
        + "  plugins:\n    - custom_oem_rules:SampleCustomPluginRule\n",
        encoding="utf-8",
    )

    graph, diags = build_graph(load_project(poc))
    assert diags == []
    findings = create_default_engine(graph.config).run(graph)
    assert any(f.rule_id == "DRC-OEM-999" and "Checked 6 ECUs" in f.message for f in findings)
