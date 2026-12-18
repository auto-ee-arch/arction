"""Offline ISO/SAE 21434 cybersecurity & IDPS traceability analysis (SEC01, ADR 0047).

Strictly separated from ISO 26262 functional safety (`safety/` / `ASIL`).
Explicitly rejects counting AUTOSAR E2E CRC/Counter checks as cryptographic
sender authentication (SEC01-AC4).
"""

from __future__ import annotations

from collections import defaultdict
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from arction.core.graph import ArchitectureGraph

_CRYPTO_AUTH_CONTROL_TYPES = frozenset({"authentication", "mac", "encryption"})


def _zones_for_entity(graph: ArchitectureGraph, entity_id: str) -> set[str]:
    zones: set[str] = set()
    for zone in graph.security_zones.values():
        if entity_id in zone.ecu_refs or entity_id in zone.bus_refs:
            zones.add(zone.id)
    return zones


def _rule_matches_flow(
    rule_protocol: str,
    rule_port: str | None,
    flow_protocol: str,
    flow_port: str | None,
) -> bool:
    proto_ok = (
        rule_protocol.lower() in {"*", "any"}
        or not flow_protocol
        or rule_protocol.lower() == flow_protocol.lower()
    )
    if not proto_ok:
        return False
    if rule_port is None or rule_port in {"*", "any"}:
        return True
    return flow_port is not None and rule_port.lower() == flow_port.lower()


def analyze_cybersecurity(
    graph: ArchitectureGraph,
    *,
    disconnected_upload_flows: list[str] | None = None,
) -> dict[str, Any]:
    """Run offline ISO/SAE 21434 zone/policy, authentication, and IDPS traceability checks."""
    issues: list[dict[str, Any]] = []
    disconnected_set = set(disconnected_upload_flows or [])

    # 1. Conflicting access rules at identical scope + priority (SEC01-AC2)
    rule_buckets: dict[tuple[str, str, str, str, int], list[str]] = defaultdict(list)
    for rule in graph.sorted_values(graph.access_rules):
        key = (
            rule.source_zone_ref,
            rule.target_zone_ref,
            rule.protocol.lower(),
            (rule.port_or_can_id or "*").lower(),
            rule.priority,
        )
        rule_buckets[key].append(rule.id)

    for key, rule_ids in sorted(rule_buckets.items()):
        if len(rule_ids) < 2:
            continue
        actions = {graph.access_rules[rid].action for rid in rule_ids}
        if len(actions) > 1:
            for rid in rule_ids:
                others = [o for o in rule_ids if o != rid]
                issues.append(
                    {
                        "issue_type": "conflicting_access_rules",
                        "severity": "ERROR",
                        "entity_id": rid,
                        "conflicting_rules": others,
                        "message": (
                            f"SecurityAccessRule '{rid}' ({graph.access_rules[rid].action}) "
                            f"conflicts at priority {key[4]} with {', '.join(others)} "
                            f"for {key[0]} -> {key[1]} ({key[2]}/{key[3]})."
                        ),
                    }
                )

    # 2. Cross-zone data flow policy check & E2E != authentication check (SEC01-AC2, SEC01-AC4)
    flow_rows: list[dict[str, Any]] = []
    for dflow in graph.sorted_values(graph.security_data_flows):
        src_zones = _zones_for_entity(graph, dflow.source_ref)
        dst_zones = _zones_for_entity(graph, dflow.target_ref)
        cross_zone_pairs = [
            (sz, dz) for sz in sorted(src_zones) for dz in sorted(dst_zones) if sz != dz
        ]
        matched_rules: list[str] = []
        unpolicied_pairs: list[tuple[str, str]] = []

        for sz, dz in cross_zone_pairs:
            matches = [
                r
                for r in graph.sorted_values(graph.access_rules)
                if r.source_zone_ref == sz
                and r.target_zone_ref == dz
                and _rule_matches_flow(
                    r.protocol, r.port_or_can_id, dflow.protocol, dflow.port_or_can_id
                )
            ]
            if not matches:
                unpolicied_pairs.append((sz, dz))
                issues.append(
                    {
                        "issue_type": "unpolicied_cross_zone_flow",
                        "severity": "ERROR",
                        "entity_id": dflow.id,
                        "source_zone": sz,
                        "target_zone": dz,
                        "message": (
                            f"Cross-zone SecurityDataFlow '{dflow.id}' ({dflow.source_ref} "
                            f"[{sz}] -> {dflow.target_ref} [{dz}]) has no governing "
                            "SecurityAccessRule."
                        ),
                    }
                )
            else:
                matched_rules.extend(r.id for r in matches)

        # SEC01-AC4: E2E CRC/Counter checks MUST NOT count as cryptographic authentication
        crypto_auth_controls = [
            cid
            for cid in dflow.auth_control_refs
            if cid in graph.security_controls
            and graph.security_controls[cid].control_type in _CRYPTO_AUTH_CONTROL_TYPES
        ]
        needs_authenticity = any(
            "authenticity" in graph.cyber_assets[aid].security_properties
            for aid in dflow.asset_refs
            if aid in graph.cyber_assets
        )
        e2e_misused = dflow.e2e_only and not crypto_auth_controls
        if e2e_misused:
            issues.append(
                {
                    "issue_type": "e2e_not_authentication",
                    "severity": "ERROR",
                    "entity_id": dflow.id,
                    "message": (
                        f"SecurityDataFlow '{dflow.id}' relies only on AUTOSAR E2E CRC/Counter "
                        "(e2e_only=true). E2E guards against random faults and MUST NOT be "
                        "counted as cryptographic cybersecurity authentication; bind a MAC, "
                        "authentication, or encryption SecurityControl."
                    ),
                }
            )
        elif needs_authenticity and not crypto_auth_controls:
            issues.append(
                {
                    "issue_type": "missing_authentication_control",
                    "severity": "ERROR",
                    "entity_id": dflow.id,
                    "message": (
                        f"SecurityDataFlow '{dflow.id}' carries authenticity-sensitive cyber "
                        "asset(s) without a cryptographic authentication/MAC SecurityControl."
                    ),
                }
            )

        flow_rows.append(
            {
                "id": dflow.id,
                "name": dflow.name,
                "source_ref": dflow.source_ref,
                "target_ref": dflow.target_ref,
                "source_zones": sorted(src_zones),
                "target_zones": sorted(dst_zones),
                "cross_zone": bool(cross_zone_pairs),
                "matched_rule_refs": sorted(set(matched_rules)),
                "unpolicied_pairs": [
                    {"source_zone": s, "target_zone": d} for s, d in unpolicied_pairs
                ],
                "crypto_authenticated": bool(crypto_auth_controls),
                "e2e_only": dflow.e2e_only,
                "asset_refs": list(dflow.asset_refs),
            }
        )

    # 3. IDPS end-to-end traceability & upload disconnect impact (SEC01-AC1, AC2, AC3)
    idps_reports: list[dict[str, Any]] = []
    for idps in graph.sorted_values(graph.idps_pipelines):
        event_flows = [
            graph.security_data_flows[fid]
            for fid in idps.event_flow_refs
            if fid in graph.security_data_flows
        ]
        upload_flows = [
            graph.security_data_flows[fid]
            for fid in idps.upload_flow_refs
            if fid in graph.security_data_flows
        ]

        # Check missing correlator / event receiver (SEC01-AC2)
        if idps.correlator_ecu_ref is None:
            issues.append(
                {
                    "issue_type": "missing_idps_receiver",
                    "severity": "ERROR",
                    "entity_id": idps.id,
                    "message": (
                        f"IdpsPipeline '{idps.id}' has no correlator_ecu_ref "
                        "(missing event receiver)."
                    ),
                }
            )

        sensor_traces: list[dict[str, Any]] = []
        for sensor in idps.sensor_ecu_refs:
            to_correlator = [
                f.id
                for f in event_flows
                if f.source_ref == sensor and f.target_ref == idps.correlator_ecu_ref
            ]
            if not to_correlator:
                issues.append(
                    {
                        "issue_type": "missing_idps_receiver",
                        "severity": "ERROR",
                        "entity_id": idps.id,
                        "sensor_ecu_ref": sensor,
                        "message": (
                            f"IdpsPipeline '{idps.id}' sensor '{sensor}' has no event flow "
                            f"reaching correlator '{idps.correlator_ecu_ref}'."
                        ),
                    }
                )
            active_uploads = [
                f.id
                for f in upload_flows
                if f.id not in disconnected_set
                and f.source_ref == idps.correlator_ecu_ref
                and f.target_ref == idps.upload_ecu_ref
            ]
            sensor_traces.append(
                {
                    "sensor_ecu_ref": sensor,
                    "event_flow_refs": to_correlator,
                    "correlator_ecu_ref": idps.correlator_ecu_ref,
                    "upload_flow_refs": active_uploads,
                    "upload_ecu_ref": idps.upload_ecu_ref,
                    "reaches_correlator": bool(to_correlator),
                    "reaches_upload": bool(to_correlator) and bool(active_uploads),
                }
            )

        active_upload_flows = [
            f.id
            for f in upload_flows
            if f.id not in disconnected_set
            and f.source_ref == idps.correlator_ecu_ref
            and f.target_ref == idps.upload_ecu_ref
        ]
        if idps.upload_ecu_ref is None or not active_upload_flows:
            issues.append(
                {
                    "issue_type": "missing_idps_upload_path",
                    "severity": "ERROR",
                    "entity_id": idps.id,
                    "message": (
                        f"IdpsPipeline '{idps.id}' has no active upload path from "
                        f"'{idps.correlator_ecu_ref}' to upload endpoint '{idps.upload_ecu_ref}'."
                    ),
                }
            )

        # Compute upload-disconnect impact (SEC01-AC3): what breaks if upload path is severed
        related_assets: set[str] = set(idps.asset_refs)
        for f in (*event_flows, *upload_flows):
            related_assets.update(f.asset_refs)
        related_threats = {
            th.id
            for th in graph.threat_scenarios.values()
            if any(a in related_assets for a in th.asset_refs)
        }
        related_goals = {
            g.id
            for g in graph.cybersecurity_goals.values()
            if any(t in related_threats for t in g.threat_refs)
        }
        impacted_objects = sorted(
            {
                idps.id,
                *idps.sensor_ecu_refs,
                *([] if idps.correlator_ecu_ref is None else [idps.correlator_ecu_ref]),
                *([] if idps.upload_ecu_ref is None else [idps.upload_ecu_ref]),
                *related_assets,
                *related_goals,
            }
        )

        idps_reports.append(
            {
                "id": idps.id,
                "name": idps.name,
                "sensor_ecu_refs": list(idps.sensor_ecu_refs),
                "correlator_ecu_ref": idps.correlator_ecu_ref,
                "upload_ecu_ref": idps.upload_ecu_ref,
                "event_flow_refs": list(idps.event_flow_refs),
                "upload_flow_refs": list(idps.upload_flow_refs),
                "sensor_traces": sensor_traces,
                "all_sensors_traced_end_to_end": bool(sensor_traces)
                and all(t["reaches_upload"] for t in sensor_traces),
                "upload_disconnect_impact": {
                    "disconnected_upload_flows": list(idps.upload_flow_refs),
                    "impacted_sensors": list(idps.sensor_ecu_refs),
                    "impacted_assets": sorted(related_assets),
                    "impacted_goals": sorted(related_goals),
                    "impacted_objects": impacted_objects,
                },
            }
        )

    return {
        "standard": "ISO/SAE 21434",
        "isolated_from_iso26262_safety": True,
        "zones": [
            {
                "id": z.id,
                "name": z.name,
                "trust_level": z.trust_level,
                "ecu_refs": list(z.ecu_refs),
                "bus_refs": list(z.bus_refs),
            }
            for z in graph.sorted_values(graph.security_zones)
        ],
        "trust_boundaries": [
            {
                "id": b.id,
                "name": b.name,
                "zone_a_ref": b.zone_a_ref,
                "zone_b_ref": b.zone_b_ref,
                "gateway_ecu_refs": list(b.gateway_ecu_refs),
            }
            for b in graph.sorted_values(graph.trust_boundaries)
        ],
        "access_rules": [
            {
                "id": r.id,
                "name": r.name,
                "source_zone_ref": r.source_zone_ref,
                "target_zone_ref": r.target_zone_ref,
                "protocol": r.protocol,
                "port_or_can_id": r.port_or_can_id,
                "action": r.action,
                "priority": r.priority,
                "boundary_ref": r.boundary_ref,
            }
            for r in graph.sorted_values(graph.access_rules)
        ],
        "cyber_assets": [
            {
                "id": a.id,
                "name": a.name,
                "cal_level": a.cal_level,
                "security_properties": list(a.security_properties),
                "target_entity_refs": list(a.target_entity_refs),
            }
            for a in graph.sorted_values(graph.cyber_assets)
        ],
        "data_flows": flow_rows,
        "threat_scenarios": [
            {
                "id": t.id,
                "name": t.name,
                "attack_vector": t.attack_vector,
                "risk_level": t.risk_level,
                "cal_level": t.cal_level,
                "asset_refs": list(t.asset_refs),
            }
            for t in graph.sorted_values(graph.threat_scenarios)
        ],
        "cybersecurity_goals": [
            {
                "id": g.id,
                "name": g.name,
                "cal_level": g.cal_level,
                "threat_refs": list(g.threat_refs),
                "control_refs": list(g.control_refs),
                "evidence_refs": list(g.evidence_refs),
            }
            for g in graph.sorted_values(graph.cybersecurity_goals)
        ],
        "security_controls": [
            {
                "id": c.id,
                "name": c.name,
                "control_type": c.control_type,
                "status": c.status,
                "protected_refs": list(c.protected_refs),
            }
            for c in graph.sorted_values(graph.security_controls)
        ],
        "idps_pipelines": idps_reports,
        "issues": issues,
        "summary": {
            "zone_count": len(graph.security_zones),
            "boundary_count": len(graph.trust_boundaries),
            "rule_count": len(graph.access_rules),
            "asset_count": len(graph.cyber_assets),
            "flow_count": len(flow_rows),
            "threat_count": len(graph.threat_scenarios),
            "goal_count": len(graph.cybersecurity_goals),
            "control_count": len(graph.security_controls),
            "idps_count": len(idps_reports),
            "issue_count": len(issues),
        },
    }
