"""Derive architecture power and hardware I/O views from a variant-sliced graph."""

from __future__ import annotations

from collections import Counter
from dataclasses import asdict
from typing import TYPE_CHECKING, Any

from arction.analysis.architecture_resources import (
    Finding,
    IOAssessment,
    PowerScenario,
    analyze_power,
    assess_io,
    recommend_channels,
)
from arction.schema.architecture_resources import PowerFeed

if TYPE_CHECKING:
    from arction.core.graph import ArchitectureGraph


def _format_scenario(scenario: PowerScenario) -> dict[str, Any]:
    resources = []
    for key in sorted(scenario.usage_w.keys() | scenario.capacities_w.keys()):
        usage = scenario.usage_w.get(key, 0.0)
        capacity = scenario.capacities_w.get(key)
        utilization = (
            round(usage / capacity, 4)
            if capacity is not None and capacity > 0
            else None
        )
        resources.append(
            {
                "kind": key[0],
                "id": key[1],
                "usage_w": usage,
                "capacity_w": capacity,
                "utilization": utilization,
            }
        )
    return {
        "failed": scenario.failed,
        "unsupplied": scenario.unsupplied,
        "overloaded": scenario.overloaded,
        "unknown": scenario.unknown,
        "resources": resources,
    }


def assess_graph_io(graph: ArchitectureGraph) -> IOAssessment:
    """Use the same sliced deployment and hardware inventory for DRC and reporting."""
    return assess_io(
        {
            ecu.id: ecu.hardware_channels for ecu in graph.sorted_values(graph.ecus)
            if ecu.hardware_channels
        },
        graph.sorted_values(graph.io_allocations),
        deployed_ecus={
            comp_id: frozenset(a.ecu_ref for a in allocs)
            for comp_id, allocs in graph.allocations_by_component.items()
        },
    )


def build_resource_report(graph: ArchitectureGraph) -> dict[str, Any]:
    """Return one deterministic JSON-serializable contract for CLI, Studio, and exports."""
    power_findings: list[Finding] = []
    scope = graph.config.architecture_scope
    power_required = scope is not None and scope.power_architecture == "required"
    io_required = scope is not None and scope.hardware_io == "required"
    missing_ecu_loads = []
    loads = {}
    feeds = []
    modes = {"typical", "peak", "sleep"}
    redundant: set[str] = set()
    for ecu in graph.sorted_values(graph.ecus):
        if ecu.power_consumption is not None:
            loads[ecu.id] = ecu.power_consumption
            modes.update(ecu.power_consumption.operating_modes)
        elif power_required:
            missing_ecu_loads.append(ecu.id)
        if ecu.power_redundant:
            redundant.add(ecu.id)
        for priority, power in enumerate((ecu.power_in, ecu.power_in_redundant)):
            if power is None:
                continue
            domain = graph.power_domain_of_fuse(power.source_ref)
            fuse = graph.fuse_channels.get(power.source_ref)
            if domain is None or fuse is None:
                power_findings.append(
                    Finding("POWER-MISSING-FEED", ecu.id, f"Unknown feed {power.source_ref}")
                )
                continue
            upstream: dict[str, float | None] = {}
            visited = {domain.id}
            root = domain
            while root.source_ref is not None and root.source_ref in graph.power_domains:
                root = graph.power_domains[root.source_ref]
                if root.id in visited:
                    power_findings.append(Finding(
                        "POWER-CYCLE", ecu.id, f"Supply cycle includes {root.id}",
                    ))
                    break
                visited.add(root.id)
                upstream[root.id] = root.capacity_w
            else:
                root_source = root.source_ref or root.id
                upstream_capacity = root.source_capacity_w
                derating = (
                    fuse.derating_factor
                    if fuse.derating_factor is not None
                    else graph.config.drc.default_fuse_derating
                )
                feeds.append(PowerFeed(
                    ecu_ref=ecu.id,
                    source_ref=root_source,
                    domain_ref=domain.id,
                    channel_ref=power.source_ref,
                    voltage_v=domain.supply_voltage_v,
                    nominal_voltage_v=power.nominal_voltage_v,
                    channel_capacity_w=domain.supply_voltage_v * fuse.rated_current_a * derating,
                    input_capacity_w=power.nominal_voltage_v * power.max_current_a,
                    domain_capacity_w=domain.capacity_w,
                    upstream_domains=upstream,
                    source_capacity_w=upstream_capacity,
                    priority=priority,
                ))

    for ecu_id in missing_ecu_loads:
        power_findings.append(Finding("POWER-UNKNOWN", ecu_id, "No ECU power consumption modeled."))

    per_mode: dict[str, Any] = {}
    for mode in sorted(modes):
        if not (loads or feeds or redundant or power_findings):
            break
        report = analyze_power(loads, feeds, mode, frozenset(redundant))
        per_mode[mode] = {
            "normal": _format_scenario(report.normal),
            "failures": [_format_scenario(scenario) for scenario in report.failures],
            "findings": [asdict(item) for item in report.findings],
        }
    all_power_findings = [*map(asdict, power_findings)]
    all_power_findings.extend(
        dict(item, mode=mode) for mode, row in per_mode.items() for item in row["findings"]
    )
    io = assess_graph_io(graph)
    channels, allocations = io.channels, io.allocations
    counts = Counter((alloc.ecu_ref, alloc.channel) for alloc in allocations)
    hardware_ports = sorted(
        (
            f"{comp.id}.{direction}.{port.name}", comp.id, port.hardware_io
        )
        for comp in graph.sorted_values(graph.components)
        for direction, ports in (("in", comp.inputs), ("out", comp.outputs))
        for port in ports if port.hardware_io is not None
    )
    allocated_ports = {alloc.port_ref for alloc in allocations}
    unallocated_ports = [ref for ref, _, _ in hardware_ports if ref not in allocated_ports]
    channel_lookup = {
        (ecu, ch.name): ch
        for ecu, items in channels.items()
        for ch in items
    }
    recommendations = [
        {
            "port_ref": ref,
            "channel_type": channel_type.value,
            "candidates": [
                {
                    "ecu_ref": ecu,
                    "channel": candidate,
                    "reason": (
                        f"Deployed ECU '{ecu}' has compatible {channel_type.value} "
                        f"({channel_type.direction}) channel '{candidate}' with "
                        f"{channel_lookup[(ecu, candidate)].capacity - counts[ecu, candidate]} "
                        "free slot(s)."
                    ),
                }
                for ecu in sorted(
                    {a.ecu_ref for a in graph.allocations_by_component.get(comp, [])}
                )
                for candidate in recommend_channels(channels, allocations, ecu, ref, channel_type)
            ],
        }
        for ref, comp, channel_type in hardware_ports if ref not in allocated_ports
    ]
    inventory_totals: dict[tuple[str, str], dict[str, int]] = {}
    channel_rows: list[dict[str, Any]] = []
    for ecu_id, items in channels.items():
        for channel in sorted(items, key=lambda x: x.name):
            used = counts[ecu_id, channel.name]
            available = max(0, channel.capacity - used)
            channel_rows.append(
                {
                    "ecu_ref": ecu_id,
                    **channel.model_dump(mode="json", exclude_none=True),
                    "used": used,
                    "available": available,
                }
            )
            inv_key = (ecu_id, channel.channel_type.value)
            bucket = inventory_totals.setdefault(inv_key, {"used": 0, "total": 0, "available": 0})
            bucket["used"] += used
            bucket["total"] += channel.capacity
            bucket["available"] += available
    inventory = [
        {"ecu_ref": ecu, "channel_type": ctype, **stats}
        for (ecu, ctype), stats in sorted(inventory_totals.items())
    ]
    return {
        "power": {
            "status": (
                "failed" if any(item["code"] != "POWER-UNKNOWN" for item in all_power_findings)
                else "not_assessed" if all_power_findings
                else "passed" if per_mode else "not_applicable"
            ),
            "findings": all_power_findings,
            "modes": per_mode,
        },
        "hardware_io": {
            "status": (
                "failed" if io.findings
                else "not_assessed" if unallocated_ports or (io_required and not hardware_ports)
                else "passed" if channels or allocations else "not_applicable"
            ),
            "findings": [asdict(item) for item in io.findings],
            "unallocated_ports": unallocated_ports,
            "recommendations": recommendations,
            "channels": channel_rows,
            "inventory": inventory,
            "allocations": [
                allocation.model_dump(mode="json", exclude_none=True) for allocation in allocations
            ],
        },
    }
