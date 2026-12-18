"""Isolated local architecture alternatives under .arction/alternatives/ (ALT01, ADR 0045).

Candidate alternatives live in self-contained local snapshots outside the main YAML
working tree so both Git and non-Git project directories can maintain multiple
candidates (A/B/C) side by side, edit any candidate without mutating others or the
primary model, compute three-way conflict diffs when the main baseline drifts, and
selectively adopt winning changes with parent-version provenance.
"""

from __future__ import annotations

import hashlib
import json
import re
import shutil
from datetime import UTC, datetime
from pathlib import Path

from arction.editor.documents import (
    LAYERS,
    Record,
    entities,
    merge,
    parse,
    render,
)
from arction.editor.persistence import Sources, differences, read_sources

ALT_DIR_REL = Path(".arction") / "alternatives"
PROVENANCE_FILENAME = "provenance.json"
_ALT_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")


def sources_hash(sources: Sources) -> str:
    """Return a deterministic SHA-256 hex digest over all source YAML files."""
    digest = hashlib.sha256()
    for name in sorted(sources):
        digest.update(name.encode("utf-8"))
        digest.update(b"\0")
        digest.update(sources[name].encode("utf-8"))
        digest.update(b"\0")
    return digest.hexdigest()


def _slugify_alt_id(name: str, existing: set[str]) -> str:
    slug = re.sub(r"[^a-z0-9]+", "_", name.strip().lower()).strip("_") or "alt"
    if not slug[0].isalnum():
        slug = f"alt_{slug}"
    slug = slug[:56]
    candidate = slug
    idx = 2
    while candidate in existing:
        candidate = f"{slug}_{idx}"
        idx += 1
    return candidate


def _validate_alt_id(alt_id: str) -> str:
    cleaned = alt_id.strip()
    if not _ALT_ID_RE.fullmatch(cleaned):
        raise ValueError(
            f"Invalid alternative ID {alt_id!r}; use lowercase letters, digits, '-' or '_'."
        )
    return cleaned


def _alternatives_root(project_root: Path) -> Path:
    return project_root.resolve() / ALT_DIR_REL


def _alt_dir(project_root: Path, alt_id: str) -> Path:
    safe_id = _validate_alt_id(alt_id)
    base = _alternatives_root(project_root)
    candidate = (base / safe_id).resolve()
    if not candidate.is_relative_to(base.resolve()):
        raise ValueError(f"Invalid alternative path for {alt_id!r}")
    return candidate


def _write_sources_tree(target_dir: Path, sources: Sources) -> None:
    if target_dir.exists():
        shutil.rmtree(target_dir)
    target_dir.mkdir(parents=True, exist_ok=True)
    for rel, text in sorted(sources.items()):
        dest = target_dir / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_text(text, encoding="utf-8", newline="\n")


def _read_meta(alt_path: Path) -> Record:
    meta_path = alt_path / "meta.json"
    if not meta_path.is_file():
        raise ValueError(f"Alternative metadata missing: {meta_path}")
    raw = json.loads(meta_path.read_text(encoding="utf-8"))
    if not isinstance(raw, dict):
        raise ValueError(f"Corrupt alternative metadata in {meta_path}")
    return raw


def _write_meta(alt_path: Path, meta: Record) -> None:
    (alt_path / "meta.json").write_text(
        json.dumps(meta, indent=2, ensure_ascii=False, sort_keys=True) + "\n",
        encoding="utf-8",
    )


def _ensure_local_gitignore(project_root: Path) -> None:
    """Add a local .arction/.gitignore so candidate sandboxes never pollute git status."""
    arction_dir = project_root.resolve() / ".arction"
    arction_dir.mkdir(parents=True, exist_ok=True)
    gi = arction_dir / ".gitignore"
    if not gi.exists():
        gi.write_text("# Local Arction Studio alternatives and caches\n*\n", encoding="utf-8")


def _normalize(value: object) -> object:
    return json.loads(json.dumps(value, ensure_ascii=False, sort_keys=True))


def _row_map(sources: Sources) -> dict[str, Record]:
    docs = {k: parse(v) for k, v in sources.items()}
    return {row["id"]: row for row in entities(docs)}


def _field_diffs(before: Record, after: Record) -> list[Record]:
    b_norm = _normalize(before)
    a_norm = _normalize(after)
    if not isinstance(b_norm, dict) or not isinstance(a_norm, dict):
        return []
    out: list[Record] = []
    for key in sorted(b_norm.keys() | a_norm.keys()):
        if b_norm.get(key) != a_norm.get(key):
            out.append({"field": key, "before": b_norm.get(key), "after": a_norm.get(key)})
    return out


def _display_name(row: Record | None, fallback: str) -> str:
    if not row:
        return fallback
    data = row.get("data", {})
    if isinstance(data, dict):
        val = data.get("name") or data.get("title")
        if isinstance(val, str) and val.strip():
            return val
    return fallback


def create_alternative(
    project_root: Path,
    *,
    name: str,
    alt_id: str | None = None,
    description: str = "",
    from_alt_id: str | None = None,
    sources: Sources | None = None,
    locked_scope: Record | None = None,
    cost_estimates: dict[str, float] | None = None,
) -> Record:
    """Create an isolated candidate alternative under .arction/alternatives/<alt_id>/."""
    if not name or not name.strip():
        raise ValueError("Alternative name is required.")
    root = project_root.resolve()
    alts_root = _alternatives_root(root)
    existing = (
        {d.name for d in alts_root.iterdir() if d.is_dir()} if alts_root.is_dir() else set()
    )
    resolved_id = _validate_alt_id(alt_id) if alt_id else _slugify_alt_id(name, existing)
    if resolved_id in existing:
        raise ValueError(f"Alternative '{resolved_id}' already exists.")

    parent_sources = sources if sources is not None else read_sources(root)
    parent_hash = sources_hash(parent_sources)

    if from_alt_id is not None:
        src_dir = _alt_dir(root, from_alt_id) / "sources"
        if not src_dir.is_dir():
            raise ValueError(f"Source alternative '{from_alt_id}' not found.")
        initial_sources = read_sources(src_dir)
    else:
        initial_sources = dict(parent_sources)

    _ensure_local_gitignore(root)
    target_dir = _alt_dir(root, resolved_id)
    target_dir.mkdir(parents=True, exist_ok=False)
    _write_sources_tree(target_dir / "base", parent_sources)
    _write_sources_tree(target_dir / "sources", initial_sources)

    scope_obj: Record = {
        "variant": None,
        "operating_mode": "typical",
        "policy_stage": None,
    }
    if locked_scope:
        for k in ("variant", "operating_mode", "policy_stage"):
            if k in locked_scope:
                scope_obj[k] = locked_scope[k]

    meta: Record = {
        "alt_id": resolved_id,
        "name": name.strip(),
        "description": description.strip(),
        "parent_baseline_hash": parent_hash,
        "created_at": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
        "locked_scope": scope_obj,
        "adopted_from": from_alt_id,
        "cost_estimates": dict(cost_estimates) if cost_estimates else {},
    }
    _write_meta(target_dir, meta)
    return {**meta, "sources_dir": str(target_dir / "sources")}


def list_alternatives(
    project_root: Path,
    *,
    current_sources: Sources | None = None,
) -> list[Record]:
    """List all isolated alternatives along with change summary and baseline drift flag."""
    root = project_root.resolve()
    alts_root = _alternatives_root(root)
    if not alts_root.is_dir():
        return []
    main_sources = current_sources if current_sources is not None else read_sources(root)
    main_hash = sources_hash(main_sources)
    results: list[Record] = []
    for entry in sorted(alts_root.iterdir(), key=lambda p: p.name):
        if not entry.is_dir() or not (entry / "meta.json").is_file():
            continue
        meta = _read_meta(entry)
        base_sources = read_sources(entry / "base")
        alt_sources = read_sources(entry / "sources")
        changed_files = differences(base_sources, alt_sources)
        results.append(
            {
                **meta,
                "changed_files": changed_files,
                "changed_file_count": len(changed_files),
                "baseline_drifted": meta.get("parent_baseline_hash") != main_hash,
                "current_main_hash": main_hash,
                "sources_dir": str(entry / "sources"),
            }
        )
    return results


def open_alternative(project_root: Path, alt_id: str) -> Record:
    """Return metadata, isolated YAML sources, entity rows, and base diff for an alternative."""
    alt_path = _alt_dir(project_root, alt_id)
    if not alt_path.is_dir():
        raise ValueError(f"Alternative '{alt_id}' not found.")
    meta = _read_meta(alt_path)
    base_sources = read_sources(alt_path / "base")
    alt_sources = read_sources(alt_path / "sources")
    rows = entities({k: parse(v) for k, v in alt_sources.items()})
    return {
        "meta": meta,
        "sources_dir": str(alt_path / "sources"),
        "files": sorted(alt_sources),
        "changed_files": differences(base_sources, alt_sources),
        "rows": rows,
    }


def save_alternative_sources(project_root: Path, alt_id: str, new_sources: Sources) -> Record:
    """Replace the isolated YAML sources of an alternative without touching main or siblings."""
    alt_path = _alt_dir(project_root, alt_id)
    if not alt_path.is_dir():
        raise ValueError(f"Alternative '{alt_id}' not found.")
    if "arction.yaml" not in new_sources:
        raise ValueError("Alternative sources must include 'arction.yaml'.")
    _write_sources_tree(alt_path / "sources", new_sources)
    return open_alternative(project_root, alt_id)


def mutate_alternative_entity(
    project_root: Path,
    alt_id: str,
    *,
    action: str,
    kind: str | None = None,
    file: str | None = None,
    entity_id: str | None = None,
    data: Record | None = None,
) -> Record:
    """Create, update, or delete an entity strictly inside an alternative's isolated snapshot."""
    alt_path = _alt_dir(project_root, alt_id)
    if not alt_path.is_dir():
        raise ValueError(f"Alternative '{alt_id}' not found.")
    sources = read_sources(alt_path / "sources")
    docs = {k: parse(v) for k, v in sources.items()}
    rows = entities(docs)
    by_id = {r["id"]: r for r in rows}

    if action == "create":
        if not kind or not file or not isinstance(data, dict):
            raise ValueError("create requires kind, file, and data.")
        if file.split("/")[0] != LAYERS.get(kind):
            raise ValueError(f"File '{file}' does not match layer for kind '{kind}'.")
        if file not in docs:
            docs[file] = parse("")
        docs[file].setdefault(kind, []).append(merge(None, data))
    elif action == "update":
        if not entity_id or not isinstance(data, dict):
            raise ValueError("update requires id and data.")
        row = by_id.get(entity_id)
        if row is None:
            raise ValueError(f"Entity '{entity_id}' not found in alternative '{alt_id}'.")
        payload = (
            {**row["data"], **data}
            if row["kind"] != "project"
            and "id" not in data
            and "failure_mode_id" not in data
            else data
        )
        merge(row["data"], payload)
    elif action == "delete":
        if not entity_id:
            raise ValueError("delete requires id.")
        row = by_id.get(entity_id)
        if row is None or row["kind"] == "project":
            raise ValueError(f"Cannot delete entity '{entity_id}' in alternative '{alt_id}'.")
        doc = docs[row["file"]]
        del doc[row["kind"]][row["index"]]
        if not doc[row["kind"]]:
            del doc[row["kind"]]
    else:
        raise ValueError(f"Unsupported alternative mutation action: {action!r}")

    updated: Sources = {}
    for fname, doc in docs.items():
        if fname != "arction.yaml" and not doc:
            continue
        updated[fname] = render(doc, sources.get(fname, ""))
    _write_sources_tree(alt_path / "sources", updated)
    return open_alternative(project_root, alt_id)


def set_alternative_cost(
    project_root: Path, alt_id: str, cost_estimates: dict[str, float]
) -> Record:
    """Update optional cost estimate metadata on an alternative."""
    alt_path = _alt_dir(project_root, alt_id)
    if not alt_path.is_dir():
        raise ValueError(f"Alternative '{alt_id}' not found.")
    meta = _read_meta(alt_path)
    meta["cost_estimates"] = {str(k): float(v) for k, v in cost_estimates.items()}
    _write_meta(alt_path, meta)
    return meta


def delete_alternative(project_root: Path, alt_id: str) -> Record:
    """Delete an isolated candidate alternative directory."""
    alt_path = _alt_dir(project_root, alt_id)
    if not alt_path.is_dir():
        raise ValueError(f"Alternative '{alt_id}' not found.")
    shutil.rmtree(alt_path)
    return {"alt_id": alt_id, "deleted": True}


def export_alternative(project_root: Path, alt_id: str, out_dir: Path) -> Record:
    """Export a standalone copy of an alternative to `out_dir`."""
    alt_path = _alt_dir(project_root, alt_id)
    if not alt_path.is_dir():
        raise ValueError(f"Alternative '{alt_id}' not found.")
    dest = out_dir.expanduser().resolve()
    if dest.exists() and any(dest.iterdir()):
        raise ValueError(f"Export directory must be new or empty: {dest}")
    sources = read_sources(alt_path / "sources")
    _write_sources_tree(dest, sources)
    return {"alt_id": alt_id, "out_dir": str(dest), "files": sorted(sources)}


def preview_adopt_alternative(
    project_root: Path,
    alt_id: str,
    *,
    current_sources: Sources | None = None,
) -> Record:
    """Three-way object-level adoption preview (parent_base vs current_main vs alternative)."""
    root = project_root.resolve()
    alt_path = _alt_dir(root, alt_id)
    if not alt_path.is_dir():
        raise ValueError(f"Alternative '{alt_id}' not found.")

    meta = _read_meta(alt_path)
    base_sources = read_sources(alt_path / "base")
    alt_sources = read_sources(alt_path / "sources")
    main_sources = current_sources if current_sources is not None else read_sources(root)

    main_hash = sources_hash(main_sources)
    parent_hash = str(meta.get("parent_baseline_hash", sources_hash(base_sources)))
    baseline_drifted = main_hash != parent_hash

    base_rows = _row_map(base_sources)
    main_rows = _row_map(main_sources)
    alt_rows = _row_map(alt_sources)

    all_ids = sorted(base_rows.keys() | main_rows.keys() | alt_rows.keys())
    non_conflicting: list[Record] = []
    conflicts: list[Record] = []
    main_only: list[Record] = []

    for eid in all_ids:
        b_row = base_rows.get(eid)
        m_row = main_rows.get(eid)
        a_row = alt_rows.get(eid)

        b_norm = _normalize(b_row["data"]) if b_row else None
        m_norm = _normalize(m_row["data"]) if m_row else None
        a_norm = _normalize(a_row["data"]) if a_row else None

        main_changed = m_norm != b_norm or (
            (m_row["file"] if m_row else None) != (b_row["file"] if b_row else None)
        )
        alt_changed = a_norm != b_norm or (
            (a_row["file"] if a_row else None) != (b_row["file"] if b_row else None)
        )

        if not alt_changed and not main_changed:
            continue
        if main_changed and not alt_changed:
            main_only.append(
                {
                    "id": eid,
                    "kind": (m_row or b_row or {})["kind"],
                    "file": (m_row or b_row or {})["file"],
                    "name": _display_name(m_row or b_row, eid),
                    "main_action": (
                        "added" if b_row is None else ("deleted" if m_row is None else "modified")
                    ),
                }
            )
            continue

        # Alternative changed this entity
        alt_action = (
            "added" if b_row is None else ("deleted" if a_row is None else "modified")
        )
        target_row = a_row or m_row or b_row
        assert target_row is not None
        alt_changes = _field_diffs(b_row["data"], a_row["data"]) if b_row and a_row else []

        same_as_main = m_norm == a_norm and (
            (m_row or {}).get("file") == (a_row or {}).get("file")
        )
        if not main_changed or same_as_main:
            if same_as_main:
                continue  # Converged identically in both branches
            non_conflicting.append(
                {
                    "id": eid,
                    "kind": target_row["kind"],
                    "file": target_row["file"],
                    "name": _display_name(target_row, eid),
                    "action": alt_action,
                    "changes": alt_changes,
                    "alternative_data": a_norm,
                }
            )
        else:
            main_action = (
                "added" if b_row is None else ("deleted" if m_row is None else "modified")
            )
            main_changes = _field_diffs(b_row["data"], m_row["data"]) if b_row and m_row else []
            conflicts.append(
                {
                    "id": eid,
                    "kind": target_row["kind"],
                    "file": (a_row or m_row or b_row or {})["file"],
                    "name": _display_name(target_row, eid),
                    "main_action": main_action,
                    "alternative_action": alt_action,
                    "base_data": b_norm,
                    "main_data": m_norm,
                    "alternative_data": a_norm,
                    "main_changes": main_changes,
                    "alternative_changes": alt_changes,
                }
            )

    return {
        "alt_id": alt_id,
        "alt_name": meta.get("name", alt_id),
        "parent_baseline_hash": parent_hash,
        "current_main_hash": main_hash,
        "baseline_drifted": baseline_drifted,
        "non_conflicting": non_conflicting,
        "conflicts": conflicts,
        "main_only_changes": main_only,
        "summary": {
            "non_conflicting": len(non_conflicting),
            "conflicts": len(conflicts),
            "main_only": len(main_only),
        },
    }


def build_adopt_batch_ops(
    project_root: Path,
    alt_id: str,
    *,
    current_sources: Sources,
    selected_ids: list[str] | None = None,
    selected_files: list[str] | None = None,
    resolutions: dict[str, str] | None = None,
) -> tuple[list[Record], Record]:
    """Build transactional `project.batch` operations for selective alternative adoption.

    Returns `(operations, preview_report)`. Conflicts without explicit resolution
    (`"alternative"` or `"main"`) raise ValueError so baseline work is never silently overwritten.
    """
    preview = preview_adopt_alternative(project_root, alt_id, current_sources=current_sources)
    alt_path = _alt_dir(project_root, alt_id)
    alt_sources = read_sources(alt_path / "sources")
    alt_rows = _row_map(alt_sources)
    main_rows = _row_map(current_sources)
    res_map = dict(resolutions or {})

    id_filter = set(selected_ids) if selected_ids is not None else None
    file_filter = set(selected_files) if selected_files is not None else None

    def _is_selected(item: Record) -> bool:
        if id_filter is not None and item["id"] not in id_filter:
            return False
        return not (file_filter is not None and item["file"] not in file_filter)

    selected_conflicts = [c for c in preview["conflicts"] if _is_selected(c)]
    unresolved = [
        c["id"]
        for c in selected_conflicts
        if res_map.get(c["id"]) not in {"alternative", "main"}
    ]
    if unresolved:
        raise ValueError(
            "Unresolved baseline conflicts require explicit resolution ('alternative' or 'main'): "
            + ", ".join(unresolved)
        )

    ops: list[Record] = []
    adopted_ids: list[str] = []
    adopted_files: set[str] = set()

    def _emit_adopt_entity(eid: str) -> None:
        a_row = alt_rows.get(eid)
        m_row = main_rows.get(eid)
        if a_row is None and m_row is not None:
            if m_row["kind"] == "project":
                return
            ops.append({"method": "entity.delete", "params": {"id": eid}})
            adopted_ids.append(eid)
            adopted_files.add(m_row["file"])
        elif a_row is not None and m_row is None:
            ops.append(
                {
                    "method": "entity.create",
                    "params": {
                        "kind": a_row["kind"],
                        "file": a_row["file"],
                        "data": _normalize(a_row["data"]),
                    },
                }
            )
            adopted_ids.append(eid)
            adopted_files.add(a_row["file"])
        elif a_row is not None and m_row is not None:
            ops.append(
                {
                    "method": "entity.update",
                    "params": {
                        "id": eid,
                        "kind": a_row["kind"],
                        "data": _normalize(a_row["data"]),
                    },
                }
            )
            adopted_ids.append(eid)
            adopted_files.add(a_row["file"])

    for item in preview["non_conflicting"]:
        if _is_selected(item):
            _emit_adopt_entity(item["id"])

    for conflict in selected_conflicts:
        if res_map.get(conflict["id"]) == "alternative":
            _emit_adopt_entity(conflict["id"])

    return ops, {
        "preview": preview,
        "adopted_ids": adopted_ids,
        "adopted_files": sorted(adopted_files),
    }


def record_adoption_provenance(
    project_root: Path,
    *,
    alt_id: str,
    alt_name: str,
    parent_baseline_hash: str,
    adopted_ids: list[str],
    adopted_files: list[str],
    resulting_main_hash: str,
) -> Record:
    """Persist parent-version provenance after an alternative is adopted (ALT01-AC4)."""
    root = project_root.resolve()
    _ensure_local_gitignore(root)
    alts_root = _alternatives_root(root)
    alts_root.mkdir(parents=True, exist_ok=True)
    prov_path = alts_root / PROVENANCE_FILENAME
    history: list[Record] = []
    if prov_path.is_file():
        loaded = json.loads(prov_path.read_text(encoding="utf-8"))
        if isinstance(loaded, list):
            history = loaded
    entry: Record = {
        "alt_id": alt_id,
        "alt_name": alt_name,
        "parent_baseline_hash": parent_baseline_hash,
        "resulting_main_hash": resulting_main_hash,
        "adopted_at": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
        "adopted_entity_ids": list(adopted_ids),
        "adopted_files": list(adopted_files),
    }
    history.append(entry)
    prov_path.write_text(
        json.dumps(history, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
    )
    return entry


def list_adoption_provenance(project_root: Path) -> list[Record]:
    """Return recorded adoption provenance entries for a project."""
    prov_path = _alternatives_root(project_root) / PROVENANCE_FILENAME
    if not prov_path.is_file():
        return []
    loaded = json.loads(prov_path.read_text(encoding="utf-8"))
    return loaded if isinstance(loaded, list) else []
