"""Local OMG ReqIF 1.2 importer, diff planner, and round-trip exporter (COL03, ADR 0051).

Uses existing ``lxml.etree`` with zero external dependencies. Guarantees:
- Idempotent re-import matched by stable ``external_id`` (fallback local ``id``) (COL03-AC1).
- Updating an existing requirement preserves all local functional/architecture links and sets
  ``suspect_review = True`` when governed semantic content changes (COL03-AC2).
- Externally deleted requirements that are locally referenced are NEVER silently deleted; they
  are retained with ``external_deleted = True`` and impacted local references reported (COL03-AC3).
- Export -> re-import round-trip preserves all declared supported fields, enums, relations, and
  parent-child hierarchy, emitting an ``ExchangeReport`` for any unsupported vendor extensions
  (COL03-AC4).
"""

from __future__ import annotations

import copy
import re
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from lxml import etree

from arction.analysis.requirement_governance import (
    changed_governed_fields,
    merge_suspect_reason,
    requirement_content_hash,
)
from arction.core.loader import LoadedProject, load_project
from arction.editor.documents import (
    Record,
    canonicalize_record,
    documents_equal,
    entities,
    merge,
    parse,
    render_if_changed,
)
from arction.editor.persistence import Sources, Store, read_sources
from arction.editor.sync import _collect_references_in_entity
from arction.importers.exchange import ExchangeIssue, ExchangeReport
from arction.schema.common import ASIL
from arction.schema.requirements import RequirementStub

REQIF_NS = "http://www.omg.org/spec/ReqIF/20110401/reqif.xsd"
XHTML_NS = "http://www.w3.org/1999/xhtml"

_REQ_ID_RE = re.compile(r"^(REQ-[A-Z0-9][A-Z0-9_-]*|req:[a-z0-9][a-z0-9._-]*)$")
_VALID_ASIL = {level.value for level in ASIL}
_VALID_STATUS = {"draft", "approved", "deprecated"}
_ASIL_ALIASES = {
    "QM": "QM",
    "A": "ASIL_A",
    "ASIL A": "ASIL_A",
    "ASIL-A": "ASIL_A",
    "ASIL_A": "ASIL_A",
    "B": "ASIL_B",
    "ASIL B": "ASIL_B",
    "ASIL-B": "ASIL_B",
    "ASIL_B": "ASIL_B",
    "C": "ASIL_C",
    "ASIL C": "ASIL_C",
    "ASIL-C": "ASIL_C",
    "ASIL_C": "ASIL_C",
    "D": "ASIL_D",
    "ASIL D": "ASIL_D",
    "ASIL-D": "ASIL_D",
    "ASIL_D": "ASIL_D",
}
_STATUS_ALIASES = {
    "draft": "draft",
    "new": "draft",
    "proposed": "draft",
    "in review": "draft",
    "approved": "approved",
    "accepted": "approved",
    "released": "approved",
    "done": "approved",
    "deprecated": "deprecated",
    "obsolete": "deprecated",
    "rejected": "deprecated",
}


def _local_name(tag: object) -> str:
    if not isinstance(tag, str):
        return ""
    if "}" in tag:
        return tag.rsplit("}", 1)[1]
    return tag


def _find_children(elem: etree._Element, name: str) -> list[etree._Element]:
    return [child for child in elem if _local_name(child.tag) == name]


def _find_first(elem: etree._Element, name: str) -> etree._Element | None:
    for child in elem:
        if _local_name(child.tag) == name:
            return child
    return None


def _iter_descendants(elem: etree._Element, name: str) -> list[etree._Element]:
    return [node for node in elem.iter() if _local_name(node.tag) == name]


def _extract_xhtml_text(
    val_elem: etree._Element,
    source_path: str,
    issues: list[ExchangeIssue],
) -> str:
    the_val = _find_first(val_elem, "THE-VALUE")
    target = the_val if the_val is not None else val_elem
    # Detect embedded vendor objects or complex tables in XHTML
    for node in target.iter():
        lname = _local_name(node.tag).lower()
        if lname in {"object", "table", "img", "embed"}:
            issues.append(
                ExchangeIssue(
                    source_path=source_path,
                    field=f"XHTML.<{lname}>",
                    reason=(
                        "Embedded XHTML visual/binary construct cannot be preserved in YAML "
                        "description; extracted text content only."
                    ),
                )
            )
    parts = [
        text.strip()
        for text in target.itertext()
        if isinstance(text, str) and text.strip()
    ]
    return " ".join(parts)


def _normalize_req_id(candidate: str, used_ids: set[str]) -> str:
    cleaned = candidate.strip()
    if _REQ_ID_RE.fullmatch(cleaned) and cleaned not in used_ids:
        used_ids.add(cleaned)
        return cleaned
    slug = re.sub(r"[^A-Za-z0-9_-]+", "-", cleaned).strip("-_").upper()
    if not slug or not slug[0].isalnum():
        slug = "EXT"
    base = slug if slug.startswith("REQ-") else f"REQ-{slug}"
    if not _REQ_ID_RE.fullmatch(base):
        base = "REQ-EXT"
    out = base
    suffix = 2
    while out in used_ids:
        out = f"{base}-{suffix}"
        suffix += 1
    used_ids.add(out)
    return out


@dataclass
class ParsedReqifObject:
    """Intermediate representation of a parsed ReqIF 1.2 SPEC-OBJECT."""

    external_id: str
    preferred_req_id: str | None
    title: str
    description: str
    asil: str
    status: str
    kind: str | None
    external_type: str | None
    external_enum_values: dict[str, str] = field(default_factory=dict)
    parent_external_id: str | None = None
    external_relations: list[tuple[str, str, str | None]] = field(default_factory=list)
    version: str = "1.0"
    tags: list[str] = field(default_factory=list)


@dataclass
class ReqifImportPlan:
    """Preview and apply plan for a local ReqIF 1.2 synchronization."""

    source_name: str
    added: list[Record] = field(default_factory=list)
    updated: list[Record] = field(default_factory=list)
    unchanged: list[str] = field(default_factory=list)
    externally_deleted: list[Record] = field(default_factory=list)
    proposed_sources: Sources = field(default_factory=dict)
    exchange: ExchangeReport = field(
        default_factory=lambda: ExchangeReport(format="reqif", version="1.2", direction="import")
    )

    def to_preview_dict(self) -> Record:
        return {
            "source_name": self.source_name,
            "added": list(self.added),
            "updated": list(self.updated),
            "unchanged_count": len(self.unchanged),
            "externally_deleted": list(self.externally_deleted),
            "exchange_report": self.exchange.to_dict(),
        }


def parse_reqif_bytes(
    xml_bytes: bytes, *, source_name: str = "requirements.reqif"
) -> tuple[list[ParsedReqifObject], ExchangeReport]:
    """Parse OMG ReqIF 1.2 XML bytes into structured objects plus an ExchangeReport."""
    parser = etree.XMLParser(resolve_entities=False, no_network=True, recover=False)
    root = etree.fromstring(xml_bytes, parser=parser)
    if _local_name(root.tag) != "REQ-IF":
        raise ValueError(f"Expected <REQ-IF> root element, got <{_local_name(root.tag)}>.")

    report = ExchangeReport(format="reqif", version="1.2", direction="import")

    # Flag unsupported vendor TOOL-EXTENSIONS explicitly (COL03-AC4)
    for ext_block in _iter_descendants(root, "TOOL-EXTENSIONS"):
        if len(ext_block):
            report.unsupported_fields.append(
                ExchangeIssue(
                    source_path=source_name,
                    field="TOOL-EXTENSIONS",
                    reason=(
                        "Vendor-private ReqIF TOOL-EXTENSIONS are not imported into Arction YAML."
                    ),
                    value_preview=", ".join(_local_name(c.tag) for c in list(ext_block)[:4]),
                )
            )
    for policy_block in _iter_descendants(root, "ACCESS-POLICIES"):
        if len(policy_block):
            report.unsupported_fields.append(
                ExchangeIssue(
                    source_path=source_name,
                    field="ACCESS-POLICIES",
                    reason="ReqIF ACCESS-POLICIES are governed in GitHub, not in Arction YAML.",
                )
            )

    # 1. Enum values map: enum_val_id -> human-readable name
    enum_values: dict[str, str] = {}
    for enum_dt in _iter_descendants(root, "DATATYPE-DEFINITION-ENUMERATION"):
        for ev in _iter_descendants(enum_dt, "ENUM-VALUE"):
            ev_id = ev.get("IDENTIFIER")
            ev_name = ev.get("LONG-NAME") or ev_id or ""
            if ev_id:
                enum_values[ev_id] = ev_name

    # 2. Attribute definitions & Spec Types
    attr_def_names: dict[str, str] = {}
    spec_type_names: dict[str, str] = {}
    rel_type_names: dict[str, str] = {}

    for st in _iter_descendants(root, "SPEC-OBJECT-TYPE"):
        st_id = st.get("IDENTIFIER")
        st_name = st.get("LONG-NAME") or st_id or ""
        if st_id:
            spec_type_names[st_id] = st_name
        for attr_def in _iter_descendants(st, "ATTRIBUTE-DEFINITION-STRING"):
            if aid := attr_def.get("IDENTIFIER"):
                attr_def_names[aid] = attr_def.get("LONG-NAME") or aid
        for attr_def in _iter_descendants(st, "ATTRIBUTE-DEFINITION-XHTML"):
            if aid := attr_def.get("IDENTIFIER"):
                attr_def_names[aid] = attr_def.get("LONG-NAME") or aid
        for attr_def in _iter_descendants(st, "ATTRIBUTE-DEFINITION-ENUMERATION"):
            if aid := attr_def.get("IDENTIFIER"):
                attr_def_names[aid] = attr_def.get("LONG-NAME") or aid
        for kind_tag in (
            "ATTRIBUTE-DEFINITION-INTEGER",
            "ATTRIBUTE-DEFINITION-REAL",
            "ATTRIBUTE-DEFINITION-BOOLEAN",
            "ATTRIBUTE-DEFINITION-DATE",
        ):
            for attr_def in _iter_descendants(st, kind_tag):
                if aid := attr_def.get("IDENTIFIER"):
                    attr_def_names[aid] = attr_def.get("LONG-NAME") or aid

    for rt in _iter_descendants(root, "SPEC-RELATION-TYPE"):
        rt_id = rt.get("IDENTIFIER")
        rt_name = rt.get("LONG-NAME") or rt_id or "relates_to"
        if rt_id:
            rel_type_names[rt_id] = rt_name

    # 3. Parse SPEC-HIERARCHY parent-child tree from SPECIFICATIONS
    parent_by_ext_id: dict[str, str] = {}
    hierarchy_order: list[str] = []

    def _walk_hierarchy(node: etree._Element, parent_ext: str | None) -> None:
        obj_ref_container = _find_first(node, "OBJECT")
        cur_ext: str | None = None
        if obj_ref_container is not None:
            ref_el = _find_first(obj_ref_container, "SPEC-OBJECT-REF")
            if ref_el is not None and ref_el.text and ref_el.text.strip():
                cur_ext = ref_el.text.strip()
                hierarchy_order.append(cur_ext)
                if parent_ext is not None and cur_ext != parent_ext:
                    parent_by_ext_id[cur_ext] = parent_ext
        children_el = _find_first(node, "CHILDREN")
        if children_el is not None:
            for child_h in _find_children(children_el, "SPEC-HIERARCHY"):
                _walk_hierarchy(child_h, cur_ext or parent_ext)

    for spec_el in _iter_descendants(root, "SPECIFICATION"):
        children_el = _find_first(spec_el, "CHILDREN")
        if children_el is not None:
            for top_h in _find_children(children_el, "SPEC-HIERARCHY"):
                _walk_hierarchy(top_h, None)

    # 4. Parse SPEC-RELATIONS
    rels_by_source: dict[str, list[tuple[str, str, str | None]]] = {}
    for rel_el in _iter_descendants(root, "SPEC-RELATION"):
        rel_id = rel_el.get("IDENTIFIER")
        src_el = _find_first(rel_el, "SOURCE")
        tgt_el = _find_first(rel_el, "TARGET")
        type_el = _find_first(rel_el, "TYPE")
        src_ref = _find_first(src_el, "SPEC-OBJECT-REF") if src_el is not None else None
        tgt_ref = _find_first(tgt_el, "SPEC-OBJECT-REF") if tgt_el is not None else None
        type_ref = _find_first(type_el, "SPEC-RELATION-TYPE-REF") if type_el is not None else None
        src_id = (src_ref.text or "").strip() if src_ref is not None else ""
        tgt_id = (tgt_ref.text or "").strip() if tgt_ref is not None else ""
        rel_type_id = (type_ref.text or "").strip() if type_ref is not None else ""
        rel_type = rel_type_names.get(rel_type_id, rel_type_id or "relates_to")
        if src_id and tgt_id:
            rels_by_source.setdefault(src_id, []).append((rel_type, tgt_id, rel_id))

    # 5. Parse SPEC-OBJECTS
    parsed_by_ext_id: dict[str, ParsedReqifObject] = {}
    discovered_order: list[str] = []

    for obj_el in _iter_descendants(root, "SPEC-OBJECT"):
        ext_id = (obj_el.get("IDENTIFIER") or "").strip()
        if not ext_id:
            continue
        long_name = (obj_el.get("LONG-NAME") or "").strip()
        desc_attr = (obj_el.get("DESC") or "").strip()

        ext_type: str | None = None
        type_el = _find_first(obj_el, "TYPE")
        if type_el is not None:
            st_ref = _find_first(type_el, "SPEC-OBJECT-TYPE-REF")
            if st_ref is not None and st_ref.text and st_ref.text.strip():
                st_id = st_ref.text.strip()
                ext_type = spec_type_names.get(st_id, st_id)

        title = long_name
        description = desc_attr
        asil = "QM"
        status = "approved"
        kind: str | None = None
        preferred_req_id: str | None = None
        version = "1.0"
        tags: list[str] = []
        enum_map: dict[str, str] = {}

        values_el = _find_first(obj_el, "VALUES")
        if values_el is not None:
            for val_el in values_el:
                vtag = _local_name(val_el.tag)
                def_el = _find_first(val_el, "DEFINITION")
                attr_name = ""
                if def_el is not None:
                    for ref_child in def_el:
                        if ref_child.text and ref_child.text.strip():
                            attr_name = attr_def_names.get(
                                ref_child.text.strip(), ref_child.text.strip()
                            )
                            break
                attr_key_low = attr_name.lower()

                if vtag == "ATTRIBUTE-VALUE-ENUMERATION":
                    vals_container = _find_first(val_el, "VALUES")
                    chosen: list[str] = []
                    if vals_container is not None:
                        for ev_ref in _find_children(vals_container, "ENUM-VALUE-REF"):
                            if ev_ref.text and ev_ref.text.strip():
                                ev_id = ev_ref.text.strip()
                                chosen.append(enum_values.get(ev_id, ev_id))
                    joined = ", ".join(chosen)
                    if attr_name and joined:
                        enum_map[attr_name] = joined
                    if "asil" in attr_key_low and chosen:
                        asil = _ASIL_ALIASES.get(chosen[0].strip().upper(), asil)
                    elif "status" in attr_key_low and chosen:
                        status = _STATUS_ALIASES.get(chosen[0].strip().lower(), status)
                elif vtag == "ATTRIBUTE-VALUE-XHTML":
                    text_val = _extract_xhtml_text(val_el, source_name, report.unsupported_fields)
                    if attr_key_low in {"reqif.name", "title", "name", "summary"}:
                        if text_val:
                            title = text_val
                    elif (
                        attr_key_low in {"reqif.text", "description", "text", "body"}
                        or (not description and text_val)
                    ):
                        description = text_val
                elif vtag in {
                    "ATTRIBUTE-VALUE-STRING",
                    "ATTRIBUTE-VALUE-INTEGER",
                    "ATTRIBUTE-VALUE-REAL",
                    "ATTRIBUTE-VALUE-BOOLEAN",
                    "ATTRIBUTE-VALUE-DATE",
                }:
                    raw_val = (val_el.get("THE-VALUE") or "").strip()
                    if attr_key_low in {"reqif.foreignid", "arction.id", "foreign_id", "id"}:
                        if raw_val:
                            preferred_req_id = raw_val
                    elif attr_key_low in {"reqif.name", "title", "name", "summary"}:
                        if raw_val:
                            title = raw_val
                    elif attr_key_low in {"reqif.text", "description", "text", "body"}:
                        description = raw_val
                    elif "asil" in attr_key_low and raw_val:
                        asil = _ASIL_ALIASES.get(raw_val.upper(), asil)
                    elif "status" in attr_key_low and raw_val:
                        status = _STATUS_ALIASES.get(raw_val.lower(), status)
                    elif attr_key_low in {"arction.kind", "kind", "requirement_kind"} and raw_val:
                        kind = raw_val
                    elif attr_key_low in {"arction.version", "version"} and raw_val:
                        version = raw_val
                    elif attr_key_low in {"arction.tags", "tags"} and raw_val:
                        tags = [t.strip() for t in raw_val.split(",") if t.strip()]
                    elif attr_name and raw_val:
                        # Record unmapped custom scalar attributes in enum/metadata or unsupported
                        if attr_name.startswith("Vendor.") or attr_name.startswith("X-"):
                            report.unsupported_fields.append(
                                ExchangeIssue(
                                    source_path=source_name,
                                    field=f"SPEC-OBJECT.{attr_name}",
                                    reason=(
                                        "Vendor-private custom attribute not mapped to Schema 1.6."
                                    ),
                                    value_preview=raw_val[:80],
                                )
                            )
                        else:
                            enum_map[attr_name] = raw_val

        if not title:
            title = preferred_req_id or ext_id

        parsed_by_ext_id[ext_id] = ParsedReqifObject(
            external_id=ext_id,
            preferred_req_id=preferred_req_id,
            title=title,
            description=description,
            asil=asil if asil in _VALID_ASIL else "QM",
            status=status if status in _VALID_STATUS else "approved",
            kind=kind,
            external_type=ext_type,
            external_enum_values=enum_map,
            parent_external_id=parent_by_ext_id.get(ext_id),
            external_relations=rels_by_source.get(ext_id, []),
            version=version,
            tags=tags,
        )
        discovered_order.append(ext_id)

    final_order = list(dict.fromkeys([*hierarchy_order, *discovered_order]))
    ordered_objs = [parsed_by_ext_id[eid] for eid in final_order if eid in parsed_by_ext_id]
    report.mapped_entities = {
        "requirements": len(ordered_objs),
        "relations": sum(len(obj.external_relations) for obj in ordered_objs),
    }
    return ordered_objs, report


def _find_local_references_to_req(sources: Sources, req_id: str) -> list[Record]:
    """Return every architecture entity referencing `req_id`."""
    docs = {name: parse(text) for name, text in sources.items()}
    rows = entities(docs)
    impacted: list[Record] = []
    for row in rows:
        owner_id = str(row.get("id", ""))
        if owner_id == req_id:
            continue
        for ref_path, target_id in _collect_references_in_entity(row):
            if target_id == req_id:
                impacted.append(
                    {
                        "entity_id": owner_id,
                        "kind": str(row.get("kind", "")),
                        "file": str(row.get("file", "")),
                        "path": ref_path,
                    }
                )
    return impacted


def plan_reqif_import(
    sources: Sources,
    xml_bytes: bytes,
    *,
    source_name: str = "requirements.reqif",
    target_file: str = "requirements/reqif_imported.yaml",
) -> ReqifImportPlan:
    """Preview an idempotent, non-destructive ReqIF 1.2 import against `sources`."""
    parsed_objs, report = parse_reqif_bytes(xml_bytes, source_name=source_name)
    docs = {name: parse(text) for name, text in sources.items()}
    all_rows = entities(docs)

    existing_reqs_by_id: dict[str, Record] = {}
    existing_reqs_by_ext: dict[str, Record] = {}
    used_ids: set[str] = set()
    for row in all_rows:
        rid = str(row.get("id", ""))
        if rid and not rid.startswith("@"):
            used_ids.add(rid)
        if row.get("kind") == "requirements":
            existing_reqs_by_id[rid] = row
            ext_id = row["data"].get("external_id")
            if isinstance(ext_id, str) and ext_id.strip():
                existing_reqs_by_ext[ext_id.strip()] = row

    # First pass: resolve external_id -> local ReqId deterministically.
    ext_to_local_id: dict[str, str] = {}
    for ext_id, row in existing_reqs_by_ext.items():
        ext_to_local_id[ext_id] = str(row["id"])

    for obj in parsed_objs:
        if obj.external_id in existing_reqs_by_ext:
            ext_to_local_id[obj.external_id] = str(existing_reqs_by_ext[obj.external_id]["id"])
        elif obj.preferred_req_id and obj.preferred_req_id in existing_reqs_by_id:
            ext_to_local_id[obj.external_id] = obj.preferred_req_id
        elif obj.external_id in existing_reqs_by_id:
            ext_to_local_id[obj.external_id] = obj.external_id
        else:
            candidate = obj.preferred_req_id or obj.external_id
            ext_to_local_id[obj.external_id] = _normalize_req_id(candidate, used_ids)

    plan = ReqifImportPlan(source_name=source_name, exchange=report)
    new_docs = copy.deepcopy(docs)
    incoming_ext_ids = {obj.external_id for obj in parsed_objs}
    incoming_local_ids = {ext_to_local_id[obj.external_id] for obj in parsed_objs}

    for obj in parsed_objs:
        local_id = ext_to_local_id[obj.external_id]
        parent_ref = (
            ext_to_local_id.get(obj.parent_external_id)
            if obj.parent_external_id is not None
            else None
        )
        ext_rels: list[Record] = []
        for rel_type, target_ext, rel_ext_id in obj.external_relations:
            link_obj: Record = {
                "relation_type": rel_type,
                "target_external_id": target_ext,
            }
            if target_ext in ext_to_local_id:
                link_obj["target_req_ref"] = ext_to_local_id[target_ext]
            if rel_ext_id:
                link_obj["external_relation_id"] = rel_ext_id
            ext_rels.append(link_obj)

        existing_row = existing_reqs_by_ext.get(obj.external_id) or existing_reqs_by_id.get(
            local_id
        )
        if existing_row is not None:
            file_name = str(existing_row["file"])
            idx = int(existing_row["index"])
            before_data = copy.deepcopy(dict(existing_row["data"]))
            updated_data = copy.deepcopy(before_data)
            updated_data["title"] = obj.title
            updated_data["description"] = obj.description
            updated_data["asil"] = obj.asil
            updated_data["status"] = obj.status
            updated_data["source"] = f"reqif:{source_name}"
            if obj.kind is not None:
                updated_data["kind"] = obj.kind
            if parent_ref is not None:
                updated_data["parent_ref"] = parent_ref
            elif (
                "parent_ref" in updated_data
                and obj.parent_external_id is None
                and updated_data.get("external_id") == obj.external_id
            ):
                # Clear parent_ref only if it previously came from ReqIF hierarchy
                updated_data.pop("parent_ref", None)
            if obj.version and obj.version != "1.0":
                updated_data["version"] = obj.version
            if obj.tags:
                updated_data["tags"] = list(obj.tags)
            updated_data["external_id"] = obj.external_id
            updated_data["external_source"] = source_name
            if obj.external_type:
                updated_data["external_type"] = obj.external_type
            if obj.external_enum_values:
                updated_data["external_enum_values"] = dict(
                    sorted(obj.external_enum_values.items())
                )
            else:
                updated_data.pop("external_enum_values", None)
            if ext_rels:
                updated_data["external_relations"] = ext_rels
            else:
                updated_data.pop("external_relations", None)
            if updated_data.get("external_deleted"):
                updated_data["external_deleted"] = False

            governed_diffs = changed_governed_fields(before_data, updated_data)
            new_hash = requirement_content_hash(updated_data)
            if governed_diffs:
                updated_data["suspect_review"] = True
                updated_data["suspect_reason"] = merge_suspect_reason(
                    before_data.get("suspect_reason"),
                    f"ReqIF update ({', '.join(governed_diffs)}) from {source_name}",
                )
                updated_data["content_hash"] = new_hash
            elif before_data.get("content_hash") is None:
                updated_data["content_hash"] = new_hash

            # Validate against RequirementStub
            RequirementStub.model_validate(updated_data)

            if documents_equal(before_data, updated_data):
                plan.unchanged.append(local_id)
                continue

            changed_fields = sorted(
                k
                for k in (set(before_data) | set(updated_data))
                if not documents_equal(before_data.get(k), updated_data.get(k))
            )
            new_docs[file_name]["requirements"][idx] = merge(
                new_docs[file_name]["requirements"][idx], updated_data
            )
            plan.updated.append(
                {
                    "id": local_id,
                    "external_id": obj.external_id,
                    "title": obj.title,
                    "file": file_name,
                    "changed_fields": changed_fields,
                    "suspect_review": bool(updated_data.get("suspect_review", False)),
                    "impacted_references": _find_local_references_to_req(sources, local_id),
                }
            )
        else:
            new_record: Record = {
                "id": local_id,
                "title": obj.title,
                "description": obj.description,
                "asil": obj.asil,
                "source": f"reqif:{source_name}",
                "status": obj.status,
                "external_id": obj.external_id,
                "external_source": source_name,
                "external_deleted": False,
            }
            if obj.kind is not None:
                new_record["kind"] = obj.kind
            if parent_ref is not None:
                new_record["parent_ref"] = parent_ref
            if obj.version and obj.version != "1.0":
                new_record["version"] = obj.version
            if obj.tags:
                new_record["tags"] = list(obj.tags)
            if obj.external_type:
                new_record["external_type"] = obj.external_type
            if obj.external_enum_values:
                new_record["external_enum_values"] = dict(sorted(obj.external_enum_values.items()))
            if ext_rels:
                new_record["external_relations"] = ext_rels
            new_record["content_hash"] = requirement_content_hash(new_record)

            RequirementStub.model_validate(new_record)
            dest_file = target_file
            # Reuse existing requirements file if one already tracks this external_source
            for row in existing_reqs_by_id.values():
                if row["data"].get("external_source") == source_name:
                    dest_file = str(row["file"])
                    break
            if dest_file not in new_docs:
                new_docs[dest_file] = parse("requirements: []\n")
            if not isinstance(new_docs[dest_file].get("requirements"), list):
                new_docs[dest_file]["requirements"] = []
            new_docs[dest_file]["requirements"].append(canonicalize_record(new_record))
            plan.added.append(
                {
                    "id": local_id,
                    "external_id": obj.external_id,
                    "title": obj.title,
                    "file": dest_file,
                    "parent_ref": parent_ref,
                }
            )

    # Detect externally deleted requirements (COL03-AC3): NEVER silently delete!
    for rid, row in sorted(existing_reqs_by_id.items()):
        data = row["data"]
        ext_id = data.get("external_id")
        ext_src = data.get("external_source")
        if not isinstance(ext_id, str) or not ext_id:
            continue
        # Match requirements managed by this source (or when external_source is empty/same)
        if ext_src and ext_src != source_name:
            continue
        if ext_id in incoming_ext_ids or rid in incoming_local_ids:
            continue
        impacted = _find_local_references_to_req(sources, rid)
        file_name = str(row["file"])
        idx = int(row["index"])
        before_data = copy.deepcopy(dict(data))
        updated_data = copy.deepcopy(before_data)
        updated_data["external_deleted"] = True
        updated_data["suspect_review"] = True
        updated_data["suspect_reason"] = merge_suspect_reason(
            before_data.get("suspect_reason"),
            f"Removed from external ReqIF source '{source_name}'; retained for engineer review",
        )
        new_docs[file_name]["requirements"][idx] = merge(
            new_docs[file_name]["requirements"][idx], updated_data
        )
        plan.externally_deleted.append(
            {
                "id": rid,
                "external_id": ext_id,
                "title": str(data.get("title", rid)),
                "file": file_name,
                "retained": True,
                "impacted_references": impacted,
            }
        )
        report.warnings.append(
            f"Requirement '{rid}' (external_id='{ext_id}') disappeared from '{source_name}' "
            f"and is referenced by {len(impacted)} local entity(ies); marked external_deleted=true "
            "instead of deleting."
        )

    proposed_sources = dict(sources)
    for fname, doc in new_docs.items():
        orig = sources.get(fname, "")
        proposed_sources[fname] = render_if_changed(doc, orig)
    plan.proposed_sources = proposed_sources
    return plan


def import_reqif_into_project(
    reqif_path: Path,
    project_root: Path,
    *,
    apply: bool = False,
    source_name: str | None = None,
) -> ReqifImportPlan:
    """Preview or atomically apply a ReqIF 1.2 file into an existing Arction project."""
    root = project_root.resolve()
    original = read_sources(root)
    src_label = source_name or reqif_path.name
    plan = plan_reqif_import(original, reqif_path.read_bytes(), source_name=src_label)
    if apply and plan.proposed_sources != original:
        store = Store(root)

        def _verify(saved: Sources) -> None:
            loaded = load_project(root, sources=saved)
            schema_errs = [e for e in loaded.errors if e.code in {"LOAD-YAML", "LOAD-SCHEMA"}]
            if schema_errs:
                raise ValueError(f"ReqIF import produced invalid YAML: {schema_errs[0].format()}")

        store.commit(original, plan.proposed_sources, _verify)
        plan.exchange.written_files = [
            k
            for k in sorted(plan.proposed_sources.keys() | original.keys())
            if plan.proposed_sources.get(k) != original.get(k)
        ]
    return plan


@dataclass
class ReqifExportResult:
    """Output XML and loss-awareness report for ReqIF 1.2 export."""

    xml_text: str
    output_path: Path | None
    exchange: ExchangeReport


def export_reqif_xml(
    requirements: list[RequirementStub],
    *,
    project_name: str = "Arction",
    out_path: Path | None = None,
) -> ReqifExportResult:
    """Serialize RequirementStubs (with hierarchy, enums, and relations) to OMG ReqIF 1.2 XML."""
    nsmap: Any = {None: REQIF_NS, "xhtml": XHTML_NS}
    reqif = etree.Element(f"{{{REQIF_NS}}}REQ-IF", nsmap=nsmap)

    now_iso = datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
    header = etree.SubElement(reqif, f"{{{REQIF_NS}}}THE-HEADER")
    rh = etree.SubElement(header, f"{{{REQIF_NS}}}REQ-IF-HEADER", IDENTIFIER="arction-reqif-header")
    etree.SubElement(rh, f"{{{REQIF_NS}}}CREATION-TIME").text = now_iso
    etree.SubElement(rh, f"{{{REQIF_NS}}}REQ-IF-TOOL-ID").text = "Arction"
    etree.SubElement(rh, f"{{{REQIF_NS}}}REQ-IF-VERSION").text = "1.2"
    etree.SubElement(rh, f"{{{REQIF_NS}}}SOURCE-TOOL-ID").text = "Arction"
    etree.SubElement(rh, f"{{{REQIF_NS}}}TITLE").text = f"{project_name} Requirements"

    core = etree.SubElement(reqif, f"{{{REQIF_NS}}}CORE-CONTENT")
    content = etree.SubElement(core, f"{{{REQIF_NS}}}REQ-IF-CONTENT")

    # Collect all dynamic enum attribute names & values across requirements
    enum_attr_values: dict[str, set[str]] = {
        "ASIL": {level.value for level in ASIL},
        "Status": {"draft", "approved", "deprecated"},
    }
    for req in requirements:
        for k, v in sorted(req.external_enum_values.items()):
            if k not in {"ASIL", "Status"}:
                enum_attr_values.setdefault(k, set()).add(v)

    datatypes = etree.SubElement(content, f"{{{REQIF_NS}}}DATATYPES")
    etree.SubElement(
        datatypes,
        f"{{{REQIF_NS}}}DATATYPE-DEFINITION-STRING",
        {"IDENTIFIER": "dt-string", "LONG-NAME": "String", "MAX-LENGTH": "4096"},
    )
    etree.SubElement(
        datatypes,
        f"{{{REQIF_NS}}}DATATYPE-DEFINITION-XHTML",
        {"IDENTIFIER": "dt-xhtml", "LONG-NAME": "XHTML"},
    )

    enum_val_ids: dict[tuple[str, str], str] = {}
    enum_dt_ids: dict[str, str] = {}
    for idx, (attr_name, values) in enumerate(sorted(enum_attr_values.items()), start=1):
        dt_id = f"dt-enum-{idx}"
        enum_dt_ids[attr_name] = dt_id
        dt_el = etree.SubElement(
            datatypes,
            f"{{{REQIF_NS}}}DATATYPE-DEFINITION-ENUMERATION",
            {"IDENTIFIER": dt_id, "LONG-NAME": attr_name},
        )
        spec_vals = etree.SubElement(dt_el, f"{{{REQIF_NS}}}SPECIFIED-VALUES")
        for v_idx, val in enumerate(sorted(values), start=1):
            ev_id = f"{dt_id}-val-{v_idx}"
            enum_val_ids[(attr_name, val)] = ev_id
            ev_el = etree.SubElement(
                spec_vals,
                f"{{{REQIF_NS}}}ENUM-VALUE",
                {"IDENTIFIER": ev_id, "LONG-NAME": val},
            )
            props = etree.SubElement(ev_el, f"{{{REQIF_NS}}}PROPERTIES")
            etree.SubElement(
                props,
                f"{{{REQIF_NS}}}EMBEDDED-VALUE",
                {"KEY": str(v_idx), "OTHER-CONTENT": val},
            )

    # Spec types
    spec_types = etree.SubElement(content, f"{{{REQIF_NS}}}SPEC-TYPES")
    obj_types: dict[str, str] = {}
    type_names = sorted(
        {req.external_type or "Requirement" for req in requirements} or {"Requirement"}
    )
    attr_ids_by_type: dict[str, dict[str, str]] = {}

    for t_idx, t_name in enumerate(type_names, start=1):
        st_id = f"sot-{t_idx}"
        obj_types[t_name] = st_id
        st_el = etree.SubElement(
            spec_types,
            f"{{{REQIF_NS}}}SPEC-OBJECT-TYPE",
            {"IDENTIFIER": st_id, "LONG-NAME": t_name},
        )
        attrs_el = etree.SubElement(st_el, f"{{{REQIF_NS}}}SPEC-ATTRIBUTES")
        attr_map: dict[str, str] = {}

        for key, label, dt_ref, tag in (
            ("foreign_id", "ReqIF.ForeignID", "dt-string", "ATTRIBUTE-DEFINITION-STRING"),
            ("title", "ReqIF.Name", "dt-string", "ATTRIBUTE-DEFINITION-STRING"),
            ("description", "ReqIF.Text", "dt-xhtml", "ATTRIBUTE-DEFINITION-XHTML"),
            ("kind", "Arction.Kind", "dt-string", "ATTRIBUTE-DEFINITION-STRING"),
            ("version", "Arction.Version", "dt-string", "ATTRIBUTE-DEFINITION-STRING"),
            ("tags", "Arction.Tags", "dt-string", "ATTRIBUTE-DEFINITION-STRING"),
        ):
            ad_id = f"{st_id}-ad-{key}"
            attr_map[key] = ad_id
            ad_el = etree.SubElement(
                attrs_el,
                f"{{{REQIF_NS}}}{tag}",
                {"IDENTIFIER": ad_id, "LONG-NAME": label},
            )
            t_ref = etree.SubElement(ad_el, f"{{{REQIF_NS}}}TYPE")
            ref_tag = (
                "DATATYPE-DEFINITION-XHTML-REF"
                if dt_ref == "dt-xhtml"
                else "DATATYPE-DEFINITION-STRING-REF"
            )
            etree.SubElement(t_ref, f"{{{REQIF_NS}}}{ref_tag}").text = dt_ref

        for e_idx, attr_name in enumerate(sorted(enum_attr_values), start=1):
            ad_id = f"{st_id}-ad-enum-{e_idx}"
            attr_map[f"enum:{attr_name}"] = ad_id
            ad_el = etree.SubElement(
                attrs_el,
                f"{{{REQIF_NS}}}ATTRIBUTE-DEFINITION-ENUMERATION",
                {"IDENTIFIER": ad_id, "LONG-NAME": attr_name, "MULTI-VALUED": "false"},
            )
            t_ref = etree.SubElement(ad_el, f"{{{REQIF_NS}}}TYPE")
            etree.SubElement(
                t_ref, f"{{{REQIF_NS}}}DATATYPE-DEFINITION-ENUMERATION-REF"
            ).text = enum_dt_ids[attr_name]
        attr_ids_by_type[t_name] = attr_map

    # Relation types
    rel_type_ids: dict[str, str] = {}
    all_rel_types = sorted(
        {rel.relation_type for req in requirements for rel in req.external_relations}
    )
    for r_idx, r_name in enumerate(all_rel_types, start=1):
        rt_id = f"srt-{r_idx}"
        rel_type_ids[r_name] = rt_id
        etree.SubElement(
            spec_types,
            f"{{{REQIF_NS}}}SPEC-RELATION-TYPE",
            {"IDENTIFIER": rt_id, "LONG-NAME": r_name},
        )

    etree.SubElement(
        spec_types,
        f"{{{REQIF_NS}}}SPECIFICATION-TYPE",
        {"IDENTIFIER": "spec-type-main", "LONG-NAME": "Arction Specification"},
    )

    # Map local ReqId -> ReqIF IDENTIFIER
    local_to_ext: dict[str, str] = {
        req.id: (req.external_id or req.id) for req in requirements
    }

    # Spec objects
    spec_objs_el = etree.SubElement(content, f"{{{REQIF_NS}}}SPEC-OBJECTS")
    for req in requirements:
        ext_id = local_to_ext[req.id]
        t_name = req.external_type or "Requirement"
        st_id = obj_types[t_name]
        amap = attr_ids_by_type[t_name]

        so_el = etree.SubElement(
            spec_objs_el,
            f"{{{REQIF_NS}}}SPEC-OBJECT",
            {"IDENTIFIER": ext_id, "LONG-NAME": req.title},
        )
        t_el = etree.SubElement(so_el, f"{{{REQIF_NS}}}TYPE")
        etree.SubElement(t_el, f"{{{REQIF_NS}}}SPEC-OBJECT-TYPE-REF").text = st_id
        vals_el = etree.SubElement(so_el, f"{{{REQIF_NS}}}VALUES")

        def _add_str_val(
            attr_key: str,
            text_val: str,
            *,
            _vals_el: etree._Element = vals_el,
            _amap: dict[str, str] = amap,
        ) -> None:
            av = etree.SubElement(
                _vals_el,
                f"{{{REQIF_NS}}}ATTRIBUTE-VALUE-STRING",
                {"THE-VALUE": text_val},
            )
            d_el = etree.SubElement(av, f"{{{REQIF_NS}}}DEFINITION")
            etree.SubElement(
                d_el, f"{{{REQIF_NS}}}ATTRIBUTE-DEFINITION-STRING-REF"
            ).text = _amap[attr_key]

        _add_str_val("foreign_id", req.id)
        _add_str_val("title", req.title)
        if req.kind:
            _add_str_val("kind", req.kind)
        if req.version and req.version != "1.0":
            _add_str_val("version", req.version)
        if req.tags:
            _add_str_val("tags", ", ".join(req.tags))

        # XHTML description
        xhtml_av = etree.SubElement(vals_el, f"{{{REQIF_NS}}}ATTRIBUTE-VALUE-XHTML")
        xd_el = etree.SubElement(xhtml_av, f"{{{REQIF_NS}}}DEFINITION")
        etree.SubElement(
            xd_el, f"{{{REQIF_NS}}}ATTRIBUTE-DEFINITION-XHTML-REF"
        ).text = amap["description"]
        tv_el = etree.SubElement(xhtml_av, f"{{{REQIF_NS}}}THE-VALUE")
        div_el = etree.SubElement(tv_el, f"{{{XHTML_NS}}}div")
        div_el.text = req.description

        # Enum values: ASIL, Status, plus external_enum_values
        merged_enums = dict(req.external_enum_values)
        merged_enums["ASIL"] = req.asil.value
        merged_enums["Status"] = req.status
        for attr_name, val in sorted(merged_enums.items()):
            ev_id_opt = enum_val_ids.get((attr_name, val))
            if not ev_id_opt:
                continue
            ev_av = etree.SubElement(vals_el, f"{{{REQIF_NS}}}ATTRIBUTE-VALUE-ENUMERATION")
            ed_el = etree.SubElement(ev_av, f"{{{REQIF_NS}}}DEFINITION")
            etree.SubElement(
                ed_el, f"{{{REQIF_NS}}}ATTRIBUTE-DEFINITION-ENUMERATION-REF"
            ).text = amap[f"enum:{attr_name}"]
            ev_vals = etree.SubElement(ev_av, f"{{{REQIF_NS}}}VALUES")
            etree.SubElement(ev_vals, f"{{{REQIF_NS}}}ENUM-VALUE-REF").text = ev_id_opt

    # Spec relations
    spec_rels_el = etree.SubElement(content, f"{{{REQIF_NS}}}SPEC-RELATIONS")
    rel_counter = 0
    for req in requirements:
        src_ext = local_to_ext[req.id]
        for rel in req.external_relations:
            rel_counter += 1
            rel_id = rel.external_relation_id or f"srel-{rel_counter}"
            tgt_ext = (
                local_to_ext[rel.target_req_ref]
                if rel.target_req_ref and rel.target_req_ref in local_to_ext
                else rel.target_external_id
            )
            sr_el = etree.SubElement(
                spec_rels_el,
                f"{{{REQIF_NS}}}SPEC-RELATION",
                {"IDENTIFIER": rel_id},
            )
            rt_el = etree.SubElement(sr_el, f"{{{REQIF_NS}}}TYPE")
            etree.SubElement(
                rt_el, f"{{{REQIF_NS}}}SPEC-RELATION-TYPE-REF"
            ).text = rel_type_ids[rel.relation_type]
            s_el = etree.SubElement(sr_el, f"{{{REQIF_NS}}}SOURCE")
            etree.SubElement(s_el, f"{{{REQIF_NS}}}SPEC-OBJECT-REF").text = src_ext
            t_el = etree.SubElement(sr_el, f"{{{REQIF_NS}}}TARGET")
            etree.SubElement(t_el, f"{{{REQIF_NS}}}SPEC-OBJECT-REF").text = tgt_ext

    # Specifications / SPEC-HIERARCHY preserving parent_ref tree
    specs_el = etree.SubElement(content, f"{{{REQIF_NS}}}SPECIFICATIONS")
    spec_el = etree.SubElement(
        specs_el,
        f"{{{REQIF_NS}}}SPECIFICATION",
        {"IDENTIFIER": "spec-main", "LONG-NAME": f"{project_name} Specification"},
    )
    st_ref_el = etree.SubElement(spec_el, f"{{{REQIF_NS}}}TYPE")
    etree.SubElement(st_ref_el, f"{{{REQIF_NS}}}SPECIFICATION-TYPE-REF").text = "spec-type-main"
    root_children_el = etree.SubElement(spec_el, f"{{{REQIF_NS}}}CHILDREN")

    req_by_id = {req.id: req for req in requirements}
    children_by_parent: dict[str | None, list[RequirementStub]] = {}
    for req in requirements:
        parent_key = req.parent_ref if req.parent_ref in req_by_id else None
        children_by_parent.setdefault(parent_key, []).append(req)

    visited: set[str] = set()
    hier_counter = [0]

    def _emit_tree(parent_el: etree._Element, parent_id: str | None) -> None:
        for req in children_by_parent.get(parent_id, []):
            if req.id in visited:
                continue
            visited.add(req.id)
            hier_counter[0] += 1
            sh_el = etree.SubElement(
                parent_el,
                f"{{{REQIF_NS}}}SPEC-HIERARCHY",
                IDENTIFIER=f"sh-{hier_counter[0]}",
            )
            obj_el = etree.SubElement(sh_el, f"{{{REQIF_NS}}}OBJECT")
            etree.SubElement(obj_el, f"{{{REQIF_NS}}}SPEC-OBJECT-REF").text = local_to_ext[req.id]
            kids = children_by_parent.get(req.id, [])
            if kids:
                kids_el = etree.SubElement(sh_el, f"{{{REQIF_NS}}}CHILDREN")
                _emit_tree(kids_el, req.id)

    _emit_tree(root_children_el, None)
    # Emit any cycle-disconnected requirements at root so nothing is dropped
    for req in requirements:
        if req.id not in visited:
            visited.add(req.id)
            hier_counter[0] += 1
            sh_el = etree.SubElement(
                root_children_el,
                f"{{{REQIF_NS}}}SPEC-HIERARCHY",
                IDENTIFIER=f"sh-{hier_counter[0]}",
            )
            obj_el = etree.SubElement(sh_el, f"{{{REQIF_NS}}}OBJECT")
            etree.SubElement(obj_el, f"{{{REQIF_NS}}}SPEC-OBJECT-REF").text = local_to_ext[req.id]

    xml_bytes = etree.tostring(reqif, xml_declaration=True, encoding="UTF-8", pretty_print=True)
    xml_text = xml_bytes.decode("utf-8")

    report = ExchangeReport(
        format="reqif",
        version="1.2",
        direction="export",
        mapped_entities={
            "requirements": len(requirements),
            "relations": rel_counter,
        },
    )
    written_path: Path | None = None
    if out_path is not None:
        slug_name = f"{project_name.lower().replace(' ', '_')}.reqif"
        target = out_path / slug_name if out_path.is_dir() else out_path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(xml_text, encoding="utf-8")
        written_path = target
        report.written_files = [target.name]

    return ReqifExportResult(xml_text=xml_text, output_path=written_path, exchange=report)


def export_reqif_from_project(project: LoadedProject, out_path: Path) -> ReqifExportResult:
    """Export all requirements in a LoadedProject to ReqIF 1.2 XML."""
    return export_reqif_xml(
        list(project.requirements),
        project_name=project.config.project_name,
        out_path=out_path,
    )
