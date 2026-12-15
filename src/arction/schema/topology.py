"""Physical topology layer schema (topology/)."""

from __future__ import annotations

import ipaddress
from typing import Annotated, Literal

from pydantic import Field, field_validator, model_validator

from arction.schema.architecture_resources import HardwareChannel, PowerConsumption
from arction.schema.common import (
    ASIL,
    BaseEntity,
    BusId,
    ConnId,
    EcuId,
    EthernetLinkId,
    HarnessId,
    Identifier,
    PowerId,
    ReqId,
    StrictModel,
    VariantSpec,
)
from arction.schema.harness import Harness

PinRole = Literal[
    "CAN_H",
    "CAN_L",
    "LIN",
    "ETH_100BASE_T1",
    "ETH_1000BASE_T1",
    "HSD_OUT",
    "LSD_OUT",
    "GPIO_IN",
    "GPIO_OUT",
    "ADC_IN",
    "PWM_OUT",
    "PWR_IN",
    "GND",
]


class Pin(StrictModel):
    """Physical ECU connector pin capability (no bus_ref; bindings live in deployment/)."""

    pin: str = Field(min_length=1)
    role: PinRole
    max_current_a: float | None = Field(default=None, gt=0.0)
    description: str = ""


class Connector(StrictModel):
    """Physical connector housing pins on an ECU."""

    id: ConnId
    pins: list[Pin] = Field(default_factory=list)


class PowerInput(StrictModel):
    """Power supply connection feeding an ECU from a FuseChannel."""

    source_ref: PowerId
    nominal_voltage_v: float = Field(default=12.0, gt=0.0)
    max_current_a: float = Field(gt=0.0)
    connector_id: ConnId | None = None
    pin: str | None = Field(default=None, min_length=1)

    @model_validator(mode="after")
    def _validate_pin_pair(self) -> PowerInput:
        if (self.connector_id is None) != (self.pin is None):
            raise ValueError(
                f"PowerInput for '{self.source_ref}' must specify both 'connector_id' and 'pin' "
                "or neither"
            )
        return self


VlanId = Annotated[int, Field(ge=1, le=4094)]
EthernetSpeed = Literal[100, 1000]


class EthernetPort(StrictModel):
    """ECU-local Ethernet PHY. An empty VLAN list passes all VLANs."""

    name: Identifier
    phy: Literal["100BASE-T1", "1000BASE-T1"]
    speed_mbps: EthernetSpeed
    vlan_ids: list[VlanId] = Field(default_factory=list)
    connector_id: ConnId | None = None
    pins: list[str] = Field(default_factory=list)


class EthernetSwitch(StrictModel):
    """An embedded switch bridges its named ports, subject to VLAN filters."""

    name: Identifier
    ports: list[Identifier] = Field(min_length=1)
    vlan_ids: list[VlanId] = Field(default_factory=list)


class EthernetEndpoint(StrictModel):
    """A port is addressed within its owning ECU."""

    ecu_ref: EcuId
    port: Identifier


class EthernetLink(BaseEntity):
    """A point-to-point physical cable separate from logical domain membership."""

    id: EthernetLinkId
    a: EthernetEndpoint
    b: EthernetEndpoint
    speed_mbps: EthernetSpeed
    harness_ref: HarnessId | None = None


class ECU(BaseEntity):
    """Physical Electronic Control Unit, Zonal Controller, Sensor, or Actuator."""

    id: EcuId
    ecu_type: Literal["CENTRAL_COMPUTE", "ZONAL", "DOMAIN", "SMART_SENSOR", "ACTUATOR"]
    asil_capability: ASIL
    os_platform: Literal["AUTOSAR_CP", "AUTOSAR_AP", "LINUX", "QNX", "BAREMETAL"]
    wake_capable: bool = False
    ip_address: str | None = None
    power_in: PowerInput | None = None
    power_in_redundant: PowerInput | None = None
    power_consumption: PowerConsumption | None = None
    power_redundant: bool = False
    hardware_channels: list[HardwareChannel] = Field(default_factory=list)
    connectors: list[Connector] = Field(default_factory=list)
    ethernet_ports: list[EthernetPort] = Field(default_factory=list)
    ethernet_switches: list[EthernetSwitch] = Field(default_factory=list)

    @field_validator("ip_address")
    @classmethod
    def _validate_ip_address(cls, v: str | None) -> str | None:
        if v is not None:
            try:
                ipaddress.ip_address(v)
            except ValueError as exc:
                raise ValueError(f"Invalid ip_address {v!r}: {exc}") from exc
        return v

    @model_validator(mode="after")
    def _validate_ecu_asil(self) -> ECU:
        if self.asil > self.asil_capability:
            raise ValueError(
                f"ECU '{self.id}' asil ({self.asil.value}) cannot exceed "
                f"asil_capability ({self.asil_capability.value})"
            )
        if self.power_in_redundant is not None:
            if self.power_in is None:
                raise ValueError(
                    f"ECU '{self.id}' cannot specify 'power_in_redundant' without 'power_in'"
                )
            if self.power_in_redundant.source_ref == self.power_in.source_ref:
                raise ValueError(
                    f"ECU '{self.id}' power_in_redundant.source_ref "
                    f"('{self.power_in_redundant.source_ref}') must differ from power_in.source_ref"
                )
            if (
                self.power_in.connector_id is not None
                and self.power_in_redundant.connector_id is not None
                and (self.power_in.connector_id, self.power_in.pin)
                == (self.power_in_redundant.connector_id, self.power_in_redundant.pin)
            ):
                raise ValueError(
                    f"ECU '{self.id}' power_in and power_in_redundant cannot share pin "
                    f"({self.power_in.connector_id}, {self.power_in.pin})"
                )
        return self


class FrerStream(StrictModel):
    """Explicit architecture-level FRER replication and elimination paths."""

    name: Identifier
    source_ref: EcuId
    replication_ref: EcuId
    elimination_ref: EcuId
    destination_ref: EcuId
    paths: list[list[EthernetLinkId]] = Field(min_length=2)


class NetworkBus(BaseEntity):
    """Shared CAN/LIN bus or logical Automotive Ethernet domain."""

    id: BusId
    bus_type: Literal["CAN", "CAN_FD", "LIN", "AUTOMOTIVE_ETHERNET"]
    bitrate_kbps: int = Field(gt=0)
    data_bitrate_kbps: int | None = Field(default=None, gt=0)
    vlan_id: int | None = Field(default=None, ge=1, le=4094)
    security_zone: str | None = Field(default=None, min_length=1)
    wake_capable: bool = False
    max_bus_load_warn: float | None = Field(default=None, gt=0.0, le=1.0)
    max_bus_load_error: float | None = Field(default=None, gt=0.0, le=1.0)
    nodes: list[EcuId] = Field(default_factory=list)
    controller_names: dict[EcuId, Identifier] = Field(default_factory=dict)
    modeling_stage: Literal["logical", "physical"] | None = None
    redundancy_requirement: Literal["none", "single_link_tolerant"] = "none"
    standby_link_refs: list[EthernetLinkId] = Field(default_factory=list)
    frer_streams: list[FrerStream] = Field(default_factory=list)

    @model_validator(mode="after")
    def _validate_bus_constraints(self) -> NetworkBus:
        if (
            self.max_bus_load_warn is not None
            and self.max_bus_load_error is not None
            and self.max_bus_load_warn > self.max_bus_load_error
        ):
            raise ValueError(
                f"NetworkBus '{self.id}' max_bus_load_warn ({self.max_bus_load_warn}) "
                f"must be <= max_bus_load_error ({self.max_bus_load_error})"
            )
        if self.vlan_id is not None and self.bus_type != "AUTOMOTIVE_ETHERNET":
            raise ValueError(
                f"NetworkBus '{self.id}' vlan_id is only valid for AUTOMOTIVE_ETHERNET buses"
            )
        if self.bus_type != "AUTOMOTIVE_ETHERNET" and (
            self.standby_link_refs or self.frer_streams or self.redundancy_requirement != "none"
        ):
            raise ValueError("Ethernet forwarding configuration requires an Ethernet network")
        if self.data_bitrate_kbps is not None:
            if self.bus_type != "CAN_FD":
                raise ValueError(
                    f"NetworkBus '{self.id}' data_bitrate_kbps is only valid for CAN_FD buses"
                )
            if self.data_bitrate_kbps < self.bitrate_kbps:
                raise ValueError(
                    f"NetworkBus '{self.id}' data_bitrate_kbps ({self.data_bitrate_kbps}) "
                    f"must be >= bitrate_kbps ({self.bitrate_kbps})"
                )
        return self


class FuseChannel(StrictModel):
    """Protected eFuse or relay channel within a PowerDomain."""

    id: PowerId
    name: str = Field(min_length=1)
    rated_current_a: float = Field(gt=0.0)
    derating_factor: float | None = Field(default=None, gt=0.0, le=1.0)
    wire_gauge_mm2: float | None = Field(default=None, gt=0.0)
    output_terminal: str | None = Field(default=None, min_length=1)
    wake_capable: bool = False
    description: str = ""
    asil: ASIL = ASIL.QM
    req_refs: list[ReqId] = Field(default_factory=list)
    variants: VariantSpec = Field(default_factory=lambda: ["all"])
    tags: list[str] = Field(default_factory=list)


class PowerDomain(BaseEntity):
    """Power Distribution Center (PDC) or Zonal eFuse domain."""

    id: PowerId
    supply_voltage_v: float = Field(default=12.0, gt=0.0)
    source_ref: PowerId | None = None
    capacity_w: float | None = Field(default=None, gt=0.0)
    source_capacity_w: float | None = Field(default=None, gt=0.0)
    host_ecu_ref: EcuId | None = None
    channels: list[FuseChannel] = Field(default_factory=list)


class TopologyFile(StrictModel):
    """Allowed top-level structure for YAML files under topology/."""

    ecus: list[ECU] = Field(default_factory=list)
    networks: list[NetworkBus] = Field(default_factory=list)
    ethernet_links: list[EthernetLink] = Field(default_factory=list)
    power_domains: list[PowerDomain] = Field(default_factory=list)
    harnesses: list[Harness] = Field(default_factory=list)
