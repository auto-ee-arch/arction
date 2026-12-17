"""DRC-NET-003 distinguishes a local hardware sample from software traffic."""

from pathlib import Path

import pytest
from typer.testing import CliRunner

from arction.cli import app
from arction.core.graph import ArchitectureGraph
from arction.drc.network import OrphanOrUnroutedSignalRule
from arction.editor.persistence import read_sources
from arction.editor.validation import validate
from arction.exporters.graph_json import build_graph_json_payload
from arction.schema.architecture_resources import ChannelType
from arction.schema.functional import Port

EXAMPLE = Path(__file__).parents[1] / "examples" / "zonal_ev_1_2"
SIGNAL = "sig:thermal_adc"
SAMPLER = "comp:thermal_sampler"
ZONE = "ecu:zone_front"
RULE = "DRC-NET-003"


def test_reference_input_in_cli_studio_and_export() -> None:
    result = CliRunner().invoke(app, ["drc", str(EXAMPLE), "--all-variants", "--fail-on-warning"])
    assert result.exit_code == 0, result.output
    report = validate(EXAMPLE, read_sources(EXAMPLE))
    assert report.issues == []
    assert report.resources["base_ev"]["hardware_io"]["status"] == "passed"
    payload = build_graph_json_payload(report.graphs["base_ev"], variant="base_ev", plugins=False)
    assert payload["drc_summary"]["warning_count"] == 0
    assert payload["drc_summary"]["findings"] == []


def test_missing_channel_links_warning_to_source_and_allocation() -> None:
    sources = read_sources(EXAMPLE)
    topology = "topology/architecture.yaml"
    sources[topology] = sources[topology].replace("name: ai_temp_1", "name: other")
    report = validate(EXAMPLE, sources)
    warning, = [item for item in report.issues if item["code"] == RULE]
    assert warning["variant"] == "base_ev"
    assert warning["id"] == SIGNAL
    assert warning["file"] == "interfaces/interfaces.yaml"
    assert warning["line"] == 2
    assert warning["allocations"] == ["alloc:io_thermal_adc"]
    assert any("ECU channel not found" in issue["message"] for issue in report.issues)


@pytest.mark.parametrize("kind", ["AI", "DI", "frequency", "capture"])
def test_only_active_allocation_supplies_its_hardware_port(kind: str) -> None:
    sources = read_sources(EXAMPLE)
    sources["variants/variants.yaml"] += "  - id: stripped\n    name: No hardware allocation\n"
    sources["deployment/deployment.yaml"] = sources["deployment/deployment.yaml"].replace(
        "    channel_type: AI", "    channel_type: AI\n    variants: [base_ev]"
    )
    sources = {key: value.replace(": AI", f": {kind}") for key, value in sources.items()}
    report = validate(EXAMPLE, sources)
    assert set(report.graphs) == {"base_ev", "stripped"}, report.issues
    issues = [item for item in report.issues if item["code"] == RULE]
    assert [(item["variant"], item["id"]) for item in issues] == [("stripped", SIGNAL)]
    for variant, graph in report.graphs.items():
        payload = build_graph_json_payload(graph, variant=variant, plugins=False)
        findings = payload["drc_summary"]["findings"]
        expected = [SIGNAL] if variant == "stripped" else []
        assert [f["entity_id"] for f in findings if f["rule_id"] == RULE] == expected


@pytest.fixture
def graph() -> ArchitectureGraph:
    return validate(EXAMPLE, read_sources(EXAMPLE)).graphs["base_ev"]


def test_mixed_consumers_still_need_a_sender_and_a_route(graph: ArchitectureGraph) -> None:
    rule = OrphanOrUnroutedSignalRule()
    receiver = graph.components["comp:brake_planner"]
    receiver.inputs.append(Port(name="sample", interface_ref=SIGNAL))
    missing, = rule.check(graph)
    assert receiver.id in missing.message and SAMPLER not in missing.message
    graph.components[SAMPLER].outputs.append(Port(name="sample_out", interface_ref=SIGNAL))
    unrouted, = rule.check(graph)
    assert "Unrouted signal" in unrouted.message and "ecu:hpc" in unrouted.message


def test_input_exemption_is_per_port_and_does_not_cover_outputs(graph: ArchitectureGraph) -> None:
    rule = OrphanOrUnroutedSignalRule()
    sampler = graph.components[SAMPLER]
    sampler.inputs.append(Port(name="other", interface_ref=SIGNAL))
    missing, = rule.check(graph)
    assert "no producing LogicalComponent" in missing.message
    sampler.inputs.pop()
    sampler.outputs.append(Port(name="fan", interface_ref=SIGNAL, hardware_io=ChannelType.PWM))
    alloc = graph.io_allocations["alloc:io_thermal_adc"]
    graph.io_allocations["alloc:fan"] = alloc.model_copy(update={
        "id": "alloc:fan", "port_ref": f"{SAMPLER}.out.fan", "channel": "pwm_fan_1",
        "channel_type": ChannelType.PWM,
    })
    orphan, = rule.check(graph)
    assert "Orphan signal" in orphan.message


@pytest.mark.parametrize("schema", ["1.0", "1.1"])
def test_legacy_signal_check_is_unchanged(graph: ArchitectureGraph, schema: str) -> None:
    graph.config = graph.config.model_copy(update={"schema_version": schema})
    missing, = OrphanOrUnroutedSignalRule().check(graph)
    assert missing.entity_id == SIGNAL


def test_unrelated_channel_conflict_does_not_invalidate_a_good_sample(
    graph: ArchitectureGraph,
) -> None:
    channels = graph.ecus[ZONE].hardware_channels
    channels.append(channels[1])
    assert OrphanOrUnroutedSignalRule().check(graph) == []


@pytest.mark.parametrize(
    "defect", ["deployment", "channel", "type", "duplicate_channel", "duplicate_port", "capacity"]
)
def test_invalid_allocation_does_not_mask_missing_sender(
    graph: ArchitectureGraph, defect: str
) -> None:
    alloc = graph.io_allocations["alloc:io_thermal_adc"]
    channels = graph.ecus[ZONE].hardware_channels
    if defect == "deployment":
        graph.allocations_by_component.pop(SAMPLER)
    elif defect == "channel":
        channels.clear()
    elif defect == "type":
        channels[0] = channels[0].model_copy(update={"channel_type": ChannelType.DI})
    elif defect == "duplicate_channel":
        channels.append(channels[0])
    elif defect == "duplicate_port":
        channels.append(channels[0].model_copy(update={"name": "other"}))
        graph.io_allocations["alloc:other"] = alloc.model_copy(update={
            "id": "alloc:other", "channel": "other",
        })
    else:
        graph.components[SAMPLER].inputs.append(
            Port(name="extra", interface_ref=SIGNAL, hardware_io=ChannelType.AI)
        )
        graph.io_allocations["alloc:other"] = alloc.model_copy(update={
            "id": "alloc:other", "port_ref": f"{SAMPLER}.in.extra",
        })
    missing, = OrphanOrUnroutedSignalRule().check(graph)
    assert missing.entity_id == SIGNAL
