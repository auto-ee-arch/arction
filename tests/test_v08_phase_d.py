"""Arction v0.8 Phase D backend tests: UX08 relatedObjects coverage & graph.json v2.5 export."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from arction.analysis.related_objects import related_objects
from arction.core.graph import build_graph
from arction.core.loader import load_project
from arction.exporters.graph_json import export_graph_json

EXAMPLE1_DIR = Path("/ee-arch-example1")


def _write(root: Path, rel: str, content: str) -> None:
    target = root / rel
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(content, encoding="utf-8")


def test_ux08_related_objects_covers_logical_network_and_schema15_entities(tmp_path: Path) -> None:
    """ADR 0048: related_objects covers PDU/Frame/SOA Instance/Endpoint/Binding/Routing/Bus/ECU."""
    root = tmp_path / "ux08"
    _write(root, "arction.yaml", "project_name: UX08\nschema_version: '1.5'\n")
    _write(
        root,
        "functional/fn.yaml",
        """
functions:
  - id: fn:aeb
    name: AEB
    component_refs: [comp:aeb_ctrl, comp:brake_act]
logical_components:
  - id: comp:aeb_ctrl
    name: AEB Controller
    outputs:
      - name: brake_cmd
        interface_ref: sig:brake_cmd
      - name: motion_svc
        interface_ref: svc:motion
  - id: comp:brake_act
    name: Brake Actuator
    inputs:
      - name: brake_cmd
        interface_ref: sig:brake_cmd
      - name: motion_svc
        interface_ref: svc:motion
""",
    )
    _write(
        root,
        "interfaces/if.yaml",
        """
signals:
  - id: sig:brake_cmd
    datatype: uint16
    bit_length: 16
pdus:
  - id: pdu:brake
    signal_refs: [sig:brake_cmd]
frames:
  - id: frm:brake
    bus_type: CAN_FD
    can_id: 0x101
    dlc: 8
    send_type: cyclic
    cycle_time_ms: 10
    pdu_refs: [pdu:brake]
services:
  - id: svc:motion
    name: MotionSvc
    service_id: 0x1001
""",
    )
    _write(
        root,
        "topology/hw.yaml",
        """
ecus:
  - id: ecu:adas
    name: ADAS
    ecu_type: DOMAIN
    asil_capability: ASIL_D
    os_platform: AUTOSAR_AP
    ip_address: 10.0.0.1
  - id: ecu:esp
    name: ESP
    ecu_type: ACTUATOR
    asil_capability: ASIL_D
    os_platform: AUTOSAR_CP
    ip_address: 10.0.0.2
  - id: ecu:gw
    name: GW
    ecu_type: CENTRAL_COMPUTE
    asil_capability: ASIL_D
    os_platform: AUTOSAR_AP
networks:
  - id: bus:motion
    name: MotionCANFD
    bus_type: CAN_FD
    bitrate_bps: 500000
    data_bitrate_bps: 2000000
    nodes: [ecu:adas, ecu:gw, ecu:esp]
  - id: bus:eth
    name: EthBackbone
    bus_type: AUTOMOTIVE_ETHERNET
    bitrate_bps: 1000000000
    vlan_id: 10
    modeling_stage: logical
    nodes: [ecu:adas, ecu:esp]
""",
    )
    _write(
        root,
        "deployment/dep.yaml",
        """
software_allocations:
  - id: alloc:aeb
    component_ref: comp:aeb_ctrl
    ecu_ref: ecu:adas
  - id: alloc:brake
    component_ref: comp:brake_act
    ecu_ref: ecu:esp
communication_bindings:
  - id: bind:brake
    frame_binding:
      frame_ref: frm:brake
      bus_ref: bus:motion
      tx_ecu_ref: ecu:adas
      rx_ecu_refs: [ecu:esp]
service_endpoints:
  - id: ep:motion_p
    ecu_ref: ecu:adas
    bus_ref: bus:eth
    vlan_id: 10
    protocol: UDP
    ip_address: 10.0.0.1
    port: 30501
service_instances:
  - id: svci:motion_1
    service_ref: svc:motion
    instance_id: 1
    provider_ecu_ref: ecu:adas
    provider_endpoint_ref: ep:motion_p
    consumers:
      - consumer_ecu_ref: ecu:esp
""",
    )

    graph, errs = build_graph(load_project(root))
    assert errs == []
    rel = related_objects(graph, "fn:aeb")
    all_ids = {i["id"] for i in (*rel["direct"], *rel["indirect"])}
    assert {
        "comp:aeb_ctrl",
        "comp:brake_act",
        "sig:brake_cmd",
        "pdu:brake",
        "frm:brake",
        "bind:brake",
        "bus:motion",
        "svc:motion",
        "svci:motion_1",
        "ep:motion_p",
        "bus:eth",
        "ecu:adas",
        "ecu:esp",
    } <= all_ids

    # Export graph.json and verify v08_views & related_objects index for Web Explorer 2.5.0
    out_file = export_graph_json(graph, tmp_path / "graph.json")
    payload = json.loads(out_file.read_text(encoding="utf-8"))
    assert "v08_views" in payload
    for key in ("pdu_nm", "soa_instances", "ethernet_qos", "diagnostics", "cybersecurity"):
        assert key in payload["v08_views"]
    assert "fn:aeb" in payload["architecture_views"]["related_objects"]["functions"]


def test_ux08_ee_arch_example1_aeb_related_logical_network() -> None:
    """Verify UX08 related_objects narrows ee-arch-example1 AEB function cleanly."""
    if not EXAMPLE1_DIR.is_dir():
        pytest.skip("/ee-arch-example1 not mounted")
    graph, _ = build_graph(load_project(EXAMPLE1_DIR))
    aeb = graph.functions.get("fn:automaticemergencybraking")
    assert aeb is not None
    rel = related_objects(graph, aeb.id)
    related_ids = {i["id"] for i in (*rel["direct"], *rel["indirect"])}
    related_buses = [eid for eid in related_ids if eid.startswith("bus:")]
    related_ecus = [eid for eid in related_ids if eid.startswith("ecu:")]
    assert related_buses
    assert related_ecus
    # Strictly narrower than the full vehicle (32 ECUs / 10 buses)
    assert len(related_ecus) < len(graph.ecus)
    assert len(related_buses) < len(graph.buses)
