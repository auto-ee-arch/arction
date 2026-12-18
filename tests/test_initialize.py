"""Creation, topology preview, and CLI coverage for ADR 0007."""

import json
from pathlib import Path
from unittest.mock import patch

import pytest
from ruamel.yaml import YAML
from typer.testing import CliRunner

from arction.cli import app
from arction.core.ethernet import physical_path
from arction.core.graph import build_graph
from arction.core.loader import LAYER_SPECS, load_project
from arction.initialize import generate_topology, initialize_project

runner = CliRunner()


def test_blank_project(tmp_path: Path) -> None:
    root = initialize_project(tmp_path, name="Test: #1", description="Test with Unicode ⋆")
    project = load_project(root)
    assert not project.errors
    assert project.config.design_scope == "vehicle"
    assert project.config.project_name == "Test: #1"
    assert project.config.description == "Test with Unicode ⋆"
    assert project.config.default_variant == "default"
    assert [v.id for v in project.variants] == ["default"]
    assert not project.ecus and not project.requirements
    assert all((root / spec.directory).is_dir() for spec in LAYER_SPECS)


def test_cli_init(tmp_path: Path) -> None:
    root = tmp_path / "Demo"
    result = runner.invoke(
        app,
        [
            "init",
            str(root),
            "--scope",
            "system",
            "--architecture",
            "zonal",
            "--zones",
            "3",
            "--central",
            "2",
            "--network",
            "AUTOMOTIVE_ETHERNET",
            "--variant",
            "Base EV",
            "--variant",
            "Base-EV",
            "--variant",
            "2027",
            "--author",
            "R&D",
        ],
    )
    assert result.exit_code == 0, result.output
    project = load_project(root)
    assert not project.errors
    assert project.config.project_name == "Demo"
    assert project.config.author == "R&D"
    assert project.config.design_scope == "system"
    assert project.config.default_variant == "base_ev"
    assert [v.id for v in project.variants] == ["base_ev", "base_ev_2", "variant_2027"]
    assert len(project.ecus) == 5
    assert project.networks[0].nodes == [ecu.id for ecu in project.ecus]
    assert project.networks[0].effective_bitrate_bps == 100_000_000
    assert project.networks[0].effective_bitrate_kbps == 100_000


def test_interactive_and_cancel(tmp_path: Path) -> None:
    root = tmp_path / "Wizard"
    answers = f"{root}\nMy design\nfeature\n\n\n"
    assert runner.invoke(app, ["init"], input=answers + "n\n").exit_code != 0
    assert not root.exists()
    result = runner.invoke(app, ["init"], input=answers + "y\n")
    assert result.exit_code == 0, result.output
    assert load_project(root).config.design_scope == "feature"


def test_invalid_options_and_existing_folder(tmp_path: Path) -> None:
    root = tmp_path / "New"
    for args in [
        ["--architecture", "invalid"],
        ["--architecture", "zonal", "--zones", "0"],
        ["--variant", "Base", "--variant", "base"],
    ]:
        assert runner.invoke(app, ["init", str(root), *args]).exit_code != 0
        assert not root.exists()
    root.mkdir()
    (root / "arction.yaml").write_text("existing", encoding="utf-8")
    assert runner.invoke(app, ["init", str(root)]).exit_code != 0
    assert (root / "arction.yaml").read_text(encoding="utf-8") == "existing"
    assert len(list(root.iterdir())) == 1


def test_partial_creation_is_rolled_back(tmp_path: Path) -> None:
    with patch.object(YAML, "dump", side_effect=OSError("test failure")), pytest.raises(OSError):
        initialize_project(tmp_path / "Broken")
    assert not list(tmp_path.iterdir())


@pytest.mark.parametrize("layout", ["centralized", "domain", "distributed", "zonal"])
def test_preview_preserves_existing_ids(layout: str) -> None:
    first = generate_topology(layout, 3)
    used = [obj["id"] for values in first.values() for obj in values]
    second = generate_topology(layout, 3, existing=used, req_refs=["req:demo"])
    for entries in second.values():
        for item in entries:
            assert item["id"] not in used
            assert item["req_refs"] == ["req:demo"]
    assert second["networks"][0]["nodes"] == [x["id"] for x in second["ecus"]]


@pytest.mark.parametrize(
    ("layout", "zones", "hops", "switches"),
    [("direct", 1, 1, 0), ("star", 4, 1, 1), ("cascade", 4, 4, 3)],
)
def test_mixed_ethernet_cli(
    tmp_path: Path, layout: str, zones: int, hops: int, switches: int
) -> None:
    root = tmp_path / "Network"
    args = [
        "init",
        str(root),
        "--architecture",
        "zonal",
        "--zones",
        str(zones),
        "--network",
        "AUTOMOTIVE_ETHERNET",
        "--ethernet-layout",
        layout,
        "--speed-mbps",
        "1000",
        "--vlan",
        "12",
        "--local-bus",
        "CAN_FD",
        "--local-bus",
        "CAN",
        "--local-bus",
        "LIN",
        "--local-bus",
        "LIN",
    ]
    if switches:
        args += ["--switch-ports", "6"]
    result = runner.invoke(app, [*args, "--preview"])
    assert result.exit_code == 0, result.output
    assert not root.exists()
    preview = json.loads(result.output)
    result = runner.invoke(app, args)
    assert result.exit_code == 0, result.output
    assert YAML(typ="safe").load(root / "topology/controllers.yaml") == preview
    project = load_project(root)
    graph, errors = build_graph(project)
    assert errors == []
    assert len(graph.ecus) == 1 + zones * 5
    assert len(graph.ethernet_links) == zones
    assert len(graph.buses) == 1 + zones * 4
    domain = project.networks[0]
    assert domain.vlan_id == 12 and domain.effective_bitrate_kbps == 1_000_000
    assert len(domain.nodes) == zones + 1
    assert len(physical_path(graph, 12, domain.nodes[0], domain.nodes[-1]) or []) == hops
    assert physical_path(graph, 1, domain.nodes[0], domain.nodes[-1]) is None
    hardware = [switch for ecu in project.ecus for switch in ecu.ethernet_switches]
    assert len(hardware) == switches
    assert all(len(switch.ports) == 6 for switch in hardware)
    assert [bus.controller_names[domain.nodes[1]] for bus in project.networks[1:5]] == [
        "can1",
        "can2",
        "lin1",
        "lin2",
    ]


def test_repeated_ethernet_preview_avoids_existing_ids() -> None:
    def ids(data: dict) -> set[str]:
        return {r["id"] for rows in data.values() for r in rows} | {
            connector["id"] for ecu in data["ecus"] for connector in ecu.get("connectors", [])
        }

    first = generate_topology("zonal", 2, "AUTOMOTIVE_ETHERNET", local_buses=["LIN"])
    second = generate_topology(
        "zonal",
        2,
        "AUTOMOTIVE_ETHERNET",
        existing=sorted(ids(first)),
        req_refs=["req:demo"],
        local_buses=["LIN"],
    )
    assert ids(first).isdisjoint(ids(second))
    assert all(r["req_refs"] == ["req:demo"] for rows in second.values() for r in rows)


@pytest.mark.parametrize(
    "options",
    [
        {"ethernet_layout": "direct"},
        {"ethernet_layout": "cascade"},
        {"ethernet_layout": "invalid"},
        {"switch_ports": 1},
        {"speed_mbps": 10},
        {"vlan": 4095},
        {"local_buses": ["INVALID"]},
    ],
)
def test_invalid_ethernet_generation(tmp_path: Path, options: dict) -> None:
    with pytest.raises(ValueError):
        initialize_project(
            tmp_path, architecture="zonal", zones=2, network="AUTOMOTIVE_ETHERNET", **options
        )
    assert not list(tmp_path.iterdir())


@pytest.mark.parametrize("layout", ["ring", "dual_star"])
def test_schema_12_topology_has_no_detailed_wiring(tmp_path: Path, layout: str) -> None:
    root = initialize_project(
        tmp_path / "Network",
        architecture="zonal",
        network="AUTOMOTIVE_ETHERNET",
        ethernet_layout=layout,
        local_buses=["CAN_FD", "LIN"],
    )
    project = load_project(root)
    assert project.config.schema_version == "1.4"
    assert not project.errors
    graph, errors = build_graph(project)
    assert not any(error.code.startswith("ETH-") for error in errors)
    assert all(not ecu.connectors for ecu in project.ecus)
    assert all(not port.pins for ecu in project.ecus for port in ecu.ethernet_ports)
    assert project.networks[0].modeling_stage == "physical"
    assert bool(project.networks[0].standby_link_refs) == (layout == "ring")
    assert len(graph.buses) == 9


def test_custom_topology_preview_accepts_numbered_links() -> None:
    result = runner.invoke(app, [
        "init", "--preview", "--architecture", "zonal", "--zones", "2",
        "--network", "AUTOMOTIVE_ETHERNET", "--ethernet-layout", "custom",
        "--custom-edge", "1-2", "--custom-edge", "1-3",
    ])
    assert result.exit_code == 0, result.output
    topology = json.loads(result.output)
    assert len(topology["ethernet_links"]) == 2
    assert len(topology["ecus"][0]["ethernet_switches"]) == 1


def test_regional_and_additional_networks_use_distinct_controller_channels(tmp_path: Path) -> None:
    root = initialize_project(
        tmp_path / "Network",
        architecture="zonal",
        zones=2,
        network="AUTOMOTIVE_ETHERNET",
        local_buses=["CAN_FD"],
        additional_buses=["CAN", "CAN_FD", "LIN"],
    )
    project = load_project(root)
    assert not project.errors
    backbone, *buses = project.networks
    additional = [bus for bus in buses if bus.name.startswith("Additional")]
    assert len(additional) == 3
    assert all(bus.nodes == backbone.nodes for bus in additional)
    for ecu in backbone.nodes:
        channels = [bus.controller_names[ecu] for bus in buses if ecu in bus.controller_names]
        assert len(set(channels)) == len(channels)
