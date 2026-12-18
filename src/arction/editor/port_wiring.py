"""Drag-to-connect port wiring for the hierarchical functional canvas (ADR 0042, ARC02).

``plan_port_connection`` validates a requested ``out -> in`` connection between two logical
components and plans the minimal ``project.batch`` rows: create or reuse the output port, the
input port, the interface (signal/service) and an optional functional chain step. All checks
run before anything is committed (ARC02-AC2), and an interface or chain whose name already
exists (case-insensitive) is reused instead of duplicated (ARC02-AC3).

Generated IDs and port names follow the Studio connection wizard conventions
(``web-explorer/src/studio/ids.ts``): ``<prefix>:<lower_snake_name>`` with ``_2``, ``_3`` ...
suffixes on collision, and a new port named after the interface ID leaf.
"""

from __future__ import annotations

import json
import re
from typing import TYPE_CHECKING, Any, Literal

from pydantic import ValidationError

from arction.editor.documents import LAYERS, Record
from arction.editor.quickfix import _simulate_batch_diff
from arction.schema.common import PORT_REF_RE
from arction.schema.functional import FunctionalChain, LogicalComponent
from arction.schema.interfaces import ServiceInterface, Signal
from arction.schema.project import schema_at_least

if TYPE_CHECKING:
    from arction.editor.session import ProjectSession

Direction = Literal["in", "out"]
_IDENT_RE = re.compile(r"^[a-z][a-z0-9_]*$")
_RESERVED_STEMS = {"true", "false", "all", "in"}
_DEFAULT_BITS: dict[str, int] = {
    "bool": 1, "uint8": 8, "int8": 8, "uint16": 16, "int16": 16, "uint32": 32,
    "int32": 32, "float32": 32, "uint64": 64, "int64": 64, "float64": 64,
}
_NAMESPACES = {
    "requirements": "req",
    "functions": "fn",
    "logical_components": "comp",
    "functional_chains": "fc",
    "signals": "sig",
    "services": "svc",
}


# --------------------------------------------------------------------------------------
# Shared batch helpers (also used by architecture_ops)
# --------------------------------------------------------------------------------------


def plain(data: Any) -> Any:
    """Detach ruamel round-trip containers into plain JSON-compatible values."""
    return json.loads(json.dumps(data, ensure_ascii=False))


def project_schema(session: ProjectSession) -> object:
    """Raw ``schema_version`` of the session's manifest."""
    for row in session.rows:
        if row["kind"] == "project":
            return row["data"].get("schema_version")
    return None


def supports_schema_1_4(session: ProjectSession) -> bool:
    return schema_at_least(project_schema(session), "1.4")


def rows_of(session: ProjectSession, kind: str) -> dict[str, Record]:
    """Rows of one collection keyed by ID (incomplete rows without IDs are skipped)."""
    return {
        row["id"]: row
        for row in session.rows
        if row["kind"] == kind and isinstance(row["id"], str) and not row["id"].startswith("@")
    }


def default_file(session: ProjectSession, kind: str) -> str:
    """First existing file holding ``kind``; otherwise ``<layer>/<kind>.yaml``."""
    files = sorted({row["file"] for row in session.rows if row["kind"] == kind})
    return files[0] if files else f"{LAYERS[kind]}/{kind}.yaml"


def slug(name: str) -> str:
    """Studio-compatible lower_snake stem of a display name."""
    stem = re.sub(r"[^a-z0-9]+", "_", name.lower()).strip("_") or "item"
    if stem[0].isdigit() or stem in _RESERVED_STEMS:
        stem = "item_" + stem
    return stem


def unique_id(kind: str, name: str, used: set[str]) -> str:
    """Reserve ``<prefix>:<slug>`` with ``_2``... suffixes (mirrors ``ids.ts::uniqueId``)."""
    base = f"{_NAMESPACES[kind]}:{slug(name)}"
    candidate, n = base, 2
    while candidate in used:
        candidate = f"{base}_{n}"
        n += 1
    used.add(candidate)
    return candidate


def preview_changes(session: ProjectSession, rows: list[Record]) -> tuple[str, list[Record]]:
    """Unified diff and structured changes of a batch, without touching the session."""
    if not rows:
        return "", []
    return _simulate_batch_diff(session, rows)


def affected_ids(rows: list[Record]) -> list[str]:
    return sorted({str(r.get("id") or r["data"].get("id") or "") for r in rows} - {""})


def validation_message(exc: ValidationError) -> str:
    first = exc.errors()[0]
    loc = ".".join(str(p) for p in first.get("loc", ()))
    return f"{loc}: {first.get('msg')}" if loc else str(first.get("msg"))


# --------------------------------------------------------------------------------------
# Connection planning
# --------------------------------------------------------------------------------------


class _Plan:
    def __init__(self) -> None:
        self.errors: list[str] = []
        self.warnings: list[str] = []


def _interface_summary(data: Record | None, iface_id: str) -> str:
    if data is None:
        return iface_id
    if iface_id.startswith("svc:"):
        return f"{iface_id} (service)"
    return f"{iface_id} ({data.get('datatype')}, {data.get('bit_length')} bit)"


def _mismatch(
    port_ref: str, carried: str, wanted: str, ifaces: dict[str, Record]
) -> str:
    carried_kind = "service" if carried.startswith("svc:") else "signal"
    wanted_kind = "service" if wanted.startswith("svc:") else "signal"
    detail = ""
    if carried_kind != wanted_kind:
        detail = f" ({carried_kind} vs {wanted_kind})"
    elif carried_kind == "signal":
        a, b = ifaces.get(carried), ifaces.get(wanted)
        if a is not None and b is not None and (
            a.get("datatype") != b.get("datatype") or a.get("bit_length") != b.get("bit_length")
        ):
            detail = (
                f" (datatype {a.get('datatype')}/{a.get('bit_length')} bit vs "
                f"{b.get('datatype')}/{b.get('bit_length')} bit)"
            )
    return (
        f"Incompatible types: {port_ref} carries {_interface_summary(ifaces.get(carried), carried)}"
        f" but the connection uses {_interface_summary(ifaces.get(wanted), wanted)}{detail}."
    )


def _direction_error(from_ref: str, from_dir: str, to_ref: str, to_dir: str) -> str | None:
    if from_dir == "out" and to_dir == "in":
        return None
    if from_dir == "in" and to_dir == "out":
        return (
            f"Reversed connection: {from_ref} is an input and {to_ref} is an output. "
            "Connect from an output port to an input port (out -> in)."
        )
    if from_dir == "in":
        return (
            f"Both ports are inputs ({from_ref} -> {to_ref}). "
            "Start the connection at an output port (out -> in)."
        )
    if to_dir == "out":
        return (
            f"Both ports are outputs ({from_ref} -> {to_ref}). "
            "End the connection at an input port (out -> in)."
        )
    return f"Unsupported port direction {from_dir} -> {to_dir}."


def _resolve_end(
    plan: _Plan,
    comp_id: str,
    comp: Record,
    port_param: object,
    direction_param: object,
    default_dir: Direction,
) -> tuple[str | None, Direction, Record | None]:
    """Return (port name or None, direction, existing port data or None)."""
    name: str | None = None
    direction: Direction | None = None
    if direction_param is not None:
        if direction_param not in ("in", "out"):
            plan.errors.append(f"Port direction must be 'in' or 'out', got {direction_param!r}.")
        else:
            direction = direction_param
    if isinstance(port_param, str) and port_param:
        match = PORT_REF_RE.match(port_param)
        if match:
            if match.group(1) != comp_id:
                plan.errors.append(f"Port {port_param} does not belong to {comp_id}.")
            ref_dir: Direction = "out" if match.group(2) == "out" else "in"
            if direction is not None and direction != ref_dir:
                plan.errors.append(f"Port {port_param} is an {ref_dir} port, not {direction}.")
            direction, name = ref_dir, match.group(3)
        elif _IDENT_RE.match(port_param):
            name = port_param
        else:
            plan.errors.append(
                f"Invalid port name {port_param!r}: use lower_snake_case starting with a letter."
            )
    elif port_param is not None:
        plan.errors.append("Port must be a port name or a full port reference.")
    outputs = {p.get("name"): p for p in comp.get("outputs") or [] if isinstance(p, dict)}
    inputs = {p.get("name"): p for p in comp.get("inputs") or [] if isinstance(p, dict)}
    if name is not None and direction is None:
        if name in outputs and name not in inputs:
            direction = "out"
        elif name in inputs and name not in outputs:
            direction = "in"
    resolved: Direction = direction or default_dir
    existing = (outputs if resolved == "out" else inputs).get(name) if name else None
    return name, resolved, existing


def _new_interface(
    plan: _Plan,
    spec: Record,
    signals: dict[str, Record],
    services: dict[str, Record],
    used: set[str],
) -> tuple[str | None, str, Record | None, Literal["create", "reuse"]]:
    """Resolve an inline interface spec to (id, kind, new data or None, action)."""
    kind = spec.get("kind")
    name = spec.get("name")
    if kind not in ("signal", "service"):
        plan.errors.append("Interface kind must be 'signal' or 'service'.")
        return None, "signal", None, "create"
    if not isinstance(name, str) or not name.strip():
        plan.errors.append("Enter an interface name.")
        return None, str(kind), None, "create"
    name = name.strip()
    same, other = (signals, services) if kind == "signal" else (services, signals)
    folded = name.casefold()
    for iid, data in sorted(other.items()):
        if str(data.get("name") or "").casefold() == folded:
            other_kind = "service" if kind == "signal" else "signal"
            plan.errors.append(
                f"Name '{name}' is already used by {other_kind} {iid}; "
                f"choose a different {kind} name."
            )
            return None, str(kind), None, "create"
    for iid, data in sorted(same.items()):
        if str(data.get("name") or "").casefold() != folded:
            continue
        if kind == "signal":
            for key in ("datatype", "bit_length"):
                if key in spec and spec[key] is not None and spec[key] != data.get(key):
                    plan.errors.append(
                        f"Signal '{name}' already exists as {iid} with {key} "
                        f"{data.get(key)!r}; reuse it without a conflicting {key} or choose "
                        "a different name."
                    )
                    return None, "signal", None, "reuse"
        return iid, str(kind), None, "reuse"
    extra = {k: v for k, v in spec.items() if k not in ("kind", "name", "id")}
    collection = "signals" if kind == "signal" else "services"
    requested = spec.get("id")
    if isinstance(requested, str) and requested:
        if requested in used:
            plan.errors.append(f"ID {requested} is already in use.")
            return None, str(kind), None, "create"
        iid = requested
        used.add(iid)
    else:
        iid = unique_id(collection, name, used)
    new: Record = {"id": iid, "name": name, **extra}
    if kind == "signal":
        datatype = new.get("datatype")
        if not isinstance(datatype, str):
            plan.errors.append(f"Select a datatype for the new signal '{name}'.")
            return None, "signal", None, "create"
        if "bit_length" not in new:
            if datatype not in _DEFAULT_BITS:
                plan.errors.append(f"Enter bit_length for the new {datatype} signal '{name}'.")
                return None, "signal", None, "create"
            new["bit_length"] = _DEFAULT_BITS[datatype]
        model: type[Signal | ServiceInterface] = Signal
    else:
        if "service_id" not in new:
            taken = {
                value for value in (s.get("service_id") for s in services.values())
                if isinstance(value, int)
            }
            new["service_id"] = next(
                n for n in range(max(taken, default=0) + 1, 0xFFFF) if n not in taken
            )
        model = ServiceInterface
    try:
        model.model_validate(new)
    except ValidationError as exc:
        plan.errors.append(f"Invalid {kind} '{name}': {validation_message(exc)}")
        return None, str(kind), None, "create"
    return iid, str(kind), new, "create"


def plan_port_connection(session: ProjectSession, params: Record) -> tuple[list[Record], Record]:
    """Validate a connection and plan its batch rows. Never mutates the session."""
    plan = _Plan()
    comps = rows_of(session, "logical_components")
    signals = {k: plain(r["data"]) for k, r in rows_of(session, "signals").items()}
    services = {k: plain(r["data"]) for k, r in rows_of(session, "services").items()}
    ifaces = {**signals, **services}
    chains = rows_of(session, "functional_chains")
    used = set(session.reserved_ids())

    from_id = params.get("from_component")
    to_id = params.get("to_component")
    for label, cid in (("from_component", from_id), ("to_component", to_id)):
        if not isinstance(cid, str) or not cid:
            plan.errors.append(f"{label} is required.")
        elif cid not in comps:
            plan.errors.append(f"Select an existing logical component in place of '{cid}'.")
    if plan.errors:
        return [], _report(plan, None, None, None, None, [])
    assert isinstance(from_id, str) and isinstance(to_id, str)
    if from_id == to_id:
        plan.errors.append("Choose two different components.")
    src = plain(comps[from_id]["data"])
    dst = plain(comps[to_id]["data"])

    from_name, from_dir, from_existing = _resolve_end(
        plan, from_id, src, params.get("from_port"), params.get("from_direction"), "out"
    )
    to_name, to_dir, to_existing = _resolve_end(
        plan, to_id, dst, params.get("to_port"), params.get("to_direction"), "in"
    )
    from_label = f"{from_id}.{from_dir}.{from_name or '<new>'}"
    to_label = f"{to_id}.{to_dir}.{to_name or '<new>'}"
    direction_problem = _direction_error(from_label, from_dir, to_label, to_dir)
    if direction_problem:
        plan.errors.append(direction_problem)

    # Interface: explicit ID, inline spec, or derived from an existing port.
    iface_param = params.get("interface")
    iface_id: str | None = None
    iface_kind = "signal"
    iface_new: Record | None = None
    iface_action: Literal["create", "reuse"] = "reuse"
    matched_by = "id"
    if isinstance(iface_param, str) and iface_param:
        if iface_param not in ifaces:
            plan.errors.append(f"Select an existing signal or service in place of '{iface_param}'.")
        else:
            iface_id = iface_param
    elif isinstance(iface_param, dict):
        iface_id, iface_kind, iface_new, iface_action = _new_interface(
            plan, iface_param, signals, services, used
        )
        matched_by = "name" if iface_action == "reuse" else "new"
        if iface_new is not None:
            ifaces[iface_new["id"]] = iface_new
    elif iface_param is None:
        carried = [p.get("interface_ref") for p in (from_existing, to_existing) if p]
        if carried:
            iface_id = str(carried[0])
            matched_by = "port"
        else:
            plan.errors.append("Select an interface or describe a new signal or service.")
    else:
        plan.errors.append("Interface must be an existing ID or an inline signal/service spec.")
    if iface_id is not None:
        iface_kind = "service" if iface_id.startswith("svc:") else "signal"

    # Type compatibility of reused ports (ARC02-AC2).
    if iface_id is not None:
        for existing, label in ((from_existing, from_label), (to_existing, to_label)):
            if existing is not None and existing.get("interface_ref") != iface_id:
                plan.errors.append(
                    _mismatch(label, str(existing.get("interface_ref")), iface_id, ifaces)
                )

    rows: list[Record] = []
    port_results: list[Record] = []
    if iface_id is not None and not plan.errors:
        stem = iface_id.split(":", 1)[1].replace(".", "_")
        for comp_id, comp, side, name, existing in (
            (from_id, src, "outputs", from_name, from_existing),
            (to_id, dst, "inputs", to_name, to_existing),
        ):
            ports = [p for p in comp.get(side) or [] if isinstance(p, dict)]
            short = "out" if side == "outputs" else "in"
            if existing is not None:
                port_results.append({
                    "component": comp_id, "port": existing["name"], "direction": short,
                    "port_ref": f"{comp_id}.{short}.{existing['name']}", "action": "reuse",
                })
                continue
            if name is None:
                same = [p for p in ports if p.get("interface_ref") == iface_id]
                if same:
                    pname = str(same[0]["name"])
                    port_results.append({
                        "component": comp_id, "port": pname, "direction": short,
                        "port_ref": f"{comp_id}.{short}.{pname}", "action": "reuse",
                    })
                    continue
                taken = {p.get("name") for p in ports}
                name, n = stem, 2
                while name in taken:
                    name = f"{stem}_{n}"
                    n += 1
            comp[side] = [*ports, {"name": name, "interface_ref": iface_id}]
            port_results.append({
                "component": comp_id, "port": name, "direction": short,
                "port_ref": f"{comp_id}.{short}.{name}", "action": "create",
            })
        for comp_id, comp in ((from_id, src), (to_id, dst)):
            try:
                LogicalComponent.model_validate(comp)
            except ValidationError as exc:
                plan.errors.append(f"Invalid ports on {comp_id}: {validation_message(exc)}")

    chain_result: Record | None = None
    chain_row: Record | None = None
    chain_param = params.get("chain")
    if chain_param is not None and not isinstance(chain_param, dict):
        plan.errors.append("Chain must be an object with an existing id or a new name.")
    elif isinstance(chain_param, dict) and not plan.errors and len(port_results) == 2:
        step = {
            "from": port_results[0]["port_ref"],
            "to": port_results[1]["port_ref"],
            "interface": iface_id,
        }
        chain_result, chain_row = _plan_chain(plan, session, chain_param, chains, step, used)

    if iface_new is not None:
        rows.append({
            "create": True,
            "kind": "signals" if iface_kind == "signal" else "services",
            "file": default_file(session, "signals" if iface_kind == "signal" else "services"),
            "data": iface_new,
        })
    for comp_id, comp, result in (
        (from_id, src, port_results[0] if port_results else None),
        (to_id, dst, port_results[1] if len(port_results) > 1 else None),
    ):
        if result is not None and result["action"] == "create":
            row = comps[comp_id]
            rows.append({"id": comp_id, "kind": row["kind"], "file": row["file"], "data": comp})
    if chain_row is not None:
        rows.append(chain_row)

    variant = params.get("variant")
    if isinstance(variant, str) and variant:
        graph = session.report.graphs.get(variant)
        if graph is None:
            plan.warnings.append(f"Variant '{variant}' has no analyzed graph; checked 150% model.")
        else:
            for cid in (from_id, to_id):
                if cid not in graph.components:
                    plan.warnings.append(f"{cid} is not active in variant '{variant}'.")

    interface_result: Record | None = None
    if iface_id is not None:
        data = ifaces.get(iface_id) or {}
        interface_result = {
            "id": iface_id,
            "kind": iface_kind,
            "name": data.get("name") or iface_id,
            "action": iface_action,
            "matched_by": matched_by,
        }
    if plan.errors:
        rows = []
    return rows, _report(
        plan,
        port_results[0] if port_results else {
            "component": from_id, "port": from_name, "direction": from_dir, "action": None,
        },
        port_results[1] if len(port_results) > 1 else {
            "component": to_id, "port": to_name, "direction": to_dir, "action": None,
        },
        interface_result,
        chain_result,
        rows,
    )


def _plan_chain(
    plan: _Plan,
    session: ProjectSession,
    param: Record,
    chains: dict[str, Record],
    step: Record,
    used: set[str],
) -> tuple[Record | None, Record | None]:
    chain_id = param.get("id")
    name = param.get("name")
    target: Record | None = None
    if isinstance(chain_id, str) and chain_id in chains:
        target = chains[chain_id]
    elif isinstance(name, str) and name.strip():
        folded = name.strip().casefold()
        for _cid, row in sorted(chains.items()):
            if str(row["data"].get("name") or "").casefold() == folded:
                target = row
                break
    if target is not None:
        data = plain(target["data"])
        steps = [s for s in data.get("steps") or [] if isinstance(s, dict)]
        duplicate = any(
            s.get("from") == step["from"] and s.get("to") == step["to"]
            and s.get("interface") == step["interface"]
            for s in steps
        )
        members = set()
        for s in steps:
            for key in ("from", "to"):
                match = PORT_REF_RE.match(str(s.get(key) or ""))
                if match:
                    members.add(match.group(1))
        src_comp = str(step["from"]).split(".", 1)[0]
        dst_comp = str(step["to"]).split(".", 1)[0]
        if steps and not duplicate and not ({src_comp, dst_comp} & members):
            plan.warnings.append(
                f"The new step is not connected to any component already in {target['id']}."
            )
        result: Record = {
            "id": target["id"],
            "name": data.get("name"),
            "action": "reuse" if duplicate else "extend",
            "step_action": "reuse" if duplicate else "create",
            "step": step,
        }
        if duplicate:
            return result, None
        data["steps"] = [*steps, step]
        return result, {
            "id": target["id"], "kind": target["kind"], "file": target["file"], "data": data,
        }
    if isinstance(chain_id, str) and chain_id and not (isinstance(name, str) and name.strip()):
        plan.errors.append(f"Select an existing functional chain in place of '{chain_id}'.")
        return None, None
    if not isinstance(name, str) or not name.strip():
        plan.errors.append("Enter a name for the new functional chain.")
        return None, None
    budget = param.get("e2e_latency_budget_ms")
    if not isinstance(budget, (int, float)) or isinstance(budget, bool) or budget <= 0:
        plan.errors.append("Enter a positive end-to-end latency budget (ms) for the new chain.")
        return None, None
    if isinstance(chain_id, str) and chain_id:
        if chain_id in used:
            plan.errors.append(f"ID {chain_id} is already in use.")
            return None, None
        new_id = chain_id
        used.add(new_id)
    else:
        new_id = unique_id("functional_chains", name.strip(), used)
    data = {
        "id": new_id,
        "name": name.strip(),
        "e2e_latency_budget_ms": budget,
        "steps": [step],
    }
    for key in ("req_refs", "description", "asil", "safety_goal_ref"):
        if key in param:
            data[key] = param[key]
    try:
        FunctionalChain.model_validate(data)
    except ValidationError as exc:
        plan.errors.append(f"Invalid functional chain '{name}': {validation_message(exc)}")
        return None, None
    return (
        {"id": new_id, "name": data["name"], "action": "create", "step_action": "create",
         "step": step},
        {"create": True, "kind": "functional_chains",
         "file": default_file(session, "functional_chains"), "data": data},
    )


def _report(
    plan: _Plan,
    from_end: Record | None,
    to_end: Record | None,
    interface: Record | None,
    chain: Record | None,
    rows: list[Record],
) -> Record:
    return {
        "valid": not plan.errors,
        "errors": list(plan.errors),
        "warnings": list(plan.warnings),
        "from": from_end,
        "to": to_end,
        "interface": interface,
        "chain": chain,
        "affected_ids": affected_ids(rows),
    }


def validate_connection(session: ProjectSession, params: Record) -> Record:
    """Read-only live feedback for the canvas while dragging a connection."""
    _, report = plan_port_connection(session, params)
    return report


def connect_ports_preview(session: ProjectSession, params: Record) -> Record:
    """Preview created/reused ports, interface and chain step with a unified diff."""
    rows, report = plan_port_connection(session, params)
    diff, changes = preview_changes(session, rows)
    return {**report, "changes": changes, "diff": diff}


def connect_ports_apply(session: ProjectSession, params: Record) -> Record:
    """Apply a validated connection as one ``project.batch`` (single undo step)."""
    session._require_writable()
    rows, report = plan_port_connection(session, params)
    if report["errors"]:
        raise ValueError(str(report["errors"][0]))
    if rows:
        state = session.call("project.batch", {"version": session.version, "rows": rows})
    else:
        state = session.state()
    return {**report, "applied": bool(rows), "state": state}
