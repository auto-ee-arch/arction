"""Arction 0.7 architecture views (ADR 0042): ARC01 requirement governance and end-to-end
traceability, ARC02 drag-to-connect port wiring, ARC03 cross-view function focus.

B2-based acceptance checks (ARC01-AC1, REG-003, ARC03-AC1) run on isolated copies of the
read-only ``/ee-arch-example1`` snapshot.
"""

from __future__ import annotations

import json
import shutil
import time
from pathlib import Path
from typing import Any

import pytest

from arction.analysis.related_objects import (
    PAYLOAD_SCHEMA,
    export_architecture_payload,
    related_objects,
)
from arction.analysis.requirement_governance import (
    analyze_requirement_governance,
    changed_governed_fields,
    normalize_text,
    requirement_content_hash,
)
from arction.analysis.traceability import build_end_to_end_trace, build_trace_matrix
from arction.core.graph import ArchitectureGraph, build_graph
from arction.core.loader import load_project
from arction.editor.architecture_ops import child_requirement_id
from arction.editor.migration import apply_migration, preview_migration
from arction.editor.persistence import read_sources
from arction.editor.session import ProjectSession

EXAMPLE1_DIR = Path("/ee-arch-example1")
AEB = "fn:automaticemergencybraking"


# --------------------------------------------------------------------------------------
# Fixtures and helpers
# --------------------------------------------------------------------------------------


def _write(root: Path, rel: str, text: str) -> None:
    path = root / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def _copy_example1(tmp_path: Path, name: str = "b2", *, upgrade: bool = False) -> Path:
    if not EXAMPLE1_DIR.is_dir():
        pytest.skip("/ee-arch-example1 not mounted")
    dst = tmp_path / name
    shutil.copytree(EXAMPLE1_DIR, dst, ignore=shutil.ignore_patterns(".git"))
    if upgrade:
        apply_migration(preview_migration(dst, target_version="1.4"), confirmed=True)
    return dst


def _graph(root: Path) -> ArchitectureGraph:
    loaded = load_project(root)
    assert not loaded.errors, loaded.errors
    graph, errors = build_graph(loaded)
    assert not errors, errors
    return graph


def _call(session: ProjectSession, method: str, **params: Any) -> dict[str, Any]:
    return session.call(method, {"version": session.version, **params})


def _row(session: ProjectSession, entity_id: str) -> dict[str, Any]:
    return next(r for r in session.rows if r["id"] == entity_id)


def _data(session: ProjectSession, entity_id: str) -> dict[str, Any]:
    return json.loads(json.dumps(_row(session, entity_id)["data"]))


def _errors(session: ProjectSession) -> list[dict[str, Any]]:
    return [i for i in session.report.issues if i.get("severity") == "ERROR"]


def _ecu(ecu_id: str, name: str | None = None) -> str:
    return (
        f"  - id: {ecu_id}\n    name: {name or ecu_id}\n    ecu_type: DOMAIN\n"
        "    asil_capability: ASIL_D\n    os_platform: AUTOSAR_CP\n"
    )


def _req_project(root: Path, schema: str = "1.4") -> Path:
    _write(root, "arction.yaml", f"project_name: P\nschema_version: '{schema}'\n")
    _write(
        root,
        "requirements/reqs.yaml",
        "requirements:\n"
        "  - id: REQ-TOP\n    title: Top level braking\n    asil: ASIL_B\n"
        "  - id: REQ-CHILD\n    title: Child\n    parent_ref: REQ-TOP\n"
        "  - id: REQ-GRAND\n    title: Grandchild\n    parent_ref: REQ-CHILD\n"
        "  - id: REQ-LONELY\n    title: Lonely\n",
    )
    _write(
        root,
        "functional/functional.yaml",
        "functions:\n"
        "  - id: fn:brake\n    name: Brake\n    req_refs: [REQ-GRAND]\n"
        "  - id: fn:warn\n    name: Warn\n",
    )
    return root


def _wiring_project(root: Path) -> Path:
    _write(root, "arction.yaml", "project_name: W\nschema_version: '1.4'\n")
    _write(
        root,
        "functional/functional.yaml",
        "logical_components:\n"
        "  - id: comp:radar\n    name: Radar\n"
        "  - id: comp:fusion\n    name: Fusion\n"
        "  - id: comp:decision\n    name: Decision\n"
        "  - id: comp:actuation\n    name: Actuation\n"
        "  - id: comp:legacy\n    name: Legacy\n"
        "    outputs:\n      - name: rawspeed\n        interface_ref: sig:rawspeed\n",
    )
    _write(
        root,
        "interfaces/signals.yaml",
        "signals:\n"
        "  - id: sig:brakedemand\n    name: BrakeDemand\n    datatype: uint8\n    bit_length: 8\n"
        "  - id: sig:rawspeed\n    name: RawSpeed\n    datatype: uint16\n    bit_length: 16\n",
    )
    _write(
        root,
        "interfaces/services.yaml",
        "services:\n  - id: svc:diagnostics\n    name: Diagnostics\n    service_id: 100\n",
    )
    return root


# --------------------------------------------------------------------------------------
# ARC01: content hash, IDs, governance analysis
# --------------------------------------------------------------------------------------


def test_content_hash_normalization_is_documented_and_stable() -> None:
    base = {"title": "Brake  on\tcollision", "description": "Line one\nline two", "asil": "QM"}
    same = {"title": " Brake on collision ", "description": "Line one line two"}
    digest = requirement_content_hash(base)
    assert digest.startswith("sha256:") and len(digest) == len("sha256:") + 64
    assert requirement_content_hash(same) == digest  # whitespace + default ASIL
    assert normalize_text("é") == normalize_text("é")  # NFC
    assert requirement_content_hash({**base, "title": "brake on collision"}) != digest
    assert requirement_content_hash({**base, "asil": "ASIL_D"}) != digest
    crit = requirement_content_hash({**base, "acceptance_criteria": ["a", " ", "b"]})
    assert crit == requirement_content_hash({**base, "acceptance_criteria": ["a", "b"]})
    assert crit != requirement_content_hash({**base, "acceptance_criteria": ["b", "a"]})
    assert changed_governed_fields(base, {**same, "asil": "ASIL_A"}) == ["asil"]
    assert changed_governed_fields(base, {**base, "tags": ["x"], "status": "draft"}) == []


def test_child_ids_follow_parent_style_and_never_collide() -> None:
    used = {"REQ-SYS-1"}
    assert child_requirement_id("REQ-SYS", "Anything", used) == "REQ-SYS-2"
    assert child_requirement_id("REQ-SYS", "Other", used) == "REQ-SYS-3"
    used = {"req:diag.session_control"}
    assert child_requirement_id("req:diag", "Session control", used) == "req:diag.session_control_2"
    assert child_requirement_id("req:diag", "会话管理", used) == "req:diag.1"
    assert child_requirement_id("req:diag", "Read DTC / 读取", used) == "req:diag.read_dtc"


def test_governance_reports_orphans_versions_and_no_writes(tmp_path: Path) -> None:
    root = _req_project(tmp_path / "p")
    before = read_sources(root)
    report = analyze_requirement_governance(_graph(root))
    assert report.schema_supported is True
    assert [o.id for o in report.orphans] == ["REQ-LONELY"]
    rows = {r.id: r for r in report.requirements}
    assert rows["REQ-TOP"].hash_state == "unbaselined" and rows["REQ-TOP"].version == "1.0"
    assert read_sources(root) == before


# --------------------------------------------------------------------------------------
# ARC01-AC1: batch child creation and function pairing (B2)
# --------------------------------------------------------------------------------------


REMOTE_DIAG_CHILDREN = [
    ("Session routing", "fn:routeremotesession"),
    ("Read DTC remotely", "fn:readremotedtc"),
    ("Clear DTC when authorized", "fn:clearauthorizeddtc"),
    ("Read DID data", "fn:routeremotesession"),
    ("Return ECU responses", "fn:returndiagnosticresponse"),
    ("Detect session anomaly", "fn:detectremotesessionanomaly"),
]
REMOTE_PARENT = "req:diagnostics_forward_remote_sessions_through_t_box_and_gateway"


def test_arc01_ac1_six_children_paired_in_one_undoable_batch(tmp_path: Path) -> None:
    root = _copy_example1(tmp_path, upgrade=True)
    session = ProjectSession(root)
    children = [
        {"title": t, "function_refs": [f], "acceptance_criteria": [f"{t} verified on HIL"]}
        for t, f in REMOTE_DIAG_CHILDREN
    ]
    sources = dict(session.sources)
    version = session.version
    preview = _call(
        session, "requirements.batchCreateChildrenPreview",
        parent_id=REMOTE_PARENT, children=children,
    )
    assert preview["valid"] is True and preview["errors"] == []
    assert session.sources == sources and session.version == version
    ids = [c["id"] for c in preview["children"]]
    assert len(ids) == 6 and len(set(ids)) == 6
    assert all(i.startswith(REMOTE_PARENT + ".") for i in ids)
    assert ids[0] == REMOTE_PARENT + ".session_routing"
    assert {u["id"] for u in preview["function_updates"]} == {
        f for _, f in REMOTE_DIAG_CHILDREN
    }
    assert "requirements/requirements.yaml" in preview["diff"]

    result = _call(
        session, "requirements.batchCreateChildren", parent_id=REMOTE_PARENT, children=children,
    )
    assert result["applied"] is True
    assert ids == [c["id"] for c in result["children"]]  # deterministic
    assert session.version == version + 1 and len(session.undo) == 1
    assert not _errors(session)
    for (title, fn_id), cid in zip(REMOTE_DIAG_CHILDREN, ids, strict=True):
        data = _data(session, cid)
        assert data["parent_ref"] == REMOTE_PARENT and data["title"] == title
        assert data["content_hash"] == requirement_content_hash(data)
        assert cid in _data(session, fn_id)["req_refs"]
    assert _data(session, "fn:routeremotesession")["req_refs"][-2:] == [ids[0], ids[3]]

    # One undo step removes the six children and all six pairings.
    _call(session, "history.undo")
    assert session.sources == sources
    _call(session, "history.redo")
    assert all(any(r["id"] == cid for r in session.rows) for cid in ids)

    # Save and reopen.
    _call(session, "project.save")
    reopened = ProjectSession(root)
    assert all(any(r["id"] == cid for r in reopened.rows) for cid in ids)
    gov = _call(reopened, "analysis.requirementGovernance")
    states = {r["id"]: r["hash_state"] for r in gov["requirements"]}
    assert all(states[cid] == "current" for cid in ids)
    trace = _call(reopened, "analysis.traceCoverage")
    assert trace["direct_link_coverage"]["covered"] == trace["direct_link_coverage"]["total"]
    assert trace["end_to_end_trace_coverage"]["total"] == 57


def test_batch_children_rejects_invalid_input_before_commit(tmp_path: Path) -> None:
    root = _req_project(tmp_path / "p")
    session = ProjectSession(root)
    version, sources = session.version, dict(session.sources)

    def plan(**params: Any) -> dict[str, Any]:
        return _call(session, "requirements.batchCreateChildrenPreview", **params)

    assert "existing parent" in plan(parent_id="REQ-NOPE", children=[{"title": "x"}])["errors"][0]
    assert plan(parent_id="REQ-TOP", children=[])["valid"] is False
    bad_fn = plan(parent_id="REQ-TOP", children=[{"title": "x", "function_refs": ["fn:nope"]}])
    assert "fn:nope" in bad_fn["errors"][0]
    dup = plan(parent_id="REQ-TOP", children=[{"id": "REQ-CHILD", "title": "x"}])
    assert "already in use" in dup["errors"][0]
    twice = plan(
        parent_id="REQ-TOP", children=[{"id": "REQ-NEW", "title": "a"}, {"id": "REQ-NEW",
                                                                        "title": "b"}],
    )
    assert any("more than once" in e for e in twice["errors"])
    bad_asil = plan(parent_id="REQ-TOP", children=[{"title": "x", "asil": "ASIL_Z"}])
    assert bad_asil["valid"] is False
    with pytest.raises(ValueError, match="fn:nope"):
        _call(session, "requirements.batchCreateChildren", parent_id="REQ-TOP",
              children=[{"title": "x", "function_refs": ["fn:nope"]}])
    assert session.version == version and session.sources == sources

    ok = _call(session, "requirements.batchCreateChildren", parent_id="REQ-TOP",
               children=[{"title": "Sub A", "function_refs": ["fn:warn"]}, {"title": "Sub B"}])
    assert [c["id"] for c in ok["children"]] == ["REQ-TOP-1", "REQ-TOP-2"]
    assert _data(session, "REQ-TOP-1")["asil"] == "ASIL_B"  # inherited from the parent
    assert _data(session, "fn:warn")["req_refs"] == ["REQ-TOP-1"]


def test_batch_children_rejects_cyclic_parent(tmp_path: Path) -> None:
    root = _req_project(tmp_path / "p")
    text = (root / "requirements/reqs.yaml").read_text(encoding="utf-8")
    text = text.replace("title: Top level braking\n", "title: Top level braking\n"
                        "    parent_ref: REQ-GRAND\n")
    (root / "requirements/reqs.yaml").write_text(text, encoding="utf-8")
    session = ProjectSession(root)
    assert any(i["code"] == "GRAPH-REQ-CYCLE" for i in session.report.issues)
    preview = _call(session, "requirements.batchCreateChildrenPreview", parent_id="REQ-CHILD",
                    children=[{"title": "x"}])
    assert preview["valid"] is False and "circular" in preview["errors"][0]
    # A governed update must not introduce a cycle either.
    fresh = ProjectSession(_req_project(tmp_path / "q"))
    data = {**_data(fresh, "REQ-TOP"), "parent_ref": "REQ-GRAND"}
    with pytest.raises(ValueError, match="Circular requirement hierarchy"):
        _call(fresh, "requirements.update", id="REQ-TOP", data=data)


def test_schema_1_2_children_without_1_4_fields(tmp_path: Path) -> None:
    root = _req_project(tmp_path / "p", schema="1.2")
    session = ProjectSession(root)
    rejected = _call(session, "requirements.batchCreateChildrenPreview", parent_id="REQ-TOP",
                     children=[{"title": "x", "acceptance_criteria": ["y"]}])
    assert "require Schema 1.4" in rejected["errors"][0]
    ok = _call(session, "requirements.batchCreateChildren", parent_id="REQ-TOP",
               children=[{"title": "x"}])
    assert ok["warnings"] and "content_hash" not in _data(session, "REQ-TOP-1")
    assert not [i for i in session.report.issues if i["code"] == "LOAD-SCHEMA-VERSION"]


# --------------------------------------------------------------------------------------
# ARC01: suspect tracking, drift detection
# --------------------------------------------------------------------------------------


def test_upstream_change_marks_downstream_suspect_in_one_step(tmp_path: Path) -> None:
    session = ProjectSession(_req_project(tmp_path / "p"))
    top = _data(session, "REQ-TOP")

    # Formatting-only edit: nothing governed changed, so nothing is marked.
    noop = _call(session, "requirements.updatePreview", id="REQ-TOP",
                 data={**top, "title": "Top  level   braking"})
    assert noop["changed_fields"] == [] and noop["suspects"] == []

    sources = dict(session.sources)
    preview = _call(session, "requirements.updatePreview", id="REQ-TOP",
                    data={**top, "title": "Top level emergency braking", "asil": "ASIL_D",
                          "acceptance_criteria": ["Stops within 40 m"]})
    assert preview["changed_fields"] == ["title", "acceptance_criteria", "asil"]
    assert [s["id"] for s in preview["suspects"]] == ["REQ-CHILD", "REQ-GRAND"]
    assert session.sources == sources

    _call(session, "requirements.update", id="REQ-TOP",
          data={**top, "title": "Top level emergency braking", "asil": "ASIL_D",
                "acceptance_criteria": ["Stops within 40 m"]})
    assert len(session.undo) == 1
    new_top = _data(session, "REQ-TOP")
    assert new_top["content_hash"] == requirement_content_hash(new_top)
    child, grand = _data(session, "REQ-CHILD"), _data(session, "REQ-GRAND")
    assert child["suspect_review"] is True
    assert child["suspect_reason"] == (
        "Upstream requirement REQ-TOP changed: title, acceptance_criteria, asil"
    )
    assert grand["suspect_reason"].endswith("(via REQ-CHILD)")
    assert not _errors(session)
    gov = _call(session, "analysis.requirementGovernance")
    assert [s["id"] for s in gov["suspects"]] == ["REQ-CHILD", "REQ-GRAND"]

    # Second change appends a distinct reason only once.
    _call(session, "requirements.update", id="REQ-TOP",
          data={**_data(session, "REQ-TOP"), "description": "Now with text"})
    assert _data(session, "REQ-CHILD")["suspect_reason"].count("; ") == 1

    cleared = _call(session, "requirements.clearSuspect", ids=["REQ-CHILD", "REQ-GRAND"])
    assert cleared["cleared"] == ["REQ-CHILD", "REQ-GRAND"]
    assert "suspect_review" not in _data(session, "REQ-CHILD")
    with pytest.raises(ValueError, match="existing requirements"):
        _call(session, "requirements.clearSuspect", ids=["REQ-NOPE"])

    # Undo the clear and both updates: every step is atomic.
    for _ in range(3):
        _call(session, "history.undo")
    assert session.sources == sources


def test_update_children_only_and_validation(tmp_path: Path) -> None:
    session = ProjectSession(_req_project(tmp_path / "p"))
    top = _data(session, "REQ-TOP")
    preview = _call(session, "requirements.updatePreview", id="REQ-TOP",
                    data={**top, "description": "changed"}, propagate="children")
    assert [s["id"] for s in preview["suspects"]] == ["REQ-CHILD"]
    with pytest.raises(ValueError, match="Rename"):
        _call(session, "requirements.update", id="REQ-TOP", data={**top, "id": "REQ-OTHER"})
    with pytest.raises(ValueError, match="existing requirement"):
        _call(session, "requirements.update", id="REQ-NOPE", data=top)
    with pytest.raises(ValueError, match="Invalid requirement"):
        _call(session, "requirements.update", id="REQ-TOP", data={**top, "title": ""})


def test_schema_1_2_update_warns_instead_of_marking(tmp_path: Path) -> None:
    session = ProjectSession(_req_project(tmp_path / "p", schema="1.2"))
    top = _data(session, "REQ-TOP")
    result = _call(session, "requirements.update", id="REQ-TOP", data={**top, "title": "New"})
    assert result["suspects"] == [] and "Schema 1.4" in result["warnings"][0]
    assert "suspect_review" not in _data(session, "REQ-CHILD")
    assert _data(session, "REQ-TOP")["title"] == "New"


def test_drift_outside_rpc_is_surfaced_then_marked_explicitly(tmp_path: Path) -> None:
    session = ProjectSession(_req_project(tmp_path / "p"))
    top = _data(session, "REQ-TOP")
    _call(session, "requirements.update", id="REQ-TOP", data={**top, "title": "Baseline"})
    _call(session, "requirements.clearSuspect", ids=["REQ-CHILD", "REQ-GRAND"])
    assert _call(session, "analysis.requirementGovernance")["suspect_candidates"] == []

    # Edit through the generic entity update (outside the governed RPC).
    row = _row(session, "REQ-TOP")
    edited = {**_data(session, "REQ-TOP"), "title": "Edited elsewhere"}
    _call(session, "entity.update", id="REQ-TOP", kind=row["kind"], file=row["file"],
          data=edited)
    sources = dict(session.sources)
    gov = _call(session, "analysis.requirementGovernance")
    assert session.sources == sources  # analysis never writes
    cand = gov["suspect_candidates"]
    assert [c["id"] for c in cand] == ["REQ-TOP"]
    assert cand[0]["downstream"] == ["REQ-CHILD", "REQ-GRAND"]
    assert "suspect_review" not in _data(session, "REQ-CHILD")

    preview = _call(session, "requirements.markDriftSuspectsPreview")
    assert preview["drifted"] == ["REQ-TOP"] and session.sources == sources
    _call(session, "requirements.markDriftSuspects")
    assert _data(session, "REQ-CHILD")["suspect_review"] is True
    assert "outside a governed edit" in _data(session, "REQ-GRAND")["suspect_reason"]
    assert _call(session, "analysis.requirementGovernance")["suspect_candidates"] == []


# --------------------------------------------------------------------------------------
# ARC01-AC3 / REG-003: direct links vs end-to-end trace (B2)
# --------------------------------------------------------------------------------------


def test_reg_003_direct_link_removal_located(tmp_path: Path) -> None:
    root = _copy_example1(tmp_path)
    session = ProjectSession(root)
    base = _call(session, "analysis.traceCoverage")
    assert (base["direct_link_coverage"]["covered"], base["direct_link_coverage"]["total"]) == (
        51, 51)
    assert base["end_to_end_trace_coverage"]["covered"] == 51

    target = "req:ota_collect_ecu_versions"
    for fn_row in [r for r in session.rows if r["kind"] == "functions"]:
        data = json.loads(json.dumps(fn_row["data"]))
        if target in (data.get("req_refs") or []):
            data["req_refs"] = [r for r in data["req_refs"] if r != target]
            _call(session, "entity.update", id=fn_row["id"], kind="functions",
                  file=fn_row["file"], data=data)
    after = _call(session, "analysis.traceCoverage")
    direct = after["direct_link_coverage"]
    assert (direct["covered"], direct["total"], direct["missing"]) == (50, 51, [target])
    gaps = [g for g in after["gaps"] if g["requirement_id"] == target]
    assert gaps and gaps[0]["hop"] == "direct_link"
    orphans = _call(session, "analysis.requirementGovernance")["orphans"]
    assert target in [o["id"] for o in orphans]


def test_reg_003_deployment_gap_keeps_direct_links(tmp_path: Path) -> None:
    root = _copy_example1(tmp_path)
    session = ProjectSession(root)
    _call(session, "entity.delete", id="alloc:automaticemergencybraking_on_adas")
    trace = _call(session, "analysis.traceCoverage")
    assert trace["direct_link_coverage"]["covered"] == 51
    e2e = trace["end_to_end_trace_coverage"]
    assert e2e["covered"] < 51
    assert "req:adas_brake_for_imminent_frontal_collision" in e2e["missing"]
    gap = next(
        g for g in trace["gaps"]
        if g["requirement_id"] == "req:adas_brake_for_imminent_frontal_collision"
    )
    assert gap["hop"] == "deployment"
    assert gap["entity_id"] == "comp:automaticemergencybraking"
    assert gap["message"] == "comp:automaticemergencybraking has no software allocation"
    assert gap["path"] == [
        "req:adas_brake_for_imminent_frontal_collision", AEB, "comp:automaticemergencybraking",
    ]

    # The static trace matrix carries the same split additively.
    graph = session.report.graphs["default"]
    matrix = build_trace_matrix(graph)
    assert matrix.coverage.linked_requirements == 51  # legacy field unchanged
    assert matrix.coverage.direct_link_coverage is not None
    assert matrix.coverage.direct_link_coverage.covered == 51
    entry = next(r for r in matrix.requirements
                 if r.req_id == "req:adas_brake_for_imminent_frontal_collision")
    assert entry.direct_link is True and entry.end_to_end is False and entry.trace_gaps


def test_end_to_end_reports_implementation_and_binding_hops(tmp_path: Path) -> None:
    root = tmp_path / "e2e"
    _write(root, "arction.yaml", "project_name: E\nschema_version: '1.4'\n")
    _write(root, "requirements/r.yaml",
           "requirements:\n  - id: REQ-A\n    title: A\n  - id: REQ-B\n    title: B\n"
           "  - id: REQ-P\n    title: Parent\n  - id: REQ-C\n    title: C\n"
           "    parent_ref: REQ-P\n")
    _write(root, "functional/f.yaml",
           "functions:\n"
           "  - id: fn:a\n    name: A\n    req_refs: [REQ-A]\n"
           "  - id: fn:b\n    name: B\n    req_refs: [REQ-B, REQ-C]\n"
           "    component_refs: [comp:s, comp:t]\n"
           "logical_components:\n"
           "  - id: comp:s\n    name: S\n    outputs:\n      - {name: x, interface_ref: sig:x}\n"
           "  - id: comp:t\n    name: T\n    inputs:\n      - {name: x, interface_ref: sig:x}\n"
           "functional_chains:\n"
           "  - id: fc:x\n    name: X\n    e2e_latency_budget_ms: 10\n    steps:\n"
           "      - {from: comp:s.out.x, to: comp:t.in.x, interface: sig:x}\n")
    _write(root, "interfaces/s.yaml",
           "signals:\n  - id: sig:x\n    name: X\n    datatype: uint8\n    bit_length: 8\n")
    _write(root, "topology/t.yaml",
           "ecus:\n" + _ecu("ecu:one") + _ecu("ecu:two"))
    _write(root, "deployment/d.yaml",
           "software_allocations:\n"
           "  - {id: alloc:s, component_ref: comp:s, ecu_ref: ecu:one}\n"
           "  - {id: alloc:t, component_ref: comp:t, ecu_ref: ecu:two}\n")
    report = build_end_to_end_trace(_graph(root))
    by_req = {r.requirement_id: r for r in report.requirements}
    assert by_req["REQ-A"].gaps[0].hop == "implementation"
    assert by_req["REQ-B"].gaps[0].hop == "binding"
    assert "sig:x from comp:s (ecu:one) to comp:t (ecu:two)" in by_req["REQ-B"].gaps[0].message
    assert by_req["REQ-P"].direct_link is True and by_req["REQ-P"].end_to_end is False
    assert by_req["REQ-P"].gaps[-1].hop == "child_requirement"
    assert report.direct_link_coverage.covered == 4
    assert report.end_to_end_trace_coverage.covered == 0


# --------------------------------------------------------------------------------------
# ARC02: port wiring
# --------------------------------------------------------------------------------------


def test_arc02_ac1_three_hop_chain_through_rpcs(tmp_path: Path) -> None:
    session = ProjectSession(_wiring_project(tmp_path / "w"))
    first = _call(
        session, "functional.connectPortsPreview",
        from_component="comp:radar", to_component="comp:fusion",
        interface={"kind": "signal", "name": "ObjectList", "datatype": "uint16"},
        chain={"name": "AEB Path", "e2e_latency_budget_ms": 100},
    )
    assert first["valid"] is True
    assert first["interface"] == {
        "id": "sig:objectlist", "kind": "signal", "name": "ObjectList", "action": "create",
        "matched_by": "new",
    }
    assert (first["from"]["action"], first["to"]["action"]) == ("create", "create")
    assert first["from"]["port_ref"] == "comp:radar.out.objectlist"
    assert first["chain"]["action"] == "create" and first["chain"]["id"] == "fc:aeb_path"
    assert "interfaces/signals.yaml" in first["diff"]

    version = session.version
    _call(session, "functional.connectPortsApply",
          from_component="comp:radar", to_component="comp:fusion",
          interface={"kind": "signal", "name": "ObjectList", "datatype": "uint16"},
          chain={"name": "AEB Path", "e2e_latency_budget_ms": 100})
    assert session.version == version + 1
    _call(session, "functional.connectPortsApply",
          from_component="comp:fusion", to_component="comp:decision",
          interface={"kind": "signal", "name": "FusedTrack", "datatype": "uint32"},
          chain={"id": "fc:aeb_path"})
    third = _call(session, "functional.connectPortsApply",
                  from_component="comp:decision", to_component="comp:actuation",
                  interface="sig:brakedemand", chain={"name": "aeb path"})
    assert third["chain"]["action"] == "extend"
    assert len(session.undo) == 3
    chain = _data(session, "fc:aeb_path")
    assert [(s["from"], s["to"]) for s in chain["steps"]] == [
        ("comp:radar.out.objectlist", "comp:fusion.in.objectlist"),
        ("comp:fusion.out.fusedtrack", "comp:decision.in.fusedtrack"),
        ("comp:decision.out.brakedemand", "comp:actuation.in.brakedemand"),
    ]
    assert not _errors(session)
    graph = session.report.graphs[""]
    assert len(graph.chains["fc:aeb_path"].steps) == 3

    # Save, reopen, and undo the last hop as one step.
    _call(session, "project.save")
    reopened = ProjectSession(tmp_path / "w")
    assert len(_data(reopened, "fc:aeb_path")["steps"]) == 3
    _call(reopened, "functional.connectPortsApply",
          from_component="comp:actuation", to_component="comp:legacy",
          interface="sig:brakedemand")
    _call(reopened, "history.undo")
    assert "inputs" not in _data(reopened, "comp:legacy")


def test_arc02_ac3_reuse_never_duplicates(tmp_path: Path) -> None:
    session = ProjectSession(_wiring_project(tmp_path / "w"))
    params = {
        "from_component": "comp:radar", "to_component": "comp:fusion",
        "interface": {"kind": "signal", "name": "brakedemand"},
        "chain": {"name": "Path", "e2e_latency_budget_ms": 50},
    }
    preview = _call(session, "functional.connectPortsPreview", **params)
    assert preview["interface"]["action"] == "reuse"
    assert preview["interface"]["id"] == "sig:brakedemand"
    _call(session, "functional.connectPortsApply", **params)
    again = _call(session, "functional.connectPortsPreview", **params)
    assert again["valid"] is True
    assert (again["from"]["action"], again["to"]["action"]) == ("reuse", "reuse")
    assert again["chain"]["action"] == "reuse" and again["chain"]["step_action"] == "reuse"
    assert again["changes"] == []
    version = session.version
    applied = _call(session, "functional.connectPortsApply", **params)
    assert applied["applied"] is False and session.version == version
    names = [r["data"].get("name", "").casefold() for r in session.rows if r["kind"] == "signals"]
    assert names.count("brakedemand") == 1
    chains = [r for r in session.rows if r["kind"] == "functional_chains"]
    assert len(chains) == 1 and len(chains[0]["data"]["steps"]) == 1
    # Existing port reuse without naming an interface derives it from the port.
    derived = _call(session, "functional.validateConnection",
                    from_component="comp:legacy", from_port="rawspeed",
                    to_component="comp:fusion")
    assert derived["valid"] is True and derived["interface"]["matched_by"] == "port"
    assert derived["from"]["action"] == "reuse" and derived["to"]["action"] == "create"


@pytest.mark.parametrize(
    ("params", "message"),
    [
        ({"from_component": "comp:fusion", "from_port": "comp:fusion.in.objectlist",
          "to_component": "comp:radar", "to_port": "comp:radar.out.objectlist"},
         "Reversed connection"),
        ({"from_component": "comp:fusion", "from_direction": "in",
          "to_component": "comp:decision"}, "Both ports are inputs"),
        ({"from_component": "comp:radar", "to_component": "comp:legacy",
          "to_port": "comp:legacy.out.rawspeed"}, "Both ports are outputs"),
        ({"from_component": "comp:legacy", "from_port": "rawspeed",
          "to_component": "comp:fusion", "interface": "sig:brakedemand"},
         "datatype uint16/16 bit vs uint8/8 bit"),
        ({"from_component": "comp:legacy", "from_port": "rawspeed",
          "to_component": "comp:fusion", "interface": "svc:diagnostics"},
         "(signal vs service)"),
        ({"from_component": "comp:radar", "to_component": "comp:fusion",
          "interface": {"kind": "signal", "name": "RAWSPEED", "datatype": "uint8"}},
         "already exists as sig:rawspeed"),
        ({"from_component": "comp:radar", "to_component": "comp:fusion",
          "interface": {"kind": "signal", "name": "diagnostics", "datatype": "uint8"}},
         "already used by service"),
        ({"from_component": "comp:radar", "to_component": "comp:radar",
          "interface": "sig:brakedemand"}, "two different components"),
        ({"from_component": "comp:radar", "to_component": "comp:nope",
          "interface": "sig:brakedemand"}, "existing logical component"),
        ({"from_component": "comp:radar", "to_component": "comp:fusion",
          "interface": "sig:nope"}, "existing signal or service"),
        ({"from_component": "comp:radar", "to_component": "comp:fusion",
          "interface": {"kind": "signal", "name": "NoType"}}, "Select a datatype"),
        ({"from_component": "comp:radar", "to_component": "comp:fusion",
          "interface": "sig:brakedemand", "chain": {"name": "New"}}, "latency budget"),
    ],
)
def test_arc02_ac2_rejects_before_commit(
    tmp_path: Path, params: dict[str, Any], message: str
) -> None:
    session = ProjectSession(_wiring_project(tmp_path / "w"))
    # Seed a reversible connection so the reversed case references existing ports.
    _call(session, "functional.connectPortsApply", from_component="comp:radar",
          to_component="comp:fusion",
          interface={"kind": "signal", "name": "ObjectList", "datatype": "uint16"})
    version, sources = session.version, dict(session.sources)
    live = _call(session, "functional.validateConnection", **params)
    assert live["valid"] is False
    assert any(message in e for e in live["errors"]), live["errors"]
    preview = _call(session, "functional.connectPortsPreview", **params)
    assert preview["valid"] is False and preview["changes"] == []
    with pytest.raises(ValueError):
        _call(session, "functional.connectPortsApply", **params)
    assert session.version == version and session.sources == sources


def test_new_service_connection_allocates_service_id(tmp_path: Path) -> None:
    session = ProjectSession(_wiring_project(tmp_path / "w"))
    result = _call(session, "functional.connectPortsApply", from_component="comp:radar",
                   to_component="comp:fusion",
                   interface={"kind": "service", "name": "Track Service"})
    assert result["interface"]["id"] == "svc:track_service"
    assert _data(session, "svc:track_service")["service_id"] == 101
    assert not _errors(session)


# --------------------------------------------------------------------------------------
# ARC03: related objects
# --------------------------------------------------------------------------------------


def _ids(result: dict[str, Any], category: str) -> set[str]:
    return {item["id"] for item in result[category]}


def test_arc03_ac1_aeb_focus_locates_adas_esc_frontradar_and_chains(tmp_path: Path) -> None:
    root = _copy_example1(tmp_path)
    session = ProjectSession(root)
    result = _call(session, "analysis.relatedObjects", entity_id=AEB, variant="default")
    assert result["kind"] == "function" and result["active"] is True
    related = _ids(result, "direct") | _ids(result, "indirect")
    names = {i["name"] for i in [*result["direct"], *result["indirect"]] if i["kind"] == "ecu"}
    assert {"ADAS", "ESC", "FrontRadar"} <= names
    assert {"ecu:domain_controller_1", "ecu:ecu_1_2", "ecu:ecu_1_3"} <= related
    assert {"fc:brakeintervention", "fc:timetocollision"} <= _ids(result, "direct")
    assert "req:adas_brake_for_imminent_frontal_collision" in _ids(result, "direct")
    assert "comp:automaticemergencybraking" in _ids(result, "direct")
    assert {"bind:directbrakerequest", "frm:timetocollision"} <= _ids(result, "indirect")
    # ARC03-AC2: shared objects are badged.
    shared = {i["id"]: i for i in result["shared"]}
    assert "ecu:domain_controller_1" in shared and shared["ecu:domain_controller_1"][
        "shared_count"] >= 2
    adas = next(i for i in result["indirect"] if i["id"] == "ecu:domain_controller_1")
    assert adas["shared"] is True and adas["path"][0] == AEB
    assert result["missing_relations"] == []
    assert result["summary"]["direct"] == len(result["direct"])
    # Deterministic.
    again = _call(session, "analysis.relatedObjects", entity_id=AEB, variant="default")
    assert json.dumps(again, sort_keys=True) == json.dumps(result, sort_keys=True)
    # 150% model works too and chains are supported.
    chain = _call(session, "analysis.relatedObjects", entity_id="fc:brakeintervention")
    assert AEB in _ids(chain, "direct") and "ecu:ecu_1_2" in _ids(chain, "indirect")
    with pytest.raises(ValueError, match="function or functional chain"):
        _call(session, "analysis.relatedObjects", entity_id="ecu:ecu_1_2")


def test_arc03_ac4_missing_relations_are_explicit_not_inferred(tmp_path: Path) -> None:
    root = _copy_example1(tmp_path)
    session = ProjectSession(root)
    _call(session, "entity.delete", id="alloc:automaticemergencybraking_on_adas")
    result = _call(session, "analysis.relatedObjects", entity_id=AEB)
    missing = {(m["relation"], m["id"]) for m in result["missing_relations"]}
    assert ("deployment", "comp:automaticemergencybraking") in missing
    adas_paths = [i for i in result["indirect"] if i["id"] == "ecu:domain_controller_1"]
    # ADAS is still reached only through explicit chain peers, never via the removed allocation.
    assert all("alloc:automaticemergencybraking_on_adas" not in i["path"] for i in adas_paths)


def test_related_objects_cross_variant_and_requirement_gap(tmp_path: Path) -> None:
    def project(root: Path, allocate: bool) -> ArchitectureGraph:
        _write(root, "arction.yaml", "project_name: V\nschema_version: '1.4'\n")
        _write(root, "functional/f.yaml",
               "functions:\n  - id: fn:x\n    name: X\n    component_refs: [comp:x]\n"
               "logical_components:\n  - id: comp:x\n    name: X\n")
        _write(root, "topology/t.yaml", "ecus:\n" + _ecu("ecu:hi", "HighTrim"))
        if allocate:
            _write(root, "deployment/d.yaml",
                   "software_allocations:\n"
                   "  - {id: alloc:x, component_ref: comp:x, ecu_ref: ecu:hi}\n")
        return _graph(root)

    low, high = project(tmp_path / "low", False), project(tmp_path / "high", True)
    result = related_objects(low, "fn:x", variant="low",
                             variant_graphs={"low": low, "high": high})
    cross = {i["id"]: i for i in result["cross_variant"]}
    assert set(cross) == {"alloc:x", "ecu:hi"}
    assert cross["ecu:hi"]["variants"] == ["high"]
    relations = {m["relation"] for m in result["missing_relations"]}
    assert relations == {"deployment", "requirement_link"}


def test_export_architecture_payload_shape_and_determinism(tmp_path: Path) -> None:
    root = _copy_example1(tmp_path)
    graph = _graph(root)
    payload = export_architecture_payload(graph)
    text = json.dumps(payload, sort_keys=True)
    assert text == json.dumps(export_architecture_payload(graph), sort_keys=True)
    assert payload["schema"] == PAYLOAD_SCHEMA
    assert payload["traceability"]["direct_link_coverage"]["covered"] == 51
    assert payload["traceability"]["end_to_end_trace_coverage"]["percent"] == 100.0
    assert payload["requirement_governance"]["total"] == 51
    assert payload["requirement_governance"]["schema_supported"] is False
    aeb = payload["related_objects"]["functions"][AEB]
    assert "ecu:domain_controller_1" in aeb["indirect"]["ids"]
    assert "ecu:domain_controller_1" in aeb["shared"]["ids"]
    assert set(payload["related_objects"]["chains"]) == set(graph.chains)
    capped = export_architecture_payload(graph, list_cap=3)
    entry = capped["related_objects"]["functions"][AEB]["indirect"]
    assert len(entry["ids"]) == 3 and entry["truncated"] is True and entry["count"] > 3


def test_architecture_payload_scales_on_benchmark_project() -> None:
    from arction.benchmarks.scale_gen import build_scale_vehicle_loaded_project

    loaded = build_scale_vehicle_loaded_project()
    graph, _ = build_graph(loaded)
    start = time.perf_counter()
    payload = export_architecture_payload(graph)
    elapsed = time.perf_counter() - start
    assert elapsed < 30.0, elapsed
    functions = payload["related_objects"]["functions"]
    assert len(functions) == len(graph.functions)
    assert all(len(v["indirect"]["ids"]) <= 50 for v in functions.values())
    json.dumps(payload)
