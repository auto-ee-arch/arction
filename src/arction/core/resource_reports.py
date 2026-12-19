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


def _format_scenario(
    scenario: PowerScenario,
    *,
    include_all_contributors: bool = True,
    omit_zero_usage: bool = False,
) -> dict[str, Any]:
    resources = []
    contributors_by_resource: dict[str, list[dict[str, Any]]] = {}
    for key in sorted(scenario.usage_w.keys() | scenario.capacities_w.keys()):
        usage = scenario.usage_w.get(key, 0.0)
        if omit_zero_usage and usage == 0.0 and key != scenario.failed:
            continue
        capacity = scenario.capacities_w.get(key)
        utilization = (
            round(usage / capacity, 4)
            if capacity is not None and capacity > 0
            else None
        )
        row: dict[str, Any] = {
            "kind": key[0],
            "id": key[1],
            "usage_w": round(usage, 4),
            "capacity_w": round(capacity, 4) if capacity is not None else None,
            "utilization": utilization,
        }
        if key in scenario.control_w or key in scenario.actuation_w:
            row["control_w"] = round(scenario.control_w.get(key, 0.0), 4)
            row["actuation_w"] = round(scenario.actuation_w.get(key, 0.0), 4)
        resources.append(row)
        is_overloaded = capacity is not None and usage > capacity + 1e-9
        contribs = scenario.contributors.get(key)
        if contribs and (is_overloaded or (include_all_contributors and key[0] == "channel")):
            contributors_by_resource[f"{key[0]}:{key[1]}"] = [
                {
                    "ecu_ref": c.ecu_ref,
                    "demand_w": c.demand_w,
                    **({"control_w": c.control_w} if c.control_w is not None else {}),
                    **({"actuation_w": c.actuation_w} if c.actuation_w is not None else {}),
                }
                for c in contribs
            ]
    out: dict[str, Any] = {
        "failed": scenario.failed,
        "unsupplied": scenario.unsupplied,
        "overloaded": scenario.overloaded,
        "resources": resources,
    }
    if not omit_zero_usage:
        out["unknown"] = scenario.unknown
    if contributors_by_resource:
        out["contributors"] = contributors_by_resource
    return out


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
            modes.update(ecu.power_consumption.mode_breakdowns)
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
                sw_ms = (
                    power.switchover_time_ms
                    if power.switchover_time_ms is not None
                    else domain.switchover_time_ms
                )
                bk_min = (
                    power.backup_runtime_min
                    if power.backup_runtime_min is not None
                    else domain.backup_runtime_min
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
                    return_path_ref=power.return_path_ref or domain.return_path_ref,
                    switchover_time_ms=sw_ms,
                    backup_runtime_min=bk_min,
                ))

    for ecu_id in missing_ecu_loads:
        power_findings.append(Finding("POWER-UNKNOWN", ecu_id, "No ECU power consumption modeled."))

    per_mode: dict[str, Any] = {}
    for mode in sorted(modes):
        if not (loads or feeds or redundant or power_findings):
            break
        report = analyze_power(loads, feeds, mode, frozenset(redundant))
        per_mode[mode] = {
            "normal": _format_scenario(report.normal, include_all_contributors=True),
            "failures": [
                _format_scenario(
                    scenario, include_all_contributors=False, omit_zero_usage=True
                )
                for scenario in report.failures
            ],
            "findings": [asdict(item) for item in report.findings],
        }
    all_power_findings = [*map(asdict, power_findings)]
    all_power_findings.extend(
        dict(item, mode=mode) for mode, row in per_mode.items() for item in row["findings"]
    )

    # Continuity verification guard (HW01-AC4): dual feeds without switchover_time_ms and
    # backup_runtime_min must explicitly declare continuity_status = "unverified".
    feeds_by_ecu: dict[str, list[PowerFeed]] = {}
    for feed in feeds:
        feeds_by_ecu.setdefault(feed.ecu_ref, []).append(feed)

    continuity_rows: list[dict[str, Any]] = []
    for ecu in graph.sorted_values(graph.ecus):
        if not (ecu.power_redundant or ecu.power_in_redundant is not None):
            continue
        ecu_feeds = feeds_by_ecu.get(ecu.id, [])
        backup_feeds = [f for f in ecu_feeds if f.priority > 0]
        sw_ms = next(
            (f.switchover_time_ms for f in backup_feeds if f.switchover_time_ms is not None),
            None,
        )
        bk_min = next(
            (f.backup_runtime_min for f in backup_feeds if f.backup_runtime_min is not None),
            None,
        )
        missing: list[str] = []
        if sw_ms is None:
            missing.append("switchover_time_ms")
        if bk_min is None:
            missing.append("backup_runtime_min")
        status_c = "verified_parameters" if not missing else "unverified"
        continuity_rows.append(
            {
                "ecu_ref": ecu.id,
                "continuity_status": status_c,
                "switchover_time_ms": sw_ms,
                "backup_runtime_min": bk_min,
                "missing_fields": missing,
                "note": (
                    "Backup switchover and hold-up runtime parameters declared."
                    if not missing
                    else (
                        "Dual-feed presence does not prove uninterrupted power continuity; "
                        f"missing {', '.join(missing)}."
                    )
                ),
            }
        )
    overall_continuity = (
        "not_applicable"
        if not continuity_rows
        else (
            "unverified"
            if any(row["continuity_status"] == "unverified" for row in continuity_rows)
            else "verified_parameters"
        )
    )

    # Hierarchical power distribution tree (source -> domain -> fuse channel -> ECUs)
    channels_by_domain: dict[str, list[dict[str, Any]]] = {}
    for domain in graph.sorted_values(graph.power_domains):
        dom_channels: list[dict[str, Any]] = []
        for ch in sorted(domain.channels, key=lambda c: c.id):
            derating = (
                ch.derating_factor
                if ch.derating_factor is not None
                else graph.config.drc.default_fuse_derating
            )
            derated_w = round(domain.supply_voltage_v * ch.rated_current_a * derating, 4)
            attached = [
                {
                    "ecu_ref": f.ecu_ref,
                    "priority": f.priority,
                    **(
                        {
                            "demands_w": {
                                m: loads[f.ecu_ref].demand(m)
                                for m in ("typical", "peak", "sleep")
                                if f.ecu_ref in loads and loads[f.ecu_ref].demand(m) is not None
                            }
                        }
                        if f.ecu_ref in loads
                        else {}
                    ),
                }
                for f in feeds
                if f.channel_ref == ch.id
            ]
            dom_channels.append(
                {
                    "id": ch.id,
                    "name": ch.name,
                    "rated_current_a": ch.rated_current_a,
                    "derating_factor": derating,
                    "derated_capacity_w": derated_w,
                    "ecus": attached,
                }
            )
        channels_by_domain[domain.id] = dom_channels

    distribution_tree = [
        {
            "domain_id": domain.id,
            "name": domain.name,
            "source_ref": domain.source_ref or domain.id,
            "supply_voltage_v": domain.supply_voltage_v,
            **({"capacity_w": domain.capacity_w} if domain.capacity_w is not None else {}),
            **(
                {"source_capacity_w": domain.source_capacity_w}
                if domain.source_capacity_w is not None
                else {}
            ),
            **(
                {"return_path_ref": domain.return_path_ref}
                if domain.return_path_ref is not None
                else {}
            ),
            "channels": channels_by_domain.get(domain.id, []),
        }
        for domain in graph.sorted_values(graph.power_domains)
    ]

    # Bus interface resource assessment per ECU (NET02-AC3: missing template -> not_assessed)
    buses_by_ecu_map: dict[str, list[str]] = {}
    for bus in graph.sorted_values(graph.buses):
        for ecu_id in sorted(set(bus.nodes)):
            buses_by_ecu_map.setdefault(ecu_id, []).append(bus.id)
    bus_interface_rows: list[dict[str, Any]] = []
    for ecu in graph.sorted_values(graph.ecus):
        attached_buses = buses_by_ecu_map.get(ecu.id, [])
        if not ecu.bus_interfaces:
            bus_interface_rows.append(
                {
                    "ecu_ref": ecu.id,
                    "status": "not_assessed",
                    "total": 0,
                    "used": len(attached_buses),
                }
            )
        else:
            explicit = {
                iface.assigned_bus_ref
                for iface in ecu.bus_interfaces
                if iface.assigned_bus_ref is not None
            }
            used_count = len(set(attached_buses) | explicit)
            avail = max(0, len(ecu.bus_interfaces) - used_count)
            bus_interface_rows.append(
                {
                    "ecu_ref": ecu.id,
                    "status": "failed" if used_count > len(ecu.bus_interfaces) else "passed",
                    "total": len(ecu.bus_interfaces),
                    "used": used_count,
                    "available": avail,
                    "attached_buses": attached_buses,
                    "interfaces": [
                        iface.model_dump(mode="json", exclude_none=True)
                        for iface in ecu.bus_interfaces
                    ],
                }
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
    from arction.analysis.bom import analyze_bom

    bom_report = analyze_bom(graph).to_dict()
    return {
        "bom": bom_report,
        "power": {
            "status": (
                "failed" if any(item["code"] != "POWER-UNKNOWN" for item in all_power_findings)
                else "not_assessed" if all_power_findings
                else "passed" if per_mode else "not_applicable"
            ),
            "findings": all_power_findings,
            "modes": per_mode,
            "continuity_status": overall_continuity,
            "continuity": continuity_rows,
            "distribution_tree": distribution_tree,
        },
        "bus_interfaces": {
            "status": (
                "failed" if any(r["status"] == "failed" for r in bus_interface_rows)
                else "not_assessed"
                if any(r["status"] == "not_assessed" for r in bus_interface_rows)
                else "passed" if bus_interface_rows else "not_applicable"
            ),
            "ecus": bus_interface_rows,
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
