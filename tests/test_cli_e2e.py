"""End-to-end Phase 0 CLI acceptance tests."""

from __future__ import annotations

from collections.abc import Callable
from pathlib import Path

import cantools
from typer.testing import CliRunner

from arction.cli import app

runner = CliRunner()


def test_phase0_acceptance_loop_bit_overlap_fail_then_fix(
    clone_poc: Callable[[], Path],
    tmp_path: Path,
) -> None:
    """Phase 0 Acceptance Criteria:
    1. Valid POC passes `arction check` and `arction drc`.
    2. Introducing an intentional signal bit overlap fails `arction drc` with DRC-NET-001.
    3. Fixing it passes DRC, exports a cantools-loadable .dbc, and renders Mermaid diagrams.
    """
    poc = clone_poc()

    # 1. Clean check & DRC
    res_check = runner.invoke(app, ["check", str(poc)])
    assert res_check.exit_code == 0, res_check.output
    assert "OK" in res_check.output

    res_drc = runner.invoke(app, ["drc", str(poc)])
    assert res_drc.exit_code == 0, res_drc.output
    assert "DRC PASSED" in res_drc.output

    # 2. Introduce intentional bit overlap
    frame_file = poc / "interfaces" / "pdus_frames" / "body_can_fd.yaml"
    original = frame_file.read_text(encoding="utf-8")
    broken = original.replace(
        "signal_ref: sig:body.ambient_light_lux\n        start_bit: 11",
        "signal_ref: sig:body.ambient_light_lux\n        start_bit: 7",
    )
    frame_file.write_text(broken, encoding="utf-8")

    res_fail = runner.invoke(app, ["drc", str(poc)])
    assert res_fail.exit_code == 1
    assert "DRC-NET-001" in res_fail.output

    res_export_blocked = runner.invoke(
        app, ["export", str(poc), "--format", "dbc", "--out", str(tmp_path / "blocked")]
    )
    assert res_export_blocked.exit_code == 1

    # 3. Restore valid layout and verify DBC + Mermaid + JSON Schema exports
    frame_file.write_text(original, encoding="utf-8")

    dbc_out = tmp_path / "dbc"
    res_export = runner.invoke(app, ["export", str(poc), "--format", "dbc", "--out", str(dbc_out)])
    assert res_export.exit_code == 0, res_export.output
    dbc_file = dbc_out / "front_can.dbc"
    assert dbc_file.is_file()
    db = cantools.database.load_file(dbc_file)
    assert len(db.messages) == 3
    assert (dbc_out / "rear_can.dbc").is_file()

    mmd_out = tmp_path / "diagrams"
    res_diag = runner.invoke(
        app,
        ["diagram", str(poc), "--format", "mermaid", "--view", "all", "--out", str(mmd_out)],
    )
    assert res_diag.exit_code == 0, res_diag.output
    assert (mmd_out / "topology.mmd").is_file()
    assert (mmd_out / "functional.mmd").is_file()

    schema_out = tmp_path / "schema"
    res_schema = runner.invoke(app, ["schema", "--out-dir", str(schema_out)])
    assert res_schema.exit_code == 0, res_schema.output
    assert (schema_out / "interfaces.schema.json").is_file()
