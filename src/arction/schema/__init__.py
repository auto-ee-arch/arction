"""Pydantic v2 schema models for all Arction YAML layers."""

from arction.schema.common import ASIL, BaseEntity, E2EProfile, SourceLocation, StrictModel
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
    FunctionalChain,
    FunctionalChainStep,
    FunctionalFile,
    LogicalComponent,
    Port,
)
from arction.schema.interfaces import (
    DiagnosticDid,
    DiagnosticDtc,
    E2EProtection,
    Frame,
    FrameSignalMapping,
    InterfacesFile,
    ServiceInterface,
    Signal,
)
from arction.schema.project import ArctionConfig, DRCSettings
from arction.schema.requirements import RequirementsFile, RequirementStub
from arction.schema.topology import (
    ECU,
    Connector,
    FuseChannel,
    NetworkBus,
    Pin,
    PowerDomain,
    PowerInput,
    TopologyFile,
)
from arction.schema.variants import FeatureFlag, VariantsFile, VehicleVariant

__all__ = [
    "ASIL",
    "ECU",
    "ArctionConfig",
    "BaseEntity",
    "CommunicationBinding",
    "Connector",
    "DRCSettings",
    "DeploymentFile",
    "DiagnosticDid",
    "DiagnosticDtc",
    "E2EProfile",
    "E2EProtection",
    "FeatureFlag",
    "Frame",
    "FrameBinding",
    "FrameSignalMapping",
    "FunctionalChain",
    "FunctionalChainStep",
    "FunctionalFile",
    "FuseChannel",
    "InterfacesFile",
    "LogicalComponent",
    "NetworkBus",
    "Pin",
    "PinoutMapping",
    "Port",
    "PowerDomain",
    "PowerInput",
    "RequirementStub",
    "RequirementsFile",
    "ServiceBinding",
    "ServiceInterface",
    "Signal",
    "SignalRouting",
    "SoftwareAllocation",
    "SourceLocation",
    "StrictModel",
    "TopologyFile",
    "VariantsFile",
    "VehicleVariant",
]
