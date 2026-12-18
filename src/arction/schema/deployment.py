"""Deployment & allocation layer schema (deployment/)."""

from __future__ import annotations

import ipaddress
from typing import Any, Literal

from pydantic import (
    Field,
    SerializerFunctionWrapHandler,
    field_validator,
    model_serializer,
    model_validator,
)

from arction.schema.architecture_resources import IOAllocation
from arction.schema.common import (
    ASIL,
    AllocId,
    BaseEntity,
    BindingId,
    BusId,
    CompId,
    ConnId,
    DiagnosticPathId,
    DiagnosticServiceId,
    EcuId,
    EthernetFlowId,
    FrameId,
    Identifier,
    PinoutId,
    PortRef,
    RoutingId,
    ServiceEndpointId,
    ServiceId,
    ServiceInstanceId,
    SignalId,
    StrictModel,
    omit_default_fields,
)
from arction.schema.interfaces import DiagnosticSession
from arction.schema.topology import PinRole


class SoftwareAllocation(BaseEntity):
    """Allocates a LogicalComponent onto a physical ECU (and optional partition/core)."""

    id: AllocId
    name: str = ""
    component_ref: CompId
    ecu_ref: EcuId
    partition: str | None = None
    partition_asil: ASIL | None = None
    core: str | None = None
    redundancy_group: Identifier | None = None
    ffi_evidence: str | None = None
    ffi_review_status: Literal["unreviewed", "pending", "approved"] | None = None

    @model_validator(mode="after")
    def _default_name(self) -> SoftwareAllocation:
        if not self.name:
            object.__setattr__(self, "name", self.id.split(".")[-1])
        if self.partition_asil is not None and not (self.partition and self.partition.strip()):
            raise ValueError(
                f"SoftwareAllocation '{self.id}' cannot specify partition_asil without a partition"
            )
        return self


class FrameBinding(StrictModel):
    """Binds a Frame to a physical bus, sender ECU, and receiver ECUs."""

    frame_ref: FrameId
    bus_ref: BusId
    tx_ecu_ref: EcuId
    rx_ecu_refs: list[EcuId] = Field(default_factory=list)


class ServiceBinding(StrictModel):
    """Binds a ServiceInterface to an Ethernet bus, provider/consumers, VLAN, and port."""

    service_ref: ServiceId
    bus_ref: BusId
    provider_ecu_ref: EcuId
    consumer_ecu_refs: list[EcuId] = Field(default_factory=list)
    vlan_id: int = Field(ge=1, le=4094)
    protocol: Literal["UDP", "TCP"] = "UDP"
    port: int = Field(ge=1, le=65535)
    multicast_ip: str | None = None
    max_rpc_latency_ms: float = Field(default=0.0, ge=0.0)

    @field_validator("multicast_ip")
    @classmethod
    def _validate_multicast_ip(cls, v: str | None) -> str | None:
        if v is not None:
            try:
                ipaddress.ip_address(v)
            except ValueError as exc:
                raise ValueError(f"Invalid multicast_ip {v!r}: {exc}") from exc
        return v


class CommunicationBinding(BaseEntity):
    """Binds either a Frame or a ServiceInterface onto physical topology."""

    id: BindingId
    name: str = ""
    frame_binding: FrameBinding | None = None
    service_binding: ServiceBinding | None = None

    @model_validator(mode="after")
    def _validate_exactly_one(self) -> CommunicationBinding:
        if not self.name:
            object.__setattr__(self, "name", self.id.split(".")[-1])
        has_frame = self.frame_binding is not None
        has_service = self.service_binding is not None
        if has_frame == has_service:
            raise ValueError(
                f"CommunicationBinding '{self.id}' must specify exactly one of "
                f"'frame_binding' or 'service_binding'"
            )
        return self


class SignalRouting(BaseEntity):
    """Declarative gateway routing rule across buses."""

    id: RoutingId
    name: str = ""
    gateway_ecu_ref: EcuId
    source_bus_ref: BusId
    target_bus_ref: BusId
    signal_ref: SignalId | None = None
    frame_ref: FrameId | None = None
    target_frame_ref: FrameId | None = None
    latency_ms: float = Field(default=2.0, ge=0.0)
    target_cycle_time_ms: float | None = Field(default=None, gt=0.0)
    conversion: str | None = None
    timeout_ms: float | None = Field(default=None, gt=0.0)
    e2e_mode: Literal["terminate", "pass_through", "none"] = "terminate"
    gateway_delay_ms: float | None = Field(default=None, ge=0.0)

    @property
    def effective_gateway_delay_ms(self) -> float:
        return self.gateway_delay_ms if self.gateway_delay_ms is not None else self.latency_ms

    @model_validator(mode="after")
    def _validate_routing(self) -> SignalRouting:
        if not self.name:
            object.__setattr__(self, "name", self.id.split(".")[-1])
        if self.signal_ref is None and self.frame_ref is None:
            raise ValueError(
                f"SignalRouting '{self.id}' must specify at least one of "
                f"'signal_ref' or 'frame_ref'"
            )
        if self.source_bus_ref == self.target_bus_ref:
            raise ValueError(
                f"SignalRouting '{self.id}' source_bus_ref and target_bus_ref must differ"
            )
        return self


class PinoutMapping(BaseEntity):
    """Sole SSOT binding an ECU physical connector pin to a bus or logical I/O port."""

    id: PinoutId
    name: str = ""
    ecu_ref: EcuId
    connector_id: ConnId
    pin: str = Field(min_length=1)
    logical_ref: PortRef | BusId
    expected_role: PinRole
    load_current_a: float | None = Field(default=None, ge=0.0)

    @model_validator(mode="after")
    def _default_name(self) -> PinoutMapping:
        if not self.name:
            object.__setattr__(self, "name", self.id.split(".")[-1])
        return self


def _default_diag_sessions() -> list[DiagnosticSession]:
    return ["default"]


def _normalize_diag_address(value: object) -> str | None:
    if value is None:
        return None
    if isinstance(value, bool):
        raise ValueError("Diagnostic address cannot be a boolean")
    if isinstance(value, int):
        if value < 0:
            raise ValueError("Diagnostic address must be non-negative")
        return f"0x{value:X}"
    if isinstance(value, str):
        text = value.strip()
        return text or None
    raise ValueError(f"Invalid diagnostic address: {value!r}")


class ServiceEndpoint(BaseEntity):
    """Concrete SOA network endpoint decoupled from logical ServiceInterface (ADR 0046)."""

    id: ServiceEndpointId
    name: str = ""
    ecu_ref: EcuId
    bus_ref: BusId
    vlan_id: int = Field(ge=1, le=4094)
    protocol: Literal["TCP", "UDP"] = "UDP"
    ip_address: str = Field(min_length=1)
    port: int = Field(ge=1, le=65535)
    multicast_ip: str | None = None

    @field_validator("ip_address")
    @classmethod
    def _validate_ip_address(cls, v: str) -> str:
        try:
            ipaddress.ip_address(v)
        except ValueError as exc:
            raise ValueError(f"Invalid ip_address {v!r}: {exc}") from exc
        return v

    @field_validator("multicast_ip")
    @classmethod
    def _validate_multicast_ip(cls, v: str | None) -> str | None:
        if v is not None:
            try:
                ipaddress.ip_address(v)
            except ValueError as exc:
                raise ValueError(f"Invalid multicast_ip {v!r}: {exc}") from exc
        return v

    @model_validator(mode="after")
    def _default_ep_name(self) -> ServiceEndpoint:
        if not self.name:
            object.__setattr__(self, "name", self.id.split(".")[-1])
        return self


class ServiceConsumerSub(StrictModel):
    """Consumer subscription entry inside a deployed ServiceInstance (ADR 0046)."""

    consumer_ecu_ref: EcuId
    consumer_endpoint_ref: ServiceEndpointId | None = None
    sd_find: bool = True
    subscribed_eventgroup_ids: list[int] = Field(default_factory=list)

    @field_validator("subscribed_eventgroup_ids")
    @classmethod
    def _validate_eventgroup_ids(cls, values: list[int]) -> list[int]:
        for gid in values:
            if gid < 1 or gid > 0xFFFF:
                raise ValueError(f"eventgroup_id {gid} out of range 1..65535")
        return values


class ServiceInstance(BaseEntity):
    """Deployed SOA service instance binding a ServiceInterface to endpoints (ADR 0046)."""

    id: ServiceInstanceId
    name: str = ""
    service_ref: ServiceId
    instance_id: int = Field(ge=1, le=0xFFFF)
    major_version: int = Field(default=1, ge=0, le=255)
    minor_version: int = Field(default=0, ge=0)
    provider_ecu_ref: EcuId
    provider_endpoint_ref: ServiceEndpointId
    sd_offer: bool = True
    consumers: list[ServiceConsumerSub] = Field(default_factory=list)

    @model_validator(mode="after")
    def _default_svci_name(self) -> ServiceInstance:
        if not self.name:
            object.__setattr__(self, "name", self.id.split(".")[-1])
        return self


class EthernetFlow(BaseEntity):
    """Ethernet traffic flow for VLAN, QoS queue, multicast, and TSN analysis (ADR 0046)."""

    id: EthernetFlowId
    name: str = ""
    source_ecu_ref: EcuId
    dest_ecu_refs: list[EcuId] = Field(min_length=1)
    vlan_id: int = Field(ge=1, le=4094)
    dest_vlan_id: int | None = Field(default=None, ge=1, le=4094)
    pcp: int = Field(default=0, ge=0, le=7)
    multicast_group: str | None = None
    nominal_mbps: float = Field(ge=0.0)
    burst_mbps: float = Field(default=0.0, ge=0.0)
    is_ota_burst: bool = False
    requires_time_sync: bool = False
    requires_tsn_schedule: bool = False

    @field_validator("multicast_group")
    @classmethod
    def _validate_multicast_group(cls, v: str | None) -> str | None:
        if v is not None:
            try:
                ipaddress.ip_address(v)
            except ValueError as exc:
                raise ValueError(f"Invalid multicast_group {v!r}: {exc}") from exc
        return v

    @model_validator(mode="after")
    def _default_flow_name(self) -> EthernetFlow:
        if not self.name:
            object.__setattr__(self, "name", self.id.split(".")[-1])
        return self


class DiagnosticPath(BaseEntity):
    """Offline UDS request/response diagnostic routing path (Schema 1.5, ADR 0047)."""

    id: DiagnosticPathId
    name: str = ""
    access_kind: Literal["local", "remote"] = "local"
    requester_ecu_ref: EcuId
    target_ecu_ref: EcuId
    gateway_ecu_refs: list[EcuId] = Field(default_factory=list)
    transport: Literal["DoIP", "DoCAN"] = "DoIP"
    tx_address: str = Field(min_length=1)
    rx_address: str | None = None
    request_bus_refs: list[BusId] = Field(default_factory=list)
    response_bus_refs: list[BusId] = Field(default_factory=list)
    allowed_sessions: list[DiagnosticSession] = Field(default_factory=_default_diag_sessions)
    authorized_security_level: int = Field(default=0, ge=0, le=255)
    service_refs: list[DiagnosticServiceId] = Field(default_factory=list)

    @field_validator("tx_address", mode="before")
    @classmethod
    def _coerce_tx(cls, value: object) -> str:
        normalized = _normalize_diag_address(value)
        if not normalized:
            raise ValueError("tx_address must be a non-empty address")
        return normalized

    @field_validator("rx_address", mode="before")
    @classmethod
    def _coerce_rx(cls, value: object) -> str | None:
        return _normalize_diag_address(value)

    @model_validator(mode="after")
    def _default_dpath_name(self) -> DiagnosticPath:
        if not self.name:
            object.__setattr__(self, "name", self.id.split(".")[-1])
        return self


SCHEMA_1_5_DEPLOYMENT_COLLECTIONS: tuple[str, ...] = (
    "service_endpoints",
    "service_instances",
    "ethernet_flows",
    "diagnostic_paths",
)


class DeploymentFile(StrictModel):
    """Allowed top-level structure for YAML files under deployment/."""

    software_allocations: list[SoftwareAllocation] = Field(default_factory=list)
    communication_bindings: list[CommunicationBinding] = Field(default_factory=list)
    signal_routings: list[SignalRouting] = Field(default_factory=list)
    pinout_mappings: list[PinoutMapping] = Field(default_factory=list)
    io_allocations: list[IOAllocation] = Field(default_factory=list)
    service_endpoints: list[ServiceEndpoint] = Field(default_factory=list)
    service_instances: list[ServiceInstance] = Field(default_factory=list)
    ethernet_flows: list[EthernetFlow] = Field(default_factory=list)
    diagnostic_paths: list[DiagnosticPath] = Field(default_factory=list)

    @model_serializer(mode="wrap")
    def _omit_schema_1_5_defaults(self, handler: SerializerFunctionWrapHandler) -> Any:
        return omit_default_fields(self, handler(self), SCHEMA_1_5_DEPLOYMENT_COLLECTIONS)
