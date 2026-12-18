"""Multi-variant consistency analysis: constraints, inheritance and trim checks (ADR 0043).

This module is the single implementation of:

- resolved feature values with provenance markers (``default`` / ``explicit`` /
  ``inherited`` / ``overridden``) along ``VehicleVariant.extends`` chains,
- declarative ``FeatureConstraint`` evaluation per concrete variant,
- slice ("trim") consistency checks that find entities which are active in a variant by
  their own ``variants`` spec but lose a dependency trimmed by the same variant (the
  variant slicer would otherwise drop or prune them silently),
- variant comparison, batch validation summaries, release records and the read-only
  payload shared by Studio and the Web Explorer.

It has no dependency on the DRC engine at import time; ``arction.drc.variants`` turns the
results into ``DRC-VAR-001`` findings.
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal

from pydantic import BaseModel

from arction.core.loader import LAYER_SPECS, LoadedProject
from arction.core.variant_expr import (
    BinOpExpr,
    CompareExpr,
    ExprNode,
    IdentExpr,
    InExpr,
    NotExpr,
    VariantExprError,
    evaluate_variant_spec,
    parse_variant_expr,
    resolve_feature_values,
    resolve_inherited_variant,
    validate_variant_spec,
)
from arction.schema.architecture_resources import IOAllocation
from arction.schema.common import SourceLocation, VariantSpec, parse_port_ref
from arction.schema.deployment import CommunicationBinding, SignalRouting, SoftwareAllocation
from arction.schema.functional import Function, FunctionalChain, LogicalComponent
from arction.schema.interfaces import Frame, ServiceInterface, Signal
from arction.schema.topology import ECU, NetworkBus
from arction.schema.variants import FeatureConstraint, FeatureFlag, VehicleVariant

if TYPE_CHECKING:
    from arction.core.graph import ArchitectureGraph

FeatureValue = bool | str
FeatureSource = Literal["default", "explicit", "inherited", "overridden"]
ConstraintStatus = Literal["satisfied", "violated", "not_applicable", "invalid"]
TrimCategory = Literal[
    "orphaned_receiver",
    "dangling_deployment",
    "broken_interface",
    "broken_chain",
    "unimplemented_function",
]
VariantStatus = Literal["passed", "warning", "error", "blocked"]

PAYLOAD_SCHEMA = "arction.variants/1"
MAX_KEY_FINDINGS = 10

_STATUS_RANK: dict[str, int] = {"passed": 0, "warning": 1, "error": 2, "blocked": 3}

# Collections compared between variant slices, keyed by their YAML collection name.
_EXCLUDED_COMPARE_KEYS = frozenset({"features", "variants", "constraints", "fmea_ratings"})
COMPARE_KINDS: tuple[str, ...] = tuple(
    sorted(
        key
        for spec in LAYER_SPECS
        for key in spec.allowed_keys
        if key not in _EXCLUDED_COMPARE_KEYS
    )
)
DEPLOYMENT_KINDS: tuple[str, ...] = (
    "communication_bindings",
    "io_allocations",
    "signal_routings",
    "software_allocations",
)


# ---------------------------------------------------------------------------
# Data structures
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class ResolvedFeature:
    """Effective value of one feature for one variant, with its provenance."""

    feature: str
    value: FeatureValue
    source: FeatureSource
    origin: str | None = None  # variant that supplied an inherited value
    inherited_value: FeatureValue | None = None  # value replaced by an override

    def as_record(self) -> dict[str, Any]:
        rec: dict[str, Any] = {"id": self.feature, "value": self.value, "source": self.source}
        if self.origin is not None:
            rec["from"] = self.origin
        if self.inherited_value is not None:
            rec["inherited_value"] = self.inherited_value
        return rec


@dataclass(frozen=True)
class ConstraintResult:
    """Outcome of one FeatureConstraint for one concrete variant."""

    constraint_id: str
    variant: str
    kind: str
    status: ConstraintStatus
    reason: str
    values: tuple[tuple[str, FeatureValue], ...] = ()
    message: str = ""

    @property
    def violated(self) -> bool:
        return self.status in {"violated", "invalid"}

    def values_text(self) -> str:
        return ", ".join(f"{k}={_fmt_value(v)}" for k, v in self.values)

    def as_record(self) -> dict[str, Any]:
        return {
            "constraint": self.constraint_id,
            "variant": self.variant,
            "kind": self.kind,
            "status": self.status,
            "reason": self.reason,
            "values": {k: v for k, v in self.values},
            "message": self.message,
        }


@dataclass(frozen=True)
class TrimIssue:
    """An entity active in a variant whose dependency is trimmed by the same variant."""

    variant: str
    category: TrimCategory
    entity_id: str
    kind: str
    message: str
    missing: tuple[str, ...] = ()
    severity: Literal["ERROR", "WARNING"] = "ERROR"
    field: str | None = None
    location: SourceLocation | None = None

    def as_record(self) -> dict[str, Any]:
        rec: dict[str, Any] = {
            "variant": self.variant,
            "category": self.category,
            "id": self.entity_id,
            "kind": self.kind,
            "severity": self.severity,
            "message": self.message,
            "missing": list(self.missing),
        }
        if self.field:
            rec["field"] = self.field
        if self.location is not None:
            rec["file"] = self.location.file
            rec["line"] = self.location.line
        return rec


@dataclass
class VariantModel:
    """Entity view of a 150% model shared by LoadedProject and ArchitectureGraph inputs."""

    features: dict[str, FeatureFlag]
    variants: dict[str, VehicleVariant]
    constraints: dict[str, FeatureConstraint]
    signals: list[Signal] = field(default_factory=list)
    services: list[ServiceInterface] = field(default_factory=list)
    components: list[LogicalComponent] = field(default_factory=list)
    functions: list[Function] = field(default_factory=list)
    chains: list[FunctionalChain] = field(default_factory=list)
    frames: list[Frame] = field(default_factory=list)
    ecus: list[ECU] = field(default_factory=list)
    buses: list[NetworkBus] = field(default_factory=list)
    allocations: list[SoftwareAllocation] = field(default_factory=list)
    bindings: list[CommunicationBinding] = field(default_factory=list)
    routings: list[SignalRouting] = field(default_factory=list)
    io_allocations: list[IOAllocation] = field(default_factory=list)
    locations: Mapping[str, SourceLocation] = field(default_factory=dict)

    @classmethod
    def from_project(cls, project: LoadedProject) -> VariantModel:
        return cls(
            features={f.id: f for f in project.features},
            variants={v.id: v for v in project.variants},
            constraints={c.id: c for c in project.constraints},
            signals=list(project.signals),
            services=list(project.services),
            components=list(project.logical_components),
            functions=list(project.functions),
            chains=list(project.functional_chains),
            frames=list(project.frames),
            ecus=list(project.ecus),
            buses=list(project.networks),
            allocations=list(project.software_allocations),
            bindings=list(project.communication_bindings),
            routings=list(project.signal_routings),
            io_allocations=list(project.io_allocations),
            locations=project.locations,
        )

    @classmethod
    def from_graph(cls, graph: ArchitectureGraph) -> VariantModel:
        """Model of the unsliced source when available, else of the graph itself."""
        source = graph.variant_source
        if source is not None:
            return cls.from_project(source)
        sv = graph.sorted_values
        return cls(
            features=dict(graph.features),
            variants=dict(graph.variants),
            constraints=dict(graph.constraints),
            signals=sv(graph.signals),
            services=sv(graph.services),
            components=sv(graph.components),
            functions=sv(graph.functions),
            chains=sv(graph.chains),
            frames=sv(graph.frames),
            ecus=sv(graph.ecus),
            buses=sv(graph.buses),
            allocations=sv(graph.allocations),
            bindings=sv(graph.comm_bindings),
            routings=sv(graph.routings),
            io_allocations=sv(graph.io_allocations),
            locations=graph.locations,
        )


# ---------------------------------------------------------------------------
# Inheritance and resolved features
# ---------------------------------------------------------------------------


def _fmt_value(value: FeatureValue) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    return repr(value)


def variant_lineage(variant_id: str, variants: Mapping[str, VehicleVariant]) -> list[str]:
    """Return ``[variant, parent, grandparent, ...]``; stops at unknown or circular parents."""
    lineage = [variant_id]
    seen = {variant_id}
    cur = variants[variant_id].extends if variant_id in variants else None
    while cur is not None and cur in variants and cur not in seen:
        lineage.append(cur)
        seen.add(cur)
        cur = variants[cur].extends
    return lineage


def inheritance_problem(variant_id: str, variants: Mapping[str, VehicleVariant]) -> str | None:
    """Describe an unknown or circular ``extends`` chain, or return None when it resolves."""
    seen = [variant_id]
    cur = variants[variant_id].extends
    while cur is not None:
        if cur not in variants:
            return f"Variant '{seen[-1]}' extends unknown variant '{cur}'."
        if cur in seen:
            cycle = " -> ".join([*seen[seen.index(cur) :], cur])
            return f"Variant inheritance cycle: {cycle}."
        seen.append(cur)
        cur = variants[cur].extends
    return None


def resolve_variant_features(
    variant_id: str,
    variants: Mapping[str, VehicleVariant],
    features: Mapping[str, FeatureFlag],
) -> list[ResolvedFeature]:
    """Resolved feature values of a variant with inherited/overridden markers (sorted)."""
    lineage = variant_lineage(variant_id, variants)
    own = variants[variant_id]
    out: list[ResolvedFeature] = []
    keys = sorted(set(features) | {k for vid in lineage for k in variants[vid].features})
    for fid in keys:
        inherited: tuple[FeatureValue, str] | None = None
        for ancestor in lineage[1:]:
            if fid in variants[ancestor].features:
                inherited = (variants[ancestor].features[fid], ancestor)
                break
        flag = features.get(fid)
        if fid in own.features:
            value = own.features[fid]
            if own.extends is None:
                out.append(ResolvedFeature(fid, value, "explicit"))
            else:
                base = inherited[0] if inherited else (flag.default if flag else None)
                out.append(ResolvedFeature(fid, value, "overridden", inherited_value=base))
        elif inherited is not None:
            out.append(ResolvedFeature(fid, inherited[0], "inherited", origin=inherited[1]))
        elif flag is not None:
            out.append(ResolvedFeature(fid, flag.default, "default"))
    return out


def inheritance_tree(variants: Mapping[str, VehicleVariant]) -> dict[str, Any]:
    """Return ``{"roots": [...nested nodes], "unresolved": [ids in cycles/unknown parents]}``."""
    children: dict[str, list[str]] = {}
    roots: list[str] = []
    for vid in sorted(variants):
        parent = variants[vid].extends
        if parent is None:
            roots.append(vid)
        elif inheritance_problem(vid, variants) is None:
            children.setdefault(parent, []).append(vid)

    reached: set[str] = set()

    def node(vid: str, depth: int) -> dict[str, Any]:
        reached.add(vid)
        v = variants[vid]
        return {
            "id": vid,
            "name": v.name,
            "extends": v.extends,
            "depth": depth,
            "children": [node(c, depth + 1) for c in children.get(vid, [])],
        }

    tree = [node(r, 0) for r in roots]
    return {"roots": tree, "unresolved": sorted(set(variants) - reached)}


# ---------------------------------------------------------------------------
# Constraint evaluation
# ---------------------------------------------------------------------------


def _ast_identifiers(node: ExprNode, out: set[str]) -> None:
    if isinstance(node, IdentExpr):
        out.add(node.name)
    elif isinstance(node, NotExpr):
        _ast_identifiers(node.operand, out)
    elif isinstance(node, (BinOpExpr, CompareExpr)):
        _ast_identifiers(node.left, out)
        _ast_identifiers(node.right, out)
    elif isinstance(node, InExpr):
        out.add(node.target.name)


def spec_features(spec: VariantSpec | None, features: Mapping[str, FeatureFlag]) -> list[str]:
    """Feature identifiers referenced by a VariantSpec (sorted; invalid specs yield [])."""
    if spec is None:
        return []
    names: set[str] = set()
    if isinstance(spec, list):
        names.update(spec)
    else:
        try:
            _ast_identifiers(parse_variant_expr(spec), names)
        except VariantExprError:
            return []
    return sorted(n for n in names if n in features)


def _spec_text(spec: VariantSpec | None) -> str:
    if spec is None:
        return ""
    if isinstance(spec, list):
        return "[" + ", ".join(spec) + "]"
    return spec


def validate_constraint(
    constraint: FeatureConstraint,
    features: Mapping[str, FeatureFlag],
    variants: Mapping[str, VehicleVariant],
) -> list[str]:
    """Static validation of a constraint's expressions (unknown features, syntax, types)."""
    errors = [
        f"when: {msg}"
        for msg in validate_variant_spec(constraint.when, dict(features), dict(variants))
    ]
    errors.extend(
        f"target: {msg}"
        for msg in validate_variant_spec(constraint.target, dict(features), dict(variants))
    )
    return errors


def evaluate_constraint(
    constraint: FeatureConstraint,
    variant_id: str,
    variants: Mapping[str, VehicleVariant],
    features: Mapping[str, FeatureFlag],
) -> ConstraintResult:
    """Evaluate one constraint on the inheritance-resolved feature values of a variant."""
    resolved = resolve_inherited_variant(variant_id, dict(variants))
    env = resolve_feature_values(resolved, dict(features))
    # Condition features first, then target features (stable, readable order).
    referenced = list(
        dict.fromkeys(
            [
                *spec_features(constraint.when, features),
                *spec_features(constraint.target, features),
            ]
        )
    )
    values = tuple((fid, env[fid]) for fid in referenced if fid in env)
    head = f"Variant '{variant_id}' violates {constraint.id} ({constraint.kind})"
    static_errors = validate_constraint(constraint, features, variants)
    if static_errors:
        return ConstraintResult(
            constraint.id,
            variant_id,
            constraint.kind,
            "invalid",
            constraint.reason,
            values,
            f"Constraint {constraint.id} cannot be evaluated: {'; '.join(static_errors)}",
        )
    flags = dict(features)
    when = evaluate_variant_spec(constraint.when, resolved, flags, env=env)
    target = (
        evaluate_variant_spec(constraint.target, resolved, flags, env=env)
        if constraint.target is not None
        else False
    )
    when_txt, target_txt = _spec_text(constraint.when), _spec_text(constraint.target)
    status: ConstraintStatus
    rule = ""
    if constraint.kind in {"requires", "implies"}:
        status = "not_applicable" if not when else ("satisfied" if target else "violated")
        rule = f"when `{when_txt}` holds, `{target_txt}` must hold"
    elif constraint.kind == "excludes":
        status = "not_applicable" if not when else ("violated" if target else "satisfied")
        rule = f"`{when_txt}` and `{target_txt}` must not hold together"
    else:
        status = "satisfied" if when else "violated"
        rule = f"`{when_txt}` must hold"
    message = ""
    if status == "violated":
        vals = ", ".join(f"{k}={_fmt_value(v)}" for k, v in values) or "no feature values"
        message = f"{head}: {rule}; values {vals}. Reason: {constraint.reason}"
    return ConstraintResult(
        constraint.id, variant_id, constraint.kind, status, constraint.reason, values, message
    )


def evaluate_constraints(
    constraints: Mapping[str, FeatureConstraint],
    variants: Mapping[str, VehicleVariant],
    features: Mapping[str, FeatureFlag],
    variant_ids: Iterable[str] | None = None,
) -> list[ConstraintResult]:
    """Evaluate every constraint for the requested (default: all) variants, sorted."""
    targets = sorted(variant_ids) if variant_ids is not None else sorted(variants)
    return [
        evaluate_constraint(constraints[cid], vid, variants, features)
        for vid in targets
        if vid in variants
        for cid in sorted(constraints)
    ]


# ---------------------------------------------------------------------------
# Trim (slice) consistency
# ---------------------------------------------------------------------------


def trim_consistency(model: VariantModel, variant_id: str) -> list[TrimIssue]:
    """Find entities active in ``variant_id`` that depend on something it trims.

    Entities inactive by their own ``variants`` spec are trimmed intentionally and never
    reported. References to IDs absent from the 150% model are GRAPH-REF errors, not
    trim issues, and are ignored here.
    """
    if variant_id not in model.variants:
        return []
    resolved = resolve_inherited_variant(variant_id, model.variants)
    flags = model.features
    env = resolve_feature_values(resolved, flags)

    def act(spec: VariantSpec | None) -> bool:
        try:
            return evaluate_variant_spec(spec, resolved, flags, env=env)
        except VariantExprError:
            return True  # invalid specs are reported by graph validation

    def loc(entity_id: str) -> SourceLocation | None:
        return model.locations.get(entity_id)

    issues: list[TrimIssue] = []

    def add(
        category: TrimCategory,
        entity_id: str,
        kind: str,
        message: str,
        missing: Iterable[str],
        *,
        severity: Literal["ERROR", "WARNING"] = "ERROR",
        field_name: str | None = None,
    ) -> None:
        issues.append(
            TrimIssue(
                variant_id,
                category,
                entity_id,
                kind,
                message,
                tuple(sorted(set(missing))),
                severity,
                field_name,
                loc(entity_id),
            )
        )

    all_signals = {s.id for s in model.signals}
    all_ifaces = all_signals | {s.id for s in model.services}
    active_ifaces = {s.id for s in model.signals if act(s.variants)} | {
        s.id for s in model.services if act(s.variants)
    }
    all_comps = {c.id for c in model.components}
    active_comps = {c.id for c in model.components if act(c.variants)}
    all_ecus = {e.id for e in model.ecus}
    active_ecus = {e.id for e in model.ecus if act(e.variants)}
    all_frames = {f.id for f in model.frames}
    active_frames = {f.id for f in model.frames if act(f.variants)}
    all_buses = {b.id for b in model.buses}
    active_buses = {b.id for b in model.buses if act(b.variants)}

    def trimmed(ref: str | None, universe: set[str], active: set[str]) -> bool:
        return ref is not None and ref in universe and ref not in active

    producers_full: dict[str, set[str]] = {}
    producers_active: dict[str, set[str]] = {}
    for comp in model.components:
        for port in comp.outputs:
            producers_full.setdefault(port.interface_ref, set()).add(comp.id)
            if comp.id in active_comps and act(port.variants):
                producers_active.setdefault(port.interface_ref, set()).add(comp.id)

    io_full: dict[str, list[IOAllocation]] = {}
    for io in model.io_allocations:
        io_full.setdefault(io.port_ref, []).append(io)

    # 1. Orphaned receivers: active input ports whose source disappears in this variant.
    for comp in model.components:
        if comp.id not in active_comps:
            continue
        for port in comp.inputs:
            if not act(port.variants):
                continue
            ref = f"{comp.id}.in.{port.name}"
            iface = port.interface_ref
            if trimmed(iface, all_ifaces, active_ifaces):
                add(
                    "orphaned_receiver",
                    comp.id,
                    "logical_components",
                    f"Receiver port '{ref}' is active in variant '{variant_id}' but its "
                    f"interface '{iface}' is trimmed; tag the port or component with the same "
                    "variant condition.",
                    [iface],
                    field_name="inputs",
                )
                continue
            if port.hardware_io is not None:
                hw_allocs = io_full.get(ref, [])
                if hw_allocs and not any(
                    act(io.variants) and not trimmed(io.ecu_ref, all_ecus, active_ecus)
                    for io in hw_allocs
                ):
                    lost = [io.id for io in hw_allocs]
                    add(
                        "orphaned_receiver",
                        comp.id,
                        "logical_components",
                        f"Hardware input '{ref}' is active in variant '{variant_id}' but its "
                        f"I/O allocation ({', '.join(sorted(lost))}) is trimmed, leaving the "
                        "receiver without a source.",
                        lost,
                        field_name="inputs",
                    )
                continue
            if iface not in all_signals:
                continue
            full = producers_full.get(iface, set())
            if full and not producers_active.get(iface):
                add(
                    "orphaned_receiver",
                    comp.id,
                    "logical_components",
                    f"Receiver port '{ref}' consumes '{iface}' but every producer "
                    f"({', '.join(sorted(full))}) is trimmed in variant '{variant_id}'.",
                    full,
                    field_name="inputs",
                )

    # 2. Dangling deployments.
    for alloc in model.allocations:
        if not act(alloc.variants):
            continue
        missing = [
            ref
            for ref, universe, active in (
                (alloc.component_ref, all_comps, active_comps),
                (alloc.ecu_ref, all_ecus, active_ecus),
            )
            if trimmed(ref, universe, active)
        ]
        if missing:
            add(
                "dangling_deployment",
                alloc.id,
                "software_allocations",
                f"Software allocation '{alloc.id}' is active in variant '{variant_id}' but "
                f"references trimmed {', '.join(missing)}.",
                missing,
            )
    for io in model.io_allocations:
        if not act(io.variants):
            continue
        try:
            comp_id = parse_port_ref(io.port_ref)[0]
        except ValueError:
            continue
        missing = [
            ref
            for ref, universe, active in (
                (comp_id, all_comps, active_comps),
                (io.ecu_ref, all_ecus, active_ecus),
            )
            if trimmed(ref, universe, active)
        ]
        if missing:
            add(
                "dangling_deployment",
                io.id,
                "io_allocations",
                f"I/O allocation '{io.id}' is active in variant '{variant_id}' but references "
                f"trimmed {', '.join(missing)}.",
                missing,
            )
    for bind in model.bindings:
        if not act(bind.variants):
            continue
        if bind.frame_binding is not None:
            fb = bind.frame_binding
            missing = [
                ref
                for ref, universe, active in (
                    (fb.frame_ref, all_frames, active_frames),
                    (fb.bus_ref, all_buses, active_buses),
                    (fb.tx_ecu_ref, all_ecus, active_ecus),
                )
                if trimmed(ref, universe, active)
            ]
            receivers = list(fb.rx_ecu_refs)
            remaining = [r for r in receivers if not trimmed(r, all_ecus, active_ecus)]
            peer_kind, peers_field = "receiver", "rx_ecu_refs"
        elif bind.service_binding is not None:
            sb = bind.service_binding
            missing = [
                ref
                for ref, universe, active in (
                    (sb.service_ref, all_ifaces, active_ifaces),
                    (sb.bus_ref, all_buses, active_buses),
                    (sb.provider_ecu_ref, all_ecus, active_ecus),
                )
                if trimmed(ref, universe, active)
            ]
            receivers = list(sb.consumer_ecu_refs)
            remaining = [r for r in receivers if not trimmed(r, all_ecus, active_ecus)]
            peer_kind, peers_field = "consumer", "consumer_ecu_refs"
        else:
            continue
        if missing:
            add(
                "dangling_deployment",
                bind.id,
                "communication_bindings",
                f"Communication binding '{bind.id}' is active in variant '{variant_id}' but "
                f"references trimmed {', '.join(missing)}.",
                missing,
            )
        elif receivers and not remaining:
            add(
                "broken_interface",
                bind.id,
                "communication_bindings",
                f"Communication binding '{bind.id}' keeps transmitting in variant "
                f"'{variant_id}' but every {peer_kind} ({', '.join(receivers)}) is trimmed.",
                receivers,
                field_name=peers_field,
            )
    for routing in model.routings:
        if not act(routing.variants):
            continue
        missing = [
            ref
            for ref, universe, active in (
                (routing.gateway_ecu_ref, all_ecus, active_ecus),
                (routing.source_bus_ref, all_buses, active_buses),
                (routing.target_bus_ref, all_buses, active_buses),
                (routing.frame_ref, all_frames, active_frames),
                (routing.target_frame_ref, all_frames, active_frames),
                (routing.signal_ref, all_signals, active_ifaces),
            )
            if ref is not None and trimmed(ref, universe, active)
        ]
        if missing:
            add(
                "dangling_deployment",
                routing.id,
                "signal_routings",
                f"Signal routing '{routing.id}' is active in variant '{variant_id}' but "
                f"references trimmed {', '.join(missing)}.",
                missing,
            )

    # 3. Broken interfaces: active frame mappings of trimmed signals.
    for frame in model.frames:
        if frame.id not in active_frames:
            continue
        lost = [
            m.signal_ref
            for m in frame.signals
            if act(m.variants) and trimmed(m.signal_ref, all_signals, active_ifaces)
        ]
        if lost:
            add(
                "broken_interface",
                frame.id,
                "frames",
                f"Frame '{frame.id}' is active in variant '{variant_id}' but maps trimmed "
                f"signal(s) {', '.join(sorted(lost))}; tag the mapping or the frame.",
                lost,
                field_name="signals",
            )

    # 4. Broken functional chains.
    for chain in model.chains:
        if not act(chain.variants):
            continue
        active_steps = [s for s in chain.steps if act(s.variants)]
        broken: list[str] = []
        for step in active_steps:
            refs = [step.interface]
            try:
                refs.extend(
                    (parse_port_ref(step.from_port)[0], parse_port_ref(step.to_port)[0])
                )
            except ValueError:
                continue
            broken.extend(
                r
                for r in refs
                if trimmed(r, all_ifaces, active_ifaces) or trimmed(r, all_comps, active_comps)
            )
        if broken:
            gone = sum(
                1
                for step in active_steps
                if trimmed(step.interface, all_ifaces, active_ifaces)
                or any(
                    trimmed(parse_port_ref(p)[0], all_comps, active_comps)
                    for p in (step.from_port, step.to_port)
                )
            )
            tail = (
                "the chain disappears from this variant"
                if gone == len(active_steps)
                else f"{gone} of {len(active_steps)} step(s) are dropped"
            )
            add(
                "broken_chain",
                chain.id,
                "functional_chains",
                f"Functional chain '{chain.id}' is active in variant '{variant_id}' but "
                f"depends on trimmed {', '.join(sorted(set(broken)))}; {tail}.",
                broken,
                field_name="steps",
            )

    # 5. Functions whose every implementation is trimmed.
    for fn in model.functions:
        if not act(fn.variants) or not fn.component_refs:
            continue
        known = [c for c in fn.component_refs if c in all_comps]
        if known and all(c not in active_comps for c in known):
            add(
                "unimplemented_function",
                fn.id,
                "functions",
                f"Function '{fn.id}' is active in variant '{variant_id}' but every "
                f"implementing component ({', '.join(known)}) is trimmed.",
                known,
                severity="WARNING",
                field_name="component_refs",
            )

    return sorted(issues, key=lambda i: (i.category, i.entity_id, i.message))


# ---------------------------------------------------------------------------
# Batch validation summaries
# ---------------------------------------------------------------------------


@dataclass
class VariantIssues:
    """Diagnostics collected for one variant slice (DRC + graph), or why it is blocked."""

    issues: list[dict[str, Any]] = field(default_factory=list)
    blocked: str | None = None


def _feature_record(flag: FeatureFlag) -> dict[str, Any]:
    rec: dict[str, Any] = {"id": flag.id, "type": flag.type, "default": flag.default}
    if flag.values is not None:
        rec["values"] = list(flag.values)
    if flag.description:
        rec["description"] = flag.description
    return rec


def _constraint_record(c: FeatureConstraint) -> dict[str, Any]:
    rec: dict[str, Any] = {"id": c.id, "kind": c.kind, "when": c.when, "reason": c.reason}
    if c.target is not None:
        rec["target"] = c.target
    return rec


def _status_of(errors: int, warnings: int) -> VariantStatus:
    return "error" if errors else ("warning" if warnings else "passed")


def worst_status(statuses: Iterable[str]) -> str:
    return max(statuses, key=lambda s: _STATUS_RANK.get(s, 0), default="passed")


def summarize_variants(
    model: VariantModel,
    per_variant: Mapping[str, VariantIssues],
    *,
    global_issues: Sequence[Mapping[str, Any]] = (),
) -> dict[str, Any]:
    """Build the ``variants.validateAll`` / ``arction variants validate-all`` payload."""
    results = evaluate_constraints(model.constraints, model.variants, model.features)
    by_variant: dict[str, list[ConstraintResult]] = {}
    for res in results:
        by_variant.setdefault(res.variant, []).append(res)
    entries: list[dict[str, Any]] = []
    for vid in sorted(model.variants):
        variant = model.variants[vid]
        collected = per_variant.get(vid, VariantIssues(blocked="Variant was not validated."))
        issues = sorted(
            (dict(i) for i in collected.issues),
            key=lambda i: (
                0 if i.get("severity") == "ERROR" else 1 if i.get("severity") == "WARNING" else 2,
                str(i.get("code", "")),
                str(i.get("id") or ""),
                str(i.get("message", "")),
            ),
        )
        errors = sum(1 for i in issues if i.get("severity") == "ERROR")
        warnings = sum(1 for i in issues if i.get("severity") == "WARNING")
        status: VariantStatus = (
            "blocked" if collected.blocked is not None else _status_of(errors, warnings)
        )
        v_results = by_variant.get(vid, [])
        problem = inheritance_problem(vid, model.variants)
        entry: dict[str, Any] = {
            "id": vid,
            "name": variant.name,
            "extends": variant.extends,
            "lineage": variant_lineage(vid, model.variants),
            "features": [
                f.as_record() for f in resolve_variant_features(vid, model.variants, model.features)
            ],
            "constraints": [r.as_record() for r in v_results],
            "constraint_violations": sum(1 for r in v_results if r.violated),
            "trim_issues": [t.as_record() for t in trim_consistency(model, vid)],
            "errors": errors,
            "warnings": warnings,
            "status": status,
            "key_findings": [
                {
                    k: i[k]
                    for k in ("code", "severity", "message", "id", "file", "line", "field")
                    if i.get(k) not in (None, "")
                }
                for i in issues
                if i.get("severity") in {"ERROR", "WARNING"}
            ][:MAX_KEY_FINDINGS],
        }
        if collected.blocked is not None:
            entry["blocked"] = collected.blocked
        if problem is not None:
            entry["inheritance_error"] = problem
        entries.append(entry)
    global_errors = [dict(i) for i in global_issues if i.get("severity") == "ERROR"]
    overall = worst_status(
        [e["status"] for e in entries] + (["blocked"] if global_errors else [])
    )
    return {
        "status": overall,
        "variant_count": len(entries),
        "features": [_feature_record(model.features[k]) for k in sorted(model.features)],
        "constraints": [
            _constraint_record(model.constraints[k]) for k in sorted(model.constraints)
        ],
        "tree": inheritance_tree(model.variants),
        "variants": entries,
        "global_errors": global_errors,
    }


def _finding_record(finding: Any, variant: str) -> dict[str, Any]:
    loc = finding.location
    return {
        "code": finding.rule_id,
        "severity": finding.severity.value,
        "message": finding.message,
        "id": finding.entity_id,
        "file": loc.file if loc else "",
        "line": loc.line if loc else None,
        "field": finding.field,
        "variant": variant,
    }


def collect_variant_issues(
    loaded: LoadedProject, *, plugins: bool = True
) -> tuple[dict[str, VariantIssues], list[dict[str, Any]]]:
    """Slice, build and run the default DRC engine on every declared variant (CLI path)."""
    from arction.core.graph import build_graph
    from arction.core.slicer import slice_project_variant
    from arction.drc import create_default_engine

    global_issues: list[dict[str, Any]] = [
        {"code": d.code, "severity": "ERROR", "message": d.message, "id": d.entity_id}
        for d in loaded.errors
    ]
    per_variant: dict[str, VariantIssues] = {}
    if global_issues:
        reason = str(global_issues[0]["message"])
        return {v.id: VariantIssues(blocked=reason) for v in loaded.variants}, global_issues
    _, base_errors = build_graph(loaded, enforce_slot_uniqueness=not loaded.variants)
    if base_errors:
        global_issues = [
            {"code": d.code, "severity": "ERROR", "message": d.message, "id": d.entity_id}
            for d in base_errors
        ]
        reason = base_errors[0].message
        return {v.id: VariantIssues(blocked=reason) for v in loaded.variants}, global_issues
    engine = create_default_engine(loaded.config, plugins=plugins)
    for variant in sorted(v.id for v in loaded.variants):
        graph, errors = build_graph(slice_project_variant(loaded, variant))
        if errors:
            per_variant[variant] = VariantIssues(
                issues=[
                    {
                        "code": d.code,
                        "severity": "ERROR",
                        "message": d.message,
                        "id": d.entity_id,
                        "variant": variant,
                    }
                    for d in errors
                ],
                blocked=errors[0].message,
            )
            continue
        per_variant[variant] = VariantIssues(
            issues=[_finding_record(f, variant) for f in engine.run(graph)]
        )
    return per_variant, global_issues


def validate_all_variants(root: Path, *, plugins: bool = True) -> dict[str, Any]:
    """Load a project from disk and validate every declared variant independently."""
    from arction.core.loader import load_project

    loaded = load_project(root)
    per_variant, global_issues = collect_variant_issues(loaded, plugins=plugins)
    return summarize_variants(
        VariantModel.from_project(loaded), per_variant, global_issues=global_issues
    )


# ---------------------------------------------------------------------------
# Comparison
# ---------------------------------------------------------------------------


def _dump(item: BaseModel) -> Any:
    return item.model_dump(mode="json", by_alias=True, exclude_none=True)


def _item_id(item: BaseModel) -> str:
    return str(getattr(item, "id", ""))


def _diff_collection(
    base: Sequence[BaseModel], target: Sequence[BaseModel]
) -> dict[str, list[Any]]:
    b = {_item_id(i): i for i in base if _item_id(i)}
    t = {_item_id(i): i for i in target if _item_id(i)}
    modified: list[dict[str, Any]] = []
    for eid in sorted(set(b) & set(t)):
        bd, td = _dump(b[eid]), _dump(t[eid])
        if bd != td:
            fields = sorted(
                k for k in set(bd) | set(td) if bd.get(k) != td.get(k)
            )
            modified.append({"id": eid, "fields": fields})
    return {
        "added": sorted(set(t) - set(b)),
        "removed": sorted(set(b) - set(t)),
        "modified": modified,
    }


def compare_variants(
    source: LoadedProject,
    base: str,
    target: str,
    *,
    statuses: Mapping[str, Mapping[str, Any]] | None = None,
) -> dict[str, Any]:
    """Compare two variant slices of the 150% model (entities, chains, deployments)."""
    from arction.core.slicer import slice_project_variant

    declared = {v.id for v in source.variants}
    for vid in (base, target):
        if vid not in declared:
            raise ValueError(f"Unknown variant '{vid}' (declared: {sorted(declared)})")
    b_proj = slice_project_variant(source, base)
    t_proj = slice_project_variant(source, target)
    entities: dict[str, dict[str, list[Any]]] = {}
    totals = {"added": 0, "removed": 0, "modified": 0}
    for kind in COMPARE_KINDS:
        delta = _diff_collection(getattr(b_proj, kind), getattr(t_proj, kind))
        if any(delta.values()):
            entities[kind] = delta
            for key in totals:
                totals[key] += len(delta[key])
    chains_delta = _diff_collection(b_proj.functional_chains, t_proj.functional_chains)
    b_steps = {c.id: len(c.steps) for c in b_proj.functional_chains}
    t_steps = {c.id: len(c.steps) for c in t_proj.functional_chains}
    chains: dict[str, Any] = {
        "added": chains_delta["added"],
        "removed": chains_delta["removed"],
        "modified": [
            {"id": m["id"], "base_steps": b_steps[m["id"]], "target_steps": t_steps[m["id"]]}
            for m in chains_delta["modified"]
        ],
        "base_count": len(b_proj.functional_chains),
        "target_count": len(t_proj.functional_chains),
    }
    deployments = {
        kind: entities.get(kind, {"added": [], "removed": [], "modified": []})
        for kind in DEPLOYMENT_KINDS
    }
    model = VariantModel.from_project(source)
    b_feats = {
        f.feature: f for f in resolve_variant_features(base, model.variants, model.features)
    }
    t_feats = {
        f.feature: f for f in resolve_variant_features(target, model.variants, model.features)
    }
    feature_diff: list[dict[str, Any]] = []
    for fid in sorted(set(b_feats) | set(t_feats)):
        bf, tf = b_feats.get(fid), t_feats.get(fid)
        b_val = None if bf is None else bf.value
        t_val = None if tf is None else tf.value
        if b_val == t_val and type(b_val) is type(t_val):
            continue
        feature_diff.append(
            {
                "id": fid,
                "base": b_val,
                "target": t_val,
                "base_source": None if bf is None else bf.source,
                "target_source": None if tf is None else tf.source,
            }
        )
    result: dict[str, Any] = {
        "base": base,
        "target": target,
        "features": feature_diff,
        "entities": entities,
        "summary": totals,
        "chains": chains,
        "deployments": deployments,
    }
    if statuses is not None:
        result["validation"] = {
            vid: dict(statuses[vid]) for vid in (base, target) if vid in statuses
        }
    return result


def validation_statuses(summary: Mapping[str, Any]) -> dict[str, dict[str, Any]]:
    """Extract ``{variant: {status, errors, warnings, constraint_violations}}``."""
    return {
        entry["id"]: {
            "status": entry["status"],
            "errors": entry["errors"],
            "warnings": entry["warnings"],
            "constraint_violations": entry["constraint_violations"],
        }
        for entry in summary.get("variants", [])
    }


# ---------------------------------------------------------------------------
# Release record and shared view payload
# ---------------------------------------------------------------------------


def variant_release_record(
    graph: ArchitectureGraph,
    variant_id: str | None,
    *,
    drc_errors: int,
    drc_warnings: int,
) -> dict[str, Any]:
    """Per-variant release traceability record stored in ``release_metadata.json``."""
    model = VariantModel.from_graph(graph)
    vid = variant_id or graph.active_variant
    if vid is None or vid not in model.variants:
        return {
            "variant": vid,
            "resolved_features": [],
            "constraint_results": [],
            "trim_consistency": {"status": "not_applicable", "issues": []},
            "verification": {
                "status": "failed" if drc_errors else "passed",
                "drc_errors": drc_errors,
                "drc_warnings": drc_warnings,
            },
        }
    results = evaluate_constraints(model.constraints, model.variants, model.features, [vid])
    trims = trim_consistency(model, vid)
    violations = sum(1 for r in results if r.violated)
    failed = bool(drc_errors or violations or any(t.severity == "ERROR" for t in trims))
    return {
        "variant": vid,
        "extends": model.variants[vid].extends,
        "lineage": variant_lineage(vid, model.variants),
        "resolved_features": [
            f.as_record() for f in resolve_variant_features(vid, model.variants, model.features)
        ],
        "constraint_results": [r.as_record() for r in results],
        "trim_consistency": {
            "status": "failed" if any(t.severity == "ERROR" for t in trims) else "passed",
            "issues": [t.as_record() for t in trims],
        },
        "verification": {
            "status": "failed" if failed else "passed",
            "drc_errors": drc_errors,
            "drc_warnings": drc_warnings,
            "constraint_violations": violations,
            "independently_verified": True,
        },
    }


def export_variants_payload(graph: ArchitectureGraph) -> dict[str, Any]:
    """Deterministic, JSON-serializable variant view for graph.json (Studio + Web Explorer).

    Shape::

        {
          "schema": "arction.variants/1",
          "active_variant": str | None,
          "features": [{id, type, default, values?, description?}],
          "variants": [{id, name, description?, extends, lineage, inheritance_error?}],
          "tree": {"roots": [{id, name, extends, depth, children: [...]}], "unresolved": []},
          "matrix": {"feature_ids": [...], "variant_ids": [...],
                     "cells": {feature: {variant: {value, source, from?, inherited_value?}}}},
          "constraints": [{id, kind, when, target?, reason, status,
                           results: [{variant, status, values, message}]}],
          "consistency": {variant: [trim issue records]},
          "summary": {"variants", "features", "constraints", "violations", "trim_errors"}
        }
    """
    model = VariantModel.from_graph(graph)
    variant_ids = sorted(model.variants)
    feature_ids = sorted(model.features)
    cells: dict[str, dict[str, Any]] = {fid: {} for fid in feature_ids}
    variants_out: list[dict[str, Any]] = []
    for vid in variant_ids:
        v = model.variants[vid]
        entry: dict[str, Any] = {
            "id": vid,
            "name": v.name,
            "extends": v.extends,
            "lineage": variant_lineage(vid, model.variants),
        }
        if v.description:
            entry["description"] = v.description
        problem = inheritance_problem(vid, model.variants)
        if problem is not None:
            entry["inheritance_error"] = problem
        variants_out.append(entry)
        for rf in resolve_variant_features(vid, model.variants, model.features):
            rec = rf.as_record()
            rec.pop("id")
            cells.setdefault(rf.feature, {})[vid] = rec
    results = evaluate_constraints(model.constraints, model.variants, model.features)
    constraints_out: list[dict[str, Any]] = []
    for cid in sorted(model.constraints):
        c_results = [r for r in results if r.constraint_id == cid]
        rec = _constraint_record(model.constraints[cid])
        rec["status"] = (
            "invalid"
            if any(r.status == "invalid" for r in c_results)
            else "violated"
            if any(r.status == "violated" for r in c_results)
            else "satisfied"
        )
        rec["results"] = [
            {
                "variant": r.variant,
                "status": r.status,
                "values": {k: v for k, v in r.values},
                "message": r.message,
            }
            for r in c_results
        ]
        constraints_out.append(rec)
    consistency = {
        vid: [t.as_record() for t in trim_consistency(model, vid)] for vid in variant_ids
    }
    return {
        "schema": PAYLOAD_SCHEMA,
        "active_variant": graph.active_variant,
        "features": [_feature_record(model.features[k]) for k in feature_ids],
        "variants": variants_out,
        "tree": inheritance_tree(model.variants),
        "matrix": {
            "feature_ids": sorted(cells),
            "variant_ids": variant_ids,
            "cells": {fid: cells[fid] for fid in sorted(cells)},
        },
        "constraints": constraints_out,
        "consistency": consistency,
        "summary": {
            "variants": len(variant_ids),
            "features": len(feature_ids),
            "constraints": len(constraints_out),
            "violations": sum(1 for r in results if r.violated),
            "trim_errors": sum(
                1 for items in consistency.values() for t in items if t["severity"] == "ERROR"
            ),
        },
    }


def render_validate_all_markdown(summary: Mapping[str, Any]) -> str:
    """Human-readable markdown report for ``arction variants validate-all``."""
    lines = [
        "# Variant Validation",
        "",
        f"Overall status: **{summary['status']}** ({summary['variant_count']} variant(s))",
        "",
        "| Variant | Extends | Status | Errors | Warnings | Constraint violations | Trim issues |",
        "|---|---|---|---|---|---|---|",
    ]
    for e in summary["variants"]:
        lines.append(
            f"| {e['id']} | {e['extends'] or '-'} | {e['status']} | {e['errors']} | "
            f"{e['warnings']} | {e['constraint_violations']} | {len(e['trim_issues'])} |"
        )
    for e in summary["variants"]:
        lines += ["", f"## {e['id']} — {e['name']}", "", "| Feature | Value | Source |"]
        lines.append("|---|---|---|")
        for f in e["features"]:
            src = f["source"] + (f" ({f['from']})" if "from" in f else "")
            lines.append(f"| {f['id']} | {_fmt_value(f['value'])} | {src} |")
        violated = [c for c in e["constraints"] if c["status"] in {"violated", "invalid"}]
        if violated:
            lines += ["", "**Constraint violations**", ""]
            lines += [f"- `{c['constraint']}`: {c['message']}" for c in violated]
        if e["trim_issues"]:
            lines += ["", "**Trim consistency**", ""]
            lines += [f"- [{t['severity']}] {t['message']}" for t in e["trim_issues"]]
        if e.get("blocked"):
            lines += ["", f"Blocked: {e['blocked']}"]
        if e["key_findings"]:
            lines += ["", "**Key findings**", ""]
            lines += [
                f"- [{f['severity']}] {f['code']}: {f['message']}" for f in e["key_findings"]
            ]
    if summary.get("global_errors"):
        lines += ["", "## Project errors", ""]
        lines += [f"- {g['code']}: {g['message']}" for g in summary["global_errors"]]
    return "\n".join(lines) + "\n"


def render_compare_markdown(result: Mapping[str, Any]) -> str:
    """Human-readable markdown report for ``arction variants compare``."""
    lines = [f"# Variant Comparison: {result['base']} → {result['target']}", ""]
    s = result["summary"]
    lines.append(f"Entities: +{s['added']} / -{s['removed']} / ~{s['modified']}")
    if result["features"]:
        lines += ["", "| Feature | Base | Target |", "|---|---|---|"]
        for f in result["features"]:
            b = "-" if f["base"] is None else _fmt_value(f["base"])
            t = "-" if f["target"] is None else _fmt_value(f["target"])
            lines.append(f"| {f['id']} | {b} | {t} |")
    for kind, delta in result["entities"].items():
        lines += ["", f"## {kind}", ""]
        lines += [f"- added `{i}`" for i in delta["added"]]
        lines += [f"- removed `{i}`" for i in delta["removed"]]
        lines += [
            f"- modified `{m['id']}` ({', '.join(m['fields'])})" for m in delta["modified"]
        ]
    if "validation" in result:
        lines += ["", "## Validation", "", "| Variant | Status | Errors | Warnings |"]
        lines.append("|---|---|---|---|")
        for vid, st in result["validation"].items():
            lines.append(f"| {vid} | {st['status']} | {st['errors']} | {st['warnings']} |")
    return "\n".join(lines) + "\n"
