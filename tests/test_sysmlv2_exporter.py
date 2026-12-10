"""Stage 3 tests: SysML v2 API JSON, textual notation port syntax, and mocked REST push."""

from __future__ import annotations

import re
from pathlib import Path

import httpx
import respx

from arction.connectors.sysml_api import push_sysmlv2
from arction.core.graph import build_graph
from arction.core.loader import load_project
from arction.core.slicer import slice_project_variant
from arction.exporters.sysmlv2 import (
    build_sysmlv2_elements,
    export_sysmlv2,
    render_sysmlv2_textual,
    sysml_uuid,
    validate_sysml_json,
)


def test_sysmlv2_uuid_determinism_and_self_validation(
    tmp_path: Path, example_poc_dir: Path
) -> None:
    loaded = load_project(example_poc_dir)
    graph, diags = build_graph(slice_project_variant(loaded, "flagship_ev"))
    assert diags == []

    # UUIDv5 stability
    u1 = sysml_uuid("auto-headlight-poc", "ecu:zonal_front")
    u2 = sysml_uuid("auto-headlight-poc", "ecu:zonal_front")
    assert u1 == u2

    elems = build_sysmlv2_elements(graph, variant="flagship_ev")
    assert validate_sysml_json(elems) == []
    types_present = {e["@type"] for e in elems}
    assert {
        "Package",
        "RequirementDefinition",
        "RequirementUsage",
        "SatisfyRequirementUsage",
        "PartDefinition",
        "PartUsage",
        "PortDefinition",
        "PortUsage",
        "ItemDefinition",
        "InterfaceDefinition",
        "FlowConnectionUsage",
        "ConnectionUsage",
        "AllocationUsage",
        "ConstraintUsage",
        "MetadataUsage",
    }.issubset(types_present)

    # Byte-identical determinism across two exports
    out1 = tmp_path / "sysml1"
    out2 = tmp_path / "sysml2"
    f1 = export_sysmlv2(graph, out1, variant="flagship_ev")
    f2 = export_sysmlv2(graph, out2, variant="flagship_ev")
    for p1, p2 in zip(f1, f2, strict=True):
        assert p1.read_bytes() == p2.read_bytes()


def test_sysmlv2_textual_port_direction_syntax(example_poc_dir: Path) -> None:
    loaded = load_project(example_poc_dir)
    graph, diags = build_graph(slice_project_variant(loaded, "flagship_ev"))
    assert diags == []
    text = render_sysmlv2_textual(graph, variant="flagship_ev")

    # Valid SysML v2: direction is inside `port def`, input usage uses `~` conjugation
    assert "port def Sig_body_ambient_light_luxPort {" in text
    assert "out item value : Sig_body_ambient_light_lux;" in text
    assert "port lux_value : Interfaces::Sig_body_ambient_light_luxPort;" in text
    assert "port ambient_lux : ~Interfaces::Sig_body_ambient_light_luxPort;" in text
    # Must NEVER emit invalid `: in ~Type` or `: out Type` port usage syntax
    assert not re.search(r"port\s+\w+\s*:\s*(in|out)\b", text)
    assert "allocate Functional::" in text


@respx.mock
def test_sysmlv2_rest_push_create_and_idempotent_update(example_poc_dir: Path) -> None:
    loaded = load_project(example_poc_dir)
    graph, diags = build_graph(slice_project_variant(loaded, "flagship_ev"))
    assert diags == []

    server = "https://sysml.example.test"
    # First push: project doesn't exist -> POST /projects + POST /projects/{id}/commits
    respx.get(f"{server}/projects").mock(return_value=httpx.Response(200, json=[]))
    respx.post(f"{server}/projects").mock(
        return_value=httpx.Response(
            201, json={"@id": "proj-123", "@type": "Project", "name": "auto-headlight-poc"}
        )
    )
    commit_route = respx.post(f"{server}/projects/proj-123/commits").mock(
        return_value=httpx.Response(201, json={"@id": "commit-001", "@type": "Commit"})
    )

    res1 = push_sysmlv2(graph, server_url=server, variant="flagship_ev")
    assert res1.created_project is True
    assert res1.project_id == "proj-123"
    assert res1.commit_id == "commit-001"
    assert res1.element_count > 50
    assert commit_route.called

    # Second push: project already exists -> reuses proj-123 with identical element @ids
    respx.get(f"{server}/projects").mock(
        return_value=httpx.Response(
            200,
            json=[{"@id": "proj-123", "@type": "Project", "name": "auto-headlight-poc"}],
        )
    )
    res2 = push_sysmlv2(graph, server_url=server, variant="flagship_ev")
    assert res2.created_project is False
    assert res2.project_id == "proj-123"
    assert res2.element_count == res1.element_count
