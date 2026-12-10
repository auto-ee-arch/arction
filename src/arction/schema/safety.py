"""Safety analysis overlay schema (safety/ — reviewer-maintained FMEA S/O/D ratings)."""

from __future__ import annotations

from typing import Literal

from pydantic import Field

from arction.schema.common import FailureModeId, StrictModel

FmeaActionStatus = Literal["open", "in_progress", "closed"]


class FmeaRating(StrictModel):
    """Human-maintained Severity/Occurrence/Detection ratings for a generated failure mode."""

    failure_mode_id: FailureModeId
    severity: int = Field(ge=1, le=10)
    occurrence: int = Field(ge=1, le=10)
    detection: int = Field(ge=1, le=10)
    recommended_action: str = ""
    owner: str = ""
    status: FmeaActionStatus = "open"

    @property
    def rpn(self) -> int:
        return self.severity * self.occurrence * self.detection


class SafetyFile(StrictModel):
    """Allowed top-level structure for YAML files under safety/."""

    fmea_ratings: list[FmeaRating] = Field(default_factory=list)
