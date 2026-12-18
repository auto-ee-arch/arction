"""Dependent Failure Analysis (DFA) and redundancy independence (SAF05, ADR 0041).

``analyze_dfa`` evaluates shared dependencies between the branches of every redundant group
in nine categories (``sensor``, ``software``, ``ecu``, ``switch``, ``bus``, ``clock``,
``power``, ``return_path``, ``harness``) and inventories the dependencies of every
safety-relevant functional chain.

Redundant groups
----------------
* ``chain_redundancy``  -- FunctionalChain steps sharing a ``redundancy_group``; one branch
  per step. Components present in every branch (typically the shared receiver) are reported
  as ``common_endpoints`` and excluded from the per-branch comparison: they are true single
  points already found by the fault tree and listed under ``single_points`` (SAF05-AC1).
* ``allocation_redundancy`` -- SoftwareAllocations of one component sharing a group; one
  branch per ECU.
* ``power_feed`` -- ECUs with ``power_in`` and ``power_in_redundant``; one branch per feed.
* ``asil_decomposition`` -- ``AsilDecomposition.element_refs``; one branch per element.
* ``common_cause_group`` -- explicit ``CommonCauseGroup`` members, evaluated in its category.

Category status
---------------
``independent``: no shared *modeled* dependency was found (this is not an independence
certification). ``shared``: every branch depends on the listed entities. ``pending_confirmation``
: the model cannot decide (unmodeled upstream, shared decision function, clock/harness/return
path not modeled, unsupported element type). ``not_applicable``: the category has no meaning
for this group kind. Clock and harness are never computed from native schemas and are always
``pending_confirmation``; return paths are compared only when every branch models
``return_path_ref``.

Human review
------------
``DfaReview`` (matched by ``subject_ref`` = group id or subject id, and category) and
``CommonCauseGroup`` records (matched by category and member overlap) are attached to the
category. A review ``rejected`` turns the category ``shared``. A review ``confirmed`` with at
least one valid isolation evidence turns a non-shared category ``independent`` with
``confirmation = "review"``; it never hides a computed ``shared`` result (``review_conflict``).
The analyzer never certifies ASIL decomposition independence by itself (SAF05-AC4):
``decomposition_independence`` is ``confirmed_by_review`` only when the decomposition record
is ``confirmed`` by a human with valid evidence and no category is ``shared`` or pending.

Power dependencies of an ECU are its feed closure: fuse channel, power domain, the domain's
host ECU and the transitive upstream ``PowerDomain.source_ref`` chain. With a redundant feed
only dependencies common to both feeds count (they defeat the redundancy).
"""

from __future__ import annotations

from collections.abc import Iterable
from datetime import date
from typing import TYPE_CHECKING, Literal

from pydantic import BaseModel, Field

from arction.analysis.fmea_closure import evidence_problem, resolve_today
from arction.schema.common import ASIL, parse_port_ref

if TYPE_CHECKING:
    from arction.analysis.safety import SafetyAnalysisReport
    from arction.core.graph import ArchitectureGraph
    from arction.schema.functional import FunctionalChain

DFA_CATEGORIES: tuple[str, ...] = (
    "sensor",
    "software",
    "ecu",
    "switch",
    "bus",
    "clock",
    "power",
    "return_path",
    "harness",
)
CategoryStatus = Literal["independent", "shared", "pending_confirmation", "not_applicable"]
GroupKind = Literal[
    "chain_redundancy",
    "allocation_redundancy",
    "power_feed",
    "asil_decomposition",
    "common_cause_group",
]
_UPSTREAM_DEPTH = 16


class DfaReviewRef(BaseModel):
    """Human DFA/CCF record attached to a category result."""

    id: str
    source: Literal["dfa_review", "common_cause_group", "asil_decomposition"]
    independence_status: str
    evidence_refs: list[str] = Field(default_factory=list)
    valid_evidence: bool = False


class DfaCategoryResult(BaseModel):
    category: str
    status: CategoryStatus
    reason: str = ""
    detail: str = ""
    shared_refs: list[str] = Field(default_factory=list)
    branch_refs: list[list[str]] = Field(default_factory=list)
    paths: list[str] = Field(default_factory=list)
    confirmation: Literal["none", "review"] = "none"
    review_conflict: bool = False
    reviews: list[DfaReviewRef] = Field(default_factory=list)


class DfaBranch(BaseModel):
    label: str
    refs: list[str] = Field(default_factory=list)
    components: list[str] = Field(default_factory=list)
    ecus: list[str] = Field(default_factory=list)
    path: str = ""


class DfaSinglePoint(BaseModel):
    failure_mode_id: str
    element_id: str
    element_type: str


class DfaDecisionSource(BaseModel):
    """Shared decision function realized by the senders of several branches (SAF05-AC2)."""

    function_id: str
    components: list[str] = Field(default_factory=list)
    ecus: list[str] = Field(default_factory=list)
    status: Literal["pending_confirmation", "shared"] = "pending_confirmation"
    reason: str = ""


class DfaGroup(BaseModel):
    id: str
    kind: GroupKind
    subject_ref: str
    label: str
    asil: str | None = None
    safety_goal_ref: str | None = None
    branches: list[DfaBranch] = Field(default_factory=list)
    common_endpoints: list[str] = Field(default_factory=list)
    single_points: list[DfaSinglePoint] = Field(default_factory=list)
    decision_sources: list[DfaDecisionSource] = Field(default_factory=list)
    categories: list[DfaCategoryResult] = Field(default_factory=list)
    overall_status: Literal["independent", "shared", "pending_confirmation"] = "independent"
    shared_categories: list[str] = Field(default_factory=list)
    pending_categories: list[str] = Field(default_factory=list)
    auto_certified: Literal[False] = False
    decomposition_independence: Literal["not_confirmed", "confirmed_by_review"] | None = None

    def category(self, name: str) -> DfaCategoryResult:
        return next(c for c in self.categories if c.category == name)


class DfaChain(BaseModel):
    chain_id: str
    chain_name: str
    asil: str
    safety_goal_ref: str | None = None
    redundancy_groups: list[str] = Field(default_factory=list)
    single_points: list[DfaSinglePoint] = Field(default_factory=list)
    dependencies: dict[str, list[str]] = Field(default_factory=dict)
    pending_categories: list[str] = Field(default_factory=list)


class DfaReport(BaseModel):
    """Deterministic DFA result shared by RPCs, DRC-SAF-008 and graph.json export."""

    categories: list[str] = Field(default_factory=lambda: list(DFA_CATEGORIES))
    groups: list[DfaGroup] = Field(default_factory=list)
    chains: list[DfaChain] = Field(default_factory=list)
    single_points_evaluated: bool = False
    status_counts: dict[str, int] = Field(default_factory=dict)
    note: str = (
        "'independent' means no shared modeled dependency was found; it is not an "
        "independence certification. Decomposition independence requires a human DFA review "
        "with valid isolation evidence."
    )

    def group(self, group_id: str) -> DfaGroup:
        return next(g for g in self.groups if g.id == group_id)


# --------------------------------------------------------------------------------------
# Dependency helpers (also used by DRC-SAF-008)
# --------------------------------------------------------------------------------------


def direct_power_feed_deps(graph: ArchitectureGraph, fuse_id: str) -> set[str]:
    """Dependencies DRC-SAF-005 compares for one feed: fuse, domain and host ECU."""
    deps: set[str] = {fuse_id}
    pdom = graph.power_domain_of_fuse(fuse_id)
    if pdom is not None:
        deps.add(pdom.id)
        if pdom.host_ecu_ref is not None:
            deps.add(pdom.host_ecu_ref)
    return deps


def power_feed_closure(graph: ArchitectureGraph, fuse_id: str) -> set[str]:
    """Feed closure: fuse, domain, host ECU and the transitive upstream source chain."""
    deps: set[str] = {fuse_id}
    pdom = graph.power_domain_of_fuse(fuse_id)
    seen: set[str] = set()
    while pdom is not None and pdom.id not in seen:
        seen.add(pdom.id)
        deps.add(pdom.id)
        if pdom.host_ecu_ref is not None:
            deps.add(pdom.host_ecu_ref)
        src = pdom.source_ref
        if src is None:
            break
        if src in graph.fuse_channels:
            deps.add(src)
            pdom = graph.power_domain_of_fuse(src)
        elif src in graph.power_domains:
            pdom = graph.power_domains[src]
        else:
            deps.add(src)
            break
    return deps


def ecu_power_deps(graph: ArchitectureGraph, ecu_id: str, *, closure: bool = True) -> set[str]:
    """Power dependencies that can de-energize ``ecu_id`` (intersection for dual feeds)."""
    ecu = graph.ecus.get(ecu_id)
    if ecu is None or ecu.power_in is None:
        return set()
    fn = power_feed_closure if closure else direct_power_feed_deps
    deps = fn(graph, ecu.power_in.source_ref)
    if ecu.power_in_redundant is not None:
        deps &= fn(graph, ecu.power_in_redundant.source_ref)
    return deps


def _feed_return_paths(graph: ArchitectureGraph, source_ref: str, own: str | None) -> set[str]:
    refs: set[str] = set()
    if own:
        refs.add(own)
    pdom = graph.power_domain_of_fuse(source_ref)
    if pdom is not None and pdom.return_path_ref:
        refs.add(pdom.return_path_ref)
    return refs


def _ecu_return_paths(graph: ArchitectureGraph, ecu_id: str) -> set[str] | None:
    """Return-path refs of an ECU, or ``None`` when no return path is modeled."""
    ecu = graph.ecus.get(ecu_id)
    if ecu is None or ecu.power_in is None:
        return None
    primary = _feed_return_paths(graph, ecu.power_in.source_ref, ecu.power_in.return_path_ref)
    if not primary:
        return None
    if ecu.power_in_redundant is None:
        return primary
    red = _feed_return_paths(
        graph, ecu.power_in_redundant.source_ref, ecu.power_in_redundant.return_path_ref
    )
    if not red:
        return None
    return primary & red


class DependencyIndex:
    """Lazily built lookup tables over one graph."""

    def __init__(self, graph: ArchitectureGraph) -> None:
        self.graph = graph
        self.producers: dict[str, set[str]] = {}
        for comp in graph.sorted_values(graph.components):
            for port in comp.outputs:
                self.producers.setdefault(port.interface_ref, set()).add(comp.id)
        self.functions_of: dict[str, set[str]] = {}
        for fn in graph.sorted_values(graph.functions):
            for cref in fn.component_refs:
                self.functions_of.setdefault(cref, set()).add(fn.id)
        self.frames_by_sig: dict[str, list[str]] = {}
        for frm in graph.sorted_values(graph.frames):
            for m in frm.signals:
                self.frames_by_sig.setdefault(m.signal_ref, []).append(frm.id)
        self._upstream: dict[str, tuple[frozenset[str], bool]] = {}

    def ecus_of(self, comp_id: str) -> set[str]:
        return {a.ecu_ref for a in self.graph.allocations_by_component.get(comp_id, [])}

    def upstream_roots(self, comp_id: str) -> tuple[frozenset[str], bool]:
        """Root producers upstream of ``comp_id`` and whether the upstream is fully modeled."""
        cached = self._upstream.get(comp_id)
        if cached is not None:
            return cached
        roots: set[str] = set()
        complete = True
        comp = self.graph.components.get(comp_id)
        if comp is None or not comp.inputs:
            result: tuple[frozenset[str], bool] = (frozenset(), False)
            self._upstream[comp_id] = result
            return result
        frontier = [(comp_id, 0)]
        seen = {comp_id}
        while frontier:
            cid, depth = frontier.pop()
            cur = self.graph.components.get(cid)
            if cur is None:
                complete = False
                continue
            if cid != comp_id and not cur.inputs:
                roots.add(cid)
                continue
            if depth >= _UPSTREAM_DEPTH:
                complete = False
                continue
            for port in cur.inputs:
                prods = self.producers.get(port.interface_ref, set()) - {cid}
                if not prods:
                    if port.hardware_io is not None:
                        roots.add(f"{cid}.{port.name}")
                    else:
                        complete = False
                    continue
                for pid in sorted(prods):
                    if pid not in seen:
                        seen.add(pid)
                        frontier.append((pid, depth + 1))
        result = (frozenset(roots), complete)
        self._upstream[comp_id] = result
        return result

    def step_transport(
        self, chain: FunctionalChain, idx: int
    ) -> tuple[set[str], set[str], set[str]]:
        """``(buses, gateway_ecus, transport_refs)`` used by one chain step."""
        g = self.graph
        step = chain.steps[idx]
        src_c, _, _ = parse_port_ref(step.from_port)
        dst_c, _, _ = parse_port_ref(step.to_port)
        src_ecus, dst_ecus = self.ecus_of(src_c), self.ecus_of(dst_c)
        buses: set[str] = set()
        gateways: set[str] = set()
        refs: set[str] = set()
        if src_ecus and dst_ecus and src_ecus & dst_ecus:
            return buses, gateways, refs
        if step.interface.startswith("sig:"):
            fids = set(self.frames_by_sig.get(step.interface, []))
            for fid in sorted(fids):
                for b in g.frame_bindings_by_frame.get(fid, []):
                    fb = b.frame_binding
                    if fb is not None and (
                        not src_ecus
                        or fb.tx_ecu_ref in src_ecus
                        or bool(dst_ecus & set(fb.rx_ecu_refs))
                    ):
                        buses.add(fb.bus_ref)
                        refs.add(fid)
            for r in g.sorted_values(g.routings):
                if r.signal_ref == step.interface or (
                    r.signal_ref is None and r.frame_ref is not None and r.frame_ref in fids
                ):
                    gateways.add(r.gateway_ecu_ref)
                    buses.update({r.source_bus_ref, r.target_bus_ref})
                    refs.add(r.id)
        elif step.interface.startswith("svc:"):
            for b in g.sorted_values(g.comm_bindings):
                sb = b.service_binding
                if sb is not None and sb.service_ref == step.interface:
                    buses.add(sb.bus_ref)
                    refs.add(b.id)
        return buses, gateways, refs

    def switches_on(self, buses: Iterable[str]) -> set[str]:
        out: set[str] = set()
        for bid in buses:
            bus = self.graph.buses.get(bid)
            if bus is None or bus.bus_type != "AUTOMOTIVE_ETHERNET":
                continue
            for eid in bus.nodes:
                ecu = self.graph.ecus.get(eid)
                if ecu is None:
                    continue
                for sw in ecu.ethernet_switches:
                    out.add(f"{eid}/{sw.name}")
        return out


# --------------------------------------------------------------------------------------
# Category evaluation
# --------------------------------------------------------------------------------------


def _shared(sets: list[set[str]]) -> list[str]:
    if not sets:
        return []
    return sorted(set.intersection(*sets))


def _set_result(
    category: str, branch_sets: list[set[str]], *, empty_ok: bool = True
) -> DfaCategoryResult:
    shared = _shared(branch_sets)
    status: CategoryStatus = "shared" if shared else "independent"
    if not empty_ok and any(not s for s in branch_sets):
        status = "shared" if shared else "pending_confirmation"
    return DfaCategoryResult(
        category=category,
        status=status,
        reason="shared_dependency" if shared else ("" if status == "independent" else "no_data"),
        detail=(
            f"All branches depend on {', '.join(shared)}"
            if shared
            else ("No shared modeled dependency" if status == "independent" else "")
        ),
        shared_refs=shared,
        branch_refs=[sorted(s) for s in branch_sets],
    )


def _not_modeled(category: str, detail: str) -> DfaCategoryResult:
    return DfaCategoryResult(
        category=category, status="pending_confirmation", reason="not_modeled", detail=detail
    )


def _na(category: str) -> DfaCategoryResult:
    return DfaCategoryResult(category=category, status="not_applicable")


def _power_result(graph: ArchitectureGraph, ecu_sets: list[set[str]]) -> DfaCategoryResult:
    branch_sets: list[set[str]] = []
    paths: list[str] = []
    for ecus in ecu_sets:
        deps: set[str] = set()
        for eid in sorted(ecus):
            ecu_deps = ecu_power_deps(graph, eid)
            deps |= ecu_deps
            if ecu_deps:
                paths.append(f"{eid} <- {' <- '.join(sorted(ecu_deps))}")
        branch_sets.append(deps)
    res = _set_result("power", branch_sets)
    if res.status == "independent" and any(
        e in graph.ecus and graph.ecus[e].power_in is None for s in ecu_sets for e in s
    ):
        res.status = "pending_confirmation"
        res.reason = "no_data"
        res.detail = "At least one branch ECU has no modeled power input"
    res.paths = sorted(set(paths))
    return res


def _return_path_result(graph: ArchitectureGraph, ecu_sets: list[set[str]]) -> DfaCategoryResult:
    branch_sets: list[set[str]] = []
    for ecus in ecu_sets:
        refs: set[str] = set()
        for eid in sorted(ecus):
            rp = _ecu_return_paths(graph, eid)
            if rp is None:
                return _not_modeled(
                    "return_path",
                    f"Return path of '{eid}' is not modeled (return_path_ref); confirm ground "
                    "return independence manually",
                )
            refs |= rp
        branch_sets.append(refs)
    return _set_result("return_path", branch_sets)


def _clock() -> DfaCategoryResult:
    return _not_modeled(
        "clock", "Clock/time-base sources are not modeled; confirm clock independence manually"
    )


def _harness() -> DfaCategoryResult:
    return _not_modeled(
        "harness", "Harness routing per branch is not modeled; confirm segregation manually"
    )


def _sensor_result(idx: DependencyIndex, senders: list[set[str]]) -> DfaCategoryResult:
    branch_sets: list[set[str]] = []
    unmodeled: list[str] = []
    paths: list[str] = []
    for comps in senders:
        roots: set[str] = set()
        for cid in sorted(comps):
            r, complete = idx.upstream_roots(cid)
            roots |= set(r)
            if not complete:
                unmodeled.append(cid)
                comp = idx.graph.components.get(cid)
                if comp is not None and not comp.inputs:
                    paths.append(f"{cid}: no modeled inputs")
                else:
                    paths.append(f"{cid}: upstream partially unmodeled")
            if r:
                paths.append(f"{cid} <= {', '.join(sorted(r))}")
        branch_sets.append(roots)
    shared = _shared(branch_sets)
    if shared:
        res = _set_result("sensor", branch_sets)
    elif unmodeled:
        res = DfaCategoryResult(
            category="sensor",
            status="pending_confirmation",
            reason="upstream_unmodeled",
            detail=(
                "Upstream sensing/decision of "
                f"{', '.join(sorted(set(unmodeled)))} is not modeled; independence of the "
                "decision source cannot be shown"
            ),
            branch_refs=[sorted(s) for s in branch_sets],
        )
    else:
        res = _set_result("sensor", branch_sets)
    res.paths = sorted(set(paths))
    return res


def _software_result(
    idx: DependencyIndex, comp_sets: list[set[str]], sender_sets: list[set[str]]
) -> tuple[DfaCategoryResult, list[DfaDecisionSource]]:
    shared_comps = _shared(comp_sets)
    fn_sets = [
        {fn for cid in senders for fn in idx.functions_of.get(cid, set())}
        for senders in sender_sets
    ]
    shared_fns = _shared(fn_sets) if all(fn_sets) else []
    decisions: list[DfaDecisionSource] = []
    for fn_id in shared_fns:
        comps = sorted(
            {cid for senders in sender_sets for cid in senders}
            & {c for c, fns in idx.functions_of.items() if fn_id in fns}
        )
        ecus = sorted({e for c in comps for e in idx.ecus_of(c)})
        decisions.append(
            DfaDecisionSource(
                function_id=fn_id,
                components=comps,
                ecus=ecus,
                status="shared" if len(comps) <= 1 else "pending_confirmation",
                reason=(
                    "Branch senders realize the same decision function without modeled "
                    "redundant upstream sensing/decision"
                ),
            )
        )
    if shared_comps:
        res = _set_result("software", comp_sets)
    elif shared_fns:
        res = DfaCategoryResult(
            category="software",
            status="pending_confirmation",
            reason="shared_decision_source",
            detail=(
                f"Senders of all branches realize {', '.join(shared_fns)}; a common decision "
                "source must be confirmed by DFA review"
            ),
            shared_refs=shared_fns,
            branch_refs=[sorted(s) for s in fn_sets],
        )
    else:
        res = _set_result("software", comp_sets)
    return res, decisions


def _finish_group(group: DfaGroup) -> DfaGroup:
    order = {c: i for i, c in enumerate(DFA_CATEGORIES)}
    group.categories.sort(key=lambda c: order.get(c.category, 99))
    group.shared_categories = [c.category for c in group.categories if c.status == "shared"]
    group.pending_categories = [
        c.category for c in group.categories if c.status == "pending_confirmation"
    ]
    if group.shared_categories:
        group.overall_status = "shared"
    elif group.pending_categories:
        group.overall_status = "pending_confirmation"
    else:
        group.overall_status = "independent"
    return group


def _attach_reviews(
    graph: ArchitectureGraph, group: DfaGroup, member_refs: set[str], today: date
) -> None:
    evidences = graph.verification_evidences

    def _valid(refs: Iterable[str]) -> bool:
        return any(evidence_problem(evidences.get(r), today) is None for r in refs)

    for cat in group.categories:
        refs: list[DfaReviewRef] = []
        for rev in graph.sorted_values(graph.dfa_reviews):
            if rev.category != cat.category:
                continue
            if rev.subject_ref not in {group.id, group.subject_ref}:
                continue
            refs.append(
                DfaReviewRef(
                    id=rev.id,
                    source="dfa_review",
                    independence_status=rev.independence_status,
                    evidence_refs=list(rev.isolation_evidence_refs),
                    valid_evidence=_valid(rev.isolation_evidence_refs),
                )
            )
        for ccg in graph.sorted_values(graph.common_cause_groups):
            if ccg.category != cat.category or ccg.id == group.id:
                continue
            if not (set(ccg.member_refs) & member_refs):
                continue
            refs.append(
                DfaReviewRef(
                    id=ccg.id,
                    source="common_cause_group",
                    independence_status=ccg.independence_status,
                    evidence_refs=list(ccg.isolation_evidence_refs),
                    valid_evidence=_valid(ccg.isolation_evidence_refs),
                )
            )
        cat.reviews = refs
        if cat.status == "not_applicable":
            continue
        rejected = [r for r in refs if r.independence_status == "rejected"]
        confirmed = [r for r in refs if r.independence_status == "confirmed" and r.valid_evidence]
        if rejected:
            if cat.status != "shared":
                cat.status = "shared"
                cat.reason = "rejected_by_review"
                cat.detail = f"Independence rejected by {', '.join(r.id for r in rejected)}"
        elif confirmed:
            if cat.status == "shared":
                cat.review_conflict = True
            else:
                cat.status = "independent"
                cat.confirmation = "review"
                cat.reason = "confirmed_by_review"
                cat.detail = f"Independence confirmed by {', '.join(r.id for r in confirmed)}"


# --------------------------------------------------------------------------------------
# Group builders
# --------------------------------------------------------------------------------------


def _spf_lookup(
    safety_report: SafetyAnalysisReport | None,
) -> tuple[dict[str, list[DfaSinglePoint]], dict[str, tuple[str, str]]]:
    if safety_report is None:
        return {}, {}
    meta = {r.failure_mode_id: (r.element_id, r.element_type) for r in safety_report.fmea}
    by_chain: dict[str, list[DfaSinglePoint]] = {}
    for ft in safety_report.fault_trees:
        by_chain[ft.chain_id] = [
            DfaSinglePoint(
                failure_mode_id=fm,
                element_id=meta.get(fm, (fm, "Unknown"))[0],
                element_type=meta.get(fm, (fm, "Unknown"))[1],
            )
            for fm in ft.single_point_faults
        ]
    return by_chain, meta


def _chain_groups(
    idx: DependencyIndex, spfs: dict[str, list[DfaSinglePoint]]
) -> list[tuple[DfaGroup, set[str]]]:
    g = idx.graph
    out: list[tuple[DfaGroup, set[str]]] = []
    for chain in g.sorted_values(g.chains):
        groups: dict[str, list[int]] = {}
        for i, st in enumerate(chain.steps):
            if st.redundancy_group:
                groups.setdefault(st.redundancy_group, []).append(i)
        for name, indices in sorted(groups.items()):
            if len(indices) < 2:
                continue
            step_comps: list[tuple[str, str]] = []
            for i in indices:
                src, _, _ = parse_port_ref(chain.steps[i].from_port)
                dst, _, _ = parse_port_ref(chain.steps[i].to_port)
                step_comps.append((src, dst))
            common = set.intersection(*[{s, d} for s, d in step_comps])
            common_ecus = {e for c in common for e in idx.ecus_of(c)}
            branches: list[DfaBranch] = []
            comp_sets: list[set[str]] = []
            sender_sets: list[set[str]] = []
            ecu_sets: list[set[str]] = []
            bus_sets: list[set[str]] = []
            gateways_all: set[str] = set()
            for (src, dst), i in zip(step_comps, indices, strict=True):
                step = chain.steps[i]
                comps = {src, dst} - common
                buses, gws, trefs = idx.step_transport(chain, i)
                ecus = ({e for c in comps for e in idx.ecus_of(c)} | gws) - common_ecus
                gateways_all |= gws
                src_ecus = ",".join(sorted(idx.ecus_of(src))) or "?"
                dst_ecus = ",".join(sorted(idx.ecus_of(dst))) or "?"
                via = ",".join(sorted(buses | gws)) or "local"
                branches.append(
                    DfaBranch(
                        label=f"step {i + 1}: {step.interface}",
                        refs=sorted({step.interface, *trefs}),
                        components=sorted({src, dst}),
                        ecus=sorted(idx.ecus_of(src) | idx.ecus_of(dst) | gws),
                        path=(
                            f"{src}@{src_ecus} -[{step.interface} via {via}]-> {dst}@{dst_ecus}"
                        ),
                    )
                )
                # A sender shared by every branch is itself a common software dependency.
                comp_sets.append(comps | ({src} & common))
                sender_sets.append({src})
                ecu_sets.append(ecus)
                bus_sets.append(buses)
            members = {c for s in comp_sets for c in s} | {e for s in ecu_sets for e in s}
            grp = DfaGroup(
                id=f"{chain.id}#{name}",
                kind="chain_redundancy",
                subject_ref=chain.id,
                label=f"{chain.name} / {name}",
                asil=chain.asil.value,
                safety_goal_ref=chain.safety_goal_ref,
                branches=branches,
                common_endpoints=sorted(common | common_ecus),
                single_points=list(spfs.get(chain.id, [])),
            )
            software, decisions = _software_result(idx, comp_sets, sender_sets)
            grp.decision_sources = decisions
            ecu_res = _set_result("ecu", ecu_sets)
            if ecu_res.shared_refs:
                ecu_res.paths = [
                    f"{e}: routing gateway" for e in ecu_res.shared_refs if e in gateways_all
                ]
            grp.categories = [
                _sensor_result(idx, sender_sets),
                software,
                ecu_res,
                _set_result("switch", [idx.switches_on(b) for b in bus_sets]),
                _set_result("bus", bus_sets),
                _clock(),
                _power_result(g, ecu_sets),
                _return_path_result(g, ecu_sets),
                _harness(),
            ]
            out.append((grp, members))
    return out


def _allocation_groups(idx: DependencyIndex) -> list[tuple[DfaGroup, set[str]]]:
    g = idx.graph
    out: list[tuple[DfaGroup, set[str]]] = []
    for comp in g.sorted_values(g.components):
        by_grp: dict[str, set[str]] = {}
        for a in g.allocations_by_component.get(comp.id, []):
            if a.redundancy_group:
                by_grp.setdefault(a.redundancy_group, set()).add(a.ecu_ref)
        for name, ecus in sorted(by_grp.items()):
            if len(ecus) < 2:
                continue
            ecu_sets = [{e} for e in sorted(ecus)]
            grp = DfaGroup(
                id=f"{comp.id}#{name}",
                kind="allocation_redundancy",
                subject_ref=comp.id,
                label=f"{comp.name} / {name}",
                asil=comp.asil.value,
                branches=[
                    DfaBranch(label=e, refs=[e], components=[comp.id], ecus=[e])
                    for e in sorted(ecus)
                ],
            )
            grp.categories = [
                _na("sensor"),
                DfaCategoryResult(
                    category="software",
                    status="pending_confirmation",
                    reason="identical_software",
                    detail=(
                        f"All branches execute the same component '{comp.id}'; systematic "
                        "common cause (software diversity) must be confirmed by review"
                    ),
                    shared_refs=[comp.id],
                ),
                _set_result("ecu", ecu_sets),
                _na("switch"),
                _na("bus"),
                _clock(),
                _power_result(g, ecu_sets),
                _return_path_result(g, ecu_sets),
                _harness(),
            ]
            out.append((grp, {comp.id, *ecus}))
    return out


def _power_feed_groups(idx: DependencyIndex) -> list[tuple[DfaGroup, set[str]]]:
    g = idx.graph
    out: list[tuple[DfaGroup, set[str]]] = []
    for ecu in g.sorted_values(g.ecus):
        if ecu.power_in is None or ecu.power_in_redundant is None:
            continue
        feeds = [ecu.power_in, ecu.power_in_redundant]
        closures = [power_feed_closure(g, f.source_ref) - {ecu.id} for f in feeds]
        power = _set_result("power", closures)
        power.paths = [
            f"{label}: {f.source_ref} <- {' <- '.join(sorted(c - {f.source_ref}))}"
            for label, f, c in zip(("primary", "redundant"), feeds, closures, strict=True)
        ]
        rp_sets: list[set[str]] = []
        rp_missing = False
        for f in feeds:
            rp = _feed_return_paths(g, f.source_ref, f.return_path_ref)
            if not rp:
                rp_missing = True
            rp_sets.append(rp)
        return_path = (
            _not_modeled(
                "return_path",
                f"Return paths of '{ecu.id}' feeds are not modeled; confirm ground return "
                "independence manually",
            )
            if rp_missing
            else _set_result("return_path", rp_sets)
        )
        grp = DfaGroup(
            id=f"{ecu.id}#power",
            kind="power_feed",
            subject_ref=ecu.id,
            label=f"{ecu.name} power feeds",
            asil=ecu.asil_capability.value,
            branches=[
                DfaBranch(label=label, refs=[f.source_ref], ecus=[ecu.id])
                for label, f in zip(("primary", "redundant"), feeds, strict=True)
            ],
        )
        grp.categories = [
            _na("sensor"),
            _na("software"),
            _na("ecu"),
            _na("switch"),
            _na("bus"),
            _na("clock"),
            power,
            return_path,
            _harness(),
        ]
        out.append((grp, {ecu.id, *(f.source_ref for f in feeds)}))
    return out


def _element_sets(idx: DependencyIndex, ref: str) -> tuple[set[str], set[str], bool]:
    """``(components, ecus, supported)`` for a decomposition/CCF member reference."""
    g = idx.graph
    if ref in g.components:
        return {ref}, idx.ecus_of(ref), True
    if ref in g.ecus:
        return set(), {ref}, True
    if ref in g.functions:
        comps = set(g.functions[ref].component_refs)
        return comps, {e for c in comps for e in idx.ecus_of(c)}, True
    return set(), set(), False


def _element_categories(
    idx: DependencyIndex, refs: list[str], only: str | None = None
) -> list[DfaCategoryResult]:
    g = idx.graph
    comp_sets: list[set[str]] = []
    ecu_sets: list[set[str]] = []
    unsupported: list[str] = []
    for ref in refs:
        comps, ecus, ok = _element_sets(idx, ref)
        if not ok:
            unsupported.append(ref)
        comp_sets.append(comps)
        ecu_sets.append(ecus)
    if unsupported:
        detail = (
            f"Element type of {', '.join(unsupported)} is not analyzable (use components, "
            "functions or ECUs); confirm independence by review"
        )
        cats = [
            DfaCategoryResult(
                category=c, status="pending_confirmation", reason="unsupported_element",
                detail=detail,
            )
            for c in DFA_CATEGORIES
        ]
    elif len(refs) < 2:
        cats = [
            DfaCategoryResult(
                category=c, status="pending_confirmation", reason="single_member",
                detail="Fewer than two members; nothing to compare",
            )
            for c in DFA_CATEGORIES
        ]
    else:
        software, _ = _software_result(idx, comp_sets, comp_sets)
        bus_sets = [
            {b.id for b in g.sorted_values(g.buses) if set(b.nodes) & ecus} for ecus in ecu_sets
        ]
        cats = [
            _sensor_result(idx, comp_sets) if all(comp_sets) else _na("sensor"),
            software if all(comp_sets) else _na("software"),
            _set_result("ecu", ecu_sets),
            _set_result("switch", [idx.switches_on(b) for b in bus_sets]),
            _set_result("bus", bus_sets),
            _clock(),
            _power_result(g, ecu_sets),
            _return_path_result(g, ecu_sets),
            _harness(),
        ]
    if only is not None:
        cats = [c if c.category == only else _na(c.category) for c in cats]
    return cats


def _decomposition_groups(idx: DependencyIndex) -> list[tuple[DfaGroup, set[str]]]:
    g = idx.graph
    out: list[tuple[DfaGroup, set[str]]] = []
    for dec in g.sorted_values(g.asil_decompositions):
        refs = list(dict.fromkeys(dec.element_refs))
        grp = DfaGroup(
            id=dec.id,
            kind="asil_decomposition",
            subject_ref=dec.id,
            label=f"{dec.decomposition_scheme} of {dec.parent_ref}",
            asil=dec.original_asil.value,
            branches=[
                DfaBranch(
                    label=r,
                    refs=[r],
                    components=sorted(_element_sets(idx, r)[0]),
                    ecus=sorted(_element_sets(idx, r)[1]),
                )
                for r in refs
            ],
        )
        grp.categories = _element_categories(idx, refs)
        out.append((grp, set(refs)))
    return out


def _ccg_groups(idx: DependencyIndex) -> list[tuple[DfaGroup, set[str]]]:
    g = idx.graph
    out: list[tuple[DfaGroup, set[str]]] = []
    for ccg in g.sorted_values(g.common_cause_groups):
        refs = list(dict.fromkeys(ccg.member_refs))
        grp = DfaGroup(
            id=ccg.id,
            kind="common_cause_group",
            subject_ref=ccg.id,
            label=f"{ccg.name} ({ccg.category})",
            branches=[DfaBranch(label=r, refs=[r]) for r in refs],
        )
        grp.categories = _element_categories(idx, refs, only=ccg.category)
        cat = grp.category(ccg.category)
        cat.reviews = [
            DfaReviewRef(
                id=ccg.id,
                source="common_cause_group",
                independence_status=ccg.independence_status,
                evidence_refs=list(ccg.isolation_evidence_refs),
            )
        ]
        out.append((grp, set(refs)))
    return out


def _decomposition_verdict(
    graph: ArchitectureGraph, group: DfaGroup, today: date
) -> Literal["not_confirmed", "confirmed_by_review"]:
    dec = graph.asil_decompositions.get(group.subject_ref)
    if dec is None or dec.independence_status != "confirmed":
        return "not_confirmed"
    ev_ok = dec.independence_evidence_ref is not None and (
        evidence_problem(graph.verification_evidences.get(dec.independence_evidence_ref), today)
        is None
    )
    if not ev_ok or group.shared_categories or group.pending_categories:
        return "not_confirmed"
    return "confirmed_by_review"


def _chain_inventory(
    idx: DependencyIndex, spfs: dict[str, list[DfaSinglePoint]], groups: list[DfaGroup]
) -> list[DfaChain]:
    g = idx.graph
    out: list[DfaChain] = []
    for chain in g.sorted_values(g.chains):
        if chain.asil == ASIL.QM and chain.safety_goal_ref is None:
            continue
        comps: set[str] = set()
        ecus: set[str] = set()
        buses: set[str] = set()
        for i, st in enumerate(chain.steps):
            for port in (st.from_port, st.to_port):
                cid, _, _ = parse_port_ref(port)
                comps.add(cid)
                ecus |= idx.ecus_of(cid)
            b, gws, _ = idx.step_transport(chain, i)
            buses |= b
            ecus |= gws
        sensors: set[str] = set()
        for cid in sorted(comps):
            sensors |= set(idx.upstream_roots(cid)[0])
        power: set[str] = set()
        for e in sorted(ecus):
            power |= ecu_power_deps(g, e)
        functions = {fn for c in comps for fn in idx.functions_of.get(c, set())}
        out.append(
            DfaChain(
                chain_id=chain.id,
                chain_name=chain.name,
                asil=chain.asil.value,
                safety_goal_ref=chain.safety_goal_ref,
                redundancy_groups=sorted(gr.id for gr in groups if gr.subject_ref == chain.id),
                single_points=list(spfs.get(chain.id, [])),
                dependencies={
                    "sensor": sorted(sensors - comps),
                    "software": sorted(comps | functions),
                    "ecu": sorted(ecus),
                    "switch": sorted(idx.switches_on(buses)),
                    "bus": sorted(buses),
                    "power": sorted(power),
                },
                pending_categories=["clock", "return_path", "harness"],
            )
        )
    return out


def analyze_dfa(
    graph: ArchitectureGraph,
    safety_report: SafetyAnalysisReport | None = None,
    *,
    today: date | str | None = None,
) -> DfaReport:
    """Run the 9-category DFA over redundant groups and safety-relevant chains.

    ``safety_report`` (from :func:`arction.analysis.safety.analyze_safety`) supplies the
    preserved single points; without it ``single_points`` stay empty and
    ``single_points_evaluated`` is ``False``.
    """
    ref_date = resolve_today(today)
    idx = DependencyIndex(graph)
    spfs, _meta = _spf_lookup(safety_report)
    built: list[tuple[DfaGroup, set[str]]] = [
        *_chain_groups(idx, spfs),
        *_allocation_groups(idx),
        *_power_feed_groups(idx),
        *_decomposition_groups(idx),
        *_ccg_groups(idx),
    ]
    groups: list[DfaGroup] = []
    for grp, members in built:
        if grp.kind != "common_cause_group":
            _attach_reviews(graph, grp, members, ref_date)
        _finish_group(grp)
        if grp.kind == "asil_decomposition":
            grp.decomposition_independence = _decomposition_verdict(graph, grp, ref_date)
        groups.append(grp)
    counts: dict[str, int] = {}
    for grp in groups:
        counts[grp.overall_status] = counts.get(grp.overall_status, 0) + 1
    return DfaReport(
        groups=groups,
        chains=_chain_inventory(idx, spfs, groups),
        single_points_evaluated=safety_report is not None,
        status_counts=dict(sorted(counts.items())),
    )
