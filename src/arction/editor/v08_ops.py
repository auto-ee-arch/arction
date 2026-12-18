"""Session RPC handlers for Schema 1.5 PDU/NM, SOA, Ethernet QoS, Diagnostics, and Security."""

from __future__ import annotations

from collections.abc import Callable
from typing import TYPE_CHECKING

from arction.analysis.cybersecurity import analyze_cybersecurity
from arction.analysis.diagnostics import analyze_diagnostics
from arction.analysis.ethernet_qos import analyze_ethernet_qos
from arction.analysis.pdu_nm import analyze_pdu_and_nm
from arction.analysis.soa_instances import analyze_soa_instances, preview_migrate_provider
from arction.core.graph import ArchitectureGraph, build_graph
from arction.core.loader import load_project
from arction.core.slicer import slice_project_variant
from arction.editor.documents import Record

if TYPE_CHECKING:
    from arction.editor.session import ProjectSession

Handler = Callable[["ProjectSession", Record], Record]


def _graph_for_session(session: ProjectSession, variant: str | None = None) -> ArchitectureGraph:
    project = load_project(session.root, sources=session.sources)
    if variant and any(v.id == variant for v in project.variants):
        project = slice_project_variant(project, variant)
    graph, _errors = build_graph(project)
    return graph


def _opt_str(params: Record, key: str) -> str | None:
    val = params.get(key)
    if val is None or val == "":
        return None
    return str(val).strip()


def _handle_pdu_nm(session: ProjectSession, params: Record) -> Record:
    graph = _graph_for_session(session, _opt_str(params, "variant"))
    return analyze_pdu_and_nm(graph)


def _handle_soa_instances(session: ProjectSession, params: Record) -> Record:
    graph = _graph_for_session(session, _opt_str(params, "variant"))
    return analyze_soa_instances(graph)


def _handle_preview_migrate_provider(session: ProjectSession, params: Record) -> Record:
    svci_id = _opt_str(params, "service_instance_id")
    new_ecu = _opt_str(params, "new_provider_ecu_ref")
    if not svci_id or not new_ecu:
        raise ValueError("service_instance_id and new_provider_ecu_ref are required.")
    raw_port = params.get("new_port")
    raw_vlan = params.get("new_vlan_id")
    graph = _graph_for_session(session, _opt_str(params, "variant"))
    return preview_migrate_provider(
        graph,
        service_instance_id=svci_id,
        new_provider_ecu_ref=new_ecu,
        new_ip_address=_opt_str(params, "new_ip_address"),
        new_port=int(raw_port) if raw_port is not None else None,
        new_bus_ref=_opt_str(params, "new_bus_ref"),
        new_vlan_id=int(raw_vlan) if raw_vlan is not None else None,
    )


def _handle_apply_migrate_provider(session: ProjectSession, params: Record) -> Record:
    session._require_writable()
    preview = _handle_preview_migrate_provider(session, params)
    by_id = {r["id"]: r for r in session.rows}
    svci_row = by_id.get(preview["service_instance_id"])
    if svci_row is None:
        raise ValueError(
            f"ServiceInstance '{preview['service_instance_id']}' not found in session."
        )

    batch_rows: list[Record] = [
        {
            "id": svci_row["id"],
            "kind": svci_row["kind"],
            "data": {
                **svci_row["data"],
                "provider_ecu_ref": preview["to_provider_ecu_ref"],
            },
        }
    ]
    for ep_change in preview["endpoints_to_update"]:
        ep_row = by_id.get(ep_change["endpoint_id"])
        if ep_row is None:
            continue
        batch_rows.append(
            {
                "id": ep_row["id"],
                "kind": ep_row["kind"],
                "data": {
                    **ep_row["data"],
                    **ep_change["after"],
                },
            }
        )

    new_state = session.call("project.batch", {"version": session.version, "rows": batch_rows})
    return {
        "migrated": True,
        "preview": preview,
        "state": new_state,
    }


def _handle_ethernet_qos(session: ProjectSession, params: Record) -> Record:
    graph = _graph_for_session(session, _opt_str(params, "variant"))
    return analyze_ethernet_qos(graph)


def _handle_diagnostics(session: ProjectSession, params: Record) -> Record:
    graph = _graph_for_session(session, _opt_str(params, "variant"))
    return analyze_diagnostics(graph)


def _handle_cybersecurity(session: ProjectSession, params: Record) -> Record:
    graph = _graph_for_session(session, _opt_str(params, "variant"))
    raw_disc = params.get("disconnected_upload_flows")
    disc = [str(x) for x in raw_disc] if isinstance(raw_disc, list) else None
    return analyze_cybersecurity(graph, disconnected_upload_flows=disc)


METHODS: dict[str, Handler] = {
    "analysis.pduNm": _handle_pdu_nm,
    "analysis.soaInstances": _handle_soa_instances,
    "soa.previewMigrateProvider": _handle_preview_migrate_provider,
    "soa.applyMigrateProvider": _handle_apply_migrate_provider,
    "analysis.ethernetQos": _handle_ethernet_qos,
    "analysis.diagnostics": _handle_diagnostics,
    "analysis.cybersecurity": _handle_cybersecurity,
}
