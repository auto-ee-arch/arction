"""Requirements stub layer schema (requirements/)."""

from __future__ import annotations

from typing import Any, Literal

from pydantic import Field, SerializerFunctionWrapHandler, model_serializer

from arction.schema.common import ASIL, ReqId, StrictModel, VariantSpec, omit_default_fields

SCHEMA_1_4_REQUIREMENT_FIELDS: tuple[str, ...] = (
    "version",
    "acceptance_criteria",
    "suspect_review",
    "suspect_reason",
    "content_hash",
)


class RequirementStub(StrictModel):
    """Local requirement stub for ASPICE/ISO 26262 bidirectional traceability."""

    id: ReqId
    title: str = Field(min_length=1)
    kind: str | None = Field(default=None, min_length=1)
    parent_ref: ReqId | None = None
    description: str = ""
    asil: ASIL = ASIL.QM
    source: str = "local"
    status: Literal["draft", "approved", "deprecated"] = "approved"
    variants: VariantSpec = Field(default_factory=lambda: ["all"])
    tags: list[str] = Field(default_factory=list)
    # Schema 1.4 requirement governance (ADR 0042). All optional.
    version: str = Field(default="1.0", min_length=1)
    acceptance_criteria: list[str] = Field(default_factory=list)
    suspect_review: bool = False
    suspect_reason: str | None = None
    content_hash: str | None = None

    @model_serializer(mode="wrap")
    def _omit_schema_1_4_defaults(self, handler: SerializerFunctionWrapHandler) -> Any:
        return omit_default_fields(self, handler(self), SCHEMA_1_4_REQUIREMENT_FIELDS)


class RequirementsFile(StrictModel):
    """Allowed top-level structure for YAML files under requirements/."""

    requirements: list[RequirementStub] = Field(default_factory=list)
