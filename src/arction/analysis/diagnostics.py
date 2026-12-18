"""Offline UDS diagnostic matrix and request/response path analysis (NET10, ADR 0047).

Strictly offline static modeling and validation only: never opens vehicle
network sockets or transmits live diagnostic requests (NET10-AC3).
"""

from __future__ import annotations

from collections import defaultdict
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from arction.core.graph import ArchitectureGraph


def _bus_connects_pair(graph: ArchitectureGraph, bus_id: str, ecu_a: str, ecu_b: str) -> bool:
    bus = graph.buses.get(bus_id)
    if bus is None:
        return False
    nodes = set(bus.nodes)
    return ecu_a in nodes and ecu_b in nodes


def _resolve_chain_hops(
    graph: ArchitectureGraph,
    ecu_sequence: list[str],
    bus_refs: list[str],
) -> tuple[list[dict[str, Any]], list[str]]:
    """Verify ECU-to-ECU diagnostic hops against declared bus_refs."""
    hops: list[dict[str, Any]] = []
    missing_hops: list[str] = []
    if len(ecu_sequence) < 2:
        return hops, missing_hops

    for idx in range(len(ecu_sequence) - 1):
        src = ecu_sequence[idx]
        dst = ecu_sequence[idx + 1]
        matched_bus: str | None = None
        if idx < len(bus_refs) and _bus_connects_pair(graph, bus_refs[idx], src, dst):
            matched_bus = bus_refs[idx]
        else:
            for bid in bus_refs:
                if _bus_connects_pair(graph, bid, src, dst):
                    matched_bus = bid
                    break
        if matched_bus is None and bus_refs:
            # Accept explicit bus reference when topology nodes aren't exhaustively listed,
            # only flagging if bus_refs is empty or if bus has nodes and excludes endpoints.
            cand = graph.buses.get(bus_refs[min(idx, len(bus_refs) - 1)])
            if cand is not None and not cand.nodes:
                matched_bus = cand.id
        hops.append(
            {
                "from_ecu": src,
                "to_ecu": dst,
                "bus_ref": matched_bus,
                "connected": matched_bus is not None,
            }
        )
        if matched_bus is None:
            missing_hops.append(f"{src} -> {dst}")
    return hops, missing_hops


def analyze_diagnostics(graph: ArchitectureGraph) -> dict[str, Any]:
    """Analyze offline UDS DiagnosticServices and DiagnosticPaths (DRC-DIAG-001)."""
    issues: list[dict[str, Any]] = []
    path_rows: list[dict[str, Any]] = []

    # Track (transport, bus_scope, address) -> list of (path_id, target_ecu_ref, role)
    tx_addr_owners: dict[tuple[str, str], list[tuple[str, str]]] = defaultdict(list)
    rx_addr_owners: dict[tuple[str, str], list[tuple[str, str]]] = defaultdict(list)

    for dp in graph.sorted_values(graph.diagnostic_paths):
        req_chain = [dp.requester_ecu_ref, *dp.gateway_ecu_refs, dp.target_ecu_ref]
        resp_chain = list(reversed(req_chain))

        req_hops, req_missing = _resolve_chain_hops(graph, req_chain, dp.request_bus_refs)
        resp_hops, resp_missing = _resolve_chain_hops(graph, resp_chain, dp.response_bus_refs)

        tx_key = (dp.transport, dp.tx_address.upper())
        tx_addr_owners[tx_key].append((dp.id, dp.target_ecu_ref))
        if dp.rx_address:
            rx_key = (dp.transport, dp.rx_address.upper())
            rx_addr_owners[rx_key].append((dp.id, dp.target_ecu_ref))

        path_issues: list[dict[str, Any]] = []

        # 1. Missing request path
        if not dp.request_bus_refs or req_missing:
            issue = {
                "issue_type": "missing_request_path",
                "severity": "ERROR",
                "entity_id": dp.id,
                "message": (
                    f"DiagnosticPath '{dp.id}' ({dp.access_kind}) lacks a valid request path "
                    f"from '{dp.requester_ecu_ref}' to '{dp.target_ecu_ref}'"
                    + (f" (broken hops: {', '.join(req_missing)})" if req_missing else "")
                    + "."
                ),
            }
            issues.append(issue)
            path_issues.append(issue)

        # 2. Missing return / response path (NET10-AC2)
        if dp.rx_address is None or not dp.response_bus_refs or resp_missing:
            reasons: list[str] = []
            if dp.rx_address is None:
                reasons.append("missing rx_address")
            if not dp.response_bus_refs:
                reasons.append("empty response_bus_refs")
            elif resp_missing:
                reasons.append(f"disconnected return hops ({', '.join(resp_missing)})")
            issue = {
                "issue_type": "missing_return_path",
                "severity": "ERROR",
                "entity_id": dp.id,
                "message": (
                    f"DiagnosticPath '{dp.id}' ({dp.access_kind} -> '{dp.target_ecu_ref}') "
                    f"has no valid return/response path: {'; '.join(reasons)}."
                ),
            }
            issues.append(issue)
            path_issues.append(issue)

        # 3. Same-path TX/RX address collision
        if dp.rx_address is not None and dp.tx_address.upper() == dp.rx_address.upper():
            issue = {
                "issue_type": "address_conflict",
                "severity": "ERROR",
                "entity_id": dp.id,
                "message": (
                    f"DiagnosticPath '{dp.id}' uses identical tx_address and rx_address "
                    f"('{dp.tx_address}')."
                ),
            }
            issues.append(issue)
            path_issues.append(issue)

        # 4. Required session and security authorization checks (NET10-AC2)
        allowed_sessions = set(dp.allowed_sessions)
        service_checks: list[dict[str, Any]] = []
        for uds_id in dp.service_refs:
            svc = graph.diagnostic_services.get(uds_id)
            if svc is None:
                continue
            missing_sessions = [s for s in svc.required_sessions if s not in allowed_sessions]
            sec_insufficient = dp.authorized_security_level < svc.required_security_level
            is_clear_dtc = svc.sid == 0x14

            if missing_sessions:
                issue = {
                    "issue_type": "missing_required_session",
                    "severity": "ERROR",
                    "entity_id": dp.id,
                    "service_id": svc.id,
                    "sid": f"0x{svc.sid:02X}",
                    "message": (
                        f"DiagnosticPath '{dp.id}' invokes UDS service '{svc.id}' "
                        f"(SID 0x{svc.sid:02X} {svc.name}) without required session(s): "
                        f"{', '.join(missing_sessions)} "
                        f"(allowed: {', '.join(dp.allowed_sessions)})."
                    ),
                }
                issues.append(issue)
                path_issues.append(issue)

            if sec_insufficient or (
                is_clear_dtc
                and dp.authorized_security_level <= 0
                and svc.required_security_level > 0
            ):
                issue = {
                    "issue_type": (
                        "unauthorized_dtc_clear" if is_clear_dtc else "insufficient_security_level"
                    ),
                    "severity": "ERROR",
                    "entity_id": dp.id,
                    "service_id": svc.id,
                    "sid": f"0x{svc.sid:02X}",
                    "message": (
                        f"DiagnosticPath '{dp.id}' attempts unauthorized "
                        + ("DTC clear (SID 0x14) " if is_clear_dtc else f"UDS service '{svc.id}' ")
                        + f"with authorized_security_level={dp.authorized_security_level} "
                        f"< required_security_level={svc.required_security_level}."
                    ),
                }
                issues.append(issue)
                path_issues.append(issue)

            service_checks.append(
                {
                    "service_id": svc.id,
                    "name": svc.name,
                    "sid": f"0x{svc.sid:02X}",
                    "required_sessions": list(svc.required_sessions),
                    "required_security_level": svc.required_security_level,
                    "session_ok": not missing_sessions,
                    "security_ok": not sec_insufficient,
                }
            )

        path_rows.append(
            {
                "id": dp.id,
                "name": dp.name,
                "access_kind": dp.access_kind,
                "requester_ecu_ref": dp.requester_ecu_ref,
                "target_ecu_ref": dp.target_ecu_ref,
                "gateway_ecu_refs": list(dp.gateway_ecu_refs),
                "transport": dp.transport,
                "tx_address": dp.tx_address,
                "rx_address": dp.rx_address,
                "request_bus_refs": list(dp.request_bus_refs),
                "response_bus_refs": list(dp.response_bus_refs),
                "request_hops": req_hops,
                "response_hops": resp_hops,
                "allowed_sessions": list(dp.allowed_sessions),
                "authorized_security_level": dp.authorized_security_level,
                "services": service_checks,
                "issue_count": len(path_issues),
            }
        )

    # 5. Cross-path conflicting addresses (NET10-AC2)
    for role, table in (("tx_address", tx_addr_owners), ("rx_address", rx_addr_owners)):
        for (transport, addr), entries in sorted(table.items()):
            distinct_targets = {t for _, t in entries}
            if len(entries) > 1 and len(distinct_targets) > 1:
                path_ids = [pid for pid, _ in entries]
                for pid, tgt in entries:
                    others = [o for o in path_ids if o != pid]
                    issues.append(
                        {
                            "issue_type": "address_conflict",
                            "severity": "ERROR",
                            "entity_id": pid,
                            "address": addr,
                            "transport": transport,
                            "message": (
                                f"Conflicting {transport} {role} '{addr}' on DiagnosticPath "
                                f"'{pid}' (target='{tgt}') collides with {', '.join(others)}."
                            ),
                        }
                    )

    services_out = [
        {
            "id": svc.id,
            "name": svc.name,
            "sid": f"0x{svc.sid:02X}",
            "required_sessions": list(svc.required_sessions),
            "required_security_level": svc.required_security_level,
            "did_refs": list(svc.did_refs),
            "dtc_refs": list(svc.dtc_refs),
            "timeout_p2_ms": svc.timeout_p2_ms,
            "timeout_p2_star_ms": svc.timeout_p2_star_ms,
        }
        for svc in graph.sorted_values(graph.diagnostic_services)
    ]

    targets_by_access: dict[str, list[str]] = defaultdict(list)
    for row in path_rows:
        targets_by_access[row["target_ecu_ref"]].append(row["access_kind"])

    return {
        "offline_only": True,
        "services": services_out,
        "paths": path_rows,
        "issues": issues,
        "summary": {
            "service_count": len(services_out),
            "path_count": len(path_rows),
            "local_path_count": sum(1 for p in path_rows if p["access_kind"] == "local"),
            "remote_path_count": sum(1 for p in path_rows if p["access_kind"] == "remote"),
            "dual_access_targets": sorted(
                t
                for t, kinds in targets_by_access.items()
                if "local" in kinds and "remote" in kinds
            ),
            "issue_count": len(issues),
        },
    }
