"""ASPICE SYS.3 / ISO 26262 end-to-end traceability: Req -> Element -> Artifact (sha256) -> FMEA."""

from __future__ import annotations

import csv
import io
import json
import re
from collections.abc import Mapping
from pathlib import Path
from typing import TYPE_CHECKING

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


class TraceCoverageSummary(BaseModel):
    """Coverage metrics highlighting ASPICE traceability gaps."""

    total_requirements: int
    linked_requirements: int
    unlinked_requirements: list[str] = Field(default_factory=list)
    total_elements: int
    traced_elements: int
    untraced_elements: list[str] = Field(default_factory=list)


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
