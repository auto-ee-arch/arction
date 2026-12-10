"""SysML v2 Systems Modeling API REST push client."""

from __future__ import annotations

from typing import Any

import httpx
from pydantic import BaseModel

from arction.connectors.http import build_auth_headers, request_with_retry
from arction.core.graph import ArchitectureGraph
from arction.exporters.sysmlv2 import build_sysmlv2_elements, validate_sysml_json


class SysmlPushResult(BaseModel):
    """Summary returned after committing elements to a SysML v2 REST server."""

    server_url: str
    project_id: str
    project_name: str
    commit_id: str
    element_count: int
    created_project: bool = False


def push_sysmlv2(
    graph: ArchitectureGraph,
    *,
    server_url: str,
    project_name: str | None = None,
    variant: str | None = None,
    token_env: str | None = None,
    timeout_s: float = 30.0,
) -> SysmlPushResult:
    """Commit deterministic SysML v2 elements to an OMG SysML v2 REST API server."""
    base = server_url.rstrip("/")
    target_project = (
        project_name or graph.config.sysml.project_name or graph.config.project_name
    )
    elements = build_sysmlv2_elements(graph, variant=variant)
    val_errors = validate_sysml_json(elements)
    if val_errors:
        raise RuntimeError(f"SysML v2 self-validation failed: {'; '.join(val_errors[:5])}")

    headers = {
        "Accept": "application/json",
        "Content-Type": "application/json",
        **build_auth_headers(
            token_env=token_env or graph.config.sysml.token_env,
            required=False,
        ),
    }

    with httpx.Client(base_url=base, headers=headers, timeout=timeout_s) as client:
        # 1. Lookup existing project or create a new one
        proj_resp = request_with_retry(client, "GET", "/projects")
        projects: list[dict[str, Any]] = proj_resp.json()
        existing = next(
            (p for p in projects if isinstance(p, dict) and p.get("name") == target_project),
            None,
        )
        created = False
        if existing is not None:
            project_id = str(existing["@id"])
        else:
            create_resp = request_with_retry(
                client,
                "POST",
                "/projects",
                json={"@type": "Project", "name": target_project},
            )
            project_id = str(create_resp.json()["@id"])
            created = True

        # 2. Submit commit with deterministic DataVersion identities
        change_entries = [
            {
                "@type": "DataVersion",
                "identity": {"@id": elem["@id"]},
                "payload": elem,
            }
            for elem in elements
        ]
        commit_resp = request_with_retry(
            client,
            "POST",
            f"/projects/{project_id}/commits",
            json={
                "@type": "Commit",
                "change": change_entries,
            },
        )
        commit_id = str(commit_resp.json().get("@id", "commit-unknown"))

    return SysmlPushResult(
        server_url=base,
        project_id=project_id,
        project_name=target_project,
        commit_id=commit_id,
        element_count=len(elements),
        created_project=created,
    )
