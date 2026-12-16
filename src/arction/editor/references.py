"""Find structured references without rewriting labels, comments or arbitrary text."""

from typing import Any

from arction.analysis.safety import make_failure_mode_id
from arction.core.variant_expr import VariantExprError, _tokenize
from arction.editor.documents import Record

REFERENCE_FIELDS = {
    "nodes",
    "connector_id",
    "interface",
    "trigger",
    "from",
    "from_port",
    "to_port",
    "to",
    "twisted_with",
    "active_chains",
    "transition_from",
    "transition_to",
    "in_state",
    "default_variant",
    "req_refs",
    "signal_refs",
    "rx_ecu_refs",
    "consumer_ecu_refs",
}


def references(rows: list[Record], old: str, new: str) -> list[Record]:
    """Apply changes to a private document copy, collecting the affected paths."""
    changes: list[Record] = []

    def replace(key: str, value: str) -> str:
        if key == "failure_mode_id":
            prefix = make_failure_mode_id(old, "")
            if value.startswith(prefix):
                return make_failure_mode_id(new, value[len(prefix) :])
        if key in {"from", "to"} and not old.startswith("comp:"):
            return value
        if key == "paths" and old.startswith("link:") and value == old:
            return new
        if key == "variants":
            if value == old:
                return new
            if old.isidentifier():
                try:
                    tokens = _tokenize(value)
                except VariantExprError:
                    # An unfinished expression has no reliable reference spans.
                    return value
                for token in reversed(tokens):
                    if token.kind == "IDENT" and token.value == old:
                        value = value[: token.pos] + new + value[token.pos + len(old) :]
        if key.endswith(("_ref", "_refs")) or key in REFERENCE_FIELDS:
            if value == old:
                return new
            if not old.startswith(("sm:", "comp:")):
                return value
            for suffix in (".in.", ".out.", "::"):
                if value.startswith(old + suffix):
                    return new + value[len(old) :]
        return value

    def visit(node: Any, path: str, field: str, owner: Record) -> None:
        if not isinstance(node, (dict, list)):
            return
        keys = list(node) if isinstance(node, dict) else list(range(len(node)))
        for key in keys:
            value = node[key]
            name = str(key) if isinstance(node, dict) else field
            label = f"{path}.{key}"
            if isinstance(node, dict) and field in {"features", "controller_names"} and key == old:
                if new in node and new != old:
                    raise ValueError(f"Existing reference key: {new}")
                if new != old:
                    node[new] = node.pop(old)
            elif isinstance(value, str):
                updated = replace(name, value)
                if updated == value:
                    continue
                node[key] = updated
            else:
                visit(value, label, name, owner)
                continue
            changes.append({"id": owner["id"], "file": owner["file"], "path": label})

    for row in rows:
        visit(row["data"], row["kind"], "", row)
    return changes
