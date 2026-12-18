"""Private, newline-delimited UTF-8 protocol on the child process pipes."""

from __future__ import annotations

import contextlib
import json
import sys
import threading
from pathlib import Path

from arction.analysis.tradeoff import compare_alternatives, render_tradeoff_markdown
from arction.core.baseline_diff import compare_baselines, render_baseline_diff_markdown
from arction.editor.delivery import release, verify_release
from arction.editor.documents import Record
from arction.editor.exchange_ops import get_exchange_matrix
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


def main(argv: list[str] | None = None) -> None:
    args = sys.argv[1:] if argv is None else argv
    default_async = "--async-events" in args
    session: ProjectSession | None = None
    plan = None
    write_lock = threading.Lock()

    def write_frame(payload: Record) -> None:
        encoded = json.dumps(payload, allow_nan=False).encode("utf-8") + b"\n"
        with write_lock:
            sys.stdout.buffer.write(encoded)
            sys.stdout.buffer.flush()

    def emit_event(event: str, event_params: Record) -> None:
        with contextlib.suppress(Exception):
            # Never crash a background validation thread on a closed stdout pipe.
            write_frame({"event": event, "params": event_params})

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
                if session is not None:
                    session.close()
                session = None
                plan = None
                result: object = {"closed": True}
            elif method in {"project.open", "project.create"}:
                if session is not None:
                    session.close()
                async_mode = bool(params.pop("async_validation", default_async))
                if method == "project.create":
                    safe_create = _filter_params(params, _CREATE_PARAMS, method)
                    path = initialize_project(**safe_create)
                else:
                    raw_path = params.get("path")
                    if not isinstance(raw_path, str) or not raw_path.strip():
                        raise ValueError("Project path is required.")
                    path = Path(raw_path)
                opened = ProjectSession(
                    path,
                    async_validation=async_mode,
                    on_event=emit_event if async_mode else None,
                )
                result = opened.call("project.getTree", {"version": 0})
                session = opened
                plan = None
            elif method == "baseline.compare":
                raw_a = params.get("baseline_a")
                raw_b = params.get("baseline_b")
                if not isinstance(raw_a, str) or not isinstance(raw_b, str):
                    raise ValueError("baseline_a and baseline_b directory paths are required.")
                raw_var = params.get("variant")
                var_arg = str(raw_var) if isinstance(raw_var, str) and raw_var else None
                diff_obj = compare_baselines(Path(raw_a), Path(raw_b), variant=var_arg)
                result = {
                    "diff": diff_obj,
                    "markdown": render_baseline_diff_markdown(diff_obj),
                }
            elif method == "exchange.matrix":
                result = get_exchange_matrix()
            elif method == "alternative.compare" and session is None:
                raw_cands = params.get("candidates")
                if not isinstance(raw_cands, list) or len(raw_cands) < 2:
                    raise ValueError("Provide at least 2 candidates to compare.")
                report = compare_alternatives(
                    [dict(c) for c in raw_cands if isinstance(c, dict)],
                    variant=str(params["variant"]) if params.get("variant") else None,
                    operating_mode=str(params.get("operating_mode") or "typical"),
                    policy_stage=(
                        str(params["policy_stage"]) if params.get("policy_stage") else None
                    ),
                )
                result = {"report": report, "markdown": render_tradeoff_markdown(report)}
            elif session is None:
                raise ValueError("Open a project first.")
            elif method == "project.release":
                result = release(session, params)
            elif method == "project.verifyRelease":
                result = verify_release(session, params)
            elif method in {"project.migrationPreview", "project.migrate"}:
                if session.read_only:
                    raise ValueError(
                        "LOAD-FUTURE-SCHEMA: Project is open in protected read-only mode "
                        "and cannot be migrated."
                    )
                state = session.call("project.getTree", params)
                if state["dirty"] or state.get("recovery"):
                    raise ValueError("Save your project and resolve recovery before migration.")
                if method == "project.migrationPreview":
                    plan = None
                    raw_target = params.get("target_version")
                    target_ver = (
                        str(raw_target) if isinstance(raw_target, str) and raw_target else None
                    )
                    plan = preview_migration(
                        session.root, expected_sources=session.base, target_version=target_ver
                    )
                    result = plan.report()
                else:
                    if (
                        plan is None
                        or plan.root != session.root
                        or params.get("confirmed") is not True
                    ):
                        raise ValueError("Review and confirm the migration first.")
                    backup = apply_migration(plan, confirmed=True)
                    was_async = session._async_validation
                    session.close()
                    opened = ProjectSession(
                        session.root,
                        async_validation=was_async,
                        on_event=emit_event if was_async else None,
                    )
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
            write_frame({"id": req_id, "result": result})
        except Exception as exc:
            write_frame({"id": req_id, "error": str(exc) or type(exc).__name__})

    if session is not None:
        session.close()


if __name__ == "__main__":
    main()
