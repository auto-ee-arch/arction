"""Schema 1.2 draft reports must not accidentally authorize architecture release."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from typer.testing import CliRunner

from arction.analysis.traceability import build_requirement_trace_index
from arction.cli import app
from arction.core.graph import build_graph
from arction.core.loader import load_project
from arction.editor.validation import validate


def test_empty_draft_can_be_compiled_without_passing_release(tmp_path: Path) -> None:
    config = "project_name: Draft\nschema_version: '1.2'\ndesign_scope: vehicle\n"
    (tmp_path / "arction.yaml").write_text(config, encoding="utf-8")
    report = validate(tmp_path, {"arction.yaml": config})
    assert "" in report.graphs
    release_blockers = {row["code"] for row in report.release_blockers}
    assert "RELEASE-REQUIREMENTS" in release_blockers
    assert "DESIGN-EMPTY" not in {issue["code"] for issue in report.issues}
    assert "power" in report.resources[""]

    runner = CliRunner()
    response = runner.invoke(app, ["architecture-report", str(tmp_path)])
    assert response.exit_code == 0, response.output
    first, = json.loads(response.output)
    assert any(row["key"] == "requirements" for row in first["release_blockers"])
    destination = tmp_path / "bundle"
    response = runner.invoke(app, ["build", str(tmp_path), "--out", str(destination)])
    assert response.exit_code != 0
    assert not destination.exists()


def test_invalid_sources_emit_blocked_coverage_not_success(tmp_path: Path) -> None:
    report = validate(tmp_path, {"arction.yaml": "schema_version: ["})
    assert not report.graphs
    assert {"failed", "blocked"} == {item["status"] for item in report.coverage}
    assert report.release_blockers[0]["severity"] == "ERROR"


def test_native_authoring_does_not_expose_legacy_pinout_or_harness(tmp_path: Path) -> None:
    from arction.editor.session import ProjectSession

    project = tmp_path / "draft"
    project.mkdir()
    (project / "arction.yaml").write_text(
        "project_name: Draft\nschema_version: '1.2'\n", encoding="utf-8",
    )
    session = ProjectSession(project)
    tree = session.call("project.getTree", {"version": 0})
    assert "pinout_mappings" not in tree["layers"]
    assert "harnesses" not in tree["layers"]
    assert "connectors" not in tree["schemas"]["topology"]["$defs"]["ECU"]["properties"]


def _write_chain_project(
    root: Path, *, schema: str, design_scope: str, explicit_ref: bool,
) -> dict[str, str]:
    sources = {
        "arction.yaml": f"""
project_name: Pilot
schema_version: '{schema}'
{design_scope}
architecture_scope:
  software_deployment: optional
  communication_architecture: optional
  physical_network: optional
""",
        "requirements/lights.yaml": """
requirements:
- {id: 'req:external_lights', title: Exterior lights}
""",
        "interfaces/lights.yaml": """
signals:
- {id: 'sig:lights', name: Lights, datatype: bool, bit_length: 1}
""",
        "functional/lights.yaml": f"""
logical_components:
- id: comp:sensor
  name: Sensor
  outputs:
  - {{name: switch, interface_ref: 'sig:lights'}}
- id: comp:lamp
  name: Lamp
  inputs:
  - {{name: switch, interface_ref: 'sig:lights'}}
functional_chains:
- id: fc:lights
  name: Lighting
  e2e_latency_budget_ms: 10
  safety_goal_ref: req:external_lights
  req_refs: {["req:external_lights"] if explicit_ref else []}
  steps:
  - {{from: comp:sensor.out.switch, to: comp:lamp.in.switch, interface: 'sig:lights'}}
""",
    }
    for name, content in sources.items():
        path = root / name
        path.parent.mkdir(exist_ok=True)
        path.write_text(content, encoding="utf-8")
    return sources


@pytest.mark.parametrize(
    ("explicit_ref", "scope", "expected_blocker"),
    [(True, "design_scope: vehicle", False), (False, "", True)],
)
def test_schema_12_chain_trace_release_coverage(
    tmp_path: Path, explicit_ref: bool, scope: str, expected_blocker: bool,
) -> None:
    sources = _write_chain_project(
        tmp_path, schema="1.2", design_scope=scope, explicit_ref=explicit_ref,
    )
    report = validate(tmp_path, sources)
    assert "" in report.graphs, report.issues
    trace = build_requirement_trace_index(report.graphs[""])["req:external_lights"]
    assert bool(trace.direct) is explicit_ref
    assert any(
        item["id"] == "req:external_lights" for item in report.release_blockers
    ) is expected_blocker

    result = CliRunner().invoke(app, ["architecture-report", str(tmp_path)])
    assert result.exit_code == 0, result.output
    first, = json.loads(result.output)
    assert any(
        row["refs"] == ["req:external_lights"] for row in first["release_blockers"]
    ) is expected_blocker


def test_schema_11_keeps_legacy_function_or_component_expectation(tmp_path: Path) -> None:
    sources = _write_chain_project(
        tmp_path, schema="1.1", design_scope="design_scope: vehicle", explicit_ref=True,
    )
    _, diagnostics = build_graph(load_project(tmp_path, sources=sources))
    assert any(item.code == "DESIGN-REQUIREMENT" for item in diagnostics)
