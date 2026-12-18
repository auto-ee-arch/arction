"""Variant RPC handlers: batch validation, comparison and authoring helpers (ADR 0043).

Read-only handlers (``validateAll``, ``compare`` and the ``*Preview`` methods) never call
``project.batch``. Each authoring method commits exactly one ``project.batch`` so a single
``history.undo`` reverts it.
"""

from __future__ import annotations

from collections.abc import Callable
from typing import TYPE_CHECKING

from pydantic import ValidationError

from arction.analysis.variant_consistency import (
    VariantIssues,
    VariantModel,
    compare_variants,
    evaluate_constraint,
    inheritance_problem,
    resolve_variant_features,
    summarize_variants,
    validate_constraint,
    validation_statuses,
)
from arction.core.loader import LoadedProject, load_project
from arction.core.variant_expr import RESERVED_VARIANT_KEYWORDS
from arction.editor.documents import Record
from arction.editor.quickfix import _simulate_batch_diff
from arction.schema.project import schema_at_least
from arction.schema.variants import FeatureConstraint, FeatureFlag, VehicleVariant

if TYPE_CHECKING:
    from arction.editor.session import ProjectSession

Handler = Callable[["ProjectSession", Record], Record]

DEFAULT_VARIANTS_FILE = "variants/variants.yaml"


# ---------------------------------------------------------------------------
# Shared helpers
# ---------------------------------------------------------------------------


def _ensure_fresh(session: ProjectSession) -> None:
    if session.validation_status != "fresh" or session.analyzed_revision != session.version:
        session.call("validation.forceFull", {"version": session.version})


def _load(session: ProjectSession) -> LoadedProject:
    return load_project(session.root, sources=dict(session.sources))


def _summary(session: ProjectSession, loaded: LoadedProject) -> Record:
    _ensure_fresh(session)
    report = session.report
    per_variant: dict[str, VariantIssues] = {}
    for variant in loaded.variants:
        issues = [dict(i) for i in report.issues if i.get("variant") == variant.id]
        blocked: str | None = None
        if variant.id not in report.graphs:
            blocked = next(
                (
                    str(b["message"])
                    for b in report.release_blockers
                    if b.get("variant") in {variant.id, ""} and b.get("code") == "RELEASE-BLOCKED"
                ),
                "Variant could not be validated.",
            )
        per_variant[variant.id] = VariantIssues(issues=issues, blocked=blocked)
    global_issues = [
        dict(i) for i in report.issues if not i.get("variant") and i.get("severity") == "ERROR"
    ]
    return summarize_variants(
        VariantModel.from_project(loaded), per_variant, global_issues=global_issues
    )


def _require_schema_1_4(session: ProjectSession, what: str) -> None:
    schema_ver = session.rows[0]["data"].get("schema_version")
    if not schema_at_least(schema_ver, "1.4"):
        raise ValueError(
            f"{what} requires Schema 1.4. Use Upgrade schema to migrate this project."
        )


def _variant_rows(session: ProjectSession, kind: str) -> list[Record]:
    return [row for row in session.rows if row["kind"] == kind]


def _current_definitions(
    session: ProjectSession,
) -> tuple[dict[str, FeatureFlag], dict[str, VehicleVariant], dict[str, FeatureConstraint]]:
    """Parse the draft's features/variants/constraints, skipping rows that do not validate."""
    features: dict[str, FeatureFlag] = {}
    variants: dict[str, VehicleVariant] = {}
    constraints: dict[str, FeatureConstraint] = {}
    for row in _variant_rows(session, "features"):
        try:
            flag = FeatureFlag.model_validate(dict(row["data"]))
        except ValidationError:
            continue
        features[flag.id] = flag
    for row in _variant_rows(session, "variants"):
        try:
            variant = VehicleVariant.model_validate(dict(row["data"]))
        except ValidationError:
            continue
        variants[variant.id] = variant
    for row in _variant_rows(session, "constraints"):
        try:
            constraint = FeatureConstraint.model_validate(dict(row["data"]))
        except ValidationError:
            continue
        constraints[constraint.id] = constraint
    return features, variants, constraints


def _validation_messages(exc: ValidationError) -> list[str]:
    out: list[str] = []
    for err in exc.errors():
        where = ".".join(str(p) for p in err.get("loc", ()))
        out.append(f"{where}: {err['msg']}" if where else str(err["msg"]))
    return out


def _target_file(session: ProjectSession, params: Record, *, near: str | None) -> str:
    requested = params.get("file")
    if isinstance(requested, str) and requested:
        if not requested.startswith("variants/") or not requested.endswith((".yaml", ".yml")):
            raise ValueError("Select a YAML file in the variants layer.")
        return requested
    for kind in ("variants", "constraints", "features"):
        for row in _variant_rows(session, kind):
            if near is None or row["id"] == near:
                return str(row["file"])
    return DEFAULT_VARIANTS_FILE


def _commit(session: ProjectSession, rows: list[Record]) -> Record:
    return session.call("project.batch", {"version": session.version, "rows": rows})


def _preview(session: ProjectSession, plan: Record) -> Record:
    if not plan["valid"]:
        return {**plan, "diff": "", "changes": []}
    diff, changes = _simulate_batch_diff(session, [plan["row"]])
    return {**plan, "diff": diff, "changes": changes}


# ---------------------------------------------------------------------------
# Batch validation and comparison
# ---------------------------------------------------------------------------


def validate_all(session: ProjectSession, _params: Record) -> Record:
    """``variants.validateAll`` -> per-variant features, constraints, findings, status."""
    loaded = _load(session)
    return _summary(session, loaded)


def compare(session: ProjectSession, params: Record) -> Record:
    """``variants.compare`` {base, target} -> entity/chain/deployment/feature differences."""
    base, target = params.get("base"), params.get("target")
    if not isinstance(base, str) or not base or not isinstance(target, str) or not target:
        raise ValueError("Select a base and a target variant.")
    loaded = _load(session)
    if loaded.errors:
        raise ValueError(f"Resolve project errors before comparing: {loaded.errors[0].message}")
    statuses = validation_statuses(_summary(session, loaded))
    return compare_variants(loaded, base, target, statuses=statuses)


# ---------------------------------------------------------------------------
# Derived variants
# ---------------------------------------------------------------------------


def _plan_derived(session: ProjectSession, params: Record) -> Record:
    _require_schema_1_4(session, "Variant inheritance")
    features, variants, constraints = _current_definitions(session)
    errors: list[str] = []
    warnings: list[str] = []
    vid = params.get("id")
    parent = params.get("extends")
    overrides = params.get("overrides") or {}
    if not isinstance(overrides, dict):
        errors.append("overrides: expected an object mapping feature IDs to values.")
        overrides = {}
    name = params.get("name") or vid
    data: Record = {"id": vid, "name": name}
    if params.get("description"):
        data["description"] = params["description"]
    data["extends"] = parent
    if overrides:
        data["features"] = dict(overrides)

    candidate: VehicleVariant | None = None
    try:
        candidate = VehicleVariant.model_validate(data)
    except ValidationError as exc:
        errors.extend(_validation_messages(exc))

    if isinstance(vid, str) and vid:
        if vid in variants:
            errors.append(f"id: variant '{vid}' already exists.")
        if vid in features:
            errors.append(f"id: '{vid}' is already a feature ID; variant IDs must differ.")
        if vid in RESERVED_VARIANT_KEYWORDS:
            errors.append(f"id: '{vid}' is a reserved variant expression keyword.")
    if not isinstance(parent, str) or not parent:
        errors.append("extends: select the parent variant to derive from.")
    elif parent not in variants:
        errors.append(f"extends: unknown parent variant '{parent}'.")
    elif (problem := inheritance_problem(parent, variants)) is not None:
        errors.append(f"extends: {problem}")

    for fid, value in sorted(overrides.items()):
        flag = features.get(str(fid))
        if flag is None:
            errors.append(f"overrides.{fid}: unknown feature '{fid}'.")
        elif flag.type == "bool" and not isinstance(value, bool):
            errors.append(f"overrides.{fid}: expected true or false, got {value!r}.")
        elif flag.type == "enum" and value not in (flag.values or []):
            errors.append(f"overrides.{fid}: expected one of {flag.values}, got {value!r}.")

    resolved: list[Record] = []
    results: list[Record] = []
    if candidate is not None and not errors:
        simulated = {**variants, candidate.id: candidate}
        problem = inheritance_problem(candidate.id, simulated)
        if problem is not None:
            errors.append(f"extends: {problem}")
        else:
            rf = resolve_variant_features(candidate.id, simulated, features)
            resolved = [f.as_record() for f in rf]
            warnings.extend(
                f"overrides.{f.feature}: value equals the inherited value and is redundant."
                for f in rf
                if f.source == "overridden" and f.inherited_value == f.value
                and type(f.inherited_value) is type(f.value)
            )
            for cid in sorted(constraints):
                res = evaluate_constraint(constraints[cid], candidate.id, simulated, features)
                results.append(res.as_record())
                if res.violated:
                    warnings.append(res.message)
    file = _target_file(session, params, near=parent if isinstance(parent, str) else None)
    return {
        "valid": not errors,
        "errors": errors,
        "warnings": warnings,
        "file": file,
        "variant": data,
        "resolved_features": resolved,
        "constraint_results": results,
        "row": {"create": True, "kind": "variants", "file": file, "data": data},
    }


def create_derived_preview(session: ProjectSession, params: Record) -> Record:
    """``variants.createDerivedPreview`` {id, name, extends, overrides, description?, file?}."""
    return _preview(session, _plan_derived(session, params))


def create_derived(session: ProjectSession, params: Record) -> Record:
    """``variants.createDerived``: validate, then create the variant in one batch."""
    session._require_writable()
    plan = _plan_derived(session, params)
    if not plan["valid"]:
        raise ValueError("Cannot create variant: " + "; ".join(plan["errors"]))
    state = _commit(session, [plan["row"]])
    return {**plan, "applied": True, "state": state}


# ---------------------------------------------------------------------------
# Feature constraints
# ---------------------------------------------------------------------------


def _plan_constraint(session: ProjectSession, params: Record) -> Record:
    _require_schema_1_4(session, "Feature constraints")
    raw = params.get("constraint")
    if not isinstance(raw, dict):
        raise ValueError("Expected constraint properties.")
    features, variants, _ = _current_definitions(session)
    errors: list[str] = []
    constraint: FeatureConstraint | None = None
    try:
        constraint = FeatureConstraint.model_validate(dict(raw))
    except ValidationError as exc:
        errors.extend(_validation_messages(exc))
    existing = {
        str(row["data"].get("id")): row
        for row in _variant_rows(session, "constraints")
        if isinstance(row["data"].get("id"), str)
    }
    cid = str(raw.get("id") or "")
    mode = "update" if cid in existing else "create"
    results: list[Record] = []
    warnings: list[str] = []
    data: Record = {k: raw[k] for k in ("id", "kind", "when", "target", "reason") if k in raw}
    if constraint is not None:
        errors.extend(validate_constraint(constraint, features, variants))
        data = constraint.model_dump(mode="json", exclude_none=True)
        if not errors:
            for vid in sorted(variants):
                if inheritance_problem(vid, variants) is not None:
                    continue
                res = evaluate_constraint(constraint, vid, variants, features)
                results.append(res.as_record())
                if res.violated:
                    warnings.append(res.message)
    if mode == "update":
        row: Record = {"id": existing[cid]["id"], "kind": "constraints", "data": data}
        file = str(existing[cid]["file"])
    else:
        file = _target_file(session, params, near=None)
        row = {"create": True, "kind": "constraints", "file": file, "data": data}
    return {
        "valid": not errors,
        "errors": errors,
        "warnings": warnings,
        "mode": mode,
        "file": file,
        "constraint": data,
        "results": results,
        "violations": sum(1 for r in results if r["status"] in {"violated", "invalid"}),
        "row": row,
    }


def upsert_constraint_preview(session: ProjectSession, params: Record) -> Record:
    """``variants.upsertConstraintPreview`` {constraint: {id, kind, when, target?, reason}}."""
    return _preview(session, _plan_constraint(session, params))


def upsert_constraint(session: ProjectSession, params: Record) -> Record:
    """``variants.upsertConstraint``: create or replace a constraint in one batch.

    Existing variants that violate the new constraint do not block the commit (drafts may
    contain errors); they surface as DRC-VAR-001 findings and block release.
    """
    session._require_writable()
    plan = _plan_constraint(session, params)
    if not plan["valid"]:
        raise ValueError("Cannot save constraint: " + "; ".join(plan["errors"]))
    state = _commit(session, [plan["row"]])
    return {**plan, "applied": True, "state": state}


# Method name -> handler. Read-only handlers must not call project.batch.
METHODS: dict[str, Handler] = {
    "variants.validateAll": validate_all,
    "variants.compare": compare,
    "variants.createDerivedPreview": create_derived_preview,
    "variants.createDerived": create_derived,
    "variants.upsertConstraintPreview": upsert_constraint_preview,
    "variants.upsertConstraint": upsert_constraint,
}

__all__ = ["METHODS", "Handler"]
