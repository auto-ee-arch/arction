"""Deterministic AUTOSAR 4.x System Extract ARXML exporter using lxml.etree."""

from __future__ import annotations

import ipaddress
import re
from pathlib import Path
from typing import cast

from lxml import etree

from arction.core.graph import ArchitectureGraph
from arction.core.loader import is_native_architecture_schema
from arction.importers.exchange import ExchangeIssue, ExchangeReport
from arction.schema.deployment import CommunicationBinding
from arction.schema.interfaces import (
    Frame,
    ServiceDatatype,
    ServiceInterface,
    Signal,
)

AUTOSAR_NS = "http://autosar.org/schema/r4.0"
XSI_NS = "http://www.w3.org/2001/XMLSchema-instance"

AUTOSAR_VERSION_SCHEMAS: dict[str, str] = {
    "r26-11": "AUTOSAR_00055.xsd",
    "r25-11": "AUTOSAR_00054.xsd",
    "r24-11": "AUTOSAR_00053.xsd",
    "r23-11": "AUTOSAR_00052.xsd",
    "r22-11": "AUTOSAR_00051.xsd",
    "r21-11": "AUTOSAR_00050.xsd",
    "r20-11": "AUTOSAR_00049.xsd",
}

_IDENT_RE = re.compile(r"[^A-Za-z0-9_]")
_MULTI_UNDERSCORE_RE = re.compile(r"_+")


def _q(tag: str) -> str:
    return f"{{{AUTOSAR_NS}}}{tag}"


def _short_name(raw: str, *, default: str = "Item") -> str:
    cleaned = _IDENT_RE.sub("_", raw)
    cleaned = _MULTI_UNDERSCORE_RE.sub("_", cleaned).strip("_")
    if not cleaned:
        cleaned = default
    if cleaned[0].isdigit():
        cleaned = f"N_{cleaned}"
    return cleaned[:128]


def _fmt_num(value: float) -> str:
    if value == 0.0:
        return "0"
    if value == int(value):
        return str(int(value))
    return f"{value:.15g}"


def _fmt_sec_from_ms(ms: float) -> str:
    return _fmt_num(ms / 1000.0)


class _NameAllocator:
    """Deterministic unique SHORT-NAME allocator within a single AUTOSAR scope."""

    def __init__(self) -> None:
        self._used: set[str] = set()

    def alloc(self, raw: str, *, default: str = "Item") -> str:
        base = _short_name(raw, default=default)
        if base not in self._used:
            self._used.add(base)
            return base
        idx = 2
        while True:
            suffix = f"_{idx}"
            candidate = f"{base[: 128 - len(suffix)]}{suffix}"
            if candidate not in self._used:
                self._used.add(candidate)
                return candidate
            idx += 1


def _sub(parent: etree._Element, tag: str, text: str | None = None) -> etree._Element:
    elem = etree.SubElement(parent, _q(tag))
    if text is not None:
        elem.text = text
    return elem


def _add_desc(parent: etree._Element, text: str) -> None:
    if not text:
        return
    desc = _sub(parent, "DESC")
    l2 = _sub(desc, "L-2", text)
    l2.set("L", "FOR-ALL")


def _add_sdg(
    admin_data: etree._Element,
    gid: str,
    items: list[tuple[str, str]],
) -> etree._Element:
    sdgs = admin_data.find(_q("SDGS"))
    if sdgs is None:
        sdgs = _sub(admin_data, "SDGS")
    sdg = _sub(sdgs, "SDG")
    sdg.set("GID", gid)
    for k, v in items:
        sd = _sub(sdg, "SD", v)
        sd.set("GID", k)
    return sdg


def _ensure_admin_data(parent: etree._Element) -> etree._Element:
    ad = parent.find(_q("ADMIN-DATA"))
    if ad is None:
        ad = _sub(parent, "ADMIN-DATA")
    return ad


def _add_ref(
    parent: etree._Element,
    tag: str,
    dest: str,
    path: str,
) -> etree._Element:
    ref = _sub(parent, tag, path)
    ref.set("DEST", dest)
    return ref


def _variant_str(variants: str | list[str] | None) -> str:
    if variants is None:
        return ""
    if isinstance(variants, str):
        return variants
    return ",".join(variants)


def _base_type_key(sig: Signal) -> str:
    if sig.datatype == "bool":
        return "bool"
    if sig.datatype in {"float32", "float64"}:
        return sig.datatype
    if sig.is_signed:
        if sig.bit_length <= 8:
            return "int8"
        if sig.bit_length <= 16:
            return "int16"
        if sig.bit_length <= 32:
            return "int32"
        return "int64"
    if sig.bit_length <= 8:
        return "uint8"
    if sig.bit_length <= 16:
        return "uint16"
    if sig.bit_length <= 32:
        return "uint32"
    return "uint64"


_BASE_TYPE_SPEC: dict[str, tuple[int, str]] = {
    "bool": (1, "BOOLEAN"),
    "uint8": (8, "NONE"),
    "uint16": (16, "NONE"),
    "uint32": (32, "NONE"),
    "uint64": (64, "NONE"),
    "int8": (8, "2C"),
    "int16": (16, "2C"),
    "int32": (32, "2C"),
    "int64": (64, "2C"),
    "float32": (32, "IEEE754"),
    "float64": (64, "IEEE754"),
}


def _add_compu_method(
    datatypes_elems: etree._Element,
    cm_sn: str,
    sig: Signal,
    unit_path: str | None,
) -> str:
    cm = _sub(datatypes_elems, "COMPU-METHOD")
    _sub(cm, "SHORT-NAME", cm_sn)

    has_values = bool(sig.values)
    has_bounds = sig.min is not None or sig.max is not None
    non_identity = sig.scale != 1.0 or sig.offset != 0.0

    if has_values and not has_bounds and not non_identity:
        category = "TEXTTABLE"
    elif has_values:
        category = "SCALE_LINEAR_AND_TEXTTABLE"
    else:
        category = "LINEAR"

    _sub(cm, "CATEGORY", category)
    if unit_path is not None:
        _add_ref(cm, "UNIT-REF", "UNIT", unit_path)

    c2p = _sub(cm, "COMPU-INTERNAL-TO-PHYS")
    scales = _sub(c2p, "COMPU-SCALES")

    if category in {"LINEAR", "SCALE_LINEAR_AND_TEXTTABLE"}:
        cs = _sub(scales, "COMPU-SCALE")
        raw_lo: float | None = (
            (sig.min - sig.offset) / sig.scale if sig.min is not None else None
        )
        raw_hi: float | None = (
            (sig.max - sig.offset) / sig.scale if sig.max is not None else None
        )
        if sig.scale < 0:
            raw_lo, raw_hi = raw_hi, raw_lo
        if raw_lo is not None:
            ll = _sub(cs, "LOWER-LIMIT", _fmt_num(raw_lo))
            ll.set("INTERVAL-TYPE", "CLOSED")
        if raw_hi is not None:
            ul = _sub(cs, "UPPER-LIMIT", _fmt_num(raw_hi))
            ul.set("INTERVAL-TYPE", "CLOSED")
        coeffs = _sub(cs, "COMPU-RATIONAL-COEFFS")
        num = _sub(coeffs, "COMPU-NUMERATOR")
        _sub(num, "V", _fmt_num(sig.offset))
        _sub(num, "V", _fmt_num(sig.scale))
        den = _sub(coeffs, "COMPU-DENOMINATOR")
        _sub(den, "V", "1")

    if has_values:
        for val, label in sorted(sig.values.items(), key=lambda kv: kv[0]):
            cs = _sub(scales, "COMPU-SCALE")
            ll = _sub(cs, "LOWER-LIMIT", str(val))
            ll.set("INTERVAL-TYPE", "CLOSED")
            ul = _sub(cs, "UPPER-LIMIT", str(val))
            ul.set("INTERVAL-TYPE", "CLOSED")
            cc = _sub(cs, "COMPU-CONST")
            _sub(cc, "VT", label)

    return f"/DataTypes/{cm_sn}"


def _build_service_datatype(
    dt_alloc: _NameAllocator,
    elems: etree._Element,
    svc: ServiceInterface,
    svc_sn: str,
    dt: ServiceDatatype,
) -> str:
    idt_sn = dt_alloc.alloc(f"{svc_sn}_{dt.name}", default="ServiceType")
    idt = _sub(elems, "IMPLEMENTATION-DATA-TYPE")
    _sub(idt, "SHORT-NAME", idt_sn)
    cat_map = {
        "struct": "STRUCTURE",
        "array": "ARRAY",
        "enum": "TYPE_REFERENCE",
    }
    _sub(idt, "CATEGORY", cat_map[dt.kind])

    ad = _ensure_admin_data(idt)
    sdg_items: list[tuple[str, str]] = [
        ("service_id", svc.id),
        ("name", dt.name),
        ("kind", dt.kind),
    ]
    if dt.element_type is not None:
        sdg_items.append(("element_type", dt.element_type))
    _add_sdg(ad, "Arction:ServiceDatatype", sdg_items)
    if dt.values:
        _add_sdg(
            ad,
            "Arction:EnumValues",
            [(str(k), v) for k, v in sorted(dt.values.items(), key=lambda kv: kv[0])],
        )

    if dt.kind == "struct" and dt.fields:
        sub_elems = _sub(idt, "SUB-ELEMENTS")
        field_alloc = _NameAllocator()
        for f in dt.fields:
            se = _sub(sub_elems, "IMPLEMENTATION-DATA-TYPE-ELEMENT")
            _sub(se, "SHORT-NAME", field_alloc.alloc(f.name, default="field"))
            _add_desc(se, f.description)
            _sub(se, "CATEGORY", "TYPE_REFERENCE")
            se_ad = _ensure_admin_data(se)
            _add_sdg(se_ad, "Arction:FieldType", [("type", f.type)])
    elif dt.kind == "array" and dt.element_type is not None:
        sub_elems = _sub(idt, "SUB-ELEMENTS")
        se = _sub(sub_elems, "IMPLEMENTATION-DATA-TYPE-ELEMENT")
        _sub(se, "SHORT-NAME", "Element")
        _sub(se, "CATEGORY", "TYPE_REFERENCE")
        _sub(se, "ARRAY-SIZE-SEMANTICS", "VARIABLE-SIZE")
        se_ad = _ensure_admin_data(se)
        _add_sdg(se_ad, "Arction:FieldType", [("type", dt.element_type)])

    return f"/Services/{idt_sn}"


def render_arxml(graph: ArchitectureGraph, *, autosar_version: str = "r22-11") -> str:
    """Render a deterministic AUTOSAR 4.x System Extract ARXML document."""
    if autosar_version not in AUTOSAR_VERSION_SCHEMAS:
        supported = ", ".join(sorted(AUTOSAR_VERSION_SCHEMAS))
        raise ValueError(
            f"Unsupported autosar_version {autosar_version!r}; expected one of: {supported}"
        )

    xsd_name = AUTOSAR_VERSION_SCHEMAS[autosar_version]
    nsmap = cast(dict[str, str], {None: AUTOSAR_NS, "xsi": XSI_NS})
    root = etree.Element(_q("AUTOSAR"), nsmap=nsmap)
    root.set(f"{{{XSI_NS}}}schemaLocation", f"{AUTOSAR_NS} {xsd_name}")

    top_packages = _sub(root, "AR-PACKAGES")

    def make_package(name: str) -> etree._Element:
        pkg = _sub(top_packages, "AR-PACKAGE")
        _sub(pkg, "SHORT-NAME", name)
        return _sub(pkg, "ELEMENTS")

    # Canonical package creation order
    sys_elems = make_package("System")
    clusters_elems = make_package("Clusters")
    ecus_elems = make_package("ECUs")
    frames_elems = make_package("Frames")
    pdus_elems = make_package("PDUs")
    signals_elems = make_package("Signals")
    datatypes_elems = make_package("DataTypes")
    services_elems = make_package("Services")
    components_elems = make_package("Components")

    # ------------------------------------------------------------------
    # 1. DataTypes & Signals
    # ------------------------------------------------------------------
    dt_alloc = _NameAllocator()
    sig_alloc = _NameAllocator()

    used_base_types = sorted({_base_type_key(s) for s in graph.sorted_values(graph.signals)})
    base_type_paths: dict[str, str] = {}
    for bt_key in used_base_types:
        bt_sn = dt_alloc.alloc(bt_key)
        bt_size, bt_enc = _BASE_TYPE_SPEC[bt_key]
        bt = _sub(datatypes_elems, "SW-BASE-TYPE")
        _sub(bt, "SHORT-NAME", bt_sn)
        _sub(bt, "CATEGORY", "FIXED_LENGTH")
        _sub(bt, "BASE-TYPE-SIZE", str(bt_size))
        _sub(bt, "BASE-TYPE-ENCODING", bt_enc)
        base_type_paths[bt_key] = f"/DataTypes/{bt_sn}"

    unit_paths: dict[str, str] = {}
    unique_units = sorted({s.unit for s in graph.sorted_values(graph.signals) if s.unit})
    for unit_text in unique_units:
        unit_sn = dt_alloc.alloc(f"Unit_{unit_text}", default="Unit")
        u_elem = _sub(datatypes_elems, "UNIT")
        _sub(u_elem, "SHORT-NAME", unit_sn)
        _sub(u_elem, "DISPLAY-NAME", unit_text)
        _sub(u_elem, "FACTOR-SI-TO-UNIT", "1")
        _sub(u_elem, "OFFSET-SI-TO-UNIT", "0")
        unit_paths[unit_text] = f"/DataTypes/{unit_sn}"

    isignal_paths: dict[str, str] = {}
    syssignal_paths: dict[str, str] = {}
    isignal_short_names: dict[str, str] = {}

    for sig in graph.sorted_values(graph.signals):
        isig_sn = sig_alloc.alloc(sig.name, default=sig.id.split(".")[-1])
        syssig_sn = sig_alloc.alloc(f"Sys_{isig_sn}", default="SysSignal")
        isig_path = f"/Signals/{isig_sn}"
        syssig_path = f"/Signals/{syssig_sn}"
        isignal_paths[sig.id] = isig_path
        syssignal_paths[sig.id] = syssig_path
        isignal_short_names[sig.id] = isig_sn

        unit_path = unit_paths.get(sig.unit) if sig.unit else None
        cm_sn = dt_alloc.alloc(f"CM_{isig_sn}", default="CM")
        cm_path = _add_compu_method(datatypes_elems, cm_sn, sig, unit_path)

        dc_path: str | None = None
        if sig.min is not None or sig.max is not None:
            dc_sn = dt_alloc.alloc(f"DC_{isig_sn}", default="DC")
            dc = _sub(datatypes_elems, "DATA-CONSTR")
            _sub(dc, "SHORT-NAME", dc_sn)
            rules = _sub(dc, "DATA-CONSTR-RULES")
            rule = _sub(rules, "DATA-CONSTR-RULE")
            phys_c = _sub(rule, "PHYS-CONSTRS")
            if sig.min is not None:
                ll = _sub(phys_c, "LOWER-LIMIT", _fmt_num(sig.min))
                ll.set("INTERVAL-TYPE", "CLOSED")
            if sig.max is not None:
                ul = _sub(phys_c, "UPPER-LIMIT", _fmt_num(sig.max))
                ul.set("INTERVAL-TYPE", "CLOSED")
            dc_path = f"/DataTypes/{dc_sn}"

        # I-SIGNAL
        isig = _sub(signals_elems, "I-SIGNAL")
        _sub(isig, "SHORT-NAME", isig_sn)
        _add_desc(isig, sig.description)
        sig_ad = _ensure_admin_data(isig)
        sig_meta: list[tuple[str, str]] = [
            ("arction_id", sig.id),
            ("datatype", sig.datatype),
            ("asil", sig.asil.value),
            ("e2e_profile", sig.e2e_profile.value),
        ]
        if sig.req_refs:
            sig_meta.append(("req_refs", ",".join(sorted(sig.req_refs))))
        vstr = _variant_str(sig.variants)
        if vstr and vstr != "all":
            sig_meta.append(("variants", vstr))
        _add_sdg(sig_ad, "Arction:Signal", sig_meta)

        _sub(isig, "DATA-TYPE-POLICY", "LEGACY")
        init_val = _sub(isig, "INIT-VALUE")
        nvs = _sub(init_val, "NUMERICAL-VALUE-SPECIFICATION")
        raw_init = (sig.initial_value - sig.offset) / sig.scale
        _sub(nvs, "VALUE", _fmt_num(raw_init))
        _sub(isig, "LENGTH", str(sig.bit_length))

        nrp = _sub(isig, "NETWORK-REPRESENTATION-PROPS")
        nrp_vars = _sub(nrp, "SW-DATA-DEF-PROPS-VARIANTS")
        nrp_cond = _sub(nrp_vars, "SW-DATA-DEF-PROPS-CONDITIONAL")
        _add_ref(nrp_cond, "BASE-TYPE-REF", "SW-BASE-TYPE", base_type_paths[_base_type_key(sig)])
        _add_ref(nrp_cond, "COMPU-METHOD-REF", "COMPU-METHOD", cm_path)
        if sig.invalid_value is not None:
            inv_el = _sub(nrp_cond, "INVALID-VALUE")
            inv_nvs = _sub(inv_el, "NUMERICAL-VALUE-SPECIFICATION")
            raw_inv = (sig.invalid_value - sig.offset) / sig.scale
            _sub(inv_nvs, "VALUE", _fmt_num(raw_inv))

        _add_ref(isig, "SYSTEM-SIGNAL-REF", "SYSTEM-SIGNAL", syssig_path)

        # SYSTEM-SIGNAL
        ssig = _sub(signals_elems, "SYSTEM-SIGNAL")
        _sub(ssig, "SHORT-NAME", syssig_sn)
        _add_desc(ssig, sig.description)
        _sub(ssig, "DYNAMIC-LENGTH", "false")
        pp = _sub(ssig, "PHYSICAL-PROPS")
        pp_vars = _sub(pp, "SW-DATA-DEF-PROPS-VARIANTS")
        pp_cond = _sub(pp_vars, "SW-DATA-DEF-PROPS-CONDITIONAL")
        _add_ref(pp_cond, "COMPU-METHOD-REF", "COMPU-METHOD", cm_path)
        if dc_path is not None:
            _add_ref(pp_cond, "DATA-CONSTR-REF", "DATA-CONSTR", dc_path)
        if unit_path is not None:
            _add_ref(pp_cond, "UNIT-REF", "UNIT", unit_path)

    # ------------------------------------------------------------------
    # 2. Frames & PDUs
    # ------------------------------------------------------------------
    frame_alloc = _NameAllocator()
    pdu_alloc = _NameAllocator()
    frame_paths: dict[str, str] = {}
    frame_short_names: dict[str, str] = {}
    pdu_paths: dict[str, str] = {}
    pdu_short_names: dict[str, str] = {}
    frame_tag_by_id: dict[str, str] = {}

    sorted_frames: list[Frame] = sorted(
        graph.frames.values(),
        key=lambda f: (f.can_id, f.is_extended, f.id),
    )

    for frame in sorted_frames:
        frm_sn = frame_alloc.alloc(frame.name, default=frame.id.split(".")[-1])
        pdu_sn = pdu_alloc.alloc(f"PDU_{frm_sn}", default="PDU")
        frm_path = f"/Frames/{frm_sn}"
        pdu_path = f"/PDUs/{pdu_sn}"
        frame_paths[frame.id] = frm_path
        frame_short_names[frame.id] = frm_sn
        pdu_paths[frame.id] = pdu_path
        pdu_short_names[frame.id] = pdu_sn

        frm_tag = "LIN-UNCONDITIONAL-FRAME" if frame.bus_type == "LIN" else "CAN-FRAME"
        frame_tag_by_id[frame.id] = frm_tag

        frm_el = _sub(frames_elems, frm_tag)
        _sub(frm_el, "SHORT-NAME", frm_sn)
        _add_desc(frm_el, frame.description)
        frm_ad = _ensure_admin_data(frm_el)
        frm_meta: list[tuple[str, str]] = [
            ("arction_id", frame.id),
            ("bus_type", frame.bus_type),
            ("asil", frame.asil.value),
        ]
        if frame.req_refs:
            frm_meta.append(("req_refs", ",".join(sorted(frame.req_refs))))
        fv = _variant_str(frame.variants)
        if fv and fv != "all":
            frm_meta.append(("variants", fv))
        _add_sdg(frm_ad, "Arction:Frame", frm_meta)

        _sub(frm_el, "FRAME-LENGTH", str(frame.dlc))
        p2f_list = _sub(frm_el, "PDU-TO-FRAME-MAPPINGS")
        p2f = _sub(p2f_list, "PDU-TO-FRAME-MAPPING")
        _sub(p2f, "SHORT-NAME", _short_name(f"Map_{pdu_sn}", default="MapPdu"))
        _sub(p2f, "PACKING-BYTE-ORDER", "MOST-SIGNIFICANT-BYTE-LAST")
        _add_ref(p2f, "PDU-REF", "I-SIGNAL-I-PDU", pdu_path)
        _sub(p2f, "START-POSITION", "0")

        # I-SIGNAL-I-PDU
        pdu_el = _sub(pdus_elems, "I-SIGNAL-I-PDU")
        _sub(pdu_el, "SHORT-NAME", pdu_sn)
        _add_desc(pdu_el, frame.description)
        pdu_ad = _ensure_admin_data(pdu_el)
        pdu_meta: list[tuple[str, str]] = [
            ("frame_id", frame.id),
            ("send_type", frame.send_type),
        ]
        if frame.cycle_time_ms is not None:
            pdu_meta.append(("cycle_time_ms", _fmt_num(frame.cycle_time_ms)))
        if frame.min_debounce_ms is not None:
            pdu_meta.append(("min_debounce_ms", _fmt_num(frame.min_debounce_ms)))
        _add_sdg(pdu_ad, "Arction:PduTiming", pdu_meta)

        if frame.e2e_protection is not None:
            e2e = frame.e2e_protection
            _add_sdg(
                pdu_ad,
                "Arction:E2E",
                [
                    ("profile", e2e.profile.value),
                    ("data_id", f"0x{e2e.data_id:X}"),
                    ("crc_signal_ref", e2e.crc_signal_ref),
                    ("counter_signal_ref", e2e.counter_signal_ref),
                ],
            )

        _sub(pdu_el, "LENGTH", str(frame.dlc))

        timing_specs = _sub(pdu_el, "I-PDU-TIMING-SPECIFICATIONS")
        timing = _sub(timing_specs, "I-PDU-TIMING")
        tmd = _sub(timing, "TRANSMISSION-MODE-DECLARATION")
        tmtt = _sub(tmd, "TRANSMISSION-MODE-TRUE-TIMING")
        if frame.send_type in {"cyclic", "cyclic_if_active"} and frame.cycle_time_ms is not None:
            cyc = _sub(tmtt, "CYCLIC-TIMING")
            tp = _sub(cyc, "TIME-PERIOD")
            _sub(tp, "VALUE", _fmt_sec_from_ms(frame.cycle_time_ms))
        else:
            evt = _sub(tmtt, "EVENT-CONTROLLED-TIMING")
            _sub(evt, "NUMBER-OF-REPEATS", "1")
            delay_ms = (
                frame.min_debounce_ms
                if frame.min_debounce_ms is not None
                else frame.effective_period_ms()
            )
            _sub(evt, "MINIMUM-DELAY", _fmt_sec_from_ms(delay_ms))

        sig_maps = _sub(pdu_el, "I-SIGNAL-TO-PDU-MAPPINGS")
        map_alloc = _NameAllocator()
        for mapping in sorted(frame.signals, key=lambda m: (m.start_bit, m.signal_ref)):
            isig_path_opt = isignal_paths.get(mapping.signal_ref)
            if isig_path_opt is None:
                continue
            isig_sn = isignal_short_names[mapping.signal_ref]
            m_el = _sub(sig_maps, "I-SIGNAL-TO-I-PDU-MAPPING")
            _sub(m_el, "SHORT-NAME", map_alloc.alloc(f"Map_{isig_sn}", default="SigMap"))
            mv = _variant_str(mapping.variants)
            if mv:
                m_ad = _ensure_admin_data(m_el)
                _add_sdg(m_ad, "Arction:SignalMapping", [("variants", mv)])
            _add_ref(m_el, "I-SIGNAL-REF", "I-SIGNAL", isig_path_opt)
            pbo = (
                "MOST-SIGNIFICANT-BYTE-FIRST"
                if mapping.byte_order == "motorola"
                else "MOST-SIGNIFICANT-BYTE-LAST"
            )
            _sub(m_el, "PACKING-BYTE-ORDER", pbo)
            _sub(m_el, "START-POSITION", str(mapping.start_bit))

        _sub(pdu_el, "UNUSED-BIT-PATTERN", "255")

    # ------------------------------------------------------------------
    # 3. Precompute ECU <-> Bus / PDU / Frame / Signal port mappings
    # ------------------------------------------------------------------
    ecu_tx_pdus: dict[str, set[str]] = {}
    ecu_rx_pdus: dict[str, set[str]] = {}
    ecu_bus_frames_out: dict[tuple[str, str], list[Frame]] = {}
    ecu_bus_frames_in: dict[tuple[str, str], list[Frame]] = {}
    ecu_on_bus: dict[str, set[str]] = {}

    for bus in graph.sorted_values(graph.buses):
        ecu_on_bus.setdefault(bus.id, set()).update(bus.nodes)

    for bind in graph.sorted_values(graph.comm_bindings):
        if bind.frame_binding is not None:
            fb = bind.frame_binding
            frame_opt = graph.frames.get(fb.frame_ref)
            if frame_opt is None:
                continue
            ecu_on_bus.setdefault(fb.bus_ref, set()).add(fb.tx_ecu_ref)
            ecu_tx_pdus.setdefault(fb.tx_ecu_ref, set()).add(frame_opt.id)
            ecu_bus_frames_out.setdefault((fb.tx_ecu_ref, fb.bus_ref), []).append(frame_opt)
            for rx_id in fb.rx_ecu_refs:
                ecu_on_bus.setdefault(fb.bus_ref, set()).add(rx_id)
                ecu_rx_pdus.setdefault(rx_id, set()).add(frame_opt.id)
                ecu_bus_frames_in.setdefault((rx_id, fb.bus_ref), []).append(frame_opt)
        elif bind.service_binding is not None:
            sb = bind.service_binding
            ecu_on_bus.setdefault(sb.bus_ref, set()).add(sb.provider_ecu_ref)
            for c_id in sb.consumer_ecu_refs:
                ecu_on_bus.setdefault(sb.bus_ref, set()).add(c_id)

    # ------------------------------------------------------------------
    # 4. ECUs & I-SIGNAL-I-PDU-GROUPs
    # ------------------------------------------------------------------
    ecu_alloc = _NameAllocator()
    ecu_paths: dict[str, str] = {}
    ecu_short_names: dict[str, str] = {}
    # (ecu_id, bus_id) -> (connector_path, connector_tag)
    connector_paths: dict[tuple[str, str], tuple[str, str]] = {}
    # (ecu_id, bus_id, frame_id, direction) -> frame_port_path
    frame_port_paths: dict[tuple[str, str, str, str], str] = {}
    pdu_group_paths: list[str] = []

    bus_alloc = _NameAllocator()
    bus_short_names: dict[str, str] = {}
    bus_channel_names: dict[str, str] = {}
    for bus in graph.sorted_values(graph.buses):
        bsn = bus_alloc.alloc(bus.name, default=bus.id.split(".")[-1])
        bus_short_names[bus.id] = bsn
        bus_channel_names[bus.id] = f"CHNL_{bsn}"

    for ecu in graph.sorted_values(graph.ecus):
        ecu_sn = ecu_alloc.alloc(ecu.name, default=ecu.id.split(".")[-1])
        ecu_path = f"/ECUs/{ecu_sn}"
        ecu_paths[ecu.id] = ecu_path
        ecu_short_names[ecu.id] = ecu_sn

        ecu_el = _sub(ecus_elems, "ECU-INSTANCE")
        _sub(ecu_el, "SHORT-NAME", ecu_sn)
        _add_desc(ecu_el, ecu.description)

        ecu_ad = _ensure_admin_data(ecu_el)
        ecu_meta: list[tuple[str, str]] = [
            ("arction_id", ecu.id),
            ("ecu_type", ecu.ecu_type),
            ("asil_capability", ecu.asil_capability.value),
            ("os_platform", ecu.os_platform),
            ("wake_capable", str(ecu.wake_capable).lower()),
        ]
        if ecu.ip_address:
            ecu_meta.append(("ip_address", ecu.ip_address))
        if ecu.req_refs:
            ecu_meta.append(("req_refs", ",".join(sorted(ecu.req_refs))))
        _add_sdg(ecu_ad, "Arction:ECU", ecu_meta)
        # Preserve physical wiring in named metadata groups. Ethernet clusters
        # and service endpoints continue to describe the logical networks.
        is_schema_1_2 = is_native_architecture_schema(graph.config.schema_version)
        for eth in sorted(ecu.ethernet_ports, key=lambda p: p.name):
            eth_json = eth.model_dump_json(
                exclude={"connector_id", "pins"} if is_schema_1_2 else set()
            )
            _add_sdg(ecu_ad, "Arction:EthernetPort", [("port", eth_json)])
        for switch in sorted(ecu.ethernet_switches, key=lambda s: s.name):
            _add_sdg(ecu_ad, "Arction:EthernetSwitch", [("switch", switch.model_dump_json())])
        for cable in graph.sorted_values(graph.ethernet_links):
            if cable.a.ecu_ref == ecu.id:
                cable_json = cable.model_dump_json(
                    exclude={"harness_ref"} if is_schema_1_2 else set()
                )
                _add_sdg(ecu_ad, "Arction:EthernetLink", [("link", cable_json)])

        tx_fids = sorted(ecu_tx_pdus.get(ecu.id, set()))
        rx_fids = sorted(ecu_rx_pdus.get(ecu.id, set()))
        if tx_fids or rx_fids:
            assoc_refs = _sub(ecu_el, "ASSOCIATED-COM-I-PDU-GROUP-REFS")
            if tx_fids:
                tx_grp_sn = pdu_alloc.alloc(f"{ecu_sn}_TxPduGroup", default="TxPduGroup")
                tx_grp_path = f"/PDUs/{tx_grp_sn}"
                pdu_group_paths.append(tx_grp_path)
                _add_ref(
                    assoc_refs,
                    "ASSOCIATED-COM-I-PDU-GROUP-REF",
                    "I-SIGNAL-I-PDU-GROUP",
                    tx_grp_path,
                )
                tx_grp = _sub(pdus_elems, "I-SIGNAL-I-PDU-GROUP")
                _sub(tx_grp, "SHORT-NAME", tx_grp_sn)
                _sub(tx_grp, "COMMUNICATION-DIRECTION", "OUT")
                ipdus_el = _sub(tx_grp, "I-SIGNAL-I-PDUS")
                for fid in tx_fids:
                    cond = _sub(ipdus_el, "I-SIGNAL-I-PDU-REF-CONDITIONAL")
                    _add_ref(cond, "I-SIGNAL-I-PDU-REF", "I-SIGNAL-I-PDU", pdu_paths[fid])

            if rx_fids:
                rx_grp_sn = pdu_alloc.alloc(f"{ecu_sn}_RxPduGroup", default="RxPduGroup")
                rx_grp_path = f"/PDUs/{rx_grp_sn}"
                pdu_group_paths.append(rx_grp_path)
                _add_ref(
                    assoc_refs,
                    "ASSOCIATED-COM-I-PDU-GROUP-REF",
                    "I-SIGNAL-I-PDU-GROUP",
                    rx_grp_path,
                )
                rx_grp = _sub(pdus_elems, "I-SIGNAL-I-PDU-GROUP")
                _sub(rx_grp, "SHORT-NAME", rx_grp_sn)
                _sub(rx_grp, "COMMUNICATION-DIRECTION", "IN")
                ipdus_el = _sub(rx_grp, "I-SIGNAL-I-PDUS")
                for fid in rx_fids:
                    cond = _sub(ipdus_el, "I-SIGNAL-I-PDU-REF-CONDITIONAL")
                    _add_ref(cond, "I-SIGNAL-I-PDU-REF", "I-SIGNAL-I-PDU", pdu_paths[fid])

        # Connectors per bus the ECU attaches to
        attached_buses = sorted(
            bus_id for bus_id, members in ecu_on_bus.items() if ecu.id in members
        )
        if attached_buses:
            conns_el = _sub(ecu_el, "CONNECTORS")
            conn_alloc = _NameAllocator()
            for bus_id in attached_buses:
                bus_opt = graph.buses.get(bus_id)
                if bus_opt is None:
                    continue
                bsn = bus_short_names[bus_id]
                conn_sn = conn_alloc.alloc(f"Conn_{bsn}", default="Conn")
                if bus_opt.bus_type == "AUTOMOTIVE_ETHERNET":
                    conn_tag = "ETHERNET-COMMUNICATION-CONNECTOR"
                    conn_el = _sub(conns_el, conn_tag)
                    _sub(conn_el, "SHORT-NAME", conn_sn)
                    if ecu.ip_address:
                        ne_refs = _sub(conn_el, "UNICAST-NETWORK-ENDPOINT-REFS")
                        _add_ref(
                            ne_refs,
                            "UNICAST-NETWORK-ENDPOINT-REF",
                            "NETWORK-ENDPOINT",
                            f"/Clusters/{bsn}/{bus_channel_names[bus_id]}/EP_{ecu_sn}",
                        )
                else:
                    conn_tag = (
                        "LIN-COMMUNICATION-CONNECTOR"
                        if bus_opt.bus_type == "LIN"
                        else "CAN-COMMUNICATION-CONNECTOR"
                    )
                    conn_el = _sub(conns_el, conn_tag)
                    _sub(conn_el, "SHORT-NAME", conn_sn)

                    out_frames = sorted(
                        ecu_bus_frames_out.get((ecu.id, bus_id), []),
                        key=lambda f: (f.can_id, f.id),
                    )
                    in_frames = sorted(
                        ecu_bus_frames_in.get((ecu.id, bus_id), []),
                        key=lambda f: (f.can_id, f.id),
                    )
                    if out_frames or in_frames:
                        ports_el = _sub(conn_el, "ECU-COMM-PORT-INSTANCES")
                        port_alloc = _NameAllocator()
                        for direction, flist in (("OUT", out_frames), ("IN", in_frames)):
                            for frm in flist:
                                fsn = frame_short_names[frm.id]
                                fp_sn = port_alloc.alloc(f"FP_{fsn}_{direction}", default="FP")
                                fp = _sub(ports_el, "FRAME-PORT")
                                _sub(fp, "SHORT-NAME", fp_sn)
                                _sub(fp, "COMMUNICATION-DIRECTION", direction)
                                frame_port_paths[(ecu.id, bus_id, frm.id, direction)] = (
                                    f"{ecu_path}/{conn_sn}/{fp_sn}"
                                )

                                psn = pdu_short_names[frm.id]
                                pp_sn = port_alloc.alloc(f"PP_{psn}_{direction}", default="PP")
                                pp = _sub(ports_el, "I-PDU-PORT")
                                _sub(pp, "SHORT-NAME", pp_sn)
                                _sub(pp, "COMMUNICATION-DIRECTION", direction)

                                for m in sorted(
                                    frm.signals, key=lambda x: (x.start_bit, x.signal_ref)
                                ):
                                    if m.signal_ref not in isignal_short_names:
                                        continue
                                    ssn = isignal_short_names[m.signal_ref]
                                    sp_sn = port_alloc.alloc(f"SP_{ssn}_{direction}", default="SP")
                                    sp = _sub(ports_el, "I-SIGNAL-PORT")
                                    _sub(sp, "SHORT-NAME", sp_sn)
                                    _sub(sp, "COMMUNICATION-DIRECTION", direction)

                connector_paths[(ecu.id, bus_id)] = (f"{ecu_path}/{conn_sn}", conn_tag)

    # ------------------------------------------------------------------
    # 5. Clusters (CAN / CAN-FD / LIN / Automotive Ethernet)
    # ------------------------------------------------------------------
    cluster_refs: list[tuple[str, str]] = []

    for bus in graph.sorted_values(graph.buses):
        bsn = bus_short_names[bus.id]
        chnl_sn = bus_channel_names[bus.id]
        member_ecus = sorted(ecu_on_bus.get(bus.id, set()))

        if bus.bus_type in {"CAN", "CAN_FD", "LIN"}:
            cluster_tag = "LIN-CLUSTER" if bus.bus_type == "LIN" else "CAN-CLUSTER"
            cluster_refs.append((cluster_tag, f"/Clusters/{bsn}"))
            cluster = _sub(clusters_elems, cluster_tag)
            _sub(cluster, "SHORT-NAME", bsn)
            _add_desc(cluster, bus.description)
            c_ad = _ensure_admin_data(cluster)
            bus_meta: list[tuple[str, str]] = [
                ("arction_id", bus.id),
                ("bus_type", bus.bus_type),
                ("bitrate_kbps", f"{bus.effective_bitrate_kbps:g}"),
                ("bitrate_bps", str(bus.effective_bitrate_bps)),
                ("asil", bus.asil.value),
                ("wake_capable", str(bus.wake_capable).lower()),
            ]
            if bus.effective_data_bitrate_bps is not None:
                bus_meta.append(("data_bitrate_kbps", f"{bus.effective_data_bitrate_kbps:g}"))
                bus_meta.append(("data_bitrate_bps", str(bus.effective_data_bitrate_bps)))
            _add_sdg(c_ad, "Arction:Bus", bus_meta)
            for member, controller in sorted(bus.controller_names.items()):
                _add_sdg(
                    c_ad, "Arction:Controller", [("ecu_ref", member), ("name", controller)]
                )

            if bus.bus_type == "LIN":
                vars_el = _sub(cluster, "LIN-CLUSTER-VARIANTS")
                cond_el = _sub(vars_el, "LIN-CLUSTER-CONDITIONAL")
                _sub(cond_el, "BAUDRATE", str(bus.effective_bitrate_bps))
                _sub(cond_el, "PROTOCOL-NAME", "LIN")
                pchs = _sub(cond_el, "PHYSICAL-CHANNELS")
                pch = _sub(pchs, "LIN-PHYSICAL-CHANNEL")
            else:
                vars_el = _sub(cluster, "CAN-CLUSTER-VARIANTS")
                cond_el = _sub(vars_el, "CAN-CLUSTER-CONDITIONAL")
                _sub(cond_el, "BAUDRATE", str(bus.effective_bitrate_bps))
                if bus.bus_type == "CAN_FD":
                    fd_bps = bus.effective_data_bitrate_bps or bus.effective_bitrate_bps
                    _sub(cond_el, "CAN-FD-BAUDRATE", str(fd_bps))
                _sub(cond_el, "PROTOCOL-NAME", "CAN")
                _sub(cond_el, "PROTOCOL-VERSION", "FD" if bus.bus_type == "CAN_FD" else "2.0")
                pchs = _sub(cond_el, "PHYSICAL-CHANNELS")
                pch = _sub(pchs, "CAN-PHYSICAL-CHANNEL")

            _sub(pch, "SHORT-NAME", chnl_sn)

            comm_conns = _sub(pch, "COMM-CONNECTORS")
            for eid in member_ecus:
                conn_info = connector_paths.get((eid, bus.id))
                if conn_info is None:
                    continue
                cpath, ctag = conn_info
                cc_cond = _sub(comm_conns, "COMMUNICATION-CONNECTOR-REF-CONDITIONAL")
                _add_ref(cc_cond, "COMMUNICATION-CONNECTOR-REF", ctag, cpath)

            bus_bindings: list[tuple[CommunicationBinding, Frame]] = []
            for bind in graph.frame_bindings_by_bus.get(bus.id, []):
                if bind.frame_binding is None:
                    continue
                frm_opt = graph.frames.get(bind.frame_binding.frame_ref)
                if frm_opt is not None:
                    bus_bindings.append((bind, frm_opt))
            bus_bindings.sort(key=lambda item: (item[1].can_id, item[1].is_extended, item[1].id))

            fts_el = _sub(pch, "FRAME-TRIGGERINGS")
            ists_el = _sub(pch, "I-SIGNAL-TRIGGERINGS")
            pts_el = _sub(pch, "PDU-TRIGGERINGS")
            ft_alloc = _NameAllocator()
            pt_alloc = _NameAllocator()
            ist_alloc = _NameAllocator()
            seen_ist_sigs: set[str] = set()

            for bind, frm in bus_bindings:
                fb_item = bind.frame_binding
                assert fb_item is not None
                fsn = frame_short_names[frm.id]
                psn = pdu_short_names[frm.id]

                pt_sn = pt_alloc.alloc(f"PT_{psn}", default="PT")
                pt_path = f"/Clusters/{bsn}/{chnl_sn}/{pt_sn}"
                pt = _sub(pts_el, "PDU-TRIGGERING")
                _sub(pt, "SHORT-NAME", pt_sn)
                _add_ref(pt, "I-PDU-REF", "I-SIGNAL-I-PDU", pdu_paths[frm.id])

                for m in sorted(frm.signals, key=lambda x: (x.start_bit, x.signal_ref)):
                    if m.signal_ref in seen_ist_sigs or m.signal_ref not in isignal_paths:
                        continue
                    seen_ist_sigs.add(m.signal_ref)
                    ist_sn = ist_alloc.alloc(
                        f"IST_{isignal_short_names[m.signal_ref]}", default="IST"
                    )
                    ist = _sub(ists_el, "I-SIGNAL-TRIGGERING")
                    _sub(ist, "SHORT-NAME", ist_sn)
                    _add_ref(ist, "I-SIGNAL-REF", "I-SIGNAL", isignal_paths[m.signal_ref])

                ft_tag = "LIN-FRAME-TRIGGERING" if bus.bus_type == "LIN" else "CAN-FRAME-TRIGGERING"
                ft = _sub(fts_el, ft_tag)
                _sub(ft, "SHORT-NAME", ft_alloc.alloc(f"FT_{fsn}", default="FT"))

                # Frame port references for TX and RX ECUs
                fp_refs_list: list[str] = []
                tx_fp = frame_port_paths.get((fb_item.tx_ecu_ref, bus.id, frm.id, "OUT"))
                if tx_fp:
                    fp_refs_list.append(tx_fp)
                for rx_eid in sorted(fb_item.rx_ecu_refs):
                    rx_fp = frame_port_paths.get((rx_eid, bus.id, frm.id, "IN"))
                    if rx_fp:
                        fp_refs_list.append(rx_fp)
                if fp_refs_list:
                    fp_refs_el = _sub(ft, "FRAME-PORT-REFS")
                    for fp_path in fp_refs_list:
                        _add_ref(fp_refs_el, "FRAME-PORT-REF", "FRAME-PORT", fp_path)

                _add_ref(ft, "FRAME-REF", frame_tag_by_id[frm.id], frame_paths[frm.id])
                ft_pts = _sub(ft, "PDU-TRIGGERINGS")
                ft_pt_cond = _sub(ft_pts, "PDU-TRIGGERING-REF-CONDITIONAL")
                _add_ref(ft_pt_cond, "PDU-TRIGGERING-REF", "PDU-TRIGGERING", pt_path)

                if bus.bus_type != "LIN":
                    _sub(
                        ft,
                        "CAN-ADDRESSING-MODE",
                        "EXTENDED" if frm.is_extended else "STANDARD",
                    )
                    beh = "CAN-FD" if frm.is_fd else "CAN-20"
                    _sub(ft, "CAN-FRAME-RX-BEHAVIOR", beh)
                    _sub(ft, "CAN-FRAME-TX-BEHAVIOR", beh)
                _sub(ft, "IDENTIFIER", str(frm.can_id))

        elif bus.bus_type == "AUTOMOTIVE_ETHERNET":
            cluster_refs.append(("ETHERNET-CLUSTER", f"/Clusters/{bsn}"))
            cluster = _sub(clusters_elems, "ETHERNET-CLUSTER")
            _sub(cluster, "SHORT-NAME", bsn)
            _add_desc(cluster, bus.description)

            eth_ad = _ensure_admin_data(cluster)
            eth_meta: list[tuple[str, str]] = [
                ("arction_id", bus.id),
                ("bus_type", bus.bus_type),
                ("bitrate_kbps", f"{bus.effective_bitrate_kbps:g}"),
                ("bitrate_bps", str(bus.effective_bitrate_bps)),
                ("asil", bus.asil.value),
                ("wake_capable", str(bus.wake_capable).lower()),
            ]
            if bus.vlan_id is not None:
                eth_meta.append(("vlan_id", str(bus.vlan_id)))
            if bus.modeling_stage is not None:
                eth_meta.append(("modeling_stage", bus.modeling_stage))
            if bus.redundancy_requirement != "none":
                eth_meta.append(("redundancy_requirement", bus.redundancy_requirement))
            if bus.standby_link_refs:
                eth_meta.append(("standby_link_refs", ",".join(sorted(bus.standby_link_refs))))
            _add_sdg(eth_ad, "Arction:Bus", eth_meta)

            for bind in graph.service_bindings_by_bus.get(bus.id, []):
                sb_item = bind.service_binding
                if sb_item is None:
                    continue
                sb_items: list[tuple[str, str]] = [
                    ("binding_id", bind.id),
                    ("service_ref", sb_item.service_ref),
                    ("provider_ecu_ref", sb_item.provider_ecu_ref),
                    ("consumer_ecu_refs", ",".join(sorted(sb_item.consumer_ecu_refs))),
                    ("vlan_id", str(sb_item.vlan_id)),
                    ("protocol", sb_item.protocol),
                    ("port", str(sb_item.port)),
                    ("max_rpc_latency_ms", _fmt_num(sb_item.max_rpc_latency_ms)),
                ]
                if sb_item.multicast_ip:
                    sb_items.append(("multicast_ip", sb_item.multicast_ip))
                _add_sdg(eth_ad, "Arction:ServiceBinding", sb_items)

            vars_el = _sub(cluster, "ETHERNET-CLUSTER-VARIANTS")
            cond_el = _sub(vars_el, "ETHERNET-CLUSTER-CONDITIONAL")
            pchs = _sub(cond_el, "PHYSICAL-CHANNELS")
            pch = _sub(pchs, "ETHERNET-PHYSICAL-CHANNEL")
            _sub(pch, "SHORT-NAME", chnl_sn)

            comm_conns = _sub(pch, "COMM-CONNECTORS")
            for eid in member_ecus:
                conn_info = connector_paths.get((eid, bus.id))
                if conn_info is None:
                    continue
                cpath, ctag = conn_info
                cc_cond = _sub(comm_conns, "COMMUNICATION-CONNECTOR-REF-CONDITIONAL")
                _add_ref(cc_cond, "COMMUNICATION-CONNECTOR-REF", ctag, cpath)

            nes_el = _sub(pch, "NETWORK-ENDPOINTS")
            for eid in member_ecus:
                ecu_obj = graph.ecus.get(eid)
                if ecu_obj is None or not ecu_obj.ip_address:
                    continue
                ne = _sub(nes_el, "NETWORK-ENDPOINT")
                _sub(ne, "SHORT-NAME", f"EP_{ecu_short_names[eid]}")
                neas = _sub(ne, "NETWORK-ENDPOINT-ADDRESSES")
                try:
                    parsed_ip = ipaddress.ip_address(ecu_obj.ip_address)
                except ValueError:
                    parsed_ip = None
                if parsed_ip is not None and parsed_ip.version == 6:
                    ipv6 = _sub(neas, "IPV-6-CONFIGURATION")
                    _sub(ipv6, "IPV-6-ADDRESS", str(parsed_ip))
                else:
                    ipv4 = _sub(neas, "IPV-4-CONFIGURATION")
                    _sub(ipv4, "IPV-4-ADDRESS", ecu_obj.ip_address)

            if bus.vlan_id is not None:
                vlan_el = _sub(pch, "VLAN")
                _sub(vlan_el, "SHORT-NAME", f"VLAN_{bus.vlan_id}")
                _sub(vlan_el, "VLAN-IDENTIFIER", str(bus.vlan_id))

    # ------------------------------------------------------------------
    # 6. Services (SERVICE-INTERFACE, SOME/IP deployments, IMPLEMENTATION-DATA-TYPE)
    # ------------------------------------------------------------------
    svc_alloc = _NameAllocator()
    svc_paths: dict[str, str] = {}
    sorted_services = sorted(
        graph.services.values(),
        key=lambda s: (s.service_id, s.major_version, s.id),
    )

    for svc in sorted_services:
        svc_sn = svc_alloc.alloc(svc.name, default=svc.id.split(".")[-1])
        svc_path = f"/Services/{svc_sn}"
        svc_paths[svc.id] = svc_path

        # Implementation datatypes declared by this service (deterministically sorted)
        dt_paths: dict[str, str] = {}
        for dt in sorted(svc.datatypes, key=lambda d: d.name):
            dt_paths[dt.name] = _build_service_datatype(
                svc_alloc, services_elems, svc, svc_sn, dt
            )

        si = _sub(services_elems, "SERVICE-INTERFACE")
        _sub(si, "SHORT-NAME", svc_sn)
        _add_desc(si, svc.description)
        si_ad = _ensure_admin_data(si)
        si_meta: list[tuple[str, str]] = [
            ("arction_id", svc.id),
            ("asil", svc.asil.value),
        ]
        if svc.req_refs:
            si_meta.append(("req_refs", ",".join(sorted(svc.req_refs))))
        _add_sdg(si_ad, "Arction:Service", si_meta)

        if svc.events:
            events_el = _sub(si, "EVENTS")
            for ev in sorted(svc.events, key=lambda e: (e.event_id, e.name)):
                vdp = _sub(events_el, "VARIABLE-DATA-PROTOTYPE")
                _sub(vdp, "SHORT-NAME", ev.name)
                ev_ad = _ensure_admin_data(vdp)
                _add_sdg(
                    ev_ad,
                    "Arction:ServiceEvent",
                    [
                        ("event_id", f"0x{ev.event_id:04X}"),
                        ("eventgroup_id", str(ev.eventgroup_id)),
                    ],
                )
                if ev.payload:
                    _add_sdg(
                        ev_ad,
                        "Arction:EventPayload",
                        [(p.name, p.type) for p in ev.payload],
                    )

        if svc.fields:
            fields_el = _sub(si, "FIELDS")
            for fld in sorted(svc.fields, key=lambda f: f.name):
                f_el = _sub(fields_el, "FIELD")
                _sub(f_el, "SHORT-NAME", fld.name)
                fld_ad = _ensure_admin_data(f_el)
                _add_sdg(fld_ad, "Arction:FieldType", [("type", fld.type)])
                if fld.type in dt_paths:
                    _add_ref(f_el, "TYPE-TREF", "IMPLEMENTATION-DATA-TYPE", dt_paths[fld.type])
                _sub(f_el, "HAS-GETTER", str(fld.has_getter).lower())
                _sub(f_el, "HAS-NOTIFIER", str(fld.has_notifier).lower())
                _sub(f_el, "HAS-SETTER", str(fld.has_setter).lower())

        if svc.methods:
            methods_el = _sub(si, "METHODS")
            for meth in sorted(svc.methods, key=lambda m: (m.method_id, m.name)):
                op = _sub(methods_el, "CLIENT-SERVER-OPERATION")
                _sub(op, "SHORT-NAME", meth.name)
                op_ad = _ensure_admin_data(op)
                _add_sdg(
                    op_ad,
                    "Arction:ServiceMethod",
                    [
                        ("method_id", f"0x{meth.method_id:04X}"),
                        ("fire_and_forget", str(meth.fire_and_forget).lower()),
                    ],
                )
                if meth.inputs or meth.outputs:
                    args_el = _sub(op, "ARGUMENTS")
                    for arg_dir, arg_list in (("IN", meth.inputs), ("OUT", meth.outputs)):
                        for arg in arg_list:
                            adp = _sub(args_el, "ARGUMENT-DATA-PROTOTYPE")
                            _sub(adp, "SHORT-NAME", arg.name)
                            _add_desc(adp, arg.description)
                            arg_ad = _ensure_admin_data(adp)
                            _add_sdg(arg_ad, "Arction:ArgType", [("type", arg.type)])
                            if arg.type in dt_paths:
                                _add_ref(
                                    adp,
                                    "TYPE-TREF",
                                    "IMPLEMENTATION-DATA-TYPE",
                                    dt_paths[arg.type],
                                )
                            _sub(adp, "DIRECTION", arg_dir)

        # SOME/IP Service Interface Deployment (AUTOSAR XSD sequence order)
        dep_sn = svc_alloc.alloc(f"{svc_sn}_SomeIpDeployment", default="SomeIpDeploy")
        dep = _sub(services_elems, "SOMEIP-SERVICE-INTERFACE-DEPLOYMENT")
        _sub(dep, "SHORT-NAME", dep_sn)
        eg_map: dict[int, list[str]] = {}
        if svc.events:
            ev_deps = _sub(dep, "EVENT-DEPLOYMENTS")
            ev_dep_alloc = _NameAllocator()
            for ev in sorted(svc.events, key=lambda e: (e.event_id, e.name)):
                ev_dep_sn = ev_dep_alloc.alloc(f"Ev_{ev.name}", default="EvDep")
                ed = _sub(ev_deps, "SOMEIP-EVENT-DEPLOYMENT")
                _sub(ed, "SHORT-NAME", ev_dep_sn)
                _sub(ed, "EVENT-ID", str(ev.event_id))
                ev_path = f"{svc_path}/{ev.name}"
                _add_ref(ed, "EVENT-REF", "VARIABLE-DATA-PROTOTYPE", ev_path)
                eg_map.setdefault(ev.eventgroup_id, []).append(f"/Services/{dep_sn}/{ev_dep_sn}")

        if svc.methods:
            m_deps = _sub(dep, "METHOD-DEPLOYMENTS")
            m_dep_alloc = _NameAllocator()
            proto_for_svc = "UDP"
            for bind in graph.sorted_values(graph.comm_bindings):
                if bind.service_binding and bind.service_binding.service_ref == svc.id:
                    proto_for_svc = bind.service_binding.protocol
                    break
            for meth in sorted(svc.methods, key=lambda m: (m.method_id, m.name)):
                md_sn = m_dep_alloc.alloc(f"Meth_{meth.name}", default="MethDep")
                md = _sub(m_deps, "SOMEIP-METHOD-DEPLOYMENT")
                _sub(md, "SHORT-NAME", md_sn)
                _sub(md, "METHOD-ID", str(meth.method_id))
                _add_ref(md, "METHOD-REF", "CLIENT-SERVER-OPERATION", f"{svc_path}/{meth.name}")
                _sub(md, "TRANSPORT-PROTOCOL", proto_for_svc)

        _add_ref(dep, "SERVICE-INTERFACE-REF", "SERVICE-INTERFACE", svc_path)
        if eg_map:
            egs = _sub(dep, "EVENT-GROUPS")
            for eg_id, ev_dep_paths in sorted(eg_map.items()):
                eg = _sub(egs, "SOMEIP-EVENT-GROUP")
                _sub(eg, "SHORT-NAME", f"EventGroup_{eg_id}")
                _sub(eg, "EVENT-GROUP-ID", str(eg_id))
                erefs = _sub(eg, "EVENT-REFS")
                for ep in ev_dep_paths:
                    _add_ref(erefs, "EVENT-REF", "SOMEIP-EVENT-DEPLOYMENT", ep)

        _sub(dep, "SERVICE-INTERFACE-ID", str(svc.service_id))
        ver = _sub(dep, "SERVICE-INTERFACE-VERSION")
        _sub(ver, "MAJOR-VERSION", str(svc.major_version))
        _sub(ver, "MINOR-VERSION", str(svc.minor_version))

    # ------------------------------------------------------------------
    # 7. Components (APPLICATION-SW-COMPONENT-TYPE)
    # ------------------------------------------------------------------
    comp_alloc = _NameAllocator()
    comp_paths: dict[str, str] = {}
    comp_short_names: dict[str, str] = {}

    for comp in graph.sorted_values(graph.components):
        comp_sn = comp_alloc.alloc(comp.name, default=comp.id.split(".")[-1])
        comp_path = f"/Components/{comp_sn}"
        comp_paths[comp.id] = comp_path
        comp_short_names[comp.id] = comp_sn

        swc = _sub(components_elems, "APPLICATION-SW-COMPONENT-TYPE")
        _sub(swc, "SHORT-NAME", comp_sn)
        _add_desc(swc, comp.description)
        c_ad = _ensure_admin_data(swc)
        comp_meta: list[tuple[str, str]] = [
            ("arction_id", comp.id),
            ("asil", comp.asil.value),
        ]
        if comp.period_ms is not None:
            comp_meta.append(("period_ms", _fmt_num(comp.period_ms)))
        if comp.req_refs:
            comp_meta.append(("req_refs", ",".join(sorted(comp.req_refs))))
        _add_sdg(c_ad, "Arction:Component", comp_meta)

        if comp.outputs or comp.inputs:
            ports_el = _sub(swc, "PORTS")
            port_alloc = _NameAllocator()
            for port in sorted(comp.outputs, key=lambda p: p.name):
                pp = _sub(ports_el, "P-PORT-PROTOTYPE")
                _sub(pp, "SHORT-NAME", port_alloc.alloc(port.name, default="out_port"))
                _add_desc(pp, port.description)
                p_ad = _ensure_admin_data(pp)
                p_items: list[tuple[str, str]] = [("interface_ref", port.interface_ref)]
                pv = _variant_str(port.variants)
                if pv:
                    p_items.append(("variants", pv))
                _add_sdg(p_ad, "Arction:Port", p_items)
                if port.interface_ref in svc_paths:
                    _add_ref(
                        pp,
                        "PROVIDED-INTERFACE-TREF",
                        "SERVICE-INTERFACE",
                        svc_paths[port.interface_ref],
                    )
            for port in sorted(comp.inputs, key=lambda p: p.name):
                rp = _sub(ports_el, "R-PORT-PROTOTYPE")
                _sub(rp, "SHORT-NAME", port_alloc.alloc(port.name, default="in_port"))
                _add_desc(rp, port.description)
                p_ad = _ensure_admin_data(rp)
                p_items = [("interface_ref", port.interface_ref)]
                pv = _variant_str(port.variants)
                if pv:
                    p_items.append(("variants", pv))
                _add_sdg(p_ad, "Arction:Port", p_items)
                if port.interface_ref in svc_paths:
                    _add_ref(
                        rp,
                        "REQUIRED-INTERFACE-TREF",
                        "SERVICE-INTERFACE",
                        svc_paths[port.interface_ref],
                    )

    # ------------------------------------------------------------------
    # 8. System (SYSTEM + COMPOSITION-SW-COMPONENT-TYPE + SWC-TO-ECU-MAPPING)
    # ------------------------------------------------------------------
    sys_alloc = _NameAllocator()
    sys_sn = sys_alloc.alloc(graph.config.project_name, default="ArctionSystem")
    comp_type_sn = sys_alloc.alloc("VehicleComposition")

    system_el = _sub(sys_elems, "SYSTEM")
    _sub(system_el, "SHORT-NAME", sys_sn)
    _add_desc(system_el, graph.config.description)
    _sub(system_el, "CATEGORY", "SYSTEM_EXTRACT")
    sys_ad = _ensure_admin_data(system_el)
    proj_meta: list[tuple[str, str]] = [
        ("project_name", graph.config.project_name),
        ("schema_version", graph.config.schema_version),
        ("autosar_version", autosar_version),
    ]
    if graph.config.default_variant is not None:
        proj_meta.append(("default_variant", graph.config.default_variant))
    _add_sdg(sys_ad, "Arction:Project", proj_meta)

    fibex = _sub(system_el, "FIBEX-ELEMENTS")
    fibex_entries: list[tuple[str, str]] = []
    fibex_entries.extend(cluster_refs)
    for ecu in graph.sorted_values(graph.ecus):
        fibex_entries.append(("ECU-INSTANCE", ecu_paths[ecu.id]))
    for frame in sorted_frames:
        fibex_entries.append((frame_tag_by_id[frame.id], frame_paths[frame.id]))
        fibex_entries.append(("I-SIGNAL-I-PDU", pdu_paths[frame.id]))
    for grp_path in pdu_group_paths:
        fibex_entries.append(("I-SIGNAL-I-PDU-GROUP", grp_path))
    for sig in graph.sorted_values(graph.signals):
        fibex_entries.append(("I-SIGNAL", isignal_paths[sig.id]))
        fibex_entries.append(("SYSTEM-SIGNAL", syssignal_paths[sig.id]))

    for dest, path in fibex_entries:
        cond = _sub(fibex, "FIBEX-ELEMENT-REF-CONDITIONAL")
        _add_ref(cond, "FIBEX-ELEMENT-REF", dest, path)

    # Root software composition & prototypes
    proto_paths: dict[str, str] = {}
    comp_type_el = _sub(sys_elems, "COMPOSITION-SW-COMPONENT-TYPE")
    _sub(comp_type_el, "SHORT-NAME", comp_type_sn)
    alloc_proto_paths: dict[str, str] = {}
    if graph.components:
        protos_el = _sub(comp_type_el, "COMPONENTS")
        proto_alloc = _NameAllocator()
        for comp in graph.sorted_values(graph.components):
            comp_allocs = sorted(
                graph.allocations_by_component.get(comp.id, []), key=lambda a: a.id
            )
            if len(comp_allocs) <= 1:
                proto_sn = proto_alloc.alloc(f"Proto_{comp_short_names[comp.id]}", default="Proto")
                proto = _sub(protos_el, "SW-COMPONENT-PROTOTYPE")
                _sub(proto, "SHORT-NAME", proto_sn)
                _add_ref(proto, "TYPE-TREF", "APPLICATION-SW-COMPONENT-TYPE", comp_paths[comp.id])
                p_path = f"/System/{comp_type_sn}/{proto_sn}"
                proto_paths[comp.id] = p_path
                for a in comp_allocs:
                    alloc_proto_paths[a.id] = p_path
            else:
                # Create distinct SW-COMPONENT-PROTOTYPE per redundant ECU allocation
                for idx_a, a in enumerate(comp_allocs):
                    ecu_sfx = ecu_short_names.get(a.ecu_ref, f"Inst{idx_a + 1}")
                    proto_sn = proto_alloc.alloc(
                        f"Proto_{comp_short_names[comp.id]}_{ecu_sfx}", default="Proto"
                    )
                    proto = _sub(protos_el, "SW-COMPONENT-PROTOTYPE")
                    _sub(proto, "SHORT-NAME", proto_sn)
                    _add_ref(
                        proto, "TYPE-TREF", "APPLICATION-SW-COMPONENT-TYPE", comp_paths[comp.id]
                    )
                    p_path = f"/System/{comp_type_sn}/{proto_sn}"
                    if idx_a == 0:
                        proto_paths[comp.id] = p_path
                    alloc_proto_paths[a.id] = p_path

    # AUTOSAR XSD order: MAPPINGS precedes ROOT-SOFTWARE-COMPOSITIONS in SYSTEM
    if graph.allocations:
        mappings_el = _sub(system_el, "MAPPINGS")
        sys_mapping = _sub(mappings_el, "SYSTEM-MAPPING")
        _sub(sys_mapping, "SHORT-NAME", "SystemMapping")
        sw_mappings = _sub(sys_mapping, "SW-MAPPINGS")
        alloc_nalloc = _NameAllocator()
        for alloc in graph.sorted_values(graph.allocations):
            target_proto_path = alloc_proto_paths.get(alloc.id) or proto_paths.get(
                alloc.component_ref
            )
            if target_proto_path is None or alloc.ecu_ref not in ecu_paths:
                continue
            m_el = _sub(sw_mappings, "SWC-TO-ECU-MAPPING")
            _sub(m_el, "SHORT-NAME", alloc_nalloc.alloc(alloc.name, default="SwcToEcu"))
            m_ad = _ensure_admin_data(m_el)
            alloc_meta: list[tuple[str, str]] = [
                ("arction_id", alloc.id),
                ("asil", alloc.asil.value),
            ]
            if alloc.partition is not None:
                alloc_meta.append(("partition", alloc.partition))
            if alloc.partition_asil is not None:
                alloc_meta.append(("partition_asil", alloc.partition_asil.value))
            if alloc.core is not None:
                alloc_meta.append(("core", alloc.core))
            _add_sdg(m_ad, "Arction:Allocation", alloc_meta)
            cirefs = _sub(m_el, "COMPONENT-IREFS")
            ciref = _sub(cirefs, "COMPONENT-IREF")
            _add_ref(
                ciref,
                "CONTEXT-COMPOSITION-REF",
                "ROOT-SW-COMPOSITION-PROTOTYPE",
                f"/System/{sys_sn}/RootComposition",
            )
            _add_ref(
                ciref,
                "TARGET-COMPONENT-REF",
                "SW-COMPONENT-PROTOTYPE",
                target_proto_path,
            )
            _add_ref(m_el, "ECU-INSTANCE-REF", "ECU-INSTANCE", ecu_paths[alloc.ecu_ref])

    root_sw_comps = _sub(system_el, "ROOT-SOFTWARE-COMPOSITIONS")
    root_comp_proto = _sub(root_sw_comps, "ROOT-SW-COMPOSITION-PROTOTYPE")
    _sub(root_comp_proto, "SHORT-NAME", "RootComposition")
    _add_ref(
        root_comp_proto,
        "SOFTWARE-COMPOSITION-TREF",
        "COMPOSITION-SW-COMPONENT-TYPE",
        f"/System/{comp_type_sn}",
    )

    xml_bytes = etree.tostring(
        root,
        xml_declaration=True,
        encoding="UTF-8",
        pretty_print=True,
    )
    return xml_bytes.decode("utf-8")


def build_arxml_export_report(
    graph: ArchitectureGraph,
    *,
    autosar_version: str = "r22-11",
    written_files: list[Path] | None = None,
) -> ExchangeReport:
    """Build a loss-aware ExchangeReport describing ARXML export coverage."""
    unsupported: list[ExchangeIssue] = []
    lossy: list[ExchangeIssue] = []
    for bus in graph.sorted_values(graph.buses):
        if bus.lin_schedule_tables:
            lossy.append(
                ExchangeIssue(
                    source_path=bus.id,
                    field="lin_schedule_tables",
                    reason=(
                        "LIN schedule tables are exported natively via LDF; ARXML export "
                        "does not emit LIN-SCHEDULE-TABLE elements."
                    ),
                )
            )
    if graph.power_domains:
        unsupported.append(
            ExchangeIssue(
                source_path="power_domains",
                field="power_domains",
                reason="AUTOSAR System Extract ARXML does not model vehicle power distribution.",
            )
        )
    if graph.io_allocations:
        unsupported.append(
            ExchangeIssue(
                source_path="io_allocations",
                field="io_allocations",
                reason=(
                    "Electrical hardware I/O allocations are outside AUTOSAR System Extract "
                    "communication scope."
                ),
            )
        )
    return ExchangeReport(
        format="arxml",
        version=autosar_version,
        direction="export",
        mapped_entities={
            "buses": len(graph.buses),
            "ecus": len(graph.ecus),
            "frames": len(graph.frames),
            "signals": len(graph.signals),
            "services": len(graph.services),
            "components": len(graph.components),
        },
        unsupported_fields=unsupported,
        lossy_conversions=lossy,
        written_files=[str(p) for p in (written_files or [])],
    )


def export_arxml(
    graph: ArchitectureGraph,
    out_dir: Path,
    *,
    autosar_version: str = "r22-11",
) -> list[Path]:
    """Export a deterministic AUTOSAR 4.x System Extract `.arxml` file into out_dir."""
    out_dir.mkdir(parents=True, exist_ok=True)
    slug = re.sub(r"[^a-z0-9_]+", "_", graph.config.project_name.lower()).strip("_") or "system"
    target = out_dir / f"{slug}.arxml"
    target.write_text(
        render_arxml(graph, autosar_version=autosar_version),
        encoding="utf-8",
    )
    return [target]
