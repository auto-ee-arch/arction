"""Deterministic 52-ECU / 1,050+ signal zonal EV architecture generator."""

from __future__ import annotations

import itertools
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

from pydantic import BaseModel
from ruamel.yaml import YAML

from arction.core.loader import LoadedProject
from arction.drc.network import occupied_bits
from arction.schema.common import ASIL, E2EProfile, SourceLocation, VariantSpec
from arction.schema.deployment import (
    CommunicationBinding,
    DeploymentFile,
    FrameBinding,
    PinoutMapping,
    ServiceBinding,
    SignalRouting,
    SoftwareAllocation,
)
from arction.schema.functional import (
    Function,
    FunctionalChain,
    FunctionalChainStep,
    FunctionalFile,
    LogicalComponent,
    Port,
)
from arction.schema.interfaces import (
    E2EProtection,
    Frame,
    FrameSignalMapping,
    InterfacesFile,
    ServiceDatatype,
    ServiceEvent,
    ServiceField,
    ServiceFieldParam,
    ServiceInterface,
    ServiceMethod,
    Signal,
    SignalDatatype,
)
from arction.schema.project import ArctionConfig, DRCSettings
from arction.schema.requirements import RequirementsFile, RequirementStub
from arction.schema.topology import (
    ECU,
    Connector,
    FuseChannel,
    NetworkBus,
    Pin,
    PinRole,
    PowerDomain,
    PowerInput,
    TopologyFile,
)
from arction.schema.variants import FeatureFlag, VariantsFile, VehicleVariant


@dataclass(frozen=True)
class _BusSpec:
    id: str
    name: str
    bus_type: Literal["CAN", "CAN_FD", "AUTOMOTIVE_ETHERNET"]
    bitrate_kbps: int
    data_bitrate_kbps: int | None
    vlan_id: int | None
    wake_capable: bool
    description: str


@dataclass(frozen=True)
class _FuseSpec:
    id: str
    domain_id: str
    name: str
    rated_current_a: float
    wire_gauge_mm2: float
    wake_capable: bool
    description: str


@dataclass(frozen=True)
class _EcuSpec:
    id: str
    name: str
    domain: str
    ecu_type: Literal["CENTRAL_COMPUTE", "ZONAL", "DOMAIN", "SMART_SENSOR", "ACTUATOR"]
    asil: ASIL
    os_platform: Literal["AUTOSAR_CP", "AUTOSAR_AP", "LINUX", "QNX", "BAREMETAL"]
    wake_capable: bool
    ip_address: str | None
    fuse_id: str | None
    current_a: float
    buses: tuple[str, ...]
    description: str


@dataclass(frozen=True)
class _DomainFrameTemplate:
    domain: str
    bus_id: str
    tx_ecu: str
    rx_ecus: tuple[str, ...]
    gateway_ecu: str | None
    target_bus: str | None
    prod_comp: str
    cons_comp: str
    asil: ASIL
    cycle_ms: float
    dlc: int
    frame_slug: str
    signal_prefix: str
    signal_count: int
    variants: VariantSpec
    req_ref: str
    wake_only: bool = False


_BUS_SPECS: tuple[_BusSpec, ...] = (
    _BusSpec(
        id="bus:eth_backbone_ctrl",
        name="Ethernet Control Backbone",
        bus_type="AUTOMOTIVE_ETHERNET",
        bitrate_kbps=1_000_000,
        data_bitrate_kbps=None,
        vlan_id=10,
        wake_capable=True,
        description="1000BASE-T1 zonal control and SOME/IP service backbone (VLAN 10)",
    ),
    _BusSpec(
        id="bus:eth_backbone_adas",
        name="Ethernet ADAS Backbone",
        bus_type="AUTOMOTIVE_ETHERNET",
        bitrate_kbps=1_000_000,
        data_bitrate_kbps=None,
        vlan_id=20,
        wake_capable=False,
        description="1000BASE-T1 ADAS perception and sensor fusion backbone (VLAN 20)",
    ),
    _BusSpec(
        id="bus:canfd_fl",
        name="Front-Left Zonal CAN-FD",
        bus_type="CAN_FD",
        bitrate_kbps=500,
        data_bitrate_kbps=2000,
        vlan_id=None,
        wake_capable=True,
        description="Front-Left zonal CAN-FD bus (500/2000 kbps)",
    ),
    _BusSpec(
        id="bus:canfd_fr",
        name="Front-Right Zonal CAN-FD",
        bus_type="CAN_FD",
        bitrate_kbps=500,
        data_bitrate_kbps=2000,
        vlan_id=None,
        wake_capable=True,
        description="Front-Right zonal CAN-FD bus (500/2000 kbps)",
    ),
    _BusSpec(
        id="bus:canfd_rl",
        name="Rear-Left Zonal CAN-FD",
        bus_type="CAN_FD",
        bitrate_kbps=500,
        data_bitrate_kbps=2000,
        vlan_id=None,
        wake_capable=True,
        description="Rear-Left zonal CAN-FD bus (500/2000 kbps)",
    ),
    _BusSpec(
        id="bus:canfd_rr",
        name="Rear-Right Zonal CAN-FD",
        bus_type="CAN_FD",
        bitrate_kbps=500,
        data_bitrate_kbps=2000,
        vlan_id=None,
        wake_capable=True,
        description="Rear-Right zonal CAN-FD bus (500/2000 kbps)",
    ),
    _BusSpec(
        id="bus:can_chassis",
        name="Chassis Safety CAN",
        bus_type="CAN",
        bitrate_kbps=500,
        data_bitrate_kbps=None,
        vlan_id=None,
        wake_capable=True,
        description="Dedicated 500 kbps Classical CAN for chassis dynamics and braking",
    ),
    _BusSpec(
        id="bus:can_body",
        name="Body & Comfort CAN",
        bus_type="CAN",
        bitrate_kbps=500,
        data_bitrate_kbps=None,
        vlan_id=None,
        wake_capable=True,
        description="500 kbps Classical CAN for body access, HVAC, and interior comfort",
    ),
)

_FUSE_SPECS: tuple[_FuseSpec, ...] = (
    _FuseSpec(
        "pwr:ch_hpc_adas",
        "pwr:pdc_primary",
        "F01 HPC ADAS",
        40.0,
        4.0,
        False,
        "ADAS compute supply",
    ),
    _FuseSpec(
        "pwr:ch_hpc_vehicle",
        "pwr:pdc_primary",
        "F02 HPC Vehicle",
        35.0,
        4.0,
        True,
        "Vehicle compute KL30",
    ),
    _FuseSpec(
        "pwr:ch_zonal_fl",
        "pwr:pdc_primary",
        "F03 Zonal FL",
        30.0,
        2.5,
        True,
        "Front-Left zonal controller",
    ),
    _FuseSpec(
        "pwr:ch_zonal_fr",
        "pwr:pdc_primary",
        "F04 Zonal FR",
        30.0,
        2.5,
        True,
        "Front-Right zonal controller",
    ),
    _FuseSpec(
        "pwr:ch_zonal_rl",
        "pwr:pdc_primary",
        "F05 Zonal RL",
        30.0,
        2.5,
        True,
        "Rear-Left zonal controller",
    ),
    _FuseSpec(
        "pwr:ch_zonal_rr",
        "pwr:pdc_primary",
        "F06 Zonal RR",
        30.0,
        2.5,
        True,
        "Rear-Right zonal controller",
    ),
    _FuseSpec(
        "pwr:ch_chassis_sens",
        "pwr:pdc_primary",
        "F07 Chassis Sensors",
        15.0,
        1.0,
        False,
        "Wheel/IMU/steering sensors",
    ),
    _FuseSpec(
        "pwr:ch_chassis_act",
        "pwr:pdc_primary",
        "F08 Chassis Actuators",
        60.0,
        6.0,
        True,
        "EPS/ESC/Air suspension",
    ),
    _FuseSpec(
        "pwr:ch_adas_sens",
        "pwr:pdc_secondary",
        "F09 ADAS Sensors",
        25.0,
        2.5,
        False,
        "Camera/Radars/LiDAR",
    ),
    _FuseSpec(
        "pwr:ch_fl_lighting",
        "pwr:pdc_secondary",
        "F10 Front Lighting",
        25.0,
        2.5,
        True,
        "Front Matrix headlights",
    ),
    _FuseSpec(
        "pwr:ch_rl_lighting",
        "pwr:pdc_secondary",
        "F11 Rear Lighting",
        20.0,
        1.5,
        True,
        "Rear taillights & charge flap",
    ),
    _FuseSpec(
        "pwr:ch_zone_sensors",
        "pwr:pdc_secondary",
        "F12 Zone Sensors",
        15.0,
        1.0,
        True,
        "Ambient/rain/corner sensors",
    ),
    _FuseSpec(
        "pwr:ch_pt_hv",
        "pwr:pdc_secondary",
        "F13 Powertrain HV Ctrl",
        35.0,
        4.0,
        True,
        "BMS/OBC/DCDC/Inverters",
    ),
    _FuseSpec(
        "pwr:ch_thermal",
        "pwr:pdc_secondary",
        "F14 Thermal Mgmt",
        30.0,
        2.5,
        True,
        "Pumps/compressor/valves",
    ),
    _FuseSpec(
        "pwr:ch_body_door",
        "pwr:pdc_secondary",
        "F15 Body & Doors",
        25.0,
        2.5,
        True,
        "Door latches & modules",
    ),
    _FuseSpec(
        "pwr:ch_comfort",
        "pwr:pdc_secondary",
        "F16 Cabin & IVI",
        35.0,
        4.0,
        True,
        "Seats/HVAC/Ambient/IVI",
    ),
)

# Exactly 52 ECUs: 2 HPC + 4 Zonal + 1 PDC + 45 Domain Sensors/Actuators
_ECU_SPECS: tuple[_EcuSpec, ...] = (
    # 2 Central Compute HPCs
    _EcuSpec(
        "ecu:hpc_adas",
        "HPC ADAS Compute",
        "adas",
        "CENTRAL_COMPUTE",
        ASIL.ASIL_D,
        "AUTOSAR_AP",
        True,
        "10.10.20.10",
        "pwr:ch_hpc_adas",
        22.0,
        ("bus:eth_backbone_adas", "bus:eth_backbone_ctrl"),
        "Central ADAS perception and trajectory planning compute",
    ),
    _EcuSpec(
        "ecu:hpc_vehicle",
        "HPC Vehicle Compute",
        "vehicle",
        "CENTRAL_COMPUTE",
        ASIL.ASIL_D,
        "AUTOSAR_AP",
        True,
        "10.10.10.10",
        "pwr:ch_hpc_vehicle",
        18.0,
        ("bus:eth_backbone_ctrl", "bus:eth_backbone_adas", "bus:can_chassis", "bus:can_body"),
        "Central Vehicle Dynamics, Lighting, Powertrain, Thermal, and Body HPC",
    ),
    # 4 Zonal Controllers
    _EcuSpec(
        "ecu:zonal_fl",
        "Zonal Controller FL",
        "zonal",
        "ZONAL",
        ASIL.ASIL_D,
        "AUTOSAR_CP",
        True,
        "10.10.10.21",
        "pwr:ch_zonal_fl",
        12.0,
        ("bus:eth_backbone_ctrl", "bus:canfd_fl"),
        "Front-Left Zonal Gateway & I/O Aggregator",
    ),
    _EcuSpec(
        "ecu:zonal_fr",
        "Zonal Controller FR",
        "zonal",
        "ZONAL",
        ASIL.ASIL_D,
        "AUTOSAR_CP",
        True,
        "10.10.10.22",
        "pwr:ch_zonal_fr",
        12.0,
        ("bus:eth_backbone_ctrl", "bus:canfd_fr"),
        "Front-Right Zonal Gateway & I/O Aggregator",
    ),
    _EcuSpec(
        "ecu:zonal_rl",
        "Zonal Controller RL",
        "zonal",
        "ZONAL",
        ASIL.ASIL_C,
        "AUTOSAR_CP",
        True,
        "10.10.10.23",
        "pwr:ch_zonal_rl",
        11.0,
        ("bus:eth_backbone_ctrl", "bus:canfd_rl"),
        "Rear-Left Zonal Gateway & HV/Thermal Bridge",
    ),
    _EcuSpec(
        "ecu:zonal_rr",
        "Zonal Controller RR",
        "zonal",
        "ZONAL",
        ASIL.ASIL_C,
        "AUTOSAR_CP",
        True,
        "10.10.10.24",
        "pwr:ch_zonal_rr",
        11.0,
        ("bus:eth_backbone_ctrl", "bus:canfd_rr"),
        "Rear-Right Zonal Gateway & Rear Axle Bridge",
    ),
    # 1 Main PDC
    _EcuSpec(
        "ecu:pdc_main",
        "Main Power Distribution Center",
        "power",
        "DOMAIN",
        ASIL.ASIL_B,
        "AUTOSAR_CP",
        True,
        "10.10.10.30",
        None,
        0.0,
        ("bus:eth_backbone_ctrl",),
        "Primary eFuse smart Power Distribution Center",
    ),
    # Lighting (6)
    _EcuSpec(
        "ecu:sens_ambient_light",
        "Ambient Light Sensor",
        "lighting",
        "SMART_SENSOR",
        ASIL.ASIL_B,
        "BAREMETAL",
        True,
        None,
        "pwr:ch_zone_sensors",
        0.4,
        ("bus:canfd_fl",),
        "Windshield ambient lux sensor",
    ),
    _EcuSpec(
        "ecu:sens_rain_light",
        "Rain & Solar Sensor",
        "lighting",
        "SMART_SENSOR",
        ASIL.ASIL_A,
        "BAREMETAL",
        True,
        None,
        "pwr:ch_zone_sensors",
        0.5,
        ("bus:canfd_fr",),
        "Optical rain & solar load sensor",
    ),
    _EcuSpec(
        "ecu:act_headlight_fl",
        "Matrix Headlight FL",
        "lighting",
        "ACTUATOR",
        ASIL.ASIL_B,
        "BAREMETAL",
        True,
        None,
        "pwr:ch_fl_lighting",
        6.5,
        ("bus:canfd_fl",),
        "Front-left adaptive Matrix LED module",
    ),
    _EcuSpec(
        "ecu:act_headlight_fr",
        "Matrix Headlight FR",
        "lighting",
        "ACTUATOR",
        ASIL.ASIL_B,
        "BAREMETAL",
        True,
        None,
        "pwr:ch_fl_lighting",
        6.5,
        ("bus:canfd_fr",),
        "Front-right adaptive Matrix LED module",
    ),
    _EcuSpec(
        "ecu:act_taillight_rl",
        "Rear Taillight RL",
        "lighting",
        "ACTUATOR",
        ASIL.ASIL_B,
        "BAREMETAL",
        True,
        None,
        "pwr:ch_rl_lighting",
        3.2,
        ("bus:canfd_rl",),
        "Rear-left LED brake/turn/tail cluster",
    ),
    _EcuSpec(
        "ecu:act_taillight_rr",
        "Rear Taillight RR",
        "lighting",
        "ACTUATOR",
        ASIL.ASIL_B,
        "BAREMETAL",
        True,
        None,
        "pwr:ch_rl_lighting",
        3.2,
        ("bus:canfd_rr",),
        "Rear-right LED brake/turn/tail cluster",
    ),
    # Chassis (7)
    _EcuSpec(
        "ecu:sens_wheel_spd_fl",
        "Wheel Speed Sensor FL",
        "chassis",
        "SMART_SENSOR",
        ASIL.ASIL_D,
        "BAREMETAL",
        False,
        None,
        "pwr:ch_chassis_sens",
        0.3,
        ("bus:can_chassis",),
        "Active Hall wheel speed sensor FL",
    ),
    _EcuSpec(
        "ecu:sens_wheel_spd_fr",
        "Wheel Speed Sensor FR",
        "chassis",
        "SMART_SENSOR",
        ASIL.ASIL_D,
        "BAREMETAL",
        False,
        None,
        "pwr:ch_chassis_sens",
        0.3,
        ("bus:can_chassis",),
        "Active Hall wheel speed sensor FR",
    ),
    _EcuSpec(
        "ecu:sens_steering_angle",
        "Steering Angle Sensor",
        "chassis",
        "SMART_SENSOR",
        ASIL.ASIL_D,
        "BAREMETAL",
        False,
        None,
        "pwr:ch_chassis_sens",
        0.6,
        ("bus:can_chassis",),
        "Dual-channel steering column angle/torque",
    ),
    _EcuSpec(
        "ecu:sens_imu_yaw",
        "6-DOF IMU & Yaw Sensor",
        "chassis",
        "SMART_SENSOR",
        ASIL.ASIL_D,
        "BAREMETAL",
        False,
        None,
        "pwr:ch_chassis_sens",
        0.8,
        ("bus:can_chassis",),
        "Central 6-axis inertial measurement unit",
    ),
    _EcuSpec(
        "ecu:act_eps_rack",
        "Electric Power Steering",
        "chassis",
        "ACTUATOR",
        ASIL.ASIL_D,
        "AUTOSAR_CP",
        False,
        None,
        "pwr:ch_chassis_act",
        18.0,
        ("bus:can_chassis",),
        "Dual-winding steer-by-wire EPS rack",
    ),
    _EcuSpec(
        "ecu:act_ibrake_esc",
        "Integrated Brake ESC",
        "chassis",
        "ACTUATOR",
        ASIL.ASIL_D,
        "AUTOSAR_CP",
        True,
        None,
        "pwr:ch_chassis_act",
        16.0,
        ("bus:can_chassis",),
        "Electro-hydraulic brake-by-wire & ESC",
    ),
    _EcuSpec(
        "ecu:act_air_susp_ctrl",
        "Air Suspension ECU",
        "chassis",
        "ACTUATOR",
        ASIL.ASIL_B,
        "AUTOSAR_CP",
        False,
        None,
        "pwr:ch_chassis_act",
        9.0,
        ("bus:canfd_rr",),
        "Dual-chamber air spring & damper controller",
    ),
    # ADAS (7)
    _EcuSpec(
        "ecu:sens_front_cam",
        "Front ADAS Camera",
        "adas",
        "SMART_SENSOR",
        ASIL.ASIL_C,
        "QNX",
        False,
        "10.10.20.31",
        "pwr:ch_adas_sens",
        4.5,
        ("bus:eth_backbone_adas",),
        "8MP trifocal forward perception camera",
    ),
    _EcuSpec(
        "ecu:sens_front_radar",
        "Front Long-Range Radar",
        "adas",
        "SMART_SENSOR",
        ASIL.ASIL_C,
        "AUTOSAR_CP",
        False,
        None,
        "pwr:ch_adas_sens",
        2.5,
        ("bus:canfd_fl",),
        "77 GHz 4D imaging front radar",
    ),
    _EcuSpec(
        "ecu:sens_corner_radar_fl",
        "Corner Radar FL",
        "adas",
        "SMART_SENSOR",
        ASIL.ASIL_B,
        "AUTOSAR_CP",
        False,
        None,
        "pwr:ch_adas_sens",
        1.8,
        ("bus:canfd_fl",),
        "77 GHz front-left corner radar",
    ),
    _EcuSpec(
        "ecu:sens_corner_radar_fr",
        "Corner Radar FR",
        "adas",
        "SMART_SENSOR",
        ASIL.ASIL_B,
        "AUTOSAR_CP",
        False,
        None,
        "pwr:ch_adas_sens",
        1.8,
        ("bus:canfd_fr",),
        "77 GHz front-right corner radar",
    ),
    _EcuSpec(
        "ecu:sens_corner_radar_rl",
        "Corner Radar RL",
        "adas",
        "SMART_SENSOR",
        ASIL.ASIL_B,
        "AUTOSAR_CP",
        False,
        None,
        "pwr:ch_zone_sensors",
        1.8,
        ("bus:canfd_rl",),
        "77 GHz rear-left corner radar",
    ),
    _EcuSpec(
        "ecu:sens_corner_radar_rr",
        "Corner Radar RR",
        "adas",
        "SMART_SENSOR",
        ASIL.ASIL_B,
        "AUTOSAR_CP",
        False,
        None,
        "pwr:ch_zone_sensors",
        1.8,
        ("bus:canfd_rr",),
        "77 GHz rear-right corner radar",
    ),
    _EcuSpec(
        "ecu:sens_lidar_roof",
        "Roof LiDAR Sensor",
        "adas",
        "SMART_SENSOR",
        ASIL.ASIL_B,
        "LINUX",
        False,
        "10.10.20.32",
        "pwr:ch_adas_sens",
        5.5,
        ("bus:eth_backbone_adas",),
        "Solid-state 1550nm roof LiDAR",
    ),
    # Powertrain (7)
    _EcuSpec(
        "ecu:sens_bms_pack",
        "HV Battery Mgmt System",
        "powertrain",
        "DOMAIN",
        ASIL.ASIL_C,
        "AUTOSAR_CP",
        True,
        None,
        "pwr:ch_pt_hv",
        3.5,
        ("bus:canfd_rl",),
        "800V pack cell supervisor & contactor BMS",
    ),
    _EcuSpec(
        "ecu:act_inverter_rear",
        "Rear SiC Inverter",
        "powertrain",
        "ACTUATOR",
        ASIL.ASIL_D,
        "AUTOSAR_CP",
        False,
        None,
        "pwr:ch_pt_hv",
        6.5,
        ("bus:canfd_rr",),
        "Rear axle 300kW SiC traction inverter",
    ),
    _EcuSpec(
        "ecu:act_inverter_front",
        "Front SiC Inverter",
        "powertrain",
        "ACTUATOR",
        ASIL.ASIL_C,
        "AUTOSAR_CP",
        False,
        None,
        "pwr:ch_pt_hv",
        5.5,
        ("bus:canfd_fl",),
        "Front axle 180kW AWD traction inverter",
    ),
    _EcuSpec(
        "ecu:act_obc_charger",
        "On-Board Charger 22kW",
        "powertrain",
        "ACTUATOR",
        ASIL.ASIL_B,
        "AUTOSAR_CP",
        True,
        None,
        "pwr:ch_pt_hv",
        4.0,
        ("bus:canfd_rl",),
        "Bidirectional V2L/AC onboard charger",
    ),
    _EcuSpec(
        "ecu:act_dcdc_conv",
        "HV-LV DC/DC Converter",
        "powertrain",
        "ACTUATOR",
        ASIL.ASIL_B,
        "AUTOSAR_CP",
        True,
        None,
        "pwr:ch_pt_hv",
        3.0,
        ("bus:canfd_fr",),
        "800V to 12V/48V isolated DC/DC converter",
    ),
    _EcuSpec(
        "ecu:sens_accel_pedal",
        "Dual-Hall Accel Pedal",
        "powertrain",
        "SMART_SENSOR",
        ASIL.ASIL_D,
        "BAREMETAL",
        False,
        None,
        "pwr:ch_chassis_sens",
        0.4,
        ("bus:can_chassis",),
        "Redundant accelerator pedal travel sensor",
    ),
    _EcuSpec(
        "ecu:sens_shifter_stalk",
        "PRND Drive Stalk",
        "powertrain",
        "SMART_SENSOR",
        ASIL.ASIL_B,
        "BAREMETAL",
        False,
        None,
        "pwr:ch_chassis_sens",
        0.5,
        ("bus:can_body",),
        "Steering column PRND gear selector stalk",
    ),
    # Thermal (6)
    _EcuSpec(
        "ecu:sens_coolant_temp_hv",
        "HV Coolant Temp Sensor",
        "thermal",
        "SMART_SENSOR",
        ASIL.ASIL_A,
        "BAREMETAL",
        True,
        None,
        "pwr:ch_thermal",
        0.4,
        ("bus:canfd_rl",),
        "Battery loop inlet/outlet temp array",
    ),
    _EcuSpec(
        "ecu:sens_cabin_temp",
        "Cabin Climate Sensor",
        "thermal",
        "SMART_SENSOR",
        ASIL.QM,
        "BAREMETAL",
        False,
        None,
        "pwr:ch_thermal",
        0.3,
        ("bus:can_body",),
        "Multi-zone IR cabin temp & humidity",
    ),
    _EcuSpec(
        "ecu:act_hv_compressor",
        "HV E-Compressor",
        "thermal",
        "ACTUATOR",
        ASIL.ASIL_A,
        "BAREMETAL",
        False,
        None,
        "pwr:ch_thermal",
        4.5,
        ("bus:canfd_fr",),
        "800V variable-speed heat-pump compressor",
    ),
    _EcuSpec(
        "ecu:act_coolant_pump_bat",
        "Battery Coolant Pump",
        "thermal",
        "ACTUATOR",
        ASIL.ASIL_B,
        "BAREMETAL",
        True,
        None,
        "pwr:ch_thermal",
        7.5,
        ("bus:canfd_rl",),
        "Brushless HV battery loop coolant pump",
    ),
    _EcuSpec(
        "ecu:act_chiller_valve",
        "8-Way Thermal Valve",
        "thermal",
        "ACTUATOR",
        ASIL.QM,
        "BAREMETAL",
        False,
        None,
        "pwr:ch_thermal",
        2.2,
        ("bus:canfd_fl",),
        "Octovalve refrigerant/coolant diverter",
    ),
    _EcuSpec(
        "ecu:act_radiator_shutter",
        "Active Grille Shutter",
        "thermal",
        "ACTUATOR",
        ASIL.QM,
        "BAREMETAL",
        False,
        None,
        "pwr:ch_thermal",
        1.8,
        ("bus:canfd_fr",),
        "Aerodynamic front grille shutter actuator",
    ),
    # Body (6)
    _EcuSpec(
        "ecu:sens_door_latch_fl",
        "Smart Door Latch FL",
        "body",
        "SMART_SENSOR",
        ASIL.ASIL_A,
        "BAREMETAL",
        True,
        None,
        "pwr:ch_body_door",
        1.2,
        ("bus:can_body",),
        "Front-left e-latch & NFC handle sensor",
    ),
    _EcuSpec(
        "ecu:sens_door_latch_fr",
        "Smart Door Latch FR",
        "body",
        "SMART_SENSOR",
        ASIL.ASIL_A,
        "BAREMETAL",
        True,
        None,
        "pwr:ch_body_door",
        1.2,
        ("bus:can_body",),
        "Front-right e-latch & handle sensor",
    ),
    _EcuSpec(
        "ecu:act_door_ctrl_rl",
        "Rear Door Module RL",
        "body",
        "ACTUATOR",
        ASIL.QM,
        "BAREMETAL",
        True,
        None,
        "pwr:ch_body_door",
        4.5,
        ("bus:canfd_rl",),
        "Rear-left window/lock/mirror actuator",
    ),
    _EcuSpec(
        "ecu:act_door_ctrl_rr",
        "Rear Door Module RR",
        "body",
        "ACTUATOR",
        ASIL.QM,
        "BAREMETAL",
        True,
        None,
        "pwr:ch_body_door",
        4.5,
        ("bus:canfd_rr",),
        "Rear-right window/lock/mirror actuator",
    ),
    _EcuSpec(
        "ecu:act_wiper_motor",
        "Direct-Drive Wiper",
        "body",
        "ACTUATOR",
        ASIL.ASIL_A,
        "BAREMETAL",
        False,
        None,
        "pwr:ch_zone_sensors",
        3.5,
        ("bus:canfd_fl",),
        "Reversible brushless front wiper drive",
    ),
    _EcuSpec(
        "ecu:act_charge_port_flap",
        "Charge Port Actuator",
        "body",
        "ACTUATOR",
        ASIL.QM,
        "BAREMETAL",
        True,
        None,
        "pwr:ch_rl_lighting",
        1.5,
        ("bus:canfd_rl",),
        "Motorized NACS/CCS charge port door",
    ),
    # Comfort (6)
    _EcuSpec(
        "ecu:act_hvac_blower",
        "Cabin HVAC Blower",
        "comfort",
        "ACTUATOR",
        ASIL.QM,
        "BAREMETAL",
        False,
        None,
        "pwr:ch_comfort",
        8.0,
        ("bus:can_body",),
        "Dual-zone brushless cabin blower & flaps",
    ),
    _EcuSpec(
        "ecu:act_seat_ctrl_fl",
        "Driver Seat Module",
        "comfort",
        "ACTUATOR",
        ASIL.QM,
        "BAREMETAL",
        False,
        None,
        "pwr:ch_comfort",
        5.5,
        ("bus:can_body",),
        "12-way driver seat HVAC & lumbar controller",
    ),
    _EcuSpec(
        "ecu:act_seat_ctrl_fr",
        "Passenger Seat Module",
        "comfort",
        "ACTUATOR",
        ASIL.QM,
        "BAREMETAL",
        False,
        None,
        "pwr:ch_comfort",
        5.5,
        ("bus:can_body",),
        "Passenger seat HVAC & occupancy module",
    ),
    _EcuSpec(
        "ecu:act_ambient_led",
        "Interior Ambient LED",
        "comfort",
        "ACTUATOR",
        ASIL.QM,
        "BAREMETAL",
        True,
        None,
        "pwr:ch_comfort",
        2.0,
        ("bus:can_body",),
        "RGBW cabin welcome light strip controller",
    ),
    _EcuSpec(
        "ecu:act_tailgate_lift",
        "Power Tailgate Lift",
        "comfort",
        "ACTUATOR",
        ASIL.QM,
        "BAREMETAL",
        True,
        None,
        "pwr:ch_rl_lighting",
        4.5,
        ("bus:canfd_rr",),
        "Dual-spindle power liftgate controller",
    ),
    _EcuSpec(
        "ecu:domain_ivi_cluster",
        "IVI & Driver Cluster",
        "comfort",
        "DOMAIN",
        ASIL.ASIL_B,
        "LINUX",
        True,
        "10.10.10.40",
        "pwr:ch_comfort",
        5.0,
        ("bus:eth_backbone_ctrl",),
        "Cockpit infotainment & ASIL-B telltale cluster",
    ),
)

assert len(_ECU_SPECS) == 52, f"Expected 52 ECUs, got {len(_ECU_SPECS)}"


@dataclass(frozen=True)
class _CompSpec:
    id: str
    name: str
    ecu_id: str
    asil: ASIL
    period_ms: float
    variants: VariantSpec
    req_ref: str


_COMP_SPECS: tuple[_CompSpec, ...] = (
    # Compute / Supervisors on HPCs
    _CompSpec(
        "comp:ctrl.lighting_supervisor",
        "Lighting Supervisor",
        "ecu:hpc_vehicle",
        ASIL.ASIL_B,
        20.0,
        ["all"],
        "REQ-SCALE-SAF-001",
    ),
    _CompSpec(
        "comp:ctrl.chassis_supervisor",
        "Chassis Dynamics Supervisor",
        "ecu:hpc_vehicle",
        ASIL.ASIL_D,
        10.0,
        ["all"],
        "REQ-SCALE-SAF-003",
    ),
    _CompSpec(
        "comp:ctrl.pt_torque_mgr",
        "Powertrain Torque Manager",
        "ecu:hpc_vehicle",
        ASIL.ASIL_D,
        10.0,
        ["all"],
        "REQ-SCALE-SAF-004",
    ),
    _CompSpec(
        "comp:ctrl.thermal_supervisor",
        "Thermal Energy Supervisor",
        "ecu:hpc_vehicle",
        ASIL.ASIL_B,
        50.0,
        ["all"],
        "REQ-SCALE-SAF-005",
    ),
    _CompSpec(
        "comp:ctrl.body_comfort_mgr",
        "Body & Comfort Manager",
        "ecu:hpc_vehicle",
        ASIL.ASIL_A,
        50.0,
        ["all"],
        "REQ-SCALE-REQ-006",
    ),
    _CompSpec(
        "comp:ctrl.pdc_telemetry",
        "PDC Smart eFuse Telemetry",
        "ecu:pdc_main",
        ASIL.ASIL_B,
        50.0,
        ["all"],
        "REQ-SCALE-PWR-001",
    ),
    _CompSpec(
        "comp:ctrl.ivi_hmi",
        "IVI Cockpit HMI",
        "ecu:domain_ivi_cluster",
        ASIL.ASIL_B,
        50.0,
        ["all"],
        "REQ-SCALE-HMI-001",
    ),
    _CompSpec(
        "comp:adas.fusion_core",
        "ADAS Sensor Fusion",
        "ecu:hpc_adas",
        ASIL.ASIL_C,
        20.0,
        ["all"],
        "REQ-SCALE-SAF-002",
    ),
    _CompSpec(
        "comp:adas.aeb_planner",
        "AEB & Path Planner",
        "ecu:hpc_adas",
        ASIL.ASIL_D,
        10.0,
        ["all"],
        "REQ-SCALE-SAF-002",
    ),
    _CompSpec(
        "comp:adas.lidar_fusion",
        "LiDAR PointCloud Fusion",
        "ecu:hpc_adas",
        ASIL.ASIL_B,
        20.0,
        ["has_lidar_pro"],
        "REQ-SCALE-SAF-002",
    ),
    # Zonal Bridges
    _CompSpec(
        "comp:gw.zonal_fl_bridge",
        "Zonal FL Bridge",
        "ecu:zonal_fl",
        ASIL.ASIL_D,
        10.0,
        ["all"],
        "REQ-SCALE-NET-001",
    ),
    _CompSpec(
        "comp:gw.zonal_fr_bridge",
        "Zonal FR Bridge",
        "ecu:zonal_fr",
        ASIL.ASIL_D,
        10.0,
        ["all"],
        "REQ-SCALE-NET-001",
    ),
    _CompSpec(
        "comp:gw.zonal_rl_bridge",
        "Zonal RL Bridge",
        "ecu:zonal_rl",
        ASIL.ASIL_C,
        10.0,
        ["all"],
        "REQ-SCALE-NET-001",
    ),
    _CompSpec(
        "comp:gw.zonal_rr_bridge",
        "Zonal RR Bridge",
        "ecu:zonal_rr",
        ASIL.ASIL_C,
        10.0,
        ["all"],
        "REQ-SCALE-NET-001",
    ),
    # Lighting Domain
    _CompSpec(
        "comp:sens.ambient_light",
        "Ambient Light Acquisition",
        "ecu:sens_ambient_light",
        ASIL.ASIL_B,
        20.0,
        ["all"],
        "REQ-SCALE-SAF-001",
    ),
    _CompSpec(
        "comp:sens.rain_light",
        "Rain Light Acquisition",
        "ecu:sens_rain_light",
        ASIL.ASIL_A,
        50.0,
        ["all"],
        "REQ-SCALE-SAF-001",
    ),
    _CompSpec(
        "comp:act.headlight_fl",
        "Headlight Driver FL",
        "ecu:act_headlight_fl",
        ASIL.ASIL_B,
        10.0,
        ["all"],
        "REQ-SCALE-SAF-001",
    ),
    _CompSpec(
        "comp:act.headlight_fr",
        "Headlight Driver FR",
        "ecu:act_headlight_fr",
        ASIL.ASIL_B,
        10.0,
        ["all"],
        "REQ-SCALE-SAF-001",
    ),
    _CompSpec(
        "comp:act.taillight_rl",
        "Taillight Driver RL",
        "ecu:act_taillight_rl",
        ASIL.ASIL_B,
        20.0,
        ["all"],
        "REQ-SCALE-SAF-001",
    ),
    _CompSpec(
        "comp:act.taillight_rr",
        "Taillight Driver RR",
        "ecu:act_taillight_rr",
        ASIL.ASIL_B,
        20.0,
        ["all"],
        "REQ-SCALE-SAF-001",
    ),
    # Chassis Domain
    _CompSpec(
        "comp:sens.wheel_spd_fl",
        "Wheel Speed FL",
        "ecu:sens_wheel_spd_fl",
        ASIL.ASIL_D,
        10.0,
        ["all"],
        "REQ-SCALE-SAF-003",
    ),
    _CompSpec(
        "comp:sens.wheel_spd_fr",
        "Wheel Speed FR",
        "ecu:sens_wheel_spd_fr",
        ASIL.ASIL_D,
        10.0,
        ["all"],
        "REQ-SCALE-SAF-003",
    ),
    _CompSpec(
        "comp:sens.steering_angle",
        "Steering Angle Sensor",
        "ecu:sens_steering_angle",
        ASIL.ASIL_D,
        10.0,
        ["all"],
        "REQ-SCALE-SAF-003",
    ),
    _CompSpec(
        "comp:sens.imu_yaw",
        "IMU Yaw Rate Sensor",
        "ecu:sens_imu_yaw",
        ASIL.ASIL_D,
        10.0,
        ["all"],
        "REQ-SCALE-SAF-003",
    ),
    _CompSpec(
        "comp:act.eps_rack",
        "EPS Rack Actuator",
        "ecu:act_eps_rack",
        ASIL.ASIL_D,
        10.0,
        ["all"],
        "REQ-SCALE-SAF-003",
    ),
    _CompSpec(
        "comp:act.ibrake_esc",
        "iBrake ESC Actuator",
        "ecu:act_ibrake_esc",
        ASIL.ASIL_D,
        10.0,
        ["all"],
        "REQ-SCALE-SAF-003",
    ),
    _CompSpec(
        "comp:act.air_susp",
        "Air Suspension Actuator",
        "ecu:act_air_susp_ctrl",
        ASIL.ASIL_B,
        20.0,
        ["has_air_suspension"],
        "REQ-SCALE-CHS-001",
    ),
    # ADAS Domain
    _CompSpec(
        "comp:sens.front_cam_proc",
        "Front Camera Perception",
        "ecu:sens_front_cam",
        ASIL.ASIL_C,
        20.0,
        ["all"],
        "REQ-SCALE-SAF-002",
    ),
    _CompSpec(
        "comp:sens.front_radar_proc",
        "Front Radar Target Proc",
        "ecu:sens_front_radar",
        ASIL.ASIL_C,
        20.0,
        ["all"],
        "REQ-SCALE-SAF-002",
    ),
    _CompSpec(
        "comp:sens.corner_radar_fl",
        "Corner Radar FL",
        "ecu:sens_corner_radar_fl",
        ASIL.ASIL_B,
        20.0,
        ["all"],
        "REQ-SCALE-SAF-002",
    ),
    _CompSpec(
        "comp:sens.corner_radar_fr",
        "Corner Radar FR",
        "ecu:sens_corner_radar_fr",
        ASIL.ASIL_B,
        20.0,
        ["all"],
        "REQ-SCALE-SAF-002",
    ),
    _CompSpec(
        "comp:sens.corner_radar_rl",
        "Corner Radar RL",
        "ecu:sens_corner_radar_rl",
        ASIL.ASIL_B,
        20.0,
        ["all"],
        "REQ-SCALE-SAF-002",
    ),
    _CompSpec(
        "comp:sens.corner_radar_rr",
        "Corner Radar RR",
        "ecu:sens_corner_radar_rr",
        ASIL.ASIL_B,
        20.0,
        ["all"],
        "REQ-SCALE-SAF-002",
    ),
    _CompSpec(
        "comp:sens.lidar_proc",
        "Roof LiDAR Scanner",
        "ecu:sens_lidar_roof",
        ASIL.ASIL_B,
        20.0,
        ["has_lidar_pro"],
        "REQ-SCALE-SAF-002",
    ),
    # Powertrain Domain
    _CompSpec(
        "comp:sens.bms_monitor",
        "BMS Cell Monitor",
        "ecu:sens_bms_pack",
        ASIL.ASIL_C,
        20.0,
        ["all"],
        "REQ-SCALE-SAF-005",
    ),
    _CompSpec(
        "comp:act.inverter_rear",
        "Rear Inverter Drive",
        "ecu:act_inverter_rear",
        ASIL.ASIL_D,
        10.0,
        ["all"],
        "REQ-SCALE-SAF-004",
    ),
    _CompSpec(
        "comp:act.inverter_front",
        "Front Inverter Drive",
        "ecu:act_inverter_front",
        ASIL.ASIL_C,
        10.0,
        ["awd_dual_motor"],
        "REQ-SCALE-SAF-004",
    ),
    _CompSpec(
        "comp:act.obc_charger",
        "OBC Charge Controller",
        "ecu:act_obc_charger",
        ASIL.ASIL_B,
        50.0,
        ["all"],
        "REQ-SCALE-SAF-005",
    ),
    _CompSpec(
        "comp:act.dcdc_conv",
        "DCDC Voltage Regulator",
        "ecu:act_dcdc_conv",
        ASIL.ASIL_B,
        50.0,
        ["all"],
        "REQ-SCALE-PWR-001",
    ),
    _CompSpec(
        "comp:sens.accel_pedal",
        "Accel Pedal Acquisition",
        "ecu:sens_accel_pedal",
        ASIL.ASIL_D,
        10.0,
        ["all"],
        "REQ-SCALE-SAF-004",
    ),
    _CompSpec(
        "comp:sens.shifter_stalk",
        "Shifter Stalk Reader",
        "ecu:sens_shifter_stalk",
        ASIL.ASIL_B,
        50.0,
        ["all"],
        "REQ-SCALE-SAF-004",
    ),
    # Thermal Domain
    _CompSpec(
        "comp:sens.coolant_temp_hv",
        "HV Coolant Temp Reader",
        "ecu:sens_coolant_temp_hv",
        ASIL.ASIL_A,
        50.0,
        ["all"],
        "REQ-SCALE-SAF-005",
    ),
    _CompSpec(
        "comp:sens.cabin_temp",
        "Cabin Temp Reader",
        "ecu:sens_cabin_temp",
        ASIL.QM,
        100.0,
        ["all"],
        "REQ-SCALE-THM-001",
    ),
    _CompSpec(
        "comp:act.hv_compressor",
        "HV Compressor Drive",
        "ecu:act_hv_compressor",
        ASIL.ASIL_A,
        50.0,
        ["all"],
        "REQ-SCALE-THM-001",
    ),
    _CompSpec(
        "comp:act.coolant_pump_bat",
        "Battery Coolant Pump",
        "ecu:act_coolant_pump_bat",
        ASIL.ASIL_B,
        20.0,
        ["all"],
        "REQ-SCALE-SAF-005",
    ),
    _CompSpec(
        "comp:act.chiller_valve",
        "8-Way Thermal Valve",
        "ecu:act_chiller_valve",
        ASIL.QM,
        50.0,
        ["all"],
        "REQ-SCALE-THM-001",
    ),
    _CompSpec(
        "comp:act.radiator_shutter",
        "Active Grille Shutter",
        "ecu:act_radiator_shutter",
        ASIL.QM,
        100.0,
        ["all"],
        "REQ-SCALE-THM-001",
    ),
    # Body Domain
    _CompSpec(
        "comp:sens.door_latch_fl",
        "Door Latch FL",
        "ecu:sens_door_latch_fl",
        ASIL.ASIL_A,
        20.0,
        ["all"],
        "REQ-SCALE-REQ-006",
    ),
    _CompSpec(
        "comp:sens.door_latch_fr",
        "Door Latch FR",
        "ecu:sens_door_latch_fr",
        ASIL.ASIL_A,
        20.0,
        ["all"],
        "REQ-SCALE-REQ-006",
    ),
    _CompSpec(
        "comp:act.door_ctrl_rl",
        "Rear Door RL",
        "ecu:act_door_ctrl_rl",
        ASIL.QM,
        50.0,
        ["all"],
        "REQ-SCALE-REQ-006",
    ),
    _CompSpec(
        "comp:act.door_ctrl_rr",
        "Rear Door RR",
        "ecu:act_door_ctrl_rr",
        ASIL.QM,
        50.0,
        ["all"],
        "REQ-SCALE-REQ-006",
    ),
    _CompSpec(
        "comp:act.wiper_motor",
        "Wiper Motor Drive",
        "ecu:act_wiper_motor",
        ASIL.ASIL_A,
        50.0,
        ["all"],
        "REQ-SCALE-REQ-006",
    ),
    _CompSpec(
        "comp:act.charge_port_flap",
        "Charge Flap Actuator",
        "ecu:act_charge_port_flap",
        ASIL.QM,
        100.0,
        ["all"],
        "REQ-SCALE-REQ-006",
    ),
    # Comfort Domain
    _CompSpec(
        "comp:act.hvac_blower",
        "HVAC Blower Drive",
        "ecu:act_hvac_blower",
        ASIL.QM,
        50.0,
        ["all"],
        "REQ-SCALE-CMF-001",
    ),
    _CompSpec(
        "comp:act.seat_ctrl_fl",
        "Seat FL Controller",
        "ecu:act_seat_ctrl_fl",
        ASIL.QM,
        100.0,
        ["all"],
        "REQ-SCALE-CMF-001",
    ),
    _CompSpec(
        "comp:act.seat_ctrl_fr",
        "Seat FR Controller",
        "ecu:act_seat_ctrl_fr",
        ASIL.QM,
        100.0,
        ["all"],
        "REQ-SCALE-CMF-001",
    ),
    _CompSpec(
        "comp:act.ambient_led",
        "Ambient LED Driver",
        "ecu:act_ambient_led",
        ASIL.QM,
        50.0,
        ["all"],
        "REQ-SCALE-CMF-001",
    ),
    _CompSpec(
        "comp:act.tailgate_lift",
        "Tailgate Lift Actuator",
        "ecu:act_tailgate_lift",
        ASIL.QM,
        50.0,
        ["all"],
        "REQ-SCALE-CMF-001",
    ),
)


def _domain_signal_template(
    domain: str, idx: int
) -> tuple[str, SignalDatatype, int, float, float, float, float, str, Literal["intel", "motorola"]]:
    """Return domain-specific signal specs (suffix, dtype, bits, scale, offset, min, max, unit)."""
    order: Literal["intel", "motorola"] = "motorola" if idx % 2 == 0 else "intel"
    palettes: dict[str, list[tuple[str, SignalDatatype, int, float, float, float, float, str]]] = {
        "lighting": [
            ("lux_level", "uint16", 16, 1.0, 0.0, 0.0, 65000.0, "lx"),
            ("beam_angle", "int16", 16, 0.1, 0.0, -30.0, 30.0, "deg"),
            ("led_pwm_duty", "uint8", 8, 0.5, 0.0, 0.0, 100.0, "%"),
            ("matrix_zone_mask", "uint32", 32, 1.0, 0.0, 0.0, 4294967295.0, ""),
            ("fault_active", "bool", 1, 1.0, 0.0, 0.0, 1.0, ""),
            ("beam_mode", "enum", 4, 1.0, 0.0, 0.0, 7.0, ""),
            ("led_temp_c", "int16", 16, 0.25, -40.0, -40.0, 150.0, "degC"),
            ("driver_current_ma", "uint16", 16, 1.0, 0.0, 0.0, 5000.0, "mA"),
        ],
        "chassis": [
            ("wheel_speed_kph", "uint16", 16, 0.01, 0.0, 0.0, 320.0, "km/h"),
            ("yaw_rate_dps", "int16", 16, 0.05, 0.0, -180.0, 180.0, "deg/s"),
            ("steer_angle_deg", "int16", 16, 0.1, 0.0, -720.0, 720.0, "deg"),
            ("brake_pressure_bar", "uint16", 16, 0.1, 0.0, 0.0, 250.0, "bar"),
            ("lat_accel_mps2", "float32", 32, 1.0, 0.0, -30.0, 30.0, "m/s2"),
            ("abs_intervention", "bool", 1, 1.0, 0.0, 0.0, 1.0, ""),
            ("esc_state", "enum", 4, 1.0, 0.0, 0.0, 7.0, ""),
            ("ride_height_mm", "int16", 16, 0.5, 0.0, -120.0, 120.0, "mm"),
        ],
        "adas": [
            ("obj_dist_m", "uint16", 16, 0.05, 0.0, 0.0, 300.0, "m"),
            ("obj_rel_vel_mps", "int16", 16, 0.05, 0.0, -100.0, 100.0, "m/s"),
            ("obj_lat_offset_m", "int16", 16, 0.02, 0.0, -50.0, 50.0, "m"),
            ("ttc_ms", "uint16", 16, 1.0, 0.0, 0.0, 10000.0, "ms"),
            ("confidence_pct", "uint8", 8, 0.5, 0.0, 0.0, 100.0, "%"),
            ("aeb_trigger", "bool", 1, 1.0, 0.0, 0.0, 1.0, ""),
            ("lane_class", "enum", 4, 1.0, 0.0, 0.0, 7.0, ""),
            ("radar_rcs_dbsm", "float32", 32, 1.0, 0.0, -50.0, 80.0, "dBsm"),
        ],
        "powertrain": [
            ("pack_voltage_v", "uint16", 16, 0.1, 0.0, 0.0, 1000.0, "V"),
            ("pack_current_a", "int16", 16, 0.1, 0.0, -1500.0, 1500.0, "A"),
            ("motor_torque_nm", "int16", 16, 0.25, 0.0, -600.0, 600.0, "Nm"),
            ("motor_rpm", "int16", 16, 1.0, 0.0, -20000.0, 20000.0, "rpm"),
            ("soc_pct", "uint16", 16, 0.01, 0.0, 0.0, 100.0, "%"),
            ("contactor_closed", "bool", 1, 1.0, 0.0, 0.0, 1.0, ""),
            ("drive_gear", "enum", 4, 1.0, 0.0, 0.0, 7.0, ""),
            ("inverter_temp_c", "int16", 16, 0.1, -40.0, -40.0, 200.0, "degC"),
        ],
        "thermal": [
            ("coolant_temp_c", "int16", 16, 0.1, -40.0, -40.0, 160.0, "degC"),
            ("pump_speed_rpm", "uint16", 16, 1.0, 0.0, 0.0, 9000.0, "rpm"),
            ("valve_pos_pct", "uint8", 8, 0.5, 0.0, 0.0, 100.0, "%"),
            ("refrig_press_kpa", "uint16", 16, 1.0, 0.0, 0.0, 4000.0, "kPa"),
            ("comp_power_w", "uint16", 16, 1.0, 0.0, 0.0, 12000.0, "W"),
            ("chill_active", "bool", 1, 1.0, 0.0, 0.0, 1.0, ""),
            ("loop_mode", "enum", 4, 1.0, 0.0, 0.0, 7.0, ""),
            ("flow_rate_lpm", "float32", 32, 1.0, 0.0, 0.0, 60.0, "L/min"),
        ],
        "body": [
            ("latch_status", "enum", 4, 1.0, 0.0, 0.0, 7.0, ""),
            ("window_pos_pct", "uint8", 8, 0.5, 0.0, 0.0, 100.0, "%"),
            ("wiper_angle_deg", "uint16", 16, 0.1, 0.0, 0.0, 180.0, "deg"),
            ("handle_prox_mm", "uint16", 16, 1.0, 0.0, 0.0, 2000.0, "mm"),
            ("door_ajar", "bool", 1, 1.0, 0.0, 0.0, 1.0, ""),
            ("child_lock", "bool", 1, 1.0, 0.0, 0.0, 1.0, ""),
            ("motor_curr_a", "uint8", 8, 0.25, 0.0, 0.0, 50.0, "A"),
            ("flap_angle_deg", "uint16", 16, 0.1, 0.0, 0.0, 120.0, "deg"),
        ],
        "comfort": [
            ("blower_duty_pct", "uint8", 8, 0.5, 0.0, 0.0, 100.0, "%"),
            ("seat_temp_c", "int16", 16, 0.1, -40.0, -40.0, 80.0, "degC"),
            ("seat_pos_mm", "uint16", 16, 0.5, 0.0, 0.0, 300.0, "mm"),
            ("cabin_hum_pct", "uint16", 16, 0.1, 0.0, 0.0, 100.0, "%"),
            ("tailgate_angle", "uint16", 16, 0.1, 0.0, 0.0, 110.0, "deg"),
            ("seat_occupied", "bool", 1, 1.0, 0.0, 0.0, 1.0, ""),
            ("hvac_zone_mode", "enum", 4, 1.0, 0.0, 0.0, 7.0, ""),
            ("ambient_rgb", "uint32", 32, 1.0, 0.0, 0.0, 16777215.0, ""),
        ],
    }
    item = palettes[domain][idx % len(palettes[domain])]
    return (*item, order)


def _pack_bits_into_frame(
    dlc: int,
    signals: list[tuple[Signal, Literal["intel", "motorola"]]],
) -> list[FrameSignalMapping]:
    """Deterministically pack signals into `dlc * 8` bits with zero overlaps."""
    total_bits = dlc * 8
    used: set[int] = set()
    mappings: list[FrameSignalMapping] = []

    for sig, order in signals:
        placed = False
        if sig.bit_length >= 8:
            candidates = [(b + 7 if order == "motorola" else b) for b in range(0, total_bits, 8)]
        elif order == "motorola":
            # Try MSB-first within each byte so sub-byte Motorola signals don't straddle bytes
            candidates = [
                byte_idx * 8 + bit_in_byte
                for byte_idx in range(dlc)
                for bit_in_byte in range(7, -1, -1)
            ]
        else:
            candidates = list(range(total_bits))

        for start_bit in candidates:
            bits = occupied_bits(start_bit, sig.bit_length, order)
            if any(b < 0 or b >= total_bits or b in used for b in bits):
                continue
            used.update(bits)
            mappings.append(
                FrameSignalMapping(
                    signal_ref=sig.id,
                    start_bit=start_bit,
                    byte_order=order,
                    variants=None if sig.variants == ["all"] else sig.variants,
                )
            )
            placed = True
            break
        if not placed:
            raise RuntimeError(
                f"Failed to pack signal '{sig.id}' ({sig.bit_length}b, {order}) into dlc={dlc}"
            )
    return mappings


def _make_ecu_connectors(spec: _EcuSpec) -> list[Connector]:
    pins: list[Pin] = [
        Pin(
            pin="P1",
            role="PWR_IN",
            max_current_a=max(spec.current_a, 1.0),
            description="KL30/KL15 supply",
        ),
        Pin(
            pin="P2",
            role="GND",
            max_current_a=max(spec.current_a, 1.0),
            description="Chassis ground",
        ),
    ]
    can_idx = 1
    eth_idx = 1
    for bus_id in spec.buses:
        if bus_id.startswith("bus:eth_"):
            pins.append(
                Pin(
                    pin=f"E{eth_idx}",
                    role="ETH_1000BASE_T1",
                    max_current_a=0.5,
                    description=f"1000BASE-T1 PHY for {bus_id}",
                )
            )
            eth_idx += 1
        else:
            pins.append(
                Pin(
                    pin=f"C{can_idx}H",
                    role="CAN_H",
                    max_current_a=0.2,
                    description=f"CAN High for {bus_id}",
                )
            )
            pins.append(
                Pin(
                    pin=f"C{can_idx}L",
                    role="CAN_L",
                    max_current_a=0.2,
                    description=f"CAN Low for {bus_id}",
                )
            )
            can_idx += 1

    # Add representative I/O pins on smart sensors/actuators
    if spec.ecu_type == "SMART_SENSOR":
        pins.append(
            Pin(pin="IO1", role="ADC_IN", max_current_a=0.1, description="Sensor analog/hall input")
        )
    elif spec.ecu_type == "ACTUATOR":
        pins.append(
            Pin(
                pin="IO1",
                role="HSD_OUT",
                max_current_a=10.0,
                description="High-side actuator output",
            )
        )

    conn_slug = spec.id.removeprefix("ecu:")
    return [Connector(id=f"conn:{conn_slug}_j1", pins=pins)]


def _build_frame_templates() -> list[_DomainFrameTemplate]:
    """Return 128 deterministic frame templates across all 7 domains and 6 CAN/CAN-FD buses."""
    templates: list[_DomainFrameTemplate] = []
    # (domain, bus, tx, rx, gw, target_bus, prod, cons, asil, cycle, dlc, n_frm, n_sig, ...)
    groups: list[tuple[Any, ...]] = [
        # Lighting on canfd_fl / canfd_fr / canfd_rl / canfd_rr (16 frames, ~156 payload sigs)
        (
            "lighting",
            "bus:canfd_fl",
            "ecu:sens_ambient_light",
            ("ecu:zonal_fl",),
            "ecu:zonal_fl",
            "bus:eth_backbone_ctrl",
            "comp:sens.ambient_light",
            "comp:ctrl.lighting_supervisor",
            ASIL.ASIL_B,
            50.0,
            32,
            4,
            10,
            "ambient_lux",
            ["all"],
            "REQ-SCALE-SAF-001",
            True,
        ),
        (
            "lighting",
            "bus:canfd_fr",
            "ecu:sens_rain_light",
            ("ecu:zonal_fr",),
            "ecu:zonal_fr",
            "bus:eth_backbone_ctrl",
            "comp:sens.rain_light",
            "comp:ctrl.lighting_supervisor",
            ASIL.ASIL_A,
            100.0,
            32,
            3,
            10,
            "rain_solar",
            ["all"],
            "REQ-SCALE-SAF-001",
            True,
        ),
        (
            "lighting",
            "bus:canfd_fl",
            "ecu:zonal_fl",
            ("ecu:act_headlight_fl",),
            None,
            None,
            "comp:gw.zonal_fl_bridge",
            "comp:act.headlight_fl",
            ASIL.ASIL_B,
            50.0,
            64,
            3,
            12,
            "headlight_fl_cmd",
            ["all"],
            "REQ-SCALE-SAF-001",
            True,
        ),
        (
            "lighting",
            "bus:canfd_fr",
            "ecu:zonal_fr",
            ("ecu:act_headlight_fr",),
            None,
            None,
            "comp:gw.zonal_fr_bridge",
            "comp:act.headlight_fr",
            ASIL.ASIL_B,
            50.0,
            64,
            3,
            12,
            "headlight_fr_cmd",
            ["all"],
            "REQ-SCALE-SAF-001",
            False,
        ),
        (
            "lighting",
            "bus:canfd_rl",
            "ecu:zonal_rl",
            ("ecu:act_taillight_rl",),
            None,
            None,
            "comp:gw.zonal_rl_bridge",
            "comp:act.taillight_rl",
            ASIL.ASIL_B,
            100.0,
            32,
            2,
            10,
            "taillight_rl_cmd",
            ["all"],
            "REQ-SCALE-SAF-001",
            False,
        ),
        (
            "lighting",
            "bus:canfd_rr",
            "ecu:zonal_rr",
            ("ecu:act_taillight_rr",),
            None,
            None,
            "comp:gw.zonal_rr_bridge",
            "comp:act.taillight_rr",
            ASIL.ASIL_B,
            100.0,
            32,
            2,
            10,
            "taillight_rr_cmd",
            ["all"],
            "REQ-SCALE-SAF-001",
            False,
        ),
        # Chassis on can_chassis + canfd_rr (20 frames, ~112 payload sigs)
        (
            "chassis",
            "bus:can_chassis",
            "ecu:sens_wheel_spd_fl",
            ("ecu:hpc_vehicle", "ecu:act_ibrake_esc"),
            None,
            None,
            "comp:sens.wheel_spd_fl",
            "comp:ctrl.chassis_supervisor",
            ASIL.ASIL_D,
            50.0,
            8,
            3,
            3,
            "wheel_spd_fl",
            ["all"],
            "REQ-SCALE-SAF-003",
            False,
        ),
        (
            "chassis",
            "bus:can_chassis",
            "ecu:sens_wheel_spd_fr",
            ("ecu:hpc_vehicle", "ecu:act_ibrake_esc"),
            None,
            None,
            "comp:sens.wheel_spd_fr",
            "comp:ctrl.chassis_supervisor",
            ASIL.ASIL_D,
            50.0,
            8,
            3,
            3,
            "wheel_spd_fr",
            ["all"],
            "REQ-SCALE-SAF-003",
            False,
        ),
        (
            "chassis",
            "bus:can_chassis",
            "ecu:sens_steering_angle",
            ("ecu:hpc_vehicle", "ecu:act_eps_rack"),
            None,
            None,
            "comp:sens.steering_angle",
            "comp:ctrl.chassis_supervisor",
            ASIL.ASIL_D,
            50.0,
            8,
            3,
            3,
            "steer_angle",
            ["all"],
            "REQ-SCALE-SAF-003",
            False,
        ),
        (
            "chassis",
            "bus:can_chassis",
            "ecu:sens_imu_yaw",
            ("ecu:hpc_vehicle", "ecu:act_ibrake_esc"),
            None,
            None,
            "comp:sens.imu_yaw",
            "comp:ctrl.chassis_supervisor",
            ASIL.ASIL_D,
            50.0,
            8,
            3,
            3,
            "imu_yaw",
            ["all"],
            "REQ-SCALE-SAF-003",
            False,
        ),
        (
            "chassis",
            "bus:can_chassis",
            "ecu:hpc_vehicle",
            ("ecu:act_eps_rack",),
            None,
            None,
            "comp:ctrl.chassis_supervisor",
            "comp:act.eps_rack",
            ASIL.ASIL_D,
            50.0,
            8,
            2,
            3,
            "eps_torque_cmd",
            ["all"],
            "REQ-SCALE-SAF-003",
            False,
        ),
        (
            "chassis",
            "bus:can_chassis",
            "ecu:hpc_vehicle",
            ("ecu:act_ibrake_esc",),
            None,
            None,
            "comp:ctrl.chassis_supervisor",
            "comp:act.ibrake_esc",
            ASIL.ASIL_D,
            50.0,
            8,
            2,
            3,
            "esc_brake_cmd",
            ["all"],
            "REQ-SCALE-SAF-003",
            False,
        ),
        (
            "chassis",
            "bus:canfd_rr",
            "ecu:act_air_susp_ctrl",
            ("ecu:zonal_rr",),
            "ecu:zonal_rr",
            "bus:eth_backbone_ctrl",
            "comp:act.air_susp",
            "comp:ctrl.chassis_supervisor",
            ASIL.ASIL_B,
            100.0,
            64,
            4,
            14,
            "air_susp_stat",
            ["has_air_suspension"],
            "REQ-SCALE-CHS-001",
            False,
        ),
        # ADAS on canfd_fl/fr/rl/rr (24 frames, ~288 payload sigs)
        (
            "adas",
            "bus:canfd_fl",
            "ecu:sens_front_radar",
            ("ecu:zonal_fl",),
            "ecu:zonal_fl",
            "bus:eth_backbone_ctrl",
            "comp:sens.front_radar_proc",
            "comp:adas.fusion_core",
            ASIL.ASIL_C,
            50.0,
            64,
            6,
            12,
            "front_radar_obj",
            ["all"],
            "REQ-SCALE-SAF-002",
            False,
        ),
        (
            "adas",
            "bus:canfd_fl",
            "ecu:sens_corner_radar_fl",
            ("ecu:zonal_fl",),
            "ecu:zonal_fl",
            "bus:eth_backbone_ctrl",
            "comp:sens.corner_radar_fl",
            "comp:adas.fusion_core",
            ASIL.ASIL_B,
            100.0,
            64,
            4,
            12,
            "corner_fl_obj",
            ["all"],
            "REQ-SCALE-SAF-002",
            False,
        ),
        (
            "adas",
            "bus:canfd_fr",
            "ecu:sens_corner_radar_fr",
            ("ecu:zonal_fr",),
            "ecu:zonal_fr",
            "bus:eth_backbone_ctrl",
            "comp:sens.corner_radar_fr",
            "comp:adas.fusion_core",
            ASIL.ASIL_B,
            100.0,
            64,
            5,
            12,
            "corner_fr_obj",
            ["all"],
            "REQ-SCALE-SAF-002",
            False,
        ),
        (
            "adas",
            "bus:canfd_rl",
            "ecu:sens_corner_radar_rl",
            ("ecu:zonal_rl",),
            "ecu:zonal_rl",
            "bus:eth_backbone_ctrl",
            "comp:sens.corner_radar_rl",
            "comp:adas.fusion_core",
            ASIL.ASIL_B,
            100.0,
            64,
            4,
            12,
            "corner_rl_obj",
            ["all"],
            "REQ-SCALE-SAF-002",
            False,
        ),
        (
            "adas",
            "bus:canfd_rr",
            "ecu:sens_corner_radar_rr",
            ("ecu:zonal_rr",),
            "ecu:zonal_rr",
            "bus:eth_backbone_ctrl",
            "comp:sens.corner_radar_rr",
            "comp:adas.fusion_core",
            ASIL.ASIL_B,
            100.0,
            64,
            5,
            12,
            "corner_rr_obj",
            ["all"],
            "REQ-SCALE-SAF-002",
            False,
        ),
        # Powertrain on canfd_rl/rr/fl/fr + can_chassis + can_body (25 frames, ~244 payload sigs)
        (
            "powertrain",
            "bus:canfd_rl",
            "ecu:sens_bms_pack",
            ("ecu:zonal_rl",),
            "ecu:zonal_rl",
            "bus:eth_backbone_ctrl",
            "comp:sens.bms_monitor",
            "comp:ctrl.pt_torque_mgr",
            ASIL.ASIL_C,
            50.0,
            64,
            6,
            12,
            "bms_cells",
            ["all"],
            "REQ-SCALE-SAF-005",
            True,
        ),
        (
            "powertrain",
            "bus:canfd_rr",
            "ecu:zonal_rr",
            ("ecu:act_inverter_rear",),
            None,
            None,
            "comp:gw.zonal_rr_bridge",
            "comp:act.inverter_rear",
            ASIL.ASIL_D,
            50.0,
            64,
            4,
            12,
            "inv_rear_cmd",
            ["all"],
            "REQ-SCALE-SAF-004",
            False,
        ),
        (
            "powertrain",
            "bus:canfd_fl",
            "ecu:zonal_fl",
            ("ecu:act_inverter_front",),
            None,
            None,
            "comp:gw.zonal_fl_bridge",
            "comp:act.inverter_front",
            ASIL.ASIL_C,
            50.0,
            64,
            3,
            12,
            "inv_front_cmd",
            ["awd_dual_motor"],
            "REQ-SCALE-SAF-004",
            False,
        ),
        (
            "powertrain",
            "bus:canfd_rl",
            "ecu:zonal_rl",
            ("ecu:act_obc_charger",),
            None,
            None,
            "comp:gw.zonal_rl_bridge",
            "comp:act.obc_charger",
            ASIL.ASIL_B,
            100.0,
            32,
            3,
            10,
            "obc_charge_cmd",
            ["all"],
            "REQ-SCALE-SAF-005",
            False,
        ),
        (
            "powertrain",
            "bus:canfd_fr",
            "ecu:zonal_fr",
            ("ecu:act_dcdc_conv",),
            None,
            None,
            "comp:gw.zonal_fr_bridge",
            "comp:act.dcdc_conv",
            ASIL.ASIL_B,
            100.0,
            32,
            3,
            10,
            "dcdc_ctrl_cmd",
            ["all"],
            "REQ-SCALE-PWR-001",
            False,
        ),
        (
            "powertrain",
            "bus:can_chassis",
            "ecu:sens_accel_pedal",
            ("ecu:hpc_vehicle",),
            None,
            None,
            "comp:sens.accel_pedal",
            "comp:ctrl.pt_torque_mgr",
            ASIL.ASIL_D,
            50.0,
            8,
            3,
            3,
            "accel_pedal",
            ["all"],
            "REQ-SCALE-SAF-004",
            False,
        ),
        (
            "powertrain",
            "bus:can_body",
            "ecu:sens_shifter_stalk",
            ("ecu:hpc_vehicle",),
            None,
            None,
            "comp:sens.shifter_stalk",
            "comp:ctrl.pt_torque_mgr",
            ASIL.ASIL_B,
            100.0,
            8,
            3,
            3,
            "shifter_stalk",
            ["all"],
            "REQ-SCALE-SAF-004",
            False,
        ),
        # Thermal on canfd_rl/fr/fl + can_body (16 frames, ~142 payload sigs)
        (
            "thermal",
            "bus:canfd_rl",
            "ecu:sens_coolant_temp_hv",
            ("ecu:zonal_rl",),
            "ecu:zonal_rl",
            "bus:eth_backbone_ctrl",
            "comp:sens.coolant_temp_hv",
            "comp:ctrl.thermal_supervisor",
            ASIL.ASIL_A,
            100.0,
            32,
            3,
            10,
            "hv_coolant",
            ["all"],
            "REQ-SCALE-SAF-005",
            False,
        ),
        (
            "thermal",
            "bus:can_body",
            "ecu:sens_cabin_temp",
            ("ecu:hpc_vehicle",),
            None,
            None,
            "comp:sens.cabin_temp",
            "comp:ctrl.thermal_supervisor",
            ASIL.QM,
            200.0,
            8,
            3,
            4,
            "cabin_temp",
            ["all"],
            "REQ-SCALE-THM-001",
            False,
        ),
        (
            "thermal",
            "bus:canfd_fr",
            "ecu:zonal_fr",
            ("ecu:act_hv_compressor",),
            None,
            None,
            "comp:gw.zonal_fr_bridge",
            "comp:act.hv_compressor",
            ASIL.ASIL_A,
            100.0,
            32,
            3,
            10,
            "hv_comp_cmd",
            ["all"],
            "REQ-SCALE-THM-001",
            False,
        ),
        (
            "thermal",
            "bus:canfd_rl",
            "ecu:zonal_rl",
            ("ecu:act_coolant_pump_bat",),
            None,
            None,
            "comp:gw.zonal_rl_bridge",
            "comp:act.coolant_pump_bat",
            ASIL.ASIL_B,
            50.0,
            32,
            3,
            10,
            "bat_pump_cmd",
            ["all"],
            "REQ-SCALE-SAF-005",
            True,
        ),
        (
            "thermal",
            "bus:canfd_fl",
            "ecu:zonal_fl",
            ("ecu:act_chiller_valve",),
            None,
            None,
            "comp:gw.zonal_fl_bridge",
            "comp:act.chiller_valve",
            ASIL.QM,
            100.0,
            32,
            2,
            10,
            "octovalve_cmd",
            ["all"],
            "REQ-SCALE-THM-001",
            False,
        ),
        (
            "thermal",
            "bus:canfd_fr",
            "ecu:zonal_fr",
            ("ecu:act_radiator_shutter",),
            None,
            None,
            "comp:gw.zonal_fr_bridge",
            "comp:act.radiator_shutter",
            ASIL.QM,
            200.0,
            32,
            2,
            10,
            "shutter_cmd",
            ["all"],
            "REQ-SCALE-THM-001",
            False,
        ),
        # Body on can_body + canfd_rl/rr/fl (14 frames, ~110 payload sigs)
        (
            "body",
            "bus:can_body",
            "ecu:sens_door_latch_fl",
            ("ecu:hpc_vehicle",),
            None,
            None,
            "comp:sens.door_latch_fl",
            "comp:ctrl.body_comfort_mgr",
            ASIL.ASIL_A,
            50.0,
            8,
            2,
            3,
            "latch_fl_stat",
            ["all"],
            "REQ-SCALE-REQ-006",
            True,
        ),
        (
            "body",
            "bus:can_body",
            "ecu:sens_door_latch_fr",
            ("ecu:hpc_vehicle",),
            None,
            None,
            "comp:sens.door_latch_fr",
            "comp:ctrl.body_comfort_mgr",
            ASIL.ASIL_A,
            50.0,
            8,
            2,
            3,
            "latch_fr_stat",
            ["all"],
            "REQ-SCALE-REQ-006",
            False,
        ),
        (
            "body",
            "bus:canfd_rl",
            "ecu:zonal_rl",
            ("ecu:act_door_ctrl_rl",),
            None,
            None,
            "comp:gw.zonal_rl_bridge",
            "comp:act.door_ctrl_rl",
            ASIL.QM,
            100.0,
            32,
            3,
            10,
            "door_rl_cmd",
            ["all"],
            "REQ-SCALE-REQ-006",
            False,
        ),
        (
            "body",
            "bus:canfd_rr",
            "ecu:zonal_rr",
            ("ecu:act_door_ctrl_rr",),
            None,
            None,
            "comp:gw.zonal_rr_bridge",
            "comp:act.door_ctrl_rr",
            ASIL.QM,
            100.0,
            32,
            3,
            10,
            "door_rr_cmd",
            ["all"],
            "REQ-SCALE-REQ-006",
            False,
        ),
        (
            "body",
            "bus:canfd_fl",
            "ecu:zonal_fl",
            ("ecu:act_wiper_motor",),
            None,
            None,
            "comp:gw.zonal_fl_bridge",
            "comp:act.wiper_motor",
            ASIL.ASIL_A,
            100.0,
            32,
            2,
            10,
            "wiper_cmd",
            ["all"],
            "REQ-SCALE-REQ-006",
            False,
        ),
        (
            "body",
            "bus:canfd_rl",
            "ecu:zonal_rl",
            ("ecu:act_charge_port_flap",),
            None,
            None,
            "comp:gw.zonal_rl_bridge",
            "comp:act.charge_port_flap",
            ASIL.QM,
            200.0,
            32,
            2,
            9,
            "charge_flap_cmd",
            ["all"],
            "REQ-SCALE-REQ-006",
            False,
        ),
        # Comfort on can_body + canfd_rr (12 frames, ~64 payload sigs)
        (
            "comfort",
            "bus:can_body",
            "ecu:hpc_vehicle",
            ("ecu:act_hvac_blower",),
            None,
            None,
            "comp:ctrl.thermal_supervisor",
            "comp:act.hvac_blower",
            ASIL.QM,
            100.0,
            8,
            3,
            4,
            "hvac_blower_cmd",
            ["all"],
            "REQ-SCALE-CMF-001",
            False,
        ),
        (
            "comfort",
            "bus:can_body",
            "ecu:hpc_vehicle",
            ("ecu:act_seat_ctrl_fl",),
            None,
            None,
            "comp:ctrl.body_comfort_mgr",
            "comp:act.seat_ctrl_fl",
            ASIL.QM,
            200.0,
            8,
            2,
            4,
            "seat_fl_cmd",
            ["all"],
            "REQ-SCALE-CMF-001",
            False,
        ),
        (
            "comfort",
            "bus:can_body",
            "ecu:hpc_vehicle",
            ("ecu:act_seat_ctrl_fr",),
            None,
            None,
            "comp:ctrl.body_comfort_mgr",
            "comp:act.seat_ctrl_fr",
            ASIL.QM,
            200.0,
            8,
            2,
            4,
            "seat_fr_cmd",
            ["all"],
            "REQ-SCALE-CMF-001",
            False,
        ),
        (
            "comfort",
            "bus:can_body",
            "ecu:hpc_vehicle",
            ("ecu:act_ambient_led",),
            None,
            None,
            "comp:ctrl.body_comfort_mgr",
            "comp:act.ambient_led",
            ASIL.QM,
            100.0,
            8,
            2,
            4,
            "ambient_led_cmd",
            ["all"],
            "REQ-SCALE-CMF-001",
            True,
        ),
        (
            "comfort",
            "bus:canfd_rr",
            "ecu:zonal_rr",
            ("ecu:act_tailgate_lift",),
            None,
            None,
            "comp:gw.zonal_rr_bridge",
            "comp:act.tailgate_lift",
            ASIL.QM,
            100.0,
            32,
            3,
            10,
            "tailgate_cmd",
            ["all"],
            "REQ-SCALE-CMF-001",
            False,
        ),
    ]

    for row in groups:
        (
            domain,
            bus_id,
            tx_ecu,
            rx_ecus,
            gw_ecu,
            target_bus,
            prod_comp,
            cons_comp,
            asil,
            cycle_ms,
            dlc,
            n_frames,
            n_sigs,
            slug,
            variants,
            req_ref,
            wake_only,
        ) = row
        for fi in range(n_frames):
            templates.append(
                _DomainFrameTemplate(
                    domain=domain,
                    bus_id=bus_id,
                    tx_ecu=tx_ecu,
                    rx_ecus=rx_ecus,
                    gateway_ecu=gw_ecu,
                    target_bus=target_bus,
                    prod_comp=prod_comp,
                    cons_comp=cons_comp,
                    asil=asil,
                    cycle_ms=cycle_ms,
                    dlc=dlc,
                    frame_slug=f"{slug}_{fi + 1:02d}",
                    signal_prefix=f"{slug}_{fi + 1:02d}",
                    signal_count=n_sigs,
                    variants=variants,
                    req_ref=req_ref,
                    wake_only=wake_only,
                )
            )
    return templates


def build_scale_vehicle_loaded_project() -> LoadedProject:
    """Construct a validated, deterministic 52-ECU / 1,050+ signal LoadedProject."""
    config = ArctionConfig(
        project_name="full-vehicle-50ecu",
        schema_version="1.0",
        description=(
            "52-ECU zonal EV E/E architecture benchmark "
            "(1,050+ signals, 120+ frames, 16 SOME/IP services)"
        ),
        default_variant="performance_ev",
        drc=DRCSettings(
            default_bus_load_warn=0.50,
            default_bus_load_error=0.70,
            default_fuse_derating=0.80,
        ),
    )

    # 1. Requirements
    requirements = [
        RequirementStub(
            id="REQ-SCALE-SAF-001",
            title="Adaptive Matrix Beam Safety",
            description="ASIL-B glare-free adaptive high beam control",
            asil=ASIL.ASIL_B,
            tags=["lighting", "safety"],
        ),
        RequirementStub(
            id="REQ-SCALE-SAF-002",
            title="AEB Collision Avoidance",
            description="ASIL-D automated emergency braking and forward perception",
            asil=ASIL.ASIL_D,
            tags=["adas", "safety"],
        ),
        RequirementStub(
            id="REQ-SCALE-SAF-003",
            title="Vehicle Stability & Steering",
            description="ASIL-D ESC/ABS and steer-by-wire torque control",
            asil=ASIL.ASIL_D,
            tags=["chassis", "safety"],
        ),
        RequirementStub(
            id="REQ-SCALE-SAF-004",
            title="Traction Torque Integrity",
            description="ASIL-D unintended acceleration prevention and torque vectoring",
            asil=ASIL.ASIL_D,
            tags=["powertrain", "safety"],
        ),
        RequirementStub(
            id="REQ-SCALE-SAF-005",
            title="HV Battery Thermal Safety",
            description="ASIL-C HV pack thermal runaway monitoring and coolant control",
            asil=ASIL.ASIL_C,
            tags=["powertrain", "thermal", "safety"],
        ),
        RequirementStub(
            id="REQ-SCALE-REQ-006",
            title="Body Access & Closure Safety",
            description="ASIL-A e-latch door access and wiper visibility control",
            asil=ASIL.ASIL_A,
            tags=["body"],
        ),
        RequirementStub(
            id="REQ-SCALE-CHS-001",
            title="Active Air Suspension Control",
            description="Performance trim dual-chamber air suspension damping",
            asil=ASIL.ASIL_B,
            variants=["has_air_suspension"],
            tags=["chassis"],
        ),
        RequirementStub(
            id="REQ-SCALE-THM-001",
            title="Heat Pump Thermal Efficiency",
            description="800V heat pump and octovalve cabin/battery thermal loop",
            asil=ASIL.ASIL_A,
            tags=["thermal"],
        ),
        RequirementStub(
            id="REQ-SCALE-CMF-001",
            title="Cabin Comfort & Welcome UX",
            description="Seat climate, HVAC blower, ambient lighting, and liftgate",
            asil=ASIL.QM,
            tags=["comfort"],
        ),
        RequirementStub(
            id="REQ-SCALE-PWR-001",
            title="Smart eFuse Power Budget",
            description="Derated 12V zonal eFuse protection and standby wakeup",
            asil=ASIL.ASIL_B,
            tags=["power"],
        ),
        RequirementStub(
            id="REQ-SCALE-NET-001",
            title="Zonal Ethernet Backbone",
            description="Deterministic 1000BASE-T1 VLAN isolation and gateway routing",
            asil=ASIL.ASIL_C,
            tags=["network"],
        ),
        RequirementStub(
            id="REQ-SCALE-HMI-001",
            title="Cluster Safety Telltales",
            description="ASIL-B instrument cluster warning telltale delivery",
            asil=ASIL.ASIL_B,
            tags=["comfort", "hmi"],
        ),
    ]

    # 2. Features & Variants
    features = [
        FeatureFlag(
            id="has_air_suspension",
            type="bool",
            default=True,
            description="Enables dual-chamber air suspension ECU & frames",
        ),
        FeatureFlag(
            id="has_lidar_pro",
            type="bool",
            default=True,
            description="Enables roof LiDAR perception chain & fusion",
        ),
        FeatureFlag(
            id="awd_dual_motor",
            type="bool",
            default=True,
            description="Enables front SiC inverter for AWD dual-motor",
        ),
        FeatureFlag(
            id="drive_tier",
            type="enum",
            values=["STANDARD", "PERFORMANCE"],
            default="PERFORMANCE",
            description="Vehicle powertrain & ADAS hardware tier",
        ),
    ]
    variants = [
        VehicleVariant(
            id="standard_ev",
            name="Standard EV (RWD)",
            description="Single-motor RWD standard EV without air suspension or roof LiDAR",
            features={
                "has_air_suspension": False,
                "has_lidar_pro": False,
                "awd_dual_motor": False,
                "drive_tier": "STANDARD",
            },
        ),
        VehicleVariant(
            id="performance_ev",
            name="Performance EV (AWD Pro)",
            description="Dual-motor AWD EV with active air suspension and roof LiDAR",
            features={
                "has_air_suspension": True,
                "has_lidar_pro": True,
                "awd_dual_motor": True,
                "drive_tier": "PERFORMANCE",
            },
        ),
    ]

    # 3. Topology: PowerDomains, ECUs, Buses
    fuse_by_domain: dict[str, list[FuseChannel]] = {"pwr:pdc_primary": [], "pwr:pdc_secondary": []}
    for f in _FUSE_SPECS:
        fuse_by_domain[f.domain_id].append(
            FuseChannel(
                id=f.id,
                name=f.name,
                rated_current_a=f.rated_current_a,
                derating_factor=0.80,
                wire_gauge_mm2=f.wire_gauge_mm2,
                wake_capable=f.wake_capable,
                description=f.description,
            )
        )
    power_domains = [
        PowerDomain(
            id="pwr:pdc_primary",
            name="Primary eFuse Distribution (Compute & Chassis)",
            description="Main PDC primary eFuse bank feeding HPCs, Zonals, and Chassis",
            asil=ASIL.ASIL_B,
            req_refs=["REQ-SCALE-PWR-001"],
            supply_voltage_v=12.0,
            host_ecu_ref="ecu:pdc_main",
            channels=fuse_by_domain["pwr:pdc_primary"],
        ),
        PowerDomain(
            id="pwr:pdc_secondary",
            name="Secondary eFuse Distribution (Zones & Body)",
            description=(
                "Main PDC secondary eFuse bank feeding ADAS, Lighting, HV, Thermal, Body, Comfort"
            ),
            asil=ASIL.ASIL_B,
            req_refs=["REQ-SCALE-PWR-001"],
            supply_voltage_v=12.0,
            host_ecu_ref="ecu:pdc_main",
            channels=fuse_by_domain["pwr:pdc_secondary"],
        ),
    ]

    ecus: list[ECU] = []
    bus_nodes: dict[str, list[str]] = {b.id: [] for b in _BUS_SPECS}
    pinout_mappings: list[PinoutMapping] = []

    for spec in _ECU_SPECS:
        connectors = _make_ecu_connectors(spec)
        pwr_in = (
            PowerInput(
                source_ref=spec.fuse_id, nominal_voltage_v=12.0, max_current_a=spec.current_a
            )
            if spec.fuse_id is not None
            else None
        )
        ecus.append(
            ECU(
                id=spec.id,
                name=spec.name,
                description=spec.description,
                asil=spec.asil,
                req_refs=["REQ-SCALE-PWR-001"],
                tags=[spec.domain, spec.ecu_type.lower()],
                ecu_type=spec.ecu_type,
                asil_capability=spec.asil,
                os_platform=spec.os_platform,
                wake_capable=spec.wake_capable,
                ip_address=spec.ip_address,
                power_in=pwr_in,
                connectors=connectors,
            )
        )
        conn_id = connectors[0].id
        can_idx = 1
        eth_idx = 1
        ecu_slug = spec.id.removeprefix("ecu:")
        for bus_id in spec.buses:
            bus_nodes[bus_id].append(spec.id)
            bus_slug = bus_id.removeprefix("bus:")
            if bus_id.startswith("bus:eth_"):
                pinout_mappings.append(
                    PinoutMapping(
                        id=f"pinout:{ecu_slug}.{bus_slug}",
                        ecu_ref=spec.id,
                        connector_id=conn_id,
                        pin=f"E{eth_idx}",
                        logical_ref=bus_id,
                        expected_role="ETH_1000BASE_T1",
                        load_current_a=0.1,
                    )
                )
                eth_idx += 1
            else:
                for suffix, role in (("h", "CAN_H"), ("l", "CAN_L")):
                    pin_role: PinRole = "CAN_H" if role == "CAN_H" else "CAN_L"
                    pinout_mappings.append(
                        PinoutMapping(
                            id=f"pinout:{ecu_slug}.{bus_slug}_{suffix}",
                            ecu_ref=spec.id,
                            connector_id=conn_id,
                            pin=f"C{can_idx}{suffix.upper()}",
                            logical_ref=bus_id,
                            expected_role=pin_role,
                            load_current_a=0.05,
                        )
                    )
                can_idx += 1

    networks = [
        NetworkBus(
            id=b.id,
            name=b.name,
            description=b.description,
            asil=ASIL.ASIL_C,
            req_refs=["REQ-SCALE-NET-001"],
            bus_type=b.bus_type,
            bitrate_kbps=b.bitrate_kbps,
            data_bitrate_kbps=b.data_bitrate_kbps,
            vlan_id=b.vlan_id,
            wake_capable=b.wake_capable,
            nodes=sorted(bus_nodes[b.id]),
        )
        for b in _BUS_SPECS
    ]

    # 4. 16 SOME/IP ServiceInterfaces + ServiceBindings
    service_specs: list[
        tuple[str, str, int, ASIL, str, str, tuple[str, ...], int, int, float, VariantSpec, str]
    ] = [
        (
            "svc:lighting.beam_control",
            "Lighting Beam Control",
            0x1101,
            ASIL.ASIL_B,
            "bus:eth_backbone_ctrl",
            "ecu:hpc_vehicle",
            ("ecu:zonal_fl", "ecu:zonal_fr"),
            10,
            30501,
            4.0,
            ["all"],
            "REQ-SCALE-SAF-001",
        ),
        (
            "svc:lighting.rear_signal",
            "Rear Lighting Control",
            0x1102,
            ASIL.ASIL_B,
            "bus:eth_backbone_ctrl",
            "ecu:hpc_vehicle",
            ("ecu:zonal_rl", "ecu:zonal_rr"),
            10,
            30502,
            4.0,
            ["all"],
            "REQ-SCALE-SAF-001",
        ),
        (
            "svc:chassis.brake_request",
            "Brake Torque Request",
            0x1201,
            ASIL.ASIL_D,
            "bus:eth_backbone_ctrl",
            "ecu:hpc_adas",
            ("ecu:hpc_vehicle",),
            10,
            30503,
            3.0,
            ["all"],
            "REQ-SCALE-SAF-002",
        ),
        (
            "svc:chassis.steer_request",
            "Steering Trajectory Request",
            0x1202,
            ASIL.ASIL_D,
            "bus:eth_backbone_ctrl",
            "ecu:hpc_adas",
            ("ecu:hpc_vehicle",),
            10,
            30504,
            3.0,
            ["all"],
            "REQ-SCALE-SAF-002",
        ),
        (
            "svc:chassis.air_susp_ctrl",
            "Air Suspension Service",
            0x1203,
            ASIL.ASIL_B,
            "bus:eth_backbone_ctrl",
            "ecu:hpc_vehicle",
            ("ecu:zonal_rr",),
            10,
            30505,
            5.0,
            ["has_air_suspension"],
            "REQ-SCALE-CHS-001",
        ),
        (
            "svc:adas.front_camera_objs",
            "Front Camera Object List",
            0x2101,
            ASIL.ASIL_C,
            "bus:eth_backbone_adas",
            "ecu:sens_front_cam",
            ("ecu:hpc_adas",),
            20,
            30506,
            8.0,
            ["all"],
            "REQ-SCALE-SAF-002",
        ),
        (
            "svc:adas.lidar_pointcloud",
            "LiDAR PointCloud Stream",
            0x2102,
            ASIL.ASIL_B,
            "bus:eth_backbone_adas",
            "ecu:sens_lidar_roof",
            ("ecu:hpc_adas",),
            20,
            30507,
            10.0,
            ["has_lidar_pro"],
            "REQ-SCALE-SAF-002",
        ),
        (
            "svc:adas.fusion_world_model",
            "ADAS World Model",
            0x2103,
            ASIL.ASIL_C,
            "bus:eth_backbone_adas",
            "ecu:hpc_adas",
            ("ecu:hpc_vehicle",),
            20,
            30508,
            6.0,
            ["all"],
            "REQ-SCALE-SAF-002",
        ),
        (
            "svc:adas.hmi_overlay",
            "ADAS HMI Visualization",
            0x2104,
            ASIL.ASIL_B,
            "bus:eth_backbone_ctrl",
            "ecu:hpc_adas",
            ("ecu:domain_ivi_cluster",),
            10,
            30509,
            10.0,
            ["all"],
            "REQ-SCALE-HMI-001",
        ),
        (
            "svc:pt.inverter_dispatch",
            "Inverter Torque Dispatch",
            0x3101,
            ASIL.ASIL_D,
            "bus:eth_backbone_ctrl",
            "ecu:hpc_vehicle",
            ("ecu:zonal_rr", "ecu:zonal_fl"),
            10,
            30510,
            3.0,
            ["all"],
            "REQ-SCALE-SAF-004",
        ),
        (
            "svc:pt.hv_charging",
            "HV Charging Control",
            0x3102,
            ASIL.ASIL_C,
            "bus:eth_backbone_ctrl",
            "ecu:hpc_vehicle",
            ("ecu:zonal_rl",),
            10,
            30511,
            5.0,
            ["all"],
            "REQ-SCALE-SAF-005",
        ),
        (
            "svc:thermal.coolant_loop",
            "Thermal Coolant Loop",
            0x4101,
            ASIL.ASIL_B,
            "bus:eth_backbone_ctrl",
            "ecu:hpc_vehicle",
            ("ecu:zonal_rl", "ecu:zonal_fr"),
            10,
            30512,
            5.0,
            ["all"],
            "REQ-SCALE-SAF-005",
        ),
        (
            "svc:body.door_access",
            "Door Access & Security",
            0x5101,
            ASIL.ASIL_A,
            "bus:eth_backbone_ctrl",
            "ecu:hpc_vehicle",
            ("ecu:zonal_rl", "ecu:zonal_rr"),
            10,
            30513,
            6.0,
            ["all"],
            "REQ-SCALE-REQ-006",
        ),
        (
            "svc:power.efuse_telemetry",
            "Smart eFuse Telemetry",
            0x6101,
            ASIL.ASIL_B,
            "bus:eth_backbone_ctrl",
            "ecu:pdc_main",
            ("ecu:hpc_vehicle", "ecu:domain_ivi_cluster"),
            10,
            30514,
            5.0,
            ["all"],
            "REQ-SCALE-PWR-001",
        ),
        (
            "svc:hmi.cluster_telltales",
            "Cluster Telltale Service",
            0x7101,
            ASIL.ASIL_B,
            "bus:eth_backbone_ctrl",
            "ecu:hpc_vehicle",
            ("ecu:domain_ivi_cluster",),
            10,
            30515,
            5.0,
            ["all"],
            "REQ-SCALE-HMI-001",
        ),
        (
            "svc:diag.vehicle_ota",
            "Vehicle Diagnostics & OTA",
            0x8101,
            ASIL.QM,
            "bus:eth_backbone_ctrl",
            "ecu:hpc_vehicle",
            (
                "ecu:hpc_adas",
                "ecu:zonal_fl",
                "ecu:zonal_fr",
                "ecu:zonal_rl",
                "ecu:zonal_rr",
                "ecu:domain_ivi_cluster",
            ),
            10,
            30516,
            15.0,
            ["all"],
            "REQ-SCALE-NET-001",
        ),
    ]

    services: list[ServiceInterface] = []
    comm_bindings: list[CommunicationBinding] = []
    for (
        svc_id,
        svc_name,
        sid_num,
        asil,
        bus_id,
        prov,
        consumers,
        vlan,
        port,
        rpc_ms,
        var_spec,
        req_ref,
    ) in service_specs:
        short = svc_id.split(".")[-1]
        services.append(
            ServiceInterface(
                id=svc_id,
                name=svc_name,
                description=f"SOME/IP service interface for {svc_name}",
                asil=asil,
                req_refs=[req_ref],
                variants=var_spec,
                service_id=sid_num,
                major_version=1,
                minor_version=0,
                datatypes=[
                    ServiceDatatype(
                        name=f"{short}_payload_t",
                        kind="struct",
                        fields=[
                            ServiceFieldParam(name="value", type="float32"),
                            ServiceFieldParam(name="status", type="uint8"),
                        ],
                    )
                ],
                methods=[
                    ServiceMethod(
                        name=f"set_{short}",
                        method_id=1,
                        inputs=[ServiceFieldParam(name="target", type=f"{short}_payload_t")],
                        outputs=[ServiceFieldParam(name="accepted", type="bool")],
                    )
                ],
                events=[
                    ServiceEvent(
                        name=f"{short}_changed",
                        event_id=0x8001,
                        eventgroup_id=1,
                        payload=[ServiceFieldParam(name="state", type=f"{short}_payload_t")],
                    )
                ],
                fields=[
                    ServiceField(name="health", type="uint8", has_getter=True, has_notifier=True)
                ],
            )
        )
        comm_bindings.append(
            CommunicationBinding(
                id=f"bind:eth.{svc_id.removeprefix('svc:')}",
                asil=asil,
                req_refs=[req_ref],
                variants=var_spec,
                service_binding=ServiceBinding(
                    service_ref=svc_id,
                    bus_ref=bus_id,
                    provider_ecu_ref=prov,
                    consumer_ecu_refs=list(consumers),
                    vlan_id=vlan,
                    protocol="UDP",
                    port=port,
                    max_rpc_latency_ms=rpc_ms,
                ),
            )
        )

    # 5. Signals, Frames, FrameBindings, SignalRoutings, Component Ports
    templates = _build_frame_templates()
    assert len(templates) >= 120, f"Expected >= 120 frames, got {len(templates)}"

    signals: list[Signal] = []
    frames: list[Frame] = []
    signal_routings: list[SignalRouting] = []
    comp_inputs: dict[str, list[Port]] = {c.id: [] for c in _COMP_SPECS}
    comp_outputs: dict[str, list[Port]] = {c.id: [] for c in _COMP_SPECS}

    can_id_counters: dict[str, int] = {b.id: 0x100 for b in _BUS_SPECS}
    data_id_counter = 0x1001
    port_seq = itertools.count(1)

    for tmpl in templates:
        bus_id = tmpl.bus_id
        can_id = can_id_counters[bus_id]
        can_id_counters[bus_id] += 1
        frm_id = f"frm:{bus_id.removeprefix('bus:')}.{tmpl.frame_slug}"
        bus_type: Literal["CAN", "CAN_FD"] = "CAN_FD" if bus_id.startswith("bus:canfd_") else "CAN"
        var_spec = tmpl.variants

        frame_sigs: list[tuple[Signal, Literal["intel", "motorola"]]] = []
        e2e_prot: E2EProtection | None = None
        if tmpl.asil != ASIL.QM:
            crc_id = f"sig:{tmpl.domain}.{tmpl.signal_prefix}_crc"
            cnt_id = f"sig:{tmpl.domain}.{tmpl.signal_prefix}_cnt"
            crc_sig = Signal(
                id=crc_id,
                name=f"{tmpl.signal_prefix}_crc",
                description=f"E2E Profile 01 CRC-8 for {tmpl.frame_slug}",
                asil=tmpl.asil,
                req_refs=[tmpl.req_ref],
                variants=var_spec,
                datatype="uint8",
                bit_length=8,
                min=0.0,
                max=255.0,
                e2e_profile=E2EProfile.PROFILE_01,
            )
            cnt_sig = Signal(
                id=cnt_id,
                name=f"{tmpl.signal_prefix}_cnt",
                description=f"E2E Profile 01 Alive Counter for {tmpl.frame_slug}",
                asil=tmpl.asil,
                req_refs=[tmpl.req_ref],
                variants=var_spec,
                datatype="uint8",
                bit_length=4,
                min=0.0,
                max=14.0,
                e2e_profile=E2EProfile.PROFILE_01,
            )
            signals.extend([crc_sig, cnt_sig])
            frame_sigs.append((crc_sig, "motorola"))
            frame_sigs.append((cnt_sig, "motorola"))
            e2e_prot = E2EProtection(
                profile=E2EProfile.PROFILE_01,
                data_id=data_id_counter,
                crc_signal_ref=crc_id,
                counter_signal_ref=cnt_id,
            )
            data_id_counter += 1

        for s_idx in range(tmpl.signal_count):
            suffix, dtype, bits, scale, offset, lo, hi, unit, order = _domain_signal_template(
                tmpl.domain, s_idx
            )
            sig_id = f"sig:{tmpl.domain}.{tmpl.signal_prefix}_{suffix}_{s_idx + 1:02d}"
            sig_name = f"{tmpl.signal_prefix}_{suffix}_{s_idx + 1:02d}"
            enum_vals = (
                {0: "INIT", 1: "ACTIVE", 2: "STANDBY", 3: "FAULT"} if dtype == "enum" else {}
            )
            sig_obj = Signal(
                id=sig_id,
                name=sig_name,
                description=f"{tmpl.domain.title()} signal {sig_name}",
                asil=tmpl.asil,
                req_refs=[tmpl.req_ref],
                variants=var_spec,
                datatype=dtype,
                bit_length=bits,
                scale=scale,
                offset=offset,
                min=lo,
                max=hi,
                unit=unit,
                values=enum_vals,
                e2e_profile=E2EProfile.PROFILE_01 if tmpl.asil != ASIL.QM else E2EProfile.NONE,
            )
            signals.append(sig_obj)
            frame_sigs.append((sig_obj, order))

            # Connect every payload signal to producer & consumer LogicalComponent ports
            p_num = next(port_seq)
            port_var = None if var_spec == ["all"] else var_spec
            comp_outputs[tmpl.prod_comp].append(
                Port(name=f"out_s{p_num}", interface_ref=sig_id, variants=port_var)
            )
            comp_inputs[tmpl.cons_comp].append(
                Port(name=f"in_s{p_num}", interface_ref=sig_id, variants=port_var)
            )

        mappings = _pack_bits_into_frame(tmpl.dlc, frame_sigs)
        frames.append(
            Frame(
                id=frm_id,
                name=f"{tmpl.domain}_{tmpl.frame_slug}",
                description=f"{tmpl.domain.title()} {bus_type} frame {tmpl.frame_slug}",
                asil=tmpl.asil,
                req_refs=[tmpl.req_ref],
                variants=var_spec,
                bus_type=bus_type,
                can_id=can_id,
                is_extended=False,
                is_fd=(bus_type == "CAN_FD"),
                dlc=tmpl.dlc,
                send_type="cyclic",
                cycle_time_ms=tmpl.cycle_ms,
                signals=mappings,
                e2e_protection=e2e_prot,
            )
        )
        comm_bindings.append(
            CommunicationBinding(
                id=f"bind:{bus_id.removeprefix('bus:')}.{tmpl.frame_slug}",
                asil=tmpl.asil,
                req_refs=[tmpl.req_ref],
                variants=var_spec,
                frame_binding=FrameBinding(
                    frame_ref=frm_id,
                    bus_ref=bus_id,
                    tx_ecu_ref=tmpl.tx_ecu,
                    rx_ecu_refs=list(tmpl.rx_ecus),
                ),
            )
        )
        if tmpl.gateway_ecu is not None and tmpl.target_bus is not None:
            signal_routings.append(
                SignalRouting(
                    id=f"route:{tmpl.gateway_ecu.removeprefix('ecu:')}.{tmpl.frame_slug}",
                    asil=tmpl.asil,
                    req_refs=[tmpl.req_ref],
                    variants=var_spec,
                    gateway_ecu_ref=tmpl.gateway_ecu,
                    source_bus_ref=bus_id,
                    target_bus_ref=tmpl.target_bus,
                    frame_ref=frm_id,
                    latency_ms=2.0,
                )
            )

    # Wire SOME/IP services onto component ports for FunctionalChains
    svc_links: list[tuple[str, str, str, VariantSpec | None]] = [
        (
            "comp:ctrl.lighting_supervisor",
            "comp:gw.zonal_fl_bridge",
            "svc:lighting.beam_control",
            None,
        ),
        (
            "comp:ctrl.lighting_supervisor",
            "comp:gw.zonal_fr_bridge",
            "svc:lighting.beam_control",
            None,
        ),
        (
            "comp:ctrl.lighting_supervisor",
            "comp:gw.zonal_rl_bridge",
            "svc:lighting.rear_signal",
            None,
        ),
        (
            "comp:ctrl.lighting_supervisor",
            "comp:gw.zonal_rr_bridge",
            "svc:lighting.rear_signal",
            None,
        ),
        (
            "comp:adas.aeb_planner",
            "comp:ctrl.chassis_supervisor",
            "svc:chassis.brake_request",
            None,
        ),
        (
            "comp:adas.aeb_planner",
            "comp:ctrl.chassis_supervisor",
            "svc:chassis.steer_request",
            None,
        ),
        (
            "comp:ctrl.chassis_supervisor",
            "comp:gw.zonal_rr_bridge",
            "svc:chassis.air_susp_ctrl",
            ["has_air_suspension"],
        ),
        ("comp:sens.front_cam_proc", "comp:adas.fusion_core", "svc:adas.front_camera_objs", None),
        (
            "comp:sens.lidar_proc",
            "comp:adas.lidar_fusion",
            "svc:adas.lidar_pointcloud",
            ["has_lidar_pro"],
        ),
        (
            "comp:adas.fusion_core",
            "comp:ctrl.chassis_supervisor",
            "svc:adas.fusion_world_model",
            None,
        ),
        ("comp:adas.fusion_core", "comp:ctrl.ivi_hmi", "svc:adas.hmi_overlay", None),
        ("comp:ctrl.pt_torque_mgr", "comp:gw.zonal_rr_bridge", "svc:pt.inverter_dispatch", None),
        ("comp:ctrl.pt_torque_mgr", "comp:gw.zonal_rl_bridge", "svc:pt.hv_charging", None),
        (
            "comp:ctrl.thermal_supervisor",
            "comp:gw.zonal_rl_bridge",
            "svc:thermal.coolant_loop",
            None,
        ),
        ("comp:ctrl.body_comfort_mgr", "comp:gw.zonal_rl_bridge", "svc:body.door_access", None),
        ("comp:ctrl.pdc_telemetry", "comp:ctrl.ivi_hmi", "svc:power.efuse_telemetry", None),
        ("comp:ctrl.chassis_supervisor", "comp:ctrl.ivi_hmi", "svc:hmi.cluster_telltales", None),
        ("comp:ctrl.body_comfort_mgr", "comp:adas.fusion_core", "svc:diag.vehicle_ota", None),
    ]
    svc_port_map: dict[tuple[str, str, str], tuple[str, str]] = {}
    for src_c, dst_c, svc_id, p_var in svc_links:
        idx = next(port_seq)
        out_name = f"out_svc_{idx}"
        in_name = f"in_svc_{idx}"
        comp_outputs[src_c].append(Port(name=out_name, interface_ref=svc_id, variants=p_var))
        comp_inputs[dst_c].append(Port(name=in_name, interface_ref=svc_id, variants=p_var))
        svc_port_map[(src_c, dst_c, svc_id)] = (f"{src_c}.out.{out_name}", f"{dst_c}.in.{in_name}")

    # Also add direct chain-step signal links between components that don't yet share a frame signal
    # Note: reuse existing signals from comp_outputs/comp_inputs to keep 0 orphan signals!
    def _find_sig_ports(src_c: str, dst_c: str) -> tuple[str, str, str] | None:
        out_by_sig = {
            p.interface_ref: p.name
            for p in comp_outputs[src_c]
            if p.interface_ref.startswith("sig:")
        }
        for inp in comp_inputs[dst_c]:
            if inp.interface_ref in out_by_sig:
                return (
                    f"{src_c}.out.{out_by_sig[inp.interface_ref]}",
                    f"{dst_c}.in.{inp.name}",
                    inp.interface_ref,
                )
        return None

    # Build LogicalComponents & SoftwareAllocations (with strict FFI partition isolation)
    logical_components = [
        LogicalComponent(
            id=c.id,
            name=c.name,
            description=f"{c.name} logical software block",
            asil=c.asil,
            req_refs=[c.req_ref],
            variants=c.variants,
            period_ms=c.period_ms,
            wcet_ms=round(c.period_ms * 0.25, 2),
            inputs=comp_inputs[c.id],
            outputs=comp_outputs[c.id],
        )
        for c in _COMP_SPECS
    ]

    software_allocations: list[SoftwareAllocation] = []
    for c_idx, c in enumerate(_COMP_SPECS):
        part_name = f"part_{c.asil.value.lower()}"
        software_allocations.append(
            SoftwareAllocation(
                id=f"alloc:{c.id.removeprefix('comp:')}",
                asil=c.asil,
                req_refs=[c.req_ref],
                variants=c.variants,
                component_ref=c.id,
                ecu_ref=c.ecu_id,
                partition=part_name,
                partition_asil=c.asil,
                core=f"core_{c_idx % 4}",
            )
        )

    # Helper to lookup port pairs cleanly
    def _sig_step(src_c: str, dst_c: str) -> FunctionalChainStep:
        found = _find_sig_ports(src_c, dst_c)
        assert found is not None, f"Missing signal port link between {src_c} and {dst_c}"
        return FunctionalChainStep.model_validate(
            {"from": found[0], "to": found[1], "interface": found[2]}
        )

    def _svc_step(src_c: str, dst_c: str, svc_id: str) -> FunctionalChainStep:
        pair = svc_port_map[(src_c, dst_c, svc_id)]
        return FunctionalChainStep.model_validate(
            {"from": pair[0], "to": pair[1], "interface": svc_id}
        )

    # 6. 12 FunctionalChains (3 standby-active on wake-capable HW, 9 normal, 1 variant-gated)
    functional_chains = [
        FunctionalChain(
            id="fc:lighting.auto_high_beam",
            name="Auto High Beam & Welcome Lighting",
            description=(
                "Ambient light acquisition -> Lighting Supervisor -> Zonal FL -> Headlight FL"
            ),
            asil=ASIL.ASIL_B,
            req_refs=["REQ-SCALE-SAF-001"],
            safety_goal_ref="REQ-SCALE-SAF-001",
            e2e_latency_budget_ms=200.0,
            active_in_standby=True,
            steps=[
                _sig_step("comp:sens.ambient_light", "comp:ctrl.lighting_supervisor"),
                _svc_step(
                    "comp:ctrl.lighting_supervisor",
                    "comp:gw.zonal_fl_bridge",
                    "svc:lighting.beam_control",
                ),
                _sig_step("comp:gw.zonal_fl_bridge", "comp:act.headlight_fl"),
            ],
        ),
        FunctionalChain(
            id="fc:lighting.cabin_welcome",
            name="Standby Door Unlock Welcome",
            description="Door latch FL wakeup -> Body Comfort Manager -> Ambient LED",
            asil=ASIL.QM,
            req_refs=["REQ-SCALE-CMF-001"],
            e2e_latency_budget_ms=350.0,
            active_in_standby=True,
            steps=[
                _sig_step("comp:sens.door_latch_fl", "comp:ctrl.body_comfort_mgr"),
                _sig_step("comp:ctrl.body_comfort_mgr", "comp:act.ambient_led"),
            ],
        ),
        FunctionalChain(
            id="fc:thermal.charging_battery_cool",
            name="Standby DC Fast-Charge Battery Cooling",
            description="HV coolant temp -> Thermal Supervisor -> Zonal RL -> Coolant Pump",
            asil=ASIL.ASIL_B,
            req_refs=["REQ-SCALE-SAF-005"],
            safety_goal_ref="REQ-SCALE-SAF-005",
            e2e_latency_budget_ms=350.0,
            active_in_standby=True,
            steps=[
                _sig_step("comp:sens.coolant_temp_hv", "comp:ctrl.thermal_supervisor"),
                _svc_step(
                    "comp:ctrl.thermal_supervisor",
                    "comp:gw.zonal_rl_bridge",
                    "svc:thermal.coolant_loop",
                ),
                _sig_step("comp:gw.zonal_rl_bridge", "comp:act.coolant_pump_bat"),
            ],
        ),
        FunctionalChain(
            id="fc:adas.aeb_emergency_brake",
            name="Autonomous Emergency Braking (AEB)",
            description=(
                "Front radar + camera -> ADAS Fusion -> AEB Planner -> Chassis -> iBrake ESC"
            ),
            asil=ASIL.ASIL_D,
            req_refs=["REQ-SCALE-SAF-002"],
            safety_goal_ref="REQ-SCALE-SAF-002",
            e2e_latency_budget_ms=220.0,
            active_in_standby=False,
            steps=[
                _sig_step("comp:sens.front_radar_proc", "comp:adas.fusion_core"),
                _svc_step(
                    "comp:adas.fusion_core",
                    "comp:ctrl.chassis_supervisor",
                    "svc:adas.fusion_world_model",
                ),
                _sig_step("comp:ctrl.chassis_supervisor", "comp:act.ibrake_esc"),
            ],
        ),
        FunctionalChain(
            id="fc:adas.lane_keep_assist",
            name="Lane Keep Steering Assist",
            description="Front camera -> ADAS Fusion -> Chassis Supervisor -> EPS Rack",
            asil=ASIL.ASIL_C,
            req_refs=["REQ-SCALE-SAF-002"],
            safety_goal_ref="REQ-SCALE-SAF-002",
            e2e_latency_budget_ms=180.0,
            active_in_standby=False,
            steps=[
                _svc_step(
                    "comp:sens.front_cam_proc",
                    "comp:adas.fusion_core",
                    "svc:adas.front_camera_objs",
                ),
                _svc_step(
                    "comp:adas.fusion_core",
                    "comp:ctrl.chassis_supervisor",
                    "svc:adas.fusion_world_model",
                ),
                _sig_step("comp:ctrl.chassis_supervisor", "comp:act.eps_rack"),
            ],
        ),
        FunctionalChain(
            id="fc:chassis.esp_stability",
            name="Electronic Stability Control (ESC)",
            description="6-DOF IMU Yaw -> Chassis Supervisor -> iBrake ESC",
            asil=ASIL.ASIL_D,
            req_refs=["REQ-SCALE-SAF-003"],
            safety_goal_ref="REQ-SCALE-SAF-003",
            e2e_latency_budget_ms=150.0,
            active_in_standby=False,
            steps=[
                _sig_step("comp:sens.imu_yaw", "comp:ctrl.chassis_supervisor"),
                _sig_step("comp:ctrl.chassis_supervisor", "comp:act.ibrake_esc"),
            ],
        ),
        FunctionalChain(
            id="fc:chassis.wheel_abs_loop",
            name="Front Wheel ABS Loop",
            description="Wheel speed FL -> Chassis Supervisor -> iBrake ESC",
            asil=ASIL.ASIL_D,
            req_refs=["REQ-SCALE-SAF-003"],
            safety_goal_ref="REQ-SCALE-SAF-003",
            e2e_latency_budget_ms=150.0,
            active_in_standby=False,
            steps=[
                _sig_step("comp:sens.wheel_spd_fl", "comp:ctrl.chassis_supervisor"),
                _sig_step("comp:ctrl.chassis_supervisor", "comp:act.ibrake_esc"),
            ],
        ),
        FunctionalChain(
            id="fc:powertrain.torque_vectoring",
            name="Traction Torque Dispatch",
            description="Accel pedal -> Torque Manager -> Zonal RR -> Rear SiC Inverter",
            asil=ASIL.ASIL_D,
            req_refs=["REQ-SCALE-SAF-004"],
            safety_goal_ref="REQ-SCALE-SAF-004",
            e2e_latency_budget_ms=180.0,
            active_in_standby=False,
            steps=[
                _sig_step("comp:sens.accel_pedal", "comp:ctrl.pt_torque_mgr"),
                _svc_step(
                    "comp:ctrl.pt_torque_mgr", "comp:gw.zonal_rr_bridge", "svc:pt.inverter_dispatch"
                ),
                _sig_step("comp:gw.zonal_rr_bridge", "comp:act.inverter_rear"),
            ],
        ),
        FunctionalChain(
            id="fc:powertrain.hv_charge_ctrl",
            name="HV Pack AC Charging Control",
            description="BMS monitor -> Torque/HV Manager -> Zonal RL -> OBC Charger",
            asil=ASIL.ASIL_C,
            req_refs=["REQ-SCALE-SAF-005"],
            safety_goal_ref="REQ-SCALE-SAF-005",
            e2e_latency_budget_ms=300.0,
            active_in_standby=False,
            steps=[
                _sig_step("comp:sens.bms_monitor", "comp:ctrl.pt_torque_mgr"),
                _svc_step(
                    "comp:ctrl.pt_torque_mgr", "comp:gw.zonal_rl_bridge", "svc:pt.hv_charging"
                ),
                _sig_step("comp:gw.zonal_rl_bridge", "comp:act.obc_charger"),
            ],
        ),
        FunctionalChain(
            id="fc:body.central_locking",
            name="Central Door Locking",
            description="Door Latch FR -> Body Comfort Mgr -> Zonal RL -> Rear Door RL",
            asil=ASIL.ASIL_A,
            req_refs=["REQ-SCALE-REQ-006"],
            safety_goal_ref="REQ-SCALE-REQ-006",
            e2e_latency_budget_ms=350.0,
            active_in_standby=False,
            steps=[
                _sig_step("comp:sens.door_latch_fr", "comp:ctrl.body_comfort_mgr"),
                _svc_step(
                    "comp:ctrl.body_comfort_mgr", "comp:gw.zonal_rl_bridge", "svc:body.door_access"
                ),
                _sig_step("comp:gw.zonal_rl_bridge", "comp:act.door_ctrl_rl"),
            ],
        ),
        FunctionalChain(
            id="fc:comfort.cabin_climate",
            name="Cabin Climate HVAC Control",
            description="Cabin IR temp -> Thermal Supervisor -> HVAC Blower",
            asil=ASIL.QM,
            req_refs=["REQ-SCALE-CMF-001"],
            e2e_latency_budget_ms=600.0,
            active_in_standby=False,
            steps=[
                _sig_step("comp:sens.cabin_temp", "comp:ctrl.thermal_supervisor"),
                _sig_step("comp:ctrl.thermal_supervisor", "comp:act.hvac_blower"),
            ],
        ),
        FunctionalChain(
            id="fc:adas.lidar_highway_pilot",
            name="LiDAR Highway Pilot Perception",
            description="Roof LiDAR -> LiDAR Fusion -> ADAS World Model (Performance EV only)",
            asil=ASIL.ASIL_B,
            req_refs=["REQ-SCALE-SAF-002"],
            safety_goal_ref="REQ-SCALE-SAF-002",
            variants=["has_lidar_pro"],
            e2e_latency_budget_ms=100.0,
            active_in_standby=False,
            steps=[
                _svc_step(
                    "comp:sens.lidar_proc", "comp:adas.lidar_fusion", "svc:adas.lidar_pointcloud"
                ),
            ],
        ),
    ]

    # Synthetic modular file locations
    locations: dict[str, SourceLocation] = {}
    for idx, r in enumerate(requirements, start=2):
        locations[r.id] = SourceLocation(file="requirements/vehicle_reqs.yaml", line=idx * 5)
    for idx, comp_item in enumerate(logical_components, start=2):
        locations[comp_item.id] = SourceLocation(
            file="functional/components/vehicle_components.yaml", line=idx * 10
        )
    for idx, ch in enumerate(functional_chains, start=2):
        locations[ch.id] = SourceLocation(
            file="functional/chains/vehicle_chains.yaml", line=idx * 12
        )
    for idx, s in enumerate(signals, start=2):
        dom = s.id.removeprefix("sig:").split(".")[0]
        locations[s.id] = SourceLocation(
            file=f"interfaces/signals/{dom}_signals.yaml", line=idx * 8
        )
    for idx, frm_item in enumerate(frames, start=2):
        bus_slug = frm_item.id.removeprefix("frm:").split(".")[0]
        locations[frm_item.id] = SourceLocation(
            file=f"interfaces/frames/{bus_slug}_frames.yaml", line=idx * 15
        )
    for idx, sv in enumerate(services, start=2):
        locations[sv.id] = SourceLocation(
            file="interfaces/services/someip_services.yaml", line=idx * 15
        )
    for idx, e in enumerate(ecus, start=2):
        locations[e.id] = SourceLocation(file="topology/ecus/vehicle_ecus.yaml", line=idx * 12)
    for idx, b in enumerate(networks, start=2):
        locations[b.id] = SourceLocation(file="topology/networks/vehicle_buses.yaml", line=idx * 10)
    for idx, pd in enumerate(power_domains, start=2):
        locations[pd.id] = SourceLocation(file="topology/power/pdc_power.yaml", line=idx * 20)
        for ch_idx, fch in enumerate(pd.channels, start=1):
            locations[fch.id] = SourceLocation(
                file="topology/power/pdc_power.yaml", line=idx * 20 + ch_idx * 4
            )
    for idx, al in enumerate(software_allocations, start=2):
        locations[al.id] = SourceLocation(file="deployment/sw_allocations.yaml", line=idx * 8)
    for idx, cb in enumerate(comm_bindings, start=2):
        locations[cb.id] = SourceLocation(file="deployment/comm_bindings.yaml", line=idx * 8)
    for idx, sr in enumerate(signal_routings, start=2):
        locations[sr.id] = SourceLocation(file="deployment/signal_routings.yaml", line=idx * 8)
    for idx, pm in enumerate(pinout_mappings, start=2):
        locations[pm.id] = SourceLocation(file="deployment/pinout_mappings.yaml", line=idx * 8)
    for idx, ft in enumerate(features, start=2):
        locations[ft.id] = SourceLocation(file="variants/features.yaml", line=idx * 5)
    for idx, vr in enumerate(variants, start=2):
        locations[vr.id] = SourceLocation(file=f"variants/{vr.id}.yaml", line=idx * 5)

    return LoadedProject(
        root=Path("."),
        config=config,
        requirements=requirements,
        logical_components=logical_components,
        functional_chains=functional_chains,
        signals=signals,
        frames=frames,
        services=services,
        ecus=ecus,
        networks=networks,
        power_domains=power_domains,
        software_allocations=software_allocations,
        communication_bindings=comm_bindings,
        signal_routings=signal_routings,
        pinout_mappings=pinout_mappings,
        features=features,
        variants=variants,
        locations=locations,
        all_locations={k: [v] for k, v in locations.items()},
        errors=[],
    )


def _dump_yaml(path: Path, model: BaseModel) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    yaml: Any = YAML(typ="safe")
    yaml.default_flow_style = False
    yaml.sort_base_mapping_type_on_output = False
    data = model.model_dump(mode="json", by_alias=True, exclude_none=True)
    with path.open("w", encoding="utf-8") as fh:
        yaml.dump(data, fh)


def generate_scale_vehicle_project(out_dir: Path) -> Path:
    """Write the deterministic 52-ECU / 1,050+ signal project as modular YAML layers."""
    project = build_scale_vehicle_loaded_project()
    out_dir.mkdir(parents=True, exist_ok=True)

    _dump_yaml(out_dir / "arction.yaml", project.config)
    _dump_yaml(
        out_dir / "requirements" / "vehicle_reqs.yaml",
        RequirementsFile(requirements=project.requirements),
    )
    _dump_yaml(
        out_dir / "functional" / "components" / "vehicle_components.yaml",
        FunctionalFile(logical_components=project.logical_components),
    )
    _dump_yaml(
        out_dir / "functional" / "chains" / "vehicle_chains.yaml",
        FunctionalFile(functional_chains=project.functional_chains),
    )

    signals_by_domain: dict[str, list[Signal]] = {}
    for sig in project.signals:
        dom = sig.id.removeprefix("sig:").split(".")[0]
        signals_by_domain.setdefault(dom, []).append(sig)
    for dom, dom_sigs in sorted(signals_by_domain.items()):
        _dump_yaml(
            out_dir / "interfaces" / "signals" / f"{dom}_signals.yaml",
            InterfacesFile(signals=dom_sigs),
        )

    frames_by_bus: dict[str, list[Frame]] = {}
    for frm in project.frames:
        bus_slug = frm.id.removeprefix("frm:").split(".")[0]
        frames_by_bus.setdefault(bus_slug, []).append(frm)
    for bus_slug, bus_frms in sorted(frames_by_bus.items()):
        _dump_yaml(
            out_dir / "interfaces" / "frames" / f"{bus_slug}_frames.yaml",
            InterfacesFile(frames=bus_frms),
        )

    _dump_yaml(
        out_dir / "interfaces" / "services" / "someip_services.yaml",
        InterfacesFile(services=project.services),
    )
    _dump_yaml(
        out_dir / "topology" / "ecus" / "vehicle_ecus.yaml",
        TopologyFile(ecus=project.ecus),
    )
    _dump_yaml(
        out_dir / "topology" / "networks" / "vehicle_buses.yaml",
        TopologyFile(networks=project.networks),
    )
    _dump_yaml(
        out_dir / "topology" / "power" / "pdc_power.yaml",
        TopologyFile(power_domains=project.power_domains),
    )
    _dump_yaml(
        out_dir / "deployment" / "sw_allocations.yaml",
        DeploymentFile(software_allocations=project.software_allocations),
    )
    _dump_yaml(
        out_dir / "deployment" / "comm_bindings.yaml",
        DeploymentFile(communication_bindings=project.communication_bindings),
    )
    _dump_yaml(
        out_dir / "deployment" / "signal_routings.yaml",
        DeploymentFile(signal_routings=project.signal_routings),
    )
    _dump_yaml(
        out_dir / "deployment" / "pinout_mappings.yaml",
        DeploymentFile(pinout_mappings=project.pinout_mappings),
    )
    _dump_yaml(
        out_dir / "variants" / "features.yaml",
        VariantsFile(features=project.features),
    )
    for var in project.variants:
        _dump_yaml(
            out_dir / "variants" / f"{var.id}.yaml",
            VariantsFile(variants=[var]),
        )

    return out_dir


@dataclass(frozen=True)
class TierSpec:
    """Fixed deterministic scale profile for PERF01 benchmarks."""

    name: str
    ecu_count: int
    signal_count: int
    function_count: int
    bus_count: int
    chain_count: int


PERF_TIER_SPECS: dict[str, TierSpec] = {
    "small": TierSpec(
        "small", ecu_count=20, signal_count=200, function_count=50, bus_count=4, chain_count=10
    ),
    "medium": TierSpec(
        "medium", ecu_count=80, signal_count=3000, function_count=500, bus_count=10, chain_count=25
    ),
    "large": TierSpec(
        "large", ecu_count=150, signal_count=15000, function_count=200, bus_count=16, chain_count=20
    ),
    "enterprise": TierSpec(
        "enterprise",
        ecu_count=300,
        signal_count=50000,
        function_count=5000,
        bus_count=24,
        chain_count=40,
    ),
}


def build_tier_loaded_project(tier: str) -> LoadedProject:
    """Build a deterministic Schema 1.2 project for PERF01 tiers (small/medium/large/enterprise)."""
    key = tier.lower().strip()
    if key not in PERF_TIER_SPECS:
        valid = ", ".join(sorted(PERF_TIER_SPECS))
        raise ValueError(f"Unknown benchmark tier {tier!r}; expected one of: {valid}")
    spec = PERF_TIER_SPECS[key]

    config = ArctionConfig(
        project_name=f"Arction PERF01 {spec.name.title()} Benchmark",
        design_scope="vehicle",
        schema_version="1.2",
        default_variant="default",
        drc=DRCSettings(default_bus_load_warn=0.70, default_bus_load_error=0.90),
    )

    requirements = [
        RequirementStub(
            id=f"REQ-PERF-{i:04d}",
            title=f"Vehicle requirement {i:04d}",
            asil=ASIL.ASIL_B if i % 5 == 0 else ASIL.QM,
        )
        for i in range(1, max(10, min(spec.function_count, 200)) + 1)
    ]

    power_domains = [
        PowerDomain(
            id="pwr:main_12v",
            name="Main12V",
            supply_voltage_v=12.0,
            channels=[
                FuseChannel(
                    id=f"pwr:main_12v.ch_{i:02d}",
                    name=f"MainCh{i:02d}",
                    rated_current_a=40.0,
                    wake_capable=True,
                )
                for i in range(1, max(4, (spec.ecu_count + 9) // 10) + 1)
            ],
        )
    ]
    fuse_ids = [ch.id for ch in power_domains[0].channels]

    ecus: list[ECU] = []
    ecu_ids: list[str] = []
    for i in range(spec.ecu_count):
        eid = f"ecu:node_{i:03d}"
        ecu_ids.append(eid)
        ecus.append(
            ECU(
                id=eid,
                name=f"ECU_{i:03d}",
                ecu_type="CENTRAL_COMPUTE" if i == 0 else ("ZONAL" if i < 6 else "DOMAIN"),
                asil_capability=ASIL.ASIL_D if i < 10 else ASIL.ASIL_B,
                os_platform="AUTOSAR_CP",
                power_in=PowerInput(
                    source_ref=fuse_ids[i % len(fuse_ids)],
                    nominal_voltage_v=12.0,
                    max_current_a=2.0,
                ),
            )
        )

    networks: list[NetworkBus] = []
    bus_nodes: dict[str, list[str]] = {}
    for b in range(spec.bus_count):
        bid = f"bus:canfd_{b:02d}"
        members = [ecu_ids[0]] + [
            ecu_ids[i] for i in range(1, spec.ecu_count) if (i - 1) % spec.bus_count == b
        ]
        if len(members) < 2 and spec.ecu_count >= 2:
            members.append(ecu_ids[1])
        bus_nodes[bid] = members
        networks.append(
            NetworkBus(
                id=bid,
                name=f"CANFD_{b:02d}",
                bus_type="CAN_FD",
                bitrate_kbps=500,
                data_bitrate_kbps=2000,
                modeling_stage="physical",
                nodes=members,
            )
        )

    # Functions and logical components
    functions: list[Function] = []
    logical_components: list[LogicalComponent] = []
    software_allocations: list[SoftwareAllocation] = []

    comp_count = max(spec.ecu_count, min(spec.function_count, 500))
    signals: list[Signal] = []
    frames: list[Frame] = []
    comm_bindings: list[CommunicationBinding] = []

    # Generate exact signal_count signals packed into 64-byte CAN FD frames (16 x 16-bit)
    sigs_per_frame = 16
    for s in range(spec.signal_count):
        sid = f"sig:perf.s_{s:05d}"
        signals.append(
            Signal(
                id=sid,
                name=f"PerfSig_{s:05d}",
                datatype="uint16",
                bit_length=16,
                unit="raw",
                asil=ASIL.QM,
                e2e_profile=E2EProfile.NONE,
            )
        )

    frame_count = (spec.signal_count + sigs_per_frame - 1) // sigs_per_frame
    for f_idx in range(frame_count):
        b_idx = f_idx % spec.bus_count
        bid = networks[b_idx].id
        members = bus_nodes[bid]
        tx_ecu = members[f_idx % len(members)]
        rx_ecu = members[(f_idx + 1) % len(members)]
        start_sig = f_idx * sigs_per_frame
        end_sig = min(spec.signal_count, start_sig + sigs_per_frame)
        mappings = [
            FrameSignalMapping(
                signal_ref=signals[s].id,
                start_bit=(s - start_sig) * 16,
            )
            for s in range(start_sig, end_sig)
        ]
        fid = f"frm:b{b_idx:02d}.f_{f_idx:04d}"
        frames.append(
            Frame(
                id=fid,
                name=f"PerfFrame_{f_idx:04d}",
                bus_type="CAN_FD",
                can_id=0x100 + (f_idx % 0x6FF),
                dlc=64,
                send_type="cyclic",
                cycle_time_ms=100.0,
                signals=mappings,
            )
        )
        comm_bindings.append(
            CommunicationBinding(
                id=f"bind:f_{f_idx:04d}",
                frame_binding=FrameBinding(
                    frame_ref=fid,
                    bus_ref=bid,
                    tx_ecu_ref=tx_ecu,
                    rx_ecu_refs=[rx_ecu],
                ),
            )
        )

    # Create logical components with producer/consumer ports so chains resolve cleanly
    for c in range(comp_count):
        cid = f"comp:c_{c:04d}"
        out_sig = signals[c % len(signals)].id
        in_sig = signals[(c - 1) % len(signals)].id
        logical_components.append(
            LogicalComponent(
                id=cid,
                name=f"Component_{c:04d}",
                asil=ASIL.ASIL_B if c % 10 == 0 else ASIL.QM,
                inputs=[Port(name="in_sig", interface_ref=in_sig)],
                outputs=[Port(name="out_sig", interface_ref=out_sig)],
                req_refs=[requirements[c % len(requirements)].id],
            )
        )
        target_ecu = ecu_ids[c % len(ecu_ids)]
        software_allocations.append(
            SoftwareAllocation(
                id=f"alloc:c_{c:04d}",
                component_ref=cid,
                ecu_ref=target_ecu,
                partition="safety_part" if c % 10 == 0 else "qm_part",
                partition_asil=ASIL.ASIL_B if c % 10 == 0 else ASIL.QM,
                core=f"core_{c % 4}",
            )
        )

    for fn in range(spec.function_count):
        functions.append(
            Function(
                id=f"fn:f_{fn:04d}",
                name=f"Function_{fn:04d}",
                asil=ASIL.ASIL_B if fn % 10 == 0 else ASIL.QM,
                req_refs=[requirements[fn % len(requirements)].id],
                component_refs=[logical_components[fn % len(logical_components)].id],
            )
        )

    functional_chains: list[FunctionalChain] = []
    for ch in range(min(spec.chain_count, comp_count - 1)):
        src_c = logical_components[ch]
        dst_c = logical_components[(ch + 1) % comp_count]
        sig_id = src_c.outputs[0].interface_ref
        functional_chains.append(
            FunctionalChain(
                id=f"fc:chain_{ch:03d}",
                name=f"PerfChain_{ch:03d}",
                asil=ASIL.ASIL_B if ch % 2 == 0 else ASIL.QM,
                e2e_latency_budget_ms=250.0,
                steps=[
                    FunctionalChainStep.model_validate(
                        {
                            "from": f"{src_c.id}.out.out_sig",
                            "to": f"{dst_c.id}.in.in_sig",
                            "interface": sig_id,
                        }
                    )
                ],
            )
        )

    variants = [
        VehicleVariant(id="default", name="Default", features={}),
    ]

    return LoadedProject(
        root=Path("."),
        config=config,
        requirements=requirements,
        functions=functions,
        logical_components=logical_components,
        functional_chains=functional_chains,
        signals=signals,
        frames=frames,
        ecus=ecus,
        networks=networks,
        power_domains=power_domains,
        software_allocations=software_allocations,
        communication_bindings=comm_bindings,
        variants=variants,
        errors=[],
    )


def _dump_yaml_native(path: Path, model: BaseModel) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    yaml: Any = YAML(typ="safe")
    yaml.default_flow_style = False
    yaml.sort_base_mapping_type_on_output = False
    data = model.model_dump(mode="json", by_alias=True, exclude_none=True)
    if isinstance(data, dict):
        for legacy_top in ("harnesses", "pinout_mappings"):
            if data.get(legacy_top) == []:
                data.pop(legacy_top, None)
        for ecu in data.get("ecus", []):
            if isinstance(ecu, dict) and ecu.get("connectors") == []:
                ecu.pop("connectors", None)
    with path.open("w", encoding="utf-8") as fh:
        yaml.dump(data, fh)


def generate_tier_project(tier: str, out_dir: Path) -> Path:
    """Write a deterministic PERF01 tier project (small/medium/large/enterprise) to disk."""
    project = build_tier_loaded_project(tier)
    out_dir.mkdir(parents=True, exist_ok=True)
    _dump_yaml_native(out_dir / "arction.yaml", project.config)
    _dump_yaml_native(
        out_dir / "requirements" / "reqs.yaml",
        RequirementsFile(requirements=project.requirements),
    )
    _dump_yaml_native(
        out_dir / "functional" / "functions.yaml",
        FunctionalFile(
            functions=project.functions,
            logical_components=project.logical_components,
            functional_chains=project.functional_chains,
        ),
    )
    # Chunk signals/frames across files for realistic multi-file layout
    chunk = 2000
    for idx in range(0, len(project.signals), chunk):
        _dump_yaml_native(
            out_dir / "interfaces" / f"signals_{idx // chunk:02d}.yaml",
            InterfacesFile(signals=project.signals[idx : idx + chunk]),
        )
    for idx in range(0, len(project.frames), chunk):
        _dump_yaml_native(
            out_dir / "interfaces" / f"frames_{idx // chunk:02d}.yaml",
            InterfacesFile(frames=project.frames[idx : idx + chunk]),
        )
    _dump_yaml_native(
        out_dir / "topology" / "topology.yaml",
        TopologyFile(
            ecus=project.ecus,
            networks=project.networks,
            power_domains=project.power_domains,
        ),
    )
    _dump_yaml_native(
        out_dir / "deployment" / "deployment.yaml",
        DeploymentFile(
            software_allocations=project.software_allocations,
            communication_bindings=project.communication_bindings,
        ),
    )
    _dump_yaml_native(
        out_dir / "variants" / "variants.yaml",
        VariantsFile(variants=project.variants),
    )
    return out_dir
