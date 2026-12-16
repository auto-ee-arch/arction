"""Architecture-level power and hardware I/O models, independent of pinout and wiring."""

from __future__ import annotations

from enum import StrEnum
from typing import Annotated

from pydantic import Field, model_validator

from arction.schema.common import (
    AllocId,
    BaseEntity,
    EcuId,
    Identifier,
    PortRef,
    PowerId,
    StrictModel,
)

Watts = Annotated[float, Field(ge=0)]
Positive = Annotated[float, Field(gt=0)]


class PowerConsumption(StrictModel):
    """Independent loads in watts; omitted values remain unknown."""

    typical_w: Watts | None = None
    peak_w: Watts | None = None
    sleep_w: Watts | None = None
    operating_modes: dict[Identifier, Watts] = Field(default_factory=dict)

    def demand(self, mode: str) -> float | None:
        if mode == "typical":
            return self.typical_w
        if mode == "peak":
            return self.peak_w
        if mode == "sleep":
            return self.sleep_w
        return self.operating_modes.get(mode)


class PowerFeed(StrictModel):
    """A normalized supply path through one source, domain, and channel."""

    ecu_ref: EcuId
    source_ref: PowerId
    domain_ref: PowerId
    channel_ref: PowerId
    voltage_v: Positive
    nominal_voltage_v: Positive
    channel_capacity_w: Positive
    input_capacity_w: Positive
    domain_capacity_w: Positive | None = None
    upstream_domains: dict[PowerId, Positive | None] = Field(default_factory=dict)
    source_capacity_w: Positive | None = None
    priority: int = Field(default=0, ge=0)


class ChannelType(StrEnum):
    DI = "DI"
    DO = "DO"
    AI = "AI"
    AO = "AO"
    PWM = "PWM"
    FREQUENCY = "frequency"
    CAPTURE = "capture"
    HIGH_SIDE = "high_side"
    LOW_SIDE = "low_side"

    @property
    def direction(self) -> str:
        if self in {self.DI, self.AI, self.FREQUENCY, self.CAPTURE}:
            return "in"
        return "out"


class HardwareChannel(StrictModel):
    """An ECU-local resource, exclusive unless capacity is explicitly increased."""

    name: Identifier
    channel_type: ChannelType
    capacity: int = Field(default=1, ge=1)


class IOAllocation(BaseEntity):
    """Bind a logical hardware-facing port to one ECU resource."""

    id: AllocId
    name: str = ""
    port_ref: PortRef
    ecu_ref: EcuId
    channel: Identifier
    channel_type: ChannelType

    @model_validator(mode="after")
    def _default_name(self) -> IOAllocation:
        if not self.name.strip():
            object.__setattr__(self, "name", f"{self.port_ref} -> {self.ecu_ref}.{self.channel}")
        return self
