"""Deterministic Jinja2-based Markdown Interface Control Document (ICD) exporter."""
# ruff: noqa: E501

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

from jinja2 import Environment

from arction.core.graph import ArchitectureGraph
from arction.drc.network import BusLoadResult, compute_bus_loads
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
| `{{ bl.bus_id }}` | {{ bl.bus_name }} | {{ bl.bus_type }} | {{ bl.frame_count }} | {{ "%.2f"|format(bl.load_percent) }}% | {{ "%.0f"|format(bl.warn_threshold * 100) }}% / {{ "%.0f"|format(bl.error_threshold * 100) }}% |
{% endfor -%}
{% else -%}
_No CAN/CAN-FD/LIN buses in scope._
{% endif %}

## 3. CAN / CAN-FD Frame & Signal Matrix

{% if bus_sections -%}
{% for sec in bus_sections -%}
### Bus `{{ sec.bus.id }}` ({{ sec.bus.name }} — {{ sec.bus.bus_type }}, {{ sec.bus.bitrate_kbps }} kbps{% if sec.bus.data_bitrate_kbps %} / {{ sec.bus.data_bitrate_kbps }} kbps data{% endif %})

{% for row in sec.frames -%}
#### `{{ row.frame.id }}` — {{ row.frame.name }} (`0x{{ "%X"|format(row.frame.can_id) }}`, DLC {{ row.frame.dlc }}, {{ row.frame.send_type }} {{ "%g"|format(row.frame.effective_period_ms()) }} ms)

- **TX ECU:** `{{ row.tx_ecu }}`
- **RX ECUs:** {% if row.rx_ecus %}{{ row.rx_ecus | map('format_code') | join(', ') }}{% else %}_none_{% endif %}
- **ASIL:** `{{ row.frame.asil.value }}`{% if row.frame.e2e_protection %} · **E2E:** `{{ row.frame.e2e_protection.profile.value }}` (DataID `0x{{ "%X"|format(row.frame.e2e_protection.data_id) }}`){% endif %}

| Signal ID | Name | Start Bit | Len | Order | Type | Scale / Offset | Range | Unit | ASIL | E2E |
| :--- | :--- | ---: | ---: | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
{% for sr in row.signals -%}
| `{{ sr.signal.id }}` | {{ sr.signal.name }} | {{ sr.start_bit }} | {{ sr.signal.bit_length }} | {{ sr.byte_order }} | {{ sr.signal.datatype }} | {{ "%g"|format(sr.signal.scale) }} / {{ "%g"|format(sr.signal.offset) }} | {{ sr.range_str }} | {{ sr.signal.unit or "-" }} | {{ sr.signal.asil.value }} | {{ sr.signal.e2e_profile.value }} |
{% endfor %}

{% endfor -%}
{% endfor -%}
{% else -%}
_No bound frames in scope._
{% endif %}

## 4. SOA / SOME/IP Service Catalog

{% if service_rows -%}
| Service ID | Name | SOME/IP ID | Version | Provider | Consumers | Bus / VLAN | Endpoint | ASIL |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
{% for sr in service_rows -%}
| `{{ sr.service.id }}` | {{ sr.service.name }} | `0x{{ "%04X"|format(sr.service.service_id) }}` | {{ sr.service.major_version }}.{{ sr.service.minor_version }} | `{{ sr.provider }}` | {{ sr.consumers | map('format_code') | join(', ') }} | `{{ sr.bus_id }}` (VLAN {{ sr.vlan_id }}) | {{ sr.protocol }}:{{ sr.port }} | {{ sr.service.asil.value }} |
{% endfor -%}
{% else -%}
_No SOA service bindings in scope._
{% endif %}

## 5. ECU Connector Pinouts

{% if pinout_rows -%}
| ECU | Connector | Pin | Physical Role | Logical Ref | Load (A) | Pin Limit (A) |
| :--- | :--- | :--- | :--- | :--- | ---: | ---: |
{% for pr in pinout_rows -%}
| `{{ pr.ecu_id }}` | `{{ pr.connector_id }}` | `{{ pr.pin }}` | {{ pr.role }} | `{{ pr.logical_ref }}` | {{ pr.load_str }} | {{ pr.limit_str }} |
{% endfor -%}
{% else -%}
_No pinout mappings in scope._
{% endif %}

## 6. Power Distribution Budget

{% if power_rows -%}
| Fuse Channel | Name | Rated (A) | Derated Limit (A) | Allocated Load (A) | Utilization | Wake | Consumers |
| :--- | :--- | ---: | ---: | ---: | ---: | :---: | :--- |
{% for pwr in power_rows -%}
| `{{ pwr.channel.id }}` | {{ pwr.channel.name }} | {{ "%g"|format(pwr.channel.rated_current_a) }} | {{ "%g"|format(pwr.derated_limit_a) }} | {{ "%g"|format(pwr.allocated_a) }} | {{ "%.1f"|format(pwr.utilization_pct) }}% | {{ "Yes" if pwr.channel.wake_capable else "No" }} | {{ pwr.consumers or "-" }} |
{% endfor -%}
{% else -%}
_No fuse channels in scope._
{% endif %}

## 7. ASPICE Requirement Traceability Matrix

{% if req_rows -%}
| Requirement ID | Title | ASIL | Linked Architecture Entities |
| :--- | :--- | :--- | :--- |
{% for rr in req_rows -%}
| `{{ rr.req_id }}` | {{ rr.title }} | {{ rr.asil }} | {{ rr.entities | map('format_code') | join(', ') if rr.entities else "_unlinked_" }} |
{% endfor -%}
{% else -%}
_No requirements in scope._
{% endif %}
"""


@dataclass(frozen=True)
class _SignalRow:
    signal: Signal
    start_bit: int
    byte_order: str
    range_str: str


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
    utilization_pct: float
    consumers: str


@dataclass(frozen=True)
class _ReqRow:
    req_id: str
    title: str
    asil: str
    entities: list[str]


def _format_code(val: str) -> str:
    return f"`{val}`"


def render_icd_markdown(
    graph: ArchitectureGraph,
    *,
    scope_label: str = "",
) -> str:
    """Render a deterministic Markdown Interface Control Document from `graph`."""
    env = Environment(autoescape=False, trim_blocks=False, lstrip_blocks=False)
    env.filters["format_code"] = _format_code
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
                else:
                    rstr = "-"
                sig_rows.append(
                    _SignalRow(
                        signal=sig,
                        start_bit=m.start_bit,
                        byte_order=m.byte_order,
                        range_str=rstr,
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
        service_rows.append(
            _ServiceRow(
                service=svc,
                provider=sb.provider_ecu_ref,
                consumers=sorted(sb.consumer_ecu_refs),
                bus_id=sb.bus_ref,
                vlan_id=sb.vlan_id,
                protocol=sb.protocol,
                port=sb.port,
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

    ecus_by_fuse: dict[str, list[ECU]] = {}
    for ecu in graph.sorted_values(graph.ecus):
        if ecu.power_in is not None:
            ecus_by_fuse.setdefault(ecu.power_in.source_ref, []).append(ecu)

    power_rows: list[_PowerRow] = []
    default_derating = graph.config.drc.default_fuse_derating
    for ch in graph.sorted_values(graph.fuse_channels):
        derating = ch.derating_factor if ch.derating_factor is not None else default_derating
        limit = ch.rated_current_a * derating
        consumers = ecus_by_fuse.get(ch.id, [])
        alloc_a = sum(e.power_in.max_current_a for e in consumers if e.power_in is not None)
        util = (alloc_a / limit * 100.0) if limit > 0 else 0.0
        consumer_str = ", ".join(
            f"`{e.id}` ({e.power_in.max_current_a:g}A)" for e in consumers if e.power_in is not None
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

    req_rows = [
        _ReqRow(
            req_id=req.id,
            title=req.title,
            asil=req.asil.value,
            entities=sorted(req_links.get(req.id, set())),
        )
        for req in graph.sorted_values(graph.requirements)
    ]

    rendered = template.render(
        project_name=graph.config.project_name,
        scope_label=scope_label,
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
    )
    return rendered.rstrip() + "\n"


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
