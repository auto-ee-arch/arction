"""Arction v0.9 Phase A tests: Schema 1.6 models, namespaces, loader, graph, slicer, migration."""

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
    MAX_SUPPORTED_SCHEMA_VERSION,
    SUPPORTED_SCHEMA_VERSIONS,
    export_json_schemas,
    is_future_schema_version,
    is_native_architecture_schema,
    load_project,
)
from arction.core.slicer import slice_ecu_graph, slice_project_variant
from arction.editor import documents
from arction.editor.migration import apply_migration, preview_migration
from arction.editor.persistence import Store, read_sources
from arction.editor.session import ProjectSession
from arction.initialize import initialize_project
from arction.schema.common import BomItemId, OtaCampaignId
from arction.schema.requirements import ExternalReqLink, RequirementStub
from arction.schema.security import OtaCampaign, OtaPackage, OtaTransitionCondition, SecurityFile
from arction.schema.topology import ECU, BomCatalogItem, NetworkBus, TopologyFile

runner = CliRunner()
EXAMPLE1_DIR = Path("/ee-arch-example1")


def _write(root: Path, rel: str, content: str) -> None:
    target = root / rel
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(content.lstrip("\n"), encoding="utf-8")


def _schema_1_6_fixture(root: Path) -> Path:
    _write(
        root,
        "arction.yaml",
        """
project_name: ArctionV09Fixture
schema_version: '1.6'
default_variant: base
""",
    )
    _write(
        root,
        "variants/variants.yaml",
        """
features:
  - id: ota_enabled
    type: bool
    default: true
variants:
  - id: base
    name: Base
    features:
      ota_enabled: false
  - id: high
    name: High
    features:
      ota_enabled: true
""",
    )
    _write(
        root,
        "requirements/reqs.yaml",
        """
requirements:
  - id: REQ-OTA-001
    title: Safe OTA Flashing
    asil: ASIL_B
    external_id: DOORS-REQ-1001
    external_source: doors_export.reqif
    external_type: SystemRequirement
    external_enum_values:
      Priority: High
      ReviewStatus: Approved
    external_relations:
      - relation_type: refines
        target_external_id: DOORS-REQ-1000
        target_req_ref: REQ-TOP-001
    external_deleted: false
  - id: REQ-TOP-001
    title: Vehicle Update Governance
    asil: ASIL_B
""",
    )
    _write(
        root,
        "functional/ota_sm.yaml",
        """
functions:
  - id: fn:ota_mgr
    name: OTA Manager
    req_refs: [REQ-OTA-001]
logical_components:
  - id: comp:ota_master
    name: OTA Master SWC
    req_refs: [REQ-OTA-001]
state_machines:
  - id: sm:ota_lifecycle
    name: OTA Lifecycle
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
      - from: flashing
        to: rollback
      - from: rollback
        to: recovered
""",
    )
    _write(
        root,
        "interfaces/if.yaml",
        """
signals:
  - id: sig:ota_status
    datatype: uint8
    bit_length: 8
dids:
  - id: diag:sw_ver
    did: 0xF189
    name: SoftwareVersion
    data_length_bytes: 8
    signal_refs: [sig:ota_status]
diagnostic_services:
  - id: uds:read_sw_ver
    sid: 0x22
    name: ReadDataByIdentifier
    did_refs: [diag:sw_ver]
""",
    )
    _write(
        root,
        "topology/hw.yaml",
        """
bom_catalog:
  - id: bom:canfd_tja1044
    part_number: TJA1044GT
    part_version: rev2
    category: transceiver
    unit_cost: 0.85
    currency: USD
    weight_g: 1.2
    estimate_source: supplier_quote
  - id: bom:gw_soc
    part_number: S32G399A
    category: ecu
    unit_cost: 42.0
    currency: USD
    weight_g: 320.0
    estimate_source: catalog
    shared_unit: true
  - id: bom:high_only_sensor
    part_number: LIDAR-X1
    category: sensor
    unit_cost: null
    currency: USD
    estimate_source: unknown
    variants: [ota_enabled]
ecus:
  - id: ecu:gw
    name: Central Gateway
    ecu_type: CENTRAL_COMPUTE
    asil_capability: ASIL_D
    os_platform: AUTOSAR_AP
    bom_refs: [bom:gw_soc, bom:canfd_tja1044]
    weight_g: 450.0
    ethernet_ports:
      - name: eth1
        phy: 1000BASE-T1
        speed_mbps: 1000
        vlan_ids: [10]
  - id: ecu:tbox
    name: Telematics Box
    ecu_type: DOMAIN
    asil_capability: QM
    os_platform: LINUX
    bom_refs: [bom:canfd_tja1044]
    ethernet_ports:
      - name: eth1
        phy: 1000BASE-T1
        speed_mbps: 1000
        vlan_ids: [10]
  - id: ecu:bms
    name: Battery Management System
    ecu_type: DOMAIN
    asil_capability: ASIL_D
    os_platform: AUTOSAR_CP
    bom_refs: [bom:canfd_tja1044]
networks:
  - id: bus:diag_can
    name: Diagnostic CAN
    bus_type: CAN_FD
    bitrate_bps: 500000
    data_bitrate_bps: 2000000
    nodes: [ecu:gw, ecu:tbox, ecu:bms]
    bom_refs: [bom:canfd_tja1044]
    wire_length_m: 4.5
    wire_cross_section_mm2: 0.5
ethernet_links:
  - id: link:gw_tbox
    name: GW to TBox
    a: {ecu_ref: ecu:gw, port: eth1}
    b: {ecu_ref: ecu:tbox, port: eth1}
    speed_mbps: 1000
    wire_length_m: 2.2
    wire_cross_section_mm2: 0.35
    weight_g: 85.0
power_domains:
  - id: pwr:main_pdc
    name: Main PDC
    supply_voltage_v: 12.0
    bom_refs: [bom:gw_soc]
    wire_length_m: 1.5
    wire_cross_section_mm2: 2.5
    channels:
      - id: pwr:f1
        name: GW Feed
        rated_current_a: 15.0
""",
    )
    _write(
        root,
        "deployment/deploy.yaml",
        """
software_allocations:
  - id: alloc:ota_master
    name: OTA Master on GW
    component_ref: comp:ota_master
    ecu_ref: ecu:gw
diagnostic_paths:
  - id: dpath:obd_bms
    name: OBD to BMS
    requester_ecu_ref: ecu:gw
    target_ecu_ref: ecu:bms
    request_bus_refs: [bus:diag_can]
    response_bus_refs: [bus:diag_can]
    tx_address: '0x7E0'
    rx_address: '0x7E8'
    service_refs: [uds:read_sw_ver]
""",
    )
    _write(
        root,
        "security/sec.yaml",
        """
security_controls:
  - id: sctrl:ota_sig
    name: Ed25519 OTA Signature Verification
    control_type: authentication
    protected_refs: [ecu:bms]
    status: verified
ota_campaigns:
  - id: ota:vehicle_sw_r1
    name: Vehicle R1 OTA Campaign
    master_ecu_ref: ecu:gw
    downloader_ecu_ref: ecu:tbox
    state_machine_ref: sm:ota_lifecycle
    diagnostic_interlock_path_refs: [dpath:obd_bms]
    variants: [ota_enabled]
    packages:
      - target_ecu_ref: ecu:gw
        target_version: 2.1.0
        rollback_supported: true
        power_loss_recovery_state: rollback
        signature_control_ref: sctrl:ota_sig
      - target_ecu_ref: ecu:bms
        target_version: 1.4.0
        depends_on_ecu_refs: [ecu:gw]
        rollback_supported: true
        power_loss_recovery_state: rollback
        signature_control_ref: sctrl:ota_sig
    transition_conditions:
      - from_state: ready_to_flash
        to_state: flashing
        requires_park_confirmed: true
        requires_driver_consent: true
        blocks_if_diag_active: true
""",
    )
    return root


def test_schema_1_6_version_bounds_and_init(tmp_path: Path) -> None:
    assert SUPPORTED_SCHEMA_VERSIONS == ("1.0", "1.1", "1.2", "1.3", "1.4", "1.5", "1.6")
    assert MAX_SUPPORTED_SCHEMA_VERSION == "1.6"
    assert DEFAULT_SCHEMA_VERSION == "1.6"
    for native in ("1.2", "1.3", "1.4", "1.5", "1.6"):
        assert is_native_architecture_schema(native) is True
    assert is_future_schema_version("1.6") is False
    assert is_future_schema_version("1.7") is True

    root = initialize_project(tmp_path / "FreshV09")
    loaded = load_project(root)
    assert loaded.config.schema_version == "1.6"
    assert loaded.errors == []


def test_schema_1_6_typed_ids_collision_free() -> None:
    bom_adapter = TypeAdapter(BomItemId)
    ota_adapter = TypeAdapter(OtaCampaignId)
    assert bom_adapter.validate_python("bom:can_tja1044") == "bom:can_tja1044"
    assert ota_adapter.validate_python("ota:r1_campaign") == "ota:r1_campaign"
    with pytest.raises(ValidationError):
        bom_adapter.validate_python("ecu:can_tja1044")
    with pytest.raises(ValidationError):
        ota_adapter.validate_python("sctrl:r1_campaign")


def test_schema_1_6_default_omission_for_older_schemas() -> None:
    req = RequirementStub(id="REQ-1", title="Base")
    req_dump = req.model_dump(mode="json")
    for key in (
        "external_id",
        "external_source",
        "external_type",
        "external_enum_values",
        "external_relations",
        "external_deleted",
    ):
        assert key not in req_dump

    ecu = ECU(
        id="ecu:a",
        name="A",
        ecu_type="DOMAIN",
        asil_capability="QM",
        os_platform="AUTOSAR_CP",
    )
    ecu_dump = ecu.model_dump(mode="json")
    for key in ("bom_refs", "wire_length_m", "wire_cross_section_mm2", "weight_g"):
        assert key not in ecu_dump

    bus = NetworkBus(id="bus:a", name="A", bus_type="CAN", bitrate_bps=500_000)
    assert "bom_refs" not in bus.model_dump(mode="json")
    assert "bom_catalog" not in TopologyFile().model_dump(mode="json")
    assert "ota_campaigns" not in SecurityFile().model_dump(mode="json")


def test_schema_1_6_full_load_graph_slicing_and_schemas(tmp_path: Path) -> None:
    root = _schema_1_6_fixture(tmp_path / "v16")
    loaded = load_project(root)
    assert loaded.errors == []
    assert len(loaded.bom_catalog) == 3
    assert len(loaded.ota_campaigns) == 1
    assert loaded.requirements[0].external_id == "DOORS-REQ-1001"
    assert loaded.requirements[0].external_relations[0] == ExternalReqLink(
        relation_type="refines",
        target_external_id="DOORS-REQ-1000",
        target_req_ref="REQ-TOP-001",
    )

    graph, diags = build_graph(loaded)
    assert diags == []
    assert "bom:canfd_tja1044" in graph.bom_catalog
    assert "ota:vehicle_sw_r1" in graph.ota_campaigns
    assert graph.nx_graph.has_edge("ecu:gw", "bom:gw_soc")
    assert graph.nx_graph.has_edge("ota:vehicle_sw_r1", "sm:ota_lifecycle")
    assert graph.nx_graph.has_edge("ota:vehicle_sw_r1", "dpath:obd_bms")
    assert graph.nx_graph.has_edge("REQ-OTA-001", "REQ-TOP-001")

    # Variant slicing: base has ota_enabled=false -> ota_campaign & high_only_sensor excluded
    base_slice = slice_project_variant(loaded, "base")
    assert [o.id for o in base_slice.ota_campaigns] == []
    assert "bom:high_only_sensor" not in {b.id for b in base_slice.bom_catalog}
    base_graph, base_diags = build_graph(base_slice)
    assert base_diags == []
    assert base_graph.ota_campaigns == {}

    high_slice = slice_project_variant(loaded, "high")
    assert [o.id for o in high_slice.ota_campaigns] == ["ota:vehicle_sw_r1"]
    assert "bom:high_only_sensor" in {b.id for b in high_slice.bom_catalog}

    # Tier-1 ECU slice keeps target ECU BOM items without leaking peer ECU bom_refs
    ecu_slice = slice_ecu_graph(graph, "ecu:gw")
    assert "bom:gw_soc" in ecu_slice.bom_catalog
    if "ecu:tbox" in ecu_slice.ecus:
        assert ecu_slice.ecus["ecu:tbox"].bom_refs == []

    # JSON schemas & documents.LAYERS expose bom_catalog and ota_campaigns
    assert documents.LAYERS["bom_catalog"] == "topology"
    assert documents.LAYERS["ota_campaigns"] == "security"
    schemas = export_json_schemas(tmp_path / "schemas")
    topo_schema = json.loads(
        next(p for p in schemas if p.name == "topology.schema.json").read_text(encoding="utf-8")
    )
    sec_schema = json.loads(
        next(p for p in schemas if p.name == "security.schema.json").read_text(encoding="utf-8")
    )
    assert "bom_catalog" in topo_schema["properties"]
    assert "ota_campaigns" in sec_schema["properties"]

    # Model round-trip construction check
    assert BomCatalogItem(id="bom:x", part_number="PN-1", category="ecu").name == "PN-1"
    ota = OtaCampaign(
        id="ota:c1",
        master_ecu_ref="ecu:gw",
        downloader_ecu_ref="ecu:tbox",
        state_machine_ref="sm:ota_lifecycle",
        packages=[OtaPackage(target_ecu_ref="ecu:bms", target_version="1.0")],
        transition_conditions=[
            OtaTransitionCondition(
                from_state="ready_to_flash",
                to_state="flashing",
                requires_park_confirmed=True,
                requires_driver_consent=True,
                blocks_if_diag_active=True,
            )
        ],
    )
    assert ota.name == "ota:c1"


def test_schema_1_5_rejects_schema_1_6_content_and_session_hides_1_6_kinds(
    tmp_path: Path,
) -> None:
    root = _schema_1_6_fixture(tmp_path / "p15_with_16")
    _write(
        root,
        "arction.yaml",
        "project_name: P15\nschema_version: '1.5'\ndefault_variant: base\n",
    )
    loaded = load_project(root)
    ver_errors = [e for e in loaded.errors if e.code == "LOAD-SCHEMA-VERSION"]
    assert ver_errors
    assert all("1.6" in e.message for e in ver_errors)

    clean_15 = initialize_project(tmp_path / "clean15", schema_version="1.5")
    session_15 = ProjectSession(clean_15)
    try:
        tree_15 = session_15.call("project.getTree", {"version": session_15.version})
        assert "bom_catalog" not in tree_15["layers"]
        assert "ota_campaigns" not in tree_15["layers"]
    finally:
        session_15.close()

    clean_16 = initialize_project(tmp_path / "clean16", schema_version="1.6")
    session_16 = ProjectSession(clean_16)
    try:
        tree_16 = session_16.call("project.getTree", {"version": session_16.version})
        assert tree_16["layers"]["bom_catalog"] == "topology"
        assert tree_16["layers"]["ota_campaigns"] == "security"
    finally:
        session_16.close()


def test_migration_1_5_to_1_6_lossless_idempotent_rollback_and_chained_1_2_to_1_6(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    p15 = initialize_project(tmp_path / "p15", schema_version="1.5")
    _write(
        p15,
        "security/sec.yaml",
        "security_zones:\n  - id: szone:core\n    name: Core\n    trust_level: high\n",
    )
    # Without explicit target, stays 1.5
    assert preview_migration(p15).to_version == "1.5"
    assert preview_migration(p15).changed_files == []

    plan = preview_migration(p15, target_version="1.6")
    assert (plan.from_version, plan.to_version) == ("1.5", "1.6")
    assert plan.blockers == []
    assert plan.changed_files == ["arction.yaml"]

    # Rollback on failure
    before = read_sources(p15)

    def _boom(self: Store, base: dict[str, str], docs: dict[str, str], verify: object) -> None:
        raise RuntimeError("Simulated disk failure")

    monkeypatch.setattr(Store, "commit", _boom)
    with pytest.raises(RuntimeError, match="Simulated"):
        apply_migration(plan, confirmed=True)
    assert read_sources(p15) == before
    monkeypatch.undo()

    backup = apply_migration(plan, confirmed=True)
    assert (backup / "manifest.sha256").is_file()
    loaded = load_project(p15)
    assert loaded.errors == []
    assert loaded.config.schema_version == "1.6"
    assert loaded.security_zones[0].id == "szone:core"
    assert preview_migration(p15, target_version="1.6").changed_files == []

    # Chained 1.2 -> 1.6 via CLI
    p12 = tmp_path / "p12"
    _write(p12, "arction.yaml", "project_name: Legacy12\nschema_version: '1.2'\n")
    _write(
        p12,
        "topology/bus.yaml",
        "networks:\n  - id: bus:can1\n    name: CAN1\n    bus_type: CAN\n    bitrate_kbps: 500\n",
    )
    res = runner.invoke(app, ["migrate", str(p12), "--target", "1.6", "--apply", "--yes"])
    assert res.exit_code == 0, res.output
    reloaded12 = load_project(p12)
    assert reloaded12.errors == []
    assert reloaded12.config.schema_version == "1.6"
    assert reloaded12.networks[0].bitrate_bps == 500_000


def test_reg_014_future_schema_1_7_protected_readonly_and_example1_to_1_6(tmp_path: Path) -> None:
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

    if EXAMPLE1_DIR.is_dir():
        copy_dir = tmp_path / "ex1_copy"
        shutil.copytree(EXAMPLE1_DIR, copy_dir, ignore=shutil.ignore_patterns(".git"))
        before_graph, _ = build_graph(load_project(copy_dir))
        ids_before = set(before_graph.nx_graph.nodes)
        plan = preview_migration(copy_dir, target_version="1.6")
        assert plan.blockers == []
        apply_migration(plan, confirmed=True)
        after_loaded = load_project(copy_dir)
        assert after_loaded.errors == []
        assert after_loaded.config.schema_version == "1.6"
        after_graph, _ = build_graph(after_loaded)
        assert set(after_graph.nx_graph.nodes) == ids_before
        assert preview_migration(copy_dir, target_version="1.6").changed_files == []
        assert load_project(EXAMPLE1_DIR).config.schema_version == "1.2"
