"""Tests for deterministic ISO C99 header exporter, C99 compilation, and cantools parity."""

from __future__ import annotations

import subprocess
from pathlib import Path

import cantools
from typer.testing import CliRunner

from arction.cli import app
from arction.core.graph import ArchitectureGraph, build_graph
from arction.core.loader import LoadedProject, load_project
from arction.core.slicer import slice_project_variant
from arction.drc import BitOverlapAndBoundsRule
from arction.exporters.c_headers import export_c_headers
from arction.exporters.dbc import export_dbc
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
from arction.schema.topology import ECU, NetworkBus

runner = CliRunner()


def _load_poc_graph(example_poc_dir: Path, variant: str = "flagship_ev") -> ArchitectureGraph:
    loaded = slice_project_variant(load_project(example_poc_dir), variant)
    graph, diags = build_graph(loaded)
    assert diags == []
    return graph


def test_c_headers_export_deterministic_and_services_contents(
    example_poc_dir: Path,
    tmp_path: Path,
) -> None:
    graph = _load_poc_graph(example_poc_dir, "flagship_ev")

    dir_a = tmp_path / "run_a"
    dir_b = tmp_path / "run_b"
    files_a = export_c_headers(graph, dir_a)
    files_b = export_c_headers(graph, dir_b)

    assert [p.name for p in files_a] == [
        "arction_front_can.h",
        "arction_rear_can.h",
        "arction_services.h",
    ]
    for pa, pb in zip(files_a, files_b, strict=True):
        assert pa.read_bytes() == pb.read_bytes()

    svc_h = (dir_a / "arction_services.h").read_text(encoding="utf-8")
    assert "ARCTION_SVC_EXTERIORLIGHTINGSERVICE_ID 0x1201U" in svc_h
    assert "ARCTION_SVC_EXTERIORLIGHTINGSERVICE_MAJOR_VERSION 1U" in svc_h
    assert "ARCTION_SVC_EXTERIORLIGHTINGSERVICE_MINOR_VERSION 0UL" in svc_h
    assert "ARCTION_SVC_EXTERIORLIGHTINGSERVICE_VLAN_ID 10U" in svc_h
    assert "ARCTION_SVC_EXTERIORLIGHTINGSERVICE_PORT 30501U" in svc_h
    assert "ARCTION_SVC_EXTERIORLIGHTINGSERVICE_METHOD_SET_BEAM_STATE_ID 0x0001U" in svc_h
    assert "arction_svc_exteriorlightingservice_beammode_t" in svc_h
    assert "arction_svc_exteriorlightingservice_set_beam_state_in_t" in svc_h
    assert "arction_svc_exteriorlightingservice_set_beam_state_out_t" in svc_h
    assert "ARCTION_SVC_REARLIGHTINGSERVICE_ID 0x1202U" in svc_h
    assert "ARCTION_SVC_REARLIGHTINGSERVICE_PORT 30502U" in svc_h


def test_c_headers_services_include_events_eventgroups_fields_and_datatypes(
    tmp_path: Path,
) -> None:
    svc = ServiceInterface(
        id="svc:diag.telemetry",
        name="TelemetryService",
        service_id=0x4567,
        major_version=2,
        minor_version=5,
        datatypes=[
            ServiceDatatype(
                name="HealthLevel",
                kind="enum",
                values={0: "NOMINAL", 1: "WARN", 2: "CRITICAL"},
            ),
            ServiceDatatype(
                name="SamplePoint",
                kind="struct",
                fields=[
                    ServiceFieldParam(name="level", type="HealthLevel"),
                    ServiceFieldParam(name="value", type="float32"),
                ],
            ),
            ServiceDatatype(
                name="SampleList",
                kind="array",
                element_type="SamplePoint",
            ),
        ],
        methods=[
            ServiceMethod(
                name="reset_counters",
                method_id=0x0010,
                fire_and_forget=True,
                inputs=[ServiceFieldParam(name="hard", type="bool")],
            )
        ],
        events=[
            ServiceEvent(
                name="status_updated",
                event_id=0x8003,
                eventgroup_id=0x0012,
                payload=[
                    ServiceFieldParam(name="samples", type="SampleList"),
                    ServiceFieldParam(name="label", type="string"),
                ],
            )
        ],
        fields=[
            ServiceField(
                name="sampling_hz",
                type="uint16",
                has_getter=True,
                has_setter=True,
                has_notifier=True,
            )
        ],
    )
    ecus = [
        ECU(
            id="ecu:prov",
            name="ProviderEcu",
            ecu_type="CENTRAL_COMPUTE",
            asil_capability=ASIL.QM,
            os_platform="AUTOSAR_AP",
            ip_address="10.0.1.10",
        ),
        ECU(
            id="ecu:cons",
            name="ConsumerEcu",
            ecu_type="ZONAL",
            asil_capability=ASIL.QM,
            os_platform="AUTOSAR_CP",
            ip_address="10.0.1.20",
        ),
    ]
    bus = NetworkBus(
        id="bus:eth_diag",
        name="EthDiag",
        bus_type="AUTOMOTIVE_ETHERNET",
        bitrate_kbps=1_000_000,
        vlan_id=42,
        nodes=["ecu:prov", "ecu:cons"],
    )
    bind = CommunicationBinding(
        id="bind:eth.telemetry",
        service_binding=ServiceBinding(
            service_ref="svc:diag.telemetry",
            bus_ref="bus:eth_diag",
            provider_ecu_ref="ecu:prov",
            consumer_ecu_refs=["ecu:cons"],
            vlan_id=42,
            protocol="TCP",
            port=31415,
        ),
    )
    graph, diags = build_graph(
        LoadedProject(
            root=tmp_path,
            config=ArctionConfig(project_name="SvcTest"),
            services=[svc],
            ecus=ecus,
            networks=[bus],
            communication_bindings=[bind],
        )
    )
    assert diags == []

    written = export_c_headers(graph, tmp_path / "hdrs")
    assert [p.name for p in written] == ["arction_services.h"]
    text = written[0].read_text(encoding="utf-8")

    assert "ARCTION_SVC_TELEMETRYSERVICE_ID 0x4567U" in text
    assert "ARCTION_SVC_TELEMETRYSERVICE_MAJOR_VERSION 2U" in text
    assert "ARCTION_SVC_TELEMETRYSERVICE_MINOR_VERSION 5UL" in text
    assert "ARCTION_SVC_TELEMETRYSERVICE_VLAN_ID 42U" in text
    assert "ARCTION_SVC_TELEMETRYSERVICE_PORT 31415U" in text
    assert 'ARCTION_SVC_TELEMETRYSERVICE_PROTOCOL "TCP"' in text
    assert "ARCTION_SVC_TELEMETRYSERVICE_METHOD_RESET_COUNTERS_ID 0x0010U" in text
    assert "ARCTION_SVC_TELEMETRYSERVICE_EVENT_STATUS_UPDATED_ID 0x8003U" in text
    assert "ARCTION_SVC_TELEMETRYSERVICE_EVENT_STATUS_UPDATED_EVENTGROUP_ID 0x0012U" in text
    assert "ARCTION_SVC_TELEMETRYSERVICE_FIELD_SAMPLING_HZ_HAS_GETTER 1" in text
    assert "ARCTION_SVC_TELEMETRYSERVICE_FIELD_SAMPLING_HZ_HAS_SETTER 1" in text
    assert "ARCTION_SVC_TELEMETRYSERVICE_FIELD_SAMPLING_HZ_HAS_NOTIFIER 1" in text
    assert "arction_svc_telemetryservice_healthlevel_t" in text
    assert "arction_svc_telemetryservice_samplepoint_t" in text
    assert "arction_svc_telemetryservice_samplelist_t" in text
    assert "arction_svc_telemetryservice_status_updated_t" in text
    assert "arction_svc_telemetryservice_field_sampling_hz_t" in text

    c_check = tmp_path / "check_svc.c"
    c_check.write_text(
        '#include "arction_services.h"\n'
        "int main(void) {\n"
        "    arction_svc_telemetryservice_status_updated_t ev;\n"
        "    arction_svc_telemetryservice_field_sampling_hz_t fld;\n"
        "    ev.samples.length = 1U;\n"
        "    ev.samples.items[0].level = ARCTION_SVC_TELEMETRYSERVICE_HEALTHLEVEL_WARN;\n"
        "    ev.samples.items[0].value = 1.5f;\n"
        "    fld.value = 100U;\n"
        "    return (ev.samples.length == 1U && fld.value == 100U) ? 0 : 1;\n"
        "}\n",
        encoding="utf-8",
    )
    proc = subprocess.run(
        [
            "gcc",
            "-std=c99",
            "-Wall",
            "-Wextra",
            "-Werror",
            "-pedantic",
            "-I",
            str(tmp_path / "hdrs"),
            str(c_check),
            "-o",
            str(tmp_path / "check_svc"),
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr


def _build_edge_case_can_project(tmp_path: Path) -> ArchitectureGraph:
    signals = [
        Signal(id="sig:e.bool_1", name="SigBool1", datatype="bool", bit_length=1),
        Signal(id="sig:e.u4", name="SigU4", datatype="uint8", bit_length=4),
        Signal(
            id="sig:e.i13_intel",
            name="SigI13Intel",
            datatype="int16",
            bit_length=13,
            min=-4096,
            max=4095,
        ),
        Signal(id="sig:e.u12", name="SigU12", datatype="uint16", bit_length=12),
        Signal(
            id="sig:e.i13_moto",
            name="SigI13Moto",
            datatype="int16",
            bit_length=13,
            min=-4096,
            max=4095,
        ),
        Signal(id="sig:e.u16", name="SigU16", datatype="uint16", bit_length=16),
        Signal(id="sig:e.i16", name="SigI16", datatype="int16", bit_length=16),
        Signal(id="sig:e.i8", name="SigI8", datatype="int8", bit_length=8),
        Signal(id="sig:e.u32", name="SigU32", datatype="uint32", bit_length=32),
        Signal(id="sig:e.i32", name="SigI32", datatype="int32", bit_length=32),
        Signal(id="sig:e.u64", name="SigU64", datatype="uint64", bit_length=64),
        Signal(id="sig:e.i64", name="SigI64", datatype="int64", bit_length=64),
        Signal(id="sig:e.f32", name="SigF32", datatype="float32", bit_length=32),
        Signal(id="sig:e.f64", name="SigF64", datatype="float64", bit_length=64),
        Signal(
            id="sig:e.scaled_temp",
            name="SigScaledTemp",
            datatype="int16",
            bit_length=16,
            scale=0.1,
            offset=-40.0,
            min=-300.0,
            max=300.0,
            unit="degC",
        ),
        Signal(id="sig:e.tail_u8", name="SigTailU8", datatype="uint8", bit_length=8),
    ]

    frame = Frame(
        id="frm:edge_can.edge_fd_64",
        name="EdgeFd64_01",
        bus_type="CAN_FD",
        can_id=0x18ABCDEF,
        is_extended=True,
        is_fd=True,
        dlc=64,
        send_type="cyclic",
        cycle_time_ms=10.0,
        signals=[
            FrameSignalMapping(signal_ref="sig:e.bool_1", start_bit=0, byte_order="intel"),
            FrameSignalMapping(signal_ref="sig:e.u4", start_bit=1, byte_order="intel"),
            FrameSignalMapping(signal_ref="sig:e.i13_intel", start_bit=8, byte_order="intel"),
            FrameSignalMapping(signal_ref="sig:e.u12", start_bit=31, byte_order="motorola"),
            FrameSignalMapping(signal_ref="sig:e.i13_moto", start_bit=47, byte_order="motorola"),
            FrameSignalMapping(signal_ref="sig:e.u16", start_bit=64, byte_order="intel"),
            FrameSignalMapping(signal_ref="sig:e.i16", start_bit=87, byte_order="motorola"),
            FrameSignalMapping(signal_ref="sig:e.i8", start_bit=96, byte_order="intel"),
            FrameSignalMapping(signal_ref="sig:e.u32", start_bit=128, byte_order="intel"),
            FrameSignalMapping(signal_ref="sig:e.i32", start_bit=167, byte_order="motorola"),
            FrameSignalMapping(signal_ref="sig:e.u64", start_bit=192, byte_order="intel"),
            FrameSignalMapping(signal_ref="sig:e.i64", start_bit=263, byte_order="motorola"),
            FrameSignalMapping(signal_ref="sig:e.f32", start_bit=320, byte_order="intel"),
            FrameSignalMapping(signal_ref="sig:e.f64", start_bit=352, byte_order="intel"),
            FrameSignalMapping(signal_ref="sig:e.scaled_temp", start_bit=416, byte_order="intel"),
            FrameSignalMapping(signal_ref="sig:e.tail_u8", start_bit=504, byte_order="intel"),
        ],
    )

    ecus = [
        ECU(
            id="ecu:tx",
            name="TxEcu",
            ecu_type="DOMAIN",
            asil_capability=ASIL.QM,
            os_platform="AUTOSAR_CP",
        ),
        ECU(
            id="ecu:rx",
            name="RxEcu",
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
        data_bitrate_kbps=5000,
        nodes=["ecu:tx", "ecu:rx"],
    )
    bind = CommunicationBinding(
        id="bind:edge_can.edge_fd_64",
        frame_binding=FrameBinding(
            frame_ref="frm:edge_can.edge_fd_64",
            bus_ref="bus:edge_can",
            tx_ecu_ref="ecu:tx",
            rx_ecu_refs=["ecu:rx"],
        ),
    )

    graph, diags = build_graph(
        LoadedProject(
            root=tmp_path,
            config=ArctionConfig(project_name="EdgeC99"),
            signals=signals,
            frames=[frame],
            ecus=ecus,
            networks=[bus],
            communication_bindings=[bind],
        )
    )
    assert diags == []
    assert BitOverlapAndBoundsRule().check(graph) == []
    return graph


def test_c99_compile_and_cross_check_poc_and_edge_cases_with_cantools(
    example_poc_dir: Path,
    tmp_path: Path,
) -> None:
    # 1. Export POC (flagship_ev) headers & DBC via CLI/API
    poc_graph = _load_poc_graph(example_poc_dir, "flagship_ev")
    hdr_dir = tmp_path / "headers"
    res = runner.invoke(
        app,
        [
            "export",
            str(example_poc_dir),
            "--format",
            "c-headers",
            "--variant",
            "flagship_ev",
            "--out",
            str(hdr_dir),
        ],
    )
    assert res.exit_code == 0, res.output
    poc_dbc_dir = tmp_path / "poc_dbc"
    export_dbc(poc_graph, poc_dbc_dir)

    # 2. Export synthetic edge-case 64-byte CAN-FD header & DBC
    edge_graph = _build_edge_case_can_project(tmp_path)
    export_c_headers(edge_graph, hdr_dir)
    edge_dbc_dir = tmp_path / "edge_dbc"
    export_dbc(edge_graph, edge_dbc_dir)

    # 3. Load DBCs via cantools and generate expected byte buffers
    front_db = cantools.database.load_file(str(poc_dbc_dir / "front_can.dbc"))
    rear_db = cantools.database.load_file(str(poc_dbc_dir / "rear_can.dbc"))
    edge_db = cantools.database.load_file(str(edge_dbc_dir / "edge_can.dbc"))

    expected_sensor = front_db.get_message_by_name("SensorCluster_01").encode(
        {
            "SensorCluster01_CRC": 0xA5,
            "SensorCluster01_AliveCnt": 11,
            "AmbientLightLux": 2748,
            "AmbientLightValid": 1,
        }
    )
    expected_lighting = front_db.get_message_by_name("LightingCmd_01").encode(
        {
            "LightingCmd01_CRC": 0x5E,
            "LightingCmd01_AliveCnt": 6,
            "HeadlightBeamCmd": 3,
            "MatrixZoneMask": 0xCAFE,
        }
    )
    expected_welcome = front_db.get_message_by_name("WelcomeCmd_01").encode(
        {"WelcomeModeCmd": 2}
    )
    expected_tail = rear_db.get_message_by_name("TailCmd_01").encode(
        {
            "TailCmd01_CRC": 0x7B,
            "TailCmd01_AliveCnt": 14,
            "RearTailCmd": 3,
        }
    )

    edge_payload = {
        "SigBool1": 1,
        "SigU4": 13,
        "SigI13Intel": -1234,
        "SigU12": 0xABC,
        "SigI13Moto": -1234,
        "SigU16": 0xBEEF,
        "SigI16": -23456,
        "SigI8": -99,
        "SigU32": 0xDEADBEEF,
        "SigI32": -123456789,
        "SigU64": 0x1122334455667788,
        "SigI64": -0x0102030405060708,
        "SigF32": -12.375,
        "SigF64": 3.141592653589793,
        "SigScaledTemp": -123.4,
        "SigTailU8": 0x5A,
    }
    expected_edge = edge_db.get_message_by_name("EdgeFd64_01").encode(edge_payload)

    # 4. Write strict ISO C99 test program including all headers simultaneously
    c_src = tmp_path / "test_c_headers.c"
    c_bin = tmp_path / "test_c_headers"
    c_src.write_text(
        r"""
#include <assert.h>
#include <math.h>
#include <stdio.h>
#include <stdint.h>
#include <string.h>

#include "arction_front_can.h"
#include "arction_rear_can.h"
#include "arction_services.h"
#include "arction_edge_can.h"

static void print_hex(const char *label, const uint8_t *buf, size_t len)
{
    size_t i;
    printf("%s:", label);
    for (i = 0U; i < len; ++i) {
        printf("%02X", (unsigned)buf[i]);
    }
    printf("\n");
}

int main(void)
{
    uint8_t buf16[16];
    uint8_t buf8[8];
    uint8_t buf64[64];
    uint8_t small_buf[4];

    /* 1. Bounds checking tests */
    arction_front_can_sensorcluster_01_t sc_in;
    arction_front_can_sensorcluster_01_t sc_out;
    memset(&sc_in, 0, sizeof(sc_in));
    assert(arction_front_can_sensorcluster_01_pack(NULL, 16U, &sc_in) == -1);
    assert(arction_front_can_sensorcluster_01_pack(buf16, 16U, NULL) == -1);
    assert(arction_front_can_sensorcluster_01_pack(small_buf, sizeof(small_buf), &sc_in) == -1);
    assert(arction_front_can_sensorcluster_01_unpack(NULL, buf16, 16U) == -1);
    assert(arction_front_can_sensorcluster_01_unpack(&sc_out, NULL, 16U) == -1);
    assert(arction_front_can_sensorcluster_01_unpack(&sc_out, small_buf, sizeof(small_buf)) == -1);

    /* 2. SensorCluster_01 */
    sc_in.sensorcluster01_crc = 0xA5U;
    sc_in.sensorcluster01_alivecnt = 11U;
    sc_in.ambientlightlux = arction_front_can_sensorcluster_01_ambientlightlux_encode(2748.0);
    sc_in.ambientlightvalid = true;
    assert(arction_front_can_sensorcluster_01_pack(buf16, sizeof(buf16), &sc_in) == 16);
    assert(arction_front_can_sensorcluster_01_unpack(&sc_out, buf16, sizeof(buf16)) == 0);
    assert(sc_out.sensorcluster01_crc == 0xA5U);
    assert(sc_out.sensorcluster01_alivecnt == 11U);
    assert(sc_out.ambientlightlux == 2748U);
    assert(sc_out.ambientlightvalid == true);
    assert(fabs(
        arction_front_can_sensorcluster_01_ambientlightlux_decode(sc_out.ambientlightlux)
        - 2748.0) < 1e-9);
    print_hex("SensorCluster_01", buf16, sizeof(buf16));

    /* 3. LightingCmd_01 */
    {
        arction_front_can_lightingcmd_01_t lc_in;
        arction_front_can_lightingcmd_01_t lc_out;
        memset(&lc_in, 0, sizeof(lc_in));
        lc_in.lightingcmd01_crc = 0x5EU;
        lc_in.lightingcmd01_alivecnt = 6U;
        lc_in.headlightbeamcmd =
            (uint8_t)ARCTION_FRONT_CAN_LIGHTINGCMD_01_HEADLIGHTBEAMCMD_MATRIX_ADB;
        lc_in.matrixzonemask = 0xCAFEU;
        assert(arction_front_can_lightingcmd_01_pack(buf8, sizeof(buf8), &lc_in) == 8);
        assert(arction_front_can_lightingcmd_01_unpack(&lc_out, buf8, sizeof(buf8)) == 0);
        assert(lc_out.lightingcmd01_crc == 0x5EU);
        assert(lc_out.lightingcmd01_alivecnt == 6U);
        assert(lc_out.headlightbeamcmd == 3U);
        assert(lc_out.matrixzonemask == 0xCAFEU);
        print_hex("LightingCmd_01", buf8, sizeof(buf8));
    }

    /* 4. WelcomeCmd_01 */
    {
        arction_front_can_welcomecmd_01_t wc_in;
        arction_front_can_welcomecmd_01_t wc_out;
        memset(&wc_in, 0, sizeof(wc_in));
        wc_in.welcomemodecmd = (uint8_t)ARCTION_FRONT_CAN_WELCOMECMD_01_WELCOMEMODECMD_SWEEP;
        assert(arction_front_can_welcomecmd_01_pack(buf8, sizeof(buf8), &wc_in) == 8);
        assert(arction_front_can_welcomecmd_01_unpack(&wc_out, buf8, sizeof(buf8)) == 0);
        assert(wc_out.welcomemodecmd == 2U);
        print_hex("WelcomeCmd_01", buf8, sizeof(buf8));
    }

    /* 5. TailCmd_01 */
    {
        arction_rear_can_tailcmd_01_t tc_in;
        arction_rear_can_tailcmd_01_t tc_out;
        memset(&tc_in, 0, sizeof(tc_in));
        tc_in.tailcmd01_crc = 0x7BU;
        tc_in.tailcmd01_alivecnt = 14U;
        tc_in.reartailcmd = (uint8_t)ARCTION_REAR_CAN_TAILCMD_01_REARTAILCMD_HAZARD;
        assert(arction_rear_can_tailcmd_01_pack(buf8, sizeof(buf8), &tc_in) == 8);
        assert(arction_rear_can_tailcmd_01_unpack(&tc_out, buf8, sizeof(buf8)) == 0);
        assert(tc_out.tailcmd01_crc == 0x7BU);
        assert(tc_out.tailcmd01_alivecnt == 14U);
        assert(tc_out.reartailcmd == 3U);
        print_hex("TailCmd_01", buf8, sizeof(buf8));
    }

    /* 6. EdgeFd64_01 (64-byte CAN-FD, 13-bit negative, float32/64, scale/offset) */
    {
        arction_edge_can_edgefd64_01_t ed_in;
        arction_edge_can_edgefd64_01_t ed_out;
        memset(&ed_in, 0, sizeof(ed_in));
        ed_in.sigbool1 = true;
        ed_in.sigu4 = 13U;
        ed_in.sigi13intel = (int16_t)-1234;
        ed_in.sigu12 = 0xABCU;
        ed_in.sigi13moto = (int16_t)-1234;
        ed_in.sigu16 = 0xBEEFU;
        ed_in.sigi16 = (int16_t)-23456;
        ed_in.sigi8 = (int8_t)-99;
        ed_in.sigu32 = 0xDEADBEEFUL;
        ed_in.sigi32 = (int32_t)-123456789L;
        ed_in.sigu64 = 0x1122334455667788ULL;
        ed_in.sigi64 = -(int64_t)0x0102030405060708LL;
        ed_in.sigf32 = -12.375f;
        ed_in.sigf64 = 3.141592653589793;
        ed_in.sigscaledtemp = arction_edge_can_edgefd64_01_sigscaledtemp_encode(-123.4);
        ed_in.sigtailu8 = 0x5AU;

        assert(arction_edge_can_edgefd64_01_pack(buf64, 63U, &ed_in) == -1);
        assert(arction_edge_can_edgefd64_01_pack(buf64, sizeof(buf64), &ed_in) == 64);
        assert(arction_edge_can_edgefd64_01_unpack(&ed_out, buf64, 63U) == -1);
        assert(arction_edge_can_edgefd64_01_unpack(&ed_out, buf64, sizeof(buf64)) == 0);

        assert(ed_out.sigbool1 == true);
        assert(ed_out.sigu4 == 13U);
        assert(ed_out.sigi13intel == -1234);
        assert(ed_out.sigu12 == 0xABCU);
        assert(ed_out.sigi13moto == -1234);
        assert(ed_out.sigu16 == 0xBEEFU);
        assert(ed_out.sigi16 == -23456);
        assert(ed_out.sigi8 == -99);
        assert(ed_out.sigu32 == 0xDEADBEEFUL);
        assert(ed_out.sigi32 == -123456789L);
        assert(ed_out.sigu64 == 0x1122334455667788ULL);
        assert(ed_out.sigi64 == -(int64_t)0x0102030405060708LL);
        assert(fabsf(ed_out.sigf32 - (-12.375f)) < 1e-6f);
        assert(fabs(ed_out.sigf64 - 3.141592653589793) < 1e-12);
        assert(ed_out.sigscaledtemp == -834);
        assert(fabs(
            arction_edge_can_edgefd64_01_sigscaledtemp_decode(ed_out.sigscaledtemp)
            - (-123.4)) < 1e-9);
        assert(ed_out.sigtailu8 == 0x5AU);
        print_hex("EdgeFd64_01", buf64, sizeof(buf64));
    }

    /* 7. Verify SOME/IP service struct & enum symbols compile cleanly */
    {
        arction_svc_exteriorlightingservice_set_beam_state_in_t req;
        arction_svc_exteriorlightingservice_set_beam_state_out_t resp;
        req.mode = ARCTION_SVC_EXTERIORLIGHTINGSERVICE_BEAMMODE_MATRIX_ADB;
        resp.accepted = (req.mode == 3);
        assert(resp.accepted);
        assert(ARCTION_SVC_EXTERIORLIGHTINGSERVICE_ID == 0x1201U);
        assert(ARCTION_SVC_REARLIGHTINGSERVICE_ID == 0x1202U);
    }

    return 0;
}
""".lstrip(),
        encoding="utf-8",
    )

    compile_proc = subprocess.run(
        [
            "gcc",
            "-std=c99",
            "-Wall",
            "-Wextra",
            "-Werror",
            "-pedantic",
            "-I",
            str(hdr_dir),
            str(c_src),
            "-o",
            str(c_bin),
            "-lm",
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert compile_proc.returncode == 0, (
        f"gcc failed:\nSTDOUT:\n{compile_proc.stdout}\nSTDERR:\n{compile_proc.stderr}"
    )

    run_proc = subprocess.run([str(c_bin)], capture_output=True, text=True, check=False)
    assert run_proc.returncode == 0, (
        f"C test binary failed:\nSTDOUT:\n{run_proc.stdout}\nSTDERR:\n{run_proc.stderr}"
    )

    hex_by_frame: dict[str, bytes] = {}
    for line in run_proc.stdout.strip().splitlines():
        name, hex_str = line.split(":", 1)
        hex_by_frame[name] = bytes.fromhex(hex_str)

    assert hex_by_frame["SensorCluster_01"] == bytes(expected_sensor)
    assert hex_by_frame["LightingCmd_01"] == bytes(expected_lighting)
    assert hex_by_frame["WelcomeCmd_01"] == bytes(expected_welcome)
    assert hex_by_frame["TailCmd_01"] == bytes(expected_tail)
    assert hex_by_frame["EdgeFd64_01"] == bytes(expected_edge)
