"""Round-trip editing of individual source documents."""

from __future__ import annotations

import io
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


def merge(old: Any, value: Any) -> Any:
    """Retain original nodes (including scalar styles) wherever possible."""
    if isinstance(value, dict):
        obj = old if isinstance(old, dict) else CommentedMap()
        for key in list(obj):
            if str(key) not in value:
                del obj[key]
        for field, item in value.items():
            key = int(field) if re.fullmatch(r"-?\d+", str(field)) else field
            obj[key] = merge(obj.get(key), item)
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
