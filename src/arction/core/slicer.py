"""150% -> 100% Vehicle Variant Slicer and Tier-1 Supplier ECU Slicer."""

from __future__ import annotations

from collections.abc import Iterable
from pathlib import Path
from typing import Any, TypeVar

from arction.core.design import function_requirements
from arction.core.ethernet import has_physical_members, physical_path
from arction.core.graph import ArchitectureGraph, build_graph
from arction.core.loader import LoadedProject
from arction.core.variant_expr import evaluate_variant_spec, resolve_inherited_variant
from arction.schema.behavior import Sequence as BehaviorSequence
from arction.schema.behavior import StateMachine
from arction.schema.common import BaseEntity, VariantSpec, parse_port_ref, parse_state_ref
from arction.schema.deployment import CommunicationBinding
from arction.schema.functional import FunctionalChain, LogicalComponent
from arction.schema.harness import (
    EcuPinEndpoint,
    Endpoint,
    FuseEndpoint,
    Harness,
    InlineEndpoint,
    SpliceEndpoint,
    Wire,
)
from arction.schema.interfaces import DiagnosticDid, DiagnosticDtc, Frame
from arction.schema.project import AlmSettings, SysmlSettings
from arction.schema.safety import SCHEMA_1_4_SAFETY_COLLECTIONS
from arction.schema.security import (
    SCHEMA_1_5_SECURITY_COLLECTIONS,
    SCHEMA_1_6_SECURITY_COLLECTIONS,
    OtaCampaign,
)
from arction.schema.topology import ECU, BomCatalogItem, NetworkBus, PowerDomain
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
    harnesses: Iterable[Harness] = (),
    extra_ids: Iterable[str] = (),
) -> set[str]:
    """Collect IDs of all entities (and nested FuseChannels / Harness items) retained in a slice."""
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
    for hrn in harnesses:
        kept.add(hrn.id)
        for sp in hrn.splices:
            kept.add(sp.id)
        for inl in hrn.inline_connectors:
            kept.add(inl.id)
        for w in hrn.wires:
            kept.add(w.id)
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

    variant = resolve_inherited_variant(variant_id, variant_map)
    features = {f.id: f for f in project.features}

    sliced_reqs = [r for r in project.requirements if _is_active(r.variants, variant, features)]
    sliced_signals = [s for s in project.signals if _is_active(s.variants, variant, features)]
    sliced_services = [s for s in project.services if _is_active(s.variants, variant, features)]
    active_signal_ids = {s.id for s in sliced_signals}
    active_service_ids = {s.id for s in sliced_services}
    active_iface_ids = active_signal_ids | active_service_ids

    sliced_components: list[LogicalComponent] = []
    for comp in project.logical_components:
        if not _is_active(comp.variants, variant, features):
            continue
        active_inputs = [
            p
            for p in comp.inputs
            if _is_active(p.variants, variant, features) and p.interface_ref in active_iface_ids
        ]
        active_outputs = [
            p
            for p in comp.outputs
            if _is_active(p.variants, variant, features) and p.interface_ref in active_iface_ids
        ]
        sliced_components.append(
            comp.model_copy(update={"inputs": active_inputs, "outputs": active_outputs})
        )
    active_comp_ids = {c.id for c in sliced_components}

    # A function can list alternative implementations for different trims.
    # An active child still requires its parent in the current variant.
    sliced_functions = [
        fn.model_copy(
            update={"component_refs": [c for c in fn.component_refs if c in active_comp_ids]}
        )
        for fn in project.functions
        if _is_active(fn.variants, variant, features)
    ]

    sliced_chains: list[FunctionalChain] = []
    for chain in project.functional_chains:
        if not _is_active(chain.variants, variant, features):
            continue
        active_steps = [
            s
            for s in chain.steps
            if _is_active(s.variants, variant, features)
            and s.interface in active_iface_ids
            and parse_port_ref(s.from_port)[0] in active_comp_ids
            and parse_port_ref(s.to_port)[0] in active_comp_ids
        ]
        if active_steps:
            sliced_chains.append(chain.model_copy(update={"steps": active_steps}))
    active_chain_ids = {c.id for c in sliced_chains}

    sliced_state_machines: list[StateMachine] = []
    for sm in project.state_machines:
        if not _is_active(sm.variants, variant, features):
            continue
        active_states = [
            st.model_copy(
                update={"active_chains": [c for c in st.active_chains if c in active_chain_ids]}
            )
            for st in sm.states
        ]
        active_transitions = [
            tr for tr in sm.transitions if _is_active(tr.variants, variant, features)
        ]
        sliced_state_machines.append(
            sm.model_copy(update={"states": active_states, "transitions": active_transitions})
        )
    active_sm_ids = {sm.id for sm in sliced_state_machines}

    sliced_sequences: list[BehaviorSequence] = []
    for seq in project.sequences:
        if not _is_active(seq.variants, variant, features):
            continue
        if seq.chain_ref is not None and seq.chain_ref not in active_chain_ids:
            continue
        if seq.in_state is not None:
            sm_prefix = parse_state_ref(seq.in_state)[0]
            if sm_prefix not in active_sm_ids:
                continue
        active_msgs = [
            m
            for m in seq.messages
            if _is_active(m.variants, variant, features)
            and m.interface in active_iface_ids
            and parse_port_ref(m.from_port)[0] in active_comp_ids
            and parse_port_ref(m.to_port)[0] in active_comp_ids
        ]
        if active_msgs:
            sliced_sequences.append(seq.model_copy(update={"messages": active_msgs}))

    sliced_timing_constraints = [
        tc
        for tc in project.timing_constraints
        if _is_active(tc.variants, variant, features)
        and (tc.chain_ref is None or tc.chain_ref in active_chain_ids)
        and (
            tc.transition_from is None
            or parse_state_ref(tc.transition_from)[0] in active_sm_ids
        )
        and (
            tc.transition_to is None
            or parse_state_ref(tc.transition_to)[0] in active_sm_ids
        )
    ]

    sliced_pdus = [
        pdu.model_copy(
            update={
                "signal_refs": [s for s in pdu.signal_refs if s in active_signal_ids],
                "alive_counter_signal_ref": (
                    pdu.alive_counter_signal_ref
                    if pdu.alive_counter_signal_ref in active_signal_ids
                    else None
                ),
            }
        )
        for pdu in project.pdus
        if _is_active(pdu.variants, variant, features)
    ]
    active_pdu_ids = {p.id for p in sliced_pdus}

    sliced_frames: list[Frame] = []
    for frame in project.frames:
        if not _is_active(frame.variants, variant, features):
            continue
        active_mappings = [
            m
            for m in frame.signals
            if _is_active(m.variants, variant, features) and m.signal_ref in active_signal_ids
        ]
        active_pdu_refs = [p for p in frame.pdu_refs if p in active_pdu_ids]
        sliced_frames.append(
            frame.model_copy(update={"signals": active_mappings, "pdu_refs": active_pdu_refs})
        )
    active_frame_ids = {f.id for f in sliced_frames}

    sliced_dids: list[DiagnosticDid] = []
    for did in project.dids:
        if not _is_active(did.variants, variant, features):
            continue
        pruned_sigs = [s for s in did.signal_refs if s in active_signal_ids]
        if did.signal_refs and not pruned_sigs:
            continue
        sliced_dids.append(did.model_copy(update={"signal_refs": pruned_sigs}))

    sliced_dtcs: list[DiagnosticDtc] = []
    for dtc in project.dtcs:
        if not _is_active(dtc.variants, variant, features):
            continue
        pruned_sigs = [s for s in dtc.signal_refs if s in active_signal_ids]
        sliced_dtcs.append(dtc.model_copy(update={"signal_refs": pruned_sigs}))

    active_did_ids = {d.id for d in sliced_dids}
    active_dtc_ids = {d.id for d in sliced_dtcs}
    sliced_diag_services = [
        uds.model_copy(
            update={
                "did_refs": [d for d in uds.did_refs if d in active_did_ids],
                "dtc_refs": [d for d in uds.dtc_refs if d in active_dtc_ids],
            }
        )
        for uds in project.diagnostic_services
        if _is_active(uds.variants, variant, features)
    ]
    active_uds_ids = {u.id for u in sliced_diag_services}

    sliced_bom_catalog = [
        bom for bom in project.bom_catalog if _is_active(bom.variants, variant, features)
    ]
    active_bom_ids = {bom.id for bom in sliced_bom_catalog}

    pre_ecus = [e for e in project.ecus if _is_active(e.variants, variant, features)]
    active_ecu_ids = {e.id for e in pre_ecus}

    sliced_networks: list[NetworkBus] = []
    for b in project.networks:
        if not _is_active(b.variants, variant, features):
            continue
        pruned_nodes = [n for n in b.nodes if n in active_ecu_ids]
        controllers = {k: v for k, v in b.controller_names.items() if k in active_ecu_ids}
        lin_master = b.lin_master_ref if b.lin_master_ref in active_ecu_ids else None
        lin_tables = [
            tbl.model_copy(
                update={
                    "slots": [
                        sl
                        for sl in tbl.slots
                        if sl.frame_ref is None or sl.frame_ref in active_frame_ids
                    ]
                }
            )
            for tbl in b.lin_schedule_tables
        ]
        sliced_networks.append(
            b.model_copy(
                update={
                    "nodes": pruned_nodes,
                    "controller_names": controllers,
                    "lin_master_ref": lin_master,
                    "lin_schedule_tables": lin_tables,
                    "allowed_vlan_routers": [
                        r for r in b.allowed_vlan_routers if r in active_ecu_ids
                    ],
                    "bom_refs": [ref for ref in b.bom_refs if ref in active_bom_ids],
                }
            )
        )
    active_bus_ids = {b.id for b in sliced_networks}
    sliced_nm_clusters = [
        nm.model_copy(
            update={
                "sleep_allowed_pdu_refs": [
                    p for p in nm.sleep_allowed_pdu_refs if p in active_pdu_ids
                ],
                "wake_ecu_refs": [e for e in nm.wake_ecu_refs if e in active_ecu_ids],
            }
        )
        for nm in project.nm_clusters
        if _is_active(nm.variants, variant, features) and nm.bus_ref in active_bus_ids
    ]

    sliced_pdoms: list[PowerDomain] = []
    active_fuse_ids: set[str] = set()
    all_pdom_ids = {p.id for p in project.power_domains}
    pre_pdoms = [p for p in project.power_domains if _is_active(p.variants, variant, features)]
    active_pdom_ids = {p.id for p in pre_pdoms}
    for p in pre_pdoms:
        active_channels = [ch for ch in p.channels if _is_active(ch.variants, variant, features)]
        active_fuse_ids.update(ch.id for ch in active_channels)
        host_ref = p.host_ecu_ref if p.host_ecu_ref in active_ecu_ids else None
        source_ref = (
            p.source_ref
            if p.source_ref is None
            or p.source_ref not in all_pdom_ids
            or p.source_ref in active_pdom_ids
            else None
        )
        sliced_pdoms.append(
            p.model_copy(
                update={
                    "host_ecu_ref": host_ref,
                    "source_ref": source_ref,
                    "channels": active_channels,
                    "bom_refs": [ref for ref in p.bom_refs if ref in active_bom_ids],
                }
            )
        )

    sliced_ecus: list[ECU] = []
    for ecu in pre_ecus:
        power_in = (
            ecu.power_in
            if ecu.power_in is not None and ecu.power_in.source_ref in active_fuse_ids
            else None
        )
        power_in_redundant = (
            ecu.power_in_redundant
            if ecu.power_in_redundant is not None
            and ecu.power_in_redundant.source_ref in active_fuse_ids
            else None
        )
        if power_in is None and power_in_redundant is not None:
            power_in, power_in_redundant = power_in_redundant, None
        updates: dict[str, object] = {}
        if power_in is not ecu.power_in:
            updates["power_in"] = power_in
        if power_in_redundant is not ecu.power_in_redundant:
            updates["power_in_redundant"] = power_in_redundant
        if ecu.bus_interfaces:
            pruned_ifaces = [
                iface.model_copy(update={"assigned_bus_ref": None})
                if (
                    iface.assigned_bus_ref is not None
                    and iface.assigned_bus_ref not in active_bus_ids
                )
                else iface
                for iface in ecu.bus_interfaces
            ]
            updates["bus_interfaces"] = pruned_ifaces
        if ecu.bom_refs:
            pruned_boms = [ref for ref in ecu.bom_refs if ref in active_bom_ids]
            if pruned_boms != ecu.bom_refs:
                updates["bom_refs"] = pruned_boms
        sliced_ecus.append(ecu.model_copy(update=updates) if updates else ecu)

    def _endpoint_active(ep: Endpoint) -> bool:
        if isinstance(ep, EcuPinEndpoint):
            return ep.ecu_ref in active_ecu_ids
        if isinstance(ep, FuseEndpoint):
            return ep.fuse_ref in active_fuse_ids
        return True

    sliced_harnesses: list[Harness] = []
    active_wire_ids: set[str] = set()
    pre_harnesses: list[tuple[Harness, list[Wire]]] = []
    for hrn in project.harnesses:
        if not _is_active(hrn.variants, variant, features):
            continue
        active_wires = [
            w
            for w in hrn.wires
            if _is_active(w.variants, variant, features)
            and _endpoint_active(w.from_end)
            and _endpoint_active(w.to_end)
            and (w.bus_ref is None or w.bus_ref in active_bus_ids)
            and (w.fuse_ref is None or w.fuse_ref in active_fuse_ids)
        ]
        active_wire_ids.update(w.id for w in active_wires)
        pre_harnesses.append((hrn, active_wires))
    for hrn, active_wires in pre_harnesses:
        cleaned_wires = [
            w.model_copy(
                update={
                    "twisted_with": (
                        w.twisted_with if w.twisted_with in active_wire_ids else None
                    )
                }
            )
            for w in active_wires
        ]
        sliced_harnesses.append(hrn.model_copy(update={"wires": cleaned_wires}))

    active_harness_ids = {h.id for h in sliced_harnesses}
    sliced_links = [
        link.model_copy(
            update={
                "harness_ref": (
                    None
                    if link.harness_ref is not None and link.harness_ref not in active_harness_ids
                    else link.harness_ref
                ),
                "bom_refs": [ref for ref in link.bom_refs if ref in active_bom_ids],
            }
        )
        for link in project.ethernet_links
        if _is_active(link.variants, variant, features)
        and link.a.ecu_ref in active_ecu_ids
        and link.b.ecu_ref in active_ecu_ids
    ]
    active_link_ids = {link.id for link in sliced_links}
    # Prune Ethernet standby/FRER references to links and ECUs surviving this variant slice.
    pruned_networks: list[NetworkBus] = []
    for bus in sliced_networks:
        standby = [ref for ref in bus.standby_link_refs if ref in active_link_ids]
        frer_streams = [
            stream.model_copy(
                update={
                    "paths": [
                        path
                        for path in stream.paths
                        if path and all(link_ref in active_link_ids for link_ref in path)
                    ]
                }
            )
            for stream in bus.frer_streams
            if {
                stream.source_ref,
                stream.replication_ref,
                stream.elimination_ref,
                stream.destination_ref,
            }.issubset(active_ecu_ids)
        ]
        frer_streams = [s for s in frer_streams if len(s.paths) >= 2]
        if standby != bus.standby_link_refs or frer_streams != bus.frer_streams:
            pruned_networks.append(
                bus.model_copy(
                    update={"standby_link_refs": standby, "frer_streams": frer_streams}
                )
            )
        else:
            pruned_networks.append(bus)
    sliced_networks = pruned_networks

    sliced_allocs = [
        a
        for a in project.software_allocations
        if _is_active(a.variants, variant, features)
        and a.component_ref in active_comp_ids
        and a.ecu_ref in active_ecu_ids
    ]

    sliced_bindings: list[CommunicationBinding] = []
    for bind in project.communication_bindings:
        if not _is_active(bind.variants, variant, features):
            continue
        if bind.frame_binding is not None:
            fb = bind.frame_binding
            if (
                fb.frame_ref not in active_frame_ids
                or fb.bus_ref not in active_bus_ids
                or fb.tx_ecu_ref not in active_ecu_ids
            ):
                continue
            pruned_rx = [r for r in fb.rx_ecu_refs if r in active_ecu_ids]
            sliced_bindings.append(
                bind.model_copy(
                    update={"frame_binding": fb.model_copy(update={"rx_ecu_refs": pruned_rx})}
                )
            )
        elif bind.service_binding is not None:
            sb = bind.service_binding
            if (
                sb.service_ref not in active_service_ids
                or sb.bus_ref not in active_bus_ids
                or sb.provider_ecu_ref not in active_ecu_ids
            ):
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
        r
        for r in project.signal_routings
        if _is_active(r.variants, variant, features)
        and r.gateway_ecu_ref in active_ecu_ids
        and r.source_bus_ref in active_bus_ids
        and r.target_bus_ref in active_bus_ids
        and (r.frame_ref is None or r.frame_ref in active_frame_ids)
        and (r.signal_ref is None or r.signal_ref in active_signal_ids)
        and (r.target_frame_ref is None or r.target_frame_ref in active_frame_ids)
    ]
    sliced_pinouts = [
        p
        for p in project.pinout_mappings
        if _is_active(p.variants, variant, features)
        and p.ecu_ref in active_ecu_ids
        and (not p.logical_ref.startswith("bus:") or p.logical_ref in active_bus_ids)
        and (
            not p.logical_ref.startswith("comp:")
            or parse_port_ref(p.logical_ref)[0] in active_comp_ids
        )
    ]
    sliced_io_allocations = [
        io
        for io in project.io_allocations
        if _is_active(io.variants, variant, features)
        and io.ecu_ref in active_ecu_ids
        and parse_port_ref(io.port_ref)[0] in active_comp_ids
    ]
    sliced_service_endpoints = [
        ep
        for ep in project.service_endpoints
        if _is_active(ep.variants, variant, features)
        and ep.ecu_ref in active_ecu_ids
        and ep.bus_ref in active_bus_ids
    ]
    active_ep_ids = {ep.id for ep in sliced_service_endpoints}
    sliced_service_instances = [
        svci.model_copy(
            update={
                "consumers": [
                    sub.model_copy(
                        update={
                            "consumer_endpoint_ref": (
                                sub.consumer_endpoint_ref
                                if sub.consumer_endpoint_ref in active_ep_ids
                                else None
                            )
                        }
                    )
                    for sub in svci.consumers
                    if sub.consumer_ecu_ref in active_ecu_ids
                ]
            }
        )
        for svci in project.service_instances
        if _is_active(svci.variants, variant, features)
        and svci.service_ref in active_service_ids
        and svci.provider_ecu_ref in active_ecu_ids
        and svci.provider_endpoint_ref in active_ep_ids
    ]
    sliced_eth_flows = [
        flow.model_copy(
            update={"dest_ecu_refs": [e for e in flow.dest_ecu_refs if e in active_ecu_ids]}
        )
        for flow in project.ethernet_flows
        if _is_active(flow.variants, variant, features)
        and flow.source_ecu_ref in active_ecu_ids
        and any(e in active_ecu_ids for e in flow.dest_ecu_refs)
    ]
    sliced_diag_paths = [
        dp.model_copy(
            update={
                "gateway_ecu_refs": [e for e in dp.gateway_ecu_refs if e in active_ecu_ids],
                "request_bus_refs": [b for b in dp.request_bus_refs if b in active_bus_ids],
                "response_bus_refs": [b for b in dp.response_bus_refs if b in active_bus_ids],
                "service_refs": [s for s in dp.service_refs if s in active_uds_ids],
            }
        )
        for dp in project.diagnostic_paths
        if _is_active(dp.variants, variant, features)
        and dp.requester_ecu_ref in active_ecu_ids
        and dp.target_ecu_ref in active_ecu_ids
    ]
    kept_ids = _collect_surviving_ids(
        entity_groups=(
            sliced_reqs,
            sliced_functions,
            sliced_components,
            sliced_chains,
            sliced_state_machines,
            sliced_sequences,
            sliced_timing_constraints,
            sliced_signals,
            sliced_frames,
            sliced_pdus,
            sliced_services,
            sliced_dids,
            sliced_dtcs,
            sliced_diag_services,
            sliced_ecus,
            sliced_networks,
            sliced_links,
            sliced_nm_clusters,
            sliced_bom_catalog,
            sliced_allocs,
            sliced_bindings,
            sliced_routings,
            sliced_pinouts,
            sliced_io_allocations,
            sliced_service_endpoints,
            sliced_service_instances,
            sliced_eth_flows,
            sliced_diag_paths,
            project.features,
            project.variants,
        ),
        power_domains=sliced_pdoms,
        harnesses=sliced_harnesses,
        extra_ids=(r.failure_mode_id for r in project.fmea_ratings),
    )

    # Schema 1.4 safety evidence & Schema 1.5 security layer: keep items active in this variant.
    safety_slices: dict[str, list[Any]] = {}
    for key in SCHEMA_1_4_SAFETY_COLLECTIONS:
        safety_slices[key] = [
            item
            for item in getattr(project, key)
            if _is_active(getattr(item, "variants", None), variant, features)
        ]
    security_slices: dict[str, list[Any]] = {}
    for key in SCHEMA_1_5_SECURITY_COLLECTIONS:
        security_slices[key] = [
            item
            for item in getattr(project, key)
            if _is_active(getattr(item, "variants", None), variant, features)
        ]
    active_diag_path_ids = {dp.id for dp in sliced_diag_paths}
    active_seq_ids = {s.id for s in sliced_sequences}
    active_ctrl_ids = {c.id for c in security_slices.get("security_controls", [])}
    sliced_ota_campaigns: list[OtaCampaign] = []
    for ota in project.ota_campaigns:
        if not _is_active(ota.variants, variant, features):
            continue
        if (
            ota.master_ecu_ref not in active_ecu_ids
            or ota.downloader_ecu_ref not in active_ecu_ids
            or ota.state_machine_ref not in active_sm_ids
        ):
            continue
        pruned_pkgs = [
            pkg.model_copy(
                update={
                    "depends_on_ecu_refs": [
                        d for d in pkg.depends_on_ecu_refs if d in active_ecu_ids
                    ],
                    "signature_control_ref": (
                        pkg.signature_control_ref
                        if pkg.signature_control_ref in active_ctrl_ids
                        else None
                    ),
                }
            )
            for pkg in ota.packages
            if pkg.target_ecu_ref in active_ecu_ids
        ]
        sliced_ota_campaigns.append(
            ota.model_copy(
                update={
                    "sequence_ref": (
                        ota.sequence_ref if ota.sequence_ref in active_seq_ids else None
                    ),
                    "diagnostic_interlock_path_refs": [
                        dp
                        for dp in ota.diagnostic_interlock_path_refs
                        if dp in active_diag_path_ids
                    ],
                    "packages": pruned_pkgs,
                }
            )
        )
    for key in SCHEMA_1_6_SECURITY_COLLECTIONS:
        if key == "ota_campaigns":
            security_slices[key] = sliced_ota_campaigns
    kept_ids.update(item.id for items in safety_slices.values() for item in items)
    kept_ids.update(item.id for items in security_slices.values() for item in items)
    kept_ids.update(c.id for c in project.constraints)
    all_ids = set(project.locations) | set(project.all_locations)
    inactive_ids = frozenset(all_ids - kept_ids)

    sliced = LoadedProject(
        root=project.root,
        config=project.config,
        requirements=sliced_reqs,
        functions=sliced_functions,
        logical_components=sliced_components,
        functional_chains=sliced_chains,
        state_machines=sliced_state_machines,
        sequences=sliced_sequences,
        timing_constraints=sliced_timing_constraints,
        signals=sliced_signals,
        frames=sliced_frames,
        pdus=sliced_pdus,
        services=sliced_services,
        dids=sliced_dids,
        dtcs=sliced_dtcs,
        diagnostic_services=sliced_diag_services,
        ecus=sliced_ecus,
        networks=sliced_networks,
        ethernet_links=sliced_links,
        power_domains=sliced_pdoms,
        harnesses=sliced_harnesses,
        nm_clusters=sliced_nm_clusters,
        bom_catalog=sliced_bom_catalog,
        software_allocations=sliced_allocs,
        communication_bindings=sliced_bindings,
        signal_routings=sliced_routings,
        pinout_mappings=sliced_pinouts,
        io_allocations=sliced_io_allocations,
        service_endpoints=sliced_service_endpoints,
        service_instances=sliced_service_instances,
        ethernet_flows=sliced_eth_flows,
        diagnostic_paths=sliced_diag_paths,
        features=list(project.features),
        variants=list(project.variants),
        constraints=list(project.constraints),
        fmea_ratings=list(project.fmea_ratings),
        locations={k: v for k, v in project.locations.items() if k in kept_ids},
        all_locations={k: list(v) for k, v in project.all_locations.items() if k in kept_ids},
        errors=list(project.errors),
        inactive_ids=inactive_ids | project.inactive_ids,
        active_variant=variant_id,
        variant_source=project.variant_source or project,
    )
    for key, items in safety_slices.items():
        setattr(sliced, key, items)
    for key, items in security_slices.items():
        setattr(sliced, key, items)
    return sliced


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

    # Export directly attached cables and transit hops for retained services.
    # A peer's other ports, connector mappings and unrelated switches stay private.
    cables = {
        cable.id for cable in graph.ethernet_links.values()
        if ecu_id in (cable.a.ecu_ref, cable.b.ecu_ref)
    }
    service_members: dict[str, set[str]] = {}
    for binding in kept_bindings:
        service = binding.service_binding
        if service:
            service_members.setdefault(service.bus_ref, set()).update(
                (service.provider_ecu_ref, *service.consumer_ecu_refs)
            )
            for consumer in service.consumer_ecu_refs:
                hops = physical_path(graph, service.vlan_id, service.provider_ecu_ref, consumer)
                cables.update(hops or [])
    peer_ports: dict[str, set[str]] = {}
    for cable_id in sorted(cables):
        cable = graph.ethernet_links[cable_id]
        for end in (cable.a, cable.b):
            if end.ecu_ref != ecu_id:
                peer_ecu_ids.add(end.ecu_ref)
                peer_ports.setdefault(end.ecu_ref, set()).add(end.port)

    # 3. Build minimal peer ECU stubs (no peer connectors, power_in, tags, variants, or req_refs)
    sliced_ecus: list[ECU] = [_strip_variant_expr(target_ecu)]
    for peer_id in sorted(peer_ecu_ids):
        peer = graph.ecus.get(peer_id)
        if peer is not None:
            ports = peer_ports.get(peer_id, set())
            sliced_ecus.append(
                peer.model_copy(
                    update={
                        "connectors": [],
                        "ethernet_ports": [
                            port.model_copy(update={"connector_id": None, "pins": []})
                            for port in peer.ethernet_ports if port.name in ports
                        ],
                        "ethernet_switches": [
                            switch.model_copy(update={"ports": subset})
                            for switch in peer.ethernet_switches
                            if len(subset := [p for p in switch.ports if p in ports]) >= 2
                        ],
                        "power_in": None,
                        "power_in_redundant": None,
                        "power_consumption": None,
                        "power_redundant": False,
                        "hardware_channels": [],
                        "bus_interfaces": [],
                        "bom_refs": [],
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
            members = [n for n in target_bus.nodes if n in valid_ecu_ids]
            if has_physical_members(graph, target_bus):
                participants = service_members.get(bus_id, set())
                members = [n for n in members if n == ecu_id or n in participants]
            sliced_buses.append(
                _strip_variant_expr(
                    target_bus.model_copy(
                        update={
                            "nodes": members,
                            "controller_names": {
                                n: v for n, v in target_bus.controller_names.items() if n == ecu_id
                            },
                            "standby_link_refs": [
                                ref for ref in target_bus.standby_link_refs if ref in cables
                            ],
                            "lin_master_ref": (
                                target_bus.lin_master_ref
                                if target_bus.lin_master_ref in valid_ecu_ids
                                else None
                            ),
                            "lin_schedule_tables": [
                                tbl.model_copy(
                                    update={
                                        "slots": [
                                            sl
                                            for sl in tbl.slots
                                            if sl.frame_ref is None
                                            or sl.frame_ref in kept_frame_ids
                                        ]
                                    }
                                )
                                for tbl in target_bus.lin_schedule_tables
                            ],
                            "frer_streams": [
                                s
                                for stream in target_bus.frer_streams
                                if {
                                    stream.source_ref,
                                    stream.replication_ref,
                                    stream.elimination_ref,
                                    stream.destination_ref,
                                }.issubset(valid_ecu_ids)
                                and len(
                                    valid_paths := [
                                        p
                                        for p in stream.paths
                                        if p and all(ref in cables for ref in p)
                                    ]
                                )
                                >= 2
                                for s in (stream.model_copy(update={"paths": valid_paths}),)
                            ],
                        }
                    )
                )
            )

    # 5. Trim power domains to only fuse channels feeding ecu_id (primary or redundant) or hosted
    needed_fuse_ids: set[str] = set()
    if target_ecu.power_in is not None:
        needed_fuse_ids.add(target_ecu.power_in.source_ref)
    if target_ecu.power_in_redundant is not None:
        needed_fuse_ids.add(target_ecu.power_in_redundant.source_ref)
    sliced_pdoms: list[PowerDomain] = []
    for pdom in graph.sorted_values(graph.power_domains):
        if pdom.host_ecu_ref == ecu_id:
            clean_channels = [ch.model_copy(update={"variants": ["all"]}) for ch in pdom.channels]
            sliced_pdoms.append(
                _strip_variant_expr(pdom.model_copy(update={"channels": clean_channels}))
            )
            needed_fuse_ids.update(ch.id for ch in pdom.channels)
        elif needed_fuse_ids:
            matching_ch = [
                ch.model_copy(update={"variants": ["all"]})
                for ch in pdom.channels
                if ch.id in needed_fuse_ids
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

    kept_pdom_ids = {p.id for p in sliced_pdoms}
    sliced_pdoms = [
        (
            p.model_copy(update={"source_ref": None})
            if p.source_ref is not None
            and p.source_ref in graph.power_domains
            and p.source_ref not in kept_pdom_ids
            else p
        )
        for p in sliced_pdoms
    ]

    # 5b. Retain component-owned StateMachines for kept components
    kept_state_machines: list[StateMachine] = []
    for sm in graph.sorted_values(graph.state_machines):
        if sm.kind == "COMPONENT" and sm.owner_ref in kept_comp_ids:
            clean_states = [st.model_copy(update={"active_chains": []}) for st in sm.states]
            clean_transitions = [
                tr.model_copy(update={"variants": None})
                for tr in sm.transitions
                if tr.trigger is None
                or tr.trigger in kept_signal_ids
                or tr.trigger in kept_service_ids
            ]
            kept_state_machines.append(
                _strip_variant_expr(
                    sm.model_copy(update={"states": clean_states, "transitions": clean_transitions})
                )
            )

    # 5c. Retain explicit harness wires whose endpoints remain valid in this ECU slice
    def _ep_valid_in_harness(
        ep: Endpoint, local_splices: set[str], local_inlines: set[str]
    ) -> bool:
        if isinstance(ep, EcuPinEndpoint):
            return ep.ecu_ref == ecu_id
        if isinstance(ep, FuseEndpoint):
            return ep.fuse_ref in needed_fuse_ids
        if isinstance(ep, SpliceEndpoint):
            return ep.splice_ref in local_splices
        if isinstance(ep, InlineEndpoint):
            return ep.inline_ref in local_inlines
        return False

    def _ep_touches_ecu(ep: Endpoint) -> bool:
        return isinstance(ep, EcuPinEndpoint) and ep.ecu_ref == ecu_id

    kept_harnesses: list[Harness] = []
    for hrn in graph.sorted_values(graph.harnesses):
        local_splices = {s.id for s in hrn.splices}
        local_inlines = {i.id for i in hrn.inline_connectors}
        candidate_wires = [
            w
            for w in hrn.wires
            if (_ep_touches_ecu(w.from_end) or _ep_touches_ecu(w.to_end))
            and _ep_valid_in_harness(w.from_end, local_splices, local_inlines)
            and _ep_valid_in_harness(w.to_end, local_splices, local_inlines)
            and (w.bus_ref is None or w.bus_ref in kept_bus_ids)
            and (w.fuse_ref is None or w.fuse_ref in needed_fuse_ids)
        ]
        if not candidate_wires:
            continue
        kept_w_ids = {w.id for w in candidate_wires}
        needed_splices: set[str] = set()
        needed_inlines: set[str] = set()
        cleaned_wires = []
        for w in candidate_wires:
            for ep in (w.from_end, w.to_end):
                if isinstance(ep, SpliceEndpoint):
                    needed_splices.add(ep.splice_ref)
                elif isinstance(ep, InlineEndpoint):
                    needed_inlines.add(ep.inline_ref)
            cleaned_wires.append(
                w.model_copy(
                    update={
                        "variants": ["all"],
                        "twisted_with": (
                            w.twisted_with if w.twisted_with in kept_w_ids else None
                        ),
                    }
                )
            )
        kept_harnesses.append(
            _strip_variant_expr(
                hrn.model_copy(
                    update={
                        "splices": [s for s in hrn.splices if s.id in needed_splices],
                        "inline_connectors": [
                            i for i in hrn.inline_connectors if i.id in needed_inlines
                        ],
                        "wires": cleaned_wires,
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

    # Retain UDS diagnostics (DIDs / DTCs) tied to signals kept in this ECU slice
    kept_dids: list[DiagnosticDid] = []
    for did in graph.sorted_values(graph.dids):
        pruned_sigs = [s for s in did.signal_refs if s in kept_signal_ids]
        if pruned_sigs:
            kept_dids.append(
                _strip_variant_expr(did.model_copy(update={"signal_refs": pruned_sigs}))
            )

    kept_dtcs: list[DiagnosticDtc] = []
    for dtc in graph.sorted_values(graph.dtcs):
        pruned_sigs = [s for s in dtc.signal_refs if s in kept_signal_ids]
        if pruned_sigs:
            kept_dtcs.append(
                _strip_variant_expr(dtc.model_copy(update={"signal_refs": pruned_sigs}))
            )

    # Do not expose functions for other ECUs or the full decomposition tree.
    kept_fn_ids = {
        fn.id for fn in graph.functions.values() if kept_comp_ids.intersection(fn.component_refs)
    }
    kept_functions = [
        _strip_variant_expr(
            fn.model_copy(
                update={
                    "component_refs": [c for c in fn.component_refs if c in kept_comp_ids],
                    "parent_ref": fn.parent_ref if fn.parent_ref in kept_fn_ids else None,
                    "req_refs": sorted(set(function_requirements(graph, fn.id))),
                }
            )
        )
        for fn in graph.sorted_values(graph.functions)
        if fn.id in kept_fn_ids
    ]

    harnesses = {h.id for h in kept_harnesses}
    kept_links = [
        _strip_variant_expr(
            cable.model_copy(
                update={
                    "harness_ref": cable.harness_ref if cable.harness_ref in harnesses else None
                }
            )
        )
        for cable in graph.sorted_values(graph.ethernet_links) if cable.id in cables
    ]

    # 6. Retain only requirements referenced by surviving entities
    needed_req_ids: set[str] = set()
    for entity in (
        *kept_functions,
        *kept_comps,
        *kept_state_machines,
        *kept_signals,
        *kept_frames,
        *kept_services,
        *kept_dids,
        *kept_dtcs,
        *sliced_ecus,
        *sliced_buses,
        *kept_links,
        *sliced_pdoms,
        *kept_harnesses,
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
        graph.requirements[rid].model_copy(
            update={
                "variants": ["all"],
                "parent_ref": (
                    graph.requirements[rid].parent_ref
                    if graph.requirements[rid].parent_ref in needed_req_ids
                    else None
                ),
                "external_relations": [
                    rel.model_copy(
                        update={
                            "target_req_ref": (
                                rel.target_req_ref
                                if rel.target_req_ref in needed_req_ids
                                else None
                            )
                        }
                    )
                    for rel in graph.requirements[rid].external_relations
                ],
            }
        )
        for rid in sorted(needed_req_ids)
        if rid in graph.requirements
    ]

    kept_io_allocs = [
        _strip_variant_expr(io)
        for io in graph.sorted_values(graph.io_allocations)
        if io.ecu_ref == ecu_id and parse_port_ref(io.port_ref)[0] in kept_comp_ids
    ]

    needed_bom_ids: set[str] = set()
    for ecu_item in sliced_ecus:
        needed_bom_ids.update(ecu_item.bom_refs)
    for bus_item in sliced_buses:
        needed_bom_ids.update(bus_item.bom_refs)
    for link_item in kept_links:
        needed_bom_ids.update(link_item.bom_refs)
    for pdom_item in sliced_pdoms:
        needed_bom_ids.update(pdom_item.bom_refs)
    kept_bom_catalog: list[BomCatalogItem] = [
        _strip_variant_expr(graph.bom_catalog[bid])
        for bid in sorted(needed_bom_ids)
        if bid in graph.bom_catalog
    ]

    kept_ids = _collect_surviving_ids(
        entity_groups=(
            kept_reqs,
            kept_functions,
            kept_comps,
            kept_state_machines,
            kept_signals,
            kept_frames,
            kept_services,
            kept_dids,
            kept_dtcs,
            sliced_ecus,
            sliced_buses,
            kept_links,
            kept_bom_catalog,
            kept_allocs,
            kept_bindings,
            kept_routings,
            kept_pinouts,
            kept_io_allocs,
        ),
        power_domains=sliced_pdoms,
        harnesses=kept_harnesses,
    )

    # Scrub OEM-internal ALM/SysML/plugin settings from Tier-1 supplier slice config
    clean_drc_cfg = graph.config.drc.model_copy(update={"plugins": []})
    sliced_config = graph.config.model_copy(
        update={
            "default_variant": None,
            "design_scope": None,
            "alm": AlmSettings(),
            "sysml": SysmlSettings(),
            "drc": clean_drc_cfg,
        }
    )
    sliced_project = LoadedProject(
        root=Path("."),
        config=sliced_config,
        requirements=kept_reqs,
        functions=kept_functions,
        logical_components=kept_comps,
        functional_chains=[],
        state_machines=kept_state_machines,
        signals=kept_signals,
        frames=kept_frames,
        services=kept_services,
        dids=kept_dids,
        dtcs=kept_dtcs,
        ecus=sliced_ecus,
        networks=sliced_buses,
        ethernet_links=kept_links,
        power_domains=sliced_pdoms,
        harnesses=kept_harnesses,
        bom_catalog=kept_bom_catalog,
        software_allocations=kept_allocs,
        communication_bindings=kept_bindings,
        signal_routings=kept_routings,
        pinout_mappings=kept_pinouts,
        io_allocations=kept_io_allocs,
        features=[],
        variants=[],
        locations={k: v for k, v in graph.locations.items() if k in kept_ids},
    )
    is_unsliced_150 = bool(graph.variants) and any(
        e.variants not in (["all"], "all")
        for e in (
            *graph.frames.values(),
            *graph.services.values(),
            *graph.pinouts.values(),
            *graph.comm_bindings.values(),
        )
    )
    sliced_graph, diags = build_graph(
        sliced_project, enforce_slot_uniqueness=not is_unsliced_150
    )
    if diags:
        summary = "; ".join(d.format() for d in diags)
        raise RuntimeError(f"Internal error while slicing ECU '{ecu_id}': {summary}")
    return sliced_graph
