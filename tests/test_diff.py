"""Tests for semantic diff, breaking-change detection, per-variant bus loads, and Git refs."""

from __future__ import annotations

import json
import shutil
import subprocess
from collections.abc import Callable
from pathlib import Path

from typer.testing import CliRunner

from arction.cli import app
from arction.core.diff import diff_architectures, render_diff_markdown

runner = CliRunner()


def _git(cwd: Path, *args: str) -> None:
    subprocess.run(["git", "-C", str(cwd), *args], check=True, capture_output=True, text=True)


def test_diff_detects_breaking_changes_safety_review_and_per_variant_bus_loads(
    example_poc_dir: Path,
    tmp_path: Path,
) -> None:
    base_dir = tmp_path / "base"
    head_dir = tmp_path / "head"
    shutil.copytree(example_poc_dir, base_dir)
    shutil.copytree(example_poc_dir, head_dir)

    # Mutate head: change ASIL_B signal scale (breaking + safety) and frame cycle_time_ms
    sig_file = head_dir / "interfaces" / "signals" / "body_signals.yaml"
    sig_file.write_text(
        sig_file.read_text(encoding="utf-8").replace("scale: 1.0", "scale: 0.5", 1),
        encoding="utf-8",
    )
    frm_file = head_dir / "interfaces" / "pdus_frames" / "body_can_fd.yaml"
    frm_file.write_text(
        frm_file.read_text(encoding="utf-8").replace("cycle_time_ms: 20", "cycle_time_ms: 10", 1),
        encoding="utf-8",
    )
    # Also mutate service method without bumping major_version
    svc_file = head_dir / "interfaces" / "services" / "lighting_service.yaml"
    svc_file.write_text(
        svc_file.read_text(encoding="utf-8").replace("name: accepted", "name: ok_flag", 1),
        encoding="utf-8",
    )

    report = diff_architectures(str(base_dir), str(head_dir))
    assert report.variants_evaluated == ["base_ev", "flagship_ev"]
    assert report.has_breaking_changes is True
    assert report.requires_safety_review is True
    assert "sig:body.ambient_light_lux" in report.safety_impacted_entities

    bc_kinds = {bc.kind for bc in report.breaking_changes}
    assert "SIGNAL_MUTATED" in bc_kinds
    assert "SERVICE_MAJOR_VERSION_UNBUMPED" in bc_kinds

    # Per-variant bus load deltas must report BOTH base_ev and flagship_ev separately
    front_deltas = [d for d in report.bus_load_deltas if d.bus_id == "bus:front_can"]
    assert {d.variant for d in front_deltas} == {"base_ev", "flagship_ev"}
    assert all(d.delta_pct > 0.0 for d in front_deltas)

    # Mermaid 2-hop subgraph rendered and Markdown report formatted cleanly
    assert "flowchart LR" in report.diff_subgraph_mermaid
    md = render_diff_markdown(report)
    assert "Safety-Relevant Entities Modified" in md
    assert "```mermaid" in md


def test_diff_qm_only_change_does_not_require_safety_review(
    example_poc_dir: Path,
    tmp_path: Path,
) -> None:
    base_dir = tmp_path / "base_qm"
    head_dir = tmp_path / "head_qm"
    shutil.copytree(example_poc_dir, base_dir)
    shutil.copytree(example_poc_dir, head_dir)

    sig_file = head_dir / "interfaces" / "signals" / "body_signals.yaml"
    sig_file.write_text(
        sig_file.read_text(encoding="utf-8").replace(
            "Comfort welcome light animation pattern selector.",
            "Updated QM comfort welcome animation description.",
        ),
        encoding="utf-8",
    )

    report = diff_architectures(str(base_dir), str(head_dir))
    assert report.requires_safety_review is False
    assert report.has_breaking_changes is False
    assert "sig:body.welcome_mode_cmd" in report.modified_entities


def test_diff_over_real_git_commits_via_cli(clone_poc: Callable[[], Path]) -> None:
    repo = clone_poc()
    _git(repo, "init", "-b", "main")
    _git(repo, "config", "user.email", "ci@arction.dev")
    _git(repo, "config", "user.name", "Arction CI")
    _git(repo, "add", ".")
    _git(repo, "commit", "-m", "Base architecture")

    # Change CAN ID (breaking + safety)
    frm_file = repo / "interfaces" / "pdus_frames" / "body_can_fd.yaml"
    frm_file.write_text(
        frm_file.read_text(encoding="utf-8").replace("can_id: 0x240", "can_id: 0x241"),
        encoding="utf-8",
    )
    _git(repo, "add", ".")
    _git(repo, "commit", "-m", "Change SensorCluster_01 CAN ID")

    res = runner.invoke(
        app,
        ["diff", "HEAD~1", "HEAD", "--repo", str(repo), "--format", "json"],
    )
    assert res.exit_code == 0, res.output
    payload = json.loads(res.output)
    assert payload["has_breaking_changes"] is True
    assert payload["requires_safety_review"] is True
    assert any(bc["kind"] == "FRAME_CAN_ID_CHANGED" for bc in payload["breaking_changes"])
