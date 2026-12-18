"""Resolve physical network resources independently of logical membership."""

from __future__ import annotations

from collections import defaultdict
from itertools import pairwise
from typing import TYPE_CHECKING

import networkx as nx

from arction.core.loader import Diagnostic, is_native_architecture_schema
from arction.schema.harness import EcuPinEndpoint, Harness
from arction.schema.topology import EthernetLink, EthernetPort, EthernetSwitch, NetworkBus

if TYPE_CHECKING:
    from arction.core.graph import ArchitectureGraph

PortKey = tuple[str, str]
PinKey = tuple[str, str, str]


def has_physical_members(graph: ArchitectureGraph, bus: NetworkBus) -> bool:
    """Distinguish mapped Ethernet domains from legacy logical-only records."""
    if bus.bus_type != "AUTOMOTIVE_ETHERNET":
        return False
    if bus.modeling_stage is not None or is_native_architecture_schema(
        graph.config.schema_version
    ):
        return bus.modeling_stage == "physical"
    return any(
        graph.ecus[e].ethernet_ports for e in bus.nodes if e in graph.ecus
    )


def _fabric(
    graph: ArchitectureGraph, vlan: int | None, excluded: set[str] | None = None,
) -> nx.Graph:
    """Build the forwarding graph. ECU identity alone never joins two ports."""
    fabric = nx.Graph()

    def allows(ids: list[int]) -> bool:
        return vlan is None or not ids or vlan in ids

    for ecu in graph.sorted_values(graph.ecus):
        for port in ecu.ethernet_ports:
            if allows(port.vlan_ids):
                fabric.add_node((ecu.id, port.name))
        for switch in ecu.ethernet_switches:
            if allows(switch.vlan_ids):
                # A switch is one star, not a clique of pairwise forwarding edges.
                for local in switch.ports:
                    if (ecu.id, local) in fabric:
                        fabric.add_edge((ecu.id, local), (ecu.id, "@" + switch.name))
    for link in graph.sorted_values(graph.ethernet_links):
        a, b = _endpoints(link)
        if a in fabric and b in fabric and (excluded is None or link.id not in excluded):
            fabric.add_edge(a, b, cable=link.id)
    return fabric


def _endpoints(link: EthernetLink) -> tuple[PortKey, PortKey]:
    return (link.a.ecu_ref, link.a.port), (link.b.ecu_ref, link.b.port)


def _wire_pair(harness: Harness, link: EthernetLink, ports: dict[PortKey, EthernetPort]) -> bool:
    """Verify two separate conductors through the assigned harness, including inline joints."""
    terminals: list[set[EcuPinEndpoint]] = []
    for key in _endpoints(link):
        port = ports.get(key)
        if not port or not port.connector_id or len(port.pins) != 2:
            return True  # Optional details are reported by DRC when absent.
        terminals.append(
            {
                EcuPinEndpoint(ecu_ref=key[0], connector_id=port.connector_id, pin=pin)
                for pin in port.pins
            }
        )
    wiring = nx.Graph()
    wiring.add_edges_from((w.from_end, w.to_end) for w in harness.wires)
    sources, targets = terminals
    for source in sources:
        if source not in wiring:
            return False
        net = nx.node_connected_component(wiring, source)
        if len(net & sources) != 1 or len(net & targets) != 1:
            return False
    return True


def physical_path(
    graph: ArchitectureGraph, vlan_id: int | None, source_ecu: str, target_ecu: str,
    *, excluded: set[str] | None = None,
) -> list[str] | None:
    """Return one deterministic sequence of cable IDs or None for disconnected ECUs."""
    fabric = _fabric(graph, vlan_id, excluded)
    starts = sorted(n for n in fabric if n[0] == source_ecu and not n[1].startswith("@"))
    if not starts:
        return None
    paths = nx.multi_source_dijkstra_path(fabric, starts)
    for endpoint, path in paths.items():
        if endpoint[0] == target_ecu:
            return [fabric[a][b]["cable"] for a, b in pairwise(path) if "cable" in fabric[a][b]]
    return None


def ethernet_design_findings(graph: ArchitectureGraph) -> list[Diagnostic]:
    """Assess forwarding after structural graph validation is complete."""
    errors: list[Diagnostic] = []
    from arction.core.network_analysis import analyze_ethernet_network

    physical = _fabric(graph, None)
    legacy_only = not is_native_architecture_schema(graph.config.schema_version) and not any(
        bus.modeling_stage is not None or bus.standby_link_refs or bus.frer_streams
        for bus in graph.buses.values()
    )
    for cycle in nx.cycle_basis(physical) if legacy_only else []:
        cable = min(
            physical[a][b]["cable"]
            for a, b in pairwise([*cycle, cycle[0]])
            if "cable" in physical[a][b]
        )
        errors.append(
            Diagnostic(
                "ETH-CYCLE",
                f"Remove the unsupported forwarding loop through '{cable}'.",
                graph.location_of(cable),
                cable,
            )
        )

    # A VLAN is reachable when the participants share a forwarding component.
    # An intermediate ECU may participate in several disconnected components.
    islands: dict[int | None, dict[str, set[int]]] = {}
    for bus in graph.sorted_values(graph.buses):
        if not has_physical_members(graph, bus):
            continue  # Logical-only legacy domain.
        if not legacy_only:
            report = analyze_ethernet_network(graph, bus)
            issues: list[tuple[str, str]] = []
            if report.loop_links:
                loop = ", ".join(report.loop_links)
                issues.append(("ETH-CYCLE", f"Active forwarding loop: {loop}."))
            issues.extend(("ETH-FORWARDING", error) for error in report.configuration_errors)
            for scenario in report.scenarios:
                if scenario.disconnected_members:
                    detail = ", ".join(scenario.disconnected_members)
                    if scenario.failed_link is None:
                        msg = f"Disconnected network members: {detail}."
                        issues.append(("ETH-UNREACHABLE", msg))
                    else:
                        msg = f"After {scenario.failed_link} fails: {detail}."
                        issues.append(("ETH-REDUNDANCY", msg))
            errors.extend(
                Diagnostic(code, msg, graph.location_of(bus.id), bus.id) for code, msg in issues
            )
            continue
        vlan = bus.vlan_id
        if vlan not in islands:
            fabric = physical if vlan is None else _fabric(graph, vlan)
            groups: dict[str, set[int]] = defaultdict(set)
            for i, group in enumerate(nx.connected_components(fabric)):
                for ecu_id, port in group:
                    if not port.startswith("@"):
                        groups[ecu_id].add(i)
            islands[vlan] = groups
        common: set[int] | None = None
        for member in sorted(set(bus.nodes)):
            reachable = islands[vlan].get(member, set())
            common = reachable if common is None else common & reachable
            if not common:
                scope = f" on VLAN {vlan}" if vlan is not None else ""
                errors.append(
                    Diagnostic(
                        "ETH-UNREACHABLE",
                        f"'{bus.name}' has no common physical path{scope}. Check the ports "
                        f"and switch membership of {', '.join(sorted(set(bus.nodes)))}.",
                        graph.location_of(bus.id),
                        bus.id,
                    )
                )
                break
    return errors


def validate_physical_network(
    graph: ArchitectureGraph, used_pins: dict[PinKey, str], enforce_slots: bool
) -> list[Diagnostic]:
    """Resolve cable endpoints, embedded switches, pins and shared-bus controllers."""
    errors: list[Diagnostic] = []

    def issue(code: str, owner: str, message: str) -> None:
        errors.append(Diagnostic(code, message, graph.location_of(owner), owner))

    controllers: dict[tuple[str, str], str] = {}
    for bus in graph.sorted_values(graph.buses):
        if bus.controller_names and bus.bus_type == "AUTOMOTIVE_ETHERNET":
            issue("BUS-CONTROLLER", bus.id, "Only CAN, CAN FD and LIN use shared bus controllers.")
        for member, name in sorted(bus.controller_names.items()):
            if member not in bus.nodes:
                issue("BUS-CONTROLLER", bus.id, f"'{member}' is not a member of '{bus.id}'.")
            other = controllers.setdefault((member, name), bus.id)
            if enforce_slots and other != bus.id:
                issue(
                    "BUS-CONTROLLER",
                    bus.id,
                    f"'{member}' controller '{name}' is already assigned to '{other}'.",
                )

    ports: dict[PortKey, EthernetPort] = {}
    for ecu in graph.sorted_values(graph.ecus):
        names: set[str] = set()
        assigned: set[str] = set()
        devices: list[EthernetPort | EthernetSwitch] = [*ecu.ethernet_ports, *ecu.ethernet_switches]
        for item in devices:
            if item.name in names:
                issue("ETH-NAME", ecu.id, f"Duplicate Ethernet name '{item.name}' on '{ecu.id}'.")
            names.add(item.name)
            if len(set(item.vlan_ids)) != len(item.vlan_ids):
                issue("ETH-VLAN", ecu.id, f"Duplicate VLAN on '{ecu.id}.{item.name}'.")
        for port in ecu.ethernet_ports:
            ports[ecu.id, port.name] = port
            owner = f"{ecu.id}.{port.name}"
            if port.phy != f"{port.speed_mbps}BASE-T1":
                issue("ETH-PHY", ecu.id, f"Select a PHY matching '{owner}' speed.")
            if port.connector_id is None:
                if port.pins:
                    issue("ETH-PIN", ecu.id, f"Select a connector for '{owner}' pins.")
                continue
            if graph.get_connector(ecu.id, port.connector_id) is None:
                issue("ETH-PIN", ecu.id, f"Unknown connector '{port.connector_id}' on '{ecu.id}'.")
                continue
            if port.pins and (len(port.pins) != 2 or len(set(port.pins)) != 2):
                issue("ETH-PIN", ecu.id, f"Map two distinct pins for '{owner}'.")
            for number in port.pins:
                pin = graph.get_pin(ecu.id, port.connector_id, number)
                expected = "ETH_" + port.phy.replace("-", "_")
                if pin is None or pin.role != expected:
                    issue(
                        "ETH-PIN", ecu.id, f"'{owner}' needs pin '{number}' with role {expected}."
                    )
                key = (ecu.id, port.connector_id, number)
                previous = used_pins.setdefault(key, owner)
                if previous != owner:
                    issue("ETH-PIN", ecu.id, f"Pin '{number}' is already used by '{previous}'.")
        for switch in ecu.ethernet_switches:
            for name in switch.ports:
                if (ecu.id, name) not in ports:
                    issue("ETH-SWITCH", ecu.id, f"Unknown local switch port '{ecu.id}.{name}'.")
                elif name in assigned:
                    issue("ETH-SWITCH", ecu.id, f"Port '{ecu.id}.{name}' assigned more than once.")
                assigned.add(name)

    occupied: dict[PortKey, str] = {}
    for link in graph.sorted_values(graph.ethernet_links):
        if link.a.ecu_ref == link.b.ecu_ref:
            issue("ETH-LOOP", link.id, "A physical cable must join two different ECUs.")
        for endpoint in _endpoints(link):
            ecu_id, name = endpoint
            port_obj = ports.get(endpoint)
            if port_obj is None:
                issue("ETH-PORT", link.id, f"Unknown port '{ecu_id}.{name}' on '{link.id}'.")
                continue
            if link.speed_mbps != port_obj.speed_mbps:
                issue("ETH-SPEED", link.id, f"'{link.id}' speed differs from '{ecu_id}.{name}'.")
            previous = occupied.setdefault(endpoint, link.id)
            if enforce_slots and previous != link.id:
                issue("ETH-OCCUPIED", link.id, f"'{ecu_id}.{name}' already uses '{previous}'.")
            graph.nx_graph.add_edge(ecu_id, link.id, kind="ETHERNET_ENDPOINT", port=name)
        if link.harness_ref:
            if link.harness_ref not in graph.harnesses:
                issue("ETH-HARNESS", link.id, f"Unknown harness '{link.harness_ref}'.")
            else:
                graph.nx_graph.add_edge(link.id, link.harness_ref, kind="USES_HARNESS")
                harness = graph.harnesses[link.harness_ref]
                if enforce_slots and harness.wires and not _wire_pair(harness, link, ports):
                    issue(
                        "ETH-HARNESS",
                        link.id,
                        f"'{harness.name}' must connect the two mapped pin pairs for '{link.name}' "
                        "with separate conductors.",
                    )

    any_physical_network = any(has_physical_members(graph, bus) for bus in graph.buses.values())
    if (
        not is_native_architecture_schema(graph.config.schema_version)
        and enforce_slots
        and not errors
        and (ports or any_physical_network)
    ):
        errors.extend(ethernet_design_findings(graph))
    return errors
