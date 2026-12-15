"""Schema 1.2 draft reports must not accidentally authorize architecture release."""

from __future__ import annotations

import json
from pathlib import Path

from typer.testing import CliRunner

from arction.cli import app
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
