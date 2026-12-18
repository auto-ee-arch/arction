"""Hierarchy integrity and release checks for requirements-driven designs."""

from __future__ import annotations

from collections.abc import Collection, Iterator
from typing import TYPE_CHECKING

import networkx as nx

from arction.core.loader import Diagnostic, is_native_architecture_schema
from arction.schema.common import SourceLocation

if TYPE_CHECKING:
    from arction.core.graph import ArchitectureGraph


def function_requirements(graph: ArchitectureGraph, function_id: str) -> Iterator[str]:
    """Collect direct and inherited links without mutating source objects."""
    seen: set[str] = set()
    fn = graph.functions.get(function_id)
    while fn and fn.id not in seen:
        seen.add(fn.id)
        yield from fn.req_refs
        fn = graph.functions.get(fn.parent_ref) if fn.parent_ref else None


def validate_design(graph: ArchitectureGraph) -> list[Diagnostic]:
    """Resolve design edges on the full model and on each variant."""
    errors: list[Diagnostic] = []

    def issue(code: str, message: str, owner: str) -> None:
        errors.append(Diagnostic(code, message, graph.location_of(owner), owner))

    # Each parent belongs to the same layer as its child. Check the hierarchy
    # alone since loops in the communication graph can be intentional.
    hierarchy = nx.DiGraph()

    def add_parent(item_id: str, parent: str | None, available: Collection[str]) -> None:
        if parent is None:
            return
        if parent not in available:
            issue("GRAPH-REF", f"Select an existing parent in place of '{parent}'.", item_id)
        else:
            hierarchy.add_edge(item_id, parent)
            graph.nx_graph.add_edge(item_id, parent, kind="DECOMPOSES")

    for req in graph.sorted_values(graph.requirements):
        add_parent(req.id, req.parent_ref, graph.requirements)
    for fn in graph.sorted_values(graph.functions):
        add_parent(fn.id, fn.parent_ref, graph.functions)
    for group in nx.strongly_connected_components(hierarchy):
        if len(group) > 1 or any(hierarchy.has_edge(node, node) for node in group):
            for member in sorted(group):
                issue("GRAPH-CYCLE", f"Break the parent cycle at '{member}'.", member)

    implementing: set[str] = set()
    for fn in graph.sorted_values(graph.functions):
        for cid in fn.component_refs:
            if cid not in graph.components:
                issue("GRAPH-REF", f"Select an existing component in place of '{cid}'.", fn.id)
            else:
                graph.nx_graph.add_edge(cid, fn.id, kind="IMPLEMENTS")
                implementing.add(cid)

    # Existing catalogs and imports can contain only part of a vehicle.
    if graph.config.design_scope is None and graph.config.architecture_scope is None:
        return errors

    if not graph.requirements and not is_native_architecture_schema(graph.config.schema_version):
        errors.append(
            Diagnostic(
                "DESIGN-EMPTY",
                "Add a requirement to begin the design.",
                SourceLocation(file="arction.yaml", line=1),
            )
        )
    parents = {parent for _, parent in hierarchy.edges}
    covered = {
        rid
        for obj in (
            *graph.functions.values(),
            *graph.components.values(),
            *graph.chains.values(),
        )
        for rid in obj.req_refs
    }
    for req in graph.sorted_values(graph.requirements):
        if req.id not in parents and req.id not in covered:
            issue(
                "DESIGN-REQUIREMENT",
                f"Link '{req.title}' to a function or component.",
                req.id,
            )
    for fn in graph.sorted_values(graph.functions):
        if not any(function_requirements(graph, fn.id)):
            issue("DESIGN-TRACE", f"Link '{fn.name}' to a requirement.", fn.id)
        if fn.id not in parents and not fn.component_refs:
            issue(
                "DESIGN-FUNCTION",
                f"Select a component to implement '{fn.name}'.",
                fn.id,
            )
    for comp in graph.sorted_values(graph.components):
        if not comp.req_refs and comp.id not in implementing:
            issue("DESIGN-TRACE", f"Link '{comp.name}' to a function or requirement.", comp.id)
        if comp.id not in graph.allocations_by_component:
            issue("DESIGN-DEPLOYMENT", f"Deploy '{comp.name}' to an ECU.", comp.id)
    return errors


def roll_up_requirements(graph: ArchitectureGraph, links: dict[str, set[str]]) -> None:
    """Aggregate links from requirement leaves to roots, ignoring any cyclic nodes safely."""
    parents = nx.DiGraph()
    parents.add_edges_from(
        (req.id, req.parent_ref)
        for req in graph.requirements.values()
        if req.parent_ref and req.parent_ref in graph.requirements
    )
    cyclic: set[str] = set()
    for comp in nx.strongly_connected_components(parents):
        if len(comp) > 1 or any(parents.has_edge(n, n) for n in comp):
            cyclic.update(comp)
    if cyclic:
        parents.remove_nodes_from(cyclic)
    for rid in nx.topological_sort(parents):
        parent = graph.requirements[rid].parent_ref
        if parent and parent not in cyclic:
            links[parent].update(links[rid])


def expand_design_traces(graph: ArchitectureGraph, links: dict[str, set[str]]) -> None:
    """Extend direct links through function decomposition and implementation."""
    for fn in graph.functions.values():
        for rid in function_requirements(graph, fn.id):
            links[rid].add(fn.id)
            links[rid].update(fn.component_refs)
    if graph.config.design_scope is not None:
        for linked_ids in links.values():
            deployed = [
                allocation
                for cid in linked_ids
                for allocation in graph.allocations_by_component.get(cid, [])
            ]
            for allocation in deployed:
                linked_ids.update((allocation.id, allocation.ecu_ref))
    roll_up_requirements(graph, links)
