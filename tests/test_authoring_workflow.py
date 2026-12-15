"""Exercise the same offline pipe and commands used by the Electron client."""

import json
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest
from typer.testing import CliRunner

from arction.cli import app


def test_headlight_from_empty_folder_to_two_releases(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path))
    root = tmp_path / "Automatic headlight"
    with subprocess.Popen(
        [sys.executable, "-m", "arction.editor.rpc"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        text=True,
        encoding="utf-8",
    ) as engine:
        version = 0

        def call(method: str, **params: Any) -> dict[str, Any]:
            nonlocal version
            assert engine.stdin and engine.stdout
            if method not in {"project.create", "project.open"}:
                params["version"] = version
            engine.stdin.write(json.dumps({"id": 1, "method": method, "params": params}) + "\n")
            engine.stdin.flush()
            response = json.loads(engine.stdout.readline())
            assert "error" not in response, response
            result: dict[str, Any] = response["result"]
            version = result.get("version", version)
            return result

        try:
            project = call("project.create", path=str(root), name="Automatic headlight")
            assert "DESIGN-EMPTY" not in {issue["code"] for issue in project["issues"]}
            assert any(row["code"] == "RELEASE-REQUIREMENTS"
                       for row in project["release_blockers"])

            def row(kind: str, /, **data: Any) -> dict[str, Any]:
                return {
                    "kind": kind,
                    "create": True,
                    "data": data,
                    "file": f"{project['layers'][kind]}/{kind}.yaml",
                }

            call(
                "project.batch",
                rows=[
                    row("requirements", id="req:vehicle", title="Lighting", kind="Vehicle"),
                    row(
                        "requirements",
                        id="req:system",
                        title="Headlights",
                        kind="System",
                        parent_ref="req:vehicle",
                    ),
                    row(
                        "requirements",
                        id="req:auto",
                        title="Automatic beam",
                        kind="Subsystem",
                        parent_ref="req:system",
                    ),
                ],
            )
            call("project.save")
            reopened = call("project.open", path=str(root))
            assert any(row["id"] == "req:auto" for row in reopened["release_blockers"])
            topology = call("topology.preview", architecture="distributed", zones=2, network="CAN")
            sender, receiver = [e["id"] for e in topology["ecus"]]
            bus = topology["networks"][0]["id"]
            port = {"name": "lux", "interface_ref": "sig:lux"}
            design = [
                row("functions", id="fn:auto", name="Automatic beam", req_refs=["req:auto"]),
                row(
                    "functions",
                    id="fn:read",
                    name="Read",
                    parent_ref="fn:auto",
                    component_refs=["comp:read"],
                ),
                row(
                    "functions",
                    id="fn:control",
                    name="Control",
                    parent_ref="fn:auto",
                    component_refs=["comp:control"],
                ),
                row("logical_components", id="comp:read", name="Read", outputs=[port]),
                row("logical_components", id="comp:control", name="Control", inputs=[port]),
                row("signals", id="sig:lux", name="Lux", datatype="uint16", bit_length=16),
                row(
                    "functional_chains",
                    id="fc:lux",
                    name="Lux",
                    e2e_latency_budget_ms=100,
                    steps=[
                        {
                            "from": "comp:read.out.lux",
                            "to": "comp:control.in.lux",
                            "interface": "sig:lux",
                        }
                    ],
                ),
                row(
                    "software_allocations",
                    id="alloc:read",
                    component_ref="comp:read",
                    ecu_ref=sender,
                ),
                row(
                    "software_allocations",
                    id="alloc:control",
                    component_ref="comp:control",
                    ecu_ref=receiver,
                ),
                row(
                    "frames",
                    id="frm:lux",
                    name="Lux",
                    bus_type="CAN",
                    can_id=1,
                    dlc=8,
                    cycle_time_ms=10,
                    signals=[{"signal_ref": "sig:lux", "start_bit": 0, "byte_order": "intel"}],
                ),
                row(
                    "communication_bindings",
                    id="bind:lux",
                    frame_binding={
                        "frame_ref": "frm:lux",
                        "bus_ref": bus,
                        "tx_ecu_ref": sender,
                        "rx_ecu_refs": [receiver],
                    },
                ),
                row("variants", id="premium", name="Premium"),
                *(row(kind, **entity) for kind, entries in topology.items() for entity in entries),
            ]
            state = call("project.batch", rows=design)
            assert not [i for i in state["issues"] if i["severity"] == "ERROR"]
            call("project.save")
            release = call("project.release", out=str(tmp_path))
            for variant in ["default", "premium"]:
                bundle = Path(release["path"]) / variant
                assert (bundle / "manifest.sha256").exists()
                payload = json.loads((bundle / "graph.json").read_text())
                assert "fn:auto" in payload["traceability"]["forward"]["req:auto"]
        finally:
            assert engine.stdin
            engine.stdin.close()
            engine.wait(timeout=15)

    runner = CliRunner()
    for command in ("check", "build"):
        args = [command, str(root), "--all-variants"]
        if command == "build":
            args += ["--out", str(tmp_path / "cli")]
        result = runner.invoke(app, args)
        assert result.exit_code == 0, result.output
