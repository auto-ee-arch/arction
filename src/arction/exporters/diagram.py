"""Deterministic read-only Mermaid diagram generator (Text-as-SSOT, Diagram-as-View)."""

from __future__ import annotations

import re
from pathlib import Path
from typing import Literal

from arction.core.graph import ArchitectureGraph
from arction.schema.common import parse_port_ref

DiagramView = Literal["topology", "functional"]

_NODE_ID_RE = re.compile(r"[^A-Za-z0-9_]")


def _mmd_id(entity_id: str) -> str:
    return _NODE_ID_RE.sub("_", entity_id)


def _mmd_label(text: str) -> str:
    return text.replace('"', "'")


def render_topology_mermaid(graph: ArchitectureGraph) -> str:
    """Render Physical Topology view (ECUs, Network Buses, Power Distribution)."""
    lines: list[str] = ["flowchart LR"]

    power_domains = graph.sorted_values(graph.power_domains)
    if power_domains:
        lines.append('    subgraph POWER["Power Distribution"]')
        for pdom in power_domains:
            pdom_node = _mmd_id(pdom.id)
            lines.append(
                f'        {pdom_node}["{_mmd_label(pdom.name)}<br/>{pdom.supply_voltage_v:g}V"]'
            )
            for ch in sorted(pdom.channels, key=lambda c: c.id):
                ch_node = _mmd_id(ch.id)
                lines.append(
                    f'        {ch_node}["{_mmd_label(ch.name)}<br/>{ch.rated_current_a:g}A"]'
                )
                lines.append(f"        {pdom_node} --> {ch_node}")
        lines.append("    end")

    ecus = graph.sorted_values(graph.ecus)
    if ecus:
        lines.append('    subgraph ECUS["ECUs & Controllers"]')
        for ecu in ecus:
            ecu_node = _mmd_id(ecu.id)
            label = (
                f"{_mmd_label(ecu.name)}<br/>"
                f"{ecu.ecu_type} | {ecu.asil_capability.value} | {ecu.os_platform}"
            )
            lines.append(f'        {ecu_node}["{label}"]')
        lines.append("    end")

    buses = graph.sorted_values(graph.buses)
    if buses:
        lines.append('    subgraph BUSES["Communication Networks"]')
        for bus in buses:
            bus_node = _mmd_id(bus.id)
            speed = (
                f"{bus.bitrate_kbps}/{bus.data_bitrate_kbps} kbps"
                if bus.data_bitrate_kbps
                else f"{bus.bitrate_kbps} kbps"
            )
            label = f"{_mmd_label(bus.name)}<br/>{bus.bus_type} ({speed})"
            lines.append(f'        {bus_node}(["{label}"])')
        lines.append("    end")

    for ecu in ecus:
        if ecu.power_in is not None:
            src_node = _mmd_id(ecu.power_in.source_ref)
            dst_node = _mmd_id(ecu.id)
            lines.append(f'    {src_node} -. "{ecu.power_in.max_current_a:g}A max" .-> {dst_node}')

    for bus in buses:
        bus_node = _mmd_id(bus.id)
        for ecu_id in sorted(set(bus.nodes)):
            lines.append(f"    {_mmd_id(ecu_id)} <--> {bus_node}")

    return "\n".join(lines) + "\n"


def render_functional_mermaid(graph: ArchitectureGraph) -> str:
    """Render Functional Chain view (Sensor -> Logic -> Actuator with ASIL & latency budget)."""
    lines: list[str] = ["flowchart LR"]

    chains = graph.sorted_values(graph.chains)
    for chain in chains:
        chain_sg = _mmd_id(chain.id)
        title = (
            f"{_mmd_label(chain.name)} "
            f"[{chain.asil.value} | Budget: {chain.e2e_latency_budget_ms:g}ms]"
        )
        lines.append(f'    subgraph {chain_sg}["{title}"]')

        comp_ids: set[str] = set()
        step_edges: list[tuple[str, str, str]] = []
        for step in chain.steps:
            src_comp, _, src_port = parse_port_ref(step.from_port)
            dst_comp, _, dst_port = parse_port_ref(step.to_port)
            comp_ids.add(src_comp)
            comp_ids.add(dst_comp)
            edge_label = f"{step.interface}<br/>({src_port} -> {dst_port})"
            step_edges.append((src_comp, dst_comp, edge_label))

        for comp_id in sorted(comp_ids):
            comp = graph.components.get(comp_id)
            node_id = f"{chain_sg}__{_mmd_id(comp_id)}"
            if comp is not None:
                allocs = graph.allocations_by_component.get(comp_id, [])
                ecu_str = (
                    ", ".join(sorted({a.ecu_ref for a in allocs})) if allocs else "unallocated"
                )
                label = f"{_mmd_label(comp.name)}<br/>{comp.asil.value} | {ecu_str}"
            else:
                label = _mmd_label(comp_id)
            lines.append(f'        {node_id}["{label}"]')

        for src_comp, dst_comp, edge_label in step_edges:
            src_node = f"{chain_sg}__{_mmd_id(src_comp)}"
            dst_node = f"{chain_sg}__{_mmd_id(dst_comp)}"
            lines.append(f'        {src_node} -->|"{_mmd_label(edge_label)}"| {dst_node}')

        lines.append("    end")

    return "\n".join(lines) + "\n"


def render_diff_subgraph_mermaid(
    head_graph: ArchitectureGraph,
    *,
    added_ids: set[str],
    modified_ids: set[str],
    removed_ids: set[str],
    base_graph: ArchitectureGraph | None = None,
    hops: int = 2,
) -> str:
    """Render a focused 1-2 hop Mermaid subgraph around entities changed in a PR."""
    seeds = (added_ids | modified_ids) & set(head_graph.nx_graph.nodes)
    removed_present = (
        removed_ids & set(base_graph.nx_graph.nodes) if base_graph is not None else set()
    )
    if not seeds and not removed_present:
        return 'flowchart LR\n    no_changes["No architectural graph changes"]\n'

    undirected_head = head_graph.nx_graph.to_undirected()
    visible_nodes: set[str] = set(seeds)
    frontier: set[str] = set(seeds)
    for _ in range(max(hops, 0)):
        next_frontier: set[str] = set()
        for node in frontier:
            if node in undirected_head:
                for nbr in undirected_head.neighbors(node):
                    if nbr not in visible_nodes:
                        visible_nodes.add(nbr)
                        next_frontier.add(nbr)
        frontier = next_frontier

    visible_nodes.update(removed_present)

    lines: list[str] = [
        "flowchart LR",
        "    classDef added fill:#d4edda,stroke:#28a745,stroke-width:2px;",
        "    classDef modified fill:#fff3cd,stroke:#d39e00,stroke-width:2px;",
        "    classDef removed fill:#f8d7da,stroke:#dc3545,stroke-dasharray: 5 5;",
        "    classDef impacted fill:#f1f3f5,stroke:#6c757d;",
    ]

    for node_id in sorted(visible_nodes):
        m_id = _mmd_id(node_id)
        if node_id in head_graph.nx_graph:
            kind = str(head_graph.nx_graph.nodes[node_id].get("kind", "entity"))
        elif base_graph is not None and node_id in base_graph.nx_graph:
            kind = str(base_graph.nx_graph.nodes[node_id].get("kind", "entity"))
        else:
            kind = "entity"

        badge = (
            "[+] "
            if node_id in added_ids
            else "[~] "
            if node_id in modified_ids
            else "[-] "
            if node_id in removed_ids
            else ""
        )
        label = _mmd_label(f"{badge}{node_id}<br/>({kind})")
        lines.append(f'    {m_id}["{label}"]')

    emitted_edges: set[tuple[str, str, str]] = set()
    for u, v, data in head_graph.nx_graph.edges(data=True):
        if u in visible_nodes and v in visible_nodes:
            ekind = str(data.get("kind", "LINKS"))
            key = (u, v, ekind)
            if key not in emitted_edges:
                emitted_edges.add(key)
                lines.append(f'    {_mmd_id(u)} -->|"{_mmd_label(ekind)}"| {_mmd_id(v)}')

    if base_graph is not None:
        for u, v, data in base_graph.nx_graph.edges(data=True):
            if (u in removed_present or v in removed_present) and (
                u in visible_nodes and v in visible_nodes
            ):
                ekind = str(data.get("kind", "LINKS"))
                key = (u, v, f"removed:{ekind}")
                if key not in emitted_edges:
                    emitted_edges.add(key)
                    lines.append(
                        f'    {_mmd_id(u)} -. "removed { _mmd_label(ekind) }" .-> {_mmd_id(v)}'
                    )

    for node_id in sorted(visible_nodes):
        m_id = _mmd_id(node_id)
        if node_id in added_ids:
            lines.append(f"    class {m_id} added;")
        elif node_id in modified_ids:
            lines.append(f"    class {m_id} modified;")
        elif node_id in removed_ids:
            lines.append(f"    class {m_id} removed;")
        else:
            lines.append(f"    class {m_id} impacted;")

    return "\n".join(lines) + "\n"


def export_mermaid(
    graph: ArchitectureGraph,
    out_dir: Path,
    views: tuple[DiagramView, ...] = ("topology", "functional"),
) -> list[Path]:
    """Export requested Mermaid diagrams into out_dir."""
    out_dir.mkdir(parents=True, exist_ok=True)
    written: list[Path] = []
    for view in views:
        content = (
            render_topology_mermaid(graph)
            if view == "topology"
            else render_functional_mermaid(graph)
        )
        target = out_dir / f"{view}.mmd"
        target.write_text(content, encoding="utf-8")
        written.append(target)
    return written
