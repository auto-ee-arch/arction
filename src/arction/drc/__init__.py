"""Automotive Design Rule Check (DRC) engine and full Phase 1 rule suite."""

from __future__ import annotations

from arction.drc import safety_evidence, safety_quant, v08_rules, v09_rules
from arction.drc import variants as variant_rules
from arction.drc.base import BaseRule, DRCEngine, Finding, Severity, load_plugin_rules
from arction.drc.behavior import (
    SequenceConsistencyRule,
    StateMachineWellFormednessRule,
    TimingConstraintRule,
)
from arction.drc.hardware import (
    ArchitectureResourcesRule,
    FuseAndPowerBudgetRule,
    HarnessConsistencyRule,
    PinCapabilityMatchRule,
    WakeupPathConsistencyRule,
)
from arction.drc.network import (
    BitOverlapAndBoundsRule,
    BusLoadResult,
    BusLoadRule,
    EcuBusInterfaceRule,
    EthernetSomeIpIsolationRule,
    GatewayRoutingIntegrityRule,
    LinScheduleConsistencyRule,
    OrphanOrUnroutedSignalRule,
    PhysicalNetworkRule,
    compute_bus_loads,
    interface_compatible_with_bus,
    occupied_bits,
)
from arction.drc.safety import (
    AsilCapabilityRule,
    FreedomFromInterferenceRule,
    LatencyBudgetRule,
    RedundancyIndependenceRule,
    SafetySignalProtectionRule,
    compute_chain_latency,
)
from arction.schema.project import ArctionConfig


def create_default_engine(
    config: ArctionConfig | None = None, *, plugins: bool = True
) -> DRCEngine:
    """Create a DRCEngine preloaded with all built-in automotive DRC rules + plugins."""
    rules: list[BaseRule] = [
        BitOverlapAndBoundsRule(),
        BusLoadRule(),
        OrphanOrUnroutedSignalRule(),
        EthernetSomeIpIsolationRule(),
        PhysicalNetworkRule(),
        EcuBusInterfaceRule(),
        LinScheduleConsistencyRule(),
        GatewayRoutingIntegrityRule(),
        PinCapabilityMatchRule(),
        WakeupPathConsistencyRule(),
        FuseAndPowerBudgetRule(),
        HarnessConsistencyRule(),
        ArchitectureResourcesRule(),
        AsilCapabilityRule(),
        SafetySignalProtectionRule(),
        FreedomFromInterferenceRule(),
        LatencyBudgetRule(),
        RedundancyIndependenceRule(),
        StateMachineWellFormednessRule(),
        SequenceConsistencyRule(),
        TimingConstraintRule(),
        *safety_evidence.builtin_rules(),
        *safety_quant.builtin_rules(),
        *variant_rules.builtin_rules(),
        *v08_rules.builtin_rules(),
        *v09_rules.builtin_rules(),
    ]
    plugin_specs = config.drc.plugins if config is not None else []
    if plugins:
        rules.extend(load_plugin_rules(plugin_specs))
    return DRCEngine(rules=rules)


__all__ = [
    "ArchitectureResourcesRule",
    "AsilCapabilityRule",
    "BaseRule",
    "BitOverlapAndBoundsRule",
    "BusLoadResult",
    "BusLoadRule",
    "DRCEngine",
    "EcuBusInterfaceRule",
    "EthernetSomeIpIsolationRule",
    "Finding",
    "FreedomFromInterferenceRule",
    "FuseAndPowerBudgetRule",
    "GatewayRoutingIntegrityRule",
    "HarnessConsistencyRule",
    "LatencyBudgetRule",
    "LinScheduleConsistencyRule",
    "OrphanOrUnroutedSignalRule",
    "PhysicalNetworkRule",
    "PinCapabilityMatchRule",
    "RedundancyIndependenceRule",
    "SafetySignalProtectionRule",
    "SequenceConsistencyRule",
    "Severity",
    "StateMachineWellFormednessRule",
    "TimingConstraintRule",
    "WakeupPathConsistencyRule",
    "compute_bus_loads",
    "compute_chain_latency",
    "create_default_engine",
    "interface_compatible_with_bus",
    "load_plugin_rules",
    "occupied_bits",
]
