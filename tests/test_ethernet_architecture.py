"""Regression cases for architecture-level Ethernet proposals and assessments."""

from pathlib import Path

from arction.core.graph import build_graph
from arction.core.network_analysis import analyze_ethernet_network
from arction.core.network_generation import connection_matrix, propose_ethernet_topology
from arction.core.readiness import assess_architecture
from arction.drc import PhysicalNetworkRule, Severity
from test_physical_network import TOPOLOGY, load


def test_logical_ethernet_is_not_assessed(tmp_path: Path) -> None:
    topology = TOPOLOGY.replace("  vlan_id: 7\n", "  vlan_id: 99\n  modeling_stage: logical\n")
    graph, errors = build_graph(load(tmp_path, topology))
    assert not errors
    assert not analyze_ethernet_network(graph, graph.buses["bus:vision"]).assessed


def test_native_partial_ethernet_is_loadable_and_names_disconnected_members(
    tmp_path: Path,
) -> None:
    topology = TOPOLOGY.replace("  vlan_id: 7\n", "  vlan_id: 99\n  modeling_stage: physical\n")
    project = load(tmp_path, topology)
    project.config = project.config.model_copy(update={"schema_version": "1.2"})
    graph, structural = build_graph(project)
    assert not any(diagnostic.code.startswith("ETH-") for diagnostic in structural)
    findings = PhysicalNetworkRule().check(graph)
    assert any(
        finding.severity == Severity.ERROR
        and "ETH-UNREACHABLE" in finding.message
        and "ecu:a" in finding.message
        for finding in findings
    )


def test_single_link_requirement_fails_on_chain(tmp_path: Path) -> None:
    topology = TOPOLOGY.replace(
        "  vlan_id: 7\n",
        "  vlan_id: 7\n  modeling_stage: physical\n"
        "  redundancy_requirement: single_link_tolerant\n",
    )
    graph, errors = build_graph(load(tmp_path, topology))
    assert sum(error.code == "ETH-REDUNDANCY" for error in errors) == 2
    report = analyze_ethernet_network(graph, graph.buses["bus:vision"])
    assert report.scenarios[0].disconnected_members == ()
    assert [scenario.failed_link for scenario in report.scenarios[1:]] == [
        "link:left", "link:right",
    ]


def test_proposals_are_stable_and_leave_model_unchanged(tmp_path: Path) -> None:
    graph, errors = build_graph(load(tmp_path))
    assert not errors
    ids = ["ecu:a", "ecu:b", "ecu:c"]
    proposal = propose_ethernet_topology(graph, ids, "ring", speed_mbps=100)
    assert proposal == propose_ethernet_topology(graph, ids, "ring", speed_mbps=100)
    assert len(proposal.links) == 3
    assert len({(end.ecu_ref, end.port) for link in proposal.links
                for end in (link.a, link.b)}) == 6
    assert len(graph.ethernet_links) == 2
    assert connection_matrix(graph)["ecu:a"]["ecu:c"] == 0


def test_declared_standby_does_not_create_forwarding_loop(tmp_path: Path) -> None:
    topology = (
        TOPOLOGY.replace(
            "  name: Sensor",
            "  name: Sensor\n  ethernet_switches: [{name: ingress, ports: [ext, backup]}]",
        )
        .replace(
            "  ethernet_ports:",
            "  ethernet_ports:\n    - {name: backup, phy: 100BASE-T1, speed_mbps: 100}",
            1,
        )
        .replace(
            "networks:",
            """
- id: link:backup
  name: Backup
  speed_mbps: 100
  a: {ecu_ref: 'ecu:a', port: backup}
  b: {ecu_ref: 'ecu:b', port: spare}
networks:""",
        )
        .replace(
            "  vlan_id: 7\n",
            "  vlan_id: 7\n  modeling_stage: physical\n  standby_link_refs: ['link:backup']\n",
        )
    )
    graph, errors = build_graph(load(tmp_path, topology))
    assert not errors
    assert analyze_ethernet_network(graph, graph.buses["bus:vision"]).loop_links == ()
    _, errors = build_graph(
        load(tmp_path, topology.replace("  standby_link_refs: ['link:backup']\n", ""))
    )
    assert any(error.code == "ETH-CYCLE" for error in errors)


def test_frer_reports_parallel_paths_and_common_access_failure(tmp_path: Path) -> None:
    topology = TOPOLOGY.replace(
        "ports: [left, right, spare]", "ports: [left, right, spare, backup]"
    ).replace(
        "    - {name: spare, phy: 100BASE-T1, speed_mbps: 100}",
        "    - {name: spare, phy: 100BASE-T1, speed_mbps: 100}\n"
        "    - {name: backup, phy: 100BASE-T1, speed_mbps: 100}",
    ).replace(
        "    - {name: ext, phy: 1000BASE-T1, speed_mbps: 1000}",
        "    - {name: ext, phy: 1000BASE-T1, speed_mbps: 1000}\n"
        "    - {name: backup, phy: 100BASE-T1, speed_mbps: 100}\n"
        "  ethernet_switches: [{name: access, ports: [ext, backup], vlan_ids: [7]}]",
    ).replace(
        "  ethernet_ports:\n",
        "  ethernet_ports:\n    - {name: alt, phy: 100BASE-T1, speed_mbps: 100}\n",
        1,
    ).replace(
        "networks:", """
- id: link:alternate
  name: Alternate
  speed_mbps: 100
  a: {ecu_ref: 'ecu:a', port: alt}
  b: {ecu_ref: 'ecu:b', port: spare}
- id: link:standby
  name: Standby
  speed_mbps: 100
  a: {ecu_ref: 'ecu:b', port: backup}
  b: {ecu_ref: 'ecu:c', port: backup}
networks:""",
    ).replace(
        "  vlan_id: 7\n", """
  vlan_id: 7
  modeling_stage: physical
  redundancy_requirement: single_link_tolerant
  standby_link_refs: ['link:standby']
  frer_streams:
  - name: vision
    source_ref: ecu:a
    replication_ref: ecu:a
    elimination_ref: ecu:b
    destination_ref: ecu:c
    paths: [['link:left'], ['link:alternate']]
""",
    )
    graph, _ = build_graph(load(tmp_path, topology))
    report = analyze_ethernet_network(graph, graph.buses["bus:vision"])
    assert not report.loop_links
    assert not report.configuration_errors
    scenarios = {case.failed_link: case for case in report.scenarios}
    assert scenarios[None].frer_surviving_paths == {"vision": 2}
    for link in ("link:left", "link:alternate"):
        assert scenarios[link].frer_surviving_paths == {"vision": 1}
        assert scenarios[link].frer_unreachable_streams == ()
        assert scenarios[link].activated_standby_links == ()
    assert scenarios["link:right"].frer_surviving_paths == {"vision": 2}
    assert scenarios["link:right"].frer_unreachable_streams == ("vision",)
    assert scenarios["link:right"].activated_standby_links == ("link:standby",)
    assert scenarios["link:right"].disconnected_members == ()

    graph.config = graph.config.model_copy(update={"schema_version": "1.2"})
    readiness = assess_architecture(graph)
    blocker = next(item for item in readiness.blockers if item.key == "redundancy")
    assert "unreachable FRER streams: vision" in blocker.detail

    bus = graph.buses["bus:vision"]
    duplicate = bus.model_copy(update={"frer_streams": bus.frer_streams * 2})
    ambiguous = analyze_ethernet_network(graph, duplicate)
    assert ambiguous.configuration_errors == ("Duplicate FRER stream name 'vision'.",)
    assert ambiguous.scenarios[0].frer_surviving_paths == {"vision": 0}
    assert ambiguous.scenarios[0].frer_unreachable_streams == ("vision",)
