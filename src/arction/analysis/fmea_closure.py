"""Multi-action FMEA closure view and evidence-expiry reopening (SAF08, ADR 0041).

The closure view merges the generated FMEA catalog of :func:`arction.analysis.safety.
analyze_safety` (stable ``failure_mode_id`` keys and affected chains) with reviewer-maintained
``safety/`` :class:`~arction.schema.safety.FmeaRating` records:

* every action of a failure mode is listed once per failure mode and indexed under every
  affected chain, so one action is visible from all chains it closes (SAF08-AC1);
* the RPN is null-safe: a missing severity, occurrence or detection score yields ``None``
  and never a default value (SAF08-AC2);
* expired evidence on a ``closed`` or ``pending_verification`` item yields the effective status
  ``reopened`` with queryable reasons (SAF08-AC4, ``DRC-SAF-010``). The view never writes
  files; the stored ``review_status`` changes only through the explicit
  ``fmea.reconcileExpiry`` RPC.

Reference date ("today")
------------------------
Every expiry comparison in the 0.7 safety analyses uses :func:`resolve_today`. Callers pass an
explicit ``today`` (RPC parameter ``today``, DRC rule constructor argument, test fixture) or
``None`` to use the process clock :data:`today_provider`, which tests may replace. An ISO date
``expires_at`` is valid through that whole day; a date-time value is compared by its calendar
date. Evidence therefore counts as expired when ``expires_at`` date < today.
"""

from __future__ import annotations

from collections.abc import Callable
from datetime import UTC, date, datetime
from typing import TYPE_CHECKING, Any, Literal

from pydantic import BaseModel, Field

from arction.schema.safety import FmeaAction, FmeaRating, VerificationEvidence

if TYPE_CHECKING:
    from arction.analysis.safety import SafetyAnalysisReport
    from arction.core.graph import ArchitectureGraph


def _system_today() -> date:
    return datetime.now(UTC).date()


# Single injectable clock for expiry checks (tests may monkeypatch this attribute).
today_provider: Callable[[], date] = _system_today


def resolve_today(today: date | str | None = None) -> date:
    """Return the reference date for expiry checks (explicit value or injectable clock)."""
    if today is None:
        return today_provider()
    if isinstance(today, date):
        return today
    return parse_iso_date(today)


def parse_iso_date(value: str) -> date:
    """Parse the calendar date of an ISO-8601 date or date-time string."""
    text = value.strip()
    if len(text) < 10:
        raise ValueError(f"Invalid ISO date {value!r}; expected YYYY-MM-DD.")
    try:
        return date.fromisoformat(text[:10])
    except ValueError as exc:
        raise ValueError(f"Invalid ISO date {value!r}; expected YYYY-MM-DD.") from exc


def is_past(value: str | None, today: date) -> bool:
    """True when an ISO date/date-time lies strictly before ``today`` (calendar date)."""
    if not value:
        return False
    try:
        return parse_iso_date(value) < today
    except ValueError:
        return False


def evidence_problem(evidence: VerificationEvidence | None, today: date) -> str | None:
    """Return why an evidence record cannot substantiate a claim, or ``None`` when valid."""
    if evidence is None:
        return "evidence_missing"
    if evidence.status == "revoked":
        return "evidence_revoked"
    if evidence.status == "expired":
        return "evidence_status_expired"
    if is_past(evidence.expires_at, today):
        return "evidence_expired"
    if evidence.status != "valid":
        return f"evidence_{evidence.status}"
    return None


# --------------------------------------------------------------------------------------
# Closure view models
# --------------------------------------------------------------------------------------

ReopenCode = Literal[
    "action_evidence_expired",
    "evidence_expired",
    "evidence_status_expired",
    "evidence_revoked",
]
REOPEN_TRIGGER_STATUSES: frozenset[str] = frozenset({"closed", "pending_verification"})


class ReopenReason(BaseModel):
    """Auditable reason why an item is effectively reopened."""

    code: ReopenCode
    action_id: str
    evidence_ref: str | None = None
    expired_at: str | None = None
    message: str


class ClosureAction(BaseModel):
    """Action view (structured or legacy recommended_action) with evidence state."""

    id: str
    description: str
    owner: str = ""
    due_date: str | None = None
    status: str = "open"
    evidence_refs: list[str] = Field(default_factory=list)
    evidence_expires_at: str | None = None
    legacy: bool = False
    expired_evidence: list[str] = Field(default_factory=list)


class ClosureChainRef(BaseModel):
    chain_id: str
    chain_name: str
    asil: str
    impact: str


class FmeaClosureItem(BaseModel):
    """Per failure-mode closure state."""

    failure_mode_id: str
    element_id: str
    element_type: str
    failure_mode: str
    in_catalog: bool = True
    affected_chains: list[ClosureChainRef] = Field(default_factory=list)
    severity: int | None = None
    occurrence: int | None = None
    detection: int | None = None
    rpn: int | None = None
    rating_rationale: str = ""
    residual_risk: str = ""
    review_status: str = "unreviewed"
    effective_status: str = "unreviewed"
    reopen_reasons: list[ReopenReason] = Field(default_factory=list)
    actions: list[ClosureAction] = Field(default_factory=list)
    history: list[dict[str, Any]] = Field(default_factory=list)


class ChainActionRef(BaseModel):
    failure_mode_id: str
    action_id: str
    status: str
    owner: str = ""
    effective_status: str


class FmeaClosureReport(BaseModel):
    """Deterministic closure view (no wall-clock data besides the explicit reference date)."""

    reference_date: str
    items: list[FmeaClosureItem] = Field(default_factory=list)
    chain_actions: dict[str, list[ChainActionRef]] = Field(default_factory=dict)
    status_counts: dict[str, int] = Field(default_factory=dict)
    reopened_count: int = 0
    unrated_count: int = 0
    action_count: int = 0


def reopen_reasons(
    rating: FmeaRating,
    evidences: dict[str, VerificationEvidence],
    today: date,
) -> list[ReopenReason]:
    """Expired-evidence reasons for a closed/pending item (empty for other statuses)."""
    if rating.review_status not in REOPEN_TRIGGER_STATUSES:
        return []
    reasons: list[ReopenReason] = []
    for action in rating.effective_actions():
        if is_past(action.evidence_expires_at, today):
            reasons.append(
                ReopenReason(
                    code="action_evidence_expired",
                    action_id=action.id,
                    expired_at=action.evidence_expires_at,
                    message=(
                        f"Action '{action.id}' evidence expired on "
                        f"{action.evidence_expires_at}."
                    ),
                )
            )
        for ref in action.evidence_refs:
            ev = evidences.get(ref)
            if ev is None:
                continue  # Dangling references are reported by graph validation.
            problem = evidence_problem(ev, today)
            if problem in {"evidence_revoked", "evidence_status_expired", "evidence_expired"}:
                code: ReopenCode = problem  # type: ignore[assignment]
                detail = {
                    "evidence_revoked": "was revoked",
                    "evidence_status_expired": "is marked expired",
                    "evidence_expired": f"expired on {ev.expires_at}",
                }[problem]
                reasons.append(
                    ReopenReason(
                        code=code,
                        action_id=action.id,
                        evidence_ref=ref,
                        expired_at=ev.expires_at,
                        message=f"Evidence '{ref}' of action '{action.id}' {detail}.",
                    )
                )
    reasons.sort(key=lambda r: (r.action_id, r.code, r.evidence_ref or ""))
    return reasons


def _action_view(
    action: FmeaAction,
    legacy: bool,
    evidences: dict[str, VerificationEvidence],
    today: date,
) -> ClosureAction:
    expired = sorted(
        ref
        for ref in action.evidence_refs
        if ref in evidences
        and evidence_problem(evidences[ref], today)
        in {"evidence_revoked", "evidence_status_expired", "evidence_expired"}
    )
    return ClosureAction(
        id=action.id,
        description=action.description,
        owner=action.owner,
        due_date=action.due_date,
        status=action.status,
        evidence_refs=list(action.evidence_refs),
        evidence_expires_at=action.evidence_expires_at,
        legacy=legacy,
        expired_evidence=expired,
    )


def analyze_fmea_closure(
    graph: ArchitectureGraph,
    safety_report: SafetyAnalysisReport,
    *,
    today: date | str | None = None,
    include_unaffected_unrated: bool = False,
) -> FmeaClosureReport:
    """Merge generated failure modes with ratings/actions into the SAF08 closure view.

    Items are included when the failure mode affects at least one chain or has a rating
    record; ratings whose ``failure_mode_id`` is not in the catalog are kept with
    ``in_catalog = False`` so user data is never hidden.
    """
    ref_date = resolve_today(today)
    evidences = graph.verification_evidences
    rows = {row.failure_mode_id: row for row in safety_report.fmea}
    items: list[FmeaClosureItem] = []
    chain_actions: dict[str, list[ChainActionRef]] = {}

    ids = sorted(set(rows) | set(graph.fmea_ratings))
    for fm_id in ids:
        row = rows.get(fm_id)
        rating = graph.fmea_ratings.get(fm_id)
        if (
            row is not None
            and not row.affected_chains
            and rating is None
            and not include_unaffected_unrated
        ):
            continue
        chains = (
            [
                ClosureChainRef(
                    chain_id=c.chain_id, chain_name=c.chain_name, asil=c.asil, impact=c.impact
                )
                for c in row.affected_chains
            ]
            if row is not None
            else []
        )
        element_id, element_type, mode = (
            (row.element_id, row.element_type, row.failure_mode)
            if row is not None
            else _split_failure_mode_id(fm_id)
        )
        if rating is None:
            item = FmeaClosureItem(
                failure_mode_id=fm_id,
                element_id=element_id,
                element_type=element_type,
                failure_mode=mode,
                in_catalog=row is not None,
                affected_chains=chains,
            )
        else:
            legacy = not rating.actions and bool(rating.recommended_action.strip())
            actions = [
                _action_view(a, legacy, evidences, ref_date) for a in rating.effective_actions()
            ]
            reasons = reopen_reasons(rating, evidences, ref_date)
            item = FmeaClosureItem(
                failure_mode_id=fm_id,
                element_id=element_id,
                element_type=element_type,
                failure_mode=mode,
                in_catalog=row is not None,
                affected_chains=chains,
                severity=rating.severity,
                occurrence=rating.occurrence,
                detection=rating.detection,
                rpn=rating.rpn,
                rating_rationale=rating.rating_rationale,
                residual_risk=rating.residual_risk,
                review_status=rating.review_status,
                effective_status="reopened" if reasons else rating.review_status,
                reopen_reasons=reasons,
                actions=actions,
                history=[h.model_dump(mode="json", exclude_none=True) for h in rating.history],
            )
        items.append(item)
        for action in item.actions:
            for chain in item.affected_chains:
                chain_actions.setdefault(chain.chain_id, []).append(
                    ChainActionRef(
                        failure_mode_id=fm_id,
                        action_id=action.id,
                        status=action.status,
                        owner=action.owner,
                        effective_status=item.effective_status,
                    )
                )

    counts: dict[str, int] = {}
    for item in items:
        counts[item.effective_status] = counts.get(item.effective_status, 0) + 1
    for refs in chain_actions.values():
        refs.sort(key=lambda r: (r.failure_mode_id, r.action_id))
    return FmeaClosureReport(
        reference_date=ref_date.isoformat(),
        items=items,
        chain_actions={k: chain_actions[k] for k in sorted(chain_actions)},
        status_counts=dict(sorted(counts.items())),
        reopened_count=sum(1 for i in items if i.effective_status == "reopened"),
        unrated_count=sum(1 for i in items if i.affected_chains and i.rpn is None),
        action_count=sum(len(i.actions) for i in items),
    )


def _split_failure_mode_id(fm_id: str) -> tuple[str, str, str]:
    body = fm_id.removeprefix("fm:")
    element, _, mode = body.partition("::")
    return element, "Unknown", mode or "unknown"
