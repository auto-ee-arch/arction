"""Tests for deterministic Wireshark SOME/IP Lua dissector exporter and lua5.4 runtime checks."""

from __future__ import annotations

import json
import shutil
import struct
import subprocess
from pathlib import Path

from typer.testing import CliRunner

from arction.cli import app
from arction.core.graph import ArchitectureGraph, build_graph
from arction.core.loader import LoadedProject, load_project
from arction.core.slicer import slice_project_variant
from arction.exporters.wireshark import export_wireshark, render_wireshark_lua
from arction.schema.common import ASIL
from arction.schema.deployment import CommunicationBinding, ServiceBinding
from arction.schema.interfaces import (
    ServiceDatatype,
    ServiceEvent,
    ServiceField,
    ServiceFieldParam,
    ServiceInterface,
    ServiceMethod,
)
from arction.schema.project import ArctionConfig
from arction.schema.topology import ECU, NetworkBus

runner = CliRunner()
_LUAC_BIN = shutil.which("luac5.4") or shutil.which("luac") or "luac5.4"
_LUA_BIN = shutil.which("lua5.4") or shutil.which("lua") or "lua5.4"


def _load_poc_graph(example_poc_dir: Path, variant: str = "flagship_ev") -> ArchitectureGraph:
    loaded = slice_project_variant(load_project(example_poc_dir), variant)
    graph, diags = build_graph(loaded)
    assert diags == []
    return graph


def _build_rich_someip_graph(tmp_path: Path) -> ArchitectureGraph:
    svc_beam = ServiceInterface(
        id="svc:lighting.beam",
        name="BeamControlService",
        service_id=0x1201,
        major_version=1,
        minor_version=2,
        datatypes=[
            ServiceDatatype(
                name="BeamMode",
                kind="enum",
                values={0: "OFF", 1: "LOW_BEAM", 2: "HIGH_BEAM", 3: "MATRIX_ADB"},
            ),
            ServiceDatatype(
                name="ZoneInfo",
                kind="struct",
                fields=[
                    ServiceFieldParam(name="zone_id", type="uint8"),
                    ServiceFieldParam(name="intensity", type="uint16"),
                ],
            ),
        ],
        methods=[
            ServiceMethod(
                name="set_beam",
                method_id=0x0001,
                inputs=[
                    ServiceFieldParam(name="mode", type="BeamMode"),
                    ServiceFieldParam(name="zone", type="ZoneInfo"),
                ],
                outputs=[ServiceFieldParam(name="accepted", type="bool")],
            )
        ],
        events=[
            ServiceEvent(
                name="beam_changed",
                event_id=0x8001,
                eventgroup_id=1,
                payload=[
                    ServiceFieldParam(name="active_mode", type="BeamMode"),
                    ServiceFieldParam(name="reason", type="string"),
                ],
            )
        ],
    )
    svc_diag = ServiceInterface(
        id="svc:diag.status",
        name="DiagStatusService",
        service_id=0x2345,
        major_version=2,
        minor_version=0,
        datatypes=[
            ServiceDatatype(
                name="FaultDelta",
                kind="enum",
                values={-1: "CLEARED", 0: "NONE", 1: "ACTIVE"},
            ),
            ServiceDatatype(
                name="CodeList",
                kind="array",
                element_type="uint16",
            ),
        ],
        methods=[
            ServiceMethod(
                name="get_codes",
                method_id=0x0002,
                outputs=[ServiceFieldParam(name="codes", type="CodeList")],
            )
        ],
        events=[
            ServiceEvent(
                name="fault_event",
                event_id=0x8010,
                eventgroup_id=2,
                payload=[ServiceFieldParam(name="delta", type="FaultDelta")],
            )
        ],
        fields=[ServiceField(name="health_ok", type="bool", has_getter=True)],
    )

    ecus = [
        ECU(
            id="ecu:central",
            name="CentralCompute",
            ecu_type="CENTRAL_COMPUTE",
            asil_capability=ASIL.ASIL_B,
            os_platform="AUTOSAR_AP",
            ip_address="10.10.0.1",
        ),
        ECU(
            id="ecu:zonal",
            name="ZonalFront",
            ecu_type="ZONAL",
            asil_capability=ASIL.ASIL_B,
            os_platform="AUTOSAR_CP",
            ip_address="10.10.0.2",
        ),
    ]
    bus = NetworkBus(
        id="bus:eth_main",
        name="EthMain",
        bus_type="AUTOMOTIVE_ETHERNET",
        bitrate_kbps=1_000_000,
        vlan_id=10,
        nodes=["ecu:central", "ecu:zonal"],
    )
    bindings = [
        CommunicationBinding(
            id="bind:eth.beam",
            service_binding=ServiceBinding(
                service_ref="svc:lighting.beam",
                bus_ref="bus:eth_main",
                provider_ecu_ref="ecu:central",
                consumer_ecu_refs=["ecu:zonal"],
                vlan_id=10,
                protocol="UDP",
                port=30501,
            ),
        ),
        CommunicationBinding(
            id="bind:eth.diag",
            service_binding=ServiceBinding(
                service_ref="svc:diag.status",
                bus_ref="bus:eth_main",
                provider_ecu_ref="ecu:zonal",
                consumer_ecu_refs=["ecu:central"],
                vlan_id=10,
                protocol="TCP",
                port=30510,
            ),
        ),
    ]

    graph, diags = build_graph(
        LoadedProject(
            root=tmp_path,
            config=ArctionConfig(project_name="SomeIpRich"),
            services=[svc_beam, svc_diag],
            ecus=ecus,
            networks=[bus],
            communication_bindings=bindings,
        )
    )
    assert diags == []
    return graph


def test_wireshark_lua_deterministic_ports_ids_and_luac_syntax(
    example_poc_dir: Path,
    tmp_path: Path,
) -> None:
    graph = _load_poc_graph(example_poc_dir, "flagship_ev")

    lua_a = render_wireshark_lua(graph)
    lua_b = render_wireshark_lua(graph)
    assert lua_a == lua_b

    out_dir = tmp_path / "ws"
    res = runner.invoke(
        app,
        [
            "export",
            str(example_poc_dir),
            "--format",
            "wireshark",
            "--variant",
            "flagship_ev",
            "--out",
            str(out_dir),
        ],
    )
    assert res.exit_code == 0, res.output
    lua_file = out_dir / "arction_someip.lua"
    assert lua_file.is_file()

    assert 'DissectorTable.get("udp.port")' in lua_a
    assert ":add(30501, p_someip)" in lua_a
    assert ":add(30502, p_someip)" in lua_a
    assert "0x1201" in lua_a
    assert "0x1202" in lua_a
    assert "0x0001" in lua_a
    assert '[3] = "MATRIX_ADB"' in lua_a
    assert '[3] = "HAZARD"' in lua_a

    # Syntax check with luac -p
    syntax = subprocess.run(
        [_LUAC_BIN, "-p", str(lua_file)],
        capture_output=True,
        text=True,
        check=False,
    )
    assert syntax.returncode == 0, syntax.stderr


def _build_someip_packet(
    *,
    service_id: int,
    method_id: int,
    client_id: int = 0x0001,
    session_id: int = 0x0042,
    proto_ver: int = 1,
    iface_ver: int = 1,
    msg_type: int = 0x00,
    return_code: int = 0x00,
    payload: bytes = b"",
) -> bytes:
    length = 8 + len(payload)
    header = struct.pack(
        ">HHIHHBBBB",
        service_id,
        method_id,
        length,
        client_id,
        session_id,
        proto_ver,
        iface_ver,
        msg_type,
        return_code,
    )
    return header + payload


_LUA_WIRESHARK_HARNESS = r"""
-- Minimal Wireshark Lua API mock for testing arction_someip.lua in lua5.4
base = { NONE = 0, DEC = 1, HEX = 2, ASCII = 3 }

local recorded_protos = {}
local recorded_tables = {}

local function make_protofield(kind)
    return function(filter, label, fbase, val_table)
        return {
            kind = kind,
            filter = filter,
            label = label,
            base = fbase,
            val_table = val_table,
        }
    end
end

ProtoField = {
    bool = make_protofield("bool"),
    uint8 = make_protofield("uint8"),
    uint16 = make_protofield("uint16"),
    uint32 = make_protofield("uint32"),
    uint64 = make_protofield("uint64"),
    int8 = make_protofield("int8"),
    int16 = make_protofield("int16"),
    int32 = make_protofield("int32"),
    int64 = make_protofield("int64"),
    float = make_protofield("float"),
    double = make_protofield("double"),
    string = make_protofield("string"),
    none = make_protofield("none"),
}

function Proto(name, desc)
    local p = { name = name, desc = desc, fields = {}, dissector = nil }
    recorded_protos[name] = p
    return p
end

DissectorTable = {
    get = function(name)
        if not recorded_tables[name] then
            local tbl = { name = name, entries = {} }
            function tbl:add(port, proto)
                self.entries[port] = proto
            end
            recorded_tables[name] = tbl
        end
        return recorded_tables[name]
    end,
}

local function hex_to_bytes(hex)
    local bytes = {}
    for i = 1, #hex, 2 do
        bytes[#bytes + 1] = tonumber(hex:sub(i, i + 1), 16)
    end
    return bytes
end

local function make_tvb(bytes)
    local tvb = { _bytes = bytes }
    function tvb:len()
        return #self._bytes
    end
    local mt = {
        __call = function(self, offset, length)
            local slice = {}
            for i = 1, length do
                slice[i] = self._bytes[offset + i]
            end
            local range = { _offset = offset, _len = length, _bytes = slice }
            function range:uint()
                local v = 0
                for i = 1, #self._bytes do
                    v = (v * 256) + self._bytes[i]
                end
                return v
            end
            function range:string()
                local chars = {}
                for i = 1, #self._bytes do
                    chars[i] = string.char(self._bytes[i])
                end
                return table.concat(chars)
            end
            function range:hex()
                local out = {}
                for i = 1, #self._bytes do
                    out[i] = string.format("%02x", self._bytes[i])
                end
                return table.concat(out)
            end
            return range
        end
    }
    setmetatable(tvb, mt)
    return tvb
end

local function make_tree(events)
    local node = {}
    function node:add(pf_or_proto, tvbrange, label)
        local kind = pf_or_proto.kind or "proto"
        local flt = pf_or_proto.filter or pf_or_proto.name
        local val = nil
        if kind == "string" then
            val = tvbrange:string()
        elseif kind == "none" or kind == "proto" then
            val = label or flt
        elseif kind == "bool" then
            val = (tvbrange:uint() ~= 0)
        elseif kind == "uint8" or kind == "uint16" or kind == "uint32" then
            local raw = tvbrange:uint()
            if pf_or_proto.val_table and pf_or_proto.val_table[raw] then
                val = pf_or_proto.val_table[raw]
            else
                val = raw
            end
        elseif kind == "int8" then
            local raw = tvbrange:uint()
            if raw >= 128 then raw = raw - 256 end
            val = (pf_or_proto.val_table and pf_or_proto.val_table[raw]) or raw
        else
            val = tvbrange:hex()
        end
        events[#events + 1] = {
            filter = flt,
            offset = tvbrange._offset,
            len = tvbrange._len,
            hex = tvbrange:hex(),
            value = val,
        }
        return make_tree(events)
    end
    return node
end

local dissector_script = arg[1]
local packets_file = arg[2]
dofile(dissector_script)

local p_someip = recorded_protos["arction_someip"]
assert(p_someip ~= nil and type(p_someip.dissector) == "function", "missing dissector")

-- Emit registered ports
for tname, tbl in pairs(recorded_tables) do
    local ports = {}
    for port, _ in pairs(tbl.entries) do
        ports[#ports + 1] = tostring(port)
    end
    table.sort(ports)
    print("PORT_TABLE:" .. tname .. ":" .. table.concat(ports, ","))
end

for line in io.lines(packets_file) do
    if line ~= "" then
        local sep = line:find(":")
        local label = line:sub(1, sep - 1)
        local hex = line:sub(sep + 1)
        local tvb = make_tvb(hex_to_bytes(hex))
        local pinfo = { cols = { protocol = "", info = "" } }
        local events = {}
        local tree = make_tree(events)
        local ret = p_someip.dissector(tvb, pinfo, tree)
        print(
            "PKT:" .. label .. ":RET=" .. tostring(ret)
            .. ":PROTO=" .. tostring(pinfo.cols.protocol)
            .. ":INFO=" .. tostring(pinfo.cols.info)
        )
        for _, ev in ipairs(events) do
            print(
                "FIELD:" .. label .. ":" .. tostring(ev.filter) .. ":"
                .. tostring(ev.offset) .. ":" .. tostring(ev.len) .. ":" .. tostring(ev.value)
            )
        end
    end
end
"""


def test_wireshark_lua_runtime_mock_dissection_packets(tmp_path: Path) -> None:
    graph = _build_rich_someip_graph(tmp_path)
    lua_paths = export_wireshark(graph, tmp_path / "ws")
    assert len(lua_paths) == 1
    lua_path = lua_paths[0]

    syntax = subprocess.run(
        [_LUAC_BIN, "-p", str(lua_path)], capture_output=True, text=True, check=False
    )
    assert syntax.returncode == 0, syntax.stderr

    # Build 5 binary big-endian SOME/IP test packets:
    # 1. Method REQUEST (0x00): BeamControlService.set_beam(mode=3, zone={7, 1500})
    pkt_req = _build_someip_packet(
        service_id=0x1201,
        method_id=0x0001,
        iface_ver=1,
        msg_type=0x00,
        payload=struct.pack(">BBH", 3, 7, 1500),
    )
    # 2. Method RESPONSE (0x80): BeamControlService.set_beam(accepted=true)
    pkt_resp = _build_someip_packet(
        service_id=0x1201,
        method_id=0x0001,
        iface_ver=1,
        msg_type=0x80,
        payload=struct.pack(">B", 1),
    )
    # 3. Event NOTIFICATION (0x02): BeamControlService.beam_changed(active_mode=2, reason="AUTO")
    reason_bytes = b"AUTO"
    pkt_notif = _build_someip_packet(
        service_id=0x1201,
        method_id=0x8001,
        iface_ver=1,
        msg_type=0x02,
        payload=struct.pack(">BI", 2, len(reason_bytes)) + reason_bytes,
    )
    # 4. Method RESPONSE with array payload (CodeList = [0x1122, 0x3344], 4 bytes)
    pkt_arr_resp = _build_someip_packet(
        service_id=0x2345,
        method_id=0x0002,
        iface_ver=2,
        msg_type=0x80,
        payload=struct.pack(">IHH", 4, 0x1122, 0x3344),
    )
    # 5. Event NOTIFICATION with negative enum (-1 CLEARED) on DiagStatusService (TCP 30510)
    pkt_neg_enum = _build_someip_packet(
        service_id=0x2345,
        method_id=0x8010,
        iface_ver=2,
        msg_type=0x02,
        payload=struct.pack(">b", -1),
    )
    # 6. Truncated < 16 bytes
    pkt_short = b"\x12\x01\x00\x01\x00\x00"
    # 7. Truncated mid-payload (string claims 20 bytes, only 2 bytes present)
    pkt_trunc_mid = _build_someip_packet(
        service_id=0x1201,
        method_id=0x8001,
        iface_ver=1,
        msg_type=0x02,
        payload=struct.pack(">BI", 1, 20) + b"AB",
    )

    harness_path = tmp_path / "mock_wireshark.lua"
    harness_path.write_text(_LUA_WIRESHARK_HARNESS, encoding="utf-8")

    packets_path = tmp_path / "packets.txt"
    packets = [
        ("req", pkt_req),
        ("resp", pkt_resp),
        ("notif", pkt_notif),
        ("arr_resp", pkt_arr_resp),
        ("neg_enum", pkt_neg_enum),
        ("short", pkt_short),
        ("trunc_mid", pkt_trunc_mid),
    ]
    packets_path.write_text(
        "\n".join(f"{name}:{raw.hex()}" for name, raw in packets) + "\n",
        encoding="utf-8",
    )

    proc = subprocess.run(
        [_LUA_BIN, str(harness_path), str(lua_path), str(packets_path)],
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, f"lua5.4 failed:\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"

    port_tables: dict[str, list[str]] = {}
    pkt_meta: dict[str, tuple[str, str, str]] = {}
    fields_by_pkt: dict[str, dict[str, list[str]]] = {}

    for line in proc.stdout.strip().splitlines():
        if line.startswith("PORT_TABLE:"):
            _, tname, ports_csv = line.split(":", 2)
            port_tables[tname] = ports_csv.split(",") if ports_csv else []
        elif line.startswith("PKT:"):
            _, lbl, ret_s, proto_s, info_s = line.split(":", 4)
            pkt_meta[lbl] = (
                ret_s.removeprefix("RET="),
                proto_s.removeprefix("PROTO="),
                info_s.removeprefix("INFO="),
            )
        elif line.startswith("FIELD:"):
            _, lbl, flt, _off, _ln, val = line.split(":", 5)
            fields_by_pkt.setdefault(lbl, {}).setdefault(flt, []).append(val)

    assert port_tables["udp.port"] == ["30501"]
    assert port_tables["tcp.port"] == ["30510"]

    # Verify REQUEST
    assert pkt_meta["req"] == (str(len(pkt_req)), "SOME/IP", "BeamControlService.set_beam")
    req_f = fields_by_pkt["req"]
    assert req_f["arction_someip.service_id"] == [str(0x1201)]
    assert req_f["arction_someip.method_id"] == [str(0x0001)]
    assert req_f["arction_someip.message_type"] == ["REQUEST"]
    assert req_f["arction_someip.beamcontrolservice.set_beam.in.mode"] == ["MATRIX_ADB"]
    assert req_f["arction_someip.beamcontrolservice.zoneinfo.zone_id"] == ["7"]
    assert req_f["arction_someip.beamcontrolservice.zoneinfo.intensity"] == ["1500"]

    # Verify RESPONSE
    assert pkt_meta["resp"] == (str(len(pkt_resp)), "SOME/IP", "BeamControlService.set_beam")
    resp_f = fields_by_pkt["resp"]
    assert resp_f["arction_someip.message_type"] == ["RESPONSE"]
    assert resp_f["arction_someip.beamcontrolservice.set_beam.out.accepted"] == ["true"]

    # Verify NOTIFICATION
    assert pkt_meta["notif"] == (
        str(len(pkt_notif)),
        "SOME/IP",
        "BeamControlService.beam_changed",
    )
    notif_f = fields_by_pkt["notif"]
    assert notif_f["arction_someip.message_type"] == ["NOTIFICATION"]
    assert notif_f["arction_someip.beamcontrolservice.beam_changed.active_mode"] == ["HIGH_BEAM"]
    assert notif_f["arction_someip.beamcontrolservice.beam_changed.reason.length"] == ["4"]
    assert notif_f["arction_someip.beamcontrolservice.beam_changed.reason"] == ["AUTO"]

    # Verify array RESPONSE (DiagStatusService.get_codes)
    assert pkt_meta["arr_resp"] == (
        str(len(pkt_arr_resp)),
        "SOME/IP",
        "DiagStatusService.get_codes",
    )
    arr_f = fields_by_pkt["arr_resp"]
    assert arr_f["arction_someip.diagstatusservice.codelist.length"] == ["4"]
    assert arr_f["arction_someip.diagstatusservice.codelist.item"] == [
        str(0x1122),
        str(0x3344),
    ]

    # Verify negative enum NOTIFICATION
    assert pkt_meta["neg_enum"] == (
        str(len(pkt_neg_enum)),
        "SOME/IP",
        "DiagStatusService.fault_event",
    )
    assert fields_by_pkt["neg_enum"]["arction_someip.diagstatusservice.fault_event.delta"] == [
        "CLEARED"
    ]

    # Verify truncated < 16 bytes returns 0 safely
    assert pkt_meta["short"][0] == "0"
    assert "short" not in fields_by_pkt

    # Verify truncated mid-payload runs safely without Lua error and dissects partial string
    assert pkt_meta["trunc_mid"] == (
        str(len(pkt_trunc_mid)),
        "SOME/IP",
        "BeamControlService.beam_changed",
    )
    assert fields_by_pkt["trunc_mid"]["arction_someip.beamcontrolservice.beam_changed.reason"] == [
        "AB"
    ]
    assert json.dumps(fields_by_pkt)  # sanity check serializable
