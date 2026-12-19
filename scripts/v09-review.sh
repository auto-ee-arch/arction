#!/bin/sh
# Run in the dev Compose service after production web & studio builds.
# Verifies Arction v0.9 live Desktop Studio & Web Explorer 2.6.0 UI with screenshots.
set -eu
cd /workspace
test -f /ee-arch-example1/arction.yaml
test -f src/desktop/build/ui/studio.html
test -f src/web-explorer/dist/index.html

work=$(mktemp -d)
cleanup() {
  if [ -n "${http_pid:-}" ]; then kill "$http_pid" 2>/dev/null || true; fi
  if [ -n "${x_pid:-}" ]; then kill "$x_pid" 2>/dev/null || true; fi
  rm -rf "$work"
}
trap cleanup EXIT

if [ -z "${DISPLAY:-}" ]; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y --no-install-recommends nodejs chromium libgtk-3-0 libgbm1 \
    libasound2t64 libnss3 xvfb fonts-liberation fonts-noto-cjk fonts-dejavu-core fonts-noto-core
  export DISPLAY=:79
  Xvfb "$DISPLAY" -screen 0 1680x1050x24 -nolisten tcp &
  x_pid=$!
  sleep 1
fi

# Create a disposable, rich Schema 1.6 fixture exercising BOM cost & unknown prices,
# Pareto multi-objective optimization, ReqIF 1.2 retention, 3-way merge, and offline OTA interlocks.
python - "$work/schema16-demo" <<'PY'
import sys
from pathlib import Path

root = Path(sys.argv[1])
def write(rel: str, text: str) -> None:
    p = root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text.lstrip(), encoding="utf-8")

write("arction.yaml", """
project_name: Arction v0.9 Reference Vehicle (Schema 1.6)
schema_version: '1.6'
release_policy:
  maturity_stage: concept
""")

write("requirements/reqs.yaml", """
requirements:
  - id: REQ-AEB-001
    title: AEB Emergency Braking
    description: AEB must initiate emergency braking within 150ms.
    asil: ASIL_D
    external_id: EXT-REQ-001
    external_source: requirements.reqif
    external_type: SystemRequirement
  - id: REQ-DIAG-003
    title: Legacy Diagnostic Log Retention
    description: Retain freeze frame logs on power cycle.
    asil: QM
    external_id: EXT-REQ-003
    external_source: requirements.reqif
    external_type: SystemRequirement
""")

write("functional/functions.yaml", """
functions:
  - id: fn:aeb
    name: Automatic Emergency Braking
    asil: ASIL_D
    req_refs: [REQ-AEB-001]
    component_refs: [comp:aeb_sensor, comp:aeb_ctrl]
  - id: fn:diag_telemetry
    name: Diagnostic Telemetry
    asil: QM
    req_refs: [REQ-DIAG-003]
    component_refs: [comp:diag_agent]
logical_components:
  - id: comp:aeb_sensor
    name: AEB Radar Fusion SWC
    asil: ASIL_B
    wcet_ms: 4.0
    period_ms: 20.0
    req_refs: [REQ-AEB-001]
    outputs:
      - name: brake_cmd
        interface_ref: sig:brake_cmd
  - id: comp:aeb_ctrl
    name: AEB Brake Controller SWC
    asil: ASIL_D
    wcet_ms: 5.0
    period_ms: 20.0
    req_refs: [REQ-AEB-001]
    inputs:
      - name: brake_cmd
        interface_ref: sig:brake_cmd
  - id: comp:diag_agent
    name: Diagnostic Telemetry SWC
    asil: QM
    wcet_ms: 2.0
    period_ms: 50.0
    req_refs: [REQ-DIAG-003]
functional_chains:
  - id: fc:aeb_chain
    name: AEB Sense-to-Brake Chain
    asil: ASIL_D
    e2e_latency_budget_ms: 80.0
    req_refs: [REQ-AEB-001]
    steps:
      - from: comp:aeb_sensor.out.brake_cmd
        to: comp:aeb_ctrl.in.brake_cmd
        interface: sig:brake_cmd
state_machines:
  - id: sm:ota_flow
    name: Offline OTA Flashing Lifecycle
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
      - from: verifying
        to: idle
      - from: ready_to_flash
        to: aborted
      - from: aborted
        to: idle
      - from: flashing
        to: rollback
      - from: rollback
        to: recovered
      - from: recovered
        to: idle
""")

write("interfaces/comm.yaml", """
signals:
  - id: sig:brake_cmd
    datatype: uint16
    bit_length: 16
  - id: sig:ota_status
    datatype: uint8
    bit_length: 8
frames:
  - id: frm:brake_cmd
    bus_type: CAN_FD
    can_id: 0x120
    dlc: 8
    send_type: cyclic
    cycle_time_ms: 10.0
    signals:
      - signal_ref: sig:brake_cmd
        start_bit: 0
dids:
  - id: diag:ota.status
    name: OTA Campaign Status
    did: 0xF195
    data_length_bytes: 4
    signal_refs: [sig:ota_status]
diagnostic_services:
  - id: uds:read_ota
    name: ReadDataByIdentifier
    sid: 0x22
    did_refs: [diag:ota.status]
""")

write("topology/hw.yaml", """
bom_catalog:
  - id: bom:gw_soc
    name: Central Gateway SoC Module
    part_number: GW-SOC-2026
    part_version: B1
    category: ecu
    unit_cost: 125.0
    currency: USD
    weight_g: 420.0
    shared_unit: true
    estimate_source: supplier_quote
  - id: bom:adas_soc
    name: ADAS Domain Compute Module
    part_number: ADAS-HPC-900
    part_version: A2
    category: ecu
    unit_cost: 340.0
    currency: USD
    weight_g: 680.0
    shared_unit: false
    estimate_source: supplier_quote
  - id: bom:brake_mcu
    name: ASIL-D Brake Actuator MCU
    part_number: BRK-MCU-D4
    part_version: C1
    category: ecu
    unit_cost: 68.5
    currency: USD
    weight_g: 210.0
    shared_unit: false
    estimate_source: supplier_quote
  - id: bom:can_xcvr
    name: CAN-FD Transceiver IC
    part_number: TJA1044GT
    category: transceiver
    unit_cost: 2.25
    currency: USD
    weight_g: 4.0
    shared_unit: false
    estimate_source: catalog
  - id: bom:eth_phy_tbd
    name: 1000BASE-T1 Automotive PHY (Price TBD)
    part_number: PHY-1000T1-TBD
    category: transceiver
    unit_cost: null
    currency: USD
    weight_g: 8.0
    shared_unit: false
    estimate_source: unknown
ecus:
  - id: ecu:gw
    name: Central Gateway
    ecu_type: CENTRAL_COMPUTE
    asil_capability: ASIL_D
    os_platform: AUTOSAR_AP
    weight_g: 450
    wire_length_m: 2.5
    bom_refs: [bom:gw_soc, bom:can_xcvr]
    ethernet_ports:
      - name: eth1
        phy: 1000BASE-T1
        speed_mbps: 1000
        vlan_ids: [10]
  - id: ecu:adas
    name: ADAS Compute
    ecu_type: DOMAIN
    asil_capability: ASIL_D
    os_platform: AUTOSAR_AP
    weight_g: 700
    wire_length_m: 3.0
    bom_refs: [bom:adas_soc]
    ethernet_ports:
      - name: eth1
        phy: 1000BASE-T1
        speed_mbps: 1000
        vlan_ids: [10]
  - id: ecu:brake
    name: Brake Actuator ECU
    ecu_type: ACTUATOR
    asil_capability: ASIL_D
    os_platform: AUTOSAR_CP
    weight_g: 260
    wire_length_m: 1.5
    bom_refs: [bom:brake_mcu, bom:can_xcvr]
  - id: ecu:tbox
    name: Telematics T-Box
    ecu_type: DOMAIN
    asil_capability: QM
    os_platform: LINUX
    weight_g: 180
    wire_length_m: 2.0
networks:
  - id: bus:can_motion
    name: MotionCANFD
    bus_type: CAN_FD
    bitrate_bps: 500000
    data_bitrate_bps: 2000000
    nodes: [ecu:gw, ecu:adas, ecu:brake, ecu:tbox]
    wire_length_m: 8.5
    wire_cross_section_mm2: 0.5
    bom_refs: [bom:can_xcvr]
  - id: bus:eth_backbone
    name: EthBackbone
    bus_type: AUTOMOTIVE_ETHERNET
    bitrate_bps: 1000000000
    vlan_id: 10
    modeling_stage: physical
    nodes: [ecu:gw, ecu:adas]
    wire_length_m: 12.0
    wire_cross_section_mm2: 0.35
    bom_refs: [bom:eth_phy_tbd, bom:gw_soc]
ethernet_links:
  - id: link:gw_adas
    name: Gateway to ADAS Link
    a: { ecu_ref: ecu:gw, port: eth1 }
    b: { ecu_ref: ecu:adas, port: eth1 }
    speed_mbps: 1000
    wire_length_m: 4.5
    wire_cross_section_mm2: 0.35
    bom_refs: [bom:eth_phy_tbd]
""")

write("deployment/deploy.yaml", """
software_allocations:
  - id: alloc:aeb_sensor
    name: AEB Sensor Alloc
    component_ref: comp:aeb_sensor
    ecu_ref: ecu:adas
    partition: asil_b_app
  - id: alloc:aeb_ctrl
    name: AEB Ctrl Alloc
    component_ref: comp:aeb_ctrl
    ecu_ref: ecu:brake
    partition: asil_d_app
  - id: alloc:diag_agent
    name: Diag Agent Alloc
    component_ref: comp:diag_agent
    ecu_ref: ecu:tbox
    partition: qm_app
communication_bindings:
  - id: bind:brake_cmd
    frame_binding:
      frame_ref: frm:brake_cmd
      bus_ref: bus:can_motion
      tx_ecu_ref: ecu:adas
      rx_ecu_refs: [ecu:brake]
diagnostic_paths:
  - id: dpath:local_ota
    name: Local OBD Tester to Gateway
    requester_ecu_ref: ecu:tbox
    target_ecu_ref: ecu:gw
    request_bus_refs: [bus:can_motion]
    response_bus_refs: [bus:can_motion]
    tx_address: '0x7E0'
    rx_address: '0x7E8'
    service_refs: [uds:read_ota]
""")

write("security/cyber.yaml", """
security_zones:
  - id: szone:external
    name: External Telematics Zone
    ecu_refs: [ecu:tbox]
    trust_level: untrusted
  - id: szone:core
    name: Vehicle Core Zone
    ecu_refs: [ecu:gw, ecu:adas, ecu:brake]
    bus_refs: [bus:eth_backbone, bus:can_motion]
    trust_level: high
trust_boundaries:
  - id: tbound:ext_core
    name: External-Core Gateway Boundary
    zone_a_ref: szone:external
    zone_b_ref: szone:core
    gateway_ecu_refs: [ecu:gw]
security_controls:
  - id: sctrl:ota_sig
    name: Ed25519 Signed OTA Package Verification
    control_type: authentication
    protected_refs: [ecu:gw, ecu:adas, ecu:brake]
    status: verified
ota_campaigns:
  - id: ota:q4_vehicle_update
    name: Q4 2026 Core & ADAS OTA Campaign
    master_ecu_ref: ecu:gw
    downloader_ecu_ref: ecu:tbox
    state_machine_ref: sm:ota_flow
    diagnostic_interlock_path_refs: [dpath:local_ota]
    packages:
      - target_ecu_ref: ecu:gw
        target_version: 3.0.0
        depends_on_ecu_refs: []
        rollback_supported: true
        power_loss_recovery_state: rollback
        signature_control_ref: sctrl:ota_sig
      - target_ecu_ref: ecu:adas
        target_version: 2.1.0
        depends_on_ecu_refs: [ecu:gw]
        rollback_supported: true
        power_loss_recovery_state: rollback
        signature_control_ref: sctrl:ota_sig
      - target_ecu_ref: ecu:brake
        target_version: 1.4.0
        depends_on_ecu_refs: [ecu:adas]
        rollback_supported: true
        power_loss_recovery_state: recovered
        signature_control_ref: sctrl:ota_sig
    transition_conditions:
      - from_state: ready_to_flash
        to_state: flashing
        requires_park_confirmed: true
        requires_driver_consent: true
        blocks_if_diag_active: true
""")
PY

arction ci-validate "$work/schema16-demo" --policy concept

if [ -n "${ARCTION_SCREENSHOTS:-}" ]; then mkdir -p "$ARCTION_SCREENSHOTS"; fi
cd src/desktop
timeout 180s node v09-smoke.cjs studio-v09 "$work/schema16-demo"
timeout 120s node v09-smoke.cjs studio-compat /ee-arch-example1

# Export disposable Web Explorer 2.6.0 portal mounted under /arction/
mkdir -p "$work/srv-schema16"
cp -r ../web-explorer/dist "$work/srv-schema16/arction"
python - "$work/schema16-demo" "$work/srv-schema16/arction/data" <<'PY'
import sys
from pathlib import Path
from arction.exporters.graph_json import export_portal_data

export_portal_data(Path(sys.argv[1]), Path(sys.argv[2]), max_tags=0)
PY

python -m http.server 8919 --bind 127.0.0.1 --directory "$work/srv-schema16" >"$work/http.log" 2>&1 &
http_pid=$!
sleep 1
timeout 120s node v09-smoke.cjs web http://127.0.0.1:8919/arction/
