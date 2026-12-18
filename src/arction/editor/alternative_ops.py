"""Session RPC handlers for isolated alternatives and trade-off comparison (ALT01/ALT02)."""

from __future__ import annotations

from collections.abc import Callable
from pathlib import Path
from typing import TYPE_CHECKING, Any

from arction.analysis.tradeoff import compare_alternatives, render_tradeoff_markdown
from arction.editor.alternatives import (
    build_adopt_batch_ops,
    create_alternative,
    delete_alternative,
    export_alternative,
    list_adoption_provenance,
    list_alternatives,
    mutate_alternative_entity,
    open_alternative,
    preview_adopt_alternative,
    record_adoption_provenance,
    save_alternative_sources,
    set_alternative_cost,
    sources_hash,
)
from arction.editor.documents import Record

if TYPE_CHECKING:
    from arction.editor.session import ProjectSession

Handler = Callable[["ProjectSession", Record], Record]


def _str_req(params: Record, key: str) -> str:
    val = params.get(key)
    if not isinstance(val, str) or not val.strip():
        raise ValueError(f"Parameter '{key}' is required.")
    return val.strip()


def _str_opt(params: Record, key: str) -> str | None:
    val = params.get(key)
    if val is None or val == "":
        return None
    return str(val).strip()


def _handle_create(session: ProjectSession, params: Record) -> Record:
    session._require_writable()
    name = _str_req(params, "name")
    alt_id = _str_opt(params, "alt_id")
    description = str(params.get("description") or "")
    from_alt_id = _str_opt(params, "from_alt_id")
    raw_scope = params.get("locked_scope")
    locked_scope = raw_scope if isinstance(raw_scope, dict) else None
    raw_costs = params.get("cost_estimates")
    costs = (
        {str(k): float(v) for k, v in raw_costs.items()}
        if isinstance(raw_costs, dict)
        else None
    )
    return create_alternative(
        session.root,
        name=name,
        alt_id=alt_id,
        description=description,
        from_alt_id=from_alt_id,
        sources=session.sources,
        locked_scope=locked_scope,
        cost_estimates=costs,
    )


def _handle_list(session: ProjectSession, _params: Record) -> Record:
    return {
        "alternatives": list_alternatives(session.root, current_sources=session.sources),
        "provenance": list_adoption_provenance(session.root),
    }


def _handle_open(session: ProjectSession, params: Record) -> Record:
    alt_id = _str_req(params, "alt_id")
    return open_alternative(session.root, alt_id)


def _handle_update_entity(session: ProjectSession, params: Record) -> Record:
    session._require_writable()
    alt_id = _str_req(params, "alt_id")
    entity_id = _str_req(params, "id")
    data = params.get("data")
    if not isinstance(data, dict):
        raise ValueError("Parameter 'data' must be an object.")
    return mutate_alternative_entity(
        session.root, alt_id, action="update", entity_id=entity_id, data=data
    )


def _handle_create_entity(session: ProjectSession, params: Record) -> Record:
    session._require_writable()
    alt_id = _str_req(params, "alt_id")
    kind = _str_req(params, "kind")
    file = _str_req(params, "file")
    data = params.get("data")
    if not isinstance(data, dict):
        raise ValueError("Parameter 'data' must be an object.")
    return mutate_alternative_entity(
        session.root, alt_id, action="create", kind=kind, file=file, data=data
    )


def _handle_delete_entity(session: ProjectSession, params: Record) -> Record:
    session._require_writable()
    alt_id = _str_req(params, "alt_id")
    entity_id = _str_req(params, "id")
    return mutate_alternative_entity(session.root, alt_id, action="delete", entity_id=entity_id)


def _handle_save_sources(session: ProjectSession, params: Record) -> Record:
    session._require_writable()
    alt_id = _str_req(params, "alt_id")
    raw_sources = params.get("sources")
    if not isinstance(raw_sources, dict):
        raise ValueError("Parameter 'sources' must be a filename->content mapping.")
    sources = {str(k): str(v) for k, v in raw_sources.items()}
    return save_alternative_sources(session.root, alt_id, sources)


def _handle_set_cost(session: ProjectSession, params: Record) -> Record:
    session._require_writable()
    alt_id = _str_req(params, "alt_id")
    raw_costs = params.get("cost_estimates")
    if not isinstance(raw_costs, dict):
        raise ValueError("Parameter 'cost_estimates' must be an object.")
    return set_alternative_cost(
        session.root, alt_id, {str(k): float(v) for k, v in raw_costs.items()}
    )


def _handle_delete(session: ProjectSession, params: Record) -> Record:
    session._require_writable()
    alt_id = _str_req(params, "alt_id")
    return delete_alternative(session.root, alt_id)


def _handle_export(session: ProjectSession, params: Record) -> Record:
    alt_id = _str_req(params, "alt_id")
    out_dir = Path(_str_req(params, "out_dir"))
    return export_alternative(session.root, alt_id, out_dir)


def _handle_preview_adopt(session: ProjectSession, params: Record) -> Record:
    alt_id = _str_req(params, "alt_id")
    return preview_adopt_alternative(session.root, alt_id, current_sources=session.sources)


def _handle_adopt(session: ProjectSession, params: Record) -> Record:
    session._require_writable()
    alt_id = _str_req(params, "alt_id")
    if params.get("confirmed") is not True:
        return {
            "alt_id": alt_id,
            "adopted": False,
            "cancelled": True,
            "adopted_ids": [],
            "state": session.state(),
        }
    raw_ids = params.get("selected_ids")
    selected_ids = [str(x) for x in raw_ids] if isinstance(raw_ids, list) else None
    raw_files = params.get("selected_files")
    selected_files = [str(x) for x in raw_files] if isinstance(raw_files, list) else None
    raw_res = params.get("resolutions")
    resolutions = (
        {str(k): str(v) for k, v in raw_res.items()} if isinstance(raw_res, dict) else None
    )

    ops, info = build_adopt_batch_ops(
        session.root,
        alt_id,
        current_sources=session.sources,
        selected_ids=selected_ids,
        selected_files=selected_files,
        resolutions=resolutions,
    )
    if not ops:
        return {
            "alt_id": alt_id,
            "adopted": False,
            "cancelled": False,
            "adopted_ids": [],
            "state": session.state(),
        }

    batch_rows: list[Record] = []
    for op in ops:
        m = op["method"]
        op_params = op["params"]
        if m == "entity.create":
            batch_rows.append(
                {
                    "create": True,
                    "kind": op_params["kind"],
                    "file": op_params["file"],
                    "data": op_params["data"],
                }
            )
        elif m == "entity.update":
            batch_rows.append(
                {
                    "id": op_params["id"],
                    "kind": op_params["kind"],
                    "data": op_params["data"],
                }
            )
        elif m == "entity.delete":
            batch_rows.append({"delete": True, "id": op_params["id"]})

    new_state = session.call(
        "project.batch",
        {"version": session.version, "rows": batch_rows},
    )
    preview = info["preview"]
    provenance = record_adoption_provenance(
        session.root,
        alt_id=alt_id,
        alt_name=str(preview.get("alt_name", alt_id)),
        parent_baseline_hash=str(preview["parent_baseline_hash"]),
        adopted_ids=info["adopted_ids"],
        adopted_files=info["adopted_files"],
        resulting_main_hash=sources_hash(session.sources),
    )
    return {
        "alt_id": alt_id,
        "adopted": True,
        "cancelled": False,
        "adopted_ids": info["adopted_ids"],
        "adopted_files": info["adopted_files"],
        "provenance": provenance,
        "state": new_state,
    }


def _handle_provenance(session: ProjectSession, _params: Record) -> Record:
    return {"provenance": list_adoption_provenance(session.root)}


def _handle_compare(session: ProjectSession, params: Record) -> Record:
    raw_cands = params.get("candidates")
    candidates: list[dict[str, Any]] = []
    if isinstance(raw_cands, list) and raw_cands:
        for item in raw_cands:
            if isinstance(item, str):
                candidates.append({"id": item})
            elif isinstance(item, dict) and "id" in item:
                candidates.append(dict(item))
    else:
        alts = list_alternatives(session.root, current_sources=session.sources)
        candidates = [
            {"id": "main", "label": "Main"},
            *[{"id": a["alt_id"], "label": a["name"]} for a in alts],
        ]
    if len(candidates) < 2:
        raise ValueError("Create at least one alternative or provide >= 2 candidates to compare.")

    variant = _str_opt(params, "variant")
    operating_mode = _str_opt(params, "operating_mode") or "typical"
    policy_stage = _str_opt(params, "policy_stage")
    raw_overrides = params.get("cost_overrides")
    cost_overrides: dict[str, dict[str, float]] | None = None
    if isinstance(raw_overrides, dict):
        cost_overrides = {
            str(cid): {str(k): float(v) for k, v in vals.items()}
            for cid, vals in raw_overrides.items()
            if isinstance(vals, dict)
        }
    report = compare_alternatives(
        candidates,
        root=session.root,
        main_sources=session.sources,
        variant=variant,
        operating_mode=operating_mode,
        policy_stage=policy_stage,
        cost_overrides=cost_overrides,
    )
    return {
        "report": report,
        "markdown": render_tradeoff_markdown(report),
    }


METHODS: dict[str, Handler] = {
    "alternative.create": _handle_create,
    "alternative.list": _handle_list,
    "alternative.open": _handle_open,
    "alternative.updateEntity": _handle_update_entity,
    "alternative.createEntity": _handle_create_entity,
    "alternative.deleteEntity": _handle_delete_entity,
    "alternative.saveSources": _handle_save_sources,
    "alternative.setCost": _handle_set_cost,
    "alternative.delete": _handle_delete,
    "alternative.export": _handle_export,
    "alternative.previewAdopt": _handle_preview_adopt,
    "alternative.adopt": _handle_adopt,
    "alternative.provenance": _handle_provenance,
    "alternative.compare": _handle_compare,
}
