"""Cybersecurity & IDPS layer schema (security/, Schema 1.5, ADR 0044 & ADR 0047).

ISO/SAE 21434 cybersecurity entities are physically and semantically isolated
from ISO 26262 functional safety (`safety/` and `ASIL`). Cybersecurity assurance
levels use `CyberAssuranceLevel` (`QM_CYBER`, `CAL1`-`CAL4`) rather than `ASIL`.
"""

from __future__ import annotations

from typing import Any, Literal

from pydantic import (
    Field,
    SerializerFunctionWrapHandler,
    field_validator,
    model_serializer,
    model_validator,
)

from arction.schema.common import (
    BusId,
    CyberAssetId,
    CybersecurityGoalId,
    DiagnosticPathId,
    EcuId,
    Identifier,
    IdpsPipelineId,
    OtaCampaignId,
    ReqId,
    SecurityAccessRuleId,
    SecurityControlId,
    SecurityDataFlowId,
    SecurityZoneId,
    SequenceId,
    StateMachineId,
    StrictModel,
    ThreatScenarioId,
    TrustBoundaryId,
    VariantSpec,
    VerificationEvidenceId,
    omit_default_fields,
)

CyberAssuranceLevel = Literal["QM_CYBER", "CAL1", "CAL2", "CAL3", "CAL4"]
TrustLevel = Literal["untrusted", "low", "medium", "high", "critical"]
SecurityProperty = Literal["confidentiality", "integrity", "availability", "authenticity"]
SecurityAccessAction = Literal["allow", "deny"]
ImpactRating = Literal["negligible", "moderate", "major", "severe"]
FeasibilityRating = Literal["very_low", "low", "medium", "high"]
CyberRiskLevel = Literal["QM_CYBER", "low", "medium", "high", "critical"]
SecurityControlType = Literal[
    "authentication",
    "encryption",
    "firewall",
    "ids",
    "mac",
    "access_control",
    "secure_boot",
]
SecurityControlStatus = Literal["planned", "implemented", "verified"]


def _normalize_port_or_can_id(value: object) -> str | None:
    if value is None:
        return None
    if isinstance(value, bool):
        raise ValueError("port_or_can_id cannot be a boolean")
    if isinstance(value, int):
        return str(value)
    if isinstance(value, str):
        text = value.strip()
        return text or None
    raise ValueError(f"Invalid port_or_can_id: {value!r}")


class SecurityEntity(StrictModel):
    """Common metadata header for ISO/SAE 21434 security entities (no ISO 26262 ASIL)."""

    id: str
    name: str = ""
    description: str = ""
    req_refs: list[ReqId] = Field(default_factory=list)
    variants: VariantSpec = Field(default_factory=lambda: ["all"])
    tags: list[str] = Field(default_factory=list)

    @model_validator(mode="after")
    def _default_security_name(self) -> SecurityEntity:
        if not self.name:
            object.__setattr__(self, "name", self.id.split(".")[-1])
        return self


class SecurityZone(SecurityEntity):
    """Logical cybersecurity trust zone grouping ECUs and buses."""

    id: SecurityZoneId
    ecu_refs: list[EcuId] = Field(default_factory=list)
    bus_refs: list[BusId] = Field(default_factory=list)
    trust_level: TrustLevel = "medium"


class TrustBoundary(SecurityEntity):
    """Explicit security perimeter between two security zones enforced by gateways."""

    id: TrustBoundaryId
    zone_a_ref: SecurityZoneId
    zone_b_ref: SecurityZoneId
    gateway_ecu_refs: list[EcuId] = Field(default_factory=list)

    @model_validator(mode="after")
    def _distinct_zones(self) -> TrustBoundary:
        if self.zone_a_ref == self.zone_b_ref:
            raise ValueError(
                f"TrustBoundary '{self.id}' zone_a_ref and zone_b_ref must be distinct"
            )
        return self


class SecurityAccessRule(SecurityEntity):
    """Declarative cross-zone firewall / access control policy rule."""

    id: SecurityAccessRuleId
    source_zone_ref: SecurityZoneId
    target_zone_ref: SecurityZoneId
    protocol: str = Field(min_length=1)
    port_or_can_id: str | None = None
    action: SecurityAccessAction
    priority: int = Field(default=100, ge=0)
    boundary_ref: TrustBoundaryId | None = None

    @field_validator("port_or_can_id", mode="before")
    @classmethod
    def _coerce_port_or_can_id(cls, value: object) -> str | None:
        return _normalize_port_or_can_id(value)


class CyberAsset(SecurityEntity):
    """Protected asset with CIA+A security properties and CAL rating."""

    id: CyberAssetId
    target_entity_refs: list[str] = Field(default_factory=list)
    security_properties: list[SecurityProperty] = Field(default_factory=list)
    cal_level: CyberAssuranceLevel = "CAL1"


class SecurityDataFlow(SecurityEntity):
    """Tracked security-relevant data flow across zones and buses.

    `e2e_only=True` marks a flow that relies only on AUTOSAR E2E CRC/Counter
    without cryptographic authentication (`DRC-SEC-001` / `SEC01-AC4`).
    """

    id: SecurityDataFlowId
    source_ref: str = Field(min_length=1)
    target_ref: str = Field(min_length=1)
    asset_refs: list[CyberAssetId] = Field(default_factory=list)
    bus_refs: list[BusId] = Field(default_factory=list)
    protocol: str = ""
    port_or_can_id: str | None = None
    auth_control_refs: list[SecurityControlId] = Field(default_factory=list)
    e2e_only: bool = False

    @field_validator("port_or_can_id", mode="before")
    @classmethod
    def _coerce_port_or_can_id(cls, value: object) -> str | None:
        return _normalize_port_or_can_id(value)


class ThreatScenario(SecurityEntity):
    """ISO/SAE 21434 TARA threat scenario targeting one or more cyber assets."""

    id: ThreatScenarioId
    asset_refs: list[CyberAssetId] = Field(default_factory=list)
    attack_vector: str = Field(min_length=1)
    impact_rating: ImpactRating = "moderate"
    feasibility_rating: FeasibilityRating = "medium"
    risk_level: CyberRiskLevel = "medium"
    cal_level: CyberAssuranceLevel = "CAL1"


class CybersecurityGoal(SecurityEntity):
    """High-level cybersecurity goal mitigating threat scenarios via security controls."""

    id: CybersecurityGoalId
    threat_refs: list[ThreatScenarioId] = Field(default_factory=list)
    cal_level: CyberAssuranceLevel = "CAL1"
    control_refs: list[SecurityControlId] = Field(default_factory=list)
    evidence_refs: list[VerificationEvidenceId] = Field(default_factory=list)


class SecurityControl(SecurityEntity):
    """Cryptographic, network, or host security control protecting architecture elements."""

    id: SecurityControlId
    control_type: SecurityControlType
    protected_refs: list[str] = Field(default_factory=list)
    evidence_refs: list[VerificationEvidenceId] = Field(default_factory=list)
    status: SecurityControlStatus = "planned"


class IdpsPipeline(SecurityEntity):
    """Intrusion Detection and Prevention event reporting and upload pipeline."""

    id: IdpsPipelineId
    sensor_ecu_refs: list[EcuId] = Field(default_factory=list)
    correlator_ecu_ref: EcuId | None = None
    upload_ecu_ref: EcuId | None = None
    event_flow_refs: list[SecurityDataFlowId] = Field(default_factory=list)
    upload_flow_refs: list[SecurityDataFlowId] = Field(default_factory=list)
    asset_refs: list[CyberAssetId] = Field(default_factory=list)


class OtaPackage(StrictModel):
    """Single target ECU software package inside an offline OTA campaign (Schema 1.6, ADR 0053)."""

    target_ecu_ref: EcuId
    target_version: str = Field(min_length=1)
    depends_on_ecu_refs: list[EcuId] = Field(default_factory=list)
    rollback_supported: bool = True
    power_loss_recovery_state: Identifier | None = None
    signature_control_ref: SecurityControlId | None = None


class OtaTransitionCondition(StrictModel):
    """Precondition and diagnostic interlock guard for an OTA state transition (Schema 1.6)."""

    from_state: Identifier
    to_state: Identifier
    requires_park_confirmed: bool = False
    requires_driver_consent: bool = False
    blocks_if_diag_active: bool = False
    evidence_refs: list[VerificationEvidenceId] = Field(default_factory=list)


class OtaCampaign(SecurityEntity):
    """Offline OTA orchestration campaign reusing StateMachine, Sequence, and DiagnosticPath."""

    id: OtaCampaignId
    master_ecu_ref: EcuId
    downloader_ecu_ref: EcuId
    state_machine_ref: StateMachineId
    sequence_ref: SequenceId | None = None
    diagnostic_interlock_path_refs: list[DiagnosticPathId] = Field(default_factory=list)
    packages: list[OtaPackage] = Field(default_factory=list)
    transition_conditions: list[OtaTransitionCondition] = Field(default_factory=list)


SCHEMA_1_6_SECURITY_COLLECTIONS: tuple[str, ...] = ("ota_campaigns",)


class SecurityFile(StrictModel):
    """Allowed top-level structure for YAML files under security/ (Schema 1.5-1.6)."""

    security_zones: list[SecurityZone] = Field(default_factory=list)
    trust_boundaries: list[TrustBoundary] = Field(default_factory=list)
    access_rules: list[SecurityAccessRule] = Field(default_factory=list)
    cyber_assets: list[CyberAsset] = Field(default_factory=list)
    security_data_flows: list[SecurityDataFlow] = Field(default_factory=list)
    threat_scenarios: list[ThreatScenario] = Field(default_factory=list)
    cybersecurity_goals: list[CybersecurityGoal] = Field(default_factory=list)
    security_controls: list[SecurityControl] = Field(default_factory=list)
    idps_pipelines: list[IdpsPipeline] = Field(default_factory=list)
    ota_campaigns: list[OtaCampaign] = Field(default_factory=list)

    @model_serializer(mode="wrap")
    def _omit_schema_1_6_defaults(self, handler: SerializerFunctionWrapHandler) -> Any:
        return omit_default_fields(self, handler(self), SCHEMA_1_6_SECURITY_COLLECTIONS)


SCHEMA_1_5_SECURITY_COLLECTIONS: tuple[str, ...] = (
    "security_zones",
    "trust_boundaries",
    "access_rules",
    "cyber_assets",
    "security_data_flows",
    "threat_scenarios",
    "cybersecurity_goals",
    "security_controls",
    "idps_pipelines",
)
