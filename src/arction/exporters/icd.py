"""Deterministic Jinja2-based Markdown & HTML Interface Control Document (ICD) exporter."""
# ruff: noqa: E501

from __future__ import annotations

import html
import re
from dataclasses import dataclass
from pathlib import Path

from jinja2 import Environment

from arction.core.design import expand_design_traces
from arction.core.graph import ArchitectureGraph
from arction.core.loader import is_native_architecture_schema
from arction.drc.network import BusLoadResult, compute_bus_loads
from arction.schema.deployment import SignalRouting
from arction.schema.functional import FunctionalChain, LogicalComponent
from arction.schema.interfaces import Frame, ServiceInterface, Signal
from arction.schema.topology import ECU, FuseChannel, NetworkBus

_ICD_TEMPLATE = """\
# Interface Control Document — {{ project_name }}
{% if scope_label %}
> **Scope:** {{ scope_label }}
{% endif %}

## 1. Architecture Summary

| Metric | Count |
| :--- | ---: |
| Requirements | {{ counts.requirements }} |
| Logical Components | {{ counts.components }} |
| Functional Chains | {{ counts.chains }} |
| Signals | {{ counts.signals }} |
| Frames / PDUs | {{ counts.frames }} |
| SOA Services | {{ counts.services }} |
| ECUs | {{ counts.ecus }} |
| Networks | {{ counts.buses }} |
| Fuse Channels | {{ counts.fuse_channels }} |

## 2. Bus Load Summary

{% if bus_loads -%}
| Bus ID | Name | Type | Frames | Estimated Load | Warn / Error Threshold |
| :--- | :--- | :--- | ---: | ---: | ---: |
{% for bl in bus_loads -%}
| `{{ bl.bus_id }}` | {{ bl.bus_name | md_escape }} | {{ bl.bus_type }} | {{ bl.frame_count }} | {{ "%.2f"|format(bl.load_percent) }}% | {{ "%.0f"|format(bl.warn_threshold * 100) }}% / {{ "%.0f"|format(bl.error_threshold * 100) }}% |
{% endfor -%}
{% else -%}
_No CAN/CAN-FD/LIN buses in scope._
{% endif %}

## 3. CAN / CAN-FD / LIN Frame & Signal Matrix

{% if bus_sections -%}
{% for sec in bus_sections -%}
### Bus `{{ sec.bus.id }}` ({{ sec.bus.name | md_escape }} — {{ sec.bus.bus_type }}, {{ "%g"|format(sec.bus.effective_bitrate_kbps) }} kbps{% if sec.bus.effective_data_bitrate_kbps %} / {{ "%g"|format(sec.bus.effective_data_bitrate_kbps) }} kbps data{% endif %})

{% for row in sec.frames -%}
#### `{{ row.frame.id }}` — {{ row.frame.name | md_escape }} (`0x{{ "%X"|format(row.frame.can_id) }}`, DLC {{ row.frame.dlc }}, {{ row.frame.send_type }} {{ "%g"|format(row.frame.effective_period_ms()) }} ms)

- **TX ECU:** `{{ row.tx_ecu }}`
- **RX ECUs:** {% if row.rx_ecus %}{{ row.rx_ecus | map('format_code') | join(', ') }}{% else %}_none_{% endif %}
- **ASIL:** `{{ row.frame.asil.value }}`{% if row.frame.e2e_protection %} · **E2E:** `{{ row.frame.e2e_protection.profile.value }}` (DataID `0x{{ "%X"|format(row.frame.e2e_protection.data_id) }}`){% endif %}

| Signal ID | Name | Start Bit | Len | Order | Type | Scale / Offset | Range | Unit | ASIL | E2E | Values |
| :--- | :--- | ---: | ---: | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
{% for sr in row.signals -%}
| `{{ sr.signal.id }}` | {{ sr.signal.name | md_escape }} | {{ sr.start_bit }} | {{ sr.signal.bit_length }} | {{ sr.byte_order }} | {{ sr.signal.datatype }} | {{ "%g"|format(sr.signal.scale) }} / {{ "%g"|format(sr.signal.offset) }} | {{ sr.range_str }} | {{ (sr.signal.unit or "-") | md_escape }} | {{ sr.signal.asil.value }} | {{ sr.signal.e2e_profile.value }} | {{ sr.enum_str | md_escape }} |
{% endfor %}

{% endfor -%}
{% endfor -%}
{% else -%}
_No bound frames in scope._
{% endif %}

## 4. SOA / SOME/IP Service Catalog

{% if service_rows -%}
| Service ID | Name | SOME/IP ID | Version | Provider | Consumers | Bus / VLAN | Endpoint | Operations | ASIL |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
{% for sr in service_rows -%}
| `{{ sr.service.id }}` | {{ sr.service.name | md_escape }} | `0x{{ "%04X"|format(sr.service.service_id) }}` | {{ sr.service.major_version }}.{{ sr.service.minor_version }} | `{{ sr.provider }}` | {{ sr.consumers | map('format_code') | join(', ') }} | `{{ sr.bus_id }}` (VLAN {{ sr.vlan_id }}) | {{ sr.protocol }}:{{ sr.port }} | {{ sr.ops_summary | md_escape }} | {{ sr.service.asil.value }} |
{% endfor -%}
{% else -%}
_No SOA service bindings in scope._
{% endif %}

{% if is_schema_1_2 -%}
## 5. Hardware I/O Allocations

{% if io_allocation_rows -%}
| Allocation ID | ECU | Channel | Type | Logical Port |
| :--- | :--- | :--- | :--- | :--- |
{% for io in io_allocation_rows -%}
| `{{ io.id }}` | `{{ io.ecu_ref }}` | `{{ io.channel }}` | {{ io.channel_type.value }} | `{{ io.port_ref }}` |
{% endfor -%}
{% else -%}
_No hardware I/O allocations in scope._
{% endif %}
{% else -%}
## 5. ECU Connector Pinouts

{% if pinout_rows -%}
| ECU | Connector | Pin | Physical Role | Logical Ref | Load (A) | Pin Limit (A) |
| :--- | :--- | :--- | :--- | :--- | ---: | ---: |
{% for pr in pinout_rows -%}
| `{{ pr.ecu_id }}` | `{{ pr.connector_id }}` | `{{ pr.pin | md_escape }}` | {{ pr.role }} | `{{ pr.logical_ref }}` | {{ pr.load_str }} | {{ pr.limit_str }} |
{% endfor -%}
{% else -%}
_No pinout mappings in scope._
{% endif %}
{% endif %}

## 6. Power Distribution Budget

{% if power_rows -%}
| Fuse Channel | Name | Rated (A) | Derated Limit (A) | Allocated Load (A) | Utilization | Wake | Consumers |
| :--- | :--- | ---: | ---: | ---: | ---: | :---: | :--- |
{% for pwr in power_rows -%}
| `{{ pwr.channel.id }}` | {{ pwr.channel.name | md_escape }} | {{ "%g"|format(pwr.channel.rated_current_a) }} | {{ "%g"|format(pwr.derated_limit_a) }} | {{ "%g"|format(pwr.allocated_a) }} | {{ "%.1f%%"|format(pwr.utilization_pct) if pwr.utilization_pct is not none else "N/A" }} | {{ "Yes" if pwr.channel.wake_capable else "No" }} | {{ pwr.consumers or "-" }} |
{% endfor -%}
{% else -%}
_No fuse channels in scope._
{% endif %}

## 7. ASPICE Requirement Traceability Matrix

{% if req_rows -%}
| Requirement ID | Title | ASIL | Linked Architecture Entities |
| :--- | :--- | :--- | :--- |
{% for rr in req_rows -%}
| `{{ rr.req_id }}` | {{ rr.title | md_escape }} | {{ rr.asil }} | {{ rr.entities | map('format_code') | join(', ') if rr.entities else "_unlinked_" }} |
{% endfor -%}
{% else -%}
_No requirements in scope._
{% endif %}

## 8. Functional Chains, Components & Gateway Routing
{% if chain_rows %}
### Functional Chains

| Chain ID | Name | ASIL | Budget (ms) | Standby | Steps |
| :--- | :--- | :--- | ---: | :---: | ---: |
{% for ch in chain_rows -%}
| `{{ ch.id }}` | {{ ch.name | md_escape }} | {{ ch.asil.value }} | {{ "%g"|format(ch.e2e_latency_budget_ms) }} | {{ "Yes" if ch.active_in_standby else "No" }} | {{ ch.steps | length }} |
{% endfor -%}
{% endif %}
{% if component_rows %}
### Logical Components

| Component ID | Name | ASIL | Period (ms) | Inputs | Outputs |
| :--- | :--- | :--- | ---: | ---: | ---: |
{% for comp in component_rows -%}
| `{{ comp.id }}` | {{ comp.name | md_escape }} | {{ comp.asil.value }} | {{ "%g"|format(comp.period_ms) if comp.period_ms is not none else "-" }} | {{ comp.inputs | length }} | {{ comp.outputs | length }} |
{% endfor -%}
{% endif %}
{% if routing_rows %}
### Gateway Signal Routings

| Routing ID | Gateway ECU | Source Bus | Target Bus | Signal / Frame | Latency (ms) | ASIL |
| :--- | :--- | :--- | :--- | :--- | ---: | :--- |
{% for rt in routing_rows -%}
| `{{ rt.id }}` | `{{ rt.gateway_ecu_ref }}` | `{{ rt.source_bus_ref }}` | `{{ rt.target_bus_ref }}` | `{{ rt.signal_ref or rt.frame_ref }}` | {{ "%g"|format(rt.latency_ms) }} | {{ rt.asil.value }} |
{% endfor -%}
{% endif %}
{% if not chain_rows and not component_rows and not routing_rows -%}
_No functional chains, components, or gateway routings in scope._
{% endif %}
{% if cables %}
## 9. Physical Ethernet links

{% if is_schema_1_2 -%}
| Cable | Endpoint A | Endpoint B | Speed (Mbps) |
| :--- | :--- | :--- | ---: |
{% for cable in cables -%}
| `{{ cable.id }}` | `{{ cable.a.ecu_ref }}.{{ cable.a.port }}` | `{{ cable.b.ecu_ref }}.{{ cable.b.port }}` | {{ cable.speed_mbps }} |
{% endfor -%}
{% else -%}
| Cable | Endpoint A | Endpoint B | Speed (Mbps) | Harness |
| :--- | :--- | :--- | ---: | :--- |
{% for cable in cables -%}
| `{{ cable.id }}` | `{{ cable.a.ecu_ref }}.{{ cable.a.port }}` | `{{ cable.b.ecu_ref }}.{{ cable.b.port }}` | {{ cable.speed_mbps }} | {{ cable.harness_ref or 'Unassigned' }} |
{% endfor -%}
{% endif %}
{% endif %}
"""


@dataclass(frozen=True)
class _SignalRow:
    signal: Signal
    start_bit: int
    byte_order: str
    range_str: str
    enum_str: str


@dataclass(frozen=True)
class _FrameRow:
    frame: Frame
    tx_ecu: str
    rx_ecus: list[str]
    signals: list[_SignalRow]


@dataclass(frozen=True)
class _BusSection:
    bus: NetworkBus
    frames: list[_FrameRow]


@dataclass(frozen=True)
class _ServiceRow:
    service: ServiceInterface
    provider: str
    consumers: list[str]
    bus_id: str
    vlan_id: int
    protocol: str
    port: int
    ops_summary: str


@dataclass(frozen=True)
class _PinoutRow:
    ecu_id: str
    connector_id: str
    pin: str
    role: str
    logical_ref: str
    load_str: str
    limit_str: str


@dataclass(frozen=True)
class _PowerRow:
    channel: FuseChannel
    derated_limit_a: float
    allocated_a: float
    utilization_pct: float | None
    consumers: str


@dataclass(frozen=True)
class _ReqRow:
    req_id: str
    title: str
    asil: str
    entities: list[str]


def _format_code(val: str) -> str:
    return f"`{val}`"


def _md_escape(val: str) -> str:
    return val.replace("|", "\\|").replace("\r", " ").replace("\n", " ")


def render_icd_markdown(
    graph: ArchitectureGraph,
    *,
    scope_label: str = "",
) -> str:
    """Render a deterministic Markdown Interface Control Document from `graph`."""
    env = Environment(autoescape=False, trim_blocks=False, lstrip_blocks=False)
    env.filters["format_code"] = _format_code
    env.filters["md_escape"] = _md_escape
    template = env.from_string(_ICD_TEMPLATE)

    bus_loads: list[BusLoadResult] = [
        res for _, res in sorted(compute_bus_loads(graph).items())
    ]

    bus_sections: list[_BusSection] = []
    for bus in graph.sorted_values(graph.buses):
        bindings = graph.frame_bindings_by_bus.get(bus.id, [])
        if not bindings:
            continue
        frame_rows: list[_FrameRow] = []
        for bind in bindings:
            fb = bind.frame_binding
            if fb is None:
                continue
            frm = graph.frames.get(fb.frame_ref)
            if frm is None:
                continue
            sig_rows: list[_SignalRow] = []
            for m in sorted(frm.signals, key=lambda x: (x.start_bit, x.signal_ref)):
                sig = graph.signals.get(m.signal_ref)
                if sig is None:
                    continue
                if sig.min is not None and sig.max is not None:
                    rstr = f"[{sig.min:g}, {sig.max:g}]"
                elif sig.min is not None:
                    rstr = f"[{sig.min:g}, +inf)"
                elif sig.max is not None:
                    rstr = f"(-inf, {sig.max:g}]"
                else:
                    rstr = "-"
                enum_str = (
                    ", ".join(f"{k}={v}" for k, v in sorted(sig.values.items()))
                    if sig.values
                    else "-"
                )
                sig_rows.append(
                    _SignalRow(
                        signal=sig,
                        start_bit=m.start_bit,
                        byte_order=m.byte_order,
                        range_str=rstr,
                        enum_str=enum_str,
                    )
                )
            frame_rows.append(
                _FrameRow(
                    frame=frm,
                    tx_ecu=fb.tx_ecu_ref,
                    rx_ecus=sorted(fb.rx_ecu_refs),
                    signals=sig_rows,
                )
            )
        frame_rows.sort(key=lambda r: (r.frame.can_id, r.frame.id))
        bus_sections.append(_BusSection(bus=bus, frames=frame_rows))

    service_rows: list[_ServiceRow] = []
    for bind in graph.sorted_values(graph.comm_bindings):
        sb = bind.service_binding
        if sb is None:
            continue
        svc = graph.services.get(sb.service_ref)
        if svc is None:
            continue
        ops_parts: list[str] = []
        if svc.methods:
            ops_parts.append(
                "Methods: "
                + ", ".join(
                    f"{m.name}(0x{m.method_id:04X})"
                    for m in sorted(svc.methods, key=lambda x: (x.method_id, x.name))
                )
            )
        if svc.events:
            ops_parts.append(
                "Events: "
                + ", ".join(
                    f"{e.name}(0x{e.event_id:04X})"
                    for e in sorted(svc.events, key=lambda x: (x.event_id, x.name))
                )
            )
        if svc.fields:
            ops_parts.append(
                "Fields: "
                + ", ".join(f"{f.name}:{f.type}" for f in sorted(svc.fields, key=lambda x: x.name))
            )
        service_rows.append(
            _ServiceRow(
                service=svc,
                provider=sb.provider_ecu_ref,
                consumers=sorted(sb.consumer_ecu_refs),
                bus_id=sb.bus_ref,
                vlan_id=sb.vlan_id,
                protocol=sb.protocol,
                port=sb.port,
                ops_summary="; ".join(ops_parts) if ops_parts else "-",
            )
        )
    service_rows.sort(key=lambda r: (r.service.service_id, r.service.id))

    pinout_rows: list[_PinoutRow] = []
    for po in sorted(graph.pinouts.values(), key=lambda p: (p.ecu_ref, p.connector_id, p.pin)):
        pin_obj = graph.get_pin(po.ecu_ref, po.connector_id, po.pin)
        role = pin_obj.role if pin_obj is not None else po.expected_role
        limit_str = (
            f"{pin_obj.max_current_a:g}"
            if pin_obj is not None and pin_obj.max_current_a is not None
            else "-"
        )
        load_str = f"{po.load_current_a:g}" if po.load_current_a is not None else "-"
        pinout_rows.append(
            _PinoutRow(
                ecu_id=po.ecu_ref,
                connector_id=po.connector_id,
                pin=po.pin,
                role=role,
                logical_ref=po.logical_ref,
                load_str=load_str,
                limit_str=limit_str,
            )
        )

    ecus_by_fuse: dict[str, list[tuple[ECU, float, bool]]] = {}
    for ecu in graph.sorted_values(graph.ecus):
        if ecu.power_in is not None:
            ecus_by_fuse.setdefault(ecu.power_in.source_ref, []).append(
                (ecu, ecu.power_in.max_current_a, False)
            )
        if ecu.power_in_redundant is not None:
            ecus_by_fuse.setdefault(ecu.power_in_redundant.source_ref, []).append(
                (ecu, ecu.power_in_redundant.max_current_a, True)
            )

    power_rows: list[_PowerRow] = []
    default_derating = graph.config.drc.default_fuse_derating
    for ch in graph.sorted_values(graph.fuse_channels):
        derating = ch.derating_factor if ch.derating_factor is not None else default_derating
        limit = ch.rated_current_a * derating
        consumers = ecus_by_fuse.get(ch.id, [])
        alloc_a = sum(curr for _, curr, _ in consumers)
        util = (alloc_a / limit * 100.0) if limit > 0 else None
        consumer_str = ", ".join(
            f"`{e.id}` ({curr:g}A{' redundant' if is_red else ''})"
            for e, curr, is_red in consumers
        )
        power_rows.append(
            _PowerRow(
                channel=ch,
                derated_limit_a=limit,
                allocated_a=alloc_a,
                utilization_pct=util,
                consumers=consumer_str,
            )
        )

    req_links: dict[str, set[str]] = {rid: set() for rid in graph.requirements}
    for u, v, data in graph.nx_graph.edges(data=True):
        if data.get("kind") == "TRACES_TO_REQ" and v in req_links:
            req_links[v].add(u)

    expand_design_traces(graph, req_links)
    req_rows = [
        _ReqRow(
            req_id=req.id,
            title=req.title,
            asil=req.asil.value,
            entities=sorted(req_links.get(req.id, set())),
        )
        for req in graph.sorted_values(graph.requirements)
    ]

    chain_rows: list[FunctionalChain] = graph.sorted_values(graph.chains)
    component_rows: list[LogicalComponent] = graph.sorted_values(graph.components)
    routing_rows: list[SignalRouting] = graph.sorted_values(graph.routings)

    is_schema_1_2 = is_native_architecture_schema(graph.config.schema_version)
    io_allocation_rows = graph.sorted_values(graph.io_allocations)
    rendered = template.render(
        project_name=graph.config.project_name,
        scope_label=scope_label,
        is_schema_1_2=is_schema_1_2,
        io_allocation_rows=io_allocation_rows,
        counts={
            "requirements": len(graph.requirements),
            "components": len(graph.components),
            "chains": len(graph.chains),
            "signals": len(graph.signals),
            "frames": len(graph.frames),
            "services": len(graph.services),
            "ecus": len(graph.ecus),
            "buses": len(graph.buses),
            "fuse_channels": len(graph.fuse_channels),
        },
        bus_loads=bus_loads,
        bus_sections=bus_sections,
        service_rows=service_rows,
        pinout_rows=pinout_rows,
        power_rows=power_rows,
        req_rows=req_rows,
        chain_rows=chain_rows,
        component_rows=component_rows,
        routing_rows=routing_rows,
        cables=graph.sorted_values(graph.ethernet_links),
    )
    return rendered.rstrip() + "\n"


def render_icd_html(
    graph: ArchitectureGraph,
    *,
    scope_label: str = "",
) -> str:
    """Render a deterministic standalone HTML Interface Control Document from `graph`."""
    md = render_icd_markdown(graph, scope_label=scope_label)
    escaped_title = html.escape(f"ICD — {graph.config.project_name}")
    body_lines: list[str] = []
    in_table = False
    is_header_row = False

    def _close_table() -> None:
        nonlocal in_table
        if in_table:
            body_lines.append("</tbody></table>")
            in_table = False

    def _render_inline_md(text: str) -> str:
        escaped = html.escape(text.replace("\\|", "|"))
        escaped = re.sub(r"`([^`]+)`", r"<code>\1</code>", escaped)
        escaped = re.sub(r"\*\*([^*]+)\*\*", r"<strong>\1</strong>", escaped)
        escaped = re.sub(r"(?<!\w)_([^_]+)_(?!\w)", r"<em>\1</em>", escaped)
        return escaped

    for raw_line in md.splitlines():
        line = raw_line.strip()
        if not line:
            _close_table()
            continue
        if line.startswith("|") and line.endswith("|"):
            inner = line[1:-1]
            cells = [c.strip() for c in re.split(r"(?<!\\)\|", inner)]
            if all(set(c) <= {":", "-", " "} for c in cells):
                continue
            if not in_table:
                body_lines.append("<table><thead><tr>")
                for c in cells:
                    body_lines.append(f"<th>{_render_inline_md(c)}</th>")
                body_lines.append("</tr></thead><tbody>")
                in_table = True
                is_header_row = False
            else:
                body_lines.append("<tr>")
                for c in cells:
                    body_lines.append(f"<td>{_render_inline_md(c)}</td>")
                body_lines.append("</tr>")
            continue
        _close_table()
        if line.startswith("#### "):
            body_lines.append(f"<h4>{_render_inline_md(line[5:])}</h4>")
        elif line.startswith("### "):
            body_lines.append(f"<h3>{_render_inline_md(line[4:])}</h3>")
        elif line.startswith("## "):
            body_lines.append(f"<h2>{_render_inline_md(line[3:])}</h2>")
        elif line.startswith("# "):
            body_lines.append(f"<h1>{_render_inline_md(line[2:])}</h1>")
        elif line.startswith("> "):
            body_lines.append(f"<blockquote>{_render_inline_md(line[2:])}</blockquote>")
        elif line.startswith("- "):
            body_lines.append(f"<p>&bull; {_render_inline_md(line[2:])}</p>")
        else:
            body_lines.append(f"<p>{_render_inline_md(line)}</p>")
    _close_table()
    _ = is_header_row

    body_html = "\n".join(body_lines)
    return (
        "<!DOCTYPE html>\n"
        '<html lang="en">\n<head>\n<meta charset="utf-8">\n'
        f"<title>{escaped_title}</title>\n"
        "<style>"
        "body{font-family:system-ui,sans-serif;max-width:1100px;margin:2rem auto;padding:0 1rem;"
        "color:#1e293b;line-height:1.5}"
        "table{border-collapse:collapse;width:100%;margin:1rem 0;font-size:0.9rem}"
        "th,td{border:1px solid #cbd5e1;padding:0.4rem 0.6rem;text-align:left}"
        "th{background:#f1f5f9}"
        "blockquote{border-left:4px solid #3b82f6;margin:1rem 0;padding:0.5rem 1rem;"
        "background:#eff6ff}"
        "</style>\n</head>\n<body>\n"
        f"{body_html}\n"
        "</body>\n</html>\n"
    )


def export_icd(
    graph: ArchitectureGraph,
    out_path: Path,
    *,
    scope_label: str = "",
) -> Path:
    """Write deterministic Markdown ICD to `out_path`."""
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(render_icd_markdown(graph, scope_label=scope_label), encoding="utf-8")
    return out_path


def export_icd_html(
    graph: ArchitectureGraph,
    out_path: Path,
    *,
    scope_label: str = "",
) -> Path:
    """Write deterministic standalone HTML ICD to `out_path`."""
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(render_icd_html(graph, scope_label=scope_label), encoding="utf-8")
    return out_path
