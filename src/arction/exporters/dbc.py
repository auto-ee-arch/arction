"""Deterministic YAML -> Vector DBC compiler (CAN / CAN-FD)."""

from __future__ import annotations

import re
from pathlib import Path

from arction.core.graph import ArchitectureGraph
from arction.importers.exchange import ExchangeIssue, ExchangeReport
from arction.schema.interfaces import Frame, Signal
from arction.schema.topology import NetworkBus

_EXTENDED_ID_MASK = 0x80000000
_IDENT_RE = re.compile(r"[^A-Za-z0-9_]")


def _dbc_ident(raw: str) -> str:
    cleaned = _IDENT_RE.sub("_", raw).strip("_")
    if not cleaned:
        return "UNKNOWN"
    if cleaned[0].isdigit():
        return f"_{cleaned}"
    return cleaned


def _fmt_num(value: float) -> str:
    if value == int(value):
        return str(int(value))
    return f"{value:g}"


def _escape_comment(text: str) -> str:
    return (
        text.replace("\\", "\\\\")
        .replace('"', '\\"')
        .replace("\r", " ")
        .replace("\n", " ")
        .strip()
    )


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


def _dbc_can_id(frame: Frame) -> int:
    return (frame.can_id | _EXTENDED_ID_MASK) if frame.is_extended else frame.can_id


def _vframe_format_index(frame: Frame) -> int:
    if frame.is_fd:
        return 15 if frame.is_extended else 14
    return 1 if frame.is_extended else 0


def _signal_bounds(sig: Signal) -> tuple[float, float]:
    if sig.min is not None and sig.max is not None:
        return sig.min, sig.max
    if sig.is_float:
        if sig.min is not None:
            return (sig.min, max(sig.min, 0.0))
        if sig.max is not None:
            return (min(0.0, sig.max), sig.max)
        return (0.0, 0.0)
    if sig.is_signed:
        raw_min = -(1 << (sig.bit_length - 1))
        raw_max = (1 << (sig.bit_length - 1)) - 1
    else:
        raw_min = 0
        raw_max = (1 << sig.bit_length) - 1
    phys_a = raw_min * sig.scale + sig.offset
    phys_b = raw_max * sig.scale + sig.offset
    lo, hi = (min(phys_a, phys_b), max(phys_a, phys_b))
    return (sig.min if sig.min is not None else lo, sig.max if sig.max is not None else hi)


def _raw_start_value(sig: Signal) -> float:
    return (sig.initial_value - sig.offset) / sig.scale


def render_bus_dbc(graph: ArchitectureGraph, bus: NetworkBus) -> str:
    """Render a deterministic Vector DBC string for a single CAN/CAN-FD bus."""
    bindings = graph.frame_bindings_by_bus.get(bus.id, [])

    # Collect unique ECU node names connected to the bus or referenced by its frame bindings
    ecu_id_to_name: dict[str, str] = {}
    used_bu_names: set[str] = set()

    def _get_bu_name(ecu_id: str) -> str:
        if ecu_id in ecu_id_to_name:
            return ecu_id_to_name[ecu_id]
        ecu = graph.ecus.get(ecu_id)
        if ecu is None:
            return "Vector__XXX"
        name = _alloc_unique(_dbc_ident(ecu.name), used_bu_names)
        ecu_id_to_name[ecu_id] = name
        return name

    for ecu_id in sorted(set(bus.nodes)):
        _get_bu_name(ecu_id)

    frame_entries: list[tuple[Frame, str, list[str]]] = []
    for bind in bindings:
        fb = bind.frame_binding
        if fb is None:
            continue
        frame = graph.frames.get(fb.frame_ref)
        if frame is None:
            continue
        tx_name = _get_bu_name(fb.tx_ecu_ref)

        rx_names: list[str] = []
        for rx_id in sorted(set(fb.rx_ecu_refs)):
            if rx_id in graph.ecus:
                rx_names.append(_get_bu_name(rx_id))
        frame_entries.append((frame, tx_name, sorted(set(rx_names))))

    # Deterministic sorting: frames by (can_id, is_extended, id)
    frame_entries.sort(key=lambda item: (item[0].can_id, item[0].is_extended, item[0].id))
    bu_nodes = sorted(set(ecu_id_to_name.values()))

    lines: list[str] = [
        'VERSION ""',
        "",
        "NS_ :",
        "\tNS_DESC_",
        "\tCM_",
        "\tBA_DEF_",
        "\tBA_",
        "\tVAL_",
        "\tCAT_DEF_",
        "\tCAT_",
        "\tFILTER",
        "\tBA_DEF_DEF_",
        "\tEV_DATA_",
        "\tENVVAR_DATA_",
        "\tSGTYPE_",
        "\tSGTYPE_VAL_",
        "\tBA_DEF_SGTYPE_",
        "\tBA_SGTYPE_",
        "\tSIG_TYPE_REF_",
        "\tVAL_TABLE_",
        "\tSIG_GROUP_",
        "\tSIG_VALTYPE_",
        "\tSIGTYPE_VALTYPE_",
        "\tBO_TX_BU_",
        "\tBA_DEF_REL_",
        "\tBA_REL_",
        "\tBA_DEF_DEF_REL_",
        "\tBU_SG_REL_",
        "\tBU_EV_REL_",
        "\tBU_BO_REL_",
        "\tSG_MUL_VAL_",
        "",
        "BS_:",
        "",
        f"BU_: {' '.join(bu_nodes)}" if bu_nodes else "BU_:",
        "",
    ]

    comments: list[str] = []
    attr_values: list[str] = []
    val_tables: list[str] = []
    sig_valtypes: list[str] = []

    if bus.description:
        comments.append(f'CM_ "{_escape_comment(bus.description)}";')

    bus_type_str = "CAN FD" if bus.bus_type == "CAN_FD" else "CAN"
    attr_values.append(f'BA_ "BusType" "{bus_type_str}";')

    used_msg_names: set[str] = set()
    max_cycle_ms = 65535
    for frame, tx_name, rx_names in frame_entries:
        dbc_id = _dbc_can_id(frame)
        msg_name = _alloc_unique(_dbc_ident(frame.name), used_msg_names)
        lines.append(f"BO_ {dbc_id} {msg_name}: {frame.dlc} {tx_name}")

        rx_field = ",".join(rx_names) if rx_names else "Vector__XXX"
        sorted_mappings = sorted(frame.signals, key=lambda m: (m.start_bit, m.signal_ref))
        used_sig_names: set[str] = set()

        for mapping in sorted_mappings:
            sig = graph.signals.get(mapping.signal_ref)
            if sig is None:
                continue
            sig_name = _alloc_unique(_dbc_ident(sig.name), used_sig_names)
            byte_order_code = 1 if mapping.byte_order == "intel" else 0
            sign_char = "-" if sig.is_signed else "+"
            lo, hi = _signal_bounds(sig)
            unit = _escape_comment(sig.unit)
            if mapping.is_multiplexer:
                mux_token = " M"
            elif mapping.mux_switch_value is not None:
                mux_token = f" m{mapping.mux_switch_value}"
            else:
                mux_token = ""
            lines.append(
                f" SG_ {sig_name}{mux_token} : {mapping.start_bit}|{sig.bit_length}"
                f"@{byte_order_code}{sign_char} "
                f"({_fmt_num(sig.scale)},{_fmt_num(sig.offset)}) "
                f"[{_fmt_num(lo)}|{_fmt_num(hi)}] "
                f'"{unit}"  {rx_field}'
            )

            sig_meta_parts: list[str] = []
            if sig.description:
                sig_meta_parts.append(sig.description)
            if sig.asil.value != "QM":
                sig_meta_parts.append(f"ASIL={sig.asil.value}")
            if sig.e2e_profile.value != "NONE":
                sig_meta_parts.append(f"E2E={sig.e2e_profile.value}")
            if sig.req_refs:
                sig_meta_parts.append(f"REQS={','.join(sorted(sig.req_refs))}")
            if sig_meta_parts:
                comments.append(
                    f'CM_ SG_ {dbc_id} {sig_name} "{_escape_comment(" | ".join(sig_meta_parts))}";'
                )

            raw_start = _raw_start_value(sig)
            if raw_start != 0.0:
                attr_values.append(
                    f'BA_ "GenSigStartValue" SG_ {dbc_id} {sig_name} {_fmt_num(raw_start)};'
                )

            if sig.values:
                val_pairs = " ".join(
                    f'{val} "{_escape_comment(label)}"'
                    for val, label in sorted(sig.values.items(), key=lambda kv: kv[0])
                )
                val_tables.append(f"VAL_ {dbc_id} {sig_name} {val_pairs} ;")

            if sig.datatype == "float32":
                sig_valtypes.append(f"SIG_VALTYPE_ {dbc_id} {sig_name} : 1;")
            elif sig.datatype == "float64":
                sig_valtypes.append(f"SIG_VALTYPE_ {dbc_id} {sig_name} : 2;")

        lines.append("")

        frm_meta_parts: list[str] = []
        if frame.description:
            frm_meta_parts.append(frame.description)
        if frame.asil.value != "QM":
            frm_meta_parts.append(f"ASIL={frame.asil.value}")
        if frame.req_refs:
            frm_meta_parts.append(f"REQS={','.join(sorted(frame.req_refs))}")
        if frm_meta_parts:
            comments.append(f'CM_ BO_ {dbc_id} "{_escape_comment(" | ".join(frm_meta_parts))}";')

        attr_values.append(f'BA_ "VFrameFormat" BO_ {dbc_id} {_vframe_format_index(frame)};')
        send_type_idx = {"cyclic": 0, "event": 1, "cyclic_if_active": 2}[frame.send_type]
        attr_values.append(f'BA_ "GenMsgSendType" BO_ {dbc_id} {send_type_idx};')
        if frame.cycle_time_ms is not None:
            cycle_int = max(1, round(frame.cycle_time_ms)) if frame.cycle_time_ms > 0 else 0
            max_cycle_ms = max(max_cycle_ms, cycle_int)
            attr_values.append(f'BA_ "GenMsgCycleTime" BO_ {dbc_id} {cycle_int};')

    if comments:
        lines.extend(comments)
        lines.append("")

    lines.extend(
        [
            'BA_DEF_  "BusType" STRING ;',
            (
                'BA_DEF_ BO_  "VFrameFormat" ENUM '
                '"StandardCAN","ExtendedCAN","reserved","J1939PG",'
                '"reserved","reserved","reserved","reserved",'
                '"reserved","reserved","reserved","reserved",'
                '"reserved","reserved","StandardCAN_FD","ExtendedCAN_FD";'
            ),
            'BA_DEF_ BO_  "GenMsgSendType" ENUM "Cyclic","Event","CyclicIfActive";',
            f'BA_DEF_ BO_  "GenMsgCycleTime" INT 0 {max_cycle_ms};',
            'BA_DEF_ SG_  "GenSigStartValue" FLOAT -1e38 1e38;',
            'BA_DEF_DEF_  "BusType" "CAN";',
            'BA_DEF_DEF_  "VFrameFormat" "StandardCAN";',
            'BA_DEF_DEF_  "GenMsgSendType" "Cyclic";',
            'BA_DEF_DEF_  "GenMsgCycleTime" 0;',
            'BA_DEF_DEF_  "GenSigStartValue" 0;',
        ]
    )
    lines.extend(attr_values)

    if val_tables:
        lines.append("")
        lines.extend(val_tables)

    if sig_valtypes:
        lines.append("")
        lines.extend(sig_valtypes)

    return "\n".join(lines).rstrip() + "\n"


def build_dbc_export_report(
    graph: ArchitectureGraph,
    *,
    written_files: list[Path] | None = None,
) -> ExchangeReport:
    """Build a loss-aware ExchangeReport describing DBC export coverage."""
    can_buses = [b for b in graph.sorted_values(graph.buses) if b.bus_type in {"CAN", "CAN_FD"}]
    has_fd = any(b.bus_type == "CAN_FD" for b in can_buses)
    frame_ids: set[str] = set()
    sig_ids: set[str] = set()
    ecus: set[str] = set()
    unsupported: list[ExchangeIssue] = []
    lossy: list[ExchangeIssue] = []
    for bus in can_buses:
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
                lossy.append(
                    ExchangeIssue(
                        source_path=frm.id,
                        field="e2e_protection",
                        reason=(
                            "DBC has no native E2E metadata section; E2E profile is noted "
                            "in signal comments only."
                        ),
                    )
                )
            for m in frm.signals:
                sig_ids.add(m.signal_ref)
                if m.pdu_id:
                    unsupported.append(
                        ExchangeIssue(
                            source_path=f"{frm.id}.{m.signal_ref}",
                            field="pdu_id",
                            reason="Vector DBC does not represent AUTOSAR container PDU IDs.",
                            value_preview=m.pdu_id,
                        )
                    )
    return ExchangeReport(
        format="dbc",
        version="CAN_FD" if has_fd else "CAN",
        direction="export",
        mapped_entities={
            "buses": len(can_buses),
            "ecus": len(ecus),
            "frames": len(frame_ids),
            "signals": len(sig_ids),
        },
        unsupported_fields=unsupported,
        lossy_conversions=lossy,
        written_files=[str(p) for p in (written_files or [])],
    )


def export_dbc(graph: ArchitectureGraph, out_dir: Path) -> list[Path]:
    """Export one deterministic .dbc file per CAN / CAN-FD bus into out_dir."""
    out_dir.mkdir(parents=True, exist_ok=True)
    written: list[Path] = []
    used_stems: set[str] = set()
    for bus in graph.sorted_values(graph.buses):
        if bus.bus_type not in {"CAN", "CAN_FD"}:
            continue
        stem = _alloc_unique(_dbc_ident(bus.id.removeprefix("bus:")), used_stems)
        target = out_dir / f"{stem}.dbc"
        target.write_text(render_bus_dbc(graph, bus), encoding="utf-8")
        written.append(target)
    return written
