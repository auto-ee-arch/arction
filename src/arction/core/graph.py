"""In-memory ArchitectureGraph builder, reference resolver, and uniqueness validator."""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass, field
from typing import TypeVar

import networkx as nx

from arction.core.loader import Diagnostic, LoadedProject
from arction.core.variant_expr import RESERVED_VARIANT_KEYWORDS, validate_variant_spec
from arction.schema.common import SourceLocation, VariantSpec, parse_port_ref
from arction.schema.deployment import (
    CommunicationBinding,
    PinoutMapping,
    SignalRouting,
    SoftwareAllocation,
)
from arction.schema.functional import FunctionalChain, LogicalComponent
from arction.schema.interfaces import (
    DiagnosticDid,
    DiagnosticDtc,
    Frame,
    ServiceInterface,
    Signal,
)
from arction.schema.project import ArctionConfig
from arction.schema.requirements import RequirementStub
from arction.schema.topology import ECU, Connector, FuseChannel, NetworkBus, Pin, PowerDomain
from arction.schema.variants import FeatureFlag, VehicleVariant

T = TypeVar("T")


@dataclass
class ArchitectureGraph:
    """Validated in-memory graph of an Arction vehicle E/E architecture.

    All NetworkX node keys are strictly entity `id: str` values (never raw
    Pydantic models, which contain unhashable list/dict fields). Immutable model
    instances live in the typed lookup dictionaries below.
    """

    config: ArctionConfig
    nx_graph: nx.MultiDiGraph = field(default_factory=nx.MultiDiGraph)
    locations: dict[str, SourceLocation] = field(default_factory=dict)

    requirements: dict[str, RequirementStub] = field(default_factory=dict)
    components: dict[str, LogicalComponent] = field(default_factory=dict)
    chains: dict[str, FunctionalChain] = field(default_factory=dict)
    signals: dict[str, Signal] = field(default_factory=dict)
    frames: dict[str, Frame] = field(default_factory=dict)
    services: dict[str, ServiceInterface] = field(default_factory=dict)
    dids: dict[str, DiagnosticDid] = field(default_factory=dict)
    dtcs: dict[str, DiagnosticDtc] = field(default_factory=dict)
    ecus: dict[str, ECU] = field(default_factory=dict)
    buses: dict[str, NetworkBus] = field(default_factory=dict)
    power_domains: dict[str, PowerDomain] = field(default_factory=dict)
    fuse_channels: dict[str, FuseChannel] = field(default_factory=dict)
    allocations: dict[str, SoftwareAllocation] = field(default_factory=dict)
    comm_bindings: dict[str, CommunicationBinding] = field(default_factory=dict)
    routings: dict[str, SignalRouting] = field(default_factory=dict)
    pinouts: dict[str, PinoutMapping] = field(default_factory=dict)
    features: dict[str, FeatureFlag] = field(default_factory=dict)
    variants: dict[str, VehicleVariant] = field(default_factory=dict)

    # Derived indexes (deterministically populated during graph build)
    frame_bindings_by_bus: dict[str, list[CommunicationBinding]] = field(default_factory=dict)
    frame_bindings_by_frame: dict[str, list[CommunicationBinding]] = field(default_factory=dict)
    service_bindings_by_bus: dict[str, list[CommunicationBinding]] = field(default_factory=dict)
    allocations_by_component: dict[str, list[SoftwareAllocation]] = field(default_factory=dict)
    allocations_by_ecu: dict[str, list[SoftwareAllocation]] = field(default_factory=dict)
    pinouts_by_ecu: dict[str, list[PinoutMapping]] = field(default_factory=dict)

    def location_of(self, entity_id: str) -> SourceLocation | None:
        return self.locations.get(entity_id)

    def sorted_values(self, mapping: dict[str, T]) -> list[T]:
        return [mapping[k] for k in sorted(mapping)]

    def get_connector(self, ecu_id: str, connector_id: str) -> Connector | None:
        ecu = self.ecus.get(ecu_id)
        if ecu is None:
            return None
        for conn in ecu.connectors:
            if conn.id == connector_id:
                return conn
        return None

    def get_pin(self, ecu_id: str, connector_id: str, pin_name: str) -> Pin | None:
        conn = self.get_connector(ecu_id, connector_id)
        if conn is None:
            return None
        for pin in conn.pins:
            if pin.pin == pin_name:
                return pin
        return None


def _validate_variant_field(
    variant_spec: VariantSpec | None,
    owner_id: str,
    loc: SourceLocation | None,
    features: dict[str, FeatureFlag],
    variants: dict[str, VehicleVariant],
    errors: list[Diagnostic],
) -> None:
    """Validate variant shorthand lists and expression strings via variant_expr."""
    for err_msg in validate_variant_spec(variant_spec, features, variants):
        errors.append(
            Diagnostic(
                code="GRAPH-VAR-INVALID",
                message=f"Entity '{owner_id}' {err_msg}",
                location=loc,
                entity_id=owner_id,
            )
        )


def _check_port_ref(
    port_ref: str,
    owner_id: str,
    loc: SourceLocation | None,
    components: dict[str, LogicalComponent],
    errors: list[Diagnostic],
    *,
    expected_interface: str | None = None,
    expected_direction: str | None = None,
) -> tuple[str, str, str] | None:
    comp_id, direction, port_name = parse_port_ref(port_ref)
    if expected_direction is not None and direction != expected_direction:
        errors.append(
            Diagnostic(
                code="GRAPH-PORT-DIR",
                message=(
                    f"Entity '{owner_id}' expects a '{expected_direction}' port "
                    f"but got '{port_ref}' (direction '{direction}')"
                ),
                location=loc,
                entity_id=owner_id,
            )
        )
    comp = components.get(comp_id)
    if comp is None:
        errors.append(
            Diagnostic(
                code="GRAPH-REF",
                message=(
                    f"Entity '{owner_id}' references unknown component '{comp_id}' in '{port_ref}'"
                ),
                location=loc,
                entity_id=owner_id,
            )
        )
        return None
    port_list = comp.inputs if direction == "in" else comp.outputs
    matched = next((p for p in port_list if p.name == port_name), None)
    if matched is None:
        errors.append(
            Diagnostic(
                code="GRAPH-REF",
                message=(
                    f"Entity '{owner_id}' references unknown {direction} port "
                    f"'{port_name}' on component '{comp_id}'"
                ),
                location=loc,
                entity_id=owner_id,
            )
        )
        return None
    if expected_interface is not None and matched.interface_ref != expected_interface:
        errors.append(
            Diagnostic(
                code="GRAPH-PORT-TYPE",
                message=(
                    f"Chain '{owner_id}' step interface '{expected_interface}' does not match "
                    f"port '{port_ref}' interface_ref '{matched.interface_ref}'"
                ),
                location=loc,
                entity_id=owner_id,
            )
        )
    return comp_id, direction, port_name


def build_graph(
    project: LoadedProject,
    *,
    enforce_slot_uniqueness: bool = True,
) -> tuple[ArchitectureGraph, list[Diagnostic]]:
    """Build an ArchitectureGraph and run all Stage 2 structural & integrity checks.

    When `enforce_slot_uniqueness=False` (used during 150% pre-slice validation),
    variant-exclusive physical/protocol slot reuse (CAN ID, Service ID, pin,
    frame signal) is deferred to the 100% per-variant slices.
    """
    errors: list[Diagnostic] = list(project.errors)
    graph = ArchitectureGraph(config=project.config, locations=dict(project.locations))

    seen_global_ids: dict[str, str] = {}
    seen_counts: dict[str, int] = {}

    def register_entity(
        entity_id: str,
        kind: str,
        asil: str | None = None,
    ) -> bool:
        occ_idx = seen_counts.get(entity_id, 0)
        seen_counts[entity_id] = occ_idx + 1
        if entity_id in seen_global_ids:
            locs = project.all_locations.get(entity_id, [])
            dup_loc = (
                locs[occ_idx]
                if occ_idx < len(locs)
                else (locs[-1] if locs else project.locations.get(entity_id))
            )
            first_loc = locs[0] if locs else None
            first_hint = f" (first defined at {first_loc.format()})" if first_loc else ""
            errors.append(
                Diagnostic(
                    code="GRAPH-DUP-ID",
                    message=f"Duplicate global entity ID '{entity_id}'{first_hint}",
                    location=dup_loc,
                    entity_id=entity_id,
                )
            )
            return False
        seen_global_ids[entity_id] = kind
        graph.nx_graph.add_node(entity_id, kind=kind, asil=asil)
        return True

    # 1. Register all entities and check global ID uniqueness
    for req in project.requirements:
        if register_entity(req.id, "requirement", req.asil.value):
            graph.requirements[req.id] = req

    feat_counts: dict[str, int] = {}
    for feat in project.features:
        occ = feat_counts.get(feat.id, 0)
        feat_counts[feat.id] = occ + 1
        locs = project.all_locations.get(feat.id, [])
        feat_loc = locs[occ] if occ < len(locs) else project.locations.get(feat.id)
        if feat.id in RESERVED_VARIANT_KEYWORDS:
            errors.append(
                Diagnostic(
                    code="GRAPH-VAR-INVALID",
                    message=f"Feature flag ID '{feat.id}' is a reserved variant keyword",
                    location=feat_loc,
                    entity_id=feat.id,
                )
            )
        elif feat.id in graph.features:
            errors.append(
                Diagnostic(
                    code="GRAPH-DUP-ID",
                    message=f"Duplicate feature flag ID '{feat.id}'",
                    location=feat_loc,
                    entity_id=feat.id,
                )
            )
        else:
            graph.features[feat.id] = feat

    var_counts: dict[str, int] = {}
    for var in project.variants:
        occ = var_counts.get(var.id, 0)
        var_counts[var.id] = occ + 1
        locs = project.all_locations.get(var.id, [])
        var_loc = locs[occ] if occ < len(locs) else project.locations.get(var.id)
        if var.id in RESERVED_VARIANT_KEYWORDS:
            errors.append(
                Diagnostic(
                    code="GRAPH-VAR-INVALID",
                    message=f"Vehicle variant ID '{var.id}' is a reserved variant keyword",
                    location=var_loc,
                    entity_id=var.id,
                )
            )
        elif var.id in graph.features:
            errors.append(
                Diagnostic(
                    code="GRAPH-DUP-ID",
                    message=(
                        f"Vehicle variant ID '{var.id}' collides with declared feature flag "
                        f"'{var.id}'"
                    ),
                    location=var_loc,
                    entity_id=var.id,
                )
            )
        elif var.id in graph.variants:
            errors.append(
                Diagnostic(
                    code="GRAPH-DUP-ID",
                    message=f"Duplicate vehicle variant ID '{var.id}'",
                    location=var_loc,
                    entity_id=var.id,
                )
            )
        else:
            graph.variants[var.id] = var

    for comp in project.logical_components:
        if register_entity(comp.id, "component", comp.asil.value):
            graph.components[comp.id] = comp

    for chain in project.functional_chains:
        if register_entity(chain.id, "chain", chain.asil.value):
            graph.chains[chain.id] = chain

    for sig in project.signals:
        if register_entity(sig.id, "signal", sig.asil.value):
            graph.signals[sig.id] = sig

    for frm in project.frames:
        if register_entity(frm.id, "frame", frm.asil.value):
            graph.frames[frm.id] = frm

    for svc in project.services:
        if register_entity(svc.id, "service", svc.asil.value):
            graph.services[svc.id] = svc

    for did in project.dids:
        if register_entity(did.id, "diagnostic_did", did.asil.value):
            graph.dids[did.id] = did

    for dtc in project.dtcs:
        if register_entity(dtc.id, "diagnostic_dtc", dtc.asil.value):
            graph.dtcs[dtc.id] = dtc

    for ecu in project.ecus:
        if register_entity(ecu.id, "ecu", ecu.asil_capability.value):
            graph.ecus[ecu.id] = ecu

    for bus in project.networks:
        if register_entity(bus.id, "bus", bus.asil.value):
            graph.buses[bus.id] = bus

    for pdom in project.power_domains:
        if register_entity(pdom.id, "power_domain", pdom.asil.value):
            graph.power_domains[pdom.id] = pdom
        for ch in pdom.channels:
            ch_asil = max(pdom.asil, ch.asil)
            if register_entity(ch.id, "fuse_channel", ch_asil.value):
                graph.fuse_channels[ch.id] = ch
                graph.nx_graph.add_edge(pdom.id, ch.id, kind="HAS_FUSE_CHANNEL")

    for alloc in project.software_allocations:
        if register_entity(alloc.id, "software_allocation", alloc.asil.value):
            graph.allocations[alloc.id] = alloc

    for bind in project.communication_bindings:
        if register_entity(bind.id, "communication_binding", bind.asil.value):
            graph.comm_bindings[bind.id] = bind

    for route in project.signal_routings:
        if register_entity(route.id, "signal_routing", route.asil.value):
            graph.routings[route.id] = route

    for pinout in project.pinout_mappings:
        if register_entity(pinout.id, "pinout_mapping", pinout.asil.value):
            graph.pinouts[pinout.id] = pinout

    # 2. Validate variants & feature flag bindings
    def check_variants(
        spec: VariantSpec | None,
        owner_id: str,
        loc: SourceLocation | None,
    ) -> None:
        _validate_variant_field(spec, owner_id, loc, graph.features, graph.variants, errors)

    if (
        project.config.default_variant is not None
        and project.config.default_variant not in graph.variants
    ):
        errors.append(
            Diagnostic(
                code="GRAPH-REF",
                message=(
                    f"arction.yaml default_variant '{project.config.default_variant}' "
                    f"is not a declared VehicleVariant"
                ),
                location=project.locations.get(
                    "__config__.default_variant",
                    SourceLocation(file="arction.yaml", line=1, column=1),
                ),
            )
        )

    for var in graph.sorted_values(graph.variants):
        loc = graph.location_of(var.id)
        for fid, val in var.features.items():
            flag = graph.features.get(fid)
            if flag is None:
                errors.append(
                    Diagnostic(
                        code="GRAPH-REF",
                        message=f"Variant '{var.id}' sets undeclared feature flag '{fid}'",
                        location=loc,
                        entity_id=var.id,
                    )
                )
                continue
            if flag.type == "bool" and not isinstance(val, bool):
                errors.append(
                    Diagnostic(
                        code="GRAPH-VAR-TYPE",
                        message=(
                            f"Variant '{var.id}' sets bool feature '{fid}' to non-bool {val!r}"
                        ),
                        location=loc,
                        entity_id=var.id,
                    )
                )
            elif flag.type == "enum" and (
                not isinstance(val, str) or flag.values is None or val not in flag.values
            ):
                errors.append(
                    Diagnostic(
                        code="GRAPH-VAR-TYPE",
                        message=(
                            f"Variant '{var.id}' sets enum feature '{fid}' to {val!r}, "
                            f"expected one of {flag.values}"
                        ),
                        location=loc,
                        entity_id=var.id,
                    )
                )

    def check_req_refs(entity_id: str, req_refs: Sequence[str]) -> None:
        loc = graph.location_of(entity_id)
        for req_id in req_refs:
            if req_id not in graph.requirements:
                errors.append(
                    Diagnostic(
                        code="GRAPH-REF-REQ",
                        message=(
                            f"Entity '{entity_id}' references undeclared requirement '{req_id}' "
                            f"(must be defined under requirements/)"
                        ),
                        location=loc,
                        entity_id=entity_id,
                    )
                )
            else:
                graph.nx_graph.add_edge(entity_id, req_id, kind="TRACES_TO_REQ")

    for req in graph.sorted_values(graph.requirements):
        check_variants(req.variants, req.id, graph.location_of(req.id))

    # 3. Validate Functional layer
    for comp in graph.sorted_values(graph.components):
        loc = graph.location_of(comp.id)
        check_req_refs(comp.id, comp.req_refs)
        check_variants(comp.variants, comp.id, loc)

        seen_in: set[str] = set()
        for port in comp.inputs:
            if port.name in seen_in:
                errors.append(
                    Diagnostic(
                        code="GRAPH-DUP-ID",
                        message=f"Component '{comp.id}' has duplicate input port '{port.name}'",
                        location=loc,
                        entity_id=comp.id,
                    )
                )
            seen_in.add(port.name)
            check_variants(port.variants, f"{comp.id}.in.{port.name}", loc)
            if port.interface_ref not in graph.signals and port.interface_ref not in graph.services:
                errors.append(
                    Diagnostic(
                        code="GRAPH-REF",
                        message=(
                            f"Component '{comp.id}' input port '{port.name}' references unknown "
                            f"interface '{port.interface_ref}'"
                        ),
                        location=loc,
                        entity_id=comp.id,
                    )
                )
            else:
                graph.nx_graph.add_edge(
                    port.interface_ref, comp.id, kind="CONSUMES_INTERFACE", port=port.name
                )

        seen_out: set[str] = set()
        for port in comp.outputs:
            if port.name in seen_out:
                errors.append(
                    Diagnostic(
                        code="GRAPH-DUP-ID",
                        message=f"Component '{comp.id}' has duplicate output port '{port.name}'",
                        location=loc,
                        entity_id=comp.id,
                    )
                )
            seen_out.add(port.name)
            check_variants(port.variants, f"{comp.id}.out.{port.name}", loc)
            if port.interface_ref not in graph.signals and port.interface_ref not in graph.services:
                errors.append(
                    Diagnostic(
                        code="GRAPH-REF",
                        message=(
                            f"Component '{comp.id}' output port '{port.name}' references unknown "
                            f"interface '{port.interface_ref}'"
                        ),
                        location=loc,
                        entity_id=comp.id,
                    )
                )
            else:
                graph.nx_graph.add_edge(
                    comp.id, port.interface_ref, kind="PRODUCES_INTERFACE", port=port.name
                )

    for chain in graph.sorted_values(graph.chains):
        loc = graph.location_of(chain.id)
        check_req_refs(chain.id, chain.req_refs)
        if chain.safety_goal_ref is not None:
            check_req_refs(chain.id, [chain.safety_goal_ref])
        check_variants(chain.variants, chain.id, loc)

        for idx, step in enumerate(chain.steps):
            check_variants(step.variants, f"{chain.id}#step[{idx}]", loc)
            if step.interface not in graph.signals and step.interface not in graph.services:
                errors.append(
                    Diagnostic(
                        code="GRAPH-REF",
                        message=(
                            f"Chain '{chain.id}' step {idx} references unknown interface "
                            f"'{step.interface}'"
                        ),
                        location=loc,
                        entity_id=chain.id,
                    )
                )
            src = _check_port_ref(
                step.from_port,
                chain.id,
                loc,
                graph.components,
                errors,
                expected_interface=step.interface,
                expected_direction="out",
            )
            dst = _check_port_ref(
                step.to_port,
                chain.id,
                loc,
                graph.components,
                errors,
                expected_interface=step.interface,
                expected_direction="in",
            )
            if src is not None and dst is not None:
                graph.nx_graph.add_edge(
                    src[0],
                    dst[0],
                    kind="CHAIN_STEP",
                    chain_id=chain.id,
                    interface=step.interface,
                    from_port=step.from_port,
                    to_port=step.to_port,
                )

    # 4. Validate Interfaces layer
    for sig in graph.sorted_values(graph.signals):
        loc = graph.location_of(sig.id)
        check_req_refs(sig.id, sig.req_refs)
        check_variants(sig.variants, sig.id, loc)

    for frm in graph.sorted_values(graph.frames):
        loc = graph.location_of(frm.id)
        check_req_refs(frm.id, frm.req_refs)
        check_variants(frm.variants, frm.id, loc)

        packed_sigs: set[str] = set()
        for mapping in frm.signals:
            check_variants(mapping.variants, f"{frm.id}:{mapping.signal_ref}", loc)
            if mapping.signal_ref not in graph.signals:
                errors.append(
                    Diagnostic(
                        code="GRAPH-REF",
                        message=(
                            f"Frame '{frm.id}' references unknown signal '{mapping.signal_ref}'"
                        ),
                        location=loc,
                        entity_id=frm.id,
                    )
                )
            elif mapping.signal_ref in packed_sigs:
                if enforce_slot_uniqueness:
                    errors.append(
                        Diagnostic(
                            code="GRAPH-DUP-ID",
                            message=(
                                f"Frame '{frm.id}' packs signal '{mapping.signal_ref}' "
                                "more than once"
                            ),
                            location=loc,
                            entity_id=frm.id,
                        )
                    )
            else:
                packed_sigs.add(mapping.signal_ref)
                graph.nx_graph.add_edge(
                    frm.id,
                    mapping.signal_ref,
                    kind="PACKS_SIGNAL",
                    start_bit=mapping.start_bit,
                    byte_order=mapping.byte_order,
                )

        if frm.e2e_protection is not None:
            for e2e_field, ref_id in (
                ("crc_signal_ref", frm.e2e_protection.crc_signal_ref),
                ("counter_signal_ref", frm.e2e_protection.counter_signal_ref),
            ):
                if ref_id not in graph.signals:
                    errors.append(
                        Diagnostic(
                            code="GRAPH-REF",
                            message=(
                                f"Frame '{frm.id}' e2e_protection.{e2e_field} references "
                                f"unknown signal '{ref_id}'"
                            ),
                            location=loc,
                            entity_id=frm.id,
                        )
                    )
                elif ref_id not in packed_sigs:
                    errors.append(
                        Diagnostic(
                            code="GRAPH-E2E-UNPACKED",
                            message=(
                                f"Frame '{frm.id}' e2e_protection.{e2e_field} '{ref_id}' "
                                f"must also be packed in frame.signals"
                            ),
                            location=loc,
                            entity_id=frm.id,
                        )
                    )

    seen_services: dict[tuple[int, int], str] = {}
    for svc in graph.sorted_values(graph.services):
        loc = graph.location_of(svc.id)
        check_req_refs(svc.id, svc.req_refs)
        check_variants(svc.variants, svc.id, loc)
        svc_key = (svc.service_id, svc.major_version)
        if svc_key in seen_services:
            if enforce_slot_uniqueness:
                errors.append(
                    Diagnostic(
                        code="GRAPH-UNIQ",
                        message=(
                            f"Service '{svc.id}' collides on "
                            f"(service_id=0x{svc.service_id:04X}, "
                            f"major_version={svc.major_version}) with '{seen_services[svc_key]}'"
                        ),
                        location=loc,
                        entity_id=svc.id,
                    )
                )
        else:
            seen_services[svc_key] = svc.id

    seen_dids: dict[int, str] = {}
    for did in graph.sorted_values(graph.dids):
        loc = graph.location_of(did.id)
        check_req_refs(did.id, did.req_refs)
        check_variants(did.variants, did.id, loc)
        if enforce_slot_uniqueness and did.did in seen_dids:
            errors.append(
                Diagnostic(
                    code="GRAPH-UNIQ",
                    message=(
                        f"DiagnosticDid '{did.id}' collides on DID 0x{did.did:04X} "
                        f"with '{seen_dids[did.did]}'"
                    ),
                    location=loc,
                    entity_id=did.id,
                )
            )
        else:
            seen_dids[did.did] = did.id
        for sig_ref in did.signal_refs:
            if sig_ref not in graph.signals:
                errors.append(
                    Diagnostic(
                        code="GRAPH-REF",
                        message=f"DiagnosticDid '{did.id}' references unknown signal '{sig_ref}'",
                        location=loc,
                        entity_id=did.id,
                    )
                )

    seen_dtcs: dict[str, str] = {}
    for dtc in graph.sorted_values(graph.dtcs):
        loc = graph.location_of(dtc.id)
        check_req_refs(dtc.id, dtc.req_refs)
        check_variants(dtc.variants, dtc.id, loc)
        code_norm = dtc.dtc_code.upper()
        if enforce_slot_uniqueness and code_norm in seen_dtcs:
            errors.append(
                Diagnostic(
                    code="GRAPH-UNIQ",
                    message=(
                        f"DiagnosticDtc '{dtc.id}' collides on dtc_code '{dtc.dtc_code}' "
                        f"with '{seen_dtcs[code_norm]}'"
                    ),
                    location=loc,
                    entity_id=dtc.id,
                )
            )
        else:
            seen_dtcs[code_norm] = dtc.id
        for sig_ref in dtc.signal_refs:
            if sig_ref not in graph.signals:
                errors.append(
                    Diagnostic(
                        code="GRAPH-REF",
                        message=f"DiagnosticDtc '{dtc.id}' references unknown signal '{sig_ref}'",
                        location=loc,
                        entity_id=dtc.id,
                    )
                )

    # 5. Validate Topology layer
    for ecu in graph.sorted_values(graph.ecus):
        loc = graph.location_of(ecu.id)
        check_req_refs(ecu.id, ecu.req_refs)
        check_variants(ecu.variants, ecu.id, loc)

        if ecu.power_in is not None:
            if ecu.power_in.source_ref not in graph.fuse_channels:
                errors.append(
                    Diagnostic(
                        code="GRAPH-REF",
                        message=(
                            f"ECU '{ecu.id}' power_in.source_ref references unknown "
                            f"fuse channel '{ecu.power_in.source_ref}'"
                        ),
                        location=loc,
                        entity_id=ecu.id,
                    )
                )
            else:
                graph.nx_graph.add_edge(ecu.power_in.source_ref, ecu.id, kind="POWERS_ECU")

        seen_conns: set[str] = set()
        for conn in ecu.connectors:
            if conn.id in seen_conns:
                errors.append(
                    Diagnostic(
                        code="GRAPH-DUP-ID",
                        message=f"ECU '{ecu.id}' has duplicate connector ID '{conn.id}'",
                        location=loc,
                        entity_id=ecu.id,
                    )
                )
            seen_conns.add(conn.id)
            seen_pins: set[str] = set()
            for pin in conn.pins:
                if pin.pin in seen_pins:
                    errors.append(
                        Diagnostic(
                            code="GRAPH-DUP-ID",
                            message=(
                                f"ECU '{ecu.id}' connector '{conn.id}' "
                                f"has duplicate pin '{pin.pin}'"
                            ),
                            location=loc,
                            entity_id=ecu.id,
                        )
                    )
                seen_pins.add(pin.pin)

    for bus in graph.sorted_values(graph.buses):
        loc = graph.location_of(bus.id)
        check_req_refs(bus.id, bus.req_refs)
        check_variants(bus.variants, bus.id, loc)
        seen_nodes: set[str] = set()
        for node_ecu in bus.nodes:
            if node_ecu not in graph.ecus:
                errors.append(
                    Diagnostic(
                        code="GRAPH-REF",
                        message=f"Bus '{bus.id}' references unknown ECU node '{node_ecu}'",
                        location=loc,
                        entity_id=bus.id,
                    )
                )
            elif node_ecu in seen_nodes:
                errors.append(
                    Diagnostic(
                        code="GRAPH-DUP-ID",
                        message=f"Bus '{bus.id}' lists duplicate ECU node '{node_ecu}'",
                        location=loc,
                        entity_id=bus.id,
                    )
                )
            else:
                seen_nodes.add(node_ecu)
                graph.nx_graph.add_edge(node_ecu, bus.id, kind="CONNECTED_TO_BUS")

    for pdom in graph.sorted_values(graph.power_domains):
        loc = graph.location_of(pdom.id)
        check_req_refs(pdom.id, pdom.req_refs)
        check_variants(pdom.variants, pdom.id, loc)
        for ch in pdom.channels:
            ch_loc = graph.location_of(ch.id) or loc
            check_req_refs(ch.id, ch.req_refs)
            check_variants(ch.variants, ch.id, ch_loc)
        if pdom.host_ecu_ref is not None:
            if pdom.host_ecu_ref not in graph.ecus:
                errors.append(
                    Diagnostic(
                        code="GRAPH-REF",
                        message=(
                            f"PowerDomain '{pdom.id}' references unknown host_ecu_ref "
                            f"'{pdom.host_ecu_ref}'"
                        ),
                        location=loc,
                        entity_id=pdom.id,
                    )
                )
            else:
                graph.nx_graph.add_edge(pdom.host_ecu_ref, pdom.id, kind="HOSTS_POWER_DOMAIN")

    # 6. Validate Deployment layer & resource uniqueness
    for alloc in graph.sorted_values(graph.allocations):
        loc = graph.location_of(alloc.id)
        check_req_refs(alloc.id, alloc.req_refs)
        check_variants(alloc.variants, alloc.id, loc)
        ok = True
        if alloc.component_ref not in graph.components:
            ok = False
            errors.append(
                Diagnostic(
                    code="GRAPH-REF",
                    message=(
                        f"SoftwareAllocation '{alloc.id}' references unknown component "
                        f"'{alloc.component_ref}'"
                    ),
                    location=loc,
                    entity_id=alloc.id,
                )
            )
        if alloc.ecu_ref not in graph.ecus:
            ok = False
            errors.append(
                Diagnostic(
                    code="GRAPH-REF",
                    message=(
                        f"SoftwareAllocation '{alloc.id}' references unknown ECU '{alloc.ecu_ref}'"
                    ),
                    location=loc,
                    entity_id=alloc.id,
                )
            )
        if ok:
            graph.allocations_by_component.setdefault(alloc.component_ref, []).append(alloc)
            graph.allocations_by_ecu.setdefault(alloc.ecu_ref, []).append(alloc)
            graph.nx_graph.add_edge(alloc.component_ref, alloc.ecu_ref, kind="ALLOCATED_TO")

    seen_can_ids: dict[tuple[str, int], str] = {}
    for bind in graph.sorted_values(graph.comm_bindings):
        loc = graph.location_of(bind.id)
        check_req_refs(bind.id, bind.req_refs)
        check_variants(bind.variants, bind.id, loc)

        if bind.frame_binding is not None:
            fb = bind.frame_binding
            frm_obj = graph.frames.get(fb.frame_ref)
            bus_obj = graph.buses.get(fb.bus_ref)
            if frm_obj is None:
                errors.append(
                    Diagnostic(
                        code="GRAPH-REF",
                        message=(
                            f"CommunicationBinding '{bind.id}' references unknown frame "
                            f"'{fb.frame_ref}'"
                        ),
                        location=loc,
                        entity_id=bind.id,
                    )
                )
            if bus_obj is None:
                errors.append(
                    Diagnostic(
                        code="GRAPH-REF",
                        message=(
                            f"CommunicationBinding '{bind.id}' references unknown bus "
                            f"'{fb.bus_ref}'"
                        ),
                        location=loc,
                        entity_id=bind.id,
                    )
                )
            if fb.tx_ecu_ref not in graph.ecus:
                errors.append(
                    Diagnostic(
                        code="GRAPH-REF",
                        message=(
                            f"CommunicationBinding '{bind.id}' references unknown tx_ecu_ref "
                            f"'{fb.tx_ecu_ref}'"
                        ),
                        location=loc,
                        entity_id=bind.id,
                    )
                )
            seen_rx: set[str] = set()
            for rx_ecu in fb.rx_ecu_refs:
                if rx_ecu not in graph.ecus:
                    errors.append(
                        Diagnostic(
                            code="GRAPH-REF",
                            message=(
                                f"CommunicationBinding '{bind.id}' references unknown rx ECU "
                                f"'{rx_ecu}'"
                            ),
                            location=loc,
                            entity_id=bind.id,
                        )
                    )
                elif rx_ecu in seen_rx:
                    errors.append(
                        Diagnostic(
                            code="GRAPH-DUP-ID",
                            message=(
                                f"CommunicationBinding '{bind.id}' lists duplicate rx ECU "
                                f"'{rx_ecu}'"
                            ),
                            location=loc,
                            entity_id=bind.id,
                        )
                    )
                else:
                    seen_rx.add(rx_ecu)
            if frm_obj is not None and bus_obj is not None:
                if frm_obj.bus_type != bus_obj.bus_type:
                    errors.append(
                        Diagnostic(
                            code="GRAPH-BUS-TYPE",
                            message=(
                                f"CommunicationBinding '{bind.id}' binds {frm_obj.bus_type} frame "
                                f"'{frm_obj.id}' to {bus_obj.bus_type} bus '{bus_obj.id}'"
                            ),
                            location=loc,
                            entity_id=bind.id,
                        )
                    )
                can_key = (bus_obj.id, frm_obj.can_id)
                if can_key in seen_can_ids:
                    if enforce_slot_uniqueness:
                        errors.append(
                            Diagnostic(
                                code="GRAPH-UNIQ",
                                message=(
                                    f"Duplicate can_id 0x{frm_obj.can_id:X} on bus "
                                    f"'{bus_obj.id}': frame '{frm_obj.id}' collides with "
                                    f"'{seen_can_ids[can_key]}'"
                                ),
                                location=loc,
                                entity_id=bind.id,
                            )
                        )
                else:
                    seen_can_ids[can_key] = frm_obj.id

                graph.frame_bindings_by_bus.setdefault(bus_obj.id, []).append(bind)
                graph.frame_bindings_by_frame.setdefault(frm_obj.id, []).append(bind)
                graph.nx_graph.add_edge(frm_obj.id, bus_obj.id, kind="BOUND_TO_BUS")
                if fb.tx_ecu_ref in graph.ecus:
                    graph.nx_graph.add_edge(fb.tx_ecu_ref, frm_obj.id, kind="TX_FRAME")
                for rx_ecu in fb.rx_ecu_refs:
                    if rx_ecu in graph.ecus:
                        graph.nx_graph.add_edge(frm_obj.id, rx_ecu, kind="RX_FRAME")

        elif bind.service_binding is not None:
            sb = bind.service_binding
            svc_obj = graph.services.get(sb.service_ref)
            bus_obj = graph.buses.get(sb.bus_ref)
            if svc_obj is None:
                errors.append(
                    Diagnostic(
                        code="GRAPH-REF",
                        message=(
                            f"CommunicationBinding '{bind.id}' references unknown service "
                            f"'{sb.service_ref}'"
                        ),
                        location=loc,
                        entity_id=bind.id,
                    )
                )
            if bus_obj is None:
                errors.append(
                    Diagnostic(
                        code="GRAPH-REF",
                        message=(
                            f"CommunicationBinding '{bind.id}' references unknown bus "
                            f"'{sb.bus_ref}'"
                        ),
                        location=loc,
                        entity_id=bind.id,
                    )
                )
            if sb.provider_ecu_ref not in graph.ecus:
                errors.append(
                    Diagnostic(
                        code="GRAPH-REF",
                        message=(
                            f"CommunicationBinding '{bind.id}' references unknown provider ECU "
                            f"'{sb.provider_ecu_ref}'"
                        ),
                        location=loc,
                        entity_id=bind.id,
                    )
                )
            seen_consumers: set[str] = set()
            for consumer_ecu in sb.consumer_ecu_refs:
                if consumer_ecu not in graph.ecus:
                    errors.append(
                        Diagnostic(
                            code="GRAPH-REF",
                            message=(
                                f"CommunicationBinding '{bind.id}' references unknown consumer ECU "
                                f"'{consumer_ecu}'"
                            ),
                            location=loc,
                            entity_id=bind.id,
                        )
                    )
                elif consumer_ecu in seen_consumers:
                    errors.append(
                        Diagnostic(
                            code="GRAPH-DUP-ID",
                            message=(
                                f"CommunicationBinding '{bind.id}' lists duplicate consumer ECU "
                                f"'{consumer_ecu}'"
                            ),
                            location=loc,
                            entity_id=bind.id,
                        )
                    )
                else:
                    seen_consumers.add(consumer_ecu)
            if svc_obj is not None and bus_obj is not None:
                graph.service_bindings_by_bus.setdefault(bus_obj.id, []).append(bind)
                graph.nx_graph.add_edge(svc_obj.id, bus_obj.id, kind="BOUND_TO_BUS")
                if sb.provider_ecu_ref in graph.ecus:
                    graph.nx_graph.add_edge(
                        sb.provider_ecu_ref, svc_obj.id, kind="PROVIDES_SERVICE"
                    )
                for consumer_ecu in sb.consumer_ecu_refs:
                    if consumer_ecu in graph.ecus:
                        graph.nx_graph.add_edge(svc_obj.id, consumer_ecu, kind="CONSUMES_SERVICE")

    for route in graph.sorted_values(graph.routings):
        loc = graph.location_of(route.id)
        check_req_refs(route.id, route.req_refs)
        check_variants(route.variants, route.id, loc)
        if route.gateway_ecu_ref not in graph.ecus:
            errors.append(
                Diagnostic(
                    code="GRAPH-REF",
                    message=(
                        f"SignalRouting '{route.id}' references unknown gateway ECU "
                        f"'{route.gateway_ecu_ref}'"
                    ),
                    location=loc,
                    entity_id=route.id,
                )
            )
        if route.source_bus_ref not in graph.buses:
            errors.append(
                Diagnostic(
                    code="GRAPH-REF",
                    message=(
                        f"SignalRouting '{route.id}' references unknown source_bus_ref "
                        f"'{route.source_bus_ref}'"
                    ),
                    location=loc,
                    entity_id=route.id,
                )
            )
        if route.target_bus_ref not in graph.buses:
            errors.append(
                Diagnostic(
                    code="GRAPH-REF",
                    message=(
                        f"SignalRouting '{route.id}' references unknown target_bus_ref "
                        f"'{route.target_bus_ref}'"
                    ),
                    location=loc,
                    entity_id=route.id,
                )
            )
        if route.signal_ref is not None and route.signal_ref not in graph.signals:
            errors.append(
                Diagnostic(
                    code="GRAPH-REF",
                    message=(
                        f"SignalRouting '{route.id}' references unknown signal '{route.signal_ref}'"
                    ),
                    location=loc,
                    entity_id=route.id,
                )
            )
        if route.frame_ref is not None and route.frame_ref not in graph.frames:
            errors.append(
                Diagnostic(
                    code="GRAPH-REF",
                    message=(
                        f"SignalRouting '{route.id}' references unknown frame '{route.frame_ref}'"
                    ),
                    location=loc,
                    entity_id=route.id,
                )
            )
        if route.target_frame_ref is not None and route.target_frame_ref not in graph.frames:
            errors.append(
                Diagnostic(
                    code="GRAPH-REF",
                    message=(
                        f"SignalRouting '{route.id}' references unknown target_frame_ref "
                        f"'{route.target_frame_ref}'"
                    ),
                    location=loc,
                    entity_id=route.id,
                )
            )
        if (
            route.source_bus_ref in graph.buses
            and route.target_bus_ref in graph.buses
            and route.gateway_ecu_ref in graph.ecus
        ):
            src_bus = graph.buses[route.source_bus_ref]
            tgt_bus = graph.buses[route.target_bus_ref]
            if route.gateway_ecu_ref not in src_bus.nodes:
                errors.append(
                    Diagnostic(
                        code="GRAPH-ROUTING",
                        message=(
                            f"SignalRouting '{route.id}' gateway ECU '{route.gateway_ecu_ref}' "
                            f"is not connected to source bus '{route.source_bus_ref}'"
                        ),
                        location=loc,
                        entity_id=route.id,
                    )
                )
            if route.gateway_ecu_ref not in tgt_bus.nodes:
                errors.append(
                    Diagnostic(
                        code="GRAPH-ROUTING",
                        message=(
                            f"SignalRouting '{route.id}' gateway ECU '{route.gateway_ecu_ref}' "
                            f"is not connected to target bus '{route.target_bus_ref}'"
                        ),
                        location=loc,
                        entity_id=route.id,
                    )
                )
            if route.signal_ref is not None and route.frame_ref in graph.frames:
                src_frm = graph.frames[route.frame_ref]
                if not any(m.signal_ref == route.signal_ref for m in src_frm.signals):
                    errors.append(
                        Diagnostic(
                            code="GRAPH-ROUTING",
                            message=(
                                f"SignalRouting '{route.id}' signal '{route.signal_ref}' "
                                f"is not packed in source frame '{route.frame_ref}'"
                            ),
                            location=loc,
                            entity_id=route.id,
                        )
                    )
            if route.signal_ref is not None and route.target_frame_ref in graph.frames:
                tgt_frm = graph.frames[route.target_frame_ref]
                if not any(m.signal_ref == route.signal_ref for m in tgt_frm.signals):
                    errors.append(
                        Diagnostic(
                            code="GRAPH-ROUTING",
                            message=(
                                f"SignalRouting '{route.id}' signal '{route.signal_ref}' "
                                f"is not packed in target frame '{route.target_frame_ref}'"
                            ),
                            location=loc,
                            entity_id=route.id,
                        )
                    )
            graph.nx_graph.add_edge(
                route.source_bus_ref,
                route.target_bus_ref,
                kind="ROUTES_TO",
                gateway_ecu=route.gateway_ecu_ref,
                routing_id=route.id,
            )

    seen_pins_global: dict[tuple[str, str, str], str] = {}
    for pinout in graph.sorted_values(graph.pinouts):
        loc = graph.location_of(pinout.id)
        check_req_refs(pinout.id, pinout.req_refs)
        check_variants(pinout.variants, pinout.id, loc)

        if pinout.ecu_ref not in graph.ecus:
            errors.append(
                Diagnostic(
                    code="GRAPH-REF",
                    message=(
                        f"PinoutMapping '{pinout.id}' references unknown ECU '{pinout.ecu_ref}'"
                    ),
                    location=loc,
                    entity_id=pinout.id,
                )
            )
        else:
            target_conn = graph.get_connector(pinout.ecu_ref, pinout.connector_id)
            if target_conn is None:
                errors.append(
                    Diagnostic(
                        code="GRAPH-REF",
                        message=(
                            f"PinoutMapping '{pinout.id}' references unknown connector "
                            f"'{pinout.connector_id}' on ECU '{pinout.ecu_ref}'"
                        ),
                        location=loc,
                        entity_id=pinout.id,
                    )
                )
            elif graph.get_pin(pinout.ecu_ref, pinout.connector_id, pinout.pin) is None:
                errors.append(
                    Diagnostic(
                        code="GRAPH-REF",
                        message=(
                            f"PinoutMapping '{pinout.id}' references unknown pin '{pinout.pin}' "
                            f"on '{pinout.ecu_ref}.{pinout.connector_id}'"
                        ),
                        location=loc,
                        entity_id=pinout.id,
                    )
                )

        pin_key = (pinout.ecu_ref, pinout.connector_id, pinout.pin)
        if pin_key in seen_pins_global:
            if enforce_slot_uniqueness:
                errors.append(
                    Diagnostic(
                        code="GRAPH-UNIQ",
                        message=(
                            f"Duplicate pin binding on ({pinout.ecu_ref}, {pinout.connector_id}, "
                            f"{pinout.pin}): '{pinout.id}' collides with "
                            f"'{seen_pins_global[pin_key]}'"
                        ),
                        location=loc,
                        entity_id=pinout.id,
                    )
                )
        else:
            seen_pins_global[pin_key] = pinout.id

        if pinout.logical_ref.startswith("bus:"):
            if pinout.logical_ref not in graph.buses:
                errors.append(
                    Diagnostic(
                        code="GRAPH-REF",
                        message=(
                            f"PinoutMapping '{pinout.id}' references unknown bus "
                            f"'{pinout.logical_ref}'"
                        ),
                        location=loc,
                        entity_id=pinout.id,
                    )
                )
            else:
                graph.nx_graph.add_edge(
                    pinout.ecu_ref,
                    pinout.logical_ref,
                    kind="PIN_BOUND_TO",
                    connector_id=pinout.connector_id,
                    pin=pinout.pin,
                )
        else:
            parsed_port = _check_port_ref(
                pinout.logical_ref, pinout.id, loc, graph.components, errors
            )
            if parsed_port is not None and pinout.ecu_ref in graph.ecus:
                graph.nx_graph.add_edge(
                    pinout.ecu_ref,
                    parsed_port[0],
                    kind="PIN_BOUND_TO",
                    connector_id=pinout.connector_id,
                    pin=pinout.pin,
                    port=parsed_port[2],
                )

        if pinout.ecu_ref in graph.ecus:
            graph.pinouts_by_ecu.setdefault(pinout.ecu_ref, []).append(pinout)

    return graph, errors
