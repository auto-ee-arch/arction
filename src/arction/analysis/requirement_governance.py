"""Requirement governance: content hashing, suspect tracking, drift and orphans (ADR 0042, ARC01).

Content hash normalization
--------------------------
``requirement_content_hash`` hashes only the governed content fields ``title``,
``description``, ``acceptance_criteria`` and ``asil``:

* Text values are Unicode NFC-normalized, stripped, and every internal run of whitespace
  (including newlines and tabs) is collapsed to a single space. Case is preserved.
* ``acceptance_criteria`` keeps its order; each entry is normalized like text and empty
  entries are dropped.
* ``asil`` uses its canonical string value (``QM``, ``ASIL_A`` ... ``ASIL_D``); a missing value
  means ``QM`` (the schema default).
* The normalized mapping is serialized as compact canonical JSON (sorted keys, UTF-8,
  ``ensure_ascii=False``) and hashed with SHA-256. The stored form is ``sha256:<hex>``.

Formatting-only edits (extra blanks, re-wrapped description lines) therefore never mark
downstream requirements suspect, while any wording, criterion or ASIL change does.
"""

from __future__ import annotations

import hashlib
import json
import re
import unicodedata
from collections.abc import Iterable, Mapping
from typing import TYPE_CHECKING, Any

from pydantic import BaseModel, Field

from arction.schema.common import ASIL
from arction.schema.project import schema_at_least

if TYPE_CHECKING:
    from arction.analysis.traceability import RequirementTraceRelations
    from arction.core.graph import ArchitectureGraph
    from arction.schema.requirements import RequirementStub

GOVERNED_FIELDS: tuple[str, ...] = ("title", "description", "acceptance_criteria", "asil")
HASH_PREFIX = "sha256:"
_WS_RE = re.compile(r"\s+")


def normalize_text(value: object) -> str:
    """NFC-normalize, strip and collapse whitespace runs to single spaces."""
    if value is None:
        return ""
    text = unicodedata.normalize("NFC", str(value))
    return _WS_RE.sub(" ", text).strip()


def _asil_value(value: object) -> str:
    if isinstance(value, ASIL):
        return value.value
    if value is None or value == "":
        return ASIL.QM.value
    return str(value).strip()


def normalized_content(source: Mapping[str, Any] | RequirementStub) -> dict[str, Any]:
    """Return the normalized governed content of a requirement (dict data or model)."""
    data: Mapping[str, Any] = (
        source if isinstance(source, Mapping) else source.model_dump(mode="json")
    )
    raw_criteria = data.get("acceptance_criteria") or []
    criteria = raw_criteria if isinstance(raw_criteria, list) else [raw_criteria]
    return {
        "title": normalize_text(data.get("title")),
        "description": normalize_text(data.get("description")),
        "acceptance_criteria": [c for c in (normalize_text(x) for x in criteria) if c],
        "asil": _asil_value(data.get("asil")),
    }


def requirement_content_hash(source: Mapping[str, Any] | RequirementStub) -> str:
    """Deterministic ``sha256:<hex>`` hash of the normalized governed content."""
    canonical = json.dumps(
        normalized_content(source), ensure_ascii=False, sort_keys=True, separators=(",", ":")
    )
    return HASH_PREFIX + hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def changed_governed_fields(
    before: Mapping[str, Any] | RequirementStub, after: Mapping[str, Any] | RequirementStub
) -> list[str]:
    """Governed fields whose normalized value differs, in ``GOVERNED_FIELDS`` order."""
    old, new = normalized_content(before), normalized_content(after)
    return [name for name in GOVERNED_FIELDS if old[name] != new[name]]


def descendants(parent_of: Mapping[str, str | None], root: str) -> list[str]:
    """Breadth-first, cycle-safe descendants of ``root`` (sorted within each level)."""
    children: dict[str, list[str]] = {}
    for rid, parent in parent_of.items():
        if parent is not None and parent != rid:
            children.setdefault(parent, []).append(rid)
    order: list[str] = []
    seen = {root}
    frontier = sorted(children.get(root, []))
    while frontier:
        nxt: list[str] = []
        for rid in frontier:
            if rid in seen:
                continue
            seen.add(rid)
            order.append(rid)
            nxt.extend(children.get(rid, []))
        frontier = sorted(set(nxt) - seen)
    return order


def merge_suspect_reason(existing: str | None, addition: str) -> str:
    """Append a reason without duplicating it; stable ``; `` separated order."""
    parts = [p for p in (existing or "").split("; ") if p]
    if addition not in parts:
        parts.append(addition)
    return "; ".join(parts)


class SuspectItem(BaseModel):
    """Requirement flagged for review after an upstream change."""

    id: str
    title: str
    parent_ref: str | None = None
    reason: str | None = None


class SuspectCandidate(BaseModel):
    """Requirement edited outside a governed update: stored hash differs from content."""

    id: str
    title: str
    stored_hash: str
    current_hash: str
    downstream: list[str] = Field(default_factory=list)
    message: str


class OrphanItem(BaseModel):
    """Requirement with no direct links, no children and no inbound entity link."""

    id: str
    title: str
    parent_ref: str | None = None
    asil: str


class RequirementGovernanceRow(BaseModel):
    """Version and acceptance metadata of one requirement."""

    id: str
    version: str
    acceptance_criteria: int
    content_hash: str | None = None
    hash_state: str  # "current" | "drifted" | "unbaselined"
    suspect_review: bool
    orphan: bool


class RequirementGovernanceReport(BaseModel):
    """Read-only governance analysis; never writes requirement data."""

    schema_supported: bool
    total: int
    suspects: list[SuspectItem] = Field(default_factory=list)
    suspect_candidates: list[SuspectCandidate] = Field(default_factory=list)
    orphans: list[OrphanItem] = Field(default_factory=list)
    requirements: list[RequirementGovernanceRow] = Field(default_factory=list)


def _inbound_entity_links(graph: ArchitectureGraph) -> set[str]:
    """Requirements targeted by any edge whose source is not itself a requirement."""
    nodes = graph.nx_graph.nodes
    linked: set[str] = set()
    for src, dst in graph.nx_graph.edges():
        if dst in graph.requirements and nodes.get(src, {}).get("kind") != "requirement":
            linked.add(dst)
    return linked


def find_orphans(
    graph: ArchitectureGraph,
    relations: Mapping[str, RequirementTraceRelations] | None = None,
) -> list[OrphanItem]:
    """Requirements with no direct links, no child requirements and no inbound entity link."""
    from arction.analysis.traceability import build_requirement_trace_index

    index = relations if relations is not None else build_requirement_trace_index(graph)
    inbound = _inbound_entity_links(graph)
    has_children = {r.parent_ref for r in graph.requirements.values() if r.parent_ref}
    return [
        OrphanItem(id=req.id, title=req.title, parent_ref=req.parent_ref, asil=req.asil.value)
        for req in graph.sorted_values(graph.requirements)
        if req.id not in has_children
        and req.id not in inbound
        and not (req.id in index and index[req.id].direct)
    ]


def analyze_requirement_governance(
    graph: ArchitectureGraph,
    relations: Mapping[str, RequirementTraceRelations] | None = None,
) -> RequirementGovernanceReport:
    """Suspects, drift-based suspect candidates, orphans and version metadata."""
    parent_of = {rid: req.parent_ref for rid, req in graph.requirements.items()}
    orphans = find_orphans(graph, relations)
    orphan_ids = {o.id for o in orphans}
    suspects: list[SuspectItem] = []
    candidates: list[SuspectCandidate] = []
    rows: list[RequirementGovernanceRow] = []
    for req in graph.sorted_values(graph.requirements):
        current = requirement_content_hash(req)
        if req.content_hash is None:
            state = "unbaselined"
        elif req.content_hash == current:
            state = "current"
        else:
            state = "drifted"
            downstream = descendants(parent_of, req.id)
            candidates.append(SuspectCandidate(
                id=req.id,
                title=req.title,
                stored_hash=req.content_hash,
                current_hash=current,
                downstream=downstream,
                message=(
                    f"{req.id} changed outside a governed edit (content hash mismatch); "
                    f"review {len(downstream)} downstream requirement(s)"
                ),
            ))
        if req.suspect_review:
            suspects.append(SuspectItem(
                id=req.id, title=req.title, parent_ref=req.parent_ref, reason=req.suspect_reason
            ))
        rows.append(RequirementGovernanceRow(
            id=req.id,
            version=req.version,
            acceptance_criteria=len(req.acceptance_criteria),
            content_hash=req.content_hash,
            hash_state=state,
            suspect_review=req.suspect_review,
            orphan=req.id in orphan_ids,
        ))
    return RequirementGovernanceReport(
        schema_supported=schema_at_least(graph.config.schema_version, "1.4"),
        total=len(rows),
        suspects=suspects,
        suspect_candidates=candidates,
        orphans=orphans,
        requirements=rows,
    )


def ancestors_cycle(parent_of: Mapping[str, str | None], start: str) -> list[str] | None:
    """Return the cycle reached when following parents from ``start``, if any."""
    path: list[str] = []
    seen: dict[str, int] = {}
    cur: str | None = start
    while cur is not None and cur in parent_of:
        if cur in seen:
            return [*path[seen[cur]:], cur]
        seen[cur] = len(path)
        path.append(cur)
        cur = parent_of.get(cur)
    return None


def unique_strings(values: Iterable[object]) -> list[str]:
    """Order-preserving de-duplication of string values."""
    out: list[str] = []
    for value in values:
        if isinstance(value, str) and value not in out:
            out.append(value)
    return out
