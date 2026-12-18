"""Static power budget and variant-sliced I/O allocation analysis."""

from __future__ import annotations

from collections import Counter, defaultdict
from collections.abc import Collection, Mapping, Sequence
from dataclasses import dataclass, field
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
class PowerContributor:
    ecu_ref: str
    demand_w: float
    control_w: float | None = None
    actuation_w: float | None = None


@dataclass(frozen=True)
class PowerScenario:
    failed: Resource | None
    usage_w: dict[Resource, float]
    capacities_w: dict[Resource, float]
    unsupplied: tuple[str, ...]
    unknown: tuple[str, ...]
    overloaded: tuple[str, ...] = ()
    contributors: dict[Resource, tuple[PowerContributor, ...]] = field(default_factory=dict)
    control_w: dict[Resource, float] = field(default_factory=dict)
    actuation_w: dict[Resource, float] = field(default_factory=dict)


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
        ctrl_usage: dict[Resource, float] = defaultdict(float)
        act_usage: dict[Resource, float] = defaultdict(float)
        contrib_map: dict[Resource, list[PowerContributor]] = defaultdict(list)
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
            ctrl_w, act_w = consumers[ecu].breakdown(mode)
            contrib = PowerContributor(
                ecu_ref=ecu,
                demand_w=round(demand, 4),
                control_w=round(ctrl_w, 4) if ctrl_w is not None else None,
                actuation_w=round(act_w, 4) if act_w is not None else None,
            )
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
            chosen_resources = available[0] if available else _feed_resources(eligible[ecu][0])
            if not available:
                # Compatible supply exists, but input or upstream capacity is exceeded.
                overloaded.append(ecu)
            for resource in chosen_resources:
                usage[resource] += demand
                if ctrl_w is not None:
                    ctrl_usage[resource] += ctrl_w
                if act_w is not None:
                    act_usage[resource] += act_w
                contrib_map[resource].append(contrib)
        sorted_contribs = {
            res: tuple(sorted(items, key=lambda c: (-c.demand_w, c.ecu_ref)))
            for res, items in contrib_map.items()
        }
        return PowerScenario(
            failed,
            dict(usage),
            capacities,
            tuple(sorted(unsupplied)),
            unknown,
            tuple(sorted(overloaded)),
            contributors=sorted_contribs,
            control_w=dict(ctrl_usage),
            actuation_w=dict(act_usage),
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
    if demands:
        relevant |= {("source", feed.source_ref) for feed in feeds}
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
    mux_usage: dict[tuple[str, str], dict[str, list[str]]] = defaultdict(lambda: defaultdict(list))
    for alloc in allocations:
        channel = lookup.get((alloc.ecu_ref, alloc.channel))
        if channel is not None and channel.multiplex_group is not None:
            mux_usage[(alloc.ecu_ref, channel.multiplex_group)][channel.name].append(alloc.id)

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
        if channel.multiplex_group is not None:
            used_chs = mux_usage[(alloc.ecu_ref, channel.multiplex_group)]
            if len(used_chs) > 1:
                others = sorted(c for c in used_chs if c != channel.name)
                findings.append(
                    Finding(
                        "IO-MULTIPLEX-CONFLICT",
                        alloc.id,
                        f"Channel '{channel.name}' conflicts on multiplex_group "
                        f"'{channel.multiplex_group}' with channel(s) {', '.join(others)}",
                    )
                )
        if (
            alloc.expected_voltage_min_v is not None
            and channel.voltage_min_v is not None
            and alloc.expected_voltage_min_v < channel.voltage_min_v - 1e-9
        ) or (
            alloc.expected_voltage_max_v is not None
            and channel.voltage_max_v is not None
            and alloc.expected_voltage_max_v > channel.voltage_max_v + 1e-9
        ):
            findings.append(
                Finding(
                    "IO-VOLTAGE-RANGE",
                    alloc.id,
                    f"Expected voltage range "
                    f"[{alloc.expected_voltage_min_v}, {alloc.expected_voltage_max_v}] V exceeds "
                    f"channel '{channel.name}' rating "
                    f"[{channel.voltage_min_v}, {channel.voltage_max_v}] V",
                )
            )
        if alloc.expected_pwm_freq_hz is not None and (
            (
                channel.pwm_freq_min_hz is not None
                and alloc.expected_pwm_freq_hz < channel.pwm_freq_min_hz - 1e-9
            )
            or (
                channel.pwm_freq_max_hz is not None
                and alloc.expected_pwm_freq_hz > channel.pwm_freq_max_hz + 1e-9
            )
        ):
            findings.append(
                Finding(
                    "IO-PWM-FREQ",
                    alloc.id,
                    f"Expected PWM frequency {alloc.expected_pwm_freq_hz:g} Hz is outside "
                    f"channel '{channel.name}' bounds "
                    f"[{channel.pwm_freq_min_hz}, {channel.pwm_freq_max_hz}] Hz",
                )
            )
        if (
            alloc.required_drive_current_ma is not None
            and channel.max_drive_current_ma is not None
            and alloc.required_drive_current_ma > channel.max_drive_current_ma + 1e-9
        ):
            findings.append(
                Finding(
                    "IO-DRIVE-CURRENT",
                    alloc.id,
                    f"Required drive current {alloc.required_drive_current_ma:g} mA exceeds "
                    f"channel '{channel.name}' max_drive_current_ma "
                    f"({channel.max_drive_current_ma:g} mA)",
                )
            )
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
