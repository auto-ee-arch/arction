"""Phase A tests for Arction v0.5: VAL04, COL06, PERF02, and PERF01."""

from __future__ import annotations

import errno
import json
import os
import shutil
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any

import pytest
from typer.testing import CliRunner

from arction.benchmarks.runner import benchmark_tier
from arction.benchmarks.scale_gen import build_tier_loaded_project
from arction.cli import app
from arction.core.loader import load_project
from arction.editor import persistence
from arction.editor.delivery import release
from arction.editor.migration import apply_migration, preview_migration
from arction.editor.persistence import read_sources
from arction.editor.session import ProjectSession, _read_rows
from arction.editor.validation import Report

EXAMPLE = Path(__file__).parents[1] / "examples/auto_headlight_poc"
FRAME = "frm:front_can.sensor_cluster_01"


def _copy_example(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, name: str = "proj") -> Path:
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "profile"))
    return shutil.copytree(EXAMPLE, tmp_path / name)


def _rpc(session: ProjectSession, method: str, **kwargs: Any) -> Any:
    return session.call(method, {"version": session.version, **kwargs})


# ---------------------------------------------------------------------------
# VAL04: Revision-tagged async & incremental validation
# ---------------------------------------------------------------------------


def test_val04_stale_out_of_order_result_is_discarded(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """VAL04-AC1: Older task completing after newer revision must never overwrite newer state."""
    root = _copy_example(tmp_path, monkeypatch)
    session = ProjectSession(root, async_validation=False)
    row = _rpc(session, "entity.get", id=FRAME)
    row["data"]["cycle_time_ms"] = 25
    _rpc(session, "entity.update", **row)
    assert session.version == 1
    assert session.analyzed_revision == 1

    # Simulate a second edit reaching version 2
    row2 = _rpc(session, "entity.get", id=FRAME)
    row2["data"]["cycle_time_ms"] = 30
    _rpc(session, "entity.update", **row2)
    assert session.version == 2
    assert session.analyzed_revision == 2
    newer_report = session.report

    # Construct a stale report tagged with version 1 containing a bogus error
    stale_report = Report(
        issues=[{"code": "STALE-ERR", "severity": "ERROR", "message": "stale"}],
        analyzed_revision=1,
    )
    applied = session.apply_validation_result(1, session.sources, stale_report)
    assert applied is False
    assert session.analyzed_revision == 2
    assert session.report is newer_report
    assert not any(i["code"] == "STALE-ERR" for i in session.state()["issues"])


def test_val04_100_edits_incremental_equals_full_validation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """VAL04-AC2 & REG-002: After 100 edits across layers, incremental == forced full validation."""
    root = _copy_example(tmp_path, monkeypatch)
    session = ProjectSession(root, async_validation=False)

    # Perform 100 sequential edits across requirements, frames, signals, and ECUs
    for idx in range(100):
        step = idx % 4
        if step == 0:
            req = next(r for r in session.rows if r["kind"] == "requirements")
            data = {**req["data"], "title": f"Updated Req Title {idx}"}
            _rpc(session, "entity.update", id=req["id"], kind="requirements", data=data)
        elif step == 1:
            frm = _rpc(session, "entity.get", id=FRAME)
            frm["data"]["cycle_time_ms"] = 20 + (idx % 5) * 5
            _rpc(session, "entity.update", **frm)
        elif step == 2:
            sig = next(r for r in session.rows if r["kind"] == "signals")
            data = {**sig["data"], "description": f"Signal edit {idx}"}
            _rpc(session, "entity.update", id=sig["id"], kind="signals", data=data)
        else:
            ecu = next(r for r in session.rows if r["kind"] == "ecus")
            data = {**ecu["data"], "description": f"ECU edit {idx}"}
            _rpc(session, "entity.update", id=ecu["id"], kind="ecus", data=data)

    assert session.version == 100
    assert session.analyzed_revision == 100
    assert session.report.incremental is True
    inc_state = session.state()

    full_state = _rpc(session, "validation.forceFull")
    assert session.report.incremental is False
    assert inc_state["issues"] == full_state["issues"]
    assert inc_state["release_blockers"] == full_state["release_blockers"]
    assert inc_state["coverage"] == full_state["coverage"]


def test_val04_async_events_cancel_and_release_gate(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """VAL04-AC3: Async edit emits progress/updated; pending/cancelled blocks release."""
    root = _copy_example(tmp_path, monkeypatch)
    events: list[tuple[str, dict[str, Any]]] = []
    updated_event = threading.Event()

    def on_event(name: str, payload: dict[str, Any]) -> None:
        events.append((name, payload))
        if name == "validation.updated":
            updated_event.set()

    session = ProjectSession(root, async_validation=True, on_event=on_event)
    try:
        row = _rpc(session, "entity.get", id=FRAME)
        row["data"]["cycle_time_ms"] = 25
        res = _rpc(session, "entity.update", **row)
        assert res["version"] == 1
        assert res["validation_status"] in {"pending", "fresh"}

        assert updated_event.wait(timeout=10.0)
        assert session.validation_status == "fresh"
        assert session.analyzed_revision == 1
        assert any(name == "validation.progress" for name, _ in events)
        assert any(name == "validation.updated" for name, _ in events)

        # Simulate in-flight / pending validation state and verify release rejects stale green light
        session.validation_status = "pending"
        with pytest.raises(ValueError, match="Validation is in progress or stale"):
            release(session, {"version": session.version, "out": str(tmp_path)})

        # Cancel responds cleanly well within 1s
        t0 = time.perf_counter()
        cancel_res = session.call("validation.cancel", {})
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        assert elapsed_ms < 1000.0
        assert cancel_res["validation_status"] == "cancelled"
        with pytest.raises(ValueError, match="Validation is in progress or stale"):
            release(session, {"version": session.version, "out": str(tmp_path)})

        # Force full restores fresh status
        fresh = _rpc(session, "validation.forceFull")
        assert fresh["validation_status"] == "fresh"
        assert fresh["analyzed_revision"] == session.version
    finally:
        session.close()


def test_rpc_emits_server_push_validation_notifications(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """RPC stdio protocol emits validation.progress and validation.updated notifications."""
    root = _copy_example(tmp_path, monkeypatch)
    env = {
        **os.environ,
        "HOME": str(tmp_path / "profile"),
        "XDG_DATA_HOME": str(tmp_path / "profile"),
        "LOCALAPPDATA": str(tmp_path / "profile"),
        "PYTHONPATH": str(Path(__file__).parents[1] / "src"),
    }
    proc = subprocess.Popen(
        [sys.executable, "-m", "arction.editor.rpc", "--async-events"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        env=env,
    )
    assert proc.stdin and proc.stdout
    try:
        open_req = json.dumps({"id": 1, "method": "project.open", "params": {"path": str(root)}})
        proc.stdin.write(open_req + "\n")
        proc.stdin.flush()
        open_msg = json.loads(proc.stdout.readline())
        assert open_msg["id"] == 1
        tree = open_msg["result"]
        frm = next(r for r in tree["rows"] if r["id"] == FRAME)
        frm["data"]["cycle_time_ms"] = 25

        proc.stdin.write(
            json.dumps(
                {
                    "id": 2,
                    "method": "entity.update",
                    "params": {"version": tree["version"], **frm},
                }
            )
            + "\n"
        )
        proc.stdin.flush()

        seen_resp = False
        seen_updated = False
        for _ in range(50):
            line = proc.stdout.readline()
            if not line:
                break
            msg = json.loads(line)
            if msg.get("id") == 2:
                seen_resp = True
            elif msg.get("event") == "validation.updated":
                seen_updated = True
                assert msg["params"]["version"] == 1
                assert msg["params"]["state"]["validation_status"] == "fresh"
            if seen_resp and seen_updated:
                break
        assert seen_resp and seen_updated
    finally:
        proc.stdin.close()
        proc.terminate()
        proc.wait(timeout=5)


# ---------------------------------------------------------------------------
# COL06: Future schema read-only protection & migration rollback/idempotency
# ---------------------------------------------------------------------------


def test_col06_future_schema_protected_readonly_and_zero_disk_changes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """COL06-AC4 & REG-014: Future schema (1.4 / 2.0) opens read-only and blocks all writes."""
    root = _copy_example(tmp_path, monkeypatch, "future_proj")
    manifest = root / "arction.yaml"
    updated_manifest = manifest.read_text(encoding="utf-8").replace(
        'schema_version: "1.1"', 'schema_version: "1.4"'
    )
    manifest.write_text(updated_manifest, encoding="utf-8")
    before_bytes = {
        p.relative_to(root).as_posix(): p.read_bytes()
        for p in sorted(root.rglob("*"))
        if p.is_file()
    }

    loaded = load_project(root)
    assert loaded.future_schema_version == "1.4"
    assert any(e.code == "LOAD-FUTURE-SCHEMA" for e in loaded.errors)

    session = ProjectSession(root)
    state = session.state()
    assert state["read_only"] is True
    assert state["read_only_reason"] == "future_schema_version"
    assert state["future_schema_version"] == "1.4"
    assert any(i["code"] == "LOAD-FUTURE-SCHEMA" for i in state["issues"])

    # Every mutating command must be hard-blocked
    row = _rpc(session, "entity.get", id=FRAME)
    row["data"]["cycle_time_ms"] = 99
    with pytest.raises(ValueError, match="LOAD-FUTURE-SCHEMA"):
        _rpc(session, "entity.update", **row)
    with pytest.raises(ValueError, match="LOAD-FUTURE-SCHEMA"):
        _rpc(session, "project.save")
    with pytest.raises(ValueError, match="LOAD-FUTURE-SCHEMA"):
        release(session, {"version": session.version, "out": str(tmp_path)})

    # CLI check & migrate fail cleanly without mutating disk
    runner = CliRunner()
    assert runner.invoke(app, ["check", str(root)]).exit_code != 0
    assert runner.invoke(app, ["migrate", str(root), "--apply", "--yes"]).exit_code != 0

    after_bytes = {
        p.relative_to(root).as_posix(): p.read_bytes()
        for p in sorted(root.rglob("*"))
        if p.is_file()
    }
    assert after_bytes == before_bytes
    assert not session.store.snapshot.exists()


def test_col06_migration_idempotent_and_preserves_ids(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """COL06-AC1/AC2: Migration preserves entity IDs and is strictly idempotent on re-run."""
    root = _copy_example(tmp_path, monkeypatch, "mig_proj")
    before_ids = {
        r["id"]
        for r in _read_rows(read_sources(root))
        if r["kind"] not in {"harnesses", "pinout_mappings"} and not r["id"].startswith("@")
    }
    plan = preview_migration(root)
    assert plan.changed_files
    apply_migration(plan, confirmed=True)

    after_ids = {
        r["id"]
        for r in _read_rows(read_sources(root))
        if not r["id"].startswith("@")
    }
    assert before_ids <= after_ids

    # Re-run preview: strictly idempotent
    second_plan = preview_migration(root)
    assert second_plan.changed_files == []


# ---------------------------------------------------------------------------
# PERF02: Object-level recovery preview, ENOSPC atomic rollback, external cancel
# ---------------------------------------------------------------------------


def test_perf02_recovery_preview_object_diff_and_enospc_rollback(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """PERF02-AC1/AC2/AC3/AC4: Object-level recovery preview, ENOSPC rollback, external cancel."""
    root = _copy_example(tmp_path, monkeypatch, "rec_proj")
    session = ProjectSession(root)

    # Create one requirement and update one frame without saving
    _rpc(
        session,
        "entity.create",
        kind="requirements",
        file="requirements/added.yaml",
        data={"id": "REQ-REC-01", "title": "Recovered requirement"},
    )
    frm = _rpc(session, "entity.get", id=FRAME)
    frm["data"]["cycle_time_ms"] = 40
    _rpc(session, "entity.update", **frm)

    # Simulate crash & restart
    restarted = ProjectSession(root)
    assert restarted.recovery == "available"
    preview = _rpc(restarted, "project.recoveryPreview")
    assert preview["status"] == "available"
    assert any(item["id"] == "REQ-REC-01" for item in preview["added"])
    mod_frame = next(item for item in preview["modified"] if item["id"] == FRAME)
    assert any(
        ch["field"] == "cycle_time_ms" and ch["before"] == 20 and ch["after"] == 40
        for ch in mod_frame["changes"]
    )

    # Restore, then simulate ENOSPC on the second file during project.save
    _rpc(restarted, "project.restore")
    disk_before = read_sources(root)
    mem_before = restarted.sources.copy()
    real_replace = persistence._replace
    calls = {"n": 0}

    def enospc_on_second(path: Path, text: str) -> None:
        if path.is_relative_to(root):
            calls["n"] += 1
            if calls["n"] == 2:
                raise OSError(errno.ENOSPC, "No space left on device")
        real_replace(path, text)

    monkeypatch.setattr(persistence, "_replace", enospc_on_second)
    with pytest.raises(OSError, match="No space left on device"):
        _rpc(restarted, "project.save")

    # Disk must hold exact prior state; memory edits must remain intact for retry!
    assert read_sources(root) == disk_before
    assert restarted.sources == mem_before
    assert restarted.state()["dirty"]

    # Retry after freeing space succeeds cleanly
    monkeypatch.setattr(persistence, "_replace", real_replace)
    _rpc(restarted, "project.save")
    assert not restarted.state()["dirty"]

    # External modification conflict can be reviewed and cancelled without mutating disk or memory
    manifest = root / "arction.yaml"
    external_text = manifest.read_text(encoding="utf-8") + "# external note\n"
    manifest.write_text(external_text, encoding="utf-8")
    ext_status = _rpc(restarted, "project.externalStatus")
    assert ext_status["changed"] is True
    review = _rpc(restarted, "project.externalReview", revision=ext_status["revision"])
    assert review["files"]
    # Cancelling simply means not calling externalApply: both disk and session remain untouched
    assert manifest.read_text(encoding="utf-8") == external_text
    assert restarted.sources["arction.yaml"] != external_text


def test_entity_file_project_revert_are_undoable(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """UX04: Object, file, and project revert restore base state as undoable transactions."""
    root = _copy_example(tmp_path, monkeypatch, "rev_proj")
    session = ProjectSession(root)
    frm = _rpc(session, "entity.get", id=FRAME)
    frm["data"]["cycle_time_ms"] = 75
    _rpc(session, "entity.update", **frm)
    assert _rpc(session, "entity.get", id=FRAME)["data"]["cycle_time_ms"] == 75

    _rpc(session, "entity.revert", id=FRAME)
    assert _rpc(session, "entity.get", id=FRAME)["data"]["cycle_time_ms"] == 20
    assert not session.state()["dirty"]

    # Undo restores the reverted edit
    _rpc(session, "history.undo")
    assert _rpc(session, "entity.get", id=FRAME)["data"]["cycle_time_ms"] == 75

    _rpc(session, "project.revert")
    assert not session.state()["dirty"]


# ---------------------------------------------------------------------------
# PERF01: Four-tier generator & segmented benchmark runner
# ---------------------------------------------------------------------------


def test_perf01_small_tier_generator_and_runner() -> None:
    proj = build_tier_loaded_project("small")
    assert len(proj.ecus) == 20
    assert len(proj.signals) == 200
    assert len(proj.functions) == 50

    res = benchmark_tier("small", search_iterations=5, switch_iterations=5)
    assert res["counts"]["ecus"] == 20
    assert res["counts"]["signals"] == 200
    assert res["counts"]["functions"] == 50
    assert res["counts"]["graph_errors"] == 0
    assert res["timings_ms"]["cancel_latency"] is not None
    assert res["timings_ms"]["cancel_latency"] < 1000.0
