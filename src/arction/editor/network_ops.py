"""Transactional multi-ECU network creation, node attachment, and bus migration (NET01/NET02)."""

from __future__ import annotations

import json
import re
from typing import TYPE_CHECKING, Any

from arction.drc.network import interface_compatible_with_bus
from arction.editor.documents import Record
from arction.editor.quickfix import _simulate_batch_diff
from arction.schema.topology import BusInterface, NetworkBus

if TYPE_CHECKING:
    from arction.editor.session import ProjectSession

_SLUG_RE = re.compile(r"[^a-z0-9_]+")
_VALID_BUS_TYPES = frozenset({"CAN", "CAN_FD", "LIN", "AUTOMOTIVE_ETHERNET"})


def _copy(data: Record) -> Record:
    return json.loads(json.dumps(data, ensure_ascii=False))  # type: ignore[no-any-return]


def _slug(text: str) -> str:
    cleaned = _SLUG_RE.sub("_", text.strip().lower()).strip("_")
    if not cleaned:
        return "bus"
    if cleaned[0].isdigit():
        return f"b_{cleaned}"
    return cleaned


def _unique_id(prefix: str, base: str, used: set[str]) -> str:
    candidate = f"{prefix}:{base}"
    idx = 2
    while candidate in used:
        candidate = f"{prefix}:{base}_{idx}"
        idx += 1
    used.add(candidate)
    return candidate


def _schema_version(session: ProjectSession) -> str:
    return str(session.rows[0]["data"].get("schema_version", "1.0"))


def _default_topology_file(session: ProjectSession) -> str:
    return next(
        (r["file"] for r in session.rows if r["kind"] == "networks"),
        next(
            (r["file"] for r in session.rows if r["kind"] == "ecus"),
            "topology/controllers.yaml",
        ),
    )


def _next_controller_name(session: ProjectSession, ecu_id: str, bus_type: str) -> str:
    family = "eth" if bus_type == "AUTOMOTIVE_ETHERNET" else ("lin" if bus_type == "LIN" else "can")
    used: set[str] = set()
    for row in session.rows:
        if row["kind"] == "networks":
            cnames = row["data"].get("controller_names") or {}
            if isinstance(cnames, dict) and ecu_id in cnames:
                used.add(str(cnames[ecu_id]))
    idx = 1
    while f"{family}{idx}" in used:
        idx += 1
    return f"{family}{idx}"


def _resolve_bus_bitrates(params: Record, bus_type: str, schema_ver: str) -> dict[str, Any]:
    """Validate and format bitrates according to Schema 1.2 vs 1.3 rules (UX07)."""
    raw_bps = params.get("bitrate_bps")
    raw_kbps = params.get("bitrate_kbps")
    raw_data_bps = params.get("data_bitrate_bps")
    raw_data_kbps = params.get("data_bitrate_kbps")

    if raw_bps is not None:
        if not isinstance(raw_bps, int) or isinstance(raw_bps, bool) or raw_bps <= 0:
            raise ValueError("bitrate_bps must be a positive integer.")
        bps = raw_bps
    elif raw_kbps is not None:
        if isinstance(raw_kbps, bool) or not isinstance(raw_kbps, (int, float)) or raw_kbps <= 0:
            raise ValueError("bitrate_kbps must be a positive number.")
        if schema_ver == "1.2" and not float(raw_kbps).is_integer():
            raise ValueError(
                f"Schema 1.2 requires integer bitrate_kbps (got {raw_kbps}). "
                "Upgrade to Schema 1.3 for exact bit/s rates such as 19.2 kbps (19200 bit/s)."
            )
        bps = round(float(raw_kbps) * 1000)
    else:
        default_bps = {
            "CAN": 500_000,
            "CAN_FD": 500_000,
            "LIN": 19_200 if schema_ver != "1.2" else 20_000,
            "AUTOMOTIVE_ETHERNET": 100_000_000,
        }[bus_type]
        bps = default_bps

    data_bps: int | None = None
    if bus_type == "CAN_FD":
        if raw_data_bps is not None:
            if (
                not isinstance(raw_data_bps, int)
                or isinstance(raw_data_bps, bool)
                or raw_data_bps <= 0
            ):
                raise ValueError("data_bitrate_bps must be a positive integer.")
            data_bps = raw_data_bps
        elif raw_data_kbps is not None:
            if (
                isinstance(raw_data_kbps, bool)
                or not isinstance(raw_data_kbps, (int, float))
                or raw_data_kbps <= 0
            ):
                raise ValueError("data_bitrate_kbps must be a positive number.")
            if schema_ver == "1.2" and not float(raw_data_kbps).is_integer():
                raise ValueError(
                    f"Schema 1.2 requires integer data_bitrate_kbps (got {raw_data_kbps})."
                )
            data_bps = round(float(raw_data_kbps) * 1000)
        else:
            data_bps = max(2_000_000, bps)
        if data_bps < bps:
            raise ValueError(f"data_bitrate ({data_bps} bit/s) must be >= bitrate ({bps} bit/s).")

    if schema_ver is not None and schema_ver not in {"1.0", "1.1", "1.2"}:
        out: dict[str, Any] = {"bitrate_bps": bps}
        if data_bps is not None:
            out["data_bitrate_bps"] = data_bps
        return out
    out = {"bitrate_kbps": bps // 1000}
    if data_bps is not None:
        out["data_bitrate_kbps"] = data_bps // 1000
    return out


def _allocate_ecu_interface(
    ecu_data: Record,
    bus_obj: NetworkBus,
    *,
    release_bus_id: str | None = None,
) -> tuple[Record | None, str | None, str | None, str | None]:
    """Allocate a compatible BusInterface on an ECU declaring bus_interfaces (NET02).

    Returns `(updated_ecu_data_or_None, released_if_id, allocated_if_id, conflict_message)`.
    """
    raw_ifaces = ecu_data.get("bus_interfaces")
    if not isinstance(raw_ifaces, list) or not raw_ifaces:
        return None, None, None, None

    updated = _copy(ecu_data)
    ifaces: list[Record] = list(updated.get("bus_interfaces") or [])
    released_id: str | None = None
    if release_bus_id is not None:
        for item in ifaces:
            if item.get("assigned_bus_ref") == release_bus_id:
                item["assigned_bus_ref"] = None
                released_id = str(item.get("id", ""))

    # Already assigned to target bus?
    for item in ifaces:
        if item.get("assigned_bus_ref") == bus_obj.id:
            return updated if released_id else None, released_id, str(item.get("id", "")), None

    used_groups = {
        str(item["shared_group"])
        for item in ifaces
        if item.get("assigned_bus_ref") is not None and item.get("shared_group")
    }
    candidates: list[tuple[int, str, Record]] = []
    reasons: list[str] = []
    for item in ifaces:
        if item.get("assigned_bus_ref") is not None:
            continue
        parsed = BusInterface.model_validate(item)
        ok, reason = interface_compatible_with_bus(parsed, bus_obj)
        if not ok:
            reasons.append(f"{parsed.id}: {reason}")
            continue
        if parsed.shared_group is not None and parsed.shared_group in used_groups:
            reasons.append(f"{parsed.id}: shared_group '{parsed.shared_group}' already in use")
            continue
        prio = 0 if parsed.protocol == bus_obj.bus_type else 1
        candidates.append((prio, parsed.id, item))

    if not candidates:
        occ = [
            f"{i.get('id')} -> {i.get('assigned_bus_ref')}"
            for i in ifaces
            if i.get("assigned_bus_ref") is not None
        ]
        detail = f" ({'; '.join(reasons)})" if reasons else ""
        return (
            updated if released_id else None,
            released_id,
            None,
            (
                f"ECU '{ecu_data.get('id')}' has no free compatible bus_interface for "
                f"'{bus_obj.id}' (occupied: {', '.join(occ) or 'none'}){detail}"
            ),
        )

    candidates.sort(key=lambda x: (x[0], x[1]))
    chosen_item = candidates[0][2]
    chosen_item["assigned_bus_ref"] = bus_obj.id
    updated["bus_interfaces"] = ifaces
    return updated, released_id, str(chosen_item.get("id", "")), None


def create_network_from_selection(session: ProjectSession, params: Record) -> Record:
    """Create a new network bus from selected existing ECUs without duplicating ECUs (NET01)."""
    raw_ecus = params.get("ecu_ids")
    if not isinstance(raw_ecus, list) or not raw_ecus:
        raise ValueError("Select at least one existing ECU in ecu_ids.")
    ecu_ids = list(dict.fromkeys(str(eid) for eid in raw_ecus if isinstance(eid, str) and eid))
    if not ecu_ids:
        raise ValueError("Select at least one valid ECU ID.")

    ecus_by_id = {r["id"]: r for r in session.rows if r["kind"] == "ecus"}
    missing = [eid for eid in ecu_ids if eid not in ecus_by_id]
    if missing:
        raise ValueError(f"Unknown ECU(s): {', '.join(missing)}")

    bus_type = str(params.get("bus_type") or "CAN_FD")
    if bus_type not in _VALID_BUS_TYPES:
        raise ValueError(f"Unsupported bus_type {bus_type!r}.")

    name = str(params.get("name") or f"{bus_type.replace('_', ' ')} Network").strip()
    if not name:
        raise ValueError("Network name is required.")

    used_ids = set(session.reserved_ids())
    raw_bus_id = params.get("bus_id")
    if isinstance(raw_bus_id, str) and raw_bus_id.strip():
        bus_id = raw_bus_id.strip()
        if not bus_id.startswith("bus:"):
            bus_id = f"bus:{_slug(bus_id)}"
        if bus_id in used_ids:
            raise ValueError(f"Bus ID '{bus_id}' already exists.")
    else:
        bus_id = _unique_id("bus", _slug(name), used_ids)

    schema_ver = _schema_version(session)
    rate_fields = _resolve_bus_bitrates(params, bus_type, schema_ver)
    file_path = str(params.get("file") or _default_topology_file(session))

    controller_names = {
        eid: _next_controller_name(session, eid, bus_type)
        for eid in ecu_ids
        if bus_type != "AUTOMOTIVE_ETHERNET"
    }
    bus_data: Record = {
        "id": bus_id,
        "name": name,
        "bus_type": bus_type,
        **rate_fields,
        "nodes": ecu_ids,
        **({"controller_names": controller_names} if controller_names else {}),
    }
    if bus_type == "AUTOMOTIVE_ETHERNET":
        vlan_id = params.get("vlan_id")
        if isinstance(vlan_id, int) and not isinstance(vlan_id, bool):
            bus_data["vlan_id"] = vlan_id
        bus_data["modeling_stage"] = str(params.get("modeling_stage") or "logical")
    if isinstance(params.get("description"), str) and params["description"].strip():
        bus_data["description"] = params["description"].strip()
    if isinstance(params.get("lin_master_ref"), str) and bus_type == "LIN":
        bus_data["lin_master_ref"] = params["lin_master_ref"]

    bus_obj = NetworkBus.model_validate(bus_data)
    batch_rows: list[Record] = [
        {"create": True, "kind": "networks", "file": file_path, "data": bus_data}
    ]
    conflicts: list[str] = []
    allocated_interfaces: list[Record] = []

    for eid in ecu_ids:
        ecu_row = ecus_by_id[eid]
        updated_ecu, _, alloc_if, err = _allocate_ecu_interface(ecu_row["data"], bus_obj)
        if err:
            conflicts.append(err)
        elif updated_ecu is not None and alloc_if is not None:
            batch_rows.append(
                {
                    "id": ecu_row["id"],
                    "kind": "ecus",
                    "file": ecu_row["file"],
                    "data": updated_ecu,
                }
            )
            allocated_interfaces.append({"ecu_ref": eid, "interface_id": alloc_if})

    diff_text, changes = _simulate_batch_diff(session, batch_rows)
    apply_now = bool(params.get("apply", False))
    if apply_now:
        if conflicts and not bool(params.get("allow_conflicts", False)):
            raise ValueError(conflicts[0])
        state = session.call("project.batch", {"version": session.version, "rows": batch_rows})
        return {
            "applied": True,
            "bus_id": bus_id,
            "ecu_ids": ecu_ids,
            "allocated_interfaces": allocated_interfaces,
            "conflicts": conflicts,
            "changes": changes,
            "diff": diff_text,
            "state": state,
        }

    return {
        "applied": False,
        "bus_id": bus_id,
        "ecu_ids": ecu_ids,
        "allocated_interfaces": allocated_interfaces,
        "conflicts": conflicts,
        "changes": changes,
        "diff": diff_text,
    }


def attach_nodes_to_network(session: ProjectSession, params: Record) -> Record:
    """Attach existing ECUs (or create & attach a new ECU) onto an existing bus (NET01)."""
    bus_id = str(params.get("bus_id") or "")
    bus_row = next((r for r in session.rows if r["kind"] == "networks" and r["id"] == bus_id), None)
    if bus_row is None:
        raise ValueError(f"Unknown network bus '{bus_id}'.")

    ecus_by_id = {r["id"]: r for r in session.rows if r["kind"] == "ecus"}
    bus_data = _copy(bus_row["data"])
    existing_nodes: list[str] = [str(n) for n in (bus_data.get("nodes") or [])]
    controller_names: dict[str, str] = dict(bus_data.get("controller_names") or {})
    bus_type = str(bus_data.get("bus_type", "CAN"))

    batch_rows: list[Record] = []
    added_ecu_ids: list[str] = []

    raw_ecu_ids = params.get("ecu_ids") or []
    if not isinstance(raw_ecu_ids, list):
        raise ValueError("ecu_ids must be a list of ECU IDs.")
    for raw_eid in raw_ecu_ids:
        eid = str(raw_eid)
        if eid not in ecus_by_id:
            raise ValueError(f"Unknown ECU '{eid}'.")
        if eid in existing_nodes or eid in added_ecu_ids:
            raise ValueError(
                f"ECU '{eid}' is already attached to bus '{bus_id}' (duplicate attachment blocked)."
            )
        added_ecu_ids.append(eid)

    create_ecu = params.get("create_ecu")
    if isinstance(create_ecu, dict):
        used_ids = set(session.reserved_ids())
        ecu_name = str(create_ecu.get("name") or "New ECU").strip()
        raw_new_id = create_ecu.get("id")
        if isinstance(raw_new_id, str) and raw_new_id.strip():
            new_ecu_id = raw_new_id.strip()
            if new_ecu_id in used_ids:
                raise ValueError(f"ECU ID '{new_ecu_id}' already exists.")
        else:
            new_ecu_id = _unique_id("ecu", _slug(ecu_name), used_ids)
        ecu_payload: Record = {
            "id": new_ecu_id,
            "name": ecu_name,
            "ecu_type": str(create_ecu.get("ecu_type") or "SMART_SENSOR"),
            "asil_capability": str(create_ecu.get("asil_capability") or "QM"),
            "os_platform": str(create_ecu.get("os_platform") or "AUTOSAR_CP"),
        }
        ecu_file = str(create_ecu.get("file") or bus_row["file"])
        batch_rows.append(
            {"create": True, "kind": "ecus", "file": ecu_file, "data": ecu_payload}
        )
        added_ecu_ids.append(new_ecu_id)

    if not added_ecu_ids:
        raise ValueError("Specify ecu_ids or create_ecu to attach to the bus.")

    for eid in added_ecu_ids:
        existing_nodes.append(eid)
        if bus_type != "AUTOMOTIVE_ETHERNET":
            controller_names[eid] = _next_controller_name(session, eid, bus_type)

    bus_data["nodes"] = existing_nodes
    if controller_names:
        bus_data["controller_names"] = controller_names
    bus_obj = NetworkBus.model_validate(bus_data)

    batch_rows.append(
        {"id": bus_row["id"], "kind": "networks", "file": bus_row["file"], "data": bus_data}
    )

    conflicts: list[str] = []
    allocated_interfaces: list[Record] = []
    for eid in added_ecu_ids:
        if eid not in ecus_by_id:
            continue
        ecu_row = ecus_by_id[eid]
        updated_ecu, _, alloc_if, err = _allocate_ecu_interface(ecu_row["data"], bus_obj)
        if err:
            conflicts.append(err)
        elif updated_ecu is not None and alloc_if is not None:
            batch_rows.append(
                {
                    "id": ecu_row["id"],
                    "kind": "ecus",
                    "file": ecu_row["file"],
                    "data": updated_ecu,
                }
            )
            allocated_interfaces.append({"ecu_ref": eid, "interface_id": alloc_if})

    diff_text, changes = _simulate_batch_diff(session, batch_rows)
    apply_now = bool(params.get("apply", False))
    if apply_now:
        if conflicts and not bool(params.get("allow_conflicts", False)):
            raise ValueError(conflicts[0])
        state = session.call("project.batch", {"version": session.version, "rows": batch_rows})
        return {
            "applied": True,
            "bus_id": bus_id,
            "attached_ecu_ids": added_ecu_ids,
            "allocated_interfaces": allocated_interfaces,
            "conflicts": conflicts,
            "changes": changes,
            "diff": diff_text,
            "state": state,
        }

    return {
        "applied": False,
        "bus_id": bus_id,
        "attached_ecu_ids": added_ecu_ids,
        "allocated_interfaces": allocated_interfaces,
        "conflicts": conflicts,
        "changes": changes,
        "diff": diff_text,
    }


def migrate_nodes_between_networks(session: ProjectSession, params: Record) -> Record:
    """Migrate ECU(s) from source_bus_id to target_bus_id with rebinding preview (NET01/NET02)."""
    source_id = str(params.get("source_bus_id") or "")
    target_id = str(params.get("target_bus_id") or "")
    if not source_id or not target_id or source_id == target_id:
        raise ValueError("Specify distinct source_bus_id and target_bus_id.")

    src_row = next(
        (r for r in session.rows if r["kind"] == "networks" and r["id"] == source_id), None
    )
    tgt_row = next(
        (r for r in session.rows if r["kind"] == "networks" and r["id"] == target_id), None
    )
    if src_row is None:
        raise ValueError(f"Unknown source bus '{source_id}'.")
    if tgt_row is None:
        raise ValueError(f"Unknown target bus '{target_id}'.")

    raw_ecus = params.get("ecu_ids")
    if not isinstance(raw_ecus, list) or not raw_ecus:
        raise ValueError("Select at least one ECU to migrate.")
    ecu_ids = list(dict.fromkeys(str(eid) for eid in raw_ecus if isinstance(eid, str) and eid))
    ecu_set = set(ecu_ids)

    src_data = _copy(src_row["data"])
    tgt_data = _copy(tgt_row["data"])
    src_nodes: list[str] = [str(n) for n in (src_data.get("nodes") or [])]
    tgt_nodes: list[str] = [str(n) for n in (tgt_data.get("nodes") or [])]

    not_on_src = [eid for eid in ecu_ids if eid not in src_nodes]
    if not_on_src:
        raise ValueError(
            f"ECU(s) {', '.join(not_on_src)} are not attached to source bus '{source_id}'."
        )

    # Update bus node memberships & controller_names
    src_data["nodes"] = [n for n in src_nodes if n not in ecu_set]
    src_cnames = dict(src_data.get("controller_names") or {})
    for eid in ecu_ids:
        src_cnames.pop(eid, None)
    if src_cnames:
        src_data["controller_names"] = src_cnames
    else:
        src_data.pop("controller_names", None)

    tgt_cnames = dict(tgt_data.get("controller_names") or {})
    tgt_type = str(tgt_data.get("bus_type", "CAN"))
    for eid in ecu_ids:
        if eid not in tgt_nodes:
            tgt_nodes.append(eid)
        if tgt_type != "AUTOMOTIVE_ETHERNET" and eid not in tgt_cnames:
            tgt_cnames[eid] = _next_controller_name(session, eid, tgt_type)
    tgt_data["nodes"] = tgt_nodes
    if tgt_cnames:
        tgt_data["controller_names"] = tgt_cnames
    tgt_obj = NetworkBus.model_validate(tgt_data)

    batch_rows: list[Record] = [
        {"id": src_row["id"], "kind": "networks", "file": src_row["file"], "data": src_data},
        {"id": tgt_row["id"], "kind": "networks", "file": tgt_row["file"], "data": tgt_data},
    ]

    # Release source bus_interfaces & allocate target bus_interfaces
    ecus_by_id = {r["id"]: r for r in session.rows if r["kind"] == "ecus"}
    released_interfaces: list[Record] = []
    allocated_interfaces: list[Record] = []
    conflicts: list[str] = []
    for eid in ecu_ids:
        ecu_row = ecus_by_id.get(eid)
        if ecu_row is None:
            continue
        updated_ecu, rel_if, alloc_if, err = _allocate_ecu_interface(
            ecu_row["data"], tgt_obj, release_bus_id=source_id
        )
        if rel_if:
            released_interfaces.append(
                {"ecu_ref": eid, "interface_id": rel_if, "released_bus_ref": source_id}
            )
        if alloc_if:
            allocated_interfaces.append(
                {"ecu_ref": eid, "interface_id": alloc_if, "assigned_bus_ref": target_id}
            )
        if err:
            conflicts.append(err)
        if updated_ecu is not None:
            batch_rows.append(
                {
                    "id": ecu_row["id"],
                    "kind": "ecus",
                    "file": ecu_row["file"],
                    "data": updated_ecu,
                }
            )

    # Preview & optionally rebind affected CommunicationBindings and SignalRoutings
    rebind_bindings = bool(params.get("rebind_bindings", True))
    update_routings = bool(params.get("update_routings", True))
    affected_bindings: list[Record] = []
    affected_routings: list[Record] = []

    for row in session.rows:
        if row["kind"] == "communication_bindings":
            fb = row["data"].get("frame_binding")
            sb = row["data"].get("service_binding")
            if isinstance(fb, dict) and fb.get("bus_ref") == source_id:
                tx = str(fb.get("tx_ecu_ref", ""))
                rxs = [str(x) for x in (fb.get("rx_ecu_refs") or [])]
                if tx in ecu_set or any(rx in ecu_set for rx in rxs):
                    action = "rebind_bus" if (tx in ecu_set and rebind_bindings) else "review_rx"
                    affected_bindings.append(
                        {
                            "id": row["id"],
                            "frame_ref": fb.get("frame_ref"),
                            "tx_ecu_ref": tx,
                            "rx_ecu_refs": rxs,
                            "from_bus_ref": source_id,
                            "to_bus_ref": target_id,
                            "action": action,
                        }
                    )
                    if action == "rebind_bus":
                        bdata = _copy(row["data"])
                        bdata["frame_binding"]["bus_ref"] = target_id
                        batch_rows.append(
                            {
                                "id": row["id"],
                                "kind": "communication_bindings",
                                "file": row["file"],
                                "data": bdata,
                            }
                        )
            elif isinstance(sb, dict) and sb.get("bus_ref") == source_id:
                prov = str(sb.get("provider_ecu_ref", ""))
                cons = [str(x) for x in (sb.get("consumer_ecu_refs") or [])]
                if prov in ecu_set or any(c in ecu_set for c in cons):
                    action = (
                        "rebind_bus"
                        if (
                            prov in ecu_set
                            and rebind_bindings
                            and tgt_type == "AUTOMOTIVE_ETHERNET"
                        )
                        else "review_service"
                    )
                    affected_bindings.append(
                        {
                            "id": row["id"],
                            "service_ref": sb.get("service_ref"),
                            "provider_ecu_ref": prov,
                            "consumer_ecu_refs": cons,
                            "from_bus_ref": source_id,
                            "to_bus_ref": target_id,
                            "action": action,
                        }
                    )
                    if action == "rebind_bus":
                        bdata = _copy(row["data"])
                        bdata["service_binding"]["bus_ref"] = target_id
                        batch_rows.append(
                            {
                                "id": row["id"],
                                "kind": "communication_bindings",
                                "file": row["file"],
                                "data": bdata,
                            }
                        )
        elif row["kind"] == "signal_routings":
            rdata = row["data"]
            s_bus = rdata.get("source_bus_ref")
            t_bus = rdata.get("target_bus_ref")
            gw = str(rdata.get("gateway_ecu_ref", ""))
            if s_bus == source_id or t_bus == source_id:
                affected_routings.append(
                    {
                        "id": row["id"],
                        "gateway_ecu_ref": gw,
                        "source_bus_ref": s_bus,
                        "target_bus_ref": t_bus,
                        "signal_ref": rdata.get("signal_ref"),
                        "action": (
                            "update_endpoint"
                            if (update_routings and gw in ecu_set)
                            else "review"
                        ),
                    }
                )
                if update_routings and gw in ecu_set:
                    new_r = _copy(rdata)
                    if (
                        new_r.get("source_bus_ref") == source_id
                        and new_r.get("target_bus_ref") != target_id
                    ):
                        new_r["source_bus_ref"] = target_id
                    elif (
                        new_r.get("target_bus_ref") == source_id
                        and new_r.get("source_bus_ref") != target_id
                    ):
                        new_r["target_bus_ref"] = target_id
                    batch_rows.append(
                        {
                            "id": row["id"],
                            "kind": "signal_routings",
                            "file": row["file"],
                            "data": new_r,
                        }
                    )

    diff_text, changes = _simulate_batch_diff(session, batch_rows)
    apply_now = bool(params.get("apply", False))
    if apply_now:
        if conflicts and not bool(params.get("allow_conflicts", False)):
            raise ValueError(conflicts[0])
        state = session.call("project.batch", {"version": session.version, "rows": batch_rows})
        return {
            "applied": True,
            "source_bus_id": source_id,
            "target_bus_id": target_id,
            "ecu_ids": ecu_ids,
            "released_interfaces": released_interfaces,
            "allocated_interfaces": allocated_interfaces,
            "affected_bindings": affected_bindings,
            "affected_routings": affected_routings,
            "conflicts": conflicts,
            "changes": changes,
            "diff": diff_text,
            "state": state,
        }

    return {
        "applied": False,
        "source_bus_id": source_id,
        "target_bus_id": target_id,
        "ecu_ids": ecu_ids,
        "released_interfaces": released_interfaces,
        "allocated_interfaces": allocated_interfaces,
        "affected_bindings": affected_bindings,
        "affected_routings": affected_routings,
        "conflicts": conflicts,
        "changes": changes,
        "diff": diff_text,
    }
