"""Deterministic zero-allocation ISO C99 header generator for CAN/CAN-FD and SOME/IP."""

from __future__ import annotations

import re
from pathlib import Path

from arction.core.graph import ArchitectureGraph
from arction.schema.deployment import ServiceBinding
from arction.schema.interfaces import (
    Frame,
    ServiceDatatype,
    ServiceFieldParam,
    ServiceInterface,
    Signal,
)
from arction.schema.topology import NetworkBus

_IDENT_RE = re.compile(r"[^A-Za-z0-9_]+")
_C99_KEYWORDS: frozenset[str] = frozenset(
    {
        "auto",
        "break",
        "case",
        "char",
        "const",
        "continue",
        "default",
        "do",
        "double",
        "else",
        "enum",
        "extern",
        "float",
        "for",
        "goto",
        "if",
        "inline",
        "int",
        "long",
        "register",
        "restrict",
        "return",
        "short",
        "signed",
        "sizeof",
        "static",
        "struct",
        "switch",
        "typedef",
        "union",
        "unsigned",
        "void",
        "volatile",
        "while",
    }
)

_PRIMITIVE_SERVICE_TYPES: dict[str, str] = {
    "bool": "bool",
    "uint8": "uint8_t",
    "uint16": "uint16_t",
    "uint32": "uint32_t",
    "uint64": "uint64_t",
    "int8": "int8_t",
    "int16": "int16_t",
    "int32": "int32_t",
    "int64": "int64_t",
    "float32": "float",
    "float64": "double",
}


def _c_ident(raw: str) -> str:
    """Convert an arbitrary name/ID into a valid ISO C99 identifier fragment."""
    cleaned = _IDENT_RE.sub("_", raw).strip("_")
    if not cleaned:
        return "unknown"
    if cleaned[0].isdigit():
        return f"_{cleaned}"
    if cleaned in _C99_KEYWORDS:
        return f"{cleaned}_val"
    return cleaned


def _bus_slug(bus: NetworkBus) -> str:
    return _c_ident(bus.id.removeprefix("bus:")).lower()


def _raw_c_type(sig: Signal) -> str:
    """Return the C99 raw storage type for a Signal."""
    if sig.datatype == "bool":
        return "bool"
    if sig.datatype == "float32":
        return "float"
    if sig.datatype == "float64":
        return "double"
    if sig.datatype == "enum":
        signed = any(val < 0 for val in sig.values)
        return _int_type_for_bits(sig.bit_length, signed=signed)
    if sig.is_signed:
        return _int_type_for_bits(sig.bit_length, signed=True)
    return _int_type_for_bits(sig.bit_length, signed=False)


def _int_type_for_bits(bit_length: int, *, signed: bool) -> str:
    prefix = "int" if signed else "uint"
    if bit_length <= 8:
        return f"{prefix}8_t"
    if bit_length <= 16:
        return f"{prefix}16_t"
    if bit_length <= 32:
        return f"{prefix}32_t"
    return f"{prefix}64_t"


def _fmt_double(value: float) -> str:
    """Format a Python float as an unambiguous C99 double literal."""
    if value == 0.0:
        return "0.0"
    rendered = repr(float(value))
    if "." not in rendered and "e" not in rendered and "E" not in rendered:
        rendered += ".0"
    return rendered


def _fmt_cycle_ms(cycle_ms: float) -> str:
    if cycle_ms == int(cycle_ms):
        return f"{int(cycle_ms)}U"
    return _fmt_double(cycle_ms)


def _sanitized_comment(text: str) -> str:
    return (
        text.replace("*/", "* /")
        .replace("/*", "/ *")
        .replace("\r", " ")
        .replace("\n", " ")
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


def _render_common_bit_helpers() -> list[str]:
    """Emit static inline C99 bit-packing/unpacking and sign-extension helpers."""
    return [
        "#ifndef ARCTION_BIT_HELPERS_DEFINED",
        "#define ARCTION_BIT_HELPERS_DEFINED",
        "",
        "static inline void arction_pack_intel(",
        "    uint8_t *dst,",
        "    uint16_t start_bit,",
        "    uint8_t bit_len,",
        "    uint64_t val)",
        "{",
        "    uint8_t i;",
        "    for (i = 0U; i < bit_len; ++i) {",
        "        uint16_t bit = (uint16_t)(start_bit + i);",
        "        if (((val >> i) & 1ULL) != 0ULL) {",
        "            dst[bit >> 3U] |= (uint8_t)(1U << (bit & 7U));",
        "        }",
        "    }",
        "}",
        "",
        "static inline uint64_t arction_unpack_intel(",
        "    const uint8_t *src,",
        "    uint16_t start_bit,",
        "    uint8_t bit_len)",
        "{",
        "    uint64_t val = 0ULL;",
        "    uint8_t i;",
        "    for (i = 0U; i < bit_len; ++i) {",
        "        uint16_t bit = (uint16_t)(start_bit + i);",
        "        if (((src[bit >> 3U] >> (bit & 7U)) & 1U) != 0U) {",
        "            val |= (1ULL << i);",
        "        }",
        "    }",
        "    return val;",
        "}",
        "",
        "static inline void arction_pack_motorola(",
        "    uint8_t *dst,",
        "    uint16_t start_bit,",
        "    uint8_t bit_len,",
        "    uint64_t val)",
        "{",
        "    uint16_t bit = start_bit;",
        "    uint8_t i;",
        "    for (i = 0U; i < bit_len; ++i) {",
        "        uint8_t sig_bit = (uint8_t)(bit_len - 1U - i);",
        "        if (((val >> sig_bit) & 1ULL) != 0ULL) {",
        "            dst[bit >> 3U] |= (uint8_t)(1U << (bit & 7U));",
        "        }",
        "        if ((uint8_t)(i + 1U) < bit_len) {",
        "            bit = (uint16_t)(((bit % 8U) == 0U) ? (bit + 15U) : (bit - 1U));",
        "        }",
        "    }",
        "}",
        "",
        "static inline uint64_t arction_unpack_motorola(",
        "    const uint8_t *src,",
        "    uint16_t start_bit,",
        "    uint8_t bit_len)",
        "{",
        "    uint64_t val = 0ULL;",
        "    uint16_t bit = start_bit;",
        "    uint8_t i;",
        "    for (i = 0U; i < bit_len; ++i) {",
        "        uint8_t sig_bit = (uint8_t)(bit_len - 1U - i);",
        "        if (((src[bit >> 3U] >> (bit & 7U)) & 1U) != 0U) {",
        "            val |= (1ULL << sig_bit);",
        "        }",
        "        if ((uint8_t)(i + 1U) < bit_len) {",
        "            bit = (uint16_t)(((bit % 8U) == 0U) ? (bit + 15U) : (bit - 1U));",
        "        }",
        "    }",
        "    return val;",
        "}",
        "",
        "static inline int64_t arction_sign_extend(uint64_t val, uint8_t bit_len)",
        "{",
        "    uint64_t sign_bit = 1ULL << (bit_len - 1U);",
        "    if ((val & sign_bit) != 0ULL) {",
        "        uint64_t mask = (bit_len >= 64U) ? 0ULL : (~0ULL << bit_len);",
        "        uint64_t extended = val | mask;",
        "        int64_t res = 0;",
        "        memcpy(&res, &extended, sizeof(res));",
        "        return res;",
        "    }",
        "    return (int64_t)val;",
        "}",
        "",
        "#endif /* ARCTION_BIT_HELPERS_DEFINED */",
        "",
    ]


def _render_phys_helpers(
    prefix: str,
    sig: Signal,
    field_name: str,
    raw_t: str,
) -> list[str]:
    """Render static inline physical encode/decode helpers for a Signal."""
    lines: list[str] = []
    fn_enc = f"{prefix}_{field_name}_encode"
    fn_dec = f"{prefix}_{field_name}_decode"
    scale_lit = _fmt_double(sig.scale)
    offset_lit = _fmt_double(sig.offset)

    # Encode: double phys -> <raw_t>
    lines.append(f"static inline {raw_t} {fn_enc}(double phys)")
    lines.append("{")
    if sig.datatype == "bool":
        lines.append("    if (phys != phys) { return false; }")
        lines.append(f"    double scaled = (phys - ({offset_lit})) / ({scale_lit});")
        lines.append("    return (scaled != 0.0) ? true : false;")
    elif sig.datatype in {"float32", "float64"}:
        lines.append(f"    double scaled = (phys - ({offset_lit})) / ({scale_lit});")
        lines.append(f"    return ({raw_t})scaled;")
    elif sig.is_signed or (sig.datatype == "enum" and any(v < 0 for v in sig.values)):
        raw_min = -(1 << (sig.bit_length - 1))
        raw_max = (1 << (sig.bit_length - 1)) - 1
        upper_excl = 1 << (sig.bit_length - 1)
        lines.append(f"    if (phys != phys) {{ return ({raw_t})0; }}")
        lines.append(f"    double scaled = (phys - ({offset_lit})) / ({scale_lit});")
        lines.append("    double rounded = (scaled >= 0.0) ? (scaled + 0.5) : (scaled - 0.5);")
        if sig.bit_length == 64:
            lines.append("    if (rounded >= 9223372036854775808.0) {")
            lines.append("        return INT64_MAX;")
            lines.append("    }")
            lines.append("    if (rounded <= -9223372036854775808.0) {")
            lines.append("        return INT64_MIN;")
            lines.append("    }")
        else:
            lines.append(f"    if (rounded >= {_fmt_double(float(upper_excl))}) {{")
            lines.append(f"        return ({raw_t})({raw_max}LL);")
            lines.append("    }")
            lines.append(f"    if (rounded <= {_fmt_double(float(raw_min))}) {{")
            lines.append(f"        return ({raw_t})({raw_min}LL);")
            lines.append("    }")
        lines.append(f"    return ({raw_t})((int64_t)rounded);")
    else:
        raw_max_u = (1 << sig.bit_length) - 1
        lines.append(f"    if (phys != phys) {{ return ({raw_t})0U; }}")
        lines.append(f"    double scaled = (phys - ({offset_lit})) / ({scale_lit});")
        lines.append("    double rounded;")
        lines.append("    if (scaled <= 0.0) {")
        lines.append(f"        return ({raw_t})0U;")
        lines.append("    }")
        lines.append("    rounded = scaled + 0.5;")
        if sig.bit_length == 64:
            lines.append("    if (rounded >= 18446744073709551616.0) {")
            lines.append("        return UINT64_MAX;")
            lines.append("    }")
        else:
            lines.append(f"    if (rounded >= {_fmt_double(float(raw_max_u + 1))}) {{")
            lines.append(f"        return ({raw_t})0x{raw_max_u:X}ULL;")
            lines.append("    }")
        lines.append(f"    return ({raw_t})((uint64_t)rounded);")
    lines.append("}")
    lines.append("")

    # Decode: <raw_t> raw -> double
    lines.append(f"static inline double {fn_dec}({raw_t} raw)")
    lines.append("{")
    if sig.datatype == "bool":
        lines.append(f"    return ((raw ? 1.0 : 0.0) * ({scale_lit})) + ({offset_lit});")
    else:
        lines.append(f"    return (((double)raw) * ({scale_lit})) + ({offset_lit});")
    lines.append("}")
    lines.append("")
    return lines


def _render_enum_typedef(
    enum_prefix_upper: str,
    enum_type_name: str,
    values: dict[int, str],
) -> list[str]:
    """Emit a C99 enum typedef with collision-free prefixed constants."""
    lines: list[str] = ["typedef enum {"]
    used_names: set[str] = set()
    items = sorted(values.items(), key=lambda kv: (kv[0], kv[1]))
    for idx, (val, label) in enumerate(items):
        const_base = f"{enum_prefix_upper}_{_c_ident(label).upper()}"
        const_name = _unique_name(const_base, used_names)
        comma = "," if idx + 1 < len(items) else ""
        lines.append(f"    {const_name} = {val}{comma}")
    lines.append(f"}} {enum_type_name};")
    lines.append("")
    return lines


def _render_frame_section(
    graph: ArchitectureGraph,
    bus_slug: str,
    frame: Frame,
    frm_c: str,
) -> list[str]:
    """Render defines, enums, struct, pack/unpack, and physical helpers for one Frame."""
    lines: list[str] = []
    bus_upper = bus_slug.upper()
    frm_upper = frm_c.upper()
    frm_lower = frm_c.lower()
    prefix = f"arction_{bus_slug}_{frm_lower}"
    macro_prefix = f"ARCTION_{bus_upper}_FRM_{frm_upper}"

    id_suffix = "UL" if frame.is_extended else "U"
    cycle_val = _fmt_cycle_ms(frame.cycle_time_ms) if frame.cycle_time_ms is not None else "0U"

    lines.append(f"/* Frame: {frame.id} ({_sanitized_comment(frame.name)}) */")
    lines.append(f"#define {macro_prefix}_ID 0x{frame.can_id:X}{id_suffix}")
    lines.append(f"#define {macro_prefix}_DLC {frame.dlc}U")
    lines.append(f"#define {macro_prefix}_IS_EXTENDED {1 if frame.is_extended else 0}")
    lines.append(f"#define {macro_prefix}_IS_FD {1 if frame.is_fd else 0}")
    lines.append(f"#define {macro_prefix}_CYCLE_MS {cycle_val}")
    if frame.e2e_protection is not None:
        e2e = frame.e2e_protection
        lines.append(f'#define {macro_prefix}_E2E_PROFILE "{e2e.profile.value}"')
        lines.append(f"#define {macro_prefix}_E2E_DATA_ID 0x{e2e.data_id:X}U")
    lines.append(f"#ifndef ARCTION_FRM_{frm_upper}_ID")
    lines.append(f"#define ARCTION_FRM_{frm_upper}_ID {macro_prefix}_ID")
    lines.append(f"#define ARCTION_FRM_{frm_upper}_DLC {macro_prefix}_DLC")
    lines.append(f"#define ARCTION_FRM_{frm_upper}_IS_EXTENDED {macro_prefix}_IS_EXTENDED")
    lines.append(f"#define ARCTION_FRM_{frm_upper}_IS_FD {macro_prefix}_IS_FD")
    lines.append(f"#define ARCTION_FRM_{frm_upper}_CYCLE_MS {macro_prefix}_CYCLE_MS")
    lines.append("#endif")
    lines.append("")

    # Resolve packed signals sorted deterministically by (start_bit, signal_ref)
    sorted_mappings = sorted(frame.signals, key=lambda m: (m.start_bit, m.signal_ref))
    sig_entries: list[tuple[Signal, int, str, str, str]] = []
    used_fields: set[str] = set()
    for mapping in sorted_mappings:
        sig = graph.signals.get(mapping.signal_ref)
        if sig is None:
            continue
        field_name = _unique_name(_c_ident(sig.name).lower(), used_fields)
        raw_t = _raw_c_type(sig)
        sig_entries.append((sig, mapping.start_bit, mapping.byte_order, field_name, raw_t))

        if sig.values and all(-2147483648 <= k <= 2147483647 for k in sig.values):
            enum_upper = f"ARCTION_{bus_upper}_{frm_upper}_{field_name.upper()}"
            enum_type = f"{prefix}_{field_name}_e"
            lines.extend(_render_enum_typedef(enum_upper, enum_type, sig.values))

    # Typed struct
    struct_t = f"{prefix}_t"
    lines.append("typedef struct {")
    if sig_entries:
        for sig, _start_bit, _byte_order, field_name, raw_t in sig_entries:
            comment = f" /* {sig.id} */"
            lines.append(f"    {raw_t} {field_name};{comment}")
    else:
        lines.append("    uint8_t _reserved;")
    lines.append(f"}} {struct_t};")
    lines.append("")

    # Pack function (uses bus-namespaced DLC macro to prevent cross-bus collisions)
    lines.append(
        f"static inline int {prefix}_pack("
        f"uint8_t *dst, size_t dst_len, const {struct_t} *src)"
    )
    lines.append("{")
    if frame.dlc > 0:
        lines.append(
            f"    if (dst == NULL || src == NULL || "
            f"dst_len < (size_t){macro_prefix}_DLC) {{"
        )
        lines.append("        return -1;")
        lines.append("    }")
        lines.append(f"    memset(dst, 0, (size_t){macro_prefix}_DLC);")
    else:
        lines.append("    if (dst == NULL || src == NULL) {")
        lines.append("        return -1;")
        lines.append("    }")
        lines.append("    (void)dst_len;")

    if not sig_entries:
        lines.append("    (void)src;")
    else:
        for sig, start_bit, byte_order, field_name, _raw_t in sig_entries:
            pack_fn = "arction_pack_intel" if byte_order == "intel" else "arction_pack_motorola"
            lines.append("    {")
            if sig.datatype == "bool":
                lines.append(
                    f"        uint64_t raw = src->{field_name} ? 1ULL : 0ULL;"
                )
            elif sig.datatype == "float32":
                lines.append("        uint32_t fbits = 0U;")
                lines.append("        uint64_t raw;")
                lines.append(f"        memcpy(&fbits, &src->{field_name}, sizeof(fbits));")
                lines.append("        raw = (uint64_t)fbits;")
            elif sig.datatype == "float64":
                lines.append("        uint64_t raw = 0ULL;")
                lines.append(f"        memcpy(&raw, &src->{field_name}, sizeof(raw));")
            elif sig.is_signed or (sig.datatype == "enum" and any(v < 0 for v in sig.values)):
                lines.append(f"        int64_t sval = (int64_t)src->{field_name};")
                lines.append("        uint64_t raw = 0ULL;")
                lines.append("        memcpy(&raw, &sval, sizeof(raw));")
                if sig.bit_length < 64:
                    mask = (1 << sig.bit_length) - 1
                    lines.append(f"        raw &= 0x{mask:X}ULL;")
            else:
                lines.append(f"        uint64_t raw = (uint64_t)src->{field_name};")
                if sig.bit_length < 64:
                    mask = (1 << sig.bit_length) - 1
                    lines.append(f"        raw &= 0x{mask:X}ULL;")
            lines.append(f"        {pack_fn}(dst, {start_bit}U, {sig.bit_length}U, raw);")
            lines.append("    }")
    lines.append(f"    return (int){macro_prefix}_DLC;")
    lines.append("}")
    lines.append("")

    # Unpack function
    lines.append(
        f"static inline int {prefix}_unpack("
        f"{struct_t} *dst, const uint8_t *src, size_t src_len)"
    )
    lines.append("{")
    if frame.dlc > 0:
        lines.append(
            f"    if (dst == NULL || src == NULL || "
            f"src_len < (size_t){macro_prefix}_DLC) {{"
        )
    else:
        lines.append("    if (dst == NULL || src == NULL) {")
    lines.append("        return -1;")
    lines.append("    }")
    if frame.dlc == 0:
        lines.append("    (void)src_len;")
    lines.append("    memset(dst, 0, sizeof(*dst));")

    if not sig_entries:
        lines.append("    (void)src;")
    else:
        for sig, start_bit, byte_order, field_name, raw_t in sig_entries:
            unpack_fn = (
                "arction_unpack_intel" if byte_order == "intel" else "arction_unpack_motorola"
            )
            lines.append("    {")
            lines.append(
                f"        uint64_t raw = {unpack_fn}(src, {start_bit}U, {sig.bit_length}U);"
            )
            if sig.datatype == "bool":
                lines.append(f"        dst->{field_name} = ((raw & 1ULL) != 0ULL);")
            elif sig.datatype == "float32":
                lines.append("        uint32_t fbits = (uint32_t)raw;")
                lines.append(f"        memcpy(&dst->{field_name}, &fbits, sizeof(fbits));")
            elif sig.datatype == "float64":
                lines.append(
                    f"        memcpy(&dst->{field_name}, &raw, sizeof(dst->{field_name}));"
                )
            elif sig.is_signed or (sig.datatype == "enum" and any(v < 0 for v in sig.values)):
                lines.append(
                    f"        int64_t sval = arction_sign_extend(raw, {sig.bit_length}U);"
                )
                lines.append(f"        dst->{field_name} = ({raw_t})sval;")
            else:
                lines.append(f"        dst->{field_name} = ({raw_t})raw;")
            lines.append("    }")
    lines.append("    return 0;")
    lines.append("}")
    lines.append("")

    # Physical value encode/decode helpers
    for sig, _start_bit, _byte_order, field_name, raw_t in sig_entries:
        lines.extend(_render_phys_helpers(prefix, sig, field_name, raw_t))

    return lines


def render_bus_c_header(
    graph: ArchitectureGraph,
    bus: NetworkBus,
    *,
    bus_slug: str | None = None,
) -> str:
    """Render a deterministic zero-allocation ISO C99 header for a CAN/CAN-FD bus."""
    slug = bus_slug if bus_slug is not None else _bus_slug(bus)
    guard = f"ARCTION_{slug.upper()}_H"

    frames_by_id: dict[str, Frame] = {}
    for bind in graph.frame_bindings_by_bus.get(bus.id, []):
        fb = bind.frame_binding
        if fb is None:
            continue
        frame = graph.frames.get(fb.frame_ref)
        if frame is not None:
            frames_by_id[frame.id] = frame

    sorted_frames = sorted(
        frames_by_id.values(),
        key=lambda f: (f.can_id, f.is_extended, f.id),
    )

    safe_bus_name = _sanitized_comment(bus.name)
    lines: list[str] = [
        f"/* Auto-generated by Arction C99 header exporter for bus {bus.id} ({safe_bus_name}). */",
        f"#ifndef {guard}",
        f"#define {guard}",
        "",
        "#include <stdbool.h>",
        "#include <stddef.h>",
        "#include <stdint.h>",
        "#include <string.h>",
        "",
        "#ifdef __cplusplus",
        'extern "C" {',
        "#endif",
        "",
        f"#define ARCTION_BUS_{slug.upper()}_BITRATE_KBPS {bus.bitrate_kbps}U",
    ]
    if bus.data_bitrate_kbps is not None:
        lines.append(
            f"#define ARCTION_BUS_{slug.upper()}_DATA_BITRATE_KBPS {bus.data_bitrate_kbps}U"
        )
    lines.append("")

    lines.extend(_render_common_bit_helpers())

    used_frame_names: set[str] = set()
    for frame in sorted_frames:
        frm_c = _unique_name(_c_ident(frame.name), used_frame_names)
        lines.extend(_render_frame_section(graph, slug, frame, frm_c))

    lines.extend(
        [
            "#ifdef __cplusplus",
            "}",
            "#endif",
            "",
            f"#endif /* {guard} */",
            "",
        ]
    )
    return "\n".join(lines)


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
            # Break any cycle deterministically by name
            ready = [min(remaining)]
        for name in ready:
            ordered.append(by_name[name])
            remaining.remove(name)
    return ordered


def _render_c_field_decl(
    param: ServiceFieldParam,
    dt_c_names: dict[str, str],
    used_names: set[str],
) -> str:
    fname = _unique_name(_c_ident(param.name).lower(), used_names)
    if param.type == "string":
        return f"    char {fname}[ARCTION_SVC_MAX_STRING_LEN];"
    prim = _PRIMITIVE_SERVICE_TYPES.get(param.type)
    if prim is not None:
        return f"    {prim} {fname};"
    dt_c = dt_c_names.get(param.type)
    if dt_c is not None:
        return f"    {dt_c} {fname};"
    return f"    uint8_t {fname}; /* unmapped type: {_sanitized_comment(param.type)} */"


def _render_param_struct(
    struct_name: str,
    params: list[ServiceFieldParam],
    dt_c_names: dict[str, str],
) -> list[str]:
    lines: list[str] = ["typedef struct {"]
    if params:
        used: set[str] = set()
        for param in params:
            lines.append(_render_c_field_decl(param, dt_c_names, used))
    else:
        lines.append("    uint8_t _reserved;")
    lines.append(f"}} {struct_name};")
    lines.append("")
    return lines


def _render_service_section(
    svc: ServiceInterface,
    svc_c: str,
    bindings: list[ServiceBinding],
) -> list[str]:
    lines: list[str] = []
    svc_upper = svc_c.upper()
    svc_lower = svc_c.lower()

    lines.append(f"/* Service: {svc.id} ({_sanitized_comment(svc.name)}) */")
    lines.append(f"#define ARCTION_SVC_{svc_upper}_ID 0x{svc.service_id:04X}U")
    lines.append(f"#define ARCTION_SVC_{svc_upper}_MAJOR_VERSION {svc.major_version}U")
    lines.append(f"#define ARCTION_SVC_{svc_upper}_MINOR_VERSION {svc.minor_version}UL")

    if bindings:
        primary = bindings[0]
        lines.append(f"#define ARCTION_SVC_{svc_upper}_VLAN_ID {primary.vlan_id}U")
        lines.append(f"#define ARCTION_SVC_{svc_upper}_PORT {primary.port}U")
        lines.append(f'#define ARCTION_SVC_{svc_upper}_PROTOCOL "{primary.protocol}"')
        for idx, sb in enumerate(bindings):
            if idx == 0 and len(bindings) == 1:
                continue
            lines.append(
                f"#define ARCTION_SVC_{svc_upper}_BINDING_{idx}_VLAN_ID {sb.vlan_id}U"
            )
            lines.append(f"#define ARCTION_SVC_{svc_upper}_BINDING_{idx}_PORT {sb.port}U")
            lines.append(
                f'#define ARCTION_SVC_{svc_upper}_BINDING_{idx}_PROTOCOL "{sb.protocol}"'
            )
    lines.append("")

    # ServiceDatatypes in topological order
    dt_c_names: dict[str, str] = {}
    used_dt_names: set[str] = set()
    for dt in _topo_sort_datatypes(svc.datatypes):
        dt_slug = _unique_name(_c_ident(dt.name).lower(), used_dt_names)
        dt_c_type = f"arction_svc_{svc_lower}_{dt_slug}_t"
        dt_c_names[dt.name] = dt_c_type

        if dt.kind == "enum":
            if dt.values and all(-2147483648 <= k <= 2147483647 for k in dt.values):
                enum_upper = f"ARCTION_SVC_{svc_upper}_{dt_slug.upper()}"
                lines.extend(_render_enum_typedef(enum_upper, dt_c_type, dt.values))
            else:
                lines.append(f"typedef uint32_t {dt_c_type};")
                lines.append("")
        elif dt.kind == "array":
            elem = dt.element_type or "uint8"
            lines.append("typedef struct {")
            lines.append("    uint16_t length;")
            if elem == "string":
                lines.append(
                    "    char items[ARCTION_SVC_MAX_ARRAY_LEN][ARCTION_SVC_MAX_STRING_LEN];"
                )
            elif elem in _PRIMITIVE_SERVICE_TYPES:
                lines.append(
                    f"    {_PRIMITIVE_SERVICE_TYPES[elem]} items[ARCTION_SVC_MAX_ARRAY_LEN];"
                )
            elif elem in dt_c_names:
                lines.append(f"    {dt_c_names[elem]} items[ARCTION_SVC_MAX_ARRAY_LEN];")
            else:
                lines.append(
                    f"    uint8_t items[ARCTION_SVC_MAX_ARRAY_LEN]; "
                    f"/* unmapped element_type: {_sanitized_comment(elem)} */"
                )
            lines.append(f"}} {dt_c_type};")
            lines.append("")
        else:
            lines.extend(_render_param_struct(dt_c_type, dt.fields, dt_c_names))

    # Methods sorted by (method_id, name)
    used_method_names: set[str] = set()
    for method in sorted(svc.methods, key=lambda m: (m.method_id, m.name)):
        m_slug = _unique_name(_c_ident(method.name).lower(), used_method_names)
        m_upper = m_slug.upper()
        lines.append(
            f"#define ARCTION_SVC_{svc_upper}_METHOD_{m_upper}_ID 0x{method.method_id:04X}U"
        )
        lines.append("")
        lines.extend(
            _render_param_struct(
                f"arction_svc_{svc_lower}_{m_slug}_in_t",
                method.inputs,
                dt_c_names,
            )
        )
        if not method.fire_and_forget or method.outputs:
            lines.extend(
                _render_param_struct(
                    f"arction_svc_{svc_lower}_{m_slug}_out_t",
                    method.outputs,
                    dt_c_names,
                )
            )

    # Events sorted by (event_id, name)
    used_event_names: set[str] = set()
    for event in sorted(svc.events, key=lambda e: (e.event_id, e.name)):
        e_slug = _unique_name(_c_ident(event.name).lower(), used_event_names)
        e_upper = e_slug.upper()
        lines.append(
            f"#define ARCTION_SVC_{svc_upper}_EVENT_{e_upper}_ID 0x{event.event_id:04X}U"
        )
        lines.append(
            f"#define ARCTION_SVC_{svc_upper}_EVENT_{e_upper}_EVENTGROUP_ID "
            f"0x{event.eventgroup_id:04X}U"
        )
        lines.append("")
        lines.extend(
            _render_param_struct(
                f"arction_svc_{svc_lower}_{e_slug}_t",
                event.payload,
                dt_c_names,
            )
        )

    # Fields sorted by name
    used_field_names: set[str] = set()
    for fld in sorted(svc.fields, key=lambda f: f.name):
        f_slug = _unique_name(_c_ident(fld.name).lower(), used_field_names)
        f_upper = f_slug.upper()
        lines.append(
            f"#define ARCTION_SVC_{svc_upper}_FIELD_{f_upper}_HAS_GETTER "
            f"{1 if fld.has_getter else 0}"
        )
        lines.append(
            f"#define ARCTION_SVC_{svc_upper}_FIELD_{f_upper}_HAS_SETTER "
            f"{1 if fld.has_setter else 0}"
        )
        lines.append(
            f"#define ARCTION_SVC_{svc_upper}_FIELD_{f_upper}_HAS_NOTIFIER "
            f"{1 if fld.has_notifier else 0}"
        )
        lines.append("")
        lines.extend(
            _render_param_struct(
                f"arction_svc_{svc_lower}_field_{f_slug}_t",
                [ServiceFieldParam(name="value", type=fld.type)],
                dt_c_names,
            )
        )

    return lines


def render_services_c_header(graph: ArchitectureGraph) -> str:
    """Render a deterministic zero-allocation ISO C99 header for SOME/IP services."""
    guard = "ARCTION_SERVICES_H"
    bindings_by_svc: dict[str, list[ServiceBinding]] = {}
    for bind in graph.sorted_values(graph.comm_bindings):
        sb = bind.service_binding
        if sb is not None:
            bindings_by_svc.setdefault(sb.service_ref, []).append(sb)

    lines: list[str] = [
        "/* Auto-generated by Arction C99 header exporter for SOA / SOME/IP services. */",
        f"#ifndef {guard}",
        f"#define {guard}",
        "",
        "#include <stdbool.h>",
        "#include <stddef.h>",
        "#include <stdint.h>",
        "",
        "#ifdef __cplusplus",
        'extern "C" {',
        "#endif",
        "",
        "#ifndef ARCTION_SVC_MAX_STRING_LEN",
        "#define ARCTION_SVC_MAX_STRING_LEN 128U",
        "#endif",
        "",
        "#ifndef ARCTION_SVC_MAX_ARRAY_LEN",
        "#define ARCTION_SVC_MAX_ARRAY_LEN 64U",
        "#endif",
        "",
        f"#define ARCTION_SERVICES_COUNT {len(graph.services)}U",
        "",
        "/* Standard 16-byte SOME/IP message header (network byte order / big-endian). */",
        "#define ARCTION_SOMEIP_HEADER_SIZE 16U",
        "",
        "typedef struct {",
        "    uint16_t service_id;",
        "    uint16_t method_id;",
        "    uint32_t length;",
        "    uint16_t client_id;",
        "    uint16_t session_id;",
        "    uint8_t protocol_version;",
        "    uint8_t interface_version;",
        "    uint8_t message_type;",
        "    uint8_t return_code;",
        "} arction_someip_header_t;",
        "",
        "static inline int arction_someip_pack_header(",
        "    uint8_t *dst,",
        "    size_t dst_size,",
        "    const arction_someip_header_t *hdr",
        ") {",
        "    if (dst == NULL || hdr == NULL || dst_size < ARCTION_SOMEIP_HEADER_SIZE) {",
        "        return -1;",
        "    }",
        "    dst[0] = (uint8_t)((hdr->service_id >> 8) & 0xFFU);",
        "    dst[1] = (uint8_t)(hdr->service_id & 0xFFU);",
        "    dst[2] = (uint8_t)((hdr->method_id >> 8) & 0xFFU);",
        "    dst[3] = (uint8_t)(hdr->method_id & 0xFFU);",
        "    dst[4] = (uint8_t)((hdr->length >> 24) & 0xFFU);",
        "    dst[5] = (uint8_t)((hdr->length >> 16) & 0xFFU);",
        "    dst[6] = (uint8_t)((hdr->length >> 8) & 0xFFU);",
        "    dst[7] = (uint8_t)(hdr->length & 0xFFU);",
        "    dst[8] = (uint8_t)((hdr->client_id >> 8) & 0xFFU);",
        "    dst[9] = (uint8_t)(hdr->client_id & 0xFFU);",
        "    dst[10] = (uint8_t)((hdr->session_id >> 8) & 0xFFU);",
        "    dst[11] = (uint8_t)(hdr->session_id & 0xFFU);",
        "    dst[12] = hdr->protocol_version;",
        "    dst[13] = hdr->interface_version;",
        "    dst[14] = hdr->message_type;",
        "    dst[15] = hdr->return_code;",
        "    return (int)ARCTION_SOMEIP_HEADER_SIZE;",
        "}",
        "",
        "static inline int arction_someip_unpack_header(",
        "    arction_someip_header_t *hdr,",
        "    const uint8_t *src,",
        "    size_t src_size",
        ") {",
        "    if (hdr == NULL || src == NULL || src_size < ARCTION_SOMEIP_HEADER_SIZE) {",
        "        return -1;",
        "    }",
        "    hdr->service_id = (uint16_t)(((uint16_t)src[0] << 8) | (uint16_t)src[1]);",
        "    hdr->method_id = (uint16_t)(((uint16_t)src[2] << 8) | (uint16_t)src[3]);",
        "    hdr->length = ((uint32_t)src[4] << 24) | ((uint32_t)src[5] << 16)",
        "                | ((uint32_t)src[6] << 8) | (uint32_t)src[7];",
        "    hdr->client_id = (uint16_t)(((uint16_t)src[8] << 8) | (uint16_t)src[9]);",
        "    hdr->session_id = (uint16_t)(((uint16_t)src[10] << 8) | (uint16_t)src[11]);",
        "    hdr->protocol_version = src[12];",
        "    hdr->interface_version = src[13];",
        "    hdr->message_type = src[14];",
        "    hdr->return_code = src[15];",
        "    return 0;",
        "}",
        "",
    ]

    if not graph.services:
        lines.append("typedef int arction_services_empty_guard_t;")
        lines.append("")
    else:
        sorted_services = sorted(
            graph.services.values(),
            key=lambda s: (s.service_id, s.major_version, s.id),
        )
        used_svc_names: set[str] = set()
        for svc in sorted_services:
            svc_c = _unique_name(_c_ident(svc.name), used_svc_names)
            lines.extend(
                _render_service_section(svc, svc_c, bindings_by_svc.get(svc.id, []))
            )

    lines.extend(
        [
            "#ifdef __cplusplus",
            "}",
            "#endif",
            "",
            f"#endif /* {guard} */",
            "",
        ]
    )
    return "\n".join(lines)


def export_c_headers(graph: ArchitectureGraph, out_dir: Path) -> list[Path]:
    """Export deterministic ISO C99 headers for CAN/CAN-FD buses and SOME/IP services."""
    out_dir.mkdir(parents=True, exist_ok=True)
    written: list[Path] = []

    used_bus_slugs: set[str] = {"services"} if graph.services else set()
    for bus in graph.sorted_values(graph.buses):
        if bus.bus_type not in {"CAN", "CAN_FD", "LIN"}:
            continue
        slug = _unique_name(_bus_slug(bus), used_bus_slugs)
        target = out_dir / f"arction_{slug}.h"
        target.write_text(render_bus_c_header(graph, bus, bus_slug=slug), encoding="utf-8")
        written.append(target)

    if graph.services:
        svc_target = out_dir / "arction_services.h"
        svc_target.write_text(render_services_c_header(graph), encoding="utf-8")
        written.append(svc_target)

    return written
