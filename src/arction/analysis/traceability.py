"""ASPICE SYS.3 / ISO 26262 end-to-end traceability: Req -> Element -> Artifact (sha256) -> FMEA."""

from __future__ import annotations

import csv
import io
import json
import re
from collections.abc import Mapping
from pathlib import Path
from typing import TYPE_CHECKING, Literal

from pydantic import BaseModel, Field

from arction.analysis.safety import SafetyAnalysisReport, analyze_safety

if TYPE_CHECKING:
    from arction.core.graph import ArchitectureGraph
from arction.schema.project import is_native_architecture_schema

_SLUG_RE = re.compile(r"[^a-zA-Z0-9_]")


class ArtifactRef(BaseModel):
    """Compiled build artifact linked to a requirement, with optional SHA-256 digest."""

    path: str
    sha256: str | None = None


class TraceEntityRef(BaseModel):
    """Stable object identity and source location for an architecture relation."""

    id: str
    kind: str
    file: str | None = None
    line: int | None = None


class RequirementTraceRelations(BaseModel):
    """Distinct immediate requirement links and transitive design impact."""

    parents: list[TraceEntityRef] = Field(default_factory=list)
    children: list[TraceEntityRef] = Field(default_factory=list)
    direct: list[TraceEntityRef] = Field(default_factory=list)
    derived: list[TraceEntityRef] = Field(default_factory=list)
    deployment: list[TraceEntityRef] = Field(default_factory=list)
    communication: list[TraceEntityRef] = Field(default_factory=list)


def build_requirement_trace_index(
    graph: ArchitectureGraph,
) -> dict[str, RequirementTraceRelations]:
    """Index explicit req_refs independently from inheritance and design impact."""
    from arction.core.design import function_requirements

    topology = graph.nx_graph
    direct: dict[str, set[str]] = {rid: set() for rid in graph.requirements}
    children: dict[str, set[str]] = {rid: set() for rid in graph.requirements}
    derived: dict[str, set[str]] = {rid: set() for rid in graph.requirements}
    out_edges: dict[str, list[tuple[str, str]]] = {}
    in_edges: dict[str, list[tuple[str, str]]] = {}
    for src, dst, attrs in topology.edges(data=True):
        kind = attrs.get("kind", "")
        out_edges.setdefault(src, []).append((kind, dst))
        in_edges.setdefault(dst, []).append((kind, src))
        if kind == "TRACES_TO_REQ" and dst in direct:
            chain = graph.chains.get(src)
            if chain is not None and chain.safety_goal_ref == dst and dst not in chain.req_refs:
                # A safety goal is not an explicit req_refs relationship.
                derived[dst].add(src)
            else:
                direct[dst].add(src)
    for req in graph.requirements.values():
        parent = req.parent_ref
        if parent is not None and parent in children and parent != req.id:
            children[parent].add(req.id)
    for fn in graph.functions.values():
        for rid in function_requirements(graph, fn.id):
            if rid in derived:
                derived[rid].add(fn.id)

    def refs(ids: set[str]) -> list[TraceEntityRef]:
        output = []
        for entity_id in sorted(ids):
            loc = graph.location_of(entity_id)
            output.append(TraceEntityRef(
                id=entity_id,
                kind=topology.nodes.get(entity_id, {}).get("kind", "unknown"),
                file=loc.file if loc else None,
                line=loc.line if loc else None,
            ))
        return output

    def linked(
        ids: set[str],
        edges: dict[str, list[tuple[str, str]]],
        allowed: set[str],
    ) -> set[str]:
        return {
            target
            for entity in ids
            for kind, target in edges.get(entity, [])
            if kind in allowed
        }

    def scan_deployment(seeds: set[str]) -> set[str]:
        impact = linked(seeds, out_edges, {"ALLOCATED_TO", "HAS_IO_ALLOCATION"})
        for entity in seeds:
            for alloc in graph.allocations_by_component.get(entity, []):
                impact.update((alloc.id, alloc.ecu_ref))
            explicit_alloc = graph.allocations.get(entity)
            if explicit_alloc is not None:
                impact.add(explicit_alloc.ecu_ref)
        impact.update(linked(seeds | impact, out_edges, {"ALLOCATES_HARDWARE_IO"}))
        return impact

    associations: dict[str, set[str]] = {}

    def associate(record: str, endpoints: set[str]) -> None:
        associations.setdefault(record, set()).update(endpoints)
        for endpoint in endpoints:
            associations.setdefault(endpoint, set()).add(record)

    for binding in graph.comm_bindings.values():
        frame = binding.frame_binding
        service = binding.service_binding
        if frame is not None:
            associate(binding.id, {frame.frame_ref, frame.bus_ref})
        elif service is not None:
            associate(binding.id, {service.service_ref, service.bus_ref})
    for route in graph.routings.values():
        associate(route.id, {
            ref
            for ref in (
                route.signal_ref, route.frame_ref, route.target_frame_ref,
                route.source_bus_ref, route.target_bus_ref,
            )
            if ref is not None
        })

    def scan_communication(seeds: set[str]) -> set[str]:
        kinds = {
            "CONNECTED_TO_BUS", "CHAIN_USES_INTERFACE", "PRODUCES_INTERFACE",
            "BOUND_TO_BUS", "TX_FRAME", "PROVIDES_SERVICE",
        }
        impact = linked(seeds, out_edges, kinds)
        impact.update(
            linked(
                seeds,
                in_edges,
                {"PACKS_SIGNAL", "RX_FRAME", "CONSUMES_SERVICE", "CONSUMES_INTERFACE"},
            )
        )
        impact.update(linked(impact, out_edges, {"BOUND_TO_BUS"}))
        impact.update({
            target for seed in seeds | impact for target in associations.get(seed, set())
        })
        return impact

    index = {}
    for rid in sorted(graph.requirements):
        descendants: set[str] = set()
        queue = list(children[rid])
        while queue:
            child = queue.pop()
            if child != rid and child not in descendants:
                descendants.add(child)
                queue.extend(children[child])
        seeds = set(direct[rid]) | derived[rid]
        for child in descendants:
            seeds.update(direct[child] | derived[child])
        logical = linked(seeds, in_edges, {"IMPLEMENTS"})
        logical.update(linked(seeds, out_edges, {"CHAIN_USES_COMPONENT"}))
        deployment = scan_deployment(seeds | logical)
        communication = scan_communication(seeds | logical | deployment) - deployment
        parent = graph.requirements[rid].parent_ref
        parents = {parent} if parent and parent in graph.requirements and parent != rid else set()
        index[rid] = RequirementTraceRelations(
            parents=refs(parents),
            children=refs(children[rid]),
            direct=refs(direct[rid]),
            derived=refs((seeds | logical) - direct[rid] - deployment - communication),
            deployment=refs(deployment - direct[rid]),
            communication=refs(communication - direct[rid]),
        )
    return index


TraceHop = Literal["direct_link", "implementation", "deployment", "binding", "child_requirement"]


# (hop, entity, message, path suffix) before a gap is bound to its requirement.
_GapSpec = tuple[TraceHop, str, str, tuple[str, ...]]


class TraceGap(BaseModel):
    """One explicitly missing hop on a requirement's end-to-end realization path."""

    requirement_id: str
    hop: TraceHop
    entity_id: str
    entity_kind: str
    message: str
    path: list[str] = Field(default_factory=list)


class CoverageRatio(BaseModel):
    """Numerator/denominator coverage. ``percent`` is None (N/A) for an empty denominator."""

    covered: int
    total: int
    percent: float | None = None
    missing: list[str] = Field(default_factory=list)


class RequirementEndToEnd(BaseModel):
    """Direct-link and end-to-end realization status of one requirement."""

    requirement_id: str
    direct_link: bool
    direct_links: list[str] = Field(default_factory=list)
    children: list[str] = Field(default_factory=list)
    end_to_end: bool
    gaps: list[TraceGap] = Field(default_factory=list)


class EndToEndTraceReport(BaseModel):
    """Separate direct-link coverage from complete end-to-end trace coverage (ARC01-AC3)."""

    direct_link_coverage: CoverageRatio
    end_to_end_trace_coverage: CoverageRatio
    requirements: list[RequirementEndToEnd] = Field(default_factory=list)
    gaps: list[TraceGap] = Field(default_factory=list)


def _ratio(covered: list[str], missing: list[str]) -> CoverageRatio:
    total = len(covered) + len(missing)
    percent = round(100.0 * len(covered) / total, 2) if total else None
    return CoverageRatio(
        covered=len(covered), total=total, percent=percent, missing=sorted(missing)
    )


def component_ecus(graph: ArchitectureGraph, component_id: str) -> list[str]:
    """ECUs hosting a component through explicit software allocations (sorted)."""
    return sorted({a.ecu_ref for a in graph.allocations_by_component.get(component_id, [])})


class BindingIndex:
    """Explicit frame/service binding lookups used to check cross-ECU interface hops."""

    def __init__(self, graph: ArchitectureGraph) -> None:
        self._graph = graph
        self.frames_by_signal: dict[str, list[str]] = {}
        for frame in graph.sorted_values(graph.frames):
            for member in frame.signals:
                self.frames_by_signal.setdefault(member.signal_ref, []).append(frame.id)
        self.service_bindings: dict[str, list[tuple[str, set[str]]]] = {}
        for binding in graph.sorted_values(graph.comm_bindings):
            sb = binding.service_binding
            if sb is not None:
                self.service_bindings.setdefault(sb.service_ref, []).append(
                    (sb.provider_ecu_ref, set(sb.consumer_ecu_refs))
                )
        self.routed: set[str] = set()
        for route in graph.routings.values():
            for ref in (route.signal_ref, route.frame_ref):
                if ref is not None:
                    self.routed.add(ref)

    def bindings_for(self, interface_id: str) -> list[str]:
        """IDs of communication bindings that carry an interface (sorted)."""
        graph = self._graph
        if interface_id in graph.services:
            return sorted(
                b.id
                for b in graph.comm_bindings.values()
                if b.service_binding is not None
                and b.service_binding.service_ref == interface_id
            )
        return sorted(
            b.id
            for frame_id in self.frames_by_signal.get(interface_id, [])
            for b in graph.frame_bindings_by_frame.get(frame_id, [])
        )

    def bound(self, interface_id: str, src_ecus: list[str], dst_ecus: list[str]) -> bool:
        """Whether an explicit binding carries ``interface_id`` between two ECU sets.

        Signals are bound when a frame packing the signal is bound with a transmitter on
        the producing side and either a receiver on the consuming side or an explicit signal
        routing for the signal or one of its frames. Services are bound when a service
        binding connects both sides in either provider/consumer orientation. Nothing is
        inferred from names.
        """
        src, dst = set(src_ecus), set(dst_ecus)
        if interface_id in self._graph.services:
            return any(
                (provider in src and consumers & dst) or (provider in dst and consumers & src)
                for provider, consumers in self.service_bindings.get(interface_id, [])
            )
        frames = self.frames_by_signal.get(interface_id, [])
        transmitted = False
        for frame_id in frames:
            for binding in self._graph.frame_bindings_by_frame.get(frame_id, []):
                fb = binding.frame_binding
                if fb is None or fb.tx_ecu_ref not in src:
                    continue
                transmitted = True
                if set(fb.rx_ecu_refs) & dst:
                    return True
        if not transmitted:
            return False
        return interface_id in self.routed or any(f in self.routed for f in frames)


def chain_step_endpoints(graph: ArchitectureGraph) -> list[tuple[str, int, str, str, str]]:
    """Return ``(chain_id, step_index, src_component, dst_component, interface)`` rows."""
    from arction.schema.common import parse_port_ref

    rows: list[tuple[str, int, str, str, str]] = []
    for chain in graph.sorted_values(graph.chains):
        for idx, step in enumerate(chain.steps):
            try:
                src = parse_port_ref(step.from_port)[0]
                dst = parse_port_ref(step.to_port)[0]
            except ValueError:
                continue
            rows.append((chain.id, idx, src, dst, step.interface))
    return rows


def build_end_to_end_trace(
    graph: ArchitectureGraph,
    relations: Mapping[str, RequirementTraceRelations] | None = None,
) -> EndToEndTraceReport:
    """Classify requirements by direct links and by complete end-to-end realization.

    ``direct_link_coverage`` counts requirements with at least one explicit ``req_refs``
    link from an architecture or safety element, or with child requirements (a decomposed
    parent is traced through its children). ``end_to_end_trace_coverage`` additionally
    requires every linked path to be realized: requirement -> function (including child
    functions) -> implementing component -> software allocation (ECU deployment), plus an
    explicit communication binding for each chain step whose endpoints are deployed on
    disjoint ECUs. A parent requirement is complete only when its own links and all of its
    child requirements are complete. Each broken requirement lists the exact missing hops.
    """
    index = relations if relations is not None else build_requirement_trace_index(graph)
    fn_children: dict[str, list[str]] = {}
    for fn in graph.sorted_values(graph.functions):
        if fn.parent_ref and fn.parent_ref in graph.functions and fn.parent_ref != fn.id:
            fn_children.setdefault(fn.parent_ref, []).append(fn.id)
    steps = chain_step_endpoints(graph)
    bindings = BindingIndex(graph)
    steps_by_chain: dict[str, list[tuple[str, int, str, str, str]]] = {}
    for row in steps:
        steps_by_chain.setdefault(row[0], []).append(row)

    def kind_of(entity_id: str) -> str:
        return str(graph.nx_graph.nodes.get(entity_id, {}).get("kind", "unknown"))

    fn_memo: dict[str, tuple[list[_GapSpec], set[str]]] = {}

    def component_gaps(cid: str, prefix: tuple[str, ...]) -> list[_GapSpec]:
        if cid in graph.components and not graph.allocations_by_component.get(cid):
            return [("deployment", cid, f"{cid} has no software allocation", (*prefix, cid))]
        return []

    def eval_function(fid: str, trail: frozenset[str]) -> tuple[list[_GapSpec], set[str]]:
        cached = fn_memo.get(fid)
        if cached is not None:
            return cached
        fn = graph.functions[fid]
        gaps: list[_GapSpec] = []
        comps: set[str] = set()
        known = [cid for cid in fn.component_refs if cid in graph.components]
        children = [c for c in fn_children.get(fid, []) if c not in trail]
        if not known and not children:
            gaps.append((
                "implementation", fid,
                f"{fid} has no implementing component or child function", (fid,),
            ))
        for cid in sorted(set(known)):
            comps.add(cid)
            gaps.extend(component_gaps(cid, (fid,)))
        for child in children:
            child_gaps, child_comps = eval_function(child, trail | {fid})
            comps.update(child_comps)
            gaps.extend((hop, ent, msg, (fid, *path)) for hop, ent, msg, path in child_gaps)
        fn_memo[fid] = (gaps, comps)
        return gaps, comps

    def binding_gap(row: tuple[str, int, str, str, str]) -> _GapSpec | None:
        chain_id, _, src, dst, iface = row
        src_ecus, dst_ecus = component_ecus(graph, src), component_ecus(graph, dst)
        if not src_ecus or not dst_ecus or set(src_ecus) & set(dst_ecus):
            return None
        if bindings.bound(iface, src_ecus, dst_ecus):
            return None
        return (
            "binding", iface,
            f"{iface} from {src} ({', '.join(src_ecus)}) to {dst} ({', '.join(dst_ecus)}) "
            f"has no communication binding",
            (chain_id, src, dst, iface),
        )

    results: dict[str, RequirementEndToEnd] = {}
    children_of: dict[str, list[str]] = {
        rid: [c.id for c in index[rid].children] if rid in index else []
        for rid in graph.requirements
    }

    def eval_requirement(rid: str, trail: frozenset[str]) -> RequirementEndToEnd:
        done = results.get(rid)
        if done is not None:
            return done
        direct = sorted(ref.id for ref in index[rid].direct) if rid in index else []
        kids = sorted(c for c in children_of.get(rid, []) if c in graph.requirements)
        specs: list[_GapSpec] = []
        traced_comps: set[str] = set()
        linked_chains: set[str] = set()
        for entity in direct:
            if entity in graph.functions:
                fn_gaps, comps = eval_function(entity, frozenset())
                specs.extend(fn_gaps)
                traced_comps.update(comps)
            elif entity in graph.components:
                traced_comps.add(entity)
                specs.extend(component_gaps(entity, ()))
            elif entity in graph.chains:
                linked_chains.add(entity)
                for row in steps_by_chain.get(entity, []):
                    for cid in (row[2], row[3]):
                        if cid not in traced_comps:
                            traced_comps.add(cid)
                            specs.extend(component_gaps(cid, (entity,)))
        for row in steps:
            if row[0] in linked_chains or (row[2] in traced_comps and row[3] in traced_comps):
                gap = binding_gap(row)
                if gap is not None:
                    specs.append(gap)
        if not direct and not kids:
            specs.append((
                "direct_link", rid,
                f"{rid} has no direct link to any architecture element", (),
            ))
        child_gaps: list[TraceGap] = []
        for kid in kids:
            if kid in trail:
                continue
            child = eval_requirement(kid, trail | {rid})
            if not child.end_to_end:
                child_gaps.append(TraceGap(
                    requirement_id=rid, hop="child_requirement", entity_id=kid,
                    entity_kind="requirement",
                    message=f"child requirement {kid} is not traced end to end",
                    path=[rid, kid],
                ))
        unique: dict[tuple[str, str, str], TraceGap] = {}
        for hop, entity, message, path in specs:
            key = (hop, entity, message)
            if key not in unique:
                unique[key] = TraceGap(
                    requirement_id=rid, hop=hop, entity_id=entity,
                    entity_kind=kind_of(entity), message=message, path=[rid, *path],
                )
        gaps = sorted(unique.values(), key=lambda g: (g.hop, g.entity_id, g.message))
        gaps.extend(child_gaps)
        entry = RequirementEndToEnd(
            requirement_id=rid,
            direct_link=bool(direct or kids),
            direct_links=direct,
            children=kids,
            end_to_end=not gaps,
            gaps=gaps,
        )
        results[rid] = entry
        return entry

    rows = [eval_requirement(rid, frozenset()) for rid in sorted(graph.requirements)]
    return EndToEndTraceReport(
        direct_link_coverage=_ratio(
            [r.requirement_id for r in rows if r.direct_link],
            [r.requirement_id for r in rows if not r.direct_link],
        ),
        end_to_end_trace_coverage=_ratio(
            [r.requirement_id for r in rows if r.end_to_end],
            [r.requirement_id for r in rows if not r.end_to_end],
        ),
        requirements=rows,
        gaps=[gap for r in rows for gap in r.gaps],
    )


class RequirementTraceEntry(BaseModel):
    """Bidirectional trace row for one RequirementStub."""

    req_id: str
    title: str
    asil: str
    status: str
    source: str
    elements: list[str] = Field(default_factory=list)
    artifacts: list[ArtifactRef] = Field(default_factory=list)
    fmea_rows: list[str] = Field(default_factory=list)
    relations: RequirementTraceRelations = Field(default_factory=RequirementTraceRelations)
    # Arction 0.7 (ARC01-AC3): direct-link vs end-to-end realization, additive fields.
    direct_link: bool | None = None
    end_to_end: bool | None = None
    trace_gaps: list[TraceGap] = Field(default_factory=list)


class TraceCoverageSummary(BaseModel):
    """Coverage metrics highlighting ASPICE traceability gaps."""

    total_requirements: int
    linked_requirements: int
    unlinked_requirements: list[str] = Field(default_factory=list)
    total_elements: int
    traced_elements: int
    untraced_elements: list[str] = Field(default_factory=list)
    # Arction 0.7 (ARC01-AC3, VAL01-AC3): additive split of requirement coverage.
    direct_link_coverage: CoverageRatio | None = None
    end_to_end_trace_coverage: CoverageRatio | None = None


class TraceMatrix(BaseModel):
    """Complete deterministic traceability matrix (zero wall-clock timestamps)."""

    project_name: str
    variant: str | None = None
    requirements: list[RequirementTraceEntry] = Field(default_factory=list)
    entity_artifacts: dict[str, list[str]] = Field(default_factory=dict)
    artifact_hashes: dict[str, str] = Field(default_factory=dict)
    coverage: TraceCoverageSummary


def _read_manifest_sha256(bundle_dir: Path | None) -> dict[str, str]:
    if bundle_dir is None:
        return {}
    manifest = bundle_dir / "manifest.sha256"
    if not manifest.is_file():
        return {}
    hashes: dict[str, str] = {}
    for line in manifest.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        parts = line.split("  ", maxsplit=1)
        if len(parts) == 2:
            digest, rel_path = parts
            hashes[rel_path.strip()] = digest.strip()
    return hashes


def _bus_slug(bus_id: str) -> str:
    return _SLUG_RE.sub("_", bus_id.removeprefix("bus:"))


def compute_entity_artifacts(
    graph: ArchitectureGraph,
    manifest_hashes: dict[str, str] | None = None,
) -> dict[str, list[str]]:
    """Map every architecture entity ID to the deterministic compiled artifact paths it feeds."""
    existing = set(manifest_hashes) if manifest_hashes else None

    def _keep(candidates: list[str]) -> list[str]:
        unique = sorted(set(candidates))
        if existing is None:
            return unique
        return [p for p in unique if p in existing]

    # Precompute bus associations for frames and signals
    frame_buses: dict[str, set[str]] = {}
    for bind in graph.comm_bindings.values():
        if bind.frame_binding is not None:
            frame_buses.setdefault(bind.frame_binding.frame_ref, set()).add(
                bind.frame_binding.bus_ref
            )
    sig_buses: dict[str, set[str]] = {}
    for frm in graph.frames.values():
        fbuses = frame_buses.get(frm.id, set())
        for m in frm.signals:
            sig_buses.setdefault(m.signal_ref, set()).update(fbuses)

    arxml_files = (
        sorted(p for p in existing if p.startswith("arxml/") and p.endswith(".arxml"))
        if existing is not None
        else ["arxml/system_extract.arxml"]
    )
    wireshark_files = (
        sorted(p for p in existing if p.startswith("wireshark/") and p.endswith(".lua"))
        if existing is not None
        else (["wireshark/someip_dissector.lua"] if graph.services else [])
    )

    def _bus_artifacts(bus_id: str) -> list[str]:
        bus = graph.buses.get(bus_id)
        if bus is None:
            return []
        slug = _bus_slug(bus_id)
        paths: list[str] = ["icd/icd.md", "sysmlv2/model.json", *arxml_files]
        if bus.bus_type in {"CAN", "CAN_FD"}:
            paths.extend([f"dbc/{slug}.dbc", f"c_headers/{slug}.h"])
        elif bus.bus_type == "LIN":
            paths.append(f"ldf/{slug}.ldf")
        elif bus.bus_type == "AUTOMOTIVE_ETHERNET":
            paths.extend(wireshark_files)
        return paths

    mapping: dict[str, list[str]] = {}

    for sig in graph.sorted_values(graph.signals):
        paths = ["icd/icd.md", "sysmlv2/model.json", *arxml_files]
        for bid in sorted(sig_buses.get(sig.id, set())):
            paths.extend(_bus_artifacts(bid))
        mapping[sig.id] = _keep(paths)

    for frm in graph.sorted_values(graph.frames):
        paths = ["icd/icd.md", "sysmlv2/model.json", *arxml_files]
        for bid in sorted(frame_buses.get(frm.id, set())):
            paths.extend(_bus_artifacts(bid))
        mapping[frm.id] = _keep(paths)

    for svc in graph.sorted_values(graph.services):
        mapping[svc.id] = _keep(
            ["icd/icd.md", "sysmlv2/model.json", *arxml_files, *wireshark_files]
        )

    for fn in graph.sorted_values(graph.functions):
        mapping[fn.id] = _keep(["icd/icd.md", "sysmlv2/model.json"])

    for comp in graph.sorted_values(graph.components):
        mapping[comp.id] = _keep(
            ["icd/icd.md", "sysmlv2/model.json", "safety/fmea.json", *arxml_files]
        )

    for chain in graph.sorted_values(graph.chains):
        slug = _SLUG_RE.sub("_", chain.id.removeprefix("fc:"))
        mapping[chain.id] = _keep(
            [
                "icd/icd.md",
                "sysmlv2/model.json",
                "timing/latency.json",
                "safety/fmea.json",
                f"safety/fta/{slug}.json",
            ]
        )

    for sm in graph.sorted_values(graph.state_machines):
        slug = _SLUG_RE.sub("_", sm.id.removeprefix("sm:"))
        mapping[sm.id] = _keep(
            ["sysmlv2/model.json", f"diagrams/behavior_sm_{slug}.mmd"]
        )

    for seq in graph.sorted_values(graph.sequences):
        slug = _SLUG_RE.sub("_", seq.id.removeprefix("seq:"))
        mapping[seq.id] = _keep(
            ["sysmlv2/model.json", f"diagrams/behavior_seq_{slug}.mmd"]
        )

    for tc in graph.sorted_values(graph.timing_constraints):
        mapping[tc.id] = _keep(["timing/latency.json", "sysmlv2/model.json"])

    is_schema_1_2 = is_native_architecture_schema(graph.config.schema_version)
    harness_artifacts = [] if is_schema_1_2 else ["harness/wire_list.csv", "harness/harness.kbl"]
    harness_csv = [] if is_schema_1_2 else ["harness/wire_list.csv"]

    for ecu in graph.sorted_values(graph.ecus):
        mapping[ecu.id] = _keep(
            [
                "icd/icd.md",
                "sysmlv2/model.json",
                *harness_artifacts,
                "safety/fmea.json",
                *arxml_files,
            ]
        )

    for cable in graph.sorted_values(graph.ethernet_links):
        mapping[cable.id] = _keep(["icd/icd.md", "sysmlv2/model.json", *arxml_files])
    for bus in graph.sorted_values(graph.buses):
        mapping[bus.id] = _keep(
            [*_bus_artifacts(bus.id), *harness_csv, "safety/fmea.json"]
        )

    for pdom in graph.sorted_values(graph.power_domains):
        mapping[pdom.id] = _keep(
            [*harness_csv, "safety/fmea.json", "sysmlv2/model.json"]
        )
        for ch in pdom.channels:
            mapping[ch.id] = _keep(
                [*harness_csv, "safety/fmea.json", "sysmlv2/model.json"]
            )

    if not is_schema_1_2:
        for hrn in graph.sorted_values(graph.harnesses):
            mapping[hrn.id] = _keep(["harness/wire_list.csv", "harness/harness.kbl"])

    for alloc in graph.sorted_values(graph.allocations):
        mapping[alloc.id] = _keep(["sysmlv2/model.json", *arxml_files])

    for io_alloc in graph.sorted_values(graph.io_allocations):
        mapping[io_alloc.id] = _keep(["icd/icd.md", "sysmlv2/model.json"])

    for bind in graph.sorted_values(graph.comm_bindings):
        if bind.frame_binding is not None:
            mapping[bind.id] = _keep(_bus_artifacts(bind.frame_binding.bus_ref))
        elif bind.service_binding is not None:
            mapping[bind.id] = _keep(_bus_artifacts(bind.service_binding.bus_ref))

    for route in graph.sorted_values(graph.routings):
        mapping[route.id] = _keep(["icd/icd.md", "safety/fmea.json", *arxml_files])

    if not is_schema_1_2:
        for pinout in graph.sorted_values(graph.pinouts):
            mapping[pinout.id] = _keep(["harness/wire_list.csv", "harness/harness.kbl"])

    return mapping


def build_trace_matrix(
    graph: ArchitectureGraph,
    *,
    variant: str | None = None,
    bundle_dir: Path | None = None,
    safety_report: SafetyAnalysisReport | None = None,
) -> TraceMatrix:
    """Build deterministic Requirement -> Element -> Artifact(sha256) -> FMEA matrix."""
    # The core package imports exporters, which also depend on this module.
    from arction.core.design import expand_design_traces, roll_up_requirements

    manifest_hashes = _read_manifest_sha256(bundle_dir)
    entity_artifacts = compute_entity_artifacts(
        graph, manifest_hashes=manifest_hashes if manifest_hashes else None
    )
    safety = (
        safety_report
        if safety_report is not None
        else analyze_safety(graph, variant=variant, include_unaffected=False)
    )

    # Collect requirement -> architecture element IDs
    req_to_elems: dict[str, set[str]] = {rid: set() for rid in graph.requirements}
    all_traceable_entities: set[str] = set()

    entity_collections: tuple[Mapping[str, object], ...] = (
        graph.functions,
        graph.components,
        graph.chains,
        graph.state_machines,
        graph.sequences,
        graph.timing_constraints,
        graph.signals,
        graph.frames,
        graph.services,
        graph.dids,
        graph.dtcs,
        graph.ecus,
        graph.ethernet_links,
        graph.buses,
        graph.power_domains,
        graph.fuse_channels,
        graph.harnesses,
        graph.allocations,
        graph.io_allocations,
        graph.comm_bindings,
        graph.routings,
        graph.pinouts,
    )
    for coll in entity_collections:
        for eid, obj in coll.items():
            all_traceable_entities.add(eid)
            refs: list[str] = list(getattr(obj, "req_refs", ()))
            sg = getattr(obj, "safety_goal_ref", None)
            if isinstance(sg, str) and sg:
                refs.append(sg)
            if refs:
                for rid in refs:
                    req_to_elems.setdefault(rid, set()).add(eid)

    expand_design_traces(graph, req_to_elems)
    traced_entities = {eid for linked in req_to_elems.values() for eid in linked}

    # Collect requirement -> FMEA failure_mode_ids (via req_refs & safety_goals on FMEA rows)
    req_to_fmea: dict[str, set[str]] = {rid: set() for rid in graph.requirements}
    for row in safety.fmea:
        if not row.affected_chains:
            continue
        linked_reqs = set(row.req_refs) | set(row.safety_goals)
        for rid in linked_reqs:
            if rid in req_to_fmea:
                req_to_fmea[rid].add(row.failure_mode_id)

    roll_up_requirements(graph, req_to_fmea)
    relations = build_requirement_trace_index(graph)
    end_to_end = build_end_to_end_trace(graph, relations)
    e2e_by_req = {row.requirement_id: row for row in end_to_end.requirements}
    entries: list[RequirementTraceEntry] = []
    unlinked_reqs: list[str] = []
    used_artifact_hashes: dict[str, str] = {}

    for req in graph.sorted_values(graph.requirements):
        elems = sorted(req_to_elems.get(req.id, set()))
        if not elems:
            unlinked_reqs.append(req.id)

        art_paths: set[str] = set()
        for eid in elems:
            art_paths.update(entity_artifacts.get(eid, ()))
        fmea_ids = sorted(req_to_fmea.get(req.id, set()))
        if fmea_ids and (not manifest_hashes or "safety/fmea.json" in manifest_hashes):
            art_paths.add("safety/fmea.json")

        art_refs: list[ArtifactRef] = []
        for p in sorted(art_paths):
            digest = manifest_hashes.get(p)
            if digest is not None:
                used_artifact_hashes[p] = digest
            art_refs.append(ArtifactRef(path=p, sha256=digest))

        entries.append(
            RequirementTraceEntry(
                req_id=req.id,
                title=req.title,
                asil=req.asil.value,
                status=req.status,
                source=req.source,
                elements=elems,
                artifacts=art_refs,
                fmea_rows=fmea_ids,
                relations=relations[req.id],
                direct_link=e2e_by_req[req.id].direct_link,
                end_to_end=e2e_by_req[req.id].end_to_end,
                trace_gaps=e2e_by_req[req.id].gaps,
            )
        )

    untraced = sorted(all_traceable_entities - traced_entities)
    coverage = TraceCoverageSummary(
        total_requirements=len(entries),
        linked_requirements=len(entries) - len(unlinked_reqs),
        unlinked_requirements=sorted(unlinked_reqs),
        total_elements=len(all_traceable_entities),
        traced_elements=len(traced_entities),
        untraced_elements=untraced,
        direct_link_coverage=end_to_end.direct_link_coverage,
        end_to_end_trace_coverage=end_to_end.end_to_end_trace_coverage,
    )

    return TraceMatrix(
        project_name=graph.config.project_name,
        variant=variant,
        requirements=entries,
        entity_artifacts={k: entity_artifacts[k] for k in sorted(entity_artifacts)},
        artifact_hashes={k: used_artifact_hashes[k] for k in sorted(used_artifact_hashes)},
        coverage=coverage,
    )


def render_trace_markdown(matrix: TraceMatrix) -> str:
    """Render deterministic ASPICE / ISO 26262 traceability matrix in Markdown."""
    scope = f"Variant `{matrix.variant}`" if matrix.variant else "Full Architecture"
    cov = matrix.coverage
    lines = [
        f"# ASPICE SYS.3 / ISO 26262 Traceability Matrix — {matrix.project_name}",
        "",
        f"- **Scope:** {scope}",
        f"- **Requirement Coverage:** {cov.linked_requirements}/{cov.total_requirements}",
        f"- **Element Traceability:** {cov.traced_elements}/{cov.total_elements}",
    ]
    if cov.direct_link_coverage is not None and cov.end_to_end_trace_coverage is not None:
        direct, e2e = cov.direct_link_coverage, cov.end_to_end_trace_coverage
        lines.append(f"- **Direct Link Coverage:** {direct.covered}/{direct.total}")
        lines.append(f"- **End-to-End Trace Coverage:** {e2e.covered}/{e2e.total}")
    lines += [
        "",
        "| Requirement | ASIL | Status | Architecture Elements | Compiled Artifacts | FMEA Rows |",
        "| :--- | :--- | :--- | :--- | :--- | :--- |",
    ]
    for r in matrix.requirements:
        elems = ", ".join(f"`{e}`" for e in r.elements) if r.elements else "*(unlinked)*"
        arts = (
            ", ".join(
                f"`{a.path}` ({a.sha256[:8]})" if a.sha256 else f"`{a.path}`"
                for a in r.artifacts
            )
            if r.artifacts
            else "-"
        )
        fmeas = (
            f"{len(r.fmea_rows)} row(s)"
            if len(r.fmea_rows) > 3
            else (", ".join(f"`{f}`" for f in r.fmea_rows) if r.fmea_rows else "-")
        )
        lines.append(
            f"| `{r.req_id}` | {r.asil} | {r.status} | {elems} | {arts} | {fmeas} |"
        )
    return "\n".join(lines) + "\n"


def render_trace_csv(matrix: TraceMatrix) -> str:
    """Render deterministic traceability CSV."""
    buf = io.StringIO()
    writer = csv.writer(buf, lineterminator="\n")
    writer.writerow(
        ["req_id", "title", "asil", "status", "elements", "artifacts", "fmea_rows"]
    )
    for r in matrix.requirements:
        writer.writerow(
            [
                r.req_id,
                r.title,
                r.asil,
                r.status,
                "; ".join(r.elements),
                "; ".join(f"{a.path}:{a.sha256}" if a.sha256 else a.path for a in r.artifacts),
                "; ".join(r.fmea_rows),
            ]
        )
    return buf.getvalue()


def export_traceability(
    graph: ArchitectureGraph,
    out_dir: Path,
    *,
    variant: str | None = None,
    bundle_dir: Path | None = None,
    safety_report: SafetyAnalysisReport | None = None,
) -> list[Path]:
    """Write deterministic `trace.json`, `matrix.md`, and `matrix.csv`."""
    out_dir.mkdir(parents=True, exist_ok=True)
    matrix = build_trace_matrix(
        graph, variant=variant, bundle_dir=bundle_dir, safety_report=safety_report
    )
    p_json = out_dir / "trace.json"
    p_json.write_text(
        json.dumps(matrix.model_dump(mode="json"), indent=2, sort_keys=True) + "\n",
        encoding="utf-8",
    )
    p_md = out_dir / "matrix.md"
    p_md.write_text(render_trace_markdown(matrix), encoding="utf-8")
    p_csv = out_dir / "matrix.csv"
    p_csv.write_text(render_trace_csv(matrix), encoding="utf-8")
    return [p_json, p_md, p_csv]
