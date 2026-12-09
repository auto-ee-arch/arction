"""Variant management layer schema (variants/)."""

from __future__ import annotations

from typing import Literal

from pydantic import Field, model_validator

from arction.schema.common import Identifier, StrictModel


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


class VariantsFile(StrictModel):
    """Allowed top-level structure for YAML files under variants/."""

    features: list[FeatureFlag] = Field(default_factory=list)
    variants: list[VehicleVariant] = Field(default_factory=list)
