"""Studio drafts, variant previews and releases for mixed physical networks."""

import json
from copy import deepcopy
from pathlib import Path
from typing import Any

import pytest

from arction.core.ethernet import physical_path
from arction.editor.delivery import release
from arction.editor.documents import LAYERS, Record
from arction.editor.session import ProjectSession
from arction.initialize import initialize_project

DOMAIN = "bus:automotive_ethernet"
CENTRAL = "ecu:central_computer_1"
FIRST = "ecu:zone_controller_1"
LAST = "ecu:zone_controller_3"
LIN = "bus:zone_controller_1_lin_1"


def call(studio: ProjectSession, method: str, **params: Any) -> Record:
    return studio.call(method, {"version": studio.version, **params})


def data(studio: ProjectSession, uid: str) -> Record:
    item: Record = call(studio, "entity.get", id=uid)["data"]
    return deepcopy(item)


def create(collection: str, **fields: Any) -> Record:
    return {
        "kind": collection,
        "create": True,
        "file": f"{LAYERS[collection]}/{collection}.yaml",
        "data": fields,
    }


@pytest.fixture
def studio(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> ProjectSession:
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "profile"))
    root = initialize_project(
        tmp_path / "Vehicle",
        variants=["Base", "Premium"],
        architecture="zonal",
        zones=3,
        network="AUTOMOTIVE_ETHERNET",
        ethernet_layout="cascade",
        speed_mbps=1000,
        vlan=12,
        switch_ports=3,
        local_buses=["CAN_FD", "LIN"],
    )
    editor = ProjectSession(root)
    assert all(issue["code"] != "DESIGN-EMPTY" for issue in editor.report.issues)
    assert any(row["code"] == "RELEASE-REQUIREMENTS"
               for row in editor.report.release_blockers)
    rows = [
        create("requirements", id="req:lights", title="Lighting"),
        create(
            "functions",
            id="fn:lights",
            name="Control lighting",
            req_refs=["req:lights"],
            component_refs=["comp:lights"],
        ),
        create("logical_components", id="comp:lights", name="Lighting logic"),
        create(
            "software_allocations",
            id="alloc:lights",
            component_ref="comp:lights",
            ecu_ref=FIRST,
        ),
    ]
    # The last zone and its local peripherals are optional. The shared Ethernet
    # domain and its cables must adapt automatically to the smaller vehicle.
    for row in editor.rows:
        if row["kind"] in {"ecus", "networks"} and "zone_controller_3" in row["id"]:
            rows.append({**row, "data": {**row["data"], "variants": ["premium"]}})
    call(editor, "project.batch", rows=rows)
    saved = call(editor, "project.save")
    assert not [issue for issue in saved["issues"] if issue["severity"] == "ERROR"]
    return ProjectSession(root)


def test_preview_matches_both_released_networks(studio: ProjectSession, tmp_path: Path) -> None:
    result = release(studio, {"version": studio.version, "out": str(tmp_path)})
    assert set(result["variants"]) == {"base", "premium"}
    for trim, count in (("base", 2), ("premium", 3)):
        preview = call(studio, "project.getGraph", variant=trim)
        graph = preview["graph"]
        folder = Path(result["path"]) / trim
        released = json.loads((folder / "graph.json").read_text(encoding="utf-8"))
        assert (folder / "manifest.sha256").is_file()
        assert released["viewpoints"]["physical"] == graph["viewpoints"]["physical"]
        assert released["viewpoints"]["network"] == graph["viewpoints"]["network"]

        domain = next(b for b in graph["viewpoints"]["network"]["buses"] if b["id"] == DOMAIN)
        assert domain["vlan_id"] == 12
        assert (LAST in domain["nodes"]) == (trim == "premium")
        physical = graph["viewpoints"]["physical"]
        assert DOMAIN not in {node["id"] for node in physical["nodes"]}
        buses = {b["id"]: b for b in physical["buses"]}
        assert len(buses) == 2 * count
        assert {b["bus_type"] for b in buses.values()} == {"CAN_FD", "LIN"}
        assert buses[LIN]["controller_names"][FIRST] == "lin1"
        first = next(ecu for ecu in physical["ecus"] if ecu["id"] == FIRST)
        assert first["ethernet_switches"][0]["ports"] == ["eth1", "eth2", "eth3"]
        assert first["ethernet_ports"][1]["phy"] == "1000BASE-T1"
        assert not first["ethernet_ports"][1].get("pins")
        expected = [f"link:ethernet_{i}" for i in range(1, count + 1)]
        assert [c["id"] for c in physical["ethernet_links"]] == expected
        assert physical["ethernet_links"][1]["a"] == {"ecu_ref": FIRST, "port": "eth2"}
        assert {e["id"] for e in physical["edges"] if e["kind"] == "ethernet_link"} == set(expected)
        assert ("link:ethernet_3" in preview["preview"]) == (trim == "premium")
        endpoint = f"ecu:zone_controller_{count}"
        assert physical_path(studio.report.graphs[trim], 12, CENTRAL, endpoint) == expected


def test_controller_and_port_conflicts_survive_save_and_repair(
    studio: ProjectSession, tmp_path: Path
) -> None:
    link = data(studio, "link:ethernet_2")
    bus = data(studio, LIN)
    link["a"]["port"] = "eth1"  # Already occupied by the cable to the central computer.
    bus["controller_names"][FIRST] = "can1"  # Already assigned to the local CAN FD bus.
    call(
        studio,
        "project.batch",
        rows=[{"id": item["id"], "data": item} for item in (link, bus)],
    )
    call(studio, "project.save")
    reopened = ProjectSession(studio.root)
    for trim in ("base", "premium"):
        issues = [i for i in reopened.report.issues if i["variant"] == trim]
        assert {"ETH-OCCUPIED", "BUS-CONTROLLER"} <= {i["code"] for i in issues}
    assert not reopened.state()["active"]
    with pytest.raises(ValueError, match=r"ETH-OCCUPIED|BUS-CONTROLLER"):
        release(reopened, {"version": reopened.version, "out": str(tmp_path)})
    assert not list(tmp_path.glob("release-*"))

    # Repair by choosing the spare switch port and a free local controller.
    saved_link = data(reopened, link["id"])
    saved_bus = data(reopened, LIN)
    assert saved_link["a"]["port"] == "eth1"
    assert saved_bus["controller_names"][FIRST] == "can1"
    saved_link["a"]["port"] = "eth3"
    saved_bus["controller_names"][FIRST] = "lin2"
    for item in (saved_link, saved_bus):
        call(reopened, "entity.update", id=item["id"], data=item)
    call(reopened, "project.save")
    repaired = ProjectSession(reopened.root)
    result = release(repaired, {"version": repaired.version, "out": str(tmp_path)})
    assert set(result["variants"]) == {"base", "premium"}
    preview = call(repaired, "project.getGraph", variant="premium")["preview"]
    assert preview[LIN]["controller_names"][FIRST] == "lin2"
    assert preview[link["id"]]["a"]["port"] == "eth3"


def test_invalid_vlan_blocks_release_even_with_a_valid_base_preview(
    studio: ProjectSession, tmp_path: Path
) -> None:
    last = data(studio, LAST)
    last["ethernet_ports"][0]["vlan_ids"] = [20]
    call(studio, "entity.update", id=LAST, data=last)
    call(studio, "project.save")
    reopened = ProjectSession(studio.root)
    assert set(reopened.state()["active"]) == {"base", "premium"}
    assert any(
        entry["key"] == "physical_network" and entry["status"] == "failed"
        and entry["variant"] == "premium" and LAST in entry["refs"]
        for entry in reopened.report.coverage
    )
    with pytest.raises(ValueError, match="ETH-UNREACHABLE"):
        release(reopened, {"version": reopened.version, "out": str(tmp_path)})
    assert not list(tmp_path.glob("release-*"))
