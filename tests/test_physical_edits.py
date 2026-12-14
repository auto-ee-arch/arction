"""Check linked model edits through the same session used by Studio."""

from pathlib import Path

import pytest

from arction.editor.session import ProjectSession
from arction.initialize import initialize_project


def test_controller_rename_and_link_references(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path))
    root = initialize_project(tmp_path / "vehicle")
    (root / "topology" / "wiring.yaml").write_text("""
ecus:
  - id: ecu:host
    name: Host
    ecu_type: DOMAIN
    asil_capability: QM
    os_platform: LINUX
    connectors: [{id: 'conn:host'}]
    ethernet_ports: [{name: uplink, phy: 100BASE-T1, speed_mbps: 100}]
networks:
  - id: bus:body
    name: Body
    bus_type: CAN
    bitrate_kbps: 500
    nodes: ['ecu:host']
    controller_names: {'ecu:host': body}
ethernet_links:
  - id: link:uplink
    name: Uplink
    speed_mbps: 100
    a: {ecu_ref: 'ecu:host', port: uplink}
    b: {ecu_ref: 'ecu:other', port: eth}
""")
    session = ProjectSession(root)
    assert "conn:host" in session.reserved_ids()
    session.call("entity.rename", {"version": 0, "id": "ecu:host", "new": "ecu:zone"})
    session.call("project.save", {"version": 1})
    reopened = ProjectSession(root)
    data = {row["id"]: row["data"] for row in reopened.rows}
    assert data["bus:body"]["controller_names"] == {"ecu:zone": "body"}
    assert data["link:uplink"]["a"] == {"ecu_ref": "ecu:zone", "port": "uplink"}
    assert data["bus:body"]["nodes"] == ["ecu:zone"]
