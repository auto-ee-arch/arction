"""Tests for deterministic AUTOSAR ARXML exporter, cantools parity, and ARXML importer."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import cantools
import pytest
from lxml import etree
from typer.testing import CliRunner

from arction.cli import app
from arction.core.graph import ArchitectureGraph, build_graph
from arction.core.loader import LoadedProject, load_project
from arction.core.slicer import slice_project_variant
from arction.drc import BitOverlapAndBoundsRule
from arction.exporters.arxml import AUTOSAR_NS, export_arxml, render_arxml
from arction.exporters.dbc import export_dbc
from arction.importers.arxml_importer import import_arxml
from arction.schema.common import ASIL
from arction.schema.deployment import CommunicationBinding, FrameBinding, ServiceBinding
from arction.schema.interfaces import (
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
from arction.schema.topology import ECU, Connector, NetworkBus, Pin

runner = CliRunner()


def _load_poc_graph(example_poc_dir: Path, variant: str | None = None) -> ArchitectureGraph:
    loaded = load_project(example_poc_dir)
    assert loaded.errors == []
    if variant is not None:
        loaded = slice_project_variant(loaded, variant)
    graph, diags = build_graph(loaded)
    assert diags == []
    return graph


def _strip_admin_data(xml_text: str) -> str:
    root = etree.fromstring(xml_text.encode("utf-8"))
    for ad in root.xpath(".//*[local-name()='ADMIN-DATA']"):
        parent = ad.getparent()
        if parent is not None:
            parent.remove(ad)
    return etree.tostring(
        root, xml_declaration=True, encoding="UTF-8", pretty_print=True
    ).decode("utf-8")


def test_arxml_render_deterministic_and_version_selection(example_poc_dir: Path) -> None:
    graph = _load_poc_graph(example_poc_dir, "flagship_ev")

    xml_a = render_arxml(graph)
    xml_b = render_arxml(graph)
    assert xml_a == xml_b
    assert "AUTOSAR_00051.xsd" in xml_a
    assert "AUTOSAR_00055.xsd" not in xml_a

    xml_r26 = render_arxml(graph, autosar_version="r26-11")
    assert "AUTOSAR_00055.xsd" in xml_r26
    assert "AUTOSAR_00051.xsd" not in xml_r26

    xml_r21 = render_arxml(graph, autosar_version="r21-11")
    assert "AUTOSAR_00050.xsd" in xml_r21

    with pytest.raises(ValueError, match="Unsupported autosar_version"):
        render_arxml(graph, autosar_version="r99-99")


def test_arxml_contains_someip_ecu_and_swc_elements(example_poc_dir: Path) -> None:
    graph = _load_poc_graph(example_poc_dir, "flagship_ev")
    xml_text = render_arxml(graph)
    root = etree.fromstring(xml_text.encode("utf-8"))

    ns = {"a": AUTOSAR_NS}
    services = root.xpath(".//a:SERVICE-INTERFACE/a:SHORT-NAME/text()", namespaces=ns)
    deployments = root.xpath(
        ".//a:SOMEIP-SERVICE-INTERFACE-DEPLOYMENT/a:SHORT-NAME/text()", namespaces=ns
    )
    ecus = root.xpath(".//a:ECU-INSTANCE/a:SHORT-NAME/text()", namespaces=ns)
    swcs = root.xpath(
        ".//a:APPLICATION-SW-COMPONENT-TYPE/a:SHORT-NAME/text()", namespaces=ns
    )

    assert {"ExteriorLightingService", "RearLightingService"} <= set(services)
    assert len(deployments) == 2
    assert len(ecus) == len(graph.ecus)
    assert len(swcs) == len(graph.components)


@pytest.mark.parametrize("variant", ["flagship_ev", "base_ev"])
def test_cantools_arxml_vs_dbc_encode_decode_parity_on_poc(
    example_poc_dir: Path,
    tmp_path: Path,
    variant: str,
) -> None:
    graph = _load_poc_graph(example_poc_dir, variant)

    arxml_paths = export_arxml(graph, tmp_path / "arxml")
    assert len(arxml_paths) == 1
    dbc_paths = export_dbc(graph, tmp_path / "dbc")
    assert {p.name for p in dbc_paths} == {"front_can.dbc", "rear_can.dbc"}

    arxml_db = cantools.database.load_file(str(arxml_paths[0]), database_format="arxml")
    dbc_msgs: dict[str, Any] = {}
    for dbc_p in dbc_paths:
        db = cantools.database.load_file(str(dbc_p))
        for msg in db.messages:
            dbc_msgs[msg.name] = msg

    expected_frames = {"SensorCluster_01", "LightingCmd_01", "WelcomeCmd_01", "TailCmd_01"}
    assert expected_frames <= set(dbc_msgs)

    arxml_msgs = {m.name: m for m in arxml_db.messages}
    assert expected_frames <= set(arxml_msgs)

    vectors: dict[str, list[dict[str, Any]]] = {
        "SensorCluster_01": [
            {
                "SensorCluster01_CRC": 0x00,
                "SensorCluster01_AliveCnt": 0,
                "AmbientLightLux": 0,
                "AmbientLightValid": 0,
            },
            {
                "SensorCluster01_CRC": 0xA5,
                "SensorCluster01_AliveCnt": 14,
                "AmbientLightLux": 3999,
                "AmbientLightValid": 1,
            },
        ],
        "LightingCmd_01": (
            [
                {
                    "LightingCmd01_CRC": 0x5C,
                    "LightingCmd01_AliveCnt": 9,
                    "HeadlightBeamCmd": 3,
                    "MatrixZoneMask": 0xA55A,
                },
                {
                    "LightingCmd01_CRC": 0xFF,
                    "LightingCmd01_AliveCnt": 1,
                    "HeadlightBeamCmd": 0,
                    "MatrixZoneMask": 0x0001,
                },
            ]
            if variant == "flagship_ev"
            else [
                {
                    "LightingCmd01_CRC": 0x5C,
                    "LightingCmd01_AliveCnt": 9,
                    "HeadlightBeamCmd": 2,
                },
                {
                    "LightingCmd01_CRC": 0x11,
                    "LightingCmd01_AliveCnt": 4,
                    "HeadlightBeamCmd": 1,
                },
            ]
        ),
        "WelcomeCmd_01": [
            {"WelcomeModeCmd": 0},
            {"WelcomeModeCmd": 3},
        ],
        "TailCmd_01": [
            {"TailCmd01_CRC": 0x33, "TailCmd01_AliveCnt": 5, "RearTailCmd": 2},
            {"TailCmd01_CRC": 0xCC, "TailCmd01_AliveCnt": 12, "RearTailCmd": 3},
        ],
    }

    for fname in sorted(expected_frames):
        m_arxml = arxml_msgs[fname]
        m_dbc = dbc_msgs[fname]
        assert m_arxml.frame_id == m_dbc.frame_id
        assert m_arxml.length == m_dbc.length
        assert m_arxml.is_extended_frame == m_dbc.is_extended_frame
        assert {s.name for s in m_arxml.signals} == {s.name for s in m_dbc.signals}

        for payload in vectors[fname]:
            raw_dbc = m_dbc.encode(payload)
            raw_arxml = m_arxml.encode(payload)
            assert raw_arxml == raw_dbc, f"Encode mismatch for {fname} ({variant}): {payload}"
            dec_dbc = m_dbc.decode(raw_dbc, decode_choices=False)
            dec_arxml = m_arxml.decode(raw_arxml, decode_choices=False)
            assert dec_arxml == dec_dbc, f"Decode mismatch for {fname} ({variant})"


def test_cantools_arxml_vs_dbc_edge_case_signals(tmp_path: Path) -> None:
    """Verify float32, float64, signed int16 (scale/offset), enum, and extended CAN ID parity."""
    signals = [
        Signal(
            id="sig:edge.f32_val",
            name="EdgeFloat32",
            datatype="float32",
            bit_length=32,
            asil=ASIL.QM,
        ),
        Signal(
            id="sig:edge.f64_val",
            name="EdgeFloat64",
            datatype="float64",
            bit_length=64,
            asil=ASIL.QM,
        ),
        Signal(
            id="sig:edge.signed_temp",
            name="EdgeSignedTemp",
            datatype="int16",
            bit_length=16,
            scale=0.1,
            offset=-40.0,
            min=-300.0,
            max=300.0,
            unit="degC",
            asil=ASIL.QM,
        ),
        Signal(
            id="sig:edge.mode_enum",
            name="EdgeModeEnum",
            datatype="enum",
            bit_length=4,
            min=0,
            max=3,
            values={0: "INIT", 1: "RUN", 2: "DEGRADED", 3: "FAULT"},
            asil=ASIL.QM,
        ),
    ]
    frame = Frame(
        id="frm:edge_can.edge_frame",
        name="EdgeFrame_01",
        bus_type="CAN_FD",
        can_id=0x18FEF100,
        is_extended=True,
        is_fd=True,
        dlc=20,
        send_type="cyclic",
        cycle_time_ms=50.0,
        signals=[
            FrameSignalMapping(signal_ref="sig:edge.f32_val", start_bit=0, byte_order="intel"),
            FrameSignalMapping(signal_ref="sig:edge.f64_val", start_bit=32, byte_order="intel"),
            FrameSignalMapping(
                signal_ref="sig:edge.signed_temp", start_bit=103, byte_order="motorola"
            ),
            FrameSignalMapping(signal_ref="sig:edge.mode_enum", start_bit=112, byte_order="intel"),
        ],
    )
    ecus = [
        ECU(
            id="ecu:tx_node",
            name="TxNode",
            ecu_type="DOMAIN",
            asil_capability=ASIL.QM,
            os_platform="AUTOSAR_CP",
            connectors=[
                Connector(
                    id="conn:a",
                    pins=[
                        Pin(pin="1", role="CAN_H"),
                        Pin(pin="2", role="CAN_L"),
                    ],
                )
            ],
        ),
        ECU(
            id="ecu:rx_node",
            name="RxNode",
            ecu_type="DOMAIN",
            asil_capability=ASIL.QM,
            os_platform="AUTOSAR_CP",
        ),
    ]
    bus = NetworkBus(
        id="bus:edge_can",
        name="EdgeCan",
        bus_type="CAN_FD",
        bitrate_kbps=500,
        data_bitrate_kbps=2000,
        nodes=["ecu:tx_node", "ecu:rx_node"],
    )
    binding = CommunicationBinding(
        id="bind:edge_can.edge_frame",
        frame_binding=FrameBinding(
            frame_ref="frm:edge_can.edge_frame",
            bus_ref="bus:edge_can",
            tx_ecu_ref="ecu:tx_node",
            rx_ecu_refs=["ecu:rx_node"],
        ),
    )

    loaded = LoadedProject(
        root=tmp_path,
        config=ArctionConfig(project_name="EdgeCaseProject"),
        signals=signals,
        frames=[frame],
        ecus=ecus,
        networks=[bus],
        communication_bindings=[binding],
    )
    graph, diags = build_graph(loaded)
    assert diags == []
    assert BitOverlapAndBoundsRule().check(graph) == []

    arxml_path = export_arxml(graph, tmp_path / "arxml")[0]
    dbc_path = export_dbc(graph, tmp_path / "dbc")[0]

    arxml_db = cantools.database.load_file(str(arxml_path), database_format="arxml")
    dbc_db = cantools.database.load_file(str(dbc_path))

    m_arxml = arxml_db.get_message_by_name("EdgeFrame_01")
    m_dbc = dbc_db.get_message_by_name("EdgeFrame_01")

    assert m_arxml.frame_id == 0x18FEF100
    assert m_arxml.is_extended_frame is True
    assert m_dbc.is_extended_frame is True
    assert m_arxml.length == 20

    test_vectors = [
        {
            "EdgeFloat32": -12.5,
            "EdgeFloat64": 3.141592653589793,
            "EdgeSignedTemp": -163.4,
            "EdgeModeEnum": 2,
        },
        {
            "EdgeFloat32": 0.0,
            "EdgeFloat64": -987654.3210123,
            "EdgeSignedTemp": 125.0,
            "EdgeModeEnum": 0,
        },
    ]

    for vec in test_vectors:
        raw_dbc = m_dbc.encode(vec)
        raw_arxml = m_arxml.encode(vec)
        assert raw_arxml == raw_dbc, f"Edge-case encode mismatch: {vec}"

        dec_dbc = m_dbc.decode(raw_dbc, decode_choices=False)
        dec_arxml = m_arxml.decode(raw_arxml, decode_choices=False)
        assert dec_arxml["EdgeModeEnum"] == dec_dbc["EdgeModeEnum"]
        assert dec_arxml["EdgeSignedTemp"] == pytest.approx(dec_dbc["EdgeSignedTemp"])
        assert dec_arxml["EdgeFloat32"] == pytest.approx(dec_dbc["EdgeFloat32"])
        assert dec_arxml["EdgeFloat64"] == pytest.approx(dec_dbc["EdgeFloat64"])


def test_arxml_roundtrip_import_api_and_cli_on_exported_and_brownfield(
    example_poc_dir: Path,
    tmp_path: Path,
) -> None:
    graph = _load_poc_graph(example_poc_dir, "flagship_ev")
    arxml_file = export_arxml(graph, tmp_path / "exported")[0]

    # 1. API import on exported ARXML (with ADMIN-DATA)
    api_out = tmp_path / "imported_api"
    report = import_arxml(arxml_file, api_out)
    assert report.bus_count == len(graph.buses)
    assert report.ecu_count == len(graph.ecus)
    assert report.frame_count == len(graph.frames)
    assert report.signal_count == len(graph.signals)
    assert report.service_count == len(graph.services)
    assert report.component_count == len(graph.components)

    loaded_api = load_project(api_out)
    assert loaded_api.errors == []
    imp_graph, imp_diags = build_graph(loaded_api)
    assert imp_diags == []
    assert set(imp_graph.buses) == set(graph.buses)
    assert set(imp_graph.ecus) == set(graph.ecus)
    assert set(imp_graph.frames) == set(graph.frames)
    assert set(imp_graph.signals) == set(graph.signals)
    assert set(imp_graph.services) == set(graph.services)
    assert set(imp_graph.components) == set(graph.components)

    res_check_api = runner.invoke(app, ["check", str(api_out)])
    assert res_check_api.exit_code == 0, res_check_api.output

    # 2. CLI import on brownfield ARXML (with <ADMIN-DATA> completely stripped)
    brownfield_arxml = tmp_path / "brownfield.arxml"
    brownfield_arxml.write_text(
        _strip_admin_data(arxml_file.read_text(encoding="utf-8")), encoding="utf-8"
    )
    cli_out = tmp_path / "imported_brownfield"
    res_imp = runner.invoke(app, ["import", "arxml", str(brownfield_arxml), "--out", str(cli_out)])
    assert res_imp.exit_code == 0, res_imp.output
    assert "Imported" in res_imp.output

    loaded_bf = load_project(cli_out)
    assert loaded_bf.errors == []
    bf_graph, bf_diags = build_graph(loaded_bf)
    assert bf_diags == []
    assert len(bf_graph.buses) == len(graph.buses)
    assert len(bf_graph.ecus) == len(graph.ecus)
    assert len(bf_graph.frames) == len(graph.frames)
    assert len(bf_graph.signals) == len(graph.signals)
    assert len(bf_graph.services) == len(graph.services)
    assert len(bf_graph.components) == len(graph.components)

    res_check_bf = runner.invoke(app, ["check", str(cli_out)])
    assert res_check_bf.exit_code == 0, res_check_bf.output


def test_arxml_roundtrip_rich_someip_service_events_fields_and_datatypes(
    tmp_path: Path,
) -> None:
    svc = ServiceInterface(
        id="svc:adas.perception",
        name="PerceptionService",
        service_id=0x3301,
        major_version=2,
        minor_version=4,
        datatypes=[
            ServiceDatatype(
                name="ObjClass",
                kind="enum",
                values={0: "UNKNOWN", 1: "VEHICLE", 2: "PEDESTRIAN"},
            ),
            ServiceDatatype(
                name="TrackItem",
                kind="struct",
                fields=[
                    ServiceFieldParam(name="track_id", type="uint32"),
                    ServiceFieldParam(name="cls", type="ObjClass"),
                ],
            ),
            ServiceDatatype(
                name="TrackList",
                kind="array",
                element_type="TrackItem",
            ),
        ],
        methods=[
            ServiceMethod(
                name="clear_tracks",
                method_id=0x0005,
                fire_and_forget=True,
                inputs=[ServiceFieldParam(name="force", type="bool")],
            )
        ],
        events=[
            ServiceEvent(
                name="tracks_updated",
                event_id=0x8002,
                eventgroup_id=3,
                payload=[ServiceFieldParam(name="tracks", type="TrackList")],
            )
        ],
        fields=[
            ServiceField(
                name="sensor_fps",
                type="uint16",
                has_getter=True,
                has_setter=True,
                has_notifier=True,
            )
        ],
    )
    ecus = [
        ECU(
            id="ecu:fusion",
            name="FusionCompute",
            ecu_type="CENTRAL_COMPUTE",
            asil_capability=ASIL.ASIL_B,
            os_platform="AUTOSAR_AP",
            ip_address="10.20.0.1",
        ),
        ECU(
            id="ecu:planner",
            name="PlannerCompute",
            ecu_type="DOMAIN",
            asil_capability=ASIL.ASIL_B,
            os_platform="LINUX",
            ip_address="10.20.0.2",
        ),
    ]
    bus = NetworkBus(
        id="bus:eth_adas",
        name="EthAdas",
        bus_type="AUTOMOTIVE_ETHERNET",
        bitrate_kbps=1_000_000,
        vlan_id=20,
        nodes=["ecu:fusion", "ecu:planner"],
    )
    bind = CommunicationBinding(
        id="bind:eth.perception",
        service_binding=ServiceBinding(
            service_ref="svc:adas.perception",
            bus_ref="bus:eth_adas",
            provider_ecu_ref="ecu:fusion",
            consumer_ecu_refs=["ecu:planner"],
            vlan_id=20,
            protocol="TCP",
            port=31001,
        ),
    )
    graph, diags = build_graph(
        LoadedProject(
            root=tmp_path,
            config=ArctionConfig(project_name="RichSomeIp"),
            services=[svc],
            ecus=ecus,
            networks=[bus],
            communication_bindings=[bind],
        )
    )
    assert diags == []

    arxml_file = export_arxml(graph, tmp_path / "out")[0]
    imp_dir = tmp_path / "imported"
    report = import_arxml(arxml_file, imp_dir)
    assert report.service_count == 1
    assert report.bus_count == 1
    assert report.ecu_count == 2

    loaded = load_project(imp_dir)
    assert loaded.errors == []
    imp_graph, imp_diags = build_graph(loaded)
    assert imp_diags == []

    imp_svc = imp_graph.services["svc:adas.perception"]
    assert imp_svc.service_id == 0x3301
    assert imp_svc.major_version == 2
    assert imp_svc.minor_version == 4
    assert [m.name for m in imp_svc.methods] == ["clear_tracks"]
    assert imp_svc.methods[0].fire_and_forget is True
    assert [e.name for e in imp_svc.events] == ["tracks_updated"]
    assert imp_svc.events[0].event_id == 0x8002
    assert imp_svc.events[0].eventgroup_id == 3
    assert [f.name for f in imp_svc.fields] == ["sensor_fps"]
    assert {dt.name for dt in imp_svc.datatypes} == {"ObjClass", "TrackItem", "TrackList"}

