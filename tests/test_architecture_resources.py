"""Regression cases for architecture-level power and hardware I/O."""

from arction.analysis.architecture_resources import (
    analyze_io,
    analyze_power,
    preview_io,
    recommend_channels,
)
from arction.schema.architecture_resources import (
    ChannelType,
    HardwareChannel,
    IOAllocation,
    PowerConsumption,
    PowerFeed,
)


def feed(suffix: str, capacity: float = 50, voltage: float = 12) -> PowerFeed:
    return PowerFeed(
        ecu_ref="ecu:hpc",
        source_ref=f"pwr:source_{suffix}",
        domain_ref=f"pwr:domain_{suffix}",
        channel_ref=f"pwr:channel_{suffix}",
        voltage_v=voltage,
        nominal_voltage_v=12,
        channel_capacity_w=capacity,
        input_capacity_w=100,
    )


def test_power_primary_backup_counts_steady_state_once() -> None:
    report = analyze_power(
        {"ecu:hpc": PowerConsumption(peak_w=40)},
        [feed("a"), feed("b")],
        "peak",
        frozenset({"ecu:hpc"}),
    )
    assert report.findings == ()
    assert len(report.failures) == 6
    assert sum(value for key, value in report.normal.usage_w.items() if key[0] == "source") == 40
    assert all(not scenario.unsupplied for scenario in report.failures)


def test_power_unknown_voltage_mismatch_and_backup_capacity_are_not_passes() -> None:
    reports = [
        analyze_power({"ecu:hpc": PowerConsumption()}, [feed("a")]),
        analyze_power({"ecu:hpc": PowerConsumption(typical_w=40)}, [feed("a", voltage=24)]),
        analyze_power(
            {"ecu:hpc": PowerConsumption(typical_w=40)},
            [feed("a"), feed("b", capacity=20)],
            redundant=frozenset({"ecu:hpc"}),
        ),
    ]
    assert [r.findings[0].code for r in reports] == [
        "POWER-UNKNOWN",
        "POWER-VOLTAGE",
        "POWER-REDUNDANCY",
    ]


def test_io_bulk_preview_finds_conflict_without_altering_existing_allocations() -> None:
    channels = {
        "ecu:hpc": [HardwareChannel(name="io_1", channel_type=ChannelType.AI)],
    }
    proposals = [
        IOAllocation(
            id=f"alloc:test_{n}",
            name=f"Test {n}",
            port_ref=f"comp:temp.in.sample_{n}",
            ecu_ref="ecu:hpc",
            channel="io_1",
            channel_type=ChannelType.AI,
        )
        for n in range(2)
    ]
    assert recommend_channels(channels, [], "ecu:hpc", "comp:temp.in.sample", ChannelType.AI) == (
        "io_1",
    )
    assert [issue.code for issue in preview_io(channels, [], proposals)] == [
        "IO-CAPACITY",
        "IO-CAPACITY",
    ]
    assert analyze_io(channels, proposals[:1]) == ()
    assert recommend_channels(channels, proposals[:1], "ecu:hpc",
                              "comp:temp.in.sample_1", ChannelType.AI) == ()


def test_graph_report_budgets_declared_feed_and_lists_unallocated_io() -> None:
    from arction.core.graph import ArchitectureGraph
    from arction.core.resource_reports import build_resource_report
    from arction.schema.functional import LogicalComponent, Port
    from arction.schema.project import ArctionConfig
    from arction.schema.topology import ECU, FuseChannel, PowerDomain, PowerInput

    graph = ArchitectureGraph(config=ArctionConfig(project_name="Resource test"))
    fuse = FuseChannel(id="pwr:fuse", name="Front feed", rated_current_a=10, derating_factor=0.5)
    domain = PowerDomain(id="pwr:front", name="Front domain", channels=[fuse], capacity_w=100)
    graph.power_domains[domain.id] = domain
    graph.fuse_channels[fuse.id] = fuse
    graph.fuse_to_domain[fuse.id] = domain.id
    graph.ecus["ecu:hpc"] = ECU(
        id="ecu:hpc",
        name="HPC",
        ecu_type="CENTRAL_COMPUTE",
        asil_capability="QM",
        os_platform="LINUX",
        power_in=PowerInput(source_ref=fuse.id, max_current_a=10),
        power_consumption=PowerConsumption(typical_w=40, peak_w=55, sleep_w=1),
        hardware_channels=[HardwareChannel(name="io_1", channel_type=ChannelType.AI)],
    )
    graph.components["comp:temp"] = LogicalComponent(
        id="comp:temp", name="Temperature sampler",
        inputs=[Port(name="sample", interface_ref="sig:temperature", hardware_io=ChannelType.AI)],
    )
    result = build_resource_report(graph)
    assert result["power"]["status"] == "passed"
    normal = result["power"]["modes"]["peak"]["normal"]
    assert {
        "kind": "channel",
        "id": fuse.id,
        "usage_w": 55,
        "capacity_w": 60,
        "utilization": round(55 / 60, 4),
    } in normal["resources"]
    assert result["hardware_io"]["status"] == "not_assessed"
    assert result["hardware_io"]["unallocated_ports"] == ["comp:temp.in.sample"]


def test_required_resource_categories_cannot_pass_on_empty_models() -> None:
    from arction.core.graph import ArchitectureGraph
    from arction.core.resource_reports import build_resource_report
    from arction.schema.project import ArchitectureScope, ArctionConfig
    from arction.schema.topology import ECU

    graph = ArchitectureGraph(config=ArctionConfig(
        project_name="Required resources",
        architecture_scope=ArchitectureScope(power_architecture="required", hardware_io="required"),
    ))
    graph.ecus["ecu:hpc"] = ECU(
        id="ecu:hpc",
        name="HPC",
        ecu_type="CENTRAL_COMPUTE",
        asil_capability="QM",
        os_platform="LINUX",
        hardware_channels=[HardwareChannel(name="io_1", channel_type=ChannelType.AI)],
    )
    result = build_resource_report(graph)
    assert result["power"]["status"] == "not_assessed"
    assert result["hardware_io"]["status"] == "not_assessed"
