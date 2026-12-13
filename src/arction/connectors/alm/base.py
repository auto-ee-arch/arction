"""ALM connector base models, Provider protocol, query escaping, and Git SHA fallback."""

from __future__ import annotations

import os
import re
import subprocess
from collections.abc import Sequence
from pathlib import Path
from typing import Literal, Protocol

from pydantic import BaseModel, Field

from arction.schema.common import ASIL

_LUCENE_SPECIAL_RE = re.compile(r'([+\-!(){}\[\]^"~*?:\\/])')


def escape_jql(value: str) -> str:
    """Escape a string literal for double-quoted JQL clauses."""
    return value.replace("\\", "\\\\").replace('"', '\\"').replace("\r", " ").replace("\n", " ")


def escape_cbql(value: str) -> str:
    """Escape a string literal for single-quoted Codebeamer cbQL clauses."""
    return value.replace("\\", "\\\\").replace("'", "\\'").replace("\r", " ").replace("\n", " ")


def escape_lucene(value: str) -> str:
    """Escape special Lucene syntax tokens for Polarion workitem queries."""
    escaped = _LUCENE_SPECIAL_RE.sub(r"\\\1", value)
    escaped = escaped.replace("&&", r"\&&").replace("||", r"\||")
    return escaped.replace("\r", " ").replace("\n", " ")


def resolve_commit_sha(repo_path: Path | None = None) -> str:
    """Resolve current Git commit SHA, falling back to `GITHUB_SHA` when `git` is unavailable."""
    try:
        proc = subprocess.run(
            ["git", "rev-parse", "HEAD"],
            cwd=str(repo_path) if repo_path is not None else None,
            capture_output=True,
            text=True,
            check=False,
            timeout=5,
        )
        if proc.returncode == 0:
            sha = proc.stdout.strip()
            if sha:
                return sha
    except (OSError, subprocess.SubprocessError):
        pass
    env_sha = os.environ.get("GITHUB_SHA", "").strip()
    return env_sha or "unknown"


class AlmRequirement(BaseModel):
    """Normalized requirement record fetched from an external ALM system."""

    req_id: str
    alm_key: str
    title: str
    description: str = ""
    status: str
    asil: ASIL | None = None
    url: str = ""


class BaselineInfo(BaseModel):
    """Release baseline metadata pushed to ALM on release tags."""

    project_name: str
    tag: str
    commit_sha: str
    release_url: str = ""


class TraceLink(BaseModel):
    """Per-requirement trace payload pushed to ALM."""

    req_id: str
    alm_key: str | None = None
    variants: list[str] = Field(default_factory=list)
    elements: list[str] = Field(default_factory=list)
    artifacts: list[str] = Field(default_factory=list)  # "path (sha256[:12])"
    fmea_rows: list[str] = Field(default_factory=list)


class AlmFinding(BaseModel):
    """Structured ALM requirement verification finding (`ALM-001`..`ALM-003`)."""

    code: Literal["ALM-001", "ALM-002", "ALM-003"]
    severity: Literal["ERROR", "WARNING"]
    req_id: str
    message: str


class PushReport(BaseModel):
    """Summary of baseline & trace-link synchronization to an ALM."""

    provider: str
    tag: str
    commit_sha: str
    updated_count: int
    skipped_count: int = 0
    updated_reqs: list[str] = Field(default_factory=list)
    skipped_reqs: list[str] = Field(default_factory=list)
    output_path: str | None = None


class AlmProvider(Protocol):
    """Pluggable ALM backend interface (Jira, Codebeamer, Polarion, offline file)."""

    provider_name: str

    def fetch(self, req_ids: Sequence[str]) -> dict[str, AlmRequirement]:
        """Fetch ALM requirement metadata for `req_ids`, keyed by Arction `req_id`."""
        ...

    def push_trace(
        self,
        baseline: BaselineInfo,
        links: Sequence[TraceLink],
    ) -> PushReport:
        """Idempotently push baseline tag, commit SHA, and trace links to the ALM."""
        ...


def parse_asil_or_none(raw: object) -> ASIL | None:
    """Normalize an ALM ASIL string (e.g. 'ASIL B', 'ASIL_B', 'QM') to `ASIL | None`."""
    if not isinstance(raw, str):
        return None
    norm = raw.strip().upper().replace("-", "_").replace(" ", "_")
    if norm in {"QM", "ASIL_A", "ASIL_B", "ASIL_C", "ASIL_D"}:
        return ASIL(norm)
    return None


def format_trace_comment(baseline: BaselineInfo, link: TraceLink) -> str:
    """Format idempotent baseline traceability summary body (zero wall-clock timestamps)."""
    marker = f"arction-baseline:{baseline.tag}"
    lines = [
        f"Arction Architecture Baseline `{baseline.tag}` ({marker})",
        f"- Project: {baseline.project_name}",
        f"- Commit SHA: {baseline.commit_sha}",
    ]
    if baseline.release_url:
        lines.append(f"- Release: {baseline.release_url}")
    if link.variants:
        lines.append(f"- Variants: {', '.join(sorted(link.variants))}")
    elem_str = ", ".join(link.elements) or "-"
    art_str = ", ".join(link.artifacts) or "-"
    fmea_str = ", ".join(link.fmea_rows) or "-"
    lines.append(f"- Architecture Elements ({len(link.elements)}): {elem_str}")
    lines.append(f"- Compiled Artifacts ({len(link.artifacts)}): {art_str}")
    lines.append(f"- FMEA Rows ({len(link.fmea_rows)}): {fmea_str}")
    return "\n".join(lines)
