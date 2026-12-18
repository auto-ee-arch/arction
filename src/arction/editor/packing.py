"""Authoritative CAN/CAN-FD/LIN deterministic Auto-Pack engine (NET03, ADR 0035)."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING, Literal

from arction.drc.network import occupied_bits
from arction.editor.documents import Record
from arction.editor.quickfix import _simulate_batch_diff
from arction.schema.interfaces import VALID_CAN_FD_DLCS

if TYPE_CHECKING:
    from arction.editor.session import ProjectSession


def _copy(data: Record) -> Record:
    return json.loads(json.dumps(data, ensure_ascii=False))  # type: ignore[no-any-return]


def _min_valid_dlc(bus_type: str, required_bits: int) -> int:
    req_bytes = (required_bits + 7) // 8
    if bus_type == "CAN_FD":
        for dlc in sorted(VALID_CAN_FD_DLCS):
            if dlc >= req_bytes:
                return dlc
        return 64
    return min(8, max(req_bytes, 1))


def _find_free_start_bit(
    bit_length: int,
    byte_order: Literal["intel", "motorola"],
    max_bits: int,
    forbidden: set[int],
) -> int | None:
    """Find the lowest deterministic start_bit fitting in [0, max_bits) without colliding."""
    # Prefer byte-aligned starts for >= 8-bit signals to produce readable automotive layouts.
    if byte_order == "intel":
        aligned = [b for b in range(0, max_bits, 8)] if bit_length >= 8 else []
        candidates = [*aligned, *[b for b in range(max_bits) if b not in set(aligned)]]
    else:
        # For Vector sawtooth Motorola, MSB of byte k is bit (8*k + 7).
        aligned = [8 * byte + 7 for byte in range(max_bits // 8)] if bit_length >= 8 else []
        candidates = [*aligned, *[b for b in range(max_bits) if b not in set(aligned)]]

    for start in candidates:
        bits = occupied_bits(start, bit_length, byte_order)
        if all(0 <= bit < max_bits and bit not in forbidden for bit in bits):
            return start
    return None


def auto_pack_frame(session: ProjectSession, params: Record) -> Record:
    """Deterministically pack unlocked signals in a frame while never moving locked signals."""
    frame_id = str(params.get("frame_id") or "")
    frame_row = next(
        (r for r in session.rows if r["kind"] == "frames" and r["id"] == frame_id), None
    )
    if frame_row is None:
        raise ValueError(f"Unknown frame '{frame_id}'.")

    frame_data = _copy(frame_row["data"])
    dlc = int(frame_data.get("dlc", 8))
    max_bits = dlc * 8
    bus_type = str(frame_data.get("bus_type", "CAN"))
    override_order = params.get("byte_order")
    if override_order is not None and override_order not in ("intel", "motorola"):
        raise ValueError("byte_order must be 'intel' or 'motorola'.")

    sig_lengths: dict[str, int] = {
        r["id"]: int(r["data"].get("bit_length", 8))
        for r in session.rows
        if r["kind"] == "signals"
    }

    before_signals: list[Record] = [
        _copy(m) for m in (frame_data.get("signals") or []) if isinstance(m, dict)
    ]

    # Separate locked (pinned — NEVER moved) vs unlocked mappings
    common_occupied: set[int] = set()
    branch_occupied: dict[int, set[int]] = {}
    locked_mappings: list[Record] = []
    unlocked_mappings: list[Record] = []

    for mapping in before_signals:
        sref = str(mapping.get("signal_ref", ""))
        blen = sig_lengths.get(sref, 8)
        order: Literal["intel", "motorola"] = (
            "intel" if mapping.get("byte_order") == "intel" else "motorola"
        )
        if bool(mapping.get("locked", False)):
            bits = occupied_bits(int(mapping.get("start_bit", 0)), blen, order)
            if any(b < 0 or b >= max_bits for b in bits):
                raise ValueError(
                    f"Locked signal '{sref}' occupies out-of-bounds bit(s) for dlc={dlc}."
                )
            mux_val = mapping.get("mux_switch_value")
            if isinstance(mux_val, int):
                branch_occupied.setdefault(mux_val, set()).update(bits)
            else:
                common_occupied.update(bits)
            locked_mappings.append(mapping)
        else:
            unlocked_mappings.append(mapping)

    # Sort unlocked signals deterministically:
    # 1. Multiplexer selector first
    # 2. Common signals (mux_switch_value is None) descending by bit_length
    # 3. Multiplexed branches by mux_switch_value ascending, descending by bit_length
    def _sort_key(m: Record) -> tuple[int, int, int, str]:
        sref = str(m.get("signal_ref", ""))
        blen = sig_lengths.get(sref, 8)
        is_mux = 0 if m.get("is_multiplexer") else 1
        mux_val = m.get("mux_switch_value")
        mux_rank = -1 if mux_val is None else int(mux_val)
        return (is_mux, 0 if mux_val is None else 1, mux_rank, f"{1000 - blen:04d}:{sref}")

    packed_unlocked: list[Record] = []
    for mapping in sorted(unlocked_mappings, key=_sort_key):
        sref = str(mapping.get("signal_ref", ""))
        blen = sig_lengths.get(sref, 8)
        order_str = override_order or mapping.get("byte_order") or "motorola"
        order = "intel" if order_str == "intel" else "motorola"
        mux_val = mapping.get("mux_switch_value")

        if isinstance(mux_val, int):
            forbidden = common_occupied | branch_occupied.get(mux_val, set())
        else:
            all_branch_bits = set().union(*branch_occupied.values()) if branch_occupied else set()
            forbidden = common_occupied | all_branch_bits

        start = _find_free_start_bit(blen, order, max_bits, forbidden)
        if start is None:
            needed = max(len(forbidden) + blen, max_bits + 1)
            suggested_dlc = _min_valid_dlc(bus_type, needed)
            raise ValueError(
                f"Cannot auto-pack signal '{sref}' ({blen} bits) into frame '{frame_id}' "
                f"(dlc={dlc}, {max_bits} bits). Increase dlc to at least {suggested_dlc}."
            )

        bits = occupied_bits(start, blen, order)
        if isinstance(mux_val, int):
            branch_occupied.setdefault(mux_val, set()).update(bits)
        else:
            common_occupied.update(bits)

        updated_map = _copy(mapping)
        updated_map["start_bit"] = start
        updated_map["byte_order"] = order
        packed_unlocked.append(updated_map)

    # Preserve deterministic output ordering: by (mux_switch_value or -1, start_bit, signal_ref)
    after_signals = sorted(
        [*locked_mappings, *packed_unlocked],
        key=lambda m: (
            -1 if m.get("mux_switch_value") is None else int(m["mux_switch_value"]),
            int(m.get("start_bit", 0)),
            str(m.get("signal_ref", "")),
        ),
    )

    before_by_sig = {str(m.get("signal_ref")): m for m in before_signals}
    moved_count = sum(
        1
        for m in after_signals
        if before_by_sig.get(str(m.get("signal_ref")), {}).get("start_bit") != m.get("start_bit")
        or before_by_sig.get(str(m.get("signal_ref")), {}).get("byte_order") != m.get("byte_order")
    )

    used_union = set(common_occupied)
    for bset in branch_occupied.values():
        used_union.update(bset)
    free_bits = max(0, max_bits - len(used_union))

    frame_data["signals"] = after_signals
    batch_rows: list[Record] = [
        {"id": frame_row["id"], "kind": "frames", "file": frame_row["file"], "data": frame_data}
    ]
    diff_text, changes = _simulate_batch_diff(session, batch_rows)

    result: Record = {
        "applied": False,
        "frame_id": frame_id,
        "dlc": dlc,
        "before_signals": before_signals,
        "after_signals": after_signals,
        "moved_count": moved_count,
        "locked_count": len(locked_mappings),
        "free_bits": free_bits,
        "utilization_pct": round((len(used_union) / max_bits) * 100.0, 2) if max_bits > 0 else 0.0,
        "changes": changes,
        "diff": diff_text,
    }
    if bool(params.get("apply", False)):
        state = session.call("project.batch", {"version": session.version, "rows": batch_rows})
        result["applied"] = True
        result["state"] = state
    return result
