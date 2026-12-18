"""Namespace-agnostic AUTOSAR 3.x/4.x ARXML importer scaffolding Arction YAML modules."""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import cantools
from lxml import etree
from ruamel.yaml import YAML

from arction.importers.exchange import ExchangeIssue, ExchangeReport
from arction.schema.interfaces import VALID_CAN_FD_DLCS
from arction.schema.project import DEFAULT_SCHEMA_VERSION

_XSD_TO_AUTOSAR_VERSION: dict[str, str] = {
    "AUTOSAR_00049.xsd": "r20-11",
    "AUTOSAR_00050.xsd": "r21-11",
    "AUTOSAR_00051.xsd": "r22-11",
    "AUTOSAR_00052.xsd": "r23-11",
    "AUTOSAR_00053.xsd": "r24-11",
    "AUTOSAR_00054.xsd": "r25-11",
    "AUTOSAR_00055.xsd": "r26-11",
}
_UNSUPPORTED_ARXML_TAGS: dict[str, str] = {
    "FLEXRAY-CLUSTER": "FlexRay clusters are not supported in Arction Schema 1.3.",
    "J1939-CLUSTER": "J1939 clusters are not natively modeled in Arction Schema 1.3.",
    "SECOC-CRYPTO-SERVICE-MAPPING": "SecOC crypto service mappings are not imported.",
    "SECURED-I-PDU": "SecOC Secured-I-PDU authentication metadata is not imported.",
    "CONTAINED-I-PDU-PROPS": "Dynamic AUTOSAR container PDU properties are not imported.",
    "MULTIPLEXED-I-PDU": "AUTOSAR Multiplexed-I-PDU selectors are not automatically imported.",
    "TIMING-EXTENSION": "AUTOSAR TIMEX timing extensions are not imported.",
    "DIAGNOSTIC-CONTRIBUTION-SET": "Diagnostic contribution sets (DCM/DEM) are not imported.",
    "E2E-PROFILE-CONFIGURATION-SET": "Vendor E2E profile configuration sets are not imported.",
}

_NON_SNAKE_RE = re.compile(r"[^a-z0-9_]+")
_CAMEL_RE_1 = re.compile(r"(.)([A-Z][a-z]+)")
_CAMEL_RE_2 = re.compile(r"([a-z0-9])([A-Z])")
_NS_BODY_RE = r"[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*"
_ID_VALIDATORS: dict[str, re.Pattern[str]] = {
    "bus": re.compile(rf"^bus:{_NS_BODY_RE}$"),
    "ecu": re.compile(rf"^ecu:{_NS_BODY_RE}$"),
    "sig": re.compile(rf"^sig:{_NS_BODY_RE}$"),
    "frm": re.compile(rf"^frm:{_NS_BODY_RE}$"),
    "svc": re.compile(rf"^svc:{_NS_BODY_RE}$"),
    "comp": re.compile(rf"^comp:{_NS_BODY_RE}$"),
    "bind": re.compile(rf"^bind:{_NS_BODY_RE}$"),
    "alloc": re.compile(rf"^alloc:{_NS_BODY_RE}$"),
}
_VALID_ASILS = frozenset({"QM", "ASIL_A", "ASIL_B", "ASIL_C", "ASIL_D"})
_VALID_ECU_TYPES = frozenset(
    {"CENTRAL_COMPUTE", "ZONAL", "DOMAIN", "SMART_SENSOR", "ACTUATOR"}
)
_VALID_OS_PLATFORMS = frozenset(
    {"AUTOSAR_CP", "AUTOSAR_AP", "LINUX", "QNX", "BAREMETAL"}
)
_VALID_E2E_PROFILES = frozenset(
    {"NONE", "PROFILE_01", "PROFILE_04", "PROFILE_05", "PROFILE_11"}
)
_SORTED_FD_DLCS = sorted(VALID_CAN_FD_DLCS)


def _to_snake_ident(raw: str) -> str:
    s1 = _CAMEL_RE_1.sub(r"\1_\2", raw)
    s2 = _CAMEL_RE_2.sub(r"\1_\2", s1).lower()
    cleaned = _NON_SNAKE_RE.sub("_", s2).strip("_")
    if not cleaned:
        return "item"
    if not cleaned[0].isalpha():
        return f"n_{cleaned}"
    return cleaned


def _local_name(elem: etree._Element) -> str:
    tag = elem.tag
    if not isinstance(tag, str):
        return ""
    if tag.startswith("{"):
        return tag.split("}", 1)[1]
    return tag


def _child(elem: etree._Element, name: str) -> etree._Element | None:
    for ch in elem:
        if _local_name(ch) == name:
            return ch
    return None


def _children(elem: etree._Element, name: str) -> list[etree._Element]:
    return [ch for ch in elem if _local_name(ch) == name]


def _child_text(elem: etree._Element, *path: str) -> str | None:
    cur: etree._Element | None = elem
    for part in path:
        if cur is None:
            return None
        cur = _child(cur, part)
    if cur is None or cur.text is None:
        return None
    stripped = cur.text.strip()
    return stripped if stripped else None


def _find_all(root: etree._Element, tag_name: str) -> list[etree._Element]:
    return [el for el in root.iter() if _local_name(el) == tag_name]


def _sanitize_unit(raw: str | None) -> str:
    """Sanitize a legacy ARXML unit string so it conforms to Signal._UNIT_RE (<= 32 chars)."""
    if not raw:
        return ""
    cleaned = re.sub(r"[^A-Za-z0-9%°µΩ/_.\-^*()²³ ]+", "", raw.strip())
    cleaned = re.sub(r" +", " ", cleaned).strip()
    return cleaned[:32].strip()


def _parse_num(text: str | None) -> float | None:
    if text is None:
        return None
    s = text.strip()
    if not s:
        return None
    low = s.lower()
    if low == "true":
        return 1.0
    if low == "false":
        return 0.0
    try:
        if low.startswith("0x"):
            return float(int(low, 16))
        if low.startswith("0b"):
            return float(int(low, 2))
        if low.startswith("0o"):
            return float(int(low, 8))
        return float(s)
    except ValueError:
        return None


def _read_desc(elem: etree._Element) -> str:
    desc = _child(elem, "DESC")
    if desc is None:
        return ""
    parts: list[str] = []
    for l2 in _children(desc, "L-2"):
        if l2.text and l2.text.strip():
            parts.append(" ".join(line.strip() for line in l2.text.splitlines() if line.strip()))
    return " ".join(parts)


def _read_sdgs(elem: etree._Element) -> dict[str, dict[str, str]]:
    result: dict[str, dict[str, str]] = {}
    ad = _child(elem, "ADMIN-DATA")
    if ad is None:
        return result
    sdgs = _child(ad, "SDGS")
    if sdgs is None:
        return result
    for sdg in _children(sdgs, "SDG"):
        gid = sdg.attrib.get("GID", "")
        if not gid:
            continue
        entries: dict[str, str] = {}
        for sd in _children(sdg, "SD"):
            k = sd.attrib.get("GID", "")
            if k and sd.text is not None:
                entries[k] = sd.text.strip()
        result[gid] = entries
    return result


def _read_sdg_list(elem: etree._Element, target_gid: str) -> list[dict[str, str]]:
    items: list[dict[str, str]] = []
    ad = _child(elem, "ADMIN-DATA")
    if ad is None:
        return items
    sdgs = _child(ad, "SDGS")
    if sdgs is None:
        return items
    for sdg in _children(sdgs, "SDG"):
        if sdg.attrib.get("GID") != target_gid:
            continue
        entries: dict[str, str] = {}
        for sd in _children(sdg, "SD"):
            k = sd.attrib.get("GID", "")
            if k and sd.text is not None:
                entries[k] = sd.text.strip()
        items.append(entries)
    return items


def _build_path_index(
    root: etree._Element,
) -> tuple[dict[str, etree._Element], dict[etree._Element, str]]:
    path_to_elem: dict[str, etree._Element] = {}
    elem_to_path: dict[etree._Element, str] = {}

    def walk(node: etree._Element, cur_path: str) -> None:
        sn = _child_text(node, "SHORT-NAME")
        next_path = cur_path
        if sn is not None:
            next_path = f"{cur_path}/{sn}" if cur_path else f"/{sn}"
            path_to_elem[next_path] = node
            elem_to_path[node] = next_path
        for ch in node:
            if isinstance(ch.tag, str):
                walk(ch, next_path)

    walk(root, "")
    return path_to_elem, elem_to_path


def _resolve_ref_elem(
    ref_elem: etree._Element | None,
    path_to_elem: dict[str, etree._Element],
) -> etree._Element | None:
    if ref_elem is None or ref_elem.text is None:
        return None
    raw_ref = ref_elem.text.strip()
    if not raw_ref:
        return None
    if raw_ref in path_to_elem:
        return path_to_elem[raw_ref]
    if not raw_ref.startswith("/"):
        suffix = f"/{raw_ref}"
        for path, elem in path_to_elem.items():
            if path.endswith(suffix):
                return elem
    return None


def _resolve_child_ref(
    parent: etree._Element,
    ref_tag: str,
    path_to_elem: dict[str, etree._Element],
) -> etree._Element | None:
    return _resolve_ref_elem(_child(parent, ref_tag), path_to_elem)


def _infer_datatype(
    bit_length: int,
    *,
    is_signed: bool,
    is_float: bool,
    has_choices: bool,
    hint: str | None = None,
) -> str:
    if hint in {
        "uint8",
        "uint16",
        "uint32",
        "uint64",
        "int8",
        "int16",
        "int32",
        "int64",
        "float32",
        "float64",
        "bool",
        "enum",
    }:
        if hint == "bool" and bit_length != 1:
            return "uint8"
        if hint == "float32" and bit_length != 32:
            return "uint32" if bit_length <= 32 else "uint64"
        if hint == "float64" and bit_length != 64:
            return "uint64"
        return hint
    if is_float:
        if bit_length == 64:
            return "float64"
        if bit_length == 32:
            return "float32"
        return "uint32" if bit_length <= 32 else "uint64"
    if has_choices:
        return "enum"
    if bit_length == 1 and not is_signed:
        return "bool"
    prefix = "int" if is_signed else "uint"
    if bit_length <= 8:
        return f"{prefix}8"
    if bit_length <= 16:
        return f"{prefix}16"
    if bit_length <= 32:
        return f"{prefix}32"
    return f"{prefix}64"


def _snap_fd_dlc(dlc: int) -> tuple[int, bool]:
    if dlc in VALID_CAN_FD_DLCS:
        return dlc, False
    for valid in _SORTED_FD_DLCS:
        if valid >= dlc:
            return valid, True
    return 64, True


def _dump_yaml(path: Path, data: dict[str, Any]) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    yaml = YAML()
    yaml.default_flow_style = False
    with path.open("w", encoding="utf-8") as fh:
        yaml.dump(data, fh)
    return path


@dataclass
class ArxmlImportReport:
    """Summary of entities scaffolded from ARXML and migration review warnings."""

    bus_count: int = 0
    ecu_count: int = 0
    frame_count: int = 0
    signal_count: int = 0
    service_count: int = 0
    component_count: int = 0
    autosar_version: str = "r22-11"
    written_files: list[Path] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    exchange: ExchangeReport = field(
        default_factory=lambda: ExchangeReport(
            format="arxml", version="r22-11", direction="import"
        )
    )


def _detect_autosar_version(root: etree._Element) -> str:
    for key, val in root.attrib.items():
        if isinstance(key, str) and key.endswith("schemaLocation") and isinstance(val, str):
            for xsd_name, ver in _XSD_TO_AUTOSAR_VERSION.items():
                if xsd_name in val:
                    return ver
    return "r22-11"


def _scan_unsupported_arxml_elements(
    root: etree._Element,
    elem_to_path: dict[etree._Element, str],
    source_name: str,
) -> list[ExchangeIssue]:
    issues: list[ExchangeIssue] = []
    for elem in root.iter():
        tag = _local_name(elem)
        reason = _UNSUPPORTED_ARXML_TAGS.get(tag)
        if reason is None:
            continue
        ar_path = elem_to_path.get(elem) or _child_text(elem, "SHORT-NAME") or tag
        issues.append(
            ExchangeIssue(
                source_path=f"{source_name}:{ar_path}",
                field=tag,
                reason=reason,
            )
        )
    return issues


def import_arxml(arxml_path: Path, out_dir: Path) -> ArxmlImportReport:
    """Parse an AUTOSAR 3.x/4.x ARXML file and scaffold modular Arction YAML modules."""
    parser = etree.XMLParser(resolve_entities=False, no_network=True, remove_comments=True)
    tree = etree.parse(str(arxml_path), parser)
    root = tree.getroot()
    path_to_elem, elem_to_path = _build_path_index(root)

    detected_version = _detect_autosar_version(root)
    report = ArxmlImportReport(
        autosar_version=detected_version,
        exchange=ExchangeReport(
            format="arxml", version=detected_version, direction="import"
        ),
    )
    report.exchange.unsupported_fields.extend(
        _scan_unsupported_arxml_elements(root, elem_to_path, arxml_path.name)
    )
    used_ids: set[str] = set()

    def alloc_id(
        prefix: str,
        candidate: str | None,
        fallback_raw: str,
        label: str,
        *,
        namespace: str | None = None,
        warn: bool = True,
    ) -> str:
        pat = _ID_VALIDATORS[prefix]
        if candidate and pat.match(candidate) and candidate not in used_ids:
            used_ids.add(candidate)
            return candidate
        slug = _to_snake_ident(fallback_raw)
        ns_prefix = f"{namespace}." if namespace else ""
        base = f"{prefix}:{ns_prefix}{slug}"
        if warn and slug != fallback_raw.lower():
            report.warnings.append(
                f"Normalized non-conforming {label} '{fallback_raw}' -> '{base}'"
            )
        if base not in used_ids:
            used_ids.add(base)
            return base
        idx = 2
        while f"{base}_{idx}" in used_ids:
            idx += 1
        final_id = f"{base}_{idx}"
        used_ids.add(final_id)
        return final_id

    # ------------------------------------------------------------------
    # 1. Project metadata from SYSTEM
    # ------------------------------------------------------------------
    systems = _find_all(root, "SYSTEM")
    sys_el = systems[0] if systems else None
    project_name = arxml_path.stem
    project_desc = f"Scaffolded by `arction import arxml` from {arxml_path.name}"
    if sys_el is not None:
        sys_sdgs = _read_sdgs(sys_el)
        proj_sdg = sys_sdgs.get("Arction:Project", {})
        project_name = (
            proj_sdg.get("project_name")
            or _child_text(sys_el, "SHORT-NAME")
            or project_name
        )
        desc = _read_desc(sys_el)
        if desc:
            project_desc = desc

    # ------------------------------------------------------------------
    # 2. ECUs (ECU-INSTANCE)
    # ------------------------------------------------------------------
    ecus_by_id: dict[str, dict[str, Any]] = {}
    ethernet_links_by_id: dict[str, dict[str, Any]] = {}
    ecu_path_to_id: dict[str, str] = {}
    ecu_sn_to_id: dict[str, str] = {}
    defaulted_asil_ecus = 0

    # Also track TX/RX PDU paths & FRAME-PORT paths per ECU
    pdu_path_tx_ecus: dict[str, set[str]] = {}
    pdu_path_rx_ecus: dict[str, set[str]] = {}
    port_path_to_ecu_dir: dict[str, tuple[str, str]] = {}

    for ecu_el in _find_all(root, "ECU-INSTANCE"):
        ecu_name = _child_text(ecu_el, "SHORT-NAME") or "ECU"
        ecu_path = elem_to_path.get(ecu_el, "")
        sdgs = _read_sdgs(ecu_el)
        ecu_sdg = sdgs.get("Arction:ECU", {})

        ecu_id = alloc_id("ecu", ecu_sdg.get("arction_id"), ecu_name, "ECU name")
        if ecu_path:
            ecu_path_to_id[ecu_path] = ecu_id
        ecu_sn_to_id[ecu_name] = ecu_id

        ecu_type = ecu_sdg.get("ecu_type", "DOMAIN")
        if ecu_type not in _VALID_ECU_TYPES:
            ecu_type = "DOMAIN"

        asil_cap = ecu_sdg.get("asil_capability", "")
        if asil_cap not in _VALID_ASILS:
            asil_cap = "QM"
            defaulted_asil_ecus += 1

        os_platform = ecu_sdg.get("os_platform", "AUTOSAR_CP")
        if os_platform not in _VALID_OS_PLATFORMS:
            os_platform = "AUTOSAR_CP"

        wake_capable = ecu_sdg.get("wake_capable", "false").lower() == "true"
        ip_addr = ecu_sdg.get("ip_address")

        ecu_entry: dict[str, Any] = {
            "id": ecu_id,
            "name": ecu_name,
            "description": _read_desc(ecu_el) or f"Imported from {arxml_path.name}",
            "ecu_type": ecu_type,
            "asil_capability": asil_cap,
            "os_platform": os_platform,
            "wake_capable": wake_capable,
            "req_refs": [],
        }
        if ip_addr:
            ecu_entry["ip_address"] = ip_addr
        eth_ports_out: list[dict[str, Any]] = []
        for ep_sdg in _read_sdg_list(ecu_el, "Arction:EthernetPort"):
            raw_port = ep_sdg.get("port")
            if raw_port:
                try:
                    parsed_port = json.loads(raw_port)
                    if isinstance(parsed_port, dict):
                        eth_ports_out.append(parsed_port)
                except json.JSONDecodeError:
                    report.warnings.append(f"Ignored invalid Arction:EthernetPort SDG on {ecu_id}.")
        if eth_ports_out:
            ecu_entry["ethernet_ports"] = eth_ports_out
        eth_switches_out: list[dict[str, Any]] = []
        for sw_sdg in _read_sdg_list(ecu_el, "Arction:EthernetSwitch"):
            raw_sw = sw_sdg.get("switch")
            if raw_sw:
                try:
                    parsed_sw = json.loads(raw_sw)
                    if isinstance(parsed_sw, dict):
                        eth_switches_out.append(parsed_sw)
                except json.JSONDecodeError:
                    report.warnings.append(
                        f"Ignored invalid Arction:EthernetSwitch SDG on {ecu_id}."
                    )
        if eth_switches_out:
            ecu_entry["ethernet_switches"] = eth_switches_out
        for lk_sdg in _read_sdg_list(ecu_el, "Arction:EthernetLink"):
            raw_lk = lk_sdg.get("link")
            if raw_lk:
                try:
                    parsed_lk = json.loads(raw_lk)
                    if isinstance(parsed_lk, dict) and isinstance(parsed_lk.get("id"), str):
                        parsed_lk.pop("harness_ref", None)
                        ethernet_links_by_id[parsed_lk["id"]] = parsed_lk
                except json.JSONDecodeError:
                    report.warnings.append(f"Ignored invalid Arction:EthernetLink SDG on {ecu_id}.")
        ecus_by_id[ecu_id] = ecu_entry

        # Check ASSOCIATED-COM-I-PDU-GROUP-REFS
        assoc_refs = _child(ecu_el, "ASSOCIATED-COM-I-PDU-GROUP-REFS")
        if assoc_refs is not None:
            for gref in _children(assoc_refs, "ASSOCIATED-COM-I-PDU-GROUP-REF"):
                grp_el = _resolve_ref_elem(gref, path_to_elem)
                if grp_el is None:
                    continue
                comm_dir = _child_text(grp_el, "COMMUNICATION-DIRECTION")
                ipdus = _child(grp_el, "I-SIGNAL-I-PDUS")
                if ipdus is None:
                    continue
                for cond in _children(ipdus, "I-SIGNAL-I-PDU-REF-CONDITIONAL"):
                    pdu_el = _resolve_child_ref(cond, "I-SIGNAL-I-PDU-REF", path_to_elem)
                    if pdu_el is None:
                        continue
                    ppath = elem_to_path.get(pdu_el, "")
                    if not ppath:
                        continue
                    if comm_dir == "OUT":
                        pdu_path_tx_ecus.setdefault(ppath, set()).add(ecu_id)
                    elif comm_dir == "IN":
                        pdu_path_rx_ecus.setdefault(ppath, set()).add(ecu_id)

        # Check CONNECTORS -> ECU-COMM-PORT-INSTANCES
        conns_el = _child(ecu_el, "CONNECTORS")
        if conns_el is not None:
            for conn in conns_el:
                ports_el = _child(conn, "ECU-COMM-PORT-INSTANCES")
                if ports_el is not None:
                    for port in ports_el:
                        ppath = elem_to_path.get(port, "")
                        pdir = _child_text(port, "COMMUNICATION-DIRECTION")
                        if ppath and pdir in {"IN", "OUT"}:
                            port_path_to_ecu_dir[ppath] = (ecu_id, pdir)

    # ------------------------------------------------------------------
    # 3. Clusters (CAN / CAN-FD / LIN / Ethernet)
    # ------------------------------------------------------------------
    buses_by_id: dict[str, dict[str, Any]] = {}
    bus_nodes: dict[str, set[str]] = {}
    can_ft_records: list[tuple[str, etree._Element]] = []
    eth_service_bindings: list[tuple[str, dict[str, str]]] = []
    connector_path_to_ecu: dict[str, str] = {}

    for ecu_el in _find_all(root, "ECU-INSTANCE"):
        eid = ecu_path_to_id.get(elem_to_path.get(ecu_el, ""))
        if not eid:
            continue
        conns_el = _child(ecu_el, "CONNECTORS")
        if conns_el is not None:
            for conn in conns_el:
                cpath = elem_to_path.get(conn, "")
                if cpath:
                    connector_path_to_ecu[cpath] = eid

    for cluster_tag, default_bus_type in (
        ("CAN-CLUSTER", "CAN"),
        ("LIN-CLUSTER", "LIN"),
    ):
        for cl_el in _find_all(root, cluster_tag):
            bus_name = _child_text(cl_el, "SHORT-NAME") or "Bus"
            sdgs = _read_sdgs(cl_el)
            bus_sdg = sdgs.get("Arction:Bus", {})
            bus_id = alloc_id("bus", bus_sdg.get("arction_id"), bus_name, "bus name")

            bitrate_kbps = 500
            data_bitrate_kbps: int | None = None
            bus_type = bus_sdg.get("bus_type", default_bus_type)
            if bus_type not in {"CAN", "CAN_FD", "LIN"}:
                bus_type = default_bus_type

            # Extract variants / channels
            is_lin = cluster_tag == "LIN-CLUSTER"
            vars_tag = "LIN-CLUSTER-VARIANTS" if is_lin else "CAN-CLUSTER-VARIANTS"
            cond_tag = "LIN-CLUSTER-CONDITIONAL" if is_lin else "CAN-CLUSTER-CONDITIONAL"
            pch_tag = "LIN-PHYSICAL-CHANNEL" if is_lin else "CAN-PHYSICAL-CHANNEL"
            ft_tag = "LIN-FRAME-TRIGGERING" if is_lin else "CAN-FRAME-TRIGGERING"

            conds: list[etree._Element] = []
            vars_el = _child(cl_el, vars_tag)
            if vars_el is not None:
                conds = _children(vars_el, cond_tag)
            if not conds:
                # AUTOSAR 3 fallback directly on cluster
                conds = [cl_el]

            members: set[str] = set()
            has_fd_frame = False
            for cond in conds:
                baud = _parse_num(_child_text(cond, "BAUDRATE") or _child_text(cond, "SPEED"))
                if baud is not None and baud > 0:
                    bitrate_kbps = max(1, round(baud / 1000.0))
                fd_baud = _parse_num(_child_text(cond, "CAN-FD-BAUDRATE"))
                if fd_baud is not None and fd_baud > 0:
                    data_bitrate_kbps = max(1, round(fd_baud / 1000.0))
                    if bus_type == "CAN":
                        bus_type = "CAN_FD"

                pchs = _child(cond, "PHYSICAL-CHANNELS")
                if pchs is None:
                    continue
                pchs_list = _children(pchs, pch_tag) or _children(pchs, "PHYSICAL-CHANNEL")
                for pch in pchs_list:
                    cc_el = _child(pch, "COMM-CONNECTORS")
                    if cc_el is not None:
                        for cc_cond in _children(cc_el, "COMMUNICATION-CONNECTOR-REF-CONDITIONAL"):
                            cref = _child_text(cc_cond, "COMMUNICATION-CONNECTOR-REF")
                            if cref and cref in connector_path_to_ecu:
                                members.add(connector_path_to_ecu[cref])

                    fts_el = _child(pch, "FRAME-TRIGGERINGS")
                    if fts_el is None:
                        fts_el = _child(pch, "FRAME-TRIGGERINGSS")
                    if fts_el is not None:
                        for ft in _children(fts_el, ft_tag):
                            can_ft_records.append((bus_id, ft))
                            rx_b = _child_text(ft, "CAN-FRAME-RX-BEHAVIOR")
                            tx_b = _child_text(ft, "CAN-FRAME-TX-BEHAVIOR")
                            if rx_b == "CAN-FD" or tx_b == "CAN-FD":
                                has_fd_frame = True

            if has_fd_frame and bus_type == "CAN":
                bus_type = "CAN_FD"

            bus_asil = bus_sdg.get("asil", "QM")
            if bus_asil not in _VALID_ASILS:
                bus_asil = "QM"

            bus_entry: dict[str, Any] = {
                "id": bus_id,
                "name": bus_name,
                "description": _read_desc(cl_el) or f"Imported from {arxml_path.name}",
                "bus_type": bus_type,
                "bitrate_kbps": bitrate_kbps,
                "wake_capable": bus_sdg.get("wake_capable", "false").lower() == "true",
                "asil": bus_asil,
                "req_refs": [],
                "nodes": [],
            }
            if data_bitrate_kbps is not None:
                bus_entry["data_bitrate_kbps"] = data_bitrate_kbps
            elif bus_type == "CAN_FD" and bus_sdg.get("data_bitrate_kbps"):
                db_val = _parse_num(bus_sdg.get("data_bitrate_kbps"))
                if db_val and db_val > 0:
                    bus_entry["data_bitrate_kbps"] = int(db_val)
            buses_by_id[bus_id] = bus_entry
            bus_nodes[bus_id] = members

    for cl_el in _find_all(root, "ETHERNET-CLUSTER"):
        bus_name = _child_text(cl_el, "SHORT-NAME") or "Ethernet"
        sdgs = _read_sdgs(cl_el)
        bus_sdg = sdgs.get("Arction:Bus", {})
        bus_id = alloc_id("bus", bus_sdg.get("arction_id"), bus_name, "bus name")

        bitrate_kbps = 1000000
        if bus_sdg.get("bitrate_kbps"):
            bk = _parse_num(bus_sdg.get("bitrate_kbps"))
            if bk and bk > 0:
                bitrate_kbps = int(bk)

        vlan_id: int | None = None
        if bus_sdg.get("vlan_id"):
            vk = _parse_num(bus_sdg.get("vlan_id"))
            if vk and 1 <= int(vk) <= 4094:
                vlan_id = int(vk)

        members = set()
        for sb_sdg in _read_sdg_list(cl_el, "Arction:ServiceBinding"):
            eth_service_bindings.append((bus_id, sb_sdg))

        vars_el = _child(cl_el, "ETHERNET-CLUSTER-VARIANTS")
        conds = (
            _children(vars_el, "ETHERNET-CLUSTER-CONDITIONAL")
            if vars_el is not None
            else [cl_el]
        )
        for cond in conds:
            pchs = _child(cond, "PHYSICAL-CHANNELS")
            if pchs is None:
                continue
            for pch in _children(pchs, "ETHERNET-PHYSICAL-CHANNEL"):
                cc_el = _child(pch, "COMM-CONNECTORS")
                if cc_el is not None:
                    for cc_cond in _children(cc_el, "COMMUNICATION-CONNECTOR-REF-CONDITIONAL"):
                        cref = _child_text(cc_cond, "COMMUNICATION-CONNECTOR-REF")
                        if cref and cref in connector_path_to_ecu:
                            members.add(connector_path_to_ecu[cref])
                if vlan_id is None:
                    vlan_el = _child(pch, "VLAN")
                    if vlan_el is not None:
                        vid = _parse_num(_child_text(vlan_el, "VLAN-IDENTIFIER"))
                        if vid is not None and 1 <= int(vid) <= 4094:
                            vlan_id = int(vid)

                # Map NETWORK-ENDPOINT IP back to ECUs if ECU lacks ip_address
                nes_el = _child(pch, "NETWORK-ENDPOINTS")
                if nes_el is not None:
                    for ne in _children(nes_el, "NETWORK-ENDPOINT"):
                        ne_sn = _child_text(ne, "SHORT-NAME") or ""
                        ip = _child_text(
                            ne, "NETWORK-ENDPOINT-ADDRESSES", "IPV-4-CONFIGURATION", "IPV-4-ADDRESS"
                        ) or _child_text(
                            ne, "NETWORK-ENDPOINT-ADDRESSES", "IPV-6-CONFIGURATION", "IPV-6-ADDRESS"
                        )
                        if ip and ne_sn.startswith("EP_"):
                            ecu_sn_guess = ne_sn.removeprefix("EP_")
                            if ecu_sn_guess in ecu_sn_to_id:
                                ecus_by_id[ecu_sn_to_id[ecu_sn_guess]].setdefault("ip_address", ip)

        bus_asil = bus_sdg.get("asil", "QM")
        if bus_asil not in _VALID_ASILS:
            bus_asil = "QM"
        eth_entry: dict[str, Any] = {
            "id": bus_id,
            "name": bus_name,
            "description": _read_desc(cl_el) or f"Imported from {arxml_path.name}",
            "bus_type": "AUTOMOTIVE_ETHERNET",
            "bitrate_kbps": bitrate_kbps,
            "wake_capable": bus_sdg.get("wake_capable", "false").lower() == "true",
            "asil": bus_asil,
            "req_refs": [],
            "nodes": [],
        }
        if vlan_id is not None:
            eth_entry["vlan_id"] = vlan_id
        buses_by_id[bus_id] = eth_entry
        bus_nodes[bus_id] = members

    # ------------------------------------------------------------------
    # 4. Signals, Frames, PDUs & FrameBindings (XML + cantools fallback)
    # ------------------------------------------------------------------
    signals_by_id: dict[str, dict[str, Any]] = {}
    isignal_path_to_sig_id: dict[str, str] = {}
    sig_name_to_id: dict[str, str] = {}
    frames_list: list[dict[str, Any]] = []
    bindings_list: list[dict[str, Any]] = []
    seen_bus_can_ids: set[tuple[str, int]] = set()
    defaulted_asil_sigs = 0
    defaulted_asil_frames = 0

    def extract_signal_from_xml(
        isig_el: etree._Element,
        bus_ns: str,
    ) -> str | None:
        nonlocal defaulted_asil_sigs
        isig_path = elem_to_path.get(isig_el, "")
        if isig_path and isig_path in isignal_path_to_sig_id:
            return isignal_path_to_sig_id[isig_path]

        sig_name = _child_text(isig_el, "SHORT-NAME") or "Signal"
        sig_sdgs = _read_sdgs(isig_el)
        sig_sdg = sig_sdgs.get("Arction:Signal", {})

        sig_id = alloc_id(
            "sig",
            sig_sdg.get("arction_id"),
            sig_name,
            "signal name",
            namespace=bus_ns,
        )
        if isig_path:
            isignal_path_to_sig_id[isig_path] = sig_id
        sig_name_to_id.setdefault(sig_name, sig_id)

        length_val = _parse_num(_child_text(isig_el, "LENGTH"))
        syssig_el = _resolve_child_ref(isig_el, "SYSTEM-SIGNAL-REF", path_to_elem)
        if length_val is None and syssig_el is not None:
            length_val = _parse_num(_child_text(syssig_el, "LENGTH"))
        bit_length = max(1, min(64, int(length_val or 8)))

        is_signed = False
        is_float = False
        nrp_cond = None
        nrp = _child(isig_el, "NETWORK-REPRESENTATION-PROPS")
        if nrp is not None:
            nrp_vars = _child(nrp, "SW-DATA-DEF-PROPS-VARIANTS")
            if nrp_vars is not None:
                nrp_cond = _child(nrp_vars, "SW-DATA-DEF-PROPS-CONDITIONAL")
        if nrp_cond is not None:
            bt_el = _resolve_child_ref(nrp_cond, "BASE-TYPE-REF", path_to_elem)
            if bt_el is not None:
                enc = _child_text(bt_el, "BASE-TYPE-ENCODING")
                if enc in {"2C", "1C", "SM"}:
                    is_signed = True
                elif enc == "IEEE754":
                    is_float = True

        # COMPU-METHOD, UNIT, DATA-CONSTR
        cm_el: etree._Element | None = None
        unit_text = ""
        dc_min: float | None = None
        dc_max: float | None = None

        if syssig_el is not None:
            pp = _child(syssig_el, "PHYSICAL-PROPS")
            pp_vars = _child(pp, "SW-DATA-DEF-PROPS-VARIANTS") if pp is not None else None
            pp_cond = (
                _child(pp_vars, "SW-DATA-DEF-PROPS-CONDITIONAL")
                if pp_vars is not None
                else None
            )
            if pp_cond is not None:
                cm_el = _resolve_child_ref(pp_cond, "COMPU-METHOD-REF", path_to_elem)
                u_el = _resolve_child_ref(pp_cond, "UNIT-REF", path_to_elem)
                if u_el is not None:
                    dn = _child_text(u_el, "DISPLAY-NAME")
                    if dn and dn != "NoUnit":
                        unit_text = dn
                dc_el = _resolve_child_ref(pp_cond, "DATA-CONSTR-REF", path_to_elem)
                if dc_el is not None:
                    rules = _child(dc_el, "DATA-CONSTR-RULES")
                    rule = _child(rules, "DATA-CONSTR-RULE") if rules is not None else None
                    pc = _child(rule, "PHYS-CONSTRS") if rule is not None else None
                    if pc is not None:
                        dc_min = _parse_num(_child_text(pc, "LOWER-LIMIT"))
                        dc_max = _parse_num(_child_text(pc, "UPPER-LIMIT"))

        if cm_el is None and nrp_cond is not None:
            cm_el = _resolve_child_ref(nrp_cond, "COMPU-METHOD-REF", path_to_elem)

        scale = 1.0
        offset = 0.0
        cm_min: float | None = None
        cm_max: float | None = None
        choices: dict[int, str] = {}

        if cm_el is not None:
            if not unit_text:
                u_el = _resolve_child_ref(cm_el, "UNIT-REF", path_to_elem)
                if u_el is not None:
                    dn = _child_text(u_el, "DISPLAY-NAME")
                    if dn and dn != "NoUnit":
                        unit_text = dn
            c2p = _child(cm_el, "COMPU-INTERNAL-TO-PHYS")
            scales = _child(c2p, "COMPU-SCALES") if c2p is not None else None
            if scales is not None:
                for cs in _children(scales, "COMPU-SCALE"):
                    cc = _child(cs, "COMPU-CONST")
                    vt = _child_text(cc, "VT") if cc is not None else None
                    if vt is not None:
                        ll = _parse_num(_child_text(cs, "LOWER-LIMIT"))
                        ul = _parse_num(_child_text(cs, "UPPER-LIMIT"))
                        val = ll if ll is not None else ul
                        if val is not None:
                            choices[int(val)] = vt
                    else:
                        crc = _child(cs, "COMPU-RATIONAL-COEFFS")
                        if crc is not None:
                            num_el = _child(crc, "COMPU-NUMERATOR")
                            den_el = _child(crc, "COMPU-DENOMINATOR")
                            vs = _children(num_el, "V") if num_el is not None else []
                            ds = _children(den_el, "V") if den_el is not None else []
                            den_v = (_parse_num(ds[0].text) if ds else None) or 1.0
                            if len(vs) >= 2 and den_v != 0.0:
                                o_v = _parse_num(vs[0].text)
                                s_v = _parse_num(vs[1].text)
                                if o_v is not None and s_v is not None and s_v != 0.0:
                                    offset = o_v / den_v
                                    scale = s_v / den_v
                        ll = _parse_num(_child_text(cs, "LOWER-LIMIT"))
                        ul = _parse_num(_child_text(cs, "UPPER-LIMIT"))
                        if ll is not None:
                            cm_min = ll * scale + offset
                        if ul is not None:
                            cm_max = ul * scale + offset
                        if cm_min is not None and cm_max is not None and cm_min > cm_max:
                            cm_min, cm_max = cm_max, cm_min

        if scale == 0.0:
            scale = 1.0
        sig_min = dc_min if dc_min is not None else cm_min
        sig_max = dc_max if dc_max is not None else cm_max
        if sig_min is not None and sig_max is not None and sig_min > sig_max:
            sig_min, sig_max = sig_max, sig_min

        raw_init = _parse_num(
            _child_text(isig_el, "INIT-VALUE", "NUMERICAL-VALUE-SPECIFICATION", "VALUE")
        )
        init_phys = (raw_init * scale + offset) if raw_init is not None else 0.0

        sig_asil = sig_sdg.get("asil", "")
        if sig_asil not in _VALID_ASILS:
            sig_asil = "QM"
            defaulted_asil_sigs += 1

        e2e_prof = sig_sdg.get("e2e_profile", "NONE")
        if e2e_prof not in _VALID_E2E_PROFILES:
            e2e_prof = "NONE"

        dtype = _infer_datatype(
            bit_length,
            is_signed=is_signed,
            is_float=is_float,
            has_choices=bool(choices),
            hint=sig_sdg.get("datatype"),
        )
        if dtype == "bool" and bit_length != 1:
            bit_length = 1

        sig_entry: dict[str, Any] = {
            "id": sig_id,
            "name": sig_name,
            "description": _read_desc(isig_el) or f"Imported from {arxml_path.name}",
            "datatype": dtype,
            "bit_length": bit_length,
            "scale": float(scale),
            "offset": float(offset),
            "unit": _sanitize_unit(unit_text),
            "initial_value": float(init_phys),
            "asil": sig_asil,
            "req_refs": [],
            "e2e_profile": e2e_prof,
        }
        if sig_min is not None and sig_max is not None:
            sig_entry["min"] = float(sig_min)
            sig_entry["max"] = float(sig_max)
        if choices:
            sig_entry["values"] = {k: choices[k] for k in sorted(choices)}
        inv_v: float | None = None
        if sig_sdg.get("invalid_value"):
            inv_v = _parse_num(sig_sdg.get("invalid_value"))
        if inv_v is None:
            for inv_el in _find_all(isig_el, "INVALID-VALUE"):
                raw_inv = _parse_num(_child_text(inv_el, "NUMERICAL-VALUE-SPECIFICATION", "VALUE"))
                if raw_inv is not None:
                    inv_v = raw_inv * scale + offset
                    break
        if inv_v is not None:
            sig_entry["invalid_value"] = float(inv_v)
        signals_by_id[sig_id] = sig_entry
        return sig_id

    for bus_id, ft in can_ft_records:
        bus_entry = buses_by_id[bus_id]
        bus_ns = bus_id.removeprefix("bus:")
        can_id_num = _parse_num(_child_text(ft, "IDENTIFIER"))
        if can_id_num is None:
            continue
        can_id = int(can_id_num)
        bus_type = bus_entry["bus_type"]
        addr_mode = (_child_text(ft, "CAN-ADDRESSING-MODE") or "STANDARD").upper()
        is_ext_check = bus_type != "LIN" and (addr_mode == "EXTENDED" or can_id > 0x7FF)
        max_can_id = 0x3F if bus_type == "LIN" else (0x1FFFFFFF if is_ext_check else 0x7FF)
        if can_id < 0 or can_id > max_can_id:
            report.warnings.append(
                f"Skipped out-of-range {bus_type} ID 0x{can_id:X} on bus '{bus_id}'"
            )
            continue
        if (bus_id, can_id) in seen_bus_can_ids:
            report.warnings.append(
                f"Skipped duplicate CAN ID 0x{can_id:X} on bus '{bus_id}'"
            )
            continue

        frm_el = _resolve_child_ref(ft, "FRAME-REF", path_to_elem)
        if frm_el is None:
            continue
        frm_name = _child_text(frm_el, "SHORT-NAME") or f"Frame_{can_id:X}"
        frm_sdgs = _read_sdgs(frm_el)
        frm_sdg = frm_sdgs.get("Arction:Frame", {})
        frm_id = alloc_id(
            "frm",
            frm_sdg.get("arction_id"),
            frm_name,
            "frame name",
            namespace=bus_ns,
        )

        is_extended = is_ext_check
        is_fd = bus_type == "CAN_FD"

        raw_dlc = int(_parse_num(_child_text(frm_el, "FRAME-LENGTH")) or 8)
        if is_fd:
            dlc, snapped = _snap_fd_dlc(raw_dlc)
            if snapped:
                report.warnings.append(
                    f"Frame '{frm_id}' DLC {raw_dlc} snapped to valid CAN-FD DLC {dlc}"
                )
        else:
            dlc = min(8, max(0, raw_dlc))

        # Resolve PDU
        pdu_el = None
        p2f_maps = _child(frm_el, "PDU-TO-FRAME-MAPPINGS")
        if p2f_maps is not None:
            for p2f in _children(p2f_maps, "PDU-TO-FRAME-MAPPING"):
                pdu_el = _resolve_child_ref(p2f, "PDU-REF", path_to_elem)
                if pdu_el is not None:
                    break

        send_type = "event"
        cycle_time_ms: float | None = None
        min_debounce_ms: float | None = 100.0
        frame_signals: list[dict[str, Any]] = []
        packed_sig_ids: set[str] = set()
        e2e_block: dict[str, Any] | None = None

        tx_ecus: set[str] = set()
        rx_ecus: set[str] = set()

        # Check FRAME-PORT-REFS on triggering
        fp_refs = _child(ft, "FRAME-PORT-REFS")
        if fp_refs is not None:
            for fpref in _children(fp_refs, "FRAME-PORT-REF"):
                if fpref.text and fpref.text.strip() in port_path_to_ecu_dir:
                    eid, pdir = port_path_to_ecu_dir[fpref.text.strip()]
                    if pdir == "OUT":
                        tx_ecus.add(eid)
                    elif pdir == "IN":
                        rx_ecus.add(eid)

        if pdu_el is not None:
            pdu_path = elem_to_path.get(pdu_el, "")
            if pdu_path:
                tx_ecus.update(pdu_path_tx_ecus.get(pdu_path, set()))
                rx_ecus.update(pdu_path_rx_ecus.get(pdu_path, set()))

            pdu_sdgs = _read_sdgs(pdu_el)
            timing_sdg = pdu_sdgs.get("Arction:PduTiming", {})
            if timing_sdg.get("send_type") in {"cyclic", "event", "cyclic_if_active"}:
                send_type = timing_sdg["send_type"]
            if timing_sdg.get("cycle_time_ms"):
                ct = _parse_num(timing_sdg["cycle_time_ms"])
                if ct and ct > 0:
                    cycle_time_ms = float(ct)
            if timing_sdg.get("min_debounce_ms"):
                md = _parse_num(timing_sdg["min_debounce_ms"])
                if md and md > 0:
                    min_debounce_ms = float(md)

            # Standard AUTOSAR timing extraction if SDG didn't set cycle_time_ms
            tspecs = _child(pdu_el, "I-PDU-TIMING-SPECIFICATIONS")
            timing = _child(tspecs, "I-PDU-TIMING") if tspecs is not None else None
            tmd = _child(timing, "TRANSMISSION-MODE-DECLARATION") if timing is not None else None
            tmtt = _child(tmd, "TRANSMISSION-MODE-TRUE-TIMING") if tmd is not None else None
            if tmtt is not None:
                cyc = _child(tmtt, "CYCLIC-TIMING")
                evt = _child(tmtt, "EVENT-CONTROLLED-TIMING")
                if cyc is not None and cycle_time_ms is None:
                    tp = _parse_num(_child_text(cyc, "TIME-PERIOD", "VALUE"))
                    if tp is not None and tp > 0:
                        send_type = "cyclic"
                        cycle_time_ms = tp * 1000.0
                elif evt is not None and send_type == "event":
                    md = _parse_num(_child_text(evt, "MINIMUM-DELAY"))
                    if md is not None and md > 0:
                        min_debounce_ms = md * 1000.0

            sig_maps = _child(pdu_el, "I-SIGNAL-TO-PDU-MAPPINGS")
            if sig_maps is None:
                sig_maps = _child(pdu_el, "I-SIGNAL-TO-I-PDU-MAPPINGS")
            if sig_maps is not None:
                for mp in _children(sig_maps, "I-SIGNAL-TO-I-PDU-MAPPING"):
                    isig_el = _resolve_child_ref(mp, "I-SIGNAL-REF", path_to_elem)
                    if isig_el is None:
                        continue
                    sig_id = extract_signal_from_xml(isig_el, bus_ns)
                    if sig_id is None or sig_id in packed_sig_ids:
                        continue
                    packed_sig_ids.add(sig_id)
                    start_pos = int(_parse_num(_child_text(mp, "START-POSITION")) or 0)
                    pbo = _child_text(mp, "PACKING-BYTE-ORDER")
                    byte_order = "motorola" if pbo == "MOST-SIGNIFICANT-BYTE-FIRST" else "intel"
                    frame_signals.append(
                        {
                            "signal_ref": sig_id,
                            "start_bit": start_pos,
                            "byte_order": byte_order,
                        }
                    )

            e2e_sdg = pdu_sdgs.get("Arction:E2E", {})
            if e2e_sdg:
                prof = e2e_sdg.get("profile", "")
                did = _parse_num(e2e_sdg.get("data_id"))
                crc_ref = e2e_sdg.get("crc_signal_ref", "")
                cnt_ref = e2e_sdg.get("counter_signal_ref", "")
                if (
                    prof in _VALID_E2E_PROFILES
                    and prof != "NONE"
                    and did is not None
                    and crc_ref in packed_sig_ids
                    and cnt_ref in packed_sig_ids
                    and crc_ref != cnt_ref
                ):
                    e2e_block = {
                        "profile": prof,
                        "data_id": int(did),
                        "crc_signal_ref": crc_ref,
                        "counter_signal_ref": cnt_ref,
                    }

        if send_type in {"cyclic", "cyclic_if_active"} and cycle_time_ms is None:
            send_type = "event"
            min_debounce_ms = 100.0
            report.warnings.append(
                f"Frame '{frm_id}' lacked cycle time in ARXML; defaulted to event (100 ms)."
            )

        frm_asil = frm_sdg.get("asil", "")
        if frm_asil not in _VALID_ASILS:
            frm_asil = "QM"
            defaulted_asil_frames += 1

        # DRC-SAF-002 hygiene: ASIL != QM signals require matching Frame E2E
        for fs in frame_signals:
            s_entry = signals_by_id[fs["signal_ref"]]
            if s_entry["asil"] != "QM" and (
                s_entry["e2e_profile"] == "NONE"
                or e2e_block is None
                or e2e_block["profile"] != s_entry["e2e_profile"]
            ):
                s_entry["asil"] = "QM"
                s_entry["e2e_profile"] = "NONE"
                report.warnings.append(
                    f"Downgraded signal '{s_entry['id']}' to asil='QM' (missing Frame E2E)."
                )

        frame_signals.sort(key=lambda m: (m["start_bit"], m["signal_ref"]))
        frm_entry: dict[str, Any] = {
            "id": frm_id,
            "name": frm_name,
            "description": _read_desc(frm_el) or f"Imported from {arxml_path.name}",
            "bus_type": bus_type,
            "can_id": can_id,
            "is_extended": is_extended,
            "is_fd": is_fd,
            "dlc": dlc,
            "send_type": send_type,
            "asil": frm_asil,
            "req_refs": [],
            "signals": frame_signals,
        }
        if send_type in {"cyclic", "cyclic_if_active"}:
            frm_entry["cycle_time_ms"] = cycle_time_ms
        elif min_debounce_ms is not None:
            frm_entry["min_debounce_ms"] = min_debounce_ms
        if e2e_block is not None:
            frm_entry["e2e_protection"] = e2e_block

        seen_bus_can_ids.add((bus_id, can_id))
        frames_list.append(frm_entry)

        # Ensure at least one ECU exists for FrameBinding
        if not ecus_by_id:
            placeholder_id = alloc_id("ecu", None, "LegacyNode", "ECU name")
            ecus_by_id[placeholder_id] = {
                "id": placeholder_id,
                "name": "LegacyNode",
                "description": f"Placeholder ECU created during import of {arxml_path.name}",
                "ecu_type": "DOMAIN",
                "asil_capability": "QM",
                "os_platform": "AUTOSAR_CP",
                "wake_capable": False,
                "req_refs": [],
            }
            report.warnings.append(
                f"ARXML declared no ECU-INSTANCEs; created placeholder '{placeholder_id}'."
            )

        if tx_ecus:
            tx_ecu_id = sorted(tx_ecus)[0]
        elif bus_nodes[bus_id]:
            tx_ecu_id = sorted(bus_nodes[bus_id])[0]
            report.warnings.append(
                f"Frame '{frm_id}' had no explicit TX ECU; assigned '{tx_ecu_id}'."
            )
        else:
            tx_ecu_id = sorted(ecus_by_id)[0]
            report.warnings.append(
                f"Frame '{frm_id}' had no explicit TX ECU; assigned '{tx_ecu_id}'."
            )

        bus_nodes[bus_id].add(tx_ecu_id)
        for rx_eid in rx_ecus:
            bus_nodes[bus_id].add(rx_eid)

        bindings_list.append(
            {
                "id": alloc_id(
                    "bind",
                    None,
                    frm_name,
                    "binding",
                    namespace=bus_ns,
                    warn=False,
                ),
                "frame_binding": {
                    "frame_ref": frm_id,
                    "bus_ref": bus_id,
                    "tx_ecu_ref": tx_ecu_id,
                    "rx_ecu_refs": sorted(rx_ecus),
                },
            }
        )

    # ------------------------------------------------------------------
    # 5. cantools CAN fallback for brownfield third-party ARXML files
    # ------------------------------------------------------------------
    if not frames_list:
        raw_head = arxml_path.read_bytes()[:65536].upper()
        if b"<!DOCTYPE" in raw_head or b"<!ENTITY" in raw_head:
            report.warnings.append(
                "Skipped cantools ARXML fallback because XML contains DOCTYPE/ENTITY declarations."
            )
            raw_db = None
        else:
            try:
                raw_db = cantools.database.load_file(str(arxml_path), database_format="arxml")
            except Exception:
                raw_db = None

        if isinstance(raw_db, cantools.database.can.Database) and raw_db.messages:
            report.warnings.append(
                "Used cantools CAN fallback parser for brownfield ARXML frame/signal extraction."
            )
            # Ensure ECU entries for cantools nodes
            ct_node_to_id: dict[str, str] = {}
            for node in raw_db.nodes:
                if node.name in ecu_sn_to_id:
                    ct_node_to_id[node.name] = ecu_sn_to_id[node.name]
                else:
                    eid = alloc_id("ecu", None, node.name, "ECU name")
                    ecus_by_id[eid] = {
                        "id": eid,
                        "name": node.name,
                        "description": f"Imported via cantools from {arxml_path.name}",
                        "ecu_type": "DOMAIN",
                        "asil_capability": "QM",
                        "os_platform": "AUTOSAR_CP",
                        "wake_capable": False,
                        "req_refs": [],
                    }
                    ecu_sn_to_id[node.name] = eid
                    ct_node_to_id[node.name] = eid
                    defaulted_asil_ecus += 1

            # Ensure bus entries
            ct_bus_map: dict[str, str] = {}
            for ct_bus in raw_db.buses:
                bname = ct_bus.name
                matched_bid = next(
                    (bid for bid, b in buses_by_id.items() if b["name"] == bname),
                    None,
                )
                if matched_bid is None:
                    matched_bid = alloc_id("bus", None, bname, "bus name")
                    is_fd_ct = ct_bus.fd_baudrate is not None or any(
                        getattr(m, "is_fd", False)
                        for m in raw_db.messages
                        if m.bus_name == bname
                    )
                    buses_by_id[matched_bid] = {
                        "id": matched_bid,
                        "name": bname,
                        "description": f"Imported from {arxml_path.name}",
                        "bus_type": "CAN_FD" if is_fd_ct else "CAN",
                        "bitrate_kbps": max(1, round((ct_bus.baudrate or 500000) / 1000.0)),
                        "wake_capable": False,
                        "asil": "QM",
                        "req_refs": [],
                        "nodes": [],
                    }
                    if ct_bus.fd_baudrate:
                        buses_by_id[matched_bid]["data_bitrate_kbps"] = max(
                            1, round(ct_bus.fd_baudrate / 1000.0)
                        )
                    bus_nodes[matched_bid] = set()
                ct_bus_map[bname] = matched_bid

            if not ct_bus_map:
                default_bid = alloc_id("bus", None, "can_bus", "bus name")
                is_fd_any = any(getattr(m, "is_fd", False) for m in raw_db.messages)
                buses_by_id[default_bid] = {
                    "id": default_bid,
                    "name": "CAN_Bus",
                    "description": f"Default CAN bus imported from {arxml_path.name}",
                    "bus_type": "CAN_FD" if is_fd_any else "CAN",
                    "bitrate_kbps": 500,
                    "wake_capable": False,
                    "asil": "QM",
                    "req_refs": [],
                    "nodes": [],
                }
                bus_nodes[default_bid] = set()
                default_bus_id = default_bid
            else:
                default_bus_id = sorted(ct_bus_map.values())[0]

            for msg in sorted(raw_db.messages, key=lambda m: (m.frame_id, m.name)):
                bid = ct_bus_map.get(msg.bus_name or "", default_bus_id)
                b_entry = buses_by_id[bid]
                b_ns = bid.removeprefix("bus:")
                if (bid, int(msg.frame_id)) in seen_bus_can_ids:
                    continue
                seen_bus_can_ids.add((bid, int(msg.frame_id)))

                frm_id = alloc_id(
                    "frm", None, msg.name, "frame name", namespace=b_ns
                )
                defaulted_asil_frames += 1

                frame_sigs: list[dict[str, Any]] = []
                rx_ecus_ct: set[str] = set()
                for s in sorted(msg.signals, key=lambda x: (x.start, x.name)):
                    sig_id = alloc_id(
                        "sig", None, s.name, "signal name", namespace=b_ns
                    )
                    defaulted_asil_sigs += 1
                    sig_name_to_id.setdefault(s.name, sig_id)
                    sig_len = max(1, min(64, int(s.length)))
                    dtype = _infer_datatype(
                        sig_len,
                        is_signed=bool(s.is_signed),
                        is_float=bool(getattr(s, "is_float", False)),
                        has_choices=bool(s.choices),
                    )
                    sig_entry_ct: dict[str, Any] = {
                        "id": sig_id,
                        "name": s.name,
                        "description": s.comment or f"Imported from {arxml_path.name}",
                        "datatype": dtype,
                        "bit_length": sig_len,
                        "scale": float(s.scale) if s.scale != 0 else 1.0,
                        "offset": float(s.offset),
                        "unit": _sanitize_unit(s.unit),
                        "asil": "QM",
                        "req_refs": [],
                        "e2e_profile": "NONE",
                    }
                    if s.minimum is not None and s.maximum is not None and s.minimum <= s.maximum:
                        sig_entry_ct["min"] = float(s.minimum)
                        sig_entry_ct["max"] = float(s.maximum)
                    if isinstance(s.initial, (int, float)):
                        sig_entry_ct["initial_value"] = float(s.initial)
                    if s.choices:
                        sig_entry_ct["values"] = {
                            int(k): str(v)
                            for k, v in sorted(s.choices.items(), key=lambda kv: int(kv[0]))
                        }
                    signals_by_id[sig_id] = sig_entry_ct

                    byte_order_ct = (
                        "intel" if s.byte_order == "little_endian" else "motorola"
                    )
                    frame_sigs.append(
                        {
                            "signal_ref": sig_id,
                            "start_bit": int(s.start),
                            "byte_order": byte_order_ct,
                        }
                    )
                    for rx in s.receivers:
                        if rx in ct_node_to_id:
                            rx_ecus_ct.add(ct_node_to_id[rx])

                is_fd_bus = b_entry["bus_type"] == "CAN_FD"
                dlc_ct = int(msg.length)
                if is_fd_bus:
                    dlc_ct, _ = _snap_fd_dlc(dlc_ct)
                else:
                    dlc_ct = min(8, max(0, dlc_ct))

                frm_entry_ct: dict[str, Any] = {
                    "id": frm_id,
                    "name": msg.name,
                    "description": msg.comment or f"Imported from {arxml_path.name}",
                    "bus_type": b_entry["bus_type"],
                    "can_id": int(msg.frame_id),
                    "is_extended": bool(msg.is_extended_frame),
                    "is_fd": is_fd_bus,
                    "dlc": dlc_ct,
                    "asil": "QM",
                    "req_refs": [],
                    "signals": frame_sigs,
                }
                if msg.cycle_time is not None and float(msg.cycle_time) > 0:
                    frm_entry_ct["send_type"] = "cyclic"
                    frm_entry_ct["cycle_time_ms"] = float(msg.cycle_time)
                else:
                    frm_entry_ct["send_type"] = "event"
                    frm_entry_ct["min_debounce_ms"] = 100.0
                frames_list.append(frm_entry_ct)

                if not ecus_by_id:
                    pid = alloc_id("ecu", None, "LegacyNode", "ECU name")
                    ecus_by_id[pid] = {
                        "id": pid,
                        "name": "LegacyNode",
                        "description": f"Placeholder ECU created from {arxml_path.name}",
                        "ecu_type": "DOMAIN",
                        "asil_capability": "QM",
                        "os_platform": "AUTOSAR_CP",
                        "wake_capable": False,
                        "req_refs": [],
                    }
                    ct_node_to_id["LegacyNode"] = pid

                tx_id_ct = next(
                    (ct_node_to_id[sn] for sn in msg.senders if sn in ct_node_to_id),
                    sorted(ecus_by_id)[0],
                )
                bus_nodes[bid].add(tx_id_ct)
                bus_nodes[bid].update(rx_ecus_ct)
                bindings_list.append(
                    {
                        "id": alloc_id(
                            "bind",
                            None,
                            msg.name,
                            "binding",
                            namespace=b_ns,
                            warn=False,
                        ),
                        "frame_binding": {
                            "frame_ref": frm_id,
                            "bus_ref": bid,
                            "tx_ecu_ref": tx_id_ct,
                            "rx_ecu_refs": sorted(rx_ecus_ct),
                        },
                    }
                )

    # ------------------------------------------------------------------
    # 6. Services & SOME/IP deployments + ServiceBindings
    # ------------------------------------------------------------------
    services_by_id: dict[str, dict[str, Any]] = {}
    svc_path_to_id: dict[str, str] = {}
    deployments_by_svc_path: dict[str, etree._Element] = {}
    for dep in _find_all(root, "SOMEIP-SERVICE-INTERFACE-DEPLOYMENT"):
        si_el = _resolve_child_ref(dep, "SERVICE-INTERFACE-REF", path_to_elem)
        if si_el is not None:
            si_path = elem_to_path.get(si_el, "")
            if si_path:
                deployments_by_svc_path[si_path] = dep

    # Group IMPLEMENTATION-DATA-TYPEs by Arction:ServiceDatatype service_id
    datatypes_by_svc_id: dict[str, list[dict[str, Any]]] = {}
    for idt in _find_all(root, "IMPLEMENTATION-DATA-TYPE"):
        idt_sdgs = _read_sdgs(idt)
        dt_sdg = idt_sdgs.get("Arction:ServiceDatatype", {})
        owner_svc_id = dt_sdg.get("service_id")
        if not owner_svc_id:
            continue
        dt_kind = dt_sdg.get("kind", "struct")
        dt_name = dt_sdg.get("name") or _child_text(idt, "SHORT-NAME") or "Type"
        dt_entry: dict[str, Any] = {"name": dt_name, "kind": dt_kind}
        if dt_kind == "array" and dt_sdg.get("element_type"):
            dt_entry["element_type"] = dt_sdg["element_type"]
        if dt_kind == "struct":
            sub_elems = _child(idt, "SUB-ELEMENTS")
            flds: list[dict[str, Any]] = []
            if sub_elems is not None:
                for se in _children(sub_elems, "IMPLEMENTATION-DATA-TYPE-ELEMENT"):
                    se_name = _to_snake_ident(_child_text(se, "SHORT-NAME") or "field")
                    se_sdg = _read_sdgs(se).get("Arction:FieldType", {})
                    flds.append(
                        {
                            "name": se_name,
                            "type": se_sdg.get("type", "uint32"),
                            "description": _read_desc(se),
                        }
                    )
            dt_entry["fields"] = flds
        enum_sdg = idt_sdgs.get("Arction:EnumValues", {})
        if enum_sdg:
            parsed_enum: dict[int, str] = {}
            for k, v in enum_sdg.items():
                try:
                    parsed_enum[int(k)] = v
                except (TypeError, ValueError):
                    report.warnings.append(
                        f"Ignored non-integer enum key '{k}' in Arction:EnumValues for {dt_name}."
                    )
            if parsed_enum:
                dt_entry["values"] = dict(sorted(parsed_enum.items()))
        datatypes_by_svc_id.setdefault(owner_svc_id, []).append(dt_entry)

    next_auto_svc_id = 0x1000
    used_svc_keys: set[tuple[int, int]] = set()
    for si in _find_all(root, "SERVICE-INTERFACE"):
        si_name = _child_text(si, "SHORT-NAME") or "Service"
        si_path = elem_to_path.get(si, "")
        si_sdg = _read_sdgs(si).get("Arction:Service", {})
        svc_id = alloc_id("svc", si_sdg.get("arction_id"), si_name, "service name")
        if si_path:
            svc_path_to_id[si_path] = svc_id

        dep_el = deployments_by_svc_path.get(si_path)
        someip_id = (
            int(_parse_num(_child_text(dep_el, "SERVICE-INTERFACE-ID")) or 0)
            if dep_el is not None
            else 0
        )
        major_ver = int(
            _parse_num(_child_text(dep_el, "SERVICE-INTERFACE-VERSION", "MAJOR-VERSION")) or 1
        ) if dep_el is not None else 1
        minor_ver = int(
            _parse_num(_child_text(dep_el, "SERVICE-INTERFACE-VERSION", "MINOR-VERSION")) or 0
        ) if dep_el is not None else 0

        major_ver = max(0, min(255, major_ver))
        if not (1 <= someip_id <= 0xFFFE) or (someip_id, major_ver) in used_svc_keys:
            while (next_auto_svc_id, major_ver) in used_svc_keys:
                next_auto_svc_id += 1
            someip_id = next_auto_svc_id
            next_auto_svc_id += 1
        used_svc_keys.add((someip_id, major_ver))

        # Also harvest standard AUTOSAR SOMEIP-METHOD-DEPLOYMENT / EVENT-DEPLOYMENT IDs
        dep_method_ids: dict[str, int] = {}
        dep_event_ids: dict[str, int] = {}
        dep_event_groups: dict[str, int] = {}
        for dep in (dep_el,) if dep_el is not None else ():
            md_el = _child(dep, "METHOD-DEPLOYMENTS")
            if md_el is not None:
                for mdep in _children(md_el, "SOMEIP-METHOD-DEPLOYMENT"):
                    op_el = _resolve_child_ref(mdep, "METHOD-REF", path_to_elem)
                    mid_n = _parse_num(_child_text(mdep, "METHOD-ID"))
                    if op_el is not None and mid_n is not None:
                        op_sn = _child_text(op_el, "SHORT-NAME") or ""
                        if op_sn:
                            dep_method_ids[op_sn] = int(mid_n)
            ev_dep_path_to_ev_name: dict[str, str] = {}
            ed_el = _child(dep, "EVENT-DEPLOYMENTS")
            if ed_el is not None:
                for ed in _children(ed_el, "SOMEIP-EVENT-DEPLOYMENT"):
                    ev_el = _resolve_child_ref(ed, "EVENT-REF", path_to_elem)
                    eid_n = _parse_num(_child_text(ed, "EVENT-ID"))
                    if ev_el is not None:
                        ev_sn = _child_text(ev_el, "SHORT-NAME") or ""
                        if ev_sn:
                            if eid_n is not None:
                                dep_event_ids[ev_sn] = int(eid_n)
                            ed_path = elem_to_path.get(ed, "")
                            if ed_path:
                                ev_dep_path_to_ev_name[ed_path] = ev_sn
            eg_el = _child(dep, "EVENT-GROUPS")
            if eg_el is not None:
                for eg in _children(eg_el, "SOMEIP-EVENT-GROUP"):
                    eg_id_n = _parse_num(_child_text(eg, "EVENT-GROUP-ID"))
                    erefs = _child(eg, "EVENT-REFS")
                    if eg_id_n is not None and erefs is not None:
                        for er in _children(erefs, "EVENT-REF"):
                            er_el = _resolve_ref_elem(er, path_to_elem)
                            er_path = elem_to_path.get(er_el, "") if er_el is not None else ""
                            ev_sn_match = ev_dep_path_to_ev_name.get(er_path)
                            if ev_sn_match:
                                dep_event_groups[ev_sn_match] = int(eg_id_n)

        methods_out: list[dict[str, Any]] = []
        used_mnames: set[str] = set()
        used_mids: set[int] = set()
        methods_el = _child(si, "METHODS")
        if methods_el is not None:
            for idx, op in enumerate(_children(methods_el, "CLIENT-SERVER-OPERATION"), start=1):
                raw_mname = _child_text(op, "SHORT-NAME") or f"method_{idx}"
                mname = _to_snake_ident(raw_mname)
                m_suffix = 2
                while mname in used_mnames:
                    mname = f"{_to_snake_ident(raw_mname)}_{m_suffix}"
                    m_suffix += 1
                used_mnames.add(mname)
                op_sdg = _read_sdgs(op).get("Arction:ServiceMethod", {})
                mid_raw = _parse_num(op_sdg.get("method_id"))
                if mid_raw is None and raw_mname in dep_method_ids:
                    mid_raw = float(dep_method_ids[raw_mname])
                mid_val = max(0, min(0x7FFF, int(mid_raw) if mid_raw is not None else idx))
                while mid_val in used_mids and mid_val < 0x7FFF:
                    mid_val += 1
                used_mids.add(mid_val)
                fnf = op_sdg.get("fire_and_forget", "false").lower() == "true"
                inputs: list[dict[str, Any]] = []
                outputs: list[dict[str, Any]] = []
                args_el = _child(op, "ARGUMENTS")
                if args_el is not None:
                    for adp in _children(args_el, "ARGUMENT-DATA-PROTOTYPE"):
                        aname = _to_snake_ident(_child_text(adp, "SHORT-NAME") or "arg")
                        adp_sdg = _read_sdgs(adp).get("Arction:ArgType", {})
                        atype = adp_sdg.get("type")
                        if not atype:
                            tref_el = _resolve_child_ref(adp, "TYPE-TREF", path_to_elem)
                            atype = (
                                (_child_text(tref_el, "SHORT-NAME") or "uint32")
                                if tref_el is not None
                                else "uint32"
                            )
                        adir = _child_text(adp, "DIRECTION") or "IN"
                        arg_obj = {
                            "name": aname,
                            "type": atype,
                            "description": _read_desc(adp),
                        }
                        if adir == "OUT":
                            outputs.append(arg_obj)
                        else:
                            inputs.append(arg_obj)
                methods_out.append(
                    {
                        "name": mname,
                        "method_id": mid_val,
                        "fire_and_forget": fnf,
                        "inputs": inputs,
                        "outputs": outputs,
                    }
                )

        events_out: list[dict[str, Any]] = []
        used_enames: set[str] = set()
        used_eids: set[int] = set()
        events_el = _child(si, "EVENTS")
        if events_el is not None:
            for idx, vdp in enumerate(_children(events_el, "VARIABLE-DATA-PROTOTYPE")):
                raw_ename = _child_text(vdp, "SHORT-NAME") or f"event_{idx}"
                ename = _to_snake_ident(raw_ename)
                e_suffix = 2
                while ename in used_enames:
                    ename = f"{_to_snake_ident(raw_ename)}_{e_suffix}"
                    e_suffix += 1
                used_enames.add(ename)
                vdp_sdgs = _read_sdgs(vdp)
                ev_sdg = vdp_sdgs.get("Arction:ServiceEvent", {})
                eid_raw = _parse_num(ev_sdg.get("event_id"))
                if eid_raw is None and raw_ename in dep_event_ids:
                    eid_raw = float(dep_event_ids[raw_ename])
                eid_val = max(
                    0x8000, min(0xFFFF, int(eid_raw) if eid_raw is not None else (0x8000 + idx))
                )
                while eid_val in used_eids and eid_val < 0xFFFF:
                    eid_val += 1
                used_eids.add(eid_val)
                eg_raw = _parse_num(ev_sdg.get("eventgroup_id"))
                if eg_raw is None and raw_ename in dep_event_groups:
                    eg_raw = float(dep_event_groups[raw_ename])
                eg_val = max(1, min(0xFFFF, int(eg_raw) if eg_raw is not None else 1))
                payload_sdg = vdp_sdgs.get("Arction:EventPayload", {})
                payload = [{"name": _to_snake_ident(k), "type": v} for k, v in payload_sdg.items()]
                events_out.append(
                    {
                        "name": ename,
                        "event_id": eid_val,
                        "eventgroup_id": eg_val,
                        "payload": payload,
                    }
                )

        fields_out: list[dict[str, Any]] = []
        used_fnames: set[str] = set()
        fields_el = _child(si, "FIELDS")
        if fields_el is not None:
            for fld in _children(fields_el, "FIELD"):
                raw_fname = _child_text(fld, "SHORT-NAME") or "field"
                fname = _to_snake_ident(raw_fname)
                f_suffix = 2
                while fname in used_fnames:
                    fname = f"{_to_snake_ident(raw_fname)}_{f_suffix}"
                    f_suffix += 1
                used_fnames.add(fname)
                f_sdg = _read_sdgs(fld).get("Arction:FieldType", {})
                ftype = f_sdg.get("type")
                if not ftype:
                    ftref_el = _resolve_child_ref(fld, "TYPE-TREF", path_to_elem)
                    ftype = (
                        (_child_text(ftref_el, "SHORT-NAME") or "uint32")
                        if ftref_el is not None
                        else "uint32"
                    )
                fields_out.append(
                    {
                        "name": fname,
                        "type": ftype,
                        "has_getter": (_child_text(fld, "HAS-GETTER") or "true").lower() == "true",
                        "has_setter": (_child_text(fld, "HAS-SETTER") or "false").lower() == "true",
                        "has_notifier": (_child_text(fld, "HAS-NOTIFIER") or "false").lower()
                        == "true",
                    }
                )

        svc_asil = si_sdg.get("asil", "QM")
        if svc_asil not in _VALID_ASILS:
            svc_asil = "QM"

        # Ensure any brownfield non-primitive type names referenced by methods/events/fields
        # are scaffolded into `datatypes_out` so imported YAML passes GRAPH-SVC-TYPE.
        _svc_primitives = {
            "bool",
            "int8",
            "int16",
            "int32",
            "int64",
            "uint8",
            "uint16",
            "uint32",
            "uint64",
            "float32",
            "float64",
            "string",
            "bytes",
        }
        datatypes_out = list(datatypes_by_svc_id.get(svc_id, []))
        known_dt_names = {str(d.get("name", "")) for d in datatypes_out} | _svc_primitives
        referenced_types: list[str] = []
        for m in methods_out:
            for p in (*m["inputs"], *m["outputs"]):
                referenced_types.append(str(p["type"]))
        for ev in events_out:
            for p in ev["payload"]:
                referenced_types.append(str(p["type"]))
        for fld_o in fields_out:
            referenced_types.append(str(fld_o["type"]))
        for rtype in referenced_types:
            if rtype not in known_dt_names and re.match(r"^[A-Za-z_][A-Za-z0-9_]*$", rtype):
                datatypes_out.append(
                    {
                        "name": rtype,
                        "kind": "struct",
                        "fields": [{"name": "raw_value", "type": "uint32"}],
                    }
                )
                known_dt_names.add(rtype)
                report.warnings.append(
                    f"Scaffolded placeholder struct datatype '{rtype}' on service '{svc_id}' "
                    "(review brownfield ARXML type definition)."
                )

        services_by_id[svc_id] = {
            "id": svc_id,
            "name": si_name,
            "description": _read_desc(si) or f"Imported from {arxml_path.name}",
            "asil": svc_asil,
            "req_refs": [],
            "service_id": someip_id,
            "major_version": major_ver,
            "minor_version": minor_ver,
            "datatypes": datatypes_out,
            "methods": methods_out,
            "events": events_out,
            "fields": fields_out,
        }

    # Resolve Ethernet ServiceBindings (with monotonic unique dummy IP allocator)
    next_dummy_ip_idx = 1
    for si in _find_all(root, "SERVICE-INTERFACE"):
        si_p = elem_to_path.get(si, "")
        if si_p and si_p not in svc_path_to_id:
            si_sdg = _read_sdgs(si).get("Arction:Service", {})
            if si_sdg.get("arction_id") in services_by_id:
                svc_path_to_id[si_p] = si_sdg["arction_id"]
            else:
                si_sn = _child_text(si, "SHORT-NAME") or ""
                for sid_k, s_obj in services_by_id.items():
                    if s_obj.get("name") == si_sn:
                        svc_path_to_id[si_p] = sid_k
                        break

    for bus_id, sb_sdg in eth_service_bindings:
        sref = sb_sdg.get("service_ref", "")
        prov = sb_sdg.get("provider_ecu_ref", "")
        if sref not in services_by_id or prov not in ecus_by_id:
            continue
        consumers = [
            c.strip()
            for c in sb_sdg.get("consumer_ecu_refs", "").split(",")
            if c.strip() in ecus_by_id
        ]
        vlan_v = int(_parse_num(sb_sdg.get("vlan_id")) or buses_by_id[bus_id].get("vlan_id") or 10)
        proto_v = sb_sdg.get("protocol", "UDP")
        if proto_v not in {"UDP", "TCP"}:
            proto_v = "UDP"
        port_v = max(1, min(65535, int(_parse_num(sb_sdg.get("port")) or 30501)))
        lat_v = float(_parse_num(sb_sdg.get("max_rpc_latency_ms")) or 0.0)

        bus_nodes[bus_id].add(prov)
        bus_nodes[bus_id].update(consumers)

        # Ensure provider & consumers have unique ip_address for DRC-NET-004
        for eid in [prov, *consumers]:
            if "ip_address" not in ecus_by_id[eid]:
                oct3 = (next_dummy_ip_idx // 254) % 256
                oct4 = (next_dummy_ip_idx % 254) + 1
                next_dummy_ip_idx += 1
                ip_val = f"10.254.{oct3}.{oct4}"
                ecus_by_id[eid]["ip_address"] = ip_val
                report.warnings.append(
                    f"ECU '{eid}' lacked IP address for ServiceBinding; assigned {ip_val}."
                )

        sb_dict: dict[str, Any] = {
            "service_ref": sref,
            "bus_ref": bus_id,
            "provider_ecu_ref": prov,
            "consumer_ecu_refs": sorted(consumers),
            "vlan_id": vlan_v,
            "protocol": proto_v,
            "port": port_v,
            "max_rpc_latency_ms": lat_v,
        }
        if sb_sdg.get("multicast_ip"):
            sb_dict["multicast_ip"] = sb_sdg["multicast_ip"]

        bindings_list.append(
            {
                "id": alloc_id(
                    "bind",
                    sb_sdg.get("binding_id"),
                    sref.removeprefix("svc:"),
                    "binding",
                    namespace="eth",
                    warn=False,
                ),
                "service_binding": sb_dict,
            }
        )

    # ------------------------------------------------------------------
    # 7. Components (APPLICATION-SW-COMPONENT-TYPE) & Allocations
    # ------------------------------------------------------------------
    components_by_id: dict[str, dict[str, Any]] = {}
    comp_path_to_id: dict[str, str] = {}
    defaulted_asil_comps = 0

    for swc in _find_all(root, "APPLICATION-SW-COMPONENT-TYPE"):
        cname = _child_text(swc, "SHORT-NAME") or "Component"
        cpath = elem_to_path.get(swc, "")
        c_sdg = _read_sdgs(swc).get("Arction:Component", {})
        comp_id = alloc_id("comp", c_sdg.get("arction_id"), cname, "component name")
        if cpath:
            comp_path_to_id[cpath] = comp_id

        comp_asil = c_sdg.get("asil", "")
        if comp_asil not in _VALID_ASILS:
            comp_asil = "QM"
            defaulted_asil_comps += 1

        comp_inputs: list[dict[str, Any]] = []
        comp_outputs: list[dict[str, Any]] = []
        ports_el = _child(swc, "PORTS")
        if ports_el is not None:
            for p_tag, tref_tag, target_list in (
                ("R-PORT-PROTOTYPE", "REQUIRED-INTERFACE-TREF", comp_inputs),
                ("P-PORT-PROTOTYPE", "PROVIDED-INTERFACE-TREF", comp_outputs),
            ):
                used_pnames: set[str] = set()
                for p in _children(ports_el, p_tag):
                    base_pname = _to_snake_ident(_child_text(p, "SHORT-NAME") or "port")
                    pname = base_pname
                    p_idx = 2
                    while pname in used_pnames:
                        pname = f"{base_pname}_{p_idx}"
                        p_idx += 1
                    p_sdg = _read_sdgs(p).get("Arction:Port", {})
                    iref = p_sdg.get("interface_ref", "")
                    if not iref:
                        tref_el = _resolve_child_ref(p, tref_tag, path_to_elem)
                        if tref_el is not None:
                            tpath = elem_to_path.get(tref_el, "")
                            iref = svc_path_to_id.get(tpath, "")
                    if iref not in signals_by_id and iref not in services_by_id:
                        if iref:
                            report.warnings.append(
                                f"Skipped unresolved port '{comp_id}.{pname}' -> '{iref}'."
                            )
                        continue
                    used_pnames.add(pname)
                    target_list.append(
                        {
                            "name": pname,
                            "interface_ref": iref,
                            "description": _read_desc(p),
                        }
                    )

        comp_entry: dict[str, Any] = {
            "id": comp_id,
            "name": cname,
            "description": _read_desc(swc) or f"Imported from {arxml_path.name}",
            "asil": comp_asil,
            "req_refs": [],
            "inputs": comp_inputs,
            "outputs": comp_outputs,
        }
        if c_sdg.get("period_ms"):
            pm = _parse_num(c_sdg["period_ms"])
            if pm and pm > 0:
                comp_entry["period_ms"] = float(pm)
        components_by_id[comp_id] = comp_entry

    # SoftwareAllocations from SWC-TO-ECU-MAPPING
    proto_path_to_comp_id: dict[str, str] = {}
    for proto in _find_all(root, "SW-COMPONENT-PROTOTYPE"):
        ppath = elem_to_path.get(proto, "")
        type_el = _resolve_child_ref(proto, "TYPE-TREF", path_to_elem)
        if ppath and type_el is not None:
            tpath = elem_to_path.get(type_el, "")
            if tpath in comp_path_to_id:
                proto_path_to_comp_id[ppath] = comp_path_to_id[tpath]

    allocations_list: list[dict[str, Any]] = []
    for mapping in _find_all(root, "SWC-TO-ECU-MAPPING"):
        cirefs = _child(mapping, "COMPONENT-IREFS")
        ciref = _child(cirefs, "COMPONENT-IREF") if cirefs is not None else None
        target_el = (
            _resolve_child_ref(ciref, "TARGET-COMPONENT-REF", path_to_elem)
            if ciref is not None
            else None
        )
        ecu_el_ref = _resolve_child_ref(mapping, "ECU-INSTANCE-REF", path_to_elem)
        target_ref = elem_to_path.get(target_el, "") if target_el is not None else (
            _child_text(ciref, "TARGET-COMPONENT-REF") if ciref is not None else ""
        )
        ecu_ref_path = elem_to_path.get(ecu_el_ref, "") if ecu_el_ref is not None else (
            _child_text(mapping, "ECU-INSTANCE-REF") or ""
        )
        if not target_ref or not ecu_ref_path:
            continue
        comp_id_opt = proto_path_to_comp_id.get(target_ref)
        ecu_id_opt = ecu_path_to_id.get(ecu_ref_path)
        if comp_id_opt is None or ecu_id_opt is None:
            continue

        m_sdg = _read_sdgs(mapping).get("Arction:Allocation", {})
        alloc_entity_id = alloc_id(
            "alloc",
            m_sdg.get("arction_id"),
            comp_id_opt.removeprefix("comp:"),
            "allocation",
            warn=False,
        )
        alloc_asil = m_sdg.get("asil", components_by_id[comp_id_opt]["asil"])
        if alloc_asil not in _VALID_ASILS:
            alloc_asil = "QM"
        alloc_entry: dict[str, Any] = {
            "id": alloc_entity_id,
            "component_ref": comp_id_opt,
            "ecu_ref": ecu_id_opt,
            "asil": alloc_asil,
            "req_refs": [],
        }
        if m_sdg.get("partition"):
            alloc_entry["partition"] = m_sdg["partition"]
            if m_sdg.get("partition_asil") in _VALID_ASILS:
                alloc_entry["partition_asil"] = m_sdg["partition_asil"]
        if m_sdg.get("core"):
            alloc_entry["core"] = m_sdg["core"]
        allocations_list.append(alloc_entry)

    # DRC-SAF-001 / DRC-SAF-003 hygiene check for allocations
    asil_order = {"QM": 0, "ASIL_A": 1, "ASIL_B": 2, "ASIL_C": 3, "ASIL_D": 4}
    for alloc_entry in allocations_list:
        comp_e = components_by_id[alloc_entry["component_ref"]]
        ecu_e = ecus_by_id[alloc_entry["ecu_ref"]]
        if asil_order[comp_e["asil"]] > asil_order[ecu_e["asil_capability"]]:
            comp_e["asil"] = ecu_e["asil_capability"]
            alloc_entry["asil"] = ecu_e["asil_capability"]
            report.warnings.append(
                f"Clamped component '{comp_e['id']}' ASIL to ECU '{ecu_e['id']}' capability."
            )

    # Finalize bus.nodes
    for bid, b_entry in buses_by_id.items():
        b_entry["nodes"] = sorted(bus_nodes.get(bid, set()))

    # ------------------------------------------------------------------
    # 8. Summary warnings & write modular Arction YAML files
    # ------------------------------------------------------------------
    report.bus_count = len(buses_by_id)
    report.ecu_count = len(ecus_by_id)
    report.frame_count = len(frames_list)
    report.signal_count = len(signals_by_id)
    report.service_count = len(services_by_id)
    report.component_count = len(components_by_id)

    if defaulted_asil_ecus or defaulted_asil_sigs or defaulted_asil_frames or defaulted_asil_comps:
        report.warnings.append(
            f"Defaulted missing ASIL to 'QM' on {defaulted_asil_ecus} ECU(s), "
            f"{defaulted_asil_sigs} signal(s), {defaulted_asil_frames} frame(s), "
            f"and {defaulted_asil_comps} component(s)."
        )
    report.warnings.append(
        "Review required: all imported entities have empty req_refs=[] pending requirement mapping."
    )

    manifest_path = out_dir / "arction.yaml"
    if not manifest_path.exists():
        report.written_files.append(
            _dump_yaml(
                manifest_path,
                {
                    "project_name": project_name,
                    "schema_version": DEFAULT_SCHEMA_VERSION,
                    "description": project_desc,
                },
            )
        )

    used_bus_stems: set[str] = set()
    for bus_id in sorted(buses_by_id):
        base_stem = _to_snake_ident(bus_id.removeprefix("bus:"))
        bus_slug = base_stem
        b_idx = 2
        while bus_slug in used_bus_stems:
            bus_slug = f"{base_stem}_{b_idx}"
            b_idx += 1
        used_bus_stems.add(bus_slug)
        report.written_files.append(
            _dump_yaml(
                out_dir / "topology" / "networks" / f"{bus_slug}.yaml",
                {"networks": [buses_by_id[bus_id]]},
            )
        )

    if ecus_by_id:
        report.written_files.append(
            _dump_yaml(
                out_dir / "topology" / "ecus" / "ecus.yaml",
                {"ecus": [ecus_by_id[k] for k in sorted(ecus_by_id)]},
            )
        )

    if ethernet_links_by_id:
        report.written_files.append(
            _dump_yaml(
                out_dir / "topology" / "networks" / "ethernet_links.yaml",
                {"ethernet_links": [ethernet_links_by_id[k] for k in sorted(ethernet_links_by_id)]},
            )
        )

    if signals_by_id:
        report.written_files.append(
            _dump_yaml(
                out_dir / "interfaces" / "signals" / "signals.yaml",
                {"signals": [signals_by_id[k] for k in sorted(signals_by_id)]},
            )
        )

    if frames_list:
        report.written_files.append(
            _dump_yaml(
                out_dir / "interfaces" / "pdus_frames" / "frames.yaml",
                {"frames": sorted(frames_list, key=lambda f: (f["can_id"], f["id"]))},
            )
        )

    if services_by_id:
        report.written_files.append(
            _dump_yaml(
                out_dir / "interfaces" / "services" / "services.yaml",
                {"services": [services_by_id[k] for k in sorted(services_by_id)]},
            )
        )

    if components_by_id:
        report.written_files.append(
            _dump_yaml(
                out_dir / "functional" / "components" / "components.yaml",
                {
                    "logical_components": [
                        components_by_id[k] for k in sorted(components_by_id)
                    ]
                },
            )
        )

    if bindings_list:
        report.written_files.append(
            _dump_yaml(
                out_dir / "deployment" / "comm_binding.yaml",
                {"communication_bindings": sorted(bindings_list, key=lambda b: b["id"])},
            )
        )

    if allocations_list:
        report.written_files.append(
            _dump_yaml(
                out_dir / "deployment" / "sw_allocation.yaml",
                {"software_allocations": sorted(allocations_list, key=lambda a: a["id"])},
            )
        )

    report.exchange.mapped_entities = {
        "buses": report.bus_count,
        "ecus": report.ecu_count,
        "frames": report.frame_count,
        "signals": report.signal_count,
        "services": report.service_count,
        "components": report.component_count,
        "bindings": len(bindings_list),
        "allocations": len(allocations_list),
    }
    report.exchange.warnings.extend(report.warnings)
    report.exchange.written_files = [str(p) for p in report.written_files]
    return report
