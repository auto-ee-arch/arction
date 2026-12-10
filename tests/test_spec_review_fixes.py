"""Regression tests for spec review fixes across schema, core, DRC, exporters, and CLI."""

from __future__ import annotations

from pathlib import Path

import pytest
from lxml import etree
from pydantic import ValidationError
from typer.testing import CliRunner

from arction.cli import app
from arction.core.diff import diff_architectures
from arction.core.graph import build_graph
from arction.core.loader import LoadedProject, load_project
from arction.core.slicer import slice_ecu_graph, slice_project_variant
from arction.core.variant_expr import VariantExprError, evaluate_variant_spec, parse_variant_expr
from arction.drc import (
    FuseAndPowerBudgetRule,
    LatencyBudgetRule,
    OrphanOrUnroutedSignalRule,
    SafetySignalProtectionRule,
    Severity,
    compute_bus_loads,
    compute_chain_latency,
)
from arction.exporters.arxml import AUTOSAR_NS, render_arxml
from arction.exporters.bundle import build_variant_bundle
from arction.exporters.c_headers import export_c_headers
from arction.exporters.diagram import export_d2, render_diff_subgraph_mermaid
from arction.exporters.icd import render_icd_html
from arction.exporters.ldf import export_ldf, render_bus_ldf
from arction.exporters.wireshark import render_wireshark_lua
from arction.importers.arxml_importer import _parse_num
from arction.importers.dbc_importer import import_dbc
from arction.schema.common import ASIL
from arction.schema.deployment import (
    CommunicationBinding,
    FrameBinding,
    PinoutMapping,
    ServiceBinding,
    SignalRouting,
    SoftwareAllocation,
)
from arction.schema.functional import (
    FunctionalChain,
    FunctionalChainStep,
    LogicalComponent,
    Port,
)
from arction.schema.interfaces import (
    DiagnosticDid,
    DiagnosticDtc,
    E2EProtection,
    Frame,
    FrameSignalMapping,
    ServiceDatatype,
    ServiceEvent,
    ServiceField,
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
from arction.schema.variants import FeatureFlag, VehicleVariant

runner = CliRunner()


def test_schema_rejects_nan_inf_and_invalid_constraints() -> None:
    with pytest.raises(ValidationError):
        Signal(
            id="sig:bad.nan",
            name="BadNaN",
            datatype="float32",
            bit_length=32,
            scale=float("nan"),
        )
    with pytest.raises(ValidationError):
        Signal(
            id="sig:bad.inf",
            name="BadInf",
            datatype="float32",
            bit_length=32,
            offset=float("inf"),
        )
    with pytest.raises(ValidationError):
        Signal(id="sig:bad.enum", name="BadEnum", datatype="enum", bit_length=4, values={})
    with pytest.raises(ValidationError):
        Signal(id="sig:bad.unit", name="BadUnit", datatype="uint8", bit_length=8, unit="bad\nunit")

    # Negative-key enum must be treated as signed
    neg_enum = Signal(
        id="sig:ok.neg_enum",
        name="NegEnum",
        datatype="enum",
        bit_length=4,
        values={-1: "ERROR", 0: "IDLE", 1: "ACTIVE"},
    )
    assert neg_enum.is_signed is True

    # LIN cannot have extended CAN ID
    with pytest.raises(ValidationError):
        Frame(
            id="frm:lin.bad",
            name="BadLin",
            bus_type="LIN",
            can_id=0x10,
            is_extended=True,
            dlc=4,
            send_type="cyclic",
            cycle_time_ms=20.0,
        )

    # ECU asil cannot exceed asil_capability
    with pytest.raises(ValidationError):
        ECU(
            id="ecu:bad",
            name="BadEcu",
            ecu_type="DOMAIN",
            asil=ASIL.ASIL_D,
            asil_capability=ASIL.ASIL_B,
            os_platform="AUTOSAR_CP",
        )

    # Non-Ethernet bus cannot specify vlan_id
    with pytest.raises(ValidationError):
        NetworkBus(
            id="bus:can_vlan",
            name="CanVlan",
            bus_type="CAN",
            bitrate_kbps=500,
            vlan_id=10,
            nodes=[],
        )

    # SoftwareAllocation cannot set partition_asil without partition
    with pytest.raises(ValidationError):
        SoftwareAllocation(
            id="alloc:bad",
            component_ref="comp:a",
            ecu_ref="ecu:a",
            partition_asil=ASIL.ASIL_B,
        )


def test_variant_expr_depth_limit_and_comparison_not() -> None:
    feats = {
        "flag_a": FeatureFlag(id="flag_a", type="bool", default=False),
        "flag_b": FeatureFlag(id="flag_b", type="bool", default=False),
    }
    v_diff = VehicleVariant(id="v1", name="V1", features={"flag_a": True, "flag_b": False})
    v_same = VehicleVariant(id="v2", name="V2", features={"flag_a": True, "flag_b": True})
    assert evaluate_variant_spec("flag_a == !flag_b", v_diff, feats) is True
    assert evaluate_variant_spec("flag_a == !flag_b", v_same, feats) is False

    # (all) inside expression evaluates to True
    assert evaluate_variant_spec("(all) && flag_a", v_diff, feats) is True

    # Excessive nesting depth is rejected cleanly
    deep = "(" * 80 + "flag_a" + ")" * 80
    with pytest.raises(VariantExprError, match="depth"):
        parse_variant_expr(deep)


def test_150_percent_mutually_exclusive_can_id_and_pin_reuse(tmp_path: Path) -> None:
    """Mutually exclusive variants may share CAN IDs/pins in 150% model and pass when sliced."""
    sig_a = Signal(id="sig:a.val", name="SigA", datatype="uint8", bit_length=8, variants=["trim_a"])
    sig_b = Signal(id="sig:b.val", name="SigB", datatype="uint8", bit_length=8, variants=["trim_b"])
    frm_a = Frame(
        id="frm:bus1.msg_a",
        name="MsgA",
        bus_type="CAN",
        can_id=0x100,
        dlc=8,
        send_type="cyclic",
        cycle_time_ms=20.0,
        signals=[FrameSignalMapping(signal_ref="sig:a.val", start_bit=0)],
        variants=["trim_a"],
    )
    frm_b = Frame(
        id="frm:bus1.msg_b",
        name="MsgB",
        bus_type="CAN",
        can_id=0x100,
        dlc=8,
        send_type="cyclic",
        cycle_time_ms=20.0,
        signals=[FrameSignalMapping(signal_ref="sig:b.val", start_bit=0)],
        variants=["trim_b"],
    )
    ecu_tx = ECU(
        id="ecu:tx",
        name="TxEcu",
        ecu_type="DOMAIN",
        asil_capability=ASIL.QM,
        os_platform="AUTOSAR_CP",
        connectors=[Connector(id="conn:j1", pins=[Pin(pin="1", role="GPIO_OUT")])],
    )
    ecu_rx = ECU(
        id="ecu:rx",
        name="RxEcu",
        ecu_type="DOMAIN",
        asil_capability=ASIL.QM,
        os_platform="AUTOSAR_CP",
    )
    bus = NetworkBus(
        id="bus:bus1",
        name="Bus1",
        bus_type="CAN",
        bitrate_kbps=500,
        nodes=["ecu:tx", "ecu:rx"],
    )
    loaded = LoadedProject(
        root=tmp_path,
        config=ArctionConfig(
            project_name="MutuallyExclusive150",
            default_variant="trim_a",
        ),
        features=[FeatureFlag(id="feat_a", type="bool", default=False)],
        variants=[
            VehicleVariant(id="trim_a", name="Trim A", features={"feat_a": True}),
            VehicleVariant(id="trim_b", name="Trim B", features={"feat_a": False}),
        ],
        signals=[sig_a, sig_b],
        frames=[frm_a, frm_b],
        ecus=[ecu_tx, ecu_rx],
        networks=[bus],
        communication_bindings=[
            CommunicationBinding(
                id="bind:a",
                frame_binding=FrameBinding(
                    frame_ref="frm:bus1.msg_a",
                    bus_ref="bus:bus1",
                    tx_ecu_ref="ecu:tx",
                    rx_ecu_refs=["ecu:rx"],
                ),
                variants=["trim_a"],
            ),
            CommunicationBinding(
                id="bind:b",
                frame_binding=FrameBinding(
                    frame_ref="frm:bus1.msg_b",
                    bus_ref="bus:bus1",
                    tx_ecu_ref="ecu:tx",
                    rx_ecu_refs=["ecu:rx"],
                ),
                variants=["trim_b"],
            ),
        ],
        pinout_mappings=[
            PinoutMapping(
                id="pinout:a",
                ecu_ref="ecu:tx",
                connector_id="conn:j1",
                pin="1",
                logical_ref="bus:bus1",
                expected_role="GPIO_OUT",
                variants=["trim_a"],
            ),
            PinoutMapping(
                id="pinout:b",
                ecu_ref="ecu:tx",
                connector_id="conn:j1",
                pin="1",
                logical_ref="bus:bus1",
                expected_role="GPIO_OUT",
                variants=["trim_b"],
            ),
        ],
    )

    # Pre-slice 150% graph with enforce_slot_uniqueness=False succeeds
    _, pre_diags = build_graph(loaded, enforce_slot_uniqueness=False)
    assert pre_diags == []

    # Each sliced variant passes full strict uniqueness check
    for vid in ("trim_a", "trim_b"):
        _, v_diags = build_graph(slice_project_variant(loaded, vid), enforce_slot_uniqueness=True)
        assert v_diags == []


def test_tier1_slice_strips_oem_variants_and_sibling_receivers(example_poc_dir: Path) -> None:
    loaded = slice_project_variant(load_project(example_poc_dir), "flagship_ev")
    graph, diags = build_graph(loaded)
    assert diags == []

    sliced = slice_ecu_graph(graph, "ecu:actuator_matrix_headlight")
    assert sliced.variants == {}
    assert sliced.features == {}
    assert sliced.config.default_variant is None
    for sig in sliced.signals.values():
        assert sig.variants == ["all"]
    for bind in sliced.comm_bindings.values():
        if bind.frame_binding and bind.frame_binding.tx_ecu_ref != "ecu:actuator_matrix_headlight":
            assert bind.frame_binding.rx_ecu_refs == ["ecu:actuator_matrix_headlight"]


def test_ldf_d2_icd_html_and_uds_diagnostics(tmp_path: Path) -> None:
    sig = Signal(id="sig:wiper.speed", name="WiperSpeed", datatype="uint8", bit_length=8)
    frm = Frame(
        id="frm:lin_body.wiper_cmd",
        name="WiperCmd",
        bus_type="LIN",
        can_id=0x12,
        dlc=4,
        send_type="cyclic",
        cycle_time_ms=20.0,
        signals=[FrameSignalMapping(signal_ref="sig:wiper.speed", start_bit=0)],
    )
    did = DiagnosticDid(
        id="diag:vin",
        name="VIN",
        did=0xF190,
        data_length_bytes=17,
        access="read_only",
        signal_refs=["sig:wiper.speed"],
    )
    dtc = DiagnosticDtc(
        id="diag:lost_comm_wiper",
        name="LostCommWiper",
        dtc_code="U0100-87",
        severity="critical",
        signal_refs=["sig:wiper.speed"],
    )
    ecus = [
        ECU(
            id="ecu:lin_master",
            name="BodyMaster",
            ecu_type="ZONAL",
            asil_capability=ASIL.ASIL_B,
            os_platform="AUTOSAR_CP",
        ),
        ECU(
            id="ecu:wiper_motor",
            name="WiperMotor",
            ecu_type="ACTUATOR",
            asil_capability=ASIL.QM,
            os_platform="BAREMETAL",
        ),
    ]
    lin_bus = NetworkBus(
        id="bus:lin_body",
        name="LinBody",
        bus_type="LIN",
        bitrate_kbps=19,
        nodes=["ecu:lin_master", "ecu:wiper_motor"],
    )
    binding = CommunicationBinding(
        id="bind:lin.wiper",
        frame_binding=FrameBinding(
            frame_ref="frm:lin_body.wiper_cmd",
            bus_ref="bus:lin_body",
            tx_ecu_ref="ecu:lin_master",
            rx_ecu_refs=["ecu:wiper_motor"],
        ),
    )
    graph, diags = build_graph(
        LoadedProject(
            root=tmp_path,
            config=ArctionConfig(project_name="LinDiagDemo"),
            signals=[sig],
            frames=[frm],
            dids=[did],
            dtcs=[dtc],
            ecus=ecus,
            networks=[lin_bus],
            communication_bindings=[binding],
        )
    )
    assert diags == []

    # LDF export
    ldf_text = render_bus_ldf(graph, lin_bus)
    assert "LIN_description_file;" in ldf_text
    assert "WiperCmd: 18" in ldf_text
    assert "WiperSpeed" in ldf_text
    ldf_files = export_ldf(graph, tmp_path / "ldf")
    assert [p.name for p in ldf_files] == ["lin_body.ldf"]

    # ARXML uses LIN-UNCONDITIONAL-FRAME and XSD-ordered CATEGORY before ADMIN-DATA
    xml_text = render_arxml(graph)
    root = etree.fromstring(xml_text.encode("utf-8"))
    ns = {"a": AUTOSAR_NS}
    assert root.xpath(".//a:LIN-UNCONDITIONAL-FRAME", namespaces=ns)
    sys_el = root.xpath(".//a:SYSTEM", namespaces=ns)[0]
    sys_children = [etree.QName(c).localname for c in sys_el]
    assert sys_children.index("CATEGORY") < sys_children.index("ADMIN-DATA")

    # D2 & HTML ICD
    d2_files = export_d2(graph, tmp_path / "d2")
    assert {p.name for p in d2_files} == {"topology.d2", "functional.d2"}
    html = render_icd_html(graph)
    assert "<!DOCTYPE html>" in html
    assert "WiperCmd" in html

    # Bundle cleans stale files before writing manifest.sha256
    bundle_dir = tmp_path / "bundle"
    bundle_dir.mkdir(parents=True)
    stale_file = bundle_dir / "obsolete_stale.txt"
    stale_file.write_text("stale", encoding="utf-8")
    build_variant_bundle(graph, bundle_dir)
    assert not stale_file.exists()
    manifest_text = (bundle_dir / "manifest.sha256").read_text(encoding="utf-8")
    assert "obsolete_stale.txt" not in manifest_text
    assert "ldf/lin_body.ldf" in manifest_text
    assert "icd/icd.html" in manifest_text
    assert "diagrams/topology.d2" in manifest_text


def test_c_header_bus_namespaced_macros_avoid_cross_bus_dlc_collision(tmp_path: Path) -> None:
    sig1 = Signal(id="sig:b1.v", name="V1", datatype="uint8", bit_length=8)
    sig2 = Signal(id="sig:b2.v", name="V2", datatype="uint16", bit_length=16)
    frm1 = Frame(
        id="frm:bus1.status",
        name="StatusFrame",
        bus_type="CAN",
        can_id=0x100,
        dlc=4,
        send_type="cyclic",
        cycle_time_ms=20.0,
        signals=[FrameSignalMapping(signal_ref="sig:b1.v", start_bit=0)],
    )
    frm2 = Frame(
        id="frm:bus2.status",
        name="StatusFrame",
        bus_type="CAN",
        can_id=0x100,
        dlc=8,
        send_type="cyclic",
        cycle_time_ms=20.0,
        signals=[FrameSignalMapping(signal_ref="sig:b2.v", start_bit=0)],
    )
    ecus = [
        ECU(
            id="ecu:a",
            name="A",
            ecu_type="DOMAIN",
            asil_capability=ASIL.QM,
            os_platform="AUTOSAR_CP",
        ),
        ECU(
            id="ecu:b",
            name="B",
            ecu_type="DOMAIN",
            asil_capability=ASIL.QM,
            os_platform="AUTOSAR_CP",
        ),
    ]
    buses = [
        NetworkBus(
            id="bus:bus1",
            name="Bus1",
            bus_type="CAN",
            bitrate_kbps=500,
            nodes=["ecu:a", "ecu:b"],
        ),
        NetworkBus(
            id="bus:bus2",
            name="Bus2",
            bus_type="CAN",
            bitrate_kbps=500,
            nodes=["ecu:a", "ecu:b"],
        ),
    ]
    binds = [
        CommunicationBinding(
            id="bind:b1.status",
            frame_binding=FrameBinding(
                frame_ref="frm:bus1.status",
                bus_ref="bus:bus1",
                tx_ecu_ref="ecu:a",
                rx_ecu_refs=["ecu:b"],
            ),
        ),
        CommunicationBinding(
            id="bind:b2.status",
            frame_binding=FrameBinding(
                frame_ref="frm:bus2.status",
                bus_ref="bus:bus2",
                tx_ecu_ref="ecu:a",
                rx_ecu_refs=["ecu:b"],
            ),
        ),
    ]
    graph, diags = build_graph(
        LoadedProject(
            root=tmp_path,
            config=ArctionConfig(project_name="CrossBusCollision"),
            signals=[sig1, sig2],
            frames=[frm1, frm2],
            ecus=ecus,
            networks=buses,
            communication_bindings=binds,
        )
    )
    assert diags == []

    headers = {
        p.name: p.read_text(encoding="utf-8") for p in export_c_headers(graph, tmp_path / "h")
    }
    h1 = headers["arction_bus1.h"]
    h2 = headers["arction_bus2.h"]
    assert "ARCTION_BUS1_FRM_STATUSFRAME_DLC" in h1
    assert "ARCTION_BUS2_FRM_STATUSFRAME_DLC" in h2
    assert "ARCTION_BUS1_FRM_STATUSFRAME_DLC" not in h2


def test_dbc_importer_initial_value_not_double_scaled_and_arxml_parse_num(tmp_path: Path) -> None:
    # _parse_num must not parse leading zero as octal
    assert _parse_num("010") == 10
    assert _parse_num("0x10") == 16

    dbc_path = tmp_path / "sample.dbc"
    dbc_path.write_text(
        'VERSION ""\n'
        "NS_ :\n"
        "BS_:\n"
        "BU_: ECU_A ECU_B\n"
        "BO_ 256 TempMsg: 8 ECU_A\n"
        ' SG_ TempSig : 0|8@1+ (0.5,-40) [-40|87.5] "degC" ECU_B\n'
        'BA_DEF_ SG_ "GenSigStartValue" FLOAT 0 255;\n'
        'BA_ "GenSigStartValue" SG_ 256 TempSig 100;\n',
        encoding="utf-8",
    )
    out_dir = tmp_path / "imp"
    import_dbc(dbc_path, "bus:test_can", out_dir)
    loaded = load_project(out_dir)
    assert loaded.errors == []
    sig = loaded.signals[0]
    # cantools already scales GenSigStartValue=100 -> 100*0.5 - 40 = 10.0; must NOT scale twice
    assert sig.initial_value == pytest.approx(10.0)


def test_drc_multihop_routing_latency_and_e2e_helper_exemption(tmp_path: Path) -> None:
    sig_crc = Signal(
        id="sig:s.crc", name="SCrc", datatype="uint16", bit_length=16, asil=ASIL.ASIL_B
    )
    sig_cnt = Signal(id="sig:s.cnt", name="SCnt", datatype="uint8", bit_length=8, asil=ASIL.ASIL_B)
    sig_val = Signal(
        id="sig:s.val",
        name="SVal",
        datatype="uint16",
        bit_length=16,
        asil=ASIL.ASIL_B,
        e2e_profile="PROFILE_05",
    )
    frm1 = Frame(
        id="frm:b1.f1",
        name="F1",
        bus_type="CAN",
        can_id=0x100,
        dlc=8,
        send_type="cyclic",
        cycle_time_ms=10.0,
        e2e_protection=E2EProtection(
            profile="PROFILE_05",
            data_id=1,
            crc_signal_ref="sig:s.crc",
            counter_signal_ref="sig:s.cnt",
        ),
        signals=[
            FrameSignalMapping(signal_ref="sig:s.crc", start_bit=0, byte_order="intel"),
            FrameSignalMapping(signal_ref="sig:s.cnt", start_bit=16, byte_order="intel"),
            FrameSignalMapping(signal_ref="sig:s.val", start_bit=24, byte_order="intel"),
        ],
    )
    frm2 = Frame(
        id="frm:b2.f2",
        name="F2",
        bus_type="CAN",
        can_id=0x200,
        dlc=8,
        send_type="cyclic",
        cycle_time_ms=20.0,
        e2e_protection=E2EProtection(
            profile="PROFILE_05",
            data_id=2,
            crc_signal_ref="sig:s.crc",
            counter_signal_ref="sig:s.cnt",
        ),
        signals=[
            FrameSignalMapping(signal_ref="sig:s.crc", start_bit=0, byte_order="intel"),
            FrameSignalMapping(signal_ref="sig:s.cnt", start_bit=16, byte_order="intel"),
            FrameSignalMapping(signal_ref="sig:s.val", start_bit=24, byte_order="intel"),
        ],
    )
    comps = [
        LogicalComponent(
            id="comp:tx",
            name="Tx",
            asil=ASIL.ASIL_B,
            period_ms=2.0,
            wcet_ms=0.5,
            outputs=[Port(name="out", interface_ref="sig:s.val")],
        ),
        LogicalComponent(
            id="comp:rx",
            name="Rx",
            asil=ASIL.ASIL_B,
            period_ms=3.0,
            wcet_ms=0.5,
            inputs=[Port(name="in", interface_ref="sig:s.val")],
        ),
    ]
    chain = FunctionalChain(
        id="fc:hop",
        name="HopChain",
        asil=ASIL.ASIL_B,
        e2e_latency_budget_ms=50.0,
        steps=[
            FunctionalChainStep.model_validate(
                {"from": "comp:tx.out.out", "to": "comp:rx.in.in", "interface": "sig:s.val"}
            )
        ],
    )
    ecus = [
        ECU(
            id="ecu:src",
            name="Src",
            ecu_type="SMART_SENSOR",
            asil_capability=ASIL.ASIL_B,
            os_platform="BAREMETAL",
        ),
        ECU(
            id="ecu:gw",
            name="Gw",
            ecu_type="ZONAL",
            asil_capability=ASIL.ASIL_B,
            os_platform="AUTOSAR_CP",
        ),
        ECU(
            id="ecu:dst",
            name="Dst",
            ecu_type="ACTUATOR",
            asil_capability=ASIL.ASIL_B,
            os_platform="BAREMETAL",
        ),
    ]
    buses = [
        NetworkBus(
            id="bus:b1",
            name="B1",
            bus_type="CAN",
            bitrate_kbps=500,
            nodes=["ecu:src", "ecu:gw"],
        ),
        NetworkBus(
            id="bus:b2",
            name="B2",
            bus_type="CAN",
            bitrate_kbps=500,
            nodes=["ecu:gw", "ecu:dst"],
        ),
    ]
    graph, diags = build_graph(
        LoadedProject(
            root=tmp_path,
            config=ArctionConfig(project_name="MultiHop"),
            logical_components=comps,
            functional_chains=[chain],
            signals=[sig_crc, sig_cnt, sig_val],
            frames=[frm1, frm2],
            ecus=ecus,
            networks=buses,
            software_allocations=[
                SoftwareAllocation(id="alloc:tx", component_ref="comp:tx", ecu_ref="ecu:src"),
                SoftwareAllocation(id="alloc:rx", component_ref="comp:rx", ecu_ref="ecu:dst"),
            ],
            communication_bindings=[
                CommunicationBinding(
                    id="bind:b1.f1",
                    frame_binding=FrameBinding(
                        frame_ref="frm:b1.f1",
                        bus_ref="bus:b1",
                        tx_ecu_ref="ecu:src",
                        rx_ecu_refs=["ecu:gw"],
                    ),
                ),
                CommunicationBinding(
                    id="bind:b2.f2",
                    frame_binding=FrameBinding(
                        frame_ref="frm:b2.f2",
                        bus_ref="bus:b2",
                        tx_ecu_ref="ecu:gw",
                        rx_ecu_refs=["ecu:dst"],
                    ),
                ),
            ],
            signal_routings=[
                SignalRouting(
                    id="route:hop_val",
                    gateway_ecu_ref="ecu:gw",
                    source_bus_ref="bus:b1",
                    target_bus_ref="bus:b2",
                    frame_ref="frm:b1.f1",
                    target_frame_ref="frm:b2.f2",
                    signal_ref="sig:s.val",
                    latency_ms=1.5,
                )
            ],
        )
    )
    assert diags == []
    # Multi-hop BFS finds path ecu:src -> ecu:gw -> ecu:dst
    assert OrphanOrUnroutedSignalRule().check(graph) == []
    # E2E helper signals (CRC/CNT) with ASIL_B + e2e_profile=NONE are exempted on protected frames
    assert SafetySignalProtectionRule().check(graph) == []
    # Legacy summation: period (2+3) + both hops (10+20) + routing (1.5) = 36.5 ms
    sum_ms, _ = compute_chain_latency(graph, chain, latency_model="summation")
    assert sum_ms == pytest.approx(36.5)
    # Default WCRT includes component WCETs + CAN RTA (> 36.5ms, <= 50ms budget)
    wcrt_ms, _ = compute_chain_latency(graph, chain)
    assert 37.5 < wcrt_ms < 50.0
    assert LatencyBudgetRule().check(graph) == []


def test_wireshark_lua_avoids_200_local_limit_and_handles_fields(tmp_path: Path) -> None:
    services: list[ServiceInterface] = []
    bindings: list[CommunicationBinding] = []
    ecus = [
        ECU(
            id="ecu:srv",
            name="Srv",
            ecu_type="CENTRAL_COMPUTE",
            asil_capability=ASIL.QM,
            os_platform="AUTOSAR_AP",
            ip_address="10.0.0.1",
        ),
        ECU(
            id="ecu:cli",
            name="Cli",
            ecu_type="DOMAIN",
            asil_capability=ASIL.QM,
            os_platform="LINUX",
            ip_address="10.0.0.2",
        ),
    ]
    bus = NetworkBus(
        id="bus:eth",
        name="Eth",
        bus_type="AUTOMOTIVE_ETHERNET",
        bitrate_kbps=1_000_000,
        nodes=["ecu:srv", "ecu:cli"],
    )
    # 70 services * 4 items each would exceed Lua 5.2's 200-local limit if emitted as locals
    for i in range(70):
        sid = f"svc:bulk.s{i:03d}"
        services.append(
            ServiceInterface(
                id=sid,
                name=f"BulkSvc{i:03d}",
                service_id=0x1000 + i,
                datatypes=[
                    ServiceDatatype(name="Mode", kind="enum", values={0: "OFF", 1: "ON"}),
                ],
                methods=[
                    ServiceMethod(
                        name="do_op",
                        method_id=0x0001,
                        inputs=[ServiceFieldParam(name="mode", type="Mode")],
                    )
                ],
                events=[ServiceEvent(name="on_evt", event_id=0x8001, eventgroup_id=1)],
                fields=[
                    ServiceField(
                        name="state",
                        type="uint8",
                        has_getter=True,
                        has_setter=True,
                        has_notifier=True,
                    )
                ],
            )
        )
        bindings.append(
            CommunicationBinding(
                id=f"bind:s{i:03d}",
                service_binding=ServiceBinding(
                    service_ref=sid,
                    bus_ref="bus:eth",
                    provider_ecu_ref="ecu:srv",
                    consumer_ecu_refs=["ecu:cli"],
                    vlan_id=10,
                    protocol="UDP",
                    port=30500 + i,
                ),
            )
        )
    graph, diags = build_graph(
        LoadedProject(
            root=tmp_path,
            config=ArctionConfig(project_name="BulkLua"),
            services=services,
            ecus=ecus,
            networks=[bus],
            communication_bindings=bindings,
        )
    )
    assert diags == []
    lua = render_wireshark_lua(graph)
    assert "local E = {}" in lua
    assert "local D = {}" in lua
    assert "while msg_offset + 16 <= pkt_len do" in lua
    assert "iface_ver ==" in lua
    # Verify total top-level `local ` declarations stay far below 200
    top_level_locals = sum(1 for line in lua.splitlines() if line.startswith("local "))
    assert top_level_locals < 25


def test_diff_rejects_leading_dash_git_refs(example_poc_dir: Path) -> None:
    with pytest.raises(ValueError, match="must not start with '-'"):
        diff_architectures("--output=/tmp/pwn", "HEAD", repo_dir=example_poc_dir)
    with pytest.raises(ValueError, match="must not start with '-'"):
        diff_architectures("HEAD", "-evil", repo_dir=example_poc_dir)


def test_power_domain_host_ecu_budget_and_voltage_mismatch(tmp_path: Path) -> None:
    upstream = PowerDomain(
        id="pwr:battery",
        name="Battery12V",
        supply_voltage_v=12.0,
        channels=[FuseChannel(id="pwr:battery.feed", name="Feed", rated_current_a=50.0)],
    )
    pdc = ECU(
        id="ecu:pdc",
        name="PDC",
        ecu_type="ZONAL",
        asil_capability=ASIL.ASIL_B,
        os_platform="AUTOSAR_CP",
        power_in=PowerInput(
            source_ref="pwr:battery.feed", nominal_voltage_v=12.0, max_current_a=5.0
        ),
    )
    load_ecu = ECU(
        id="ecu:load",
        name="LoadEcu",
        ecu_type="ACTUATOR",
        asil_capability=ASIL.QM,
        os_platform="BAREMETAL",
        power_in=PowerInput(source_ref="pwr:pdc.ch1", nominal_voltage_v=48.0, max_current_a=8.0),
    )
    pdom = PowerDomain(
        id="pwr:pdc",
        name="PDC12V",
        supply_voltage_v=12.0,
        host_ecu_ref="ecu:pdc",
        channels=[FuseChannel(id="pwr:pdc.ch1", name="Ch1", rated_current_a=20.0)],
    )
    graph, diags = build_graph(
        LoadedProject(
            root=tmp_path,
            config=ArctionConfig(project_name="PowerMismatch"),
            ecus=[pdc, load_ecu],
            power_domains=[upstream, pdom],
        )
    )
    assert diags == []
    findings = FuseAndPowerBudgetRule().check(graph)
    # Expect both voltage mismatch (48V vs 12V) and host ECU current overflow (8A > 5A)
    assert any("voltage" in f.message.lower() for f in findings)
    assert any("host ecu" in f.message.lower() for f in findings)
    assert all(f.severity == Severity.ERROR for f in findings)


def test_diff_subgraph_mermaid_deleted_neighbors_and_canfd_bus_load(
    example_poc_dir: Path, tmp_path: Path
) -> None:
    flag_graph, _ = build_graph(slice_project_variant(load_project(example_poc_dir), "flagship_ev"))
    base_graph, _ = build_graph(slice_project_variant(load_project(example_poc_dir), "base_ev"))

    loads = compute_bus_loads(flag_graph)
    front = loads["bus:front_can"]
    assert front.worst_case_load_percent >= front.nominal_load_percent > 0

    # Verify ARXML SYSTEM child sequence: CATEGORY < ADMIN-DATA and MAPPINGS < ROOT-SW-COMPOSITIONS
    poc_xml = etree.fromstring(render_arxml(flag_graph).encode("utf-8"))
    poc_sys = poc_xml.xpath(".//a:SYSTEM", namespaces={"a": AUTOSAR_NS})[0]
    poc_sys_children = [etree.QName(c).localname for c in poc_sys]
    assert poc_sys_children.index("CATEGORY") < poc_sys_children.index("ADMIN-DATA")
    assert poc_sys_children.index("MAPPINGS") < poc_sys_children.index(
        "ROOT-SOFTWARE-COMPOSITIONS"
    )

    mmd = render_diff_subgraph_mermaid(
        base_graph,
        added_ids=set(),
        modified_ids=set(),
        removed_ids={"sig:body.matrix_zone_mask"},
        base_graph=flag_graph,
    )
    assert "sig:body.matrix_zone_mask" in mmd
    assert "frm_front_can_lighting_cmd_01" in mmd

    html_out = tmp_path / "icd_html_out"
    res_html = runner.invoke(
        app, ["export", str(example_poc_dir), "--format", "icd-html", "--out", str(html_out)]
    )
    assert res_html.exit_code == 0, res_html.output
    assert (html_out / "icd.html").is_file()

    d2_out = tmp_path / "d2_out"
    res_d2 = runner.invoke(
        app, ["diagram", str(example_poc_dir), "--format", "d2", "--out", str(d2_out)]
    )
    assert res_d2.exit_code == 0, res_d2.output
    assert (d2_out / "topology.d2").is_file()
