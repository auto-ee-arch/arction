"""Hierarchy, variant and release checks for requirements-driven designs."""

from itertools import pairwise
from pathlib import Path

import pytest
from typer.testing import CliRunner

from arction.analysis.traceability import build_trace_matrix
from arction.cli import app
from arction.core.graph import build_graph
from arction.core.loader import load_project
from arction.core.slicer import slice_ecu_graph, slice_project_variant
from arction.exporters.graph_json import build_graph_json_payload
from arction.exporters.icd import render_icd_markdown
from arction.exporters.sysmlv2 import (
    build_sysmlv2_elements,
    render_sysmlv2_textual,
    validate_sysml_json,
)

PROJECT = {
    "arction.yaml": "project_name: Pilot\ndesign_scope: vehicle",
    "requirements/headlights.yaml": """
requirements:
- {id: 'req:lights', title: Exterior lighting, kind: Vehicle}
- {id: 'req:auto', title: Automatic headlights, kind: Customer, parent_ref: 'req:lights'}
""",
    "functional/headlights.yaml": """
functions:
- {id: 'fn:lights', name: Lighting, req_refs: ['req:auto']}
- id: fn:lights.decide
  name: Decide
  parent_ref: fn:lights
  component_refs: ['comp:controller']
logical_components:
- {id: 'comp:controller', name: Controller}
""",
    "topology/ecus.yaml": """
ecus:
- id: ecu:front
  name: Front
  ecu_type: ZONAL
  asil_capability: QM
  os_platform: BAREMETAL
""",
    "deployment/deploy.yaml": """
software_allocations:
- {id: 'alloc:front', component_ref: 'comp:controller', ecu_ref: 'ecu:front'}
""",
    "variants/trims.yaml": """
variants:
- {id: base, name: Base}
- {id: premium, name: Premium}
""",
}


def test_load_hierarchy_and_check_closure(tmp_path: Path) -> None:
    project = load_project(tmp_path, sources=PROJECT)
    assert not project.errors
    graph, errors = build_graph(project)
    assert not errors
    assert graph.requirements["req:auto"].kind == "Customer"
    assert graph.nx_graph.has_edge("req:auto", "req:lights")
    assert graph.nx_graph.has_edge("fn:lights", "req:auto")
    assert graph.nx_graph.has_edge("fn:lights.decide", "fn:lights")
    assert graph.nx_graph.has_edge("comp:controller", "fn:lights.decide")
    assert graph.locations["fn:lights.decide"].file == "functional/headlights.yaml"
    graph, errors = build_graph(slice_project_variant(project, "premium"))
    assert not errors
    assert graph.functions["fn:lights.decide"].component_refs == ["comp:controller"]
    supplier = slice_ecu_graph(graph, "ecu:front")
    assert supplier.config.design_scope is None
    assert "comp:controller" in supplier.components
    assert set(supplier.functions) == {"fn:lights.decide"}
    assert supplier.functions["fn:lights.decide"].parent_ref is None
    assert supplier.functions["fn:lights.decide"].req_refs == ["req:auto"]
    assert supplier.requirements["req:auto"].parent_ref is None


@pytest.mark.parametrize(
    ("before", "after", "code", "owner"),
    [
        ("kind: Vehicle", "parent_ref: 'req:auto'", "GRAPH-CYCLE", "req:lights"),
        (
            "parent_ref: fn:lights",
            "parent_ref: fn:lights.decide",
            "GRAPH-CYCLE",
            "fn:lights.decide",
        ),
        ("parent_ref: fn:lights", "parent_ref: fn:missing", "GRAPH-REF", "fn:lights.decide"),
        ("parent_ref: 'req:lights'", "parent_ref: 'req:x'", "GRAPH-REF", "req:auto"),
        (
            "component_refs: ['comp:controller']",
            "component_refs: ['comp:x']",
            "GRAPH-REF",
            "fn:lights.decide",
        ),
        ("req_refs: ['req:auto']", "req_refs: []", "DESIGN-REQUIREMENT", "req:auto"),
        ("req_refs: ['req:auto']", "req_refs: []", "DESIGN-TRACE", "fn:lights"),
        ("component_refs: ['comp:controller']", "", "DESIGN-FUNCTION", "fn:lights.decide"),
        ("component_refs: ['comp:controller']", "", "DESIGN-TRACE", "comp:controller"),
        ("id: fn:lights.decide", "id: fn:lights", "GRAPH-DUP-ID", "fn:lights"),
    ],
)
def test_graph_diagnostics(tmp_path: Path, before: str, after: str, code: str, owner: str) -> None:
    sources = {k: v.replace(before, after) for k, v in PROJECT.items()}
    project = load_project(tmp_path, sources=sources)
    assert not project.errors
    _, errors = build_graph(project)
    assert any(e.code == code and e.entity_id == owner and e.location for e in errors)


def test_checks_are_variant_specific(tmp_path: Path) -> None:
    sources = dict(PROJECT)
    key = "functional/headlights.yaml"
    sources[key] = sources[key].replace("name: Controller", "name: Controller, variants: [base]")
    project = load_project(tmp_path, sources=sources)
    assert not build_graph(project)[1]
    assert not build_graph(slice_project_variant(project, "base"))[1]
    _, errors = build_graph(slice_project_variant(project, "premium"))
    assert [d.code for d in errors] == ["DESIGN-FUNCTION"]


def test_empty_design_blocks_release_without_affecting_legacy_projects(tmp_path: Path) -> None:
    path = tmp_path / "arction.yaml"
    path.write_text(PROJECT[path.name], encoding="utf-8")
    assert [d.code for d in build_graph(load_project(tmp_path))[1]] == ["DESIGN-EMPTY"]
    out = tmp_path / "release"
    result = CliRunner().invoke(app, ["build", str(tmp_path), "--out", str(out)])
    assert result.exit_code == 1
    assert not (out / "manifest.sha256").exists()
    path.write_text("project_name: Legacy", encoding="utf-8")
    assert not build_graph(load_project(tmp_path))[1]


def test_deployment_check(tmp_path: Path) -> None:
    incomplete = {k: v for k, v in PROJECT.items() if not k.startswith("deployment/")}
    _, errors = build_graph(load_project(tmp_path, sources=incomplete))
    assert [(e.code, e.entity_id) for e in errors] == [("DESIGN-DEPLOYMENT", "comp:controller")]


def test_traceability_from_requirement_to_deployment(tmp_path: Path) -> None:
    project = load_project(tmp_path, sources=PROJECT)
    graph, errors = build_graph(project)
    assert not errors

    trace = build_trace_matrix(graph)
    assert not trace.coverage.unlinked_requirements
    assert not trace.coverage.untraced_elements
    for row in trace.requirements:
        assert set(row.elements) == {
            "fn:lights",
            "fn:lights.decide",
            "comp:controller",
            "alloc:front",
            "ecu:front",
        }

    payload = build_graph_json_payload(graph)
    assert payload["meta"]["counts"]["functions"] == 2
    assert payload["entities"]["req:auto"]["summary"]["parent_ref"] == "req:lights"
    assert payload["entities"]["fn:lights.decide"]["summary"]["parent_ref"] == "fn:lights"
    path = [
        "req:lights",
        "req:auto",
        "fn:lights",
        "fn:lights.decide",
        "comp:controller",
        "alloc:front",
        "ecu:front",
    ]
    links = payload["traceability"]
    for source, target in pairwise(path):
        assert target in links["forward"][source]
        assert source in links["backward"][target]

    assert "fn:lights.decide" in render_icd_markdown(graph)
    elements = build_sysmlv2_elements(graph)
    assert not validate_sysml_json(elements)
    assert any(e.get("parentFunction") for e in elements)
    assert any(e.get("parentRequirement") for e in elements)
    assert "allocate fn_lights_decide to controller;" in render_sysmlv2_textual(graph)
