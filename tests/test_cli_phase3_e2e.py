"""Stage 4 E2E CLI tests: all Phase 3 commands + byte-identical build determinism."""

from __future__ import annotations

import json
from pathlib import Path

from typer.testing import CliRunner

from arction.cli import app

runner = CliRunner()


def test_phase3_cli_end_to_end_and_determinism(tmp_path: Path, example_poc_dir: Path) -> None:
    # 1. check & drc --strict --all-variants pass with 0 errors on extended example
    res_chk = runner.invoke(app, ["check", str(example_poc_dir), "--all-variants"])
    assert res_chk.exit_code == 0, res_chk.output

    res_drc = runner.invoke(app, ["drc", str(example_poc_dir), "--strict", "--all-variants"])
    assert res_drc.exit_code == 0, res_drc.output

    # 2. analyze latency
    lat_out = tmp_path / "latency.json"
    res_lat = runner.invoke(
        app,
        [
            "analyze",
            "latency",
            str(example_poc_dir),
            "--variant",
            "flagship_ev",
            "-f",
            "json",
            "-o",
            str(lat_out),
        ],
    )
    assert res_lat.exit_code == 0, res_lat.output
    lat_data = json.loads(lat_out.read_text(encoding="utf-8"))
    assert all(c["within_budget"] for c in lat_data["chains"])

    # 3. safety fmea, fta, impact (efuse_04 LOST vs efuse_01 DEGRADED via pwr:pdc_backup)
    res_fmea = runner.invoke(
        app, ["safety", "fmea", str(example_poc_dir), "-o", str(tmp_path / "safety")]
    )
    assert res_fmea.exit_code == 0, res_fmea.output
    assert (tmp_path / "safety" / "fmea.csv").is_file()

    res_fta = runner.invoke(
        app, ["safety", "fta", str(example_poc_dir), "--chain", "fc:lighting.auto_headlight"]
    )
    assert res_fta.exit_code == 0, res_fta.output
    assert "flowchart TD" in res_fta.output

    res_imp4 = runner.invoke(
        app,
        [
            "safety",
            "impact",
            str(example_poc_dir),
            "pwr:pdc_main.efuse_04",
            "--min-asil",
            "ASIL_B",
            "-f",
            "json",
        ],
    )
    assert res_imp4.exit_code == 0, res_imp4.output
    imp4 = json.loads(res_imp4.output)
    assert imp4[0]["affected_chains"][0]["impact"] == "LOST"

    res_imp1 = runner.invoke(
        app,
        [
            "safety",
            "impact",
            str(example_poc_dir),
            "pwr:pdc_main.efuse_01",
            "--min-asil",
            "ASIL_B",
            "-f",
            "json",
        ],
    )
    assert res_imp1.exit_code == 0, res_imp1.output
    imp1 = json.loads(res_imp1.output)
    assert all(c["impact"] == "DEGRADED" for c in imp1[0]["affected_chains"])

    # 4. export sysmlv2 & harness + diagram --view behavior
    res_sys = runner.invoke(
        app, ["export", str(example_poc_dir), "-f", "sysmlv2", "-o", str(tmp_path / "sysml")]
    )
    assert res_sys.exit_code == 0, res_sys.output
    assert (tmp_path / "sysml" / "model.sysml").is_file()

    res_hrn = runner.invoke(
        app, ["export", str(example_poc_dir), "-f", "harness", "-o", str(tmp_path / "hrn")]
    )
    assert res_hrn.exit_code == 0, res_hrn.output
    assert (tmp_path / "hrn" / "harness.kbl").is_file()

    res_beh = runner.invoke(
        app, ["diagram", str(example_poc_dir), "--view", "behavior", "-o", str(tmp_path / "diag")]
    )
    assert res_beh.exit_code == 0, res_beh.output
    assert list((tmp_path / "diag").glob("behavior_*.mmd"))

    # 5. build --all-variants twice -> byte-identical determinism!
    b1 = tmp_path / "b1"
    b2 = tmp_path / "b2"
    r_b1 = runner.invoke(app, ["build", str(example_poc_dir), "--all-variants", "-o", str(b1)])
    r_b2 = runner.invoke(app, ["build", str(example_poc_dir), "--all-variants", "-o", str(b2)])
    assert r_b1.exit_code == 0, r_b1.output
    assert r_b2.exit_code == 0, r_b2.output
    files1 = sorted(p.relative_to(b1) for p in b1.rglob("*") if p.is_file())
    files2 = sorted(p.relative_to(b2) for p in b2.rglob("*") if p.is_file())
    assert files1 == files2
    for rel in files1:
        assert (b1 / rel).read_bytes() == (b2 / rel).read_bytes(), f"Non-deterministic file: {rel}"

    # 6. trace + offline alm verify & alm push
    res_trace = runner.invoke(
        app,
        ["trace", str(example_poc_dir), "--bundle", str(b1 / "flagship_ev"), "-f", "json"],
    )
    assert res_trace.exit_code == 0, res_trace.output
    assert json.loads(res_trace.output)["coverage"]["linked_requirements"] == 4

    res_alm_v = runner.invoke(app, ["alm", "verify", str(example_poc_dir), "--strict"])
    assert res_alm_v.exit_code == 0, res_alm_v.output

    res_alm_p = runner.invoke(
        app,
        [
            "alm",
            "push",
            str(example_poc_dir),
            "--tag",
            "v0.3.0-e2e",
            "--bundle",
            str(b1),
            "--out",
            str(tmp_path / "alm_out"),
        ],
    )
    assert res_alm_p.exit_code == 0, res_alm_p.output
    assert (tmp_path / "alm_out" / "alm_push_v0.3.0-e2e.json").is_file()
