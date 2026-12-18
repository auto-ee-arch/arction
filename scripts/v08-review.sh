#!/bin/sh
# Run in the dev Compose service after production web & studio builds.
# Verifies Arction v0.8 live Desktop Studio & Web Explorer 2.5.0 UI with screenshots.
set -eu
cd /workspace
test -f /ee-arch-example1/arction.yaml
test -f src/desktop/build/ui/studio.html
test -f src/web-explorer/dist/index.html

work=$(mktemp -d)
cleanup() {
  if [ -n "${http_pid:-}" ]; then kill "$http_pid" 2>/dev/null || true; fi
  if [ -n "${http_pid2:-}" ]; then kill "$http_pid2" 2>/dev/null || true; fi
  if [ -n "${x_pid:-}" ]; then kill "$x_pid" 2>/dev/null || true; fi
  rm -rf "$work"
}
trap cleanup EXIT

if [ -z "${DISPLAY:-}" ]; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y --no-install-recommends nodejs chromium libgtk-3-0 libgbm1 \
    libasound2t64 libnss3 xvfb fonts-liberation fonts-noto-cjk fonts-dejavu-core fonts-noto-core
  export DISPLAY=:78
  Xvfb "$DISPLAY" -screen 0 1680x1050x24 -nolisten tcp &
  x_pid=$!
  sleep 1
fi

# Create a disposable, rich Schema 1.5 fixture exercising PDU/NM, SOA instances,
# Ethernet QoS/TSN + OTA burst + failover, offline UDS diagnostics, and 4-source IDPS.
python - "$work/schema15-demo" <<'PY'
import sys
from pathlib import Path

root = Path(sys.argv[1])
def write(rel: str, text: str) -> None:
    p = root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text.lstrip(), encoding="utf-8")

write("arction.yaml", """
project_name: Arction v0.8 Reference Vehicle (Schema 1.5)
schema_version: '1.5'
""")

write("functional/functions.yaml", """
functions:
  - id: fn:adas_perception
    name: ADAS Camera Perception
    asil: ASIL_B
  - id: fn:torque_control
    name: Vehicle Torque Control
    asil: ASIL_D
  - id: fn:idps_monitoring
    name: Vehicle IDPS Telemetry
    asil: QM
""")

write("interfaces/comm.yaml", """
signals:
  - id: sig:torque_req
    datatype: uint16
    bit_length: 16
  - id: sig:brake_pressure
    datatype: uint16
    bit_length: 16
pdus:
  - id: pdu:torque_ctrl
    name: TorqueCtrlPdu
    signal_refs: [sig:torque_req]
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
  - id: pdu:brake_status
    name: BrakeStatusPdu
    signal_refs: [sig:brake_pressure]
    length_bytes: 8
    rx_timeout_ms: 50.0
    mode_triggers:
      run:
        trigger_type: cyclic
        cycle_time_ms: 10.0
        active_in_sleep: false
      diagnostic:
        trigger_type: cyclic
        cycle_time_ms: 50.0
        active_in_sleep: false
frames:
  - id: frm:torque
    bus_type: CAN_FD
    can_id: 0x110
    dlc: 8
    send_type: cyclic
    cycle_time_ms: 20.0
    pdu_refs: [pdu:torque_ctrl]
  - id: frm:brake
    bus_type: CAN_FD
    can_id: 0x112
    dlc: 8
    send_type: cyclic
    cycle_time_ms: 10.0
    pdu_refs: [pdu:brake_status]
services:
  - id: svc:vehicle_motion
    name: VehicleMotionService
    service_id: 0x2001
    major_version: 2
    minor_version: 1
    events:
      - name: wheel_speed
        event_id: 0x8001
        eventgroup_id: 10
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
""")

write("topology/hw.yaml", """
ecus:
  - id: ecu:gw
    name: Central Gateway
    ecu_type: CENTRAL_COMPUTE
    asil_capability: ASIL_D
    os_platform: AUTOSAR_AP
    ip_address: 10.1.0.1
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
  - id: ecu:adas
    name: ADAS Compute
    ecu_type: DOMAIN
    asil_capability: ASIL_D
    os_platform: AUTOSAR_AP
    ip_address: 10.1.0.2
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
  - id: ecu:info
    name: Infotainment
    ecu_type: DOMAIN
    asil_capability: QM
    os_platform: LINUX
    ip_address: 10.1.0.3
    ethernet_ports:
      - name: eth1
        phy: 1000BASE-T1
        speed_mbps: 1000
        vlan_ids: [20]
  - id: ecu:tbox
    name: T-Box Telematics
    ecu_type: DOMAIN
    asil_capability: QM
    os_platform: LINUX
    ip_address: 10.1.0.4
  - id: ecu:sec
    name: Security Controller
    ecu_type: DOMAIN
    asil_capability: QM
    os_platform: AUTOSAR_CP
    ip_address: 10.1.0.5
  - id: ecu:obd_tester
    name: Local DoIP Tester
    ecu_type: DOMAIN
    asil_capability: QM
    os_platform: LINUX
  - id: ecu:bms
    name: Battery Management
    ecu_type: DOMAIN
    asil_capability: ASIL_C
    os_platform: AUTOSAR_CP
  - id: ecu:brake
    name: Brake Actuator
    ecu_type: ACTUATOR
    asil_capability: ASIL_D
    os_platform: AUTOSAR_CP
networks:
  - id: bus:motion
    name: MotionCANFD
    bus_type: CAN_FD
    bitrate_bps: 500000
    data_bitrate_bps: 2000000
    nodes: [ecu:gw, ecu:bms, ecu:brake]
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
  - id: bus:diag_eth
    name: DiagEth
    bus_type: AUTOMOTIVE_ETHERNET
    bitrate_bps: 100000000
    vlan_id: 50
    modeling_stage: logical
    nodes: [ecu:obd_tester, ecu:tbox, ecu:gw, ecu:sec, ecu:info, ecu:adas]
nm_clusters:
  - id: nm:motion
    name: MotionNM
    bus_ref: bus:motion
    states: [sleep, run, diagnostic]
    sleep_allowed_pdu_refs: []
    wake_ecu_refs: [ecu:gw]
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
""")

write("deployment/deploy.yaml", """
communication_bindings:
  - id: bind:torque
    frame_binding:
      frame_ref: frm:torque
      bus_ref: bus:motion
      tx_ecu_ref: ecu:gw
      rx_ecu_refs: [ecu:brake]
  - id: bind:brake
    frame_binding:
      frame_ref: frm:brake
      bus_ref: bus:motion
      tx_ecu_ref: ecu:brake
      rx_ecu_refs: [ecu:gw]
service_endpoints:
  - id: ep:motion_1
    ecu_ref: ecu:gw
    bus_ref: bus:diag_eth
    vlan_id: 50
    protocol: UDP
    ip_address: 10.1.0.1
    port: 30501
  - id: ep:motion_2
    ecu_ref: ecu:adas
    bus_ref: bus:diag_eth
    vlan_id: 50
    protocol: UDP
    ip_address: 10.1.0.2
    port: 30502
  - id: ep:info_sub
    ecu_ref: ecu:info
    bus_ref: bus:diag_eth
    vlan_id: 50
    protocol: UDP
    ip_address: 10.1.0.3
    port: 30601
service_instances:
  - id: svci:motion_primary
    service_ref: svc:vehicle_motion
    instance_id: 1
    major_version: 2
    minor_version: 1
    provider_ecu_ref: ecu:gw
    provider_endpoint_ref: ep:motion_1
    consumers:
      - consumer_ecu_ref: ecu:info
        consumer_endpoint_ref: ep:info_sub
        subscribed_eventgroup_ids: [10]
  - id: svci:motion_secondary
    service_ref: svc:vehicle_motion
    instance_id: 2
    major_version: 2
    minor_version: 1
    provider_ecu_ref: ecu:adas
    provider_endpoint_ref: ep:motion_2
    consumers: []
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
    request_bus_refs: [bus:diag_eth, bus:motion]
    response_bus_refs: [bus:motion, bus:diag_eth]
    allowed_sessions: [default, extended]
    authorized_security_level: 2
    service_refs: [uds:read_did, uds:clear_dtc]
  - id: dpath:remote_bms
    name: Remote T-Box to BMS
    access_kind: remote
    requester_ecu_ref: ecu:tbox
    target_ecu_ref: ecu:bms
    gateway_ecu_refs: [ecu:gw]
    transport: DoIP
    tx_address: 0x0E81
    rx_address: 0x0E89
    request_bus_refs: [bus:diag_eth, bus:motion]
    response_bus_refs: []
    allowed_sessions: [default]
    authorized_security_level: 0
    service_refs: [uds:clear_dtc]
""")

write("security/cyber.yaml", """
security_zones:
  - id: szone:external
    name: External Zone
    ecu_refs: [ecu:tbox, ecu:info]
    trust_level: untrusted
  - id: szone:core
    name: Vehicle Core Zone
    ecu_refs: [ecu:gw, ecu:adas, ecu:sec, ecu:bms, ecu:brake]
    bus_refs: [bus:backbone, bus:motion]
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
    bus_refs: [bus:diag_eth]
    protocol: TLS
    port_or_can_id: 8443
    auth_control_refs: [sctrl:mtls]
  - id: dflow:adas_sec
    source_ref: ecu:adas
    target_ref: ecu:sec
    asset_refs: [asset:idps_logs]
    bus_refs: [bus:diag_eth]
    protocol: TLS
    port_or_can_id: 8443
    auth_control_refs: [sctrl:mtls]
  - id: dflow:info_sec
    source_ref: ecu:info
    target_ref: ecu:sec
    asset_refs: [asset:idps_logs]
    bus_refs: [bus:diag_eth]
    protocol: TLS
    port_or_can_id: 8443
    auth_control_refs: [sctrl:mtls]
  - id: dflow:tbox_sec
    source_ref: ecu:tbox
    target_ref: ecu:sec
    asset_refs: [asset:idps_logs]
    bus_refs: [bus:diag_eth]
    protocol: TLS
    port_or_can_id: 8443
    auth_control_refs: [sctrl:mtls]
  - id: dflow:sec_upload
    source_ref: ecu:sec
    target_ref: ecu:tbox
    asset_refs: [asset:idps_logs]
    bus_refs: [bus:diag_eth]
    protocol: TLS
    port_or_can_id: 8444
    auth_control_refs: [sctrl:mtls]
  - id: dflow:unpolicied_e2e
    source_ref: ecu:info
    target_ref: ecu:adas
    protocol: UDP
    port_or_can_id: 9999
    e2e_only: true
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
""")
PY

if [ -n "${ARCTION_SCREENSHOTS:-}" ]; then mkdir -p "$ARCTION_SCREENSHOTS"; fi
cd src/desktop
timeout 180s node v08-smoke.cjs studio-ux08 /ee-arch-example1
timeout 180s node v08-smoke.cjs studio-v08 "$work/schema15-demo"

# Export disposable Web Explorer 2.5.0 portals mounted under /arction/ (matching Vite base path)
mkdir -p "$work/srv-example1" "$work/srv-schema15"
cp -r ../web-explorer/dist "$work/srv-example1/arction"
cp -r /ee-arch-example1 "$work/example1-copy"
rm -rf "$work/example1-copy/.git"
arction portal-data "$work/example1-copy" --out "$work/srv-example1/arction/data" --max-tags 0

cp -r ../web-explorer/dist "$work/srv-schema15/arction"
python - "$work/schema15-demo" "$work/srv-schema15/arction/data" <<'PY'
import sys
from pathlib import Path
from arction.exporters.graph_json import export_portal_data

export_portal_data(Path(sys.argv[1]), Path(sys.argv[2]), max_tags=0)
PY

python -m http.server 8908 --bind 127.0.0.1 --directory "$work/srv-example1" >"$work/http1.log" 2>&1 &
http_pid=$!
python -m http.server 8909 --bind 127.0.0.1 --directory "$work/srv-schema15" >"$work/http2.log" 2>&1 &
http_pid2=$!
sleep 1
timeout 120s node v08-smoke.cjs web http://127.0.0.1:8908/arction/ http://127.0.0.1:8909/arction/
