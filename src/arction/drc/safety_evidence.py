"""Arction 0.7 safety evidence rules (ADR 0040): DRC-SAF-006, DRC-SAF-007, DRC-SAF-011.

All rules are silent for Schema 1.2/1.3 projects and for projects without the respective
Schema 1.4 collections.
"""

from __future__ import annotations

from datetime import datetime
from typing import TYPE_CHECKING, ClassVar

from arction.analysis.asil_propagation import assignment_issues
from arction.analysis.hara import HaraIndex, find_stale_approvals, valid_evidence_refs
from arction.drc.base import BaseRule, Finding, Severity
from arction.schema.project import schema_at_least

if TYPE_CHECKING:
    from arction.core.graph import ArchitectureGraph


def _enabled(graph: ArchitectureGraph) -> bool:
    return schema_at_least(graph.config.schema_version, "1.4")


class AsilCapabilityGapRule(BaseRule):
    """DRC-SAF-006: ASIL assignment capability gaps and unsupported decompositions."""

    rule_id: ClassVar[str] = "DRC-SAF-006"
    description: ClassVar[str] = (
        "ERROR when an AsilAssignment demands (required_asil / allocated_responsibility) more "
        "than its target_capability, its recorded verified_capability or the hosting ECU "
        "asil_capability, or when an AsilDecomposition is not an ISO 26262-9 scheme, lacks "
        "confirmed independence, or relies on missing/expired/revoked independence evidence. "
        "The same gaps are WARNINGs when a waiver_ref documents the deviation; decompositions "
        "with fewer than two elements or unparseable schemes are WARNINGs."
    )
    default_severity: ClassVar[Severity] = Severity.ERROR

    def __init__(self, now: datetime | None = None) -> None:
        self._now = now

    def check(self, graph: ArchitectureGraph) -> list[Finding]:
        if not _enabled(graph):
            return []
        return [
            Finding(
                rule_id=self.rule_id,
                severity=Severity(issue.severity),
                entity_id=issue.entity_id,
                location=graph.location_of(issue.entity_id),
                message=issue.message,
                hint=issue.hint,
                field=issue.field,
                actual_value=issue.required,
                threshold=issue.available,
            )
            for issue in assignment_issues(graph, self._now)
        ]


class MechanismEvidenceRule(BaseRule):
    """DRC-SAF-007: a verified safety mechanism needs valid, non-expired evidence."""

    rule_id: ClassVar[str] = "DRC-SAF-007"
    description: ClassVar[str] = (
        "ERROR when a SafetyMechanism has status 'verified' without at least one evidence_refs "
        "entry that exists, has status 'valid' and is not expired."
    )
    default_severity: ClassVar[Severity] = Severity.ERROR

    def __init__(self, now: datetime | None = None) -> None:
        self._now = now

    def check(self, graph: ArchitectureGraph) -> list[Finding]:
        if not _enabled(graph):
            return []
        findings: list[Finding] = []
        for mech in graph.sorted_values(graph.safety_mechanisms):
            if mech.status != "verified":
                continue
            valid, states = valid_evidence_refs(
                mech.evidence_refs, graph.verification_evidences, self._now
            )
            if valid:
                continue
            detail = (
                ", ".join(f"{ref} is {states[ref]}" for ref in sorted(states))
                if states
                else "no evidence_refs"
            )
            label = f"{mech.code} " if mech.code else ""
            findings.append(
                Finding(
                    rule_id=self.rule_id,
                    severity=Severity.ERROR,
                    entity_id=mech.id,
                    location=graph.location_of(mech.id),
                    field="status",
                    message=(
                        f"Safety mechanism {label}'{mech.id}' is 'verified' without valid, "
                        f"non-expired verification evidence ({detail})"
                    ),
                    hint=(
                        "Link valid verification evidence (evidence_refs) or set the status "
                        "back to 'implemented' with safety.setMechanismStatus."
                    ),
                )
            )
        return findings


class HaraApprovalStalenessRule(BaseRule):
    """DRC-SAF-011: approved HARA decisions must still match their reviewed inputs."""

    rule_id: ClassVar[str] = "DRC-SAF-011"
    description: ClassVar[str] = (
        "ERROR when an approved HazardousEvent or SafetyGoal has no reviewed_inputs_hash, when "
        "the hash no longer matches the current scenario/hazard/S/E/C (or goal ASIL, safe "
        "state, FTTI and linked events), or when an approved goal links an event that is not "
        "approved."
    )
    default_severity: ClassVar[Severity] = Severity.ERROR

    def check(self, graph: ArchitectureGraph) -> list[Finding]:
        if not _enabled(graph) or not (graph.hazardous_events or graph.safety_goals):
            return []
        findings: list[Finding] = []
        for stale in find_stale_approvals(HaraIndex.from_graph(graph), skip_incomplete=True):
            noun = "Hazardous event" if stale.kind == "hazardous_events" else "Safety goal"
            findings.append(
                Finding(
                    rule_id=self.rule_id,
                    severity=Severity.ERROR,
                    entity_id=stale.entity_id,
                    location=graph.location_of(stale.entity_id),
                    field="approval_status",
                    message=f"{noun} '{stale.entity_id}' approval is stale: {stale.detail}",
                    actual_value=stale.current_hash,
                    threshold=stale.recorded_hash,
                    hint=(
                        "Run safety.reconcileApprovals to invalidate the stale approval with an "
                        "audit entry, then review and approve again."
                    ),
                )
            )
        return findings


def builtin_rules() -> list[BaseRule]:
    """Return fresh instances of this module's built-in rules."""
    return [AsilCapabilityGapRule(), MechanismEvidenceRule(), HaraApprovalStalenessRule()]
