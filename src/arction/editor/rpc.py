"""Private, newline-delimited UTF-8 protocol on the child process pipes."""

import json
import sys
from pathlib import Path

from arction.editor.delivery import release, verify_release
from arction.editor.migration import apply_migration, preview_migration
from arction.editor.session import ProjectSession
from arction.initialize import generate_topology, initialize_project


def main() -> None:
    session = None
    plan = None
    for line in sys.stdin.buffer:
        request_id: int | str | None = None
        try:
            request = json.loads(line)
            if not isinstance(request, dict):
                raise ValueError("Request must be a JSON object.")
            candidate_id = request.get("id")
            if not isinstance(candidate_id, (int, str)) or isinstance(candidate_id, bool):
                raise ValueError("Request id must be an integer or string.")
            request_id = candidate_id
            method = request.get("method")
            if not isinstance(method, str) or not method:
                raise ValueError("Request method must be a non-empty string.")
            params = request.get("params", {})
            if not isinstance(params, dict):
                raise ValueError("Request params must be a JSON object.")
            if method in {"project.open", "project.create"}:
                path = (
                    initialize_project(**params)
                    if method == "project.create"
                    else Path(params["path"])
                )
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
                    raise ValueError("Save your project and resolve recovery before upgrading.")
                if method == "project.migrationPreview":
                    plan = preview_migration(session.root)
                    result = plan.report()
                else:
                    if (
                        plan is None or plan.root != session.root
                        or params.get("confirmed") is not True
                    ):
                        raise ValueError("Review and confirm the upgrade first.")
                    backup = apply_migration(plan, confirmed=True)
                    opened = ProjectSession(session.root)
                    result = {"backup": str(backup), "state": opened.call(
                        "project.getTree", {"version": 0},
                    )}
                    session = opened
                    plan = None
            elif method == "topology.preview":
                if params.pop("version") != session.version:
                    raise ValueError("Reopen the topology wizard to refresh the design.")
                schema = session.rows[0]["data"].get("schema_version", "1.0")
                params.pop("schema_version", None)
                result = generate_topology(
                    existing=session.reserved_ids(), schema_version=schema, **params,
                )
            else:
                result = session.call(method, params)
            message = json.dumps({"id": request_id, "result": result}, allow_nan=False)
        except Exception as exc:
            message = json.dumps({"id": request_id, "error": str(exc) or type(exc).__name__})
        sys.stdout.buffer.write(message.encode("utf-8") + b"\n")
        sys.stdout.buffer.flush()


if __name__ == "__main__":
    main()
