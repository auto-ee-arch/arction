"""Tests for Pydantic v2 schema validation and per-layer JSON Schema export."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from pydantic import ValidationError

from arction.core.loader import export_json_schemas
from arction.schema.common import ASIL, E2EProfile
from arction.schema.interfaces import E2EProtection, Frame, FrameSignalMapping, Signal
from arction.schema.topology import Pin
from arction.schema.variants import FeatureFlag


def test_asil_total_ordering() -> None:
    ordered = [ASIL.QM, ASIL.ASIL_A, ASIL.ASIL_B, ASIL.ASIL_C, ASIL.ASIL_D]
    assert sorted(reversed(ordered)) == ordered
    assert ASIL.QM < ASIL.ASIL_A < ASIL.ASIL_B < ASIL.ASIL_C < ASIL.ASIL_D
    assert ASIL.ASIL_D > ASIL.ASIL_C > ASIL.ASIL_B > ASIL.ASIL_A > ASIL.QM
    assert ASIL.QM <= ASIL.ASIL_D
    assert ASIL.ASIL_D >= ASIL.QM
    assert not (ASIL.QM > ASIL.ASIL_D)


def test_pin_forbids_bus_ref_ssot() -> None:
    with pytest.raises(ValidationError, match="Extra inputs are not permitted"):
        Pin.model_validate({"pin": "A1", "role": "CAN_H", "bus_ref": "bus:front_can"})


def test_signal_bit_length_and_range_validation() -> None:
    with pytest.raises(ValidationError, match="bit_length == 1"):
        Signal(id="sig:body.flag", datatype="bool", bit_length=2)

    with pytest.raises(ValidationError, match="cannot exceed 8 bits"):
        Signal(id="sig:body.byte", datatype="uint8", bit_length=12)

    with pytest.raises(ValidationError, match=r"min .* must be <= max"):
        Signal(id="sig:body.bad_range", datatype="uint16", bit_length=12, min=100, max=50)


def test_frame_event_and_cyclic_period_validation() -> None:
    # Cyclic requires cycle_time_ms > 0
    with pytest.raises(ValidationError, match="requires cycle_time_ms > 0"):
        Frame(id="frm:can.a", bus_type="CAN", can_id=0x100, dlc=8, send_type="cyclic")

    # Zero cycle_time_ms rejected (prevents divide-by-zero in DRC-NET-002)
    with pytest.raises(ValidationError, match="greater than 0"):
        Frame(
            id="frm:can.zero",
            bus_type="CAN",
            can_id=0x100,
            dlc=8,
            send_type="cyclic",
            cycle_time_ms=0,
        )

    # Event frame requires min_debounce_ms or cycle_time_ms > 0
    with pytest.raises(ValidationError, match="requires min_debounce_ms > 0"):
        Frame(id="frm:can.evt_bad", bus_type="CAN", can_id=0x101, dlc=8, send_type="event")

    evt = Frame(
        id="frm:can.evt_ok",
        bus_type="CAN",
        can_id=0x101,
        dlc=8,
        send_type="event",
        min_debounce_ms=10.0,
    )
    assert evt.effective_period_ms() == 10.0


def test_frame_can_fd_dlc_and_id_bounds() -> None:
    with pytest.raises(ValidationError, match="invalid dlc=15"):
        Frame(
            id="frm:canfd.bad_dlc",
            bus_type="CAN_FD",
            can_id=0x100,
            dlc=15,
            cycle_time_ms=20,
        )

    with pytest.raises(ValidationError, match="exceeds standard CAN max"):
        Frame(
            id="frm:can.bad_id",
            bus_type="CAN",
            can_id=0x800,
            is_extended=False,
            dlc=8,
            cycle_time_ms=20,
        )

    ext = Frame(
        id="frm:can.ext_id",
        bus_type="CAN",
        can_id=0x18FEF100,
        is_extended=True,
        dlc=8,
        cycle_time_ms=50,
    )
    assert ext.is_extended


def test_e2e_protection_validation() -> None:
    with pytest.raises(ValidationError, match="must not be NONE"):
        E2EProtection(
            profile=E2EProfile.NONE,
            data_id=1,
            crc_signal_ref="sig:a.crc",
            counter_signal_ref="sig:a.cnt",
        )

    with pytest.raises(ValidationError, match="must be distinct"):
        E2EProtection(
            profile=E2EProfile.PROFILE_01,
            data_id=1,
            crc_signal_ref="sig:a.same",
            counter_signal_ref="sig:a.same",
        )


def test_frame_signal_mapping_supports_child_variants() -> None:
    mapping = FrameSignalMapping(
        signal_ref="sig:body.matrix_zone",
        start_bit=31,
        byte_order="motorola",
        variants=["flagship_ev"],
    )
    assert mapping.variants == ["flagship_ev"]


def test_feature_flag_validation() -> None:
    with pytest.raises(ValidationError, match="default must be bool"):
        FeatureFlag(id="has_hud", type="bool", default="yes")

    with pytest.raises(ValidationError, match="must be one of"):
        FeatureFlag(id="trim_tier", type="enum", values=["BASE", "PRO"], default="ULTRA")


def test_export_per_layer_json_schemas(tmp_path: Path) -> None:
    written = export_json_schemas(tmp_path / "schema")
    names = sorted(p.name for p in written)
    assert names == [
        "arction-config.schema.json",
        "deployment.schema.json",
        "functional.schema.json",
        "interfaces.schema.json",
        "requirements.schema.json",
        "safety.schema.json",
        "security.schema.json",
        "topology.schema.json",
        "variants.schema.json",
    ]
    for path in written:
        data = json.loads(path.read_text(encoding="utf-8"))
        assert data["$schema"] == "https://json-schema.org/draft/2020-12/schema"
        assert data["additionalProperties"] is False
