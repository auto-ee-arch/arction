"""Deterministic Wireshark Lua dissector generator for SOME/IP services."""

from __future__ import annotations

import re
from pathlib import Path

from arction.core.graph import ArchitectureGraph
from arction.schema.interfaces import (
    ServiceDatatype,
    ServiceFieldParam,
    ServiceInterface,
)

_IDENT_RE = re.compile(r"[^A-Za-z0-9_]+")

# Mapping from SOME/IP primitive type -> (ProtoField constructor, size_bytes, base_expr)
_PRIMITIVE_LUA_TYPES: dict[str, tuple[str, int, str]] = {
    "bool": ("ProtoField.bool", 1, "base.NONE"),
    "uint8": ("ProtoField.uint8", 1, "base.DEC"),
    "uint16": ("ProtoField.uint16", 2, "base.DEC"),
    "uint32": ("ProtoField.uint32", 4, "base.DEC"),
    "uint64": ("ProtoField.uint64", 8, "base.DEC"),
    "int8": ("ProtoField.int8", 1, "base.DEC"),
    "int16": ("ProtoField.int16", 2, "base.DEC"),
    "int32": ("ProtoField.int32", 4, "base.DEC"),
    "int64": ("ProtoField.int64", 8, "base.DEC"),
    "float32": ("ProtoField.float", 4, ""),
    "float64": ("ProtoField.double", 8, ""),
}


def _lua_ident(raw: str) -> str:
    """Sanitize a string into a safe Lua/Wireshark filter identifier fragment."""
    cleaned = _IDENT_RE.sub("_", raw).strip("_").lower()
    if not cleaned:
        return "unknown"
    if cleaned[0].isdigit():
        return f"_{cleaned}"
    return cleaned


def _lua_escape(text: str) -> str:
    """Escape a string for safe inclusion inside a double-quoted Lua string literal."""
    return (
        text.replace("\\", "\\\\")
        .replace('"', '\\"')
        .replace("\n", " ")
        .replace("\r", " ")
        .strip()
    )


def _unique_name(base: str, used: set[str]) -> str:
    candidate = base
    idx = 2
    while candidate in used:
        candidate = f"{base}_{idx}"
        idx += 1
    used.add(candidate)
    return candidate


def _topo_sort_datatypes(datatypes: list[ServiceDatatype]) -> list[ServiceDatatype]:
    """Topologically sort ServiceDatatype declarations so referenced types appear first."""
    by_name: dict[str, ServiceDatatype] = {dt.name: dt for dt in datatypes}
    deps: dict[str, set[str]] = {}
    for dt in datatypes:
        dt_deps: set[str] = set()
        if dt.kind == "struct":
            for fld in dt.fields:
                if fld.type in by_name and fld.type != dt.name:
                    dt_deps.add(fld.type)
        elif dt.kind == "array" and dt.element_type in by_name and dt.element_type != dt.name:
            dt_deps.add(dt.element_type)
        deps[dt.name] = dt_deps

    ordered: list[ServiceDatatype] = []
    remaining = set(by_name.keys())
    while remaining:
        ready = sorted(name for name in remaining if not (deps[name] & remaining))
        if not ready:
            ready = [min(remaining)]
        for name in ready:
            ordered.append(by_name[name])
            remaining.remove(name)
    return ordered


def _enum_storage_spec(dt: ServiceDatatype) -> tuple[str, int]:
    """Choose Wireshark ProtoField integer type and byte width for an enum ServiceDatatype."""
    if not dt.values:
        return ("ProtoField.uint8", 1)
    min_v = min(dt.values)
    max_v = max(dt.values)
    if min_v < 0:
        if min_v >= -128 and max_v <= 127:
            return ("ProtoField.int8", 1)
        if min_v >= -32768 and max_v <= 32767:
            return ("ProtoField.int16", 2)
        return ("ProtoField.int32", 4)
    if max_v <= 0xFF:
        return ("ProtoField.uint8", 1)
    if max_v <= 0xFFFF:
        return ("ProtoField.uint16", 2)
    return ("ProtoField.uint32", 4)


def _emit_protofield_reg(
    lines: list[str],
    key: str,
    ctor: str,
    filter_name: str,
    label: str,
    base_expr: str = "",
    val_table: str = "",
) -> None:
    args = [f'"{_lua_escape(filter_name)}"', f'"{_lua_escape(label)}"']
    if base_expr:
        args.append(base_expr)
    if val_table:
        args.append(val_table)
    lines.append(f'reg_field("{key}", {ctor}({", ".join(args)}))')


def _emit_leaf_field_registration(
    lines: list[str],
    key_prefix: str,
    filter_prefix: str,
    param_name: str,
    param_type: str,
    dt_by_name: dict[str, ServiceDatatype],
    enum_tables: dict[str, str],
) -> tuple[str, str]:
    """Register ProtoField(s) for a parameter/element and return (kind, field_key)."""
    p_slug = _lua_ident(param_name)
    key = f"{key_prefix}.{p_slug}"
    flt = f"{filter_prefix}.{p_slug}"

    if param_type == "string":
        _emit_protofield_reg(
            lines,
            f"{key}.len",
            "ProtoField.uint32",
            f"{flt}.length",
            f"{param_name} Length",
            "base.DEC",
        )
        _emit_protofield_reg(
            lines, key, "ProtoField.string", flt, param_name, "base.ASCII"
        )
        return ("string", key)

    prim = _PRIMITIVE_LUA_TYPES.get(param_type)
    if prim is not None:
        ctor, _size, base_expr = prim
        _emit_protofield_reg(lines, key, ctor, flt, param_name, base_expr)
        return ("prim", key)

    dt = dt_by_name.get(param_type)
    if dt is not None:
        if dt.kind == "enum":
            ctor, _size = _enum_storage_spec(dt)
            val_tbl = enum_tables.get(dt.name, "")
            _emit_protofield_reg(lines, key, ctor, flt, param_name, "base.DEC", val_tbl)
            return ("enum", key)
        if dt.kind == "struct":
            _emit_protofield_reg(lines, key, "ProtoField.none", flt, param_name)
            return ("struct", key)
        if dt.kind == "array":
            _emit_protofield_reg(lines, key, "ProtoField.none", flt, param_name)
            return ("array", key)

    # Fallback: raw byte
    _emit_protofield_reg(lines, key, "ProtoField.uint8", flt, param_name, "base.HEX")
    return ("fallback", key)


def _emit_dissect_step(
    lines: list[str],
    indent: str,
    param_type: str,
    field_key: str,
    dt_by_name: dict[str, ServiceDatatype],
    dt_dissectors: dict[str, str],
    tree_var: str = "tree",
) -> None:
    """Emit Lua statements to dissect a single parameter or element with bounds checks."""
    if param_type == "string":
        lines.append(
            f'{indent}offset, ok = dissect_string(tvb, offset, payload_end, {tree_var}, '
            f'f["{field_key}.len"], f["{field_key}"])'
        )
        lines.append(f"{indent}if not ok then return payload_end, false end")
        return

    prim = _PRIMITIVE_LUA_TYPES.get(param_type)
    if prim is not None:
        _ctor, size, _base = prim
        lines.append(
            f'{indent}offset, ok = dissect_fixed(tvb, offset, payload_end, {tree_var}, '
            f'f["{field_key}"], {size})'
        )
        lines.append(f"{indent}if not ok then return payload_end, false end")
        return

    dt = dt_by_name.get(param_type)
    if dt is not None:
        if dt.kind == "enum":
            _ctor, size = _enum_storage_spec(dt)
            lines.append(
                f'{indent}offset, ok = dissect_fixed(tvb, offset, payload_end, {tree_var}, '
                f'f["{field_key}"], {size})'
            )
            lines.append(f"{indent}if not ok then return payload_end, false end")
            return
        if dt.kind in {"struct", "array"} and dt.name in dt_dissectors:
            fn_name = dt_dissectors[dt.name]
            lines.append(f"{indent}if offset <= payload_end then")
            lines.append(f"{indent}    local start_off = offset")
            lines.append(f"{indent}    local avail_len = payload_end - offset")
            lines.append(
                f'{indent}    local sub = {tree_var}:add(f["{field_key}"], '
                f"tvb(offset, avail_len))"
            )
            lines.append(
                f"{indent}    offset, ok = {fn_name}(tvb, offset, payload_end, sub)"
            )
            lines.append(
                f"{indent}    if sub and sub.set_len and offset >= start_off then "
                f"sub:set_len(offset - start_off) end"
            )
            lines.append(f"{indent}    if not ok then return payload_end, false end")
            lines.append(f"{indent}else")
            lines.append(f"{indent}    return payload_end, false")
            lines.append(f"{indent}end")
            return

    lines.append(
        f'{indent}offset, ok = dissect_fixed(tvb, offset, payload_end, {tree_var}, '
        f'f["{field_key}"], 1)'
    )
    lines.append(f"{indent}if not ok then return payload_end, false end")


def _emit_param_list_dissector(
    lines: list[str],
    fn_name: str,
    params: list[ServiceFieldParam],
    param_keys: list[str],
    dt_by_name: dict[str, ServiceDatatype],
    dt_dissectors: dict[str, str],
) -> None:
    lines.append(f"{fn_name} = function(tvb, offset, payload_end, tree)")
    lines.append("    local ok = true")
    for param, key in zip(params, param_keys, strict=True):
        _emit_dissect_step(lines, "    ", param.type, key, dt_by_name, dt_dissectors)
    lines.append("    return offset, ok")
    lines.append("end")
    lines.append("")


def _render_service_lua(
    svc: ServiceInterface,
    svc_slug: str,
) -> tuple[list[str], list[str]]:
    """Build ProtoField registrations, helper functions, and dissector branch for one Service."""
    decl_lines: list[str] = [
        f"-- Service: {svc.id} ({_lua_escape(svc.name)}, ID=0x{svc.service_id:04X})"
    ]
    dt_by_name: dict[str, ServiceDatatype] = {dt.name: dt for dt in svc.datatypes}
    enum_tables: dict[str, str] = {}
    dt_dissectors: dict[str, str] = {}

    # Shared member slug set prevents Wireshark filter abbreviation collisions across members
    used_member_slugs: set[str] = set()

    # 1. Enum value lookup tables (stored in shared table E to avoid Lua 200-local limit)
    dt_slugs: dict[str, str] = {}
    for dt in _topo_sort_datatypes(svc.datatypes):
        dt_slug = _unique_name(_lua_ident(dt.name), used_member_slugs)
        dt_slugs[dt.name] = dt_slug
        if dt.kind == "enum":
            tbl_expr = f'E["{svc_slug}_{dt_slug}"]'
            enum_tables[dt.name] = tbl_expr
            decl_lines.append(f"{tbl_expr} = {{")
            for val, label in sorted(dt.values.items(), key=lambda kv: (kv[0], kv[1])):
                decl_lines.append(f'    [{val}] = "{_lua_escape(label)}",')
            decl_lines.append("}")

    # 2. Register ProtoFields for datatypes (structs & arrays)
    struct_field_keys: dict[str, list[str]] = {}
    array_elem_keys: dict[str, tuple[str, str]] = {}
    for dt in _topo_sort_datatypes(svc.datatypes):
        dt_slug = dt_slugs[dt.name]
        if dt.kind == "struct":
            keys: list[str] = []
            used_fnames: set[str] = set()
            for fld in dt.fields:
                f_slug = _unique_name(_lua_ident(fld.name), used_fnames)
                _kind, key = _emit_leaf_field_registration(
                    decl_lines,
                    f"svc.{svc_slug}.dt.{dt_slug}",
                    f"arction_someip.{svc_slug}.{dt_slug}",
                    f_slug if f_slug != _lua_ident(fld.name) else fld.name,
                    fld.type,
                    dt_by_name,
                    enum_tables,
                )
                keys.append(key)
            struct_field_keys[dt.name] = keys
        elif dt.kind == "array":
            len_key = f"svc.{svc_slug}.dt.{dt_slug}.len"
            _emit_protofield_reg(
                decl_lines,
                len_key,
                "ProtoField.uint32",
                f"arction_someip.{svc_slug}.{dt_slug}.length",
                f"{dt.name} Byte Length",
                "base.DEC",
            )
            elem_type = dt.element_type or "uint8"
            _kind, elem_key = _emit_leaf_field_registration(
                decl_lines,
                f"svc.{svc_slug}.dt.{dt_slug}",
                f"arction_someip.{svc_slug}.{dt_slug}",
                "item",
                elem_type,
                dt_by_name,
                enum_tables,
            )
            array_elem_keys[dt.name] = (len_key, elem_key)

    # 3. Emit datatype dissector functions in topological order (stored in table D)
    for dt in _topo_sort_datatypes(svc.datatypes):
        dt_slug = dt_slugs[dt.name]
        fn_name = f'D["{svc_slug}_dt_{dt_slug}"]'
        if dt.kind == "struct":
            dt_dissectors[dt.name] = fn_name
            _emit_param_list_dissector(
                decl_lines,
                fn_name,
                dt.fields,
                struct_field_keys[dt.name],
                dt_by_name,
                dt_dissectors,
            )
        elif dt.kind == "array":
            dt_dissectors[dt.name] = fn_name
            len_key, elem_key = array_elem_keys[dt.name]
            elem_type = dt.element_type or "uint8"
            decl_lines.append(f"{fn_name} = function(tvb, offset, payload_end, tree)")
            decl_lines.append("    if offset + 4 > payload_end then")
            decl_lines.append("        return payload_end, false")
            decl_lines.append("    end")
            decl_lines.append("    local arr_len = tvb(offset, 4):uint()")
            decl_lines.append(f'    tree:add(f["{len_key}"], tvb(offset, 4))')
            decl_lines.append("    offset = offset + 4")
            decl_lines.append("    local arr_end = offset + arr_len")
            decl_lines.append("    local truncated = false")
            decl_lines.append("    if arr_end > payload_end then")
            decl_lines.append("        arr_end = payload_end")
            decl_lines.append("        truncated = true")
            decl_lines.append("    end")
            decl_lines.append("    local ok = true")
            decl_lines.append("    local outer_end = payload_end")
            decl_lines.append("    local elem_fn = function(tvb_, off_, end_, tr_)")
            decl_lines.append("        local offset = off_")
            decl_lines.append("        local payload_end = end_")
            decl_lines.append("        local ok = true")
            _emit_dissect_step(
                decl_lines,
                "        ",
                elem_type,
                elem_key,
                dt_by_name,
                dt_dissectors,
                tree_var="tr_",
            )
            decl_lines.append("        return offset, ok")
            decl_lines.append("    end")
            decl_lines.append("    while offset < arr_end do")
            decl_lines.append("        local prev_off = offset")
            decl_lines.append("        offset, ok = elem_fn(tvb, offset, arr_end, tree)")
            decl_lines.append("        if not ok or offset <= prev_off then")
            decl_lines.append("            return outer_end, false")
            decl_lines.append("        end")
            decl_lines.append("    end")
            decl_lines.append("    return offset, (not truncated)")
            decl_lines.append("end")
            decl_lines.append("")

    # 4. Register ProtoFields & dissector functions for Methods (sorted by method_id, name)
    method_dissectors: list[tuple[int, str, str | None, str | None]] = []
    for method in sorted(svc.methods, key=lambda m: (m.method_id, m.name)):
        m_slug = _unique_name(_lua_ident(method.name), used_member_slugs)
        in_fn: str | None = None
        out_fn: str | None = None
        if method.inputs:
            in_keys: list[str] = []
            used_in: set[str] = set()
            for param in method.inputs:
                p_slug = _unique_name(_lua_ident(param.name), used_in)
                _kind, key = _emit_leaf_field_registration(
                    decl_lines,
                    f"svc.{svc_slug}.m.{m_slug}.in",
                    f"arction_someip.{svc_slug}.{m_slug}.in",
                    p_slug if p_slug != _lua_ident(param.name) else param.name,
                    param.type,
                    dt_by_name,
                    enum_tables,
                )
                in_keys.append(key)
            in_fn = f'D["{svc_slug}_m_{m_slug}_in"]'
            _emit_param_list_dissector(
                decl_lines, in_fn, method.inputs, in_keys, dt_by_name, dt_dissectors
            )
        if method.outputs:
            out_keys: list[str] = []
            used_out: set[str] = set()
            for param in method.outputs:
                p_slug = _unique_name(_lua_ident(param.name), used_out)
                _kind, key = _emit_leaf_field_registration(
                    decl_lines,
                    f"svc.{svc_slug}.m.{m_slug}.out",
                    f"arction_someip.{svc_slug}.{m_slug}.out",
                    p_slug if p_slug != _lua_ident(param.name) else param.name,
                    param.type,
                    dt_by_name,
                    enum_tables,
                )
                out_keys.append(key)
            out_fn = f'D["{svc_slug}_m_{m_slug}_out"]'
            _emit_param_list_dissector(
                decl_lines, out_fn, method.outputs, out_keys, dt_by_name, dt_dissectors
            )
        method_dissectors.append((method.method_id, method.name, in_fn, out_fn))

    # 5. Register ProtoFields & dissector functions for Events (sorted by event_id, name)
    event_dissectors: list[tuple[int, str, str | None]] = []
    for event in sorted(svc.events, key=lambda e: (e.event_id, e.name)):
        e_slug = _unique_name(_lua_ident(event.name), used_member_slugs)
        ev_fn: str | None = None
        if event.payload:
            ev_keys: list[str] = []
            used_ev: set[str] = set()
            for param in event.payload:
                p_slug = _unique_name(_lua_ident(param.name), used_ev)
                _kind, key = _emit_leaf_field_registration(
                    decl_lines,
                    f"svc.{svc_slug}.e.{e_slug}",
                    f"arction_someip.{svc_slug}.{e_slug}",
                    p_slug if p_slug != _lua_ident(param.name) else param.name,
                    param.type,
                    dt_by_name,
                    enum_tables,
                )
                ev_keys.append(key)
            ev_fn = f'D["{svc_slug}_e_{e_slug}"]'
            _emit_param_list_dissector(
                decl_lines, ev_fn, event.payload, ev_keys, dt_by_name, dt_dissectors
            )
        event_dissectors.append((event.event_id, event.name, ev_fn))

    # 6. Register ProtoFields for ServiceFields (for future getter/setter/notifier IDs)
    used_fld_slugs: set[str] = set()
    for svc_fld in sorted(svc.fields, key=lambda f: f.name):
        f_slug = _unique_name(_lua_ident(svc_fld.name), used_fld_slugs)
        _emit_leaf_field_registration(
            decl_lines,
            f"svc.{svc_slug}.fld",
            f"arction_someip.{svc_slug}.field",
            f_slug if f_slug != _lua_ident(svc_fld.name) else svc_fld.name,
            svc_fld.type,
            dt_by_name,
            enum_tables,
        )

    decl_lines.append("")

    # 7. Dispatch branch inside p_someip.dissector
    disp_lines: list[str] = [
        f'        pinfo.cols.info = "{_lua_escape(svc.name)}"',
        (
            "        local svc_tree = subtree:add("
            f'p_someip, tvb(msg_offset, msg_total), "Service: {_lua_escape(svc.name)}")'
        ),
    ]
    branches: list[tuple[str, list[str]]] = []
    for m_id, m_name, in_fn, out_fn in method_dissectors:
        cond = f"method_id == 0x{m_id:04X}"
        body: list[str] = [
            f'            pinfo.cols.info = "{_lua_escape(svc.name)}.{_lua_escape(m_name)}"'
        ]
        if in_fn is not None and out_fn is not None:
            body.append("            if msg_type == 0x00 or msg_type == 0x01 then")
            body.append(f"                {in_fn}(tvb, offset, payload_end, svc_tree)")
            body.append("            elseif msg_type == 0x80 then")
            body.append(f"                {out_fn}(tvb, offset, payload_end, svc_tree)")
            body.append("            end")
        elif in_fn is not None:
            body.append("            if msg_type == 0x00 or msg_type == 0x01 then")
            body.append(f"                {in_fn}(tvb, offset, payload_end, svc_tree)")
            body.append("            end")
        elif out_fn is not None:
            body.append("            if msg_type == 0x80 then")
            body.append(f"                {out_fn}(tvb, offset, payload_end, svc_tree)")
            body.append("            end")
        branches.append((cond, body))

    for e_id, e_name, ev_fn in event_dissectors:
        cond = f"method_id == 0x{e_id:04X}"
        body = [
            f'            pinfo.cols.info = "{_lua_escape(svc.name)}.{_lua_escape(e_name)}"'
        ]
        if ev_fn is not None:
            body.append("            if msg_type == 0x02 then")
            body.append(f"                {ev_fn}(tvb, offset, payload_end, svc_tree)")
            body.append("            end")
        branches.append((cond, body))

    if branches:
        for idx, (cond, body) in enumerate(branches):
            kw = "if" if idx == 0 else "elseif"
            disp_lines.append(f"        {kw} {cond} then")
            disp_lines.extend(body)
        disp_lines.append("        end")
    else:
        disp_lines.append("        local _ = offset")

    return decl_lines, disp_lines


def render_wireshark_lua(graph: ArchitectureGraph) -> str:
    """Render a deterministic Wireshark Lua dissector script for SOME/IP services."""
    lines: list[str] = [
        "-- Auto-generated by Arction Wireshark SOME/IP Lua dissector exporter",
        "",
        'local p_someip = Proto("arction_someip", "Arction SOME/IP Services")',
        "",
        "local MESSAGE_TYPES = {",
        '    [0x00] = "REQUEST",',
        '    [0x01] = "REQUEST_NO_RETURN",',
        '    [0x02] = "NOTIFICATION",',
        '    [0x80] = "RESPONSE",',
        '    [0x81] = "ERROR",',
        "}",
        "",
        "local RETURN_CODES = {",
        '    [0x00] = "E_OK",',
        '    [0x01] = "E_NOT_OK",',
        '    [0x02] = "E_UNKNOWN_SERVICE",',
        '    [0x03] = "E_UNKNOWN_METHOD",',
        '    [0x04] = "E_NOT_READY",',
        '    [0x05] = "E_NOT_REACHABLE",',
        '    [0x06] = "E_TIMEOUT",',
        '    [0x07] = "E_WRONG_PROTOCOL_VERSION",',
        '    [0x08] = "E_WRONG_INTERFACE_VERSION",',
        '    [0x09] = "E_MALFORMED_MESSAGE",',
        '    [0x0A] = "E_WRONG_MESSAGE_TYPE",',
        "}",
        "",
        "local f = {}",
        "local E = {}",
        "local D = {}",
        "local all_fields = {}",
        "local function reg_field(key, pf)",
        "    f[key] = pf",
        "    all_fields[#all_fields + 1] = pf",
        "    return pf",
        "end",
        "",
        "-- 16-byte SOME/IP header fields",
        (
            'reg_field("service_id", ProtoField.uint16('
            '"arction_someip.service_id", "Service ID", base.HEX))'
        ),
        (
            'reg_field("method_id", ProtoField.uint16('
            '"arction_someip.method_id", "Method/Event ID", base.HEX))'
        ),
        (
            'reg_field("length", ProtoField.uint32('
            '"arction_someip.length", "Length", base.DEC))'
        ),
        (
            'reg_field("client_id", ProtoField.uint16('
            '"arction_someip.client_id", "Client ID", base.HEX))'
        ),
        (
            'reg_field("session_id", ProtoField.uint16('
            '"arction_someip.session_id", "Session ID", base.HEX))'
        ),
        (
            'reg_field("protocol_version", ProtoField.uint8('
            '"arction_someip.protocol_version", "Protocol Version", base.DEC))'
        ),
        (
            'reg_field("interface_version", ProtoField.uint8('
            '"arction_someip.interface_version", "Interface Version", base.DEC))'
        ),
        (
            'reg_field("message_type", ProtoField.uint8('
            '"arction_someip.message_type", "Message Type", base.HEX, MESSAGE_TYPES))'
        ),
        (
            'reg_field("return_code", ProtoField.uint8('
            '"arction_someip.return_code", "Return Code", base.HEX, RETURN_CODES))'
        ),
        "",
        "-- Bounds-checked payload readers",
        "local function dissect_fixed(tvb, offset, payload_end, tree, pf, size)",
        "    if offset + size > payload_end then",
        "        return payload_end, false",
        "    end",
        "    tree:add(pf, tvb(offset, size))",
        "    return offset + size, true",
        "end",
        "",
        "local function dissect_string(tvb, offset, payload_end, tree, pf_len, pf_str)",
        "    if offset + 4 > payload_end then",
        "        return payload_end, false",
        "    end",
        "    local slen = tvb(offset, 4):uint()",
        "    tree:add(pf_len, tvb(offset, 4))",
        "    offset = offset + 4",
        "    if slen == 0 then",
        "        return offset, true",
        "    end",
        "    if offset + slen > payload_end then",
        "        local avail = payload_end - offset",
        "        if avail > 0 then",
        "            tree:add(pf_str, tvb(offset, avail))",
        "        end",
        "        return payload_end, false",
        "    end",
        "    tree:add(pf_str, tvb(offset, slen))",
        "    return offset + slen, true",
        "end",
        "",
    ]

    sorted_services = sorted(
        graph.services.values(),
        key=lambda s: (s.service_id, s.major_version, s.id),
    )

    used_svc_slugs: set[str] = set()
    service_dispatches: list[tuple[ServiceInterface, list[str]]] = []
    for svc in sorted_services:
        svc_slug = _unique_name(_lua_ident(svc.name), used_svc_slugs)
        decl_lines, disp_lines = _render_service_lua(svc, svc_slug)
        lines.extend(decl_lines)
        service_dispatches.append((svc, disp_lines))

    lines.extend(
        [
            "p_someip.fields = all_fields",
            "",
            "function p_someip.dissector(tvb, pinfo, tree)",
            "    local pkt_len = tvb:len()",
            "    if pkt_len < 16 then",
            "        return 0",
            "    end",
            "",
            '    pinfo.cols.protocol = "SOME/IP"',
            "",
            "    local msg_offset = 0",
            "    while msg_offset + 16 <= pkt_len do",
            "        local service_id = tvb(msg_offset + 0, 2):uint()",
            "        local method_id = tvb(msg_offset + 2, 2):uint()",
            "        local msg_len = tvb(msg_offset + 4, 4):uint()",
            "        local iface_ver = tvb(msg_offset + 13, 1):uint()",
            "        local msg_type = tvb(msg_offset + 14, 1):uint()",
            "",
            "        local malformed_len = msg_len < 8",
            "        local payload_end = pkt_len",
            "        if (msg_offset + 8 + msg_len) < payload_end then",
            "            payload_end = msg_offset + 8 + msg_len",
            "        end",
            "        if payload_end < msg_offset + 16 then",
            "            payload_end = msg_offset + 16",
            "        end",
            "        local msg_total = payload_end - msg_offset",
            "",
            "        local subtree = tree:add(",
            '            p_someip, tvb(msg_offset, msg_total), "Arction SOME/IP"',
            "        )",
            "        if malformed_len then",
            "            subtree:add(",
            "                p_someip, tvb(msg_offset + 4, 4),",
            '                string.format("Malformed SOME/IP length: %u (< 8 bytes)", msg_len)',
            "            )",
            (
                '            pinfo.cols.info = '
                'string.format("Malformed SOME/IP (length=%u < 8)", msg_len)'
            ),
            "        end",
            '        subtree:add(f["service_id"], tvb(msg_offset + 0, 2))',
            '        subtree:add(f["method_id"], tvb(msg_offset + 2, 2))',
            '        subtree:add(f["length"], tvb(msg_offset + 4, 4))',
            '        subtree:add(f["client_id"], tvb(msg_offset + 8, 2))',
            '        subtree:add(f["session_id"], tvb(msg_offset + 10, 2))',
            '        subtree:add(f["protocol_version"], tvb(msg_offset + 12, 1))',
            '        subtree:add(f["interface_version"], tvb(msg_offset + 13, 1))',
            '        subtree:add(f["message_type"], tvb(msg_offset + 14, 1))',
            '        subtree:add(f["return_code"], tvb(msg_offset + 15, 1))',
            "",
            "        local offset = msg_offset + 16",
        ]
    )

    if service_dispatches:
        for idx, (svc, disp_lines) in enumerate(service_dispatches):
            kw = "if" if idx == 0 else "elseif"
            cond = (
                f"service_id == 0x{svc.service_id:04X} "
                f"and iface_ver == {svc.major_version}"
            )
            lines.append(f"        {kw} {cond} then")
            for dl in disp_lines:
                lines.append(f"    {dl}")
        lines.append("        else")
        lines.append("            local _ = iface_ver")
        lines.append("        end")
    else:
        lines.append("        local _ = method_id + iface_ver + msg_type + payload_end + offset")

    lines.extend(
        [
            "        if msg_total < 16 then",
            "            break",
            "        end",
            "        msg_offset = msg_offset + msg_total",
            "    end",
            "",
            "    return pkt_len",
            "end",
            "",
        ]
    )

    # Collect unique (protocol, port) bindings sorted deterministically
    endpoints: dict[str, list[int]] = {}
    seen_ports: set[tuple[str, int]] = set()
    for bind in graph.sorted_values(graph.comm_bindings):
        sb = bind.service_binding
        if sb is None:
            continue
        proto = sb.protocol.lower()
        key = (proto, sb.port)
        if key in seen_ports:
            continue
        seen_ports.add(key)
        endpoints.setdefault(proto, []).append(sb.port)

    if endpoints:
        lines.append("do")
        for proto in sorted(endpoints):
            ports = sorted(endpoints[proto])
            lines.append(f'    local tbl = DissectorTable.get("{proto}.port")')
            lines.append("    if tbl then")
            for port in ports:
                lines.append(f"        tbl:add({port}, p_someip)")
            lines.append("    end")
        lines.append("end")
        lines.append("")

    return "\n".join(lines).rstrip() + "\n"


def export_wireshark(graph: ArchitectureGraph, out_dir: Path) -> list[Path]:
    """Export deterministic arction_someip.lua dissector when services exist."""
    if not graph.services:
        return []
    out_dir.mkdir(parents=True, exist_ok=True)
    target = out_dir / "arction_someip.lua"
    target.write_text(render_wireshark_lua(graph), encoding="utf-8")
    return [target]
