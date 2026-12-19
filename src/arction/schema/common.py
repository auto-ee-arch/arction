"""Common types, enums, symbolic ID validators, and base models."""

from __future__ import annotations

import re
from collections.abc import Iterable
from enum import StrEnum
from typing import Annotated, Any

from pydantic import BaseModel, ConfigDict, Field, StringConstraints

STRICT_CONFIG = ConfigDict(
    extra="forbid", frozen=True, populate_by_name=True, allow_inf_nan=False
)


class StrictModel(BaseModel):
    """Base model with strict key checking and immutability."""

    model_config = STRICT_CONFIG


def omit_default_fields(
    model: BaseModel, data: Any, field_names: Iterable[str]
) -> Any:
    """Drop optional fields that still hold their default from a serialized mapping.

    Used for Schema 1.4 additions so that serializers (ALM sync, generators, exporters) never
    emit new keys into Schema 1.2/1.3 files unless a user actually set them (ADR 0039).
    """
    if not isinstance(data, dict):
        return data
    fields = type(model).model_fields
    for name in field_names:
        info = fields.get(name)
        if info is None:
            continue
        key = info.alias or name
        if key not in data and name not in data:
            continue
        if getattr(model, name) == info.get_default(call_default_factory=True):
            data.pop(key, None)
            data.pop(name, None)
    return data


class ASIL(StrEnum):
    """ISO 26262 Automotive Safety Integrity Level with explicit total ordering."""

    QM = "QM"
    ASIL_A = "ASIL_A"
    ASIL_B = "ASIL_B"
    ASIL_C = "ASIL_C"
    ASIL_D = "ASIL_D"

    @property
    def rank(self) -> int:
        return _ASIL_RANK[self]

    def __lt__(self, other: object) -> bool:
        if not isinstance(other, ASIL):
            return NotImplemented
        return self.rank < other.rank

    def __le__(self, other: object) -> bool:
        if not isinstance(other, ASIL):
            return NotImplemented
        return self.rank <= other.rank

    def __gt__(self, other: object) -> bool:
        if not isinstance(other, ASIL):
            return NotImplemented
        return self.rank > other.rank

    def __ge__(self, other: object) -> bool:
        if not isinstance(other, ASIL):
            return NotImplemented
        return self.rank >= other.rank


_ASIL_RANK: dict[ASIL, int] = {
    ASIL.QM: 0,
    ASIL.ASIL_A: 1,
    ASIL.ASIL_B: 2,
    ASIL.ASIL_C: 3,
    ASIL.ASIL_D: 4,
}


class E2EProfile(StrEnum):
    """AUTOSAR E2E protection profile."""

    NONE = "NONE"
    PROFILE_01 = "PROFILE_01"
    PROFILE_04 = "PROFILE_04"
    PROFILE_05 = "PROFILE_05"
    PROFILE_11 = "PROFILE_11"


class SourceLocation(StrictModel):
    """Source file path and 1-indexed line/column location."""

    file: str
    line: int = Field(ge=1)
    column: int = Field(default=1, ge=1)

    def format(self) -> str:
        return f"{self.file}:{self.line}"


# Typed symbolic ID constraints (globally unique within namespace)
_NS_BODY = r"[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*"

ReqId = Annotated[
    str,
    StringConstraints(pattern=r"^(REQ-[A-Z0-9][A-Z0-9_-]*|req:[a-z0-9][a-z0-9._-]*)$"),
]
FunctionId = Annotated[str, StringConstraints(pattern=rf"^fn:{_NS_BODY}$")]
FunctionalChainId = Annotated[str, StringConstraints(pattern=rf"^fc:{_NS_BODY}$")]
CompId = Annotated[str, StringConstraints(pattern=rf"^comp:{_NS_BODY}$")]
PortRef = Annotated[
    str, StringConstraints(pattern=rf"^comp:{_NS_BODY}\.(in|out)\.[a-z][a-z0-9_]*$")
]
SignalId = Annotated[str, StringConstraints(pattern=rf"^sig:{_NS_BODY}$")]
FrameId = Annotated[str, StringConstraints(pattern=rf"^frm:{_NS_BODY}$")]
ServiceId = Annotated[str, StringConstraints(pattern=rf"^svc:{_NS_BODY}$")]
DiagId = Annotated[str, StringConstraints(pattern=rf"^diag:{_NS_BODY}$")]
EcuId = Annotated[str, StringConstraints(pattern=rf"^ecu:{_NS_BODY}$")]
ConnId = Annotated[str, StringConstraints(pattern=rf"^conn:{_NS_BODY}$")]
BusId = Annotated[str, StringConstraints(pattern=rf"^bus:{_NS_BODY}$")]
EthernetLinkId = Annotated[str, StringConstraints(pattern=rf"^link:{_NS_BODY}$")]
PowerId = Annotated[str, StringConstraints(pattern=rf"^pwr:{_NS_BODY}$")]
AllocId = Annotated[str, StringConstraints(pattern=rf"^alloc:{_NS_BODY}$")]
BindingId = Annotated[str, StringConstraints(pattern=rf"^bind:{_NS_BODY}$")]
RoutingId = Annotated[str, StringConstraints(pattern=rf"^route:{_NS_BODY}$")]
PinoutId = Annotated[str, StringConstraints(pattern=rf"^pinout:{_NS_BODY}$")]
StateMachineId = Annotated[str, StringConstraints(pattern=rf"^sm:{_NS_BODY}$")]
StateRef = Annotated[str, StringConstraints(pattern=rf"^sm:{_NS_BODY}::[a-z][a-z0-9_]*$")]
SequenceId = Annotated[str, StringConstraints(pattern=rf"^seq:{_NS_BODY}$")]
TimingId = Annotated[str, StringConstraints(pattern=rf"^tc:{_NS_BODY}$")]
HarnessId = Annotated[str, StringConstraints(pattern=rf"^hrn:{_NS_BODY}$")]
WireId = Annotated[str, StringConstraints(pattern=rf"^wire:{_NS_BODY}$")]
SpliceId = Annotated[str, StringConstraints(pattern=rf"^splice:{_NS_BODY}$")]
InlineConnId = Annotated[str, StringConstraints(pattern=rf"^inl:{_NS_BODY}$")]
FailureModeId = Annotated[
    str, StringConstraints(pattern=r"^fm:[a-z0-9_.:-]+::[a-z][a-z0-9_]*$")
]
Identifier = Annotated[str, StringConstraints(pattern=r"^[a-z][a-z0-9_]*$")]

# Schema 1.4 safety, evidence, and variant-governance namespaces (ADR 0039). These
# prefixes never collide with existing namespaces; `sm:` remains reserved for
# StateMachineId, so safety mechanisms use `smech:`.
ItemDefinitionId = Annotated[str, StringConstraints(pattern=rf"^item:{_NS_BODY}$")]
OperationalScenarioId = Annotated[str, StringConstraints(pattern=rf"^scen:{_NS_BODY}$")]
HazardId = Annotated[str, StringConstraints(pattern=rf"^haz:{_NS_BODY}$")]
HazardousEventId = Annotated[str, StringConstraints(pattern=rf"^he:{_NS_BODY}$")]
SafetyGoalId = Annotated[str, StringConstraints(pattern=rf"^sg:{_NS_BODY}$")]
FunctionalSafetyReqId = Annotated[str, StringConstraints(pattern=rf"^fsr:{_NS_BODY}$")]
TechnicalSafetyReqId = Annotated[str, StringConstraints(pattern=rf"^tsr:{_NS_BODY}$")]
SafetyMechanismId = Annotated[str, StringConstraints(pattern=rf"^smech:{_NS_BODY}$")]
CommonCauseGroupId = Annotated[str, StringConstraints(pattern=rf"^ccf:{_NS_BODY}$")]
FmedaEntryId = Annotated[str, StringConstraints(pattern=rf"^fmeda:{_NS_BODY}$")]
FaultScenarioId = Annotated[str, StringConstraints(pattern=rf"^fsc:{_NS_BODY}$")]
VerificationEvidenceId = Annotated[str, StringConstraints(pattern=rf"^evid:{_NS_BODY}$")]
FmeaActionId = Annotated[str, StringConstraints(pattern=rf"^act:{_NS_BODY}$")]
FeatureConstraintId = Annotated[str, StringConstraints(pattern=rf"^fcon:{_NS_BODY}$")]
# Record-level handles so every Schema 1.4 collection row is addressable by Studio.
FaultRunId = Annotated[str, StringConstraints(pattern=rf"^frun:{_NS_BODY}$")]
DfaReviewId = Annotated[str, StringConstraints(pattern=rf"^dfa:{_NS_BODY}$")]
AsilAssignmentId = Annotated[str, StringConstraints(pattern=rf"^asg:{_NS_BODY}$")]
AsilDecompositionId = Annotated[str, StringConstraints(pattern=rf"^adec:{_NS_BODY}$")]

# Schema 1.5 communication, SOA, Ethernet QoS, diagnostics, and cybersecurity namespaces (ADR 0044).
PduId = Annotated[str, StringConstraints(pattern=rf"^pdu:{_NS_BODY}$")]
NmClusterId = Annotated[str, StringConstraints(pattern=rf"^nm:{_NS_BODY}$")]
ServiceInstanceId = Annotated[str, StringConstraints(pattern=rf"^svci:{_NS_BODY}$")]
ServiceEndpointId = Annotated[str, StringConstraints(pattern=rf"^ep:{_NS_BODY}$")]
EthernetFlowId = Annotated[str, StringConstraints(pattern=rf"^ethflow:{_NS_BODY}$")]
DiagnosticServiceId = Annotated[str, StringConstraints(pattern=rf"^uds:{_NS_BODY}$")]
DiagnosticPathId = Annotated[str, StringConstraints(pattern=rf"^dpath:{_NS_BODY}$")]
SecurityZoneId = Annotated[str, StringConstraints(pattern=rf"^szone:{_NS_BODY}$")]
TrustBoundaryId = Annotated[str, StringConstraints(pattern=rf"^tbound:{_NS_BODY}$")]
SecurityAccessRuleId = Annotated[str, StringConstraints(pattern=rf"^srule:{_NS_BODY}$")]
CyberAssetId = Annotated[str, StringConstraints(pattern=rf"^asset:{_NS_BODY}$")]
SecurityDataFlowId = Annotated[str, StringConstraints(pattern=rf"^dflow:{_NS_BODY}$")]
ThreatScenarioId = Annotated[str, StringConstraints(pattern=rf"^threat:{_NS_BODY}$")]
CybersecurityGoalId = Annotated[str, StringConstraints(pattern=rf"^csg:{_NS_BODY}$")]
SecurityControlId = Annotated[str, StringConstraints(pattern=rf"^sctrl:{_NS_BODY}$")]
IdpsPipelineId = Annotated[str, StringConstraints(pattern=rf"^idps:{_NS_BODY}$")]

# Schema 1.6 BOM catalog and offline OTA campaign namespaces (ADR 0049, ADR 0052, ADR 0053).
BomItemId = Annotated[str, StringConstraints(pattern=rf"^bom:{_NS_BODY}$")]
OtaCampaignId = Annotated[str, StringConstraints(pattern=rf"^ota:{_NS_BODY}$")]

SafetyGoalRef = ReqId | SafetyGoalId

InterfaceRef = SignalId | ServiceId
VariantSpec = str | list[str]

PORT_REF_RE = re.compile(
    r"^(comp:[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*)\.(in|out)\.([a-z][a-z0-9_]*)$"
)
STATE_REF_RE = re.compile(r"^(sm:[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*)::([a-z][a-z0-9_]*)$")


def parse_port_ref(port_ref: str) -> tuple[str, str, str]:
    """Split a PortRef into (component_id, direction, port_name)."""
    match = PORT_REF_RE.match(port_ref)
    if not match:
        raise ValueError(f"Invalid PortRef format: {port_ref!r}")
    return match.group(1), match.group(2), match.group(3)


def parse_state_ref(state_ref: str) -> tuple[str, str]:
    """Split a StateRef into (state_machine_id, state_name)."""
    match = STATE_REF_RE.match(state_ref)
    if not match:
        raise ValueError(f"Invalid StateRef format: {state_ref!r}")
    return match.group(1), match.group(2)


class BaseEntity(StrictModel):
    """Common metadata header shared by all Arction entities."""

    id: str
    name: str = Field(min_length=1)
    description: str = ""
    asil: ASIL = ASIL.QM
    req_refs: list[ReqId] = Field(default_factory=list)
    variants: VariantSpec = Field(default_factory=lambda: ["all"])
    tags: list[str] = Field(default_factory=list)
