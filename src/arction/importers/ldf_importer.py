"""LIN 2.1 / 2.2 Description File (LDF) importer scaffolding Arction Schema 1.3 YAML."""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from ruamel.yaml import YAML

from arction.importers.exchange import ExchangeIssue, ExchangeReport
from arction.schema.project import DEFAULT_SCHEMA_VERSION

_NON_SNAKE_RE = re.compile(r"[^a-z0-9_]+")
_CAMEL_RE_1 = re.compile(r"(.)([A-Z][a-z]+)")
_CAMEL_RE_2 = re.compile(r"([a-z0-9])([A-Z])")
_BUS_ID_RE = re.compile(r"^bus:[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$")
_SUPPORTED_LIN_VERSIONS = frozenset({"2.1", "2.2"})
_DIAGNOSTIC_SLOT_TARGETS = frozenset(
    {
        "MasterReq",
        "SlaveResp",
        "AssignNAD",
        "ConditionalChangeNAD",
        "DataDump",
        "SaveConfiguration",
        "AssignFrameIdRange",
        "FreeFormat",
        "AssignFrameId",
    }
)
_SUPPORTED_TOP_BLOCKS = frozenset(
    {
        "Nodes",
        "Signals",
        "Frames",
        "Schedule_tables",
        "Signal_encoding_types",
        "Signal_representation",
        "Node_attributes",
    }
)
_KNOWN_UNSUPPORTED_BLOCKS = frozenset(
    {
        "Event_triggered_frames",
        "Sporadic_frames",
        "Diagnostic_signals",
        "Diagnostic_frames",
        "Node_composition",
        "Composite",
        "Signal_groups",
    }
)


def _to_snake_ident(raw: str) -> str:
    s1 = _CAMEL_RE_1.sub(r"\1_\2", raw)
    s2 = _CAMEL_RE_2.sub(r"\1_\2", s1).lower()
    cleaned = _NON_SNAKE_RE.sub("_", s2).strip("_")
    if not cleaned:
        return "item"
    if not cleaned[0].isalpha():
        return f"n_{cleaned}"
    return cleaned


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


def _sanitize_unit(raw: str | None) -> str:
    if not raw:
        return ""
    cleaned = re.sub(r"[^A-Za-z0-9%°µΩ/_.\-^*()²³ ]+", "", raw.strip())
    cleaned = re.sub(r" +", " ", cleaned).strip()
    return cleaned[:32].strip()


def _strip_comments(text: str) -> str:
    """Remove C-style /* ... */ and // ... comments while preserving string literals."""
    out: list[str] = []
    i = 0
    n = len(text)
    in_quote = False
    while i < n:
        ch = text[i]
        if in_quote:
            out.append(ch)
            if ch == "\\" and i + 1 < n:
                out.append(text[i + 1])
                i += 2
                continue
            if ch == '"':
                in_quote = False
            i += 1
            continue
        if ch == '"':
            in_quote = True
            out.append(ch)
            i += 1
            continue
        if ch == "/" and i + 1 < n and text[i + 1] == "*":
            end = text.find("*/", i + 2)
            if end == -1:
                raise ValueError("Unterminated block comment in LDF file.")
            out.append(" ")
            i = end + 2
            continue
        if ch == "/" and i + 1 < n and text[i + 1] == "/":
            end = text.find("\n", i + 2)
            if end == -1:
                break
            out.append("\n")
            i = end + 1
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def _extract_top_level_blocks(clean: str) -> list[tuple[str, str]]:
    """Extract top-level `SectionName { ... }` blocks with balanced brace matching."""
    blocks: list[tuple[str, str]] = []
    i = 0
    n = len(clean)
    while i < n:
        # Skip whitespace and standalone semicolon statements
        while i < n and clean[i] in " \t\r\n;":
            i += 1
        if i >= n:
            break
        start = i
        in_quote = False
        while i < n:
            ch = clean[i]
            if in_quote:
                if ch == "\\" and i + 1 < n:
                    i += 2
                    continue
                if ch == '"':
                    in_quote = False
                i += 1
                continue
            if ch == '"':
                in_quote = True
                i += 1
                continue
            if ch in "{;":
                break
            i += 1
        if i >= n:
            break
        if clean[i] == ";":
            i += 1
            continue
        header = clean[start:i].strip()
        # Match balanced braces
        depth = 0
        body_start = i + 1
        in_quote = False
        while i < n:
            ch = clean[i]
            if in_quote:
                if ch == "\\" and i + 1 < n:
                    i += 2
                    continue
                if ch == '"':
                    in_quote = False
                i += 1
                continue
            if ch == '"':
                in_quote = True
            elif ch == "{":
                depth += 1
            elif ch == "}":
                depth -= 1
                if depth == 0:
                    body = clean[body_start:i]
                    blocks.append((header, body))
                    i += 1
                    break
            i += 1
        else:
            raise ValueError(f"Unbalanced braces in LDF section '{header}'.")
    return blocks


def _extract_named_subblocks(body: str) -> list[tuple[str, str]]:
    """Extract `<header> { <inner> }` subblocks inside an LDF section."""
    result: list[tuple[str, str]] = []
    i = 0
    n = len(body)
    while i < n:
        while i < n and body[i] in " \t\r\n;":
            i += 1
        if i >= n:
            break
        h_start = i
        in_quote = False
        while i < n:
            ch = body[i]
            if in_quote:
                if ch == "\\" and i + 1 < n:
                    i += 2
                    continue
                if ch == '"':
                    in_quote = False
                i += 1
                continue
            if ch == '"':
                in_quote = True
            elif ch == "{":
                break
            i += 1
        if i >= n or body[i] != "{":
            break
        header = body[h_start:i].strip()
        depth = 0
        b_start = i + 1
        in_quote = False
        while i < n:
            ch = body[i]
            if in_quote:
                if ch == "\\" and i + 1 < n:
                    i += 2
                    continue
                if ch == '"':
                    in_quote = False
                i += 1
                continue
            if ch == '"':
                in_quote = True
            elif ch == "{":
                depth += 1
            elif ch == "}":
                depth -= 1
                if depth == 0:
                    result.append((header, body[b_start:i]))
                    i += 1
                    break
            i += 1
        else:
            raise ValueError(f"Unbalanced braces in LDF sub-block '{header}'.")
    return result


def _parse_int(raw: str) -> int:
    s = raw.strip()
    return int(s, 16) if s.lower().startswith("0x") else int(s, 10)


def _infer_lin_datatype(bit_length: int, has_values: bool) -> str:
    if has_values:
        return "enum"
    if bit_length == 1:
        return "bool"
    if bit_length <= 8:
        return "uint8"
    if bit_length <= 16:
        return "uint16"
    if bit_length <= 32:
        return "uint32"
    return "uint64"


@dataclass
class LdfImportReport:
    """Summary of entities scaffolded from LDF plus structured ExchangeReport."""

    bus_id: str
    protocol_version: str = "2.1"
    bitrate_bps: int = 19200
    ecu_count: int = 0
    frame_count: int = 0
    signal_count: int = 0
    schedule_table_count: int = 0
    written_files: list[Path] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    exchange: ExchangeReport = field(
        default_factory=lambda: ExchangeReport(
            format="ldf", version="2.1", direction="import"
        )
    )


@dataclass
class ParsedLdfBundle:
    """In-memory Schema 1.3 entities parsed from an LDF document."""

    report: LdfImportReport
    network: dict[str, Any]
    ecus: list[dict[str, Any]]
    signals: list[dict[str, Any]]
    frames: list[dict[str, Any]]
    bindings: list[dict[str, Any]]


def parse_ldf_text(
    text: str,
    bus_id: str,
    *,
    source_name: str = "input.ldf",
) -> ParsedLdfBundle:
    """Parse LIN 2.1/2.2 LDF text into Schema 1.3 dictionaries and ExchangeReport."""
    if not _BUS_ID_RE.match(bus_id):
        raise ValueError(
            f"bus_id must match 'bus:<namespace>' (lowercase alphanumeric/underscore/dot), "
            f"got {bus_id!r}"
        )

    clean = _strip_comments(text)
    if "LIN_description_file" not in clean:
        raise ValueError(f"Missing 'LIN_description_file;' header in '{source_name}'.")

    ver_match = re.search(r'LIN_protocol_version\s*=\s*"([^"]+)"\s*;', clean)
    if ver_match is None:
        raise ValueError(f"Missing LIN_protocol_version declaration in '{source_name}'.")
    proto_ver = ver_match.group(1).strip()
    if proto_ver not in _SUPPORTED_LIN_VERSIONS:
        raise ValueError(
            f"Unsupported LIN_protocol_version '{proto_ver}' in '{source_name}'. "
            f"Supported versions: {', '.join(sorted(_SUPPORTED_LIN_VERSIONS))}."
        )

    speed_match = re.search(
        r"LIN_speed\s*=\s*([0-9]+(?:\.[0-9]+)?)\s*(kbps|bps)\s*;",
        clean,
        flags=re.IGNORECASE,
    )
    if speed_match is None:
        raise ValueError(f"Missing LIN_speed declaration in '{source_name}'.")
    raw_speed = float(speed_match.group(1))
    speed_unit = speed_match.group(2).lower()
    bitrate_bps = round(raw_speed * 1000.0) if speed_unit == "kbps" else round(raw_speed)
    if bitrate_bps <= 0 or bitrate_bps > 20_000:
        raise ValueError(
            f"LIN_speed {raw_speed} {speed_unit} ({bitrate_bps} bit/s) is outside valid "
            "LIN range (1..20000 bit/s)."
        )

    report = LdfImportReport(
        bus_id=bus_id,
        protocol_version=proto_ver,
        bitrate_bps=bitrate_bps,
        exchange=ExchangeReport(format="ldf", version=proto_ver, direction="import"),
    )
    bus_ns = _to_snake_ident(bus_id.removeprefix("bus:"))

    blocks = _extract_top_level_blocks(clean)
    block_map: dict[str, list[str]] = {}
    for header, body in blocks:
        key = header.split()[0] if header else ""
        if key not in _SUPPORTED_TOP_BLOCKS:
            reason = (
                "LDF section is not mapped to Arction Schema 1.3 entities."
                if key in _KNOWN_UNSUPPORTED_BLOCKS
                else f"Unrecognized LDF section '{header}' is not supported."
            )
            preview = " ".join(body.split())[:120]
            report.exchange.unsupported_fields.append(
                ExchangeIssue(
                    source_path=f"{source_name}:{header}",
                    field=header,
                    reason=reason,
                    value_preview=preview,
                )
            )
            report.warnings.append(
                f"Unsupported LDF section '{header}' recorded in exchange report."
            )
            continue
        block_map.setdefault(key, []).append(body)

    # 1. Nodes
    master_raw: str | None = None
    slave_raws: list[str] = []
    for nodes_body in block_map.get("Nodes", []):
        m_master = re.search(
            r"Master\s*:\s*([A-Za-z_][A-Za-z0-9_]*)\s*,\s*([^,]+)\s*,\s*([^;]+)\s*;",
            nodes_body,
        )
        if m_master:
            master_raw = m_master.group(1).strip()
        m_slaves = re.search(r"Slaves\s*:\s*([^;]+)\s*;", nodes_body)
        if m_slaves:
            for item in m_slaves.group(1).split(","):
                name = item.strip()
                if name:
                    slave_raws.append(name)

    if master_raw is None:
        raise ValueError(f"LDF '{source_name}' must declare a Master node inside Nodes {{ ... }}.")

    raw_node_names: list[str] = [master_raw]
    for sl in slave_raws:
        if sl not in raw_node_names:
            raw_node_names.append(sl)

    # 2. Signals
    # Format: <name>: <size_bits>, <init_val_or_array>, <publisher>, <sub1>, <sub2>;
    parsed_signals: dict[str, dict[str, Any]] = {}
    for sig_body in block_map.get("Signals", []):
        for stmt in sig_body.split(";"):
            stmt_s = stmt.strip()
            if not stmt_s or ":" not in stmt_s:
                continue
            s_name, rhs = stmt_s.split(":", 1)
            s_name = s_name.strip()
            # Split rhs respecting { ... } array initializers
            parts: list[str] = []
            cur: list[str] = []
            brace_d = 0
            for ch in rhs:
                if ch == "{":
                    brace_d += 1
                    cur.append(ch)
                elif ch == "}":
                    brace_d = max(0, brace_d - 1)
                    cur.append(ch)
                elif ch == "," and brace_d == 0:
                    parts.append("".join(cur).strip())
                    cur = []
                else:
                    cur.append(ch)
            if cur:
                parts.append("".join(cur).strip())
            if len(parts) < 3:
                continue
            bit_len = _parse_int(parts[0])
            init_raw_str = parts[1].strip()
            if init_raw_str.startswith("{") and init_raw_str.endswith("}"):
                init_raw = 0
                report.exchange.lossy_conversions.append(
                    ExchangeIssue(
                        source_path=f"{source_name}:Signals.{s_name}",
                        field="init_value",
                        reason="Byte-array LIN signal initializer converted to scalar 0.",
                        value_preview=init_raw_str,
                    )
                )
            else:
                init_raw = _parse_int(init_raw_str)
            publisher = parts[2].strip()
            subscribers = [p.strip() for p in parts[3:] if p.strip()]
            if publisher and publisher not in raw_node_names:
                raw_node_names.append(publisher)
            for sub in subscribers:
                if sub not in raw_node_names:
                    raw_node_names.append(sub)
            parsed_signals[s_name] = {
                "name": s_name,
                "bit_length": bit_len,
                "init_raw": init_raw,
                "publisher": publisher,
                "subscribers": subscribers,
            }

    # 3. Signal_encoding_types & Signal_representation
    encodings: dict[str, dict[str, Any]] = {}
    for enc_body in block_map.get("Signal_encoding_types", []):
        for enc_name, inner in _extract_named_subblocks(enc_body):
            enc_info: dict[str, Any] = {"values": {}}
            for stmt in inner.split(";"):
                st = stmt.strip()
                if not st:
                    continue
                if st.startswith("physical_value"):
                    m_phys = re.match(
                        r"physical_value\s*,\s*([-0-9a-fAxX]+)\s*,\s*([-0-9a-fAxX]+)\s*,"
                        r"\s*([-+0-9.eE]+)\s*,\s*([-+0-9.eE]+)(?:\s*,\s*\"([^\"]*)\")?",
                        st,
                    )
                    if m_phys:
                        raw_lo = _parse_int(m_phys.group(1))
                        raw_hi = _parse_int(m_phys.group(2))
                        scale = float(m_phys.group(3))
                        offset = float(m_phys.group(4))
                        unit = _sanitize_unit(m_phys.group(5) or "")
                        enc_info["scale"] = scale if scale != 0.0 else 1.0
                        enc_info["offset"] = offset
                        enc_info["unit"] = unit
                        phys_a = raw_lo * enc_info["scale"] + offset
                        phys_b = raw_hi * enc_info["scale"] + offset
                        enc_info["min"] = min(phys_a, phys_b)
                        enc_info["max"] = max(phys_a, phys_b)
                elif st.startswith("logical_value"):
                    m_log = re.match(
                        r"logical_value\s*,\s*([-0-9a-fAxX]+)(?:\s*,\s*\"([^\"]*)\")?",
                        st,
                    )
                    if m_log:
                        val_int = _parse_int(m_log.group(1))
                        label = (m_log.group(2) or f"VAL_{val_int}").strip()
                        enc_info["values"][val_int] = label
                elif st.startswith("bcd_value") or st.startswith("ascii_value"):
                    report.exchange.unsupported_fields.append(
                        ExchangeIssue(
                            source_path=f"{source_name}:Signal_encoding_types.{enc_name}",
                            field=st.split(",")[0].strip(),
                            reason="BCD/ASCII LIN encodings are not natively represented.",
                            value_preview=st[:80],
                        )
                    )
            encodings[enc_name.strip()] = enc_info

    sig_to_enc: dict[str, str] = {}
    for rep_body in block_map.get("Signal_representation", []):
        for stmt in rep_body.split(";"):
            st = stmt.strip()
            if not st or ":" not in st:
                continue
            enc_name, sig_list = st.split(":", 1)
            for s in sig_list.split(","):
                sn = s.strip()
                if sn:
                    sig_to_enc[sn] = enc_name.strip()

    # Record Node_attributes slave protocol parameters transparently
    for na_body in block_map.get("Node_attributes", []):
        for node_name, inner in _extract_named_subblocks(na_body):
            extra_keys: list[str] = []
            for key in ("configured_NAD", "initial_NAD", "product_id", "P2_min", "ST_min"):
                if re.search(rf"\b{key}\b", inner):
                    extra_keys.append(key)
            if extra_keys:
                report.exchange.lossy_conversions.append(
                    ExchangeIssue(
                        source_path=f"{source_name}:Node_attributes.{node_name}",
                        field=", ".join(extra_keys),
                        reason=(
                            "LIN slave transport/NAD attributes are preserved as notes "
                            "but not stored as Schema 1.3 ECU properties."
                        ),
                    )
                )

    # Build ECUs
    node_name_to_id: dict[str, str] = {}
    seen_ecu_ids: set[str] = set()
    ecus_yaml: list[dict[str, Any]] = []
    for raw_name in raw_node_names:
        slug = _to_snake_ident(raw_name)
        ecu_id = _alloc_unique_id(f"ecu:{slug}", seen_ecu_ids)
        node_name_to_id[raw_name] = ecu_id
        is_master = raw_name == master_raw
        ecus_yaml.append(
            {
                "id": ecu_id,
                "name": raw_name,
                "description": (
                    f"Imported LIN {'master' if is_master else 'slave'} from {source_name}"
                ),
                "ecu_type": "ZONAL" if is_master else "ACTUATOR",
                "asil_capability": "QM",
                "os_platform": "AUTOSAR_CP" if is_master else "BAREMETAL",
                "req_refs": [],
            }
        )

    # Build Signals YAML
    sig_name_to_id: dict[str, str] = {}
    seen_sig_ids: set[str] = set()
    signals_yaml: list[dict[str, Any]] = []
    for s_name in sorted(parsed_signals):
        ps = parsed_signals[s_name]
        slug = _to_snake_ident(s_name)
        sig_id = _alloc_unique_id(f"sig:{bus_ns}.{slug}", seen_sig_ids)
        sig_name_to_id[s_name] = sig_id

        raw_bl = int(ps["bit_length"])
        bit_length = max(1, min(64, raw_bl))
        if bit_length != raw_bl:
            report.exchange.lossy_conversions.append(
                ExchangeIssue(
                    source_path=f"{source_name}:Signals.{s_name}",
                    field="bit_length",
                    reason=f"Clamped signal bit length from {raw_bl} to {bit_length}.",
                )
            )

        enc = encodings.get(sig_to_enc.get(s_name, ""), {})
        scale = float(enc.get("scale", 1.0))
        offset = float(enc.get("offset", 0.0))
        unit = str(enc.get("unit", ""))
        values: dict[int, str] = dict(enc.get("values", {}))
        dtype = _infer_lin_datatype(bit_length, bool(values))
        init_phys = float(ps["init_raw"]) * scale + offset

        sig_entry: dict[str, Any] = {
            "id": sig_id,
            "name": s_name,
            "description": f"Imported from {source_name}",
            "datatype": dtype,
            "bit_length": bit_length,
            "scale": scale,
            "offset": offset,
            "unit": unit,
            "initial_value": init_phys,
            "asil": "QM",
            "req_refs": [],
            "e2e_profile": "NONE",
        }
        if "min" in enc and "max" in enc:
            sig_entry["min"] = float(enc["min"])
            sig_entry["max"] = float(enc["max"])
        if values:
            max_val = (1 << bit_length) - 1
            valid_vals = {k: v for k, v in sorted(values.items()) if 0 <= k <= max_val}
            if valid_vals:
                sig_entry["values"] = valid_vals
        signals_yaml.append(sig_entry)

    # 4. Frames
    frame_name_to_id: dict[str, str] = {}
    seen_frame_ids: set[str] = set()
    seen_binding_ids: set[str] = set()
    frames_yaml: list[dict[str, Any]] = []
    bindings_yaml: list[dict[str, Any]] = []

    for frm_body in block_map.get("Frames", []):
        for header, inner in _extract_named_subblocks(frm_body):
            m_frm = re.match(
                r"([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([0-9a-fAxX]+)\s*,\s*"
                r"([A-Za-z_][A-Za-z0-9_]*)\s*,\s*([0-9]+)",
                header,
            )
            if not m_frm:
                raise ValueError(f"Malformed LDF frame header '{header}' in '{source_name}'.")
            fname = m_frm.group(1)
            lin_id = _parse_int(m_frm.group(2))
            publisher = m_frm.group(3)
            dlc = _parse_int(m_frm.group(4))
            if not (0 <= lin_id <= 59):
                raise ValueError(
                    f"LDF frame '{fname}' has out-of-range LIN ID {lin_id} (expected 0..59)."
                )
            if not (1 <= dlc <= 8):
                raise ValueError(
                    f"LDF frame '{fname}' has out-of-range LIN DLC {dlc} (expected 1..8)."
                )

            frm_slug = _to_snake_ident(fname)
            frm_id = _alloc_unique_id(f"frm:{bus_ns}.{frm_slug}", seen_frame_ids)
            frame_name_to_id[fname] = frm_id

            mappings: list[dict[str, Any]] = []
            rx_ecus: set[str] = set()
            for stmt in inner.split(";"):
                st = stmt.strip()
                if not st or "," not in st:
                    continue
                sig_part, off_part = st.split(",", 1)
                sname = sig_part.strip()
                offset_bit = _parse_int(off_part)
                if sname not in sig_name_to_id:
                    report.warnings.append(
                        f"Frame '{fname}' references undeclared LDF signal '{sname}'; skipped."
                    )
                    continue
                mappings.append(
                    {
                        "signal_ref": sig_name_to_id[sname],
                        "start_bit": offset_bit,
                        "byte_order": "intel",
                    }
                )
                ps_opt = parsed_signals.get(sname)
                if ps_opt is not None:
                    for sub in ps_opt["subscribers"]:
                        if sub in node_name_to_id:
                            rx_ecus.add(node_name_to_id[sub])

            tx_ecu_id = node_name_to_id.get(publisher, node_name_to_id[master_raw])
            frames_yaml.append(
                {
                    "id": frm_id,
                    "name": fname,
                    "description": f"Imported from {source_name}",
                    "bus_type": "LIN",
                    "can_id": lin_id,
                    "is_extended": False,
                    "is_fd": False,
                    "dlc": dlc,
                    "send_type": "cyclic",
                    "cycle_time_ms": 50.0,
                    "asil": "QM",
                    "req_refs": [],
                    "signals": sorted(mappings, key=lambda m: (m["start_bit"], m["signal_ref"])),
                }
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

    # 5. Schedule_tables
    schedule_tables: list[dict[str, Any]] = []
    seen_tbl_ids: set[str] = set()
    frame_period_by_id: dict[str, float] = {}

    for st_body in block_map.get("Schedule_tables", []):
        for tname, inner in _extract_named_subblocks(st_body):
            t_slug = _to_snake_ident(tname)
            t_id = _alloc_unique_id(t_slug, seen_tbl_ids)
            slots: list[dict[str, Any]] = []
            total_delay = 0.0
            for stmt in inner.split(";"):
                st = stmt.strip()
                if not st:
                    continue
                m_slot = re.match(
                    r"(.+?)\s+delay\s+([0-9]+(?:\.[0-9]+)?)\s*ms$",
                    st,
                    flags=re.IGNORECASE,
                )
                if not m_slot:
                    report.exchange.unsupported_fields.append(
                        ExchangeIssue(
                            source_path=f"{source_name}:Schedule_tables.{tname}",
                            field="slot_entry",
                            reason="Unrecognized LIN schedule slot syntax.",
                            value_preview=st[:80],
                        )
                    )
                    continue
                target_expr = m_slot.group(1).strip()
                delay_ms = float(m_slot.group(2))
                total_delay += delay_ms
                target_token = target_expr.split()[0]
                if target_token in frame_name_to_id:
                    slots.append(
                        {
                            "frame_ref": frame_name_to_id[target_token],
                            "delay_ms": delay_ms,
                            "slot_type": "unconditional",
                        }
                    )
                elif target_token in _DIAGNOSTIC_SLOT_TARGETS:
                    slots.append(
                        {
                            "delay_ms": delay_ms,
                            "slot_type": "diagnostic",
                        }
                    )
                else:
                    report.exchange.unsupported_fields.append(
                        ExchangeIssue(
                            source_path=f"{source_name}:Schedule_tables.{tname}",
                            field=target_token,
                            reason=(
                                "Schedule slot references a frame/command not declared in Frames "
                                "(mapped as diagnostic slot)."
                            ),
                            value_preview=st[:80],
                        )
                    )
                    slots.append(
                        {
                            "delay_ms": delay_ms,
                            "slot_type": "diagnostic",
                        }
                    )
            if slots:
                schedule_tables.append(
                    {
                        "id": t_id,
                        "name": tname.strip(),
                        "operating_mode": "normal" if not schedule_tables else t_id,
                        "slots": slots,
                    }
                )
                if total_delay > 0:
                    for slot_item in slots:
                        fref = slot_item.get("frame_ref")
                        if isinstance(fref, str) and fref not in frame_period_by_id:
                            frame_period_by_id[fref] = total_delay

    # Update frame cycle_time_ms from active schedule table duration
    for frm in frames_yaml:
        period = frame_period_by_id.get(frm["id"])
        if period is not None and period > 0:
            frm["cycle_time_ms"] = round(period, 4)

    network_entry: dict[str, Any] = {
        "id": bus_id,
        "name": bus_ns.upper(),
        "description": f"Imported from {source_name} (LDF {proto_ver})",
        "bus_type": "LIN",
        "bitrate_bps": bitrate_bps,
        "lin_master_ref": node_name_to_id[master_raw],
        "nodes": sorted(node_name_to_id.values()),
    }
    if schedule_tables:
        network_entry["lin_schedule_tables"] = schedule_tables

    report.ecu_count = len(ecus_yaml)
    report.frame_count = len(frames_yaml)
    report.signal_count = len(signals_yaml)
    report.schedule_table_count = len(schedule_tables)
    report.exchange.mapped_entities = {
        "buses": 1,
        "ecus": report.ecu_count,
        "frames": report.frame_count,
        "signals": report.signal_count,
        "bindings": len(bindings_yaml),
        "schedule_tables": report.schedule_table_count,
    }
    report.exchange.warnings.extend(report.warnings)

    return ParsedLdfBundle(
        report=report,
        network=network_entry,
        ecus=ecus_yaml,
        signals=signals_yaml,
        frames=frames_yaml,
        bindings=bindings_yaml,
    )


def _dump_yaml(path: Path, data: dict[str, Any]) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    yaml = YAML()
    yaml.default_flow_style = False
    with path.open("w", encoding="utf-8") as fh:
        yaml.dump(data, fh)
    return path


def import_ldf(
    ldf_path: Path,
    bus_id: str,
    out_dir: Path,
) -> LdfImportReport:
    """Parse a LIN 2.1/2.2 `.ldf` file and scaffold modular Arction Schema 1.3 YAML files."""
    text = ldf_path.read_text(encoding="utf-8")
    parsed = parse_ldf_text(text, bus_id, source_name=ldf_path.name)
    report = parsed.report
    bus_ns = _to_snake_ident(bus_id.removeprefix("bus:"))

    manifest_path = out_dir / "arction.yaml"
    if not manifest_path.exists():
        report.written_files.append(
            _dump_yaml(
                manifest_path,
                {
                    "project_name": f"{bus_ns}-lin-imported",
                    "schema_version": DEFAULT_SCHEMA_VERSION,
                    "description": (
                        f"Scaffolded by `arction import ldf` from {ldf_path.name} "
                        f"(LDF {report.protocol_version})"
                    ),
                },
            )
        )

    report.written_files.append(
        _dump_yaml(
            out_dir / "topology" / "networks" / f"{bus_ns}.yaml",
            {"networks": [parsed.network]},
        )
    )
    report.written_files.append(
        _dump_yaml(
            out_dir / "topology" / "ecus" / f"{bus_ns}_ecus.yaml",
            {"ecus": parsed.ecus},
        )
    )
    report.written_files.append(
        _dump_yaml(
            out_dir / "interfaces" / "signals" / f"{bus_ns}_signals.yaml",
            {"signals": parsed.signals},
        )
    )
    report.written_files.append(
        _dump_yaml(
            out_dir / "interfaces" / "pdus_frames" / f"{bus_ns}_frames.yaml",
            {"frames": parsed.frames},
        )
    )
    report.written_files.append(
        _dump_yaml(
            out_dir / "deployment" / f"comm_binding_{bus_ns}.yaml",
            {"communication_bindings": parsed.bindings},
        )
    )
    report.exchange.written_files = [str(p) for p in report.written_files]
    return report
