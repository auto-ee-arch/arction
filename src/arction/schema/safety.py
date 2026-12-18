"""Safety layer schema (safety/): FMEA ratings plus Schema 1.4 safety evidence chain.

Schema 1.2/1.3 projects only use ``fmea_ratings`` (legacy mandatory 1-10 S/O/D scores and a
single ``recommended_action``). Schema 1.4 (ADR 0039-0041) adds native HARA, safety goals,
FSR/TSR, verification evidence, ASIL assignments/decompositions, safety mechanism instances,
dependent failure analysis records, FMEDA entries, offline fault scenarios/runs, and
multi-action FMEA closure. Every new collection is optional.
"""

from __future__ import annotations

from typing import Annotated, Any, Literal

from pydantic import (
    Field,
    SerializerFunctionWrapHandler,
    StringConstraints,
    model_serializer,
    model_validator,
)

from arction.schema.common import (
    ASIL,
    AsilAssignmentId,
    AsilDecompositionId,
    CommonCauseGroupId,
    DfaReviewId,
    FailureModeId,
    FaultRunId,
    FaultScenarioId,
    FmeaActionId,
    FmedaEntryId,
    FunctionalSafetyReqId,
    HazardId,
    HazardousEventId,
    ItemDefinitionId,
    OperationalScenarioId,
    ReqId,
    SafetyGoalId,
    SafetyMechanismId,
    StrictModel,
    TechnicalSafetyReqId,
    VariantSpec,
    VerificationEvidenceId,
    omit_default_fields,
)

FmeaActionStatus = Literal["open", "in_progress", "closed"]
ApprovalStatus = Literal["draft", "pending_review", "approved", "invalidated"]
FmeaReviewStatus = Literal["unreviewed", "open", "pending_verification", "closed", "reopened"]
EvidenceKind = Literal["analysis", "review", "simulation", "bench_hil", "test_report"]
EvidenceStatus = Literal["draft", "valid", "expired", "revoked"]
MechanismStatus = Literal["planned", "implemented", "verified"]
IndependenceStatus = Literal["unreviewed", "pending", "confirmed", "rejected"]
DfaCategory = Literal[
    "sensor", "software", "ecu", "switch", "bus", "clock", "power", "return_path", "harness"
]
FmedaClassification = Literal["safe", "single_point", "residual", "latent", "multipoint"]
FmedaProvenance = Literal["unknown", "estimated", "supplier", "verified"]
FaultType = Literal[
    "frame_loss", "reorder", "data_freeze", "power_branch_open", "task_stall", "combined"
]
FaultSourceKind = Literal["simulation", "bench_hil"]
Severity = Literal["S0", "S1", "S2", "S3"]
Exposure = Literal["E0", "E1", "E2", "E3", "E4"]
Controllability = Literal["C0", "C1", "C2", "C3"]

# ISO-8601 calendar date or date-time (kept as text so YAML round-trips byte-stable).
IsoDateTime = Annotated[
    str,
    StringConstraints(
        pattern=r"^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$"
    ),
]
DEFAULT_HARA_MATRIX_VERSION = "ISO26262-2018-v1"


class AuditEntry(StrictModel):
    """Immutable audit trail entry (approval invalidation, owner change, reopen, ...)."""

    at: IsoDateTime
    action: str = Field(min_length=1)
    actor: str = ""
    field: str | None = None
    from_value: str | None = None
    to_value: str | None = None
    reason: str = ""


# --------------------------------------------------------------------------------------
# FMEA closure (SAF08, backward compatible with Schema 1.2/1.3 fmea_ratings)
# --------------------------------------------------------------------------------------


class FmeaAction(StrictModel):
    """One tracked FMEA action keyed under a stable failure_mode_id."""

    id: FmeaActionId
    description: str = Field(min_length=1)
    owner: str = ""
    due_date: IsoDateTime | None = None
    status: FmeaActionStatus = "open"
    evidence_refs: list[VerificationEvidenceId] = Field(default_factory=list)
    evidence_expires_at: IsoDateTime | None = None


class FmeaRating(StrictModel):
    """Reviewer-maintained S/O/D ratings and action closure for a generated failure mode.

    ``severity``/``occurrence``/``detection`` are optional: a missing score never produces a
    default RPN (``rpn`` is ``None``). Legacy ``recommended_action``/``owner``/``status`` stay
    readable and are exposed through :meth:`effective_actions` as a default action view.
    """

    failure_mode_id: FailureModeId
    severity: int | None = Field(default=None, ge=1, le=10)
    occurrence: int | None = Field(default=None, ge=1, le=10)
    detection: int | None = Field(default=None, ge=1, le=10)
    recommended_action: str = ""
    owner: str = ""
    status: FmeaActionStatus = "open"
    rating_rationale: str = ""
    residual_risk: str = ""
    review_status: FmeaReviewStatus = "unreviewed"
    actions: list[FmeaAction] = Field(default_factory=list)
    history: list[AuditEntry] = Field(default_factory=list)

    @model_serializer(mode="wrap")
    def _omit_schema_1_4_defaults(self, handler: SerializerFunctionWrapHandler) -> Any:
        return omit_default_fields(self, handler(self), SCHEMA_1_4_FMEA_FIELDS)

    @property
    def rpn(self) -> int | None:
        if self.severity is None or self.occurrence is None or self.detection is None:
            return None
        return self.severity * self.occurrence * self.detection

    @property
    def is_rated(self) -> bool:
        return self.rpn is not None

    def effective_actions(self) -> list[FmeaAction]:
        """Structured actions, or the legacy single recommended_action as a default view."""
        if self.actions or not self.recommended_action.strip():
            return list(self.actions)
        slug = self.failure_mode_id.removeprefix("fm:").replace("::", ".").replace(":", ".")
        slug = "".join(ch if ch.isalnum() or ch in "._" else "_" for ch in slug.lower())
        slug = slug.strip("._") or "legacy"
        if not slug[0].isalpha():
            slug = "fm_" + slug
        return [
            FmeaAction(
                id=f"act:legacy.{slug}",
                description=self.recommended_action,
                owner=self.owner,
                status=self.status,
            )
        ]

    @model_validator(mode="after")
    def _unique_action_ids(self) -> FmeaRating:
        ids = [a.id for a in self.actions]
        dupes = sorted({x for x in ids if ids.count(x) > 1})
        if dupes:
            raise ValueError(f"Duplicate FMEA action id(s) {dupes} on {self.failure_mode_id}")
        return self


# --------------------------------------------------------------------------------------
# Native HARA and safety requirements (SAF01)
# --------------------------------------------------------------------------------------


class ItemDefinition(StrictModel):
    """ISO 26262-3 item definition: boundary and scope of the analysed item."""

    id: ItemDefinitionId
    name: str = Field(min_length=1)
    description: str = ""
    boundary_refs: list[str] = Field(default_factory=list)
    req_refs: list[ReqId] = Field(default_factory=list)
    variants: VariantSpec = Field(default_factory=lambda: ["all"])


class OperationalScenario(StrictModel):
    """Operational situation used to rate exposure and controllability."""

    id: OperationalScenarioId
    name: str = Field(min_length=1)
    description: str = ""
    operating_mode: str = ""
    environment: str = ""
    variants: VariantSpec = Field(default_factory=lambda: ["all"])


class Hazard(StrictModel):
    """Hazard caused by a malfunctioning behaviour of the item."""

    id: HazardId
    name: str = Field(min_length=1)
    item_ref: ItemDefinitionId | None = None
    description: str = ""
    malfunction: str = ""
    variants: VariantSpec = Field(default_factory=lambda: ["all"])


class HazardousEvent(StrictModel):
    """Hazard x operational scenario rated with S/E/C; ASIL is a reviewed decision."""

    id: HazardousEventId
    name: str = ""
    item_ref: ItemDefinitionId | None = None
    scenario_ref: OperationalScenarioId | None = None
    hazard_ref: HazardId | None = None
    severity: Severity | None = None
    exposure: Exposure | None = None
    controllability: Controllability | None = None
    rationale: str = ""
    matrix_version: str = DEFAULT_HARA_MATRIX_VERSION
    approved_asil: ASIL | None = None
    approval_status: ApprovalStatus = "draft"
    approver: str = ""
    approved_at: IsoDateTime | None = None
    reviewed_inputs_hash: str | None = None
    source_req_ref: ReqId | None = None
    original_text: str = ""
    audit_log: list[AuditEntry] = Field(default_factory=list)
    variants: VariantSpec = Field(default_factory=lambda: ["all"])


class SafetyGoal(StrictModel):
    """Top-level safety requirement derived from one or more hazardous events."""

    id: SafetyGoalId
    code: str = ""
    title: str = Field(min_length=1)
    hazardous_event_refs: list[HazardousEventId] = Field(default_factory=list)
    asil: ASIL = ASIL.QM
    safe_state: str = ""
    ftti_ms: float | None = Field(default=None, gt=0.0)
    approval_status: ApprovalStatus = "draft"
    approver: str = ""
    approved_at: IsoDateTime | None = None
    reviewed_inputs_hash: str | None = None
    source_req_ref: ReqId | None = None
    original_text: str = ""
    req_refs: list[ReqId] = Field(default_factory=list)
    audit_log: list[AuditEntry] = Field(default_factory=list)
    variants: VariantSpec = Field(default_factory=lambda: ["all"])


class FunctionalSafetyRequirement(StrictModel):
    """FSR derived from a safety goal and allocated to architectural elements."""

    id: FunctionalSafetyReqId
    title: str = Field(min_length=1)
    description: str = ""
    safety_goal_ref: SafetyGoalId
    asil: ASIL = ASIL.QM
    allocated_refs: list[str] = Field(default_factory=list)
    req_refs: list[ReqId] = Field(default_factory=list)
    approval_status: ApprovalStatus = "draft"
    variants: VariantSpec = Field(default_factory=lambda: ["all"])


class TechnicalSafetyRequirement(StrictModel):
    """TSR refining an FSR into a technical implementation obligation."""

    id: TechnicalSafetyReqId
    title: str = Field(min_length=1)
    description: str = ""
    fsr_ref: FunctionalSafetyReqId
    asil: ASIL = ASIL.QM
    allocated_refs: list[str] = Field(default_factory=list)
    verification_evidence_refs: list[VerificationEvidenceId] = Field(default_factory=list)
    req_refs: list[ReqId] = Field(default_factory=list)
    approval_status: ApprovalStatus = "draft"
    variants: VariantSpec = Field(default_factory=lambda: ["all"])


class VerificationEvidence(StrictModel):
    """Pointer to an external verification artifact with lifecycle status."""

    id: VerificationEvidenceId
    title: str = Field(min_length=1)
    kind: EvidenceKind
    artifact_ref: str = ""
    owner: str = ""
    status: EvidenceStatus = "draft"
    verified_at: IsoDateTime | None = None
    expires_at: IsoDateTime | None = None
    description: str = ""


# --------------------------------------------------------------------------------------
# ASIL assignment and decomposition (SAF02)
# --------------------------------------------------------------------------------------


class AsilAssignment(StrictModel):
    """Explicit ASIL allocation record distinguishing requirement, responsibility, capability."""

    id: AsilAssignmentId
    entity_ref: str = Field(min_length=1)
    required_asil: ASIL | None = None
    allocated_responsibility: ASIL | None = None
    target_capability: ASIL | None = None
    verified_capability: ASIL | None = None
    decomposition_ref: AsilDecompositionId | None = None
    source_refs: list[str] = Field(default_factory=list)
    manual_lock: bool = False
    waiver_ref: str | None = None
    rationale: str = ""
    approval_status: ApprovalStatus = "draft"
    variants: VariantSpec = Field(default_factory=lambda: ["all"])


class AsilDecomposition(StrictModel):
    """ISO 26262-9 ASIL decomposition, e.g. ``ASIL_B(D) + ASIL_B(D)``; never auto-certified."""

    id: AsilDecompositionId
    parent_ref: str = Field(min_length=1)
    original_asil: ASIL
    decomposition_scheme: str = Field(min_length=1)
    element_refs: list[str] = Field(default_factory=list)
    independence_evidence_ref: VerificationEvidenceId | None = None
    independence_status: IndependenceStatus = "unreviewed"
    waiver_ref: str | None = None
    rationale: str = ""


# --------------------------------------------------------------------------------------
# Safety mechanisms (SAF03)
# --------------------------------------------------------------------------------------


class SafetyMechanism(StrictModel):
    """Project-local safety mechanism instance (deep copy of an optional template)."""

    id: SafetyMechanismId
    code: str = ""
    name: str = Field(min_length=1)
    template_ref: str | None = None
    template_version: str | None = None
    mechanism_type: str = ""
    protected_element_refs: list[str] = Field(default_factory=list)
    failure_mode_ids: list[FailureModeId] = Field(default_factory=list)
    diagnostic_test_interval_ms: float | None = Field(default=None, gt=0.0)
    fault_reaction_time_ms: float | None = Field(default=None, gt=0.0)
    safe_state: str = ""
    diagnostic_coverage_pct: float | None = Field(default=None, ge=0.0, le=100.0)
    owner: str = ""
    variants: VariantSpec = Field(default_factory=lambda: ["all"])
    status: MechanismStatus = "planned"
    evidence_refs: list[VerificationEvidenceId] = Field(default_factory=list)
    original_text: str = ""
    description: str = ""


# --------------------------------------------------------------------------------------
# Dependent failure analysis (SAF05)
# --------------------------------------------------------------------------------------


class CommonCauseGroup(StrictModel):
    """Explicit common-cause group whose members share a dependency of one category."""

    id: CommonCauseGroupId
    name: str = Field(min_length=1)
    category: DfaCategory
    member_refs: list[str] = Field(default_factory=list)
    isolation_evidence_refs: list[VerificationEvidenceId] = Field(default_factory=list)
    independence_status: IndependenceStatus = "unreviewed"
    rationale: str = ""
    variants: VariantSpec = Field(default_factory=lambda: ["all"])


class DfaReview(StrictModel):
    """Reviewer decision on independence of a redundant group or decomposition."""

    id: DfaReviewId
    subject_ref: str = Field(min_length=1)
    category: DfaCategory
    member_refs: list[str] = Field(default_factory=list)
    isolation_evidence_refs: list[VerificationEvidenceId] = Field(default_factory=list)
    independence_status: IndependenceStatus = "unreviewed"
    reviewer: str = ""
    reviewed_at: IsoDateTime | None = None
    rationale: str = ""


# --------------------------------------------------------------------------------------
# FMEDA (SAF06)
# --------------------------------------------------------------------------------------


class FmedaMode(StrictModel):
    """Failure-mode distribution share of an element's total FIT."""

    mode: str = Field(min_length=1)
    distribution_pct: float | None = Field(default=None, ge=0.0, le=100.0)
    classification: FmedaClassification
    mechanism_ref: SafetyMechanismId | None = None
    dc_pct: float | None = Field(default=None, ge=0.0, le=100.0)
    latent_dc_pct: float | None = Field(default=None, ge=0.0, le=100.0)
    diagnostic_interval_ms: float | None = Field(default=None, gt=0.0)
    ftti_ms: float | None = Field(default=None, gt=0.0)
    provenance: FmedaProvenance = "unknown"


class FmedaEntry(StrictModel):
    """FMEDA line for one hardware element (FIT = failures per 1e9 hours)."""

    id: FmedaEntryId
    element_ref: str = Field(min_length=1)
    safety_goal_ref: SafetyGoalId | ReqId | None = None
    total_fit: float | None = Field(default=None, ge=0.0)
    fit_provenance: FmedaProvenance = "unknown"
    failure_modes: list[FmedaMode] = Field(default_factory=list)
    source: str = ""
    variants: VariantSpec = Field(default_factory=lambda: ["all"])


# --------------------------------------------------------------------------------------
# Offline fault scenarios (SAF07)
# --------------------------------------------------------------------------------------


class FaultScenario(StrictModel):
    """Offline fault-injection scenario; FTTI verdict requires an approved FTTI."""

    id: FaultScenarioId
    name: str = Field(min_length=1)
    fault_type: FaultType
    targets: list[str] = Field(default_factory=list)
    approved_ftti_ms: float | None = Field(default=None, gt=0.0)
    expected_safe_state: str = ""
    safety_goal_ref: SafetyGoalId | ReqId | None = None
    description: str = ""
    variants: VariantSpec = Field(default_factory=lambda: ["all"])


class FaultRun(StrictModel):
    """One recorded execution of a fault scenario in simulation or on a bench/HIL."""

    id: FaultRunId
    scenario_ref: FaultScenarioId
    source_kind: FaultSourceKind
    injected_at_ms: float | None = None
    detected_at_ms: float | None = None
    reacted_at_ms: float | None = None
    recovered_at_ms: float | None = None
    trace_artifact_ref: str = ""
    evidence_ref: VerificationEvidenceId | None = None
    variant: str | None = None
    notes: str = ""


class SafetyFile(StrictModel):
    """Allowed top-level structure for YAML files under safety/."""

    fmea_ratings: list[FmeaRating] = Field(default_factory=list)
    item_definitions: list[ItemDefinition] = Field(default_factory=list)
    operational_scenarios: list[OperationalScenario] = Field(default_factory=list)
    hazards: list[Hazard] = Field(default_factory=list)
    hazardous_events: list[HazardousEvent] = Field(default_factory=list)
    safety_goals: list[SafetyGoal] = Field(default_factory=list)
    fsrs: list[FunctionalSafetyRequirement] = Field(default_factory=list)
    tsrs: list[TechnicalSafetyRequirement] = Field(default_factory=list)
    verification_evidences: list[VerificationEvidence] = Field(default_factory=list)
    asil_assignments: list[AsilAssignment] = Field(default_factory=list)
    asil_decompositions: list[AsilDecomposition] = Field(default_factory=list)
    safety_mechanisms: list[SafetyMechanism] = Field(default_factory=list)
    common_cause_groups: list[CommonCauseGroup] = Field(default_factory=list)
    dfa_reviews: list[DfaReview] = Field(default_factory=list)
    fmeda_entries: list[FmedaEntry] = Field(default_factory=list)
    fault_scenarios: list[FaultScenario] = Field(default_factory=list)
    fault_runs: list[FaultRun] = Field(default_factory=list)

    @model_serializer(mode="wrap")
    def _omit_schema_1_4_defaults(self, handler: SerializerFunctionWrapHandler) -> Any:
        return omit_default_fields(self, handler(self), SCHEMA_1_4_SAFETY_COLLECTIONS)


# Collections introduced by Schema 1.4 (everything except legacy fmea_ratings).
SCHEMA_1_4_SAFETY_COLLECTIONS: tuple[str, ...] = (
    "item_definitions",
    "operational_scenarios",
    "hazards",
    "hazardous_events",
    "safety_goals",
    "fsrs",
    "tsrs",
    "verification_evidences",
    "asil_assignments",
    "asil_decompositions",
    "safety_mechanisms",
    "common_cause_groups",
    "dfa_reviews",
    "fmeda_entries",
    "fault_scenarios",
    "fault_runs",
)
# FmeaRating fields introduced by Schema 1.4.
SCHEMA_1_4_FMEA_FIELDS: tuple[str, ...] = (
    "rating_rationale",
    "residual_risk",
    "review_status",
    "actions",
    "history",
)
