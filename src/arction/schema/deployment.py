"""Deployment & allocation layer schema (deployment/)."""

from __future__ import annotations

import ipaddress
from typing import Literal

from pydantic import Field, field_validator, model_validator

from arction.schema.architecture_resources import IOAllocation
from arction.schema.common import (
    ASIL,
    AllocId,
    BaseEntity,
    BindingId,
    BusId,
    CompId,
    ConnId,
    EcuId,
    FrameId,
    Identifier,
    PinoutId,
    PortRef,
    RoutingId,
    ServiceId,
    SignalId,
    StrictModel,
)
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


class DeploymentFile(StrictModel):
    """Allowed top-level structure for YAML files under deployment/."""

    software_allocations: list[SoftwareAllocation] = Field(default_factory=list)
    communication_bindings: list[CommunicationBinding] = Field(default_factory=list)
    signal_routings: list[SignalRouting] = Field(default_factory=list)
    pinout_mappings: list[PinoutMapping] = Field(default_factory=list)
    io_allocations: list[IOAllocation] = Field(default_factory=list)
