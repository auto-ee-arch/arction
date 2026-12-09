"""Tests for deterministic DBC export and cantools round-trip validation."""

from __future__ import annotations

from pathlib import Path

import cantools

from arction.core.graph import build_graph
from arction.core.loader import load_project
from arction.exporters.dbc import export_dbc


def test_dbc_export_deterministic_and_cantools_loadable(
    example_poc_dir: Path,
    tmp_path: Path,
) -> None:
    loaded = load_project(example_poc_dir)
    graph, diags = build_graph(loaded)
    assert diags == []

    out_a = tmp_path / "run_a"
    out_b = tmp_path / "run_b"
    files_a = export_dbc(graph, out_a)
    files_b = export_dbc(graph, out_b)

    assert [p.name for p in files_a] == ["front_can.dbc", "rear_can.dbc"]
    for pa, pb in zip(files_a, files_b, strict=True):
        assert pa.read_bytes() == pb.read_bytes()

    db = cantools.database.load_file(out_a / "front_can.dbc")
    assert len(db.messages) == 3

    rear_db = cantools.database.load_file(out_a / "rear_can.dbc")
    assert len(rear_db.messages) == 1
    assert rear_db.get_message_by_frame_id(0x310).name == "TailCmd_01"

    sensor_msg = db.get_message_by_frame_id(0x240)
    assert sensor_msg.name == "SensorCluster_01"
    assert sensor_msg.length == 16
    assert sensor_msg.is_fd is True
    assert sensor_msg.cycle_time == 20
    assert sensor_msg.senders == ["AmbientLightSensor"]

    lux_sig = sensor_msg.get_signal_by_name("AmbientLightLux")
    assert lux_sig.start == 11
    assert lux_sig.length == 12
    assert lux_sig.byte_order == "big_endian"
    assert lux_sig.unit == "lx"
    assert lux_sig.minimum == 0
    assert lux_sig.maximum == 4000

    cmd_msg = db.get_message_by_frame_id(0x250)
    assert cmd_msg.name == "LightingCmd_01"
    beam_sig = cmd_msg.get_signal_by_name("HeadlightBeamCmd")
    assert beam_sig.choices is not None
    assert dict(beam_sig.choices) == {0: "OFF", 1: "LOW_BEAM", 2: "HIGH_BEAM", 3: "MATRIX_ADB"}

    # Round-trip encode/decode verification
    raw = sensor_msg.encode(
        {
            "SensorCluster01_CRC": 0xA5,
            "SensorCluster01_AliveCnt": 7,
            "AmbientLightLux": 1234,
            "AmbientLightValid": 1,
        }
    )
    decoded = sensor_msg.decode(raw)
    assert decoded["SensorCluster01_CRC"] == 0xA5
    assert decoded["SensorCluster01_AliveCnt"] == 7
    assert decoded["AmbientLightLux"] == 1234
    assert decoded["AmbientLightValid"] == 1
