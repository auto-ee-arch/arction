"""Regression checks for GitHub Actions workflow definitions."""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any

from ruamel.yaml import YAML

WORKFLOWS_DIR = Path(__file__).resolve().parent.parent / ".github" / "workflows"


def _load_workflow(path: Path) -> dict[str, Any]:
    yaml = YAML(typ="safe")
    data = yaml.load(path.read_text(encoding="utf-8"))
    assert isinstance(data, dict), f"{path.name} did not parse to a YAML mapping"
    return data


def _iter_run_scripts(workflow: dict[str, Any]) -> list[tuple[str, str, str]]:
    scripts: list[tuple[str, str, str]] = []
    jobs = workflow.get("jobs") or {}
    for job_id, job in jobs.items():
        if not isinstance(job, dict):
            continue
        for idx, step in enumerate(job.get("steps") or [], start=1):
            if not isinstance(step, dict):
                continue
            run_script = step.get("run")
            if isinstance(run_script, str):
                step_name = str(step.get("name") or f"step-{idx}")
                scripts.append((str(job_id), step_name, run_script))
    return scripts


def _extract_logical_commands(script: str) -> list[str]:
    joined = re.sub(r"\\\n[ \t]*", " ", script)
    return [line.strip() for line in joined.splitlines() if line.strip()]


def test_all_github_workflows_parse_as_valid_yaml() -> None:
    workflow_files = sorted(WORKFLOWS_DIR.glob("*.yml"))
    assert workflow_files, "Expected at least one GitHub Actions workflow file"
    for wf_path in workflow_files:
        data = _load_workflow(wf_path)
        assert "jobs" in data, f"{wf_path.name} is missing top-level 'jobs'"


def test_workspace_docker_runs_use_host_uid_and_writable_home() -> None:
    """Prevent root-owned workspace artifacts that break host steps like zip packaging."""
    checked_invocations = 0
    for wf_path in sorted(WORKFLOWS_DIR.glob("*.yml")):
        data = _load_workflow(wf_path)
        for job_id, step_name, script in _iter_run_scripts(data):
            for cmd in _extract_logical_commands(script):
                if "docker run " not in cmd or ":/workspace" not in cmd:
                    continue
                checked_invocations += 1
                assert '-u "$(id -u):$(id -g)"' in cmd, (
                    f"{wf_path.name} [{job_id} / {step_name}] runs Docker with a workspace "
                    f"mount without '-u \"$(id -u):$(id -g)\"': {cmd}"
                )
                assert "-e HOME=/tmp" in cmd, (
                    f"{wf_path.name} [{job_id} / {step_name}] runs Docker with a workspace "
                    f"mount without '-e HOME=/tmp': {cmd}"
                )
    assert checked_invocations >= 10


def test_release_workflow_passes_explicit_repo_to_gh_release() -> None:
    wf_path = WORKFLOWS_DIR / "release-traceability.yml"
    data = _load_workflow(wf_path)
    gh_release_cmds: list[str] = []
    for _job_id, _step_name, script in _iter_run_scripts(data):
        for cmd in _extract_logical_commands(script):
            if "gh release " in cmd:
                gh_release_cmds.append(cmd)
                assert '--repo "${GITHUB_REPOSITORY}"' in cmd, (
                    f"Expected explicit --repo flag on gh release command: {cmd}"
                )
    assert len(gh_release_cmds) == 3
