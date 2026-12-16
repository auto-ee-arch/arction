"""Phase 1 regression tests: security, RPC resilience, persistence rollback, and escaping."""

from __future__ import annotations

import copy
import json
import subprocess
import sys
from pathlib import Path
from unittest.mock import patch

import httpx
import pytest
import respx

from arction.connectors.alm.file_provider import FileAlmProvider
from arction.connectors.alm.sync import create_alm_provider, pull_alm_requirements
from arction.connectors.http import is_same_origin, request_with_retry, validate_endpoint_url
from arction.connectors.sysml_api import push_sysmlv2
from arction.core.diff import _entity_snapshots, diff_projects
from arction.core.graph import build_graph
from arction.core.loader import load_project
from arction.editor.persistence import Store, read_sources
from arction.exporters.c_headers import _sanitized_comment, export_c_headers
from arction.exporters.diagram import render_sequence_mermaid, render_state_machine_mermaid
from arction.exporters.graph_json import _safe_path_segment
from arction.exporters.ldf import render_bus_ldf
from arction.exporters.sysmlv2 import _sysml_comment
from arction.importers.arxml_importer import import_arxml
from arction.initialize import initialize_project
from arction.schema.project import AlmSettings


def test_rpc_survives_non_object_json_and_supports_close(tmp_path: Path) -> None:
    """Malformed JSON or non-dict payloads must return an error without crashing the RPC worker."""
    project = initialize_project(tmp_path / "rpc_proj", name="RPC Proj")
    payloads = [
        "[1, 2, 3]",
        "null",
        '"hello"',
        "{bad json",
        json.dumps({"id": 1, "method": "project.open", "params": {"path": str(project)}}),
        json.dumps(
            {
                "id": 2,
                "method": "project.create",
                "params": {"path": str(tmp_path / "x"), "evil": 1},
            }
        ),
        json.dumps({"id": 3, "method": "project.close", "params": {}}),
        json.dumps({"id": 4, "method": "project.getTree", "params": {"version": 0}}),
    ]
    proc = subprocess.run(
        [sys.executable, "-m", "arction.editor.rpc"],
        input=("\n".join(payloads) + "\n").encode("utf-8"),
        capture_output=True,
        check=True,
        timeout=30,
    )
    lines = [json.loads(line) for line in proc.stdout.decode("utf-8").splitlines() if line.strip()]
    assert len(lines) == len(payloads)
    # First 4 invalid requests return errors while worker stays alive
    for resp in lines[:4]:
        assert resp["id"] is None
        assert "error" in resp
    # 5th opens project cleanly
    assert lines[4]["id"] == 1
    assert "result" in lines[4]
    # 6th rejects unknown create kwarg
    assert lines[5]["id"] == 2
    assert "Unsupported parameters" in lines[5]["error"]
    # 7th closes session
    assert lines[6]["id"] == 3
    assert lines[6]["result"] == {"closed": True}
    # 8th confirms session is closed
    assert lines[7]["id"] == 4
    assert "Open a project first" in lines[7]["error"]


def test_store_commit_reverts_written_files_on_concurrent_modification(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """If file 2 was modified concurrently mid-commit, file 1 must still roll back cleanly."""
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "appdata"))
    root = initialize_project(tmp_path / "proj", name="Rollback Test")
    (root / "requirements" / "a.yaml").write_text("requirements: []\n", encoding="utf-8")
    (root / "requirements" / "b.yaml").write_text("requirements: []\n", encoding="utf-8")

    base = read_sources(root)
    updated = dict(base)
    updated["requirements/a.yaml"] = "requirements:\n  - id: req:a\n    title: A\n"
    updated["requirements/b.yaml"] = "requirements:\n  - id: req:b\n    title: B\n"

    store = Store(root)
    original_replace = __import__("arction.editor.persistence", fromlist=["_replace"])._replace

    def inject_race(path: Path, text: str) -> None:
        original_replace(path, text)
        if path.name == "a.yaml":
            # Simulate external modification to b.yaml after a.yaml is written
            (root / "requirements" / "b.yaml").write_text("# external edit\n", encoding="utf-8")

    with (
        patch("arction.editor.persistence._replace", side_effect=inject_race),
        pytest.raises(ValueError, match=r"Concurrent modification: requirements/b\.yaml"),
    ):
        store.commit(base, updated, lambda _saved: None)

    # a.yaml must be rolled back to its original content; b.yaml keeps external edit
    assert (root / "requirements" / "a.yaml").read_text(encoding="utf-8") == "requirements: []\n"
    assert (root / "requirements" / "b.yaml").read_text(encoding="utf-8") == "# external edit\n"
    assert not store.journal.exists()


def test_loader_rejects_symlinks_escaping_project(tmp_path: Path) -> None:
    root = initialize_project(tmp_path / "sym_proj", name="Symlink Test")
    secret = tmp_path / "outside.yaml"
    secret.write_text("requirements: []\n", encoding="utf-8")
    link = root / "requirements" / "escape.yaml"
    link.symlink_to(secret)

    loaded = load_project(root)
    assert any(err.code == "LOAD-IO" and "escape.yaml" in err.message for err in loaded.errors)


def test_diff_blocks_untrusted_plugins_by_default_and_tracks_io_and_fmea(
    tmp_path: Path, example_poc_dir: Path
) -> None:
    loaded = load_project(example_poc_dir)
    # Inject a fake malicious plugin entry on head copy
    head = copy.deepcopy(loaded)
    head.config = head.config.model_copy(
        update={"drc": head.config.drc.model_copy(update={"plugins": ["nonexistent_plugin_xyz"]})}
    )
    # With allow_plugins=False (default), diff must NOT import head's plugin
    report = diff_projects(
        loaded, head, base_label="base", head_label="head", include_drc=True
    )
    assert report.drc_findings is not None

    # Verify FmeaRating :: parsing resolves actual entity ASIL (not fallback ASIL_A)
    graph, diags = build_graph(loaded)
    assert diags == []
    snaps = _entity_snapshots(graph)
    for fm_id, (_dump, eff_asil) in snaps.items():
        if fm_id.startswith("fm:ecu.zonal_front::"):
            assert eff_asil == max(
                graph.ecus["ecu:zonal_front"].asil,
                graph.ecus["ecu:zonal_front"].asil_capability,
            )


def test_connector_url_validation_same_origin_and_non_idempotent_retry() -> None:
    assert validate_endpoint_url("https://alm.example.com/") == "https://alm.example.com"
    assert validate_endpoint_url("http://localhost:8080/") == "http://localhost:8080"
    with pytest.raises(ValueError, match="plaintext HTTP"):
        validate_endpoint_url("http://alm.example.com")
    with pytest.raises(ValueError, match="embed credentials"):
        validate_endpoint_url("https://user:pass@alm.example.com")

    assert is_same_origin("https://sysml.example.test", "/projects?page=2")
    assert is_same_origin("https://sysml.example.test", "https://sysml.example.test/projects")
    assert not is_same_origin("https://sysml.example.test", "https://evil.example.test/steal")

    # POST must not retry on 500 by default (prevents duplicate mutations)
    with respx.mock:
        route = respx.post("https://api.example.test/items").mock(
            return_value=httpx.Response(500)
        )
        with (
            httpx.Client(base_url="https://api.example.test") as client,
            pytest.raises(httpx.HTTPStatusError),
        ):
            request_with_retry(client, "POST", "/items", max_retries=3, backoff_base_s=0.0)
        assert route.call_count == 1


@respx.mock
def test_sysml_push_rejects_cross_origin_link_header(example_poc_dir: Path) -> None:
    loaded = load_project(example_poc_dir)
    graph, _ = build_graph(loaded)
    respx.get("https://sysml.example.test/projects").mock(
        return_value=httpx.Response(
            200,
            json=[],
            headers={"Link": '<https://attacker.example/steal>; rel="next"'},
        )
    )
    with pytest.raises(RuntimeError, match="cross-origin pagination"):
        push_sysmlv2(graph, server_url="https://sysml.example.test")


def test_alm_file_path_containment_and_pull_preserves_metadata(tmp_path: Path) -> None:
    root = initialize_project(tmp_path / "alm_proj", name="ALM Proj")
    outside = tmp_path / "secret.json"
    outside.write_text('{"requirements": []}', encoding="utf-8")

    with pytest.raises(ValueError, match="escapes project root"):
        create_alm_provider(
            AlmSettings(provider="file", file_path="../secret.json"),
            project_root=root,
        )

    (root / "requirements" / "reqs.yaml").write_text(
        "requirements:\n"
        "  - id: req:parent\n"
        "    title: Parent\n"
        "    kind: system\n"
        "  - id: req:child\n"
        "    title: Child\n"
        "    kind: functional\n"
        "    parent_ref: req:parent\n"
        "    variants: [default]\n"
        "    tags: [lighting]\n",
        encoding="utf-8",
    )
    alm_file = root / "alm_export.json"
    alm_file.write_text(
        json.dumps(
            {
                "requirements": [
                    {
                        "req_id": "req:child",
                        "title": "Child Updated",
                        "status": "Approved",
                        "asil": "ASIL_B",
                    }
                ]
            }
        ),
        encoding="utf-8",
    )
    loaded = load_project(root)
    graph, diags = build_graph(loaded)
    assert diags == []
    provider = FileAlmProvider(alm_file)
    pull_alm_requirements(graph, provider, project_root=root, write=True)

    reloaded = load_project(root)
    assert reloaded.errors == []
    child = next(r for r in reloaded.requirements if r.id == "req:child")
    assert child.title == "Child Updated"
    assert child.parent_ref == "req:parent"
    assert child.kind == "functional"
    assert child.tags == ["lighting"]
    assert child.variants == ["default"]


def test_exporters_sanitization_and_safe_paths(tmp_path: Path, example_poc_dir: Path) -> None:
    assert "*/" not in _sanitized_comment("foo */ bar /* baz\r\nline")
    assert "/*" not in _sanitized_comment("foo */ bar /* baz\r\nline")
    assert "*/" not in _sysml_comment("a */ b\r\nc")
    assert _safe_path_segment("v1.0.0") == "v1.0.0"
    assert "/" not in _safe_path_segment("v1/../../evil")

    loaded = load_project(example_poc_dir)
    graph, diags = build_graph(loaded)
    assert diags == []

    # Check newline sanitization in Mermaid & LDF & C header filename collision
    if graph.state_machines:
        sm_id = next(iter(graph.state_machines))
        graph.state_machines[sm_id] = graph.state_machines[sm_id].model_copy(
            update={"name": "Mode\nInjected"}
        )
        mmd = render_state_machine_mermaid(graph, sm_id)
        assert "Mode\nInjected" not in mmd
    if graph.sequences:
        seq_id = next(iter(graph.sequences))
        graph.sequences[seq_id] = graph.sequences[seq_id].model_copy(
            update={"name": "Seq\r\nInjected"}
        )
        mmd = render_sequence_mermaid(graph, seq_id)
        assert "\r\nInjected" not in mmd
    lin_buses = [b for b in graph.buses.values() if b.bus_type == "LIN"]
    if lin_buses:
        ldf_txt = render_bus_ldf(graph, lin_buses[0])
        assert ldf_txt

    # Verify bus:services does not collide with arction_services.h
    bus_ids = [b.id for b in graph.buses.values() if b.bus_type in {"CAN", "CAN_FD"}]
    if bus_ids and graph.services:
        bus = graph.buses[bus_ids[0]]
        bus_copy = bus.model_copy(update={"id": "bus:services"})
        graph.buses["bus:services"] = bus_copy
        written = export_c_headers(graph, tmp_path / "hdrs")
        names = [p.name for p in written]
        assert "arction_services.h" in names
        assert "arction_services_2.h" in names


def test_arxml_importer_skips_cantools_fallback_on_doctype(tmp_path: Path) -> None:
    arxml = tmp_path / "xxe.arxml"
    arxml.write_text(
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<!DOCTYPE AUTOSAR [ <!ENTITY xxe "secret"> ]>\n'
        '<AUTOSAR xmlns="http://autosar.org/schema/r4.0"><AR-PACKAGES/></AUTOSAR>\n',
        encoding="utf-8",
    )
    report = import_arxml(arxml, tmp_path / "out")
    assert any("DOCTYPE/ENTITY" in w for w in report.warnings)
