"""Variant management layer schema (variants/)."""

from __future__ import annotations

from typing import Any, Literal

from pydantic import Field, SerializerFunctionWrapHandler, model_serializer, model_validator

from arction.schema.common import (
    FeatureConstraintId,
    Identifier,
    StrictModel,
    VariantSpec,
    omit_default_fields,
)


class FeatureFlag(StrictModel):
    """Platform-level boolean or enum feature option for 150% architecture modeling."""

    id: Identifier
    type: Literal["bool", "enum"]
    values: list[str] | None = None
    default: bool | str
    description: str = ""

    @model_validator(mode="after")
    def _validate_flag(self) -> FeatureFlag:
        if self.type == "bool":
            if self.values is not None:
                raise ValueError(f"Boolean feature flag '{self.id}' must not declare 'values'")
            if not isinstance(self.default, bool):
                raise ValueError(
                    f"Boolean feature flag '{self.id}' default must be bool, got {self.default!r}"
                )
        else:
            if not self.values:
                raise ValueError(f"Enum feature flag '{self.id}' must declare non-empty 'values'")
            if not isinstance(self.default, str) or self.default not in self.values:
                raise ValueError(
                    f"Enum feature flag '{self.id}' default {self.default!r} "
                    f"must be one of {self.values}"
                )
        return self


class VehicleVariant(StrictModel):
    """Concrete 100% vehicle SKU/trim resolving feature flags."""

    id: Identifier
    name: str = Field(min_length=1)
    description: str = ""
    features: dict[Identifier, bool | str] = Field(default_factory=dict)
    # Schema 1.4 (ADR 0043): inherit resolved feature bindings from a parent variant and
    # override only the keys listed in ``features``.
    extends: Identifier | None = None

    @model_serializer(mode="wrap")
    def _omit_schema_1_4_defaults(self, handler: SerializerFunctionWrapHandler) -> Any:
        return omit_default_fields(self, handler(self), ("extends",))


FeatureConstraintKind = Literal["requires", "excludes", "implies", "custom_expr"]


class FeatureConstraint(StrictModel):
    """Declarative product-line rule evaluated against every concrete variant (DRC-VAR-001).

    - ``requires`` / ``implies``: whenever ``when`` holds, ``target`` must hold.
    - ``excludes``: ``when`` and ``target`` must never hold together.
    - ``custom_expr``: ``when`` must hold for every variant (``target`` omitted).
    """

    id: FeatureConstraintId
    kind: FeatureConstraintKind
    when: VariantSpec
    target: VariantSpec | None = None
    reason: str = Field(min_length=1)

    @model_validator(mode="after")
    def _validate_target(self) -> FeatureConstraint:
        if self.kind == "custom_expr":
            if self.target is not None:
                raise ValueError(
                    f"Feature constraint '{self.id}' of kind custom_expr must not declare target"
                )
        elif self.target is None:
            raise ValueError(f"Feature constraint '{self.id}' of kind {self.kind} needs a target")
        return self


class VariantsFile(StrictModel):
    """Allowed top-level structure for YAML files under variants/."""

    features: list[FeatureFlag] = Field(default_factory=list)
    variants: list[VehicleVariant] = Field(default_factory=list)
    constraints: list[FeatureConstraint] = Field(default_factory=list)

    @model_serializer(mode="wrap")
    def _omit_schema_1_4_defaults(self, handler: SerializerFunctionWrapHandler) -> Any:
        return omit_default_fields(self, handler(self), ("constraints",))
