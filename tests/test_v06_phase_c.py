"""Phase C tests: loss-aware DBC/LDF/ARXML exchange engine and round-trips (NET11, ADR 0038)."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from typer.testing import CliRunner

from arction.cli import app
from arction.core.graph import build_graph
from arction.core.loader import LoadedProject, load_project
from arction.editor.session import ProjectSession
from arction.exporters.arxml import AUTOSAR_VERSION_SCHEMAS, export_arxml
from arction.exporters.dbc import export_dbc
from arction.exporters.ldf import export_ldf
from arction.importers import (
    FORMAT_SUPPORT_MATRIX,
    import_arxml,
    import_dbc,
    import_ldf,
)
from arction.initialize import initialize_project
from arction.schema.deployment import CommunicationBinding, FrameBinding
from arction.schema.interfaces import Frame, FrameSignalMapping, Signal
from arction.schema.project import ArctionConfig
from arction.schema.topology import (
    ECU,
    LinScheduleSlot,
    LinScheduleTable,
    NetworkBus,
)

runner = CliRunner()


def _build_can_fd_mux_graph(tmp_path: Path):
    ecus = [
        ECU(
            id="ecu:sensor_a",
            name="SensorA",
            ecu_type="SMART_SENSOR",
            asil_capability="QM",
            os_platform="AUTOSAR_CP",
        ),
        ECU(
            id="ecu:ctrl_b",
            name="CtrlB",
            ecu_type="DOMAIN",
            asil_capability="QM",
            os_platform="AUTOSAR_CP",
        ),
    ]
    bus = NetworkBus(
        id="bus:motion_fd",
        name="MotionFD",
        bus_type="CAN_FD",
        bitrate_bps=500_000,
        data_bitrate_bps=2_000_000,
        nodes=["ecu:sensor_a", "ecu:ctrl_b"],
    )
    signals = [
        Signal(
            id="sig:motion_fd.mux_sel",
            name="MuxSel",
            datatype="uint8",
            bit_length=8,
            scale=1.0,
            offset=0.0,
        ),
        Signal(
            id="sig:motion_fd.wheel_spd",
            name="WheelSpd",
            datatype="uint16",
            bit_length=16,
            scale=0.1,
            offset=-50.0,
            min=-50.0,
            max=250.0,
            unit="km/h",
            initial_value=10.0,
        ),
        Signal(
            id="sig:motion_fd.brake_temp",
            name="BrakeTemp",
            datatype="int16",
            bit_length=16,
            scale=0.5,
            offset=-40.0,
            min=-40.0,
            max=500.0,
            unit="degC",
            initial_value=25.0,
        ),
        Signal(
            id="sig:motion_fd.status_mode",
            name="StatusMode",
            datatype="enum",
            bit_length=4,
            values={0: "INIT", 1: "RUN", 2: "FAULT"},
        ),
    ]
    frm = Frame(
        id="frm:motion_fd.chassis_mux",
        name="ChassisMux",
        bus_type="CAN_FD",
        can_id=0x123,
        is_extended=False,
        is_fd=True,
        dlc=16,
        send_type="cyclic",
        cycle_time_ms=10.0,
        signals=[
            FrameSignalMapping(
                signal_ref="sig:motion_fd.mux_sel",
                start_bit=0,
                byte_order="intel",
                is_multiplexer=True,
            ),
            FrameSignalMapping(
                signal_ref="sig:motion_fd.wheel_spd",
                start_bit=8,
                byte_order="intel",
                mux_switch_value=0,
            ),
            FrameSignalMapping(
                signal_ref="sig:motion_fd.brake_temp",
                start_bit=15,
                byte_order="motorola",
                mux_switch_value=1,
            ),
            FrameSignalMapping(
                signal_ref="sig:motion_fd.status_mode",
                start_bit=24,
                byte_order="intel",
            ),
        ],
    )
    bind = CommunicationBinding(
        id="bind:motion_fd.chassis_mux",
        frame_binding=FrameBinding(
            frame_ref="frm:motion_fd.chassis_mux",
            bus_ref="bus:motion_fd",
            tx_ecu_ref="ecu:sensor_a",
            rx_ecu_refs=["ecu:ctrl_b"],
        ),
    )
    graph, diags = build_graph(
        LoadedProject(
            root=tmp_path,
            config=ArctionConfig(project_name="CanFdMuxTest", schema_version="1.3"),
            ecus=ecus,
            networks=[bus],
            signals=signals,
            frames=[frm],
            communication_bindings=[bind],
        )
    )
    assert diags == []
    return graph


def _build_lin_graph(tmp_path: Path, bitrate_bps: int = 19200):
    ecus = [
        ECU(
            id="ecu:zonal_body",
            name="ZonalBody",
            ecu_type="ZONAL",
            asil_capability="QM",
            os_platform="AUTOSAR_CP",
        ),
        ECU(
            id="ecu:mirror_left",
            name="MirrorLeft",
            ecu_type="ACTUATOR",
            asil_capability="QM",
            os_platform="BAREMETAL",
        ),
    ]
    signals = [
        Signal(
            id="sig:comfort.fold_cmd",
            name="FoldCmd",
            datatype="enum",
            bit_length=2,
            values={0: "IDLE", 1: "FOLD", 2: "UNFOLD"},
        ),
        Signal(
            id="sig:comfort.mirror_angle",
            name="MirrorAngle",
            datatype="uint8",
            bit_length=8,
            scale=0.5,
            offset=-10.0,
            min=-10.0,
            max=117.5,
            unit="deg",
            initial_value=15.0,
        ),
    ]
    frm = Frame(
        id="frm:comfort.mirror_cmd",
        name="MirrorCmd",
        bus_type="LIN",
        can_id=0x12,
        dlc=4,
        send_type="cyclic",
        cycle_time_ms=25.0,
        signals=[
            FrameSignalMapping(
                signal_ref="sig:comfort.fold_cmd", start_bit=0, byte_order="intel"
            ),
            FrameSignalMapping(
                signal_ref="sig:comfort.mirror_angle", start_bit=8, byte_order="intel"
            ),
        ],
    )
    bus = NetworkBus(
        id="bus:comfort",
        name="ComfortLIN",
        bus_type="LIN",
        bitrate_bps=bitrate_bps,
        lin_master_ref="ecu:zonal_body",
        nodes=["ecu:zonal_body", "ecu:mirror_left"],
        lin_schedule_tables=[
            LinScheduleTable(
                id="normal_schedule",
                name="NormalSchedule",
                operating_mode="normal",
                slots=[
                    LinScheduleSlot(
                        frame_ref="frm:comfort.mirror_cmd",
                        delay_ms=15.0,
                        slot_type="unconditional",
                    ),
                    LinScheduleSlot(delay_ms=10.0, slot_type="diagnostic"),
                ],
            )
        ],
    )
    bind = CommunicationBinding(
        id="bind:comfort.mirror_cmd",
        frame_binding=FrameBinding(
            frame_ref="frm:comfort.mirror_cmd",
            bus_ref="bus:comfort",
            tx_ecu_ref="ecu:zonal_body",
            rx_ecu_refs=["ecu:mirror_left"],
        ),
    )
    graph, diags = build_graph(
        LoadedProject(
            root=tmp_path,
            config=ArctionConfig(project_name="LinRoundtripTest", schema_version="1.3"),
            ecus=ecus,
            networks=[bus],
            signals=signals,
            frames=[frm],
            communication_bindings=[bind],
        )
    )
    assert diags == []
    return graph


def test_format_support_matrix_covers_all_declared_versions() -> None:
    assert set(FORMAT_SUPPORT_MATRIX) == {"dbc", "ldf", "arxml", "reqif"}
    assert FORMAT_SUPPORT_MATRIX["dbc"]["versions"] == ["CAN", "CAN_FD"]
    assert FORMAT_SUPPORT_MATRIX["ldf"]["versions"] == ["2.1", "2.2"]
    assert FORMAT_SUPPORT_MATRIX["reqif"]["versions"] == ["1.2"]
    assert FORMAT_SUPPORT_MATRIX["arxml"]["versions"] == [
        "r20-11",
        "r21-11",
        "r22-11",
        "r23-11",
        "r24-11",
        "r25-11",
        "r26-11",
    ]


def test_dbc_can_and_can_fd_multiplexed_roundtrip_and_unsupported_fields(
    tmp_path: Path,
) -> None:
    graph = _build_can_fd_mux_graph(tmp_path)
    dbc_files = export_dbc(graph, tmp_path / "dbc_out")
    assert len(dbc_files) == 1
    dbc_text = dbc_files[0].read_text(encoding="utf-8")
    assert "SG_ MuxSel M : 0|8@1+" in dbc_text
    assert "SG_ WheelSpd m0 : 8|16@1+" in dbc_text
    assert "SG_ BrakeTemp m1 : 15|16@0-" in dbc_text

    # Re-import and verify field-by-field parity including multiplexing
    imp_dir = tmp_path / "dbc_imp"
    rep = import_dbc(dbc_files[0], "bus:motion_fd", imp_dir, bitrate_kbps=500)
    assert rep.exchange.format == "dbc"
    assert rep.exchange.version == "CAN_FD"
    loaded = load_project(imp_dir)
    assert loaded.errors == []
    assert loaded.config.schema_version == "1.6"
    assert loaded.networks[0].effective_bitrate_bps == 500_000
    imp_frm = loaded.frames[0]
    assert imp_frm.can_id == 0x123
    assert imp_frm.is_fd is True
    assert imp_frm.dlc == 16
    assert imp_frm.cycle_time_ms == 10.0

    by_ref = {m.signal_ref: m for m in imp_frm.signals}
    assert by_ref["sig:motion_fd.mux_sel"].is_multiplexer is True
    assert by_ref["sig:motion_fd.wheel_spd"].mux_switch_value == 0
    assert by_ref["sig:motion_fd.wheel_spd"].byte_order == "intel"
    assert by_ref["sig:motion_fd.brake_temp"].mux_switch_value == 1
    assert by_ref["sig:motion_fd.brake_temp"].byte_order == "motorola"
    sigs_by_id = {s.id: s for s in loaded.signals}
    assert sigs_by_id["sig:motion_fd.wheel_spd"].unit == "km/h"
    assert sigs_by_id["sig:motion_fd.wheel_spd"].initial_value == pytest.approx(10.0)
    assert sigs_by_id["sig:motion_fd.status_mode"].values == {0: "INIT", 1: "RUN", 2: "FAULT"}

    # NET11-AC3: unsupported DBC constructs are never silently dropped
    dbc_with_unsup = tmp_path / "unsup.dbc"
    dbc_with_unsup.write_text(
        dbc_text
        + '\nEV_ EnvIgnition: 0 [0|1] "" 0 1 DUMMY_NODE_VECTOR0 Vector__XXX;\n'
        + 'BA_DEF_ BO_ "VendorCustomTag" STRING ;\n'
        + 'BA_ "VendorCustomTag" BO_ 291 "oem_only";\n',
        encoding="utf-8",
    )
    rep_unsup = import_dbc(dbc_with_unsup, "bus:motion_fd", tmp_path / "dbc_unsup_imp")
    fields = {i.field for i in rep_unsup.exchange.unsupported_fields}
    assert "EV_" in fields
    assert 'BA_ "VendorCustomTag"' in fields


@pytest.mark.parametrize(
    ("lin_version", "bitrate_bps"),
    [("2.1", 19200), ("2.2", 9600)],
)
def test_ldf_2_1_and_2_2_roundtrip_and_unsupported_sections(
    tmp_path: Path,
    lin_version: str,
    bitrate_bps: int,
) -> None:
    graph = _build_lin_graph(tmp_path, bitrate_bps=bitrate_bps)
    ldf_files = export_ldf(graph, tmp_path / f"ldf_{lin_version}", lin_version=lin_version)  # type: ignore[arg-type]
    assert len(ldf_files) == 1
    ldf_text = ldf_files[0].read_text(encoding="utf-8")
    assert f'LIN_protocol_version = "{lin_version}";' in ldf_text

    imp_dir = tmp_path / f"ldf_imp_{lin_version}"
    rep = import_ldf(ldf_files[0], "bus:comfort", imp_dir)
    assert rep.protocol_version == lin_version
    assert rep.bitrate_bps == bitrate_bps
    assert rep.schedule_table_count == 1

    loaded = load_project(imp_dir)
    assert loaded.errors == []
    assert loaded.config.schema_version == "1.6"
    bus = loaded.networks[0]
    assert bus.effective_bitrate_bps == bitrate_bps
    assert bus.lin_master_ref == "ecu:zonal_body"
    assert len(bus.lin_schedule_tables) == 1
    slots = bus.lin_schedule_tables[0].slots
    assert len(slots) == 2
    assert slots[0].slot_type == "unconditional"
    assert slots[0].delay_ms == 15.0
    assert slots[1].slot_type == "diagnostic"
    assert slots[1].delay_ms == 10.0

    sigs = {s.name: s for s in loaded.signals}
    assert sigs["FoldCmd"].values == {0: "IDLE", 1: "FOLD", 2: "UNFOLD"}
    assert sigs["MirrorAngle"].scale == pytest.approx(0.5)
    assert sigs["MirrorAngle"].offset == pytest.approx(-10.0)
    assert sigs["MirrorAngle"].unit == "deg"
    assert sigs["MirrorAngle"].initial_value == pytest.approx(15.0)

    # NET11-AC3: unsupported LDF sections explicitly reported
    ldf_unsup = tmp_path / f"unsup_{lin_version}.ldf"
    ldf_unsup.write_text(
        ldf_text
        + "\nEvent_triggered_frames {\n  EvtFrame: NormalSchedule, 0x20, MirrorCmd;\n}\n"
        + "Sporadic_frames {\n  SporFrame: MirrorCmd;\n}\n",
        encoding="utf-8",
    )
    rep_u = import_ldf(ldf_unsup, "bus:comfort", tmp_path / f"ldf_u_{lin_version}")
    u_fields = {i.field for i in rep_u.exchange.unsupported_fields}
    assert "Event_triggered_frames" in u_fields
    assert "Sporadic_frames" in u_fields


@pytest.mark.parametrize("autosar_version", sorted(AUTOSAR_VERSION_SCHEMAS))
def test_arxml_roundtrip_all_declared_versions_and_unsupported_elements(
    tmp_path: Path,
    autosar_version: str,
) -> None:
    graph = _build_can_fd_mux_graph(tmp_path)
    out_files = export_arxml(
        graph, tmp_path / f"arxml_{autosar_version}", autosar_version=autosar_version
    )
    assert len(out_files) == 1
    imp_dir = tmp_path / f"arxml_imp_{autosar_version}"
    rep = import_arxml(out_files[0], imp_dir)
    assert rep.autosar_version == autosar_version
    assert rep.exchange.version == autosar_version
    assert rep.bus_count == 1
    assert rep.ecu_count == 2
    assert rep.frame_count == 1
    assert rep.signal_count == 4

    loaded = load_project(imp_dir)
    assert loaded.errors == []
    imp_graph, diags = build_graph(loaded)
    assert diags == []
    assert set(imp_graph.buses) == {"bus:motion_fd"}
    assert set(imp_graph.ecus) == {"ecu:sensor_a", "ecu:ctrl_b"}

    # NET11-AC3: unsupported ARXML elements explicitly reported (check on r24-11)
    if autosar_version == "r24-11":
        xml_txt = out_files[0].read_text(encoding="utf-8")
        injected = xml_txt.replace(
            "</AR-PACKAGES>",
            "<AR-PACKAGE><SHORT-NAME>VendorExt</SHORT-NAME><ELEMENTS>"
            "<FLEXRAY-CLUSTER><SHORT-NAME>LegacyFR</SHORT-NAME></FLEXRAY-CLUSTER>"
            "<TIMING-EXTENSION><SHORT-NAME>Timex1</SHORT-NAME></TIMING-EXTENSION>"
            "</ELEMENTS></AR-PACKAGE></AR-PACKAGES>",
        )
        u_path = tmp_path / "unsup.arxml"
        u_path.write_text(injected, encoding="utf-8")
        rep_u = import_arxml(u_path, tmp_path / "arxml_unsup_imp")
        u_fields = {i.field for i in rep_u.exchange.unsupported_fields}
        assert "FLEXRAY-CLUSTER" in u_fields
        assert "TIMING-EXTENSION" in u_fields


def test_studio_exchange_rpcs_preview_apply_undo_and_failure_zero_pollution(
    tmp_path: Path,
) -> None:
    root = initialize_project(
        tmp_path / "proj",
        name="ExchangeStudioTest",
        architecture="zonal",
        zones=1,
        central=1,
        network="CAN_FD",
    )
    session = ProjectSession(root)
    try:
        matrix = session.call("exchange.matrix", {})
        assert "dbc" in matrix["formats"]
        assert "ldf" in matrix["formats"]
        assert "arxml" in matrix["formats"]

        # 1. Corrupt LDF import fails cleanly with ZERO model pollution (NET11-AC4)
        before_sources = dict(session.sources)
        before_version = session.version
        with pytest.raises(ValueError, match="Failed to parse LDF"):
            session.call(
                "exchange.applyImport",
                {
                    "version": session.version,
                    "format": "ldf",
                    "content": "NOT A VALID LDF FILE",
                    "bus_id": "bus:bad",
                },
            )
        assert session.sources == before_sources
        assert session.version == before_version

        # 2. Preview & Apply valid LDF import with single-step undo
        lin_graph = _build_lin_graph(tmp_path)
        ldf_file = export_ldf(lin_graph, tmp_path / "ldf_src", lin_version="2.2")[0]
        ldf_text = ldf_file.read_text(encoding="utf-8")

        preview = session.call(
            "exchange.previewImport",
            {
                "version": session.version,
                "format": "ldf",
                "content": ldf_text,
                "filename": "comfort.ldf",
                "bus_id": "bus:comfort",
            },
        )
        assert preview["summary"]["add_count"] >= 5
        assert session.sources == before_sources  # preview never mutates

        applied = session.call(
            "exchange.applyImport",
            {
                "version": session.version,
                "format": "ldf",
                "content": ldf_text,
                "filename": "comfort.ldf",
                "bus_id": "bus:comfort",
            },
        )
        assert applied["applied"] is True
        ids_after = {r["id"] for r in session.rows}
        assert "bus:comfort" in ids_after
        assert "frm:comfort.mirror_cmd" in ids_after

        # Re-importing with conflict_strategy="skip" produces zero additions and lists conflicts
        re_preview = session.call(
            "exchange.previewImport",
            {
                "version": session.version,
                "format": "ldf",
                "content": ldf_text,
                "bus_id": "bus:comfort",
                "conflict_strategy": "skip",
            },
        )
        assert re_preview["summary"]["skip_count"] >= 5
        assert re_preview["summary"]["add_count"] == 0

        # Export back via exchange.export with explicit LDF 2.2 export_version
        exported = session.call(
            "exchange.export",
            {"version": session.version, "format": "ldf", "export_version": "2.2"},
        )
        assert exported["format"] == "ldf"
        assert exported["version"] == "2.2"
        assert len(exported["files"]) == 1
        assert "19.200 kbps" in exported["files"][0]["content"]

        # Single-step undo reverts the entire LDF import
        session.call("history.undo", {"version": session.version})
        assert session.sources == before_sources
    finally:
        session.close()


def test_cli_import_ldf_and_report_json(tmp_path: Path) -> None:
    lin_graph = _build_lin_graph(tmp_path, bitrate_bps=19200)
    ldf_file = export_ldf(lin_graph, tmp_path / "cli_ldf", lin_version="2.1")[0]
    out_dir = tmp_path / "cli_ldf_imp"
    report_path = tmp_path / "ldf_report.json"

    res = runner.invoke(
        app,
        [
            "import",
            "ldf",
            str(ldf_file),
            "--bus",
            "bus:comfort",
            "--out",
            str(out_dir),
            "--report-json",
            str(report_path),
        ],
    )
    assert res.exit_code == 0, res.output
    assert "19200 bit/s" in res.output
    assert report_path.is_file()
    rep_json = json.loads(report_path.read_text(encoding="utf-8"))
    assert rep_json["format"] == "ldf"
    assert rep_json["version"] == "2.1"
    assert rep_json["mapped_entities"]["buses"] == 1
