"""Physical cable validation and VLAN routing independent of logical ECU membership."""

from pathlib import Path

import pytest

from arction.core.diff import diff_projects
from arction.core.ethernet import physical_path
from arction.core.graph import build_graph
from arction.core.loader import LoadedProject, load_project
from arction.core.slicer import slice_ecu_graph, slice_project_variant
from arction.drc import PhysicalNetworkRule, Severity
from arction.exporters.arxml import render_arxml
from arction.exporters.diagram import render_topology_d2, render_topology_mermaid
from arction.exporters.graph_json import build_graph_json_payload
from arction.exporters.icd import render_icd_markdown
from arction.exporters.sysmlv2 import (
    build_sysmlv2_elements,
    render_sysmlv2_textual,
    validate_sysml_json,
)

TOPOLOGY = """
ecus:
- id: ecu:a
  name: Sensor
  ecu_type: SMART_SENSOR
  asil_capability: QM
  os_platform: BAREMETAL
  ethernet_ports:
    - {name: ext, phy: 100BASE-T1, speed_mbps: 100, vlan_ids: [7, 9]}
- id: ecu:b
  name: Switch
  ecu_type: ZONAL
  asil_capability: QM
  os_platform: BAREMETAL
  ethernet_ports:
    - {name: left, phy: 100BASE-T1, speed_mbps: 100}
    - {name: right, phy: 1000BASE-T1, speed_mbps: 1000}
    - {name: spare, phy: 100BASE-T1, speed_mbps: 100}
  ethernet_switches:
    - {name: sw, ports: [left, right, spare], vlan_ids: [7]}
- id: ecu:c
  name: Computer
  ecu_type: CENTRAL_COMPUTE
  asil_capability: QM
  os_platform: LINUX
  ethernet_ports:
    - {name: ext, phy: 1000BASE-T1, speed_mbps: 1000}
ethernet_links:
- id: link:left
  name: Left
  speed_mbps: 100
  a: {ecu_ref: 'ecu:a', port: ext}
  b: {ecu_ref: 'ecu:b', port: left}
- id: link:right
  name: Right
  speed_mbps: 1000
  a: {ecu_ref: 'ecu:b', port: right}
  b: {ecu_ref: 'ecu:c', port: ext}
networks:
- id: bus:vision
  name: Vision
  bus_type: AUTOMOTIVE_ETHERNET
  bitrate_kbps: 100000
  vlan_id: 7
  nodes: ['ecu:a', 'ecu:c']
"""


def load(root: Path, topology: str = TOPOLOGY, *, service: bool = False) -> LoadedProject:
    files = {
        "arction.yaml": "project_name: Pilot",
        "topology/physical.yaml": topology,
        "variants/base.yaml": "variants: [{id: base, name: Base}, {id: sport, name: Sport}]",
    }
    if service:
        files["interfaces/services.yaml"] = """
services: [{id: 'svc:vision', name: Vision, service_id: 1}]
"""
        files["deployment/services.yaml"] = """
communication_bindings:
- id: bind:vision
  name: Vision
  service_binding:
    service_ref: svc:vision
    bus_ref: bus:vision
    provider_ecu_ref: ecu:a
    consumer_ecu_refs: ['ecu:c']
    vlan_id: 7
    port: 2345
"""
    project = load_project(root, sources=files)
    assert not project.errors
    return project


def test_switch_paths_and_advisories(tmp_path: Path) -> None:
    graph, errors = build_graph(load(tmp_path))
    assert not errors
    assert graph.locations["link:left"].file == "topology/physical.yaml"
    assert graph.nx_graph.has_edge("ecu:b", "link:right")
    assert physical_path(graph, 7, "ecu:a", "ecu:c") == ["link:left", "link:right"]
    assert physical_path(graph, 7, "ecu:c", "ecu:a") == ["link:right", "link:left"]
    assert physical_path(graph, 9, "ecu:c", "ecu:a") is None
    assert physical_path(graph, 9, "ecu:b", "ecu:c") == ["link:right"]
    findings = PhysicalNetworkRule().check(graph)
    assert all(f.severity == Severity.WARNING for f in findings)
    assert any("unused" in f.message for f in findings)
    assert any("connector" in f.message for f in findings)
    assert any("harness" in f.message for f in findings)


@pytest.mark.parametrize(
    ("old", "new", "code"),
    [
        ("port: right", "port: unknown", "ETH-PORT"),
        ("name: spare", "name: left", "ETH-NAME"),
        ("port: right", "port: left", "ETH-OCCUPIED"),
        ("phy: 100BASE-T1", "phy: 1000BASE-T1", "ETH-PHY"),
        ("  speed_mbps: 100\n", "  speed_mbps: 1000\n", "ETH-SPEED"),
        ("port: left", "port: spare, invalid_field: 1", "LOAD-SCHEMA"),
        ("left, right, spare", "left, left, spare", "ETH-SWITCH"),
        ("left, right, spare", "left, right, missing", "ETH-SWITCH"),
        ("left, right, spare", "left, spare", "ETH-UNREACHABLE"),
        ("vlan_id: 7", "vlan_id: 9", "ETH-UNREACHABLE"),
        ("vlan_ids: [7, 9]", "vlan_ids: [9]", "ETH-UNREACHABLE"),
        ("vlan_ids: [7, 9]", "vlan_ids: [0]", "LOAD-SCHEMA"),
        ("vlan_ids: [7, 9]", "vlan_ids: [7, 7]", "ETH-VLAN"),
        ("name: Left", "name: Left\n  harness_ref: hrn:missing", "ETH-HARNESS"),
        ("name: Left", "name: Left\n  req_refs: ['req:missing']", "GRAPH-REF-REQ"),
        ("name: Left", "name: Left\n  variants: unknown", "GRAPH-VAR-INVALID"),
    ],
)
def test_diagnostics(tmp_path: Path, old: str, new: str, code: str) -> None:
    loaded = load_project(
        tmp_path,
        sources={
            "arction.yaml": "project_name: Pilot",
            "topology/network.yaml": TOPOLOGY.replace(old, new),
        },
    )
    _, errors = build_graph(loaded)
    assert any(e.code == code and e.location for e in errors), errors


def test_controller_ownership_and_legacy_membership(tmp_path: Path) -> None:
    controllers = """
- id: bus:body
  name: Body
  bus_type: CAN
  bitrate_kbps: 500
  nodes: ['ecu:a', 'ecu:b']
  controller_names: {'ecu:a': can1, 'ecu:b': can1}
"""
    graph, errors = build_graph(load(tmp_path, TOPOLOGY + controllers))
    assert not errors
    supplier = slice_ecu_graph(graph, "ecu:a")
    assert supplier.buses["bus:body"].controller_names == {"ecu:a": "can1"}
    assert set(supplier.ethernet_links) == {"link:left"}
    assert [port.name for port in supplier.ecus["ecu:b"].ethernet_ports] == ["left"]
    assert not supplier.ecus["ecu:b"].ethernet_switches
    collision = controllers.replace("bus:body", "bus:other")
    _, errors = build_graph(load(tmp_path, TOPOLOGY + controllers + collision))
    assert any(e.code == "BUS-CONTROLLER" for e in errors)


def test_supplier_keeps_only_required_switch_hops(tmp_path: Path) -> None:
    graph, errors = build_graph(load(tmp_path, service=True))
    assert not errors
    supplier = slice_ecu_graph(graph, "ecu:c")
    assert physical_path(supplier, 7, "ecu:c", "ecu:a") == ["link:right", "link:left"]
    assert supplier.ecus["ecu:b"].ethernet_switches[0].ports == ["left", "right"]
    assert all(p.name != "spare" for p in supplier.ecus["ecu:b"].ethernet_ports)


def test_variant_specific_occupancy(tmp_path: Path) -> None:
    src = TOPOLOGY.replace("name: Left", "name: Left\n  variants: [base]")
    extra = """
- id: link:alternate
  name: Alternate
  variants: [sport]
  speed_mbps: 100
  a: {ecu_ref: 'ecu:a', port: ext}
  b: {ecu_ref: 'ecu:b', port: spare}
"""
    project = load(tmp_path, src.replace("networks:", extra + "networks:"))
    assert not build_graph(project, enforce_slot_uniqueness=False)[1]
    assert any(e.code == "ETH-OCCUPIED" for e in build_graph(project)[1])
    for variant, first in (("base", "link:left"), ("sport", "link:alternate")):
        graph, errors = build_graph(slice_project_variant(project, variant))
        assert not errors
        assert physical_path(graph, 7, "ecu:a", "ecu:c") == [first, "link:right"]


def test_harness_pair_and_pin_integrity(tmp_path: Path) -> None:
    mapped = TOPOLOGY.replace("name: Left", "name: Left\n  harness_ref: hrn:pair")
    for ecu, name in (("a", "ext"), ("b", "left")):
        mapped = mapped.replace(
            f"  ethernet_ports:\n    - {{name: {name}, phy: 100BASE-T1",
            f"""  connectors:
    - id: conn:{ecu}
      pins:
        - {{pin: plus, role: ETH_100BASE_T1}}
        - {{pin: minus, role: ETH_100BASE_T1}}
  ethernet_ports:
    - {{name: {name}, connector_id: 'conn:{ecu}', pins: [plus, minus], phy: 100BASE-T1""",
            1,
        )
    mapped += """
harnesses:
- id: hrn:pair
  name: Pair
  wires:
"""
    for pin in ("plus", "minus"):
        mapped += f"""
    - id: wire:{pin}
      from: {{kind: ecu_pin, ecu_ref: 'ecu:a', connector_id: 'conn:a', pin: {pin}}}
      to: {{kind: ecu_pin, ecu_ref: 'ecu:b', connector_id: 'conn:b', pin: {pin}}}
      cross_section_mm2: 0.35
"""
    graph, errors = build_graph(load(tmp_path, mapped))
    assert not errors
    assert graph.nx_graph.has_edge("link:left", "hrn:pair")
    for old, new, code in (
        ("role: ETH_100BASE_T1", "role: GPIO_IN", "ETH-PIN"),
        ("pins: [plus, minus]", "pins: [plus, plus]", "ETH-PIN"),
        ("connector_id: 'conn:a'", "connector_id: 'conn:x'", "ETH-PIN"),
        ("'conn:b', pin: minus", "'conn:b', pin: plus", "ETH-HARNESS"),
    ):
        _, errors = build_graph(load(tmp_path, mapped.replace(old, new, 1)))
        assert any(e.code == code for e in errors), errors


def test_rejects_forwarding_loops_but_allows_independent_hosts(tmp_path: Path) -> None:
    dual = (
        TOPOLOGY.replace(
            "  name: Sensor",
            """  name: Sensor
  ethernet_switches: [{name: ingress, ports: [ext, backup]}]""",
        )
        .replace(
            "  ethernet_ports:",
            "  ethernet_ports:\n    - {name: backup, phy: 100BASE-T1, speed_mbps: 100}",
            1,
        )
        .replace(
            "networks:",
            """
- id: link:backup
  name: Backup
  speed_mbps: 100
  a: {ecu_ref: 'ecu:a', port: backup}
  b: {ecu_ref: 'ecu:b', port: spare}
networks:""",
        )
    )
    _, errors = build_graph(load(tmp_path, dual))
    assert any(e.code == "ETH-CYCLE" for e in errors)
    independent = dual.replace("  ethernet_switches: [{name: ingress, ports: [ext, backup]}]", "")
    assert not build_graph(load(tmp_path, independent))[1]


def test_internal_vlan_filter_and_service_on_unspecified_domain(tmp_path: Path) -> None:
    blocked = TOPOLOGY.replace("name: left, phy", "name: left, vlan_ids: [4], phy")
    graph, errors = build_graph(load(tmp_path, blocked))
    assert [e.code for e in errors] == ["ETH-UNREACHABLE"]
    assert physical_path(graph, 7, "ecu:a", "ecu:c") is None
    graph, errors = build_graph(load(tmp_path, blocked.replace("vlan_id: 7", ""), service=True))
    assert not errors
    assert any(f.severity == Severity.ERROR for f in PhysicalNetworkRule().check(graph))


def test_exports_and_diff_include_physical_resources(tmp_path: Path) -> None:
    project = load(tmp_path)
    graph, errors = build_graph(project)
    assert not errors
    payload = build_graph_json_payload(graph)
    physical = payload["viewpoints"]["physical"]
    assert not physical["buses"]
    assert physical["ecus"][1]["ethernet_switches"][0]["name"] == "sw"
    assert [edge["id"] for edge in physical["edges"]] == ["link:left", "link:right"]
    assert physical["ethernet_links"][0]["a"]["port"] == "ext"
    assert payload["viewpoints"]["network"]["buses"][0]["id"] == "bus:vision"
    assert payload["entities"]["link:left"]["kind"] == "ethernet_link"
    assert payload["traceability"]["backward"]["link:left"] == ["ecu:a", "ecu:b"]
    for drawing in (render_topology_mermaid(graph), render_topology_d2(graph)):
        assert "ext / 100 Mbps / left" in drawing
        assert "Vision" not in drawing
    assert "link:left" in render_icd_markdown(graph)
    assert "Arction:EthernetLink" in render_arxml(graph)
    assert "connect a.ext to b.left;" in render_sysmlv2_textual(graph)
    assert not validate_sysml_json(build_sysmlv2_elements(graph))
    report = diff_projects(
        project,
        load(tmp_path, TOPOLOGY.replace("name: Left", "name: First")),
        base_label="source",
        head_label="target",
    )
    assert report.modified_entities == ["link:left"]
    assert {"ecu:a", "ecu:b"}.issubset(report.affected_ecus)
