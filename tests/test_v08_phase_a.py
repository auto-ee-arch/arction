"""Arction v0.8 Phase A tests: Schema 1.5, security/ layer, and migration (ADR 0044)."""

from __future__ import annotations

import json
import shutil
from pathlib import Path

import pytest
from pydantic import TypeAdapter, ValidationError
from typer.testing import CliRunner

from arction.cli import app
from arction.core.graph import build_graph
from arction.core.loader import (
    DEFAULT_SCHEMA_VERSION,
    LAYER_SPECS,
    MAX_SUPPORTED_SCHEMA_VERSION,
    SUPPORTED_SCHEMA_VERSIONS,
    export_json_schemas,
    is_future_schema_version,
    is_native_architecture_schema,
    load_project,
)
from arction.core.slicer import slice_project_variant
from arction.editor import documents
from arction.editor.migration import apply_migration, preview_migration
from arction.editor.persistence import Store, read_sources
from arction.editor.session import ProjectSession
from arction.initialize import initialize_project
from arction.schema.common import (
    CyberAssetId,
    CybersecurityGoalId,
    DiagnosticPathId,
    DiagnosticServiceId,
    EthernetFlowId,
    IdpsPipelineId,
    NmClusterId,
    PduId,
    SecurityAccessRuleId,
    SecurityControlId,
    SecurityDataFlowId,
    SecurityZoneId,
    ServiceEndpointId,
    ServiceInstanceId,
    ThreatScenarioId,
    TrustBoundaryId,
)
from arction.schema.security import SecurityFile, SecurityZone

EXAMPLE1_DIR = Path("/ee-arch-example1")
runner = CliRunner()


def _write(root: Path, rel: str, content: str) -> None:
    target = root / rel
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(content, encoding="utf-8")


def _schema_1_5_fixture(root: Path) -> Path:
    """Create a complete Schema 1.5 project exercising all new collections and security/."""
    _write(
        root,
        "arction.yaml",
        "project_name: Vehicle15\nschema_version: '1.5'\ndefault_variant: base\n",
    )
    _write(
        root,
        "variants/variants.yaml",
        """
features:
  - id: has_remote_diag
    description: Remote Diagnostics
    type: bool
    default: true
variants:
  - id: base
    name: Base Trim
    features:
      has_remote_diag: false
  - id: high
    name: High Trim
    features:
      has_remote_diag: true
""",
    )
    _write(
        root,
        "requirements/reqs.yaml",
        """
requirements:
  - id: REQ-NET-001
    title: Communication Contract
    description: Vehicle networks meet latency and security requirements.
""",
    )
    _write(
        root,
        "interfaces/comms.yaml",
        """
signals:
  - id: sig:motion.torque_req
    datatype: uint16
    bit_length: 16
  - id: sig:motion.alive_cnt
    datatype: uint8
    bit_length: 4
pdus:
  - id: pdu:motion.ctrl
    name: MotionCtrlPdu
    signal_refs:
      - sig:motion.torque_req
    length_bytes: 8
    alive_counter_signal_ref: sig:motion.alive_cnt
    update_bit_position: 7
    rx_timeout_ms: 50
    mode_triggers:
      run:
        trigger_type: cyclic
        cycle_time_ms: 10
        active_in_sleep: false
      sleep:
        trigger_type: event
        min_debounce_ms: 500
        active_in_sleep: false
frames:
  - id: frm:motion_ctrl
    bus_type: CAN_FD
    can_id: 0x120
    dlc: 8
    send_type: cyclic
    cycle_time_ms: 10
    pdu_refs:
      - pdu:motion.ctrl
services:
  - id: svc:vehicle_motion
    name: VehicleMotion
    service_id: 0x1001
    major_version: 1
    minor_version: 0
    events:
      - name: torque_status
        event_id: 0x8001
        eventgroup_id: 1
dids:
  - id: diag:bms.soc
    name: Battery SOC
    did: 0xF190
    data_length_bytes: 4
dtcs:
  - id: diag:bms.overtemp
    name: BMS Overtemperature
    dtc_code: P0A80
diagnostic_services:
  - id: uds:read_did
    name: ReadDataByIdentifier
    sid: 0x22
    required_sessions: [default, extended]
    required_security_level: 0
    did_refs: [diag:bms.soc]
  - id: uds:clear_dtc
    name: ClearDiagnosticInformation
    sid: 0x14
    required_sessions: [extended]
    required_security_level: 1
    dtc_refs: [diag:bms.overtemp]
""",
    )
    _write(
        root,
        "topology/hw.yaml",
        """
ecus:
  - id: ecu:gw
    name: Central Gateway
    ecu_type: CENTRAL_COMPUTE
    asil_capability: ASIL_D
    os_platform: AUTOSAR_AP
    ip_address: 10.0.0.1
    ethernet_ports:
      - name: eth1
        phy: 1000BASE-T1
        speed_mbps: 1000
        vlan_ids: [10, 20]
        time_sync_role: master
        queues:
          - pcp: 5
            priority: 5
            bandwidth_budget_mbps: 200
            shaper: cbs
  - id: ecu:bms
    name: BMS
    ecu_type: DOMAIN
    asil_capability: ASIL_C
    os_platform: AUTOSAR_CP
    ip_address: 10.0.0.2
    ethernet_ports:
      - name: eth1
        phy: 1000BASE-T1
        speed_mbps: 1000
        vlan_ids: [10]
        time_sync_role: slave
  - id: ecu:tbox
    name: T-Box
    ecu_type: DOMAIN
    asil_capability: QM
    os_platform: LINUX
    ip_address: 10.0.0.3
  - id: ecu:sec
    name: Security Controller
    ecu_type: DOMAIN
    asil_capability: QM
    os_platform: AUTOSAR_CP
    ip_address: 10.0.0.4
networks:
  - id: bus:eth_backbone
    name: Backbone Ethernet
    bus_type: AUTOMOTIVE_ETHERNET
    bitrate_bps: 1000000000
    vlan_id: 10
    modeling_stage: physical
    nodes: [ecu:gw, ecu:bms]
    allowed_vlan_routers: [ecu:gw]
    tsn_schedule_defined: true
    failover_recovery_ms: 15.0
  - id: bus:motion_canfd
    name: MotionCANFD
    bus_type: CAN_FD
    bitrate_bps: 500000
    data_bitrate_bps: 2000000
    nodes: [ecu:gw, ecu:bms]
ethernet_links:
  - id: link:gw_bms
    name: GW to BMS
    a: { ecu_ref: ecu:gw, port: eth1 }
    b: { ecu_ref: ecu:bms, port: eth1 }
    speed_mbps: 1000
nm_clusters:
  - id: nm:motion_cluster
    name: Motion NM Cluster
    bus_ref: bus:motion_canfd
    states: [sleep, wake, run, diagnostic]
    sleep_allowed_pdu_refs: []
    wake_ecu_refs: [ecu:gw]
""",
    )
    _write(
        root,
        "deployment/deploy.yaml",
        """
communication_bindings:
  - id: bind:motion_ctrl
    frame_binding:
      frame_ref: frm:motion_ctrl
      bus_ref: bus:motion_canfd
      tx_ecu_ref: ecu:gw
      rx_ecu_refs: [ecu:bms]
service_endpoints:
  - id: ep:motion_primary
    name: Motion Primary Endpoint
    ecu_ref: ecu:gw
    bus_ref: bus:eth_backbone
    vlan_id: 10
    protocol: UDP
    ip_address: 10.0.0.1
    port: 30501
  - id: ep:motion_consumer
    name: Motion Consumer Endpoint
    ecu_ref: ecu:bms
    bus_ref: bus:eth_backbone
    vlan_id: 10
    protocol: UDP
    ip_address: 10.0.0.2
    port: 30502
service_instances:
  - id: svci:motion_1
    name: Motion Instance 1
    service_ref: svc:vehicle_motion
    instance_id: 1
    major_version: 1
    minor_version: 0
    provider_ecu_ref: ecu:gw
    provider_endpoint_ref: ep:motion_primary
    sd_offer: true
    consumers:
      - consumer_ecu_ref: ecu:bms
        consumer_endpoint_ref: ep:motion_consumer
        sd_find: true
        subscribed_eventgroup_ids: [1]
ethernet_flows:
  - id: ethflow:motion_cmd
    name: Motion Control Stream
    source_ecu_ref: ecu:gw
    dest_ecu_refs: [ecu:bms]
    vlan_id: 10
    pcp: 5
    nominal_mbps: 40.0
    burst_mbps: 60.0
    is_ota_burst: false
    requires_time_sync: true
    requires_tsn_schedule: true
diagnostic_paths:
  - id: dpath:local_bms
    name: Local DoIP to BMS
    access_kind: local
    requester_ecu_ref: ecu:gw
    target_ecu_ref: ecu:bms
    transport: DoIP
    tx_address: 0x0E80
    rx_address: 0x0E88
    request_bus_refs: [bus:eth_backbone]
    response_bus_refs: [bus:eth_backbone]
    allowed_sessions: [default, extended]
    authorized_security_level: 1
    service_refs: [uds:read_did, uds:clear_dtc]
  - id: dpath:remote_bms
    name: Remote T-Box to BMS
    access_kind: remote
    requester_ecu_ref: ecu:tbox
    target_ecu_ref: ecu:bms
    gateway_ecu_refs: [ecu:gw]
    transport: DoIP
    tx_address: 0x0E90
    rx_address: 0x0E98
    request_bus_refs: [bus:eth_backbone]
    response_bus_refs: [bus:eth_backbone]
    allowed_sessions: [default]
    authorized_security_level: 0
    service_refs: [uds:read_did]
    variants: "has_remote_diag"
""",
    )
    _write(
        root,
        "security/cyber.yaml",
        """
security_zones:
  - id: szone:external
    name: External Telematics Zone
    ecu_refs: [ecu:tbox]
    trust_level: untrusted
  - id: szone:vehicle_core
    name: Vehicle Core Zone
    ecu_refs: [ecu:gw, ecu:bms, ecu:sec]
    bus_refs: [bus:eth_backbone, bus:motion_canfd]
    trust_level: high
trust_boundaries:
  - id: tbound:ext_core
    name: Telematics Perimeter
    zone_a_ref: szone:external
    zone_b_ref: szone:vehicle_core
    gateway_ecu_refs: [ecu:gw]
access_rules:
  - id: srule:allow_idps_upload
    name: Allow IDPS Upload
    source_zone_ref: szone:vehicle_core
    target_zone_ref: szone:external
    protocol: TLS
    port_or_can_id: 8443
    action: allow
    priority: 10
    boundary_ref: tbound:ext_core
cyber_assets:
  - id: asset:motion_cmd
    name: Motion Control Command
    target_entity_refs: [frm:motion_ctrl]
    security_properties: [integrity, authenticity]
    cal_level: CAL3
security_controls:
  - id: sctrl:secoc_motion
    name: SecOC CMAC
    control_type: mac
    protected_refs: [frm:motion_ctrl]
    status: implemented
security_data_flows:
  - id: dflow:idps_gw_to_sec
    name: GW IDPS Events
    source_ref: ecu:gw
    target_ref: ecu:sec
    asset_refs: [asset:motion_cmd]
    bus_refs: [bus:eth_backbone]
    protocol: TLS
    auth_control_refs: [sctrl:secoc_motion]
  - id: dflow:idps_sec_upload
    name: Sec Upload to T-Box
    source_ref: ecu:sec
    target_ref: ecu:tbox
    asset_refs: [asset:motion_cmd]
    bus_refs: [bus:eth_backbone]
    protocol: TLS
    port_or_can_id: 8443
    auth_control_refs: [sctrl:secoc_motion]
threat_scenarios:
  - id: threat:spoof_motion
    name: Motion Command Spoofing
    asset_refs: [asset:motion_cmd]
    attack_vector: compromised_telematics
    impact_rating: severe
    feasibility_rating: medium
    risk_level: high
    cal_level: CAL3
cybersecurity_goals:
  - id: csg:authentic_motion
    name: Ensure Authentic Motion Commands
    threat_refs: [threat:spoof_motion]
    cal_level: CAL3
    control_refs: [sctrl:secoc_motion]
idps_pipelines:
  - id: idps:vehicle_ids
    name: Vehicle IDPS
    sensor_ecu_refs: [ecu:gw]
    correlator_ecu_ref: ecu:sec
    upload_ecu_ref: ecu:tbox
    event_flow_refs: [dflow:idps_gw_to_sec]
    upload_flow_refs: [dflow:idps_sec_upload]
    asset_refs: [asset:motion_cmd]
""",
    )
    return root


def test_schema_1_5_version_bounds_and_init(tmp_path: Path) -> None:
    assert SUPPORTED_SCHEMA_VERSIONS == ("1.0", "1.1", "1.2", "1.3", "1.4", "1.5", "1.6")
    assert MAX_SUPPORTED_SCHEMA_VERSION == "1.6"
    assert DEFAULT_SCHEMA_VERSION == "1.6"
    for native in ("1.2", "1.3", "1.4", "1.5", "1.6"):
        assert is_native_architecture_schema(native) is True
    assert is_future_schema_version("1.6") is False
    assert is_future_schema_version("1.7") is True

    root = initialize_project(tmp_path / "FreshProject")
    assert (root / "security").is_dir()
    loaded = load_project(root)
    assert loaded.config.schema_version == "1.6"
    assert loaded.errors == []


def test_schema_1_5_typed_ids_collision_free() -> None:
    pairs = [
        (PduId, "pdu:motion.ctrl", "frm:motion.ctrl"),
        (NmClusterId, "nm:can_cluster", "bus:can_cluster"),
        (ServiceInstanceId, "svci:motion.v1", "svc:motion.v1"),
        (ServiceEndpointId, "ep:gw.eth1", "ecu:gw"),
        (EthernetFlowId, "ethflow:adas.cam", "link:adas"),
        (DiagnosticServiceId, "uds:clear_dtc", "diag:clear_dtc"),
        (DiagnosticPathId, "dpath:local.bms", "diag:bms"),
        (SecurityZoneId, "szone:core", "ecu:core"),
        (TrustBoundaryId, "tbound:ext_core", "szone:ext_core"),
        (SecurityAccessRuleId, "srule:allow_tls", "tbound:allow_tls"),
        (CyberAssetId, "asset:bms_cmd", "sig:bms_cmd"),
        (SecurityDataFlowId, "dflow:idps.ev", "ethflow:idps.ev"),
        (ThreatScenarioId, "threat:spoof", "haz:spoof"),
        (CybersecurityGoalId, "csg:auth", "sg:auth"),
        (SecurityControlId, "sctrl:secoc", "smech:secoc"),
        (IdpsPipelineId, "idps:main", "sctrl:main"),
    ]
    for typ, valid, invalid in pairs:
        adapter = TypeAdapter(typ)
        assert adapter.validate_python(valid) == valid
        with pytest.raises(ValidationError):
            adapter.validate_python(invalid)


def test_security_layer_isolation_and_schemas(tmp_path: Path) -> None:
    assert any(spec.directory == "security" for spec in LAYER_SPECS)
    assert "security_zones" in documents.LAYERS
    assert documents.LAYERS["idps_pipelines"] == "security"
    assert "security" in documents.NATIVE_SCHEMAS

    # ISO/SAE 21434 security entities must NOT accept ISO 26262 `asil`.
    with pytest.raises(ValidationError):
        SecurityZone.model_validate({"id": "szone:a", "name": "A", "asil": "ASIL_D"})

    schemas = export_json_schemas(tmp_path / "schemas")
    sec_schema = next(p for p in schemas if p.name == "security.schema.json")
    data = json.loads(sec_schema.read_text(encoding="utf-8"))
    assert "security_zones" in data["properties"]
    assert "idps_pipelines" in data["properties"]
    assert SecurityFile.model_validate({}).security_zones == []


def test_schema_1_5_full_load_graph_and_variant_slicing(tmp_path: Path) -> None:
    root = _schema_1_5_fixture(tmp_path / "v15")
    loaded = load_project(root)
    assert loaded.errors == []
    assert len(loaded.pdus) == 1
    assert len(loaded.nm_clusters) == 1
    assert len(loaded.service_endpoints) == 2
    assert len(loaded.service_instances) == 1
    assert len(loaded.ethernet_flows) == 1
    assert len(loaded.diagnostic_services) == 2
    assert len(loaded.diagnostic_paths) == 2
    assert len(loaded.security_zones) == 2
    assert len(loaded.idps_pipelines) == 1

    graph, errors = build_graph(loaded)
    assert errors == []
    assert "pdu:motion.ctrl" in graph.pdus
    assert "idps:vehicle_ids" in graph.idps_pipelines
    assert graph.nx_graph.has_edge("frm:motion_ctrl", "pdu:motion.ctrl")
    assert graph.nx_graph.has_edge("svci:motion_1", "ep:motion_primary")
    assert graph.nx_graph.has_edge("idps:vehicle_ids", "dflow:idps_sec_upload")

    base_slice = slice_project_variant(loaded, "base")
    assert [d.id for d in base_slice.diagnostic_paths] == ["dpath:local_bms"]
    base_graph, base_errors = build_graph(base_slice)
    assert base_errors == []
    assert "dpath:local_bms" in base_graph.diagnostic_paths
    assert "dpath:remote_bms" not in base_graph.diagnostic_paths

    high_slice = slice_project_variant(loaded, "high")
    assert sorted(d.id for d in high_slice.diagnostic_paths) == [
        "dpath:local_bms",
        "dpath:remote_bms",
    ]


def test_schema_1_4_rejects_schema_1_5_content_with_upgrade_guidance(tmp_path: Path) -> None:
    root = _schema_1_5_fixture(tmp_path / "p14_with_15")
    _write(
        root,
        "arction.yaml",
        "project_name: P14\nschema_version: '1.4'\ndefault_variant: base\n",
    )
    loaded = load_project(root)
    ver_errors = [e for e in loaded.errors if e.code == "LOAD-SCHEMA-VERSION"]
    assert ver_errors
    assert all("1.5" in e.message for e in ver_errors)


def test_lossless_migration_1_4_to_1_5_and_chained_1_2_to_1_5_with_rollback(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # 1.4 -> 1.5 lossless & idempotent
    p14 = tmp_path / "p14"
    _write(
        p14,
        "arction.yaml",
        """
project_name: Safety14
schema_version: '1.4'
release_policy:
  maturity_stage: architecture
""",
    )
    _write(
        p14,
        "interfaces/if.yaml",
        """
signals:
  - id: sig:spd
    datatype: uint16
    bit_length: 16
frames:
  - id: frm:spd
    bus_type: CAN_FD
    can_id: 0x100
    dlc: 8
    send_type: cyclic
    cycle_time_ms: 10
    signals:
      - signal_ref: sig:spd
        start_bit: 0
""",
    )
    _write(
        p14,
        "safety/goals.yaml",
        """
safety_goals:
  - id: sg:brake
    title: Prevent unintended braking
    asil: ASIL_D
""",
    )
    plan = preview_migration(p14, target_version="1.5")
    assert (plan.from_version, plan.to_version) == ("1.4", "1.5")
    assert plan.blockers == []
    assert plan.changed_files == ["arction.yaml"]

    # Rollback verification on injected failure during commit
    before = read_sources(p14)

    def _boom(self: Store, base: dict[str, str], docs: dict[str, str], verify: object) -> None:
        raise RuntimeError("Injected migration write failure")

    monkeypatch.setattr(Store, "commit", _boom)
    with pytest.raises(RuntimeError, match="Injected"):
        apply_migration(plan, confirmed=True)
    assert read_sources(p14) == before
    monkeypatch.undo()

    backup = apply_migration(plan, confirmed=True)
    assert (backup / "manifest.sha256").is_file()
    loaded = load_project(p14)
    assert loaded.errors == []
    assert loaded.config.schema_version == "1.5"
    assert loaded.config.release_policy is not None
    assert loaded.frames[0].signals[0].signal_ref == "sig:spd"
    assert loaded.safety_goals[0].id == "sg:brake"
    assert preview_migration(p14, target_version="1.5").changed_files == []

    # Chained 1.2 -> 1.5 converts bitrate_kbps to bitrate_bps and bumps to 1.5
    p12 = tmp_path / "p12"
    _write(p12, "arction.yaml", "project_name: Legacy12\nschema_version: '1.2'\n")
    _write(
        p12,
        "topology/bus.yaml",
        """
networks:
  - id: bus:can1
    name: CAN1
    bus_type: CAN
    bitrate_kbps: 500
""",
    )
    res = runner.invoke(app, ["migrate", str(p12), "--target", "1.5", "--apply", "--yes"])
    assert res.exit_code == 0, res.output
    reloaded12 = load_project(p12)
    assert reloaded12.errors == []
    assert reloaded12.config.schema_version == "1.5"
    assert reloaded12.networks[0].bitrate_bps == 500_000
    assert reloaded12.networks[0].bitrate_kbps is None


def test_reg_014_future_schema_1_6_protected_readonly(tmp_path: Path) -> None:
    root = tmp_path / "future17"
    _write(root, "arction.yaml", "project_name: Future17\nschema_version: '1.7'\n")
    before = {p: p.read_bytes() for p in root.rglob("*") if p.is_file()}
    loaded = load_project(root)
    assert loaded.future_schema_version == "1.7"
    assert any(e.code == "LOAD-FUTURE-SCHEMA" for e in loaded.errors)
    session = ProjectSession(root)
    try:
        assert session.read_only is True
        with pytest.raises(ValueError, match="LOAD-FUTURE-SCHEMA"):
            session.call("project.save", {"version": session.version})
    finally:
        session.close()
    assert {p: p.read_bytes() for p in root.rglob("*") if p.is_file()} == before


def test_ee_arch_example1_copy_migrates_1_2_to_1_5_losslessly(tmp_path: Path) -> None:
    if not EXAMPLE1_DIR.is_dir():
        pytest.skip("/ee-arch-example1 not mounted")
    copy_dir = tmp_path / "ex1"
    shutil.copytree(EXAMPLE1_DIR, copy_dir, ignore=shutil.ignore_patterns(".git"))
    before_graph, _ = build_graph(load_project(copy_dir))
    ids_before = set(before_graph.nx_graph.nodes)

    plan = preview_migration(copy_dir, target_version="1.5")
    assert plan.blockers == []
    apply_migration(plan, confirmed=True)

    after_loaded = load_project(copy_dir)
    assert after_loaded.errors == []
    assert after_loaded.config.schema_version == "1.5"
    after_graph, _ = build_graph(after_loaded)
    assert set(after_graph.nx_graph.nodes) == ids_before
    assert preview_migration(copy_dir, target_version="1.5").changed_files == []
    assert load_project(EXAMPLE1_DIR).config.schema_version == "1.2"
