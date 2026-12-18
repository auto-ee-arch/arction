"""Phase 3 tests: unified traceability, ADR 0013 export enforcement, and ARXML round-trip."""

from __future__ import annotations

from pathlib import Path

from arction.analysis.traceability import build_requirement_trace_index, build_trace_matrix
from arction.core.graph import build_graph
from arction.core.loader import load_project
from arction.exporters.arxml import export_arxml
from arction.exporters.graph_json import build_graph_json_payload
from arction.exporters.harness import export_harness
from arction.exporters.icd import render_icd_markdown
from arction.exporters.sysmlv2 import build_sysmlv2_elements
from arction.importers.arxml_importer import import_arxml
from arction.initialize import initialize_project


def _make_schema_1_2_project(tmp_path: Path) -> Path:
    root = initialize_project(
        tmp_path / "s12",
        name="Schema12Proj",
        architecture="zonal",
        zones=2,
        central=1,
        network="AUTOMOTIVE_ETHERNET",
        ethernet_layout="star",
        speed_mbps=100,
        vlan=10,
        schema_version="1.2",
    )
    (root / "requirements" / "reqs.yaml").write_text(
        "requirements:\n"
        "  - id: req:sys\n"
        "    title: System req\n"
        "  - id: req:io\n"
        "    title: IO req\n"
        "    parent_ref: req:sys\n",
        encoding="utf-8",
    )
    (root / "interfaces" / "sigs.yaml").write_text(
        "signals:\n"
        "  - id: sig:temp\n"
        "    name: Temp\n"
        "    datatype: uint8\n"
        "    bit_length: 8\n",
        encoding="utf-8",
    )
    (root / "functional" / "comps.yaml").write_text(
        "functions:\n"
        "  - id: fn:sense\n"
        "    name: Sense\n"
        "    req_refs: [req:io]\n"
        "    component_refs: [comp:sensor]\n"
        "logical_components:\n"
        "  - id: comp:sensor\n"
        "    name: Sensor\n"
        "    inputs:\n"
        "      - name: temp_in\n"
        "        interface_ref: sig:temp\n"
        "        hardware_io: AI\n",
        encoding="utf-8",
    )
    (root / "topology" / "extra.yaml").write_text(
        "ecus:\n"
        "  - id: ecu:io_node\n"
        "    name: IO Node\n"
        "    ecu_type: ZONAL\n"
        "    asil_capability: QM\n"
        "    os_platform: AUTOSAR_CP\n"
        "    power_consumption:\n"
        "      typical_w: 12\n"
        "      peak_w: 18\n"
        "      sleep_w: 0.5\n"
        "    hardware_channels:\n"
        "      - name: ai1\n"
        "        channel_type: AI\n",
        encoding="utf-8",
    )
    (root / "deployment" / "deploy.yaml").write_text(
        "software_allocations:\n"
        "  - id: alloc:sw_sensor\n"
        "    component_ref: comp:sensor\n"
        "    ecu_ref: ecu:io_node\n"
        "io_allocations:\n"
        "  - id: alloc:io_temp\n"
        "    port_ref: comp:sensor.in.temp_in\n"
        "    ecu_ref: ecu:io_node\n"
        "    channel: ai1\n"
        "    channel_type: AI\n"
        "    req_refs: [req:io]\n",
        encoding="utf-8",
    )
    return root


def test_schema_1_2_exporters_enforce_adr_0013_and_emit_new_entities(tmp_path: Path) -> None:
    root = _make_schema_1_2_project(tmp_path)
    loaded = load_project(root)
    assert loaded.errors == []
    graph, diags = build_graph(loaded)
    assert diags == []

    # 1. Harness exporter is disabled for Schema 1.2 (ADR 0013)
    files, warns = export_harness(graph, tmp_path / "harness_out")
    assert files == []
    assert any("Schema 1.2" in w for w in warns)

    # 2. Traceability includes io_allocations and CONSUMES_INTERFACE without harness artifacts
    trace_index = build_requirement_trace_index(graph)
    assert any(ref.id == "alloc:io_temp" for ref in trace_index["req:io"].direct)
    assert any(ref.id == "sig:temp" for ref in trace_index["req:io"].communication)
    matrix = build_trace_matrix(graph)
    io_row = next(r for r in matrix.requirements if r.req_id == "req:io")
    assert "alloc:io_temp" in io_row.elements
    assert all("harness/" not in a.path for a in io_row.artifacts)

    # 3. Graph JSON emits project_schema_version, io_allocations, hardware_channels, relations
    payload = build_graph_json_payload(graph)
    assert payload["meta"]["project_schema_version"] == "1.2"
    assert payload["meta"]["counts"]["io_allocations"] == 1
    assert payload["viewpoints"]["physical"]["harnesses"] == []
    assert len(payload["viewpoints"]["physical"]["io_allocations"]) == 1
    assert "alloc:io_temp" in payload["entities"]
    eth_bus = next(
        b
        for b in payload["viewpoints"]["network"]["buses"]
        if b["bus_type"] == "AUTOMOTIVE_ETHERNET"
    )
    assert eth_bus["modeling_stage"] == "physical"
    req_row = next(
        r for r in payload["traceability"]["requirements_matrix"] if r["req_id"] == "req:io"
    )
    assert "relations" in req_row
    assert "alloc:io_temp" in req_row["relations"]["direct"]

    # 4. ICD replaces Connector Pinouts with Hardware I/O Allocations and omits Harness column
    icd = render_icd_markdown(graph)
    assert "## 5. Hardware I/O Allocations" in icd
    assert "ECU Connector Pinouts" not in icd
    assert "| Harness |" not in icd

    # 5. SysML v2 emits hardware channels and io_allocations without harness_ref
    sysml = build_sysmlv2_elements(graph)
    assert any(e.get("channel") == "ai1" for e in sysml)
    for e in sysml:
        if e.get("@type") == "ConnectionUsage":
            assert "harness_ref" not in e

    # 6. ARXML round-trip preserves physical Ethernet ports, switches, and links
    arxml_paths = export_arxml(graph, tmp_path / "arxml_out")
    assert arxml_paths
    imp_out = tmp_path / "arxml_reimport"
    import_arxml(arxml_paths[0], imp_out)
    reimported = load_project(imp_out)
    assert reimported.errors == []
    assert len(reimported.ethernet_links) == len(graph.ethernet_links)
    assert any(e.ethernet_ports for e in reimported.ecus)
    assert any(e.ethernet_switches for e in reimported.ecus)


def test_canonical_zonal_ev_1_2_example_is_release_ready() -> None:
    from arction.core.readiness import assess_architecture
    from arction.core.resource_reports import build_resource_report
    from arction.core.slicer import slice_project_variant
    from arction.drc import Severity, create_default_engine

    example_dir = Path(__file__).parents[1] / "examples" / "zonal_ev_1_2"
    loaded = load_project(example_dir)
    assert loaded.errors == []
    sliced = slice_project_variant(loaded, "base_ev")
    graph, diags = build_graph(sliced)
    assert diags == []
    findings = create_default_engine(graph.config, plugins=False).run(graph)
    assert [f for f in findings if f.severity == Severity.ERROR] == []
    resources = build_resource_report(graph)
    assert resources["power"]["status"] == "passed"
    assert resources["hardware_io"]["status"] == "passed"
    readiness = assess_architecture(graph, "base_ev", resources=resources)
    assert readiness.blockers == ()
    payload = build_graph_json_payload(graph, variant="base_ev")
    assert payload["meta"]["project_schema_version"] == "1.2"
    assert payload["architecture_resources"]["power"]["status"] == "passed"
    assert "readiness" in payload
    assert payload["readiness"]["release_blockers"] == []
    keys = {row["key"] for row in payload["readiness"]["coverage"]}
    expected_keys = {
        "schema",
        "requirements",
        "functional_architecture",
        "physical_network",
        "power_architecture",
        "hardware_io",
    }
    assert expected_keys.issubset(keys)


def test_portal_data_bundles_extra_projects_with_primary_default(
    example_poc_dir: Path, tmp_path: Path
) -> None:
    import json

    from typer.testing import CliRunner

    from arction.cli import app
    from arction.exporters.graph_json import export_portal_data

    zonal_dir = Path(__file__).resolve().parents[1] / "examples" / "zonal_ev_1_2"
    out_dir = tmp_path / "portal"
    export_portal_data(
        zonal_dir,
        out_dir,
        max_tags=0,
        include_scale=False,
        extra_projects=[example_poc_dir],
    )
    manifest = json.loads((out_dir / "manifest.json").read_text(encoding="utf-8"))
    dataset_ids = {ds["id"] for ds in manifest["datasets"]}
    assert "zonal_ev_reference_schema_1_2" in dataset_ids
    assert "auto_headlight_poc" in dataset_ids
    assert manifest["default_snapshot_id"].startswith("zonal_ev_reference_schema_1_2:main:")

    cli_out = tmp_path / "portal_cli"
    res = CliRunner().invoke(
        app,
        [
            "portal-data",
            str(zonal_dir),
            "--extra",
            str(example_poc_dir),
            "--out",
            str(cli_out),
            "--max-tags",
            "0",
            "--no-include-scale",
        ],
    )
    assert res.exit_code == 0, res.output
    cli_manifest = json.loads((cli_out / "manifest.json").read_text(encoding="utf-8"))
    assert {ds["id"] for ds in cli_manifest["datasets"]} == dataset_ids
