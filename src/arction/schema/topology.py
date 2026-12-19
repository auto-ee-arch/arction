"""Physical topology layer schema (topology/)."""

from __future__ import annotations

import ipaddress
from typing import Annotated, Any, Literal

from pydantic import (
    Field,
    SerializerFunctionWrapHandler,
    field_validator,
    model_serializer,
    model_validator,
)

from arction.schema.architecture_resources import HardwareChannel, PowerConsumption
from arction.schema.common import (
    ASIL,
    BaseEntity,
    BomItemId,
    BusId,
    ConnId,
    EcuId,
    EthernetLinkId,
    FrameId,
    HarnessId,
    Identifier,
    NmClusterId,
    PduId,
    PowerId,
    ReqId,
    StrictModel,
    VariantSpec,
    omit_default_fields,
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
    return_path_ref: PowerId | None = None
    switchover_time_ms: float | None = Field(default=None, ge=0.0)
    backup_runtime_min: float | None = Field(default=None, gt=0.0)

    @model_validator(mode="after")
    def _validate_pin_pair(self) -> PowerInput:
        if (self.connector_id is None) != (self.pin is None):
            raise ValueError(
                f"PowerInput for '{self.source_ref}' must specify both 'connector_id' and 'pin' "
                "or neither"
            )
        return self


class BusInterface(StrictModel):
    """Architecture-level ECU communication controller / transceiver port resource (ADR 0035)."""

    id: Identifier
    protocol: Literal["CAN", "CAN_FD", "LIN", "AUTOMOTIVE_ETHERNET"]
    controller: str = ""
    transceiver: str = ""
    max_bitrate_bps: int | None = Field(default=None, gt=0)
    max_data_bitrate_bps: int | None = Field(default=None, gt=0)
    connector_label: str | None = None
    pin_label: str | None = None
    shared_group: Identifier | None = None
    reserved: bool = False
    assigned_bus_ref: BusId | None = None

    @model_validator(mode="after")
    def _validate_interface_rates(self) -> BusInterface:
        if self.max_data_bitrate_bps is not None:
            if self.protocol != "CAN_FD":
                raise ValueError(
                    f"BusInterface '{self.id}' max_data_bitrate_bps is only valid for CAN_FD"
                )
            if (
                self.max_bitrate_bps is not None
                and self.max_data_bitrate_bps < self.max_bitrate_bps
            ):
                raise ValueError(
                    f"BusInterface '{self.id}' max_data_bitrate_bps ({self.max_data_bitrate_bps}) "
                    f"must be >= max_bitrate_bps ({self.max_bitrate_bps})"
                )
        return self


VlanId = Annotated[int, Field(ge=1, le=4094)]
EthernetSpeed = Literal[100, 1000]


class EthQueue(StrictModel):
    """Ethernet egress QoS queue configuration per PCP (Schema 1.5, ADR 0046)."""

    pcp: int = Field(ge=0, le=7)
    priority: int = Field(default=0, ge=0, le=7)
    bandwidth_budget_mbps: float = Field(gt=0.0)
    shaper: Literal["strict", "cbs", "tas", "none"] = "strict"


SCHEMA_1_5_ETH_PORT_FIELDS: tuple[str, ...] = ("queues", "time_sync_role")


class EthernetPort(StrictModel):
    """ECU-local Ethernet PHY. An empty VLAN list passes all VLANs."""

    name: Identifier
    phy: Literal["100BASE-T1", "1000BASE-T1"]
    speed_mbps: EthernetSpeed
    vlan_ids: list[VlanId] = Field(default_factory=list)
    connector_id: ConnId | None = None
    pins: list[str] = Field(default_factory=list)
    queues: list[EthQueue] = Field(default_factory=list)
    time_sync_role: Literal["master", "slave", "none"] = "none"

    @model_serializer(mode="wrap")
    def _omit_schema_1_5_port_defaults(self, handler: SerializerFunctionWrapHandler) -> Any:
        return omit_default_fields(self, handler(self), SCHEMA_1_5_ETH_PORT_FIELDS)


class EthernetSwitch(StrictModel):
    """An embedded switch bridges its named ports, subject to VLAN filters."""

    name: Identifier
    ports: list[Identifier] = Field(min_length=1)
    vlan_ids: list[VlanId] = Field(default_factory=list)


class EthernetEndpoint(StrictModel):
    """A port is addressed within its owning ECU."""

    ecu_ref: EcuId
    port: Identifier


SCHEMA_1_6_BOM_ENTITY_FIELDS: tuple[str, ...] = (
    "bom_refs",
    "wire_length_m",
    "wire_cross_section_mm2",
    "weight_g",
)
SCHEMA_1_6_TOPOLOGY_COLLECTIONS: tuple[str, ...] = ("bom_catalog",)

BomCategory = Literal["ecu", "transceiver", "connector", "harness", "power", "sensor", "actuator"]
BomEstimateSource = Literal["supplier_quote", "catalog", "estimated", "unknown"]


class BomCatalogItem(BaseEntity):
    """Hardware BOM resource and cost catalog entry (Schema 1.6, ADR 0052)."""

    id: BomItemId
    name: str = ""
    part_number: str = Field(min_length=1)
    part_version: str = ""
    category: BomCategory
    unit_cost: float | None = Field(default=None, ge=0.0)
    currency: str = Field(default="USD", min_length=1)
    region: str = ""
    weight_g: float | None = Field(default=None, ge=0.0)
    estimate_source: BomEstimateSource = "unknown"
    shared_unit: bool = False

    @model_validator(mode="after")
    def _default_bom_name(self) -> BomCatalogItem:
        if not self.name:
            object.__setattr__(self, "name", self.part_number)
        return self


class EthernetLink(BaseEntity):
    """A point-to-point physical cable separate from logical domain membership."""

    id: EthernetLinkId
    a: EthernetEndpoint
    b: EthernetEndpoint
    speed_mbps: EthernetSpeed
    harness_ref: HarnessId | None = None
    # Schema 1.6 BOM / harness sizing fields (ADR 0052). All optional.
    bom_refs: list[BomItemId] = Field(default_factory=list)
    wire_length_m: float | None = Field(default=None, ge=0.0)
    wire_cross_section_mm2: float | None = Field(default=None, gt=0.0)
    weight_g: float | None = Field(default=None, ge=0.0)

    @model_serializer(mode="wrap")
    def _omit_schema_1_6_link_defaults(self, handler: SerializerFunctionWrapHandler) -> Any:
        return omit_default_fields(self, handler(self), SCHEMA_1_6_BOM_ENTITY_FIELDS)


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
    bus_interfaces: list[BusInterface] = Field(default_factory=list)
    connectors: list[Connector] = Field(default_factory=list)
    ethernet_ports: list[EthernetPort] = Field(default_factory=list)
    ethernet_switches: list[EthernetSwitch] = Field(default_factory=list)
    # Schema 1.6 BOM / harness sizing fields (ADR 0052). All optional.
    bom_refs: list[BomItemId] = Field(default_factory=list)
    wire_length_m: float | None = Field(default=None, ge=0.0)
    wire_cross_section_mm2: float | None = Field(default=None, gt=0.0)
    weight_g: float | None = Field(default=None, ge=0.0)

    @model_serializer(mode="wrap")
    def _omit_schema_1_6_ecu_defaults(self, handler: SerializerFunctionWrapHandler) -> Any:
        return omit_default_fields(self, handler(self), SCHEMA_1_6_BOM_ENTITY_FIELDS)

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
        seen_if: set[str] = set()
        for iface in self.bus_interfaces:
            if iface.id in seen_if:
                raise ValueError(
                    f"ECU '{self.id}' declares duplicate bus_interface id '{iface.id}'"
                )
            seen_if.add(iface.id)
        return self


class LinScheduleSlot(StrictModel):
    """Ordered slot entry in a LIN schedule table (ADR 0036)."""

    frame_ref: FrameId | None = None
    slot_type: Literal["unconditional", "event_triggered", "sporadic", "diagnostic"] = (
        "unconditional"
    )
    delay_ms: float = Field(gt=0.0)
    jitter_ms: float = Field(default=0.0, ge=0.0)
    description: str = ""


class LinScheduleTable(StrictModel):
    """Named LIN schedule table for a specific operating mode (ADR 0036)."""

    id: Identifier
    name: str = Field(min_length=1)
    operating_mode: Identifier = "normal"
    slots: list[LinScheduleSlot] = Field(default_factory=list)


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
    bitrate_kbps: int | None = Field(default=None, gt=0)
    data_bitrate_kbps: int | None = Field(default=None, gt=0)
    bitrate_bps: int | None = Field(default=None, gt=0)
    data_bitrate_bps: int | None = Field(default=None, gt=0)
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
    lin_master_ref: EcuId | None = None
    lin_schedule_tables: list[LinScheduleTable] = Field(default_factory=list)
    allowed_vlan_routers: list[EcuId] = Field(default_factory=list)
    tsn_schedule_defined: bool = False
    failover_recovery_ms: float | None = Field(default=None, ge=0.0)
    # Schema 1.6 BOM / harness sizing fields (ADR 0052). All optional.
    bom_refs: list[BomItemId] = Field(default_factory=list)
    wire_length_m: float | None = Field(default=None, ge=0.0)
    wire_cross_section_mm2: float | None = Field(default=None, gt=0.0)
    weight_g: float | None = Field(default=None, ge=0.0)

    @model_serializer(mode="wrap")
    def _omit_schema_1_5_bus_defaults(self, handler: SerializerFunctionWrapHandler) -> Any:
        return omit_default_fields(
            self,
            handler(self),
            (*SCHEMA_1_5_BUS_FIELDS, *SCHEMA_1_6_BOM_ENTITY_FIELDS),
        )

    @property
    def effective_bitrate_bps(self) -> int:
        if self.bitrate_bps is not None:
            return self.bitrate_bps
        assert self.bitrate_kbps is not None
        return self.bitrate_kbps * 1000

    @property
    def effective_data_bitrate_bps(self) -> int | None:
        if self.data_bitrate_bps is not None:
            return self.data_bitrate_bps
        if self.data_bitrate_kbps is not None:
            return self.data_bitrate_kbps * 1000
        return None

    @property
    def effective_bitrate_kbps(self) -> int | float:
        bps = self.effective_bitrate_bps
        return bps // 1000 if bps % 1000 == 0 else bps / 1000.0

    @property
    def effective_data_bitrate_kbps(self) -> int | float | None:
        data_bps = self.effective_data_bitrate_bps
        if data_bps is None:
            return None
        return data_bps // 1000 if data_bps % 1000 == 0 else data_bps / 1000.0

    @model_validator(mode="after")
    def _validate_bus_constraints(self) -> NetworkBus:
        if self.bitrate_bps is None and self.bitrate_kbps is None:
            raise ValueError(
                f"NetworkBus '{self.id}' must specify 'bitrate_bps' or 'bitrate_kbps'"
            )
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
            self.standby_link_refs
            or self.frer_streams
            or self.redundancy_requirement != "none"
            or self.allowed_vlan_routers
            or self.tsn_schedule_defined
            or self.failover_recovery_ms is not None
        ):
            raise ValueError("Ethernet forwarding configuration requires an Ethernet network")
        if self.bus_type != "LIN" and (
            self.lin_master_ref is not None or self.lin_schedule_tables
        ):
            raise ValueError(
                f"NetworkBus '{self.id}' LIN master/schedule configuration requires bus_type='LIN'"
            )
        seen_tables: set[str] = set()
        for table in self.lin_schedule_tables:
            if table.id in seen_tables:
                raise ValueError(
                    f"NetworkBus '{self.id}' declares duplicate lin_schedule_table id '{table.id}'"
                )
            seen_tables.add(table.id)
        if self.data_bitrate_kbps is not None or self.data_bitrate_bps is not None:
            if self.bus_type != "CAN_FD":
                raise ValueError(
                    f"NetworkBus '{self.id}' data bitrate is only valid for CAN_FD buses"
                )
            eff_arb = self.effective_bitrate_bps
            eff_data = self.effective_data_bitrate_bps
            if eff_data is not None and eff_data < eff_arb:
                raise ValueError(
                    f"NetworkBus '{self.id}' data bitrate ({eff_data} bit/s) "
                    f"must be >= arbitration bitrate ({eff_arb} bit/s)"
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
    return_path_ref: PowerId | None = None
    switchover_time_ms: float | None = Field(default=None, ge=0.0)
    backup_runtime_min: float | None = Field(default=None, gt=0.0)
    channels: list[FuseChannel] = Field(default_factory=list)
    # Schema 1.6 BOM / harness sizing fields (ADR 0052). All optional.
    bom_refs: list[BomItemId] = Field(default_factory=list)
    wire_length_m: float | None = Field(default=None, ge=0.0)
    wire_cross_section_mm2: float | None = Field(default=None, gt=0.0)
    weight_g: float | None = Field(default=None, ge=0.0)

    @model_serializer(mode="wrap")
    def _omit_schema_1_6_power_defaults(self, handler: SerializerFunctionWrapHandler) -> Any:
        return omit_default_fields(self, handler(self), SCHEMA_1_6_BOM_ENTITY_FIELDS)


SCHEMA_1_5_BUS_FIELDS: tuple[str, ...] = (
    "allowed_vlan_routers",
    "tsn_schedule_defined",
    "failover_recovery_ms",
)
SCHEMA_1_5_TOPOLOGY_COLLECTIONS: tuple[str, ...] = ("nm_clusters",)


class NmCluster(BaseEntity):
    """Network Management cluster defining bus operating/sleep states (Schema 1.5, ADR 0046)."""

    id: NmClusterId
    name: str = ""
    bus_ref: BusId
    states: list[Identifier] = Field(
        default_factory=lambda: ["sleep", "wake", "run", "diagnostic"]
    )
    sleep_allowed_pdu_refs: list[PduId] = Field(default_factory=list)
    wake_ecu_refs: list[EcuId] = Field(default_factory=list)

    @model_validator(mode="after")
    def _default_nm_name(self) -> NmCluster:
        if not self.name:
            object.__setattr__(self, "name", self.id.split(".")[-1])
        return self


class TopologyFile(StrictModel):
    """Allowed top-level structure for YAML files under topology/."""

    ecus: list[ECU] = Field(default_factory=list)
    networks: list[NetworkBus] = Field(default_factory=list)
    ethernet_links: list[EthernetLink] = Field(default_factory=list)
    power_domains: list[PowerDomain] = Field(default_factory=list)
    harnesses: list[Harness] = Field(default_factory=list)
    nm_clusters: list[NmCluster] = Field(default_factory=list)
    bom_catalog: list[BomCatalogItem] = Field(default_factory=list)

    @model_serializer(mode="wrap")
    def _omit_schema_1_5_defaults(self, handler: SerializerFunctionWrapHandler) -> Any:
        return omit_default_fields(
            self,
            handler(self),
            (*SCHEMA_1_5_TOPOLOGY_COLLECTIONS, *SCHEMA_1_6_TOPOLOGY_COLLECTIONS),
        )
