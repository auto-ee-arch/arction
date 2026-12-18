"""Deterministic read-only Mermaid diagram generator (Text-as-SSOT, Diagram-as-View)."""

from __future__ import annotations

import re
from pathlib import Path
from typing import Literal

from arction.core.ethernet import has_physical_members
from arction.core.graph import ArchitectureGraph
from arction.schema.common import parse_port_ref

DiagramView = Literal["topology", "functional", "behavior"]

_NODE_ID_RE = re.compile(r"[^A-Za-z0-9_]")


def _mmd_id(entity_id: str) -> str:
    return _NODE_ID_RE.sub("_", entity_id)


def _mmd_label(text: str) -> str:
    return text.replace("\r", " ").replace("\n", " ").replace('"', "'")


def _d2_label(text: str) -> str:
    return (
        text.replace("\\", "\\\\")
        .replace('"', '\\"')
        .replace("\r", " ")
        .replace("\n", " ")
        .strip()
    )


class _IdAllocator:
    """Deterministic collision-free diagram node ID allocator."""

    def __init__(self) -> None:
        self._by_entity: dict[str, str] = {}
        self._used: set[str] = set()

    def get(self, entity_id: str) -> str:
        if entity_id in self._by_entity:
            return self._by_entity[entity_id]
        base = _mmd_id(entity_id)
        candidate = base
        idx = 2
        while candidate in self._used:
            candidate = f"{base}_{idx}"
            idx += 1
        self._used.add(candidate)
        self._by_entity[entity_id] = candidate
        return candidate


def render_topology_mermaid(graph: ArchitectureGraph) -> str:
    """Render Physical Topology view (ECUs, Network Buses, Power Distribution)."""
    lines: list[str] = ["flowchart LR"]
    ids = _IdAllocator()

    power_domains = graph.sorted_values(graph.power_domains)
    if power_domains:
        lines.append('    subgraph POWER["Power Distribution"]')
        for pdom in power_domains:
            pdom_node = ids.get(pdom.id)
            lines.append(
                f'        {pdom_node}["{_mmd_label(pdom.name)}<br/>{pdom.supply_voltage_v:g}V"]'
            )
            for ch in sorted(pdom.channels, key=lambda c: c.id):
                ch_node = ids.get(ch.id)
                lines.append(
                    f'        {ch_node}["{_mmd_label(ch.name)}<br/>{ch.rated_current_a:g}A"]'
                )
                lines.append(f"        {pdom_node} --> {ch_node}")
        lines.append("    end")

    ecus = graph.sorted_values(graph.ecus)
    if ecus:
        lines.append('    subgraph ECUS["ECUs & Controllers"]')
        for ecu in ecus:
            ecu_node = ids.get(ecu.id)
            label = (
                f"{_mmd_label(ecu.name)}<br/>"
                f"{ecu.ecu_type} | {ecu.asil_capability.value} | {ecu.os_platform}"
            )
            lines.append(f'        {ecu_node}["{label}"]')
        lines.append("    end")

    buses = [b for b in graph.sorted_values(graph.buses) if not has_physical_members(graph, b)]
    if buses:
        lines.append('    subgraph BUSES["Communication Networks"]')
        for bus in buses:
            bus_node = ids.get(bus.id)
            speed = (
                f"{bus.effective_bitrate_kbps:g}/{bus.effective_data_bitrate_kbps:g} kbps"
                if bus.effective_data_bitrate_kbps
                else f"{bus.effective_bitrate_kbps:g} kbps"
            )
            label = f"{_mmd_label(bus.name)}<br/>{bus.bus_type} ({speed})"
            lines.append(f'        {bus_node}(["{label}"])')
        lines.append("    end")

    for pdom in power_domains:
        if pdom.host_ecu_ref is not None and pdom.host_ecu_ref in graph.ecus:
            lines.append(f'    {ids.get(pdom.host_ecu_ref)} -. "hosts" .-> {ids.get(pdom.id)}')

    for ecu in ecus:
        if ecu.power_in is not None:
            src_node = ids.get(ecu.power_in.source_ref)
            dst_node = ids.get(ecu.id)
            lines.append(f'    {src_node} -. "{ecu.power_in.max_current_a:g}A max" .-> {dst_node}')
        if ecu.power_in_redundant is not None:
            src_node = ids.get(ecu.power_in_redundant.source_ref)
            dst_node = ids.get(ecu.id)
            lines.append(
                f'    {src_node} -. "{ecu.power_in_redundant.max_current_a:g}A redundant" .-> '
                f"{dst_node}"
            )

    for cable in graph.sorted_values(graph.ethernet_links):
        label = f"{cable.a.port} / {cable.speed_mbps} Mbps / {cable.b.port}"
        lines.append(
            f'    {ids.get(cable.a.ecu_ref)} <-->|"{label}"| {ids.get(cable.b.ecu_ref)}'
        )
    for bus in buses:
        bus_node = ids.get(bus.id)
        for ecu_id in sorted(set(bus.nodes)):
            name = bus.controller_names.get(ecu_id)
            suffix = f"|{name}|" if name else ""
            lines.append(f"    {ids.get(ecu_id)} <-->{suffix} {bus_node}")

    return "\n".join(lines) + "\n"


def render_functional_mermaid(graph: ArchitectureGraph) -> str:
    """Render Functional Chain view (Sensor -> Logic -> Actuator with ASIL & latency budget)."""
    lines: list[str] = ["flowchart LR"]
    ids = _IdAllocator()

    chains = graph.sorted_values(graph.chains)
    if not chains:
        components = graph.sorted_values(graph.components)
        if not components:
            lines.append('    empty["No functional chains or components"]')
        else:
            lines.append('    subgraph COMPONENTS["Logical Components"]')
            for comp in components:
                allocs = graph.allocations_by_component.get(comp.id, [])
                ecu_str = (
                    ", ".join(sorted({a.ecu_ref for a in allocs})) if allocs else "unallocated"
                )
                label = f"{_mmd_label(comp.name)}<br/>{comp.asil.value} | {ecu_str}"
                lines.append(f'        {ids.get(comp.id)}["{label}"]')
            lines.append("    end")
        return "\n".join(lines) + "\n"

    for chain in chains:
        chain_sg = ids.get(chain.id)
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
            chain_comp = graph.components.get(comp_id)
            node_id = f"{chain_sg}__{ids.get(comp_id)}"
            if chain_comp is not None:
                allocs = graph.allocations_by_component.get(comp_id, [])
                ecu_str = (
                    ", ".join(sorted({a.ecu_ref for a in allocs})) if allocs else "unallocated"
                )
                label = f"{_mmd_label(chain_comp.name)}<br/>{chain_comp.asil.value} | {ecu_str}"
            else:
                label = _mmd_label(comp_id)
            lines.append(f'        {node_id}["{label}"]')

        for src_comp, dst_comp, edge_label in step_edges:
            src_node = f"{chain_sg}__{ids.get(src_comp)}"
            dst_node = f"{chain_sg}__{ids.get(dst_comp)}"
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

    # Also expand 1-2 hop neighborhood around deleted entities in base_graph
    if base_graph is not None and removed_present:
        undirected_base = base_graph.nx_graph.to_undirected()
        visible_nodes.update(removed_present)
        rem_frontier: set[str] = set(removed_present)
        for _ in range(max(hops, 0)):
            next_rem: set[str] = set()
            for node in rem_frontier:
                if node in undirected_base:
                    for nbr in undirected_base.neighbors(node):
                        if nbr not in visible_nodes:
                            visible_nodes.add(nbr)
                            next_rem.add(nbr)
            rem_frontier = next_rem

    ids = _IdAllocator()
    lines: list[str] = [
        "flowchart LR",
        "    classDef added fill:#d4edda,stroke:#28a745,stroke-width:2px;",
        "    classDef modified fill:#fff3cd,stroke:#d39e00,stroke-width:2px;",
        "    classDef removed fill:#f8d7da,stroke:#dc3545,stroke-dasharray: 5 5;",
        "    classDef impacted fill:#f1f3f5,stroke:#6c757d;",
    ]

    for node_id in sorted(visible_nodes):
        m_id = ids.get(node_id)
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
    head_edges = sorted(
        (
            (str(u), str(v), str(data.get("kind", "LINKS")))
            for u, v, data in head_graph.nx_graph.edges(data=True)
            if u in visible_nodes and v in visible_nodes
        )
    )
    for u, v, ekind in head_edges:
        key = (u, v, ekind)
        if key not in emitted_edges:
            emitted_edges.add(key)
            lines.append(f'    {ids.get(u)} -->|"{_mmd_label(ekind)}"| {ids.get(v)}')

    if base_graph is not None:
        base_edges = sorted(
            (
                (str(u), str(v), str(data.get("kind", "LINKS")))
                for u, v, data in base_graph.nx_graph.edges(data=True)
                if (u in removed_present or v in removed_present)
                and (u in visible_nodes and v in visible_nodes)
            )
        )
        for u, v, ekind in base_edges:
            key = (u, v, f"removed:{ekind}")
            if key not in emitted_edges:
                emitted_edges.add(key)
                lines.append(
                    f'    {ids.get(u)} -. "removed {_mmd_label(ekind)}" .-> {ids.get(v)}'
                )

    for node_id in sorted(visible_nodes):
        m_id = ids.get(node_id)
        if node_id in added_ids:
            lines.append(f"    class {m_id} added;")
        elif node_id in modified_ids:
            lines.append(f"    class {m_id} modified;")
        elif node_id in removed_ids:
            lines.append(f"    class {m_id} removed;")
        else:
            lines.append(f"    class {m_id} impacted;")

    return "\n".join(lines) + "\n"


def render_topology_d2(graph: ArchitectureGraph) -> str:
    """Render Physical Topology view in D2 declarative diagram syntax."""
    lines: list[str] = ["direction: right", ""]
    ids = _IdAllocator()

    power_domains = graph.sorted_values(graph.power_domains)
    if power_domains:
        lines.append('power: "Power Distribution" {')
        for pdom in power_domains:
            p_id = ids.get(pdom.id)
            lines.append(f'  {p_id}: "{_d2_label(pdom.name)} ({pdom.supply_voltage_v:g}V)"')
            for ch in sorted(pdom.channels, key=lambda c: c.id):
                c_id = ids.get(ch.id)
                lines.append(f'  {c_id}: "{_d2_label(ch.name)} ({ch.rated_current_a:g}A)"')
                lines.append(f"  {p_id} -> {c_id}")
        lines.append("}")
        lines.append("")

    ecus = graph.sorted_values(graph.ecus)
    if ecus:
        lines.append('ecus: "ECUs & Controllers" {')
        for ecu in ecus:
            e_id = ids.get(ecu.id)
            lbl = (
                f"{ecu.name} | {ecu.ecu_type} | {ecu.asil_capability.value} | {ecu.os_platform}"
            )
            lines.append(f'  {e_id}: "{_d2_label(lbl)}"')
        lines.append("}")
        lines.append("")

    buses = [b for b in graph.sorted_values(graph.buses) if not has_physical_members(graph, b)]
    if buses:
        lines.append('buses: "Communication Networks" {')
        for bus in buses:
            b_id = ids.get(bus.id)
            speed = (
                f"{bus.effective_bitrate_kbps:g}/{bus.effective_data_bitrate_kbps:g} kbps"
                if bus.effective_data_bitrate_kbps
                else f"{bus.effective_bitrate_kbps:g} kbps"
            )
            lines.append(
                f'  {b_id}: "{_d2_label(f"{bus.name} | {bus.bus_type} ({speed})")}" {{'
            )
            lines.append("    shape: cylinder")
            lines.append("  }")
        lines.append("}")
        lines.append("")

    for pdom in power_domains:
        if pdom.host_ecu_ref is not None and pdom.host_ecu_ref in graph.ecus:
            lines.append(f'ecus.{ids.get(pdom.host_ecu_ref)} -> power.{ids.get(pdom.id)}: "hosts"')

    for ecu in ecus:
        if ecu.power_in is not None:
            lines.append(
                f'power.{ids.get(ecu.power_in.source_ref)} -> ecus.{ids.get(ecu.id)}: '
                f'"{ecu.power_in.max_current_a:g}A max"'
            )
        if ecu.power_in_redundant is not None:
            lines.append(
                f'power.{ids.get(ecu.power_in_redundant.source_ref)} -> ecus.{ids.get(ecu.id)}: '
                f'"{ecu.power_in_redundant.max_current_a:g}A redundant" {{ style.stroke-dash: 3 }}'
            )

    for cable in graph.sorted_values(graph.ethernet_links):
        label = f"{cable.a.port} / {cable.speed_mbps} Mbps / {cable.b.port}"
        lines.append(
            f'ecus.{ids.get(cable.a.ecu_ref)} <-> ecus.{ids.get(cable.b.ecu_ref)}: "{label}"'
        )
    for bus in buses:
        b_id = ids.get(bus.id)
        for ecu_id in sorted(set(bus.nodes)):
            name = bus.controller_names.get(ecu_id)
            suffix = f': "{name}"' if name else ""
            lines.append(f"ecus.{ids.get(ecu_id)} <-> buses.{b_id}{suffix}")

    return "\n".join(lines).rstrip() + "\n"


def render_functional_d2(graph: ArchitectureGraph) -> str:
    """Render Functional Chain view in D2 declarative diagram syntax."""
    lines: list[str] = ["direction: right", ""]
    ids = _IdAllocator()

    chains = graph.sorted_values(graph.chains)
    if not chains:
        comps = graph.sorted_values(graph.components)
        if not comps:
            lines.append('empty: "No functional chains"')
            return "\n".join(lines) + "\n"
        lines.append('components: "Logical Components" {')
        for comp in comps:
            allocs = graph.allocations_by_component.get(comp.id, [])
            ecu_str = ", ".join(sorted({a.ecu_ref for a in allocs})) if allocs else "unallocated"
            lbl = f"{comp.name} | {comp.asil.value} | {ecu_str}"
            lines.append(f'  {ids.get(comp.id)}: "{_d2_label(lbl)}"')
        lines.append("}")
        return "\n".join(lines) + "\n"

    for chain in chains:
        c_sg = ids.get(chain.id)
        title = (
            f"{chain.name} [{chain.asil.value} | Budget: {chain.e2e_latency_budget_ms:g}ms]"
        )
        lines.append(f'{c_sg}: "{_d2_label(title)}" {{')
        comp_ids: set[str] = set()
        step_edges: list[tuple[str, str, str]] = []
        for step in chain.steps:
            src_comp, _, src_port = parse_port_ref(step.from_port)
            dst_comp, _, dst_port = parse_port_ref(step.to_port)
            comp_ids.add(src_comp)
            comp_ids.add(dst_comp)
            step_edges.append((src_comp, dst_comp, f"{step.interface} ({src_port} -> {dst_port})"))

        for comp_id in sorted(comp_ids):
            comp_obj = graph.components.get(comp_id)
            n_id = ids.get(comp_id)
            if comp_obj is not None:
                allocs = graph.allocations_by_component.get(comp_id, [])
                ecu_str = (
                    ", ".join(sorted({a.ecu_ref for a in allocs})) if allocs else "unallocated"
                )
                lbl = f"{comp_obj.name} | {comp_obj.asil.value} | {ecu_str}"
            else:
                lbl = comp_id
            lines.append(f'  {n_id}: "{_d2_label(lbl)}"')

        for src_comp, dst_comp, edge_lbl in step_edges:
            lines.append(f'  {ids.get(src_comp)} -> {ids.get(dst_comp)}: "{_d2_label(edge_lbl)}"')
        lines.append("}")
        lines.append("")

    return "\n".join(lines).rstrip() + "\n"


def render_state_machine_mermaid(graph: ArchitectureGraph, sm_id: str) -> str:
    """Render a single StateMachine as Mermaid `stateDiagram-v2`."""
    sm = graph.state_machines[sm_id]
    lines: list[str] = [
        "stateDiagram-v2",
        f"    %% {sm.id} ({_mmd_label(sm.name)}, kind={sm.kind})",
        f"    [*] --> {sm.initial_state}",
    ]
    for st in sm.states:
        desc = f"{st.name} [{st.power_class}]"
        lines.append(f'    state "{_mmd_label(desc)}" as {st.name}')
        if st.active_chains:
            chains_txt = ", ".join(st.active_chains)
            lines.append(f"    note right of {st.name} : active: {_mmd_label(chains_txt)}")
    for tr in sm.transitions:
        parts: list[str] = []
        if tr.trigger:
            parts.append(tr.trigger)
        if tr.guard:
            parts.append(f"[{tr.guard}]")
        if tr.max_duration_ms is not None:
            parts.append(f"<= {tr.max_duration_ms:g}ms")
        label = " ".join(parts)
        if label:
            lines.append(f"    {tr.from_state} --> {tr.to_state} : {_mmd_label(label)}")
        else:
            lines.append(f"    {tr.from_state} --> {tr.to_state}")
    return "\n".join(lines) + "\n"


def render_sequence_mermaid(graph: ArchitectureGraph, seq_id: str) -> str:
    """Render a single Sequence as Mermaid `sequenceDiagram`."""
    seq = graph.sequences[seq_id]
    lines: list[str] = [
        "sequenceDiagram",
        f"    %% {seq.id} ({_mmd_label(seq.name)})",
    ]
    ids = _IdAllocator()
    participants: list[str] = []
    for msg in seq.messages:
        src_comp, _, _ = parse_port_ref(msg.from_port)
        dst_comp, _, _ = parse_port_ref(msg.to_port)
        for cid in (src_comp, dst_comp):
            if cid not in participants:
                participants.append(cid)
    for cid in participants:
        comp = graph.components.get(cid)
        label = comp.name if comp is not None else cid
        lines.append(f"    participant {ids.get(cid)} as {_mmd_label(label)}")
    for msg in seq.messages:
        src_comp, _, src_port = parse_port_ref(msg.from_port)
        dst_comp, _, dst_port = parse_port_ref(msg.to_port)
        arrow = "-->>" if msg.kind == "reply" else "->>" if msg.kind == "sync_call" else "-)"
        text = msg.label or f"{msg.interface} ({src_port} -> {dst_port})"
        lines.append(f"    {ids.get(src_comp)}{arrow}{ids.get(dst_comp)}: {_mmd_label(text)}")
    return "\n".join(lines) + "\n"


def render_behavior_mermaid(graph: ArchitectureGraph) -> str:
    """Render a combined behavior Mermaid view (first state machine or sequence summary)."""
    sms = graph.sorted_values(graph.state_machines)
    if sms:
        return render_state_machine_mermaid(graph, sms[0].id)
    seqs = graph.sorted_values(graph.sequences)
    if seqs:
        return render_sequence_mermaid(graph, seqs[0].id)
    return "stateDiagram-v2\n    empty : No behavioral models declared\n"


def render_behavior_d2(graph: ArchitectureGraph) -> str:
    """Render behavioral StateMachines and Sequences in D2 syntax."""
    lines: list[str] = ["direction: right", ""]
    ids = _IdAllocator()
    if not graph.state_machines and not graph.sequences:
        lines.append('empty: "No behavioral models declared"')
        return "\n".join(lines) + "\n"

    for sm in graph.sorted_values(graph.state_machines):
        sm_id = ids.get(sm.id)
        lines.append(f'{sm_id}: "{_d2_label(f"{sm.name} ({sm.kind})")}" {{')
        lines.append('  _init: "" { shape: circle; width: 12; height: 12 }')
        lines.append(f"  _init -> {sm.initial_state}")
        for st in sm.states:
            lines.append(f'  {st.name}: "{_d2_label(f"{st.name} [{st.power_class}]")}"')
        for tr in sm.transitions:
            parts: list[str] = []
            if tr.trigger:
                parts.append(tr.trigger)
            if tr.guard:
                parts.append(f"[{tr.guard}]")
            if tr.max_duration_ms is not None:
                parts.append(f"<= {tr.max_duration_ms:g}ms")
            lbl = " ".join(parts)
            if lbl:
                lines.append(f'  {tr.from_state} -> {tr.to_state}: "{_d2_label(lbl)}"')
            else:
                lines.append(f"  {tr.from_state} -> {tr.to_state}")
        lines.append("}")
        lines.append("")

    for seq in graph.sorted_values(graph.sequences):
        seq_id = ids.get(seq.id)
        lines.append(f'{seq_id}: "{_d2_label(seq.name)}" {{')
        lines.append("  shape: sequence_diagram")
        for msg in seq.messages:
            src_c, _, _ = parse_port_ref(msg.from_port)
            dst_c, _, _ = parse_port_ref(msg.to_port)
            lbl = msg.label or msg.interface
            lines.append(f'  {ids.get(src_c)} -> {ids.get(dst_c)}: "{_d2_label(lbl)}"')
        lines.append("}")
        lines.append("")

    return "\n".join(lines).rstrip() + "\n"


def render_diff_subgraph_d2(
    head_graph: ArchitectureGraph,
    *,
    added_ids: set[str],
    modified_ids: set[str],
    removed_ids: set[str],
    base_graph: ArchitectureGraph | None = None,
    hops: int = 2,
) -> str:
    """Render a focused D2 diff subgraph within `hops` of changed entities."""
    changed_all = added_ids | modified_ids | removed_ids
    if not changed_all:
        return 'no_changes: "No architectural changes detected"\n'

    ids = _IdAllocator()
    lines: list[str] = ["direction: right", ""]
    head_u = head_graph.nx_graph.to_undirected()
    base_u = base_graph.nx_graph.to_undirected() if base_graph is not None else None

    included: set[str] = set()
    frontier = set(changed_all)
    for _ in range(hops + 1):
        included.update(frontier)
        next_frontier: set[str] = set()
        for nid in frontier:
            if nid in head_u:
                for nbr in head_u.neighbors(nid):
                    if nbr not in included:
                        next_frontier.add(nbr)
            if base_u is not None and nid in base_u:
                for nbr in base_u.neighbors(nid):
                    if nbr not in included:
                        next_frontier.add(nbr)
        frontier = next_frontier

    style_by_status = {
        "added": 'style.fill: "#d1fae5"; style.stroke: "#059669"',
        "modified": 'style.fill: "#fef3c7"; style.stroke: "#d97706"',
        "removed": 'style.fill: "#fee2e2"; style.stroke: "#dc2626"; style.stroke-dash: 3',
        "context": 'style.fill: "#f1f5f9"; style.stroke: "#64748b"',
    }

    for eid in sorted(included):
        status = (
            "added"
            if eid in added_ids
            else "modified"
            if eid in modified_ids
            else "removed"
            if eid in removed_ids
            else "context"
        )
        prefix = {"added": "+", "modified": "~", "removed": "-", "context": ""}[status]
        lbl = f"{prefix}{eid}"
        lines.append(f'{ids.get(eid)}: "{_d2_label(lbl)}" {{ {style_by_status[status]} }}')

    seen_edges: set[tuple[str, str, str]] = set()
    for g_src in (head_graph, base_graph):
        if g_src is None:
            continue
        for u, v, data in g_src.nx_graph.edges(data=True):
            if u in included and v in included:
                ekind = str(data.get("kind", ""))
                key = (u, v, ekind)
                if key not in seen_edges:
                    seen_edges.add(key)
                    lines.append(f'{ids.get(u)} -> {ids.get(v)}: "{_d2_label(ekind)}"')

    return "\n".join(lines).rstrip() + "\n"


def export_mermaid(
    graph: ArchitectureGraph,
    out_dir: Path,
    views: tuple[DiagramView, ...] = ("topology", "functional"),
) -> list[Path]:
    """Export requested Mermaid diagrams into out_dir."""
    out_dir.mkdir(parents=True, exist_ok=True)
    written: list[Path] = []
    for view in views:
        if view == "behavior":
            for sm in graph.sorted_values(graph.state_machines):
                slug = _mmd_id(sm.id.removeprefix("sm:"))
                target = out_dir / f"behavior_sm_{slug}.mmd"
                target.write_text(render_state_machine_mermaid(graph, sm.id), encoding="utf-8")
                written.append(target)
            for seq in graph.sorted_values(graph.sequences):
                slug = _mmd_id(seq.id.removeprefix("seq:"))
                target = out_dir / f"behavior_seq_{slug}.mmd"
                target.write_text(render_sequence_mermaid(graph, seq.id), encoding="utf-8")
                written.append(target)
            if not graph.state_machines and not graph.sequences:
                target = out_dir / "behavior.mmd"
                target.write_text(render_behavior_mermaid(graph), encoding="utf-8")
                written.append(target)
            continue
        content = (
            render_topology_mermaid(graph)
            if view == "topology"
            else render_functional_mermaid(graph)
        )
        target = out_dir / f"{view}.mmd"
        target.write_text(content, encoding="utf-8")
        written.append(target)
    return written


def export_d2(
    graph: ArchitectureGraph,
    out_dir: Path,
    views: tuple[DiagramView, ...] = ("topology", "functional"),
) -> list[Path]:
    """Export requested D2 diagrams into out_dir."""
    out_dir.mkdir(parents=True, exist_ok=True)
    written: list[Path] = []
    for view in views:
        if view == "behavior":
            content = render_behavior_d2(graph)
        elif view == "topology":
            content = render_topology_d2(graph)
        else:
            content = render_functional_d2(graph)
        target = out_dir / f"{view}.d2"
        target.write_text(content, encoding="utf-8")
        written.append(target)
    return written
