"""Separated SOA service interface, instance, endpoint analysis & migration (NET08, ADR 0046)."""

from __future__ import annotations

from collections import defaultdict
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from arction.core.graph import ArchitectureGraph


def analyze_soa_instances(graph: ArchitectureGraph) -> dict[str, Any]:
    """Validate SOA ServiceInstance / ServiceEndpoint deployments and detect DRC-NET-010 issues."""
    issues: list[dict[str, Any]] = []
    instances_by_service: dict[str, list[dict[str, Any]]] = defaultdict(list)
    # Keyed by (service_id, instance_id) to detect SOME/IP instance collisions
    seen_service_instance_keys: dict[tuple[int, int], list[str]] = defaultdict(list)

    instance_rows: list[dict[str, Any]] = []
    for svci in graph.sorted_values(graph.service_instances):
        svc = graph.services.get(svci.service_ref)
        prov_ep = graph.service_endpoints.get(svci.provider_endpoint_ref)

        if svc is not None:
            seen_service_instance_keys[(svc.service_id, svci.instance_id)].append(svci.id)

            # 1. Version mismatch check (NET08-AC2)
            if svci.major_version != svc.major_version:
                issues.append(
                    {
                        "issue_type": "version_mismatch",
                        "severity": "ERROR",
                        "entity_id": svci.id,
                        "service_ref": svc.id,
                        "message": (
                            f"ServiceInstance '{svci.id}' declares major_version="
                            f"{svci.major_version} but ServiceInterface '{svc.id}' "
                            f"declares major_version={svc.major_version}."
                        ),
                        "expected": f"{svc.major_version}.{svc.minor_version}",
                        "actual": f"{svci.major_version}.{svci.minor_version}",
                    }
                )
            elif svci.minor_version != svc.minor_version:
                issues.append(
                    {
                        "issue_type": "version_mismatch",
                        "severity": "WARNING",
                        "entity_id": svci.id,
                        "service_ref": svc.id,
                        "message": (
                            f"ServiceInstance '{svci.id}' minor_version={svci.minor_version} "
                            f"differs from ServiceInterface '{svc.id}' "
                            f"minor_version={svc.minor_version}."
                        ),
                        "expected": f"{svc.major_version}.{svc.minor_version}",
                        "actual": f"{svci.major_version}.{svci.minor_version}",
                    }
                )

            # 2. Subscribed eventgroup check (NET08-AC2)
            declared_eventgroups = {ev.eventgroup_id for ev in svc.events}
            for sub in svci.consumers:
                for gid in sub.subscribed_eventgroup_ids:
                    if gid not in declared_eventgroups:
                        issues.append(
                            {
                                "issue_type": "missing_eventgroup",
                                "severity": "ERROR",
                                "entity_id": svci.id,
                                "service_ref": svc.id,
                                "consumer_ecu_ref": sub.consumer_ecu_ref,
                                "eventgroup_id": gid,
                                "message": (
                                    f"ServiceInstance '{svci.id}' consumer "
                                    f"'{sub.consumer_ecu_ref}' subscribes to undeclared "
                                    f"eventgroup_id={gid} on ServiceInterface '{svc.id}' "
                                    f"(declared: {sorted(declared_eventgroups)})."
                                ),
                            }
                        )

        # 3. Provider/consumer endpoint owner consistency
        if prov_ep is not None and prov_ep.ecu_ref != svci.provider_ecu_ref:
            issues.append(
                {
                    "issue_type": "endpoint_owner_mismatch",
                    "severity": "ERROR",
                    "entity_id": svci.id,
                    "endpoint_ref": prov_ep.id,
                    "message": (
                        f"ServiceInstance '{svci.id}' provider_ecu_ref='{svci.provider_ecu_ref}' "
                        f"does not match provider endpoint '{prov_ep.id}' ecu_ref="
                        f"'{prov_ep.ecu_ref}'."
                    ),
                }
            )
        for sub in svci.consumers:
            if sub.consumer_endpoint_ref is not None:
                c_ep = graph.service_endpoints.get(sub.consumer_endpoint_ref)
                if c_ep is not None and c_ep.ecu_ref != sub.consumer_ecu_ref:
                    issues.append(
                        {
                            "issue_type": "endpoint_owner_mismatch",
                            "severity": "ERROR",
                            "entity_id": svci.id,
                            "endpoint_ref": c_ep.id,
                            "message": (
                                f"ServiceInstance '{svci.id}' consumer '{sub.consumer_ecu_ref}' "
                                f"uses endpoint '{c_ep.id}' owned by '{c_ep.ecu_ref}'."
                            ),
                        }
                    )

        row = {
            "id": svci.id,
            "name": svci.name,
            "service_ref": svci.service_ref,
            "service_id": svc.service_id if svc is not None else None,
            "instance_id": svci.instance_id,
            "major_version": svci.major_version,
            "minor_version": svci.minor_version,
            "provider_ecu_ref": svci.provider_ecu_ref,
            "provider_endpoint_ref": svci.provider_endpoint_ref,
            "provider_endpoint": (
                {
                    "id": prov_ep.id,
                    "ecu_ref": prov_ep.ecu_ref,
                    "bus_ref": prov_ep.bus_ref,
                    "vlan_id": prov_ep.vlan_id,
                    "protocol": prov_ep.protocol,
                    "ip_address": prov_ep.ip_address,
                    "port": prov_ep.port,
                    "multicast_ip": prov_ep.multicast_ip,
                }
                if prov_ep is not None
                else None
            ),
            "sd_offer": svci.sd_offer,
            "consumers": [
                {
                    "consumer_ecu_ref": sub.consumer_ecu_ref,
                    "consumer_endpoint_ref": sub.consumer_endpoint_ref,
                    "sd_find": sub.sd_find,
                    "subscribed_eventgroup_ids": list(sub.subscribed_eventgroup_ids),
                }
                for sub in svci.consumers
            ],
        }
        instance_rows.append(row)
        instances_by_service[svci.service_ref].append(row)

    # 4. Duplicate (service_id, instance_id) collision check (NET08-AC2)
    for (svc_num, inst_num), svci_ids in sorted(seen_service_instance_keys.items()):
        if len(svci_ids) > 1:
            for sid in svci_ids:
                others = [o for o in svci_ids if o != sid]
                issues.append(
                    {
                        "issue_type": "instance_collision",
                        "severity": "ERROR",
                        "entity_id": sid,
                        "service_id": svc_num,
                        "instance_id": inst_num,
                        "colliding_instances": others,
                        "message": (
                            f"Duplicate SOME/IP (service_id=0x{svc_num:04X}, "
                            f"instance_id={inst_num}) collision between '{sid}' and "
                            f"{', '.join(others)}."
                        ),
                    }
                )

    endpoints_out = [
        {
            "id": ep.id,
            "name": ep.name,
            "ecu_ref": ep.ecu_ref,
            "bus_ref": ep.bus_ref,
            "vlan_id": ep.vlan_id,
            "protocol": ep.protocol,
            "ip_address": ep.ip_address,
            "port": ep.port,
            "multicast_ip": ep.multicast_ip,
        }
        for ep in graph.sorted_values(graph.service_endpoints)
    ]

    return {
        "instances": instance_rows,
        "endpoints": endpoints_out,
        "instances_by_service": dict(sorted(instances_by_service.items())),
        "issues": issues,
        "summary": {
            "service_count": len(graph.services),
            "instance_count": len(instance_rows),
            "endpoint_count": len(endpoints_out),
            "multi_instance_services": sorted(
                sid for sid, rows in instances_by_service.items() if len(rows) >= 2
            ),
            "issue_count": len(issues),
        },
    }


def preview_migrate_provider(
    graph: ArchitectureGraph,
    *,
    service_instance_id: str,
    new_provider_ecu_ref: str,
    new_ip_address: str | None = None,
    new_port: int | None = None,
    new_bus_ref: str | None = None,
    new_vlan_id: int | None = None,
) -> dict[str, Any]:
    """Preview migrating a ServiceInstance provider ECU while preserving logical `svc:*` ID.

    Implements `NET08-AC3`: keeps `service_ref` (`svc:*`) untouched and enumerates
    every ServiceInstance and ServiceEndpoint record requiring update.
    """
    svci = graph.service_instances.get(service_instance_id)
    if svci is None:
        raise ValueError(f"Unknown ServiceInstance '{service_instance_id}'.")
    target_ecu = graph.ecus.get(new_provider_ecu_ref)
    if target_ecu is None:
        raise ValueError(f"Unknown target provider ECU '{new_provider_ecu_ref}'.")
    prov_ep = graph.service_endpoints.get(svci.provider_endpoint_ref)
    if prov_ep is None:
        raise ValueError(
            f"Provider endpoint '{svci.provider_endpoint_ref}' not found for '{svci.id}'."
        )

    resolved_ip = new_ip_address or target_ecu.ip_address or prov_ep.ip_address
    resolved_port = new_port if new_port is not None else prov_ep.port
    resolved_bus = new_bus_ref or prov_ep.bus_ref
    resolved_vlan = new_vlan_id if new_vlan_id is not None else prov_ep.vlan_id

    endpoints_to_update: list[dict[str, Any]] = [
        {
            "endpoint_id": prov_ep.id,
            "role": "provider",
            "before": {
                "ecu_ref": prov_ep.ecu_ref,
                "bus_ref": prov_ep.bus_ref,
                "vlan_id": prov_ep.vlan_id,
                "ip_address": prov_ep.ip_address,
                "port": prov_ep.port,
            },
            "after": {
                "ecu_ref": new_provider_ecu_ref,
                "bus_ref": resolved_bus,
                "vlan_id": resolved_vlan,
                "ip_address": resolved_ip,
                "port": resolved_port,
            },
            "reason": "Provider endpoint moves to new host ECU.",
        }
    ]

    # Check if any consumer endpoint sits on a different bus/VLAN than the migrated provider
    for sub in svci.consumers:
        if sub.consumer_endpoint_ref is None:
            continue
        c_ep = graph.service_endpoints.get(sub.consumer_endpoint_ref)
        if c_ep is None:
            continue
        if c_ep.bus_ref != resolved_bus or c_ep.vlan_id != resolved_vlan:
            endpoints_to_update.append(
                {
                    "endpoint_id": c_ep.id,
                    "role": "consumer",
                    "before": {
                        "ecu_ref": c_ep.ecu_ref,
                        "bus_ref": c_ep.bus_ref,
                        "vlan_id": c_ep.vlan_id,
                        "ip_address": c_ep.ip_address,
                        "port": c_ep.port,
                    },
                    "after": {
                        "ecu_ref": c_ep.ecu_ref,
                        "bus_ref": resolved_bus,
                        "vlan_id": resolved_vlan,
                        "ip_address": c_ep.ip_address,
                        "port": c_ep.port,
                    },
                    "reason": (
                        f"Consumer endpoint VLAN/bus updated to match migrated provider "
                        f"({resolved_bus}, VLAN {resolved_vlan})."
                    ),
                }
            )

    return {
        "service_instance_id": svci.id,
        "preserved_service_id": svci.service_ref,
        "from_provider_ecu_ref": svci.provider_ecu_ref,
        "to_provider_ecu_ref": new_provider_ecu_ref,
        "endpoints_to_update": endpoints_to_update,
        "affected_consumer_ecus": [sub.consumer_ecu_ref for sub in svci.consumers],
    }
