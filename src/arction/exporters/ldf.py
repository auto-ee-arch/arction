"""Deterministic YAML -> LIN Description File (LDF 2.1 / 2.2) compiler."""

from __future__ import annotations

import math
import re
from pathlib import Path
from typing import Literal

from arction.core.graph import ArchitectureGraph
from arction.drc.network import occupied_bits
from arction.importers.exchange import ExchangeIssue, ExchangeReport
from arction.schema.interfaces import Frame, Signal
from arction.schema.topology import NetworkBus

LinVersion = Literal["2.1", "2.2"]

_IDENT_RE = re.compile(r"[^A-Za-z0-9_]")


def _ldf_ident(raw: str) -> str:
    cleaned = _IDENT_RE.sub("_", raw).strip("_")
    if not cleaned:
        return "UNKNOWN"
    if cleaned[0].isdigit():
        return f"_{cleaned}"
    return cleaned


def _alloc_unique(base: str, used: set[str]) -> str:
    if base not in used:
        used.add(base)
        return base
    idx = 2
    while f"{base}_{idx}" in used:
        idx += 1
    unique = f"{base}_{idx}"
    used.add(unique)
    return unique


def _raw_init_int(sig: Signal) -> int:
    raw = round((sig.initial_value - sig.offset) / sig.scale)
    max_unsigned = (1 << sig.bit_length) - 1
    if sig.is_signed:
        lo = -(1 << (sig.bit_length - 1))
        hi = (1 << (sig.bit_length - 1)) - 1
        clamped = max(lo, min(hi, int(raw)))
        return clamped & max_unsigned
    return max(0, min(max_unsigned, int(raw)))


def _raw_physical_bounds(sig: Signal) -> tuple[int, int]:
    """Compute non-negative raw integer bounds [raw_lo, raw_hi] for LIN physical_value."""
    max_raw = (1 << sig.bit_length) - 1
    if sig.min is not None and sig.max is not None:
        r1 = (sig.min - sig.offset) / sig.scale
        r2 = (sig.max - sig.offset) / sig.scale
        raw_lo = math.ceil(min(r1, r2) - 1e-12)
        raw_hi = math.floor(max(r1, r2) + 1e-12)
    elif sig.min is not None:
        r = (sig.min - sig.offset) / sig.scale
        if sig.scale > 0:
            raw_lo = math.ceil(r - 1e-12)
            raw_hi = max_raw
        else:
            raw_lo = 0
            raw_hi = math.floor(r + 1e-12)
    elif sig.max is not None:
        r = (sig.max - sig.offset) / sig.scale
        if sig.scale > 0:
            raw_lo = 0
            raw_hi = math.floor(r + 1e-12)
        else:
            raw_lo = math.ceil(r - 1e-12)
            raw_hi = max_raw
    else:
        raw_lo = 0
        raw_hi = max_raw
    raw_lo = max(0, min(max_raw, raw_lo))
    raw_hi = max(raw_lo, min(max_raw, raw_hi))
    return raw_lo, raw_hi


def _lin_signal_offset(start_bit: int, bit_length: int, byte_order: str) -> tuple[int, bool]:
    """Return little-endian LIN bit offset and whether Motorola conversion occurred."""
    if byte_order == "motorola":
        bits = occupied_bits(start_bit, bit_length, "motorola")
        return min(bits), True
    return start_bit, False


def render_bus_ldf(
    graph: ArchitectureGraph,
    bus: NetworkBus,
    *,
    lin_version: LinVersion = "2.1",
) -> str:
    """Render a deterministic LIN 2.1/2.2 Description File (LDF) for a LIN bus."""
    bindings = graph.frame_bindings_by_bus.get(bus.id, [])

    ecu_names: dict[str, str] = {}
    used_nodes: set[str] = set()

    def _node_name(ecu_id: str) -> str:
        if ecu_id in ecu_names:
            return ecu_names[ecu_id]
        ecu = graph.ecus.get(ecu_id)
        base = _ldf_ident(ecu.name if ecu is not None else ecu_id)
        name = _alloc_unique(base, used_nodes)
        ecu_names[ecu_id] = name
        return name

    for ecu_id in sorted(set(bus.nodes)):
        _node_name(ecu_id)

    frame_entries: list[tuple[Frame, str, list[str]]] = []
    for bind in bindings:
        fb = bind.frame_binding
        if fb is None:
            continue
        frm = graph.frames.get(fb.frame_ref)
        if frm is None:
            continue
        tx_name = _node_name(fb.tx_ecu_ref)
        rx_names = [_node_name(rx) for rx in sorted(set(fb.rx_ecu_refs))]
        frame_entries.append((frm, tx_name, rx_names))
    frame_entries.sort(key=lambda item: (item[0].can_id, item[0].id))

    # Prefer explicit Schema 1.3 lin_master_ref; else elect ZONAL/DOMAIN/CENTRAL_COMPUTE
    master_ecu_id: str | None = None
    if bus.lin_master_ref is not None and bus.lin_master_ref in ecu_names:
        master_ecu_id = bus.lin_master_ref
    else:
        for ecu_id in sorted(ecu_names):
            ecu = graph.ecus.get(ecu_id)
            if ecu is not None and ecu.ecu_type in {"ZONAL", "DOMAIN", "CENTRAL_COMPUTE"}:
                master_ecu_id = ecu_id
                break
        if master_ecu_id is None and ecu_names:
            master_ecu_id = sorted(ecu_names)[0]

    master_name = ecu_names[master_ecu_id] if master_ecu_id is not None else "LIN_Master"
    slave_names = sorted(name for eid, name in ecu_names.items() if eid != master_ecu_id)

    speed_kbps = bus.effective_bitrate_bps / 1000.0
    lines: list[str] = [
        "LIN_description_file;",
        f'LIN_protocol_version = "{lin_version}";',
        f'LIN_language_version = "{lin_version}";',
        f"LIN_speed = {speed_kbps:.3f} kbps;",
        "",
        "Nodes {",
        f"  Master: {master_name}, 5 ms, 0.1 ms;",
        (
            f"  Slaves: {', '.join(slave_names)};"
            if slave_names
            else "  /* No slave nodes declared */"
        ),
        "}",
        "",
        "Signals {",
    ]

    used_sig_names: set[str] = set()
    sig_name_by_id: dict[str, str] = {}
    sig_encodings: list[tuple[str, Signal]] = []

    for frm, tx_name, rx_names in frame_entries:
        for mapping in sorted(frm.signals, key=lambda m: (m.start_bit, m.signal_ref)):
            sig = graph.signals.get(mapping.signal_ref)
            if sig is None:
                continue
            if sig.id not in sig_name_by_id:
                sname = _alloc_unique(_ldf_ident(sig.name), used_sig_names)
                sig_name_by_id[sig.id] = sname
                init_val = _raw_init_int(sig)
                sub_str = ", ".join(rx_names) if rx_names else master_name
                lines.append(f"  {sname}: {sig.bit_length}, {init_val}, {tx_name}, {sub_str};")
                sig_encodings.append((sname, sig))

    lines.extend(["}", "", "Frames {"])
    used_frm_names: set[str] = set()
    frm_name_by_id: dict[str, str] = {}
    sched_entries: list[tuple[str, float]] = []
    slave_frames: dict[str, list[str]] = {sname: [] for sname in slave_names}

    for frm, tx_name, rx_names in frame_entries:
        fname = _alloc_unique(_ldf_ident(frm.name), used_frm_names)
        frm_name_by_id[frm.id] = fname
        lines.append(f"  {fname}: {frm.can_id}, {tx_name}, {frm.dlc} {{")
        for mapping in sorted(frm.signals, key=lambda m: (m.start_bit, m.signal_ref)):
            sig = graph.signals.get(mapping.signal_ref)
            if mapping.signal_ref in sig_name_by_id and sig is not None:
                lin_offset, converted = _lin_signal_offset(
                    mapping.start_bit, sig.bit_length, mapping.byte_order
                )
                note = (
                    f" /* converted from motorola start_bit={mapping.start_bit} */"
                    if converted
                    else ""
                )
                lines.append(f"    {sig_name_by_id[mapping.signal_ref]}, {lin_offset};{note}")
        lines.append("  }")
        sched_entries.append((fname, frm.effective_period_ms()))
        for participant in {tx_name, *rx_names}:
            if participant in slave_frames and fname not in slave_frames[participant]:
                slave_frames[participant].append(fname)

    lines.append("}")

    if slave_names:
        lines.extend(["", "Node_attributes {"])
        for idx, slave_name in enumerate(slave_names, start=1):
            nad = min(idx, 0x7F)
            lines.extend(
                [
                    f"  {slave_name} {{",
                    f'    LIN_protocol = "{lin_version}";',
                    f"    configured_NAD = 0x{nad:02X};",
                    f"    initial_NAD = 0x{nad:02X};",
                    f"    product_id = 0x0001, 0x{nad:04X}, 0;",
                    "    P2_min = 50 ms;",
                    "    ST_min = 0 ms;",
                    "    N_As_timeout = 1000 ms;",
                    "    N_Cr_timeout = 1000 ms;",
                ]
            )
            cfg_frames = slave_frames.get(slave_name, [])
            if cfg_frames:
                lines.append("    configurable_frames {")
                for cf in cfg_frames:
                    lines.append(f"      {cf};")
                lines.append("    }")
            lines.append("  }")
        lines.append("}")

    lines.extend(["", "Schedule_tables {"])
    if bus.lin_schedule_tables:
        used_tbl_names: set[str] = set()
        for tbl in bus.lin_schedule_tables:
            tname = _alloc_unique(_ldf_ident(tbl.name or tbl.id), used_tbl_names)
            lines.append(f"  {tname} {{")
            for slot in tbl.slots:
                if slot.slot_type == "diagnostic" and slot.frame_ref is None:
                    slot_target = "MasterReq"
                elif slot.frame_ref is not None and slot.frame_ref in frm_name_by_id:
                    slot_target = frm_name_by_id[slot.frame_ref]
                elif slot.frame_ref is not None:
                    slot_target = _ldf_ident(slot.frame_ref.removeprefix("frm:"))
                else:
                    slot_target = "MasterReq"
                lines.append(f"    {slot_target} delay {slot.delay_ms:g} ms;")
            lines.append("  }")
    elif sched_entries:
        lines.append("  NormalSchedule {")
        for fname, period_ms in sched_entries:
            delay_ms = max(5.0, period_ms)
            lines.append(f"    {fname} delay {delay_ms:g} ms;")
        lines.append("  }")
    lines.append("}")

    if sig_encodings:
        lines.extend(["", "Signal_encoding_types {"])
        for sname, sig in sig_encodings:
            lines.append(f"  Enc_{sname} {{")
            if sig.values:
                for val, label in sorted(sig.values.items()):
                    esc = label.replace('"', "'").replace("\r", " ").replace("\n", " ")
                    lines.append(f'    logical_value, {val}, "{esc}";')
            else:
                lo, hi = _raw_physical_bounds(sig)
                unit = sig.unit.replace('"', "'").replace("\r", " ").replace("\n", " ")
                lines.append(
                    f'    physical_value, {lo}, {hi}, {sig.scale:g}, {sig.offset:g}, "{unit}";'
                )
            lines.append("  }")
        lines.extend(["}", "", "Signal_representation {"])
        for sname, _sig in sig_encodings:
            lines.append(f"  Enc_{sname}: {sname};")
        lines.append("}")

    return "\n".join(lines).rstrip() + "\n"


def build_ldf_export_report(
    graph: ArchitectureGraph,
    *,
    lin_version: LinVersion = "2.1",
    written_files: list[Path] | None = None,
) -> ExchangeReport:
    """Build a loss-aware ExchangeReport describing LDF export coverage."""
    lin_buses = [b for b in graph.sorted_values(graph.buses) if b.bus_type == "LIN"]
    frame_ids: set[str] = set()
    sig_ids: set[str] = set()
    ecus: set[str] = set()
    lossy: list[ExchangeIssue] = []
    unsupported: list[ExchangeIssue] = []
    for bus in lin_buses:
        ecus.update(bus.nodes)
        for bind in graph.frame_bindings_by_bus.get(bus.id, []):
            fb = bind.frame_binding
            if fb is None:
                continue
            frm = graph.frames.get(fb.frame_ref)
            if frm is None:
                continue
            frame_ids.add(frm.id)
            if frm.e2e_protection is not None:
                unsupported.append(
                    ExchangeIssue(
                        source_path=frm.id,
                        field="e2e_protection",
                        reason="LDF does not define native AUTOSAR E2E protection headers.",
                    )
                )
            for m in frm.signals:
                sig_ids.add(m.signal_ref)
                if m.byte_order == "motorola":
                    lossy.append(
                        ExchangeIssue(
                            source_path=f"{frm.id}.{m.signal_ref}",
                            field="byte_order",
                            reason="LIN frames are little-endian; Motorola bit offset converted.",
                        )
                    )
                if m.is_multiplexer or m.mux_switch_value is not None:
                    unsupported.append(
                        ExchangeIssue(
                            source_path=f"{frm.id}.{m.signal_ref}",
                            field="multiplexing",
                            reason="LDF frames do not support CAN-style signal multiplexing.",
                        )
                    )
    return ExchangeReport(
        format="ldf",
        version=lin_version,
        direction="export",
        mapped_entities={
            "buses": len(lin_buses),
            "ecus": len(ecus),
            "frames": len(frame_ids),
            "signals": len(sig_ids),
        },
        unsupported_fields=unsupported,
        lossy_conversions=lossy,
        written_files=[str(p) for p in (written_files or [])],
    )


def export_ldf(
    graph: ArchitectureGraph,
    out_dir: Path,
    *,
    lin_version: LinVersion = "2.1",
) -> list[Path]:
    """Export one deterministic .ldf file per LIN bus into out_dir."""
    lin_buses = [b for b in graph.sorted_values(graph.buses) if b.bus_type == "LIN"]
    if not lin_buses:
        return []
    out_dir.mkdir(parents=True, exist_ok=True)
    written: list[Path] = []
    used_stems: set[str] = set()
    for bus in lin_buses:
        stem = _alloc_unique(_ldf_ident(bus.id.removeprefix("bus:")), used_stems)
        target = out_dir / f"{stem}.ldf"
        target.write_text(render_bus_ldf(graph, bus, lin_version=lin_version), encoding="utf-8")
        written.append(target)
    return written
