"""ALM sync workflows: provider factory, verify (ALM-001..003), pull stubs, push baseline."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Literal

from ruamel.yaml import YAML

from arction.analysis.traceability import TraceMatrix, build_trace_matrix
from arction.connectors.alm.base import (
    AlmFinding,
    AlmProvider,
    AlmRequirement,
    BaselineInfo,
    PushReport,
    TraceLink,
    resolve_commit_sha,
)
from arction.connectors.alm.codebeamer import CodebeamerProvider
from arction.connectors.alm.file_provider import FileAlmProvider
from arction.connectors.alm.jira import JiraProvider
from arction.connectors.alm.polarion import PolarionProvider
from arction.core.graph import ArchitectureGraph
from arction.schema.project import AlmSettings


def create_alm_provider(
    settings: AlmSettings,
    *,
    project_root: Path,
    push_out_dir: Path | None = None,
) -> AlmProvider:
    """Instantiate configured AlmProvider from `arction.yaml` settings."""
    if settings.provider is None:
        raise ValueError("No ALM provider configured under arction.yaml `alm.provider`")

    if settings.provider == "file":
        if not settings.file_path:
            raise ValueError("ALM provider 'file' requires `alm.file_path` in arction.yaml")
        root_resolved = project_root.resolve()
        raw_path = Path(settings.file_path)
        fpath = (raw_path if raw_path.is_absolute() else root_resolved / raw_path).resolve()
        if not fpath.is_relative_to(root_resolved):
            raise ValueError(
                f"ALM file_path '{settings.file_path}' escapes project root '{root_resolved}'"
            )
        return FileAlmProvider(fpath, push_out_dir=push_out_dir)

    if not settings.base_url:
        raise ValueError(f"ALM provider '{settings.provider}' requires `alm.base_url`")

    if settings.provider == "jira":
        return JiraProvider(
            base_url=settings.base_url,
            project=settings.project,
            api_version=settings.jira_api_version,
            token_env=settings.token_env,
            user_env=settings.user_env,
            req_id_field=settings.req_id_field,
            asil_field=settings.asil_field,
        )
    if settings.provider == "codebeamer":
        return CodebeamerProvider(
            base_url=settings.base_url,
            project=settings.project,
            token_env=settings.token_env,
            user_env=settings.user_env,
            req_id_field=settings.req_id_field,
            asil_field=settings.asil_field,
        )
    if settings.provider == "polarion":
        if not settings.project:
            raise ValueError("ALM provider 'polarion' requires `alm.project`")
        return PolarionProvider(
            base_url=settings.base_url,
            project=settings.project,
            token_env=settings.token_env,
            user_env=settings.user_env,
            req_id_field=settings.req_id_field,
            asil_field=settings.asil_field,
        )
    raise ValueError(f"Unsupported ALM provider '{settings.provider}'")


def verify_alm_requirements(
    graph: ArchitectureGraph,
    provider: AlmProvider,
) -> list[AlmFinding]:
    """Verify every RequirementStub against the external ALM (`ALM-001`..`ALM-003`)."""
    req_ids = sorted(graph.requirements)
    if not req_ids:
        return []
    remote = provider.fetch(req_ids)
    approved = {s.strip().lower() for s in graph.config.alm.approved_statuses}
    findings: list[AlmFinding] = []

    for rid in req_ids:
        local_req = graph.requirements[rid]
        alm_req = remote.get(rid)
        if alm_req is None:
            findings.append(
                AlmFinding(
                    code="ALM-001",
                    severity="ERROR",
                    req_id=rid,
                    message=f"Requirement '{rid}' not found in ALM ({provider.provider_name})",
                )
            )
            continue

        if alm_req.status.strip().lower() not in approved:
            findings.append(
                AlmFinding(
                    code="ALM-002",
                    severity="ERROR",
                    req_id=rid,
                    message=(
                        f"Requirement '{rid}' has status '{alm_req.status}' in "
                        f"{provider.provider_name}, expected one of "
                        f"{sorted(graph.config.alm.approved_statuses)}"
                    ),
                )
            )

        if alm_req.asil is not None and alm_req.asil != local_req.asil:
            findings.append(
                AlmFinding(
                    code="ALM-003",
                    severity="ERROR",
                    req_id=rid,
                    message=(
                        f"Requirement '{rid}' ASIL mismatch: local stub has "
                        f"'{local_req.asil.value}', ALM has '{alm_req.asil.value}'"
                    ),
                )
            )

    return findings


def _map_status(
    alm_status: str, approved_statuses: list[str]
) -> Literal["draft", "approved", "deprecated"]:
    norm = alm_status.strip().lower()
    if norm in {s.strip().lower() for s in approved_statuses}:
        return "approved"
    if norm in {"deprecated", "obsolete", "rejected", "cancelled"}:
        return "deprecated"
    return "draft"


def pull_alm_requirements(
    graph: ArchitectureGraph,
    provider: AlmProvider,
    *,
    project_root: Path,
    write: bool = False,
    out_file: Path | None = None,
) -> tuple[dict[str, AlmRequirement], list[str], Path | None]:
    """Fetch ALM requirements and optionally regenerate deterministic `requirements/` stubs."""
    req_ids = sorted(graph.requirements)
    remote = provider.fetch(req_ids)
    diffs: list[str] = []

    stubs: list[dict[str, object]] = []
    for rid in req_ids:
        local_req = graph.requirements[rid]
        base_stub = local_req.model_dump(mode="json", exclude_none=True)
        alm_req = remote.get(rid)
        if alm_req is None:
            diffs.append(f"MISSING in ALM: {rid}")
            stubs.append(base_stub)
            continue

        mapped_status = _map_status(alm_req.status, graph.config.alm.approved_statuses)
        new_asil = alm_req.asil.value if alm_req.asil is not None else local_req.asil.value
        new_title = alm_req.title or local_req.title
        new_desc = alm_req.description or local_req.description
        changes: list[str] = []
        if new_title != local_req.title:
            changes.append(f"title: {local_req.title!r} -> {new_title!r}")
        if new_asil != local_req.asil.value:
            changes.append(f"asil: {local_req.asil.value} -> {new_asil}")
        if mapped_status != local_req.status:
            changes.append(f"status: {local_req.status} -> {mapped_status}")
        if changes:
            diffs.append(f"UPDATE {rid}: {'; '.join(changes)}")

        merged_stub = dict(base_stub)
        merged_stub.update(
            {
                "id": rid,
                "title": new_title,
                "description": new_desc,
                "asil": new_asil,
                "source": provider.provider_name,
                "status": mapped_status,
            }
        )
        stubs.append(merged_stub)

    written_path: Path | None = None
    if write:
        yaml = YAML()
        yaml.default_flow_style = False
        yaml.indent(mapping=2, sequence=4, offset=2)
        if out_file is not None:
            out_file.parent.mkdir(parents=True, exist_ok=True)
            with out_file.open("w", encoding="utf-8") as fh:
                yaml.dump({"requirements": stubs}, fh)
            written_path = out_file
        else:
            # Group stubs by their existing source file so in-place updates never
            # create duplicate requirement IDs alongside existing requirements/*.yaml files.
            by_file: dict[Path, list[dict[str, object]]] = {}
            default_target = project_root / "requirements" / "alm_synced.yaml"
            for stub in stubs:
                rid_str = str(stub["id"])
                loc = graph.location_of(rid_str)
                if loc is not None and loc.file:
                    target_f = (project_root / loc.file).resolve()
                else:
                    target_f = default_target
                by_file.setdefault(target_f, []).append(stub)
            if not by_file:
                by_file[default_target] = []
            for target_f in sorted(by_file):
                target_f.parent.mkdir(parents=True, exist_ok=True)
                with target_f.open("w", encoding="utf-8") as fh:
                    yaml.dump({"requirements": by_file[target_f]}, fh)
                if written_path is None:
                    written_path = target_f

    return remote, diffs, written_path


def _load_bundle_trace_matrices(bundle_dir: Path) -> list[TraceMatrix]:
    """Load `traceability/trace.json` from a single variant bundle or multi-variant release dir."""
    direct = bundle_dir / "traceability" / "trace.json"
    if direct.is_file():
        return [TraceMatrix.model_validate(json.loads(direct.read_text(encoding="utf-8")))]

    matrices: list[TraceMatrix] = []
    for trace_file in sorted(bundle_dir.glob("*/traceability/trace.json")):
        matrices.append(
            TraceMatrix.model_validate(json.loads(trace_file.read_text(encoding="utf-8")))
        )
    return matrices


def push_alm_baseline(
    graph: ArchitectureGraph,
    provider: AlmProvider,
    *,
    tag: str,
    bundle_dir: Path | None = None,
    project_root: Path | None = None,
    commit_sha: str | None = None,
    release_url: str = "",
) -> PushReport:
    """Aggregate traceability across variant bundle(s) and push baseline links to ALM."""
    sha = commit_sha or resolve_commit_sha(project_root)
    baseline = BaselineInfo(
        project_name=graph.config.project_name,
        tag=tag,
        commit_sha=sha,
        release_url=release_url,
    )

    matrices = _load_bundle_trace_matrices(bundle_dir) if bundle_dir is not None else []
    if not matrices:
        matrices = [build_trace_matrix(graph, bundle_dir=bundle_dir)]

    # Merge trace entries across variants deterministically per requirement ID
    merged_variants: dict[str, set[str]] = {}
    merged_elements: dict[str, set[str]] = {}
    merged_artifacts: dict[str, set[str]] = {}
    merged_fmea: dict[str, set[str]] = {}

    for mat in matrices:
        var_prefix = f"{mat.variant}/" if mat.variant and len(matrices) > 1 else ""
        for entry in mat.requirements:
            rid = entry.req_id
            merged_variants.setdefault(rid, set())
            if mat.variant:
                merged_variants[rid].add(mat.variant)
            merged_elements.setdefault(rid, set()).update(entry.elements)
            art_set = merged_artifacts.setdefault(rid, set())
            for art in entry.artifacts:
                label = (
                    f"{var_prefix}{art.path} ({art.sha256[:12]})"
                    if art.sha256
                    else f"{var_prefix}{art.path}"
                )
                art_set.add(label)
            merged_fmea.setdefault(rid, set()).update(entry.fmea_rows)

    links = [
        TraceLink(
            req_id=rid,
            variants=sorted(merged_variants[rid]),
            elements=sorted(merged_elements[rid]),
            artifacts=sorted(merged_artifacts[rid]),
            fmea_rows=sorted(merged_fmea[rid]),
        )
        for rid in sorted(merged_elements)
    ]
    return provider.push_trace(baseline, links)
