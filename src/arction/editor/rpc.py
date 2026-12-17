"""Private, newline-delimited UTF-8 protocol on the child process pipes."""

import json
import sys
from pathlib import Path

from arction.editor.delivery import release, verify_release
from arction.editor.documents import Record
from arction.editor.migration import apply_migration, preview_migration
from arction.editor.session import ProjectSession
from arction.initialize import generate_topology, initialize_project

_CREATE_PARAMS = frozenset(
    {
        "path",
        "name",
        "description",
        "scope",
        "author",
        "project_version",
        "variants",
        "architecture",
        "zones",
        "central",
        "network",
        "ethernet_layout",
        "speed_mbps",
        "vlan",
        "switch_ports",
        "local_buses",
        "custom_edges",
        "additional_buses",
    }
)
_TOPOLOGY_PREVIEW_PARAMS = frozenset(
    {
        "architecture",
        "zones",
        "network",
        "central",
        "req_refs",
        "ethernet_layout",
        "speed_mbps",
        "vlan",
        "switch_ports",
        "local_buses",
        "custom_edges",
        "additional_buses",
    }
)


def _filter_params(params: Record, allowed: frozenset[str], method: str) -> Record:
    unknown = sorted(set(params) - allowed)
    if unknown:
        raise ValueError(f"Unsupported parameters for {method}: {', '.join(unknown)}")
    return dict(params)


def main() -> None:
    session = None
    plan = None
    for line in sys.stdin.buffer:
        req_id: object = None
        try:
            raw_request = json.loads(line)
            if not isinstance(raw_request, dict):
                raise ValueError("Request payload must be a JSON object.")
            request: Record = raw_request
            req_id = request.get("id")
            method = request.get("method")
            if not isinstance(method, str) or not method:
                raise ValueError("Request must include a non-empty method name.")
            raw_params = request.get("params", {})
            if raw_params is None:
                raw_params = {}
            if not isinstance(raw_params, dict):
                raise ValueError("Request params must be a JSON object.")
            params: Record = dict(raw_params)
            if method == "project.close":
                session = None
                plan = None
                result: object = {"closed": True}
            elif method in {"project.open", "project.create"}:
                if method == "project.create":
                    safe_create = _filter_params(params, _CREATE_PARAMS, method)
                    path = initialize_project(**safe_create)
                else:
                    raw_path = params.get("path")
                    if not isinstance(raw_path, str) or not raw_path.strip():
                        raise ValueError("Project path is required.")
                    path = Path(raw_path)
                opened = ProjectSession(path)
                result = opened.call("project.getTree", {"version": 0})
                session = opened
                plan = None
            elif session is None:
                raise ValueError("Open a project first.")
            elif method == "project.release":
                result = release(session, params)
            elif method == "project.verifyRelease":
                result = verify_release(session, params)
            elif method in {"project.migrationPreview", "project.migrate"}:
                state = session.call("project.getTree", params)
                if state["dirty"] or state.get("recovery"):
                    raise ValueError("Save your project and resolve recovery before migration.")
                if method == "project.migrationPreview":
                    plan = None
                    plan = preview_migration(session.root, expected_sources=session.base)
                    result = plan.report()
                else:
                    if (
                        plan is None
                        or plan.root != session.root
                        or params.get("confirmed") is not True
                    ):
                        raise ValueError("Review and confirm the migration first.")
                    backup = apply_migration(plan, confirmed=True)
                    opened = ProjectSession(session.root)
                    result = {
                        "backup": str(backup),
                        "state": opened.call("project.getTree", {"version": 0}),
                    }
                    session = opened
                    plan = None
            elif method == "topology.preview":
                if "version" not in params or params.pop("version") != session.version:
                    raise ValueError("Reopen the topology wizard to refresh the design.")
                schema = session.rows[0]["data"].get("schema_version", "1.0")
                params.pop("schema_version", None)
                safe_preview = _filter_params(params, _TOPOLOGY_PREVIEW_PARAMS, method)
                result = generate_topology(
                    existing=session.reserved_ids(), schema_version=schema, **safe_preview,
                )
            else:
                result = session.call(method, params)
            message = json.dumps({"id": req_id, "result": result}, allow_nan=False)
        except Exception as exc:
            message = json.dumps({"id": req_id, "error": str(exc) or type(exc).__name__})
        sys.stdout.buffer.write(message.encode("utf-8") + b"\n")
        sys.stdout.buffer.flush()


if __name__ == "__main__":
    main()
