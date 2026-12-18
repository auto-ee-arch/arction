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


class PowerModeBreakdown(StrictModel):
    """Separated control electronics vs. actuation wattage for a single operating mode."""

    control_w: Watts = 0.0
    actuation_w: Watts = 0.0

    @property
    def total_w(self) -> float:
        return self.control_w + self.actuation_w


class PowerConsumption(StrictModel):
    """Independent loads in watts; omitted values remain unknown."""

    typical_w: Watts | None = None
    peak_w: Watts | None = None
    sleep_w: Watts | None = None
    operating_modes: dict[Identifier, Watts] = Field(default_factory=dict)
    control_w: Watts | None = None
    actuation_w: Watts | None = None
    mode_breakdowns: dict[Identifier, PowerModeBreakdown] = Field(default_factory=dict)

    def demand(self, mode: str) -> float | None:
        if mode == "typical":
            if self.typical_w is not None:
                return self.typical_w
        elif mode == "peak":
            if self.peak_w is not None:
                return self.peak_w
        elif mode == "sleep":
            if self.sleep_w is not None:
                return self.sleep_w
        elif mode in self.operating_modes:
            return self.operating_modes[mode]
        if mode in self.mode_breakdowns:
            return self.mode_breakdowns[mode].total_w
        if mode == "typical" and (self.control_w is not None or self.actuation_w is not None):
            return (self.control_w or 0.0) + (self.actuation_w or 0.0)
        return None

    def breakdown(self, mode: str) -> tuple[float | None, float | None]:
        """Return `(control_w, actuation_w)` for `mode`, or `(None, None)` if unseparated."""
        if mode in self.mode_breakdowns:
            entry = self.mode_breakdowns[mode]
            return entry.control_w, entry.actuation_w
        if self.control_w is not None or self.actuation_w is not None:
            return (self.control_w or 0.0), (self.actuation_w or 0.0)
        return None, None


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
    return_path_ref: PowerId | None = None
    switchover_time_ms: float | None = Field(default=None, ge=0.0)
    backup_runtime_min: float | None = Field(default=None, gt=0.0)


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
    voltage_min_v: float | None = None
    voltage_max_v: float | None = None
    threshold_v: float | None = None
    resolution_bits: int | None = Field(default=None, ge=1)
    pwm_freq_min_hz: float | None = Field(default=None, gt=0.0)
    pwm_freq_max_hz: float | None = Field(default=None, gt=0.0)
    max_drive_current_ma: float | None = Field(default=None, gt=0.0)
    pin_label: str | None = None
    default_safe_state: str | None = None
    harness_zone: str | None = None
    multiplex_group: Identifier | None = None

    @model_validator(mode="after")
    def _validate_electrical_ranges(self) -> HardwareChannel:
        if (
            self.voltage_min_v is not None
            and self.voltage_max_v is not None
            and self.voltage_min_v > self.voltage_max_v
        ):
            raise ValueError(
                f"HardwareChannel '{self.name}' voltage_min_v ({self.voltage_min_v}) "
                f"must be <= voltage_max_v ({self.voltage_max_v})"
            )
        if (
            self.pwm_freq_min_hz is not None
            and self.pwm_freq_max_hz is not None
            and self.pwm_freq_min_hz > self.pwm_freq_max_hz
        ):
            raise ValueError(
                f"HardwareChannel '{self.name}' pwm_freq_min_hz ({self.pwm_freq_min_hz}) "
                f"must be <= pwm_freq_max_hz ({self.pwm_freq_max_hz})"
            )
        return self


class IOAllocation(BaseEntity):
    """Bind a logical hardware-facing port to one ECU resource."""

    id: AllocId
    name: str = ""
    port_ref: PortRef
    ecu_ref: EcuId
    channel: Identifier
    channel_type: ChannelType
    expected_voltage_min_v: float | None = None
    expected_voltage_max_v: float | None = None
    expected_pwm_freq_hz: float | None = Field(default=None, gt=0.0)
    required_drive_current_ma: float | None = Field(default=None, gt=0.0)
    physical_endpoint: str | None = None

    @model_validator(mode="after")
    def _default_name(self) -> IOAllocation:
        if not self.name.strip():
            object.__setattr__(self, "name", f"{self.port_ref} -> {self.ecu_ref}.{self.channel}")
        if (
            self.expected_voltage_min_v is not None
            and self.expected_voltage_max_v is not None
            and self.expected_voltage_min_v > self.expected_voltage_max_v
        ):
            raise ValueError(
                f"IOAllocation '{self.id}' expected_voltage_min_v "
                f"({self.expected_voltage_min_v}) must be <= expected_voltage_max_v "
                f"({self.expected_voltage_max_v})"
            )
        return self
