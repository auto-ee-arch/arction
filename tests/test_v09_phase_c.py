"""Arction v0.9 Phase C tests: COL05 ci-validate, COL02-GH pr-summary/provenance, COL04-SDK."""

from __future__ import annotations

import json
import os
import shutil
from pathlib import Path

import pytest
from typer.testing import CliRunner

from arction.cli import app
from arction.core.ci_validate import (
    EXIT_INPUT_ERROR,
    EXIT_OK,
    EXIT_VALIDATION_FAILED,
    run_ci_validate,
)
from arction.core.graph import build_graph
from arction.core.loader import load_project
from arction.core.pr_summary import build_pr_summary
from arction.editor.persistence import Store, read_sources
from arction.editor.session import ProjectSession
from arction.exporters.bundle import build_variant_bundle
from arction.sdk import (
    API_VERSION,
    ArctionWorkspace,
    BatchRollbackError,
    ReadOnlyBaselineError,
    StaleRevisionError,
)

runner = CliRunner()
EXAMPLE1_DIR = Path("/ee-arch-example1")


def _write(root: Path, rel: str, content: str) -> None:
    target = root / rel
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(content.lstrip("\n"), encoding="utf-8")


def _valid_multi_variant_project(root: Path, *, break_high_variant: bool = False) -> Path:
    _write(
        root,
        "arction.yaml",
        """
project_name: CiSdkDemo
schema_version: '1.6'
default_variant: base
release_policy:
  maturity_stage: concept
""",
    )
    _write(
        root,
        "variants/variants.yaml",
        """
features:
  - id: adas
    type: bool
    default: false
variants:
  - id: base
    name: Base
    features:
      adas: false
  - id: high
    name: High
    features:
      adas: true
""",
    )
    _write(
        root,
        "requirements/reqs.yaml",
        """
requirements:
  - id: REQ-SYS-1
    title: System Control
    asil: ASIL_B
""",
    )
    _write(
        root,
        "functional/fn.yaml",
        """
functions:
  - id: fn:ctrl
    name: Control
    asil: ASIL_B
    req_refs: [REQ-SYS-1]
    component_refs: [comp:ctrl]
logical_components:
  - id: comp:ctrl
    name: Controller
    asil: ASIL_B
    req_refs: [REQ-SYS-1]
""",
    )
    ecu_extra = ""
    alloc_extra = ""
    if break_high_variant:
        # Allocate ASIL_B component on QM ECU in `high` variant -> DRC-SAF-001 failure in `high`
        ecu_extra = """
  - id: ecu:adas_qm
    name: ADAS QM Box
    ecu_type: DOMAIN
    asil_capability: QM
    os_platform: LINUX
    variants: [adas]
"""
        alloc_extra = """
  - id: alloc:adas_bad
    name: Bad ASIL Alloc
    component_ref: comp:ctrl
    ecu_ref: ecu:adas_qm
    variants: [adas]
"""
    _write(
        root,
        "topology/hw.yaml",
        f"""
ecus:
  - id: ecu:main
    name: Main ECU
    ecu_type: CENTRAL_COMPUTE
    asil_capability: ASIL_D
    os_platform: AUTOSAR_AP
{ecu_extra}
""",
    )
    _write(
        root,
        "deployment/deploy.yaml",
        f"""
software_allocations:
  - id: alloc:ctrl
    name: Main Alloc
    component_ref: comp:ctrl
    ecu_ref: ecu:main
{alloc_extra}
""",
    )
    return root


# --------------------------------------------------------------------------------------
# COL05: Headless CI validation (exit codes, Studio parity, per-variant, redaction)
# --------------------------------------------------------------------------------------


def test_col05_exit_codes_parity_per_variant_and_path_redaction(tmp_path: Path) -> None:
    """COL05-AC1..AC4: Exit codes 0/2/3, 100% Studio parity, per-variant isolation, redaction."""
    # 1. Passing project -> exit 0
    ok_root = _valid_multi_variant_project(tmp_path / "ok_proj")
    out_dir = tmp_path / "ci_out"
    res_ok = runner.invoke(
        app,
        [
            "ci-validate",
            str(ok_root),
            "--policy",
            "concept",
            "--all-variants",
            "--format",
            "sarif",
            "--out",
            str(out_dir),
        ],
    )
    assert res_ok.exit_code == EXIT_OK, res_ok.output
    sarif_path = out_dir / "ci-report.sarif"
    assert sarif_path.is_file()
    sarif_data = json.loads(sarif_path.read_text(encoding="utf-8"))
    assert sarif_data["version"] == "2.1.0"
    # COL05-AC4: zero absolute host paths leaked in SARIF or CLI output
    assert str(tmp_path) not in sarif_path.read_text(encoding="utf-8")
    assert str(tmp_path) not in res_ok.output

    # 2. Variant-specific DRC failure -> exit 2, base passed, high failed (COL05-AC3)
    bad_v_root = _valid_multi_variant_project(tmp_path / "bad_var", break_high_variant=True)
    ci_res = run_ci_validate(bad_v_root, policy="concept", all_variants=True)
    assert ci_res.exit_code == EXIT_VALIDATION_FAILED
    assert ci_res.per_variant["base"]["status"] == "passed"
    assert ci_res.per_variant["high"]["status"] == "failed"
    assert ci_res.per_variant["high"]["error_count"] >= 1

    # COL05-AC2: 100% issue_key / entity_id / severity parity with Desktop Studio
    session = ProjectSession(bad_v_root)
    try:
        studio_issues = session.state()["issues"]
    finally:
        session.close()
    studio_triples = {
        (i["issue_key"], i.get("id"), i["severity"]) for i in studio_issues
    }
    ci_triples = {
        (i["issue_key"], i.get("entity_id"), i["severity"]) for i in ci_res.issues
    }
    assert ci_triples == studio_triples

    # 3. YAML syntax / Schema error -> exit 3 (COL05-AC1)
    bad_yaml_root = _valid_multi_variant_project(tmp_path / "bad_yaml")
    _write(bad_yaml_root, "topology/broken.yaml", "ecus: [\n  unclosed\n")
    res_yaml = runner.invoke(app, ["ci-validate", str(bad_yaml_root), "--format", "json"])
    assert res_yaml.exit_code == EXIT_INPUT_ERROR
    assert str(tmp_path) not in res_yaml.output

    # Missing directory -> exit 3, redacted host path
    res_missing = runner.invoke(
        app, ["ci-validate", str(tmp_path / "does_not_exist"), "--format", "json"]
    )
    assert res_missing.exit_code == EXIT_INPUT_ERROR
    assert str(tmp_path) not in res_missing.output

    # 4. B2 real example1 passes when mounted
    if EXAMPLE1_DIR.is_dir():
        ex_copy = tmp_path / "ex1_ci"
        shutil.copytree(EXAMPLE1_DIR, ex_copy, ignore=shutil.ignore_patterns(".git"))
        ex_res = run_ci_validate(ex_copy, all_variants=True)
        assert ex_res.exit_code == EXIT_OK


# --------------------------------------------------------------------------------------
# COL02-GH: PR Summary, CODEOWNERS checklist, Actions template, Release Provenance
# --------------------------------------------------------------------------------------


def test_col02_gh_pr_summary_codeowners_and_release_provenance(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """COL02-GH: Semantic PR review pack, CODEOWNERS matching, waiver audit, GitHub provenance."""
    base_dir = _valid_multi_variant_project(tmp_path / "base_repo")
    head_dir = _valid_multi_variant_project(tmp_path / "head_repo")
    _write(
        head_dir,
        ".github/CODEOWNERS",
        """
safety/ @safety-lead @iso26262-team
topology/ @hw-architect
""",
    )
    _write(
        head_dir,
        "safety/goals.yaml",
        """
safety_goals:
  - id: sg:brake
    title: Maintain braking stability
    asil: ASIL_D
""",
    )
    # Add an approved waiver in arction.yaml
    _write(
        head_dir,
        "arction.yaml",
        """
project_name: CiSdkDemo
schema_version: '1.6'
default_variant: base
release_policy:
  maturity_stage: concept
  rule_overrides:
    power_architecture: required
  waivers:
    - id: W-001
      rule_id: RELEASE-POWER-ARCHITECTURE
      reason: Deferred to B1 hardware freeze
      approver: '@chief-architect'
      expires_at: '2029-12-31'
      status: approved
""",
    )

    pr_md = tmp_path / "pr.md"
    pr_json = tmp_path / "pr.json"
    res = runner.invoke(
        app,
        [
            "pr-summary",
            str(base_dir),
            str(head_dir),
            "--out",
            str(pr_md),
            "--json",
            str(pr_json),
        ],
    )
    assert res.exit_code == 0, res.output
    md_text = pr_md.read_text(encoding="utf-8")
    assert "sg:brake" in md_text
    assert "@safety-lead" in md_text
    assert "@iso26262-team" in md_text
    assert "W-001" in md_text
    assert "@chief-architect" in md_text

    data = json.loads(pr_json.read_text(encoding="utf-8"))
    assert any(item["id"] == "sg:brake" for item in data["object_diff"]["added"])
    assert any(c["owner"] == "@safety-lead" for c in data["codeowners_checklist"])
    assert any(w["id"] == "W-001" for w in data["active_waivers"])

    # Studio RPC `pr.summary` works cleanly too
    session = ProjectSession(head_dir)
    try:
        rpc_res = session.call(
            "pr.summary", {"version": session.version, "base_dir": str(base_dir)}
        )
        assert "sg:brake" in rpc_res["markdown"]
    finally:
        session.close()

    # Reusable GitHub Actions workflow template exists and references ci-validate & pr-summary
    wf_template = Path("docs/github-actions/arction-pr-review.yml")
    assert wf_template.is_file()
    wf_text = wf_template.read_text(encoding="utf-8")
    assert "arction ci-validate" in wf_text
    assert "arction pr-summary" in wf_text

    # Release metadata accepts GitHub CI provenance fields (ADR 0049)
    monkeypatch.setenv("GITHUB_SHA", "deadbeef1234567890")
    monkeypatch.setenv("GITHUB_REF", "refs/tags/v0.9.0-rc1")
    monkeypatch.setenv("GITHUB_RUN_ID", "987654321")
    monkeypatch.setenv("ARCTION_PR_NUMBER", "42")
    monkeypatch.setenv("ARCTION_APPROVERS", "@safety-lead,@sec-lead")

    loaded = load_project(head_dir)
    graph, diags = build_graph(loaded)
    assert diags == []
    bundle_dir = tmp_path / "release_out"
    build_variant_bundle(graph, bundle_dir, variant_id="base")
    meta = json.loads((bundle_dir / "release_metadata.json").read_text(encoding="utf-8"))
    prov = meta["github_provenance"]
    assert prov["git_sha"] == "deadbeef1234567890"
    assert prov["git_ref"] == "refs/tags/v0.9.0-rc1"
    assert prov["pr_number"] == 42
    assert prov["workflow_run_id"] == "987654321"
    assert prov["approvers"] == ["@safety-lead", "@sec-lead"]
    assert "@safety-lead" in meta["approvers"]
    assert "@chief-architect" in meta["approvers"]

    # Direct build_pr_summary helper check
    direct = build_pr_summary(base_dir, head_dir)
    assert direct.project_name == "CiSdkDemo"


# --------------------------------------------------------------------------------------
# COL04-SDK: Local Python SDK & Headless Batch CLI
# --------------------------------------------------------------------------------------


def test_col04_sdk_parity_optimistic_lock_readonly_and_atomic_rollback(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """COL04-AC1..AC4: Studio parity, StaleRevisionError, ReadOnlyBaselineError, atomic rollback."""
    assert API_VERSION == "1.0"
    root = _valid_multi_variant_project(tmp_path / "sdk_proj", break_high_variant=True)

    ws = ArctionWorkspace.open(root)
    session = ProjectSession(root)
    try:
        # COL04-AC1: Identical object counts and validation issue_keys with Studio
        studio_state = session.state()
        sdk_val = ws.validate()
        assert ws.entity_counts()["__total__"] == len(session.rows)
        assert {i["issue_key"] for i in sdk_val["issues"]} == {
            i["issue_key"] for i in studio_state["issues"]
        }
        assert len(ws.query_entities(kind="ecus", text="Main")) == 1
        assert "REQ-SYS-1" in ws.traceability()
        assert ws.related_objects("ecu:main")["entity"]["id"] == "ecu:main"
    finally:
        session.close()

    # COL04-AC2: Stale expected_revision rejected without touching disk
    rev0 = ws.revision
    before = read_sources(root)
    with pytest.raises(StaleRevisionError):
        ws.apply_batch(
            [{"op": "update", "id": "ecu:main", "patch": {"description": "Should fail"}}],
            expected_revision="0" * 64,
        )
    assert read_sources(root) == before

    # Valid atomic batch commit via SDK
    res = ws.apply_batch(
        [
            {"op": "update", "id": "ecu:main", "patch": {"description": "Updated via SDK"}},
            {
                "op": "create",
                "kind": "requirements",
                "file": "requirements/reqs.yaml",
                "data": {"id": "REQ-SDK-2", "title": "SDK Created Req", "asil": "QM"},
            },
        ],
        expected_revision=rev0,
    )
    assert res["operations_applied"] == 2
    assert res["revision"] != rev0
    assert ws.get_entity("REQ-SDK-2")["data"]["title"] == "SDK Created Req"

    # Re-using rev0 now fails with StaleRevisionError
    with pytest.raises(StaleRevisionError):
        ws.apply_batch(
            [{"op": "update", "id": "ecu:main", "patch": {"description": "Stale"}}],
            expected_revision=rev0,
        )

    # COL04-AC4: Failed batch (valid op #0 + invalid op #1) rolls back with zero partial writes
    rev1 = ws.revision
    snap_before_fail = read_sources(root)
    with pytest.raises(BatchRollbackError):
        ws.apply_batch(
            [
                {"op": "update", "id": "ecu:main", "patch": {"description": "Partial edit"}},
                {"op": "delete", "id": "ecu:does_not_exist"},
            ],
            expected_revision=rev1,
        )
    assert read_sources(root) == snap_before_fail

    # Also test mid-commit Store failure rolls back completely
    def _boom(self: Store, base: dict[str, str], docs: dict[str, str], verify: object) -> None:
        raise OSError("Injected commit I/O error")

    monkeypatch.setattr(Store, "commit", _boom)
    with pytest.raises(BatchRollbackError):
        ws.apply_batch(
            [{"op": "update", "id": "ecu:main", "patch": {"description": "Mid-commit fail"}}],
            expected_revision=rev1,
        )
    monkeypatch.undo()
    assert read_sources(root) == snap_before_fail

    # COL04-AC3: Read-only baseline / future-schema / release bundle raises ReadOnlyBaselineError
    ro_ws = ArctionWorkspace.open(root, read_only=True)
    with pytest.raises(ReadOnlyBaselineError):
        ro_ws.apply_batch(
            [{"op": "update", "id": "ecu:main", "patch": {"description": "Forbidden"}}],
            expected_revision=ro_ws.revision,
        )

    future_root = tmp_path / "future_ro"
    _write(future_root, "arction.yaml", "project_name: F\nschema_version: '1.7'\n")
    future_ws = ArctionWorkspace.open(future_root)
    assert future_ws.read_only is True
    with pytest.raises(ReadOnlyBaselineError):
        future_ws.apply_batch([], expected_revision=future_ws.revision)

    # Release bundle directory is automatically read-only
    bundle_ro = tmp_path / "release_bundle_ro"
    bundle_ro.mkdir()
    (bundle_ro / "release_metadata.json").write_text("{}", encoding="utf-8")
    rel_ws = ArctionWorkspace.open(bundle_ro)
    assert rel_ws.read_only is True
    with pytest.raises(ReadOnlyBaselineError):
        rel_ws.apply_batch([], expected_revision=rel_ws.revision)

    # CLI `arction batch`
    ops_file = tmp_path / "ops.json"
    ops_file.write_text(
        json.dumps(
            {
                "expected_revision": ws.revision,
                "operations": [
                    {"op": "update", "id": "ecu:main", "patch": {"description": "Via CLI batch"}}
                ],
            }
        ),
        encoding="utf-8",
    )
    cli_res = runner.invoke(app, ["batch", str(ops_file), str(root)])
    assert cli_res.exit_code == 0, cli_res.output
    ws.refresh()
    assert ws.get_entity("ecu:main")["data"]["description"] == "Via CLI batch"
    _ = os.environ  # keep import clean
