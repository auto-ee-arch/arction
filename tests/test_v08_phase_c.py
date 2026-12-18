"""Arction v0.8 Phase C tests: NET05, NET08, NET09, NET10, SEC01 & DRC rules (ADRs 0046-0047)."""

from __future__ import annotations

from pathlib import Path

from arction.analysis.cybersecurity import analyze_cybersecurity
from arction.analysis.diagnostics import analyze_diagnostics
from arction.analysis.ethernet_qos import analyze_ethernet_qos
from arction.analysis.pdu_nm import analyze_pdu_and_nm
from arction.analysis.soa_instances import analyze_soa_instances
from arction.core.graph import build_graph
from arction.core.loader import load_project
from arction.drc import create_default_engine
from arction.editor.session import ProjectSession


def _write(root: Path, rel: str, content: str) -> None:
    target = root / rel
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(content, encoding="utf-8")


# ---------------------------------------------------------------------------
# NET05: PDU multi-mode loads, event burst min_debounce_ms, timeout & sleep
# ---------------------------------------------------------------------------


def test_net05_pdu_modes_burst_timeout_and_sleep_leak(tmp_path: Path) -> None:
    """NET05-AC1..AC4 & DRC-NET-009."""
    root = tmp_path / "net05"
    _write(root, "arction.yaml", "project_name: Net05\nschema_version: '1.5'\n")
    _write(
        root,
        "interfaces/if.yaml",
        """
signals:
  - id: sig:torque
    datatype: uint16
    bit_length: 16
  - id: sig:wake_evt
    datatype: uint8
    bit_length: 8
pdus:
  - id: pdu:torque_ctrl
    name: TorqueCtrlPdu
    signal_refs: [sig:torque]
    length_bytes: 8
    rx_timeout_ms: 5.0
    mode_triggers:
      run:
        trigger_type: mixed
        cycle_time_ms: 20.0
        min_debounce_ms: 5.0
        active_in_sleep: false
      diagnostic:
        trigger_type: cyclic
        cycle_time_ms: 100.0
        active_in_sleep: false
      sleep:
        trigger_type: cyclic
        cycle_time_ms: 50.0
        active_in_sleep: true
frames:
  - id: frm:torque
    bus_type: CAN_FD
    can_id: 0x110
    dlc: 8
    send_type: cyclic
    cycle_time_ms: 20.0
    pdu_refs: [pdu:torque_ctrl]
""",
    )
    _write(
        root,
        "topology/hw.yaml",
        """
ecus:
  - id: ecu:vcu
    name: VCU
    ecu_type: DOMAIN
    asil_capability: ASIL_D
    os_platform: AUTOSAR_CP
  - id: ecu:inv
    name: Inverter
    ecu_type: ACTUATOR
    asil_capability: ASIL_D
    os_platform: AUTOSAR_CP
networks:
  - id: bus:motion
    name: MotionCANFD
    bus_type: CAN_FD
    bitrate_bps: 500000
    data_bitrate_bps: 2000000
    nodes: [ecu:vcu, ecu:inv]
nm_clusters:
  - id: nm:motion
    name: MotionNM
    bus_ref: bus:motion
    states: [sleep, run, diagnostic]
    sleep_allowed_pdu_refs: []
    wake_ecu_refs: [ecu:vcu]
""",
    )
    _write(
        root,
        "deployment/deploy.yaml",
        """
communication_bindings:
  - id: bind:torque
    frame_binding:
      frame_ref: frm:torque
      bus_ref: bus:motion
      tx_ecu_ref: ecu:vcu
      rx_ecu_refs: [ecu:inv]
""",
    )
    graph, errs = build_graph(load_project(root))
    assert errs == []
    rep = analyze_pdu_and_nm(graph)

    # NET05-AC1: one PDU evaluated across run and diagnostic with distinct loads
    run_bus = rep["by_mode"]["run"][0]
    diag_bus = rep["by_mode"]["diagnostic"][0]
    assert run_bus["nominal_load_pct"] > diag_bus["nominal_load_pct"]

    # NET05-AC2: mixed/event burst uses min_debounce_ms (5 ms vs 20 ms -> ~4x worst-case load)
    assert run_bus["worst_case_load_pct"] > run_bus["nominal_load_pct"] * 3.0

    # NET05-AC3: rx_timeout_ms=5.0 < arrival upper bound (~22+ ms)
    assert len(rep["timeout_violations"]) >= 1
    assert rep["timeout_violations"][0]["pdu_id"] == "pdu:torque_ctrl"

    # NET05-AC4: active_in_sleep=true without exemption in sleep_allowed_pdu_refs
    assert len(rep["sleep_violations"]) == 1
    assert rep["sleep_violations"][0]["frame_id"] == "frm:torque"
    assert rep["sleep_violations"][0]["tx_ecu_ref"] == "ecu:vcu"

    findings = create_default_engine(graph.config).run(graph)
    net009 = [f for f in findings if f.rule_id == "DRC-NET-009"]
    assert any(f.field == "rx_timeout_ms" for f in net009)
    assert any(f.field == "mode_triggers.sleep.active_in_sleep" for f in net009)


# ---------------------------------------------------------------------------
# NET08: Separated SOA interfaces, instances, endpoints & provider migration
# ---------------------------------------------------------------------------


def test_net08_soa_multi_instance_drc_and_provider_migration(tmp_path: Path) -> None:
    """NET08-AC1..AC3 & DRC-NET-010."""
    root = tmp_path / "net08"
    _write(root, "arction.yaml", "project_name: Net08\nschema_version: '1.5'\n")
    _write(
        root,
        "interfaces/svc.yaml",
        """
services:
  - id: svc:vehicle_motion
    name: VehicleMotion
    service_id: 0x2001
    major_version: 2
    minor_version: 1
    events:
      - name: wheel_speed
        event_id: 0x8001
        eventgroup_id: 10
""",
    )
    _write(
        root,
        "topology/hw.yaml",
        """
ecus:
  - id: ecu:ccu1
    name: CCU1
    ecu_type: CENTRAL_COMPUTE
    asil_capability: ASIL_D
    os_platform: AUTOSAR_AP
    ip_address: 10.1.0.1
  - id: ecu:ccu2
    name: CCU2
    ecu_type: CENTRAL_COMPUTE
    asil_capability: ASIL_D
    os_platform: AUTOSAR_AP
    ip_address: 10.1.0.2
  - id: ecu:zonal_fl
    name: ZonalFL
    ecu_type: ZONAL
    asil_capability: ASIL_B
    os_platform: AUTOSAR_CP
    ip_address: 10.1.0.10
networks:
  - id: bus:eth
    name: BackboneEth
    bus_type: AUTOMOTIVE_ETHERNET
    bitrate_bps: 1000000000
    vlan_id: 100
    modeling_stage: logical
    nodes: [ecu:ccu1, ecu:ccu2, ecu:zonal_fl]
""",
    )
    _write(
        root,
        "deployment/soa.yaml",
        """
service_endpoints:
  - id: ep:motion_1
    ecu_ref: ecu:ccu1
    bus_ref: bus:eth
    vlan_id: 100
    protocol: UDP
    ip_address: 10.1.0.1
    port: 30501
  - id: ep:motion_2
    ecu_ref: ecu:ccu2
    bus_ref: bus:eth
    vlan_id: 100
    protocol: UDP
    ip_address: 10.1.0.2
    port: 30502
  - id: ep:zonal_sub
    ecu_ref: ecu:zonal_fl
    bus_ref: bus:eth
    vlan_id: 100
    protocol: UDP
    ip_address: 10.1.0.10
    port: 30601
service_instances:
  - id: svci:motion_primary
    service_ref: svc:vehicle_motion
    instance_id: 1
    major_version: 2
    minor_version: 1
    provider_ecu_ref: ecu:ccu1
    provider_endpoint_ref: ep:motion_1
    consumers:
      - consumer_ecu_ref: ecu:zonal_fl
        consumer_endpoint_ref: ep:zonal_sub
        subscribed_eventgroup_ids: [10]
  - id: svci:motion_secondary
    service_ref: svc:vehicle_motion
    instance_id: 2
    major_version: 2
    minor_version: 1
    provider_ecu_ref: ecu:ccu2
    provider_endpoint_ref: ep:motion_2
    consumers: []
""",
    )
    # NET08-AC1: 2 valid instances of same ServiceInterface on separate endpoints
    graph, errs = build_graph(load_project(root))
    assert errs == []
    rep = analyze_soa_instances(graph)
    assert rep["summary"]["multi_instance_services"] == ["svc:vehicle_motion"]
    assert rep["issues"] == []

    # NET08-AC3: Provider migration preserves logical svc:* ID and lists endpoints to update
    session = ProjectSession(root)
    try:
        preview = session.call(
            "soa.previewMigrateProvider",
            {
                "version": session.version,
                "service_instance_id": "svci:motion_primary",
                "new_provider_ecu_ref": "ecu:ccu2",
            },
        )
        assert preview["preserved_service_id"] == "svc:vehicle_motion"
        assert preview["endpoints_to_update"][0]["endpoint_id"] == "ep:motion_1"
        assert preview["endpoints_to_update"][0]["after"]["ip_address"] == "10.1.0.2"

        applied = session.call(
            "soa.applyMigrateProvider",
            {
                "version": session.version,
                "service_instance_id": "svci:motion_primary",
                "new_provider_ecu_ref": "ecu:ccu2",
            },
        )
        assert applied["migrated"] is True
        svci_row = next(r for r in session.rows if r["id"] == "svci:motion_primary")
        assert svci_row["data"]["service_ref"] == "svc:vehicle_motion"
        assert svci_row["data"]["provider_ecu_ref"] == "ecu:ccu2"
        ep_row = next(r for r in session.rows if r["id"] == "ep:motion_1")
        assert ep_row["data"]["ecu_ref"] == "ecu:ccu2"
        assert ep_row["data"]["ip_address"] == "10.1.0.2"
    finally:
        session.close()

    # NET08-AC2: Inject version mismatch, duplicate instance_id collision, and missing eventgroup
    _write(
        root,
        "deployment/soa.yaml",
        """
service_endpoints:
  - id: ep:motion_1
    ecu_ref: ecu:ccu1
    bus_ref: bus:eth
    vlan_id: 100
    protocol: UDP
    ip_address: 10.1.0.1
    port: 30501
  - id: ep:motion_2
    ecu_ref: ecu:ccu2
    bus_ref: bus:eth
    vlan_id: 100
    protocol: UDP
    ip_address: 10.1.0.2
    port: 30502
service_instances:
  - id: svci:motion_a
    service_ref: svc:vehicle_motion
    instance_id: 1
    major_version: 1
    minor_version: 0
    provider_ecu_ref: ecu:ccu1
    provider_endpoint_ref: ep:motion_1
    consumers:
      - consumer_ecu_ref: ecu:zonal_fl
        subscribed_eventgroup_ids: [999]
  - id: svci:motion_b
    service_ref: svc:vehicle_motion
    instance_id: 1
    major_version: 2
    minor_version: 1
    provider_ecu_ref: ecu:ccu2
    provider_endpoint_ref: ep:motion_2
""",
    )
    bad_graph, _ = build_graph(load_project(root))
    drc_findings = create_default_engine(bad_graph.config).run(bad_graph)
    net010 = [f for f in drc_findings if f.rule_id == "DRC-NET-010"]
    fields = {f.field for f in net010}
    assert {"version_mismatch", "instance_collision", "missing_eventgroup"} <= fields


# ---------------------------------------------------------------------------
# NET09: Ethernet VLAN breakpoints, OTA QoS queues, TSN not_assessed, failover
# ---------------------------------------------------------------------------


def test_net09_vlan_breakpoint_ota_qos_tsn_and_failover(tmp_path: Path) -> None:
    """NET09-AC1..AC4 & DRC-NET-011."""
    root = tmp_path / "net09"
    _write(root, "arction.yaml", "project_name: Net09\nschema_version: '1.5'\n")
    _write(
        root,
        "topology/eth.yaml",
        """
ecus:
  - id: ecu:adas
    name: ADAS
    ecu_type: DOMAIN
    asil_capability: ASIL_D
    os_platform: AUTOSAR_AP
    ethernet_ports:
      - name: eth1
        phy: 1000BASE-T1
        speed_mbps: 1000
        vlan_ids: [10]
        time_sync_role: none
        queues:
          - pcp: 5
            priority: 5
            bandwidth_budget_mbps: 400
            shaper: strict
          - pcp: 1
            priority: 1
            bandwidth_budget_mbps: 300
            shaper: strict
  - id: ecu:gw
    name: Gateway
    ecu_type: CENTRAL_COMPUTE
    asil_capability: ASIL_D
    os_platform: AUTOSAR_AP
    ethernet_ports:
      - name: eth1
        phy: 1000BASE-T1
        speed_mbps: 1000
        vlan_ids: [10]
        time_sync_role: none
        queues:
          - pcp: 5
            priority: 5
            bandwidth_budget_mbps: 400
            shaper: strict
          - pcp: 1
            priority: 1
            bandwidth_budget_mbps: 300
            shaper: strict
      - name: eth2
        phy: 1000BASE-T1
        speed_mbps: 1000
        vlan_ids: [20]
    ethernet_switches:
      - name: sw1
        ports: [eth1, eth2]
        vlan_ids: [10, 20]
  - id: ecu:info
    name: Infotainment
    ecu_type: DOMAIN
    asil_capability: QM
    os_platform: LINUX
    ethernet_ports:
      - name: eth1
        phy: 1000BASE-T1
        speed_mbps: 1000
        vlan_ids: [20]
networks:
  - id: bus:backbone
    name: EthBackbone
    bus_type: AUTOMOTIVE_ETHERNET
    bitrate_bps: 1000000000
    vlan_id: 10
    modeling_stage: physical
    nodes: [ecu:adas, ecu:gw]
    allowed_vlan_routers: []
    tsn_schedule_defined: false
    failover_recovery_ms: 12.5
ethernet_links:
  - id: link:adas_gw
    name: ADAS to GW
    a: { ecu_ref: ecu:adas, port: eth1 }
    b: { ecu_ref: ecu:gw, port: eth1 }
    speed_mbps: 1000
  - id: link:gw_info
    name: GW to Info
    a: { ecu_ref: ecu:gw, port: eth2 }
    b: { ecu_ref: ecu:info, port: eth1 }
    speed_mbps: 1000
""",
    )
    _write(
        root,
        "deployment/flows.yaml",
        """
ethernet_flows:
  - id: ethflow:adas_cam
    name: ADAS Camera Stream
    source_ecu_ref: ecu:adas
    dest_ecu_refs: [ecu:gw]
    vlan_id: 10
    pcp: 5
    nominal_mbps: 250.0
    burst_mbps: 0.0
    is_ota_burst: false
    requires_time_sync: true
    requires_tsn_schedule: true
  - id: ethflow:ota_pkg
    name: OTA Burst Transfer
    source_ecu_ref: ecu:adas
    dest_ecu_refs: [ecu:gw]
    vlan_id: 10
    pcp: 1
    nominal_mbps: 0.0
    burst_mbps: 500.0
    is_ota_burst: true
  - id: ethflow:cross_vlan_blocked
    name: Cross VLAN Flow
    source_ecu_ref: ecu:adas
    dest_ecu_refs: [ecu:info]
    vlan_id: 10
    dest_vlan_id: 20
    pcp: 1
    nominal_mbps: 50.0
""",
    )
    graph, errs = build_graph(load_project(root))
    assert errs == []
    rep = analyze_ethernet_qos(graph)

    # NET09-AC1: Cross-VLAN missing allowed_vlan_routers pinpoints breakpoint
    assert len(rep["vlan_breakpoints"]) == 1
    assert rep["vlan_breakpoints"][0]["flow_id"] == "ethflow:cross_vlan_blocked"
    assert rep["vlan_breakpoints"][0]["kind"] == "missing_vlan_router"

    # NET09-AC2: Port and queue utilization compare baseline vs OTA burst
    adas_port = next(
        p for p in rep["port_loads"] if p["ecu_id"] == "ecu:adas" and p["port_name"] == "eth1"
    )
    assert adas_port["baseline_mbps"] == 250.0
    assert adas_port["with_ota_mbps"] == 750.0
    pcp1_q = next(
        q
        for q in rep["queue_loads"]
        if q["ecu_id"] == "ecu:adas" and q["port_name"] == "eth1" and q["pcp"] == 1
    )
    assert pcp1_q["baseline_mbps"] == 0.0
    assert pcp1_q["with_ota_mbps"] == 500.0
    assert pcp1_q["over_budget_with_ota"] is True

    # NET09-AC3: Missing time-sync and TSN schedule marked strictly 'not_assessed'
    adas_flow = next(f for f in rep["flows"] if f["id"] == "ethflow:adas_cam")
    assert adas_flow["time_sync_status"] == "not_assessed"
    assert adas_flow["tsn_schedule_status"] == "not_assessed"

    # NET09-AC4: Link failure report separates reachability and recovery_latency
    assert len(rep["link_failures"]) >= 1
    lf = rep["link_failures"][0]
    assert "reachability" in lf and "recovery_latency" in lf
    assert lf["reachability"]["reachable"] is False
    assert lf["recovery_latency"]["recovery_ms"] == 12.5
    assert lf["recovery_latency"]["recovery_status"] == "modeled"

    # DRC-NET-011 emits findings for breakpoint, overloaded queue, and not_assessed TSN
    drc_findings = create_default_engine(graph.config).run(graph)
    net011 = [f for f in drc_findings if f.rule_id == "DRC-NET-011"]
    assert len(net011) >= 3


# ---------------------------------------------------------------------------
# NET10: Offline UDS diagnostic matrix (local & remote paths, DRC-DIAG-001)
# ---------------------------------------------------------------------------


def test_net10_offline_uds_local_remote_and_drc_diag_001(tmp_path: Path) -> None:
    """NET10-AC1..AC3 & DRC-DIAG-001."""
    root = tmp_path / "net10"
    _write(root, "arction.yaml", "project_name: Net10\nschema_version: '1.5'\n")
    _write(
        root,
        "interfaces/uds.yaml",
        """
dids:
  - id: diag:bms.soc
    name: Battery SOC
    did: 0xF190
    data_length_bytes: 4
dtcs:
  - id: diag:bms.cell_ov
    name: Cell Overvoltage
    dtc_code: P0A1F
diagnostic_services:
  - id: uds:read_did
    name: ReadDataByIdentifier
    sid: 0x22
    required_sessions: [default]
    required_security_level: 0
    did_refs: [diag:bms.soc]
  - id: uds:clear_dtc
    name: ClearDiagnosticInformation
    sid: 0x14
    required_sessions: [extended]
    required_security_level: 2
    dtc_refs: [diag:bms.cell_ov]
""",
    )
    _write(
        root,
        "topology/hw.yaml",
        """
ecus:
  - id: ecu:obd_tester
    name: Local DoIP Tester
    ecu_type: DOMAIN
    asil_capability: QM
    os_platform: LINUX
  - id: ecu:tbox
    name: T-Box
    ecu_type: DOMAIN
    asil_capability: QM
    os_platform: LINUX
  - id: ecu:gw
    name: Gateway
    ecu_type: CENTRAL_COMPUTE
    asil_capability: ASIL_D
    os_platform: AUTOSAR_AP
  - id: ecu:bms
    name: BMS
    ecu_type: DOMAIN
    asil_capability: ASIL_C
    os_platform: AUTOSAR_CP
  - id: ecu:esp
    name: ESP
    ecu_type: ACTUATOR
    asil_capability: ASIL_D
    os_platform: AUTOSAR_CP
networks:
  - id: bus:diag_eth
    name: DiagEth
    bus_type: AUTOMOTIVE_ETHERNET
    bitrate_bps: 100000000
    vlan_id: 50
    modeling_stage: logical
    nodes: [ecu:obd_tester, ecu:tbox, ecu:gw]
  - id: bus:pt_canfd
    name: PowertrainCANFD
    bus_type: CAN_FD
    bitrate_bps: 500000
    data_bitrate_bps: 2000000
    nodes: [ecu:gw, ecu:bms, ecu:esp]
""",
    )
    _write(
        root,
        "deployment/diag.yaml",
        """
diagnostic_paths:
  - id: dpath:local_bms
    name: Local Tester to BMS
    access_kind: local
    requester_ecu_ref: ecu:obd_tester
    target_ecu_ref: ecu:bms
    gateway_ecu_refs: [ecu:gw]
    transport: DoIP
    tx_address: 0x0E80
    rx_address: 0x0E88
    request_bus_refs: [bus:diag_eth, bus:pt_canfd]
    response_bus_refs: [bus:pt_canfd, bus:diag_eth]
    allowed_sessions: [default, extended]
    authorized_security_level: 2
    service_refs: [uds:read_did, uds:clear_dtc]
  - id: dpath:remote_bms_bad
    name: Remote T-Box to BMS
    access_kind: remote
    requester_ecu_ref: ecu:tbox
    target_ecu_ref: ecu:bms
    gateway_ecu_refs: [ecu:gw]
    transport: DoIP
    tx_address: 0x0E80
    request_bus_refs: [bus:diag_eth, bus:pt_canfd]
    response_bus_refs: []
    allowed_sessions: [default]
    authorized_security_level: 0
    service_refs: [uds:clear_dtc]
  - id: dpath:esp_addr_conflict
    name: Local Tester to ESP (Address Conflict)
    access_kind: local
    requester_ecu_ref: ecu:obd_tester
    target_ecu_ref: ecu:esp
    gateway_ecu_refs: [ecu:gw]
    transport: DoIP
    tx_address: 0x0E80
    rx_address: 0x0E98
    request_bus_refs: [bus:diag_eth, bus:pt_canfd]
    response_bus_refs: [bus:pt_canfd, bus:diag_eth]
    allowed_sessions: [default]
    authorized_security_level: 0
    service_refs: [uds:read_did]
""",
    )
    graph, errs = build_graph(load_project(root))
    assert errs == []
    rep = analyze_diagnostics(graph)

    # NET10-AC3: strictly offline
    assert rep["offline_only"] is True
    # NET10-AC1: local and remote paths targeting same ECU (ecu:bms)
    assert "ecu:bms" in rep["summary"]["dual_access_targets"]
    local_p = next(p for p in rep["paths"] if p["id"] == "dpath:local_bms")
    assert len(local_p["request_hops"]) == 2
    assert len(local_p["response_hops"]) == 2
    assert all(h["connected"] for h in local_p["request_hops"])
    assert all(h["connected"] for h in local_p["response_hops"])

    # NET10-AC2 & DRC-DIAG-001: missing return, address conflict, missing session, unauthorized DTC
    drc_findings = create_default_engine(graph.config).run(graph)
    diag_findings = [f for f in drc_findings if f.rule_id == "DRC-DIAG-001"]
    issue_types = {f.field for f in diag_findings}
    assert {
        "missing_return_path",
        "address_conflict",
        "missing_required_session",
        "unauthorized_dtc_clear",
    } <= issue_types


# ---------------------------------------------------------------------------
# SEC01: Cybersecurity zones, rules, 4-source IDPS traceability, E2E != Auth
# ---------------------------------------------------------------------------


def test_sec01_idps_4_sources_policies_disconnect_and_e2e_not_auth(tmp_path: Path) -> None:
    """SEC01-AC1..AC4 & DRC-SEC-001."""
    root = tmp_path / "sec01"
    _write(root, "arction.yaml", "project_name: Sec01\nschema_version: '1.5'\n")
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
  - id: ecu:adas
    name: ADAS
    ecu_type: DOMAIN
    asil_capability: ASIL_D
    os_platform: AUTOSAR_AP
  - id: ecu:info
    name: Infotainment
    ecu_type: DOMAIN
    asil_capability: QM
    os_platform: LINUX
  - id: ecu:tbox
    name: T-Box
    ecu_type: DOMAIN
    asil_capability: QM
    os_platform: LINUX
  - id: ecu:sec
    name: Security Controller
    ecu_type: DOMAIN
    asil_capability: QM
    os_platform: AUTOSAR_CP
networks:
  - id: bus:eth_sec
    name: EthBackbone
    bus_type: AUTOMOTIVE_ETHERNET
    bitrate_bps: 1000000000
    vlan_id: 30
    modeling_stage: logical
    nodes: [ecu:gw, ecu:adas, ecu:info, ecu:tbox, ecu:sec]
""",
    )
    _write(
        root,
        "security/cyber.yaml",
        """
security_zones:
  - id: szone:external
    name: External Zone
    ecu_refs: [ecu:tbox, ecu:info]
    trust_level: untrusted
  - id: szone:core
    name: Vehicle Core Zone
    ecu_refs: [ecu:gw, ecu:adas, ecu:sec]
    bus_refs: [bus:eth_sec]
    trust_level: high
trust_boundaries:
  - id: tbound:ext_core
    name: External-Core Perimeter
    zone_a_ref: szone:external
    zone_b_ref: szone:core
    gateway_ecu_refs: [ecu:gw]
access_rules:
  - id: srule:allow_idps_in
    name: Allow IDPS Events In
    source_zone_ref: szone:external
    target_zone_ref: szone:core
    protocol: TLS
    port_or_can_id: 8443
    action: allow
    priority: 10
    boundary_ref: tbound:ext_core
  - id: srule:allow_idps_up
    name: Allow IDPS Upload Out
    source_zone_ref: szone:core
    target_zone_ref: szone:external
    protocol: TLS
    port_or_can_id: 8444
    action: allow
    priority: 10
    boundary_ref: tbound:ext_core
cyber_assets:
  - id: asset:idps_logs
    name: Vehicle IDPS Telemetry
    target_entity_refs: [ecu:sec]
    security_properties: [integrity, authenticity]
    cal_level: CAL3
security_controls:
  - id: sctrl:mtls
    name: Mutual TLS 1.3
    control_type: authentication
    protected_refs: [ecu:sec]
    status: implemented
security_data_flows:
  - id: dflow:gw_sec
    source_ref: ecu:gw
    target_ref: ecu:sec
    asset_refs: [asset:idps_logs]
    bus_refs: [bus:eth_sec]
    protocol: TLS
    port_or_can_id: 8443
    auth_control_refs: [sctrl:mtls]
  - id: dflow:adas_sec
    source_ref: ecu:adas
    target_ref: ecu:sec
    asset_refs: [asset:idps_logs]
    bus_refs: [bus:eth_sec]
    protocol: TLS
    port_or_can_id: 8443
    auth_control_refs: [sctrl:mtls]
  - id: dflow:info_sec
    source_ref: ecu:info
    target_ref: ecu:sec
    asset_refs: [asset:idps_logs]
    bus_refs: [bus:eth_sec]
    protocol: TLS
    port_or_can_id: 8443
    auth_control_refs: [sctrl:mtls]
  - id: dflow:tbox_sec
    source_ref: ecu:tbox
    target_ref: ecu:sec
    asset_refs: [asset:idps_logs]
    bus_refs: [bus:eth_sec]
    protocol: TLS
    port_or_can_id: 8443
    auth_control_refs: [sctrl:mtls]
  - id: dflow:sec_upload
    source_ref: ecu:sec
    target_ref: ecu:tbox
    asset_refs: [asset:idps_logs]
    bus_refs: [bus:eth_sec]
    protocol: TLS
    port_or_can_id: 8444
    auth_control_refs: [sctrl:mtls]
threat_scenarios:
  - id: threat:log_tamper
    name: IDPS Log Tampering
    asset_refs: [asset:idps_logs]
    attack_vector: compromised_infotainment
    impact_rating: major
    feasibility_rating: medium
    risk_level: high
    cal_level: CAL3
cybersecurity_goals:
  - id: csg:idps_integrity
    name: Preserve IDPS Event Authenticity & Delivery
    threat_refs: [threat:log_tamper]
    cal_level: CAL3
    control_refs: [sctrl:mtls]
idps_pipelines:
  - id: idps:vehicle_idps
    name: Vehicle IDPS Pipeline
    sensor_ecu_refs: [ecu:gw, ecu:adas, ecu:info, ecu:tbox]
    correlator_ecu_ref: ecu:sec
    upload_ecu_ref: ecu:tbox
    event_flow_refs: [dflow:gw_sec, dflow:adas_sec, dflow:info_sec, dflow:tbox_sec]
    upload_flow_refs: [dflow:sec_upload]
    asset_refs: [asset:idps_logs]
""",
    )
    graph, errs = build_graph(load_project(root))
    assert errs == []
    rep = analyze_cybersecurity(graph)

    # SEC01-AC1: All 4 sources trace to Sec and T-Box upload cleanly
    assert rep["isolated_from_iso26262_safety"] is True
    assert rep["issues"] == []
    pipe = rep["idps_pipelines"][0]
    assert pipe["all_sensors_traced_end_to_end"] is True
    assert len(pipe["sensor_traces"]) == 4
    assert all(t["reaches_correlator"] and t["reaches_upload"] for t in pipe["sensor_traces"])

    # SEC01-AC3: Simulate disconnecting upload path -> lists all impacted objects
    disc_rep = analyze_cybersecurity(graph, disconnected_upload_flows=["dflow:sec_upload"])
    assert any(i["issue_type"] == "missing_idps_upload_path" for i in disc_rep["issues"])
    impact = disc_rep["idps_pipelines"][0]["upload_disconnect_impact"]
    assert "asset:idps_logs" in impact["impacted_assets"]
    assert "csg:idps_integrity" in impact["impacted_goals"]
    assert set(impact["impacted_sensors"]) == {"ecu:gw", "ecu:adas", "ecu:info", "ecu:tbox"}

    # SEC01-AC2 & AC4: Unpolicied cross-zone flow, rule conflict, missing receiver, E2E != auth
    _write(
        root,
        "security/bad.yaml",
        """
access_rules:
  - id: srule:deny_conflict
    name: Conflicting Deny Rule
    source_zone_ref: szone:core
    target_zone_ref: szone:external
    protocol: TLS
    port_or_can_id: 8444
    action: deny
    priority: 10
security_data_flows:
  - id: dflow:unpolicied_cross
    source_ref: ecu:info
    target_ref: ecu:adas
    protocol: UDP
    port_or_can_id: 9999
    e2e_only: true
idps_pipelines:
  - id: idps:broken_receiver
    sensor_ecu_refs: [ecu:gw]
    correlator_ecu_ref: ecu:sec
    upload_ecu_ref: ecu:tbox
    event_flow_refs: []
    upload_flow_refs: [dflow:sec_upload]
""",
    )
    bad_graph, errs2 = build_graph(load_project(root))
    assert errs2 == []
    sec_findings = [
        f
        for f in create_default_engine(bad_graph.config).run(bad_graph)
        if f.rule_id == "DRC-SEC-001"
    ]
    issue_types = {f.field for f in sec_findings}
    assert {
        "unpolicied_cross_zone_flow",
        "conflicting_access_rules",
        "missing_idps_receiver",
        "e2e_not_authentication",
    } <= issue_types
