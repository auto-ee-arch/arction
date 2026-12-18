"""Automated ISO 26262 Safety Analysis: FMEA scaffolding, compact DAG FTA, MOCUS & impact query."""

from __future__ import annotations

import csv
import io
import json
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Literal

from pydantic import BaseModel, Field

from arction.schema.common import ASIL, parse_port_ref
from arction.schema.functional import FunctionalChain

if TYPE_CHECKING:
    from arction.core.graph import ArchitectureGraph

ImpactKind = Literal["LOST", "DEGRADED", "UNAFFECTED"]
FaultGateKind = Literal["TOP", "AND", "OR", "BASIC"]

_SLUG_RE = re.compile(r"[^a-zA-Z0-9_]")


def make_failure_mode_id(entity_id: str, mode: str) -> str:
    """Deterministic FailureModeId: `fm:<entity_id_with_dot>::<mode>`."""
    normalized = entity_id.replace(":", ".")
    return f"fm:{normalized}::{mode}"


class ChainImpact(BaseModel):
    """Impact of one failure mode on one FunctionalChain."""

    chain_id: str
    chain_name: str
    asil: str
    impact: ImpactKind
    safety_goal_ref: str | None = None
    via: list[str] = Field(default_factory=list)


class FmeaRow(BaseModel):
    """Single row of the auto-scaffolded FMEA table (merged with optional safety/ ratings)."""

    failure_mode_id: str
    element_id: str
    element_name: str
    element_type: str
    failure_mode: str
    local_effect: str
    affected_chains: list[ChainImpact] = Field(default_factory=list)
    max_asil_affected: str = "QM"
    safety_goals: list[str] = Field(default_factory=list)
    req_refs: list[str] = Field(default_factory=list)
    detection: str = ""
    severity: int | None = None
    occurrence: int | None = None
    detection_rating: int | None = None
    rpn: int | None = None
    recommended_action: str = ""
    owner: str = ""
    status: str = "unreviewed"


class FaultTreeNode(BaseModel):
    """Node in a compact deduplicated Fault Tree DAG."""

    id: str
    kind: FaultGateKind
    label: str
    entity_id: str | None = None
    failure_mode_id: str | None = None


class FaultTreeEdge(BaseModel):
    """Directed edge from parent gate to child gate/basic event."""

    source: str
    target: str


class FaultTree(BaseModel):
    """Compact DAG Fault Tree + bounded MOCUS minimal cut sets for a FunctionalChain."""

    chain_id: str
    chain_name: str
    asil: str
    safety_goal_ref: str | None = None
    top_event_id: str
    nodes: list[FaultTreeNode] = Field(default_factory=list)
    edges: list[FaultTreeEdge] = Field(default_factory=list)
    minimal_cut_sets: list[list[str]] = Field(default_factory=list)
    total_cut_sets: int = 0
    truncated: bool = False
    single_point_faults: list[str] = Field(default_factory=list)


class SinglePointFault(BaseModel):
    """Order-1 minimal cut set on a safety-relevant (ASIL >= ASIL_B) chain."""

    chain_id: str
    chain_name: str
    asil: str
    safety_goal_ref: str | None = None
    failure_mode_id: str
    element_id: str
    element_type: str
    failure_mode: str


class SafetySpfRecord(BaseModel):
    """Order-1 minimal cut set occurrence across safety-relevant chains (all ASIL levels)."""

    chain_id: str
    chain_name: str
    asil: str
    safety_goal_ref: str | None = None
    failure_mode_id: str
    element_id: str
    element_name: str
    element_type: str
    failure_mode: str


class SafetyBreakdownItem(BaseModel):
    """Grouped SPF breakdown entry for click-to-drill-down inspection."""

    key: str
    label: str
    record_count: int
    unique_failure_modes: int
    asil_b_to_d_count: int
    chain_ids: list[str] = Field(default_factory=list)
    failure_mode_ids: list[str] = Field(default_factory=list)


class SafetySummary(BaseModel):
    """Explicitly scoped and deduplicated safety summary shared by CLI, Studio, and Web Explorer."""

    scope_note: str = (
        "Structural single-point fault (order-1 minimal cut set) counts across safety-relevant "
        "functional chains (ASIL A-D or linked safety goal). Multi-point cut sets (order >= 2) "
        "are reported separately. Structural SPF counts are not quantitative ISO 26262 "
        "Diagnostic Coverage (DC), SPFM, LFM, or PMHF."
    )
    total_fault_trees: int = 0
    evaluated_chains_by_asil: dict[str, int] = Field(default_factory=dict)
    all_asil_spf_records: int = 0
    asil_b_to_d_spf_records: int = 0
    unique_failure_mode_count: int = 0
    unique_asil_b_to_d_count: int = 0
    multi_point_cut_set_count: int = 0
    qm_chain_spf_records: int = 0
    unreviewed_fmea_count: int = 0
    all_asil_records: list[SafetySpfRecord] = Field(default_factory=list)
    by_asil: list[SafetyBreakdownItem] = Field(default_factory=list)
    by_chain: list[SafetyBreakdownItem] = Field(default_factory=list)
    by_element: list[SafetyBreakdownItem] = Field(default_factory=list)
    by_failure_mode: list[SafetyBreakdownItem] = Field(default_factory=list)
    shared_dependencies: list[SafetyBreakdownItem] = Field(default_factory=list)


class SafetyScopeMetrics(BaseModel):
    """Scope-partitioned SPF record counts between two architecture baselines."""

    base_total: int = 0
    head_total: int = 0
    same_scope_base: int = 0
    same_scope_head: int = 0
    same_scope_delta: int = 0
    same_scope_reduction_pct: float = 0.0
    added_scope_count: int = 0
    removed_scope_count: int = 0


class SafetyChainDelta(BaseModel):
    """Per-chain structural SPF delta between base and head snapshots."""

    chain_id: str
    chain_name: str
    asil: str
    scope: Literal["same_scope", "added_scope", "removed_scope"]
    base_spf_count: int
    head_spf_count: int
    delta: int


class SafetyScopeComparison(BaseModel):
    """Scope-aware safety baseline comparison separating same_scope from added/removed chains."""

    metric_disclaimer: str = (
        "Structural single-point fault record delta only; never interpret structural record "
        "reductions as quantitative ISO 26262 Diagnostic Coverage (DC), SPFM, LFM, or PMHF."
    )
    same_scope_chains: list[str] = Field(default_factory=list)
    added_scope_chains: list[str] = Field(default_factory=list)
    removed_scope_chains: list[str] = Field(default_factory=list)
    asil_b_to_d: SafetyScopeMetrics = Field(default_factory=SafetyScopeMetrics)
    all_asil: SafetyScopeMetrics = Field(default_factory=SafetyScopeMetrics)
    unique_failure_modes_base: int = 0
    unique_failure_modes_head: int = 0
    unique_failure_modes_delta: int = 0
    unique_asil_b_to_d_base: int = 0
    unique_asil_b_to_d_head: int = 0
    unique_asil_b_to_d_delta: int = 0
    retired_failure_modes: list[str] = Field(default_factory=list)
    added_failure_modes: list[str] = Field(default_factory=list)
    chain_deltas: list[SafetyChainDelta] = Field(default_factory=list)


class SafetyAnalysisReport(BaseModel):
    """Full FMEA + FTA + Single-Point-Fault report (zero wall-clock timestamps)."""

    project_name: str
    variant: str | None = None
    fmea: list[FmeaRow] = Field(default_factory=list)
    fault_trees: list[FaultTree] = Field(default_factory=list)
    single_point_faults: list[SinglePointFault] = Field(default_factory=list)
    unmatched_rating_ids: list[str] = Field(default_factory=list)
    summary: SafetySummary = Field(default_factory=SafetySummary)


@dataclass
class _DagBuilder:
    """Deduplicating Fault Tree DAG builder for a single FunctionalChain."""

    nodes: dict[str, FaultTreeNode] = field(default_factory=dict)
    children: dict[str, list[str]] = field(default_factory=dict)

    def add_node(
        self,
        node_id: str,
        kind: FaultGateKind,
        label: str,
        *,
        entity_id: str | None = None,
        failure_mode_id: str | None = None,
    ) -> str:
        if node_id not in self.nodes:
            self.nodes[node_id] = FaultTreeNode(
                id=node_id,
                kind=kind,
                label=label,
                entity_id=entity_id,
                failure_mode_id=failure_mode_id,
            )
            self.children.setdefault(node_id, [])
        return node_id

    def link(self, parent_id: str, child_id: str) -> None:
        kids = self.children.setdefault(parent_id, [])
        if child_id not in kids:
            kids.append(child_id)

    def basic(self, entity_id: str, mode: str, label: str) -> str:
        fm_id = make_failure_mode_id(entity_id, mode)
        return self.add_node(
            f"be:{fm_id}",
            "BASIC",
            label,
            entity_id=entity_id,
            failure_mode_id=fm_id,
        )

    def evaluate(self, active_faults: set[str]) -> tuple[dict[str, bool], bool]:
        """Evaluate every node under `active_faults`; return `(values, redundancy_degraded)`."""
        memo: dict[str, bool] = {}

        def _eval(nid: str) -> bool:
            if nid in memo:
                return memo[nid]
            node = self.nodes[nid]
            if node.kind == "BASIC":
                val = node.failure_mode_id in active_faults
            else:
                kids = self.children.get(nid, [])
                if not kids:
                    val = False
                elif node.kind == "AND":
                    val = all(_eval(k) for k in kids)
                else:  # OR or TOP (top event acts as OR over children)
                    val = any(_eval(k) for k in kids)
            memo[nid] = val
            return val

        for nid in sorted(self.nodes):
            _eval(nid)

        degraded = False
        for nid, node in self.nodes.items():
            if node.kind == "AND":
                kids = self.children.get(nid, [])
                if len(kids) > 1 and not memo[nid] and any(memo[k] for k in kids):
                    degraded = True
                    break
        return memo, degraded

    def mocus(
        self,
        root_id: str,
        *,
        max_order: int = 3,
        max_cut_sets: int = 200,
    ) -> tuple[list[list[str]], int, bool]:
        """Compute minimal cut sets via bounded top-down MOCUS expansion."""
        # Represent each cut set as frozenset of node IDs (gates or basic events)
        working: list[frozenset[str]] = [frozenset([root_id])]
        # Bound intermediate set expansion to avoid exponential blowup on huge graphs
        max_intermediate = max(max_cut_sets * 16, 2048)
        truncated = False

        changed = True
        while changed:
            changed = False
            # Expand smaller cut sets first so order-1 single-point faults are never
            # dropped before higher-order sets if truncation triggers.
            working.sort(key=lambda s: (len(s), sorted(s)))
            next_working: list[frozenset[str]] = []
            seen: set[frozenset[str]] = set()
            for cs in working:
                # Prefer expanding OR/TOP gates before AND gates so low-order paths resolve early
                or_gate = next(
                    (
                        nid
                        for nid in sorted(cs)
                        if self.nodes[nid].kind in {"OR", "TOP"}
                    ),
                    None,
                )
                gate_id = or_gate or next(
                    (nid for nid in sorted(cs) if self.nodes[nid].kind != "BASIC"),
                    None,
                )
                if gate_id is None:
                    if cs not in seen:
                        seen.add(cs)
                        next_working.append(cs)
                    continue

                changed = True
                rest = cs - {gate_id}
                gate = self.nodes[gate_id]
                kids = self.children.get(gate_id, [])
                if not kids:
                    continue
                if gate.kind == "AND":
                    expanded = rest | frozenset(kids)
                    # Prune only by already-resolved distinct basic failure modes so
                    # common-cause basic events shared across AND branches are not dropped.
                    basic_fms = {
                        fm_id
                        for nid in expanded
                        if self.nodes[nid].kind == "BASIC"
                        and (fm_id := self.nodes[nid].failure_mode_id) is not None
                    }
                    if len(basic_fms) <= max_order and expanded not in seen:
                        seen.add(expanded)
                        next_working.append(expanded)
                else:  # OR / TOP
                    for k in kids:
                        expanded = rest | {k}
                        basic_fms = {
                            fm_id
                            for nid in expanded
                            if self.nodes[nid].kind == "BASIC"
                            and (fm_id := self.nodes[nid].failure_mode_id) is not None
                        }
                        if len(basic_fms) <= max_order and expanded not in seen:
                            seen.add(expanded)
                            next_working.append(expanded)

                if len(next_working) >= max_intermediate:
                    truncated = True
                    # Preserve any remaining order-1 sets still waiting in working
                    for rem in working:
                        if len(rem) == 1 and rem not in seen:
                            seen.add(rem)
                            next_working.append(rem)
                    break

            working = next_working
            if truncated:
                # Keep already-basic cut sets and finish resolving order-1 gates so SPFs survive
                basic_only = [
                    cs for cs in working if all(self.nodes[nid].kind == "BASIC" for nid in cs)
                ]
                pending_singletons = [
                    cs
                    for cs in working
                    if len(cs) == 1 and any(self.nodes[nid].kind != "BASIC" for nid in cs)
                ]
                visited_single: set[str] = set()
                while pending_singletons:
                    cur = pending_singletons.pop()
                    nid = next(iter(cur))
                    if nid in visited_single:
                        continue
                    visited_single.add(nid)
                    node = self.nodes[nid]
                    if node.kind == "BASIC":
                        basic_only.append(cur)
                    elif node.kind in {"OR", "TOP"}:
                        for k in self.children.get(nid, []):
                            pending_singletons.append(frozenset([k]))
                working = basic_only
                break

        # Convert basic node IDs to failure_mode_ids and minimize by subsumption
        fm_sets: list[frozenset[str]] = []
        for cs in working:
            fms = frozenset(
                fm_id
                for nid in cs
                if (fm_id := self.nodes[nid].failure_mode_id) is not None
            )
            if fms and len(fms) <= max_order:
                fm_sets.append(fms)

        fm_sets.sort(key=lambda s: (len(s), sorted(s)))
        minimal: list[frozenset[str]] = []
        for cand in fm_sets:
            if not any(existing <= cand for existing in minimal):
                minimal.append(cand)

        total_count = len(minimal)
        if total_count > max_cut_sets:
            truncated = True
            minimal = minimal[:max_cut_sets]

        return [sorted(s) for s in minimal], total_count, truncated


def _build_chain_dag(
    graph: ArchitectureGraph,
    chain: FunctionalChain,
    frames_by_sig: dict[str, list[str]],
) -> tuple[_DagBuilder, str]:
    """Construct compact deduplicated fault tree DAG for `chain`."""
    dag = _DagBuilder()
    goal_txt = f" (violates {chain.safety_goal_ref})" if chain.safety_goal_ref else ""
    top_id = dag.add_node(
        f"top:{chain.id}",
        "TOP",
        f"Loss of {chain.name}{goal_txt}",
        entity_id=chain.id,
    )

    def _add_power_feed(pwr_source_ref: str, visited_ecus: set[str]) -> str:
        ch = graph.fuse_channels.get(pwr_source_ref)
        pdom = graph.power_domain_of_fuse(pwr_source_ref)
        feed_gate = dag.add_node(
            f"pwr_feed:{pwr_source_ref}",
            "OR",
            f"Power Feed Lost: {pwr_source_ref}",
            entity_id=pwr_source_ref,
        )
        ch_name = ch.name if ch is not None else pwr_source_ref
        dag.link(feed_gate, dag.basic(pwr_source_ref, "open", f"Fuse Open: {ch_name}"))
        if pdom is not None:
            dag.link(feed_gate, dag.basic(pdom.id, "loss", f"PowerDomain Loss: {pdom.name}"))
            if pdom.host_ecu_ref is not None and pdom.host_ecu_ref not in visited_ecus:
                host_gate = _add_ecu(pdom.host_ecu_ref, visited_ecus | {pdom.host_ecu_ref})
                dag.link(feed_gate, host_gate)
        return feed_gate

    def _add_ecu(ecu_id: str, visited_ecus: set[str]) -> str:
        ecu = graph.ecus.get(ecu_id)
        ecu_name = ecu.name if ecu is not None else ecu_id
        ecu_gate = dag.add_node(
            f"ecu_loss:{ecu_id}",
            "OR",
            f"ECU Unavailable: {ecu_name}",
            entity_id=ecu_id,
        )
        dag.link(ecu_gate, dag.basic(ecu_id, "loss_of_function", f"ECU Loss: {ecu_name}"))
        if ecu is not None and ecu.power_in is not None:
            prim_feed = _add_power_feed(ecu.power_in.source_ref, visited_ecus)
            if ecu.power_in_redundant is not None:
                red_feed = _add_power_feed(ecu.power_in_redundant.source_ref, visited_ecus)
                dual_gate = dag.add_node(
                    f"ecu_dual_pwr:{ecu_id}",
                    "AND",
                    f"All Power Feeds Lost: {ecu_name}",
                    entity_id=ecu_id,
                )
                dag.link(dual_gate, prim_feed)
                dag.link(dual_gate, red_feed)
                dag.link(ecu_gate, dual_gate)
            else:
                dag.link(ecu_gate, prim_feed)
        return ecu_gate

    def _add_component(comp_id: str) -> str:
        comp = graph.components.get(comp_id)
        comp_name = comp.name if comp is not None else comp_id
        comp_gate = dag.add_node(
            f"comp_loss:{comp_id}",
            "OR",
            f"Component Unavailable: {comp_name}",
            entity_id=comp_id,
        )
        dag.link(comp_gate, dag.basic(comp_id, "omission", f"Component Omission: {comp_name}"))
        allocs = sorted(graph.allocations_by_component.get(comp_id, []), key=lambda a: a.id)
        if len(allocs) == 1:
            dag.link(comp_gate, _add_ecu(allocs[0].ecu_ref, {allocs[0].ecu_ref}))
        elif len(allocs) > 1:
            # Group by redundancy_group; allocations sharing a group are redundant (AND to lose all)
            groups: dict[str, list[str]] = {}
            ungrouped: list[str] = []
            for a in allocs:
                if a.redundancy_group:
                    groups.setdefault(a.redundancy_group, []).append(a.ecu_ref)
                else:
                    ungrouped.append(a.ecu_ref)
            for grp_name, ecu_refs in sorted(groups.items()):
                unique_ecus = sorted(set(ecu_refs))
                if len(unique_ecus) > 1:
                    and_g = dag.add_node(
                        f"alloc_red:{comp_id}:{grp_name}",
                        "AND",
                        f"All Redundant Allocations Lost ({grp_name}): {comp_name}",
                        entity_id=comp_id,
                    )
                    for eid in unique_ecus:
                        dag.link(and_g, _add_ecu(eid, {eid}))
                    dag.link(comp_gate, and_g)
                else:
                    dag.link(comp_gate, _add_ecu(unique_ecus[0], {unique_ecus[0]}))
            for eid in sorted(set(ungrouped)):
                dag.link(comp_gate, _add_ecu(eid, {eid}))
        return comp_gate

    def _add_step(step_idx: int) -> str:
        step = chain.steps[step_idx]
        src_comp, _, _ = parse_port_ref(step.from_port)
        dst_comp, _, _ = parse_port_ref(step.to_port)
        step_gate = dag.add_node(
            f"step:{chain.id}:{step_idx}",
            "OR",
            f"Step {step_idx + 1} Failed: {step.interface}",
            entity_id=step.interface,
        )
        dag.link(step_gate, _add_component(src_comp))
        dag.link(step_gate, _add_component(dst_comp))

        src_ecus = {a.ecu_ref for a in graph.allocations_by_component.get(src_comp, [])}
        dst_ecus = {a.ecu_ref for a in graph.allocations_by_component.get(dst_comp, [])}
        is_intra_ecu = bool(src_ecus and dst_ecus and (src_ecus & dst_ecus))
        if is_intra_ecu:
            return step_gate

        if step.interface.startswith("sig:"):
            fids = sorted(set(frames_by_sig.get(step.interface, [])))
            relevant_fids: list[str] = []
            for fid in fids:
                binds = graph.frame_bindings_by_frame.get(fid, [])
                if not binds or not src_ecus or not dst_ecus:
                    relevant_fids.append(fid)
                    continue
                for b in binds:
                    fb = b.frame_binding
                    if fb is not None and (
                        fb.tx_ecu_ref in src_ecus or bool(dst_ecus & set(fb.rx_ecu_refs))
                    ):
                        relevant_fids.append(fid)
                        break

            for fid in sorted(set(relevant_fids)):
                frm = graph.frames.get(fid)
                frm_lbl = frm.name if frm and frm.name else fid
                dag.link(step_gate, dag.basic(fid, "loss", f"Frame Loss: {frm_lbl}"))
                for b in graph.frame_bindings_by_frame.get(fid, []):
                    fb = b.frame_binding
                    if fb is not None and fb.bus_ref in graph.buses:
                        bus = graph.buses[fb.bus_ref]
                        dag.link(
                            step_gate, dag.basic(bus.id, "bus_off", f"Bus Off: {bus.name}")
                        )

            fid_set = set(relevant_fids)
            for route in graph.sorted_values(graph.routings):
                matches_sig = route.signal_ref == step.interface
                matches_frm = (
                    route.signal_ref is None
                    and route.frame_ref is not None
                    and route.frame_ref in fid_set
                )
                if not (matches_sig or matches_frm):
                    continue
                src_b = graph.buses.get(route.source_bus_ref)
                tgt_b = graph.buses.get(route.target_bus_ref)
                touches = (
                    not src_ecus
                    or not dst_ecus
                    or route.gateway_ecu_ref in (src_ecus | dst_ecus)
                    or (src_b is not None and bool(src_ecus & set(src_b.nodes)))
                    or (tgt_b is not None and bool(dst_ecus & set(tgt_b.nodes)))
                )
                if touches:
                    dag.link(
                        step_gate,
                        dag.basic(route.id, "gateway_loss", f"Gateway Route Loss: {route.id}"),
                    )
                    dag.link(
                        step_gate,
                        _add_ecu(route.gateway_ecu_ref, {route.gateway_ecu_ref}),
                    )
                    for bid in (route.source_bus_ref, route.target_bus_ref):
                        if bid in graph.buses:
                            bus = graph.buses[bid]
                            dag.link(
                                step_gate, dag.basic(bus.id, "bus_off", f"Bus Off: {bus.name}")
                            )

        elif step.interface.startswith("svc:"):
            for bind in graph.sorted_values(graph.comm_bindings):
                sb = bind.service_binding
                if sb is None or sb.service_ref != step.interface:
                    continue
                participants = {sb.provider_ecu_ref, *sb.consumer_ecu_refs}
                if not src_ecus or not dst_ecus or (participants & (src_ecus | dst_ecus)):
                    dag.link(
                        step_gate,
                        dag.basic(bind.id, "loss", f"Service Binding Loss: {sb.service_ref}"),
                    )
                    if sb.bus_ref in graph.buses:
                        bus = graph.buses[sb.bus_ref]
                        dag.link(
                            step_gate, dag.basic(bus.id, "bus_off", f"Bus Off: {bus.name}")
                        )

        return step_gate

    # Group steps by optional redundancy_group
    red_groups: dict[str, list[int]] = {}
    singleton_indices: list[int] = []
    for idx, step in enumerate(chain.steps):
        if step.redundancy_group:
            red_groups.setdefault(step.redundancy_group, []).append(idx)
        else:
            singleton_indices.append(idx)

    for idx in singleton_indices:
        dag.link(top_id, _add_step(idx))

    for grp_name, indices in sorted(red_groups.items()):
        if len(indices) == 1:
            dag.link(top_id, _add_step(indices[0]))
        else:
            and_g = dag.add_node(
                f"step_red:{chain.id}:{grp_name}",
                "AND",
                f"All Redundant Paths Lost ({grp_name})",
                entity_id=chain.id,
            )
            for idx in indices:
                dag.link(and_g, _add_step(idx))
            dag.link(top_id, and_g)

    return dag, top_id


def _enumerate_failure_modes(
    graph: ArchitectureGraph,
) -> list[tuple[str, str, str, str, str, str, list[str], str]]:
    """Return deterministic catalog of failure modes for all analyzable elements."""
    # Pre-index DTC coverage by signal_ref
    dtcs_by_sig: dict[str, list[str]] = {}
    for dtc in graph.sorted_values(graph.dtcs):
        for sref in dtc.signal_refs:
            dtcs_by_sig.setdefault(sref, []).append(dtc.dtc_code)

    catalog: list[tuple[str, str, str, str, str, str, list[str], str]] = []

    for pdom in graph.sorted_values(graph.power_domains):
        catalog.append(
            (
                make_failure_mode_id(pdom.id, "loss"),
                pdom.id,
                pdom.name,
                "PowerDomain",
                "loss",
                f"Complete loss of {pdom.supply_voltage_v:g}V supply from {pdom.name}",
                list(pdom.req_refs),
                "Under-voltage supervision / PDC diagnostics",
            )
        )
        for ch in sorted(pdom.channels, key=lambda c: c.id):
            catalog.append(
                (
                    make_failure_mode_id(ch.id, "open"),
                    ch.id,
                    ch.name,
                    "FuseChannel",
                    "open",
                    f"eFuse/channel {ch.name} ({ch.rated_current_a:g}A) trips open",
                    sorted(set([*pdom.req_refs, *ch.req_refs])),
                    "eFuse trip feedback / open-load detection",
                )
            )

    for ecu in graph.sorted_values(graph.ecus):
        catalog.append(
            (
                make_failure_mode_id(ecu.id, "loss_of_function"),
                ecu.id,
                ecu.name,
                "ECU",
                "loss_of_function",
                f"ECU {ecu.name} ({ecu.ecu_type}) reset, hang, or hardware failure",
                list(ecu.req_refs),
                "Watchdog / network management heartbeat timeout",
            )
        )

    for bus in graph.sorted_values(graph.buses):
        catalog.append(
            (
                make_failure_mode_id(bus.id, "bus_off"),
                bus.id,
                bus.name,
                "NetworkBus",
                "bus_off",
                f"{bus.bus_type} bus {bus.name} enters bus-off or link-down state",
                list(bus.req_refs),
                "Controller bus-off / link-loss DTC",
            )
        )

    for frm in graph.sorted_values(graph.frames):
        frm_name = frm.name or frm.id
        e2e_profiles = sorted(
            {
                graph.signals[m.signal_ref].e2e_profile.value
                for m in frm.signals
                if m.signal_ref in graph.signals
                and graph.signals[m.signal_ref].e2e_profile.value != "NONE"
            }
        )
        dtc_codes = sorted(
            {code for m in frm.signals for code in dtcs_by_sig.get(m.signal_ref, [])}
        )
        det_parts: list[str] = []
        if e2e_profiles:
            det_parts.append(f"E2E {'/'.join(e2e_profiles)} (CRC/counter/timeout)")
        if dtc_codes:
            det_parts.append(f"DTC {', '.join(dtc_codes)}")
        det_base = "; ".join(det_parts) if det_parts else "Frame reception timeout"

        for mode, local in (
            ("loss", f"Frame {frm_name} (0x{frm.can_id:X}) not received"),
            ("corruption", f"Frame {frm_name} (0x{frm.can_id:X}) payload corrupted"),
            ("delay", f"Frame {frm_name} (0x{frm.can_id:X}) exceeds cycle/WCRT deadline"),
        ):
            catalog.append(
                (
                    make_failure_mode_id(frm.id, mode),
                    frm.id,
                    frm_name,
                    "Frame",
                    mode,
                    local,
                    list(frm.req_refs),
                    det_base,
                )
            )

    for bind in graph.sorted_values(graph.comm_bindings):
        if bind.service_binding is None:
            continue
        sb = bind.service_binding
        svc = graph.services.get(sb.service_ref)
        svc_name = svc.name if svc is not None else sb.service_ref
        for mode, local in (
            ("loss", f"SOME/IP service {svc_name} unavailable on {sb.bus_ref}"),
            ("corruption", f"SOME/IP payload corrupted for {svc_name}"),
            ("delay", f"SOME/IP RPC latency exceeded for {svc_name}"),
        ):
            catalog.append(
                (
                    make_failure_mode_id(bind.id, mode),
                    bind.id,
                    svc_name,
                    "ServiceBinding",
                    mode,
                    local,
                    list(bind.req_refs),
                    "SOME/IP SD timeout / E2E protection",
                )
            )

    for route in graph.sorted_values(graph.routings):
        catalog.append(
            (
                make_failure_mode_id(route.id, "gateway_loss"),
                route.id,
                route.name or route.id,
                "SignalRouting",
                "gateway_loss",
                (
                    f"Gateway {route.gateway_ecu_ref} drops route "
                    f"{route.source_bus_ref}->{route.target_bus_ref}"
                ),
                list(route.req_refs),
                "Downstream frame/signal timeout",
            )
        )

    for comp in graph.sorted_values(graph.components):
        for mode, local in (
            ("omission", f"Component {comp.name} stops producing outputs"),
            ("commission", f"Component {comp.name} produces unintended/erroneous output"),
        ):
            catalog.append(
                (
                    make_failure_mode_id(comp.id, mode),
                    comp.id,
                    comp.name,
                    "LogicalComponent",
                    mode,
                    local,
                    list(comp.req_refs),
                    "Plausibility / E2E / safety monitor",
                )
            )

    catalog.sort(key=lambda item: item[0])
    return catalog


def analyze_safety(
    graph: ArchitectureGraph,
    *,
    variant: str | None = None,
    include_unaffected: bool = True,
    max_cut_set_order: int = 3,
    max_cut_sets_per_chain: int = 200,
    fta_safety_only: bool = False,
) -> SafetyAnalysisReport:
    """Run FMEA scaffolding, compact DAG FTA, MOCUS cut sets, and SPF detection."""
    frames_by_sig: dict[str, list[str]] = {}
    for frm in graph.sorted_values(graph.frames):
        for m in frm.signals:
            frames_by_sig.setdefault(m.signal_ref, []).append(frm.id)

    # 1. Build Fault Tree DAG per chain + compute minimal cut sets
    chain_dags: dict[str, tuple[FunctionalChain, _DagBuilder, str]] = {}
    fault_trees: list[FaultTree] = []
    spfs: list[SinglePointFault] = []

    catalog = _enumerate_failure_modes(graph)
    catalog_by_id = {row[0]: row for row in catalog}

    for chain in graph.sorted_values(graph.chains):
        dag, top_id = _build_chain_dag(graph, chain, frames_by_sig)
        chain_dags[chain.id] = (chain, dag, top_id)

        include_fta = (
            not fta_safety_only
            or chain.asil != ASIL.QM
            or chain.safety_goal_ref is not None
        )
        mcs, total_cs, trunc = dag.mocus(
            top_id, max_order=max_cut_set_order, max_cut_sets=max_cut_sets_per_chain
        )
        order1 = sorted({cs[0] for cs in mcs if len(cs) == 1})

        if chain.asil >= ASIL.ASIL_B:
            for fm_id in order1:
                meta = catalog_by_id.get(fm_id)
                spfs.append(
                    SinglePointFault(
                        chain_id=chain.id,
                        chain_name=chain.name,
                        asil=chain.asil.value,
                        safety_goal_ref=chain.safety_goal_ref,
                        failure_mode_id=fm_id,
                        element_id=meta[1] if meta else fm_id,
                        element_type=meta[3] if meta else "Unknown",
                        failure_mode=meta[4] if meta else "unknown",
                    )
                )

        if include_fta:
            nodes = [dag.nodes[nid] for nid in sorted(dag.nodes)]
            edges = [
                FaultTreeEdge(source=pid, target=cid)
                for pid in sorted(dag.children)
                for cid in sorted(dag.children[pid])
            ]
            fault_trees.append(
                FaultTree(
                    chain_id=chain.id,
                    chain_name=chain.name,
                    asil=chain.asil.value,
                    safety_goal_ref=chain.safety_goal_ref,
                    top_event_id=top_id,
                    nodes=nodes,
                    edges=edges,
                    minimal_cut_sets=mcs,
                    total_cut_sets=total_cs,
                    truncated=trunc,
                    single_point_faults=order1,
                )
            )

    # 2. Evaluate each failure mode against only chain DAGs containing probe_fm
    dag_basic_fms: dict[str, set[str]] = {
        cid: {
            node.failure_mode_id
            for node in dag.nodes.values()
            if node.failure_mode_id is not None
        }
        for cid, (_chain, dag, _top_id) in chain_dags.items()
    }
    fmea_rows: list[FmeaRow] = []
    for fm_id, elem_id, elem_name, elem_type, mode, local_eff, reqs, det in catalog:
        # Map corruption/delay/commission to underlying loss/omission event for propagation
        probe_fm = fm_id
        if mode in {"corruption", "delay"}:
            probe_fm = make_failure_mode_id(elem_id, "loss")
        elif mode == "commission":
            probe_fm = make_failure_mode_id(elem_id, "omission")

        impacts: list[ChainImpact] = []
        max_asil = ASIL.QM
        goals: set[str] = set()
        all_reqs: set[str] = set(reqs)

        for cid in sorted(chain_dags):
            if probe_fm not in dag_basic_fms[cid]:
                continue
            chain, dag, top_id = chain_dags[cid]
            values, degraded = dag.evaluate({probe_fm})
            if values.get(top_id, False):
                kind: ImpactKind = "LOST"
            elif degraded:
                kind = "DEGRADED"
            else:
                continue

            # Collect intermediate ECU/node names that also failed for `via` explanation
            via_set: set[str] = set()
            for nid, failed in values.items():
                node_eid = dag.nodes[nid].entity_id
                if (
                    failed
                    and dag.nodes[nid].kind == "OR"
                    and nid.startswith("ecu_loss:")
                    and node_eid is not None
                    and node_eid != elem_id
                ):
                    via_set.add(node_eid)
            via = sorted(via_set)
            impacts.append(
                ChainImpact(
                    chain_id=chain.id,
                    chain_name=chain.name,
                    asil=chain.asil.value,
                    impact=kind,
                    safety_goal_ref=chain.safety_goal_ref,
                    via=via,
                )
            )
            if chain.asil > max_asil:
                max_asil = chain.asil
            if chain.safety_goal_ref:
                goals.add(chain.safety_goal_ref)
            all_reqs.update(chain.req_refs)

        if not impacts and not include_unaffected:
            continue

        rating = graph.fmea_ratings.get(fm_id)
        fmea_rows.append(
            FmeaRow(
                failure_mode_id=fm_id,
                element_id=elem_id,
                element_name=elem_name,
                element_type=elem_type,
                failure_mode=mode,
                local_effect=local_eff,
                affected_chains=impacts,
                max_asil_affected=max_asil.value,
                safety_goals=sorted(goals),
                req_refs=sorted(all_reqs),
                detection=det,
                severity=rating.severity if rating else None,
                occurrence=rating.occurrence if rating else None,
                detection_rating=rating.detection if rating else None,
                rpn=rating.rpn if rating else None,
                recommended_action=rating.recommended_action if rating else "",
                owner=rating.owner if rating else "",
                status=rating.status if rating else "unreviewed",
            )
        )

    unmatched_ratings = sorted(
        fm_id for fm_id in graph.fmea_ratings if fm_id not in catalog_by_id
    )

    summary = _build_safety_summary(fault_trees, fmea_rows, catalog_by_id)

    return SafetyAnalysisReport(
        project_name=graph.config.project_name,
        variant=variant,
        fmea=fmea_rows,
        fault_trees=fault_trees,
        single_point_faults=spfs,
        unmatched_rating_ids=unmatched_ratings,
        summary=summary,
    )


def _is_safety_tree(ft: FaultTree) -> bool:
    return ft.asil != ASIL.QM.value or ft.safety_goal_ref is not None


def _is_asil_b_or_higher(asil_str: str) -> bool:
    try:
        return ASIL(asil_str) >= ASIL.ASIL_B
    except ValueError:
        return False


def _build_breakdown(
    records: list[SafetySpfRecord],
    key_fn: object,
) -> list[SafetyBreakdownItem]:
    from collections.abc import Callable

    extract: Callable[[SafetySpfRecord], tuple[str, str]] = key_fn  # type: ignore[assignment]
    buckets: dict[str, tuple[str, list[SafetySpfRecord]]] = {}
    for rec in records:
        key, label = extract(rec)
        if key not in buckets:
            buckets[key] = (label, [])
        buckets[key][1].append(rec)
    items: list[SafetyBreakdownItem] = []
    for key, (label, group) in buckets.items():
        fms = sorted({r.failure_mode_id for r in group})
        chains = sorted({r.chain_id for r in group})
        b_d = sum(1 for r in group if _is_asil_b_or_higher(r.asil))
        items.append(
            SafetyBreakdownItem(
                key=key,
                label=label,
                record_count=len(group),
                unique_failure_modes=len(fms),
                asil_b_to_d_count=b_d,
                chain_ids=chains,
                failure_mode_ids=fms,
            )
        )
    items.sort(key=lambda it: (-it.record_count, it.key))
    return items


def _build_safety_summary(
    fault_trees: list[FaultTree],
    fmea_rows: list[FmeaRow],
    catalog_by_id: dict[str, tuple[str, str, str, str, str, str, list[str], str]],
) -> SafetySummary:
    safety_trees = [ft for ft in fault_trees if _is_safety_tree(ft)]
    qm_trees = [ft for ft in fault_trees if not _is_safety_tree(ft)]

    evaluated_by_asil: dict[str, int] = {}
    all_records: list[SafetySpfRecord] = []
    multi_point_count = 0

    for ft in safety_trees:
        evaluated_by_asil[ft.asil] = evaluated_by_asil.get(ft.asil, 0) + 1
        multi_point_count += sum(1 for cs in ft.minimal_cut_sets if len(cs) >= 2)
        for fm_id in ft.single_point_faults:
            meta = catalog_by_id.get(fm_id)
            all_records.append(
                SafetySpfRecord(
                    chain_id=ft.chain_id,
                    chain_name=ft.chain_name,
                    asil=ft.asil,
                    safety_goal_ref=ft.safety_goal_ref,
                    failure_mode_id=fm_id,
                    element_id=meta[1] if meta else fm_id,
                    element_name=meta[2] if meta else fm_id,
                    element_type=meta[3] if meta else "Unknown",
                    failure_mode=meta[4] if meta else "unknown",
                )
            )

    qm_spf_count = sum(len(ft.single_point_faults) for ft in qm_trees)
    b_d_records = [r for r in all_records if _is_asil_b_or_higher(r.asil)]
    unique_all = {r.failure_mode_id for r in all_records}
    unique_bd = {r.failure_mode_id for r in b_d_records}
    unreviewed = sum(1 for row in fmea_rows if row.affected_chains and row.status == "unreviewed")

    by_asil = _build_breakdown(all_records, lambda r: (r.asil, r.asil))
    by_chain = _build_breakdown(all_records, lambda r: (r.chain_id, r.chain_name))
    by_element = _build_breakdown(
        all_records, lambda r: (r.element_id, f"{r.element_name} ({r.element_type})")
    )
    by_fm = _build_breakdown(
        all_records,
        lambda r: (r.failure_mode_id, f"{r.element_name}: {r.failure_mode}"),
    )
    shared = [item for item in by_fm if len(item.chain_ids) >= 2]

    return SafetySummary(
        total_fault_trees=len(safety_trees),
        evaluated_chains_by_asil=dict(sorted(evaluated_by_asil.items())),
        all_asil_spf_records=len(all_records),
        asil_b_to_d_spf_records=len(b_d_records),
        unique_failure_mode_count=len(unique_all),
        unique_asil_b_to_d_count=len(unique_bd),
        multi_point_cut_set_count=multi_point_count,
        qm_chain_spf_records=qm_spf_count,
        unreviewed_fmea_count=unreviewed,
        all_asil_records=all_records,
        by_asil=by_asil,
        by_chain=by_chain,
        by_element=by_element,
        by_failure_mode=by_fm,
        shared_dependencies=shared,
    )


def compare_safety_reports(
    base: SafetyAnalysisReport,
    head: SafetyAnalysisReport,
) -> SafetyScopeComparison:
    """Compare two SafetyAnalysisReports partitioning same_scope vs added/removed chains."""
    base_trees = {ft.chain_id: ft for ft in base.fault_trees if _is_safety_tree(ft)}
    head_trees = {ft.chain_id: ft for ft in head.fault_trees if _is_safety_tree(ft)}

    same_ids = sorted(base_trees.keys() & head_trees.keys())
    added_ids = sorted(head_trees.keys() - base_trees.keys())
    removed_ids = sorted(base_trees.keys() - head_trees.keys())

    def _scope_metrics(only_b_to_d: bool) -> SafetyScopeMetrics:
        def _count(trees: dict[str, FaultTree], cids: list[str]) -> int:
            total = 0
            for cid in cids:
                ft = trees[cid]
                if only_b_to_d and not _is_asil_b_or_higher(ft.asil):
                    continue
                total += len(ft.single_point_faults)
            return total

        same_base = _count(base_trees, same_ids)
        same_head = _count(head_trees, same_ids)
        added = _count(head_trees, added_ids)
        removed = _count(base_trees, removed_ids)
        base_total = same_base + removed
        head_total = same_head + added
        delta = same_head - same_base
        reduction_pct = (
            round(((same_base - same_head) / same_base) * 100.0, 1) if same_base > 0 else 0.0
        )
        return SafetyScopeMetrics(
            base_total=base_total,
            head_total=head_total,
            same_scope_base=same_base,
            same_scope_head=same_head,
            same_scope_delta=delta,
            same_scope_reduction_pct=reduction_pct,
            added_scope_count=added,
            removed_scope_count=removed,
        )

    chain_deltas: list[SafetyChainDelta] = []
    for cid in same_ids:
        b_ft = base_trees[cid]
        h_ft = head_trees[cid]
        chain_deltas.append(
            SafetyChainDelta(
                chain_id=cid,
                chain_name=h_ft.chain_name,
                asil=h_ft.asil,
                scope="same_scope",
                base_spf_count=len(b_ft.single_point_faults),
                head_spf_count=len(h_ft.single_point_faults),
                delta=len(h_ft.single_point_faults) - len(b_ft.single_point_faults),
            )
        )
    for cid in added_ids:
        h_ft = head_trees[cid]
        chain_deltas.append(
            SafetyChainDelta(
                chain_id=cid,
                chain_name=h_ft.chain_name,
                asil=h_ft.asil,
                scope="added_scope",
                base_spf_count=0,
                head_spf_count=len(h_ft.single_point_faults),
                delta=len(h_ft.single_point_faults),
            )
        )
    for cid in removed_ids:
        b_ft = base_trees[cid]
        chain_deltas.append(
            SafetyChainDelta(
                chain_id=cid,
                chain_name=b_ft.chain_name,
                asil=b_ft.asil,
                scope="removed_scope",
                base_spf_count=len(b_ft.single_point_faults),
                head_spf_count=0,
                delta=-len(b_ft.single_point_faults),
            )
        )

    base_fms = {fm for ft in base_trees.values() for fm in ft.single_point_faults}
    head_fms = {fm for ft in head_trees.values() for fm in ft.single_point_faults}
    base_bd_fms = {
        fm
        for ft in base_trees.values()
        if _is_asil_b_or_higher(ft.asil)
        for fm in ft.single_point_faults
    }
    head_bd_fms = {
        fm
        for ft in head_trees.values()
        if _is_asil_b_or_higher(ft.asil)
        for fm in ft.single_point_faults
    }

    return SafetyScopeComparison(
        same_scope_chains=same_ids,
        added_scope_chains=added_ids,
        removed_scope_chains=removed_ids,
        asil_b_to_d=_scope_metrics(only_b_to_d=True),
        all_asil=_scope_metrics(only_b_to_d=False),
        unique_failure_modes_base=len(base_fms),
        unique_failure_modes_head=len(head_fms),
        unique_failure_modes_delta=len(head_fms) - len(base_fms),
        unique_asil_b_to_d_base=len(base_bd_fms),
        unique_asil_b_to_d_head=len(head_bd_fms),
        unique_asil_b_to_d_delta=len(head_bd_fms) - len(base_bd_fms),
        retired_failure_modes=sorted(base_fms - head_fms),
        added_failure_modes=sorted(head_fms - base_fms),
        chain_deltas=chain_deltas,
    )


def query_entity_impact(
    graph: ArchitectureGraph,
    entity_id: str,
    *,
    min_asil: ASIL = ASIL.QM,
    variant: str | None = None,
) -> list[FmeaRow]:
    """Query failure modes for `entity_id` and filter affected chains by `min_asil`."""
    report = analyze_safety(graph, variant=variant, include_unaffected=True)
    matched: list[FmeaRow] = []
    for row in report.fmea:
        if row.element_id != entity_id:
            continue
        filtered_chains = [
            ci for ci in row.affected_chains if ASIL(ci.asil) >= min_asil
        ]
        max_asil = max((ASIL(ci.asil) for ci in filtered_chains), default=ASIL.QM)
        goals = sorted(
            {
                sg
                for ci in filtered_chains
                if (ch := graph.chains.get(ci.chain_id)) is not None
                and (sg := ch.safety_goal_ref) is not None
            }
        )
        matched.append(
            row.model_copy(
                update={
                    "affected_chains": filtered_chains,
                    "max_asil_affected": max_asil.value,
                    "safety_goals": goals,
                }
            )
        )
    if not matched:
        raise ValueError(f"No analyzable safety element found for '{entity_id}'")
    return matched


def render_fmea_markdown(report: SafetyAnalysisReport) -> str:
    """Render deterministic FMEA table in Markdown (zero wall-clock timestamps)."""
    scope = f"Variant `{report.variant}`" if report.variant else "Full Architecture"
    lines = [
        f"# Failure Modes & Effects Analysis (FMEA) — {report.project_name}",
        "",
        f"- **Scope:** {scope}",
        f"- **Failure Modes Analyzed:** {len(report.fmea)}",
        f"- **Single-Point Faults (ASIL >= B):** {len(report.single_point_faults)}",
        "",
        "| Failure Mode ID | Element | Type | Mode | Affected Chains | Max ASIL "
        "| Safety Goals | Detection | S | O | D | RPN | Status |",
        (
            "| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- "
            "| ---: | ---: | ---: | ---: | :--- |"
        ),
    ]
    for r in report.fmea:
        chains_s = (
            ", ".join(f"`{c.chain_id}` ({c.impact})" for c in r.affected_chains)
            if r.affected_chains
            else "UNAFFECTED"
        )
        goals_s = ", ".join(r.safety_goals) if r.safety_goals else "-"
        s_s = str(r.severity) if r.severity is not None else "-"
        o_s = str(r.occurrence) if r.occurrence is not None else "-"
        d_s = str(r.detection_rating) if r.detection_rating is not None else "-"
        rpn_s = str(r.rpn) if r.rpn is not None else "-"
        lines.append(
            f"| `{r.failure_mode_id}` | `{r.element_id}` | {r.element_type} | {r.failure_mode} "
            f"| {chains_s} | {r.max_asil_affected} | {goals_s} | {r.detection} "
            f"| {s_s} | {o_s} | {d_s} | {rpn_s} | {r.status} |"
        )
    return "\n".join(lines) + "\n"


def render_fmea_csv(report: SafetyAnalysisReport) -> str:
    """Render deterministic FMEA CSV."""
    buf = io.StringIO()
    writer = csv.writer(buf, lineterminator="\n")
    writer.writerow(
        [
            "failure_mode_id",
            "element_id",
            "element_type",
            "failure_mode",
            "local_effect",
            "affected_chains",
            "max_asil_affected",
            "safety_goals",
            "req_refs",
            "detection",
            "severity",
            "occurrence",
            "detection_rating",
            "rpn",
            "recommended_action",
            "owner",
            "status",
        ]
    )
    for r in report.fmea:
        writer.writerow(
            [
                r.failure_mode_id,
                r.element_id,
                r.element_type,
                r.failure_mode,
                r.local_effect,
                "; ".join(f"{c.chain_id}:{c.impact}" for c in r.affected_chains),
                r.max_asil_affected,
                "; ".join(r.safety_goals),
                "; ".join(r.req_refs),
                r.detection,
                "" if r.severity is None else r.severity,
                "" if r.occurrence is None else r.occurrence,
                "" if r.detection_rating is None else r.detection_rating,
                "" if r.rpn is None else r.rpn,
                r.recommended_action,
                r.owner,
                r.status,
            ]
        )
    return buf.getvalue()


def render_fault_tree_mermaid(ft: FaultTree) -> str:
    """Render a FaultTree DAG as Mermaid `flowchart TD`."""
    lines = [
        "flowchart TD",
        f"    %% Fault Tree for {ft.chain_id} ({ft.asil})",
    ]
    id_map: dict[str, str] = {}
    for idx, node in enumerate(ft.nodes):
        mid = f"n{idx}_{_SLUG_RE.sub('_', node.id)}"[:48]
        id_map[node.id] = mid
        lbl = node.label.replace('"', "'")
        if node.kind == "TOP":
            lines.append(f'    {mid}[["{lbl}"]]')
        elif node.kind == "AND":
            lines.append(f'    {mid}{{"AND: {lbl}"}}')
        elif node.kind == "OR":
            lines.append(f'    {mid}(("OR: {lbl}"))')
        else:
            lines.append(f'    {mid}["{lbl}"]')
    for edge in ft.edges:
        if edge.source in id_map and edge.target in id_map:
            lines.append(f"    {id_map[edge.source]} --> {id_map[edge.target]}")
    return "\n".join(lines) + "\n"


def render_single_point_faults_markdown(report: SafetyAnalysisReport) -> str:
    """Render Single-Point Faults (order-1 cut sets on ASIL >= B chains) report."""
    lines = [
        f"# Single-Point Faults (ASIL >= ASIL_B) — {report.project_name}",
        "",
        "| Chain | ASIL | Safety Goal | Failure Mode ID | Element | Type | Mode |",
        "| :--- | :--- | :--- | :--- | :--- | :--- | :--- |",
    ]
    for spf in report.single_point_faults:
        lines.append(
            f"| `{spf.chain_id}` | {spf.asil} | {spf.safety_goal_ref or '-'} "
            f"| `{spf.failure_mode_id}` | `{spf.element_id}` | {spf.element_type} "
            f"| {spf.failure_mode} |"
        )
    if not report.single_point_faults:
        lines.append("| (none) | - | - | - | - | - | - |")
    return "\n".join(lines) + "\n"


def export_safety_artifacts(
    graph: ArchitectureGraph,
    out_dir: Path,
    *,
    variant: str | None = None,
    report: SafetyAnalysisReport | None = None,
) -> list[Path]:
    """Write FMEA (md/csv/json), FTA (json/mmd per chain), and single_point_faults.md."""
    out_dir.mkdir(parents=True, exist_ok=True)
    if report is None:
        report = analyze_safety(graph, variant=variant, include_unaffected=True)
    written: list[Path] = []

    p_md = out_dir / "fmea.md"
    p_md.write_text(render_fmea_markdown(report), encoding="utf-8")
    written.append(p_md)

    p_csv = out_dir / "fmea.csv"
    p_csv.write_text(render_fmea_csv(report), encoding="utf-8")
    written.append(p_csv)

    p_json = out_dir / "fmea.json"
    p_json.write_text(
        json.dumps(report.model_dump(mode="json"), indent=2, sort_keys=True) + "\n",
        encoding="utf-8",
    )
    written.append(p_json)

    p_spf = out_dir / "single_point_faults.md"
    p_spf.write_text(render_single_point_faults_markdown(report), encoding="utf-8")
    written.append(p_spf)

    fta_dir = out_dir / "fta"
    fta_dir.mkdir(parents=True, exist_ok=True)
    for ft in report.fault_trees:
        slug = _SLUG_RE.sub("_", ft.chain_id.removeprefix("fc:"))
        p_ft_json = fta_dir / f"{slug}.json"
        p_ft_json.write_text(
            json.dumps(ft.model_dump(mode="json"), indent=2, sort_keys=True) + "\n",
            encoding="utf-8",
        )
        written.append(p_ft_json)

        p_ft_mmd = fta_dir / f"{slug}.mmd"
        p_ft_mmd.write_text(render_fault_tree_mermaid(ft), encoding="utf-8")
        written.append(p_ft_mmd)

    return written
