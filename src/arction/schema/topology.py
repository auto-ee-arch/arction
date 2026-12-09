"""Physical topology layer schema (topology/)."""

from __future__ import annotations

from typing import Literal

from pydantic import Field

from arction.schema.common import (
    ASIL,
    BaseEntity,
    BusId,
    ConnId,
    EcuId,
    PowerId,
    StrictModel,
)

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


class ECU(BaseEntity):
    """Physical Electronic Control Unit, Zonal Controller, Sensor, or Actuator."""

    id: EcuId
    ecu_type: Literal["CENTRAL_COMPUTE", "ZONAL", "DOMAIN", "SMART_SENSOR", "ACTUATOR"]
    asil_capability: ASIL
    os_platform: Literal["AUTOSAR_CP", "AUTOSAR_AP", "LINUX", "QNX", "BAREMETAL"]
    wake_capable: bool = False
    ip_address: str | None = None
    power_in: PowerInput | None = None
    connectors: list[Connector] = Field(default_factory=list)


class NetworkBus(BaseEntity):
    """Physical communication bus or Automotive Ethernet segment."""

    id: BusId
    bus_type: Literal["CAN", "CAN_FD", "LIN", "AUTOMOTIVE_ETHERNET"]
    bitrate_kbps: int = Field(gt=0)
    data_bitrate_kbps: int | None = Field(default=None, gt=0)
    vlan_id: int | None = Field(default=None, ge=1, le=4094)
    wake_capable: bool = False
    max_bus_load_warn: float | None = Field(default=None, gt=0.0, le=1.0)
    max_bus_load_error: float | None = Field(default=None, gt=0.0, le=1.0)
    nodes: list[EcuId] = Field(default_factory=list)


class FuseChannel(StrictModel):
    """Protected eFuse or relay channel within a PowerDomain."""

    id: PowerId
    name: str = Field(min_length=1)
    rated_current_a: float = Field(gt=0.0)
    derating_factor: float | None = Field(default=None, gt=0.0, le=1.0)
    wire_gauge_mm2: float | None = Field(default=None, gt=0.0)
    wake_capable: bool = False
    description: str = ""


class PowerDomain(BaseEntity):
    """Power Distribution Center (PDC) or Zonal eFuse domain."""

    id: PowerId
    supply_voltage_v: float = Field(default=12.0, gt=0.0)
    host_ecu_ref: EcuId | None = None
    channels: list[FuseChannel] = Field(default_factory=list)


class TopologyFile(StrictModel):
    """Allowed top-level structure for YAML files under topology/."""

    ecus: list[ECU] = Field(default_factory=list)
    networks: list[NetworkBus] = Field(default_factory=list)
    power_domains: list[PowerDomain] = Field(default_factory=list)
