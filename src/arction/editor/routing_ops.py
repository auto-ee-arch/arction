"""Gateway routing path suggestions, gateway-outage isolation, and batch I/O allocation."""

from __future__ import annotations

import json
import re
from typing import TYPE_CHECKING

from arction.analysis.architecture_resources import preview_io
from arction.core.graph import ArchitectureGraph
from arction.editor.documents import Record
from arction.editor.quickfix import _simulate_batch_diff
from arction.schema.architecture_resources import ChannelType, HardwareChannel, IOAllocation
from arction.schema.common import parse_port_ref

if TYPE_CHECKING:
    from arction.editor.session import ProjectSession

_SLUG_RE = re.compile(r"[^a-z0-9_]+")


def _copy(data: Record) -> Record:
    return json.loads(json.dumps(data, ensure_ascii=False))  # type: ignore[no-any-return]


def _slug(text: str) -> str:
    cleaned = _SLUG_RE.sub("_", text.strip().lower()).strip("_")
    return cleaned if cleaned and not cleaned[0].isdigit() else f"x_{cleaned or 'item'}"


def _unique_id(prefix: str, base: str, used: set[str]) -> str:
    candidate = f"{prefix}:{base}"
    idx = 2
    while candidate in used:
        candidate = f"{prefix}:{base}_{idx}"
        idx += 1
    used.add(candidate)
    return candidate


def _next_can_id(session: ProjectSession, bus_id: str, bus_type: str) -> int:
    used_ids: set[int] = set()
    frames_by_id = {r["id"]: r["data"] for r in session.rows if r["kind"] == "frames"}
    for r in session.rows:
        if r["kind"] == "communication_bindings":
            fb = r["data"].get("frame_binding")
            if isinstance(fb, dict) and fb.get("bus_ref") == bus_id:
                frm = frames_by_id.get(str(fb.get("frame_ref", "")))
                if frm is not None and isinstance(frm.get("can_id"), int):
                    used_ids.add(int(frm["can_id"]))
    start = 1 if bus_type == "LIN" else 0x200
    limit = 0x3F if bus_type == "LIN" else 0x7FF
    cid = start
    while cid in used_ids and cid <= limit:
        cid += 1
    return cid


def suggest_routing_paths(session: ProjectSession, params: Record) -> Record:
    """Propose multi-bus gateway routes and target frame bindings for a signal (NET07-AC1)."""
    signal_id = str(params.get("signal_id") or "")
    sig_row = next(
        (r for r in session.rows if r["kind"] == "signals" and r["id"] == signal_id), None
    )
    if sig_row is None:
        raise ValueError(f"Unknown signal '{signal_id}'.")

    buses_by_id = {r["id"]: r for r in session.rows if r["kind"] == "networks"}
    ecus_by_id = {r["id"]: r for r in session.rows if r["kind"] == "ecus"}
    frames_by_id = {r["id"]: r for r in session.rows if r["kind"] == "frames"}

    # Locate source bus/frame carrying this signal
    source_bus_id = str(params.get("source_bus_id") or "")
    source_frame_id = str(params.get("source_frame_id") or "")
    sig_frames = {
        fid
        for fid, frow in frames_by_id.items()
        if any(
            isinstance(m, dict) and m.get("signal_ref") == signal_id
            for m in (frow["data"].get("signals") or [])
        )
    }
    if not source_bus_id:
        for row in session.rows:
            if row["kind"] == "communication_bindings":
                fb = row["data"].get("frame_binding")
                if isinstance(fb, dict) and fb.get("frame_ref") in sig_frames:
                    source_bus_id = str(fb.get("bus_ref", ""))
                    source_frame_id = str(fb.get("frame_ref", ""))
                    break
    if not source_bus_id or source_bus_id not in buses_by_id:
        raise ValueError(
            f"Could not determine a source bus carrying '{signal_id}'. Specify source_bus_id."
        )

    # Determine target buses from explicit param or consumer ECU buses
    raw_targets = params.get("target_bus_ids")
    if isinstance(raw_targets, list) and raw_targets:
        target_bus_ids = [str(b) for b in raw_targets if str(b) != source_bus_id]
    else:
        comp_consumers = {
            r["id"]
            for r in session.rows
            if r["kind"] == "logical_components"
            and any(
                isinstance(p, dict) and p.get("interface_ref") == signal_id
                for p in (r["data"].get("inputs") or [])
            )
        }
        consumer_ecus = {
            str(r["data"].get("ecu_ref"))
            for r in session.rows
            if r["kind"] == "software_allocations"
            and r["data"].get("component_ref") in comp_consumers
        }
        target_bus_ids = sorted(
            bid
            for bid, brow in buses_by_id.items()
            if bid != source_bus_id
            and (set(brow["data"].get("nodes") or []) & consumer_ecus)
        )

    if not target_bus_ids:
        raise ValueError("No target buses found for routing suggestion.")

    src_nodes = set(buses_by_id[source_bus_id]["data"].get("nodes") or [])
    preferred_gw = str(params.get("gateway_ecu_id") or "")
    used_ids = set(session.reserved_ids())

    frame_file = next(
        (r["file"] for r in session.rows if r["kind"] == "frames"), "interfaces/frames.yaml"
    )
    bind_file = next(
        (r["file"] for r in session.rows if r["kind"] == "communication_bindings"),
        "deployment/communication_bindings.yaml",
    )
    route_file = next(
        (r["file"] for r in session.rows if r["kind"] == "signal_routings"),
        "deployment/signal_routings.yaml",
    )

    sig_len = int(sig_row["data"].get("bit_length", 8))
    sig_slug = _slug(signal_id.removeprefix("sig:"))
    src_cycle = (
        frames_by_id[source_frame_id]["data"].get("cycle_time_ms")
        if source_frame_id in frames_by_id
        else 20
    ) or 20

    suggestions: list[Record] = []
    batch_rows: list[Record] = []
    warnings: list[str] = []

    for tgt_bus_id in target_bus_ids:
        tgt_row = buses_by_id.get(tgt_bus_id)
        if tgt_row is None:
            warnings.append(f"Unknown target bus '{tgt_bus_id}' skipped.")
            continue
        tgt_nodes = set(tgt_row["data"].get("nodes") or [])
        shared_ecus = sorted(src_nodes & tgt_nodes)
        if preferred_gw and preferred_gw in shared_ecus:
            gw_id = preferred_gw
        else:
            # Prefer CENTRAL_COMPUTE / DOMAIN / ZONAL ECU as gateway
            gw_id = ""
            for cand in shared_ecus:
                etype = str(ecus_by_id.get(cand, {}).get("data", {}).get("ecu_type", ""))
                if etype in {"CENTRAL_COMPUTE", "DOMAIN", "ZONAL"}:
                    gw_id = cand
                    break
            if not gw_id and shared_ecus:
                gw_id = shared_ecus[0]
        if not gw_id:
            warnings.append(
                f"No shared gateway ECU connects '{source_bus_id}' and '{tgt_bus_id}'."
            )
            continue

        tgt_bus_type = str(tgt_row["data"].get("bus_type", "CAN"))
        rx_ecus = sorted(n for n in tgt_nodes if n != gw_id)
        bus_slug = _slug(tgt_bus_id.removeprefix("bus:"))

        target_frame_id: str | None = None
        binding_id: str | None = None
        if tgt_bus_type in {"CAN", "CAN_FD", "LIN"}:
            target_frame_id = _unique_id("frm", f"gw_{sig_slug}_{bus_slug}", used_ids)
            dlc = max(1, (sig_len + 7) // 8)
            sig_name = sig_row["data"].get("name", sig_slug)
            bus_name = tgt_row["data"].get("name", bus_slug)
            frame_payload: Record = {
                "id": target_frame_id,
                "name": f"GW_{sig_name}_{bus_name}",
                "bus_type": tgt_bus_type,
                "can_id": _next_can_id(session, tgt_bus_id, tgt_bus_type),
                "is_fd": tgt_bus_type == "CAN_FD",
                "dlc": dlc,
                "send_type": "cyclic",
                "cycle_time_ms": float(params.get("target_cycle_time_ms") or src_cycle),
                "signals": [
                    {"signal_ref": signal_id, "start_bit": 0, "byte_order": "intel"}
                ],
            }
            batch_rows.append(
                {"create": True, "kind": "frames", "file": frame_file, "data": frame_payload}
            )
            binding_id = _unique_id("bind", f"gw_{sig_slug}_{bus_slug}", used_ids)
            bind_payload: Record = {
                "id": binding_id,
                "name": f"GW {signal_id} on {tgt_bus_id}",
                "frame_binding": {
                    "frame_ref": target_frame_id,
                    "bus_ref": tgt_bus_id,
                    "tx_ecu_ref": gw_id,
                    "rx_ecu_refs": rx_ecus,
                },
            }
            batch_rows.append(
                {
                    "create": True,
                    "kind": "communication_bindings",
                    "file": bind_file,
                    "data": bind_payload,
                }
            )

        route_id = _unique_id("route", f"{sig_slug}_to_{bus_slug}", used_ids)
        route_payload: Record = {
            "id": route_id,
            "name": f"Route {signal_id} -> {tgt_bus_id}",
            "gateway_ecu_ref": gw_id,
            "source_bus_ref": source_bus_id,
            "target_bus_ref": tgt_bus_id,
            "signal_ref": signal_id,
            **({"frame_ref": source_frame_id} if source_frame_id else {}),
            **({"target_frame_ref": target_frame_id} if target_frame_id else {}),
            "latency_ms": float(params.get("gateway_delay_ms", 2.0)),
        }
        schema_ver = str(session.rows[0]["data"].get("schema_version", "1.0"))
        if schema_ver != "1.2":
            route_payload["target_cycle_time_ms"] = float(
                params.get("target_cycle_time_ms") or src_cycle
            )
            route_payload["e2e_mode"] = str(params.get("e2e_mode") or "terminate")
            route_payload["gateway_delay_ms"] = float(params.get("gateway_delay_ms", 2.0))
            if isinstance(params.get("conversion"), str) and params["conversion"].strip():
                route_payload["conversion"] = params["conversion"].strip()
            if isinstance(params.get("timeout_ms"), (int, float)):
                route_payload["timeout_ms"] = float(params["timeout_ms"])

        batch_rows.append(
            {
                "create": True,
                "kind": "signal_routings",
                "file": route_file,
                "data": route_payload,
            }
        )
        suggestions.append(
            {
                "route_id": route_id,
                "gateway_ecu_ref": gw_id,
                "source_bus_ref": source_bus_id,
                "target_bus_ref": tgt_bus_id,
                "target_frame_ref": target_frame_id,
                "binding_id": binding_id,
                "rx_ecu_refs": rx_ecus,
            }
        )

    diff_text, changes = _simulate_batch_diff(session, batch_rows) if batch_rows else ("", [])
    result: Record = {
        "applied": False,
        "signal_id": signal_id,
        "source_bus_id": source_bus_id,
        "suggestions": suggestions,
        "warnings": warnings,
        "changes": changes,
        "diff": diff_text,
    }
    if bool(params.get("apply", False)) and batch_rows:
        state = session.call("project.batch", {"version": session.version, "rows": batch_rows})
        result["applied"] = True
        result["state"] = state
    return result


def query_without_gateway(graph: ArchitectureGraph, gateway_ecu_id: str) -> Record:
    """Analyze direct non-gateway vs gateway-dependent paths when `gateway_ecu_id` is offline."""
    if gateway_ecu_id not in graph.ecus:
        raise ValueError(f"Unknown gateway ECU '{gateway_ecu_id}'.")

    # Map signal_id -> direct non-gateway FrameBindings (tx != gw and at least one rx != gw)
    direct_bindings_by_sig: dict[str, list[Record]] = {}
    gw_routes_by_sig: dict[str, list[str]] = {}
    other_routes_by_sig: dict[str, list[str]] = {}

    for bind in graph.sorted_values(graph.comm_bindings):
        fb = bind.frame_binding
        if fb is None:
            continue
        frm = graph.frames.get(fb.frame_ref)
        if frm is None:
            continue
        if fb.tx_ecu_ref == gateway_ecu_id:
            continue
        non_gw_rx = [rx for rx in fb.rx_ecu_refs if rx != gateway_ecu_id]
        if not non_gw_rx:
            continue
        for m in frm.signals:
            direct_bindings_by_sig.setdefault(m.signal_ref, []).append(
                {
                    "binding_id": bind.id,
                    "bus_ref": fb.bus_ref,
                    "frame_ref": fb.frame_ref,
                    "tx_ecu_ref": fb.tx_ecu_ref,
                    "rx_ecu_refs": non_gw_rx,
                }
            )

    for route in graph.sorted_values(graph.routings):
        sigs: list[str] = []
        if route.signal_ref is not None:
            sigs.append(route.signal_ref)
        elif route.frame_ref is not None and route.frame_ref in graph.frames:
            sigs.extend(m.signal_ref for m in graph.frames[route.frame_ref].signals)
        for sid in sigs:
            if route.gateway_ecu_ref == gateway_ecu_id:
                gw_routes_by_sig.setdefault(sid, []).append(route.id)
            else:
                other_routes_by_sig.setdefault(sid, []).append(route.id)

    gateway_dependent: list[Record] = []
    direct_unaffected: list[Record] = []
    other_dependencies: list[Record] = []

    for chain in graph.sorted_values(graph.chains):
        chain_gw_routes: list[str] = []
        chain_direct_links: list[Record] = []
        chain_other_deps: list[str] = []
        touches_gw_directly = False

        for step in chain.steps:
            src_c, _, _ = parse_port_ref(step.from_port)
            dst_c, _, _ = parse_port_ref(step.to_port)
            src_ecus = {a.ecu_ref for a in graph.allocations_by_component.get(src_c, [])}
            dst_ecus = {a.ecu_ref for a in graph.allocations_by_component.get(dst_c, [])}
            if gateway_ecu_id in src_ecus or gateway_ecu_id in dst_ecus:
                touches_gw_directly = True
            if src_ecus and dst_ecus and (src_ecus & dst_ecus):
                continue

            # Check if a direct non-gateway binding connects src_ecus -> dst_ecus
            direct_matches = [
                b
                for b in direct_bindings_by_sig.get(step.interface, [])
                if b["tx_ecu_ref"] in src_ecus and bool(set(b["rx_ecu_refs"]) & dst_ecus)
            ]
            if direct_matches:
                chain_direct_links.extend(direct_matches)
            else:
                rids = gw_routes_by_sig.get(step.interface, [])
                if rids:
                    chain_gw_routes.extend(rids)
                else:
                    other_rids = other_routes_by_sig.get(step.interface, [])
                    if other_rids:
                        chain_other_deps.extend(other_rids)
                    elif step.interface.startswith("svc:"):
                        # Service via Ethernet switch hosted on gateway
                        if any(
                            b.service_binding is not None
                            and b.service_binding.service_ref == step.interface
                            and (
                                b.service_binding.provider_ecu_ref == gateway_ecu_id
                                or gateway_ecu_id in b.service_binding.consumer_ecu_refs
                            )
                            for b in graph.comm_bindings.values()
                        ):
                            touches_gw_directly = True
                        else:
                            chain_other_deps.append(step.interface)

        entry: Record = {
            "chain_id": chain.id,
            "chain_name": chain.name,
            "asil": chain.asil.value,
            "gateway_routes": sorted(set(chain_gw_routes)),
            "direct_links": chain_direct_links,
            "other_dependencies": sorted(set(chain_other_deps)),
        }
        if chain_gw_routes or touches_gw_directly:
            gateway_dependent.append(entry)
        elif chain_direct_links:
            direct_unaffected.append(entry)
        else:
            other_dependencies.append(entry)

    return {
        "gateway_ecu_id": gateway_ecu_id,
        "gateway_dependent": gateway_dependent,
        "direct_unaffected": direct_unaffected,
        "other_dependencies": other_dependencies,
        "summary": {
            "gateway_dependent_count": len(gateway_dependent),
            "direct_unaffected_count": len(direct_unaffected),
            "other_dependencies_count": len(other_dependencies),
        },
    }


def batch_io_allocate(session: ProjectSession, params: Record) -> Record:
    """Preview or atomically apply batch hardware I/O allocations with electrical validation."""
    raw_items = params.get("allocations")
    if not isinstance(raw_items, list) or not raw_items:
        raise ValueError("Provide a non-empty 'allocations' list.")

    io_file = str(
        params.get("file")
        or next(
            (r["file"] for r in session.rows if r["kind"] == "io_allocations"),
            "deployment/io_allocations.yaml",
        )
    )
    used_ids = set(session.reserved_ids())

    # Build current channels & allocations from session rows for electrical preview
    channels_by_ecu: dict[str, list[HardwareChannel]] = {}
    for r in session.rows:
        if r["kind"] == "ecus":
            chs = [
                HardwareChannel.model_validate(ch)
                for ch in (r["data"].get("hardware_channels") or [])
                if isinstance(ch, dict)
            ]
            if chs:
                channels_by_ecu[r["id"]] = chs

    existing_allocs = [
        IOAllocation.model_validate(r["data"])
        for r in session.rows
        if r["kind"] == "io_allocations"
    ]
    existing_by_id = {r["id"]: r for r in session.rows if r["kind"] == "io_allocations"}

    proposed_models: list[IOAllocation] = []
    batch_rows: list[Record] = []

    for idx, raw in enumerate(raw_items):
        if not isinstance(raw, dict):
            raise ValueError(f"Allocation item {idx} must be an object.")
        payload = _copy(raw)
        if not payload.get("id"):
            port_slug = _slug(str(payload.get("port_ref", f"io_{idx}")))
            payload["id"] = _unique_id("alloc", port_slug, used_ids)
        if isinstance(payload.get("channel_type"), str):
            payload["channel_type"] = ChannelType(payload["channel_type"]).value
        model = IOAllocation.model_validate(payload)
        proposed_models.append(model)
        if model.id in existing_by_id:
            batch_rows.append(
                {
                    "id": model.id,
                    "kind": "io_allocations",
                    "file": existing_by_id[model.id]["file"],
                    "data": payload,
                }
            )
        else:
            batch_rows.append(
                {"create": True, "kind": "io_allocations", "file": io_file, "data": payload}
            )

    findings = preview_io(channels_by_ecu, existing_allocs, proposed_models)
    finding_rows = [
        {"code": f.code, "object_id": f.object_id, "message": f.message} for f in findings
    ]
    diff_text, changes = _simulate_batch_diff(session, batch_rows)

    result: Record = {
        "applied": False,
        "count": len(proposed_models),
        "findings": finding_rows,
        "changes": changes,
        "diff": diff_text,
    }
    if bool(params.get("apply", False)):
        if finding_rows and not bool(params.get("allow_findings", False)):
            raise ValueError(f"{finding_rows[0]['code']}: {finding_rows[0]['message']}")
        state = session.call("project.batch", {"version": session.version, "rows": batch_rows})
        result["applied"] = True
        result["state"] = state
    return result
