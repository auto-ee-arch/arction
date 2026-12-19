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

SCHEMA_1_6_REQUIREMENT_FIELDS: tuple[str, ...] = (
    "external_id",
    "external_source",
    "external_type",
    "external_enum_values",
    "external_relations",
    "external_deleted",
)


class ExternalReqLink(StrictModel):
    """External ReqIF 1.2 SPEC-RELATION link preserved on a RequirementStub (Schema 1.6)."""

    relation_type: str = Field(min_length=1)
    target_external_id: str = Field(min_length=1)
    target_req_ref: ReqId | None = None
    external_relation_id: str | None = None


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
    # Schema 1.6 external ReqIF 1.2 provenance (ADR 0051). All optional.
    external_id: str | None = None
    external_source: str | None = None
    external_type: str | None = None
    external_enum_values: dict[str, str] = Field(default_factory=dict)
    external_relations: list[ExternalReqLink] = Field(default_factory=list)
    external_deleted: bool = False

    @model_serializer(mode="wrap")
    def _omit_schema_1_4_defaults(self, handler: SerializerFunctionWrapHandler) -> Any:
        return omit_default_fields(
            self,
            handler(self),
            (*SCHEMA_1_4_REQUIREMENT_FIELDS, *SCHEMA_1_6_REQUIREMENT_FIELDS),
        )


class RequirementsFile(StrictModel):
    """Allowed top-level structure for YAML files under requirements/."""

    requirements: list[RequirementStub] = Field(default_factory=list)
