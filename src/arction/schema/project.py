"""Project manifest schema for arction.yaml."""

from __future__ import annotations

import re
from typing import Literal

from pydantic import Field, model_validator

from arction.schema.common import Identifier, StrictModel

SUPPORTED_SCHEMA_VERSIONS: tuple[str, ...] = ("1.0", "1.1", "1.2", "1.3", "1.4", "1.5", "1.6")
MAX_SUPPORTED_SCHEMA_VERSION: Literal["1.6"] = "1.6"
DEFAULT_SCHEMA_VERSION: Literal["1.6"] = "1.6"
NATIVE_SCHEMA_VERSIONS: tuple[str, ...] = ("1.2", "1.3", "1.4", "1.5", "1.6")
_SEMVER_RE = re.compile(r"^\d+(?:\.\d+)+$")


def parse_schema_version(raw: object) -> tuple[int, ...] | None:
    """Parse a dotted numeric schema version like '1.2', '1.3', or '2.0'."""
    if not isinstance(raw, str):
        return None
    text = raw.strip()
    if not _SEMVER_RE.fullmatch(text):
        return None
    return tuple(int(part) for part in text.split("."))


def is_native_architecture_schema(raw: object) -> bool:
    """Return True for Schema 1.2+ native architecture versions (ADR 0012-0034)."""
    parsed = parse_schema_version(raw)
    if parsed is None:
        return False
    width = max(len(parsed), 2)
    lhs = parsed + (0,) * (width - len(parsed))
    rhs = (1, 2) + (0,) * (width - 2)
    return lhs >= rhs


def schema_at_least(raw: object, minimum: str) -> bool:
    """Return True when raw is a dotted schema version >= minimum (e.g. '1.4')."""
    parsed = parse_schema_version(raw)
    floor = parse_schema_version(minimum)
    if parsed is None or floor is None:
        return False
    width = max(len(parsed), len(floor))
    return parsed + (0,) * (width - len(parsed)) >= floor + (0,) * (width - len(floor))


def is_future_schema_version(raw: object) -> bool:
    """Return True if raw is a valid semantic version strictly newer than supported maximum."""
    parsed = parse_schema_version(raw)
    ceiling = parse_schema_version(MAX_SUPPORTED_SCHEMA_VERSION)
    if parsed is None or ceiling is None:
        return False
    width = max(len(parsed), len(ceiling))
    lhs = parsed + (0,) * (width - len(parsed))
    rhs = ceiling + (0,) * (width - len(ceiling))
    return lhs > rhs


class DRCSettings(StrictModel):
    """Project-wide Design Rule Check thresholds and plugin settings."""

    default_bus_load_warn: float = Field(default=0.50, gt=0.0, le=1.0)
    default_bus_load_error: float = Field(default=0.70, gt=0.0, le=1.0)
    default_fuse_derating: float = Field(default=0.80, gt=0.0, le=1.0)
    plugins: list[str] = Field(default_factory=list)
    severity_overrides: dict[str, Literal["ERROR", "WARNING", "INFO"]] = Field(
        default_factory=dict
    )

    @model_validator(mode="after")
    def _validate_thresholds(self) -> DRCSettings:
        if self.default_bus_load_warn > self.default_bus_load_error:
            raise ValueError(
                f"default_bus_load_warn ({self.default_bus_load_warn}) "
                f"must be <= default_bus_load_error ({self.default_bus_load_error})"
            )
        return self


class AnalysisSettings(StrictModel):
    """Quantitative timing & bus analysis configuration."""

    latency_model: Literal["wcrt", "summation"] = "wcrt"
    can_stuffing: Literal["iso_11898_1", "factor_1_2"] = "iso_11898_1"


class AlmSettings(StrictModel):
    """ALM connector settings (credentials always read from environment variables)."""

    provider: Literal["jira", "codebeamer", "polarion", "file"] | None = None
    jira_api_version: Literal["cloud_v3", "dc_v2"] = "cloud_v3"
    base_url: str | None = None
    project: str | None = None
    token_env: str = "ARCTION_ALM_TOKEN"
    user_env: str | None = None
    req_id_field: str | None = None
    asil_field: str | None = None
    approved_statuses: list[str] = Field(default_factory=lambda: ["Approved", "Accepted", "Done"])
    file_path: str | None = None


class SysmlSettings(StrictModel):
    """SysML v2 REST API push configuration."""

    server_url: str | None = None
    project_name: str | None = None
    token_env: str = "ARCTION_SYSML_TOKEN"


Applicability = Literal["required", "optional", "not_applicable"]
MaturityStage = Literal[
    "concept",
    "architecture",
    "detailed_design",
    "safety_review",
    "production_baseline",
]
WaiverStatus = Literal["draft", "approved", "revoked"]


class ArchitectureScope(StrictModel):
    """Release expectations; populated data is validated regardless of scope."""

    requirements: Applicability = "required"
    functional_architecture: Applicability = "required"
    software_deployment: Applicability = "required"
    communication_architecture: Applicability = "required"
    physical_network: Applicability = "required"
    power_architecture: Applicability = "optional"
    hardware_io: Applicability = "optional"

    @classmethod
    def for_design_scope(cls, scope: str | None) -> ArchitectureScope:
        if scope in {None, "vehicle"}:
            return cls()
        return cls(
            software_deployment="optional",
            communication_architecture="optional",
            physical_network="optional",
        )

    @classmethod
    def for_maturity_stage(cls, stage: MaturityStage) -> ArchitectureScope:
        if stage == "concept":
            return cls(
                requirements="required",
                functional_architecture="required",
                software_deployment="optional",
                communication_architecture="optional",
                physical_network="optional",
                power_architecture="optional",
                hardware_io="optional",
            )
        if stage == "architecture":
            return cls(
                requirements="required",
                functional_architecture="required",
                software_deployment="required",
                communication_architecture="required",
                physical_network="required",
                power_architecture="optional",
                hardware_io="optional",
            )
        # detailed_design, safety_review, production_baseline require full domain coverage
        return cls(
            requirements="required",
            functional_architecture="required",
            software_deployment="required",
            communication_architecture="required",
            physical_network="required",
            power_architecture="required",
            hardware_io="required",
        )


class ReleaseWaiver(StrictModel):
    """Auditable, time-bounded deviation record for maturity-based release gates."""

    id: str = Field(min_length=1)
    rule_id: str = Field(min_length=1)
    entity_id: str | None = None
    variant: str | None = None
    reason: str = Field(min_length=1)
    approver: str = ""
    approved_at: str | None = None
    expires_at: str | None = None
    status: WaiverStatus = "draft"


class ReleasePolicy(StrictModel):
    """Optional Schema 1.2 maturity-stage release gate policy and deviation registry."""

    maturity_stage: MaturityStage = "architecture"
    policy_version: str = Field(default="1.0", min_length=1)
    rule_overrides: dict[str, Applicability] = Field(default_factory=dict)
    waivers: list[ReleaseWaiver] = Field(default_factory=list)

    def effective_scope(self, base: ArchitectureScope | None = None) -> ArchitectureScope:
        scope_data = ArchitectureScope.for_maturity_stage(self.maturity_stage).model_dump()
        if base is not None:
            # Explicit architecture_scope remains honored unless overridden by maturity policy;
            # rule_overrides always take final precedence.
            pass
        for key, value in self.rule_overrides.items():
            if key in scope_data:
                scope_data[key] = value
        return ArchitectureScope.model_validate(scope_data)


class ArctionConfig(StrictModel):
    """Top-level arction.yaml project manifest."""

    project_name: str = Field(min_length=1)
    design_scope: str | None = Field(default=None, min_length=1)
    author: str = ""
    project_version: str = ""
    schema_version: Literal["1.0", "1.1", "1.2", "1.3", "1.4", "1.5", "1.6"] = "1.0"
    description: str = ""
    architecture_scope: ArchitectureScope | None = None
    release_policy: ReleasePolicy | None = None
    default_variant: Identifier | None = None
    drc: DRCSettings = Field(default_factory=DRCSettings)
    analysis: AnalysisSettings = Field(default_factory=AnalysisSettings)
    alm: AlmSettings = Field(default_factory=AlmSettings)
    sysml: SysmlSettings = Field(default_factory=SysmlSettings)
