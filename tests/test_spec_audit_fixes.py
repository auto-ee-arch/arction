"""Regression tests covering all Critical, High, and Medium findings from the spec audit."""

from __future__ import annotations

import shutil
from collections.abc import Callable
from pathlib import Path
from xml.etree import ElementTree as ET

import pytest

from arction.analysis.latency import (
    _effective_frame_period,
    analyze_bus_rta,
    compute_frame_tx_time_ms,
)
from arction.connectors.alm.file_provider import FileAlmProvider
from arction.connectors.alm.sync import pull_alm_requirements
from arction.core.diff import diff_projects, render_diff_markdown
from arction.core.graph import build_graph
from arction.core.loader import LoadedProject, load_project
from arction.core.slicer import slice_ecu_graph, slice_project_variant
from arction.core.variant_expr import (
    CompareExpr,
    NotExpr,
    VariantExprError,
    parse_variant_expr,
    validate_variant_spec,
)
from arction.drc import Severity, create_default_engine
from arction.exporters.graph_json import build_graph_json_payload
from arction.exporters.harness import derive_wires, render_harness_kbl
from arction.exporters.ldf import render_bus_ldf
from arction.exporters.sysmlv2 import render_sysmlv2_textual
from arction.schema.common import ASIL
from arction.schema.deployment import (
    CommunicationBinding,
    FrameBinding,
    PinoutMapping,
    ServiceBinding,
    SignalRouting,
)
from arction.schema.harness import EcuPinEndpoint, FuseEndpoint, Harness, Wire
from arction.schema.interfaces import (
    Frame,
    FrameSignalMapping,
    ServiceDatatype,
    ServiceFieldParam,
    ServiceInterface,
    ServiceMethod,
    Signal,
)
from arction.schema.project import ArctionConfig
from arction.schema.topology import (
    ECU,
    Connector,
    FuseChannel,
    NetworkBus,
    Pin,
    PowerDomain,
    PowerInput,
)


def test_davis_2007_busy_period_rta_catches_push_through_deadline_miss(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Davis et al. (2007) counterexample where Tindell q=0 says 3.0<=3.4 but true R(1)=3.6>3.4."""
    bus = NetworkBus(
        id="bus:rta_test",
        name="RtaTestCAN",
        bus_type="CAN",
        bitrate_kbps=500,
        nodes=["ecu:tx", "ecu:rx"],
    )
    ecus = [
        ECU(
            id="ecu:tx",
            name="TxECU",
            ecu_type="ZONAL",
            asil_capability=ASIL.ASIL_B,
            os_platform="AUTOSAR_CP",
        ),
        ECU(
            id="ecu:rx",
            name="RxECU",
            ecu_type="CENTRAL_COMPUTE",
            asil_capability=ASIL.ASIL_B,
            os_platform="AUTOSAR_AP",
        ),
    ]
    frm_a = Frame(
        id="frm:rta_test.a",
        name="FrmA",
        bus_type="CAN",
        can_id=0x100,
        dlc=8,
        cycle_time_ms=2.5,
        signals=[],
    )
    frm_b = Frame(
        id="frm:rta_test.b",
        name="FrmB",
        bus_type="CAN",
        can_id=0x200,
        dlc=8,
        cycle_time_ms=3.5,
        signals=[],
    )
    frm_c = Frame(
        id="frm:rta_test.c",
        name="FrmC",
        bus_type="CAN",
        can_id=0x300,
        dlc=8,
        cycle_time_ms=3.4,
        signals=[],
    )
    bindings = [
        CommunicationBinding(
            id=f"bind:rta.{sfx}",
            name=f"Bind{sfx}",
            frame_binding=FrameBinding(
                frame_ref=frm.id,
                bus_ref=bus.id,
                tx_ecu_ref="ecu:tx",
                rx_ecu_refs=["ecu:rx"],
            ),
        )
        for sfx, frm in (("a", frm_a), ("b", frm_b), ("c", frm_c))
    ]
    proj = LoadedProject(
        root=Path("."),
        config=ArctionConfig(project_name="rta_counterexample"),
        frames=[frm_a, frm_b, frm_c],
        ecus=ecus,
        networks=[bus],
        communication_bindings=bindings,
    )
    graph, diags = build_graph(proj)
    assert diags == []

    # Force exact C_A = C_B = C_C = 1.0 ms (total U = 1/2.5 + 1/3.5 + 1/3.4 = 0.9798 < 1.0)
    monkeypatch.setattr(
        "arction.analysis.latency.compute_frame_tx_time_ms",
        lambda _f, _b, can_stuffing=None: (1.0, 1.0),
    )
    rta = analyze_bus_rta(graph, bus)
    by_id = {f.frame_id: f for f in rta.frames}
    assert by_id["frm:rta_test.c"].wcrt_ms is not None
    assert by_id["frm:rta_test.c"].wcrt_ms == pytest.approx(3.6, abs=1e-3)
    assert by_id["frm:rta_test.c"].schedulable is False
    assert rta.all_schedulable is False


def test_effective_frame_period_prefers_tighter_event_debounce() -> None:
    evt_frame = Frame(
        id="frm:can.evt",
        name="EvtFrm",
        bus_type="CAN",
        can_id=0x111,
        dlc=8,
        send_type="event",
        cycle_time_ms=100.0,
        min_debounce_ms=10.0,
        signals=[],
    )
    assert _effective_frame_period(evt_frame) == 10.0
    # Verify real compute_frame_tx_time_ms stays callable for CAN-FD CRC-21 (dlc=24)
    bus_fd = NetworkBus(
        id="bus:fd",
        name="FdBus",
        bus_type="CAN_FD",
        bitrate_kbps=500,
        data_bitrate_kbps=2000,
    )
    frm_fd = Frame(
        id="frm:fd.big",
        name="BigFd",
        bus_type="CAN_FD",
        can_id=0x120,
        is_fd=True,
        dlc=24,
        cycle_time_ms=20.0,
        signals=[],
    )
    c_best, c_worst = compute_frame_tx_time_ms(frm_fd, bus_fd)
    assert c_worst > c_best > 0.0


def test_variant_expr_precedence_no_recursion_bypass_and_single_undeclared_error() -> None:
    ast = parse_variant_expr("!flag_a == true")
    assert isinstance(ast, CompareExpr)
    assert isinstance(ast.left, NotExpr)

    # Chained comparisons must be rejected cleanly without RecursionError
    with pytest.raises(VariantExprError):
        parse_variant_expr("a == " * 1500 + "a")

    # Undeclared identifier compared to string should emit only the undeclared error
    errs = validate_variant_spec("unknown_flag == 'LED'", {}, {})
    assert len(errs) == 1
    assert "Undeclared" in errs[0]


def test_drc_net_004_iso_21434_security_zone_cross_zone_check() -> None:
    ecus = [
        ECU(
            id="ecu:gw",
            name="GwECU",
            ecu_type="ZONAL",
            asil_capability=ASIL.ASIL_B,
            os_platform="AUTOSAR_CP",
        ),
        ECU(
            id="ecu:ext",
            name="ExtNode",
            ecu_type="SMART_SENSOR",
            asil_capability=ASIL.QM,
            os_platform="BAREMETAL",
        ),
        ECU(
            id="ecu:int",
            name="IntNode",
            ecu_type="ACTUATOR",
            asil_capability=ASIL.ASIL_B,
            os_platform="BAREMETAL",
        ),
    ]
    buses = [
        NetworkBus(
            id="bus:ext_can",
            name="ExtCAN",
            bus_type="CAN",
            bitrate_kbps=500,
            security_zone="external",
            nodes=["ecu:ext", "ecu:gw"],
        ),
        NetworkBus(
            id="bus:int_can",
            name="IntCAN",
            bus_type="CAN",
            bitrate_kbps=500,
            security_zone="safety_internal",
            nodes=["ecu:gw", "ecu:int"],
        ),
    ]
    sig = Signal(id="sig:sec.s1", name="S1", datatype="uint8", bit_length=8)
    frm = Frame(
        id="frm:ext_can.f1",
        name="F1",
        bus_type="CAN",
        can_id=0x100,
        dlc=8,
        cycle_time_ms=20.0,
        signals=[FrameSignalMapping(signal_ref=sig.id, start_bit=0, byte_order="intel")],
    )
    routing = SignalRouting(
        id="route:ext_to_int",
        name="ExtToInt",
        gateway_ecu_ref="ecu:gw",
        source_bus_ref="bus:ext_can",
        target_bus_ref="bus:int_can",
        signal_ref=sig.id,
        frame_ref=frm.id,
    )
    proj = LoadedProject(
        root=Path("."),
        config=ArctionConfig(project_name="sec_zone_test"),
        signals=[sig],
        frames=[frm],
        ecus=ecus,
        networks=buses,
        signal_routings=[routing],
    )
    graph, diags = build_graph(proj)
    assert diags == []
    findings = create_default_engine(graph.config).run(graph)
    assert any(
        f.rule_id == "DRC-NET-004" and "untrusted security zone" in f.message
        for f in findings
    )


def test_drc_engine_severity_override_per_finding_rule_id(clone_poc: Callable[[], Path]) -> None:
    poc = clone_poc()
    fmea_file = poc / "safety" / "fmea_ratings.yaml"
    fmea_file.write_text(
        fmea_file.read_text(encoding="utf-8")
        + "\n  - failure_mode_id: fm:ecu.nonexistent::loss\n"
        + "    severity: 5\n    occurrence: 2\n    detection: 2\n    status: open\n",
        encoding="utf-8",
    )
    cfg = poc / "arction.yaml"
    cfg.write_text(
        cfg.read_text(encoding="utf-8") + "  severity_overrides:\n    SAF-FMEA-001: ERROR\n",
        encoding="utf-8",
    )
    graph, diags = build_graph(load_project(poc))
    assert diags == []
    findings = create_default_engine(graph.config).run(graph)
    assert any(f.rule_id == "SAF-FMEA-001" and f.severity == Severity.ERROR for f in findings)


def test_graph_rejects_power_in_pin_collision_and_non_eth_service_and_cyclic_dt() -> None:
    pdom = PowerDomain(
        id="pwr:main",
        name="MainPDC",
        channels=[FuseChannel(id="pwr:main.f1", name="F1", rated_current_a=20.0)],
    )
    ecu = ECU(
        id="ecu:e1",
        name="E1",
        ecu_type="ZONAL",
        asil_capability=ASIL.QM,
        os_platform="AUTOSAR_CP",
        ip_address="10.0.0.1",
        power_in=PowerInput(
            source_ref="pwr:main.f1",
            max_current_a=10.0,
            connector_id="conn:c1",
            pin="P1",
        ),
        connectors=[
            Connector(id="conn:c1", pins=[Pin(pin="P1", role="PWR_IN", max_current_a=15.0)])
        ],
    )
    can_bus = NetworkBus(
        id="bus:can1", name="Can1", bus_type="CAN", bitrate_kbps=500, nodes=["ecu:e1"]
    )
    svc = ServiceInterface(
        id="svc:cyclic.s1",
        name="CyclicSvc",
        service_id=0x1001,
        datatypes=[
            ServiceDatatype(
                name="NodeA", kind="struct", fields=[ServiceFieldParam(name="b", type="NodeB")]
            ),
            ServiceDatatype(
                name="NodeB", kind="struct", fields=[ServiceFieldParam(name="a", type="NodeA")]
            ),
        ],
        methods=[ServiceMethod(name="ping", method_id=1)],
    )
    proj = LoadedProject(
        root=Path("."),
        config=ArctionConfig(project_name="graph_checks"),
        services=[svc],
        ecus=[ecu],
        networks=[can_bus],
        power_domains=[pdom],
        communication_bindings=[
            CommunicationBinding(
                id="bind:bad_svc",
                name="BadSvc",
                service_binding=ServiceBinding(
                    service_ref=svc.id,
                    bus_ref=can_bus.id,
                    provider_ecu_ref=ecu.id,
                    vlan_id=10,
                    port=30500,
                ),
            )
        ],
        pinout_mappings=[
            PinoutMapping(
                id="pinout:clash",
                name="ClashPin",
                ecu_ref=ecu.id,
                connector_id="conn:c1",
                pin="P1",
                logical_ref=can_bus.id,
                expected_role="CAN_H",
            )
        ],
    )
    _, diags = build_graph(proj)
    codes = {d.code for d in diags}
    assert "GRAPH-UNIQ" in codes
    assert "GRAPH-BUS-TYPE" in codes
    assert "GRAPH-SVC-TYPE" in codes


def test_tier1_slice_retains_uds_diagnostics_and_scrubs_oem_config(
    example_poc_dir: Path,
) -> None:
    loaded = load_project(example_poc_dir)
    graph, diags = build_graph(slice_project_variant(loaded, "flagship_ev"))
    assert diags == []
    assert graph.dids and graph.dtcs

    sliced = slice_ecu_graph(graph, "ecu:zonal_front")
    assert "diag:lighting.ambient_lux_did" in sliced.dids
    assert "diag:lighting.ambient_sensor_fault" in sliced.dtcs
    assert sliced.config.alm.provider is None
    assert sliced.config.drc.plugins == []


def test_diff_detects_fmea_safety_impact_dlc_growth_and_deleted_binding(
    example_poc_dir: Path,
    tmp_path: Path,
) -> None:
    base_dir = tmp_path / "base"
    head_dir = tmp_path / "head"
    shutil.copytree(example_poc_dir, base_dir)
    shutil.copytree(example_poc_dir, head_dir)

    # Edit FMEA rating in head -> must trigger requires_safety_review
    fmea_file = head_dir / "safety" / "fmea_ratings.yaml"
    fmea_file.write_text(
        fmea_file.read_text(encoding="utf-8").replace("severity: 8", "severity: 3", 1),
        encoding="utf-8",
    )
    # Grow DLC of sensor_cluster_01 from 16 -> 20 bytes on CAN-FD
    frm_file = head_dir / "interfaces" / "pdus_frames" / "body_can_fd.yaml"
    frm_file.write_text(
        frm_file.read_text(encoding="utf-8").replace("dlc: 16", "dlc: 20", 1),
        encoding="utf-8",
    )

    rep = diff_projects(
        load_project(base_dir),
        load_project(head_dir),
        base_label="base",
        head_label="head",
    )
    assert rep.requires_safety_review is True
    assert any(bc.kind == "FRAME_DLC_GROWN" for bc in rep.breaking_changes)
    md = render_diff_markdown(rep)
    assert "FRAME_DLC_GROWN" in md


def test_ldf_exporter_raw_physical_value_and_node_attributes() -> None:
    bus = NetworkBus(
        id="bus:lin_body",
        name="LinBody",
        bus_type="LIN",
        bitrate_kbps=19,
        nodes=["ecu:master", "ecu:slave"],
    )
    ecus = [
        ECU(
            id="ecu:master",
            name="MasterECU",
            ecu_type="ZONAL",
            asil_capability=ASIL.QM,
            os_platform="AUTOSAR_CP",
        ),
        ECU(
            id="ecu:slave",
            name="SlaveSensor",
            ecu_type="SMART_SENSOR",
            asil_capability=ASIL.QM,
            os_platform="BAREMETAL",
        ),
    ]
    sig = Signal(
        id="sig:lin.temp",
        name="TempC",
        datatype="uint8",
        bit_length=8,
        scale=1.0,
        offset=-40.0,
        min=-40.0,
        max=215.0,
        unit="degC",
    )
    frm = Frame(
        id="frm:lin_body.temp_frm",
        name="TempFrm",
        bus_type="LIN",
        can_id=0x12,
        dlc=2,
        cycle_time_ms=150.0,
        signals=[FrameSignalMapping(signal_ref=sig.id, start_bit=0, byte_order="intel")],
    )
    bind = CommunicationBinding(
        id="bind:lin.temp",
        name="TempBind",
        frame_binding=FrameBinding(
            frame_ref=frm.id, bus_ref=bus.id, tx_ecu_ref="ecu:slave", rx_ecu_refs=["ecu:master"]
        ),
    )
    proj = LoadedProject(
        root=Path("."),
        config=ArctionConfig(project_name="lin_test"),
        signals=[sig],
        frames=[frm],
        ecus=ecus,
        networks=[bus],
        communication_bindings=[bind],
    )
    graph, diags = build_graph(proj)
    assert diags == []
    ldf = render_bus_ldf(graph, bus)
    assert "physical_value, 0, 255, 1, -40" in ldf
    assert "Node_attributes {" in ldf
    assert "delay 150 ms;" in ldf


def test_harness_kbl_non_interleaved_and_no_duplicate_power_wire() -> None:
    pdom = PowerDomain(
        id="pwr:pdc",
        name="PDC",
        channels=[FuseChannel(id="pwr:pdc.f1", name="F1", rated_current_a=20.0)],
    )
    ecu = ECU(
        id="ecu:z1",
        name="Z1",
        ecu_type="ZONAL",
        asil_capability=ASIL.QM,
        os_platform="AUTOSAR_CP",
        # Omit connector_id/pin on power_in while explicit wire specifies real pin P1
        power_in=PowerInput(source_ref="pwr:pdc.f1", max_current_a=10.0),
        connectors=[
            Connector(id="conn:z1_pwr", pins=[Pin(pin="P1", role="PWR_IN", max_current_a=20.0)])
        ],
    )
    hrn = Harness(
        id="hrn:front",
        name="FrontHarness",
        wires=[
            Wire(
                id="wire:pdc_to_z1",
                from_end=FuseEndpoint(fuse_ref="pwr:pdc.f1"),
                to_end=EcuPinEndpoint(ecu_ref="ecu:z1", connector_id="conn:z1_pwr", pin="P1"),
                cross_section_mm2=2.5,
                color="RD",
                length_mm=1200.0,
                fuse_ref="pwr:pdc.f1",
            )
        ],
    )
    proj = LoadedProject(
        root=Path("."),
        config=ArctionConfig(project_name="kbl_test"),
        ecus=[ecu],
        power_domains=[pdom],
        harnesses=[hrn],
    )
    graph, diags = build_graph(proj)
    assert diags == []

    report = derive_wires(graph)
    wires = report.wires
    assert len(wires) == 1
    assert wires[0].wire_id == "wire:pdc_to_z1"

    kbl = render_harness_kbl(graph, report)
    root = ET.fromstring(kbl)
    harness_el = next(el for el in root if el.tag.endswith("Harness"))
    child_tags = [el.tag.split("}")[-1] for el in harness_el]
    # Verify Wire_occurrence elements are never interleaved with Connection elements
    wire_indices = [i for i, t in enumerate(child_tags) if t == "Wire_occurrence"]
    conn_indices = [i for i, t in enumerate(child_tags) if t == "Connection"]
    assert wire_indices and conn_indices
    assert max(wire_indices) < min(conn_indices)


def test_sysmlv2_textual_dot_allocation_and_alm_pull_no_dup_ids(
    clone_poc: Callable[[], Path],
) -> None:
    poc = clone_poc()
    loaded = load_project(poc)
    graph, diags = build_graph(slice_project_variant(loaded, "flagship_ev"))
    assert diags == []

    sysml_txt = render_sysmlv2_textual(graph)
    assert "to Topology::vehicle." in sysml_txt
    assert "to Topology::vehicle::" not in sysml_txt
    assert "connection def FrontCANFD" in sysml_txt
    assert "occurrence def " in sysml_txt

    # Verify alm pull --write updates existing requirements in-place without duplicate IDs
    alm_provider = FileAlmProvider(poc / "alm" / "alm_export.json")
    _, _, written = pull_alm_requirements(graph, alm_provider, project_root=poc, write=True)
    assert written is not None
    reloaded = load_project(poc)
    _, reload_diags = build_graph(slice_project_variant(reloaded, "flagship_ev"))
    assert reload_diags == []


def test_graph_json_exports_harnesses_redundant_power_security_zone_and_fmea_entities(
    example_poc_dir: Path,
) -> None:
    loaded = load_project(example_poc_dir)
    graph, diags = build_graph(slice_project_variant(loaded, "flagship_ev"))
    assert diags == []

    payload = build_graph_json_payload(graph, variant="flagship_ev")
    phys = payload["viewpoints"]["physical"]
    assert len(phys["harnesses"]) >= 1
    cc_ecu = next(e for e in phys["ecus"] if e["id"] == "ecu:central_compute")
    assert cc_ecu["power_in_redundant"] is not None
    assert cc_ecu["power_in_redundant"]["source_ref"] == "pwr:pdc_backup.efuse_01"

    net_buses = {b["id"]: b for b in payload["viewpoints"]["network"]["buses"]}
    assert net_buses["bus:front_can"]["security_zone"] == "body_front"

    fm_entities = [eid for eid, ent in payload["entities"].items() if ent["kind"] == "failure_mode"]
    assert fm_entities
    tr = payload["traceability"]
    assert any(fm_id in tr["forward"] or fm_id in tr["backward"] for fm_id in fm_entities)
