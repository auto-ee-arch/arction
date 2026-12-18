"""Interface & communication contract layer schema (interfaces/)."""

from __future__ import annotations

import re
from typing import Any, Literal

from pydantic import Field, SerializerFunctionWrapHandler, model_serializer, model_validator

from arction.schema.common import (
    BaseEntity,
    DiagId,
    DiagnosticServiceId,
    E2EProfile,
    FrameId,
    Identifier,
    PduId,
    ServiceId,
    SignalId,
    StrictModel,
    VariantSpec,
    omit_default_fields,
)

_UNIT_PATTERN = r"^(?:[A-Za-z0-9%°µΩ/_.\-^*()²³]+(?: +[A-Za-z0-9%°µΩ/_.\-^*()²³]+)*)?$"
_UNIT_RE = re.compile(r"^[A-Za-z0-9%°µΩ/_.\-^*()²³]+(?: +[A-Za-z0-9%°µΩ/_.\-^*()²³]+)*\Z")
_DTC_CODE_PATTERN = r"^([PBCU][0-9A-Fa-f]{4}(?:-[0-9A-Fa-f]{2})?|0x[0-9A-Fa-f]{6})$"
_DTC_CODE_RE = re.compile(_DTC_CODE_PATTERN)
_SVC_DATATYPE_NAME_PATTERN = r"^[A-Za-z_][A-Za-z0-9_]*$"

SERVICE_PRIMITIVE_TYPES: frozenset[str] = frozenset(
    {
        "bool",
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
        "string",
        "bytes",
    }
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
    unit: str = Field(default="", max_length=32, pattern=_UNIT_PATTERN)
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
        if self.unit and (len(self.unit) > 32 or not _UNIT_RE.match(self.unit)):
            raise ValueError(
                f"Signal '{self.id}' has invalid unit {self.unit!r} "
                "(must be <= 32 chars of valid SI/automotive unit characters)"
            )
        if self.datatype == "enum":
            if not self.values:
                raise ValueError(
                    f"Enum signal '{self.id}' must declare non-empty 'values' mapping"
                )
            has_neg = any(k < 0 for k in self.values)
            if has_neg:
                lo = -(1 << (self.bit_length - 1))
                hi = (1 << (self.bit_length - 1)) - 1
            else:
                lo = 0
                hi = (1 << self.bit_length) - 1
            for key in self.values:
                if key < lo or key > hi:
                    raise ValueError(
                        f"Enum signal '{self.id}' value key {key} out of range "
                        f"[{lo}, {hi}] for bit_length={self.bit_length}"
                    )
        return self

    @property
    def is_signed(self) -> bool:
        if self.datatype in {"int8", "int16", "int32", "int64"}:
            return True
        return self.datatype == "enum" and any(k < 0 for k in self.values)

    @property
    def is_float(self) -> bool:
        return self.datatype in {"float32", "float64"}


class E2EProtection(StrictModel):
    """AUTOSAR E2E protection metadata attached to a Frame/PDU."""

    profile: E2EProfile
    data_id: int = Field(ge=0)
    crc_signal_ref: SignalId
    counter_signal_ref: SignalId
    data_id_scope: Literal["global", "bus", "frame_group"] = "bus"
    receiver_policy: Literal["strict", "monitor", "pass_through"] = "strict"
    forwarding_mode: Literal["terminate", "pass_through"] = "terminate"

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
    locked: bool = False
    pdu_id: Identifier | None = None
    is_multiplexer: bool = False
    mux_switch_value: int | None = Field(default=None, ge=0)

    @model_validator(mode="after")
    def _validate_multiplexing(self) -> FrameSignalMapping:
        if self.is_multiplexer and self.mux_switch_value is not None:
            raise ValueError(
                f"Signal mapping '{self.signal_ref}' cannot be both a multiplexer selector "
                "and a multiplexed branch value"
            )
        return self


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
    pdu_refs: list[PduId] = Field(default_factory=list)
    e2e_protection: E2EProtection | None = None

    @model_serializer(mode="wrap")
    def _omit_schema_1_5_frame_defaults(self, handler: SerializerFunctionWrapHandler) -> Any:
        return omit_default_fields(self, handler(self), ("pdu_refs",))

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
        elif self.is_extended:
            raise ValueError(f"LIN frame '{self.id}' cannot set is_extended=True")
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

    name: str = Field(min_length=1, pattern=_SVC_DATATYPE_NAME_PATTERN)
    kind: Literal["struct", "array", "enum"] = "struct"
    fields: list[ServiceFieldParam] = Field(default_factory=list)
    element_type: str | None = None
    length: int | None = Field(default=None, ge=1)
    max_length: int | None = Field(default=None, ge=1)
    values: dict[int, str] = Field(default_factory=dict)

    @model_validator(mode="after")
    def _validate_datatype_kind(self) -> ServiceDatatype:
        if self.kind == "struct":
            if not self.fields:
                raise ValueError(f"Struct datatype '{self.name}' must declare non-empty 'fields'")
            seen_fields: set[str] = set()
            for fld in self.fields:
                if fld.name in seen_fields:
                    raise ValueError(
                        f"Struct datatype '{self.name}' declares duplicate field '{fld.name}'"
                    )
                seen_fields.add(fld.name)
            if self.element_type is not None:
                raise ValueError(f"Struct datatype '{self.name}' cannot specify 'element_type'")
            if self.values:
                raise ValueError(f"Struct datatype '{self.name}' cannot specify 'values'")
            if self.length is not None or self.max_length is not None:
                raise ValueError(
                    f"Struct datatype '{self.name}' cannot specify 'length' or 'max_length'"
                )
        elif self.kind == "array":
            if not self.element_type or not self.element_type.strip():
                raise ValueError(f"Array datatype '{self.name}' must specify 'element_type'")
            if self.fields:
                raise ValueError(f"Array datatype '{self.name}' cannot specify 'fields'")
            if self.values:
                raise ValueError(f"Array datatype '{self.name}' cannot specify 'values'")
            if (
                self.length is not None
                and self.max_length is not None
                and self.length > self.max_length
            ):
                raise ValueError(
                    f"Array datatype '{self.name}' length ({self.length}) "
                    f"cannot exceed max_length ({self.max_length})"
                )
        elif self.kind == "enum":
            if not self.values:
                raise ValueError(f"Enum datatype '{self.name}' must declare non-empty 'values'")
            if self.fields:
                raise ValueError(f"Enum datatype '{self.name}' cannot specify 'fields'")
            if self.element_type is not None:
                raise ValueError(f"Enum datatype '{self.name}' cannot specify 'element_type'")
            if self.length is not None or self.max_length is not None:
                raise ValueError(
                    f"Enum datatype '{self.name}' cannot specify 'length' or 'max_length'"
                )
        return self


class ServiceMethod(StrictModel):
    """RPC method on a SOME/IP or DDS ServiceInterface."""

    name: Identifier
    method_id: int = Field(ge=0, le=0x7FFF)
    fire_and_forget: bool = False
    inputs: list[ServiceFieldParam] = Field(default_factory=list)
    outputs: list[ServiceFieldParam] = Field(default_factory=list)

    @model_validator(mode="after")
    def _validate_unique_params(self) -> ServiceMethod:
        seen_in: set[str] = set()
        for param in self.inputs:
            if param.name in seen_in:
                raise ValueError(
                    f"ServiceMethod '{self.name}' declares duplicate input parameter '{param.name}'"
                )
            seen_in.add(param.name)
        seen_out: set[str] = set()
        for param in self.outputs:
            if param.name in seen_out:
                raise ValueError(
                    f"ServiceMethod '{self.name}' declares duplicate output parameter "
                    f"'{param.name}'"
                )
            seen_out.add(param.name)
        return self


class ServiceEvent(StrictModel):
    """Event published by a SOME/IP or DDS ServiceInterface."""

    name: Identifier
    event_id: int = Field(ge=0x8000, le=0xFFFF)
    eventgroup_id: int = Field(default=1, ge=1, le=0xFFFF)
    payload: list[ServiceFieldParam] = Field(default_factory=list)

    @model_validator(mode="after")
    def _validate_unique_payload(self) -> ServiceEvent:
        seen_names: set[str] = set()
        for param in self.payload:
            if param.name in seen_names:
                raise ValueError(
                    f"ServiceEvent '{self.name}' declares duplicate payload parameter "
                    f"'{param.name}'"
                )
            seen_names.add(param.name)
        return self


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

    @model_validator(mode="after")
    def _validate_unique_members(self) -> ServiceInterface:
        dt_names: set[str] = set()
        for dt in self.datatypes:
            if dt.name in dt_names:
                raise ValueError(
                    f"ServiceInterface '{self.id}' declares duplicate datatype '{dt.name}'"
                )
            dt_names.add(dt.name)

        meth_names: set[str] = set()
        meth_ids: set[int] = set()
        for m in self.methods:
            if m.name in meth_names:
                raise ValueError(
                    f"ServiceInterface '{self.id}' declares duplicate method '{m.name}'"
                )
            if m.method_id in meth_ids:
                raise ValueError(
                    f"ServiceInterface '{self.id}' declares duplicate method_id=0x{m.method_id:04X}"
                )
            meth_names.add(m.name)
            meth_ids.add(m.method_id)

        ev_names: set[str] = set()
        ev_ids: set[int] = set()
        for ev in self.events:
            if ev.name in ev_names:
                raise ValueError(
                    f"ServiceInterface '{self.id}' declares duplicate event '{ev.name}'"
                )
            if ev.event_id in ev_ids:
                raise ValueError(
                    f"ServiceInterface '{self.id}' declares duplicate event_id=0x{ev.event_id:04X}"
                )
            ev_names.add(ev.name)
            ev_ids.add(ev.event_id)

        fld_names: set[str] = set()
        for fld in self.fields:
            if fld.name in fld_names:
                raise ValueError(
                    f"ServiceInterface '{self.id}' declares duplicate field '{fld.name}'"
                )
            fld_names.add(fld.name)
        return self


class DiagnosticDid(BaseEntity):
    """UDS Data Identifier (DID) definition under interfaces/diagnostics/."""

    id: DiagId
    did: int = Field(ge=0x0000, le=0xFFFF)
    data_length_bytes: int = Field(ge=1, le=4095)
    access: Literal["read_only", "write_only", "read_write"] = "read_only"
    security_level: int = Field(default=0, ge=0, le=255)
    signal_refs: list[SignalId] = Field(default_factory=list)


class DiagnosticDtc(BaseEntity):
    """UDS Diagnostic Trouble Code (DTC) definition under interfaces/diagnostics/."""

    id: DiagId
    dtc_code: str = Field(min_length=5, max_length=10, pattern=_DTC_CODE_PATTERN)
    severity: Literal["info", "warning", "maintenance", "critical"] = "warning"
    signal_refs: list[SignalId] = Field(default_factory=list)

    @model_validator(mode="after")
    def _validate_dtc_code(self) -> DiagnosticDtc:
        if not _DTC_CODE_RE.match(self.dtc_code):
            raise ValueError(
                f"DiagnosticDtc '{self.id}' has invalid dtc_code {self.dtc_code!r} "
                "(expected ISO 15031/UDS format e.g. 'U0100-00', 'B1234', or '0xC10000')"
            )
        return self


class PduModeTrigger(StrictModel):
    """Mode-scoped transmission trigger parameters for a Schema 1.5 PDU (ADR 0046)."""

    trigger_type: Literal["cyclic", "event", "mixed"] = "cyclic"
    cycle_time_ms: float | None = Field(default=None, gt=0.0)
    min_debounce_ms: float | None = Field(default=None, gt=0.0)
    active_in_sleep: bool = False

    @model_validator(mode="after")
    def _validate_trigger(self) -> PduModeTrigger:
        if self.trigger_type in {"cyclic", "mixed"} and self.cycle_time_ms is None:
            raise ValueError(
                f"PduModeTrigger with trigger_type='{self.trigger_type}' requires cycle_time_ms > 0"
            )
        if (
            self.trigger_type == "event"
            and self.min_debounce_ms is None
            and self.cycle_time_ms is None
        ):
            raise ValueError(
                "Event PduModeTrigger requires min_debounce_ms > 0 (or cycle_time_ms > 0)"
            )
        return self

    def effective_period_ms(self) -> float:
        """Return worst-case transmission interval in ms (min_debounce_ms governs event bursts)."""
        if self.trigger_type == "event":
            period = (
                self.min_debounce_ms if self.min_debounce_ms is not None else self.cycle_time_ms
            )
        elif self.trigger_type == "mixed":
            if self.min_debounce_ms is not None and self.cycle_time_ms is not None:
                period = min(self.min_debounce_ms, self.cycle_time_ms)
            else:
                period = self.min_debounce_ms or self.cycle_time_ms
        else:
            period = self.cycle_time_ms
        assert period is not None and period > 0.0
        return period


class Pdu(BaseEntity):
    """Protocol Data Unit decoupling signals from physical frame packing (ADR 0046)."""

    id: PduId
    name: str = ""
    signal_refs: list[SignalId] = Field(default_factory=list)
    length_bytes: int = Field(default=8, ge=1, le=64)
    alive_counter_signal_ref: SignalId | None = None
    update_bit_position: int | None = Field(default=None, ge=0, le=511)
    initial_value: float = 0.0
    rx_timeout_ms: float | None = Field(default=None, gt=0.0)
    mode_triggers: dict[Identifier, PduModeTrigger] = Field(default_factory=dict)

    @model_validator(mode="after")
    def _default_pdu_name(self) -> Pdu:
        if not self.name:
            object.__setattr__(self, "name", self.id.split(".")[-1])
        return self


DiagnosticSession = Literal["default", "extended", "programming"]


def _default_sessions() -> list[DiagnosticSession]:
    return ["default"]


class DiagnosticService(BaseEntity):
    """Offline UDS diagnostic service contract (Schema 1.5, ADR 0047)."""

    id: DiagnosticServiceId
    name: str = ""
    sid: int = Field(ge=0x00, le=0xFF)
    required_sessions: list[DiagnosticSession] = Field(default_factory=_default_sessions)
    required_security_level: int = Field(default=0, ge=0, le=255)
    did_refs: list[DiagId] = Field(default_factory=list)
    dtc_refs: list[DiagId] = Field(default_factory=list)
    timeout_p2_ms: float = Field(default=50.0, gt=0.0)
    timeout_p2_star_ms: float = Field(default=5000.0, gt=0.0)

    @model_validator(mode="after")
    def _default_uds_name(self) -> DiagnosticService:
        if not self.name:
            object.__setattr__(self, "name", self.id.split(".")[-1])
        return self


SCHEMA_1_5_INTERFACE_COLLECTIONS: tuple[str, ...] = ("pdus", "diagnostic_services")


class InterfacesFile(StrictModel):
    """Allowed top-level structure for YAML files under interfaces/."""

    signals: list[Signal] = Field(default_factory=list)
    frames: list[Frame] = Field(default_factory=list)
    pdus: list[Pdu] = Field(default_factory=list)
    services: list[ServiceInterface] = Field(default_factory=list)
    dids: list[DiagnosticDid] = Field(default_factory=list)
    dtcs: list[DiagnosticDtc] = Field(default_factory=list)
    diagnostic_services: list[DiagnosticService] = Field(default_factory=list)

    @model_serializer(mode="wrap")
    def _omit_schema_1_5_defaults(self, handler: SerializerFunctionWrapHandler) -> Any:
        return omit_default_fields(self, handler(self), SCHEMA_1_5_INTERFACE_COLLECTIONS)
