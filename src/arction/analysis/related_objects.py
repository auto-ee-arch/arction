"""Cross-view function focus: related-object classification (ADR 0042, ARC03).

``related_objects`` starts at a ``Function`` or ``FunctionalChain`` and follows only explicit
model references (``req_refs``, ``component_refs``, ``parent_ref``, chain steps, ports,
software allocations, frame packing, communication bindings, signal routings, ECU power
inputs and Schema 1.4 safety references). Results are classified as:

* ``direct``: requirements, components, chains and parent/child functions referenced by the
  selected object itself (for a chain: its components, interfaces, requirements and safety
  goal, plus the functions implementing its components).
* ``indirect``: objects reached through those, e.g. allocations, ECUs, partitions, peer
  components of related chains, signals/services, frames, bindings, buses, routings, power
  feeds, failure modes and safety artifacts referencing any related object.
* ``cross_variant``: relations active only in other variant slices.
* ``shared``: related objects also referenced by at least two distinct functions.
* ``missing_relations``: explicitly absent links (no requirement link, no implementation,
  component without software allocation, cross-ECU step without binding, ECU without a
  modeled power feed). Nothing is inferred from names (ARC03-AC4).

``export_architecture_payload`` bundles requirement governance, the direct vs end-to-end
traceability split and a compact related-object index for static views (graph.json).
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from typing import TYPE_CHECKING, Any

from arction.analysis.requirement_governance import analyze_requirement_governance
from arction.analysis.traceability import (
    BindingIndex,
    build_end_to_end_trace,
    build_requirement_trace_index,
    chain_step_endpoints,
    component_ecus,
)

if TYPE_CHECKING:
    from arction.core.graph import ArchitectureGraph

Item = dict[str, Any]
CATEGORIES = ("direct", "indirect", "cross_variant", "shared", "missing_relations")
PAYLOAD_SCHEMA = "arction.architecture-views/1"
DEFAULT_LIST_CAP = 50
DEFAULT_SHARED_BY_CAP = 20


class _Context:
    """Per-graph indexes reused across many focus queries (export, scale)."""

    def __init__(self, graph: ArchitectureGraph) -> None:
        self.graph = graph
        self.bindings = BindingIndex(graph)
        self.steps = chain_step_endpoints(graph)
        self.steps_by_component: dict[str, list[tuple[str, int, str, str, str]]] = {}
        self.steps_by_chain: dict[str, list[tuple[str, int, str, str, str]]] = {}
        for row in self.steps:
            self.steps_by_chain.setdefault(row[0], []).append(row)
            for cid in {row[2], row[3]}:
                self.steps_by_component.setdefault(cid, []).append(row)
        self.fn_children: dict[str, list[str]] = {}
        self.implementers: dict[str, list[str]] = {}
        for fn in graph.sorted_values(graph.functions):
            if fn.parent_ref and fn.parent_ref != fn.id:
                self.fn_children.setdefault(fn.parent_ref, []).append(fn.id)
            for cid in fn.component_refs:
                self.implementers.setdefault(cid, []).append(fn.id)
        self.binding_bus: dict[str, str] = {}
        self.binding_ecus: dict[str, list[str]] = {}
        for binding in graph.comm_bindings.values():
            if binding.frame_binding is not None:
                fb = binding.frame_binding
                self.binding_bus[binding.id] = fb.bus_ref
                self.binding_ecus[binding.id] = [fb.tx_ecu_ref, *fb.rx_ecu_refs]
            elif binding.service_binding is not None:
                sb = binding.service_binding
                self.binding_bus[binding.id] = sb.bus_ref
                self.binding_ecus[binding.id] = [sb.provider_ecu_ref, *sb.consumer_ecu_refs]
        self.pdus_by_signal: dict[str, list[str]] = {}
        for pdu in graph.sorted_values(graph.pdus):
            for sig_ref in pdu.signal_refs:
                self.pdus_by_signal.setdefault(sig_ref, []).append(pdu.id)
        self.frames_by_pdu: dict[str, list[str]] = {}
        for frm in graph.sorted_values(graph.frames):
            for pdu_ref in frm.pdu_refs:
                self.frames_by_pdu.setdefault(pdu_ref, []).append(frm.id)
        self.instances_by_service: dict[str, list[str]] = {}
        for svci in graph.sorted_values(graph.service_instances):
            self.instances_by_service.setdefault(svci.service_ref, []).append(svci.id)
        self.routes_by_ref: dict[str, list[str]] = {}
        for route in graph.sorted_values(graph.routings):
            for ref in {route.signal_ref, route.frame_ref, route.target_frame_ref}:
                if ref is not None:
                    self.routes_by_ref.setdefault(ref, []).append(route.id)
        self.failure_modes: dict[str, list[str]] = {}
        for fm_id in sorted(graph.fmea_ratings):
            head = fm_id[3:].split("::", 1)[0] if fm_id.startswith("fm:") else ""
            self.failure_modes.setdefault(head, []).append(fm_id)
        self.chain_meta: dict[str, list[tuple[str, str]]] = {}
        for tc in graph.sorted_values(graph.timing_constraints):
            if tc.chain_ref:
                self.chain_meta.setdefault(tc.chain_ref, []).append((tc.id, "constrains chain"))
        for seq in graph.sorted_values(graph.sequences):
            if seq.chain_ref:
                self.chain_meta.setdefault(seq.chain_ref, []).append((seq.id, "describes chain"))
        self._footprints: dict[str, set[str]] | None = None

    # -- naming -----------------------------------------------------------------------

    def kind(self, entity_id: str) -> str:
        node = self.graph.nx_graph.nodes.get(entity_id)
        if node is not None and node.get("kind"):
            return str(node["kind"])
        if entity_id.startswith("fm:"):
            return "failure_mode"
        if "#" in entity_id:
            return "partition"
        return "unknown"

    def name(self, entity_id: str) -> str:
        g = self.graph
        for coll in (
            g.requirements, g.functions, g.components, g.chains, g.signals, g.services,
            g.frames, g.pdus, g.ecus, g.buses, g.nm_clusters, g.bom_catalog,
            g.allocations, g.comm_bindings,
            g.routings, g.service_endpoints, g.service_instances, g.ethernet_flows,
            g.diagnostic_services, g.diagnostic_paths, g.power_domains, g.fuse_channels,
            g.safety_goals, g.safety_mechanisms, g.timing_constraints, g.sequences, g.fsrs,
            g.tsrs, g.fmeda_entries, g.fault_scenarios, g.common_cause_groups,
            g.security_zones, g.trust_boundaries, g.access_rules, g.cyber_assets,
            g.security_data_flows, g.threat_scenarios, g.cybersecurity_goals,
            g.security_controls, g.idps_pipelines, g.ota_campaigns,
        ):
            obj = coll.get(entity_id)
            if obj is not None:
                label = getattr(obj, "name", None) or getattr(obj, "title", None)
                return str(label) if label else entity_id
        if "#" in entity_id:
            return entity_id.split("#", 1)[1]
        return entity_id

    # -- deployment / communication fan-out ---------------------------------------------

    def ecu_power(self, ecu_id: str) -> list[tuple[str, str]]:
        ecu = self.graph.ecus.get(ecu_id)
        out: list[tuple[str, str]] = []
        if ecu is None:
            return out
        for pin, label in ((ecu.power_in, "power feed"), (ecu.power_in_redundant,
                                                          "redundant power feed")):
            if pin is None or pin.source_ref not in self.graph.fuse_channels:
                continue
            out.append((pin.source_ref, label))
            pdom = self.graph.fuse_to_domain.get(pin.source_ref)
            if pdom is not None:
                out.append((pdom, f"supplies {pin.source_ref}"))
        return out

    def interface_fanout(self, iface: str) -> list[tuple[str, str]]:
        """PDUs, frames, SOA instances/endpoints, bindings, buses, ECUs, and routings."""
        out: list[tuple[str, str]] = []
        frames = list(self.bindings.frames_by_signal.get(iface, []))
        # Schema 1.5 Signal -> PDU -> Frame chain (ADR 0046 / ADR 0048)
        for pdu_id in self.pdus_by_signal.get(iface, []):
            out.append((pdu_id, f"packs {iface}"))
            for frm_id in self.frames_by_pdu.get(pdu_id, []):
                if frm_id not in frames:
                    frames.append(frm_id)
        for frame_id in frames:
            out.append((frame_id, f"packs {iface}"))
        # Bindings (direct and via PDU-backed frames)
        seen_bindings: set[str] = set()
        for bid in self.bindings.bindings_for(iface):
            seen_bindings.add(bid)
        for frm_id in frames:
            for bind in self.graph.frame_bindings_by_frame.get(frm_id, ()):
                seen_bindings.add(bind.id)
        for bid in sorted(seen_bindings):
            out.append((bid, f"binds {iface}"))
            bus = self.binding_bus.get(bid)
            if bus is not None:
                out.append((bus, f"carries {bid}"))
            for ecu_id in self.binding_ecus.get(bid, []):
                out.append((ecu_id, f"endpoint of {bid}"))
        # Schema 1.5 ServiceInterface -> ServiceInstance -> ServiceEndpoint -> Bus/ECU
        for svci_id in self.instances_by_service.get(iface, []):
            svci = self.graph.service_instances.get(svci_id)
            if svci is None:
                continue
            out.append((svci_id, f"instance of {iface}"))
            out.append((svci.provider_ecu_ref, f"provides {svci_id}"))
            out.append((svci.provider_endpoint_ref, f"endpoint of {svci_id}"))
            prov_ep = self.graph.service_endpoints.get(svci.provider_endpoint_ref)
            if prov_ep is not None:
                out.append((prov_ep.bus_ref, f"carries {svci_id}"))
            for sub in svci.consumers:
                out.append((sub.consumer_ecu_ref, f"consumes {svci_id}"))
                if sub.consumer_endpoint_ref is not None:
                    out.append((sub.consumer_endpoint_ref, f"consumer endpoint of {svci_id}"))
                    c_ep = self.graph.service_endpoints.get(sub.consumer_endpoint_ref)
                    if c_ep is not None:
                        out.append((c_ep.bus_ref, f"carries {svci_id}"))
        # Signal routings (including source/target buses, gateway ECU, and target frame)
        for ref in [iface, *frames]:
            for route_id in self.routes_by_ref.get(ref, []):
                out.append((route_id, f"routes {ref}"))
                route = self.graph.routings.get(route_id)
                if route is not None:
                    out.append((route.gateway_ecu_ref, f"gateway for {route_id}"))
                    out.append((route.source_bus_ref, f"source bus of {route_id}"))
                    out.append((route.target_bus_ref, f"target bus of {route_id}"))
                    if route.target_frame_ref is not None:
                        out.append((route.target_frame_ref, f"target frame of {route_id}"))
        return out

    def footprints(self) -> dict[str, set[str]]:
        """Object -> functions referencing it through their own (non-inherited) footprint."""
        if self._footprints is not None:
            return self._footprints
        g = self.graph
        index: dict[str, set[str]] = {}
        for fn in g.sorted_values(g.functions):
            seen: set[str] = set(fn.req_refs)
            for cid in fn.component_refs:
                if cid not in g.components:
                    continue
                seen.add(cid)
                for alloc in g.allocations_by_component.get(cid, []):
                    seen.update((alloc.id, alloc.ecu_ref))
                    if alloc.partition:
                        seen.add(f"{alloc.ecu_ref}#{alloc.partition}")
                comp = g.components[cid]
                for port in (*comp.inputs, *comp.outputs):
                    seen.add(port.interface_ref)
                    seen.update(i for i, _ in self.interface_fanout(port.interface_ref))
                for row in self.steps_by_component.get(cid, []):
                    seen.add(row[0])
            for obj in seen:
                index.setdefault(obj, set()).add(fn.id)
        self._footprints = index
        return index


class _Collector:
    def __init__(self, ctx: _Context, focus: str) -> None:
        self.ctx = ctx
        self.focus = focus
        self.direct: dict[str, Item] = {}
        self.indirect: dict[str, Item] = {}
        self.missing: dict[tuple[str, str, str], Item] = {}

    def add(self, bucket: str, entity_id: str, relation: str, path: Iterable[str]) -> bool:
        if entity_id == self.focus or entity_id in self.direct:
            return False
        if bucket == "indirect" and entity_id in self.indirect:
            return False
        if bucket == "direct":
            self.indirect.pop(entity_id, None)
        target = self.direct if bucket == "direct" else self.indirect
        target[entity_id] = {
            "id": entity_id,
            "kind": self.ctx.kind(entity_id),
            "name": self.ctx.name(entity_id),
            "relation": relation,
            "path": [self.focus, *path],
        }
        return True

    def gap(self, relation: str, entity_id: str, message: str, path: Iterable[str]) -> None:
        key = (relation, entity_id, message)
        if key not in self.missing:
            self.missing[key] = {
                "id": entity_id,
                "kind": self.ctx.kind(entity_id),
                "name": self.ctx.name(entity_id),
                "relation": relation,
                "message": message,
                "path": [self.focus, *path],
            }

    def related_ids(self) -> set[str]:
        return set(self.direct) | set(self.indirect)


def _expand_components(
    col: _Collector, comps: Mapping[str, tuple[str, ...]], chains: set[str]
) -> None:
    """Deployment, ports, chain peers, communication, power and safety fan-out."""
    ctx, g = col.ctx, col.ctx.graph
    ecus: dict[str, tuple[str, ...]] = {}
    ifaces: dict[str, tuple[str, ...]] = {}
    all_comps = dict(comps)
    for chain_id in sorted(chains):
        for _, _, src, dst, iface in ctx.steps_by_chain.get(chain_id, []):
            ifaces.setdefault(iface, (chain_id,))
            for cid in (src, dst):
                if cid not in all_comps and cid in g.components:
                    all_comps[cid] = (chain_id, cid)
                    col.add("indirect", cid, f"peer component in {chain_id}", (chain_id,))
    for cid, path in sorted(all_comps.items()):
        allocs = g.allocations_by_component.get(cid, [])
        if not allocs:
            col.gap("deployment", cid, f"{cid} has no software allocation", (*path,))
        for alloc in allocs:
            col.add("indirect", alloc.id, f"allocation of {cid}", (*path, alloc.id))
            col.add("indirect", alloc.ecu_ref, f"hosts {cid}", (*path, alloc.id))
            ecus.setdefault(alloc.ecu_ref, (*path, alloc.id))
            if alloc.partition:
                pid = f"{alloc.ecu_ref}#{alloc.partition}"
                col.add("indirect", pid, f"partition hosting {cid}", (*path, alloc.id))
        if cid in comps:
            comp = g.components[cid]
            for port in (*comp.outputs, *comp.inputs):
                ifaces.setdefault(port.interface_ref, (*path,))
        for fm_id in ctx.failure_modes.get(cid.replace(":", "."), []):
            col.add("indirect", fm_id, f"failure mode of {cid}", (*path,))
    for iface, path in sorted(ifaces.items()):
        col.add("indirect", iface, "interface", (*path, iface))
        for obj, relation in ctx.interface_fanout(iface):
            col.add("indirect", obj, relation, (*path, iface))
    for chain_id in sorted(chains):
        for row in ctx.steps_by_chain.get(chain_id, []):
            _, _, src, dst, iface = row
            src_ecus, dst_ecus = component_ecus(g, src), component_ecus(g, dst)
            if not src_ecus or not dst_ecus or set(src_ecus) & set(dst_ecus):
                continue
            if not ctx.bindings.bound(iface, src_ecus, dst_ecus):
                col.gap(
                    "binding", iface,
                    f"{iface} from {src} ({', '.join(src_ecus)}) to {dst} "
                    f"({', '.join(dst_ecus)}) has no communication binding",
                    (chain_id, iface),
                )
        for meta_id, relation in ctx.chain_meta.get(chain_id, []):
            col.add("indirect", meta_id, relation, (chain_id,))
        goal = g.chains[chain_id].safety_goal_ref
        if goal:
            col.add("indirect", goal, f"safety goal of {chain_id}", (chain_id,))
    powered = bool(g.power_domains)
    for ecu_id, path in sorted(ecus.items()):
        feeds = ctx.ecu_power(ecu_id)
        for obj, relation in feeds:
            col.add("indirect", obj, relation if relation.startswith("supplies")
                    else f"{relation} of {ecu_id}", (*path, ecu_id))
        if powered and not feeds and ecu_id in g.ecus:
            col.gap("power_feed", ecu_id, f"{ecu_id} has no modeled power feed", (*path,
                                                                                   ecu_id))
    _expand_safety(col)


def _expand_safety(col: _Collector) -> None:
    """Schema 1.4 safety artifacts that explicitly reference any related object."""
    g = col.ctx.graph
    related = col.related_ids() | {col.focus}
    reqs = {i for i in related if i in g.requirements}
    for sg in g.sorted_values(g.safety_goals):
        if set(sg.req_refs) & reqs:
            col.add("indirect", sg.id, "safety goal tracing a related requirement", ())
    for fsr in g.sorted_values(g.fsrs):
        if set(fsr.allocated_refs) & related or set(fsr.req_refs) & reqs:
            col.add("indirect", fsr.id, "functional safety requirement", ())
    for tsr in g.sorted_values(g.tsrs):
        if set(tsr.allocated_refs) & related or set(tsr.req_refs) & reqs:
            col.add("indirect", tsr.id, "technical safety requirement", ())
    for mech in g.sorted_values(g.safety_mechanisms):
        hits = sorted(set(mech.protected_element_refs) & related)
        if hits:
            col.add("indirect", mech.id, f"protects {hits[0]}", (hits[0],))
    for entry in g.sorted_values(g.fmeda_entries):
        if entry.element_ref in related:
            col.add("indirect", entry.id, f"FMEDA of {entry.element_ref}", (entry.element_ref,))
    for scen in g.sorted_values(g.fault_scenarios):
        hits = sorted(set(scen.targets) & related)
        if hits:
            col.add("indirect", scen.id, f"fault scenario targeting {hits[0]}", (hits[0],))
    for grp in g.sorted_values(g.common_cause_groups):
        hits = sorted(set(grp.member_refs) & related)
        if hits:
            col.add("indirect", grp.id, f"common-cause group with {hits[0]}", (hits[0],))


def _collect_function(ctx: _Context, fid: str) -> _Collector:
    g = ctx.graph
    fn = g.functions[fid]
    col = _Collector(ctx, fid)
    for rid in fn.req_refs:
        col.add("direct", rid, "req_refs", ())
    if fn.parent_ref and fn.parent_ref in g.functions:
        col.add("direct", fn.parent_ref, "parent function", ())
    for child in ctx.fn_children.get(fid, []):
        col.add("direct", child, "child function", ())
    comps: dict[str, tuple[str, ...]] = {}
    for cid in fn.component_refs:
        if cid in g.components:
            col.add("direct", cid, "component_refs", ())
            comps[cid] = (cid,)
    chains: set[str] = set()
    for cid in sorted(comps):
        for row in ctx.steps_by_component.get(cid, []):
            if row[0] not in chains:
                chains.add(row[0])
                col.add("direct", row[0], f"chain uses {cid}", (cid,))
    # Inherited requirements and descendant implementations.
    inherited: set[str] = set(fn.req_refs)
    seen = {fid}
    parent = g.functions.get(fn.parent_ref) if fn.parent_ref else None
    while parent is not None and parent.id not in seen:
        seen.add(parent.id)
        for rid in parent.req_refs:
            inherited.add(rid)
            col.add("indirect", rid, f"inherited from {parent.id}", (parent.id,))
        parent = g.functions.get(parent.parent_ref) if parent.parent_ref else None
    queue = list(ctx.fn_children.get(fid, []))
    visited = {fid}
    while queue:
        child_id = queue.pop(0)
        if child_id in visited:
            continue
        visited.add(child_id)
        for cid in g.functions[child_id].component_refs:
            if cid in g.components and cid not in comps:
                col.add("indirect", cid, f"implements {child_id}", (child_id,))
                comps[cid] = (child_id, cid)
                for row in ctx.steps_by_component.get(cid, []):
                    if row[0] not in chains:
                        chains.add(row[0])
                        col.add("indirect", row[0], f"chain uses {cid}", (child_id, cid))
        queue.extend(ctx.fn_children.get(child_id, []))
    if not inherited:
        col.gap("requirement_link", fid, f"{fid} is not linked to any requirement", ())
    if not fn.component_refs and not ctx.fn_children.get(fid):
        col.gap("implementation", fid,
                f"{fid} has no implementing component or child function", ())
    _expand_components(col, comps, chains)
    return col


def _collect_chain(ctx: _Context, chain_id: str) -> _Collector:
    g = ctx.graph
    chain = g.chains[chain_id]
    col = _Collector(ctx, chain_id)
    for rid in chain.req_refs:
        col.add("direct", rid, "req_refs", ())
    if chain.safety_goal_ref:
        col.add("direct", chain.safety_goal_ref, "safety_goal_ref", ())
    comps: dict[str, tuple[str, ...]] = {}
    for _, _, src, dst, iface in ctx.steps_by_chain.get(chain_id, []):
        for cid in (src, dst):
            if cid in g.components and cid not in comps:
                col.add("direct", cid, "chain step endpoint", ())
                comps[cid] = (cid,)
        col.add("direct", iface, "chain step interface", ())
    for cid in sorted(comps):
        fns = ctx.implementers.get(cid, [])
        if not fns:
            col.gap("implementation", cid, f"{cid} is not implemented by any function", (cid,))
        for fid in fns:
            col.add("direct", fid, f"implements {cid}", (cid,))
            for rid in g.functions[fid].req_refs:
                col.add("indirect", rid, f"requirement of {fid}", (cid, fid))
    if not chain.req_refs and not chain.safety_goal_ref:
        col.gap("requirement_link", chain_id,
                f"{chain_id} has no requirement or safety goal link", ())
    for meta_id, relation in ctx.chain_meta.get(chain_id, []):
        col.add("direct", meta_id, relation, ())
    _expand_components(col, comps, {chain_id})
    return col


def _collect(ctx: _Context, entity_id: str) -> _Collector:
    if entity_id in ctx.graph.functions:
        return _collect_function(ctx, entity_id)
    if entity_id in ctx.graph.chains:
        return _collect_chain(ctx, entity_id)
    raise ValueError(f"Select a function or functional chain in place of '{entity_id}'.")


def _sorted(items: Iterable[Item]) -> list[Item]:
    return sorted(items, key=lambda i: (str(i["kind"]), str(i["id"])))


def _shared(col: _Collector, footprints: Mapping[str, set[str]]) -> list[Item]:
    shared: list[Item] = []
    focus = col.focus
    for item in [*col.direct.values(), *col.indirect.values()]:
        users = footprints.get(item["id"], set())
        if len(users) >= 2:
            item["shared"] = True
            others = sorted(users - {focus})
            shared.append({
                "id": item["id"],
                "kind": item["kind"],
                "name": item["name"],
                "relation": f"referenced by {len(users)} functions",
                "shared_by": sorted(users)[:DEFAULT_SHARED_BY_CAP],
                "shared_count": len(users),
                "path": item["path"],
                "other_functions": len(others),
            })
        else:
            item["shared"] = False
    return _sorted(shared)


def related_objects(
    graph: ArchitectureGraph,
    entity_id: str,
    *,
    variant: str | None = None,
    variant_graphs: Mapping[str, ArchitectureGraph] | None = None,
    _ctx: _Context | None = None,
) -> dict[str, Any]:
    """Classify objects related to a Function or FunctionalChain (deterministic, read-only)."""
    others = {v: g for v, g in (variant_graphs or {}).items() if v != (variant or "")}
    active = entity_id in graph.functions or entity_id in graph.chains
    if not active and not any(
        entity_id in g.functions or entity_id in g.chains for g in others.values()
    ):
        raise ValueError(f"Select a function or functional chain in place of '{entity_id}'.")
    ctx = _ctx or _Context(graph)
    result: dict[str, Any] = {
        "entity_id": entity_id,
        "variant": variant,
        "active": active,
        "kind": ctx.kind(entity_id) if active else "unknown",
        "name": ctx.name(entity_id),
    }
    current: set[str] = set()
    if active:
        col = _collect(ctx, entity_id)
        shared = _shared(col, ctx.footprints())
        result.update(
            direct=_sorted(col.direct.values()),
            indirect=_sorted(col.indirect.values()),
            shared=shared,
            missing_relations=sorted(
                col.missing.values(), key=lambda i: (i["relation"], i["id"], i["message"])
            ),
        )
        current = col.related_ids()
    else:
        result.update(direct=[], indirect=[], shared=[], missing_relations=[])
    cross: dict[str, Item] = {}
    for other_variant in sorted(others):
        other = others[other_variant]
        if entity_id not in other.functions and entity_id not in other.chains:
            continue
        other_ctx = _Context(other)
        other_col = _collect(other_ctx, entity_id)
        if not active:
            result["kind"] = other_ctx.kind(entity_id)
            result["name"] = other_ctx.name(entity_id)
        for oid in sorted(other_col.related_ids() - current):
            source = other_col.direct.get(oid) or other_col.indirect[oid]
            entry = cross.setdefault(oid, {
                "id": oid,
                "kind": source["kind"],
                "name": source["name"],
                "relation": source["relation"],
                "path": source["path"],
                "variants": [],
            })
            entry["variants"].append(other_variant)
    for entry in cross.values():
        entry["relation"] = (
            f"active only in variant(s) {', '.join(entry['variants'])}: {entry['relation']}"
        )
    result["cross_variant"] = _sorted(cross.values())
    result["summary"] = {cat: len(result[cat]) for cat in CATEGORIES}
    return result


def _cap(ids: list[str], cap: int) -> dict[str, Any]:
    return {"ids": ids[:cap], "count": len(ids), "truncated": len(ids) > cap}


def _other_variants(graph: ArchitectureGraph) -> dict[str, _Context]:
    """Build alternative slices once per export, never once per focus object."""
    from arction.core.graph import build_graph
    from arction.core.slicer import slice_project_variant

    source = graph.variant_source
    if source is None or graph.active_variant is None:
        return {}
    contexts: dict[str, _Context] = {}
    for variant in sorted(graph.variants):
        if variant == graph.active_variant:
            continue
        try:
            other, diagnostics = build_graph(slice_project_variant(source, variant))
        except ValueError:
            # A broken alternative cannot invalidate an otherwise usable snapshot.
            continue
        if not diagnostics:
            contexts[variant] = _Context(other)
    return contexts


def build_related_index(
    graph: ArchitectureGraph, *, list_cap: int = DEFAULT_LIST_CAP,
    include_cross_variant: bool = True,
) -> dict[str, Any]:
    """Compact related-object index for every function and chain (static views)."""
    ctx = _Context(graph)
    compare = include_cross_variant and graph.active_variant is not None
    others = _other_variants(graph) if compare else {}
    footprints = ctx.footprints()
    out: dict[str, dict[str, Any]] = {"functions": {}, "chains": {}}
    for bucket, ids in (("functions", sorted(graph.functions)), ("chains", sorted(graph.chains))):
        for entity_id in ids:
            col = _collect(ctx, entity_id)
            related = col.related_ids()
            shared = sorted(i for i in related if len(footprints.get(i, ())) >= 2)
            missing = sorted(
                col.missing.values(), key=lambda i: (i["relation"], i["id"], i["message"])
            )
            out[bucket][entity_id] = {
                "direct": _cap(sorted(col.direct), list_cap),
                "indirect": _cap(sorted(col.indirect), list_cap),
                "shared": _cap(shared, list_cap),
                "missing": {
                    "items": [
                        {"relation": m["relation"], "id": m["id"], "message": m["message"]}
                        for m in missing[:list_cap]
                    ],
                    "count": len(missing),
                    "truncated": len(missing) > list_cap,
                },
            }
            if compare and graph.variant_source is not None:
                # Compare the complete sets before applying the presentation cap.
                variants: dict[str, list[str]] = {}
                for vid, other in others.items():
                    if entity_id in getattr(other.graph, bucket):
                        for oid in _collect(other, entity_id).related_ids() - related:
                            variants.setdefault(oid, []).append(vid)
                cross = _cap(sorted(variants), list_cap)
                cross["variants"] = {oid: variants[oid] for oid in cross["ids"]}
                out[bucket][entity_id]["cross_variant"] = cross
    return {
        "functions": out["functions"],
        "chains": out["chains"],
        "list_cap": list_cap,
        "cross_variant": "IDs present only in other compiled variants of this project",
        "compared_variants": sorted(others),
    }


def export_architecture_payload(
    graph: ArchitectureGraph, *, list_cap: int = DEFAULT_LIST_CAP,
    include_cross_variant: bool = True,
) -> dict[str, Any]:
    """JSON-serializable, deterministic architecture-views payload for graph.json/Studio.

    Shape::

        {
          "schema": "arction.architecture-views/1",
          "requirement_governance": {schema_supported, total, counts, suspects[],
                                     suspect_candidates[], orphans[], requirements{id: row}},
          "traceability": {direct_link_coverage, end_to_end_trace_coverage,
                           gaps[], gap_count, gaps_truncated, requirements{id: status}},
          "related_objects": {functions{id: compact}, chains{id: compact}, list_cap,
                              cross_variant},
        }

    Lists that grow with model size are capped at ``list_cap`` (counts are always exact).
    """
    relations = build_requirement_trace_index(graph)
    governance = analyze_requirement_governance(graph, relations)
    trace = build_end_to_end_trace(graph, relations)
    gov_rows = {
        row.id: {
            "version": row.version,
            "acceptance_criteria": row.acceptance_criteria,
            "hash_state": row.hash_state,
            "suspect_review": row.suspect_review,
            "orphan": row.orphan,
        }
        for row in governance.requirements
    }
    gap_cap = max(list_cap * 4, list_cap)
    return {
        "schema": PAYLOAD_SCHEMA,
        "requirement_governance": {
            "schema_supported": governance.schema_supported,
            "total": governance.total,
            "counts": {
                "suspects": len(governance.suspects),
                "suspect_candidates": len(governance.suspect_candidates),
                "orphans": len(governance.orphans),
            },
            "suspects": [s.model_dump(mode="json") for s in governance.suspects[:gap_cap]],
            "suspect_candidates": [
                {**c.model_dump(mode="json"), "downstream": c.downstream[:list_cap]}
                for c in governance.suspect_candidates[:gap_cap]
            ],
            "orphans": [o.model_dump(mode="json") for o in governance.orphans[:gap_cap]],
            "requirements": gov_rows,
        },
        "traceability": {
            "direct_link_coverage": {
                **trace.direct_link_coverage.model_dump(mode="json"),
                "missing": trace.direct_link_coverage.missing[:gap_cap],
            },
            "end_to_end_trace_coverage": {
                **trace.end_to_end_trace_coverage.model_dump(mode="json"),
                "missing": trace.end_to_end_trace_coverage.missing[:gap_cap],
            },
            "gaps": [g.model_dump(mode="json") for g in trace.gaps[:gap_cap]],
            "gap_count": len(trace.gaps),
            "gaps_truncated": len(trace.gaps) > gap_cap,
            "requirements": {
                row.requirement_id: {
                    "direct_link": row.direct_link,
                    "end_to_end": row.end_to_end,
                    "gap_count": len(row.gaps),
                }
                for row in trace.requirements
            },
        },
        "related_objects": build_related_index(
            graph, list_cap=list_cap, include_cross_variant=include_cross_variant
        ),
    }
