"""Interface & communication contract layer schema (interfaces/)."""

from __future__ import annotations

from typing import Literal

from pydantic import Field, model_validator

from arction.schema.common import (
    BaseEntity,
    E2EProfile,
    FrameId,
    Identifier,
    ServiceId,
    SignalId,
    StrictModel,
    VariantSpec,
)

SignalDatatype = Literal[
    "uint8",
    "uint16",
    "uint32",
    "uint64",
    "int8",
    "int16",
    "int32",
    "int64",
    "float32",
    "float64",
    "bool",
    "enum",
]

_MAX_BITS_BY_TYPE: dict[str, int] = {
    "bool": 1,
    "uint8": 8,
    "int8": 8,
    "uint16": 16,
    "int16": 16,
    "uint32": 32,
    "int32": 32,
    "float32": 32,
    "uint64": 64,
    "int64": 64,
    "float64": 64,
    "enum": 64,
}

_EXACT_BITS_BY_TYPE: dict[str, int] = {
    "bool": 1,
    "float32": 32,
    "float64": 64,
}

VALID_CAN_FD_DLCS: frozenset[int] = frozenset(
    {0, 1, 2, 3, 4, 5, 6, 7, 8, 12, 16, 20, 24, 32, 48, 64}
)


class Signal(BaseEntity):
    """Physical communication signal decoupled from physical bus packing."""

    id: SignalId
    name: str = ""
    datatype: SignalDatatype
    bit_length: int = Field(ge=1, le=64)
    scale: float = 1.0
    offset: float = 0.0
    min: float | None = None
    max: float | None = None
    unit: str = ""
    initial_value: float = 0.0
    invalid_value: float | None = None
    values: dict[int, str] = Field(default_factory=dict)
    e2e_profile: E2EProfile = E2EProfile.NONE

    @model_validator(mode="after")
    def _validate_signal_constraints(self) -> Signal:
        if not self.name:
            # Default display name from symbolic ID leaf segment
            object.__setattr__(self, "name", self.id.split(".")[-1])

        exact = _EXACT_BITS_BY_TYPE.get(self.datatype)
        if exact is not None and self.bit_length != exact:
            raise ValueError(
                f"Signal '{self.id}' with datatype '{self.datatype}' must have "
                f"bit_length == {exact}, got {self.bit_length}"
            )
        max_bits = _MAX_BITS_BY_TYPE[self.datatype]
        if self.bit_length > max_bits:
            raise ValueError(
                f"Signal '{self.id}' with datatype '{self.datatype}' cannot exceed "
                f"{max_bits} bits, got {self.bit_length}"
            )
        if self.scale == 0.0:
            raise ValueError(f"Signal '{self.id}' scale must be non-zero")
        if self.min is not None and self.max is not None and self.min > self.max:
            raise ValueError(f"Signal '{self.id}' min ({self.min}) must be <= max ({self.max})")
        return self

    @property
    def is_signed(self) -> bool:
        return self.datatype in {"int8", "int16", "int32", "int64"}

    @property
    def is_float(self) -> bool:
        return self.datatype in {"float32", "float64"}


class E2EProtection(StrictModel):
    """AUTOSAR E2E protection metadata attached to a Frame/PDU."""

    profile: E2EProfile
    data_id: int = Field(ge=0)
    crc_signal_ref: SignalId
    counter_signal_ref: SignalId

    @model_validator(mode="after")
    def _validate_profile(self) -> E2EProtection:
        if self.profile == E2EProfile.NONE:
            raise ValueError("e2e_protection.profile must not be NONE")
        if self.crc_signal_ref == self.counter_signal_ref:
            raise ValueError("crc_signal_ref and counter_signal_ref must be distinct signals")
        return self


class FrameSignalMapping(StrictModel):
    """Packing layout of a Signal inside a Frame.

    For `byte_order: motorola`, `start_bit` follows the Vector DBC sawtooth MSB
    convention (bit 0 = LSB of byte 0, bit 7 = MSB of byte 0).
    """

    signal_ref: SignalId
    start_bit: int = Field(ge=0)
    byte_order: Literal["intel", "motorola"] = "motorola"
    variants: VariantSpec | None = None


class Frame(BaseEntity):
    """CAN / CAN-FD / LIN frame layout packing signals."""

    id: FrameId
    name: str = ""
    bus_type: Literal["CAN", "CAN_FD", "LIN"]
    can_id: int = Field(ge=0)
    is_extended: bool = False
    is_fd: bool = False
    dlc: int = Field(ge=0, le=64)
    send_type: Literal["cyclic", "event", "cyclic_if_active"] = "cyclic"
    cycle_time_ms: float | None = Field(default=None, gt=0.0)
    min_debounce_ms: float | None = Field(default=None, gt=0.0)
    signals: list[FrameSignalMapping] = Field(default_factory=list)
    e2e_protection: E2EProtection | None = None

    @model_validator(mode="after")
    def _validate_frame_constraints(self) -> Frame:
        if not self.name:
            object.__setattr__(self, "name", self.id.split(".")[-1])

        if self.bus_type == "CAN_FD":
            if not self.is_fd:
                object.__setattr__(self, "is_fd", True)
            if self.dlc not in VALID_CAN_FD_DLCS:
                raise ValueError(
                    f"CAN-FD frame '{self.id}' has invalid dlc={self.dlc}; "
                    f"allowed values: {sorted(VALID_CAN_FD_DLCS)}"
                )
        else:
            if self.is_fd:
                raise ValueError(f"Frame '{self.id}' has is_fd=True but bus_type='{self.bus_type}'")
            if self.dlc > 8:
                raise ValueError(
                    f"{self.bus_type} frame '{self.id}' dlc must be <= 8, got {self.dlc}"
                )

        if self.bus_type in {"CAN", "CAN_FD"}:
            max_id = 0x1FFFFFFF if self.is_extended else 0x7FF
            if self.can_id > max_id:
                kind = "extended" if self.is_extended else "standard"
                raise ValueError(
                    f"Frame '{self.id}' can_id=0x{self.can_id:X} exceeds "
                    f"{kind} CAN max 0x{max_id:X}"
                )
        elif self.can_id > 0x3F:
            raise ValueError(f"LIN frame '{self.id}' id=0x{self.can_id:X} exceeds max 0x3F")

        if self.send_type in {"cyclic", "cyclic_if_active"} and self.cycle_time_ms is None:
            raise ValueError(
                f"Frame '{self.id}' with send_type='{self.send_type}' requires cycle_time_ms > 0"
            )
        if (
            self.send_type == "event"
            and self.min_debounce_ms is None
            and self.cycle_time_ms is None
        ):
            raise ValueError(
                f"Event frame '{self.id}' requires min_debounce_ms > 0 "
                f"(or worst-case cycle_time_ms > 0)"
            )
        return self

    def effective_period_ms(self) -> float:
        """Return positive effective transmission period for bus-load and latency math."""
        if self.send_type == "event":
            period = (
                self.min_debounce_ms if self.min_debounce_ms is not None else self.cycle_time_ms
            )
        else:
            period = self.cycle_time_ms
        assert period is not None and period > 0.0
        return period


class ServiceFieldParam(StrictModel):
    """Parameter or struct field in a ServiceInterface."""

    name: Identifier
    type: str = Field(min_length=1)
    description: str = ""


class ServiceDatatype(StrictModel):
    """Named struct/array/enum type declared inside a ServiceInterface."""

    name: str = Field(min_length=1)
    kind: Literal["struct", "array", "enum"] = "struct"
    fields: list[ServiceFieldParam] = Field(default_factory=list)
    element_type: str | None = None
    values: dict[int, str] = Field(default_factory=dict)


class ServiceMethod(StrictModel):
    """RPC method on a SOME/IP or DDS ServiceInterface."""

    name: Identifier
    method_id: int = Field(ge=0, le=0x7FFF)
    fire_and_forget: bool = False
    inputs: list[ServiceFieldParam] = Field(default_factory=list)
    outputs: list[ServiceFieldParam] = Field(default_factory=list)


class ServiceEvent(StrictModel):
    """Event published by a SOME/IP or DDS ServiceInterface."""

    name: Identifier
    event_id: int = Field(ge=0x8000, le=0xFFFF)
    eventgroup_id: int = Field(default=1, ge=1, le=0xFFFF)
    payload: list[ServiceFieldParam] = Field(default_factory=list)


class ServiceField(StrictModel):
    """Field with optional getter/setter/notifier on a ServiceInterface."""

    name: Identifier
    type: str = Field(min_length=1)
    has_getter: bool = True
    has_setter: bool = False
    has_notifier: bool = False


class ServiceInterface(BaseEntity):
    """SOA / SOME/IP / DDS service contract."""

    id: ServiceId
    service_id: int = Field(ge=1, le=0xFFFE)
    major_version: int = Field(default=1, ge=0, le=255)
    minor_version: int = Field(default=0, ge=0)
    datatypes: list[ServiceDatatype] = Field(default_factory=list)
    methods: list[ServiceMethod] = Field(default_factory=list)
    events: list[ServiceEvent] = Field(default_factory=list)
    fields: list[ServiceField] = Field(default_factory=list)


class InterfacesFile(StrictModel):
    """Allowed top-level structure for YAML files under interfaces/."""

    signals: list[Signal] = Field(default_factory=list)
    frames: list[Frame] = Field(default_factory=list)
    services: list[ServiceInterface] = Field(default_factory=list)
