"""Native HARA support (SAF01, ADR 0040).

* Versioned ISO 26262-3:2018 Table 4 risk graph mapping S/E/C to an ASIL **candidate**.
  The suggestion is only a review input: nothing in this module writes ``approved_asil``.
* Reviewed-inputs hashing and approval staleness detection for hazardous events and
  safety goals (``DRC-SAF-011``).
* Parser for legacy draft HARA requirement descriptions
  (``SGxx | Draft HARA ... S3 E4 C2 | situation | safety goal``).
* Effective validity of verification evidence (status plus expiry).
* :func:`export_hara_payload`, the shared JSON contract for Studio and Web Explorer views.
"""

from __future__ import annotations

import hashlib
import json
import re
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from datetime import UTC, date, datetime
from types import MappingProxyType
from typing import TYPE_CHECKING, Any, Literal

from arction.schema.common import ASIL
from arction.schema.project import schema_at_least
from arction.schema.safety import (
    DEFAULT_HARA_MATRIX_VERSION,
    Hazard,
    HazardousEvent,
    OperationalScenario,
    SafetyGoal,
    SafetyMechanism,
    VerificationEvidence,
)

if TYPE_CHECKING:
    from arction.core.graph import ArchitectureGraph

UNDETERMINED: Literal["undetermined"] = "undetermined"
SuggestedAsil = ASIL | Literal["undetermined"]
EvidenceValidity = Literal["valid", "draft", "expired", "revoked", "missing"]

# --------------------------------------------------------------------------------------
# ISO 26262-3:2018 Table 4 (ASIL determination)
# --------------------------------------------------------------------------------------

_Q, _A, _B, _C, _D = ASIL.QM, ASIL.ASIL_A, ASIL.ASIL_B, ASIL.ASIL_C, ASIL.ASIL_D

# Rows: severity -> exposure -> (C1, C2, C3), transcribed from ISO 26262-3:2018 Table 4.
_ISO26262_2018_TABLE_4: dict[str, dict[str, tuple[ASIL, ASIL, ASIL]]] = {
    "S1": {
        "E1": (_Q, _Q, _Q),
        "E2": (_Q, _Q, _Q),
        "E3": (_Q, _Q, _A),
        "E4": (_Q, _A, _B),
    },
    "S2": {
        "E1": (_Q, _Q, _Q),
        "E2": (_Q, _Q, _A),
        "E3": (_Q, _A, _B),
        "E4": (_A, _B, _C),
    },
    "S3": {
        "E1": (_Q, _Q, _A),
        "E2": (_Q, _A, _B),
        "E3": (_A, _B, _C),
        "E4": (_B, _C, _D),
    },
}


def _build_matrix() -> Mapping[tuple[str, str, str], ASIL]:
    table: dict[tuple[str, str, str], ASIL] = {}
    for sev in ("S0", "S1", "S2", "S3"):
        for exp in ("E0", "E1", "E2", "E3", "E4"):
            for ctl in ("C0", "C1", "C2", "C3"):
                if "0" in (sev[1], exp[1], ctl[1]):
                    # S0 (no injuries), E0 (incredible) or C0 (controllable in general): no
                    # ASIL assignment is required, i.e. QM.
                    table[(sev, exp, ctl)] = ASIL.QM
                else:
                    table[(sev, exp, ctl)] = _ISO26262_2018_TABLE_4[sev][exp][int(ctl[1]) - 1]
    return MappingProxyType(table)


HARA_MATRICES: Mapping[str, Mapping[tuple[str, str, str], ASIL]] = MappingProxyType(
    {DEFAULT_HARA_MATRIX_VERSION: _build_matrix()}
)
SUPPORTED_MATRIX_VERSIONS: tuple[str, ...] = tuple(sorted(HARA_MATRICES))


@dataclass(frozen=True)
class AsilSuggestion:
    """ASIL review candidate computed from S/E/C with an explicit matrix version."""

    suggested_asil: SuggestedAsil
    matrix_version: str
    severity: str | None
    exposure: str | None
    controllability: str | None
    missing: tuple[str, ...] = ()

    def to_dict(self) -> dict[str, Any]:
        value = self.suggested_asil
        return {
            "suggested_asil": value.value if isinstance(value, ASIL) else value,
            "matrix_version": self.matrix_version,
            "severity": self.severity,
            "exposure": self.exposure,
            "controllability": self.controllability,
            "missing": list(self.missing),
            "is_review_candidate": True,
        }


def suggest_asil(
    severity: str | None,
    exposure: str | None,
    controllability: str | None,
    matrix_version: str = DEFAULT_HARA_MATRIX_VERSION,
) -> AsilSuggestion:
    """Return the ASIL candidate; ``undetermined`` whenever any rating is missing."""
    matrix = HARA_MATRICES.get(matrix_version)
    if matrix is None:
        raise ValueError(
            f"Unknown HARA matrix version '{matrix_version}'. "
            f"Supported: {', '.join(SUPPORTED_MATRIX_VERSIONS)}."
        )
    ratings = {"severity": severity, "exposure": exposure, "controllability": controllability}
    missing = tuple(name for name, value in ratings.items() if value in (None, ""))
    if missing:
        return AsilSuggestion(
            UNDETERMINED, matrix_version, severity, exposure, controllability, missing
        )
    key = (str(severity), str(exposure), str(controllability))
    if key not in matrix:
        raise ValueError(
            f"Invalid S/E/C rating {key[0]}/{key[1]}/{key[2]}; "
            "expected S0-S3, E0-E4 and C0-C3."
        )
    return AsilSuggestion(matrix[key], matrix_version, severity, exposure, controllability)


def suggest_for_event(event: HazardousEvent) -> AsilSuggestion:
    return suggest_asil(
        event.severity, event.exposure, event.controllability, event.matrix_version
    )


# --------------------------------------------------------------------------------------
# Reviewed-inputs hashing and approval staleness
# --------------------------------------------------------------------------------------

# ``variants`` is excluded: variant slicing may normalise it and it is not reviewed content.
_HASH_EXCLUDE = frozenset({"variants"})


def _canonical_hash(payload: object) -> str:
    text = json.dumps(payload, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
    return "sha256:" + hashlib.sha256(text.encode("utf-8")).hexdigest()


def _dump(model: OperationalScenario | Hazard | None) -> dict[str, Any] | None:
    if model is None:
        return None
    return model.model_dump(mode="json", exclude=set(_HASH_EXCLUDE))


def hazardous_event_inputs_hash(
    event: HazardousEvent,
    scenario: OperationalScenario | None,
    hazard: Hazard | None,
) -> str:
    """Hash of everything a reviewer approved: scenario, hazard, S/E/C and matrix version."""
    return _canonical_hash(
        {
            "kind": "hazardous_event",
            "scenario_ref": event.scenario_ref,
            "hazard_ref": event.hazard_ref,
            "scenario": _dump(scenario),
            "hazard": _dump(hazard),
            "severity": event.severity,
            "exposure": event.exposure,
            "controllability": event.controllability,
            "matrix_version": event.matrix_version,
        }
    )


@dataclass
class HaraIndex:
    """Lookup tables used for hashing; built from a graph or from editor rows."""

    scenarios: dict[str, OperationalScenario] = field(default_factory=dict)
    hazards: dict[str, Hazard] = field(default_factory=dict)
    events: dict[str, HazardousEvent] = field(default_factory=dict)
    goals: dict[str, SafetyGoal] = field(default_factory=dict)

    @classmethod
    def from_graph(cls, graph: ArchitectureGraph) -> HaraIndex:
        return cls(
            scenarios=dict(graph.operational_scenarios),
            hazards=dict(graph.hazards),
            events=dict(graph.hazardous_events),
            goals=dict(graph.safety_goals),
        )

    def event_hash(self, event: HazardousEvent) -> str:
        scenario = self.scenarios.get(event.scenario_ref) if event.scenario_ref else None
        hazard = self.hazards.get(event.hazard_ref) if event.hazard_ref else None
        return hazardous_event_inputs_hash(event, scenario, hazard)

    def goal_hash(self, goal: SafetyGoal) -> str:
        """Hash of the goal's own reviewed attributes plus its events' current inputs."""
        events: list[dict[str, Any]] = []
        for ref in sorted(set(goal.hazardous_event_refs)):
            event = self.events.get(ref)
            events.append(
                {
                    "id": ref,
                    "inputs": self.event_hash(event) if event is not None else None,
                    "approved_asil": (
                        event.approved_asil.value
                        if event is not None and event.approved_asil is not None
                        else None
                    ),
                }
            )
        return _canonical_hash(
            {
                "kind": "safety_goal",
                "asil": goal.asil.value,
                "safe_state": goal.safe_state,
                "ftti_ms": goal.ftti_ms,
                "events": events,
            }
        )


StaleReason = Literal["missing_hash", "inputs_changed", "event_not_approved"]


@dataclass(frozen=True)
class StaleApproval:
    """Approved event/goal whose recorded review no longer covers the current inputs."""

    entity_id: str
    kind: Literal["hazardous_events", "safety_goals"]
    reason: StaleReason
    recorded_hash: str | None
    current_hash: str
    detail: str

    def to_dict(self) -> dict[str, Any]:
        return {
            "entity_id": self.entity_id,
            "kind": self.kind,
            "reason": self.reason,
            "recorded_hash": self.recorded_hash,
            "current_hash": self.current_hash,
            "detail": self.detail,
        }


def _event_complete(index: HaraIndex, event: HazardousEvent) -> bool:
    return (event.scenario_ref is None or event.scenario_ref in index.scenarios) and (
        event.hazard_ref is None or event.hazard_ref in index.hazards
    )


def find_stale_approvals(
    index: HaraIndex, *, skip_incomplete: bool = False
) -> list[StaleApproval]:
    """Approved events and goals whose reviewed inputs changed (deterministic order).

    ``skip_incomplete`` ignores entries whose referenced inputs are absent from the index,
    e.g. inactive in a variant slice; dangling references are reported as ``GRAPH-REF``.
    """
    stale: list[StaleApproval] = []
    for event_id in sorted(index.events):
        event = index.events[event_id]
        if event.approval_status != "approved":
            continue
        if skip_incomplete and not _event_complete(index, event):
            continue
        current = index.event_hash(event)
        if event.reviewed_inputs_hash is None:
            stale.append(
                StaleApproval(
                    event_id,
                    "hazardous_events",
                    "missing_hash",
                    None,
                    current,
                    "Approved without a recorded reviewed-inputs hash.",
                )
            )
        elif event.reviewed_inputs_hash != current:
            stale.append(
                StaleApproval(
                    event_id,
                    "hazardous_events",
                    "inputs_changed",
                    event.reviewed_inputs_hash,
                    current,
                    "Scenario, hazard or S/E/C changed after approval.",
                )
            )
    stale_events = {s.entity_id for s in stale}
    for goal_id in sorted(index.goals):
        goal = index.goals[goal_id]
        if goal.approval_status != "approved":
            continue
        if skip_incomplete and any(
            ref not in index.events or not _event_complete(index, index.events[ref])
            for ref in goal.hazardous_event_refs
        ):
            continue
        current = index.goal_hash(goal)
        unapproved = sorted(
            ref
            for ref in set(goal.hazardous_event_refs)
            if ref in stale_events
            or ref not in index.events
            or index.events[ref].approval_status != "approved"
        )
        if unapproved:
            stale.append(
                StaleApproval(
                    goal_id,
                    "safety_goals",
                    "event_not_approved",
                    goal.reviewed_inputs_hash,
                    current,
                    "Linked hazardous event(s) not (or no longer) approved: "
                    + ", ".join(unapproved),
                )
            )
        elif goal.reviewed_inputs_hash is None:
            stale.append(
                StaleApproval(
                    goal_id,
                    "safety_goals",
                    "missing_hash",
                    None,
                    current,
                    "Approved without a recorded reviewed-inputs hash.",
                )
            )
        elif goal.reviewed_inputs_hash != current:
            stale.append(
                StaleApproval(
                    goal_id,
                    "safety_goals",
                    "inputs_changed",
                    goal.reviewed_inputs_hash,
                    current,
                    "Goal ASIL/safe state/FTTI or linked hazardous event inputs changed "
                    "after approval.",
                )
            )
    return stale


# --------------------------------------------------------------------------------------
# Verification evidence validity
# --------------------------------------------------------------------------------------


def utc_now() -> datetime:
    return datetime.now(UTC)


def parse_iso(value: str) -> datetime | date:
    """Parse an ``IsoDateTime`` value: date-only values stay :class:`date`."""
    text = value.strip()
    if len(text) == 10:
        return date.fromisoformat(text)
    parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
    return parsed if parsed.tzinfo is not None else parsed.replace(tzinfo=UTC)


def is_expired(expires_at: str | None, now: datetime | None = None) -> bool:
    """Date-only expiry is valid through that calendar day (UTC)."""
    if not expires_at:
        return False
    moment = now or utc_now()
    try:
        parsed = parse_iso(expires_at)
    except ValueError:
        return True  # unparseable expiry never counts as valid evidence
    if isinstance(parsed, datetime):
        return moment >= parsed
    return moment.astimezone(UTC).date() > parsed


def evidence_validity(
    evidence: VerificationEvidence | None, now: datetime | None = None
) -> EvidenceValidity:
    """Effective validity: ``valid`` only when status is valid and not expired."""
    if evidence is None:
        return "missing"
    if evidence.status == "valid":
        return "expired" if is_expired(evidence.expires_at, now) else "valid"
    return evidence.status


def valid_evidence_refs(
    refs: Iterable[str],
    evidences: Mapping[str, VerificationEvidence],
    now: datetime | None = None,
) -> tuple[list[str], dict[str, EvidenceValidity]]:
    """Return (valid refs, validity of every ref) for an evidence reference list."""
    states: dict[str, EvidenceValidity] = {}
    for ref in refs:
        states[ref] = evidence_validity(evidences.get(ref), now)
    return sorted(r for r, s in states.items() if s == "valid"), states


# --------------------------------------------------------------------------------------
# Legacy draft HARA parser
# --------------------------------------------------------------------------------------

_DRAFT_RE = re.compile(
    r"^\s*(?P<code>SG\d+)\s*\|(?P<header>[^|]*)\|(?P<situation>[^|]*)\|(?P<goal>.*)$",
    re.DOTALL,
)
_SEV_RE = re.compile(r"(?<![A-Za-z0-9])S([0-3])(?![0-9])")
_EXP_RE = re.compile(r"(?<![A-Za-z0-9])E([0-4])(?![0-9])")
_CTL_RE = re.compile(r"(?<![A-Za-z0-9])C([0-3])(?![0-9])")


@dataclass(frozen=True)
class HaraDraft:
    """One legacy draft HARA entry parsed from a requirement description."""

    code: str
    original_text: str
    header: str
    severity: str | None
    exposure: str | None
    controllability: str | None
    situation: str
    scenario_name: str
    hazard_name: str
    goal_text: str


def _english(text: str) -> str:
    """Bilingual fields use ``English / 中文``; return the English part."""
    return text.split(" / ", 1)[0].strip()


def parse_hara_draft(text: str) -> HaraDraft | None:
    """Parse ``SGxx | Draft HARA / ... S3 E4 C2 | situation | goal``; ``None`` if no match."""
    match = _DRAFT_RE.match(text or "")
    if match is None or "hara" not in match.group("header").lower():
        return None
    header = match.group("header").strip()

    def rating(regex: re.Pattern[str], prefix: str) -> str | None:
        found = regex.findall(header)
        return f"{prefix}{found[0]}" if len(found) == 1 else None

    situation = match.group("situation").strip()
    english = _english(situation)
    scenario, _, hazard = english.partition(",")
    scenario = scenario.strip()
    hazard = hazard.strip() or scenario
    if hazard:
        hazard = hazard[0].upper() + hazard[1:]
    return HaraDraft(
        code=match.group("code"),
        original_text=text,
        header=header,
        severity=rating(_SEV_RE, "S"),
        exposure=rating(_EXP_RE, "E"),
        controllability=rating(_CTL_RE, "C"),
        situation=situation,
        scenario_name=scenario or situation,
        hazard_name=hazard or situation,
        goal_text=match.group("goal").strip(),
    )


def slug(text: str, fallback: str = "item") -> str:
    """Namespace-body slug (``[a-z][a-z0-9_]*``) for generated IDs."""
    value = re.sub(r"[^a-z0-9]+", "_", text.lower()).strip("_")
    if not value:
        return fallback
    if not value[0].isalpha():
        value = f"{fallback}_{value}"
    return value


# --------------------------------------------------------------------------------------
# Mechanism status filtering helpers (UI)
# --------------------------------------------------------------------------------------

MechanismEvidenceState = Literal["valid", "missing", "invalid"]


def mechanism_evidence_state(
    mech: SafetyMechanism,
    evidences: Mapping[str, VerificationEvidence],
    now: datetime | None = None,
) -> MechanismEvidenceState:
    if not mech.evidence_refs:
        return "missing"
    valid, _ = valid_evidence_refs(mech.evidence_refs, evidences, now)
    return "valid" if valid else "invalid"


def mechanism_row(
    mech: SafetyMechanism,
    evidences: Mapping[str, VerificationEvidence],
    now: datetime | None = None,
) -> dict[str, Any]:
    valid, states = valid_evidence_refs(mech.evidence_refs, evidences, now)
    state = mechanism_evidence_state(mech, evidences, now)
    return {
        "id": mech.id,
        "code": mech.code,
        "name": mech.name,
        "status": mech.status,
        "mechanism_type": mech.mechanism_type,
        "template_ref": mech.template_ref,
        "template_version": mech.template_version,
        "protected_element_refs": list(mech.protected_element_refs),
        "failure_mode_ids": list(mech.failure_mode_ids),
        "diagnostic_test_interval_ms": mech.diagnostic_test_interval_ms,
        "fault_reaction_time_ms": mech.fault_reaction_time_ms,
        "safe_state": mech.safe_state,
        "diagnostic_coverage_pct": mech.diagnostic_coverage_pct,
        "owner": mech.owner,
        "evidence_refs": list(mech.evidence_refs),
        "evidence_validity": {k: states[k] for k in sorted(states)},
        "valid_evidence_refs": valid,
        "evidence_state": state,
        "verification_blocked": mech.status == "verified" and state != "valid",
        "original_text": mech.original_text,
    }


def _code_key(code: str, fallback: str) -> tuple[str, int, str]:
    match = re.match(r"^([A-Za-z]*)(\d+)$", code)
    if match:
        return (match.group(1), int(match.group(2)), fallback)
    return (code or "~", 0, fallback)


def filter_mechanisms(
    mechanisms: Iterable[SafetyMechanism],
    evidences: Mapping[str, VerificationEvidence],
    *,
    status: Iterable[str] | None = None,
    evidence_state: Iterable[str] | None = None,
    element_ref: str | None = None,
    failure_mode_id: str | None = None,
    text: str | None = None,
    now: datetime | None = None,
) -> list[dict[str, Any]]:
    """Filter mechanisms for the UI; ordered by natural code then ID."""
    statuses = set(status) if status else None
    states = set(evidence_state) if evidence_state else None
    needle = (text or "").strip().casefold()
    rows: list[dict[str, Any]] = []
    for mech in sorted(mechanisms, key=lambda m: _code_key(m.code, m.id)):
        if statuses is not None and mech.status not in statuses:
            continue
        if element_ref and element_ref not in mech.protected_element_refs:
            continue
        if failure_mode_id and failure_mode_id not in mech.failure_mode_ids:
            continue
        row = mechanism_row(mech, evidences, now)
        if states is not None and row["evidence_state"] not in states:
            continue
        if needle and not any(
            needle in str(value).casefold()
            for value in (mech.id, mech.code, mech.name, mech.original_text, mech.description)
        ):
            continue
        rows.append(row)
    return rows


def mechanism_status_counts(mechanisms: Iterable[SafetyMechanism]) -> dict[str, int]:
    counts = {"planned": 0, "implemented": 0, "verified": 0}
    for mech in mechanisms:
        counts[mech.status] += 1
    return counts


# --------------------------------------------------------------------------------------
# Shared Studio / Web Explorer payload
# --------------------------------------------------------------------------------------

HARA_PAYLOAD_VERSION = "1.0"
MAX_PAYLOAD_ROWS = 5000


def _cap(rows: list[dict[str, Any]], truncated: dict[str, int], key: str) -> list[dict[str, Any]]:
    if len(rows) > MAX_PAYLOAD_ROWS:
        truncated[key] = len(rows)
        return rows[:MAX_PAYLOAD_ROWS]
    return rows


def _asil_value(value: ASIL | None) -> str | None:
    return value.value if value is not None else None


def export_hara_payload(
    graph: ArchitectureGraph, *, now: datetime | None = None
) -> dict[str, Any]:
    """JSON-serializable HARA / ASIL / mechanism view model (deterministic ordering)."""
    from arction.analysis.asil_propagation import asil_overview

    moment = now or utc_now()
    enabled = schema_at_least(graph.config.schema_version, "1.4")
    index = HaraIndex.from_graph(graph)
    stale = (
        {s.entity_id: s for s in find_stale_approvals(index, skip_incomplete=True)}
        if enabled
        else {}
    )
    evidences = graph.verification_evidences
    truncated: dict[str, int] = {}

    items = [
        {
            "id": item.id,
            "name": item.name,
            "description": item.description,
            "boundary_refs": list(item.boundary_refs),
            "req_refs": list(item.req_refs),
        }
        for item in graph.sorted_values(graph.item_definitions)
    ]
    scenarios = [
        {
            "id": s.id,
            "name": s.name,
            "description": s.description,
            "operating_mode": s.operating_mode,
            "environment": s.environment,
        }
        for s in graph.sorted_values(graph.operational_scenarios)
    ]
    hazards = [
        {
            "id": h.id,
            "name": h.name,
            "item_ref": h.item_ref,
            "description": h.description,
            "malfunction": h.malfunction,
        }
        for h in graph.sorted_values(graph.hazards)
    ]
    events: list[dict[str, Any]] = []
    for event in graph.sorted_values(graph.hazardous_events):
        try:
            suggestion: dict[str, Any] = suggest_for_event(event).to_dict()
        except ValueError as exc:
            suggestion = {"suggested_asil": UNDETERMINED, "error": str(exc)}
        stale_entry = stale.get(event.id)
        events.append(
            {
                "id": event.id,
                "name": event.name,
                "item_ref": event.item_ref,
                "scenario_ref": event.scenario_ref,
                "hazard_ref": event.hazard_ref,
                "severity": event.severity,
                "exposure": event.exposure,
                "controllability": event.controllability,
                "rationale": event.rationale,
                "matrix_version": event.matrix_version,
                "suggested_asil": suggestion["suggested_asil"],
                "missing_ratings": suggestion.get("missing", []),
                "approved_asil": _asil_value(event.approved_asil),
                "approval_status": event.approval_status,
                "approver": event.approver,
                "approved_at": event.approved_at,
                "stale": stale_entry is not None,
                "stale_reason": stale_entry.reason if stale_entry else None,
                "source_req_ref": event.source_req_ref,
                "original_text": event.original_text,
                "audit_count": len(event.audit_log),
            }
        )
    goals: list[dict[str, Any]] = []
    for goal in graph.sorted_values(graph.safety_goals):
        stale_entry = stale.get(goal.id)
        goals.append(
            {
                "id": goal.id,
                "code": goal.code,
                "title": goal.title,
                "asil": goal.asil.value,
                "hazardous_event_refs": list(goal.hazardous_event_refs),
                "safe_state": goal.safe_state,
                "ftti_ms": goal.ftti_ms,
                "approval_status": goal.approval_status,
                "approver": goal.approver,
                "approved_at": goal.approved_at,
                "stale": stale_entry is not None,
                "stale_reason": stale_entry.reason if stale_entry else None,
                "source_req_ref": goal.source_req_ref,
                "req_refs": list(goal.req_refs),
                "original_text": goal.original_text,
                "fsr_refs": sorted(
                    f.id for f in graph.fsrs.values() if f.safety_goal_ref == goal.id
                ),
            }
        )
    goals.sort(key=lambda g: (_code_key(g["code"], g["id"]) if g["code"] else ("~", 0, g["id"])))
    fsrs = [
        {
            "id": f.id,
            "title": f.title,
            "safety_goal_ref": f.safety_goal_ref,
            "asil": f.asil.value,
            "allocated_refs": list(f.allocated_refs),
            "approval_status": f.approval_status,
        }
        for f in graph.sorted_values(graph.fsrs)
    ]
    tsrs = []
    for t in graph.sorted_values(graph.tsrs):
        valid, _states = valid_evidence_refs(t.verification_evidence_refs, evidences, moment)
        tsrs.append(
            {
                "id": t.id,
                "title": t.title,
                "fsr_ref": t.fsr_ref,
                "asil": t.asil.value,
                "allocated_refs": list(t.allocated_refs),
                "verification_evidence_refs": list(t.verification_evidence_refs),
                "valid_evidence_refs": valid,
                "approval_status": t.approval_status,
            }
        )
    evidence_rows = [
        {
            "id": e.id,
            "title": e.title,
            "kind": e.kind,
            "status": e.status,
            "effective_validity": evidence_validity(e, moment),
            "artifact_ref": e.artifact_ref,
            "owner": e.owner,
            "verified_at": e.verified_at,
            "expires_at": e.expires_at,
        }
        for e in graph.sorted_values(evidences)
    ]
    mechanisms = filter_mechanisms(graph.safety_mechanisms.values(), evidences, now=moment)
    asil = asil_overview(graph, now=moment) if enabled else {
        "assignments": [],
        "decompositions": [],
        "gaps": [],
    }

    events = _cap(events, truncated, "hazardous_events")
    mechanisms_capped = _cap(mechanisms, truncated, "mechanisms")
    approval_counts = {"draft": 0, "pending_review": 0, "approved": 0, "invalidated": 0}
    for event in graph.hazardous_events.values():
        approval_counts[event.approval_status] += 1
    return {
        "version": HARA_PAYLOAD_VERSION,
        "enabled": enabled,
        "matrix_versions": list(SUPPORTED_MATRIX_VERSIONS),
        "items": items,
        "scenarios": scenarios,
        "hazards": hazards,
        "hazardous_events": events,
        "safety_goals": goals,
        "fsrs": fsrs,
        "tsrs": tsrs,
        "evidences": evidence_rows,
        "asil": asil,
        "mechanisms": mechanisms_capped,
        "summary": {
            "items": len(items),
            "scenarios": len(scenarios),
            "hazards": len(hazards),
            "hazardous_events": len(graph.hazardous_events),
            "safety_goals": len(goals),
            "fsrs": len(fsrs),
            "tsrs": len(tsrs),
            "evidences": len(evidence_rows),
            "event_approval": approval_counts,
            "stale_approvals": len(stale),
            "mechanisms": len(mechanisms),
            "mechanism_status": mechanism_status_counts(graph.safety_mechanisms.values()),
            "mechanisms_verification_blocked": sum(
                1 for m in mechanisms if m["verification_blocked"]
            ),
            "asil_gaps": len(asil["gaps"]),
        },
        "truncated": truncated,
    }
