"""Legacy CAN/CAN-FD DBC importer scaffolding Arction YAML modules."""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import cantools
from ruamel.yaml import YAML

from arction.schema.interfaces import VALID_CAN_FD_DLCS

_NON_SNAKE_RE = re.compile(r"[^a-z0-9_]+")
_CAMEL_RE_1 = re.compile(r"(.)([A-Z][a-z]+)")
_CAMEL_RE_2 = re.compile(r"([a-z0-9])([A-Z])")
_BUS_ID_RE = re.compile(r"^bus:[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$")
_SORTED_FD_DLCS: tuple[int, ...] = tuple(sorted(VALID_CAN_FD_DLCS))


def _sanitize_unit(raw: str | None) -> str:
    """Sanitize a legacy unit string so it conforms to Signal._UNIT_RE (<= 32 chars)."""
    if not raw:
        return ""
    cleaned = re.sub(r"[^A-Za-z0-9%°µΩ/_.\-^*()²³ ]+", "", raw.strip())
    cleaned = re.sub(r" +", " ", cleaned).strip()
    return cleaned[:32].strip()


def _alloc_unique_id(base: str, seen: set[str]) -> str:
    if base not in seen:
        seen.add(base)
        return base
    idx = 2
    while f"{base}_{idx}" in seen:
        idx += 1
    unique = f"{base}_{idx}"
    seen.add(unique)
    return unique


def _snap_can_fd_dlc(length: int) -> int:
    for dlc in _SORTED_FD_DLCS:
        if dlc >= length:
            return dlc
    return 64


def _to_snake_ident(raw: str) -> str:
    s1 = _CAMEL_RE_1.sub(r"\1_\2", raw)
    s2 = _CAMEL_RE_2.sub(r"\1_\2", s1).lower()
    cleaned = _NON_SNAKE_RE.sub("_", s2).strip("_")
    if not cleaned:
        return "item"
    if not cleaned[0].isalpha():
        return f"n_{cleaned}"
    return cleaned


def _infer_signal_datatype(sig: Any, bit_length: int) -> str:
    if getattr(sig, "is_float", False):
        if bit_length == 64:
            return "float64"
        if bit_length == 32:
            return "float32"
    if getattr(sig, "choices", None):
        return "enum"
    if bit_length == 1 and not sig.is_signed:
        return "bool"
    prefix = "int" if sig.is_signed else "uint"
    if bit_length <= 8:
        return f"{prefix}8"
    if bit_length <= 16:
        return f"{prefix}16"
    if bit_length <= 32:
        return f"{prefix}32"
    return f"{prefix}64"


@dataclass
class DbcImportReport:
    """Summary of entities scaffolded and migration review warnings."""

    bus_id: str
    ecu_count: int = 0
    frame_count: int = 0
    signal_count: int = 0
    written_files: list[Path] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)


def _dump_yaml(path: Path, data: dict[str, Any]) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    yaml = YAML()
    yaml.default_flow_style = False
    with path.open("w", encoding="utf-8") as fh:
        yaml.dump(data, fh)
    return path


def import_dbc(
    dbc_path: Path,
    bus_id: str,
    out_dir: Path,
    *,
    bitrate_kbps: int = 500,
) -> DbcImportReport:
    """Parse a legacy `.dbc` file via cantools and scaffold Arction YAML files."""
    if not _BUS_ID_RE.match(bus_id):
        raise ValueError(
            f"bus_id must match 'bus:<namespace>' (lowercase alphanumeric/underscore/dot), "
            f"got {bus_id!r}"
        )

    bus_ns = _to_snake_ident(bus_id.removeprefix("bus:"))
    raw_db = cantools.database.load_file(dbc_path)
    if not isinstance(raw_db, cantools.database.can.Database):
        raise ValueError(f"Expected a CAN/CAN-FD DBC database in '{dbc_path}'")
    db = raw_db
    report = DbcImportReport(bus_id=bus_id)

    # Determine bus type from messages (CAN_FD if any message is FD)
    is_fd_bus = any(getattr(m, "is_fd", False) for m in db.messages)
    bus_type = "CAN_FD" if is_fd_bus else "CAN"

    # Collect ECU nodes
    raw_node_names: set[str] = {n.name for n in db.nodes}
    for msg in db.messages:
        for sender in msg.senders:
            if sender != "Vector__XXX":
                raw_node_names.add(sender)
        for sig in msg.signals:
            for rx in sig.receivers:
                if rx != "Vector__XXX":
                    raw_node_names.add(rx)

    if not raw_node_names:
        raw_node_names.add("LegacyNode")
        report.warnings.append(
            "DBC declared no ECU nodes; created placeholder 'ecu:legacy_node' for review."
        )

    node_name_to_id: dict[str, str] = {}
    seen_ecu_ids: set[str] = set()
    ecus_yaml: list[dict[str, Any]] = []
    for raw_name in sorted(raw_node_names):
        ecu_slug = _to_snake_ident(raw_name)
        ecu_id = _alloc_unique_id(f"ecu:{ecu_slug}", seen_ecu_ids)
        if ecu_slug != raw_name.lower():
            report.warnings.append(
                f"Normalized non-conforming ECU name '{raw_name}' -> '{ecu_id}'"
            )
        node_name_to_id[raw_name] = ecu_id
        ecus_yaml.append(
            {
                "id": ecu_id,
                "name": raw_name,
                "description": f"Imported from {dbc_path.name} (review asil_capability & power_in)",
                "ecu_type": "DOMAIN",
                "asil_capability": "QM",
                "os_platform": "AUTOSAR_CP",
                "req_refs": [],
            }
        )
    report.ecu_count = len(ecus_yaml)

    # Collect signals, frames, and frame bindings
    signals_yaml: list[dict[str, Any]] = []
    frames_yaml: list[dict[str, Any]] = []
    bindings_yaml: list[dict[str, Any]] = []
    seen_signal_ids: set[str] = set()
    seen_frame_ids: set[str] = set()
    seen_binding_ids: set[str] = set()
    seen_can_ids: set[int] = set()

    for msg in sorted(db.messages, key=lambda m: (m.frame_id, m.is_extended_frame, m.name)):
        frame_id_int = int(msg.frame_id)
        if (
            msg.name == "VECTOR__INDEPENDENT_SIG_MSG"
            or frame_id_int < 0
            or frame_id_int > 0x1FFFFFFF
        ):
            report.warnings.append(
                f"Skipped non-transmittable/out-of-range DBC message '{msg.name}' "
                f"(can_id=0x{frame_id_int:X})."
            )
            continue
        if frame_id_int in seen_can_ids:
            report.warnings.append(
                f"Skipped duplicate CAN ID 0x{frame_id_int:X} on message '{msg.name}' "
                "(already defined on this bus)."
            )
            continue
        seen_can_ids.add(frame_id_int)

        frm_slug = _to_snake_ident(msg.name)
        frm_id = _alloc_unique_id(f"frm:{bus_ns}.{frm_slug}", seen_frame_ids)
        if frm_slug != msg.name.lower():
            report.warnings.append(
                f"Normalized non-conforming frame name '{msg.name}' -> '{frm_id}'"
            )
        is_fd_msg = bool(getattr(msg, "is_fd", False))
        frm_bus_type = "CAN_FD" if is_fd_bus else "CAN"

        frame_signals: list[dict[str, Any]] = []
        rx_ecus: set[str] = set()

        has_mux = any(
            getattr(s, "is_multiplexer", False) or getattr(s, "multiplexer_ids", None)
            for s in msg.signals
        )
        if has_mux:
            report.warnings.append(
                f"Frame '{frm_id}' contains multiplexed DBC signals; imported flat—review "
                "DRC-NET-001 bit layout or split into variant/multiplexed frames."
            )

        for sig in sorted(msg.signals, key=lambda s: (s.start, s.name)):
            sig_slug = _to_snake_ident(sig.name)
            base_sig_id = f"sig:{bus_ns}.{sig_slug}"
            if base_sig_id in seen_signal_ids:
                base_sig_id = f"sig:{bus_ns}.{frm_slug}_{sig_slug}"
            candidate_sig_id = _alloc_unique_id(base_sig_id, seen_signal_ids)
            if sig_slug != sig.name.lower():
                report.warnings.append(
                    f"Normalized non-conforming signal name '{sig.name}' -> '{candidate_sig_id}'"
                )

            bit_length = max(1, min(64, int(sig.length)))
            if int(sig.length) != bit_length:
                report.warnings.append(
                    f"Clamped signal '{candidate_sig_id}' bit_length {sig.length} -> {bit_length}"
                )
            scale = float(sig.scale)
            if scale == 0.0:
                scale = 1.0
                report.warnings.append(
                    f"Signal '{candidate_sig_id}' had scale=0 in DBC; defaulted to 1.0"
                )
            dtype = _infer_signal_datatype(sig, bit_length)
            sig_entry: dict[str, Any] = {
                "id": candidate_sig_id,
                "name": sig.name,
                "description": (sig.comment or f"Imported from {dbc_path.name}"),
                "datatype": dtype,
                "bit_length": bit_length,
                "scale": scale,
                "offset": float(sig.offset),
                "unit": _sanitize_unit(sig.unit),
                "asil": "QM",
                "req_refs": [],
                "e2e_profile": "NONE",
            }
            if sig.minimum is not None and sig.maximum is not None and sig.minimum <= sig.maximum:
                sig_entry["min"] = float(sig.minimum)
                sig_entry["max"] = float(sig.maximum)
            # In cantools>=39.4, sig.initial is already scaled physical value (not raw)
            if isinstance(sig.initial, (int, float)):
                sig_entry["initial_value"] = float(sig.initial)
            if sig.choices is not None:
                is_signed_dtype = dtype in {"int8", "int16", "int32", "int64"}
                if is_signed_dtype:
                    k_lo = -(1 << (bit_length - 1))
                    k_hi = (1 << (bit_length - 1)) - 1
                else:
                    k_lo = 0
                    k_hi = (1 << bit_length) - 1
                valid_choices: dict[int, str] = {}
                for k_raw, v_raw in sorted(sig.choices.items(), key=lambda kv: int(kv[0])):
                    k_int = int(k_raw)
                    if k_lo <= k_int <= k_hi:
                        valid_choices[k_int] = str(v_raw)
                    else:
                        report.warnings.append(
                            f"Dropped out-of-range enum value {k_int} on '{candidate_sig_id}' "
                            f"(allowed [{k_lo}, {k_hi}])"
                        )
                if valid_choices:
                    sig_entry["values"] = valid_choices
            signals_yaml.append(sig_entry)

            byte_order = "intel" if sig.byte_order == "little_endian" else "motorola"
            frame_signals.append(
                {
                    "signal_ref": candidate_sig_id,
                    "start_bit": int(sig.start),
                    "byte_order": byte_order,
                }
            )
            for rx in sig.receivers:
                if rx in node_name_to_id:
                    rx_ecus.add(node_name_to_id[rx])

        raw_dlc = max(0, int(msg.length))
        dlc = _snap_can_fd_dlc(raw_dlc) if is_fd_bus else min(8, raw_dlc)
        if dlc != raw_dlc:
            report.warnings.append(
                f"Adjusted frame '{frm_id}' DLC {raw_dlc} -> {dlc} for {frm_bus_type}"
            )

        frm_entry: dict[str, Any] = {
            "id": frm_id,
            "name": msg.name,
            "description": (msg.comment or f"Imported from {dbc_path.name}"),
            "bus_type": frm_bus_type,
            "can_id": int(msg.frame_id),
            "is_extended": bool(msg.is_extended_frame),
            "is_fd": bool(is_fd_msg or is_fd_bus),
            "dlc": dlc,
            "asil": "QM",
            "req_refs": [],
            "signals": frame_signals,
        }
        if msg.cycle_time is not None and float(msg.cycle_time) > 0:
            frm_entry["send_type"] = "cyclic"
            frm_entry["cycle_time_ms"] = float(msg.cycle_time)
        else:
            frm_entry["send_type"] = "event"
            frm_entry["min_debounce_ms"] = 100.0
            report.warnings.append(
                f"Frame '{frm_id}' had no GenMsgCycleTime in DBC; defaulted to "
                f"send_type='event' with min_debounce_ms=100.0 for review."
            )
        frames_yaml.append(frm_entry)

        tx_ecu_id = next(
            (node_name_to_id[s] for s in msg.senders if s in node_name_to_id),
            ecus_yaml[0]["id"],
        )
        bind_id = _alloc_unique_id(f"bind:{bus_ns}.{frm_slug}", seen_binding_ids)
        bindings_yaml.append(
            {
                "id": bind_id,
                "frame_binding": {
                    "frame_ref": frm_id,
                    "bus_ref": bus_id,
                    "tx_ecu_ref": tx_ecu_id,
                    "rx_ecu_refs": sorted(rx_ecus),
                },
            }
        )

    report.frame_count = len(frames_yaml)
    report.signal_count = len(signals_yaml)
    report.warnings.append(
        f"Review required: {report.signal_count} imported signals and {report.frame_count} "
        f"frames default to asil='QM' and empty req_refs=[]."
    )

    network_yaml = {
        "networks": [
            {
                "id": bus_id,
                "name": bus_ns.upper(),
                "description": f"Imported from {dbc_path.name}",
                "bus_type": bus_type,
                "bitrate_kbps": bitrate_kbps,
                "nodes": sorted(node_name_to_id.values()),
            }
        ]
    }

    manifest_path = out_dir / "arction.yaml"
    if not manifest_path.exists():
        report.written_files.append(
            _dump_yaml(
                manifest_path,
                {
                    "project_name": f"{bus_ns}-imported",
                    "schema_version": "1.0",
                    "description": f"Scaffolded by `arction import dbc` from {dbc_path.name}",
                },
            )
        )

    report.written_files.append(
        _dump_yaml(out_dir / "topology" / "networks" / f"{bus_ns}.yaml", network_yaml)
    )
    report.written_files.append(
        _dump_yaml(out_dir / "topology" / "ecus" / f"{bus_ns}_ecus.yaml", {"ecus": ecus_yaml})
    )
    report.written_files.append(
        _dump_yaml(
            out_dir / "interfaces" / "signals" / f"{bus_ns}_signals.yaml",
            {"signals": signals_yaml},
        )
    )
    report.written_files.append(
        _dump_yaml(
            out_dir / "interfaces" / "pdus_frames" / f"{bus_ns}_frames.yaml",
            {"frames": frames_yaml},
        )
    )
    report.written_files.append(
        _dump_yaml(
            out_dir / "deployment" / f"comm_binding_{bus_ns}.yaml",
            {"communication_bindings": bindings_yaml},
        )
    )

    return report
