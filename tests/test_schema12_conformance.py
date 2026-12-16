"""Phase 2 regression tests: Schema 1.2 migration, slicing, FRER, power/IO, and release scope."""

from __future__ import annotations

from pathlib import Path

import pytest

from arction.analysis.architecture_resources import analyze_io, analyze_power
from arction.core.design import roll_up_requirements, validate_design
from arction.core.graph import ArchitectureGraph, build_graph
from arction.core.loader import load_project
from arction.core.network_analysis import analyze_ethernet_network
from arction.core.readiness import assess_architecture
from arction.core.resource_reports import build_resource_report
from arction.core.slicer import slice_ecu_graph, slice_project_variant
from arction.drc import create_default_engine
from arction.editor.delivery import release
from arction.editor.migration import apply_migration, preview_migration
from arction.editor.references import references
from arction.editor.session import ProjectSession
from arction.initialize import initialize_project
from arction.schema.architecture_resources import (
    ChannelType,
    HardwareChannel,
    IOAllocation,
    PowerConsumption,
    PowerFeed,
)
from arction.schema.deployment import SoftwareAllocation
from arction.schema.functional import FunctionalChain, FunctionalChainStep, LogicalComponent, Port
from arction.schema.project import ArchitectureScope, ArctionConfig
from arction.schema.requirements import RequirementStub
from arction.schema.topology import (
    ECU,
    EthernetEndpoint,
    EthernetLink,
    EthernetPort,
    EthernetSwitch,
    FrerStream,
    FuseChannel,
    NetworkBus,
    PowerDomain,
    PowerInput,
)


def test_migration_converts_pinout_with_universal_variants_to_valid_io_allocation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "profile"))
    root = tmp_path / "legacy_io"
    (root / "functional").mkdir(parents=True)
    (root / "interfaces").mkdir(parents=True)
    (root / "topology").mkdir(parents=True)
    (root / "deployment").mkdir(parents=True)
    (root / "arction.yaml").write_text(
        "project_name: LegacyIO\nschema_version: '1.1'\n", encoding="utf-8"
    )
    (root / "interfaces" / "sigs.yaml").write_text(
        "signals:\n  - id: sig:temp\n    name: Temp\n    datatype: uint8\n    bit_length: 8\n",
        encoding="utf-8",
    )
    (root / "functional" / "comps.yaml").write_text(
        "logical_components:\n"
        "  - id: comp:sensor\n"
        "    name: Sensor\n"
        "    variants: ['all']\n"
        "    inputs:\n"
        "      - name: temp_in\n"
        "        interface_ref: sig:temp\n"
        "        hardware_io: AI\n",
        encoding="utf-8",
    )
    (root / "topology" / "ecus.yaml").write_text(
        "ecus:\n"
        "  - id: ecu:front\n"
        "    name: Front\n"
        "    ecu_type: ZONAL\n"
        "    asil_capability: QM\n"
        "    os_platform: AUTOSAR_CP\n"
        "    variants: ['all']\n"
        "    connectors:\n"
        "      - id: X1\n"
        "        pins:\n"
        "          - pin: ai_1\n"
        "            role: ADC_IN\n"
        "    hardware_channels:\n"
        "      - name: ai_1\n"
        "        channel_type: AI\n",
        encoding="utf-8",
    )
    (root / "deployment" / "deploy.yaml").write_text(
        "software_allocations:\n"
        "  - id: alloc:sw_sensor\n"
        "    component_ref: comp:sensor\n"
        "    ecu_ref: ecu:front\n"
        "    variants: ['all']\n"
        "pinout_mappings:\n"
        "  - id: pinout:temp\n"
        "    logical_ref: comp:sensor.in.temp_in\n"
        "    ecu_ref: ecu:front\n"
        "    connector_id: X1\n"
        "    pin: ai_1\n"
        "    expected_role: ADC_IN\n"
        "    variants: ['all']\n",
        encoding="utf-8",
    )
    plan = preview_migration(root)
    assert any(r["kind"] == "io_allocation" for r in plan.report()["replacements"])
    backup = apply_migration(plan, confirmed=True)
    assert (backup / "manifest.sha256").is_file()

    reloaded = load_project(root)
    assert reloaded.errors == []
    assert len(reloaded.io_allocations) == 1
    assert reloaded.io_allocations[0].id == "alloc:temp"
    assert reloaded.io_allocations[0].name


def test_studio_release_scopes_errors_to_selected_variant(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "profile"))
    root = initialize_project(
        tmp_path / "var_release",
        name="Variant Release",
        variants=["Base", "Broken"],
        architecture="distributed",
        zones=1,
        network="CAN_FD",
    )
    (root / "requirements" / "reqs.yaml").write_text(
        "requirements:\n  - id: req:main\n    title: Main\n", encoding="utf-8"
    )
    (root / "functional" / "fn.yaml").write_text(
        "functions:\n"
        "  - id: fn:main\n"
        "    name: Main\n"
        "    req_refs: [req:main]\n"
        "    component_refs: [comp:main]\n"
        "logical_components:\n"
        "  - id: comp:main\n"
        "    name: MainComp\n"
        "    req_refs: [req:main]\n",
        encoding="utf-8",
    )
    (root / "deployment" / "alloc.yaml").write_text(
        "software_allocations:\n"
        "  - id: alloc:main\n"
        "    component_ref: comp:main\n"
        "    ecu_ref: ecu:ecu_1\n"
        "    variants: [base]\n",
        encoding="utf-8",
    )
    # Inject a DRC error ONLY in the 'broken' variant (ASIL_D component on QM ECU)
    (root / "functional" / "broken.yaml").write_text(
        "logical_components:\n"
        "  - id: comp:safety_only\n"
        "    name: SafetyOnly\n"
        "    asil: ASIL_D\n"
        "    req_refs: [req:main]\n"
        "    variants: [broken]\n",
        encoding="utf-8",
    )
    (root / "deployment" / "broken.yaml").write_text(
        "software_allocations:\n"
        "  - id: alloc:safety_only\n"
        "    component_ref: comp:safety_only\n"
        "    ecu_ref: ecu:ecu_1\n"
        "    variants: [broken]\n",
        encoding="utf-8",
    )
    session = ProjectSession(root)
    out_dir = tmp_path / "releases"
    out_dir.mkdir()
    # Releasing 'base' must succeed despite 'broken' having DRC-SAF-001 ASIL error
    result = release(session, {"version": 0, "variants": ["base"], "out": str(out_dir)})
    assert result["variants"] == ["base"]
    # Releasing 'broken' must fail
    with pytest.raises(ValueError, match="DRC-SAF-001"):
        release(session, {"version": 0, "variants": ["broken"], "out": str(out_dir)})


def test_frer_active_active_paths_evaluated_without_false_cycle_error() -> None:
    ecus = {
        "ecu:a": ECU(
            id="ecu:a",
            name="A",
            ecu_type="ZONAL",
            asil_capability="QM",
            os_platform="AUTOSAR_CP",
            ethernet_ports=[
                EthernetPort(name="p1", phy="100BASE-T1", speed_mbps=100, vlan_ids=[10]),
                EthernetPort(name="p2", phy="100BASE-T1", speed_mbps=100, vlan_ids=[10]),
            ],
            ethernet_switches=[EthernetSwitch(name="sw_a", ports=["p1", "p2"])],
        ),
        "ecu:b": ECU(
            id="ecu:b",
            name="B",
            ecu_type="ZONAL",
            asil_capability="QM",
            os_platform="AUTOSAR_CP",
            ethernet_ports=[
                EthernetPort(name="p1", phy="100BASE-T1", speed_mbps=100, vlan_ids=[10]),
                EthernetPort(name="p2", phy="100BASE-T1", speed_mbps=100, vlan_ids=[10]),
            ],
            ethernet_switches=[EthernetSwitch(name="sw_b", ports=["p1", "p2"])],
        ),
    }
    links = {
        "link:top": EthernetLink(
            id="link:top",
            name="Top",
            speed_mbps=100,
            a=EthernetEndpoint(ecu_ref="ecu:a", port="p1"),
            b=EthernetEndpoint(ecu_ref="ecu:b", port="p1"),
        ),
        "link:bot": EthernetLink(
            id="link:bot",
            name="Bottom",
            speed_mbps=100,
            a=EthernetEndpoint(ecu_ref="ecu:a", port="p2"),
            b=EthernetEndpoint(ecu_ref="ecu:b", port="p2"),
        ),
    }
    bus = NetworkBus(
        id="bus:eth",
        name="Eth",
        bus_type="AUTOMOTIVE_ETHERNET",
        bitrate_kbps=100_000,
        vlan_id=10,
        modeling_stage="physical",
        redundancy_requirement="single_link_tolerant",
        nodes=["ecu:a", "ecu:b"],
        frer_streams=[
            FrerStream(
                name="brake_cmd",
                source_ref="ecu:a",
                replication_ref="ecu:a",
                elimination_ref="ecu:b",
                destination_ref="ecu:b",
                paths=[["link:top"], ["link:bot"]],
            )
        ],
    )
    graph = ArchitectureGraph(
        config=ArctionConfig(project_name="FRER", schema_version="1.2"),
        ecus=ecus,
        ethernet_links=links,
        buses={bus.id: bus},
    )
    analysis = analyze_ethernet_network(graph, bus)
    assert analysis.assessed is True
    assert analysis.configuration_errors == ()
    assert analysis.loop_links == ()
    # Normal + 2 single-link failure scenarios must all preserve connectivity
    assert len(analysis.scenarios) == 3
    assert all(not s.disconnected_members for s in analysis.scenarios)


def test_graph_validates_dangling_frer_and_standby_refs_in_logical_stage(tmp_path: Path) -> None:
    root = initialize_project(tmp_path / "logical_refs", name="Logical Refs")
    (root / "topology" / "net.yaml").write_text(
        "ecus:\n"
        "  - id: ecu:a\n"
        "    name: A\n"
        "    ecu_type: ZONAL\n"
        "    asil_capability: QM\n"
        "    os_platform: AUTOSAR_CP\n"
        "networks:\n"
        "  - id: bus:eth\n"
        "    name: Eth\n"
        "    bus_type: AUTOMOTIVE_ETHERNET\n"
        "    bitrate_kbps: 100000\n"
        "    modeling_stage: logical\n"
        "    nodes: [ecu:a]\n"
        "    standby_link_refs: [link:missing]\n"
        "    frer_streams:\n"
        "      - name: bad\n"
        "        source_ref: ecu:a\n"
        "        replication_ref: ecu:a\n"
        "        elimination_ref: ecu:ghost\n"
        "        destination_ref: ecu:a\n"
        "        paths: [[link:nope1], [link:nope2]]\n",
        encoding="utf-8",
    )
    loaded = load_project(root)
    assert loaded.errors == []
    _, diags = build_graph(loaded)
    messages = " ".join(d.message for d in diags)
    assert "link:missing" in messages
    assert "ecu:ghost" in messages
    assert "link:nope1" in messages


def test_power_overload_backup_gating_derating_and_io_deployment_drc() -> None:
    # 1. Backup feed (priority=1) must NOT be used when ECU is not redundant
    primary = PowerFeed(
        ecu_ref="ecu:a",
        source_ref="pwr:s1",
        domain_ref="pwr:d1",
        channel_ref="pwr:c1",
        voltage_v=12,
        nominal_voltage_v=12,
        channel_capacity_w=30,
        input_capacity_w=100,
        priority=0,
    )
    backup = PowerFeed(
        ecu_ref="ecu:a",
        source_ref="pwr:s2",
        domain_ref="pwr:d2",
        channel_ref="pwr:c2",
        voltage_v=12,
        nominal_voltage_v=12,
        channel_capacity_w=100,
        input_capacity_w=100,
        priority=1,
    )
    rep = analyze_power({"ecu:a": PowerConsumption(typical_w=50)}, [primary, backup], "typical")
    assert any(f.code == "POWER-OVERLOAD" for f in rep.findings)
    assert not any(f.code == "POWER-UNSUPPLIED" for f in rep.findings)
    assert ("channel", "pwr:c2") not in rep.normal.usage_w

    # 2. IO deployment mismatch caught by analyze_io and DRC-RES-001
    ch = {"ecu:a": [HardwareChannel(name="ai1", channel_type=ChannelType.AI)]}
    alloc = IOAllocation(
        id="alloc:io1",
        port_ref="comp:c.in.p",
        ecu_ref="ecu:a",
        channel="ai1",
        channel_type=ChannelType.AI,
    )
    io_findings = analyze_io(ch, [alloc], deployed_ecus={"comp:c": frozenset({"ecu:b"})})
    assert any(f.code == "IO-DEPLOYMENT" for f in io_findings)

    # 3. Default fuse derating SSOT (0.8) + DRC parity on Schema 1.2
    fuse = FuseChannel(id="pwr:f1", name="F1", rated_current_a=10)  # 12V * 10A * 0.8 = 96W
    dom = PowerDomain(id="pwr:d1", name="D1", channels=[fuse])
    ecu = ECU(
        id="ecu:a",
        name="A",
        ecu_type="ZONAL",
        asil_capability="QM",
        os_platform="AUTOSAR_CP",
        power_in=PowerInput(source_ref=fuse.id, max_current_a=10),
        power_consumption=PowerConsumption(typical_w=100, peak_w=100, sleep_w=1),
        hardware_channels=[HardwareChannel(name="ai1", channel_type=ChannelType.AI)],
    )
    comp = LogicalComponent(
        id="comp:c",
        name="C",
        inputs=[Port(name="p", interface_ref="sig:s", hardware_io=ChannelType.AI)],
    )
    graph = ArchitectureGraph(
        config=ArctionConfig(project_name="DRC12", schema_version="1.2"),
        power_domains={dom.id: dom},
        fuse_channels={fuse.id: fuse},
        fuse_to_domain={fuse.id: dom.id},
        ecus={ecu.id: ecu},
        components={comp.id: comp},
        io_allocations={alloc.id: alloc},
    )
    report = build_resource_report(graph)
    assert report["hardware_io"]["inventory"][0]["available"] == 0
    drc_findings = create_default_engine(graph.config, plugins=False).run(graph)
    codes = {f.rule_id for f in drc_findings}
    assert "POWER-OVERLOAD" in codes
    assert "IO-DEPLOYMENT" in codes


def test_slicer_preserves_io_scrubs_peers_and_references_updates_frer_paths(
    tmp_path: Path,
) -> None:
    # 1. Reference rename updates frer_streams[].paths
    rows = [
        {
            "id": "bus:eth",
            "file": "topology/net.yaml",
            "kind": "networks",
            "data": {
                "id": "bus:eth",
                "frer_streams": [{"name": "s", "paths": [["link:old"], ["link:other"]]}],
            },
        }
    ]
    changes = references(rows, "link:old", "link:new")
    assert len(changes) == 1
    assert rows[0]["data"]["frer_streams"][0]["paths"] == [["link:new"], ["link:other"]]

    # 2. Variant & Tier-1 ECU slicing preserves io_allocations and scrubs peer ECU IP
    root = initialize_project(tmp_path / "slice12", name="Slice12", variants=["Base"])
    (root / "interfaces" / "sigs.yaml").write_text(
        "signals:\n  - id: sig:s\n    name: S\n    datatype: uint8\n    bit_length: 8\n",
        encoding="utf-8",
    )
    (root / "functional" / "c.yaml").write_text(
        "logical_components:\n"
        "  - id: comp:c\n"
        "    name: C\n"
        "    inputs:\n"
        "      - name: p\n"
        "        interface_ref: sig:s\n"
        "        hardware_io: AI\n",
        encoding="utf-8",
    )
    (root / "topology" / "t.yaml").write_text(
        "ecus:\n"
        "  - id: ecu:target\n"
        "    name: Target\n"
        "    ecu_type: ZONAL\n"
        "    asil_capability: QM\n"
        "    os_platform: AUTOSAR_CP\n"
        "    hardware_channels: [{name: ai1, channel_type: AI}]\n"
        "  - id: ecu:peer\n"
        "    name: Peer\n"
        "    ecu_type: ZONAL\n"
        "    asil_capability: QM\n"
        "    os_platform: AUTOSAR_CP\n"
        "    power_consumption: {typical_w: 15}\n"
        "    power_redundant: true\n"
        "    hardware_channels: [{name: secret_ch, channel_type: PWM}]\n"
        "networks:\n"
        "  - id: bus:can\n"
        "    name: CAN\n"
        "    bus_type: CAN_FD\n"
        "    bitrate_kbps: 500\n"
        "    nodes: [ecu:target, ecu:peer]\n",
        encoding="utf-8",
    )
    (root / "deployment" / "d.yaml").write_text(
        "software_allocations:\n"
        "  - id: alloc:sw\n"
        "    component_ref: comp:c\n"
        "    ecu_ref: ecu:target\n"
        "io_allocations:\n"
        "  - id: alloc:io\n"
        "    port_ref: comp:c.in.p\n"
        "    ecu_ref: ecu:target\n"
        "    channel: ai1\n"
        "    channel_type: AI\n",
        encoding="utf-8",
    )
    loaded = load_project(root)
    assert loaded.errors == []
    sliced_v = slice_project_variant(loaded, "base")
    assert "alloc:io" in sliced_v.locations

    full_g, diags = build_graph(sliced_v)
    assert diags == []
    ecu_g = slice_ecu_graph(full_g, "ecu:target")
    assert "alloc:io" in ecu_g.io_allocations
    if "ecu:peer" in ecu_g.ecus:
        peer = ecu_g.ecus["ecu:peer"]
        assert peer.power_consumption is None
        assert peer.power_redundant is False
        assert peer.hardware_channels == []


def test_design_chain_coverage_cycle_safe_rollup_and_optional_physical_network() -> None:
    req = RequirementStub(id="req:r1", title="R1")
    comp = LogicalComponent(
        id="comp:c1",
        name="C1",
        inputs=[Port(name="i", interface_ref="sig:s")],
        outputs=[Port(name="o", interface_ref="sig:s")],
    )
    chain = FunctionalChain(
        id="fc:c1",
        name="Chain",
        e2e_latency_budget_ms=10,
        steps=[
            FunctionalChainStep(
                from_port="comp:c1.out.o", to_port="comp:c1.in.i", interface="sig:s"
            )
        ],
        req_refs=["req:r1"],
    )
    bus = NetworkBus(
        id="bus:eth",
        name="Eth",
        bus_type="AUTOMOTIVE_ETHERNET",
        bitrate_kbps=100_000,
        modeling_stage="logical",
        nodes=[],
    )
    graph = ArchitectureGraph(
        config=ArctionConfig(
            project_name="ScopeTest",
            schema_version="1.2",
            design_scope="vehicle",
            architecture_scope=ArchitectureScope(
                requirements="required",
                functional_architecture="required",
                software_deployment="optional",
                communication_architecture="optional",
                physical_network="optional",
            ),
        ),
        requirements={req.id: req},
        components={comp.id: comp},
        chains={chain.id: chain},
        buses={bus.id: bus},
        allocations_by_component={
            comp.id: [SoftwareAllocation(id="alloc:a1", component_ref=comp.id, ecu_ref="ecu:e1")]
        },
    )
    design_errs = validate_design(graph)
    assert not any(e.code == "DESIGN-REQUIREMENT" for e in design_errs)

    readiness = assess_architecture(graph)
    assert not any(b.key == "physical_network" for b in readiness.blockers)

    # Cycle-safe roll_up_requirements must not raise NetworkXUnfeasible
    cyclic_graph = ArchitectureGraph(
        config=ArctionConfig(project_name="Cyclic"),
        requirements={
            "req:a": RequirementStub(id="req:a", title="A", parent_ref="req:b"),
            "req:b": RequirementStub(id="req:b", title="B", parent_ref="req:a"),
        },
    )
    roll_up_requirements(cyclic_graph, {"req:a": set(), "req:b": set()})
