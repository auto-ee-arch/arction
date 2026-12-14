"""Physical cable validation and VLAN routing independent of logical ECU membership."""

from pathlib import Path

import pytest

from arction.core.ethernet import physical_path
from arction.core.graph import build_graph
from arction.core.loader import LoadedProject, load_project
from arction.core.slicer import slice_ecu_graph, slice_project_variant
from arction.drc import PhysicalNetworkRule, Severity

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
