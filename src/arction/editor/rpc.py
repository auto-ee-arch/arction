"""Private, newline-delimited UTF-8 protocol on the child process pipes."""

import json
import sys
from pathlib import Path

from arction.editor.documents import Record
from arction.editor.session import ProjectSession


def main() -> None:
    session = None
    for line in sys.stdin.buffer:
        request: Record = {}
        try:
            request = json.loads(line)
            method = request["method"]
            params = request.get("params", {})
            if method == "project.open":
                opened = ProjectSession(Path(params["path"]))
                result = opened.call("project.getTree", {"version": 0})
                session = opened
            elif session is None:
                raise ValueError("Open a project first.")
            else:
                result = session.call(method, params)
            message = json.dumps({"id": request["id"], "result": result}, allow_nan=False)
        except Exception as exc:
            message = json.dumps({"id": request.get("id"), "error": str(exc) or type(exc).__name__})
        sys.stdout.buffer.write(message.encode("utf-8") + b"\n")
        sys.stdout.buffer.flush()


if __name__ == "__main__":
    main()
