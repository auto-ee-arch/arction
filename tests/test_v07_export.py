"""Schema 1.4 end-to-end export and semantic diff contracts (ADR 0039-0043)."""

import json
from itertools import pairwise
from pathlib import Path

from arction.benchmarks.scale_gen import build_scale_vehicle_loaded_project
from arction.core.diff import diff_projects
from arction.core.graph import build_graph
from arction.core.loader import load_project
from arction.core.slicer import slice_project_variant
from arction.exporters.graph_json import build_graph_json_payload, export_graph_json


def test_safety_evidence_navigation_and_diff(tmp_path: Path) -> None:
    (tmp_path / "arction.yaml").write_text("project_name: Brake\nschema_version: '1.4'\n")
    for folder in ("safety", "requirements", "variants"):
        (tmp_path / folder).mkdir()
    (tmp_path / "requirements" / "brake.yaml").write_text(
        "requirements:\n  - id: REQ-BRAKE\n    title: Emergency braking\n"
    )
    safety = tmp_path / "safety" / "brake.yaml"
    safety.write_text("""operational_scenarios:
  - {id: 'scen:city', name: City}
hazardous_events:
  - {id: 'he:brake', scenario_ref: 'scen:city', source_req_ref: REQ-BRAKE}
safety_goals:
  - id: sg:brake
    hazardous_event_refs: ['he:brake']
    title: Avoid unintended braking
    asil: ASIL_D
fsrs:
  - {id: 'fsr:brake', title: Request braking, safety_goal_ref: 'sg:brake'}
tsrs:
  - id: tsr:brake
    title: Validate braking request
    fsr_ref: fsr:brake
    verification_evidence_refs: ['evid:hil']
verification_evidences:
  - {id: 'evid:hil', title: Brake test, kind: bench_hil}
fmea_ratings:
  - failure_mode_id: fm:ecu.esc::loss_of_function
    actions:
      - {id: 'act:test', description: Test brake request, evidence_refs: ['evid:hil']}
""")
    variants = tmp_path / "variants" / "variants.yaml"
    variants.write_text("""features:
  - {id: adas, type: bool, default: true}
variants:
  - {id: base, name: Base}
constraints:
  - {id: 'fcon:brake', kind: custom_expr, when: 'adas', reason: ADAS required}
""")
    original = load_project(tmp_path)
    assert not original.errors
    graph, errors = build_graph(slice_project_variant(original, "base"))
    assert not errors
    data = build_graph_json_payload(graph, variant="base", plugins=False)
    assert data["meta"]["schema_version"] == "2.1"
    assert data["safety_evidence"]["hazardous_events"][0]["suggested_asil"] == "undetermined"
    assert data["safety_quant"]["schema"] == "arction.safety_quant/1"
    assert data["safety_quant"]["enabled"] is True
    closure = data["safety_quant"]["fmea_closure"]
    assert closure["items_scope"] == "authored"
    assert closure["items"][0]["actions"][0]["id"] == "act:test"
    assert closure["items"][0]["rpn"] is None
    assert data["variants"]["constraints"][0]["results"][0]["status"] == "satisfied"
    assert data["entities"]["he:brake"]["asil"] is None
    assert data["entities"]["sg:brake"]["asil"] == "ASIL_D"
    assert any(e["id"] == "evid:hil" for e in data["search_index"])
    trace = data["traceability"]
    for key in ("direct_link_coverage", "end_to_end_trace_coverage"):
        assert trace["coverage"][key] == data["architecture_views"]["traceability"][key]
    chain = ["REQ-BRAKE", "he:brake", "sg:brake", "fsr:brake", "tsr:brake", "evid:hil"]
    for src, dst in pairwise(chain):
        assert dst in trace["forward"][src]
        assert src in trace["backward"][dst]
    assert "evid:hil" in trace["forward"]["fm:ecu.esc::loss_of_function"]

    safety.write_text(safety.read_text().replace("Brake test", "Brake test report"))
    variants.write_text(variants.read_text().replace("ADAS required", "Front ADAS required"))
    report = diff_projects(original, load_project(tmp_path), base_label="A", head_label="B")
    assert set(report.modified_entities) == {"evid:hil", "fcon:brake"}
    assert "evid:hil" in report.safety_impacted_entities


def test_cross_variant_focus_and_release_scope(example_poc_dir: Path) -> None:
    graph, errors = build_graph(slice_project_variant(load_project(example_poc_dir), "base_ev"))
    assert not errors
    payload = build_graph_json_payload(graph, variant="base_ev", plugins=False)
    assert payload["safety_quant"]["enabled"] is False
    chains = payload["architecture_views"]["related_objects"]["chains"]
    cross = chains["fc:lighting.auto_headlight"]["cross_variant"]
    assert cross["variants"]["sig:body.matrix_zone_mask"] == ["flagship_ev"]
    scoped = build_graph_json_payload(
        graph, variant="base_ev", plugins=False, include_cross_variant=False
    )
    assert "sig:body.matrix_zone_mask" not in json.dumps(scoped)


def test_large_schema_14_snapshot_fits_portal_budget(tmp_path: Path) -> None:
    project = build_scale_vehicle_loaded_project()
    project.config = project.config.model_copy(update={"schema_version": "1.4"})
    graph, errors = build_graph(slice_project_variant(project, "performance_ev"))
    assert not errors
    path = export_graph_json(
        graph, tmp_path / "graph.json", variant="performance_ev", plugins=False
    )
    assert path.stat().st_size < 4 * 1024 * 1024
    payload = json.loads(path.read_text())
    closure = payload["safety_quant"]["fmea_closure"]
    assert closure["item_count"] > 0 and not closure["items"]
    assert len(payload["viewpoints"]["safety"]["fmea"]) == closure["item_count"]
