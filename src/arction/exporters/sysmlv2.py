"""Deterministic SysML v2 exporter: API JSON (`model.json`) & textual notation (`model.sysml`)."""

from __future__ import annotations

import json
import re
import uuid
from pathlib import Path
from typing import Any

from arction.core.graph import ArchitectureGraph
from arction.core.loader import is_native_architecture_schema
from arction.schema.common import parse_port_ref

# Stable namespace UUID for deterministic SysML v2 element @ids
ARCTION_SYSML_NS = uuid.UUID("7f3b8c90-4a12-5d6e-9b01-2c4e6f8a0b1d")

_IDENT_RE = re.compile(r"[^A-Za-z0-9_]")

ALLOWED_SYSML_TYPES: frozenset[str] = frozenset(
    {
        "Package",
        "ActionUsage",
        "RequirementDefinition",
        "RequirementUsage",
        "SatisfyRequirementUsage",
        "PartDefinition",
        "PartUsage",
        "PortDefinition",
        "PortUsage",
        "ItemDefinition",
        "InterfaceDefinition",
        "AttributeUsage",
        "FlowConnectionUsage",
        "ConnectionUsage",
        "AllocationUsage",
        "StateDefinition",
        "StateUsage",
        "TransitionUsage",
        "OccurrenceDefinition",
        "ConstraintUsage",
        "MetadataUsage",
        "Documentation",
    }
)


def sysml_uuid(project_name: str, arction_id: str) -> str:
    """Return deterministic UUIDv5 string for `(project_name, arction_id)`."""
    return str(uuid.uuid5(ARCTION_SYSML_NS, f"arction:{project_name}:{arction_id}"))


def _sysml_ident(raw: str) -> str:
    cleaned = _IDENT_RE.sub("_", raw).strip("_")
    if not cleaned:
        return "Element"
    if cleaned[0].isdigit():
        return f"E_{cleaned}"
    return cleaned


def _sysml_str(val: str) -> str:
    return val.replace("\\", "\\\\").replace('"', '\\"').replace("\n", " ").replace("\r", " ")


def _sysml_comment(val: str) -> str:
    return (
        val.replace("*/", "* /")
        .replace("/*", "/ *")
        .replace("\n", " ")
        .replace("\r", " ")
        .strip()
    )


def _iface_type_name(arction_id: str) -> str:
    if arction_id.startswith("sig:"):
        return f"Sig_{_sysml_ident(arction_id.removeprefix('sig:'))}"
    if arction_id.startswith("svc:"):
        return f"Svc_{_sysml_ident(arction_id.removeprefix('svc:'))}"
    return _sysml_ident(arction_id)


def _iface_port_def_name(arction_id: str) -> str:
    return f"{_iface_type_name(arction_id)}Port"


def build_sysmlv2_elements(
    graph: ArchitectureGraph,
    *,
    variant: str | None = None,
) -> list[dict[str, Any]]:
    """Compile validated ArchitectureGraph into SysML v2 REST API JSON element array."""
    proj = graph.config.project_name
    elements: dict[str, dict[str, Any]] = {}

    def _add(
        arction_key: str,
        elem_type: str,
        name: str,
        *,
        owner_id: str | None = None,
        extra: dict[str, Any] | None = None,
    ) -> str:
        eid = sysml_uuid(proj, arction_key)
        obj: dict[str, Any] = {
            "@id": eid,
            "@type": elem_type,
            "name": name,
            "qualifiedName": arction_key,
            "ownedElement": [],
        }
        if owner_id is not None:
            obj["owner"] = {"@id": owner_id}
            if owner_id in elements:
                elements[owner_id]["ownedElement"].append({"@id": eid})
        if extra:
            obj.update(extra)
        elements[eid] = obj
        return eid

    def _add_metadata(
        parent_key: str,
        parent_id: str,
        *,
        asil: str | None = None,
        variants: Any = None,
        tags: list[str] | None = None,
    ) -> None:
        meta_attrs: dict[str, Any] = {}
        if asil:
            meta_attrs["asil"] = asil
        if variants:
            meta_attrs["variants"] = variants if isinstance(variants, str) else list(variants)
        if tags:
            meta_attrs["tags"] = sorted(tags)
        if meta_attrs:
            _add(
                f"{parent_key}::@ArctionMetadata",
                "MetadataUsage",
                "ArctionMetadata",
                owner_id=parent_id,
                extra={"annotations": meta_attrs},
            )

    root_pkg = _add(
        f"pkg:{proj}",
        "Package",
        _sysml_ident(proj),
        extra={"variant": variant} if variant else None,
    )
    pkg_reqs = _add(f"pkg:{proj}::Requirements", "Package", "Requirements", owner_id=root_pkg)
    pkg_func = _add(f"pkg:{proj}::Functional", "Package", "Functional", owner_id=root_pkg)
    pkg_beh = _add(f"pkg:{proj}::Behavior", "Package", "Behavior", owner_id=root_pkg)
    pkg_ifaces = _add(f"pkg:{proj}::Interfaces", "Package", "Interfaces", owner_id=root_pkg)
    pkg_topo = _add(f"pkg:{proj}::Topology", "Package", "Topology", owner_id=root_pkg)
    pkg_dep = _add(f"pkg:{proj}::Deployment", "Package", "Deployment", owner_id=root_pkg)
    pkg_vars = _add(f"pkg:{proj}::Variants", "Package", "Variants", owner_id=root_pkg)

    req_usage_ids: dict[str, str] = {}
    for req in graph.sorted_values(graph.requirements):
        rdef = _add(
            f"reqdef:{req.id}",
            "RequirementDefinition",
            _sysml_ident(req.id),
            owner_id=pkg_reqs,
            extra={"reqId": req.id, "text": req.description or req.title},
        )
        rusage = _add(
            req.id,
            "RequirementUsage",
            _sysml_ident(req.id),
            owner_id=pkg_reqs,
            extra={
                "reqId": req.id,
                "definition": [{"@id": rdef}],
                "title": req.title,
                "status": req.status,
                **({"kind": req.kind} if req.kind else {}),
                **(
                    {"parentRequirement": {"@id": sysml_uuid(proj, req.parent_ref)}}
                    if req.parent_ref
                    else {}
                ),
            },
        )
        req_usage_ids[req.id] = rusage
        _add_metadata(req.id, rusage, asil=req.asil.value, variants=req.variants, tags=req.tags)

    def _add_satisfies(entity_key: str, entity_uid: str, req_refs: list[str]) -> None:
        for rid in sorted(set(req_refs)):
            ruid = req_usage_ids.get(rid)
            if ruid is not None:
                _add(
                    f"satisfy:{entity_key}->{rid}",
                    "SatisfyRequirementUsage",
                    f"satisfy_{_sysml_ident(rid)}",
                    owner_id=pkg_reqs,
                    extra={
                        "satisfiedRequirement": {"@id": ruid},
                        "satisfyingFeature": {"@id": entity_uid},
                    },
                )

    # Interfaces: Signals, Frames, Services + PortDefinitions
    iface_port_def_ids: dict[str, str] = {}
    for sig in graph.sorted_values(graph.signals):
        sname = _iface_type_name(sig.id)
        item_uid = _add(sig.id, "ItemDefinition", sname, owner_id=pkg_ifaces)
        for attr_name, attr_val in (
            ("datatype", sig.datatype),
            ("bit_length", sig.bit_length),
            ("scale", sig.scale),
            ("offset", sig.offset),
            ("unit", sig.unit),
            ("e2e_profile", sig.e2e_profile.value),
        ):
            _add(
                f"{sig.id}::attr::{attr_name}",
                "AttributeUsage",
                attr_name,
                owner_id=item_uid,
                extra={"value": attr_val},
            )
        pdef_uid = _add(
            f"portdef:{sig.id}",
            "PortDefinition",
            _iface_port_def_name(sig.id),
            owner_id=pkg_ifaces,
            extra={
                "directedFeature": {
                    "direction": "out",
                    "name": "value",
                    "type": {"@id": item_uid},
                }
            },
        )
        iface_port_def_ids[sig.id] = pdef_uid
        _add_metadata(sig.id, item_uid, asil=sig.asil.value, variants=sig.variants, tags=sig.tags)
        _add_satisfies(sig.id, item_uid, sig.req_refs)

    for frm in graph.sorted_values(graph.frames):
        fname = _sysml_ident(frm.name or frm.id)
        f_uid = _add(
            frm.id,
            "ItemDefinition",
            fname,
            owner_id=pkg_ifaces,
            extra={
                "bus_type": frm.bus_type,
                "can_id": f"0x{frm.can_id:X}",
                "dlc": frm.dlc,
                "cycle_time_ms": frm.cycle_time_ms,
            },
        )
        _add_metadata(frm.id, f_uid, asil=frm.asil.value, variants=frm.variants, tags=frm.tags)
        _add_satisfies(frm.id, f_uid, frm.req_refs)

    for svc in graph.sorted_values(graph.services):
        sname = _iface_type_name(svc.id)
        s_uid = _add(
            svc.id,
            "InterfaceDefinition",
            sname,
            owner_id=pkg_ifaces,
            extra={
                "service_id": f"0x{svc.service_id:04X}",
                "major_version": svc.major_version,
                "minor_version": svc.minor_version,
            },
        )
        pdef_uid = _add(
            f"portdef:{svc.id}",
            "PortDefinition",
            _iface_port_def_name(svc.id),
            owner_id=pkg_ifaces,
            extra={"interfaceDefinition": {"@id": s_uid}},
        )
        iface_port_def_ids[svc.id] = pdef_uid
        _add_metadata(svc.id, s_uid, asil=svc.asil.value, variants=svc.variants, tags=svc.tags)
        _add_satisfies(svc.id, s_uid, svc.req_refs)

    for fn in graph.sorted_values(graph.functions):
        fn_uid = _add(
            fn.id,
            "ActionUsage",
            _sysml_ident(fn.name),
            owner_id=pkg_func,
            extra=(
                {"parentFunction": {"@id": sysml_uuid(proj, fn.parent_ref)}}
                if fn.parent_ref
                else {}
            ),
        )
        _add_metadata(fn.id, fn_uid, asil=fn.asil.value, variants=fn.variants, tags=fn.tags)
        _add_satisfies(fn.id, fn_uid, fn.req_refs)
        for cid in sorted(set(fn.component_refs)):
            _add(
                f"implements:{cid}->{fn.id}",
                "AllocationUsage",
                _sysml_ident(f"{fn.id}_to_{cid}"),
                owner_id=pkg_func,
                extra={
                    "source": [{"@id": fn_uid}],
                    "target": [{"@id": sysml_uuid(proj, cid)}],
                },
            )

    # Functional: LogicalComponents, Ports, FunctionalChains
    comp_usage_ids: dict[str, str] = {}
    port_usage_ids: dict[str, str] = {}
    for comp in graph.sorted_values(graph.components):
        cname = _sysml_ident(comp.name)
        cdef_uid = _add(
            f"partdef:{comp.id}",
            "PartDefinition",
            cname,
            owner_id=pkg_func,
            extra={"period_ms": comp.period_ms, "wcet_ms": comp.wcet_ms},
        )
        cuse_uid = _add(
            comp.id,
            "PartUsage",
            _sysml_ident(comp.id.removeprefix("comp:")),
            owner_id=pkg_func,
            extra={"definition": [{"@id": cdef_uid}]},
        )
        comp_usage_ids[comp.id] = cuse_uid
        for direction, plist in (("in", comp.inputs), ("out", comp.outputs)):
            for p in plist:
                pref = f"{comp.id}.{direction}.{p.name}"
                pdef_ref = iface_port_def_ids.get(p.interface_ref)
                p_extra: dict[str, Any] = {
                    "direction": direction,
                    "isConjugated": direction == "in",
                }
                if pdef_ref is not None:
                    p_extra["definition"] = [{"@id": pdef_ref}]
                p_uid = _add(pref, "PortUsage", p.name, owner_id=cdef_uid, extra=p_extra)
                port_usage_ids[pref] = p_uid
        _add_metadata(
            comp.id, cuse_uid, asil=comp.asil.value, variants=comp.variants, tags=comp.tags
        )
        _add_satisfies(comp.id, cuse_uid, comp.req_refs)

    for chain in graph.sorted_values(graph.chains):
        ch_uid = _add(
            chain.id,
            "Package",
            _sysml_ident(chain.name),
            owner_id=pkg_func,
            extra={"e2e_latency_budget_ms": chain.e2e_latency_budget_ms},
        )
        _add(
            f"{chain.id}::budget",
            "ConstraintUsage",
            "e2e_latency_budget",
            owner_id=ch_uid,
            extra={"expression": f"e2e_latency_ms <= {chain.e2e_latency_budget_ms:g}"},
        )
        for idx, step in enumerate(chain.steps):
            src_uid = port_usage_ids.get(step.from_port)
            dst_uid = port_usage_ids.get(step.to_port)
            f_extra: dict[str, Any] = {"interface": step.interface}
            if src_uid is not None:
                f_extra["source"] = [{"@id": src_uid}]
            if dst_uid is not None:
                f_extra["target"] = [{"@id": dst_uid}]
            _add(
                f"{chain.id}::step::{idx}",
                "FlowConnectionUsage",
                f"step_{idx + 1}",
                owner_id=ch_uid,
                extra=f_extra,
            )
        _add_metadata(
            chain.id, ch_uid, asil=chain.asil.value, variants=chain.variants, tags=chain.tags
        )
        _add_satisfies(
            chain.id,
            ch_uid,
            [*chain.req_refs, *([chain.safety_goal_ref] if chain.safety_goal_ref else [])],
        )

    # Behavior: StateMachines, Sequences, TimingConstraints
    for sm in graph.sorted_values(graph.state_machines):
        sm_uid = _add(
            sm.id,
            "StateDefinition",
            _sysml_ident(sm.name),
            owner_id=pkg_beh,
            extra={"kind": sm.kind, "initial_state": sm.initial_state},
        )
        st_uids: dict[str, str] = {}
        for st in sm.states:
            st_uid = _add(
                f"{sm.id}::{st.name}",
                "StateUsage",
                st.name,
                owner_id=sm_uid,
                extra={"power_class": st.power_class, "active_chains": list(st.active_chains)},
            )
            st_uids[st.name] = st_uid
        for idx, tr in enumerate(sm.transitions):
            tr_extra: dict[str, Any] = {"guard": tr.guard, "trigger": tr.trigger}
            if tr.from_state in st_uids:
                tr_extra["source"] = {"@id": st_uids[tr.from_state]}
            if tr.to_state in st_uids:
                tr_extra["target"] = {"@id": st_uids[tr.to_state]}
            if tr.max_duration_ms is not None:
                tr_extra["max_duration_ms"] = tr.max_duration_ms
            _add(
                f"{sm.id}::tr::{idx}",
                "TransitionUsage",
                f"{tr.from_state}_to_{tr.to_state}",
                owner_id=sm_uid,
                extra=tr_extra,
            )
        _add_metadata(sm.id, sm_uid, asil=sm.asil.value, variants=sm.variants, tags=sm.tags)
        _add_satisfies(sm.id, sm_uid, sm.req_refs)

    for seq in graph.sorted_values(graph.sequences):
        seq_uid = _add(
            seq.id,
            "OccurrenceDefinition",
            _sysml_ident(seq.name),
            owner_id=pkg_beh,
            extra={"chain_ref": seq.chain_ref, "in_state": seq.in_state},
        )
        for idx, msg in enumerate(seq.messages):
            m_extra: dict[str, Any] = {"interface": msg.interface, "kind": msg.kind}
            if msg.from_port in port_usage_ids:
                m_extra["source"] = [{"@id": port_usage_ids[msg.from_port]}]
            if msg.to_port in port_usage_ids:
                m_extra["target"] = [{"@id": port_usage_ids[msg.to_port]}]
            _add(
                f"{seq.id}::msg::{idx}",
                "FlowConnectionUsage",
                f"msg_{idx + 1}",
                owner_id=seq_uid,
                extra=m_extra,
            )
        _add_metadata(seq.id, seq_uid, asil=seq.asil.value, variants=seq.variants, tags=seq.tags)
        _add_satisfies(seq.id, seq_uid, seq.req_refs)

    for tc in graph.sorted_values(graph.timing_constraints):
        tc_uid = _add(
            tc.id,
            "ConstraintUsage",
            _sysml_ident(tc.name),
            owner_id=pkg_beh,
            extra={
                "kind": tc.kind,
                "max_ms": tc.max_ms,
                "max_jitter_ms": tc.max_jitter_ms,
                "chain_ref": tc.chain_ref,
            },
        )
        _add_metadata(tc.id, tc_uid, asil=tc.asil.value, variants=tc.variants, tags=tc.tags)
        _add_satisfies(tc.id, tc_uid, tc.req_refs)

    # Topology: Vehicle part, ECUs (with connectors/pins), NetworkBuses, PowerDomains
    vehicle_uid = _add(f"part:{proj}::vehicle", "PartUsage", "vehicle", owner_id=pkg_topo)
    ecu_usage_ids: dict[str, str] = {}
    for ecu in graph.sorted_values(graph.ecus):
        edef_uid = _add(
            f"partdef:{ecu.id}",
            "PartDefinition",
            _sysml_ident(ecu.name),
            owner_id=pkg_topo,
            extra={
                "ecu_type": ecu.ecu_type,
                "asil_capability": ecu.asil_capability.value,
                "os_platform": ecu.os_platform,
                "wake_capable": ecu.wake_capable,
            },
        )
        euse_uid = _add(
            ecu.id,
            "PartUsage",
            _sysml_ident(ecu.id.removeprefix("ecu:")),
            owner_id=vehicle_uid,
            extra={"definition": [{"@id": edef_uid}]},
        )
        ecu_usage_ids[ecu.id] = euse_uid
        is_schema_1_2 = is_native_architecture_schema(graph.config.schema_version)
        for eth in ecu.ethernet_ports:
            exclude_fields = {"name", "connector_id", "pins"} if is_schema_1_2 else {"name"}
            _add(
                f"{ecu.id}::ethernet::{eth.name}",
                "PortUsage",
                eth.name,
                owner_id=euse_uid,
                extra=eth.model_dump(mode="json", exclude=exclude_fields),
            )
        for switch in ecu.ethernet_switches:
            _add(
                f"{ecu.id}::switch::{switch.name}",
                "PartUsage",
                switch.name,
                owner_id=euse_uid,
                extra={
                    "vlan_ids": switch.vlan_ids,
                    "ports": [
                        {"@id": sysml_uuid(proj, f"{ecu.id}::ethernet::{name}")}
                        for name in sorted(switch.ports)
                    ],
                },
            )
        for hw_ch in ecu.hardware_channels:
            _add(
                f"{ecu.id}::hwio::{hw_ch.name}",
                "PortUsage",
                _sysml_ident(hw_ch.name),
                owner_id=euse_uid,
                extra={
                    "channel_type": hw_ch.channel_type.value,
                    "capacity": hw_ch.capacity,
                },
            )
        if not is_schema_1_2:
            for conn in ecu.connectors:
                c_uid = _add(
                    f"{ecu.id}::{conn.id}",
                    "PortUsage",
                    _sysml_ident(conn.id),
                    owner_id=edef_uid,
                )
                for pin in conn.pins:
                    _add(
                        f"{ecu.id}::{conn.id}::{pin.pin}",
                        "PortUsage",
                        f"pin_{_sysml_ident(pin.pin)}",
                        owner_id=c_uid,
                        extra={"role": pin.role, "max_current_a": pin.max_current_a},
                    )
        _add_metadata(ecu.id, euse_uid, asil=ecu.asil.value, variants=ecu.variants, tags=ecu.tags)
        _add_satisfies(ecu.id, euse_uid, ecu.req_refs)

    is_schema_1_2 = is_native_architecture_schema(graph.config.schema_version)
    for cable in graph.sorted_values(graph.ethernet_links):
        a = sysml_uuid(proj, f"{cable.a.ecu_ref}::ethernet::{cable.a.port}")
        b = sysml_uuid(proj, f"{cable.b.ecu_ref}::ethernet::{cable.b.port}")
        cable_extra: dict[str, Any] = {
            "source": [{"@id": a}],
            "target": [{"@id": b}],
            "speed_mbps": cable.speed_mbps,
        }
        if not is_schema_1_2:
            cable_extra["harness_ref"] = cable.harness_ref
        cable_uid = _add(
            cable.id,
            "ConnectionUsage",
            _sysml_ident(cable.name),
            owner_id=vehicle_uid,
            extra=cable_extra,
        )
        _add_satisfies(cable.id, cable_uid, cable.req_refs)

    for bus in graph.sorted_values(graph.buses):
        bus_extra: dict[str, Any] = {
            "bus_type": bus.bus_type,
            "bitrate_kbps": bus.effective_bitrate_kbps,
            "data_bitrate_kbps": bus.effective_data_bitrate_kbps,
            "bitrate_bps": bus.effective_bitrate_bps,
            "data_bitrate_bps": bus.effective_data_bitrate_bps,
            **({"controller_names": bus.controller_names} if bus.controller_names else {}),
        }
        if bus.modeling_stage is not None:
            bus_extra["modeling_stage"] = bus.modeling_stage
        if bus.redundancy_requirement != "none":
            bus_extra["redundancy_requirement"] = bus.redundancy_requirement
        b_uid = _add(
            bus.id,
            "PartUsage",
            _sysml_ident(bus.name),
            owner_id=vehicle_uid,
            extra=bus_extra,
        )
        _add_satisfies(bus.id, b_uid, bus.req_refs)
        for nid in sorted(bus.nodes):
            if nid in ecu_usage_ids:
                _add(
                    f"conn:{bus.id}::{nid}",
                    "ConnectionUsage",
                    f"{_sysml_ident(bus.id)}_{_sysml_ident(nid)}",
                    owner_id=pkg_topo,
                    extra={"source": [{"@id": ecu_usage_ids[nid]}], "target": [{"@id": b_uid}]},
                )

    for pdom in graph.sorted_values(graph.power_domains):
        pdom_extra: dict[str, Any] = {"supply_voltage_v": pdom.supply_voltage_v}
        if pdom.source_ref is not None:
            pdom_extra["source_ref"] = pdom.source_ref
        if pdom.capacity_w is not None:
            pdom_extra["capacity_w"] = pdom.capacity_w
        pd_uid = _add(
            pdom.id,
            "PartUsage",
            _sysml_ident(pdom.name),
            owner_id=vehicle_uid,
            extra=pdom_extra,
        )
        _add_satisfies(pdom.id, pd_uid, pdom.req_refs)
        for ch in sorted(pdom.channels, key=lambda c: c.id):
            _add(
                ch.id,
                "PortUsage",
                _sysml_ident(ch.name),
                owner_id=pd_uid,
                extra={"rated_current_a": ch.rated_current_a, "wake_capable": ch.wake_capable},
            )

    # Deployment: SoftwareAllocation & IOAllocation -> AllocationUsage
    for alloc in graph.sorted_values(graph.allocations):
        src = comp_usage_ids.get(alloc.component_ref)
        tgt = ecu_usage_ids.get(alloc.ecu_ref)
        a_extra: dict[str, Any] = {
            "partition": alloc.partition,
            "redundancy_group": alloc.redundancy_group,
        }
        if src is not None:
            a_extra["source"] = [{"@id": src}]
        if tgt is not None:
            a_extra["target"] = [{"@id": tgt}]
        a_uid = _add(
            alloc.id, "AllocationUsage", _sysml_ident(alloc.id), owner_id=pkg_dep, extra=a_extra
        )
        _add_satisfies(alloc.id, a_uid, alloc.req_refs)

    for io_alloc in graph.sorted_values(graph.io_allocations):
        io_comp, _, _ = parse_port_ref(io_alloc.port_ref)
        io_src = comp_usage_ids.get(io_comp)
        io_tgt = sysml_uuid(proj, f"{io_alloc.ecu_ref}::hwio::{io_alloc.channel}")
        io_extra: dict[str, Any] = {
            "port_ref": io_alloc.port_ref,
            "channel": io_alloc.channel,
            "channel_type": io_alloc.channel_type.value,
        }
        if io_src is not None:
            io_extra["source"] = [{"@id": io_src}]
        if io_alloc.ecu_ref in ecu_usage_ids:
            io_extra["target"] = [{"@id": io_tgt}]
        io_uid = _add(
            io_alloc.id,
            "AllocationUsage",
            _sysml_ident(io_alloc.id),
            owner_id=pkg_dep,
            extra=io_extra,
        )
        _add_satisfies(io_alloc.id, io_uid, io_alloc.req_refs)

    # Variants metadata summary
    for feat in graph.sorted_values(graph.features):
        _add(
            f"feat:{feat.id}",
            "AttributeUsage",
            _sysml_ident(feat.id),
            owner_id=pkg_vars,
            extra={"feature_type": feat.type, "values": feat.values},
        )

    # Sort ownedElement lists and top-level elements deterministically by @id
    for obj in elements.values():
        obj["ownedElement"].sort(key=lambda ref: ref["@id"])
    return [elements[eid] for eid in sorted(elements)]


def validate_sysml_json(elements: list[dict[str, Any]]) -> list[str]:
    """Self-validate generated SysML v2 API JSON (unique IDs, valid @types, resolved refs, tree)."""
    errors: list[str] = []
    by_id: dict[str, dict[str, Any]] = {}
    for elem in elements:
        eid = elem.get("@id")
        etype = elem.get("@type")
        if not isinstance(eid, str) or not eid:
            errors.append("Element missing string @id")
            continue
        if eid in by_id:
            errors.append(f"Duplicate @id '{eid}'")
        by_id[eid] = elem
        if etype not in ALLOWED_SYSML_TYPES:
            errors.append(f"Element '{eid}' has unsupported @type '{etype}'")

    roots = 0
    for eid, elem in by_id.items():
        owner = elem.get("owner")
        if owner is None:
            roots += 1
        elif not isinstance(owner, dict) or owner.get("@id") not in by_id:
            errors.append(f"Element '{eid}' owner ref does not resolve")

        def _check_refs(val: Any, context: str, cur_eid: str = eid) -> None:
            if isinstance(val, dict):
                if "@id" in val and len(val) == 1:
                    if val["@id"] not in by_id:
                        errors.append(
                            f"Element '{cur_eid}' {context} unresolved ref '{val['@id']}'"
                        )
                else:
                    for k, v in val.items():
                        if k != "@id":
                            _check_refs(v, f"{context}.{k}", cur_eid)
            elif isinstance(val, list):
                for item in val:
                    _check_refs(item, context, cur_eid)

        _check_refs(elem, "")

    if roots != 1:
        errors.append(f"Expected exactly 1 root Package, found {roots}")
    return errors


def render_sysmlv2_textual(
    graph: ArchitectureGraph,
    *,
    variant: str | None = None,
) -> str:
    """Render deterministic OMG SysML v2 textual notation (`.sysml`).

    Follows SysML v2 port-direction syntax: `in`/`out item` declarations live inside `port def`,
    output `port` usages are unconjugated (`port p : MyPort;`), and input `port` usages use
    conjugation (`port p : ~MyPort;`).
    """
    pkg_name = _sysml_ident(graph.config.project_name)
    lines: list[str] = [
        f"/* Arction SysML v2 Textual Projection: {_sysml_comment(graph.config.project_name)}"
        + (f" (variant={_sysml_comment(variant)})" if variant else "")
        + " */",
        f"package {pkg_name} {{",
        "  private import ScalarValues::*;",
        "",
        "  metadata def ArctionMetadata {",
        "    attribute asil : String;",
        "    attribute variants : String;",
        "  }",
        "",
        "  package Requirements {",
    ]
    for req in graph.sorted_values(graph.requirements):
        rname = _sysml_ident(req.id)
        lines.append(f"    requirement def {rname} {{")
        req_doc = _sysml_comment(req.description or req.title)
        lines.append(f"      doc /* [{_sysml_comment(req.id)}] {req_doc} */")
        lines.append(f'      @ArctionMetadata {{ asil = "{req.asil.value}"; }}')
        lines.append("    }")
        lines.append(f"    requirement {rname}_req : {rname};")
    lines.append("  }")
    lines.append("")

    lines.append("  package Interfaces {")
    for sig in graph.sorted_values(graph.signals):
        tname = _iface_type_name(sig.id)
        pname = _iface_port_def_name(sig.id)
        lines.append(f"    item def {tname} {{")
        lines.append(f'      attribute datatype : String = "{sig.datatype}";')
        lines.append(f"      attribute bit_length : Integer = {sig.bit_length};")
        if sig.unit:
            lines.append(f'      attribute unit : String = "{_sysml_str(sig.unit)}";')
        lines.append(f'      @ArctionMetadata {{ asil = "{sig.asil.value}"; }}')
        lines.append("    }")
        lines.append(f"    port def {pname} {{")
        lines.append(f"      out item value : {tname};")
        lines.append("    }")
    for svc in graph.sorted_values(graph.services):
        tname = _iface_type_name(svc.id)
        pname = _iface_port_def_name(svc.id)
        lines.append(f"    interface def {tname} {{")
        lines.append(f'      attribute service_id : String = "0x{svc.service_id:04X}";')
        lines.append(f"      attribute major_version : Integer = {svc.major_version};")
        lines.append(f'      @ArctionMetadata {{ asil = "{svc.asil.value}"; }}')
        lines.append("    }")
        lines.append(f"    port def {pname} {{")
        lines.append("      in item request : String;")
        lines.append("      out item response : String;")
        lines.append("    }")
    lines.append("  }")
    lines.append("")

    lines.append("  package Functional {")
    for fn in graph.sorted_values(graph.functions):
        usage = _sysml_ident(fn.id)
        lines.append(f"    action {usage};")
        for cid in sorted(set(fn.component_refs)):
            component = _sysml_ident(cid.removeprefix("comp:"))
            lines.append(f"    allocate {usage} to {component};")
    for comp in graph.sorted_values(graph.components):
        cname = _sysml_ident(comp.name)
        cuse = _sysml_ident(comp.id.removeprefix("comp:"))
        lines.append(f"    part def {cname} {{")
        lines.append(f'      @ArctionMetadata {{ asil = "{comp.asil.value}"; }}')
        if comp.period_ms is not None:
            lines.append(f"      attribute period_ms : Real = {comp.period_ms:g};")
        if comp.wcet_ms is not None:
            lines.append(f"      attribute wcet_ms : Real = {comp.wcet_ms:g};")
        for p in comp.inputs:
            pname = _iface_port_def_name(p.interface_ref)
            lines.append(f"      port {p.name} : ~Interfaces::{pname};")
        for p in comp.outputs:
            pname = _iface_port_def_name(p.interface_ref)
            lines.append(f"      port {p.name} : Interfaces::{pname};")
        lines.append("    }")
        lines.append(f"    part {cuse} : {cname};")
    for chain in graph.sorted_values(graph.chains):
        lines.append(
            f"    /* FunctionalChain {chain.id} (budget={chain.e2e_latency_budget_ms:g}ms) */"
        )
        for step in chain.steps:
            sc, _, sp = parse_port_ref(step.from_port)
            dc, _, dp = parse_port_ref(step.to_port)
            s_use = _sysml_ident(sc.removeprefix("comp:"))
            d_use = _sysml_ident(dc.removeprefix("comp:"))
            lines.append(f"    flow from {s_use}.{sp} to {d_use}.{dp};")
    lines.append("  }")
    lines.append("")

    if graph.state_machines or graph.sequences or graph.timing_constraints:
        lines.append("  package Behavior {")
        for sm in graph.sorted_values(graph.state_machines):
            lines.append(f"    state def {_sysml_ident(sm.name)} {{")
            lines.append(f"      entry; then {sm.initial_state};")
            for st in sm.states:
                lines.append(f"      state {st.name};")
            for tr in sm.transitions:
                trig_part = (
                    f" accept {_sysml_ident(tr.trigger)}" if tr.trigger else ""
                )
                guard_part = f" /* guard: {_sysml_comment(tr.guard)} */" if tr.guard else ""
                dur_comment = (
                    f" /* max_duration_ms={tr.max_duration_ms:g} */"
                    if tr.max_duration_ms is not None
                    else ""
                )
                lines.append(
                    f"      transition first {tr.from_state}{trig_part}{guard_part} "
                    f"then {tr.to_state};{dur_comment}"
                )
            lines.append("    }")
        for seq in graph.sorted_values(graph.sequences):
            lines.append(f"    occurrence def {_sysml_ident(seq.name)} {{")
            for msg in seq.messages:
                sc, _, sp = parse_port_ref(msg.from_port)
                dc, _, dp = parse_port_ref(msg.to_port)
                s_use = _sysml_ident(sc.removeprefix("comp:"))
                d_use = _sysml_ident(dc.removeprefix("comp:"))
                lines.append(
                    f"      message of {_sysml_ident(msg.interface)} "
                    f"from Functional::{s_use}.{sp} to Functional::{d_use}.{dp};"
                )
            lines.append("    }")
        for tc in graph.sorted_values(graph.timing_constraints):
            lines.append(f"    constraint {_sysml_ident(tc.name)} {{")
            lines.append(f"      /* {tc.kind}: max_ms <= {tc.max_ms:g} */")
            lines.append("    }")
        lines.append("  }")
        lines.append("")

    lines.append("  package Topology {")
    for ecu in graph.sorted_values(graph.ecus):
        ename = _sysml_ident(ecu.name)
        lines.append(f"    part def {ename} {{")
        lines.append(f'      attribute ecu_type : String = "{ecu.ecu_type}";')
        lines.append(f'      attribute asil_capability : String = "{ecu.asil_capability.value}";')
        lines.append(f'      attribute os_platform : String = "{ecu.os_platform}";')
        for eth in ecu.ethernet_ports:
            lines.append(f"      port {eth.name};")
        lines.append("    }")
    for bus in graph.sorted_values(graph.buses):
        bname = _sysml_ident(bus.name)
        lines.append(f"    connection def {bname} {{")
        lines.append(f'      attribute bus_type : String = "{bus.bus_type}";')
        lines.append(f"      attribute bitrate_kbps : Real = {bus.effective_bitrate_kbps:g};")
        lines.append(f"      attribute bitrate_bps : Integer = {bus.effective_bitrate_bps};")
        lines.append("    }")
    for pdom in graph.sorted_values(graph.power_domains):
        pname = _sysml_ident(pdom.name)
        lines.append(f"    part def {pname} {{")
        lines.append(f"      attribute supply_voltage_v : Real = {pdom.supply_voltage_v:g};")
        for ch in pdom.channels:
            lines.append(
                f"      attribute {_sysml_ident(ch.name)}_rated_a : Real = {ch.rated_current_a:g};"
            )
        lines.append("    }")
    lines.append("    part vehicle {")
    for ecu in graph.sorted_values(graph.ecus):
        euse = _sysml_ident(ecu.id.removeprefix("ecu:"))
        lines.append(f"      part {euse} : {_sysml_ident(ecu.name)};")
    for cable in graph.sorted_values(graph.ethernet_links):
        src_name = _sysml_ident(cable.a.ecu_ref.removeprefix("ecu:"))
        dst_name = _sysml_ident(cable.b.ecu_ref.removeprefix("ecu:"))
        lines.append(f"      connect {src_name}.{cable.a.port} to {dst_name}.{cable.b.port};")
    lines.append("    }")
    lines.append("  }")
    lines.append("")

    lines.append("  package Deployment {")
    for alloc in graph.sorted_values(graph.allocations):
        cuse = _sysml_ident(alloc.component_ref.removeprefix("comp:"))
        euse = _sysml_ident(alloc.ecu_ref.removeprefix("ecu:"))
        lines.append(f"    allocate Functional::{cuse} to Topology::vehicle.{euse};")
    lines.append("  }")
    lines.append("}")
    return "\n".join(lines) + "\n"


def export_sysmlv2(
    graph: ArchitectureGraph,
    out_dir: Path,
    *,
    variant: str | None = None,
) -> list[Path]:
    """Export validated SysML v2 API JSON (`model.json`) and textual notation (`model.sysml`)."""
    out_dir.mkdir(parents=True, exist_ok=True)
    elements = build_sysmlv2_elements(graph, variant=variant)
    val_errors = validate_sysml_json(elements)
    if val_errors:
        raise RuntimeError(f"SysML v2 self-validation failed: {'; '.join(val_errors[:5])}")

    json_path = out_dir / "model.json"
    json_path.write_text(
        json.dumps(elements, indent=2, sort_keys=True) + "\n",
        encoding="utf-8",
    )
    sysml_path = out_dir / "model.sysml"
    sysml_path.write_text(render_sysmlv2_textual(graph, variant=variant), encoding="utf-8")
    return [json_path, sysml_path]
