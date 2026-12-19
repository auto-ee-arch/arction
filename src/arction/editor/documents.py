"""Round-trip editing of individual source documents."""

from __future__ import annotations

import io
import json
import re
from collections import Counter
from typing import Any

from ruamel.yaml import YAML
from ruamel.yaml.comments import CommentedMap, CommentedSeq
from ruamel.yaml.scalarint import HexCapsInt, HexInt

from arction.core.loader import LAYER_SPECS, schema_document
from arction.schema.project import ArctionConfig

LAYERS = {key: spec.directory for spec in LAYER_SPECS for key in spec.allowed_keys}
SCHEMAS = {spec.directory: spec.model.model_json_schema() for spec in LAYER_SPECS}
SCHEMAS["project"] = ArctionConfig.model_json_schema()
NATIVE_SCHEMAS = {s.directory: schema_document(s.model, native=True) for s in LAYER_SPECS}
NATIVE_SCHEMAS["project"] = schema_document(ArctionConfig, native=True)
NATIVE_LAYERS = {k: layer for k, layer in LAYERS.items()
                 if k not in {"harnesses", "pinout_mappings"}}
Record = dict[str, Any]


def parse(text: str) -> Record:
    yaml = YAML(typ="rt")
    yaml.preserve_quotes = True
    value = yaml.load(text.replace("\r\n", "\n"))
    if value is None:
        return CommentedMap()
    if not isinstance(value, dict):
        raise ValueError("Expected a YAML mapping.")
    return value


def render(doc: Record, source: str) -> str:
    yaml = YAML(typ="rt")
    yaml.width = 4096
    sample = re.search(r"^([ ]*)-[ ]+(?:id|failure_mode_id):", source, re.M)
    offset = len(sample.group(1)) if sample else 2
    yaml.indent(mapping=2, sequence=offset + 2, offset=offset)
    buf = io.StringIO()
    yaml.dump(doc, buf)
    result = buf.getvalue()
    if "\r\n" in source:
        result = result.replace("\n", "\r\n")
    if source.startswith("\ufeff"):
        result = "\ufeff" + result
    if source and not source.endswith("\n"):
        result = result.rstrip("\r\n")
    return result


_CANONICAL_HEAD_KEYS: tuple[str, ...] = (
    "id",
    "failure_mode_id",
    "name",
    "title",
    "kind",
    "description",
    "asil",
    "status",
)


def canonicalize_record(value: Any) -> Any:
    """Order newly authored or merged mapping keys deterministically (ADR 0050)."""
    if isinstance(value, dict):
        ordered = CommentedMap()
        head = [k for k in _CANONICAL_HEAD_KEYS if k in value]
        rest = sorted(
            (k for k in value if k not in _CANONICAL_HEAD_KEYS),
            key=lambda item: str(item),
        )
        for key in (*head, *rest):
            ordered[key] = canonicalize_record(value[key])
        return ordered
    if isinstance(value, list):
        seq = CommentedSeq()
        for item in value:
            seq.append(canonicalize_record(item))
        return seq
    return value


def _normalized_value(value: Any) -> Any:
    return json.loads(json.dumps(value, ensure_ascii=False, sort_keys=True, default=str))


def documents_equal(left: Any, right: Any) -> bool:
    """Return True if two parsed YAML structures are semantically identical."""
    return bool(_normalized_value(left) == _normalized_value(right))


def render_if_changed(doc: Record, source: str) -> str:
    """Return original `source` byte-for-byte when `doc` is semantically unchanged (COL01-AC5)."""
    if source:
        try:
            existing = parse(source)
        except Exception:
            existing = None
        if existing is not None and documents_equal(existing, doc):
            return source
    return render(doc, source)


def merge(old: Any, value: Any) -> Any:
    """Retain original nodes (including scalar styles) wherever possible."""
    if isinstance(value, dict):
        if not isinstance(old, dict):
            return canonicalize_record(value)
        obj = old
        for key in list(obj):
            if str(key) not in value:
                del obj[key]
        existing_keys = {str(k) for k in obj}
        new_fields = sorted(
            (str(f) for f in value if str(f) not in existing_keys),
            key=lambda k: (
                0 if k in _CANONICAL_HEAD_KEYS else 1,
                _CANONICAL_HEAD_KEYS.index(k) if k in _CANONICAL_HEAD_KEYS else 0,
                k,
            ),
        )
        for field, item in value.items():
            if str(field) in existing_keys:
                key = int(field) if re.fullmatch(r"-?\d+", str(field)) else field
                obj[key] = merge(obj.get(key), item)
        for field_name in new_fields:
            raw_key: Any = (
                int(field_name) if re.fullmatch(r"-?\d+", field_name) else field_name
            )
            item = value.get(field_name, value.get(raw_key))
            obj[raw_key] = merge(None, item)
        return obj
    if isinstance(value, list):
        seq = old if isinstance(old, list) else CommentedSeq()
        # Move the original node with its identity when a list is reordered.
        for i, item in enumerate(value):
            if isinstance(item, dict):
                key = next((k for k in ("id", "name", "signal_ref", "pin") if k in item), None)
                if key:
                    pos = next(
                        (
                            j
                            for j in range(i, len(seq))
                            if isinstance(seq[j], dict) and seq[j].get(key) == item[key]
                        ),
                        None,
                    )
                    if pos is not None and pos != i:
                        seq.insert(i, seq.pop(pos))
            if i == len(seq):
                seq.append(merge(None, item))
            else:
                seq[i] = merge(seq[i], item)
        del seq[len(value) :]
        return seq
    if old == value and isinstance(old, bool) == isinstance(value, bool):
        return old
    if isinstance(old, (HexInt, HexCapsInt)) and type(value) is int:
        return type(old)(value, width=getattr(old, "_width", None))
    return value


def identity(item: Record) -> str:
    value = item.get("id", item.get("failure_mode_id"))
    return value if isinstance(value, str) else ""


def entities(docs: dict[str, Record]) -> list[Record]:
    """Address incomplete rows by source position without adding keys to the YAML."""
    rows: list[Record] = [
        {"kind": "project", "file": "arction.yaml", "id": "@project", "data": docs["arction.yaml"]}
    ]
    for name, doc in docs.items():
        if name == "arction.yaml":
            continue
        for kind, entries in doc.items():
            # Keep malformed collections in the source. The compiler reports them
            # while other collections remain editable.
            if kind not in LAYERS or not isinstance(entries, list):
                continue
            for index, item in enumerate(entries):
                if isinstance(item, dict):
                    rows.append(
                        {
                            "kind": kind,
                            "file": name,
                            "id": identity(item),
                            "data": item,
                            "index": index,
                        }
                    )
    counts = Counter(row["id"] for row in rows)
    for row in rows[1:]:
        key = row["id"]
        if not key or key.startswith("@") or counts[key] > 1:
            row["id"] = f"@draft:{row['file']}:{row['kind']}:{row['index']}"
    return rows
