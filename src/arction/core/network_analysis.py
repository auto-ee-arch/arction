"""Architecture-level Ethernet analysis, not a protocol or failure-timing simulation."""

from __future__ import annotations

from collections import Counter
from dataclasses import dataclass, field
from itertools import pairwise
from typing import TYPE_CHECKING

import networkx as nx

from arction.core.ethernet import _endpoints, _fabric, has_physical_members

if TYPE_CHECKING:
    from arction.core.graph import ArchitectureGraph
    from arction.schema.topology import NetworkBus


@dataclass(frozen=True)
class NetworkScenario:
    failed_link: str | None
    disconnected_members: tuple[str, ...]
    activated_standby_links: tuple[str, ...] = ()
    frer_surviving_paths: dict[str, int] = field(default_factory=dict)
    frer_unreachable_streams: tuple[str, ...] = ()


@dataclass(frozen=True)
class EthernetAnalysis:
    network_id: str
    assessed: bool
    scenarios: tuple[NetworkScenario, ...] = ()
    loop_links: tuple[str, ...] = ()
    configuration_errors: tuple[str, ...] = ()


def _members(fabric: nx.Graph, members: set[str]) -> tuple[str, ...]:
    groups = [
        tuple(sorted({ecu for ecu, port in component if not port.startswith("@")} & members))
        for component in nx.connected_components(fabric)
    ]
    largest = min(groups, key=lambda group: (-len(group), group), default=())
    return tuple(sorted(members.difference(largest)))


def analyze_ethernet_network(graph: ArchitectureGraph, bus: NetworkBus) -> EthernetAnalysis:
    """Compare normal forwarding and declared failover under one cable failure at a time."""
    if not has_physical_members(graph, bus):
        return EthernetAnalysis(bus.id, assessed=False)

    physical = _fabric(graph, bus.vlan_id)
    members = set(bus.nodes)
    all_links = {data["cable"]: (a, b) for a, b, data in physical.edges(data=True)
                 if "cable" in data}
    relevant_nodes = {
        node
        for group in nx.connected_components(physical)
        if any(ecu in members for ecu, _ in group)
        for node in group
    }
    relevant_links = {key for key, (a, b) in all_links.items()
                      if a in relevant_nodes and b in relevant_nodes}
    standby = set(bus.standby_link_refs)
    errors = [f"Standby link '{ref}' is not in this VLAN fabric."
              for ref in sorted(standby.difference(relevant_links))]
    active = _fabric(graph, bus.vlan_id, standby)
    relevant_active = active.subgraph(relevant_nodes)
    cycles = nx.cycle_basis(relevant_active)
    loop_links = tuple(sorted({
        active[a][b]["cable"]
        for cycle in cycles
        for a, b in pairwise([*cycle, cycle[0]])
        if "cable" in active[a][b]
    }))

    def endpoints_share_component(
        fabric: nx.Graph, source: str, target: str,
    ) -> bool:
        for component in nx.connected_components(fabric):
            ecus = {ecu for ecu, port in component if not port.startswith("@")}
            if source in ecus and target in ecus:
                return True
        return False

    names = Counter(stream.name for stream in bus.frer_streams)
    duplicates = {name for name, count in names.items() if count > 1}
    errors.extend(f"Duplicate FRER stream name '{name}'." for name in sorted(duplicates))
    internal = active.copy() if bus.frer_streams else active
    if bus.frer_streams:
        internal.remove_edges_from(
            [(a, b) for a, b, data in active.edges(data=True) if "cable" in data]
        )
    valid_paths: dict[str, list[list[str]]] = {}
    for stream in bus.frer_streams:
        if stream.name in duplicates:
            continue
        paths: list[list[str]] = []
        valid_paths[stream.name] = paths
        if stream.source_ref not in members or stream.destination_ref not in members:
            errors.append(f"FRER stream '{stream.name}' must join network members.")
        if stream.replication_ref == stream.elimination_ref:
            errors.append(
                f"FRER stream '{stream.name}' needs distinct replication and elimination."
            )
        if not endpoints_share_component(active, stream.source_ref, stream.replication_ref):
            errors.append(f"FRER stream '{stream.name}' cannot reach its replication ECU.")
        if not endpoints_share_component(active, stream.elimination_ref, stream.destination_ref):
            errors.append(f"FRER stream '{stream.name}' cannot reach its destination ECU.")
        used: set[str] = set()
        for path in stream.paths:
            starts = {
                node for node in active
                if node[0] == stream.replication_ref and not node[1].startswith("@")
            }
            for ref in path:
                link = graph.ethernet_links.get(ref)
                if link is None or ref not in relevant_links or ref in standby:
                    starts.clear()
                    break
                a, b = _endpoints(link)
                following = set()
                if any(nx.has_path(internal, node, a) for node in starts):
                    following.add(b)
                if any(nx.has_path(internal, node, b) for node in starts):
                    following.add(a)
                starts = following
            if (not path or len(set(path)) != len(path)
                    or not any(node[0] == stream.elimination_ref for node in starts)):
                errors.append(f"FRER stream '{stream.name}' has an invalid forwarding path.")
            else:
                paths.append(path)
            if used.intersection(path):
                errors.append(f"FRER stream '{stream.name}' shares a cable between paths.")
            used.update(path)

    def frer_evidence(
        fabric: nx.Graph, failed_link: str | None,
    ) -> tuple[dict[str, int], tuple[str, ...]]:
        """Count parallel member paths without activating generic standby links."""
        surviving: dict[str, int] = {}
        unreachable: set[str] = set()
        for stream in bus.frer_streams:
            count = sum(failed_link not in path for path in valid_paths.get(stream.name, []))
            surviving[stream.name] = count
            if not (
                count
                and endpoints_share_component(fabric, stream.source_ref, stream.replication_ref)
                and endpoints_share_component(
                    fabric, stream.elimination_ref, stream.destination_ref,
                )
            ):
                unreachable.add(stream.name)
        return surviving, tuple(sorted(unreachable))

    scenarios = [NetworkScenario(None, _members(active, members), (), *frer_evidence(active, None))]
    if bus.redundancy_requirement == "single_link_tolerant" and not loop_links:
        for fail in sorted(relevant_links):
            forwarding = active.copy()
            if fail not in standby:
                forwarding.remove_edge(*all_links[fail])
            frer = frer_evidence(forwarding, fail)
            enabled: list[str] = []
            for ref in sorted((standby & relevant_links) - {fail}):
                a, b = all_links[ref]
                if not nx.has_path(forwarding, a, b):
                    forwarding.add_edge(a, b)
                    enabled.append(ref)
            scenarios.append(NetworkScenario(
                fail, _members(forwarding, members), tuple(enabled), *frer,
            ))

    return EthernetAnalysis(
        bus.id, True, tuple(scenarios), loop_links, tuple(dict.fromkeys(errors))
    )
