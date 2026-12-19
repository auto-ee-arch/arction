"""Arction 0.7 Phase A: Schema 1.4 models, namespaces, coexistence and migration (ADR 0039).

Covers COL06 / REG-014 for 1.3 -> 1.4 and 1.2 -> 1.4 upgrades, the read-only guard for
schemas newer than 1.4, collision-free ID prefixes, backward-compatible FMEA ratings,
GRAPH-REQ-CYCLE, GRAPH-VAR-CYCLE and variant inheritance in slicing.
"""

from __future__ import annotations

import shutil
from pathlib import Path

import pytest
from pydantic import TypeAdapter, ValidationError

from arction.core.graph import build_graph
from arction.core.loader import load_project
from arction.core.slicer import slice_project_variant
from arction.editor import persistence
from arction.editor.migration import apply_migration, preview_migration
from arction.editor.persistence import Store, read_sources
from arction.editor.session import ProjectSession
from arction.initialize import initialize_project
from arction.schema.common import (
    SafetyMechanismId,
    StateMachineId,
)
from arction.schema.functional import FunctionalChain
from arction.schema.project import (
    DEFAULT_SCHEMA_VERSION,
    MAX_SUPPORTED_SCHEMA_VERSION,
    SUPPORTED_SCHEMA_VERSIONS,
    is_future_schema_version,
    is_native_architecture_schema,
)
from arction.schema.requirements import RequirementStub
from arction.schema.safety import FmeaRating, SafetyFile
from arction.schema.variants import FeatureConstraint, VariantsFile

EXAMPLE1_DIR = Path("/ee-arch-example1")


def _copy_example1(tmp_path: Path, name: str) -> Path:
    if not EXAMPLE1_DIR.is_dir():
        pytest.skip("/ee-arch-example1 not mounted")
    dst = tmp_path / name
    shutil.copytree(EXAMPLE1_DIR, dst, ignore=shutil.ignore_patterns(".git"))
    return dst


def _write(root: Path, rel: str, text: str) -> None:
    path = root / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def _minimal_project(root: Path, schema: str) -> Path:
    _write(root, "arction.yaml", f"project_name: P\nschema_version: '{schema}'\n")
    _write(
        root,
        "requirements/reqs.yaml",
        "requirements:\n"
        "  - id: REQ-TOP\n    title: Top\n"
        "  - id: REQ-CHILD\n    title: Child\n    parent_ref: REQ-TOP\n",
    )
    return root


# --------------------------------------------------------------------------------------
# Versions and namespaces
# --------------------------------------------------------------------------------------


def test_schema_1_4_version_bounds_and_native_predicate() -> None:
    assert SUPPORTED_SCHEMA_VERSIONS == ("1.0", "1.1", "1.2", "1.3", "1.4", "1.5", "1.6")
    assert MAX_SUPPORTED_SCHEMA_VERSION == "1.6"
    assert DEFAULT_SCHEMA_VERSION == "1.6"
    for native in ("1.2", "1.3", "1.4", "1.5", "1.6"):
        assert is_native_architecture_schema(native) is True
    assert is_future_schema_version("1.6") is False
    assert is_future_schema_version("1.7") is True


def test_init_defaults_to_schema_1_4(tmp_path: Path) -> None:
    root = initialize_project(tmp_path / "New")
    loaded = load_project(root)
    assert loaded.config.schema_version == "1.6"
    assert loaded.errors == []


def test_collision_free_safety_mechanism_namespace() -> None:
    smech = TypeAdapter(SafetyMechanismId)
    state_machine = TypeAdapter(StateMachineId)
    assert smech.validate_python("smech:sm01") == "smech:sm01"
    with pytest.raises(ValidationError):
        smech.validate_python("sm:sm01")  # sm: stays reserved for StateMachineId
    assert state_machine.validate_python("sm:door") == "sm:door"
    with pytest.raises(ValidationError):
        state_machine.validate_python("smech:door")


def test_functional_chain_accepts_req_or_native_safety_goal() -> None:
    base = {
        "id": "fc:aeb",
        "name": "AEB",
        "e2e_latency_budget_ms": 100,
        "steps": [{"from": "comp:a.out.x", "to": "comp:b.in.x", "interface": "sig:x"}],
    }
    assert FunctionalChain.model_validate({**base, "safety_goal_ref": "REQ-SG-1"})
    assert FunctionalChain.model_validate({**base, "safety_goal_ref": "sg:aeb"})
    with pytest.raises(ValidationError):
        FunctionalChain.model_validate({**base, "safety_goal_ref": "smech:aeb"})


def test_legacy_fmea_rating_backward_compatible_and_null_safe_rpn() -> None:
    legacy = FmeaRating.model_validate(
        {
            "failure_mode_id": "fm:ecu.esc::loss_of_function",
            "severity": 9,
            "occurrence": 3,
            "detection": 4,
            "recommended_action": "Add watchdog",
            "owner": "alice",
            "status": "in_progress",
        }
    )
    assert legacy.rpn == 108
    actions = legacy.effective_actions()
    assert len(actions) == 1
    assert actions[0].description == "Add watchdog"
    assert actions[0].owner == "alice"
    assert actions[0].status == "in_progress"
    # Legacy entries serialize without any Schema 1.4 keys.
    assert set(legacy.model_dump(mode="json")) == {
        "failure_mode_id",
        "severity",
        "occurrence",
        "detection",
        "recommended_action",
        "owner",
        "status",
    }
    unrated = FmeaRating.model_validate(
        {"failure_mode_id": "fm:ecu.esc::loss_of_function", "severity": 9}
    )
    assert unrated.rpn is None  # never a fabricated default RPN (SAF08-AC2)
    with pytest.raises(ValidationError):
        FmeaRating.model_validate({"failure_mode_id": "fm:ecu.esc::x", "severity": 0})


def test_serializers_omit_default_schema_1_4_fields() -> None:
    req = RequirementStub(id="REQ-A", title="A")
    assert "version" not in req.model_dump(mode="json")
    assert "acceptance_criteria" not in req.model_dump(mode="json")
    assert RequirementStub(id="REQ-A", title="A", version="2.0").model_dump()["version"] == "2.0"
    assert SafetyFile().model_dump(mode="json") == {"fmea_ratings": []}
    assert "constraints" not in VariantsFile().model_dump(mode="json")


def test_feature_constraint_requires_target_except_custom_expr() -> None:
    FeatureConstraint(id="fcon:a", kind="requires", when="hud", target="adas", reason="r")
    FeatureConstraint(id="fcon:b", kind="custom_expr", when="!hud || adas", reason="r")
    with pytest.raises(ValidationError):
        FeatureConstraint(id="fcon:c", kind="excludes", when="hud", reason="r")
    with pytest.raises(ValidationError):
        FeatureConstraint(id="fcon:d", kind="custom_expr", when="hud", target="x", reason="r")


# --------------------------------------------------------------------------------------
# Loader gating and graph checks
# --------------------------------------------------------------------------------------


def test_schema_1_3_rejects_1_4_content_without_rewriting(tmp_path: Path) -> None:
    root = _minimal_project(tmp_path / "p13", "1.3")
    _write(
        root,
        "safety/hara.yaml",
        "safety_goals:\n  - id: sg:aeb\n    title: Avoid unintended braking\n    asil: ASIL_D\n",
    )
    _write(
        root,
        "variants/variants.yaml",
        "features:\n  - id: hud\n    type: bool\n    default: true\n"
        "variants:\n  - id: base\n    name: Base\n  - id: low\n    name: Low\n    extends: base\n",
    )
    before = read_sources(root)
    loaded = load_project(root)
    codes = [(e.code, e.message) for e in loaded.errors]
    assert any(c == "LOAD-SCHEMA-VERSION" and "safety_goals" in m for c, m in codes)
    assert any(c == "LOAD-SCHEMA-VERSION" and "extends" in m for c, m in codes)
    assert all("arction migrate --target 1.4" in m for c, m in codes if c == "LOAD-SCHEMA-VERSION")
    assert read_sources(root) == before


def test_schema_1_4_safety_chain_loads_and_resolves_refs(tmp_path: Path) -> None:
    root = _minimal_project(tmp_path / "p14", "1.4")
    _write(
        root,
        "safety/hara.yaml",
        """item_definitions:
  - id: item:aeb
    name: AEB
scenarios_placeholder: null
""".replace("scenarios_placeholder: null\n", "")
        + """operational_scenarios:
  - id: scen:highway
    name: Highway
hazards:
  - id: haz:spurious_brake
    name: Spurious braking
    item_ref: item:aeb
hazardous_events:
  - id: he:highway_spurious
    scenario_ref: scen:highway
    hazard_ref: haz:spurious_brake
    severity: S3
    exposure: E4
safety_goals:
  - id: sg:aeb
    title: Avoid unintended braking
    asil: ASIL_D
    hazardous_event_refs: [he:highway_spurious]
    source_req_ref: REQ-TOP
verification_evidences:
  - id: evid:hil_report
    title: HIL report
    kind: bench_hil
    status: valid
safety_mechanisms:
  - id: smech:sm20
    code: SM20
    name: ESC heartbeat
    failure_mode_ids: [fm:ecu.esc::loss_of_function, fm:comp.esc_task::omission]
    evidence_refs: [evid:hil_report]
  - id: smech:dangling
    name: Broken
    evidence_refs: [evid:missing]
""",
    )
    loaded = load_project(root)
    assert loaded.errors == []
    assert len(loaded.safety_mechanisms) == 2
    graph, diags = build_graph(loaded)
    refs = [d for d in diags if d.code == "GRAPH-REF"]
    assert len(refs) == 1 and "evid:missing" in refs[0].message
    assert refs[0].location is not None and refs[0].location.file == "safety/hara.yaml"
    assert graph.hazardous_events["he:highway_spurious"].controllability is None
    assert graph.nx_graph.has_edge("sg:aeb", "he:highway_spurious")
    assert graph.nx_graph.has_edge("smech:sm20", "evid:hil_report")


def test_graph_rejects_circular_requirement_hierarchy(tmp_path: Path) -> None:
    root = tmp_path / "cyc"
    _write(root, "arction.yaml", "project_name: P\nschema_version: '1.4'\n")
    _write(
        root,
        "requirements/reqs.yaml",
        "requirements:\n"
        "  - id: REQ-A\n    title: A\n    parent_ref: REQ-C\n"
        "  - id: REQ-B\n    title: B\n    parent_ref: REQ-A\n"
        "  - id: REQ-C\n    title: C\n    parent_ref: REQ-B\n"
        "  - id: REQ-D\n    title: D\n    parent_ref: REQ-A\n"
        "  - id: REQ-EXT\n    title: External parent\n    parent_ref: REQ-ALM-999\n",
    )
    _, diags = build_graph(load_project(root))
    cycles = [d for d in diags if d.code == "GRAPH-REQ-CYCLE"]
    assert len(cycles) == 1  # one cycle reported once, REQ-D only leads into it
    assert "REQ-A -> REQ-C -> REQ-B -> REQ-A" in cycles[0].message
    # A dangling parent is not misreported as a cycle.
    assert not [d for d in cycles if d.entity_id == "REQ-EXT"]


def test_variant_inheritance_cycle_and_resolution(tmp_path: Path) -> None:
    root = tmp_path / "var"
    _write(root, "arction.yaml", "project_name: P\nschema_version: '1.4'\ndefault_variant: base\n")
    _write(
        root,
        "variants/variants.yaml",
        """features:
  - id: hud
    type: bool
    default: false
  - id: adas
    type: bool
    default: false
variants:
  - id: base
    name: Base
    features: {hud: true, adas: false}
  - id: low
    name: Low trim
    extends: base
    features: {hud: false}
  - id: high
    name: High trim
    extends: base
    features: {adas: true}
""",
    )
    _write(
        root,
        "interfaces/signals.yaml",
        "signals:\n"
        "  - id: sig:hud_text\n    name: HudText\n    datatype: uint8\n"
        "    bit_length: 8\n    variants: [hud]\n"
        "  - id: sig:adas_cmd\n    name: AdasCmd\n    datatype: uint8\n"
        "    bit_length: 8\n    variants: [adas]\n",
    )
    loaded = load_project(root)
    assert loaded.errors == []
    _, diags = build_graph(loaded)
    assert not [d for d in diags if d.code.startswith("GRAPH-VAR")]
    low = slice_project_variant(loaded, "low")
    high = slice_project_variant(loaded, "high")
    assert [s.id for s in low.signals] == []  # hud overridden off, adas inherited off
    assert {s.id for s in high.signals} == {"sig:hud_text", "sig:adas_cmd"}  # hud inherited

    (root / "variants/variants.yaml").write_text(
        (root / "variants/variants.yaml")
        .read_text(encoding="utf-8")
        .replace(
            "  - id: base\n    name: Base\n", "  - id: base\n    name: Base\n    extends: high\n"
        )
        .replace("    extends: base\n    features: {hud: false}", "    extends: ghost\n"
                 "    features: {hud: false}"),
        encoding="utf-8",
    )
    _, diags = build_graph(load_project(root))
    var_errors = [d.message for d in diags if d.code == "GRAPH-VAR-CYCLE"]
    assert any("unknown variant 'ghost'" in m for m in var_errors)
    assert any("Circular variant inheritance" in m for m in var_errors)
    assert len([m for m in var_errors if "Circular" in m]) == 1


def test_safety_items_inactive_variant_refs_are_not_dangling(tmp_path: Path) -> None:
    root = tmp_path / "slice"
    _write(root, "arction.yaml", "project_name: P\nschema_version: '1.4'\ndefault_variant: low\n")
    _write(
        root,
        "variants/variants.yaml",
        "features:\n  - id: hud\n    type: bool\n    default: false\n"
        "variants:\n  - id: low\n    name: Low\n  - id: high\n    name: High\n"
        "    features: {hud: true}\n",
    )
    _write(
        root,
        "interfaces/signals.yaml",
        "signals:\n  - id: sig:hud_text\n    name: HudText\n    datatype: uint8\n"
        "    bit_length: 8\n    variants: [hud]\n",
    )
    _write(
        root,
        "safety/mech.yaml",
        "safety_mechanisms:\n  - id: smech:hud_check\n    name: HUD check\n"
        "    protected_element_refs: [sig:hud_text]\n"
        "  - id: smech:typo\n    name: Typo\n    protected_element_refs: [sig:nope]\n",
    )
    loaded = load_project(root)
    _, full_diags = build_graph(loaded)
    assert [d.message for d in full_diags if d.code == "GRAPH-REF"] == [
        "'smech:typo' references unknown entity 'sig:nope'"
    ]
    _, low_diags = build_graph(slice_project_variant(loaded, "low"))
    assert [d.message for d in low_diags if d.code == "GRAPH-REF"] == [
        "'smech:typo' references unknown entity 'sig:nope'"
    ]


# --------------------------------------------------------------------------------------
# Migration (COL06, REG-014)
# --------------------------------------------------------------------------------------


def test_native_projects_are_not_upgraded_without_explicit_target(tmp_path: Path) -> None:
    root = _minimal_project(tmp_path / "p13", "1.3")
    plan = preview_migration(root)
    assert plan.to_version == "1.3"
    assert plan.changed_files == []


def test_migration_1_3_to_1_4_lossless_idempotent_and_rollback(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = _minimal_project(tmp_path / "p13", "1.3")
    _write(
        root,
        "safety/fmea.yaml",
        "fmea_ratings:\n  - failure_mode_id: fm:ecu.esc::loss_of_function\n"
        "    severity: 9\n    occurrence: 2\n    detection: 3\n"
        "    recommended_action: Watchdog\n",
    )
    original = read_sources(root)
    plan = preview_migration(root, target_version="1.4")
    assert (plan.from_version, plan.to_version) == ("1.3", "1.4")
    assert plan.changed_files == ["arction.yaml"]
    assert not plan.blockers
    assert read_sources(root) == original  # preview is read-only

    real_replace = persistence._replace

    def fail_manifest(path: Path, text: str) -> None:
        if path.name == "arction.yaml":
            raise OSError("injected disk error")
        real_replace(path, text)

    monkeypatch.setattr(persistence, "_replace", fail_manifest)
    with pytest.raises(OSError, match="injected disk error"):
        apply_migration(plan, confirmed=True)
    assert read_sources(root) == original
    assert not Store(root).journal.exists()
    monkeypatch.setattr(persistence, "_replace", real_replace)

    backup = apply_migration(plan, confirmed=True)
    assert (backup / "manifest.sha256").is_file()
    assert read_sources(backup / "original-project") == original
    migrated = read_sources(root)
    assert migrated["safety/fmea.yaml"] == original["safety/fmea.yaml"]
    assert migrated["requirements/reqs.yaml"] == original["requirements/reqs.yaml"]
    loaded = load_project(root)
    assert loaded.errors == []
    assert loaded.config.schema_version == "1.4"
    assert loaded.fmea_ratings[0].rpn == 54
    assert preview_migration(root, target_version="1.4").changed_files == []
    assert preview_migration(root).changed_files == []


def test_reg_014_example1_1_2_to_1_4_preserves_ids_and_refs(tmp_path: Path) -> None:
    """REG-014: B2 copy upgrades 1.2 -> 1.4 keeping every ID and reference; re-run is a no-op."""
    root = _copy_example1(tmp_path, "reg014_14")
    before = load_project(root)
    assert before.config.schema_version == "1.2"
    graph_before, _ = build_graph(before)
    ids_before = set(graph_before.nx_graph.nodes)
    edges_before = {(u, v, d.get("kind")) for u, v, d in graph_before.nx_graph.edges(data=True)}

    plan = preview_migration(root, target_version="1.4")
    assert not plan.blockers
    assert "arction.yaml" in plan.changed_files
    apply_migration(plan, confirmed=True)
    after = load_project(root)
    assert after.errors == []
    assert after.config.schema_version == "1.4"
    graph_after, _ = build_graph(after)
    assert set(graph_after.nx_graph.nodes) == ids_before
    edges_after = {(u, v, d.get("kind")) for u, v, d in graph_after.nx_graph.edges(data=True)}
    # The only additions are explicit requirement hierarchy edges; nothing is lost.
    assert edges_before <= edges_after
    assert {k for _, _, k in edges_after - edges_before} <= {"REFINES_REQ"}
    assert preview_migration(root, target_version="1.4").changed_files == []
    # The historical example directory itself is never modified.
    assert load_project(EXAMPLE1_DIR).config.schema_version == "1.2"


def test_reg_014_future_schema_1_5_read_only_zero_bytes(tmp_path: Path) -> None:
    root = _minimal_project(tmp_path / "future", "1.7")
    before = {p: p.read_bytes() for p in root.rglob("*") if p.is_file()}
    loaded = load_project(root)
    assert loaded.future_schema_version == "1.7"
    assert any(e.code == "LOAD-FUTURE-SCHEMA" for e in loaded.errors)
    session = ProjectSession(root)
    assert session.read_only is True
    with pytest.raises(ValueError, match="LOAD-FUTURE-SCHEMA"):
        session.call("project.save", {"version": session.version})
    with pytest.raises(ValueError, match="LOAD-FUTURE-SCHEMA"):
        preview_migration(root, target_version="1.6")
    assert {p: p.read_bytes() for p in root.rglob("*") if p.is_file()} == before
    assert not (root / ".arction").exists() or not any((root / ".arction").iterdir())
