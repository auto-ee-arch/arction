"""Requirements stub layer schema (requirements/)."""

from __future__ import annotations

from typing import Literal

from pydantic import Field

from arction.schema.common import ASIL, ReqId, StrictModel, VariantSpec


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


class RequirementsFile(StrictModel):
    """Allowed top-level structure for YAML files under requirements/."""

    requirements: list[RequirementStub] = Field(default_factory=list)
