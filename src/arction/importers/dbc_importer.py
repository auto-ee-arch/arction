"""Legacy CAN/CAN-FD DBC importer scaffolding Arction YAML modules."""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import cantools
from ruamel.yaml import YAML

_NON_SNAKE_RE = re.compile(r"[^a-z0-9_]+")
_CAMEL_RE_1 = re.compile(r"(.)([A-Z][a-z]+)")
_CAMEL_RE_2 = re.compile(r"([a-z0-9])([A-Z])")


def _to_snake_ident(raw: str) -> str:
    s1 = _CAMEL_RE_1.sub(r"\1_\2", raw)
    s2 = _CAMEL_RE_2.sub(r"\1_\2", s1).lower()
    cleaned = _NON_SNAKE_RE.sub("_", s2).strip("_")
    if not cleaned:
        return "item"
    if not cleaned[0].isalpha():
        return f"n_{cleaned}"
    return cleaned


def _infer_signal_datatype(sig: Any) -> str:
    if getattr(sig, "is_float", False):
        return "float64" if sig.length == 64 else "float32"
    if getattr(sig, "choices", None):
        return "enum"
    if sig.length == 1 and not sig.is_signed:
        return "bool"
    prefix = "int" if sig.is_signed else "uint"
    if sig.length <= 8:
        return f"{prefix}8"
    if sig.length <= 16:
        return f"{prefix}16"
    if sig.length <= 32:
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
    if not bus_id.startswith("bus:"):
        raise ValueError(f"bus_id must start with 'bus:', got {bus_id!r}")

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
    ecus_yaml: list[dict[str, Any]] = []
    for raw_name in sorted(raw_node_names):
        ecu_slug = _to_snake_ident(raw_name)
        ecu_id = f"ecu:{ecu_slug}"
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

    for msg in sorted(db.messages, key=lambda m: (m.frame_id, m.name)):
        frm_slug = _to_snake_ident(msg.name)
        frm_id = f"frm:{bus_ns}.{frm_slug}"
        is_fd_msg = bool(getattr(msg, "is_fd", False))
        frm_bus_type = "CAN_FD" if is_fd_bus else "CAN"

        frame_signals: list[dict[str, Any]] = []
        rx_ecus: set[str] = set()

        for sig in sorted(msg.signals, key=lambda s: (s.start, s.name)):
            sig_slug = _to_snake_ident(sig.name)
            candidate_sig_id = f"sig:{bus_ns}.{sig_slug}"
            if candidate_sig_id in seen_signal_ids:
                candidate_sig_id = f"sig:{bus_ns}.{frm_slug}_{sig_slug}"
            seen_signal_ids.add(candidate_sig_id)

            dtype = _infer_signal_datatype(sig)
            sig_entry: dict[str, Any] = {
                "id": candidate_sig_id,
                "name": sig.name,
                "description": (sig.comment or f"Imported from {dbc_path.name}"),
                "datatype": dtype,
                "bit_length": int(sig.length),
                "scale": float(sig.scale),
                "offset": float(sig.offset),
                "unit": sig.unit or "",
                "asil": "QM",
                "req_refs": [],
                "e2e_profile": "NONE",
            }
            if sig.minimum is not None and sig.maximum is not None and sig.minimum <= sig.maximum:
                sig_entry["min"] = float(sig.minimum)
                sig_entry["max"] = float(sig.maximum)
            if isinstance(sig.initial, (int, float)):
                sig_entry["initial_value"] = float(sig.initial) * float(sig.scale) + float(
                    sig.offset
                )
            if sig.choices is not None:
                sig_entry["values"] = {
                    int(k): str(v)
                    for k, v in sorted(sig.choices.items(), key=lambda kv: int(kv[0]))
                }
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

        frm_entry: dict[str, Any] = {
            "id": frm_id,
            "name": msg.name,
            "description": (msg.comment or f"Imported from {dbc_path.name}"),
            "bus_type": frm_bus_type,
            "can_id": int(msg.frame_id),
            "is_extended": bool(msg.is_extended_frame),
            "is_fd": bool(is_fd_msg or is_fd_bus),
            "dlc": int(msg.length),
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
        bindings_yaml.append(
            {
                "id": f"bind:{bus_ns}.{frm_slug}",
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
