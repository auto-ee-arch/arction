"""Contract tests for the Studio engine's line-oriented protocol."""

import json
import subprocess
import sys
from pathlib import Path


def test_invalid_request_does_not_interrupt_protocol(tmp_path: Path) -> None:
    requests = [
        None,
        {"id": 1, "method": "project.create", "params": []},
        {"id": 2, "method": "project.create", "params": {"path": str(tmp_path / "design")}},
    ]
    completed = subprocess.run(
        [sys.executable, "-m", "arction.editor.rpc"],
        input="".join(json.dumps(request) + "\n" for request in requests),
        capture_output=True,
        text=True,
        timeout=15,
        check=False,
    )
    assert completed.returncode == 0, completed.stderr
    invalid_envelope, invalid_params, valid = map(json.loads, completed.stdout.splitlines())
    assert invalid_envelope == {"id": None, "error": "Request must be a JSON object."}
    assert invalid_params == {"id": 1, "error": "Request params must be a JSON object."}
    assert valid["id"] == 2
    assert "result" in valid
