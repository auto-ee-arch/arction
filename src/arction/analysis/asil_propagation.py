"""ASIL impact analysis and capability gaps (SAF02, ADR 0040).

The analysis is strictly read-only. It walks from a safety goal, requirement or functional
chain to every downstream element that realizes it (chains, components, interfaces, frames,
communication bindings and buses, gateway routings, software allocations/partitions, ECUs,
FSR/TSR) and proposes *individually acceptable* ASIL changes:

* only elements reached from the target are considered (unrelated QM objects never appear);
* ASIL values are only ever raised, never lowered implicitly;
* ``manual_lock`` assignments are reported but never changed;
* decomposed elements (``AsilAssignment.decomposition_ref`` or ``AsilDecomposition``
  ``element_refs``) are not raised to the full ASIL; their decomposition is reported with
  its independence-evidence status instead (never auto-certified);
* hardware capability (ECU ``asil_capability``, assignment target/verified capability) is
  reported as a gap and never modified.

The same module computes the ``DRC-SAF-006`` issues for assignments and decompositions.
"""

from __future__ import annotations

import re
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import datetime
from typing import TYPE_CHECKING, Any, Literal

from arction.analysis.hara import evidence_validity, utc_now
from arction.schema.common import ASIL, parse_port_ref
from arction.schema.safety import AsilAssignment, AsilDecomposition

if TYPE_CHECKING:
    from arction.core.graph import ArchitectureGraph

# --------------------------------------------------------------------------------------
# ISO 26262-9:2018 ASIL decomposition schemes
# --------------------------------------------------------------------------------------

_SCHEME_PART = re.compile(r"^\s*(?:ASIL[_ ]?)?(QM|[ABCD])\s*\(\s*(?:ASIL[_ ]?)?([ABCD])\s*\)\s*$")
_LETTER = {
    "QM": ASIL.QM,
    "A": ASIL.ASIL_A,
    "B": ASIL.ASIL_B,
    "C": ASIL.ASIL_C,
    "D": ASIL.ASIL_D,
}
# Allowed decompositions (ISO 26262-9:2018 clause 5, Figure 2), as sorted pairs.
ALLOWED_DECOMPOSITIONS: dict[ASIL, frozenset[tuple[ASIL, ASIL]]] = {
    ASIL.ASIL_D: frozenset(
        {(ASIL.ASIL_A, ASIL.ASIL_C), (ASIL.ASIL_B, ASIL.ASIL_B), (ASIL.QM, ASIL.ASIL_D)}
    ),
    ASIL.ASIL_C: frozenset({(ASIL.ASIL_A, ASIL.ASIL_B), (ASIL.QM, ASIL.ASIL_C)}),
    ASIL.ASIL_B: frozenset({(ASIL.ASIL_A, ASIL.ASIL_A), (ASIL.QM, ASIL.ASIL_B)}),
    ASIL.ASIL_A: frozenset({(ASIL.QM, ASIL.ASIL_A)}),
}


@dataclass(frozen=True)
class ParsedScheme:
    parts: tuple[ASIL, ...]
    parent: ASIL | None
    error: str | None


def parse_decomposition_scheme(scheme: str) -> ParsedScheme:
    """Parse ``ASIL_B(D) + ASIL_B(D)``; returns parts, the parent ASIL or an error."""
    chunks = [c for c in scheme.split("+")]
    parts: list[ASIL] = []
    parents: set[ASIL] = set()
    for chunk in chunks:
        match = _SCHEME_PART.match(chunk.upper())
        if match is None:
            return ParsedScheme((), None, f"Cannot parse decomposition part '{chunk.strip()}'")
        parts.append(_LETTER[match.group(1)])
        parents.add(_LETTER[match.group(2)])
    if len(parts) != 2:
        return ParsedScheme(tuple(parts), None, "A decomposition scheme needs exactly two parts")
    if len(parents) != 1:
        return ParsedScheme(tuple(parts), None, "Both parts must name the same parent ASIL")
    return ParsedScheme(tuple(parts), next(iter(parents)), None)


def check_decomposition_scheme(dec: AsilDecomposition) -> str | None:
    """Return an error message if the scheme is not an ISO 26262-9 decomposition."""
    parsed = parse_decomposition_scheme(dec.decomposition_scheme)
    if parsed.error is not None:
        return parsed.error
    assert parsed.parent is not None
    if parsed.parent != dec.original_asil:
        return (
            f"Scheme parent ASIL {parsed.parent.value} does not match original_asil "
            f"{dec.original_asil.value}"
        )
    pair = tuple(sorted(parsed.parts, key=lambda a: a.rank))
    allowed = ALLOWED_DECOMPOSITIONS.get(dec.original_asil, frozenset())
    if pair not in allowed:
        return (
            f"'{dec.decomposition_scheme}' is not an ISO 26262-9 decomposition of "
            f"{dec.original_asil.value}"
        )
    return None


# --------------------------------------------------------------------------------------
# Assignment / decomposition issues (DRC-SAF-006)
# --------------------------------------------------------------------------------------

IssueSeverity = Literal["ERROR", "WARNING", "INFO"]


@dataclass(frozen=True)
class AsilIssue:
    entity_id: str
    severity: IssueSeverity
    code: str
    message: str
    field: str | None = None
    required: str | None = None
    available: str | None = None
    hint: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "entity_id": self.entity_id,
            "severity": self.severity,
            "code": self.code,
            "message": self.message,
            "field": self.field,
            "required": self.required,
            "available": self.available,
            "hint": self.hint,
        }


def _demand(asg: AsilAssignment) -> tuple[ASIL | None, str]:
    """Highest demanded level (responsibility or requirement) of an assignment."""
    levels = [
        (asg.allocated_responsibility, "allocated_responsibility"),
        (asg.required_asil, "required_asil"),
    ]
    present = [(lvl, name) for lvl, name in levels if lvl is not None]
    if not present:
        return None, ""
    return max(present, key=lambda item: item[0].rank)


def _ecu_capabilities(graph: ArchitectureGraph, entity_ref: str) -> list[tuple[str, ASIL]]:
    if entity_ref in graph.ecus:
        return [(entity_ref, graph.ecus[entity_ref].asil_capability)]
    caps: list[tuple[str, ASIL]] = []
    for alloc in graph.allocations_by_component.get(entity_ref, []):
        ecu = graph.ecus.get(alloc.ecu_ref)
        if ecu is not None:
            caps.append((ecu.id, ecu.asil_capability))
    return sorted(set(caps))


def assignment_issues(graph: ArchitectureGraph, now: datetime | None = None) -> list[AsilIssue]:
    """Capability gaps of explicit ASIL assignments plus decomposition evidence problems.

    Severities (documented in ADR 0040 / spec 15 §2.2):

    * ERROR - demanded ASIL above ``target_capability``, above an explicitly recorded
      ``verified_capability`` or above the hosting ECU ``asil_capability``; decomposition
      without confirmed independence, confirmed without valid evidence, rejected, or not an
      ISO 26262-9 scheme. These leave the safety claim unsupported and block release.
    * WARNING - the same gaps when a ``waiver_ref`` documents an accepted deviation;
      decompositions with fewer than two elements or unparseable schemes.
    * ``verified_capability`` left empty means "not yet verified" and is not a finding.
    """
    moment = now or utc_now()
    issues: list[AsilIssue] = []
    for asg in graph.sorted_values(graph.asil_assignments):
        demand, demand_field = _demand(asg)
        if demand is None:
            continue
        severity: IssueSeverity = "WARNING" if asg.waiver_ref else "ERROR"
        waived = f" (waived by {asg.waiver_ref})" if asg.waiver_ref else ""
        if asg.target_capability is not None and demand > asg.target_capability:
            issues.append(
                AsilIssue(
                    asg.id,
                    severity,
                    "target_capability",
                    f"'{asg.entity_ref}' {demand_field} {demand.value} exceeds "
                    f"target_capability {asg.target_capability.value}{waived}",
                    field="target_capability",
                    required=demand.value,
                    available=asg.target_capability.value,
                    hint="Raise the element's target capability, re-allocate the "
                    "responsibility or document an ASIL decomposition.",
                )
            )
        if asg.verified_capability is not None and demand > asg.verified_capability:
            issues.append(
                AsilIssue(
                    asg.id,
                    severity,
                    "verified_capability",
                    f"'{asg.entity_ref}' {demand_field} {demand.value} exceeds "
                    f"verified_capability {asg.verified_capability.value}{waived}",
                    field="verified_capability",
                    required=demand.value,
                    available=asg.verified_capability.value,
                    hint="Provide verification evidence for the demanded ASIL or lower "
                    "the allocated responsibility through a reviewed decomposition.",
                )
            )
        for ecu_id, capability in _ecu_capabilities(graph, asg.entity_ref):
            if demand > capability:
                issues.append(
                    AsilIssue(
                        asg.id,
                        severity,
                        "ecu_capability",
                        f"'{asg.entity_ref}' {demand_field} {demand.value} exceeds ECU "
                        f"'{ecu_id}' asil_capability {capability.value}{waived}",
                        field=demand_field,
                        required=demand.value,
                        available=capability.value,
                        hint="Allocate the element to an ECU with sufficient ASIL "
                        "capability or decompose the requirement.",
                    )
                )
    for dec in graph.sorted_values(graph.asil_decompositions):
        issues.extend(decomposition_issues(graph, dec, moment))
    return issues


def decomposition_issues(
    graph: ArchitectureGraph, dec: AsilDecomposition, now: datetime | None = None
) -> list[AsilIssue]:
    moment = now or utc_now()
    issues: list[AsilIssue] = []
    severity: IssueSeverity = "WARNING" if dec.waiver_ref else "ERROR"
    waived = f" (waived by {dec.waiver_ref})" if dec.waiver_ref else ""
    scheme_error = check_decomposition_scheme(dec)
    if scheme_error is not None:
        parse_failed = parse_decomposition_scheme(dec.decomposition_scheme).error is not None
        issues.append(
            AsilIssue(
                dec.id,
                "WARNING" if parse_failed else severity,
                "scheme",
                f"Decomposition '{dec.id}': {scheme_error}{waived}",
                field="decomposition_scheme",
                hint="Use an ISO 26262-9 scheme such as 'ASIL_B(D) + ASIL_B(D)'.",
            )
        )
    if len(set(dec.element_refs)) < 2:
        issues.append(
            AsilIssue(
                dec.id,
                "WARNING",
                "elements",
                f"Decomposition '{dec.id}' lists {len(set(dec.element_refs))} element(s); "
                "a decomposition needs at least two sufficiently independent elements",
                field="element_refs",
            )
        )
    evidence = (
        graph.verification_evidences.get(dec.independence_evidence_ref)
        if dec.independence_evidence_ref
        else None
    )
    validity = evidence_validity(evidence, moment) if dec.independence_evidence_ref else None
    if dec.independence_status == "rejected":
        issues.append(
            AsilIssue(
                dec.id,
                severity,
                "independence_rejected",
                f"Decomposition '{dec.id}' independence was rejected; "
                f"{dec.decomposition_scheme} cannot be claimed{waived}",
                field="independence_status",
                hint="Re-plan the decomposition or restore the full ASIL on each element.",
            )
        )
    elif dec.independence_status != "confirmed":
        issues.append(
            AsilIssue(
                dec.id,
                severity,
                "independence_unconfirmed",
                f"Decomposition '{dec.id}' ({dec.decomposition_scheme}) has independence "
                f"status '{dec.independence_status}'; independence is never assumed{waived}",
                field="independence_status",
                hint="Perform a dependent failure analysis and confirm independence with "
                "valid evidence (independence_evidence_ref).",
            )
        )
    elif validity is None:
        issues.append(
            AsilIssue(
                dec.id,
                severity,
                "independence_evidence_missing",
                f"Decomposition '{dec.id}' is marked independent without "
                f"independence_evidence_ref{waived}",
                field="independence_evidence_ref",
                hint="Link a valid verification evidence for the independence claim.",
            )
        )
    elif validity != "valid":
        issues.append(
            AsilIssue(
                dec.id,
                severity,
                "independence_evidence_invalid",
                f"Decomposition '{dec.id}' independence evidence "
                f"'{dec.independence_evidence_ref}' is {validity}{waived}",
                field="independence_evidence_ref",
                hint="Renew or replace the independence evidence.",
            )
        )
    return issues


def asil_overview(graph: ArchitectureGraph, now: datetime | None = None) -> dict[str, Any]:
    """Assignments, decompositions and computed gaps for the shared HARA payload."""
    moment = now or utc_now()
    issues = assignment_issues(graph, moment)
    assignments = [
        {
            "id": a.id,
            "entity_ref": a.entity_ref,
            "required_asil": a.required_asil.value if a.required_asil else None,
            "allocated_responsibility": (
                a.allocated_responsibility.value if a.allocated_responsibility else None
            ),
            "target_capability": a.target_capability.value if a.target_capability else None,
            "verified_capability": (
                a.verified_capability.value if a.verified_capability else None
            ),
            "decomposition_ref": a.decomposition_ref,
            "manual_lock": a.manual_lock,
            "waiver_ref": a.waiver_ref,
            "approval_status": a.approval_status,
        }
        for a in graph.sorted_values(graph.asil_assignments)
    ]
    decompositions = []
    for d in graph.sorted_values(graph.asil_decompositions):
        ev = (
            graph.verification_evidences.get(d.independence_evidence_ref)
            if d.independence_evidence_ref
            else None
        )
        decompositions.append(
            {
                "id": d.id,
                "parent_ref": d.parent_ref,
                "original_asil": d.original_asil.value,
                "decomposition_scheme": d.decomposition_scheme,
                "element_refs": list(d.element_refs),
                "independence_status": d.independence_status,
                "independence_evidence_ref": d.independence_evidence_ref,
                "evidence_validity": (
                    evidence_validity(ev, moment) if d.independence_evidence_ref else None
                ),
                "scheme_error": check_decomposition_scheme(d),
                "waiver_ref": d.waiver_ref,
            }
        )
    return {
        "assignments": assignments,
        "decompositions": decompositions,
        "gaps": [i.to_dict() for i in issues],
    }


# --------------------------------------------------------------------------------------
# Impact analysis
# --------------------------------------------------------------------------------------

# Graph collection -> editor row kind.
_KIND_BY_PREFIX = {
    "fc:": "functional_chains",
    "comp:": "logical_components",
    "sig:": "signals",
    "svc:": "services",
    "frm:": "frames",
    "bind:": "communication_bindings",
    "bus:": "networks",
    "alloc:": "software_allocations",
    "ecu:": "ecus",
    "route:": "signal_routings",
    "fsr:": "fsrs",
    "tsr:": "tsrs",
    "asg:": "asil_assignments",
    "sg:": "safety_goals",
    "REQ-": "requirements",
    "req:": "requirements",
}

Action = Literal["raise", "satisfied", "locked", "decomposed", "review", "lower"]


def kind_of(entity_id: str) -> str:
    for prefix, kind in _KIND_BY_PREFIX.items():
        if entity_id.startswith(prefix):
            return kind
    return "unknown"


def coerce_asil(value: object) -> ASIL:
    try:
        return ASIL(str(value))
    except ValueError as exc:
        raise ValueError(
            f"Invalid ASIL '{value}'. Use one of {', '.join(a.value for a in ASIL)}."
        ) from exc


class _Impact:
    __slots__ = (
        "action",
        "assignment",
        "chains",
        "current",
        "entity_id",
        "field",
        "notes",
        "paths",
        "reasons",
        "required",
    )

    def __init__(self, entity_id: str, field: str | None, current: ASIL | None) -> None:
        self.entity_id = entity_id
        self.field = field
        self.current = current
        self.required: ASIL | None = None
        self.reasons: list[str] = []
        self.paths: list[list[str]] = []
        self.chains: set[str] = set()
        self.action: Action = "review"
        self.assignment: AsilAssignment | None = None
        self.notes: list[str] = []


def frames_by_signal(graph: ArchitectureGraph) -> dict[str, list[str]]:
    """Signal ID -> IDs of frames mapping it (computed from frame layouts)."""
    index: dict[str, list[str]] = {}
    for frame in graph.sorted_values(graph.frames):
        for mapping in frame.signals:
            frames = index.setdefault(mapping.signal_ref, [])
            if frame.id not in frames:
                frames.append(frame.id)
    return index


def _chain_elements(
    graph: ArchitectureGraph, chain_id: str, signal_frames: dict[str, list[str]]
) -> dict[str, set[str]]:
    chain = graph.chains[chain_id]
    comps: set[str] = set()
    interfaces: set[str] = set()
    for step in chain.steps:
        for port in (step.from_port, step.to_port):
            try:
                comps.add(parse_port_ref(port)[0])
            except ValueError:
                continue
        interfaces.add(step.interface)
    frames = {f for sig in interfaces for f in signal_frames.get(sig, [])}
    bindings: set[str] = set()
    buses: set[str] = set()
    for frm in frames:
        for b in graph.frame_bindings_by_frame.get(frm, []):
            bindings.add(b.id)
            if b.frame_binding is not None:
                buses.add(b.frame_binding.bus_ref)
    for binding in graph.comm_bindings.values():
        sb = binding.service_binding
        if sb is not None and sb.service_ref in interfaces:
            bindings.add(binding.id)
            buses.add(sb.bus_ref)
    routes = {
        r.id
        for r in graph.routings.values()
        if (r.signal_ref and r.signal_ref in interfaces)
        or (r.frame_ref and r.frame_ref in frames)
        or (r.target_frame_ref and r.target_frame_ref in frames)
    }
    allocs = {a.id for c in comps for a in graph.allocations_by_component.get(c, [])}
    ecus = {graph.allocations[a].ecu_ref for a in allocs}
    ecus |= {graph.routings[r].gateway_ecu_ref for r in routes}
    return {
        "components": comps,
        "interfaces": interfaces,
        "frames": frames,
        "bindings": bindings,
        "buses": buses,
        "routings": routes,
        "allocations": allocs,
        "ecus": ecus,
    }


def _resolve_target(
    graph: ArchitectureGraph, target_id: str
) -> tuple[str, ASIL, list[str], list[str]]:
    """Return (kind, current ASIL, realizing chain ids, extra component ids)."""
    if target_id.startswith("sg:"):
        goal = graph.safety_goals.get(target_id)
        if goal is None:
            raise ValueError(f"Unknown safety goal '{target_id}'.")
        aliases = {goal.id, *goal.req_refs}
        if goal.source_req_ref:
            aliases.add(goal.source_req_ref)
        chains = sorted(c.id for c in graph.chains.values() if c.safety_goal_ref in aliases)
        return "safety_goals", goal.asil, chains, []
    if target_id.startswith(("REQ-", "req:")):
        req = graph.requirements.get(target_id)
        if req is None:
            raise ValueError(f"Unknown requirement '{target_id}'.")
        chains = sorted(
            c.id
            for c in graph.chains.values()
            if c.safety_goal_ref == target_id or target_id in c.req_refs
        )
        comps = sorted(c.id for c in graph.components.values() if target_id in c.req_refs)
        return "requirements", req.asil, chains, comps
    if target_id.startswith("fc:"):
        chain = graph.chains.get(target_id)
        if chain is None:
            raise ValueError(f"Unknown functional chain '{target_id}'.")
        return "functional_chains", chain.asil, [chain.id], []
    raise ValueError(
        "target_id must be a safety goal (sg:), requirement (REQ-/req:) or chain (fc:)."
    )


def _entity_asil(graph: ArchitectureGraph, entity_id: str) -> tuple[str | None, ASIL | None]:
    """(field, current value) of the ASIL attribute an analysis may propose to raise."""
    pools: list[dict[str, Any]] = [
        graph.chains, graph.components, graph.signals, graph.services, graph.frames,
        graph.comm_bindings, graph.buses, graph.routings, graph.fsrs, graph.tsrs,
    ]
    for pool in pools:
        if entity_id in pool:
            return "asil", pool[entity_id].asil
    if entity_id in graph.allocations:
        alloc = graph.allocations[entity_id]
        return ("partition_asil", alloc.partition_asil) if alloc.partition else (None, None)
    if entity_id in graph.ecus:
        return None, graph.ecus[entity_id].asil_capability
    return None, None


# Black-channel transport (bindings, buses) and ECUs are reviewed but never auto-raised.
_REVIEW_ONLY_KINDS = frozenset({"communication_bindings", "networks", "ecus", "signal_routings"})


def analyze_asil_propagation(
    graph: ArchitectureGraph,
    target_id: str,
    proposed_asil: object,
    *,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Read-only ASIL impact analysis; see the module docstring for the rules applied."""
    moment = now or utc_now()
    proposed = coerce_asil(proposed_asil)
    target_kind, current, chain_ids, extra_comps = _resolve_target(graph, target_id)
    direction = (
        "raise" if proposed > current else "lower" if proposed < current else "unchanged"
    )
    warnings: list[str] = []
    if direction == "lower":
        warnings.append(
            f"Proposed {proposed.value} lowers {target_id} from {current.value}. Only the "
            "target itself may be lowered by explicit acceptance; downstream ASILs are never "
            "lowered automatically."
        )
    if target_kind == "safety_goals":
        goal = graph.safety_goals[target_id]
        approved: list[ASIL] = []
        for ref in goal.hazardous_event_refs:
            event = graph.hazardous_events.get(ref)
            if (
                event is not None
                and event.approval_status == "approved"
                and event.approved_asil is not None
            ):
                approved.append(event.approved_asil)
        hara_max = max(approved, key=lambda a: a.rank) if approved else None
        if hara_max is not None and hara_max != proposed:
            warnings.append(
                f"Proposed {proposed.value} differs from the highest HARA-approved ASIL "
                f"{hara_max.value} of the linked hazardous events."
            )
        if goal.approval_status == "approved" and direction != "unchanged":
            warnings.append(
                f"{target_id} is approved; changing its ASIL invalidates the approval "
                "(audit entry recorded)."
            )
    if not chain_ids and not extra_comps:
        warnings.append(f"No functional chain realizes {target_id}; nothing downstream.")

    assignments: dict[str, AsilAssignment] = {}
    for record in graph.sorted_values(graph.asil_assignments):
        assignments.setdefault(record.entity_ref, record)
    decomposed_by: dict[str, list[AsilDecomposition]] = {}
    for dec in graph.sorted_values(graph.asil_decompositions):
        for ref in dec.element_refs:
            decomposed_by.setdefault(ref, []).append(dec)
    for record in assignments.values():
        if record.decomposition_ref and record.decomposition_ref in graph.asil_decompositions:
            dec = graph.asil_decompositions[record.decomposition_ref]
            if dec not in decomposed_by.setdefault(record.entity_ref, []):
                decomposed_by[record.entity_ref].append(dec)

    signal_frames = frames_by_signal(graph)
    all_elements = {
        cid: _chain_elements(graph, cid, signal_frames) for cid in sorted(graph.chains)
    }
    users: dict[str, set[str]] = {}
    for cid, groups in all_elements.items():
        for ids in groups.values():
            for eid in ids:
                users.setdefault(eid, set()).add(cid)

    impacts: dict[str, _Impact] = {}

    def touch(entity_id: str, path: list[str], reason: str, chain: str | None) -> _Impact:
        imp = impacts.get(entity_id)
        if imp is None:
            fld, cur = _entity_asil(graph, entity_id)
            imp = impacts[entity_id] = _Impact(entity_id, fld, cur)
        if reason not in imp.reasons:
            imp.reasons.append(reason)
        if len(imp.paths) < 10 and path not in imp.paths:
            imp.paths.append(path)
        if chain:
            imp.chains.add(chain)
        return imp

    # Level each element must reach. Decomposed components pass their decomposed level on to
    # their allocations; everything else inherits the proposed level.
    comp_level: dict[str, ASIL | None] = {}

    def level_for(entity_id: str) -> ASIL | None:
        asg = assignments.get(entity_id)
        if entity_id in decomposed_by:
            if asg is not None:
                return asg.allocated_responsibility or asg.required_asil
            return None  # decomposed without an explicit level: manual decision
        return proposed

    for cid in chain_ids:
        base = [target_id] if cid == target_id else [target_id, cid]
        groups = all_elements[cid]
        if cid != target_id:
            touch(cid, base, f"Realizes {target_id}", cid)
        for comp in sorted(groups["components"]):
            touch(comp, [*base, comp], f"Step component of {cid}", cid)
            comp_level[comp] = level_for(comp)
        for sig in sorted(groups["interfaces"]):
            touch(sig, [*base, sig], f"Interface carried by {cid}", cid)
            for frm in signal_frames.get(sig, []):
                touch(frm, [*base, sig, frm], f"Frame carrying {sig}", cid)
                for b in graph.frame_bindings_by_frame.get(frm, []):
                    touch(b.id, [*base, sig, frm, b.id], f"Transports {frm}", cid)
                    if b.frame_binding is not None:
                        bus = b.frame_binding.bus_ref
                        touch(bus, [*base, sig, frm, b.id, bus], f"Bus of {b.id}", cid)
        for bind in sorted(groups["bindings"]):
            binding = graph.comm_bindings[bind]
            if binding.service_binding is not None:
                svc = binding.service_binding.service_ref
                touch(bind, [*base, svc, bind], f"Transports {svc}", cid)
                bus = binding.service_binding.bus_ref
                touch(bus, [*base, svc, bind, bus], f"Bus of {bind}", cid)
        for route in sorted(groups["routings"]):
            r = graph.routings[route]
            via = r.signal_ref or r.frame_ref or r.target_frame_ref or route
            touch(route, [*base, via, route], f"Gateway routing of {via}", cid)
            touch(
                r.gateway_ecu_ref,
                [*base, via, route, r.gateway_ecu_ref],
                f"Gateway ECU forwarding {via}",
                cid,
            )
        for comp in sorted(groups["components"]):
            for alloc in graph.allocations_by_component.get(comp, []):
                touch(alloc.id, [*base, comp, alloc.id], f"Software allocation of {comp}", cid)
                touch(
                    alloc.ecu_ref,
                    [*base, comp, alloc.id, alloc.ecu_ref],
                    f"Hosts {comp}",
                    cid,
                )

    for comp in extra_comps:
        touch(comp, [target_id, comp], f"Allocated requirement {target_id}", None)
        comp_level[comp] = level_for(comp)
        for alloc in graph.allocations_by_component.get(comp, []):
            touch(alloc.id, [target_id, comp, alloc.id], f"Software allocation of {comp}", None)
            touch(alloc.ecu_ref, [target_id, comp, alloc.id, alloc.ecu_ref], f"Hosts {comp}", None)

    if target_kind == "safety_goals":
        for fsr in graph.sorted_values(graph.fsrs):
            if fsr.safety_goal_ref != target_id:
                continue
            touch(
                fsr.id, [target_id, fsr.id], f"Functional safety requirement of {target_id}", None
            )
            for tsr in graph.sorted_values(graph.tsrs):
                if tsr.fsr_ref == fsr.id:
                    touch(tsr.id, [target_id, fsr.id, tsr.id], f"Refines {fsr.id}", None)

    # ---- decide per element -------------------------------------------------------------
    target_chains = set(chain_ids)
    gaps: list[dict[str, Any]] = []
    decompositions_seen: dict[str, AsilDecomposition] = {}
    for eid in sorted(impacts):
        imp = impacts[eid]
        kind = kind_of(eid)
        if kind == "software_allocations":
            comp = graph.allocations[eid].component_ref
            imp.required = comp_level.get(comp, proposed)
        elif kind == "ecus":
            hosted = [
                comp_level[alloc.component_ref]
                for alloc in graph.allocations_by_ecu.get(eid, [])
                if alloc.component_ref in comp_level
            ]
            levels = [lvl for lvl in hosted if lvl is not None]
            if levels:
                imp.required = max(levels, key=lambda a: a.rank)
            elif hosted:
                imp.required = None  # only decomposed components without explicit level
            else:
                routes = [
                    graph.routings[r]
                    for r in impacts
                    if r in graph.routings and graph.routings[r].gateway_ecu_ref == eid
                ]
                if routes and all(r.e2e_mode == "pass_through" for r in routes):
                    imp.required = None
                    imp.notes.append(
                        "Gateway forwards with E2E pass-through (black channel); "
                        "no ASIL capability demand derived."
                    )
                else:
                    imp.required = proposed
        elif eid in comp_level:
            imp.required = comp_level[eid]
        else:
            imp.required = level_for(eid)
        imp.assignment = assignments.get(eid)
        decs = decomposed_by.get(eid, [])
        for dec in decs:
            decompositions_seen[dec.id] = dec

        shared = sorted(users.get(eid, set()) - target_chains)
        if shared:
            imp.notes.append(
                "Shared with other chains: " + ", ".join(shared[:10])
                + (f" (+{len(shared) - 10} more)" if len(shared) > 10 else "")
            )
        asg = imp.assignment
        if asg is not None and asg.manual_lock:
            imp.action = "locked"
            imp.notes.append(f"Manual lock on {asg.id}; never changed automatically.")
        elif decs and imp.required is None:
            imp.action = "decomposed"
            imp.notes.append(
                "Decomposed element without an explicit decomposed level; decide manually."
            )
        elif kind == "ecus":
            imp.action = (
                "satisfied"
                if imp.current is not None and imp.required is not None
                and imp.current >= imp.required
                else "review"
            )
        elif kind in _REVIEW_ONLY_KINDS:
            imp.action = "review"
            if kind in {"communication_bindings", "networks"}:
                imp.notes.append(
                    "Transport is treated as a black channel; ensure E2E protection instead "
                    "of raising its ASIL."
                )
            elif kind == "signal_routings":
                r = graph.routings[eid]
                imp.notes.append(
                    f"Gateway forwarding with e2e_mode '{r.e2e_mode}'; review the routing "
                    "against the required ASIL."
                )
        elif imp.field is None:
            imp.action = "review"
            if kind == "software_allocations":
                imp.notes.append("No partition declared; partition ASIL cannot be raised.")
        elif imp.required is None:
            imp.action = "review"
        elif imp.current is None or imp.current < imp.required:
            imp.action = "raise"
            if decs:
                imp.notes.append(
                    f"Decomposed: raised only to its decomposed level {imp.required.value}."
                )
        else:
            imp.action = "satisfied"
        if kind == "logical_components" and imp.required is not None:
            for alloc in graph.allocations_by_component.get(eid, []):
                ecu = graph.ecus.get(alloc.ecu_ref)
                if ecu is not None and ecu.asil_capability < imp.required:
                    imp.notes.append(
                        f"Hosting ECU '{ecu.id}' asil_capability {ecu.asil_capability.value} is "
                        f"below {imp.required.value}; re-allocate before accepting or DRC-SAF-001 "
                        "will report the allocation."
                    )

        # Capability gaps (reported only).
        req = imp.required
        if req is not None:
            if kind == "ecus" and imp.current is not None and imp.current < req:
                gaps.append(
                    {
                        "entity_id": eid,
                        "kind": "ecu_capability",
                        "required": req.value,
                        "available": imp.current.value,
                        "path": imp.paths[0] if imp.paths else [eid],
                        "message": f"ECU '{eid}' asil_capability {imp.current.value} is "
                        f"below required {req.value}",
                        "waiver_ref": asg.waiver_ref if asg else None,
                    }
                )
            if kind == "software_allocations":
                alloc = graph.allocations[eid]
                ecu = graph.ecus.get(alloc.ecu_ref)
                if ecu is not None and ecu.asil_capability < req:
                    gaps.append(
                        {
                            "entity_id": eid,
                            "kind": "partition",
                            "required": req.value,
                            "available": ecu.asil_capability.value,
                            "path": imp.paths[0] if imp.paths else [eid],
                            "message": f"Partition of '{eid}' cannot reach {req.value}: ECU "
                            f"'{ecu.id}' asil_capability is {ecu.asil_capability.value}",
                            "waiver_ref": asg.waiver_ref if asg else None,
                        }
                    )
                    if imp.action == "raise":
                        imp.action = "review"
                        imp.notes.append("Partition ASIL not raised beyond ECU capability.")
            if asg is not None:
                for cap_field in ("target_capability", "verified_capability"):
                    cap = getattr(asg, cap_field)
                    if cap is not None and cap < req:
                        gaps.append(
                            {
                                "entity_id": eid,
                                "kind": f"assignment_{cap_field}",
                                "required": req.value,
                                "available": cap.value,
                                "path": imp.paths[0] if imp.paths else [eid],
                                "message": f"{asg.id} {cap_field} {cap.value} is below "
                                f"required {req.value}",
                                "waiver_ref": asg.waiver_ref,
                            }
                        )

    # ---- changes ---------------------------------------------------------------------------
    changes: list[dict[str, Any]] = []
    if direction != "unchanged":
        changes.append(
            {
                "change_id": target_id,
                "entity_id": target_id,
                "kind": target_kind,
                "field": "asil",
                "from": current.value,
                "to": proposed.value,
                "reason": "Proposed target ASIL",
            }
        )
    for eid in sorted(impacts):
        imp = impacts[eid]
        if imp.action != "raise" or imp.required is None or imp.field is None:
            continue
        changes.append(
            {
                "change_id": eid,
                "entity_id": eid,
                "kind": kind_of(eid),
                "field": imp.field,
                "from": imp.current.value if imp.current is not None else None,
                "to": imp.required.value,
                "reason": imp.reasons[0],
            }
        )
        asg = imp.assignment
        if (
            asg is not None
            and not asg.manual_lock
            and asg.decomposition_ref is None
            and (asg.required_asil is None or asg.required_asil < imp.required)
        ):
            changes.append(
                {
                    "change_id": asg.id,
                    "entity_id": asg.id,
                    "kind": "asil_assignments",
                    "field": "required_asil",
                    "from": asg.required_asil.value if asg.required_asil else None,
                    "to": imp.required.value,
                    "reason": f"Explicit ASIL assignment of {eid}",
                }
            )

    decomposition_rows = []
    for dec_id in sorted(decompositions_seen):
        dec = decompositions_seen[dec_id]
        ev = (
            graph.verification_evidences.get(dec.independence_evidence_ref)
            if dec.independence_evidence_ref
            else None
        )
        validity = evidence_validity(ev, moment) if dec.independence_evidence_ref else "missing"
        covers = dec.original_asil >= proposed
        needs_evidence = dec.independence_status != "confirmed" or validity != "valid"
        messages = []
        if not covers:
            messages.append(
                f"Decomposition covers {dec.original_asil.value} but the proposed target is "
                f"{proposed.value}; re-plan the decomposition (elements are not raised "
                "automatically)."
            )
        if needs_evidence:
            messages.append(
                "Independence evidence required (status "
                f"'{dec.independence_status}', evidence {validity})."
            )
        decomposition_rows.append(
            {
                "id": dec.id,
                "parent_ref": dec.parent_ref,
                "original_asil": dec.original_asil.value,
                "decomposition_scheme": dec.decomposition_scheme,
                "element_refs": list(dec.element_refs),
                "independence_status": dec.independence_status,
                "independence_evidence_ref": dec.independence_evidence_ref,
                "evidence_validity": validity,
                "covers_proposed": covers,
                "needs_independence_evidence": needs_evidence,
                "waiver_ref": dec.waiver_ref,
                "messages": messages,
            }
        )

    impacted_rows = []
    for eid in sorted(impacts):
        imp = impacts[eid]
        asg = imp.assignment
        impacted_rows.append(
            {
                "entity_id": eid,
                "kind": kind_of(eid),
                "field": imp.field,
                "current_asil": imp.current.value if imp.current is not None else None,
                "required_asil": imp.required.value if imp.required is not None else None,
                "action": imp.action,
                "reasons": list(imp.reasons),
                "paths": imp.paths,
                "chains": sorted(imp.chains),
                "shared_with": sorted(users.get(eid, set()) - target_chains),
                "notes": imp.notes,
                "assignment_ref": asg.id if asg else None,
                "manual_lock": bool(asg and asg.manual_lock),
                "waiver_ref": asg.waiver_ref if asg else None,
                "decomposition_refs": sorted(d.id for d in decomposed_by.get(eid, [])),
            }
        )
    counts: dict[str, int] = {}
    for row in impacted_rows:
        action = str(row["action"])
        counts[action] = counts.get(action, 0) + 1
    gaps.sort(key=lambda g: (g["entity_id"], g["kind"]))
    return {
        "target": {
            "id": target_id,
            "kind": target_kind,
            "current_asil": current.value,
            "proposed_asil": proposed.value,
            "direction": direction,
        },
        "chains": chain_ids,
        "impacted": impacted_rows,
        "changes": changes,
        "capability_gaps": gaps,
        "decompositions": decomposition_rows,
        "locks": [r["entity_id"] for r in impacted_rows if r["manual_lock"]],
        "warnings": warnings,
        "summary": {
            "impacted": len(impacted_rows),
            "changes": len(changes),
            "capability_gaps": len(gaps),
            "decompositions_needing_evidence": sum(
                1 for d in decomposition_rows if d["needs_independence_evidence"]
            ),
            "by_action": dict(sorted(counts.items())),
        },
    }


def impacted_entity_ids(result: dict[str, Any]) -> Iterable[str]:
    return (row["entity_id"] for row in result["impacted"])
