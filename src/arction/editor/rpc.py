"""Private, newline-delimited UTF-8 protocol on the child process pipes."""

import json
import sys
from pathlib import Path

from arction.editor.delivery import release
from arction.editor.documents import Record
from arction.editor.session import ProjectSession
from arction.initialize import generate_topology, initialize_project


def main() -> None:
    session = None
    for line in sys.stdin.buffer:
        request: Record = {}
        try:
            request = json.loads(line)
            method = request["method"]
            params = request.get("params", {})
            if method in {"project.open", "project.create"}:
                path = (
                    initialize_project(**params)
                    if method == "project.create"
                    else Path(params["path"])
                )
                opened = ProjectSession(path)
                result = opened.call("project.getTree", {"version": 0})
                session = opened
            elif session is None:
                raise ValueError("Open a project first.")
            elif method == "project.release":
                result = release(session, params)
            elif method == "topology.preview":
                if params.pop("version") != session.version:
                    raise ValueError("Reopen the topology wizard to refresh the design.")
                result = generate_topology(existing=[row["id"] for row in session.rows], **params)
            else:
                result = session.call(method, params)
            message = json.dumps({"id": request["id"], "result": result}, allow_nan=False)
        except Exception as exc:
            message = json.dumps({"id": request.get("id"), "error": str(exc) or type(exc).__name__})
        sys.stdout.buffer.write(message.encode("utf-8") + b"\n")
        sys.stdout.buffer.flush()


if __name__ == "__main__":
    main()
