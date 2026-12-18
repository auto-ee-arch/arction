"""Arction 0.7 quantitative safety DRC rules (ADR 0041): DFA, FMEDA inputs, FMEA expiry.

* ``DRC-SAF-008`` -- dependent failure / common-cause violations found by
  :func:`arction.analysis.dfa.analyze_dfa`.
* ``DRC-SAF-009`` -- FMEDA input gaps that block metric calculation.
* ``DRC-SAF-010`` -- closed/pending FMEA items whose evidence expired (effective reopen).

Boundary between DRC-SAF-008 and DRC-SAF-005
--------------------------------------------
``DRC-SAF-005`` (``drc/safety.py``) compares *direct* dependencies: for dual ECU feeds the
fuse channel, power domain and domain host ECU of each feed; for allocation redundancy groups
the ECU plus those direct power dependencies; for chain-step redundancy groups the transport
(buses, frames, routing gateways and routed buses). ``DRC-SAF-008`` never re-reports a group
and category that DRC-SAF-005 already flags. It reports only what DRC-SAF-005 cannot see:

* ``power_feed`` / ``allocation_redundancy``: common causes reached through the transitive
  upstream ``PowerDomain.source_ref`` chain (e.g. a backup domain re-pointed to the primary
  source, SAF05-AC3) when DRC-SAF-005 finds no direct shared dependency;
* ``chain_redundancy``: shared power, ECUs (other than routing gateways), return paths,
  Ethernet switches, upstream sensing roots or software components between branches; shared
  buses/frames/gateways stay with DRC-SAF-005;
* ``asil_decomposition`` / ``common_cause_group``: every shared category (not covered by
  DRC-SAF-005), plus records whose independence a reviewer ``rejected``.

``pending_confirmation`` categories are shown in the DFA view and do not raise findings.
Shared power/ECU/return-path dependencies are ERRORs; shared sensor/software/switch/bus
dependencies and review rejections are WARNINGs.
"""

from __future__ import annotations

from datetime import date
from typing import ClassVar

from arction.analysis.dfa import (
    DependencyIndex,
    DfaCategoryResult,
    DfaGroup,
    analyze_dfa,
    direct_power_feed_deps,
    ecu_power_deps,
)
from arction.analysis.fmea_closure import reopen_reasons, resolve_today
from arction.analysis.fmeda import INCONSISTENT_GAPS, entry_gaps
from arction.core.graph import ArchitectureGraph
from arction.drc.base import BaseRule, Finding, Severity

_ERROR_CATEGORIES = frozenset({"power", "ecu", "return_path"})


def _saf005_power_feed_shared(graph: ArchitectureGraph, ecu_id: str) -> set[str]:
    ecu = graph.ecus.get(ecu_id)
    if ecu is None or ecu.power_in is None or ecu.power_in_redundant is None:
        return set()
    return direct_power_feed_deps(graph, ecu.power_in.source_ref) & direct_power_feed_deps(
        graph, ecu.power_in_redundant.source_ref
    )


def _saf005_allocation_shared(graph: ArchitectureGraph, ecus: list[str]) -> set[str]:
    sets = [{e} | ecu_power_deps(graph, e, closure=False) for e in ecus]
    return set.intersection(*sets) if sets else set()


def _saf005_chain_transport(
    graph: ArchitectureGraph, idx: DependencyIndex, group: DfaGroup
) -> set[str]:
    chain = graph.chains.get(group.subject_ref)
    name = group.id.split("#", 1)[1] if "#" in group.id else ""
    if chain is None:
        return set()
    sets: list[set[str]] = []
    for i, st in enumerate(chain.steps):
        if st.redundancy_group != name:
            continue
        buses, gws, refs = idx.step_transport(chain, i)
        sets.append(buses | gws | refs)
    if not sets or not all(sets):
        return set()
    return set.intersection(*sets)


class DependentFailureRule(BaseRule):
    """DRC-SAF-008: Dependent failure / common-cause violations between redundant branches."""

    rule_id: ClassVar[str] = "DRC-SAF-008"
    description: ClassVar[str] = (
        "DFA over redundant chain paths, allocations, dual power feeds, ASIL decompositions "
        "and common-cause groups: reports shared dependencies in the 9 DFA categories that "
        "DRC-SAF-005 does not already report (transitive upstream power sources, shared ECUs, "
        "sensing roots, software, switches, return paths) and reviewer-rejected independence."
    )
    default_severity: ClassVar[Severity] = Severity.ERROR

    def check(self, graph: ArchitectureGraph) -> list[Finding]:
        findings: list[Finding] = []
        report = analyze_dfa(graph)
        idx = DependencyIndex(graph)
        for group in report.groups:
            for cat in group.categories:
                if cat.status != "shared":
                    continue
                refs = self._reportable_refs(graph, idx, group, cat)
                if refs is None:
                    continue
                findings.append(self._finding(graph, group, cat, refs))
        return findings

    def _reportable_refs(
        self,
        graph: ArchitectureGraph,
        idx: DependencyIndex,
        group: DfaGroup,
        cat: DfaCategoryResult,
    ) -> list[str] | None:
        """Shared refs DRC-SAF-008 owns for this group/category (``None`` = not reported)."""
        if cat.reason == "rejected_by_review":
            return [r.id for r in cat.reviews if r.independence_status == "rejected"]
        refs = list(cat.shared_refs)
        if group.kind == "power_feed":
            if cat.category != "power" or _saf005_power_feed_shared(graph, group.subject_ref):
                return None
        elif group.kind == "allocation_redundancy":
            ecus = [b.label for b in group.branches]
            if cat.category in {"power", "ecu"} and _saf005_allocation_shared(graph, ecus):
                return None
        elif group.kind == "chain_redundancy":
            if cat.category == "bus":
                return None
            if cat.category == "ecu":
                transport = _saf005_chain_transport(graph, idx, group)
                refs = [r for r in refs if r not in transport]
        return refs or None

    def _finding(
        self, graph: ArchitectureGraph, group: DfaGroup, cat: DfaCategoryResult, refs: list[str]
    ) -> Finding:
        rejected = cat.reason == "rejected_by_review"
        severity = (
            Severity.ERROR
            if cat.category in _ERROR_CATEGORIES and not rejected
            else Severity.WARNING
        )
        if rejected:
            message = (
                f"{group.kind} '{group.id}' {cat.category} independence was rejected by "
                f"review: {', '.join(refs)}"
            )
            hint = "Remove the common cause or record a decomposition/redundancy redesign."
        else:
            conflict = " despite a confirming DFA review" if cat.review_conflict else ""
            message = (
                f"{group.kind} '{group.id}' branches share {cat.category} dependency"
                f"{conflict}: {', '.join(refs)}"
            )
            hint = {
                "power": (
                    "Feed redundant branches from independent power sources; check "
                    "PowerDomain.source_ref of backup domains."
                ),
                "ecu": "Host redundant branches on distinct ECUs.",
                "return_path": "Use separate ground return paths for redundant branches.",
                "sensor": "Model independent sensing roots or document the DFA rationale.",
                "software": "Use diverse software or record a DFA review with evidence.",
                "switch": "Route redundant branches over distinct Ethernet switches.",
            }.get(cat.category, "Record a DFA review with isolation evidence.")
        return Finding(
            rule_id=self.rule_id,
            severity=severity,
            entity_id=group.subject_ref,
            location=graph.location_of(group.subject_ref),
            message=message,
            hint=hint,
            field=cat.category,
            dependency_chain=[
                {"group": group.id, "category": cat.category, "ref": r} for r in refs
            ],
        )


class FmedaInputGapRule(BaseRule):
    """DRC-SAF-009: FMEDA entries with missing/unknown inputs or inconsistent distributions."""

    rule_id: ClassVar[str] = "DRC-SAF-009"
    description: ClassVar[str] = (
        "FMEDA metric calculation is blocked when total_fit, dc_pct, latent_dc_pct, "
        "diagnostic_interval_ms or ftti_ms (as required by the classification) are missing, "
        "provenance is unknown, or failure-mode distributions do not sum to 100 %."
    )
    default_severity: ClassVar[Severity] = Severity.WARNING

    def check(self, graph: ArchitectureGraph) -> list[Finding]:
        findings: list[Finding] = []
        for entry in graph.sorted_values(graph.fmeda_entries):
            gaps = entry_gaps(entry)
            if not gaps:
                continue
            loc = graph.location_of(entry.id)
            incomplete = [g for g in gaps if g.code not in INCONSISTENT_GAPS]
            for gap in gaps:
                if gap.code in INCONSISTENT_GAPS:
                    findings.append(
                        Finding(
                            rule_id=self.rule_id,
                            severity=Severity.ERROR,
                            entity_id=entry.id,
                            location=loc,
                            field=gap.field,
                            message=f"FMEDA calculation blocked: {gap.message}",
                            hint=(
                                "Make failure-mode distributions sum to 100 % and keep "
                                "diagnostic intervals within the FTTI."
                            ),
                        )
                    )
            if incomplete:
                findings.append(
                    Finding(
                        rule_id=self.rule_id,
                        severity=Severity.WARNING,
                        entity_id=entry.id,
                        location=loc,
                        field=incomplete[0].field,
                        actual_value=len(incomplete),
                        message=(
                            f"FMEDA calculation blocked for '{entry.id}' by "
                            f"{len(incomplete)} input gap(s): "
                            + "; ".join(g.message for g in incomplete[:5])
                            + ("; ..." if len(incomplete) > 5 else "")
                        ),
                        hint=(
                            "Enter explicit FIT, distribution, DC and timing values with their "
                            "provenance. Unknown values are never treated as 0."
                        ),
                    )
                )
        return findings


class FmeaEvidenceExpiryRule(BaseRule):
    """DRC-SAF-010: Closed/pending FMEA items whose evidence expired or was revoked."""

    rule_id: ClassVar[str] = "DRC-SAF-010"
    description: ClassVar[str] = (
        "A closed or pending-verification FMEA item is effectively reopened when an action's "
        "evidence_expires_at lies in the past or a referenced VerificationEvidence is expired "
        "or revoked."
    )
    default_severity: ClassVar[Severity] = Severity.ERROR

    def __init__(self, today: date | None = None) -> None:
        self._today = today

    def check(self, graph: ArchitectureGraph) -> list[Finding]:
        ref = resolve_today(self._today)
        findings: list[Finding] = []
        for fm_id in sorted(graph.fmea_ratings):
            rating = graph.fmea_ratings[fm_id]
            reasons = reopen_reasons(rating, graph.verification_evidences, ref)
            if not reasons:
                continue
            findings.append(
                Finding(
                    rule_id=self.rule_id,
                    severity=Severity.ERROR,
                    entity_id=fm_id,
                    location=graph.location_of(fm_id),
                    field="review_status",
                    actual_value=rating.review_status,
                    threshold="reopened",
                    message=(
                        f"FMEA item '{fm_id}' ({rating.review_status}) is reopened: "
                        + "; ".join(r.message for r in reasons)
                    ),
                    hint=(
                        "Renew the evidence, or run Reconcile expiry (fmea.reconcileExpiry) to "
                        "record review_status 'reopened'."
                    ),
                )
            )
        return findings


def builtin_rules() -> list[BaseRule]:
    """Return fresh instances of this module's built-in rules."""
    return [DependentFailureRule(), FmedaInputGapRule(), FmeaEvidenceExpiryRule()]
