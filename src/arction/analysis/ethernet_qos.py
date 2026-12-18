"""Ethernet VLAN routing, QoS queues, multicast, TSN, and failover analysis (NET09, ADR 0046)."""

from __future__ import annotations

from collections import defaultdict
from typing import TYPE_CHECKING, Any, Literal

from arction.core.ethernet import has_physical_members, physical_path
from arction.core.network_analysis import analyze_ethernet_network
from arction.schema.deployment import EthernetFlow
from arction.schema.topology import EthernetLink, EthernetPort, NetworkBus

if TYPE_CHECKING:
    from arction.core.graph import ArchitectureGraph

AssessmentStatus = Literal["assessed_ok", "assessed_fail", "not_assessed", "not_required"]


def _ecu_port_map(graph: ArchitectureGraph) -> dict[tuple[str, str], EthernetPort]:
    out: dict[tuple[str, str], EthernetPort] = {}
    for ecu in graph.sorted_values(graph.ecus):
        for port in ecu.ethernet_ports:
            out[(ecu.id, port.name)] = port
    return out


def _ecu_allows_vlan(graph: ArchitectureGraph, ecu_id: str, vlan_id: int) -> bool:
    ecu = graph.ecus.get(ecu_id)
    if ecu is None:
        return False
    return any(not p.vlan_ids or vlan_id in p.vlan_ids for p in ecu.ethernet_ports)


def _allowed_vlan_routers(graph: ArchitectureGraph) -> set[str]:
    routers: set[str] = set()
    for bus in graph.buses.values():
        if bus.bus_type == "AUTOMOTIVE_ETHERNET":
            routers.update(bus.allowed_vlan_routers)
    return routers


def _find_flow_links_for_dest(
    graph: ArchitectureGraph,
    flow: EthernetFlow,
    dest_ecu: str,
    allowed_routers: set[str],
    *,
    excluded_links: set[str] | None = None,
) -> tuple[list[str] | None, dict[str, Any] | None]:
    """Resolve physical links for a flow to one destination, returning optional VLAN breakpoint."""
    src_vlan = flow.vlan_id
    dst_vlan = flow.dest_vlan_id if flow.dest_vlan_id is not None else src_vlan

    if src_vlan == dst_vlan:
        hops = physical_path(
            graph, src_vlan, flow.source_ecu_ref, dest_ecu, excluded=excluded_links
        )
        if hops is None:
            return None, {
                "flow_id": flow.id,
                "dest_ecu_ref": dest_ecu,
                "kind": "no_l2_path",
                "vlan_id": src_vlan,
                "dest_vlan_id": dst_vlan,
                "breakpoint_ecu_ref": flow.source_ecu_ref,
                "reason": (
                    f"No Layer-2 path on VLAN {src_vlan} from '{flow.source_ecu_ref}' "
                    f"to '{dest_ecu}'."
                ),
            }
        return hops, None

    # Cross-VLAN flow requires an explicit allowed_vlan_router bridging both VLANs (NET09-AC1)
    if not allowed_routers:
        return None, {
            "flow_id": flow.id,
            "dest_ecu_ref": dest_ecu,
            "kind": "missing_vlan_router",
            "vlan_id": src_vlan,
            "dest_vlan_id": dst_vlan,
            "breakpoint_ecu_ref": flow.source_ecu_ref,
            "reason": (
                f"Cross-VLAN flow '{flow.id}' (VLAN {src_vlan} -> VLAN {dst_vlan}) has no "
                "allowed_vlan_routers configured on any Ethernet network."
            ),
        }

    for router_id in sorted(allowed_routers):
        if not (
            _ecu_allows_vlan(graph, router_id, src_vlan)
            and _ecu_allows_vlan(graph, router_id, dst_vlan)
        ):
            continue
        leg1 = (
            []
            if router_id == flow.source_ecu_ref
            else physical_path(
                graph, src_vlan, flow.source_ecu_ref, router_id, excluded=excluded_links
            )
        )
        leg2 = (
            []
            if router_id == dest_ecu
            else physical_path(
                graph, dst_vlan, router_id, dest_ecu, excluded=excluded_links
            )
        )
        if leg1 is not None and leg2 is not None:
            return [*leg1, *leg2], None

    return None, {
        "flow_id": flow.id,
        "dest_ecu_ref": dest_ecu,
        "kind": "cross_vlan_breakpoint",
        "vlan_id": src_vlan,
        "dest_vlan_id": dst_vlan,
        "breakpoint_ecu_ref": sorted(allowed_routers)[0],
        "reason": (
            f"Cross-VLAN flow '{flow.id}' (VLAN {src_vlan} -> VLAN {dst_vlan}) from "
            f"'{flow.source_ecu_ref}' to '{dest_ecu}' lacks a reachable allowed VLAN router "
            f"(checked: {', '.join(sorted(allowed_routers))})."
        ),
    }


def _link_egress_ports(link: EthernetLink) -> tuple[tuple[str, str], tuple[str, str]]:
    return (link.a.ecu_ref, link.a.port), (link.b.ecu_ref, link.b.port)


def _assess_time_and_tsn(
    graph: ArchitectureGraph,
    flow: EthernetFlow,
    eth_buses: list[NetworkBus],
    port_map: dict[tuple[str, str], EthernetPort],
) -> tuple[AssessmentStatus, AssessmentStatus, str | None]:
    """Honestly mark missing time-sync or TSN schedule inputs as 'not_assessed' (NET09-AC3)."""
    ts_status: AssessmentStatus = "not_required"
    tsn_status: AssessmentStatus = "not_required"
    reasons: list[str] = []

    if flow.requires_time_sync:
        roles = {p.time_sync_role for p in port_map.values()}
        has_master = "master" in roles
        src_roles = {
            p.time_sync_role
            for (eid, _), p in port_map.items()
            if eid == flow.source_ecu_ref
        }
        dst_roles_ok = all(
            any(
                p.time_sync_role in {"master", "slave"}
                for (eid, _), p in port_map.items()
                if eid == dest
            )
            for dest in flow.dest_ecu_refs
        )
        if roles <= {"none"} or not has_master:
            ts_status = "not_assessed"
            reasons.append("Missing gPTP/time_sync_role master configuration.")
        elif ("master" in src_roles or "slave" in src_roles) and dst_roles_ok:
            ts_status = "assessed_ok"
        else:
            ts_status = "not_assessed"
            reasons.append("Participating endpoints lack time_sync_role master/slave assignment.")

    if flow.requires_tsn_schedule:
        matching_buses = [
            b
            for b in eth_buses
            if b.vlan_id in {None, flow.vlan_id, flow.dest_vlan_id}
        ]
        has_schedule = any(b.tsn_schedule_defined for b in matching_buses)
        has_shaper = any(
            q.pcp == flow.pcp and q.shaper in {"tas", "cbs"}
            for p in port_map.values()
            for q in p.queues
        )
        if not has_schedule:
            tsn_status = "not_assessed"
            reasons.append("Ethernet network has tsn_schedule_defined=false.")
        elif not has_shaper:
            tsn_status = "not_assessed"
            reasons.append(f"No TAS/CBS queue shaper configured for PCP {flow.pcp}.")
        else:
            tsn_status = "assessed_ok"

    return ts_status, tsn_status, "; ".join(reasons) if reasons else None


def analyze_ethernet_qos(graph: ArchitectureGraph) -> dict[str, Any]:
    """Analyze Ethernet VLAN breakpoints, baseline vs OTA QoS queues, TSN, and link failures."""
    port_map = _ecu_port_map(graph)
    eth_buses = [
        b for b in graph.sorted_values(graph.buses) if b.bus_type == "AUTOMOTIVE_ETHERNET"
    ]
    allowed_routers = _allowed_vlan_routers(graph)

    # Track load per (ecu_id, port_name) and per (ecu_id, port_name, pcp)
    port_base_mbps: dict[tuple[str, str], float] = defaultdict(float)
    port_ota_mbps: dict[tuple[str, str], float] = defaultdict(float)
    queue_base_mbps: dict[tuple[str, str, int], float] = defaultdict(float)
    queue_ota_mbps: dict[tuple[str, str, int], float] = defaultdict(float)
    port_flows: dict[tuple[str, str], list[str]] = defaultdict(list)

    flow_reports: list[dict[str, Any]] = []
    vlan_breakpoints: list[dict[str, Any]] = []
    unassessed_checks: list[dict[str, Any]] = []

    for flow in graph.sorted_values(graph.ethernet_flows):
        # Multicast deduplicates shared links across destinations
        unique_links: set[str] = set()
        dest_results: list[dict[str, Any]] = []
        flow_breakpoints: list[dict[str, Any]] = []

        for dest in flow.dest_ecu_refs:
            hops, bp = _find_flow_links_for_dest(graph, flow, dest, allowed_routers)
            if bp is not None:
                vlan_breakpoints.append(bp)
                flow_breakpoints.append(bp)
                dest_results.append({"dest_ecu_ref": dest, "reachable": False, "links": []})
            else:
                assert hops is not None
                unique_links.update(hops)
                dest_results.append({"dest_ecu_ref": dest, "reachable": True, "links": hops})

        # Accumulate bandwidth on ports traversed by this flow
        base_rate = 0.0 if flow.is_ota_burst else flow.nominal_mbps
        ota_rate = flow.nominal_mbps + flow.burst_mbps
        touched_ports: set[tuple[str, str]] = set()
        for link_id in sorted(unique_links):
            link = graph.ethernet_links.get(link_id)
            if link is None:
                continue
            for port_key in _link_egress_ports(link):
                touched_ports.add(port_key)
        for port_key in sorted(touched_ports):
            port_base_mbps[port_key] += base_rate
            port_ota_mbps[port_key] += ota_rate
            queue_base_mbps[(port_key[0], port_key[1], flow.pcp)] += base_rate
            queue_ota_mbps[(port_key[0], port_key[1], flow.pcp)] += ota_rate
            if flow.id not in port_flows[port_key]:
                port_flows[port_key].append(flow.id)

        ts_status, tsn_status, reason = _assess_time_and_tsn(graph, flow, eth_buses, port_map)
        if ts_status == "not_assessed" or tsn_status == "not_assessed":
            unassessed_checks.append(
                {
                    "flow_id": flow.id,
                    "flow_name": flow.name,
                    "time_sync_status": ts_status,
                    "tsn_schedule_status": tsn_status,
                    "reason": reason or "Required timing/TSN inputs are absent.",
                }
            )

        flow_reports.append(
            {
                "id": flow.id,
                "name": flow.name,
                "source_ecu_ref": flow.source_ecu_ref,
                "dest_ecu_refs": list(flow.dest_ecu_refs),
                "vlan_id": flow.vlan_id,
                "dest_vlan_id": flow.dest_vlan_id,
                "cross_vlan": flow.dest_vlan_id is not None and flow.dest_vlan_id != flow.vlan_id,
                "pcp": flow.pcp,
                "multicast_group": flow.multicast_group,
                "nominal_mbps": flow.nominal_mbps,
                "burst_mbps": flow.burst_mbps,
                "is_ota_burst": flow.is_ota_burst,
                "requires_time_sync": flow.requires_time_sync,
                "requires_tsn_schedule": flow.requires_tsn_schedule,
                "time_sync_status": ts_status,
                "tsn_schedule_status": tsn_status,
                "assessment_note": reason,
                "destinations": dest_results,
                "breakpoints": flow_breakpoints,
            }
        )

    # Per-port & per-queue baseline vs OTA comparison (NET09-AC2)
    port_loads: list[dict[str, Any]] = []
    queue_loads: list[dict[str, Any]] = []
    overloaded_ports: list[str] = []
    overloaded_queues: list[dict[str, Any]] = []

    for (ecu_id, port_name), port in sorted(port_map.items()):
        base_m = round(port_base_mbps.get((ecu_id, port_name), 0.0), 3)
        ota_m = round(port_ota_mbps.get((ecu_id, port_name), 0.0), 3)
        speed = float(port.speed_mbps)
        base_pct = round((base_m / speed) * 100.0, 2) if speed > 0 else 0.0
        ota_pct = round((ota_m / speed) * 100.0, 2) if speed > 0 else 0.0
        if ota_m > speed:
            overloaded_ports.append(f"{ecu_id}.{port_name}")
        port_loads.append(
            {
                "ecu_id": ecu_id,
                "port_name": port_name,
                "speed_mbps": port.speed_mbps,
                "time_sync_role": port.time_sync_role,
                "baseline_mbps": base_m,
                "with_ota_mbps": ota_m,
                "delta_mbps": round(ota_m - base_m, 3),
                "baseline_util_pct": base_pct,
                "with_ota_util_pct": ota_pct,
                "overloaded_baseline": base_m > speed,
                "overloaded_with_ota": ota_m > speed,
                "flow_ids": port_flows.get((ecu_id, port_name), []),
            }
        )
        seen_pcps = {q.pcp for q in port.queues}
        for q in sorted(port.queues, key=lambda x: x.pcp):
            qb = round(queue_base_mbps.get((ecu_id, port_name, q.pcp), 0.0), 3)
            qo = round(queue_ota_mbps.get((ecu_id, port_name, q.pcp), 0.0), 3)
            qb_pct = round((qb / q.bandwidth_budget_mbps) * 100.0, 2)
            qo_pct = round((qo / q.bandwidth_budget_mbps) * 100.0, 2)
            q_row = {
                "ecu_id": ecu_id,
                "port_name": port_name,
                "pcp": q.pcp,
                "priority": q.priority,
                "shaper": q.shaper,
                "budget_mbps": q.bandwidth_budget_mbps,
                "baseline_mbps": qb,
                "with_ota_mbps": qo,
                "delta_mbps": round(qo - qb, 3),
                "baseline_util_pct": qb_pct,
                "with_ota_util_pct": qo_pct,
                "over_budget_baseline": qb > q.bandwidth_budget_mbps,
                "over_budget_with_ota": qo > q.bandwidth_budget_mbps,
            }
            queue_loads.append(q_row)
            if qo > q.bandwidth_budget_mbps:
                overloaded_queues.append(q_row)
        # Also include any flow PCP traffic on ports without an explicit EthQueue entry
        for (k_ecu, k_port, pcp), qo_raw in sorted(queue_ota_mbps.items()):
            if k_ecu == ecu_id and k_port == port_name and pcp not in seen_pcps:
                qb = round(queue_base_mbps.get((ecu_id, port_name, pcp), 0.0), 3)
                qo = round(qo_raw, 3)
                queue_loads.append(
                    {
                        "ecu_id": ecu_id,
                        "port_name": port_name,
                        "pcp": pcp,
                        "priority": pcp,
                        "shaper": "none",
                        "budget_mbps": port.speed_mbps,
                        "baseline_mbps": qb,
                        "with_ota_mbps": qo,
                        "delta_mbps": round(qo - qb, 3),
                        "baseline_util_pct": round((qb / speed) * 100.0, 2) if speed > 0 else 0.0,
                        "with_ota_util_pct": round((qo / speed) * 100.0, 2) if speed > 0 else 0.0,
                        "over_budget_baseline": qb > speed,
                        "over_budget_with_ota": qo > speed,
                    }
                )

    # Link-failure reports separating reachability and recovery latency (NET09-AC4)
    link_failures: list[dict[str, Any]] = []
    for bus in eth_buses:
        if not has_physical_members(graph, bus):
            continue
        net_report = analyze_ethernet_network(graph, bus)
        scenarios_by_link = {
            s.failed_link: s for s in net_report.scenarios if s.failed_link is not None
        }
        # Evaluate all links in net_report plus any physical Ethernet link touching bus members
        candidate_links = sorted(
            set(scenarios_by_link)
            | {
                lnk.id
                for lnk in graph.ethernet_links.values()
                if lnk.a.ecu_ref in bus.nodes or lnk.b.ecu_ref in bus.nodes
            }
        )
        for failed_link_id in candidate_links:
            scenario = scenarios_by_link.get(failed_link_id)
            excluded = {failed_link_id}
            if scenario is not None:
                disconnected = list(scenario.disconnected_members)
                activated = list(scenario.activated_standby_links)
            else:
                disconnected = []
                activated = []
                members = sorted(set(bus.nodes))
                if len(members) >= 2:
                    anchor = members[0]
                    for peer in members[1:]:
                        if (
                            physical_path(graph, bus.vlan_id, anchor, peer, excluded=excluded)
                            is None
                        ):
                            disconnected.append(peer)
            affected_flows: list[str] = []
            for flow in graph.sorted_values(graph.ethernet_flows):
                for dest in flow.dest_ecu_refs:
                    hops, _ = _find_flow_links_for_dest(
                        graph, flow, dest, allowed_routers, excluded_links=excluded
                    )
                    if hops is None:
                        affected_flows.append(flow.id)
                        break
            reachable = not disconnected and not affected_flows
            has_recovery = bus.failover_recovery_ms is not None
            link_failures.append(
                {
                    "bus_id": bus.id,
                    "bus_name": bus.name,
                    "failed_link": failed_link_id,
                    "reachability": {
                        "reachable": reachable,
                        "disconnected_members": disconnected,
                        "affected_flows": affected_flows,
                        "activated_standby_links": activated,
                    },
                    "recovery_latency": {
                        "recovery_ms": bus.failover_recovery_ms,
                        "recovery_status": "modeled" if has_recovery else "unassessed",
                    },
                }
            )

    return {
        "flows": flow_reports,
        "vlan_breakpoints": vlan_breakpoints,
        "port_loads": port_loads,
        "queue_loads": queue_loads,
        "overloaded_ports": overloaded_ports,
        "overloaded_queues": overloaded_queues,
        "unassessed_checks": unassessed_checks,
        "link_failures": link_failures,
        "summary": {
            "flow_count": len(flow_reports),
            "ota_flow_count": sum(1 for f in flow_reports if f["is_ota_burst"]),
            "vlan_breakpoint_count": len(vlan_breakpoints),
            "unassessed_count": len(unassessed_checks),
            "overloaded_port_count": len(overloaded_ports),
            "overloaded_queue_count": len(overloaded_queues),
            "link_failure_scenario_count": len(link_failures),
        },
    }
