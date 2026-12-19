"""Deterministic normalized JSON exporter (`schema_version: "2.1"`) and portal data builder."""

from __future__ import annotations

import hashlib
import io
import json
import re
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path
from typing import Any

from arction.analysis.bom import analyze_bom
from arction.analysis.cybersecurity import analyze_cybersecurity
from arction.analysis.diagnostics import analyze_diagnostics
from arction.analysis.ethernet_qos import analyze_ethernet_qos
from arction.analysis.hara import export_hara_payload
from arction.analysis.latency import analyze_latency
from arction.analysis.ota import analyze_ota
from arction.analysis.pdu_nm import analyze_pdu_and_nm
from arction.analysis.related_objects import DEFAULT_LIST_CAP, export_architecture_payload
from arction.analysis.safety import SafetyAnalysisReport, analyze_safety
from arction.analysis.safety_evidence_export import graph_safety_quant_payload
from arction.analysis.soa_instances import analyze_soa_instances
from arction.analysis.traceability import build_trace_matrix
from arction.analysis.variant_consistency import export_variants_payload
from arction.core.ethernet import has_physical_members
from arction.core.graph import ArchitectureGraph, build_graph
from arction.core.loader import LoadedProject, is_native_architecture_schema, load_project
from arction.core.readiness import Coverage, assess_architecture
from arction.core.resource_reports import build_resource_report
from arction.core.slicer import slice_project_variant
from arction.drc import (
    Severity,
    compute_bus_loads,
    compute_chain_latency,
    create_default_engine,
    occupied_bits,
)
from arction.schema.common import parse_port_ref
from arction.schema.harness import (
    EcuPinEndpoint,
    Endpoint,
    FuseEndpoint,
    InlineEndpoint,
    SpliceEndpoint,
)

SCHEMA_VERSION = "2.1"
_SLUG_RE = re.compile(r"[^a-z0-9_]+")


def _slugify(raw: str) -> str:
    return _SLUG_RE.sub("_", raw.lower()).strip("_") or "architecture"


def _canonical_hash(data: dict[str, Any]) -> str:
    encoded = json.dumps(data, sort_keys=True, separators=(",", ":"), ensure_ascii=True).encode(
        "utf-8"
    )
    return hashlib.sha256(encoded).hexdigest()


def _compute_chain_latency(
    graph: ArchitectureGraph,
    frames_by_sig: dict[str, list[str]],
) -> dict[str, tuple[float, list[dict[str, Any]]]]:
    """Compute DRC-SAF-004 worst-case latency and itemized breakdown for every chain."""
    results: dict[str, tuple[float, list[dict[str, Any]]]] = {}
    for chain in graph.sorted_values(graph.chains):
        total_ms, items = compute_chain_latency(graph, chain, frames_by_sig=frames_by_sig)
        breakdown = [
            {
                "entity_id": it["entity_id"],
                "kind": it["kind"],
                "latency_ms": it["latency_ms"],
                "label": f"{it['label']}:{float(it['latency_ms']):g}ms",
            }
            for it in items
        ]
        results[chain.id] = (total_ms, breakdown)
    return results


def _build_functional_viewpoint(
    graph: ArchitectureGraph,
    chain_latencies: dict[str, tuple[float, list[dict[str, Any]]]],
) -> dict[str, Any]:
    nodes: list[dict[str, Any]] = []
    for comp in graph.sorted_values(graph.components):
        allocs = sorted(graph.allocations_by_component.get(comp.id, []), key=lambda a: a.id)
        primary = allocs[0] if allocs else None
        nodes.append(
            {
                "id": comp.id,
                "name": comp.name,
                "description": comp.description,
                "asil": comp.asil.value,
                "period_ms": comp.period_ms,
                "allocated_ecu": primary.ecu_ref if primary else None,
                "partition": primary.partition if primary else None,
                "partition_asil": (
                    primary.partition_asil.value if (primary and primary.partition_asil) else None
                ),
                "allocations": [
                    {
                        "id": a.id,
                        "ecu_ref": a.ecu_ref,
                        "partition": a.partition,
                        "partition_asil": a.partition_asil.value if a.partition_asil else None,
                        "core": a.core,
                    }
                    for a in allocs
                ],
                "inputs": [
                    {
                        "name": p.name,
                        "interface_ref": p.interface_ref,
                        **({"description": p.description} if p.description else {}),
                    }
                    for p in comp.inputs
                ],
                "outputs": [
                    {
                        "name": p.name,
                        "interface_ref": p.interface_ref,
                        **({"description": p.description} if p.description else {}),
                    }
                    for p in comp.outputs
                ],
                "req_refs": sorted(comp.req_refs),
                "tags": sorted(comp.tags),
            }
        )

    edges: list[dict[str, Any]] = []
    chains_out: list[dict[str, Any]] = []
    for chain in graph.sorted_values(graph.chains):
        total_ms, breakdown = chain_latencies.get(chain.id, (0.0, []))
        steps_out: list[dict[str, Any]] = []
        for idx, step in enumerate(chain.steps):
            src_comp, _, _ = parse_port_ref(step.from_port)
            dst_comp, _, _ = parse_port_ref(step.to_port)
            edges.append(
                {
                    "id": f"{chain.id}#step[{idx}]",
                    "chain_id": chain.id,
                    "source": src_comp,
                    "target": dst_comp,
                    "interface": step.interface,
                    "from_port": step.from_port,
                    "to_port": step.to_port,
                }
            )
            steps_out.append(
                {
                    "from_comp": src_comp,
                    "to_comp": dst_comp,
                    "from_port": step.from_port,
                    "to_port": step.to_port,
                    "interface": step.interface,
                }
            )

        chains_out.append(
            {
                "id": chain.id,
                "name": chain.name,
                "description": chain.description,
                "asil": chain.asil.value,
                "e2e_latency_budget_ms": chain.e2e_latency_budget_ms,
                "computed_latency_ms": round(total_ms, 6),
                "latency_margin_ms": round(chain.e2e_latency_budget_ms - total_ms, 6),
                "latency_status": "ok" if total_ms <= chain.e2e_latency_budget_ms else "error",
                "breakdown": breakdown,
                "active_in_standby": chain.active_in_standby,
                "safety_goal_ref": chain.safety_goal_ref,
                "req_refs": sorted(chain.req_refs),
                "steps": steps_out,
            }
        )

    return {
        "nodes": nodes,
        "edges": edges,
        "chains": chains_out,
        "functions": [fn.model_dump(mode="json") for fn in graph.sorted_values(graph.functions)],
    }


def _build_network_viewpoint(graph: ArchitectureGraph) -> dict[str, Any]:
    bus_loads = compute_bus_loads(graph)
    buses_out: list[dict[str, Any]] = []
    bus_status_by_id: dict[str, tuple[float, str]] = {}

    for bus in graph.sorted_values(graph.buses):
        res = bus_loads.get(bus.id)
        if res is not None:
            load_pct = round(res.load_percent, 4)
            warn_pct = round(res.warn_threshold * 100.0, 2)
            err_pct = round(res.error_threshold * 100.0, 2)
            if res.load_ratio > res.error_threshold:
                status = "error"
            elif res.load_ratio > res.warn_threshold:
                status = "warn"
            else:
                status = "ok"
            frame_count = res.frame_count
        else:
            warn_t = (
                bus.max_bus_load_warn
                if bus.max_bus_load_warn is not None
                else graph.config.drc.default_bus_load_warn
            )
            err_t = (
                bus.max_bus_load_error
                if bus.max_bus_load_error is not None
                else graph.config.drc.default_bus_load_error
            )
            load_pct = 0.0
            warn_pct = round(warn_t * 100.0, 2)
            err_pct = round(err_t * 100.0, 2)
            status = "ok"
            frame_count = len(graph.frame_bindings_by_bus.get(bus.id, []))

        bus_status_by_id[bus.id] = (load_pct, status)
        buses_out.append(
            {
                "id": bus.id,
                "name": bus.name,
                "description": bus.description,
                "bus_type": bus.bus_type,
                "bitrate_kbps": bus.effective_bitrate_kbps,
                "data_bitrate_kbps": bus.effective_data_bitrate_kbps,
                "bitrate_bps": bus.effective_bitrate_bps,
                **(
                    {"data_bitrate_bps": bus.effective_data_bitrate_bps}
                    if bus.effective_data_bitrate_bps is not None
                    else {}
                ),
                "vlan_id": bus.vlan_id,
                "security_zone": bus.security_zone,
                "wake_capable": bus.wake_capable,
                "load_percent": load_pct,
                "warn_threshold_pct": warn_pct,
                "error_threshold_pct": err_pct,
                "status": status,
                "frame_count": frame_count,
                "service_count": len(graph.service_bindings_by_bus.get(bus.id, [])),
                "nodes": sorted(set(bus.nodes)),
                **(
                    {"modeling_stage": bus.modeling_stage}
                    if bus.modeling_stage is not None
                    else {}
                ),
                **(
                    {"redundancy_requirement": bus.redundancy_requirement}
                    if bus.redundancy_requirement != "none"
                    else {}
                ),
                **(
                    {"standby_link_refs": list(bus.standby_link_refs)}
                    if bus.standby_link_refs
                    else {}
                ),
                **(
                    {"frer_streams": [s.model_dump(mode="json") for s in bus.frer_streams]}
                    if bus.frer_streams
                    else {}
                ),
                **(
                    {"lin_master_ref": bus.lin_master_ref}
                    if bus.lin_master_ref is not None
                    else {}
                ),
                **(
                    {
                        "lin_schedule_tables": [
                            t.model_dump(mode="json", exclude_none=True)
                            for t in bus.lin_schedule_tables
                        ]
                    }
                    if bus.lin_schedule_tables
                    else {}
                ),
            }
        )

    frames_out: list[dict[str, Any]] = []
    for frm in graph.sorted_values(graph.frames):
        crc_ref = frm.e2e_protection.crc_signal_ref if frm.e2e_protection else None
        cnt_ref = frm.e2e_protection.counter_signal_ref if frm.e2e_protection else None

        packed_signals: list[dict[str, Any]] = []
        for mapping in sorted(frm.signals, key=lambda m: (m.start_bit, m.signal_ref)):
            sig = graph.signals.get(mapping.signal_ref)
            if sig is None:
                continue
            bits = occupied_bits(mapping.start_bit, sig.bit_length, mapping.byte_order)
            packed_signals.append(
                {
                    "signal_ref": mapping.signal_ref,
                    "name": sig.name,
                    "datatype": sig.datatype,
                    "bit_length": sig.bit_length,
                    "start_bit": mapping.start_bit,
                    "byte_order": mapping.byte_order,
                    "occupied_bits": bits,
                    "byte_cells": [{"byte": b // 8, "bit": b % 8} for b in bits],
                    "is_e2e_crc": crc_ref == sig.id,
                    "is_e2e_counter": cnt_ref == sig.id,
                    "asil": sig.asil.value,
                    "e2e_profile": sig.e2e_profile.value,
                    "scale": sig.scale,
                    "offset": sig.offset,
                    "min": sig.min,
                    "max": sig.max,
                    "unit": sig.unit,
                    "values": {str(k): v for k, v in sorted(sig.values.items())},
                    **({"locked": True} if mapping.locked else {}),
                    **({"pdu_id": mapping.pdu_id} if mapping.pdu_id is not None else {}),
                    **({"is_multiplexer": True} if mapping.is_multiplexer else {}),
                    **(
                        {"mux_switch_value": mapping.mux_switch_value}
                        if mapping.mux_switch_value is not None
                        else {}
                    ),
                }
            )

        bindings_for_frame = [
            {
                "id": b.id,
                "bus_ref": b.frame_binding.bus_ref,
                "tx_ecu_ref": b.frame_binding.tx_ecu_ref,
                "rx_ecu_refs": sorted(set(b.frame_binding.rx_ecu_refs)),
            }
            for b in sorted(graph.frame_bindings_by_frame.get(frm.id, []), key=lambda x: x.id)
            if b.frame_binding is not None
        ]

        frames_out.append(
            {
                "id": frm.id,
                "name": frm.name,
                "description": frm.description,
                "bus_type": frm.bus_type,
                "can_id": frm.can_id,
                "can_id_hex": f"0x{frm.can_id:X}",
                "is_extended": frm.is_extended,
                "is_fd": frm.is_fd,
                "dlc": frm.dlc,
                "send_type": frm.send_type,
                "cycle_time_ms": frm.cycle_time_ms,
                "min_debounce_ms": frm.min_debounce_ms,
                "effective_period_ms": frm.effective_period_ms(),
                "asil": frm.asil.value,
                "req_refs": sorted(frm.req_refs),
                "e2e_protection": (
                    frm.e2e_protection.model_dump(mode="json", exclude_defaults=True)
                    | {
                        "profile": frm.e2e_protection.profile.value,
                        "data_id": frm.e2e_protection.data_id,
                        "crc_signal_ref": frm.e2e_protection.crc_signal_ref,
                        "counter_signal_ref": frm.e2e_protection.counter_signal_ref,
                    }
                    if frm.e2e_protection
                    else None
                ),
                "bindings": bindings_for_frame,
                "bit_layout": {
                    "dlc": frm.dlc,
                    "total_bits": frm.dlc * 8,
                    "signals": packed_signals,
                },
            }
        )

    svc_bindings_by_svc: dict[str, list[dict[str, Any]]] = {}
    for bind in graph.sorted_values(graph.comm_bindings):
        sb = bind.service_binding
        if sb is None:
            continue
        svc_bindings_by_svc.setdefault(sb.service_ref, []).append(
            {
                "id": bind.id,
                "bus_ref": sb.bus_ref,
                "provider_ecu_ref": sb.provider_ecu_ref,
                "consumer_ecu_refs": sorted(set(sb.consumer_ecu_refs)),
                "vlan_id": sb.vlan_id,
                "protocol": sb.protocol,
                "port": sb.port,
                "multicast_ip": sb.multicast_ip,
                "max_rpc_latency_ms": sb.max_rpc_latency_ms,
            }
        )

    services_out: list[dict[str, Any]] = []
    for svc in graph.sorted_values(graph.services):
        services_out.append(
            {
                "id": svc.id,
                "name": svc.name,
                "description": svc.description,
                "service_id": svc.service_id,
                "service_id_hex": f"0x{svc.service_id:04X}",
                "major_version": svc.major_version,
                "minor_version": svc.minor_version,
                "asil": svc.asil.value,
                "req_refs": sorted(svc.req_refs),
                "datatypes": [d.model_dump(mode="json") for d in svc.datatypes],
                "methods": [m.model_dump(mode="json") for m in svc.methods],
                "events": [e.model_dump(mode="json") for e in svc.events],
                "fields": [f.model_dump(mode="json") for f in svc.fields],
                "bindings": svc_bindings_by_svc.get(svc.id, []),
            }
        )

    routings_out = [
        {
            "id": r.id,
            "name": r.name,
            "gateway_ecu_ref": r.gateway_ecu_ref,
            "source_bus_ref": r.source_bus_ref,
            "target_bus_ref": r.target_bus_ref,
            "signal_ref": r.signal_ref,
            "frame_ref": r.frame_ref,
            "target_frame_ref": r.target_frame_ref,
            "latency_ms": r.latency_ms,
            **(
                {"target_cycle_time_ms": r.target_cycle_time_ms}
                if r.target_cycle_time_ms is not None
                else {}
            ),
            **({"conversion": r.conversion} if r.conversion is not None else {}),
            **({"timeout_ms": r.timeout_ms} if r.timeout_ms is not None else {}),
            **({"e2e_mode": r.e2e_mode} if r.e2e_mode != "terminate" else {}),
            **(
                {"gateway_delay_ms": r.gateway_delay_ms}
                if r.gateway_delay_ms is not None
                else {}
            ),
            "asil": r.asil.value,
        }
        for r in graph.sorted_values(graph.routings)
    ]

    nodes_out: list[dict[str, Any]] = []
    for ecu in graph.sorted_values(graph.ecus):
        nodes_out.append(
            {
                "id": ecu.id,
                "kind": "ecu",
                "name": ecu.name,
                "ecu_type": ecu.ecu_type,
                "asil": ecu.asil_capability.value,
                "ip_address": ecu.ip_address,
            }
        )
    for bus in graph.sorted_values(graph.buses):
        load_pct, status = bus_status_by_id[bus.id]
        nodes_out.append(
            {
                "id": bus.id,
                "kind": "bus",
                "name": bus.name,
                "bus_type": bus.bus_type,
                "asil": bus.asil.value,
                "vlan_id": bus.vlan_id,
                "load_percent": load_pct,
                "status": status,
            }
        )

    edges_out: list[dict[str, Any]] = []
    for bind in graph.sorted_values(graph.comm_bindings):
        if bind.frame_binding is not None:
            fb = bind.frame_binding
            edges_out.append(
                {
                    "id": f"{bind.id}:tx:{fb.tx_ecu_ref}->{fb.bus_ref}",
                    "kind": "frame_tx",
                    "source": fb.tx_ecu_ref,
                    "target": fb.bus_ref,
                    "binding_id": bind.id,
                    "frame_ref": fb.frame_ref,
                    "label": fb.frame_ref,
                }
            )
            for rx_ecu in sorted(set(fb.rx_ecu_refs)):
                edges_out.append(
                    {
                        "id": f"{bind.id}:rx:{fb.bus_ref}->{rx_ecu}",
                        "kind": "frame_rx",
                        "source": fb.bus_ref,
                        "target": rx_ecu,
                        "binding_id": bind.id,
                        "frame_ref": fb.frame_ref,
                        "label": fb.frame_ref,
                    }
                )
        elif bind.service_binding is not None:
            sb = bind.service_binding
            edges_out.append(
                {
                    "id": f"{bind.id}:prov:{sb.provider_ecu_ref}->{sb.bus_ref}",
                    "kind": "service_provide",
                    "source": sb.provider_ecu_ref,
                    "target": sb.bus_ref,
                    "binding_id": bind.id,
                    "service_ref": sb.service_ref,
                    "protocol": sb.protocol,
                    "port": sb.port,
                    "label": f"{sb.service_ref} ({sb.protocol}:{sb.port})",
                }
            )
            for cons_ecu in sorted(set(sb.consumer_ecu_refs)):
                edges_out.append(
                    {
                        "id": f"{bind.id}:cons:{sb.bus_ref}->{cons_ecu}",
                        "kind": "service_consume",
                        "source": sb.bus_ref,
                        "target": cons_ecu,
                        "binding_id": bind.id,
                        "service_ref": sb.service_ref,
                        "protocol": sb.protocol,
                        "port": sb.port,
                        "label": sb.service_ref,
                    }
                )

    for route in graph.sorted_values(graph.routings):
        edges_out.append(
            {
                "id": f"{route.id}:in",
                "kind": "routing_in",
                "source": route.source_bus_ref,
                "target": route.gateway_ecu_ref,
                "routing_id": route.id,
                "signal_ref": route.signal_ref,
                "frame_ref": route.frame_ref,
                "latency_ms": route.latency_ms,
                "label": route.signal_ref or route.frame_ref or route.id,
            }
        )
        edges_out.append(
            {
                "id": f"{route.id}:out",
                "kind": "routing_out",
                "source": route.gateway_ecu_ref,
                "target": route.target_bus_ref,
                "routing_id": route.id,
                "signal_ref": route.signal_ref,
                "frame_ref": route.frame_ref,
                "latency_ms": route.latency_ms,
                "label": route.signal_ref or route.frame_ref or route.id,
            }
        )

    return {
        "buses": buses_out,
        "frames": frames_out,
        "services": services_out,
        "routings": routings_out,
        "nodes": nodes_out,
        "edges": edges_out,
    }


def _endpoint_label(end: Endpoint) -> str:
    if isinstance(end, EcuPinEndpoint):
        return f"{end.ecu_ref}.{end.connector_id}:{end.pin}"
    if isinstance(end, SpliceEndpoint):
        return end.splice_ref
    if isinstance(end, InlineEndpoint):
        return f"{end.inline_ref}:{end.cavity}"
    if isinstance(end, FuseEndpoint):
        return end.fuse_ref
    return str(end)


def _build_physical_viewpoint(graph: ArchitectureGraph) -> dict[str, Any]:
    is_schema_1_2 = is_native_architecture_schema(graph.config.schema_version)
    pinout_by_key = (
        {}
        if is_schema_1_2
        else {(p.ecu_ref, p.connector_id, p.pin): p for p in graph.sorted_values(graph.pinouts)}
    )

    ecus_out: list[dict[str, Any]] = []
    for ecu in graph.sorted_values(graph.ecus):
        connectors_out: list[dict[str, Any]] = []
        if not is_schema_1_2:
            for conn in ecu.connectors:
                pins_out: list[dict[str, Any]] = []
                for pin in conn.pins:
                    pm = pinout_by_key.get((ecu.id, conn.id, pin.pin))
                    load_a = pm.load_current_a if pm is not None else None
                    util_pct = (
                        round((load_a / pin.max_current_a) * 100.0, 2)
                        if (load_a is not None and pin.max_current_a and pin.max_current_a > 0.0)
                        else None
                    )
                    pins_out.append(
                        {
                            "pin": pin.pin,
                            "role": pin.role,
                            "max_current_a": pin.max_current_a,
                            "description": pin.description,
                            "load_current_a": load_a,
                            "utilization_pct": util_pct,
                            "pinout_mapping": (
                                {
                                    "id": pm.id,
                                    "logical_ref": pm.logical_ref,
                                    "expected_role": pm.expected_role,
                                    "load_current_a": pm.load_current_a,
                                }
                                if pm is not None
                                else None
                            ),
                        }
                    )
                connectors_out.append({"id": conn.id, "pins": pins_out})

        port_exclude = {"connector_id", "pins"} if is_schema_1_2 else set()
        ecus_out.append(
            {
                "id": ecu.id,
                "name": ecu.name,
                "description": ecu.description,
                "ecu_type": ecu.ecu_type,
                "asil_capability": ecu.asil_capability.value,
                "os_platform": ecu.os_platform,
                "wake_capable": ecu.wake_capable,
                "ip_address": ecu.ip_address,
                "power_in": (
                    ecu.power_in.model_dump(
                        mode="json",
                        exclude={"connector_id", "pin"} if is_schema_1_2 else set(),
                        exclude_none=True,
                    )
                    if ecu.power_in
                    else None
                ),
                "power_in_redundant": (
                    ecu.power_in_redundant.model_dump(
                        mode="json",
                        exclude={"connector_id", "pin"} if is_schema_1_2 else set(),
                        exclude_none=True,
                    )
                    if ecu.power_in_redundant
                    else None
                ),
                **(
                    {
                        "power_consumption": ecu.power_consumption.model_dump(
                            mode="json", exclude_none=True
                        )
                    }
                    if ecu.power_consumption is not None
                    else {}
                ),
                **({"power_redundant": True} if ecu.power_redundant else {}),
                **(
                    {
                        "hardware_channels": [
                            ch.model_dump(mode="json", exclude_none=True)
                            for ch in ecu.hardware_channels
                        ]
                    }
                    if ecu.hardware_channels
                    else {}
                ),
                **(
                    {
                        "bus_interfaces": [
                            iface.model_dump(mode="json", exclude_none=True)
                            for iface in ecu.bus_interfaces
                        ]
                    }
                    if ecu.bus_interfaces
                    else {}
                ),
                "req_refs": sorted(ecu.req_refs),
                "allocated_components": sorted(
                    a.component_ref for a in graph.allocations_by_ecu.get(ecu.id, [])
                ),
                "connectors": connectors_out,
                **(
                    {
                        "ethernet_ports": [
                            p.model_dump(mode="json", exclude=port_exclude)
                            for p in ecu.ethernet_ports
                        ]
                    }
                    if ecu.ethernet_ports
                    else {}
                ),
                **(
                    {
                        "ethernet_switches": [
                            s.model_dump(mode="json") for s in ecu.ethernet_switches
                        ]
                    }
                    if ecu.ethernet_switches
                    else {}
                ),
            }
        )

    physical_buses = [
        bus for bus in graph.sorted_values(graph.buses) if not has_physical_members(graph, bus)
    ]
    buses_out = [
        {
            "id": bus.id,
            "name": bus.name,
            "bus_type": bus.bus_type,
            "bitrate_kbps": bus.effective_bitrate_kbps,
            "data_bitrate_kbps": bus.effective_data_bitrate_kbps,
            "bitrate_bps": bus.effective_bitrate_bps,
            **(
                {"data_bitrate_bps": bus.effective_data_bitrate_bps}
                if bus.effective_data_bitrate_bps is not None
                else {}
            ),
            "vlan_id": bus.vlan_id,
            "wake_capable": bus.wake_capable,
            "nodes": sorted(set(bus.nodes)),
            **({"controller_names": bus.controller_names} if bus.controller_names else {}),
        }
        for bus in physical_buses
    ]

    nodes_out: list[dict[str, Any]] = [
        {
            "id": ecu.id,
            "kind": "ecu",
            "name": ecu.name,
            "ecu_type": ecu.ecu_type,
            "asil": ecu.asil_capability.value,
            "os_platform": ecu.os_platform,
            "wake_capable": ecu.wake_capable,
        }
        for ecu in graph.sorted_values(graph.ecus)
    ] + [
        {
            "id": bus.id,
            "kind": "bus",
            "name": bus.name,
            "bus_type": bus.bus_type,
            "asil": bus.asil.value,
            "wake_capable": bus.wake_capable,
        }
        for bus in physical_buses
    ]

    edges_out: list[dict[str, Any]] = []
    seen_links: set[tuple[str, str]] = set()
    for cable in graph.sorted_values(graph.ethernet_links):
        edges_out.append(
            {
                "id": cable.id,
                "kind": "ethernet_link",
                "source": cable.a.ecu_ref,
                "target": cable.b.ecu_ref,
                "label": f"{cable.a.port} · {cable.speed_mbps} Mbps · {cable.b.port}",
            }
        )
    for bus in physical_buses:
        for ecu_id in sorted(set(bus.nodes)):
            if ecu_id in graph.ecus:
                seen_links.add((ecu_id, bus.id))
                edges_out.append(
                    {
                        "id": f"phys:{ecu_id}->{bus.id}",
                        "kind": "bus_connection",
                        "source": ecu_id,
                        "target": bus.id,
                        "label": bus.bus_type,
                    }
                )
    if not is_schema_1_2:
        for pm in graph.sorted_values(graph.pinouts):
            target_bus = graph.buses.get(pm.logical_ref)
            if target_bus and has_physical_members(graph, target_bus):
                continue
            if pm.logical_ref.startswith("bus:") and (pm.ecu_ref, pm.logical_ref) not in seen_links:
                seen_links.add((pm.ecu_ref, pm.logical_ref))
                edges_out.append(
                    {
                        "id": f"pin:{pm.id}",
                        "kind": "pin_connection",
                        "source": pm.ecu_ref,
                        "target": pm.logical_ref,
                        "label": f"{pm.connector_id}.{pm.pin}",
                    }
                )

    harnesses_out: list[dict[str, Any]] = []
    if not is_schema_1_2:
        for hrn in graph.sorted_values(graph.harnesses):
            wires_out: list[dict[str, Any]] = []
            for wire in sorted(hrn.wires, key=lambda w: w.id):
                signal_or_bus = wire.bus_ref or wire.fuse_ref or (wire.signal_name or None)
                wires_out.append(
                    {
                        "id": wire.id,
                        "name": wire.signal_name or wire.id,
                        "from_label": _endpoint_label(wire.from_end),
                        "to_label": _endpoint_label(wire.to_end),
                        "gauge_mm2": wire.cross_section_mm2,
                        "color": wire.color or "",
                        "signal_or_bus": signal_or_bus,
                        "twisted_with": wire.twisted_with,
                    }
                )
                if (
                    isinstance(wire.from_end, EcuPinEndpoint)
                    and isinstance(wire.to_end, EcuPinEndpoint)
                    and wire.from_end.ecu_ref in graph.ecus
                    and wire.to_end.ecu_ref in graph.ecus
                ):
                    edges_out.append(
                        {
                            "id": f"wire:{wire.id}",
                            "kind": "wire",
                            "source": wire.from_end.ecu_ref,
                            "target": wire.to_end.ecu_ref,
                            "wire_id": wire.id,
                            "harness_id": hrn.id,
                            "label": wire.signal_name or wire.bus_ref or wire.fuse_ref or wire.id,
                        }
                    )
            harnesses_out.append(
                {
                    "id": hrn.id,
                    "name": hrn.name,
                    "asil": hrn.asil.value,
                    "wire_count": len(wires_out),
                    "wires": wires_out,
                }
            )

    link_exclude = {"harness_ref"} if is_schema_1_2 else set()
    return {
        "ecus": ecus_out,
        "buses": buses_out,
        "harnesses": harnesses_out,
        **(
            {
                "ethernet_links": [
                    cable.model_dump(mode="json", exclude=link_exclude)
                    for cable in graph.sorted_values(graph.ethernet_links)
                ]
            }
            if graph.ethernet_links
            else {}
        ),
        **(
            {
                "io_allocations": [
                    io.model_dump(mode="json", exclude_none=True)
                    for io in graph.sorted_values(graph.io_allocations)
                ]
            }
            if graph.io_allocations
            else {}
        ),
        "nodes": nodes_out,
        "edges": edges_out,
    }


def _build_power_viewpoint(graph: ArchitectureGraph) -> dict[str, Any]:
    default_derating = graph.config.drc.default_fuse_derating
    consumers_by_fuse: dict[str, list[dict[str, Any]]] = {}
    for ecu in graph.sorted_values(graph.ecus):
        for pwr_kind, pwr in (("primary", ecu.power_in), ("redundant", ecu.power_in_redundant)):
            if pwr is not None:
                consumers_by_fuse.setdefault(pwr.source_ref, []).append(
                    {
                        "ecu_id": ecu.id,
                        "ecu_name": ecu.name,
                        "max_current_a": pwr.max_current_a,
                        "feed_kind": pwr_kind,
                    }
                )

    power_domains_out: list[dict[str, Any]] = []
    nodes_out: list[dict[str, Any]] = []
    edges_out: list[dict[str, Any]] = []

    for pdom in graph.sorted_values(graph.power_domains):
        nodes_out.append(
            {
                "id": pdom.id,
                "kind": "power_domain",
                "name": pdom.name,
                "supply_voltage_v": pdom.supply_voltage_v,
                "asil": pdom.asil.value,
            }
        )
        if pdom.host_ecu_ref is not None and pdom.host_ecu_ref in graph.ecus:
            host = graph.ecus[pdom.host_ecu_ref]
            nodes_out.append(
                {
                    "id": host.id,
                    "kind": "ecu",
                    "name": host.name,
                    "ecu_type": host.ecu_type,
                    "asil": host.asil_capability.value,
                }
            )
            edges_out.append(
                {
                    "id": f"pwr_host:{host.id}->{pdom.id}",
                    "kind": "hosts_power_domain",
                    "source": host.id,
                    "target": pdom.id,
                    "label": "hosts",
                }
            )

        channels_out: list[dict[str, Any]] = []
        for ch in sorted(pdom.channels, key=lambda c: c.id):
            derating = ch.derating_factor if ch.derating_factor is not None else default_derating
            derated_limit = round(ch.rated_current_a * derating, 4)
            consumers = consumers_by_fuse.get(ch.id, [])
            total_load = round(sum(float(c["max_current_a"]) for c in consumers), 4)
            util_pct = (
                round((total_load / derated_limit) * 100.0, 2) if derated_limit > 0 else None
            )
            if derated_limit > 0 and total_load > derated_limit:
                status = "error"
            elif util_pct is not None and util_pct > 85.0:
                status = "warn"
            else:
                status = "ok"

            channels_out.append(
                {
                    "id": ch.id,
                    "name": ch.name,
                    "rated_current_a": ch.rated_current_a,
                    "derating_factor": derating,
                    "derated_limit_a": derated_limit,
                    "total_load_a": total_load,
                    "utilization_pct": util_pct,
                    "status": status,
                    **(
                        {"wire_gauge_mm2": ch.wire_gauge_mm2}
                        if not is_native_architecture_schema(graph.config.schema_version)
                        else {}
                    ),
                    "wake_capable": ch.wake_capable,
                    "description": ch.description,
                    "consumers": consumers,
                }
            )
            nodes_out.append(
                {
                    "id": ch.id,
                    "kind": "fuse_channel",
                    "name": ch.name,
                    "rated_current_a": ch.rated_current_a,
                    "derated_limit_a": derated_limit,
                    "total_load_a": total_load,
                    "utilization_pct": util_pct,
                    "status": status,
                    "wake_capable": ch.wake_capable,
                }
            )
            edges_out.append(
                {
                    "id": f"pwr_ch:{pdom.id}->{ch.id}",
                    "kind": "has_fuse_channel",
                    "source": pdom.id,
                    "target": ch.id,
                    "label": f"{ch.rated_current_a:g}A",
                }
            )
            for cons in consumers:
                ecu = graph.ecus[cons["ecu_id"]]
                nodes_out.append(
                    {
                        "id": ecu.id,
                        "kind": "ecu",
                        "name": ecu.name,
                        "ecu_type": ecu.ecu_type,
                        "asil": ecu.asil_capability.value,
                    }
                )
                edges_out.append(
                    {
                        "id": f"pwr_feed:{ch.id}->{ecu.id}:{cons['feed_kind']}",
                        "kind": "powers_ecu",
                        "source": ch.id,
                        "target": ecu.id,
                        "feed_kind": cons["feed_kind"],
                        "max_current_a": cons["max_current_a"],
                        "label": f"{cons['max_current_a']:g}A",
                    }
                )

        power_domains_out.append(
            {
                "id": pdom.id,
                "name": pdom.name,
                "description": pdom.description,
                "supply_voltage_v": pdom.supply_voltage_v,
                "host_ecu_ref": pdom.host_ecu_ref,
                "asil": pdom.asil.value,
                "channels": channels_out,
            }
        )

    # Deduplicate nodes deterministically while preserving sorted order
    unique_nodes = {n["id"]: n for n in nodes_out}
    sorted_nodes = [unique_nodes[nid] for nid in sorted(unique_nodes)]
    edges_out.sort(key=lambda e: e["id"])

    return {"power_domains": power_domains_out, "nodes": sorted_nodes, "edges": edges_out}


def _build_behavior_viewpoint(
    graph: ArchitectureGraph,
    *,
    variant: str | None = None,
) -> dict[str, Any]:
    """Build Behavior viewpoint: state machines, sequences, timing constraints & WCRT results."""
    latency_rep = analyze_latency(graph, variant=variant)

    state_machines_out: list[dict[str, Any]] = []
    for sm in graph.sorted_values(graph.state_machines):
        state_machines_out.append(
            {
                "id": sm.id,
                "name": sm.name,
                "kind": sm.kind,
                "owner_ref": sm.owner_ref,
                "asil": sm.asil.value,
                "initial_state": sm.initial_state,
                "req_refs": sorted(sm.req_refs),
                "states": [
                    {
                        "name": st.name,
                        "power_class": st.power_class,
                        "active_chains": list(st.active_chains),
                        "description": st.description,
                    }
                    for st in sm.states
                ],
                "transitions": [
                    {
                        "from": tr.from_state,
                        "to": tr.to_state,
                        "trigger": tr.trigger,
                        "guard": tr.guard,
                        "max_duration_ms": tr.max_duration_ms,
                    }
                    for tr in sm.transitions
                ],
            }
        )

    sequences_out: list[dict[str, Any]] = []
    for seq in graph.sorted_values(graph.sequences):
        msgs_out: list[dict[str, Any]] = []
        participants: list[str] = []
        for idx, m in enumerate(seq.messages):
            sc, _, sp = parse_port_ref(m.from_port)
            dc, _, dp = parse_port_ref(m.to_port)
            for cid in (sc, dc):
                if cid not in participants:
                    participants.append(cid)
            msgs_out.append(
                {
                    "index": idx,
                    "from_comp": sc,
                    "from_port": sp,
                    "to_comp": dc,
                    "to_port": dp,
                    "interface": m.interface,
                    "kind": m.kind,
                    "label": m.label or f"{m.interface} ({sp} -> {dp})",
                }
            )
        sequences_out.append(
            {
                "id": seq.id,
                "name": seq.name,
                "asil": seq.asil.value,
                "chain_ref": seq.chain_ref,
                "in_state": seq.in_state,
                "req_refs": sorted(seq.req_refs),
                "participants": [
                    {
                        "id": cid,
                        "name": graph.components[cid].name if cid in graph.components else cid,
                    }
                    for cid in participants
                ],
                "messages": msgs_out,
            }
        )

    timing_constraints_out = [
        {
            "id": tc.id,
            "name": tc.name,
            "kind": tc.kind,
            "asil": tc.asil.value,
            "chain_ref": tc.chain_ref,
            "transition_from": tc.transition_from,
            "transition_to": tc.transition_to,
            "max_ms": tc.max_ms,
            "max_jitter_ms": tc.max_jitter_ms,
            "req_refs": sorted(tc.req_refs),
        }
        for tc in graph.sorted_values(graph.timing_constraints)
    ]

    return {
        "state_machines": state_machines_out,
        "sequences": sequences_out,
        "timing_constraints": timing_constraints_out,
        "timing": {
            "latency_model": latency_rep.latency_model,
            "can_stuffing": latency_rep.can_stuffing,
            "ftti_verified": "not_evaluated",
            "ftti_notice": "Communication timing budget only; ISO 26262 FTTI is not evaluated.",
            "chains": [
                {
                    **c.model_dump(
                        mode="json", exclude={"critical_path", "ftti_notice"}, exclude_none=True
                    ),
                    "critical_path": [
                        {
                            "kind": h.kind,
                            "entity_id": h.entity_id,
                            "label": h.label,
                            "period_ms": h.period_ms,
                            "response_ms": h.response_ms,
                            "best_case_ms": h.best_case_ms,
                            "latency_ms": h.latency_ms,
                            **(
                                {"source_kind": h.source_kind}
                                if h.source_kind != "estimated"
                                else {}
                            ),
                            **({"wcet_ms": h.wcet_ms} if h.wcet_ms else {}),
                            **({"bcet_ms": h.bcet_ms} if h.bcet_ms else {}),
                            **({"queuing_ms": h.queuing_ms} if h.queuing_ms else {}),
                            **({"tx_ms": h.tx_ms} if h.tx_ms else {}),
                            **({"jitter_ms": h.jitter_ms} if h.jitter_ms else {}),
                            **({"gateway_ms": h.gateway_ms} if h.gateway_ms else {}),
                            **(
                                {"budget_share_ms": h.budget_share_ms}
                                if h.budget_share_ms is not None
                                else {}
                            ),
                            **({"slack_ms": h.slack_ms} if h.slack_ms is not None else {}),
                            **({"assumptions": h.assumptions} if h.assumptions else {}),
                            **({"assumed_wcet": True} if h.assumed_wcet else {}),
                            **({"unschedulable": True} if h.unschedulable else {}),
                        }
                        for h in c.critical_path
                    ],
                }
                for c in latency_rep.chains
            ],
            "can_rta": [
                {
                    "bus_id": b.bus_id,
                    "bus_name": b.bus_name,
                    "bus_type": b.bus_type,
                    "bitrate_kbps": b.bitrate_kbps,
                    "data_bitrate_kbps": b.data_bitrate_kbps,
                    "utilization_pct": round(b.utilization * 100.0, 2),
                    "all_schedulable": b.all_schedulable,
                    "frame_count": len(b.frames),
                    "worst_frame_wcrt_ms": max(
                        (fr.wcrt_ms for fr in b.frames if fr.wcrt_ms is not None), default=0.0
                    ),
                    **(
                        {
                            "lin_schedules": [
                                s.model_dump(mode="json", exclude_none=True)
                                for s in b.lin_schedules
                            ]
                        }
                        if b.lin_schedules
                        else {}
                    ),
                }
                for b in latency_rep.buses
            ],
        },
    }


def _build_safety_viewpoint(safety_rep: SafetyAnalysisReport) -> dict[str, Any]:
    """Build scale-guarded Safety viewpoint: compact FMEA (affected only), DAG FTA & SPFs."""
    fmea_out = [
        {
            "failure_mode_id": r.failure_mode_id,
            "element_id": r.element_id,
            "element_name": r.element_name,
            "element_type": r.element_type,
            "failure_mode": r.failure_mode,
            "local_effect": r.local_effect,
            "affected_chains": [
                {
                    "chain_id": ci.chain_id,
                    "asil": ci.asil,
                    "impact": ci.impact,
                    "via": ci.via,
                }
                for ci in r.affected_chains
            ],
            "max_asil_affected": r.max_asil_affected,
            "safety_goals": r.safety_goals,
            "detection": r.detection,
            "severity": r.severity,
            "occurrence": r.occurrence,
            "detection_rating": r.detection_rating,
            "rpn": r.rpn,
            "recommended_action": r.recommended_action,
            "status": r.status,
        }
        for r in safety_rep.fmea
    ]

    fault_trees_out = [ft.model_dump(mode="json") for ft in safety_rep.fault_trees]
    spfs_out = [spf.model_dump(mode="json") for spf in safety_rep.single_point_faults]
    s = safety_rep.summary

    def _compact_breakdown(
        items: list[Any],
        limit: int = 14,
        *,
        include_refs: bool = True,
    ) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        for it in items[:limit]:
            out.append(
                {
                    "key": it.key,
                    "label": it.label,
                    "record_count": it.record_count,
                    "unique_failure_modes": it.unique_failure_modes,
                    "asil_b_to_d_count": it.asil_b_to_d_count,
                    "chain_ids": list(it.chain_ids[:1]) if include_refs else [],
                    "failure_mode_ids": list(it.failure_mode_ids[:2]) if include_refs else [],
                }
            )
        return out

    summary_out: dict[str, Any] = {
        "scope_note": s.scope_note,
        "total_fault_trees": s.total_fault_trees,
        "evaluated_chains_by_asil": s.evaluated_chains_by_asil,
        "all_asil_spf_records": s.all_asil_spf_records,
        "asil_b_to_d_spf_records": s.asil_b_to_d_spf_records,
        "unique_failure_mode_count": s.unique_failure_mode_count,
        "unique_asil_b_to_d_count": s.unique_asil_b_to_d_count,
        "multi_point_cut_set_count": s.multi_point_cut_set_count,
        "qm_chain_spf_records": s.qm_chain_spf_records,
        "unreviewed_fmea_count": s.unreviewed_fmea_count,
        "by_asil": _compact_breakdown(s.by_asil, limit=6, include_refs=False),
        "by_chain": _compact_breakdown(s.by_chain, limit=14),
        "by_element": _compact_breakdown(s.by_element, limit=14),
        "by_failure_mode": _compact_breakdown(s.by_failure_mode, limit=14),
        "shared_dependencies": _compact_breakdown(s.shared_dependencies, limit=14),
    }

    return {
        "fmea": fmea_out,
        "fault_trees": fault_trees_out,
        "single_point_faults": spfs_out,
        "summary": summary_out,
    }


def _build_traceability(
    graph: ArchitectureGraph,
    safety_rep: SafetyAnalysisReport,
    *,
    variant: str | None = None,
) -> dict[str, Any]:
    safety_ids = {eid for eid, _, _ in graph.safety_records()}
    known_ids: set[str] = (
        set(graph.requirements)
        | set(graph.functions)
        | set(graph.chains)
        | set(graph.components)
        | set(graph.signals)
        | set(graph.frames)
        | set(graph.services)
        | set(graph.buses)
        | set(graph.ecus)
        | set(graph.ethernet_links)
        | set(graph.fuse_channels)
        | set(graph.power_domains)
        | set(graph.harnesses)
        | set(graph.wires)
        | set(graph.state_machines)
        | set(graph.sequences)
        | set(graph.timing_constraints)
        | set(graph.comm_bindings)
        | set(graph.routings)
        | set(graph.allocations)
        | set(graph.io_allocations)
        | safety_ids
        | set(graph.fmea_ratings)
        | set(graph.pinouts)
        | {row.failure_mode_id for row in safety_rep.fmea}
    )
    fwd: dict[str, set[str]] = {eid: set() for eid in known_ids}
    bwd: dict[str, set[str]] = {eid: set() for eid in known_ids}

    def link(src: str, dst: str) -> None:
        if src in known_ids and dst in known_ids and src != dst:
            fwd[src].add(dst)
            bwd[dst].add(src)

    # Reverse refinement edges to navigate from the originating requirement and
    # HARA input through the safety goal, FSR, TSR and evidence in that order.
    upstream = {
        "MIGRATED_FROM_REQ", "TRACES_TO_REQ", "HAZARD_OF_ITEM", "EVENT_OF_ITEM",
        "EVENT_OF_HAZARD", "EVENT_IN_SCENARIO", "GOAL_FOR_EVENT", "REFINES_GOAL",
        "REFINES_FSR", "FMEDA_FOR_GOAL", "SCENARIO_FOR_GOAL", "RUN_OF",
    }
    for source in safety_ids:
        for _, target, relation in graph.nx_graph.out_edges(source, data="kind"):
            if relation in upstream:
                link(target, source)
            else:
                link(source, target)
    for mechanism in graph.safety_mechanisms.values():
        for mode_id in mechanism.failure_mode_ids:
            link(mode_id, mechanism.id)
    for mode_id, rating in graph.fmea_ratings.items():
        for action in rating.actions:
            for ref in action.evidence_refs:
                link(mode_id, ref)

    for req in graph.requirements.values():
        if req.parent_ref:
            link(req.parent_ref, req.id)
    for fn in graph.functions.values():
        if fn.parent_ref:
            link(fn.parent_ref, fn.id)
        for cid in fn.component_refs:
            link(fn.id, cid)

    # Requirements -> implementing entities
    for entity_map in (
        graph.functions,
        graph.chains,
        graph.components,
        graph.signals,
        graph.frames,
        graph.services,
        graph.ecus,
        graph.ethernet_links,
        graph.buses,
        graph.power_domains,
        graph.harnesses,
        graph.state_machines,
        graph.sequences,
        graph.timing_constraints,
        graph.comm_bindings,
        graph.routings,
        graph.allocations,
        graph.pinouts,
    ):
        for eid, ent in entity_map.items():
            for req_id in ent.req_refs:
                link(req_id, eid)

    for row in safety_rep.fmea:
        link(row.element_id, row.failure_mode_id)
        for req_id in row.req_refs:
            link(req_id, row.failure_mode_id)

    for chain in graph.chains.values():
        if chain.safety_goal_ref:
            link(chain.safety_goal_ref, chain.id)
        for step in chain.steps:
            src_c, _, _ = parse_port_ref(step.from_port)
            dst_c, _, _ = parse_port_ref(step.to_port)
            link(chain.id, src_c)
            link(chain.id, dst_c)
            link(chain.id, step.interface)

    # Component <-> Signal/Service ports & ECU allocation
    for comp in graph.components.values():
        for p in comp.outputs:
            link(comp.id, p.interface_ref)
        for p in comp.inputs:
            link(p.interface_ref, comp.id)

    for alloc in graph.allocations.values():
        link(alloc.component_ref, alloc.ecu_ref)
        link(alloc.component_ref, alloc.id)
        link(alloc.id, alloc.ecu_ref)

    # Signal -> Frame -> Bus -> ECU / Service -> Bus -> ECU
    for frm in graph.frames.values():
        for m in frm.signals:
            link(m.signal_ref, frm.id)

    for bind in graph.comm_bindings.values():
        if bind.frame_binding is not None:
            fb = bind.frame_binding
            link(fb.tx_ecu_ref, fb.frame_ref)
            link(fb.frame_ref, fb.bus_ref)
            link(fb.tx_ecu_ref, bind.id)
            link(fb.frame_ref, bind.id)
            link(bind.id, fb.bus_ref)
            for rx in fb.rx_ecu_refs:
                # Direct frame -> rx_ecu causal link avoids bus-level transitive explosion
                link(fb.frame_ref, rx)
                link(bind.id, rx)
        elif bind.service_binding is not None:
            sb = bind.service_binding
            link(sb.provider_ecu_ref, sb.service_ref)
            link(sb.service_ref, sb.bus_ref)
            link(sb.provider_ecu_ref, bind.id)
            link(sb.service_ref, bind.id)
            link(bind.id, sb.bus_ref)
            for cons in sb.consumer_ecu_refs:
                # Direct service -> consumer_ecu causal link avoids bus-level transitive explosion
                link(sb.service_ref, cons)
                link(bind.id, cons)

    for route in graph.routings.values():
        link(route.source_bus_ref, route.id)
        link(route.id, route.gateway_ecu_ref)
        link(route.id, route.target_bus_ref)
        if route.signal_ref:
            link(route.signal_ref, route.gateway_ecu_ref)
            link(route.signal_ref, route.target_bus_ref)
            link(route.signal_ref, route.id)
        if route.frame_ref:
            link(route.frame_ref, route.gateway_ecu_ref)
            link(route.frame_ref, route.target_bus_ref)
            link(route.frame_ref, route.id)
        if route.target_frame_ref:
            link(route.gateway_ecu_ref, route.target_frame_ref)
            link(route.id, route.target_frame_ref)

    is_schema_1_2 = is_native_architecture_schema(graph.config.schema_version)
    if not is_schema_1_2:
        for pinout in graph.pinouts.values():
            link(pinout.ecu_ref, pinout.id)
            link(pinout.id, pinout.logical_ref)

    for io_alloc in graph.io_allocations.values():
        comp_id, _, _ = parse_port_ref(io_alloc.port_ref)
        link(comp_id, io_alloc.id)
        link(io_alloc.id, io_alloc.ecu_ref)

    # Terminating a cable does not imply forwarding to other ports on that ECU.
    for cable in graph.ethernet_links.values():
        link(cable.a.ecu_ref, cable.id)
        link(cable.b.ecu_ref, cable.id)
        if cable.harness_ref and not is_schema_1_2:
            link(cable.id, cable.harness_ref)

    # Harness -> Wire -> ECU/Fuse/Bus (legacy schemas only)
    if not is_schema_1_2:
        for hrn in graph.harnesses.values():
            for wire in hrn.wires:
                link(hrn.id, wire.id)
                for end in (wire.from_end, wire.to_end):
                    if isinstance(end, EcuPinEndpoint):
                        link(wire.id, end.ecu_ref)
                    elif isinstance(end, FuseEndpoint):
                        link(end.fuse_ref, wire.id)
                if wire.bus_ref:
                    link(wire.bus_ref, wire.id)
                if wire.fuse_ref:
                    link(wire.fuse_ref, wire.id)

    # Behavior entities: StateMachine, Sequence, TimingConstraint
    for sm in graph.state_machines.values():
        if sm.owner_ref:
            link(sm.owner_ref, sm.id)
        for st in sm.states:
            for ch_id in st.active_chains:
                link(sm.id, ch_id)

    for seq in graph.sequences.values():
        if seq.chain_ref:
            link(seq.chain_ref, seq.id)
        for seq_msg in seq.messages:
            sc, _, _ = parse_port_ref(seq_msg.from_port)
            dc, _, _ = parse_port_ref(seq_msg.to_port)
            link(seq.id, sc)
            link(seq.id, dc)
            link(seq.id, seq_msg.interface)

    for tc in graph.timing_constraints.values():
        if tc.chain_ref:
            link(tc.chain_ref, tc.id)

    # PowerDomain -> FuseChannel -> ECU
    for pdom in graph.power_domains.values():
        if pdom.host_ecu_ref:
            link(pdom.host_ecu_ref, pdom.id)
        for ch in pdom.channels:
            link(pdom.id, ch.id)

    for ecu in graph.ecus.values():
        for pwr in (ecu.power_in, ecu.power_in_redundant):
            if pwr is not None:
                link(pwr.source_ref, ecu.id)

    trace_matrix = build_trace_matrix(graph, variant=variant, safety_report=safety_rep)
    req_matrix_out = []
    for r in trace_matrix.requirements:
        direct_ids = [ref.id for ref in r.relations.direct]
        rel_payload: dict[str, list[str]] = {}
        if r.relations.parents:
            rel_payload["parents"] = [ref.id for ref in r.relations.parents]
        if r.relations.children:
            rel_payload["children"] = [ref.id for ref in r.relations.children]
        # "elements" already carries the direct IDs. Retain the optional alias
        # for small native rows, or whenever the two lists actually differ.
        if direct_ids and (direct_ids != r.elements or (
            is_schema_1_2 and len(direct_ids) <= DEFAULT_LIST_CAP
        )):
            rel_payload["direct"] = direct_ids
        if r.relations.derived:
            rel_payload["derived"] = [ref.id for ref in r.relations.derived]
        if r.relations.deployment:
            rel_payload["deployment"] = [ref.id for ref in r.relations.deployment]
        if is_schema_1_2 and r.relations.communication:
            rel_payload["communication"] = [
                ref.id for ref in r.relations.communication if not ref.id.startswith("bind:")
            ]
        row_out: dict[str, Any] = {
            "req_id": r.req_id,
            "title": r.title,
            "asil": r.asil,
            "status": r.status,
            "source": r.source,
            "elements": r.elements,
            "artifacts": [a.path for a in r.artifacts],
            "fmea_rows": r.fmea_rows,
        }
        if rel_payload:
            row_out["relations"] = rel_payload
        req_matrix_out.append(row_out)

    return {
        "forward": {k: sorted(fwd[k]) for k in sorted(fwd) if fwd[k]},
        "backward": {k: sorted(bwd[k]) for k in sorted(bwd) if bwd[k]},
        "requirements_matrix": req_matrix_out,
        "artifacts": trace_matrix.entity_artifacts,
        "artifact_hashes": trace_matrix.artifact_hashes,
        "coverage": {
            "total_requirements": trace_matrix.coverage.total_requirements,
            "linked_requirements": trace_matrix.coverage.linked_requirements,
            "unlinked_requirements": trace_matrix.coverage.unlinked_requirements,
            "total_elements": trace_matrix.coverage.total_elements,
            "traced_elements": trace_matrix.coverage.traced_elements,
        },
    }


def _build_search_index(
    graph: ArchitectureGraph,
    safety_rep: SafetyAnalysisReport,
    entities: dict[str, dict[str, Any]],
) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []

    for req in graph.sorted_values(graph.requirements):
        items.append(
            {
                "id": req.id,
                "kind": "requirement",
                "name": req.title,
                "subtitle": f"{req.status} ({req.source})",
                "asil": req.asil.value,
                "viewpoint": "requirements",
                "req_refs": [req.id],
                "tags": sorted(req.tags),
            }
        )
    for fn in graph.sorted_values(graph.functions):
        items.append(
            {
                "id": fn.id,
                "kind": "function",
                "name": fn.name,
                "subtitle": fn.parent_ref or "Function",
                "asil": fn.asil.value,
                "viewpoint": "functional",
                "req_refs": sorted(fn.req_refs),
                "tags": sorted(fn.tags),
            }
        )
    for comp in graph.sorted_values(graph.components):
        allocs = sorted(graph.allocations_by_component.get(comp.id, []), key=lambda a: a.id)
        ecu_note = (
            allocs[0].ecu_ref if allocs else f"{len(comp.inputs)} in / {len(comp.outputs)} out"
        )
        items.append(
            {
                "id": comp.id,
                "kind": "component",
                "name": comp.name,
                "subtitle": ecu_note,
                "asil": comp.asil.value,
                "viewpoint": "functional",
                "req_refs": sorted(comp.req_refs),
                "tags": sorted(comp.tags),
            }
        )
    for chain in graph.sorted_values(graph.chains):
        items.append(
            {
                "id": chain.id,
                "kind": "chain",
                "name": chain.name,
                "subtitle": f"budget {chain.e2e_latency_budget_ms:g}ms",
                "asil": chain.asil.value,
                "viewpoint": "functional",
                "req_refs": sorted(chain.req_refs),
                "tags": sorted(chain.tags),
            }
        )
    for sig in graph.sorted_values(graph.signals):
        items.append(
            {
                "id": sig.id,
                "kind": "signal",
                "name": sig.name,
                "subtitle": f"{sig.datatype} ({sig.bit_length}b)",
                "asil": sig.asil.value,
                "viewpoint": "network",
                "req_refs": sorted(sig.req_refs),
                "tags": sorted(sig.tags),
            }
        )
    for frm in graph.sorted_values(graph.frames):
        items.append(
            {
                "id": frm.id,
                "kind": "frame",
                "name": frm.name,
                "subtitle": f"{frm.bus_type} 0x{frm.can_id:X} (DLC {frm.dlc})",
                "asil": frm.asil.value,
                "viewpoint": "network",
                "req_refs": sorted(frm.req_refs),
                "tags": sorted(frm.tags),
            }
        )
    for svc in graph.sorted_values(graph.services):
        items.append(
            {
                "id": svc.id,
                "kind": "service",
                "name": svc.name,
                "subtitle": (
                    f"SOME/IP 0x{svc.service_id:04X} v{svc.major_version}.{svc.minor_version}"
                ),
                "asil": svc.asil.value,
                "viewpoint": "network",
                "req_refs": sorted(svc.req_refs),
                "tags": sorted(svc.tags),
            }
        )
    for bus in graph.sorted_values(graph.buses):
        items.append(
            {
                "id": bus.id,
                "kind": "bus",
                "name": bus.name,
                "subtitle": f"{bus.bus_type} {bus.effective_bitrate_kbps:g} kbps",
                "asil": bus.asil.value,
                "viewpoint": "network",
                "req_refs": sorted(bus.req_refs),
                "tags": sorted(bus.tags),
            }
        )
    for cable in graph.sorted_values(graph.ethernet_links):
        items.append(
            {
                "id": cable.id,
                "kind": "ethernet_link",
                "name": cable.name,
                "subtitle": f"{cable.a.port} · {cable.speed_mbps} Mbps · {cable.b.port}",
                "asil": cable.asil.value,
                "viewpoint": "physical",
                "req_refs": sorted(cable.req_refs),
                "tags": sorted(cable.tags),
            }
        )
    for ecu in graph.sorted_values(graph.ecus):
        items.append(
            {
                "id": ecu.id,
                "kind": "ecu",
                "name": ecu.name,
                "subtitle": f"{ecu.ecu_type} / {ecu.os_platform}",
                "asil": ecu.asil_capability.value,
                "viewpoint": "physical",
                "req_refs": sorted(ecu.req_refs),
                "tags": sorted(ecu.tags),
            }
        )
    for pdom in graph.sorted_values(graph.power_domains):
        items.append(
            {
                "id": pdom.id,
                "kind": "power_domain",
                "name": pdom.name,
                "subtitle": f"{pdom.supply_voltage_v:g}V ({len(pdom.channels)} ch)",
                "asil": pdom.asil.value,
                "viewpoint": "power",
                "req_refs": sorted(pdom.req_refs),
                "tags": sorted(pdom.tags),
            }
        )
        for ch in pdom.channels:
            items.append(
                {
                    "id": ch.id,
                    "kind": "fuse_channel",
                    "name": ch.name,
                    "subtitle": f"{ch.rated_current_a:g}A ({pdom.id})",
                    "asil": pdom.asil.value,
                    "viewpoint": "power",
                    "req_refs": sorted(pdom.req_refs),
                    "tags": [],
                }
            )

    for sm in graph.sorted_values(graph.state_machines):
        items.append(
            {
                "id": sm.id,
                "kind": "state_machine",
                "name": sm.name,
                "subtitle": f"{sm.kind} ({len(sm.states)} states)",
                "asil": sm.asil.value,
                "viewpoint": "behavior",
                "req_refs": sorted(sm.req_refs),
                "tags": sorted(sm.tags),
            }
        )
    for seq in graph.sorted_values(graph.sequences):
        items.append(
            {
                "id": seq.id,
                "kind": "sequence",
                "name": seq.name,
                "subtitle": f"{len(seq.messages)} messages",
                "asil": seq.asil.value,
                "viewpoint": "behavior",
                "req_refs": sorted(seq.req_refs),
                "tags": sorted(seq.tags),
            }
        )
    for tc in graph.sorted_values(graph.timing_constraints):
        items.append(
            {
                "id": tc.id,
                "kind": "timing_constraint",
                "name": tc.name,
                "subtitle": f"{tc.kind} <= {tc.max_ms:g}ms",
                "asil": tc.asil.value,
                "viewpoint": "behavior",
                "req_refs": sorted(tc.req_refs),
                "tags": sorted(tc.tags),
            }
        )
    for row in safety_rep.fmea:
        items.append(
            {
                "id": row.failure_mode_id,
                "kind": "failure_mode",
                "name": f"{row.element_name}: {row.failure_mode}",
                "subtitle": f"{row.element_type} · {len(row.affected_chains)} chain(s)",
                "asil": row.max_asil_affected,
                "viewpoint": "safety",
                "req_refs": sorted(row.req_refs),
                "tags": [],
            }
        )

    for eid, kind, record in graph.safety_records():
        reqs = set(getattr(record, "req_refs", ()))
        if source := getattr(record, "source_req_ref", None):
            reqs.add(source)
        items.append({
            "id": eid,
            "kind": kind,
            "name": entities[eid]["name"],
            "subtitle": kind.replace("_", " ").title(),
            "asil": entities[eid]["asil"],
            "viewpoint": "safety",
            "req_refs": sorted(reqs),
            "tags": [code] if (code := getattr(record, "code", None)) else [],
        })
    items.sort(key=lambda item: (item["kind"], item["id"]))
    return items


def _build_entities_index(
    graph: ArchitectureGraph,
    safety_rep: SafetyAnalysisReport | None = None,
) -> dict[str, dict[str, Any]]:
    entities: dict[str, dict[str, Any]] = {}

    for eid, kind, record in graph.safety_records():
        dump = record.model_dump(mode="json")
        entities[eid] = {
            "kind": kind,
            "name": dump.get("name") or dump.get("title") or dump.get("code") or eid,
            "asil": (
                dump.get("asil") or dump.get("approved_asil")
                or dump.get("required_asil") or dump.get("original_asil")
            ),
            "hash": _canonical_hash(dump),
            "summary": {
                k: dump[k] for k in (
                    "code", "approval_status", "status", "reason", "owner", "safe_state",
                    "ftti_ms", "scenario_ref", "safety_goal_ref", "fsr_ref", "element_ref",
                    "source_kind", "total_fit", "independence_status",
                ) if dump.get(k) is not None
            },
        }
    for constraint in graph.constraints.values():
        entities[constraint.id] = {
            "kind": "feature_constraint",
            "name": constraint.reason,
            "asil": None,
            "hash": _canonical_hash(constraint.model_dump(mode="json")),
            "summary": {"kind": constraint.kind, "when": constraint.when,
                        "target": constraint.target},
        }
    for req in graph.sorted_values(graph.requirements):
        dump = req.model_dump(mode="json", exclude_none=True)
        entities[req.id] = {
            "kind": "requirement",
            "name": req.title,
            "asil": req.asil.value,
            "hash": _canonical_hash(dump),
            "summary": {
                "status": req.status,
                "source": req.source,
                **{k: dump[k] for k in ("kind", "parent_ref") if k in dump},
            },
        }
    for fn in graph.sorted_values(graph.functions):
        entities[fn.id] = {
            "kind": "function",
            "name": fn.name,
            "asil": fn.asil.value,
            "hash": _canonical_hash(fn.model_dump(mode="json")),
            "summary": {"parent_ref": fn.parent_ref, "component_refs": sorted(fn.component_refs)},
        }
    for comp in graph.sorted_values(graph.components):
        dump = comp.model_dump(mode="json")
        entities[comp.id] = {
            "kind": "component",
            "name": comp.name,
            "asil": comp.asil.value,
            "hash": _canonical_hash(dump),
            "summary": {
                "period_ms": comp.period_ms,
                "inputs": len(comp.inputs),
                "outputs": len(comp.outputs),
            },
        }
    for chain in graph.sorted_values(graph.chains):
        dump = chain.model_dump(mode="json")
        entities[chain.id] = {
            "kind": "chain",
            "name": chain.name,
            "asil": chain.asil.value,
            "hash": _canonical_hash(dump),
            "summary": {
                "e2e_latency_budget_ms": chain.e2e_latency_budget_ms,
                "active_in_standby": chain.active_in_standby,
                "steps": len(chain.steps),
            },
        }
    for sig in graph.sorted_values(graph.signals):
        dump = sig.model_dump(mode="json")
        entities[sig.id] = {
            "kind": "signal",
            "name": sig.name,
            "asil": sig.asil.value,
            "hash": _canonical_hash(dump),
            "summary": {
                "datatype": sig.datatype,
                "bit_length": sig.bit_length,
                "e2e_profile": sig.e2e_profile.value,
                "unit": sig.unit,
            },
        }
    for frm in graph.sorted_values(graph.frames):
        dump = frm.model_dump(mode="json")
        entities[frm.id] = {
            "kind": "frame",
            "name": frm.name,
            "asil": frm.asil.value,
            "hash": _canonical_hash(dump),
            "summary": {
                "bus_type": frm.bus_type,
                "can_id": f"0x{frm.can_id:X}",
                "dlc": frm.dlc,
                "cycle_time_ms": frm.cycle_time_ms,
                "signal_count": len(frm.signals),
            },
        }
    for svc in graph.sorted_values(graph.services):
        dump = svc.model_dump(mode="json")
        entities[svc.id] = {
            "kind": "service",
            "name": svc.name,
            "asil": svc.asil.value,
            "hash": _canonical_hash(dump),
            "summary": {
                "service_id": f"0x{svc.service_id:04X}",
                "major_version": svc.major_version,
                "minor_version": svc.minor_version,
            },
        }
    for ecu in graph.sorted_values(graph.ecus):
        dump = ecu.model_dump(mode="json")
        for field in ("ethernet_ports", "ethernet_switches"):
            if not dump[field]:
                del dump[field]
        entities[ecu.id] = {
            "kind": "ecu",
            "name": ecu.name,
            "asil": ecu.asil_capability.value,
            "hash": _canonical_hash(dump),
            "summary": {
                "ecu_type": ecu.ecu_type,
                "os_platform": ecu.os_platform,
                "wake_capable": ecu.wake_capable,
                "ip_address": ecu.ip_address,
            },
        }
    for cable in graph.sorted_values(graph.ethernet_links):
        dump = cable.model_dump(mode="json")
        entities[cable.id] = {
            "kind": "ethernet_link",
            "name": cable.name,
            "asil": cable.asil.value,
            "hash": _canonical_hash(dump),
            "summary": {k: dump[k] for k in ("a", "b", "speed_mbps", "harness_ref")},
        }
    for bus in graph.sorted_values(graph.buses):
        dump = bus.model_dump(mode="json")
        if not bus.controller_names:
            del dump["controller_names"]
        entities[bus.id] = {
            "kind": "bus",
            "name": bus.name,
            "asil": bus.asil.value,
            "hash": _canonical_hash(dump),
            "summary": {
                "bus_type": bus.bus_type,
                "bitrate_kbps": bus.effective_bitrate_kbps,
                "bitrate_bps": bus.effective_bitrate_bps,
                "vlan_id": bus.vlan_id,
                "node_count": len(bus.nodes),
            },
        }
    for pdom in graph.sorted_values(graph.power_domains):
        dump = pdom.model_dump(mode="json")
        entities[pdom.id] = {
            "kind": "power_domain",
            "name": pdom.name,
            "asil": pdom.asil.value,
            "hash": _canonical_hash(dump),
            "summary": {
                "supply_voltage_v": pdom.supply_voltage_v,
                "channel_count": len(pdom.channels),
            },
        }
        for ch in pdom.channels:
            ch_dump = ch.model_dump(mode="json")
            entities[ch.id] = {
                "kind": "fuse_channel",
                "name": ch.name,
                "asil": pdom.asil.value,
                "hash": _canonical_hash(ch_dump),
                "summary": {
                    "rated_current_a": ch.rated_current_a,
                    "wake_capable": ch.wake_capable,
                },
            }
    for alloc in graph.sorted_values(graph.allocations):
        dump = alloc.model_dump(mode="json")
        entities[alloc.id] = {
            "kind": "software_allocation",
            "name": alloc.name,
            "asil": (alloc.partition_asil or alloc.asil).value,
            "hash": _canonical_hash(dump),
            "summary": {
                "component_ref": alloc.component_ref,
                "ecu_ref": alloc.ecu_ref,
                "partition": alloc.partition,
            },
        }
    for bind in graph.sorted_values(graph.comm_bindings):
        dump = bind.model_dump(mode="json")
        entities[bind.id] = {
            "kind": "communication_binding",
            "name": bind.name,
            "asil": bind.asil.value,
            "hash": _canonical_hash(dump),
            "summary": (
                {"frame_ref": bind.frame_binding.frame_ref, "bus_ref": bind.frame_binding.bus_ref}
                if bind.frame_binding
                else (
                    {
                        "service_ref": bind.service_binding.service_ref,
                        "bus_ref": bind.service_binding.bus_ref,
                    }
                    if bind.service_binding
                    else {}
                )
            ),
        }
    for route in graph.sorted_values(graph.routings):
        dump = route.model_dump(mode="json")
        entities[route.id] = {
            "kind": "signal_routing",
            "name": route.name,
            "asil": route.asil.value,
            "hash": _canonical_hash(dump),
            "summary": {
                "gateway_ecu_ref": route.gateway_ecu_ref,
                "source_bus_ref": route.source_bus_ref,
                "target_bus_ref": route.target_bus_ref,
                "latency_ms": route.latency_ms,
            },
        }
    is_schema_1_2 = is_native_architecture_schema(graph.config.schema_version)
    if not is_schema_1_2:
        for pinout in graph.sorted_values(graph.pinouts):
            dump = pinout.model_dump(mode="json")
            entities[pinout.id] = {
                "kind": "pinout_mapping",
                "name": pinout.name,
                "asil": pinout.asil.value,
                "hash": _canonical_hash(dump),
                "summary": {
                    "ecu_ref": pinout.ecu_ref,
                    "connector_id": pinout.connector_id,
                    "pin": pinout.pin,
                    "logical_ref": pinout.logical_ref,
                },
            }
    for io_alloc in graph.sorted_values(graph.io_allocations):
        dump = io_alloc.model_dump(mode="json")
        entities[io_alloc.id] = {
            "kind": "io_allocation",
            "name": io_alloc.name,
            "asil": io_alloc.asil.value,
            "hash": _canonical_hash(dump),
            "summary": {
                "ecu_ref": io_alloc.ecu_ref,
                "channel": io_alloc.channel,
                "channel_type": io_alloc.channel_type.value,
                "port_ref": io_alloc.port_ref,
            },
        }
    for did in graph.sorted_values(graph.dids):
        dump = did.model_dump(mode="json")
        entities[did.id] = {
            "kind": "did",
            "name": did.name,
            "asil": did.asil.value,
            "hash": _canonical_hash(dump),
            "summary": {
                "did": f"0x{did.did:04X}",
                "access": did.access,
                "data_length_bytes": did.data_length_bytes,
            },
        }
    for dtc in graph.sorted_values(graph.dtcs):
        dump = dtc.model_dump(mode="json")
        entities[dtc.id] = {
            "kind": "dtc",
            "name": dtc.name,
            "asil": dtc.asil.value,
            "hash": _canonical_hash(dump),
            "summary": {"dtc_code": dtc.dtc_code, "severity": dtc.severity},
        }
    for sm in graph.sorted_values(graph.state_machines):
        dump = sm.model_dump(mode="json")
        entities[sm.id] = {
            "kind": "state_machine",
            "name": sm.name,
            "asil": sm.asil.value,
            "hash": _canonical_hash(dump),
            "summary": {
                "kind": sm.kind,
                "initial_state": sm.initial_state,
                "states": len(sm.states),
            },
        }
    for seq in graph.sorted_values(graph.sequences):
        dump = seq.model_dump(mode="json")
        entities[seq.id] = {
            "kind": "sequence",
            "name": seq.name,
            "asil": seq.asil.value,
            "hash": _canonical_hash(dump),
            "summary": {"chain_ref": seq.chain_ref, "messages": len(seq.messages)},
        }
    for tc in graph.sorted_values(graph.timing_constraints):
        dump = tc.model_dump(mode="json")
        entities[tc.id] = {
            "kind": "timing_constraint",
            "name": tc.name,
            "asil": tc.asil.value,
            "hash": _canonical_hash(dump),
            "summary": {"kind": tc.kind, "max_ms": tc.max_ms, "chain_ref": tc.chain_ref},
        }
    if not is_schema_1_2:
        for hrn in graph.sorted_values(graph.harnesses):
            dump = hrn.model_dump(mode="json")
            entities[hrn.id] = {
                "kind": "harness",
                "name": hrn.name,
                "asil": hrn.asil.value,
                "hash": _canonical_hash(dump),
                "summary": {"wires": len(hrn.wires)},
            }
            for wire in sorted(hrn.wires, key=lambda w: w.id):
                w_dump = wire.model_dump(mode="json")
                entities[wire.id] = {
                    "kind": "wire",
                    "name": wire.signal_name or wire.id,
                    "asil": hrn.asil.value,
                    "hash": _canonical_hash(w_dump),
                    "summary": {
                        "harness_id": hrn.id,
                        "gauge_mm2": wire.cross_section_mm2,
                        "bus_ref": wire.bus_ref,
                        "fuse_ref": wire.fuse_ref,
                    },
                }
    if safety_rep is not None:
        for row in safety_rep.fmea:
            rating = graph.fmea_ratings.get(row.failure_mode_id)
            fm_attrs = {
                "element_id": row.element_id,
                "severity": row.severity,
                "occurrence": row.occurrence,
                "detection": row.detection_rating,
                "rpn": row.rpn,
                "status": row.status,
                "effect": row.local_effect,
            }
            entities[row.failure_mode_id] = {
                "kind": "failure_mode",
                "name": f"{row.element_name}: {row.failure_mode}",
                "asil": row.max_asil_affected,
                "hash": _canonical_hash(
                    {
                        "failure_mode_id": row.failure_mode_id,
                        "failure_mode": row.failure_mode,
                        "max_asil_affected": row.max_asil_affected,
                        **({"rating": rating.model_dump(mode="json")} if rating else {}),
                        **fm_attrs,
                    }
                ),
                "summary": fm_attrs,
            }

    return {eid: entities[eid] for eid in sorted(entities)}


def build_graph_json_payload(
    graph: ArchitectureGraph,
    *,
    variant: str | None = None,
    release: str = "main",
    dataset: str = "architecture",
    plugins: bool = True,
    include_cross_variant: bool = True,
) -> dict[str, Any]:
    """Compile a validated ArchitectureGraph into scale-guarded normalized JSON schema v2.1."""
    frames_by_sig: dict[str, list[str]] = {}
    for frm in graph.sorted_values(graph.frames):
        for m in frm.signals:
            frames_by_sig.setdefault(m.signal_ref, []).append(frm.id)

    chain_latencies = _compute_chain_latency(graph, frames_by_sig)
    findings = create_default_engine(graph.config, plugins=plugins).run(graph)

    # Scale-guarded safety analysis: omit UNAFFECTED rows, cap cut sets at order<=3 / top 50,
    # and export DAG fault trees only for safety-relevant chains (asil != QM or safety_goal_ref).
    safety_rep = analyze_safety(
        graph,
        variant=variant,
        include_unaffected=False,
        max_cut_set_order=3,
        max_cut_sets_per_chain=50,
        fta_safety_only=True,
    )
    entities = _build_entities_index(graph, safety_rep)

    is_schema_1_2 = is_native_architecture_schema(graph.config.schema_version)
    counts = {
        "requirements": len(graph.requirements),
        "functions": len(graph.functions),
        "components": len(graph.components),
        "chains": len(graph.chains),
        "state_machines": len(graph.state_machines),
        "sequences": len(graph.sequences),
        "timing_constraints": len(graph.timing_constraints),
        "signals": len(graph.signals),
        "frames": len(graph.frames),
        "services": len(graph.services),
        **({"dids": len(graph.dids)} if graph.dids else {}),
        **({"dtcs": len(graph.dtcs)} if graph.dtcs else {}),
        "ecus": len(graph.ecus),
        **({"ethernet_links": len(graph.ethernet_links)} if graph.ethernet_links else {}),
        "buses": len(graph.buses),
        "power_domains": len(graph.power_domains),
        "fuse_channels": len(graph.fuse_channels),
        "harnesses": 0 if is_schema_1_2 else len(graph.harnesses),
        "wires": 0 if is_schema_1_2 else len(graph.wires),
        "allocations": len(graph.allocations),
        **({"io_allocations": len(graph.io_allocations)} if graph.io_allocations else {}),
        "comm_bindings": len(graph.comm_bindings),
        "routings": len(graph.routings),
        "pinouts": 0 if is_schema_1_2 else len(graph.pinouts),
        "fmea_rows": len(safety_rep.fmea),
        "single_point_faults": len(safety_rep.single_point_faults),
    }

    resources_report = build_resource_report(graph)
    drc_error_refs = tuple(
        f.entity_id or f.rule_id for f in findings if f.severity == Severity.ERROR
    )
    drc_warning_count = sum(1 for f in findings if f.severity == Severity.WARNING)
    readiness = assess_architecture(
        graph,
        variant or "",
        findings=drc_error_refs,
        warning_count=drc_warning_count,
        resources=resources_report,
        safety_report=safety_rep,
    )

    def _serialize_coverage(entry: Coverage) -> dict[str, Any]:
        rec: dict[str, Any] = {
            "key": entry.key,
            "status": entry.status,
            "scope": entry.scope,
            "detail": entry.detail,
        }
        if entry.variant:
            rec["variant"] = entry.variant
        if entry.refs:
            rec["refs"] = list(entry.refs[:20])
        return rec

    readiness_payload: dict[str, Any] = {
        "coverage": [_serialize_coverage(item) for item in readiness.coverage],
        "release_blockers": [
            {
                "code": "RELEASE-" + item.key.upper().replace("_", "-"),
                "severity": "ERROR",
                "message": item.detail,
                "id": item.refs[0] if item.refs else None,
                **({"variant": item.variant} if item.variant else {}),
            }
            for item in readiness.blockers
        ],
    }

    compact_resources = {
        **resources_report,
        "power": {
            **resources_report["power"],
            "modes": {
                m: {k: v for k, v in mdata.items() if k != "findings"}
                for m, mdata in resources_report["power"]["modes"].items()
            },
        },
    }
    architecture_views = export_architecture_payload(
        graph, include_cross_variant=include_cross_variant
    )
    traceability_payload = _build_traceability(graph, safety_rep, variant=variant)
    arch_trace = architecture_views.get("traceability", {})
    for key in ("direct_link_coverage", "end_to_end_trace_coverage"):
        if key in arch_trace:
            traceability_payload["coverage"][key] = arch_trace[key]
    return {
        "meta": {
            "schema_version": SCHEMA_VERSION,
            "project_schema_version": graph.config.schema_version,
            "design_scope": graph.config.design_scope,
            **(
                {"architecture_scope": graph.config.architecture_scope.model_dump(mode="json")}
                if graph.config.architecture_scope is not None
                else {}
            ),
            "project_name": graph.config.project_name,
            "description": graph.config.description,
            "dataset": dataset,
            "release": release,
            "variant": variant,
            "counts": counts,
        },
        "readiness": readiness_payload,
        "health_summary": (
            readiness.health_summary.as_record() if readiness.health_summary is not None else None
        ),
        "architecture_resources": compact_resources,
        "network_analysis": readiness.network_report(),
        "viewpoints": {
            "functional": _build_functional_viewpoint(graph, chain_latencies),
            "network": _build_network_viewpoint(graph),
            "physical": _build_physical_viewpoint(graph),
            "power": _build_power_viewpoint(graph),
            "behavior": _build_behavior_viewpoint(graph, variant=variant),
            "safety": _build_safety_viewpoint(safety_rep),
        },
        "traceability": traceability_payload,
        # Schema 1.4 / Arction 0.7 additive sections (ADR 0040-0043), consumed by
        # Studio and Web Explorer 2.4.0+. Older readers ignore unknown keys.
        "safety_evidence": export_hara_payload(graph),
        "safety_quant": graph_safety_quant_payload(graph, safety_rep),
        "architecture_views": architecture_views,
        "variants": export_variants_payload(graph),
        # Schema 1.5 / Arction 0.8 additive sections (ADR 0044-0048), consumed by
        # Studio and Web Explorer 2.5.0.
        "v08_views": {
            "pdu_nm": analyze_pdu_and_nm(graph),
            "soa_instances": analyze_soa_instances(graph),
            "ethernet_qos": analyze_ethernet_qos(graph),
            "diagnostics": analyze_diagnostics(graph),
            "cybersecurity": analyze_cybersecurity(graph),
        },
        # Schema 1.6 / Arction 0.9 additive sections (ADR 0052-0053), consumed by
        # Studio and Web Explorer 2.6.0.
        "v09_views": {
            "bom": analyze_bom(graph).to_dict(),
            "ota": analyze_ota(graph).to_dict(),
        },
        "search_index": _build_search_index(graph, safety_rep, entities),
        "drc_summary": {
            "error_count": sum(1 for f in findings if f.severity == Severity.ERROR),
            "warning_count": sum(1 for f in findings if f.severity == Severity.WARNING),
            "findings": [
                {
                    "rule_id": f.rule_id,
                    "severity": f.severity.value,
                    "entity_id": f.entity_id,
                    "location": f.location.format() if f.location else None,
                    "message": f.message,
                    "hint": f.hint,
                }
                for f in findings
            ],
        },
        "locations": {
            eid: loc.format() for eid, loc in sorted(graph.locations.items()) if eid in entities
        },
        "entities": entities,
    }


def export_graph_json(
    graph: ArchitectureGraph,
    out_path: Path,
    *,
    variant: str | None = None,
    release: str = "main",
    dataset: str = "architecture",
    plugins: bool = True,
    include_cross_variant: bool = True,
) -> Path:
    """Write normalized Graph JSON v2.1 payload deterministically to `out_path`."""
    payload = build_graph_json_payload(
        graph, variant=variant, release=release, dataset=dataset, plugins=plugins,
        include_cross_variant=include_cross_variant,
    )
    out_path.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(payload, indent=2, sort_keys=True)
    if len(text) >= 4 * 1024 * 1024:
        # Match the portal's wire encoding for large architecture snapshots.
        text = json.dumps(payload, separators=(",", ":"), sort_keys=True)
    out_path.write_text(text + "\n", encoding="utf-8")
    return out_path


def _discover_git_tags(project_path: Path, max_tags: int) -> tuple[Path, str, list[str]] | None:
    if max_tags <= 0:
        return None
    resolved = project_path.resolve()
    top_proc = subprocess.run(
        ["git", "-C", str(resolved), "rev-parse", "--show-toplevel"],
        capture_output=True,
        text=True,
        check=False,
        timeout=30,
    )
    if top_proc.returncode != 0:
        return None
    git_root = Path(top_proc.stdout.strip()).resolve()
    rel_subpath = resolved.relative_to(git_root).as_posix()

    tag_proc = subprocess.run(
        [
            "git",
            "-C",
            str(git_root),
            "tag",
            "-l",
            "v*",
            "--sort=-version:refname",
            "--sort=-creatordate",
        ],
        capture_output=True,
        text=True,
        check=False,
        timeout=30,
    )
    if tag_proc.returncode != 0:
        return None
    tags = [line.strip() for line in tag_proc.stdout.splitlines() if line.strip()][:max_tags]
    if not tags:
        return None
    return git_root, rel_subpath, tags


def _safe_path_segment(value: str) -> str:
    """Sanitize a release/dataset/variant name for use as a single path segment."""
    cleaned = re.sub(r"[^A-Za-z0-9._-]+", "_", value).strip("._")
    if not cleaned or cleaned in {".", ".."}:
        raise ValueError(f"Unsafe path segment: '{value}'")
    return cleaned


def _safe_extract_tar(tar: tarfile.TarFile, dest: Path) -> None:
    """Safely extract tar archive entries strictly within dest."""
    if sys.version_info >= (3, 11, 4):
        tar.extractall(path=dest, filter="data")
        return
    dest_resolved = dest.resolve()
    safe_members: list[tarfile.TarInfo] = []
    for member in tar.getmembers():
        if member.issym() or member.islnk() or member.isdev():
            continue
        member_target = (dest_resolved / member.name).resolve()
        if not member_target.is_relative_to(dest_resolved):
            raise ValueError(f"Tar archive member escapes destination: {member.name}")
        safe_members.append(member)
    tar.extractall(path=dest_resolved, members=safe_members)


def _export_loaded_project_snapshots(
    loaded: LoadedProject,
    *,
    dataset: str,
    dataset_label: str,
    release: str,
    out_dir: Path,
    is_primary_release: bool,
) -> list[dict[str, Any]]:
    snapshots: list[dict[str, Any]] = []
    declared_variants = sorted(v.id for v in loaded.variants)
    out_resolved = out_dir.resolve()
    safe_dataset = _safe_path_segment(dataset)
    safe_release = _safe_path_segment(release)

    if declared_variants:
        default_var = loaded.config.default_variant or declared_variants[0]
        for vid in declared_variants:
            sliced = slice_project_variant(loaded, vid)
            graph, diags = build_graph(sliced)
            if diags:
                msg = "; ".join(d.format() for d in diags[:5])
                raise ValueError(
                    f"Validation failed for dataset='{dataset}', release='{release}', "
                    f"variant='{vid}': {msg}"
                )
            safe_vid = _safe_path_segment(vid)
            rel_path = f"{safe_dataset}/{safe_release}/{safe_vid}.json"
            payload = build_graph_json_payload(graph, variant=vid, release=release, dataset=dataset)
            target = (out_resolved / rel_path).resolve()
            if not target.is_relative_to(out_resolved):
                raise ValueError(f"Snapshot output path escapes out_dir: {rel_path}")
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(
                json.dumps(payload, separators=(",", ":"), sort_keys=True) + "\n", encoding="utf-8"
            )
            snapshots.append(
                {
                    "id": f"{dataset}:{release}:{vid}",
                    "dataset": dataset,
                    "dataset_label": dataset_label,
                    "release": release,
                    "variant": vid,
                    "path": rel_path,
                    "counts": payload["meta"]["counts"],
                    "is_default": is_primary_release and (vid == default_var),
                }
            )
    else:
        graph, diags = build_graph(loaded)
        if diags:
            msg = "; ".join(d.format() for d in diags[:5])
            raise ValueError(
                f"Validation failed for dataset='{dataset}', release='{release}': {msg}"
            )
        rel_path = f"{safe_dataset}/{safe_release}/default.json"
        payload = build_graph_json_payload(graph, variant=None, release=release, dataset=dataset)
        target = (out_resolved / rel_path).resolve()
        if not target.is_relative_to(out_resolved):
            raise ValueError(f"Snapshot output path escapes out_dir: {rel_path}")
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(
            json.dumps(payload, separators=(",", ":"), sort_keys=True) + "\n", encoding="utf-8"
        )
        snapshots.append(
            {
                "id": f"{dataset}:{release}:default",
                "dataset": dataset,
                "dataset_label": dataset_label,
                "release": release,
                "variant": "default",
                "path": rel_path,
                "counts": payload["meta"]["counts"],
                "is_default": is_primary_release,
            }
        )
    return snapshots


def _export_project_with_tags(
    project_path: Path,
    out_dir: Path,
    *,
    max_tags: int,
    is_primary: bool,
    datasets_meta: dict[str, dict[str, Any]],
    all_snapshots: list[dict[str, Any]],
) -> LoadedProject:
    loaded = load_project(project_path)
    if loaded.errors:
        msg = "; ".join(e.format() for e in loaded.errors[:5])
        raise ValueError(f"Failed to load project '{project_path}': {msg}")

    dataset_id = _slugify(loaded.config.project_name)
    if dataset_id in datasets_meta:
        suffix = 2
        while f"{dataset_id}_{suffix}" in datasets_meta:
            suffix += 1
        dataset_id = f"{dataset_id}_{suffix}"
    dataset_label = loaded.config.project_name

    datasets_meta[dataset_id] = {
        "id": dataset_id,
        "label": dataset_label,
        "description": loaded.config.description,
        "releases": ["main"],
        "variants": sorted(v.id for v in loaded.variants) or ["default"],
    }

    all_snapshots.extend(
        _export_loaded_project_snapshots(
            loaded,
            dataset=dataset_id,
            dataset_label=dataset_label,
            release="main",
            out_dir=out_dir,
            is_primary_release=is_primary,
        )
    )

    tag_info = _discover_git_tags(project_path, max_tags)
    if tag_info is not None:
        git_root, rel_subpath, tags = tag_info
        for tag in tags:
            cmd = ["git", "-C", str(git_root), "archive", "--format=tar", tag]
            if rel_subpath and rel_subpath != ".":
                cmd.append(rel_subpath)
            proc = subprocess.run(cmd, capture_output=True, check=False, timeout=30)
            if proc.returncode != 0:
                continue
            with tempfile.TemporaryDirectory(prefix="arction-portal-tag-") as tmp:
                tmp_path = Path(tmp)
                with tarfile.open(fileobj=io.BytesIO(proc.stdout), mode="r:") as tar:
                    _safe_extract_tar(tar, tmp_path)
                target_dir = (
                    tmp_path / rel_subpath if (rel_subpath and rel_subpath != ".") else tmp_path
                )
                if not (target_dir / "arction.yaml").is_file():
                    continue
                tag_loaded = load_project(target_dir)
                if tag_loaded.errors:
                    continue
                try:
                    tag_snaps = _export_loaded_project_snapshots(
                        tag_loaded,
                        dataset=dataset_id,
                        dataset_label=dataset_label,
                        release=tag,
                        out_dir=out_dir,
                        is_primary_release=False,
                    )
                except ValueError:
                    continue
                all_snapshots.extend(tag_snaps)
                if tag not in datasets_meta[dataset_id]["releases"]:
                    datasets_meta[dataset_id]["releases"].append(tag)
                for snap in tag_snaps:
                    if snap["variant"] not in datasets_meta[dataset_id]["variants"]:
                        datasets_meta[dataset_id]["variants"].append(snap["variant"])
                datasets_meta[dataset_id]["variants"].sort()
    return loaded


def export_portal_data(
    project_path: Path,
    out_dir: Path,
    *,
    max_tags: int = 5,
    include_scale: bool = True,
    extra_projects: list[Path] | None = None,
) -> Path:
    """Export normalized JSON snapshots + manifest.json for the static Web Explorer portal."""
    out_dir.mkdir(parents=True, exist_ok=True)

    all_snapshots: list[dict[str, Any]] = []
    datasets_meta: dict[str, dict[str, Any]] = {}

    loaded = _export_project_with_tags(
        project_path,
        out_dir,
        max_tags=max_tags,
        is_primary=True,
        datasets_meta=datasets_meta,
        all_snapshots=all_snapshots,
    )

    for extra_path in extra_projects or ():
        _export_project_with_tags(
            extra_path,
            out_dir,
            max_tags=max_tags,
            is_primary=False,
            datasets_meta=datasets_meta,
            all_snapshots=all_snapshots,
        )

    if include_scale:
        from arction.benchmarks.scale_gen import build_scale_vehicle_loaded_project

        scale_loaded = build_scale_vehicle_loaded_project()
        scale_dataset = "full_vehicle_50ecu"
        scale_label = "Full Vehicle 50+ ECU (Zonal EV)"
        datasets_meta[scale_dataset] = {
            "id": scale_dataset,
            "label": scale_label,
            "description": scale_loaded.config.description,
            "releases": ["main"],
            "variants": sorted(v.id for v in scale_loaded.variants),
        }
        all_snapshots.extend(
            _export_loaded_project_snapshots(
                scale_loaded,
                dataset=scale_dataset,
                dataset_label=scale_label,
                release="main",
                out_dir=out_dir,
                is_primary_release=False,
            )
        )

    default_snap = next((s for s in all_snapshots if s["is_default"]), None)
    manifest = {
        "schema_version": SCHEMA_VERSION,
        "generated_from": {
            "project_name": loaded.config.project_name,
            "source_dir": project_path.resolve().name,
        },
        "default_snapshot_id": default_snap["id"] if default_snap else None,
        "datasets": [datasets_meta[k] for k in sorted(datasets_meta)],
        "snapshots": all_snapshots,
    }
    manifest_path = out_dir / "manifest.json"
    manifest_path.write_text(
        json.dumps(manifest, indent=2, sort_keys=True) + "\n", encoding="utf-8"
    )
    return out_dir
