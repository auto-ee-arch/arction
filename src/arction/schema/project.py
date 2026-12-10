"""Project manifest schema for arction.yaml."""

from __future__ import annotations

from typing import Literal

from pydantic import Field, model_validator

from arction.schema.common import Identifier, StrictModel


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


class ArctionConfig(StrictModel):
    """Top-level arction.yaml project manifest."""

    project_name: str = Field(min_length=1)
    schema_version: Literal["1.0"] = "1.0"
    description: str = ""
    default_variant: Identifier | None = None
    drc: DRCSettings = Field(default_factory=DRCSettings)
