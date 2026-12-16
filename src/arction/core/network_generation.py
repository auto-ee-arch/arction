"""Deterministic topology proposals; callers preview and apply as a single transaction."""

from __future__ import annotations

from collections import Counter, defaultdict
from dataclasses import dataclass
from itertools import pairwise
from typing import TYPE_CHECKING, Literal

from arction.schema.topology import EthernetEndpoint, EthernetLink, EthernetPort, EthernetSwitch

if TYPE_CHECKING:
    from arction.core.graph import ArchitectureGraph
    from arction.schema.topology import EthernetSpeed

Topology = Literal["star", "dual_star", "cascade", "ring", "custom"]


@dataclass(frozen=True)
class EthernetProposal:
    links: tuple[EthernetLink, ...]
    new_ports: dict[str, tuple[EthernetPort, ...]]
    new_switches: dict[str, EthernetSwitch]
    suggested_standby_links: tuple[str, ...]


def connection_matrix(graph: ArchitectureGraph) -> dict[str, dict[str, int]]:
    """Count all physical cables, retaining parallel links between ECU pairs."""
    pairs: Counter[tuple[str, str]] = Counter()
    for link in graph.ethernet_links.values():
        pairs[link.a.ecu_ref, link.b.ecu_ref] += 1
        pairs[link.b.ecu_ref, link.a.ecu_ref] += 1
    return {a: {b: pairs[a, b] for b in sorted(graph.ecus)} for a in sorted(graph.ecus)}


def propose_ethernet_topology(
    graph: ArchitectureGraph,
    members: list[str],
    template: Topology,
    *,
    speed_mbps: EthernetSpeed = 1000,
    vlan_id: int | None = None,
    custom_links: list[tuple[str, str]] | None = None,
) -> EthernetProposal:
    """Propose cables and unique resources without mutating existing architecture."""
    if len(set(members)) != len(members) or set(members).difference(graph.ecus):
        raise ValueError("Topology members must be unique existing ECUs.")
    if vlan_id is not None and not 1 <= vlan_id <= 4094:
        raise ValueError("Select a VLAN between 1 and 4094.")
    if len(members) < (3 if template in ("ring", "dual_star") else 2):
        raise ValueError("Not enough ECUs for the selected template.")
    if template == "star":
        endpoints = [(members[0], member) for member in members[1:]]
    elif template == "dual_star":
        endpoints = [(hub, member) for hub in members[:2] for member in members[2:]]
    elif template == "cascade":
        endpoints = list(pairwise(members))
    elif template == "ring":
        endpoints = list(pairwise([*members, members[0]]))
    elif template == "custom":
        endpoints = list(custom_links or [])
    else:
        raise ValueError("Unknown Ethernet topology template.")
    if any(a == b or a not in members or b not in members for a, b in endpoints):
        raise ValueError("Every proposed cable must join two different topology members.")

    occupied = {
        (endpoint.ecu_ref, endpoint.port)
        for link in graph.ethernet_links.values()
        for endpoint in (link.a, link.b)
    }
    names: dict[str, set[str]] = {
        ecu: (
            {port.name for port in graph.ecus[ecu].ethernet_ports}
            | {switch.name for switch in graph.ecus[ecu].ethernet_switches}
        )
        for ecu in members
    }
    proposed_ports: dict[str, list[EthernetPort]] = defaultdict(list)

    def allocate(ecu: str) -> EthernetEndpoint:
        for port in sorted(graph.ecus[ecu].ethernet_ports, key=lambda item: item.name):
            if (ecu, port.name) in occupied or port.speed_mbps != speed_mbps:
                continue
            if vlan_id is not None and port.vlan_ids and vlan_id not in port.vlan_ids:
                continue
            occupied.add((ecu, port.name))
            return EthernetEndpoint(ecu_ref=ecu, port=port.name)
        number = 1
        while f"eth{number}" in names[ecu]:
            number += 1
        name = f"eth{number}"
        names[ecu].add(name)
        proposed_ports[ecu].append(EthernetPort(
            name=name,
            phy="100BASE-T1" if speed_mbps == 100 else "1000BASE-T1",
            speed_mbps=speed_mbps,
            vlan_ids=[] if vlan_id is None else [vlan_id],
        ))
        return EthernetEndpoint(ecu_ref=ecu, port=name)

    used = set(graph.ethernet_links)
    result: list[EthernetLink] = []
    number = 1
    for a, b in endpoints:
        while f"link:generated_eth_{number}" in used:
            number += 1
        ref = f"link:generated_eth_{number}"
        used.add(ref)
        result.append(EthernetLink(
            id=ref, name=f"Ethernet {a} to {b}", a=allocate(a), b=allocate(b),
            speed_mbps=speed_mbps,
        ))
    switch_ports: dict[str, list[str]] = defaultdict(list)
    for link in result:
        for endpoint in (link.a, link.b):
            ecu = graph.ecus[endpoint.ecu_ref]
            if not any(endpoint.port in switch.ports for switch in ecu.ethernet_switches):
                switch_ports[ecu.id].append(endpoint.port)
    bridges: dict[str, EthernetSwitch] = {}
    if template != "custom":
        for ecu_id, port_names in sorted(switch_ports.items()):
            if len(port_names) < 2 or (template == "dual_star" and ecu_id not in members[:2]):
                continue
            number = 1
            while f"generated_switch_{number}" in names[ecu_id]:
                number += 1
            bridges[ecu_id] = EthernetSwitch(
                name=f"generated_switch_{number}", ports=port_names,
                vlan_ids=[] if vlan_id is None else [vlan_id],
            )
    return EthernetProposal(
        tuple(result),
        {ecu: tuple(ports) for ecu, ports in sorted(proposed_ports.items())},
        bridges,
        (result[-1].id,) if template == "ring" else (),
    )
