"""Unit and Hypothesis property tests for DRC-NET-001 (bit overlap & bounds)."""

from __future__ import annotations

from collections.abc import Callable
from pathlib import Path
from typing import Literal

import cantools
from hypothesis import given, settings
from hypothesis import strategies as st

from arction.core.graph import ArchitectureGraph, build_graph
from arction.core.loader import load_project
from arction.drc import BitOverlapAndBoundsRule, Severity, create_default_engine, occupied_bits
from arction.exporters.dbc import render_bus_dbc
from arction.schema.deployment import CommunicationBinding, FrameBinding
from arction.schema.interfaces import Frame, FrameSignalMapping, Signal
from arction.schema.project import ArctionConfig
from arction.schema.topology import ECU, NetworkBus


def test_occupied_bits_motorola_vector_sawtooth() -> None:
    # Byte 0 MSB is bit 7: 12-bit Motorola occupies byte 0 (7..0) + byte 1 upper nibble (15..12)
    assert occupied_bits(7, 12, "motorola") == [7, 6, 5, 4, 3, 2, 1, 0, 15, 14, 13, 12]
    # Starting at bit 11 (byte 1 lower nibble): 12-bit spans 11..8 + byte 2 (23..16)
    assert occupied_bits(11, 12, "motorola") == [11, 10, 9, 8, 23, 22, 21, 20, 19, 18, 17, 16]


def test_occupied_bits_intel() -> None:
    assert occupied_bits(0, 8, "intel") == [0, 1, 2, 3, 4, 5, 6, 7]
    assert occupied_bits(24, 1, "intel") == [24]


def test_poc_passes_drc_net_001(example_poc_dir: Path) -> None:
    loaded = load_project(example_poc_dir)
    graph, diags = build_graph(loaded)
    assert diags == []
    findings = create_default_engine().run(graph)
    assert findings == []


def test_drc_net_001_detects_bit_overlap_with_location(clone_poc: Callable[[], Path]) -> None:
    poc = clone_poc()
    frame_file = poc / "interfaces" / "pdus_frames" / "body_can_fd.yaml"
    # Move ambient_light_lux onto bit 7 (colliding with sensor_cluster_01_crc at 7..0)
    text = frame_file.read_text(encoding="utf-8").replace(
        "signal_ref: sig:body.ambient_light_lux\n        start_bit: 11",
        "signal_ref: sig:body.ambient_light_lux\n        start_bit: 7",
    )
    frame_file.write_text(text, encoding="utf-8")

    loaded = load_project(poc)
    graph, diags = build_graph(loaded)
    assert diags == []

    findings = BitOverlapAndBoundsRule().check(graph)
    assert len(findings) >= 1
    assert any(
        f.rule_id == "DRC-NET-001"
        and f.severity == Severity.ERROR
        and "sig:body.ambient_light_lux" in f.message
        and "sig:body.sensor_cluster_01_crc" in f.message
        and f.location is not None
        and f.location.file == "interfaces/pdus_frames/body_can_fd.yaml"
        for f in findings
    )


def test_drc_net_001_detects_out_of_bounds(clone_poc: Callable[[], Path]) -> None:
    poc = clone_poc()
    frame_file = poc / "interfaces" / "pdus_frames" / "body_can_fd.yaml"
    # Place 4-bit signal at start_bit 60 in 8-byte frame (60..57 ok; start_bit 67 -> out of 64 bits)
    text = frame_file.read_text(encoding="utf-8").replace(
        "signal_ref: sig:body.headlight_beam_cmd\n        start_bit: 11",
        "signal_ref: sig:body.headlight_beam_cmd\n        start_bit: 67",
    )
    frame_file.write_text(text, encoding="utf-8")

    loaded = load_project(poc)
    graph, diags = build_graph(loaded)
    assert diags == []

    findings = BitOverlapAndBoundsRule().check(graph)
    assert any(
        f.rule_id == "DRC-NET-001" and "exceeds frame" in f.message for f in findings
    )


@st.composite
def non_overlapping_frame_strategy(
    draw: st.DrawFn,
) -> tuple[int, list[tuple[int, int, Literal["intel", "motorola"], int]]]:
    """Generate random non-overlapping CAN frame layouts with random signal values."""
    dlc = draw(st.sampled_from([4, 8]))
    max_bits = dlc * 8
    used: set[int] = set()
    specs: list[tuple[int, int, Literal["intel", "motorola"], int]] = []

    count = draw(st.integers(min_value=1, max_value=5))
    for _ in range(count):
        order: Literal["intel", "motorola"] = draw(st.sampled_from(["intel", "motorola"]))
        length = draw(st.integers(min_value=1, max_value=16))
        start = draw(st.integers(min_value=0, max_value=max_bits - 1))
        bits = occupied_bits(start, length, order)
        if any(b < 0 or b >= max_bits for b in bits):
            continue
        if used.intersection(bits):
            continue
        used.update(bits)
        val = draw(st.integers(min_value=0, max_value=(1 << length) - 1))
        specs.append((start, length, order, val))

    if not specs:
        specs.append((7, 8, "motorola", draw(st.integers(min_value=0, max_value=255))))
    return dlc, specs


@settings(max_examples=40, deadline=None)
@given(data=non_overlapping_frame_strategy())
def test_hypothesis_bit_packing_matches_cantools_roundtrip(
    data: tuple[int, list[tuple[int, int, Literal["intel", "motorola"], int]]],
) -> None:
    """Property test: any layout passing DRC-NET-001 round-trips bit-exactly through cantools."""
    dlc, specs = data
    ecu_tx = ECU(
        id="ecu:tx",
        name="TxNode",
        ecu_type="ZONAL",
        asil_capability="QM",
        os_platform="AUTOSAR_CP",
    )
    ecu_rx = ECU(
        id="ecu:rx",
        name="RxNode",
        ecu_type="CENTRAL_COMPUTE",
        asil_capability="QM",
        os_platform="AUTOSAR_AP",
    )
    bus = NetworkBus(
        id="bus:test_can",
        name="TestCAN",
        bus_type="CAN",
        bitrate_kbps=500,
        nodes=["ecu:tx", "ecu:rx"],
    )

    signals: dict[str, Signal] = {}
    mappings: list[FrameSignalMapping] = []
    expected_values: dict[str, int] = {}

    for idx, (start, length, order, val) in enumerate(specs):
        sig_id = f"sig:test.s_{idx}"
        sig_name = f"Sig_{idx}"
        dtype: Literal["uint8", "uint16"] = "uint8" if length <= 8 else "uint16"
        signals[sig_id] = Signal(
            id=sig_id,
            name=sig_name,
            datatype=dtype,
            bit_length=length,
        )
        mappings.append(FrameSignalMapping(signal_ref=sig_id, start_bit=start, byte_order=order))
        expected_values[sig_name] = val

    frame = Frame(
        id="frm:test.msg_01",
        name="TestMsg01",
        bus_type="CAN",
        can_id=0x123,
        dlc=dlc,
        cycle_time_ms=20,
        signals=mappings,
    )
    binding = CommunicationBinding(
        id="bind:test.msg_01",
        frame_binding=FrameBinding(
            frame_ref=frame.id,
            bus_ref=bus.id,
            tx_ecu_ref=ecu_tx.id,
            rx_ecu_refs=[ecu_rx.id],
        ),
    )

    graph = ArchitectureGraph(
        config=ArctionConfig(project_name="prop-test"),
        signals=signals,
        frames={frame.id: frame},
        ecus={ecu_tx.id: ecu_tx, ecu_rx.id: ecu_rx},
        buses={bus.id: bus},
        comm_bindings={binding.id: binding},
        frame_bindings_by_bus={bus.id: [binding]},
        frame_bindings_by_frame={frame.id: [binding]},
    )

    # DRC-NET-001 must report zero errors
    assert BitOverlapAndBoundsRule().check(graph) == []

    # Export to DBC, parse with cantools, encode & decode every signal cleanly
    dbc_text = render_bus_dbc(graph, bus)
    db = cantools.database.load_string(dbc_text, database_format="dbc")
    msg = db.get_message_by_frame_id(0x123)
    payload = msg.encode(expected_values)
    decoded = msg.decode(payload)
    for sig_name, expected in expected_values.items():
        assert decoded[sig_name] == expected
