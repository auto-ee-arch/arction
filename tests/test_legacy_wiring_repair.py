"""Schema 1.2 projects containing a partial copy of an earlier electrical model."""

import json
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest
from typer.testing import CliRunner

from arction.cli import app
from arction.core.loader import load_project
from arction.editor import persistence
from arction.editor.documents import parse
from arction.editor.migration import apply_migration, preview_migration
from arction.editor.persistence import Store, read_sources


@pytest.fixture
def project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "profile"))
    root = tmp_path / "Mixed wiring"
    (root / "topology").mkdir(parents=True)
    (root / "arction.yaml").write_bytes(b"schema_version: '1.3'\r\nproject_name: Mixed\r\n")
    (root / "topology/ecu.yaml").write_text(
        """ecus:
  - id: ecu:front
    name: Front
    ecu_type: ZONAL
    asil_capability: ASIL_B
    os_platform: AUTOSAR_CP
    connectors:
      - id: conn:adc
        pins: [{pin: ai_1, role: ADC_IN}]
    hardware_channels: [{name: ai_1, channel_type: AI}]
""",
        encoding="utf-8",
    )
    return root


def test_repair_groups_185_fields_and_preserves_native_model(project: Path) -> None:
    topology = project / "topology/ecu.yaml"
    template = (
        topology.read_text(encoding="utf-8").split("ecus:\n")[1]
        + """    power_in:
      source_ref: pwr:fuse
      max_current_a: 12
      connector_id: conn:power
      pin: P1
    ethernet_ports:
      - name: eth
        phy: 100BASE-T1
        speed_mbps: 100
        connector_id: conn:eth
        pins: [A, B]
"""
    )
    content = "ecus:\n" + "".join(template.replace("front", f"front{i}") for i in range(37))
    content += """networks:
  - id: bus:auto
    name: Automatic
    bus_type: AUTOMOTIVE_ETHERNET
    bitrate_bps: 100000000
  - id: bus:explicit
    name: Explicit
    bus_type: AUTOMOTIVE_ETHERNET
    bitrate_bps: 100000000
    modeling_stage: logical
"""
    topology.write_bytes(content.replace("\n", "\r\n").encode("utf-8-sig"))
    original = read_sources(project)
    errors = load_project(project).errors
    findings = [e for e in errors if e.code == "LOAD-LEGACY-ELECTRICAL"]
    assert len(findings) == 185
    plan = preview_migration(project)
    assert not plan.blockers and not plan.replacements
    assert plan.changed_files == ["topology/ecu.yaml"]
    assert plan.original == original == read_sources(project)
    assert len(plan.archive_groups) == 5
    assert all(len(group["items"]) == 37 for group in plan.archive_groups)
    assert plan.archive_groups[0]["field"] == "ecus.connectors"
    first = plan.archive_groups[0]["items"][0]
    assert first["id"] == "ecu:front0" and first["detail"] == "conn:adc pins (ai_1)"
    assert {(e.entity_id, e.location.line) for e in findings if e.location} == {
        (item["id"], item["line"]) for g in plan.archive_groups for item in g["items"]
    }
    assert not (project.parent / "Mixed wiring-backups").exists()

    backup = apply_migration(plan, confirmed=True)
    assert (backup / "electrical-data/topology/ecu.yaml").read_bytes() == (
        original["topology/ecu.yaml"].encode()
    )
    assert json.loads((backup / "migration-report.json").read_bytes()) == plan.report()
    assert read_sources(backup / "original-project") == original
    assert not load_project(project).errors
    source = topology.read_bytes()
    assert source.startswith(b"\xef\xbb\xbfecus:\r\n")
    assert b"\n" not in source.replace(b"\r\n", b"")
    repaired = parse(source.decode())
    assert "modeling_stage" not in repaired["networks"][0]
    assert repaired["networks"][1]["modeling_stage"] == "logical"
    assert repaired["ecus"][0]["power_in"] == {"source_ref": "pwr:fuse", "max_current_a": 12}
    assert repaired["ecus"][0]["ethernet_ports"] == [
        {"name": "eth", "phy": "100BASE-T1", "speed_mbps": 100}
    ]
    clean = preview_migration(project)
    assert not clean.changed_files and not clean.archive_groups and not clean.blockers
    result = CliRunner().invoke(app, ["migrate", str(project), "--apply", "--yes"])
    assert result.exit_code == 0
    assert json.loads(result.stdout)["changed_files"] == []
    assert list(backup.parent.iterdir()) == [backup]


def test_cross_file_repair_previews_and_rolls_back(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (project / "topology/feeds.yaml").write_text(
        """power_domains:
  - id: pwr:main
    name: Main
    channels:
      - id: pwr:fuse
        name: Fuse
        rated_current_a: 10
        wire_gauge_mm2: 1.5
        output_terminal: OUT1
harnesses:
  - id: hrn:old
    wires: [{id: wire:obsolete}]
""",
        encoding="utf-8",
    )
    plan = preview_migration(project)
    fields = {g["field"]: g["items"][0]["detail"] for g in plan.archive_groups}
    assert fields["power_domains.channels.output_terminal"] == "OUT1"
    assert "wire:obsolete" in fields["harnesses"]
    assert not plan.blockers
    real_replace = persistence._replace

    def fail_on_second_file(path: Path, text: str) -> None:
        if path.name == "feeds.yaml":
            raise OSError("interrupted")
        real_replace(path, text)

    monkeypatch.setattr(persistence, "_replace", fail_on_second_file)
    with pytest.raises(OSError, match="interrupted"):
        apply_migration(plan, confirmed=True)
    assert read_sources(project) == plan.original
    assert not Store(project).journal.exists()


@pytest.mark.parametrize("conflict", ["", "occupied", "duplicates", "variants", "no channel"])
def test_io_conversion_requires_existing_resources(project: Path, conflict: str) -> None:
    (project / "functional").mkdir()
    (project / "functional/sensors.yaml").write_text(
        """logical_components:
  - id: comp:sensor
    name: Sensor
    inputs: [{name: temp, interface_ref: 'sig:temp', hardware_io: AI}]
""",
        encoding="utf-8",
    )
    (project / "deployment").mkdir()
    data = """software_allocations:
  - {id: 'alloc:sw', component_ref: 'comp:sensor', ecu_ref: 'ecu:front'}
pinout_mappings:
"""
    mapping = """  - id: pinout:sensor
    ecu_ref: ecu:front
    logical_ref: comp:sensor.in.temp
    connector_id: conn:adc
    pin: ai_1
    expected_role: ADC_IN
    description: Keep this note
    asil: ASIL_B
    tags: [batch]
    req_refs: [REQ-TEMP]
"""
    data += mapping
    if conflict == "occupied":
        data += """io_allocations:
  - id: alloc:existing
    ecu_ref: ecu:front
    port_ref: comp:sensor.in.temp
    channel_type: AI
    channel: ai_1
"""
    elif conflict == "duplicates":
        data += mapping.replace("pinout:sensor", "pinout:duplicate")
    elif conflict == "variants":
        data += "    variants: [winter]\n"
    elif conflict == "no channel":
        path = project / "topology/ecu.yaml"
        path.write_text(path.read_text().split("    hardware_channels")[0], encoding="utf-8")
    (project / "deployment/io.yaml").write_text(data, encoding="utf-8")
    plan = preview_migration(project)
    assert not plan.blockers
    repaired = load_project(project, sources=plan.proposed)
    if conflict:
        assert plan.warnings and not plan.replacements
        expected = ["alloc:existing"] if conflict == "occupied" else []
        assert [x.id for x in repaired.io_allocations] == expected
    else:
        assert not plan.warnings and plan.replacements[0]["kind"] == "io_allocation"
        (allocation,) = repaired.io_allocations
        assert allocation.id == "alloc:sensor" and allocation.port_ref == "comp:sensor.in.temp"
        assert allocation.req_refs == ["REQ-TEMP"] and allocation.variants == ["all"]
        assert allocation.asil == "ASIL_B" and allocation.tags == ["batch"]
        assert allocation.description == "Keep this note"


def test_cli_confirmation_preflight_and_recovery(project: Path) -> None:
    runner = CliRunner()
    command = ["migrate", str(project)]
    bad = project / "topology/invalid.yaml"
    bad.write_text("networks: [invalid]\n", encoding="utf-8")
    original = read_sources(project)
    preview = runner.invoke(app, command)
    assert preview.exit_code == 0 and json.loads(preview.stdout)["blockers"]
    assert runner.invoke(app, [*command, "--apply", "--yes"]).exit_code == 1
    assert original == read_sources(project)
    bad.write_text("networks: []\n", encoding="utf-8")
    before = read_sources(project)
    assert runner.invoke(app, [*command, "--apply"], input="n\n").exit_code == 0
    assert before == read_sources(project)
    store = Store(project)
    store.autosave(before, {**before, "topology/invalid.yaml": "networks: [] # edit\n"})
    assert runner.invoke(app, [*command, "--apply", "--yes"]).exit_code == 1
    assert not (project.parent / "Mixed wiring-backups").exists()
    store.autosave(before, before)
    applied = runner.invoke(app, [*command, "--apply", "--yes"])
    assert applied.exit_code == 0 and "Archived legacy wiring." in applied.stdout
    assert not load_project(project).errors


def test_rpc_rejects_stale_session_and_plan_then_reopens(project: Path) -> None:
    with subprocess.Popen(
        [sys.executable, "-m", "arction.editor.rpc"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        text=True,
        encoding="utf-8",
    ) as engine:

        def call(method: str, **params: Any) -> dict[str, Any]:
            assert engine.stdin and engine.stdout
            data = {"id": 1, "method": method, "params": {"version": 0, **params}}
            engine.stdin.write(json.dumps(data) + "\n")
            engine.stdin.flush()
            response: dict[str, Any] = json.loads(engine.stdout.readline())
            return response

        assert "result" in call("project.open", path=str(project))
        file = project / "topology/ecu.yaml"
        file.write_text(file.read_text() + "# external\n", encoding="utf-8")
        assert "outside Studio" in call("project.migrationPreview")["error"]
        call("project.open", path=str(project))
        assert call("project.migrationPreview")["result"] == preview_migration(project).report()
        assert "confirm" in call("project.migrate")["error"]
        file.write_text(file.read_text() + "# second edit\n", encoding="utf-8")
        assert "changed after preview" in call("project.migrate", confirmed=True)["error"]
        call("project.open", path=str(project))
        call("project.migrationPreview")
        result = call("project.migrate", confirmed=True)["result"]
        assert Path(result["backup"]).is_dir()
        assert not result["state"]["dirty"]
        assert all(i["code"] != "LOAD-LEGACY-ELECTRICAL" for i in result["state"]["issues"])
        assert not call("project.migrationPreview")["result"]["changed_files"]
        assert engine.stdin
        engine.stdin.close()
