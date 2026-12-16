"""Automotive Design Rule Check (DRC) engine and full Phase 1 rule suite."""

from __future__ import annotations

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
    EthernetSomeIpIsolationRule,
    OrphanOrUnroutedSignalRule,
    PhysicalNetworkRule,
    compute_bus_loads,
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
    "EthernetSomeIpIsolationRule",
    "Finding",
    "FreedomFromInterferenceRule",
    "FuseAndPowerBudgetRule",
    "HarnessConsistencyRule",
    "LatencyBudgetRule",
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
    "load_plugin_rules",
    "occupied_bits",
]
