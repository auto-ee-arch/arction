"""Arction 0.7 variant constraints, inheritance and multi-variant verification (ADR 0043).

Acceptance (ARC06) on isolated, Schema 1.4-upgraded copies of the B2 snapshot:

- AC1: a low trim excluding HUD has no related orphaned receivers or dangling deployments.
- AC2: a high trim with ADAS keeps every original functional chain.
- AC3: an illegal feature combination is rejected with the constraint reason.
- AC4: release metadata records per-variant features, constraints and verification.
"""

from __future__ import annotations

import json
import shutil
from pathlib import Path
from typing import Any

import pytest
from typer.testing import CliRunner

from arction.analysis.variant_consistency import (
    VariantModel,
    compare_variants,
    evaluate_constraints,
    export_variants_payload,
    inheritance_tree,
    resolve_variant_features,
    trim_consistency,
    validate_all_variants,
)
from arction.cli import app
from arction.core.graph import ArchitectureGraph, build_graph
from arction.core.loader import LoadedProject, load_project
from arction.core.slicer import slice_project_variant
from arction.drc import create_default_engine
from arction.drc.base import Finding
from arction.drc.variants import VariantConsistencyRule
from arction.editor.documents import parse, render
from arction.editor.integrity import verify_variant
from arction.editor.migration import apply_migration, preview_migration
from arction.editor.session import ProjectSession
from arction.exporters.bundle import build_variant_bundle

EXAMPLE1_DIR = Path("/ee-arch-example1")

HUD_ENTITIES = (
    "ecu:ecu_3_4",
    "comp:renderturnarrow",
    "comp:displaynavigation",
    "alloc:renderturnarrow_on_hud",
    "alloc:displaynavigation_on_info",
    "bind:nextturncode",
    "frm:nextturncode",
    "sig:nextturncode",
    "fc:nextturncode",
    "fn:displaynavigation",
    "req:info_display_navigation_on_hud",
)
# B2 scopes some hardware input allocations to the literal `default` variant.
DEFAULT_ONLY_INPUTS = (
    "alloc:hw_comp_samplerainlight_in_light_sense",
    "alloc:hw_comp_samplerainlight_in_rain_sense",
    "alloc:hw_comp_driveleftwindow_in_lock_switch",
)

VARIANTS_YAML = """\
features:
  - id: hud
    type: bool
    default: true
    description: Head-up display
  - id: adas
    type: bool
    default: false
    description: Advanced driver assistance
variants:
  - id: default
    name: Default
  - id: low_trim
    name: Low trim
    extends: default
    features:
      hud: false
  - id: high_trim
    name: High trim
    extends: default
    features:
      adas: true
"""

HUD_REQUIRES_ADAS = """\
constraints:
  - id: fcon:hud_requires_adas
    kind: requires
    when: hud
    target: adas
    reason: HUD navigation arrows reuse the ADAS front camera lane model.
"""


# ---------------------------------------------------------------------------
# Fixtures and helpers
# ---------------------------------------------------------------------------


@pytest.fixture(scope="module")
def upgraded_b2(tmp_path_factory: pytest.TempPathFactory) -> Path:
    """One Schema 1.4 upgrade of B2 per module; tests copy it before editing."""
    if not EXAMPLE1_DIR.is_dir():
        pytest.skip("/ee-arch-example1 not mounted")
    root = tmp_path_factory.mktemp("b2") / "b2"
    shutil.copytree(EXAMPLE1_DIR, root, ignore=shutil.ignore_patterns(".git"))
    apply_migration(preview_migration(root, target_version="1.4"), confirmed=True)
    return root


def _copy(src: Path, tmp_path: Path, name: str = "proj") -> Path:
    dst = tmp_path / name
    shutil.copytree(src, dst)
    return dst


def _edit_entities(root: Path, ids: tuple[str, ...], update: dict[str, Any] | None) -> None:
    """Set (or with ``None`` remove) top-level fields of entities by ID across all files."""
    found: set[str] = set()
    for path in sorted(root.rglob("*.yaml")):
        source = path.read_text(encoding="utf-8")
        doc = parse(source)
        changed = False
        for items in doc.values():
            if not isinstance(items, list):
                continue
            for item in items:
                if isinstance(item, dict) and item.get("id") in ids:
                    found.add(str(item["id"]))
                    if update is None:
                        item.pop("variants", None)
                    else:
                        item.update(update)
                    changed = True
        if changed:
            path.write_text(render(doc, source), encoding="utf-8")
    assert found == set(ids), sorted(set(ids) - found)


def _trim_project(
    base: Path,
    tmp_path: Path,
    *,
    hud_tagging: str = "consistent",
    constraints: str = "",
    fix_io: bool = True,
) -> Path:
    root = _copy(base, tmp_path)
    (root / "variants" / "variants.yaml").write_text(VARIANTS_YAML + constraints, "utf-8")
    if hud_tagging == "consistent":
        _edit_entities(root, HUD_ENTITIES, {"variants": ["hud"]})
    elif hud_tagging == "ecu_only":
        _edit_entities(root, ("ecu:ecu_3_4",), {"variants": ["hud"]})
    if fix_io:
        # Engineer fix: hardware I/O allocations apply to every trim, not only `default`.
        io_file = root / "deployment" / "io_allocations.yaml"
        scoped = tuple(
            str(item["id"])
            for item in parse(io_file.read_text("utf-8"))["io_allocations"]
            if item.get("variants") == ["default"]
        )
        assert set(DEFAULT_ONLY_INPUTS) <= set(scoped)
        _edit_entities(root, scoped, None)
    return root


def _slice(loaded: LoadedProject, variant: str) -> ArchitectureGraph:
    graph, errors = build_graph(slice_project_variant(loaded, variant))
    assert errors == []
    return graph


def _drc(graph: ArchitectureGraph) -> list[Finding]:
    return create_default_engine(graph.config, plugins=False).run(graph)


def _codes(findings: list[Finding], rule: str) -> list[str]:
    return [f.message for f in findings if f.rule_id == rule]


# ---------------------------------------------------------------------------
# Legacy compatibility
# ---------------------------------------------------------------------------


def test_flat_legacy_variants_slice_and_validate_unchanged(tmp_path: Path) -> None:
    if not EXAMPLE1_DIR.is_dir():
        pytest.skip("/ee-arch-example1 not mounted")
    root = _copy(EXAMPLE1_DIR, tmp_path)
    loaded = load_project(root)
    assert loaded.config.schema_version == "1.2"
    graph = _slice(loaded, "default")
    assert graph.active_variant == "default"
    assert VariantConsistencyRule().check(graph) == []
    summary = validate_all_variants(root, plugins=False)
    assert [v["id"] for v in summary["variants"]] == ["default"]
    entry = summary["variants"][0]
    assert entry["features"] == [] and entry["constraints"] == []
    assert entry["trim_issues"] == [] and entry["lineage"] == ["default"]
    assert entry["status"] in {"passed", "warning"}
    payload = export_variants_payload(graph)
    assert payload["summary"]["violations"] == 0
    assert payload["tree"] == {
        "roots": [
            {"id": "default", "name": "Default", "extends": None, "depth": 0, "children": []}
        ],
        "unresolved": [],
    }


def test_schema_1_2_rejects_inheritance_authoring(tmp_path: Path) -> None:
    if not EXAMPLE1_DIR.is_dir():
        pytest.skip("/ee-arch-example1 not mounted")
    session = ProjectSession(_copy(EXAMPLE1_DIR, tmp_path))
    with pytest.raises(ValueError, match=r"requires Schema 1\.4"):
        session.call(
            "variants.createDerivedPreview",
            {"version": session.version, "id": "low", "name": "Low", "extends": "default"},
        )
    with pytest.raises(ValueError, match=r"requires Schema 1\.4"):
        session.call(
            "variants.upsertConstraintPreview",
            {
                "version": session.version,
                "constraint": {"id": "fcon:x", "kind": "custom_expr", "when": "all", "reason": "r"},
            },
        )


# ---------------------------------------------------------------------------
# Inheritance markers and constraint semantics
# ---------------------------------------------------------------------------


def test_resolved_features_mark_inherited_and_overridden(
    upgraded_b2: Path, tmp_path: Path
) -> None:
    root = _trim_project(upgraded_b2, tmp_path)
    model = VariantModel.from_project(load_project(root))

    def marks(vid: str) -> dict[str, tuple[Any, str]]:
        return {
            f.feature: (f.value, f.source)
            for f in resolve_variant_features(vid, model.variants, model.features)
        }

    assert marks("default") == {"adas": (False, "default"), "hud": (True, "default")}
    assert marks("low_trim") == {"adas": (False, "default"), "hud": (False, "overridden")}
    assert marks("high_trim") == {"adas": (True, "overridden"), "hud": (True, "default")}
    low = {
        f.feature: f
        for f in resolve_variant_features("low_trim", model.variants, model.features)
    }
    assert low["hud"].inherited_value is True
    tree = inheritance_tree(model.variants)
    assert [c["id"] for c in tree["roots"][0]["children"]] == ["high_trim", "low_trim"]


def test_constraint_kinds_semantics(upgraded_b2: Path, tmp_path: Path) -> None:
    root = _trim_project(
        upgraded_b2,
        tmp_path,
        constraints="""\
constraints:
  - id: fcon:adas_implies_hud
    kind: implies
    when: adas
    target: hud
    reason: ADAS warnings are shown on the HUD.
  - id: fcon:no_hud_without_cluster
    kind: excludes
    when: "!hud"
    target: adas
    reason: Low trim cannot carry ADAS without the HUD.
  - id: fcon:hud_or_default
    kind: custom_expr
    when: hud || low_trim
    reason: Every trim except low trim needs a HUD.
""",
    )
    model = VariantModel.from_project(load_project(root))
    results = {
        (r.constraint_id, r.variant): r.status
        for r in evaluate_constraints(model.constraints, model.variants, model.features)
    }
    assert results[("fcon:adas_implies_hud", "high_trim")] == "satisfied"
    assert results[("fcon:adas_implies_hud", "default")] == "not_applicable"
    assert results[("fcon:no_hud_without_cluster", "low_trim")] == "satisfied"
    assert results[("fcon:no_hud_without_cluster", "high_trim")] == "not_applicable"
    assert results[("fcon:hud_or_default", "low_trim")] == "satisfied"
    assert all(status != "violated" for status in results.values())


# ---------------------------------------------------------------------------
# ARC06 acceptance
# ---------------------------------------------------------------------------


def test_ac1_low_trim_without_hud_has_no_orphans_or_dangling_deployments(
    upgraded_b2: Path, tmp_path: Path
) -> None:
    loaded = load_project(_trim_project(upgraded_b2, tmp_path))
    assert loaded.errors == []
    low = _slice(loaded, "low_trim")
    assert "ecu:ecu_3_4" not in low.ecus
    assert "bind:nextturncode" not in low.comm_bindings
    assert "alloc:renderturnarrow_on_hud" not in low.allocations
    assert trim_consistency(VariantModel.from_project(loaded), "low_trim") == []
    findings = _drc(low)
    assert _codes(findings, "DRC-VAR-001") == []
    assert _codes(findings, "DRC-NET-003") == []  # no orphaned receivers at all
    assert not any("ecu_3_4" in (f.entity_id or "") for f in findings)


def test_ac2_high_trim_keeps_all_original_chains(upgraded_b2: Path, tmp_path: Path) -> None:
    root = _trim_project(upgraded_b2, tmp_path)
    loaded = load_project(root)
    original = load_project(upgraded_b2)
    high = _slice(loaded, "high_trim")
    assert {c.id: len(c.steps) for c in original.functional_chains} == {
        cid: len(chain.steps) for cid, chain in high.chains.items()
    }
    assert "fc:nextturncode" in high.chains
    assert _codes(_drc(high), "DRC-VAR-001") == []
    delta = compare_variants(loaded, "default", "high_trim")
    assert delta["entities"] == {} and delta["chains"]["removed"] == []
    assert delta["features"] == [
        {
            "id": "adas",
            "base": False,
            "target": True,
            "base_source": "default",
            "target_source": "overridden",
        }
    ]


def test_inconsistent_hud_trim_is_diagnosed(upgraded_b2: Path, tmp_path: Path) -> None:
    """Negative: trimming only the HUD ECU leaves dangling deployments and receivers."""
    loaded = load_project(
        _trim_project(upgraded_b2, tmp_path, hud_tagging="ecu_only", fix_io=False)
    )
    issues = trim_consistency(VariantModel.from_project(loaded), "low_trim")
    by_entity = {(i.category, i.entity_id) for i in issues}
    assert ("dangling_deployment", "alloc:renderturnarrow_on_hud") in by_entity
    assert ("broken_interface", "bind:nextturncode") in by_entity
    # Hardware inputs scoped to the literal `default` variant lose their I/O allocation.
    assert ("orphaned_receiver", "comp:samplerainlight") in by_entity
    assert all(i.variant == "low_trim" for i in issues)
    low_findings = _codes(_drc(_slice(loaded, "low_trim")), "DRC-VAR-001")
    assert any("alloc:renderturnarrow_on_hud" in m and "ecu:ecu_3_4" in m for m in low_findings)
    assert any("every receiver (ecu:ecu_3_4) is trimmed" in m for m in low_findings)
    high_findings = _codes(_drc(_slice(loaded, "high_trim")), "DRC-VAR-001")
    assert not any("ecu_3_4" in m for m in high_findings)
    assert _codes(_drc(_slice(loaded, "default")), "DRC-VAR-001") == []


def test_ac3_illegal_feature_combination_reports_constraint_reason(
    upgraded_b2: Path, tmp_path: Path
) -> None:
    root = _trim_project(upgraded_b2, tmp_path, constraints=HUD_REQUIRES_ADAS)
    loaded = load_project(root)
    default = _var_findings(_slice(loaded, "default"))
    assert len(default) == 1
    finding = default[0]
    assert finding.entity_id == "fcon:hud_requires_adas"
    assert "Variant 'default'" in finding.message
    assert "hud=true, adas=false" in finding.message
    assert "reuse the ADAS front camera lane model" in finding.message
    assert finding.location is not None and finding.location.file.startswith("variants/")
    assert _var_findings(_slice(loaded, "low_trim")) == []
    assert _var_findings(_slice(loaded, "high_trim")) == []

    # Studio validation reports the violation once, attributed to the violating variant.
    session = ProjectSession(root)
    var_issues = [i for i in session.report.issues if i["code"] == "DRC-VAR-001"]
    assert [(i["variant"], i["id"]) for i in var_issues] == [
        ("default", "fcon:hud_requires_adas")
    ]
    with pytest.raises(ValueError, match="DRC-VAR-001"):
        session.report.check(False, variants=["default"])


def _var_findings(graph: ArchitectureGraph) -> list[Finding]:
    return [f for f in _drc(graph) if f.rule_id == "DRC-VAR-001"]


def test_unsliced_model_evaluates_every_variant(upgraded_b2: Path, tmp_path: Path) -> None:
    root = _trim_project(
        upgraded_b2, tmp_path, hud_tagging="ecu_only", constraints=HUD_REQUIRES_ADAS
    )
    full, errors = build_graph(load_project(root), enforce_slot_uniqueness=False)
    assert errors == [] and full.active_variant is None
    findings = VariantConsistencyRule().check(full)
    variants_named = {chain["id"] for f in findings for chain in f.dependency_chain[:1]}
    assert {"default", "low_trim"} <= variants_named
    assert any(f.entity_id == "fcon:hud_requires_adas" for f in findings)


def test_ac4_release_metadata_records_per_variant_verification(
    upgraded_b2: Path, tmp_path: Path
) -> None:
    root = _trim_project(upgraded_b2, tmp_path, constraints=HUD_REQUIRES_ADAS)
    loaded = load_project(root)
    out = tmp_path / "release"
    for vid in ("low_trim", "default"):
        build_variant_bundle(_slice(loaded, vid), out / vid, variant_id=vid, plugins=False)
    low_meta = json.loads((out / "low_trim" / "release_metadata.json").read_text("utf-8"))
    assert low_meta["variant"] == "low_trim"  # existing keys are kept
    assert "manifest_sha256" in low_meta and "verification_boundaries" in low_meta
    record = low_meta["variant_verification"]
    assert record["lineage"] == ["low_trim", "default"]
    assert {f["id"]: (f["value"], f["source"]) for f in record["resolved_features"]} == {
        "adas": (False, "default"),
        "hud": (False, "overridden"),
    }
    assert record["constraint_results"][0]["status"] == "not_applicable"
    assert record["trim_consistency"] == {"status": "passed", "issues": []}
    assert record["verification"]["constraint_violations"] == 0

    default_record = json.loads(
        (out / "default" / "release_metadata.json").read_text("utf-8")
    )["variant_verification"]
    assert default_record["constraint_results"][0]["status"] == "violated"
    assert default_record["verification"]["status"] == "failed"

    verified = verify_variant(out, "low_trim")
    assert verified["status"] == "passed"
    assert verified["variant_verification"]["variant"] == "low_trim"


# ---------------------------------------------------------------------------
# Studio RPCs
# ---------------------------------------------------------------------------


def test_validate_all_and_compare_rpcs(upgraded_b2: Path, tmp_path: Path) -> None:
    root = _trim_project(upgraded_b2, tmp_path, constraints=HUD_REQUIRES_ADAS)
    session = ProjectSession(root)
    summary = session.call("variants.validateAll", {"version": session.version})
    assert summary["status"] == "error"
    entries = {e["id"]: e for e in summary["variants"]}
    assert set(entries) == {"default", "high_trim", "low_trim"}
    assert entries["default"]["status"] == "error"
    assert entries["default"]["constraint_violations"] == 1
    assert any(f["code"] == "DRC-VAR-001" for f in entries["default"]["key_findings"])
    assert entries["low_trim"]["constraint_violations"] == 0
    assert entries["low_trim"]["errors"] == sum(
        1 for i in session.report.issues if i["variant"] == "low_trim" and i["severity"] == "ERROR"
    )
    hud = next(f for f in entries["low_trim"]["features"] if f["id"] == "hud")
    assert hud == {"id": "hud", "value": False, "source": "overridden", "inherited_value": True}

    delta = session.call(
        "variants.compare", {"version": session.version, "base": "default", "target": "low_trim"}
    )
    removed_ecus = delta["entities"]["ecus"]["removed"]
    assert removed_ecus == ["ecu:ecu_3_4"]
    assert "fc:nextturncode" in delta["chains"]["removed"]
    assert delta["deployments"]["software_allocations"]["removed"] == [
        "alloc:displaynavigation_on_info",
        "alloc:renderturnarrow_on_hud",
    ]
    assert delta["deployments"]["communication_bindings"]["removed"] == ["bind:nextturncode"]
    assert delta["validation"]["default"]["status"] == "error"
    assert any(m["id"] == "bus:can" for m in delta["entities"]["networks"]["modified"])
    with pytest.raises(ValueError, match="Unknown variant"):
        session.call(
            "variants.compare", {"version": session.version, "base": "default", "target": "x"}
        )


def test_create_derived_variant_preview_apply_undo_and_reopen(
    upgraded_b2: Path, tmp_path: Path
) -> None:
    root = _trim_project(upgraded_b2, tmp_path, constraints=HUD_REQUIRES_ADAS)
    session = ProjectSession(root)
    before = dict(session.sources)

    bad = session.call(
        "variants.createDerivedPreview",
        {
            "version": session.version,
            "id": "low_trim",
            "name": "Dup",
            "extends": "missing",
            "overrides": {"nope": True, "hud": "yes"},
        },
    )
    assert not bad["valid"]
    text = " | ".join(bad["errors"])
    assert "already exists" in text and "unknown parent" in text
    assert "unknown feature 'nope'" in text and "expected true or false" in text
    with pytest.raises(ValueError, match="Cannot create variant"):
        session.call(
            "variants.createDerived",
            {"version": session.version, "id": "low_trim", "extends": "missing"},
        )
    assert session.sources == before

    params = {
        "id": "low_trim_eu",
        "name": "Low trim EU",
        "extends": "low_trim",
        "overrides": {"adas": True},
    }
    preview = session.call("variants.createDerivedPreview", {"version": session.version, **params})
    assert preview["valid"] and preview["file"] == "variants/variants.yaml"
    assert preview["changes"][0]["id"] == "low_trim_eu"
    assert "extends: low_trim" in preview["diff"]
    marks = {f["id"]: f["source"] for f in preview["resolved_features"]}
    assert marks == {"adas": "overridden", "hud": "inherited"}
    assert next(f for f in preview["resolved_features"] if f["id"] == "hud")["from"] == "low_trim"
    assert session.sources == before  # preview is read-only

    result = session.call("variants.createDerived", {"version": session.version, **params})
    assert result["applied"] and result["state"] == session.state()
    assert "low_trim_eu" in result["state"]["active"]
    assert "extends: low_trim" in session.sources["variants/variants.yaml"]

    session.call("history.undo", {"version": session.version})
    assert session.sources == before
    session.call("history.redo", {"version": session.version})
    session.call("project.save", {"version": session.version})
    session.close()

    reopened = ProjectSession(root)
    summary = reopened.call("variants.validateAll", {"version": reopened.version})
    eu = next(e for e in summary["variants"] if e["id"] == "low_trim_eu")
    assert eu["lineage"] == ["low_trim_eu", "low_trim", "default"]
    assert eu["constraint_violations"] == 0


def test_create_derived_rejects_cyclic_parent(upgraded_b2: Path, tmp_path: Path) -> None:
    root = _trim_project(upgraded_b2, tmp_path)
    text = (root / "variants" / "variants.yaml").read_text("utf-8")
    text += "  - id: a\n    name: A\n    extends: b\n  - id: b\n    name: B\n    extends: a\n"
    (root / "variants" / "variants.yaml").write_text(text, "utf-8")
    session = ProjectSession(root)
    assert any(i["code"] == "GRAPH-VAR-CYCLE" for i in session.report.issues)
    preview = session.call(
        "variants.createDerivedPreview",
        {"version": session.version, "id": "c", "name": "C", "extends": "a"},
    )
    assert not preview["valid"]
    assert any("cycle" in e for e in preview["errors"])


def test_upsert_constraint_preview_apply_update_and_undo(
    upgraded_b2: Path, tmp_path: Path
) -> None:
    session = ProjectSession(_trim_project(upgraded_b2, tmp_path))
    before = dict(session.sources)

    invalid = session.call(
        "variants.upsertConstraintPreview",
        {
            "version": session.version,
            "constraint": {
                "id": "fcon:bad",
                "kind": "requires",
                "when": "hud && (",
                "target": "lidar",
                "reason": "Broken.",
            },
        },
    )
    assert not invalid["valid"]
    assert any(e.startswith("when: invalid variant expression") for e in invalid["errors"])
    assert any("lidar" in e for e in invalid["errors"])
    schema_err = session.call(
        "variants.upsertConstraintPreview",
        {"version": session.version, "constraint": {"id": "fcon:t", "kind": "requires",
                                                    "when": "hud", "reason": "x"}},
    )
    assert any("needs a target" in e for e in schema_err["errors"])
    with pytest.raises(ValueError, match="Cannot save constraint"):
        session.call(
            "variants.upsertConstraint",
            {"version": session.version, "constraint": invalid["constraint"]},
        )

    constraint = {
        "id": "fcon:hud_requires_adas",
        "kind": "requires",
        "when": "hud",
        "target": "adas",
        "reason": "HUD needs ADAS.",
    }
    preview = session.call(
        "variants.upsertConstraintPreview", {"version": session.version, "constraint": constraint}
    )
    assert preview["valid"] and preview["mode"] == "create" and preview["violations"] == 1
    assert preview["changes"][0]["id"] == "fcon:hud_requires_adas"
    assert "HUD needs ADAS." in preview["diff"]
    assert any("Variant 'default'" in w and "HUD needs ADAS." in w for w in preview["warnings"])

    created = session.call(
        "variants.upsertConstraint", {"version": session.version, "constraint": constraint}
    )
    assert created["mode"] == "create"
    assert created["applied"] and created["state"] == session.state()
    issues = [i for i in session.report.issues if i["code"] == "DRC-VAR-001"]
    assert [(i["variant"], i["id"]) for i in issues] == [("default", "fcon:hud_requires_adas")]

    relaxed = {**constraint, "kind": "excludes", "target": "low_trim", "reason": "Relaxed."}
    updated = session.call(
        "variants.upsertConstraint", {"version": session.version, "constraint": relaxed}
    )
    assert updated["mode"] == "update" and updated["violations"] == 0
    assert session.sources["variants/variants.yaml"].count("fcon:hud_requires_adas") == 1
    assert not any(i["code"] == "DRC-VAR-001" for i in session.report.issues)

    session.call("history.undo", {"version": session.version})
    session.call("history.undo", {"version": session.version})
    assert session.sources == before


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------


def test_cli_all_variants_validate_all_and_compare(upgraded_b2: Path, tmp_path: Path) -> None:
    runner = CliRunner()
    good = _trim_project(upgraded_b2, tmp_path / "good")
    bad = _trim_project(upgraded_b2, tmp_path / "bad", constraints=HUD_REQUIRES_ADAS)

    assert runner.invoke(app, ["check", str(good), "--all-variants"]).exit_code == 0
    failed = runner.invoke(app, ["check", str(bad), "--all-variants"])
    assert failed.exit_code == 1
    assert "fcon:hud_requires_adas" in failed.output

    drc = runner.invoke(app, ["drc", str(bad), "--all-variants", "--no-strict"])
    assert drc.exit_code == 0 and "DRC-VAR-001" in drc.output

    report = runner.invoke(app, ["variants", "validate-all", str(bad), "--format", "json"])
    assert report.exit_code == 1
    payload = json.loads(report.stdout)
    assert {e["id"]: e["constraint_violations"] for e in payload["variants"]} == {
        "default": 1,
        "high_trim": 0,
        "low_trim": 0,
    }
    md = runner.invoke(app, ["variants", "validate-all", str(bad)])
    assert "# Variant Validation" in md.stdout and "fcon:hud_requires_adas" in md.stdout

    cmp_out = tmp_path / "cmp.json"
    cmp_res = runner.invoke(
        app,
        ["variants", "compare", "default", "low_trim", str(good), "-f", "json", "-o", str(cmp_out)],
    )
    data = json.loads(cmp_out.read_text("utf-8"))
    assert data["entities"]["ecus"]["removed"] == ["ecu:ecu_3_4"]
    assert cmp_res.exit_code == (
        1 if any(v["status"] in {"error", "blocked"} for v in data["validation"].values()) else 0
    )
    unknown = runner.invoke(app, ["variants", "compare", "default", "nope", str(good)])
    assert unknown.exit_code == 1


# ---------------------------------------------------------------------------
# Shared view payload
# ---------------------------------------------------------------------------


def test_export_variants_payload_is_deterministic(upgraded_b2: Path, tmp_path: Path) -> None:
    loaded = load_project(_trim_project(upgraded_b2, tmp_path, constraints=HUD_REQUIRES_ADAS))
    graph = _slice(loaded, "low_trim")
    payload = export_variants_payload(graph)
    assert json.dumps(payload, sort_keys=True) == json.dumps(
        export_variants_payload(_slice(loaded, "low_trim")), sort_keys=True
    )
    assert payload["schema"] == "arction.variants/1"
    assert payload["active_variant"] == "low_trim"
    assert payload["matrix"]["variant_ids"] == ["default", "high_trim", "low_trim"]
    assert payload["matrix"]["cells"]["hud"]["low_trim"] == {
        "value": False,
        "source": "overridden",
        "inherited_value": True,
    }
    (constraint,) = payload["constraints"]
    assert constraint["status"] == "violated"
    statuses = {r["variant"]: r["status"] for r in constraint["results"]}
    assert statuses == {
        "default": "violated",
        "high_trim": "satisfied",
        "low_trim": "not_applicable",
    }
    assert payload["consistency"] == {"default": [], "high_trim": [], "low_trim": []}
    assert payload["summary"]["violations"] == 1
