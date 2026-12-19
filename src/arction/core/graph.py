"""In-memory ArchitectureGraph builder, reference resolver, and uniqueness validator."""

from __future__ import annotations

from collections.abc import Iterator, Sequence
from dataclasses import dataclass, field
from typing import TypeVar

import networkx as nx

from arction.core.design import validate_design
from arction.core.ethernet import validate_physical_network
from arction.core.loader import Diagnostic, LoadedProject, is_native_architecture_schema
from arction.core.variant_expr import RESERVED_VARIANT_KEYWORDS, validate_variant_spec
from arction.schema.architecture_resources import IOAllocation
from arction.schema.behavior import Sequence as BehaviorSequence
from arction.schema.behavior import StateMachine, TimingConstraint
from arction.schema.common import (
    ASIL,
    SourceLocation,
    StrictModel,
    VariantSpec,
    parse_port_ref,
    parse_state_ref,
)
from arction.schema.deployment import (
    CommunicationBinding,
    DiagnosticPath,
    EthernetFlow,
    PinoutMapping,
    ServiceEndpoint,
    ServiceInstance,
    SignalRouting,
    SoftwareAllocation,
)
from arction.schema.functional import Function, FunctionalChain, LogicalComponent
from arction.schema.harness import (
    EcuPinEndpoint,
    Endpoint,
    FuseEndpoint,
    Harness,
    InlineConnector,
    InlineEndpoint,
    Splice,
    SpliceEndpoint,
    Wire,
)
from arction.schema.interfaces import (
    DiagnosticDid,
    DiagnosticDtc,
    DiagnosticService,
    Frame,
    Pdu,
    ServiceDatatype,
    ServiceInterface,
    Signal,
)
from arction.schema.project import ArctionConfig
from arction.schema.requirements import RequirementStub
from arction.schema.safety import (
    AsilAssignment,
    AsilDecomposition,
    CommonCauseGroup,
    DfaReview,
    FaultRun,
    FaultScenario,
    FmeaRating,
    FmedaEntry,
    FunctionalSafetyRequirement,
    Hazard,
    HazardousEvent,
    ItemDefinition,
    OperationalScenario,
    SafetyGoal,
    SafetyMechanism,
    TechnicalSafetyRequirement,
    VerificationEvidence,
)
from arction.schema.security import (
    CyberAsset,
    CybersecurityGoal,
    IdpsPipeline,
    OtaCampaign,
    SecurityAccessRule,
    SecurityControl,
    SecurityDataFlow,
    SecurityZone,
    ThreatScenario,
    TrustBoundary,
)
from arction.schema.topology import (
    ECU,
    BomCatalogItem,
    Connector,
    EthernetLink,
    FuseChannel,
    NetworkBus,
    NmCluster,
    Pin,
    PowerDomain,
    PowerInput,
)
from arction.schema.variants import FeatureConstraint, FeatureFlag, VehicleVariant

T = TypeVar("T")

# (collection attribute, graph node kind) for Schema 1.4 safety collections.
SAFETY_COLLECTION_KINDS: tuple[tuple[str, str], ...] = (
    ("item_definitions", "item_definition"),
    ("operational_scenarios", "operational_scenario"),
    ("hazards", "hazard"),
    ("hazardous_events", "hazardous_event"),
    ("safety_goals", "safety_goal"),
    ("fsrs", "functional_safety_requirement"),
    ("tsrs", "technical_safety_requirement"),
    ("verification_evidences", "verification_evidence"),
    ("asil_assignments", "asil_assignment"),
    ("asil_decompositions", "asil_decomposition"),
    ("safety_mechanisms", "safety_mechanism"),
    ("common_cause_groups", "common_cause_group"),
    ("dfa_reviews", "dfa_review"),
    ("fmeda_entries", "fmeda_entry"),
    ("fault_scenarios", "fault_scenario"),
    ("fault_runs", "fault_run"),
)

# (collection attribute, graph node kind) for Schema 1.5 cybersecurity collections.
SECURITY_COLLECTION_KINDS: tuple[tuple[str, str], ...] = (
    ("security_zones", "security_zone"),
    ("trust_boundaries", "trust_boundary"),
    ("access_rules", "security_access_rule"),
    ("cyber_assets", "cyber_asset"),
    ("security_data_flows", "security_data_flow"),
    ("threat_scenarios", "threat_scenario"),
    ("cybersecurity_goals", "cybersecurity_goal"),
    ("security_controls", "security_control"),
    ("idps_pipelines", "idps_pipeline"),
    ("ota_campaigns", "ota_campaign"),
)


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
    design_findings: list[Diagnostic] = field(default_factory=list)
    # Variant this graph was sliced for (None = full 150% model).
    active_variant: str | None = None
    # Unsliced 150% project for slice-consistency checks (reference only).
    variant_source: LoadedProject | None = field(default=None, repr=False, compare=False)

    requirements: dict[str, RequirementStub] = field(default_factory=dict)
    functions: dict[str, Function] = field(default_factory=dict)
    components: dict[str, LogicalComponent] = field(default_factory=dict)
    chains: dict[str, FunctionalChain] = field(default_factory=dict)
    state_machines: dict[str, StateMachine] = field(default_factory=dict)
    sequences: dict[str, BehaviorSequence] = field(default_factory=dict)
    timing_constraints: dict[str, TimingConstraint] = field(default_factory=dict)
    signals: dict[str, Signal] = field(default_factory=dict)
    frames: dict[str, Frame] = field(default_factory=dict)
    pdus: dict[str, Pdu] = field(default_factory=dict)
    services: dict[str, ServiceInterface] = field(default_factory=dict)
    dids: dict[str, DiagnosticDid] = field(default_factory=dict)
    dtcs: dict[str, DiagnosticDtc] = field(default_factory=dict)
    diagnostic_services: dict[str, DiagnosticService] = field(default_factory=dict)
    ecus: dict[str, ECU] = field(default_factory=dict)
    buses: dict[str, NetworkBus] = field(default_factory=dict)
    ethernet_links: dict[str, EthernetLink] = field(default_factory=dict)
    power_domains: dict[str, PowerDomain] = field(default_factory=dict)
    fuse_channels: dict[str, FuseChannel] = field(default_factory=dict)
    harnesses: dict[str, Harness] = field(default_factory=dict)
    nm_clusters: dict[str, NmCluster] = field(default_factory=dict)
    bom_catalog: dict[str, BomCatalogItem] = field(default_factory=dict)
    splices: dict[str, Splice] = field(default_factory=dict)
    inline_connectors: dict[str, InlineConnector] = field(default_factory=dict)
    wires: dict[str, Wire] = field(default_factory=dict)
    allocations: dict[str, SoftwareAllocation] = field(default_factory=dict)
    comm_bindings: dict[str, CommunicationBinding] = field(default_factory=dict)
    routings: dict[str, SignalRouting] = field(default_factory=dict)
    pinouts: dict[str, PinoutMapping] = field(default_factory=dict)
    io_allocations: dict[str, IOAllocation] = field(default_factory=dict)
    service_endpoints: dict[str, ServiceEndpoint] = field(default_factory=dict)
    service_instances: dict[str, ServiceInstance] = field(default_factory=dict)
    ethernet_flows: dict[str, EthernetFlow] = field(default_factory=dict)
    diagnostic_paths: dict[str, DiagnosticPath] = field(default_factory=dict)
    features: dict[str, FeatureFlag] = field(default_factory=dict)
    variants: dict[str, VehicleVariant] = field(default_factory=dict)
    fmea_ratings: dict[str, FmeaRating] = field(default_factory=dict)
    # Schema 1.4 product-line constraints and safety evidence chain (ADR 0039-0043)
    constraints: dict[str, FeatureConstraint] = field(default_factory=dict)
    item_definitions: dict[str, ItemDefinition] = field(default_factory=dict)
    operational_scenarios: dict[str, OperationalScenario] = field(default_factory=dict)
    hazards: dict[str, Hazard] = field(default_factory=dict)
    hazardous_events: dict[str, HazardousEvent] = field(default_factory=dict)
    safety_goals: dict[str, SafetyGoal] = field(default_factory=dict)
    fsrs: dict[str, FunctionalSafetyRequirement] = field(default_factory=dict)
    tsrs: dict[str, TechnicalSafetyRequirement] = field(default_factory=dict)
    verification_evidences: dict[str, VerificationEvidence] = field(default_factory=dict)
    asil_assignments: dict[str, AsilAssignment] = field(default_factory=dict)
    asil_decompositions: dict[str, AsilDecomposition] = field(default_factory=dict)
    safety_mechanisms: dict[str, SafetyMechanism] = field(default_factory=dict)
    common_cause_groups: dict[str, CommonCauseGroup] = field(default_factory=dict)
    dfa_reviews: dict[str, DfaReview] = field(default_factory=dict)
    fmeda_entries: dict[str, FmedaEntry] = field(default_factory=dict)
    fault_scenarios: dict[str, FaultScenario] = field(default_factory=dict)
    fault_runs: dict[str, FaultRun] = field(default_factory=dict)
    # Schema 1.5 cybersecurity / IDPS layer (ADR 0044 & ADR 0047)
    security_zones: dict[str, SecurityZone] = field(default_factory=dict)
    trust_boundaries: dict[str, TrustBoundary] = field(default_factory=dict)
    access_rules: dict[str, SecurityAccessRule] = field(default_factory=dict)
    cyber_assets: dict[str, CyberAsset] = field(default_factory=dict)
    security_data_flows: dict[str, SecurityDataFlow] = field(default_factory=dict)
    threat_scenarios: dict[str, ThreatScenario] = field(default_factory=dict)
    cybersecurity_goals: dict[str, CybersecurityGoal] = field(default_factory=dict)
    security_controls: dict[str, SecurityControl] = field(default_factory=dict)
    idps_pipelines: dict[str, IdpsPipeline] = field(default_factory=dict)
    # Schema 1.6 offline OTA orchestration campaigns (ADR 0053)
    ota_campaigns: dict[str, OtaCampaign] = field(default_factory=dict)

    # Derived indexes (deterministically populated during graph build)
    frame_bindings_by_bus: dict[str, list[CommunicationBinding]] = field(default_factory=dict)
    frame_bindings_by_frame: dict[str, list[CommunicationBinding]] = field(default_factory=dict)
    service_bindings_by_bus: dict[str, list[CommunicationBinding]] = field(default_factory=dict)
    allocations_by_component: dict[str, list[SoftwareAllocation]] = field(default_factory=dict)
    allocations_by_ecu: dict[str, list[SoftwareAllocation]] = field(default_factory=dict)
    pinouts_by_ecu: dict[str, list[PinoutMapping]] = field(default_factory=dict)
    fuse_to_domain: dict[str, str] = field(default_factory=dict)
    wire_to_harness: dict[str, str] = field(default_factory=dict)
    frames_by_signal: dict[str, list[Frame]] = field(default_factory=dict)
    _connectors_by_key: dict[tuple[str, str], Connector] = field(default_factory=dict, repr=False)
    _pins_by_key: dict[tuple[str, str, str], Pin] = field(default_factory=dict, repr=False)

    def location_of(self, entity_id: str) -> SourceLocation | None:
        return self.locations.get(entity_id)

    def sorted_values(self, mapping: dict[str, T]) -> list[T]:
        return [mapping[k] for k in sorted(mapping)]

    def safety_records(self) -> Iterator[tuple[str, str, StrictModel]]:
        """Yield stable IDs, graph kinds and authored Schema 1.4 safety records."""
        for collection, kind in SAFETY_COLLECTION_KINDS:
            records: dict[str, StrictModel] = getattr(self, collection)
            for entity_id in sorted(records):
                yield entity_id, kind, records[entity_id]

    def security_records(self) -> Iterator[tuple[str, str, StrictModel]]:
        """Yield stable IDs, graph kinds and authored Schema 1.5 security records."""
        for collection, kind in SECURITY_COLLECTION_KINDS:
            records: dict[str, StrictModel] = getattr(self, collection)
            for entity_id in sorted(records):
                yield entity_id, kind, records[entity_id]

    def get_connector(self, ecu_id: str, connector_id: str) -> Connector | None:
        cached = self._connectors_by_key.get((ecu_id, connector_id))
        if cached is not None:
            return cached
        ecu = self.ecus.get(ecu_id)
        if ecu is None:
            return None
        for conn in ecu.connectors:
            if conn.id == connector_id:
                return conn
        return None

    def get_pin(self, ecu_id: str, connector_id: str, pin_name: str) -> Pin | None:
        cached = self._pins_by_key.get((ecu_id, connector_id, pin_name))
        if cached is not None:
            return cached
        conn = self.get_connector(ecu_id, connector_id)
        if conn is None:
            return None
        for pin in conn.pins:
            if pin.pin == pin_name:
                return pin
        return None

    def power_domain_of_fuse(self, fuse_id: str) -> PowerDomain | None:
        pdom_id = self.fuse_to_domain.get(fuse_id)
        return self.power_domains.get(pdom_id) if pdom_id is not None else None

    def standby_active_chains(self) -> dict[str, list[str]]:
        """Return `{chain_id: [trigger_reasons...]}` for chains active in SLEEP/STANDBY.

        Combines legacy `FunctionalChain.active_in_standby` and `SYSTEM_POWER`
        state machines whose `SLEEP` or `STANDBY` states list the chain.
        """
        triggers: dict[str, list[str]] = {}
        for chain in self.sorted_values(self.chains):
            if chain.active_in_standby:
                triggers.setdefault(chain.id, []).append("active_in_standby=true")
        for sm in self.sorted_values(self.state_machines):
            if sm.kind != "SYSTEM_POWER":
                continue
            for st in sm.states:
                if st.power_class in {"SLEEP", "STANDBY"}:
                    ref = f"{sm.id}::{st.name}"
                    for cid in st.active_chains:
                        if cid in self.chains:
                            triggers.setdefault(cid, []).append(ref)
        return triggers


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
                    f"Entity '{owner_id}' interface '{expected_interface}' does not match "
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
    graph = ArchitectureGraph(
        config=project.config,
        locations=dict(project.locations),
        active_variant=project.active_variant,
        variant_source=project.variant_source,
    )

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
        occ = var_counts.get(var.id, 0) + feat_counts.get(var.id, 0)
        var_counts[var.id] = var_counts.get(var.id, 0) + 1
        locs = project.all_locations.get(var.id, [])
        var_loc = (
            locs[occ]
            if occ < len(locs)
            else (locs[-1] if locs else project.locations.get(var.id))
        )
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

    for fn in project.functions:
        if register_entity(fn.id, "function", fn.asil.value):
            graph.functions[fn.id] = fn

    for comp in project.logical_components:
        if register_entity(comp.id, "component", comp.asil.value):
            graph.components[comp.id] = comp

    for chain in project.functional_chains:
        if register_entity(chain.id, "chain", chain.asil.value):
            graph.chains[chain.id] = chain

    for sm in project.state_machines:
        if register_entity(sm.id, "state_machine", sm.asil.value):
            graph.state_machines[sm.id] = sm

    for seq in project.sequences:
        if register_entity(seq.id, "sequence", seq.asil.value):
            graph.sequences[seq.id] = seq

    for tc in project.timing_constraints:
        if register_entity(tc.id, "timing_constraint", tc.asil.value):
            graph.timing_constraints[tc.id] = tc

    for sig in project.signals:
        if register_entity(sig.id, "signal", sig.asil.value):
            graph.signals[sig.id] = sig

    for frm in project.frames:
        if register_entity(frm.id, "frame", frm.asil.value):
            graph.frames[frm.id] = frm
            for mapping in frm.signals:
                bucket = graph.frames_by_signal.setdefault(mapping.signal_ref, [])
                if not bucket or bucket[-1] is not frm:
                    bucket.append(frm)

    for pdu in project.pdus:
        if register_entity(pdu.id, "pdu", pdu.asil.value):
            graph.pdus[pdu.id] = pdu

    for svc in project.services:
        if register_entity(svc.id, "service", svc.asil.value):
            graph.services[svc.id] = svc

    for did in project.dids:
        if register_entity(did.id, "diagnostic_did", did.asil.value):
            graph.dids[did.id] = did

    for dtc in project.dtcs:
        if register_entity(dtc.id, "diagnostic_dtc", dtc.asil.value):
            graph.dtcs[dtc.id] = dtc

    for uds in project.diagnostic_services:
        if register_entity(uds.id, "diagnostic_service", uds.asil.value):
            graph.diagnostic_services[uds.id] = uds

    for ecu in project.ecus:
        if register_entity(ecu.id, "ecu", ecu.asil_capability.value):
            graph.ecus[ecu.id] = ecu
            for conn in ecu.connectors:
                graph._connectors_by_key.setdefault((ecu.id, conn.id), conn)
                for pin in conn.pins:
                    graph._pins_by_key.setdefault((ecu.id, conn.id, pin.pin), pin)

    for bus in project.networks:
        if register_entity(bus.id, "bus", bus.asil.value):
            graph.buses[bus.id] = bus

    for link in project.ethernet_links:
        if register_entity(link.id, "ethernet_link", link.asil.value):
            graph.ethernet_links[link.id] = link

    for nm in project.nm_clusters:
        if register_entity(nm.id, "nm_cluster", nm.asil.value):
            graph.nm_clusters[nm.id] = nm

    for bom in project.bom_catalog:
        if register_entity(bom.id, "bom_item", bom.asil.value):
            graph.bom_catalog[bom.id] = bom

    for pdom in project.power_domains:
        if not register_entity(pdom.id, "power_domain", pdom.asil.value):
            continue
        graph.power_domains[pdom.id] = pdom
        for ch in pdom.channels:
            ch_asil = max(pdom.asil, ch.asil)
            if register_entity(ch.id, "fuse_channel", ch_asil.value):
                graph.fuse_channels[ch.id] = ch
                graph.fuse_to_domain[ch.id] = pdom.id
                graph.nx_graph.add_edge(pdom.id, ch.id, kind="HAS_FUSE_CHANNEL")

    for hrn in project.harnesses:
        if not register_entity(hrn.id, "harness", hrn.asil.value):
            continue
        graph.harnesses[hrn.id] = hrn
        for sp in hrn.splices:
            if register_entity(sp.id, "splice", hrn.asil.value):
                graph.splices[sp.id] = sp
                graph.nx_graph.add_edge(hrn.id, sp.id, kind="HAS_SPLICE")
        for inl in hrn.inline_connectors:
            if register_entity(inl.id, "inline_connector", hrn.asil.value):
                graph.inline_connectors[inl.id] = inl
                graph.nx_graph.add_edge(hrn.id, inl.id, kind="HAS_INLINE_CONNECTOR")
        for w in hrn.wires:
            if register_entity(w.id, "wire", hrn.asil.value):
                graph.wires[w.id] = w
                graph.wire_to_harness[w.id] = hrn.id
                graph.nx_graph.add_edge(hrn.id, w.id, kind="HAS_WIRE")

    fmea_counts: dict[str, int] = {}
    for rating in project.fmea_ratings:
        occ = fmea_counts.get(rating.failure_mode_id, 0)
        fmea_counts[rating.failure_mode_id] = occ + 1
        locs = project.all_locations.get(rating.failure_mode_id, [])
        dup_loc = (
            locs[occ]
            if occ < len(locs)
            else (locs[-1] if locs else graph.location_of(rating.failure_mode_id))
        )
        if rating.failure_mode_id in graph.fmea_ratings:
            errors.append(
                Diagnostic(
                    code="GRAPH-DUP-ID",
                    message=(
                        f"Duplicate FMEA rating entry for failure_mode_id "
                        f"'{rating.failure_mode_id}'"
                    ),
                    location=dup_loc,
                    entity_id=rating.failure_mode_id,
                )
            )
        else:
            graph.fmea_ratings[rating.failure_mode_id] = rating

    # Schema 1.4 safety evidence chain and variant constraints share the global namespace.
    for con in project.constraints:
        if register_entity(con.id, "feature_constraint"):
            graph.constraints[con.id] = con
    for key, kind in SAFETY_COLLECTION_KINDS:
        target_map: dict[str, object] = getattr(graph, key)
        for item in getattr(project, key):
            asil_value = getattr(item, "asil", None)
            if register_entity(
                item.id, kind, asil_value.value if isinstance(asil_value, ASIL) else None
            ):
                target_map[item.id] = item

    for alloc in project.software_allocations:
        if register_entity(alloc.id, "software_allocation", alloc.asil.value):
            graph.allocations[alloc.id] = alloc

    for bind in project.communication_bindings:
        if register_entity(bind.id, "communication_binding", bind.asil.value):
            graph.comm_bindings[bind.id] = bind

    for route in project.signal_routings:
        if register_entity(route.id, "signal_routing", route.asil.value):
            graph.routings[route.id] = route

    for allocation in project.io_allocations:
        if register_entity(allocation.id, "io_allocation", allocation.asil.value):
            graph.io_allocations[allocation.id] = allocation

    for pinout in project.pinout_mappings:
        if register_entity(pinout.id, "pinout_mapping", pinout.asil.value):
            graph.pinouts[pinout.id] = pinout

    # Schema 1.5 deployment & security collections share the global ID namespace.
    for svc_ep in project.service_endpoints:
        if register_entity(svc_ep.id, "service_endpoint", svc_ep.asil.value):
            graph.service_endpoints[svc_ep.id] = svc_ep

    for svci in project.service_instances:
        if register_entity(svci.id, "service_instance", svci.asil.value):
            graph.service_instances[svci.id] = svci

    for flow in project.ethernet_flows:
        if register_entity(flow.id, "ethernet_flow", flow.asil.value):
            graph.ethernet_flows[flow.id] = flow

    for dpath in project.diagnostic_paths:
        if register_entity(dpath.id, "diagnostic_path", dpath.asil.value):
            graph.diagnostic_paths[dpath.id] = dpath

    for key, kind in SECURITY_COLLECTION_KINDS:
        sec_map: dict[str, object] = getattr(graph, key)
        for item in getattr(project, key):
            if register_entity(item.id, kind, None):
                sec_map[item.id] = item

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
    for fn in graph.sorted_values(graph.functions):
        check_variants(fn.variants, fn.id, graph.location_of(fn.id))
        check_req_refs(fn.id, fn.req_refs)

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
            if chain.safety_goal_ref.startswith("sg:"):
                if chain.safety_goal_ref in graph.safety_goals:
                    graph.nx_graph.add_edge(
                        chain.id, chain.safety_goal_ref, kind="REALIZES_SAFETY_GOAL"
                    )
                else:
                    errors.append(
                        Diagnostic(
                            code="GRAPH-REF",
                            message=(
                                f"Chain '{chain.id}' references unknown safety goal "
                                f"'{chain.safety_goal_ref}'"
                            ),
                            location=loc,
                            entity_id=chain.id,
                        )
                    )
            else:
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
                graph.nx_graph.add_edge(chain.id, src[0], kind="CHAIN_USES_COMPONENT")
                graph.nx_graph.add_edge(chain.id, dst[0], kind="CHAIN_USES_COMPONENT")
                if step.interface in graph.signals or step.interface in graph.services:
                    graph.nx_graph.add_edge(chain.id, step.interface, kind="CHAIN_USES_INTERFACE")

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

    from arction.schema.interfaces import SERVICE_PRIMITIVE_TYPES

    primitive_svc_types = SERVICE_PRIMITIVE_TYPES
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

        # Validate internal ServiceInterface datatype references and detect cyclic definitions
        dt_map = {dt.name: dt for dt in svc.datatypes}
        known_types = primitive_svc_types | set(dt_map)

        def _check_svc_type(
            type_name: str,
            context: str,
            s_id: str,
            s_loc: SourceLocation | None,
            valid_types: frozenset[str] = known_types,
        ) -> None:
            if type_name not in valid_types:
                errors.append(
                    Diagnostic(
                        code="GRAPH-SVC-TYPE",
                        message=(
                            f"Service '{s_id}' {context} references unknown datatype '{type_name}'"
                        ),
                        location=s_loc,
                        entity_id=s_id,
                    )
                )

        for dt in svc.datatypes:
            if dt.kind == "struct":
                for fld in dt.fields:
                    _check_svc_type(fld.type, f"datatype '{dt.name}.{fld.name}'", svc.id, loc)
            elif dt.kind == "array" and dt.element_type is not None:
                _check_svc_type(dt.element_type, f"array datatype '{dt.name}'", svc.id, loc)

        # Cycle detection across struct/array datatype graph
        visiting: set[str] = set()
        visited_dt: set[str] = set()

        def _dfs_dt(
            name: str,
            s_id: str,
            s_loc: SourceLocation | None,
            _dt_map: dict[str, ServiceDatatype] = dt_map,
            _visiting: set[str] = visiting,
            _visited_dt: set[str] = visited_dt,
        ) -> None:
            if name in _visited_dt or name not in _dt_map:
                return
            if name in _visiting:
                errors.append(
                    Diagnostic(
                        code="GRAPH-SVC-TYPE",
                        message=(
                            f"Service '{s_id}' has cyclic datatype definition involving '{name}'"
                        ),
                        location=s_loc,
                        entity_id=s_id,
                    )
                )
                return
            _visiting.add(name)
            dt_obj = _dt_map[name]
            if dt_obj.kind == "struct":
                for fld in dt_obj.fields:
                    _dfs_dt(fld.type, s_id, s_loc)
            elif dt_obj.kind == "array" and dt_obj.element_type is not None:
                _dfs_dt(dt_obj.element_type, s_id, s_loc)
            _visiting.remove(name)
            _visited_dt.add(name)

        for dt_name in sorted(dt_map):
            _dfs_dt(dt_name, svc.id, loc)

        for meth in svc.methods:
            for p in meth.inputs:
                _check_svc_type(p.type, f"method '{meth.name}' input '{p.name}'", svc.id, loc)
            for p in meth.outputs:
                _check_svc_type(p.type, f"method '{meth.name}' output '{p.name}'", svc.id, loc)
        for ev in svc.events:
            for p in ev.payload:
                _check_svc_type(p.type, f"event '{ev.name}' payload '{p.name}'", svc.id, loc)
        for fld_item in svc.fields:
            _check_svc_type(fld_item.type, f"field '{fld_item.name}'", svc.id, loc)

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
    seen_pins_global: dict[tuple[str, str, str], str] = {}
    for link in graph.sorted_values(graph.ethernet_links):
        check_req_refs(link.id, link.req_refs)
        check_variants(link.variants, link.id, graph.location_of(link.id))
    errors.extend(validate_physical_network(graph, seen_pins_global, enforce_slot_uniqueness))
    for ecu in graph.sorted_values(graph.ecus):
        loc = graph.location_of(ecu.id)
        check_req_refs(ecu.id, ecu.req_refs)
        check_variants(ecu.variants, ecu.id, loc)

        def _validate_power_input(
            pwr: PowerInput, field_name: str, ecu_obj: ECU, ecu_loc: SourceLocation | None
        ) -> None:
            if pwr.source_ref not in graph.fuse_channels:
                errors.append(
                    Diagnostic(
                        code="GRAPH-REF",
                        message=(
                            f"ECU '{ecu_obj.id}' {field_name}.source_ref references unknown "
                            f"fuse channel '{pwr.source_ref}'"
                        ),
                        location=ecu_loc,
                        entity_id=ecu_obj.id,
                    )
                )
            else:
                edge_kind = (
                    "POWERS_ECU" if field_name == "power_in" else "POWERS_ECU_REDUNDANT"
                )
                graph.nx_graph.add_edge(pwr.source_ref, ecu_obj.id, kind=edge_kind)
            if pwr.connector_id is not None and pwr.pin is not None:
                target_pin = graph.get_pin(ecu_obj.id, pwr.connector_id, pwr.pin)
                if target_pin is None:
                    errors.append(
                        Diagnostic(
                            code="GRAPH-REF",
                            message=(
                                f"ECU '{ecu_obj.id}' {field_name} references unknown pin "
                                f"'{pwr.connector_id}.{pwr.pin}'"
                            ),
                            location=ecu_loc,
                            entity_id=ecu_obj.id,
                        )
                    )
                elif target_pin.role != "PWR_IN":
                    errors.append(
                        Diagnostic(
                            code="GRAPH-REF",
                            message=(
                                f"ECU '{ecu_obj.id}' {field_name} pin '{pwr.connector_id}."
                                f"{pwr.pin}' has role '{target_pin.role}', expected 'PWR_IN'"
                            ),
                            location=ecu_loc,
                            entity_id=ecu_obj.id,
                        )
                    )
                else:
                    pin_key = (ecu_obj.id, pwr.connector_id, pwr.pin)
                    owner_label = f"{ecu_obj.id}.{field_name}"
                    if pin_key in seen_pins_global:
                        if enforce_slot_uniqueness:
                            errors.append(
                                Diagnostic(
                                    code="GRAPH-UNIQ",
                                    message=(
                                        f"Duplicate pin binding on ({ecu_obj.id}, "
                                        f"{pwr.connector_id}, {pwr.pin}): '{owner_label}' "
                                        f"collides with '{seen_pins_global[pin_key]}'"
                                    ),
                                    location=ecu_loc,
                                    entity_id=ecu_obj.id,
                                )
                            )
                    else:
                        seen_pins_global[pin_key] = owner_label

        if ecu.power_in is not None:
            _validate_power_input(ecu.power_in, "power_in", ecu, loc)
        if ecu.power_in_redundant is not None:
            _validate_power_input(ecu.power_in_redundant, "power_in_redundant", ecu, loc)
        for iface in ecu.bus_interfaces:
            if iface.assigned_bus_ref is not None and iface.assigned_bus_ref not in graph.buses:
                errors.append(
                    Diagnostic(
                        code="GRAPH-REF",
                        message=(
                            f"ECU '{ecu.id}' bus_interface '{iface.id}' assigned_bus_ref "
                            f"references unknown bus '{iface.assigned_bus_ref}'"
                        ),
                        location=loc,
                        entity_id=ecu.id,
                    )
                )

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
        # Validate Ethernet standby and FRER references regardless of modeling_stage (ADR 0012).
        for standby_ref in bus.standby_link_refs:
            if standby_ref not in graph.ethernet_links:
                errors.append(
                    Diagnostic(
                        code="GRAPH-REF",
                        message=(
                            f"Bus '{bus.id}' standby_link_refs references unknown "
                            f"EthernetLink '{standby_ref}'"
                        ),
                        location=loc,
                        entity_id=bus.id,
                    )
                )
        for stream in bus.frer_streams:
            for role_name, ecu_ref in (
                ("source_ref", stream.source_ref),
                ("replication_ref", stream.replication_ref),
                ("elimination_ref", stream.elimination_ref),
                ("destination_ref", stream.destination_ref),
            ):
                if ecu_ref not in graph.ecus:
                    errors.append(
                        Diagnostic(
                            code="GRAPH-REF",
                            message=(
                                f"Bus '{bus.id}' FRER stream '{stream.name}' {role_name} "
                                f"references unknown ECU '{ecu_ref}'"
                            ),
                            location=loc,
                            entity_id=bus.id,
                        )
                    )
            for path in stream.paths:
                for link_ref in path:
                    if link_ref not in graph.ethernet_links:
                        errors.append(
                            Diagnostic(
                                code="GRAPH-REF",
                                message=(
                                    f"Bus '{bus.id}' FRER stream '{stream.name}' path "
                                    f"references unknown EthernetLink '{link_ref}'"
                                ),
                                location=loc,
                                entity_id=bus.id,
                            )
                        )
        if bus.lin_master_ref is not None and bus.lin_master_ref not in graph.ecus:
            errors.append(
                Diagnostic(
                    code="GRAPH-REF",
                    message=(
                        f"Bus '{bus.id}' lin_master_ref references unknown ECU "
                        f"'{bus.lin_master_ref}'"
                    ),
                    location=loc,
                    entity_id=bus.id,
                )
            )
        for sched in bus.lin_schedule_tables:
            for slot_idx, slot in enumerate(sched.slots):
                if slot.frame_ref is not None and slot.frame_ref not in graph.frames:
                    errors.append(
                        Diagnostic(
                            code="GRAPH-REF",
                            message=(
                                f"Bus '{bus.id}' LIN schedule '{sched.id}' slot {slot_idx} "
                                f"references unknown frame '{slot.frame_ref}'"
                            ),
                            location=loc,
                            entity_id=bus.id,
                        )
                    )

    domain_dependencies = nx.DiGraph()
    for domain in graph.sorted_values(graph.power_domains):
        if domain.source_ref in graph.power_domains:
            domain_dependencies.add_edge(domain.source_ref, domain.id)
    try:
        supply_cycle = nx.find_cycle(domain_dependencies)
    except nx.NetworkXNoCycle:
        supply_cycle = []
    if supply_cycle:
        domain_ids = [str(upstream) for upstream, _ in supply_cycle]
        errors.append(Diagnostic(
            code="GRAPH-POWER-CYCLE",
            message=f"Power domains form a supply cycle: {', '.join(domain_ids)}",
            location=graph.location_of(domain_ids[0]),
            entity_id=domain_ids[0],
        ))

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

    for io_alloc in graph.sorted_values(graph.io_allocations):
        loc = graph.location_of(io_alloc.id)
        check_req_refs(io_alloc.id, io_alloc.req_refs)
        check_variants(io_alloc.variants, io_alloc.id, loc)
        endpoint = _check_port_ref(
            io_alloc.port_ref, io_alloc.id, loc, graph.components, errors,
            expected_direction=io_alloc.channel_type.direction,
        )
        if endpoint is not None:
            comp_id, direction, name = endpoint
            comp = graph.components[comp_id]
            ports = comp.inputs if direction == "in" else comp.outputs
            port = next(p for p in ports if p.name == name)
            if port.hardware_io != io_alloc.channel_type:
                errors.append(Diagnostic(
                    code="GRAPH-PORT-TYPE",
                    message=(
                        f"Port '{io_alloc.port_ref}' does not declare {io_alloc.channel_type} I/O"
                    ),
                    location=loc,
                    entity_id=io_alloc.id,
                ))
            graph.nx_graph.add_edge(comp_id, io_alloc.id, kind="HAS_IO_ALLOCATION")
        if io_alloc.ecu_ref not in graph.ecus:
            errors.append(Diagnostic(
                code="GRAPH-REF",
                message=(
                    f"I/O allocation '{io_alloc.id}' references unknown ECU '{io_alloc.ecu_ref}'"
                ),
                location=loc,
                entity_id=io_alloc.id,
            ))
        else:
            graph.nx_graph.add_edge(io_alloc.id, io_alloc.ecu_ref, kind="ALLOCATES_HARDWARE_IO")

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
                if bus_obj.bus_type != "AUTOMOTIVE_ETHERNET":
                    errors.append(
                        Diagnostic(
                            code="GRAPH-BUS-TYPE",
                            message=(
                                f"CommunicationBinding '{bind.id}' binds service '{svc_obj.id}' "
                                f"to {bus_obj.bus_type} bus '{bus_obj.id}' "
                                "(expected AUTOMOTIVE_ETHERNET)"
                            ),
                            location=loc,
                            entity_id=bind.id,
                        )
                    )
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

    # 7. Validate Behavioral & Timing entities (under functional/)
    def _check_state_ref(
        state_ref: str,
        owner_id: str,
        loc: SourceLocation | None,
        field_name: str,
    ) -> tuple[str, str] | None:
        try:
            sm_id, st_name = parse_state_ref(state_ref)
        except ValueError:
            errors.append(
                Diagnostic(
                    code="GRAPH-REF",
                    message=(
                        f"Entity '{owner_id}' {field_name} has invalid StateRef '{state_ref}'"
                    ),
                    location=loc,
                    entity_id=owner_id,
                )
            )
            return None
        sm_obj = graph.state_machines.get(sm_id)
        if sm_obj is None:
            errors.append(
                Diagnostic(
                    code="GRAPH-REF",
                    message=(
                        f"Entity '{owner_id}' {field_name} references unknown "
                        f"StateMachine '{sm_id}'"
                    ),
                    location=loc,
                    entity_id=owner_id,
                )
            )
            return None
        if not any(s.name == st_name for s in sm_obj.states):
            errors.append(
                Diagnostic(
                    code="GRAPH-REF",
                    message=(
                        f"Entity '{owner_id}' {field_name} references unknown state "
                        f"'{st_name}' on StateMachine '{sm_id}'"
                    ),
                    location=loc,
                    entity_id=owner_id,
                )
            )
            return None
        return sm_id, st_name

    for sm in graph.sorted_values(graph.state_machines):
        loc = graph.location_of(sm.id)
        check_req_refs(sm.id, sm.req_refs)
        check_variants(sm.variants, sm.id, loc)
        state_names = {s.name for s in sm.states}
        if sm.initial_state not in state_names:
            errors.append(
                Diagnostic(
                    code="GRAPH-REF",
                    message=(
                        f"StateMachine '{sm.id}' initial_state '{sm.initial_state}' "
                        "is not declared in states"
                    ),
                    location=loc,
                    entity_id=sm.id,
                )
            )
        if sm.owner_ref is not None:
            if sm.owner_ref not in graph.components:
                errors.append(
                    Diagnostic(
                        code="GRAPH-REF",
                        message=(
                            f"StateMachine '{sm.id}' owner_ref references unknown "
                            f"component '{sm.owner_ref}'"
                        ),
                        location=loc,
                        entity_id=sm.id,
                    )
                )
            else:
                graph.nx_graph.add_edge(sm.id, sm.owner_ref, kind="OWNED_BY")
        for st in sm.states:
            for cid in st.active_chains:
                if cid not in graph.chains:
                    errors.append(
                        Diagnostic(
                            code="GRAPH-REF",
                            message=(
                                f"StateMachine '{sm.id}' state '{st.name}' active_chains "
                                f"references unknown FunctionalChain '{cid}'"
                            ),
                            location=loc,
                            entity_id=sm.id,
                        )
                    )
                else:
                    graph.nx_graph.add_edge(sm.id, cid, kind="ACTIVATES", state=st.name)
        for tr in sm.transitions:
            check_variants(tr.variants, sm.id, loc)
            if tr.from_state not in state_names:
                errors.append(
                    Diagnostic(
                        code="GRAPH-REF",
                        message=(
                            f"StateMachine '{sm.id}' transition from unknown state "
                            f"'{tr.from_state}'"
                        ),
                        location=loc,
                        entity_id=sm.id,
                    )
                )
            if tr.to_state not in state_names:
                errors.append(
                    Diagnostic(
                        code="GRAPH-REF",
                        message=(
                            f"StateMachine '{sm.id}' transition to unknown state "
                            f"'{tr.to_state}'"
                        ),
                        location=loc,
                        entity_id=sm.id,
                    )
                )
            if (
                tr.trigger is not None
                and tr.trigger not in graph.signals
                and tr.trigger not in graph.services
            ):
                errors.append(
                    Diagnostic(
                        code="GRAPH-REF",
                        message=(
                            f"StateMachine '{sm.id}' transition trigger references unknown "
                            f"interface '{tr.trigger}'"
                        ),
                        location=loc,
                        entity_id=sm.id,
                    )
                )

    for seq in graph.sorted_values(graph.sequences):
        loc = graph.location_of(seq.id)
        check_req_refs(seq.id, seq.req_refs)
        check_variants(seq.variants, seq.id, loc)
        if seq.chain_ref is not None:
            if seq.chain_ref not in graph.chains:
                errors.append(
                    Diagnostic(
                        code="GRAPH-REF",
                        message=(
                            f"Sequence '{seq.id}' chain_ref references unknown "
                            f"FunctionalChain '{seq.chain_ref}'"
                        ),
                        location=loc,
                        entity_id=seq.id,
                    )
                )
            else:
                graph.nx_graph.add_edge(seq.id, seq.chain_ref, kind="DESCRIBES")
        if seq.in_state is not None:
            parsed_in = _check_state_ref(seq.in_state, seq.id, loc, "in_state")
            if parsed_in is not None:
                graph.nx_graph.add_edge(seq.id, parsed_in[0], kind="IN_STATE_MACHINE")
        for msg in seq.messages:
            check_variants(msg.variants, seq.id, loc)
            if msg.interface not in graph.signals and msg.interface not in graph.services:
                errors.append(
                    Diagnostic(
                        code="GRAPH-REF",
                        message=(
                            f"Sequence '{seq.id}' message references unknown interface "
                            f"'{msg.interface}'"
                        ),
                        location=loc,
                        entity_id=seq.id,
                    )
                )
            _check_port_ref(
                msg.from_port,
                seq.id,
                loc,
                graph.components,
                errors,
                expected_interface=msg.interface,
                expected_direction=None if msg.kind == "reply" else "out",
            )
            _check_port_ref(
                msg.to_port,
                seq.id,
                loc,
                graph.components,
                errors,
                expected_interface=msg.interface,
                expected_direction=None if msg.kind == "reply" else "in",
            )

    for tc in graph.sorted_values(graph.timing_constraints):
        loc = graph.location_of(tc.id)
        check_req_refs(tc.id, tc.req_refs)
        check_variants(tc.variants, tc.id, loc)
        if tc.chain_ref is not None:
            if tc.chain_ref not in graph.chains:
                errors.append(
                    Diagnostic(
                        code="GRAPH-REF",
                        message=(
                            f"TimingConstraint '{tc.id}' chain_ref references unknown "
                            f"FunctionalChain '{tc.chain_ref}'"
                        ),
                        location=loc,
                        entity_id=tc.id,
                    )
                )
            else:
                graph.nx_graph.add_edge(tc.id, tc.chain_ref, kind="CONSTRAINS")
        if tc.transition_from is not None and tc.transition_to is not None:
            parsed_from = _check_state_ref(tc.transition_from, tc.id, loc, "transition_from")
            parsed_to = _check_state_ref(tc.transition_to, tc.id, loc, "transition_to")
            if (
                parsed_from is not None
                and parsed_to is not None
                and parsed_from[0] != parsed_to[0]
            ):
                errors.append(
                    Diagnostic(
                        code="GRAPH-REF",
                        message=(
                            f"TimingConstraint '{tc.id}' transition_from ('{parsed_from[0]}') "
                            f"and transition_to ('{parsed_to[0]}') must reference the same "
                            "StateMachine"
                        ),
                        location=loc,
                        entity_id=tc.id,
                    )
                )
            elif parsed_from is not None:
                graph.nx_graph.add_edge(tc.id, parsed_from[0], kind="CONSTRAINS")

    # 8. Validate Harnesses & Wires (under topology/)
    def _validate_wire_endpoint(
        ep: Endpoint, wire_id: str, end_label: str, w_loc: SourceLocation | None
    ) -> None:
        if isinstance(ep, EcuPinEndpoint):
            if ep.ecu_ref not in graph.ecus:
                errors.append(
                    Diagnostic(
                        code="GRAPH-REF",
                        message=(
                            f"Wire '{wire_id}' {end_label} references unknown ECU '{ep.ecu_ref}'"
                        ),
                        location=w_loc,
                        entity_id=wire_id,
                    )
                )
            elif graph.get_pin(ep.ecu_ref, ep.connector_id, ep.pin) is None:
                errors.append(
                    Diagnostic(
                        code="GRAPH-REF",
                        message=(
                            f"Wire '{wire_id}' {end_label} references unknown pin "
                            f"'{ep.ecu_ref}.{ep.connector_id}.{ep.pin}'"
                        ),
                        location=w_loc,
                        entity_id=wire_id,
                    )
                )
        elif isinstance(ep, SpliceEndpoint):
            if ep.splice_ref not in graph.splices:
                errors.append(
                    Diagnostic(
                        code="GRAPH-REF",
                        message=(
                            f"Wire '{wire_id}' {end_label} references unknown splice "
                            f"'{ep.splice_ref}'"
                        ),
                        location=w_loc,
                        entity_id=wire_id,
                    )
                )
        elif isinstance(ep, InlineEndpoint):
            inl = graph.inline_connectors.get(ep.inline_ref)
            if inl is None:
                errors.append(
                    Diagnostic(
                        code="GRAPH-REF",
                        message=(
                            f"Wire '{wire_id}' {end_label} references unknown inline connector "
                            f"'{ep.inline_ref}'"
                        ),
                        location=w_loc,
                        entity_id=wire_id,
                    )
                )
            elif ep.cavity not in inl.cavities:
                errors.append(
                    Diagnostic(
                        code="GRAPH-REF",
                        message=(
                            f"Wire '{wire_id}' {end_label} references unknown cavity "
                            f"'{ep.cavity}' on inline connector '{ep.inline_ref}'"
                        ),
                        location=w_loc,
                        entity_id=wire_id,
                    )
                )
        elif isinstance(ep, FuseEndpoint) and ep.fuse_ref not in graph.fuse_channels:
            errors.append(
                Diagnostic(
                    code="GRAPH-REF",
                    message=(
                        f"Wire '{wire_id}' {end_label} references unknown fuse channel "
                        f"'{ep.fuse_ref}'"
                    ),
                    location=w_loc,
                    entity_id=wire_id,
                )
            )

    for hrn in graph.sorted_values(graph.harnesses):
        h_loc = graph.location_of(hrn.id)
        check_req_refs(hrn.id, hrn.req_refs)
        check_variants(hrn.variants, hrn.id, h_loc)
        for w in hrn.wires:
            w_loc = graph.location_of(w.id) or h_loc
            check_variants(w.variants, w.id, w_loc)
            _validate_wire_endpoint(w.from_end, w.id, "from", w_loc)
            _validate_wire_endpoint(w.to_end, w.id, "to", w_loc)
            for ep in (w.from_end, w.to_end):
                if isinstance(ep, EcuPinEndpoint) and ep.ecu_ref in graph.ecus:
                    graph.nx_graph.add_edge(w.id, ep.ecu_ref, kind="WIRE_CONNECTS")
                elif isinstance(ep, FuseEndpoint) and ep.fuse_ref in graph.fuse_channels:
                    graph.nx_graph.add_edge(w.id, ep.fuse_ref, kind="WIRE_CONNECTS")
                elif isinstance(ep, SpliceEndpoint) and ep.splice_ref in graph.splices:
                    graph.nx_graph.add_edge(w.id, ep.splice_ref, kind="WIRE_CONNECTS")
                elif isinstance(ep, InlineEndpoint) and ep.inline_ref in graph.inline_connectors:
                    graph.nx_graph.add_edge(w.id, ep.inline_ref, kind="WIRE_CONNECTS")
            if w.bus_ref is not None and w.bus_ref not in graph.buses:
                errors.append(
                    Diagnostic(
                        code="GRAPH-REF",
                        message=f"Wire '{w.id}' bus_ref references unknown bus '{w.bus_ref}'",
                        location=w_loc,
                        entity_id=w.id,
                    )
                )
            if w.fuse_ref is not None and w.fuse_ref not in graph.fuse_channels:
                errors.append(
                    Diagnostic(
                        code="GRAPH-REF",
                        message=(
                            f"Wire '{w.id}' fuse_ref references unknown fuse channel "
                            f"'{w.fuse_ref}'"
                        ),
                        location=w_loc,
                        entity_id=w.id,
                    )
                )
            if w.twisted_with is not None and w.twisted_with not in graph.wires:
                errors.append(
                    Diagnostic(
                        code="GRAPH-REF",
                        message=(
                            f"Wire '{w.id}' twisted_with references unknown wire "
                            f"'{w.twisted_with}'"
                        ),
                        location=w_loc,
                        entity_id=w.id,
                    )
                )

    _validate_requirement_hierarchy(graph, errors)
    _validate_variant_inheritance(graph, errors)
    for con in graph.sorted_values(graph.constraints):
        con_loc = graph.location_of(con.id)
        check_variants(con.when, con.id, con_loc)
        if con.target is not None:
            check_variants(con.target, con.id, con_loc)
    _validate_safety_references(graph, errors, project.inactive_ids)
    _validate_schema_1_5_references(
        graph, errors, project.inactive_ids, check_variants, check_req_refs
    )
    _validate_schema_1_6_references(
        graph, errors, project.inactive_ids, check_variants, check_req_refs
    )

    for issue in validate_design(graph):
        if is_native_architecture_schema(graph.config.schema_version) and issue.code.startswith(
            "DESIGN-"
        ):
            graph.design_findings.append(issue)
        else:
            errors.append(issue)
    return graph, errors


def _cycle_from(start: str, parent_of: dict[str, str | None]) -> list[str] | None:
    """Follow parent links from start; return the cycle path if start is on a cycle."""
    path: list[str] = [start]
    seen: set[str] = {start}
    cur = parent_of.get(start)
    while cur is not None and cur in parent_of:
        if cur == start:
            return [*path, cur]
        if cur in seen:
            return None  # start leads into a cycle but is not part of it
        seen.add(cur)
        path.append(cur)
        cur = parent_of.get(cur)
    return None


def _validate_requirement_hierarchy(graph: ArchitectureGraph, errors: list[Diagnostic]) -> None:
    """GRAPH-REQ-CYCLE: reject circular requirement parent_ref chains (ARC01-AC2)."""
    parent_of: dict[str, str | None] = {
        rid: req.parent_ref for rid, req in graph.requirements.items()
    }
    reported: set[frozenset[str]] = set()
    for rid in sorted(parent_of):
        cycle = _cycle_from(rid, parent_of)
        if cycle is None:
            continue
        members = frozenset(cycle)
        if members in reported:
            continue
        reported.add(members)
        errors.append(
            Diagnostic(
                code="GRAPH-REQ-CYCLE",
                message="Circular requirement hierarchy: " + " -> ".join(cycle),
                location=graph.location_of(rid),
                entity_id=rid,
            )
        )
    for rid, parent in sorted(parent_of.items()):
        if parent is not None and parent in graph.requirements:
            graph.nx_graph.add_edge(rid, parent, kind="REFINES_REQ")


def _validate_variant_inheritance(graph: ArchitectureGraph, errors: list[Diagnostic]) -> None:
    """GRAPH-VAR-CYCLE: unknown or circular VehicleVariant.extends parents (ADR 0043)."""
    parent_of: dict[str, str | None] = {vid: v.extends for vid, v in graph.variants.items()}
    for vid, parent in sorted(parent_of.items()):
        if parent is not None and parent not in graph.variants:
            errors.append(
                Diagnostic(
                    code="GRAPH-VAR-CYCLE",
                    message=f"Variant '{vid}' extends unknown variant '{parent}'",
                    location=graph.location_of(vid),
                    entity_id=vid,
                )
            )
    reported: set[frozenset[str]] = set()
    for vid in sorted(parent_of):
        cycle = _cycle_from(vid, parent_of)
        if cycle is None or frozenset(cycle) in reported:
            continue
        reported.add(frozenset(cycle))
        errors.append(
            Diagnostic(
                code="GRAPH-VAR-CYCLE",
                message="Circular variant inheritance: " + " -> ".join(cycle),
                location=graph.location_of(vid),
                entity_id=vid,
            )
        )


def _validate_safety_references(
    graph: ArchitectureGraph,
    errors: list[Diagnostic],
    inactive_ids: frozenset[str] = frozenset(),
) -> None:
    """Resolve typed Schema 1.4 safety references and add traceable graph edges."""

    def ref(owner: str, target: str | None, pool: dict[str, object] | None, edge: str) -> None:
        if target is None or target == "":
            return
        if pool is None and target.startswith("fm:"):
            return  # generated failure-mode IDs are resolved by the safety analysis
        if target in inactive_ids:
            return  # defined in the 150% model but inactive in this variant slice
        exists = target in pool if pool is not None else graph.nx_graph.has_node(target)
        if not exists:
            errors.append(
                Diagnostic(
                    code="GRAPH-REF",
                    message=f"'{owner}' references unknown entity '{target}'",
                    location=graph.location_of(owner),
                    entity_id=owner,
                )
            )
            return
        graph.nx_graph.add_edge(owner, target, kind=edge)

    def refs(
        owner: str, targets: Sequence[str], pool: dict[str, object] | None, edge: str
    ) -> None:
        for target in targets:
            ref(owner, target, pool, edge)

    reqs: dict[str, object] = dict(graph.requirements)
    evid: dict[str, object] = dict(graph.verification_evidences)
    for item in graph.sorted_values(graph.item_definitions):
        refs(item.id, item.boundary_refs, None, "ITEM_BOUNDARY")
        refs(item.id, item.req_refs, reqs, "TRACES_TO_REQ")
    for hz in graph.sorted_values(graph.hazards):
        ref(hz.id, hz.item_ref, dict(graph.item_definitions), "HAZARD_OF_ITEM")
    for he in graph.sorted_values(graph.hazardous_events):
        ref(he.id, he.item_ref, dict(graph.item_definitions), "EVENT_OF_ITEM")
        ref(he.id, he.scenario_ref, dict(graph.operational_scenarios), "EVENT_IN_SCENARIO")
        ref(he.id, he.hazard_ref, dict(graph.hazards), "EVENT_OF_HAZARD")
        ref(he.id, he.source_req_ref, reqs, "MIGRATED_FROM_REQ")
    for sg in graph.sorted_values(graph.safety_goals):
        refs(sg.id, sg.hazardous_event_refs, dict(graph.hazardous_events), "GOAL_FOR_EVENT")
        ref(sg.id, sg.source_req_ref, reqs, "MIGRATED_FROM_REQ")
        refs(sg.id, sg.req_refs, reqs, "TRACES_TO_REQ")
    for fsr in graph.sorted_values(graph.fsrs):
        ref(fsr.id, fsr.safety_goal_ref, dict(graph.safety_goals), "REFINES_GOAL")
        refs(fsr.id, fsr.allocated_refs, None, "ALLOCATED_TO")
        refs(fsr.id, fsr.req_refs, reqs, "TRACES_TO_REQ")
    for tsr in graph.sorted_values(graph.tsrs):
        ref(tsr.id, tsr.fsr_ref, dict(graph.fsrs), "REFINES_FSR")
        refs(tsr.id, tsr.allocated_refs, None, "ALLOCATED_TO")
        refs(tsr.id, tsr.verification_evidence_refs, evid, "VERIFIED_BY")
        refs(tsr.id, tsr.req_refs, reqs, "TRACES_TO_REQ")
    for asg in graph.sorted_values(graph.asil_assignments):
        ref(asg.id, asg.entity_ref, None, "ASSIGNS_ASIL_TO")
        ref(asg.id, asg.decomposition_ref, dict(graph.asil_decompositions), "USES_DECOMPOSITION")
        refs(asg.id, asg.source_refs, None, "ASIL_SOURCE")
    for dec in graph.sorted_values(graph.asil_decompositions):
        ref(dec.id, dec.parent_ref, None, "DECOMPOSES")
        refs(dec.id, dec.element_refs, None, "DECOMPOSED_INTO")
        ref(dec.id, dec.independence_evidence_ref, evid, "VERIFIED_BY")
    for mech in graph.sorted_values(graph.safety_mechanisms):
        refs(mech.id, mech.protected_element_refs, None, "PROTECTS")
        refs(mech.id, mech.evidence_refs, evid, "VERIFIED_BY")
    for grp in graph.sorted_values(graph.common_cause_groups):
        refs(grp.id, grp.member_refs, None, "CCF_MEMBER")
        refs(grp.id, grp.isolation_evidence_refs, evid, "VERIFIED_BY")
    for rev in graph.sorted_values(graph.dfa_reviews):
        ref(rev.id, rev.subject_ref, None, "REVIEWS")
        refs(rev.id, rev.member_refs, None, "CCF_MEMBER")
        refs(rev.id, rev.isolation_evidence_refs, evid, "VERIFIED_BY")
    goals: dict[str, object] = {**graph.safety_goals, **graph.requirements}
    for entry in graph.sorted_values(graph.fmeda_entries):
        ref(entry.id, entry.element_ref, None, "FMEDA_OF")
        ref(entry.id, entry.safety_goal_ref, goals, "FMEDA_FOR_GOAL")
        for mode in entry.failure_modes:
            ref(entry.id, mode.mechanism_ref, dict(graph.safety_mechanisms), "DIAGNOSED_BY")
    for scen in graph.sorted_values(graph.fault_scenarios):
        refs(scen.id, scen.targets, None, "INJECTS_INTO")
        ref(scen.id, scen.safety_goal_ref, goals, "SCENARIO_FOR_GOAL")
    for run in graph.sorted_values(graph.fault_runs):
        ref(run.id, run.scenario_ref, dict(graph.fault_scenarios), "RUN_OF")
        ref(run.id, run.evidence_ref, evid, "VERIFIED_BY")
    for fm_id, rating in sorted(graph.fmea_ratings.items()):
        for action in rating.actions:
            for ev in action.evidence_refs:
                if ev not in graph.verification_evidences:
                    errors.append(
                        Diagnostic(
                            code="GRAPH-REF",
                            message=(
                                f"FMEA action '{action.id}' on '{fm_id}' references unknown "
                                f"evidence '{ev}'"
                            ),
                            location=graph.location_of(fm_id),
                            entity_id=fm_id,
                        )
                    )


def _validate_schema_1_5_references(
    graph: ArchitectureGraph,
    errors: list[Diagnostic],
    inactive_ids: frozenset[str],
    check_variants: object,
    check_req_refs: object,
) -> None:
    """Resolve Schema 1.5 communication, SOA, Ethernet QoS, diagnostic, and security references."""
    assert callable(check_variants)
    assert callable(check_req_refs)

    def ref(owner: str, target: str | None, pool: dict[str, object] | None, edge: str) -> None:
        if target is None or target == "":
            return
        if target in inactive_ids:
            return
        exists = target in pool if pool is not None else graph.nx_graph.has_node(target)
        if not exists:
            errors.append(
                Diagnostic(
                    code="GRAPH-REF",
                    message=f"'{owner}' references unknown entity '{target}'",
                    location=graph.location_of(owner),
                    entity_id=owner,
                )
            )
            return
        graph.nx_graph.add_edge(owner, target, kind=edge)

    def refs(
        owner: str, targets: Sequence[str], pool: dict[str, object] | None, edge: str
    ) -> None:
        for target in targets:
            ref(owner, target, pool, edge)

    ecus: dict[str, object] = dict(graph.ecus)
    buses: dict[str, object] = dict(graph.buses)
    signals: dict[str, object] = dict(graph.signals)
    pdus: dict[str, object] = dict(graph.pdus)
    services: dict[str, object] = dict(graph.services)
    endpoints: dict[str, object] = dict(graph.service_endpoints)
    dids: dict[str, object] = dict(graph.dids)
    dtcs: dict[str, object] = dict(graph.dtcs)
    uds_services: dict[str, object] = dict(graph.diagnostic_services)
    evid: dict[str, object] = dict(graph.verification_evidences)
    zones: dict[str, object] = dict(graph.security_zones)
    boundaries: dict[str, object] = dict(graph.trust_boundaries)
    assets: dict[str, object] = dict(graph.cyber_assets)
    flows: dict[str, object] = dict(graph.security_data_flows)
    threats: dict[str, object] = dict(graph.threat_scenarios)
    controls: dict[str, object] = dict(graph.security_controls)

    # Frame.pdu_refs and NetworkBus.allowed_vlan_routers
    for frm in graph.sorted_values(graph.frames):
        for pdu_ref in frm.pdu_refs:
            ref(frm.id, pdu_ref, pdus, "PACKS_PDU")
            if pdu_ref in graph.pdus:
                for sig_ref in graph.pdus[pdu_ref].signal_refs:
                    bucket = graph.frames_by_signal.setdefault(sig_ref, [])
                    if frm not in bucket:
                        bucket.append(frm)

    for bus in graph.sorted_values(graph.buses):
        refs(bus.id, bus.allowed_vlan_routers, ecus, "ALLOWED_VLAN_ROUTER")

    for pdu in graph.sorted_values(graph.pdus):
        check_variants(pdu.variants, pdu.id, graph.location_of(pdu.id))
        check_req_refs(pdu.id, pdu.req_refs)
        refs(pdu.id, pdu.signal_refs, signals, "PDU_PACKS_SIGNAL")
        ref(pdu.id, pdu.alive_counter_signal_ref, signals, "PDU_ALIVE_COUNTER")

    for nm in graph.sorted_values(graph.nm_clusters):
        check_variants(nm.variants, nm.id, graph.location_of(nm.id))
        check_req_refs(nm.id, nm.req_refs)
        ref(nm.id, nm.bus_ref, buses, "NM_MANAGES_BUS")
        refs(nm.id, nm.sleep_allowed_pdu_refs, pdus, "NM_SLEEP_ALLOWED_PDU")
        refs(nm.id, nm.wake_ecu_refs, ecus, "NM_WAKE_ECU")

    for ep in graph.sorted_values(graph.service_endpoints):
        check_variants(ep.variants, ep.id, graph.location_of(ep.id))
        check_req_refs(ep.id, ep.req_refs)
        ref(ep.id, ep.ecu_ref, ecus, "ENDPOINT_ON_ECU")
        ref(ep.id, ep.bus_ref, buses, "ENDPOINT_ON_BUS")

    for svci in graph.sorted_values(graph.service_instances):
        check_variants(svci.variants, svci.id, graph.location_of(svci.id))
        check_req_refs(svci.id, svci.req_refs)
        ref(svci.id, svci.service_ref, services, "INSTANCE_OF_SERVICE")
        ref(svci.id, svci.provider_ecu_ref, ecus, "PROVIDED_BY_ECU")
        ref(svci.id, svci.provider_endpoint_ref, endpoints, "PROVIDED_AT_ENDPOINT")
        for sub in svci.consumers:
            ref(svci.id, sub.consumer_ecu_ref, ecus, "CONSUMED_BY_ECU")
            ref(svci.id, sub.consumer_endpoint_ref, endpoints, "CONSUMED_AT_ENDPOINT")

    for flow in graph.sorted_values(graph.ethernet_flows):
        check_variants(flow.variants, flow.id, graph.location_of(flow.id))
        check_req_refs(flow.id, flow.req_refs)
        ref(flow.id, flow.source_ecu_ref, ecus, "ETH_FLOW_SOURCE")
        refs(flow.id, flow.dest_ecu_refs, ecus, "ETH_FLOW_DEST")

    for uds in graph.sorted_values(graph.diagnostic_services):
        check_variants(uds.variants, uds.id, graph.location_of(uds.id))
        check_req_refs(uds.id, uds.req_refs)
        refs(uds.id, uds.did_refs, dids, "UDS_ACCESSES_DID")
        refs(uds.id, uds.dtc_refs, dtcs, "UDS_ACCESSES_DTC")

    for dpath in graph.sorted_values(graph.diagnostic_paths):
        check_variants(dpath.variants, dpath.id, graph.location_of(dpath.id))
        check_req_refs(dpath.id, dpath.req_refs)
        ref(dpath.id, dpath.requester_ecu_ref, ecus, "DIAG_REQUESTER")
        ref(dpath.id, dpath.target_ecu_ref, ecus, "DIAG_TARGET")
        refs(dpath.id, dpath.gateway_ecu_refs, ecus, "DIAG_GATEWAY")
        refs(dpath.id, dpath.request_bus_refs, buses, "DIAG_REQUEST_BUS")
        refs(dpath.id, dpath.response_bus_refs, buses, "DIAG_RESPONSE_BUS")
        refs(dpath.id, dpath.service_refs, uds_services, "DIAG_EXPOSES_SERVICE")

    # Security layer (security/, ISO/SAE 21434)
    for zone in graph.sorted_values(graph.security_zones):
        check_variants(zone.variants, zone.id, graph.location_of(zone.id))
        check_req_refs(zone.id, zone.req_refs)
        refs(zone.id, zone.ecu_refs, ecus, "ZONE_CONTAINS_ECU")
        refs(zone.id, zone.bus_refs, buses, "ZONE_CONTAINS_BUS")

    for bnd in graph.sorted_values(graph.trust_boundaries):
        check_variants(bnd.variants, bnd.id, graph.location_of(bnd.id))
        check_req_refs(bnd.id, bnd.req_refs)
        ref(bnd.id, bnd.zone_a_ref, zones, "BOUNDARY_ZONE")
        ref(bnd.id, bnd.zone_b_ref, zones, "BOUNDARY_ZONE")
        refs(bnd.id, bnd.gateway_ecu_refs, ecus, "BOUNDARY_GATEWAY")

    for rule in graph.sorted_values(graph.access_rules):
        check_variants(rule.variants, rule.id, graph.location_of(rule.id))
        check_req_refs(rule.id, rule.req_refs)
        ref(rule.id, rule.source_zone_ref, zones, "RULE_SOURCE_ZONE")
        ref(rule.id, rule.target_zone_ref, zones, "RULE_TARGET_ZONE")
        ref(rule.id, rule.boundary_ref, boundaries, "RULE_ON_BOUNDARY")

    for asset in graph.sorted_values(graph.cyber_assets):
        check_variants(asset.variants, asset.id, graph.location_of(asset.id))
        check_req_refs(asset.id, asset.req_refs)
        refs(asset.id, asset.target_entity_refs, None, "ASSET_TARGETS")

    for dflow in graph.sorted_values(graph.security_data_flows):
        check_variants(dflow.variants, dflow.id, graph.location_of(dflow.id))
        check_req_refs(dflow.id, dflow.req_refs)
        ref(dflow.id, dflow.source_ref, None, "SEC_FLOW_SOURCE")
        ref(dflow.id, dflow.target_ref, None, "SEC_FLOW_TARGET")
        refs(dflow.id, dflow.asset_refs, assets, "SEC_FLOW_CARRIES_ASSET")
        refs(dflow.id, dflow.bus_refs, buses, "SEC_FLOW_ON_BUS")
        refs(dflow.id, dflow.auth_control_refs, controls, "SEC_FLOW_AUTHENTICATED_BY")

    for threat in graph.sorted_values(graph.threat_scenarios):
        check_variants(threat.variants, threat.id, graph.location_of(threat.id))
        check_req_refs(threat.id, threat.req_refs)
        refs(threat.id, threat.asset_refs, assets, "THREAT_TARGETS_ASSET")

    for goal in graph.sorted_values(graph.cybersecurity_goals):
        check_variants(goal.variants, goal.id, graph.location_of(goal.id))
        check_req_refs(goal.id, goal.req_refs)
        refs(goal.id, goal.threat_refs, threats, "CSG_MITIGATES_THREAT")
        refs(goal.id, goal.control_refs, controls, "CSG_IMPLEMENTED_BY")
        refs(goal.id, goal.evidence_refs, evid, "VERIFIED_BY")

    for ctrl in graph.sorted_values(graph.security_controls):
        check_variants(ctrl.variants, ctrl.id, graph.location_of(ctrl.id))
        check_req_refs(ctrl.id, ctrl.req_refs)
        refs(ctrl.id, ctrl.protected_refs, None, "CONTROL_PROTECTS")
        refs(ctrl.id, ctrl.evidence_refs, evid, "VERIFIED_BY")

    for idps in graph.sorted_values(graph.idps_pipelines):
        check_variants(idps.variants, idps.id, graph.location_of(idps.id))
        check_req_refs(idps.id, idps.req_refs)
        refs(idps.id, idps.sensor_ecu_refs, ecus, "IDPS_SENSOR")
        ref(idps.id, idps.correlator_ecu_ref, ecus, "IDPS_CORRELATOR")
        ref(idps.id, idps.upload_ecu_ref, ecus, "IDPS_UPLOAD")
        refs(idps.id, idps.event_flow_refs, flows, "IDPS_EVENT_FLOW")
        refs(idps.id, idps.upload_flow_refs, flows, "IDPS_UPLOAD_FLOW")
        refs(idps.id, idps.asset_refs, assets, "IDPS_MONITORS_ASSET")


def _validate_schema_1_6_references(
    graph: ArchitectureGraph,
    errors: list[Diagnostic],
    inactive_ids: frozenset[str],
    check_variants: object,
    check_req_refs: object,
) -> None:
    """Resolve Schema 1.6 ReqIF external links, BOM catalog refs, and OTA campaign refs."""
    assert callable(check_variants)
    assert callable(check_req_refs)

    def ref(owner: str, target: str | None, pool: dict[str, object] | None, edge: str) -> None:
        if target is None or target == "":
            return
        if target in inactive_ids:
            return
        exists = target in pool if pool is not None else graph.nx_graph.has_node(target)
        if not exists:
            errors.append(
                Diagnostic(
                    code="GRAPH-REF",
                    message=f"'{owner}' references unknown entity '{target}'",
                    location=graph.location_of(owner),
                    entity_id=owner,
                )
            )
            return
        graph.nx_graph.add_edge(owner, target, kind=edge)

    def refs(
        owner: str, targets: Sequence[str], pool: dict[str, object] | None, edge: str
    ) -> None:
        for target in targets:
            ref(owner, target, pool, edge)

    reqs: dict[str, object] = dict(graph.requirements)
    ecus: dict[str, object] = dict(graph.ecus)
    bom_items: dict[str, object] = dict(graph.bom_catalog)
    sms: dict[str, object] = dict(graph.state_machines)
    seqs: dict[str, object] = dict(graph.sequences)
    dpaths: dict[str, object] = dict(graph.diagnostic_paths)
    controls: dict[str, object] = dict(graph.security_controls)
    evid: dict[str, object] = dict(graph.verification_evidences)

    for req in graph.sorted_values(graph.requirements):
        for ext_link in req.external_relations:
            ref(req.id, ext_link.target_req_ref, reqs, "EXTERNAL_REQ_RELATION")

    for bom in graph.sorted_values(graph.bom_catalog):
        check_variants(bom.variants, bom.id, graph.location_of(bom.id))
        check_req_refs(bom.id, bom.req_refs)

    for ecu in graph.sorted_values(graph.ecus):
        refs(ecu.id, ecu.bom_refs, bom_items, "USES_BOM_ITEM")
    for bus in graph.sorted_values(graph.buses):
        refs(bus.id, bus.bom_refs, bom_items, "USES_BOM_ITEM")
    for link in graph.sorted_values(graph.ethernet_links):
        refs(link.id, link.bom_refs, bom_items, "USES_BOM_ITEM")
    for pdom in graph.sorted_values(graph.power_domains):
        refs(pdom.id, pdom.bom_refs, bom_items, "USES_BOM_ITEM")

    for ota in graph.sorted_values(graph.ota_campaigns):
        check_variants(ota.variants, ota.id, graph.location_of(ota.id))
        check_req_refs(ota.id, ota.req_refs)
        ref(ota.id, ota.master_ecu_ref, ecus, "OTA_MASTER")
        ref(ota.id, ota.downloader_ecu_ref, ecus, "OTA_DOWNLOADER")
        ref(ota.id, ota.state_machine_ref, sms, "OTA_STATE_MACHINE")
        ref(ota.id, ota.sequence_ref, seqs, "OTA_SEQUENCE")
        refs(ota.id, ota.diagnostic_interlock_path_refs, dpaths, "OTA_DIAG_INTERLOCK")
        for pkg in ota.packages:
            ref(ota.id, pkg.target_ecu_ref, ecus, "OTA_TARGET_ECU")
            refs(ota.id, pkg.depends_on_ecu_refs, ecus, "OTA_PACKAGE_DEP")
            ref(ota.id, pkg.signature_control_ref, controls, "OTA_SIGNATURE_CONTROL")
        for cond in ota.transition_conditions:
            refs(ota.id, cond.evidence_refs, evid, "VERIFIED_BY")
