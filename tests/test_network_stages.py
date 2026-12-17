"""Editable network stages across two variant slices."""

import json
from copy import deepcopy
from pathlib import Path

import pytest

from arction.editor.documents import parse, render
from arction.editor.session import ProjectSession
from arction.initialize import initialize_project


def test_batch_network_stages_preserve_source_and_reassess_each_variant(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "profile"))
    root = initialize_project(
        tmp_path / "EV", variants=["Core", "Insight"], architecture="distributed",
        zones=2, network="AUTOMOTIVE_ETHERNET", additional_buses=["CAN_FD"],
    )
    path = root / "topology/controllers.yaml"
    original = path.read_text(encoding="utf-8")
    topology = parse(original)
    template = topology["networks"].pop(0)
    template.pop("modeling_stage")
    vlans = [20, 21, 40]
    for ecu in topology["ecus"]:
        ecu["ethernet_ports"][0]["vlan_ids"] = list(vlans)
    for vlan in vlans:
        bus = deepcopy(template)
        bus.update(id=f"bus:vlan{vlan}", name=f"VLAN {vlan}", vlan_id=vlan, wake_capable=True)
        if vlan == 21:
            bus["modeling_stage"] = "logical"
        topology["networks"].append(bus)
    path.write_text(render(topology, original), encoding="utf-8")
    before = path.read_bytes()
    studio = ProjectSession(root)
    blockers = [
        item for item in studio.report.release_blockers
        if item["code"] == "RELEASE-PHYSICAL-NETWORK"
    ]
    assert len(blockers) == 6
    assert {item["variant"] for item in blockers} == {"core", "insight"}
    assert all(item["field"] == "modeling_stage" for item in blockers)
    rows = json.loads(json.dumps([
        row for row in studio.rows if row["data"].get("bus_type") == "AUTOMOTIVE_ETHERNET"
    ]))
    for row in rows:
        row["data"]["modeling_stage"] = "physical"
    result = studio.call("project.batch", {"version": 0, "rows": rows})
    assert result["dirty"] == ["topology/controllers.yaml"]
    assert path.read_bytes() == before
    assert studio.store.snapshot.exists()
    assert not any(b["code"] == "RELEASE-PHYSICAL-NETWORK" for b in result["release_blockers"])
    assert set(result["network_analysis"]) == {"core", "insight"}
    for networks in result["network_analysis"].values():
        assert len(networks) == 3
        assert all(item["assessed"] and not item["scenarios"][0]["disconnected_members"]
                   for item in networks.values())
    with pytest.raises(ValueError, match="stale"):
        studio.call("project.batch", {"version": 0, "rows": rows})

    undo = studio.call("history.undo", {"version": studio.version})
    assert not undo["dirty"] and not undo["undo"]
    assert not studio.store.snapshot.exists()
    assert studio.sources["topology/controllers.yaml"].encode() == before
    assert all(b in undo["release_blockers"] for b in blockers)
    redo = studio.call("history.redo", {"version": studio.version})
    assert redo["network_analysis"] == result["network_analysis"]
    studio.call("project.save", {"version": studio.version})
    for bus in topology["networks"]:
        if bus["bus_type"] == "AUTOMOTIVE_ETHERNET":
            bus["modeling_stage"] = "physical"
    assert parse(path.read_text(encoding="utf-8")) == topology
    assert ProjectSession(root).state()["network_analysis"] == result["network_analysis"]
