"""150% -> 100% Vehicle Variant Slicer and Tier-1 Supplier ECU Slicer."""

from __future__ import annotations

from collections.abc import Iterable
from pathlib import Path
from typing import TypeVar

from arction.core.graph import ArchitectureGraph, build_graph
from arction.core.loader import LoadedProject
from arction.core.variant_expr import evaluate_variant_spec
from arction.schema.common import BaseEntity, VariantSpec, parse_port_ref
from arction.schema.deployment import CommunicationBinding
from arction.schema.functional import FunctionalChain, LogicalComponent
from arction.schema.interfaces import Frame
from arction.schema.topology import ECU, NetworkBus, PowerDomain
from arction.schema.variants import FeatureFlag, VehicleVariant

_E = TypeVar("_E", bound=BaseEntity)


def _strip_variant_expr(entity: _E) -> _E:
    """Clear 150% variant expression metadata when producing a Tier-1 ECU slice."""
    return entity.model_copy(update={"variants": ["all"]})


def _is_active(
    spec: VariantSpec | None,
    variant: VehicleVariant,
    features: dict[str, FeatureFlag],
) -> bool:
    return evaluate_variant_spec(spec, variant, features)


def _collect_surviving_ids(
    *,
    entity_groups: Iterable[Iterable[object]],
    power_domains: Iterable[PowerDomain],
    extra_ids: Iterable[str] = (),
) -> set[str]:
    """Collect IDs of all entities (and nested FuseChannels) retained in a slice."""
    kept: set[str] = set(extra_ids)
    for group in entity_groups:
        for item in group:
            eid = getattr(item, "id", None)
            if isinstance(eid, str):
                kept.add(eid)
    for pdom in power_domains:
        kept.add(pdom.id)
        for ch in pdom.channels:
            kept.add(ch.id)
    return kept


def slice_project_variant(project: LoadedProject, variant_id: str) -> LoadedProject:
    """Slice a 150% LoadedProject into a 100% LoadedProject for `variant_id`.

    Evaluates `variants` on all top-level entities AND child-level `variants`
    on `FrameSignalMapping`, `FunctionalChainStep`, and `Port`.
    """
    variant_map = {v.id: v for v in project.variants}
    if variant_id not in variant_map:
        available = ", ".join(sorted(variant_map)) or "(none)"
        raise ValueError(f"Unknown variant '{variant_id}' (declared: {available})")

    variant = variant_map[variant_id]
    features = {f.id: f for f in project.features}

    sliced_components: list[LogicalComponent] = []
    for comp in project.logical_components:
        if not _is_active(comp.variants, variant, features):
            continue
        active_inputs = [p for p in comp.inputs if _is_active(p.variants, variant, features)]
        active_outputs = [p for p in comp.outputs if _is_active(p.variants, variant, features)]
        sliced_components.append(
            comp.model_copy(update={"inputs": active_inputs, "outputs": active_outputs})
        )

    sliced_chains: list[FunctionalChain] = []
    for chain in project.functional_chains:
        if not _is_active(chain.variants, variant, features):
            continue
        active_steps = [s for s in chain.steps if _is_active(s.variants, variant, features)]
        if active_steps:
            sliced_chains.append(chain.model_copy(update={"steps": active_steps}))

    sliced_frames: list[Frame] = []
    for frame in project.frames:
        if not _is_active(frame.variants, variant, features):
            continue
        active_mappings = [m for m in frame.signals if _is_active(m.variants, variant, features)]
        sliced_frames.append(frame.model_copy(update={"signals": active_mappings}))

    sliced_reqs = [r for r in project.requirements if _is_active(r.variants, variant, features)]
    sliced_signals = [s for s in project.signals if _is_active(s.variants, variant, features)]
    sliced_services = [s for s in project.services if _is_active(s.variants, variant, features)]
    sliced_dids = [d for d in project.dids if _is_active(d.variants, variant, features)]
    sliced_dtcs = [d for d in project.dtcs if _is_active(d.variants, variant, features)]
    sliced_ecus = [e for e in project.ecus if _is_active(e.variants, variant, features)]
    active_ecu_ids = {e.id for e in sliced_ecus}

    sliced_networks: list[NetworkBus] = []
    for b in project.networks:
        if not _is_active(b.variants, variant, features):
            continue
        pruned_nodes = [n for n in b.nodes if n in active_ecu_ids]
        sliced_networks.append(b.model_copy(update={"nodes": pruned_nodes}))

    sliced_pdoms: list[PowerDomain] = []
    for p in project.power_domains:
        if not _is_active(p.variants, variant, features):
            continue
        active_channels = [ch for ch in p.channels if _is_active(ch.variants, variant, features)]
        host_ref = p.host_ecu_ref if p.host_ecu_ref in active_ecu_ids else None
        sliced_pdoms.append(
            p.model_copy(update={"host_ecu_ref": host_ref, "channels": active_channels})
        )

    sliced_allocs = [
        a for a in project.software_allocations if _is_active(a.variants, variant, features)
    ]

    sliced_bindings: list[CommunicationBinding] = []
    for bind in project.communication_bindings:
        if not _is_active(bind.variants, variant, features):
            continue
        if bind.frame_binding is not None:
            fb = bind.frame_binding
            if fb.tx_ecu_ref not in active_ecu_ids:
                continue
            pruned_rx = [r for r in fb.rx_ecu_refs if r in active_ecu_ids]
            sliced_bindings.append(
                bind.model_copy(
                    update={"frame_binding": fb.model_copy(update={"rx_ecu_refs": pruned_rx})}
                )
            )
        elif bind.service_binding is not None:
            sb = bind.service_binding
            if sb.provider_ecu_ref not in active_ecu_ids:
                continue
            pruned_cons = [c for c in sb.consumer_ecu_refs if c in active_ecu_ids]
            sliced_bindings.append(
                bind.model_copy(
                    update={
                        "service_binding": sb.model_copy(
                            update={"consumer_ecu_refs": pruned_cons}
                        )
                    }
                )
            )
        else:
            sliced_bindings.append(bind)

    sliced_routings = [
        r for r in project.signal_routings if _is_active(r.variants, variant, features)
    ]
    sliced_pinouts = [
        p for p in project.pinout_mappings if _is_active(p.variants, variant, features)
    ]
    kept_ids = _collect_surviving_ids(
        entity_groups=(
            sliced_reqs,
            sliced_components,
            sliced_chains,
            sliced_signals,
            sliced_frames,
            sliced_services,
            sliced_dids,
            sliced_dtcs,
            sliced_ecus,
            sliced_networks,
            sliced_allocs,
            sliced_bindings,
            sliced_routings,
            sliced_pinouts,
            project.features,
            project.variants,
        ),
        power_domains=sliced_pdoms,
    )

    return LoadedProject(
        root=project.root,
        config=project.config,
        requirements=sliced_reqs,
        logical_components=sliced_components,
        functional_chains=sliced_chains,
        signals=sliced_signals,
        frames=sliced_frames,
        services=sliced_services,
        dids=sliced_dids,
        dtcs=sliced_dtcs,
        ecus=sliced_ecus,
        networks=sliced_networks,
        power_domains=sliced_pdoms,
        software_allocations=sliced_allocs,
        communication_bindings=sliced_bindings,
        signal_routings=sliced_routings,
        pinout_mappings=sliced_pinouts,
        features=list(project.features),
        variants=list(project.variants),
        locations={k: v for k, v in project.locations.items() if k in kept_ids},
        all_locations={k: list(v) for k, v in project.all_locations.items() if k in kept_ids},
        errors=list(project.errors),
    )


def slice_ecu_graph(graph: ArchitectureGraph, ecu_id: str) -> ArchitectureGraph:
    """Extract a self-contained Tier-1 supplier ArchitectureGraph for `ecu_id`.

    Includes only the buses, frames, signals, services, pinouts, allocations,
    power feeds, and requirements directly relevant to `ecu_id`, stripping all
    unrelated OEM vehicle IP. Peer ECUs that directly communicate with `ecu_id`
    are retained as minimal boundary stubs (no internal connectors or power).
    """
    target_ecu = graph.ecus.get(ecu_id)
    if target_ecu is None:
        available = ", ".join(sorted(graph.ecus)) or "(none)"
        raise ValueError(f"Unknown ECU '{ecu_id}' (available: {available})")

    # 1. Select relevant communication bindings, frames, signals, services, buses, peer ECUs
    kept_bindings: list[CommunicationBinding] = []
    kept_binding_ids: set[str] = set()
    kept_frame_ids: set[str] = set()
    kept_signal_ids: set[str] = set()
    kept_service_ids: set[str] = set()
    kept_bus_ids: set[str] = set()
    peer_ecu_ids: set[str] = set()
    eth_peer_ecu_ids: set[str] = set()

    for bind in graph.sorted_values(graph.comm_bindings):
        if bind.frame_binding is not None:
            fb = bind.frame_binding
            if fb.tx_ecu_ref == ecu_id:
                kept_bindings.append(_strip_variant_expr(bind))
                kept_binding_ids.add(bind.id)
                kept_frame_ids.add(fb.frame_ref)
                kept_bus_ids.add(fb.bus_ref)
                for rx in fb.rx_ecu_refs:
                    if rx != ecu_id:
                        peer_ecu_ids.add(rx)
            elif ecu_id in fb.rx_ecu_refs:
                # Trim sibling receivers so unrelated ECUs are never leaked to this Tier-1
                trimmed_fb = fb.model_copy(update={"rx_ecu_refs": [ecu_id]})
                kept_bindings.append(
                    _strip_variant_expr(bind.model_copy(update={"frame_binding": trimmed_fb}))
                )
                kept_binding_ids.add(bind.id)
                kept_frame_ids.add(fb.frame_ref)
                kept_bus_ids.add(fb.bus_ref)
                peer_ecu_ids.add(fb.tx_ecu_ref)
        elif bind.service_binding is not None:
            sb = bind.service_binding
            if sb.provider_ecu_ref == ecu_id:
                kept_bindings.append(_strip_variant_expr(bind))
                kept_binding_ids.add(bind.id)
                kept_service_ids.add(sb.service_ref)
                kept_bus_ids.add(sb.bus_ref)
                for cons in sb.consumer_ecu_refs:
                    if cons != ecu_id:
                        peer_ecu_ids.add(cons)
                        eth_peer_ecu_ids.add(cons)
            elif ecu_id in sb.consumer_ecu_refs:
                # Trim sibling consumers so unrelated ECUs are never leaked to this Tier-1
                trimmed_sb = sb.model_copy(update={"consumer_ecu_refs": [ecu_id]})
                kept_bindings.append(
                    _strip_variant_expr(bind.model_copy(update={"service_binding": trimmed_sb}))
                )
                kept_binding_ids.add(bind.id)
                kept_service_ids.add(sb.service_ref)
                kept_bus_ids.add(sb.bus_ref)
                peer_ecu_ids.add(sb.provider_ecu_ref)
                eth_peer_ecu_ids.add(sb.provider_ecu_ref)

    # Also include buses connected to ecu_id via bus.nodes or pinouts
    for bus in graph.sorted_values(graph.buses):
        if ecu_id in bus.nodes:
            kept_bus_ids.add(bus.id)

    kept_pinouts = [
        _strip_variant_expr(p) for p in graph.sorted_values(graph.pinouts) if p.ecu_ref == ecu_id
    ]
    pinout_comp_ids: set[str] = set()
    for p in kept_pinouts:
        if p.logical_ref.startswith("bus:"):
            kept_bus_ids.add(p.logical_ref)
        else:
            p_comp_id, _, _ = parse_port_ref(p.logical_ref)
            pinout_comp_ids.add(p_comp_id)

    kept_routings = [
        _strip_variant_expr(r)
        for r in graph.sorted_values(graph.routings)
        if r.gateway_ecu_ref == ecu_id
    ]
    routed_frame_ids: set[str] = set()
    for r in kept_routings:
        kept_bus_ids.add(r.source_bus_ref)
        kept_bus_ids.add(r.target_bus_ref)
        if r.signal_ref is not None:
            kept_signal_ids.add(r.signal_ref)
        if r.frame_ref is not None:
            kept_frame_ids.add(r.frame_ref)
            routed_frame_ids.add(r.frame_ref)
        if r.target_frame_ref is not None:
            kept_frame_ids.add(r.target_frame_ref)
            routed_frame_ids.add(r.target_frame_ref)

    # Ensure frames routed by this gateway ECU retain their FrameBindings for DBC/ARXML export
    for rfid in sorted(routed_frame_ids):
        for bind in graph.frame_bindings_by_frame.get(rfid, ()):
            if bind.id in kept_binding_ids or bind.frame_binding is None:
                continue
            fb = bind.frame_binding
            if fb.bus_ref not in kept_bus_ids:
                continue
            trimmed_fb = fb.model_copy(update={"rx_ecu_refs": [ecu_id]})
            kept_bindings.append(
                _strip_variant_expr(bind.model_copy(update={"frame_binding": trimmed_fb}))
            )
            kept_binding_ids.add(bind.id)
            if fb.tx_ecu_ref != ecu_id:
                peer_ecu_ids.add(fb.tx_ecu_ref)

    # Collect all signals packed in kept frames (including E2E CRC/Counter signals)
    kept_frames = [
        _strip_variant_expr(
            graph.frames[fid].model_copy(
                update={
                    "signals": [
                        m.model_copy(update={"variants": None})
                        for m in graph.frames[fid].signals
                    ]
                }
            )
        )
        for fid in sorted(kept_frame_ids)
        if fid in graph.frames
    ]
    for frm in kept_frames:
        for mapping in frm.signals:
            kept_signal_ids.add(mapping.signal_ref)
        if frm.e2e_protection is not None:
            kept_signal_ids.add(frm.e2e_protection.crc_signal_ref)
            kept_signal_ids.add(frm.e2e_protection.counter_signal_ref)

    # 2. Select allocations and logical components deployed on ecu_id (plus pinout-referenced comps)
    kept_allocs = [
        _strip_variant_expr(a)
        for a in graph.sorted_values(graph.allocations)
        if a.ecu_ref == ecu_id
    ]
    kept_comp_ids = {a.component_ref for a in kept_allocs} | pinout_comp_ids
    kept_comps = [
        _strip_variant_expr(
            graph.components[cid].model_copy(
                update={
                    "inputs": [
                        p.model_copy(update={"variants": None})
                        for p in graph.components[cid].inputs
                    ],
                    "outputs": [
                        p.model_copy(update={"variants": None})
                        for p in graph.components[cid].outputs
                    ],
                }
            )
        )
        for cid in sorted(kept_comp_ids)
        if cid in graph.components
    ]
    for comp in kept_comps:
        for port in (*comp.inputs, *comp.outputs):
            if port.interface_ref.startswith("sig:"):
                kept_signal_ids.add(port.interface_ref)
            elif port.interface_ref.startswith("svc:"):
                kept_service_ids.add(port.interface_ref)

    # 3. Build minimal peer ECU stubs (no peer connectors, power_in, tags, variants, or req_refs)
    sliced_ecus: list[ECU] = [_strip_variant_expr(target_ecu)]
    for peer_id in sorted(peer_ecu_ids):
        peer = graph.ecus.get(peer_id)
        if peer is not None:
            sliced_ecus.append(
                peer.model_copy(
                    update={
                        "connectors": [],
                        "power_in": None,
                        "req_refs": [],
                        "tags": [],
                        "variants": ["all"],
                        "ip_address": peer.ip_address if peer_id in eth_peer_ecu_ids else None,
                        "description": f"Boundary peer ECU communicating with {ecu_id}",
                    }
                )
            )
    valid_ecu_ids = {e.id for e in sliced_ecus}

    # 4. Trim buses to only valid ECUs in this slice
    sliced_buses: list[NetworkBus] = []
    for bus_id in sorted(kept_bus_ids):
        target_bus = graph.buses.get(bus_id)
        if target_bus is not None:
            sliced_buses.append(
                _strip_variant_expr(
                    target_bus.model_copy(
                        update={"nodes": [n for n in target_bus.nodes if n in valid_ecu_ids]}
                    )
                )
            )

    # 5. Trim power domains to only fuse channels feeding ecu_id (or hosted by ecu_id)
    needed_fuse_id = target_ecu.power_in.source_ref if target_ecu.power_in else None
    sliced_pdoms: list[PowerDomain] = []
    for pdom in graph.sorted_values(graph.power_domains):
        if pdom.host_ecu_ref == ecu_id:
            clean_channels = [ch.model_copy(update={"variants": ["all"]}) for ch in pdom.channels]
            sliced_pdoms.append(
                _strip_variant_expr(pdom.model_copy(update={"channels": clean_channels}))
            )
        elif needed_fuse_id is not None:
            matching_ch = [
                ch.model_copy(update={"variants": ["all"]})
                for ch in pdom.channels
                if ch.id == needed_fuse_id
            ]
            if matching_ch:
                sliced_pdoms.append(
                    _strip_variant_expr(
                        pdom.model_copy(
                            update={
                                "host_ecu_ref": (
                                    pdom.host_ecu_ref
                                    if pdom.host_ecu_ref in valid_ecu_ids
                                    else None
                                ),
                                "channels": matching_ch,
                            }
                        )
                    )
                )

    kept_signals = [
        _strip_variant_expr(graph.signals[sid])
        for sid in sorted(kept_signal_ids)
        if sid in graph.signals
    ]
    kept_services = [
        _strip_variant_expr(graph.services[sid])
        for sid in sorted(kept_service_ids)
        if sid in graph.services
    ]

    # 6. Retain only requirements referenced by surviving entities
    needed_req_ids: set[str] = set()
    for entity in (
        *kept_comps,
        *kept_signals,
        *kept_frames,
        *kept_services,
        *sliced_ecus,
        *sliced_buses,
        *sliced_pdoms,
        *kept_allocs,
        *kept_bindings,
        *kept_routings,
        *kept_pinouts,
    ):
        needed_req_ids.update(entity.req_refs)
    for pdom in sliced_pdoms:
        for ch in pdom.channels:
            needed_req_ids.update(ch.req_refs)

    kept_reqs = [
        graph.requirements[rid].model_copy(update={"variants": ["all"]})
        for rid in sorted(needed_req_ids)
        if rid in graph.requirements
    ]

    kept_ids = _collect_surviving_ids(
        entity_groups=(
            kept_reqs,
            kept_comps,
            kept_signals,
            kept_frames,
            kept_services,
            sliced_ecus,
            sliced_buses,
            kept_allocs,
            kept_bindings,
            kept_routings,
            kept_pinouts,
        ),
        power_domains=sliced_pdoms,
    )

    sliced_config = graph.config.model_copy(update={"default_variant": None})
    sliced_project = LoadedProject(
        root=Path("."),
        config=sliced_config,
        requirements=kept_reqs,
        logical_components=kept_comps,
        functional_chains=[],
        signals=kept_signals,
        frames=kept_frames,
        services=kept_services,
        ecus=sliced_ecus,
        networks=sliced_buses,
        power_domains=sliced_pdoms,
        software_allocations=kept_allocs,
        communication_bindings=kept_bindings,
        signal_routings=kept_routings,
        pinout_mappings=kept_pinouts,
        features=[],
        variants=[],
        locations={k: v for k, v in graph.locations.items() if k in kept_ids},
    )
    sliced_graph, diags = build_graph(sliced_project)
    if diags:
        summary = "; ".join(d.format() for d in diags)
        raise RuntimeError(f"Internal error while slicing ECU '{ecu_id}': {summary}")
    return sliced_graph
