"""Static power budget and variant-sliced I/O allocation analysis."""

from __future__ import annotations

from collections import Counter, defaultdict
from collections.abc import Collection, Mapping, Sequence
from dataclasses import dataclass
from math import isclose

from arction.schema.architecture_resources import (
    ChannelType,
    HardwareChannel,
    IOAllocation,
    PowerConsumption,
    PowerFeed,
)
from arction.schema.common import parse_port_ref

Resource = tuple[str, str]


@dataclass(frozen=True)
class Finding:
    code: str
    object_id: str
    message: str


@dataclass(frozen=True)
class PowerScenario:
    failed: Resource | None
    usage_w: dict[Resource, float]
    capacities_w: dict[Resource, float]
    unsupplied: tuple[str, ...]
    unknown: tuple[str, ...]
    overloaded: tuple[str, ...] = ()


@dataclass(frozen=True)
class PowerReport:
    mode: str
    normal: PowerScenario
    failures: tuple[PowerScenario, ...]
    findings: tuple[Finding, ...]


def _feed_resources(feed: PowerFeed) -> tuple[Resource, ...]:
    return (
        ("source", feed.source_ref),
        ("domain", feed.domain_ref),
        ("channel", feed.channel_ref),
        *(("domain", domain) for domain in sorted(feed.upstream_domains)),
    )


def analyze_power(
    consumers: Mapping[str, PowerConsumption],
    feeds: Sequence[PowerFeed],
    mode: str = "typical",
    redundant: frozenset[str] = frozenset(),
) -> PowerReport:
    """Allocate each known ECU demand once; evaluate declared single-fault redundancy."""
    findings: list[Finding] = []
    feed_by_ecu: dict[str, list[PowerFeed]] = defaultdict(list)
    capacities: dict[Resource, float] = {}
    declared = set(consumers) | {feed.ecu_ref for feed in feeds} | redundant
    unknown = tuple(
        sorted(ecu for ecu in declared if ecu not in consumers or consumers[ecu].demand(mode)
               is None)
    )
    demands = {
        ecu: demand for ecu, load in consumers.items()
        if (demand := load.demand(mode)) is not None
    }
    for ecu in unknown:
        findings.append(Finding("POWER-UNKNOWN", ecu, f"No power demand for mode {mode}"))
    for feed in sorted(
        feeds, key=lambda x: (x.priority, x.source_ref, x.domain_ref, x.channel_ref)
    ):
        for resource, capacity in zip(
            _feed_resources(feed),
            (
                feed.source_capacity_w, feed.domain_capacity_w, feed.channel_capacity_w,
                *(feed.upstream_domains[id_] for id_ in sorted(feed.upstream_domains)),
            ),
            strict=True,
        ):
            if capacity is None:
                continue
            if resource in capacities and not isclose(capacities[resource], capacity):
                findings.append(Finding("POWER-CAPACITY-CONFLICT", resource[1],
                                        "Conflicting capacities for the same resource"))
            capacities[resource] = min(capacities.get(resource, capacity), capacity)
        if not isclose(feed.voltage_v, feed.nominal_voltage_v, abs_tol=0.01):
            findings.append(Finding("POWER-VOLTAGE", feed.ecu_ref,
                                    f"Voltage incompatible with {feed.channel_ref}"))
        else:
            feed_by_ecu[feed.ecu_ref].append(feed)

    def evaluate(failed: Resource | None) -> PowerScenario:
        usage: dict[Resource, float] = defaultdict(float)
        unsupplied: list[str] = []
        overloaded: list[str] = []
        # Backup feeds (priority > 0) are only assigned to ECUs with explicit redundancy enabled
        # (ADR 0021).
        eligible = {
            ecu: [
                feed
                for feed in feed_by_ecu[ecu]
                if failed not in _feed_resources(feed)
                and (feed.priority == 0 or ecu in redundant)
            ]
            for ecu in demands
        }
        options = {
            ecu: [feed for feed in eligible[ecu] if demand <= feed.input_capacity_w]
            for ecu, demand in demands.items()
        }
        order = sorted(
            demands,
            key=lambda e: (
                failed is not None and e not in redundant,
                len(options[e]),
                -demands[e],
                e,
            ),
        )
        for ecu in order:
            demand = demands[ecu]
            if not eligible[ecu]:
                unsupplied.append(ecu)
                continue
            available = [
                _feed_resources(feed)
                for feed in options[ecu]
                if all(
                    resource not in capacities
                    or usage[resource] + demand <= capacities[resource] + 1e-9
                    for resource in _feed_resources(feed)
                )
            ]
            if available:
                for resource in available[0]:
                    usage[resource] += demand
            else:
                # Compatible supply exists, but input or upstream capacity is exceeded.
                overloaded.append(ecu)
                for resource in _feed_resources(eligible[ecu][0]):
                    usage[resource] += demand
        return PowerScenario(
            failed,
            dict(usage),
            capacities,
            tuple(sorted(unsupplied)),
            unknown,
            tuple(sorted(overloaded)),
        )

    normal = evaluate(None)
    for ecu in normal.unsupplied:
        findings.append(Finding("POWER-UNSUPPLIED", ecu, "No compatible supply path available"))
    for ecu in normal.overloaded:
        findings.append(
            Finding("POWER-OVERLOAD", ecu, "Supply input, channel, domain, or source overloaded")
        )
    relevant = {
        resource
        for ecu in redundant
        for feed in feed_by_ecu[ecu]
        for resource in _feed_resources(feed)
    }
    failures = tuple(evaluate(resource) for resource in sorted(relevant))
    for scenario in failures:
        impaired = set(scenario.unsupplied) | set(scenario.overloaded)
        for ecu in sorted(redundant.intersection(impaired)):
            findings.append(
                Finding(
                    "POWER-REDUNDANCY",
                    ecu,
                    f"Supply unavailable after failure: {scenario.failed}",
                )
            )
    return PowerReport(mode, normal, failures, tuple(findings))


@dataclass(frozen=True)
class IOAssessment:
    """Keep the usable subset alongside all declarations for partial designs."""

    channels: Mapping[str, Sequence[HardwareChannel]]
    allocations: Sequence[IOAllocation]
    valid_allocations: tuple[IOAllocation, ...]
    findings: tuple[Finding, ...]


def assess_io(
    channels: Mapping[str, Sequence[HardwareChannel]],
    allocations: Sequence[IOAllocation],
    deployed_ecus: Mapping[str, Collection[str]] | None = None,
) -> IOAssessment:
    """Check allocations after variant slicing, with strict direction, type, and deployment ECU."""
    lookup = {(ecu, ch.name): ch for ecu, items in channels.items() for ch in items}
    counts = Counter((alloc.ecu_ref, alloc.channel) for alloc in allocations)
    ports = Counter(alloc.port_ref for alloc in allocations)
    findings: list[Finding] = []
    ambiguous_channels: set[Resource] = set()
    valid: list[IOAllocation] = []
    for ecu, items in sorted(channels.items()):
        for name, count in Counter(item.name for item in items).items():
            if count > 1:
                ambiguous_channels.add((ecu, name))
                findings.append(Finding("IO-DUPLICATE-CHANNEL", ecu, f"Duplicate channel {name}"))
    for alloc in allocations:
        before = len(findings)
        key = (alloc.ecu_ref, alloc.channel)
        channel = lookup.get(key)
        comp_id, direction, _ = parse_port_ref(alloc.port_ref)
        if ports[alloc.port_ref] > 1:
            findings.append(Finding("IO-DUPLICATE-PORT", alloc.id, "Port allocated multiple times"))
        if direction != alloc.channel_type.direction:
            findings.append(Finding("IO-DIRECTION", alloc.id, "Logical port direction mismatch"))
        if deployed_ecus is not None and alloc.ecu_ref not in deployed_ecus.get(comp_id, ()):
            findings.append(
                Finding(
                    "IO-DEPLOYMENT",
                    alloc.id,
                    f"Component '{comp_id}' is not deployed to ECU '{alloc.ecu_ref}'",
                )
            )
        if channel is None:
            findings.append(Finding("IO-MISSING-CHANNEL", alloc.id, "ECU channel not found"))
            continue
        if counts[key] > channel.capacity:
            findings.append(Finding("IO-CAPACITY", alloc.id, "Channel capacity exceeded"))
        if alloc.channel_type != channel.channel_type:
            findings.append(Finding("IO-TYPE", alloc.id, "Hardware channel type mismatch"))
        if len(findings) == before and key not in ambiguous_channels:
            valid.append(alloc)
    return IOAssessment(channels, allocations, tuple(valid), tuple(findings))


def analyze_io(
    channels: Mapping[str, Sequence[HardwareChannel]],
    allocations: Sequence[IOAllocation],
    deployed_ecus: Mapping[str, Collection[str]] | None = None,
) -> tuple[Finding, ...]:
    """Return diagnostics for allocation previews and standalone callers."""
    return assess_io(channels, allocations, deployed_ecus).findings


def recommend_channels(
    channels: Mapping[str, Sequence[HardwareChannel]],
    allocations: Sequence[IOAllocation],
    ecu_ref: str,
    port_ref: str,
    channel_type: ChannelType,
) -> tuple[str, ...]:
    """Return compatible available channels without modifying the model."""
    if parse_port_ref(port_ref)[1] != channel_type.direction:
        return ()
    if any(alloc.port_ref == port_ref for alloc in allocations):
        return ()
    occupied = Counter(alloc.channel for alloc in allocations if alloc.ecu_ref == ecu_ref)
    items = channels.get(ecu_ref, ())
    names = Counter(ch.name for ch in items)
    return tuple(sorted(ch.name for ch in items if ch.channel_type == channel_type
                        and occupied[ch.name] < ch.capacity and names[ch.name] == 1))


def preview_io(
    channels: Mapping[str, Sequence[HardwareChannel]],
    existing: Sequence[IOAllocation],
    proposed: Sequence[IOAllocation],
) -> tuple[Finding, ...]:
    """Validate a proposed batch as one transaction, without applying it."""
    replacement_ids = {row.id for row in proposed}
    id_counts = Counter(row.id for row in proposed)
    duplicate_ids = tuple(
        Finding("IO-DUPLICATE-ALLOCATION", id_, "Batch repeats allocation ID")
        for id_, count in sorted(id_counts.items()) if count > 1
    )
    retained = [row for row in existing if row.id not in replacement_ids]
    return (*duplicate_ids, *analyze_io(channels, [*retained, *proposed]))
