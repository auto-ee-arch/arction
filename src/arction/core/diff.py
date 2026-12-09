"""Semantic architecture diff, breaking-change detection, and safety impact analysis."""

from __future__ import annotations

import io
import subprocess
import tarfile
import tempfile
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any

from pydantic import BaseModel, Field

from arction.core.graph import ArchitectureGraph, build_graph
from arction.core.loader import LoadedProject, load_project
from arction.core.slicer import slice_project_variant
from arction.drc.network import compute_bus_loads
from arction.exporters.diagram import render_diff_subgraph_mermaid
from arction.schema.common import ASIL
from arction.schema.interfaces import Frame, ServiceInterface, Signal


class BreakingChange(BaseModel):
    """Detected backward-incompatible interface mutation."""

    kind: str
    entity_id: str
    variant: str | None = None
    reason: str


class BusLoadDelta(BaseModel):
    """Per-variant, per-bus utilization change between base and head."""

    variant: str
    bus_id: str
    bus_name: str
    base_load_pct: float
    head_load_pct: float
    delta_pct: float


class DiffReport(BaseModel):
    """Structured semantic diff output for CLI, Markdown PR comments, and CI policy gates."""

    base: str
    head: str
    variants_evaluated: list[str] = Field(default_factory=list)
    added_entities: list[str] = Field(default_factory=list)
    removed_entities: list[str] = Field(default_factory=list)
    modified_entities: list[str] = Field(default_factory=list)
    breaking_changes: list[BreakingChange] = Field(default_factory=list)
    has_breaking_changes: bool = False
    requires_safety_review: bool = False
    safety_impacted_entities: list[str] = Field(default_factory=list)
    bus_load_deltas: list[BusLoadDelta] = Field(default_factory=list)
    affected_ecus: list[str] = Field(default_factory=list)
    affected_buses: list[str] = Field(default_factory=list)
    affected_chains: list[str] = Field(default_factory=list)
    diff_subgraph_mermaid: str = ""


def _resolve_git_top_level(start_dir: Path) -> Path:
    proc = subprocess.run(
        ["git", "-C", str(start_dir), "rev-parse", "--show-toplevel"],
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(
            f"Cannot resolve Git repository from '{start_dir}': {proc.stderr.strip()}"
        )
    return Path(proc.stdout.strip())


@contextmanager
def _materialize_ref_or_path(
    ref_or_path: str,
    *,
    repo_dir: Path | None = None,
) -> Iterator[Path]:
    """Yield a directory path for either an existing local dir or a Git ref via `git archive`."""
    candidate = Path(ref_or_path)
    if candidate.is_dir():
        yield candidate.resolve()
        return

    anchor = (repo_dir or Path.cwd()).resolve()
    git_root = _resolve_git_top_level(anchor)
    rel_subpath = anchor.relative_to(git_root).as_posix()

    cmd = ["git", "-C", str(git_root), "archive", "--format=tar", ref_or_path]
    if rel_subpath and rel_subpath != ".":
        cmd.append(rel_subpath)

    proc = subprocess.run(cmd, capture_output=True, check=False)
    if proc.returncode != 0:
        stderr = proc.stderr.decode("utf-8", errors="replace").strip()
        raise RuntimeError(f"Failed to materialize Git ref '{ref_or_path}': {stderr}")

    with tempfile.TemporaryDirectory(prefix="arction-diff-") as tmp:
        tmp_path = Path(tmp)
        with tarfile.open(fileobj=io.BytesIO(proc.stdout), mode="r:") as tar:
            tar.extractall(path=tmp_path, filter="data")
        target = tmp_path / rel_subpath if (rel_subpath and rel_subpath != ".") else tmp_path
        yield target


def _entity_snapshots(graph: ArchitectureGraph) -> dict[str, tuple[dict[str, Any], ASIL]]:
    """Return canonical serialized snapshots and effective ASIL for all entities in `graph`."""
    snaps: dict[str, tuple[dict[str, Any], ASIL]] = {}
    for req in graph.requirements.values():
        snaps[req.id] = (req.model_dump(mode="json"), req.asil)
    for comp in graph.components.values():
        snaps[comp.id] = (comp.model_dump(mode="json"), comp.asil)
    for chain in graph.chains.values():
        snaps[chain.id] = (chain.model_dump(mode="json"), chain.asil)
    for sig in graph.signals.values():
        snaps[sig.id] = (sig.model_dump(mode="json"), sig.asil)
    for frm in graph.frames.values():
        snaps[frm.id] = (frm.model_dump(mode="json"), frm.asil)
    for svc in graph.services.values():
        snaps[svc.id] = (svc.model_dump(mode="json"), svc.asil)
    for ecu in graph.ecus.values():
        eff_asil = max(ecu.asil, ecu.asil_capability)
        snaps[ecu.id] = (ecu.model_dump(mode="json"), eff_asil)
    for bus in graph.buses.values():
        snaps[bus.id] = (bus.model_dump(mode="json"), bus.asil)
    for pdom in graph.power_domains.values():
        snaps[pdom.id] = (pdom.model_dump(mode="json"), pdom.asil)
    for alloc in graph.allocations.values():
        eff_asil = alloc.asil
        if alloc.partition_asil is not None:
            eff_asil = max(eff_asil, alloc.partition_asil)
        snaps[alloc.id] = (alloc.model_dump(mode="json"), eff_asil)
    for bind in graph.comm_bindings.values():
        snaps[bind.id] = (bind.model_dump(mode="json"), bind.asil)
    for route in graph.routings.values():
        snaps[route.id] = (route.model_dump(mode="json"), route.asil)
    for pinout in graph.pinouts.values():
        snaps[pinout.id] = (pinout.model_dump(mode="json"), pinout.asil)
    return snaps


def _detect_breaking_changes(
    base_graph: ArchitectureGraph,
    head_graph: ArchitectureGraph,
    *,
    variant: str | None = None,
) -> list[BreakingChange]:
    changes: list[BreakingChange] = []

    # 1. Signals
    for sig_id, base_sig in sorted(base_graph.signals.items()):
        head_sig: Signal | None = head_graph.signals.get(sig_id)
        if head_sig is None:
            changes.append(
                BreakingChange(
                    kind="SIGNAL_DELETED",
                    entity_id=sig_id,
                    variant=variant,
                    reason=f"Signal '{sig_id}' was deleted",
                )
            )
            continue
        for field_name in ("datatype", "bit_length", "scale", "offset"):
            old_v = getattr(base_sig, field_name)
            new_v = getattr(head_sig, field_name)
            if old_v != new_v:
                changes.append(
                    BreakingChange(
                        kind="SIGNAL_MUTATED",
                        entity_id=sig_id,
                        variant=variant,
                        reason=f"Signal '{sig_id}' {field_name} changed: {old_v!r} -> {new_v!r}",
                    )
                )

    # 2. Frames
    for frm_id, base_frm in sorted(base_graph.frames.items()):
        head_frm: Frame | None = head_graph.frames.get(frm_id)
        if head_frm is None:
            changes.append(
                BreakingChange(
                    kind="FRAME_DELETED",
                    entity_id=frm_id,
                    variant=variant,
                    reason=f"Frame '{frm_id}' (can_id=0x{base_frm.can_id:X}) was deleted",
                )
            )
            continue
        if base_frm.can_id != head_frm.can_id:
            changes.append(
                BreakingChange(
                    kind="FRAME_CAN_ID_CHANGED",
                    entity_id=frm_id,
                    variant=variant,
                    reason=(
                        f"Frame '{frm_id}' can_id changed: "
                        f"0x{base_frm.can_id:X} -> 0x{head_frm.can_id:X}"
                    ),
                )
            )
        if base_frm.is_extended != head_frm.is_extended or base_frm.is_fd != head_frm.is_fd:
            changes.append(
                BreakingChange(
                    kind="FRAME_FORMAT_CHANGED",
                    entity_id=frm_id,
                    variant=variant,
                    reason=f"Frame '{frm_id}' CAN/CAN-FD or extended flag changed",
                )
            )
        if head_frm.dlc < base_frm.dlc:
            changes.append(
                BreakingChange(
                    kind="FRAME_DLC_SHRUNK",
                    entity_id=frm_id,
                    variant=variant,
                    reason=f"Frame '{frm_id}' DLC shrunk: {base_frm.dlc} -> {head_frm.dlc}",
                )
            )
        head_map = {m.signal_ref: m for m in head_frm.signals}
        for base_m in base_frm.signals:
            head_m = head_map.get(base_m.signal_ref)
            if head_m is None:
                changes.append(
                    BreakingChange(
                        kind="FRAME_SIGNAL_REMOVED",
                        entity_id=frm_id,
                        variant=variant,
                        reason=(
                            f"Signal '{base_m.signal_ref}' removed from frame '{frm_id}'"
                        ),
                    )
                )
            elif (
                base_m.start_bit != head_m.start_bit
                or base_m.byte_order != head_m.byte_order
            ):
                changes.append(
                    BreakingChange(
                        kind="SIGNAL_LAYOUT_CHANGED",
                        entity_id=frm_id,
                        variant=variant,
                        reason=(
                            f"Signal '{base_m.signal_ref}' layout in '{frm_id}' changed: "
                            f"{base_m.start_bit}/{base_m.byte_order} -> "
                            f"{head_m.start_bit}/{head_m.byte_order}"
                        ),
                    )
                )

    # 3. Services
    for svc_id, base_svc in sorted(base_graph.services.items()):
        head_svc: ServiceInterface | None = head_graph.services.get(svc_id)
        if head_svc is None:
            changes.append(
                BreakingChange(
                    kind="SERVICE_DELETED",
                    entity_id=svc_id,
                    variant=variant,
                    reason=f"ServiceInterface '{svc_id}' was deleted",
                )
            )
            continue
        if base_svc.service_id != head_svc.service_id:
            changes.append(
                BreakingChange(
                    kind="SERVICE_ID_CHANGED",
                    entity_id=svc_id,
                    variant=variant,
                    reason=(
                        f"Service '{svc_id}' service_id changed: "
                        f"0x{base_svc.service_id:04X} -> 0x{head_svc.service_id:04X}"
                    ),
                )
            )
        base_contract = {
            "datatypes": [d.model_dump(mode="json") for d in base_svc.datatypes],
            "methods": [m.model_dump(mode="json") for m in base_svc.methods],
            "events": [e.model_dump(mode="json") for e in base_svc.events],
            "fields": [f.model_dump(mode="json") for f in base_svc.fields],
        }
        head_contract = {
            "datatypes": [d.model_dump(mode="json") for d in head_svc.datatypes],
            "methods": [m.model_dump(mode="json") for m in head_svc.methods],
            "events": [e.model_dump(mode="json") for e in head_svc.events],
            "fields": [f.model_dump(mode="json") for f in head_svc.fields],
        }
        if base_contract != head_contract and head_svc.major_version <= base_svc.major_version:
            changes.append(
                BreakingChange(
                    kind="SERVICE_MAJOR_VERSION_UNBUMPED",
                    entity_id=svc_id,
                    variant=variant,
                    reason=(
                        f"Service '{svc_id}' payload/methods changed without bumping "
                        f"major_version ({base_svc.major_version} -> {head_svc.major_version})"
                    ),
                )
            )

    return changes


def _build_checked_graph(project: LoadedProject, label: str) -> ArchitectureGraph:
    graph, diags = build_graph(project)
    if diags:
        first = "; ".join(d.format() for d in diags[:5])
        raise ValueError(f"Architecture '{label}' failed validation: {first}")
    return graph


def _collect_impacted(
    graph: ArchitectureGraph,
    seed_ids: set[str],
) -> tuple[set[str], set[str], set[str]]:
    undirected = graph.nx_graph.to_undirected()
    visited = set(seed_ids & set(undirected.nodes))
    frontier = set(visited)
    for _ in range(2):
        nxt: set[str] = set()
        for n in frontier:
            for nbr in undirected.neighbors(n):
                if nbr not in visited:
                    visited.add(nbr)
                    nxt.add(nbr)
        frontier = nxt

    ecus = {n for n in visited if n in graph.ecus}
    buses = {n for n in visited if n in graph.buses}
    chains = {n for n in visited if n in graph.chains}

    # Also mark chains whose steps reference any visited component/interface
    for chain in graph.chains.values():
        for step in chain.steps:
            if step.interface in visited:
                chains.add(chain.id)
                break
    return ecus, buses, chains


def diff_projects(
    base_project: LoadedProject,
    head_project: LoadedProject,
    *,
    base_label: str,
    head_label: str,
    variant: str | None = None,
) -> DiffReport:
    """Semantically diff two LoadedProjects with per-variant bus-load calculation."""
    base_full = _build_checked_graph(base_project, base_label)
    head_full = _build_checked_graph(head_project, head_label)

    # Determine variants to slice (never compute bus load on unsliced 150% superset)
    base_var_ids = {v.id for v in base_project.variants}
    head_var_ids = {v.id for v in head_project.variants}

    target_variants = (
        [variant] if variant is not None else sorted(base_var_ids | head_var_ids)
    )

    added_set: set[str] = set()
    removed_set: set[str] = set()
    modified_set: set[str] = set()
    safety_impacted: set[str] = set()
    all_breaking: list[BreakingChange] = []
    seen_breaking_keys: set[tuple[str, str, str]] = set()
    bus_load_deltas: list[BusLoadDelta] = []
    affected_ecus: set[str] = set()
    affected_buses: set[str] = set()
    affected_chains: set[str] = set()

    def compare_pair(
        b_graph: ArchitectureGraph | None,
        h_graph: ArchitectureGraph | None,
        var_name: str,
    ) -> None:
        b_snaps = _entity_snapshots(b_graph) if b_graph is not None else {}
        h_snaps = _entity_snapshots(h_graph) if h_graph is not None else {}

        local_added = set(h_snaps) - set(b_snaps)
        local_removed = set(b_snaps) - set(h_snaps)
        local_modified = {
            eid for eid in (set(b_snaps) & set(h_snaps)) if b_snaps[eid][0] != h_snaps[eid][0]
        }

        added_set.update(local_added)
        removed_set.update(local_removed)
        modified_set.update(local_modified)

        for eid in local_added:
            if h_snaps[eid][1] != ASIL.QM:
                safety_impacted.add(eid)
        for eid in local_removed:
            if b_snaps[eid][1] != ASIL.QM:
                safety_impacted.add(eid)
        for eid in local_modified:
            if b_snaps[eid][1] != ASIL.QM or h_snaps[eid][1] != ASIL.QM:
                safety_impacted.add(eid)

        if b_graph is not None and h_graph is not None:
            for bc in _detect_breaking_changes(b_graph, h_graph, variant=var_name):
                dedup_key = (bc.kind, bc.entity_id, bc.reason)
                if dedup_key not in seen_breaking_keys:
                    seen_breaking_keys.add(dedup_key)
                    all_breaking.append(bc)

        b_loads = compute_bus_loads(b_graph) if b_graph is not None else {}
        h_loads = compute_bus_loads(h_graph) if h_graph is not None else {}
        for bus_id in sorted(set(b_loads) | set(h_loads)):
            b_res = b_loads.get(bus_id)
            h_res = h_loads.get(bus_id)
            b_pct = b_res.load_percent if b_res is not None else 0.0
            h_pct = h_res.load_percent if h_res is not None else 0.0
            bus_name = (
                h_res.bus_name
                if h_res is not None
                else (b_res.bus_name if b_res is not None else bus_id)
            )
            bus_load_deltas.append(
                BusLoadDelta(
                    variant=var_name,
                    bus_id=bus_id,
                    bus_name=bus_name,
                    base_load_pct=round(b_pct, 2),
                    head_load_pct=round(h_pct, 2),
                    delta_pct=round(h_pct - b_pct, 2),
                )
            )

        if h_graph is not None:
            ecus, buses, chains = _collect_impacted(h_graph, local_added | local_modified)
            affected_ecus.update(ecus)
            affected_buses.update(buses)
            affected_chains.update(chains)
        if b_graph is not None and local_removed:
            ecus, buses, chains = _collect_impacted(b_graph, local_removed)
            affected_ecus.update(ecus)
            affected_buses.update(buses)
            affected_chains.update(chains)

    if target_variants:
        for vid in target_variants:
            b_sliced = (
                _build_checked_graph(
                    slice_project_variant(base_project, vid), f"{base_label}:{vid}"
                )
                if vid in base_var_ids
                else None
            )
            h_sliced = (
                _build_checked_graph(
                    slice_project_variant(head_project, vid), f"{head_label}:{vid}"
                )
                if vid in head_var_ids
                else None
            )
            compare_pair(b_sliced, h_sliced, vid)
    else:
        compare_pair(base_full, head_full, "default")

    subgraph_mmd = render_diff_subgraph_mermaid(
        head_full,
        added_ids=added_set,
        modified_ids=modified_set,
        removed_ids=removed_set,
        base_graph=base_full,
        hops=2,
    )

    return DiffReport(
        base=base_label,
        head=head_label,
        variants_evaluated=target_variants or ["default"],
        added_entities=sorted(added_set),
        removed_entities=sorted(removed_set),
        modified_entities=sorted(modified_set),
        breaking_changes=all_breaking,
        has_breaking_changes=bool(all_breaking),
        requires_safety_review=bool(safety_impacted),
        safety_impacted_entities=sorted(safety_impacted),
        bus_load_deltas=bus_load_deltas,
        affected_ecus=sorted(affected_ecus),
        affected_buses=sorted(affected_buses),
        affected_chains=sorted(affected_chains),
        diff_subgraph_mermaid=subgraph_mmd,
    )


def diff_architectures(
    base_ref_or_path: str,
    head_ref_or_path: str,
    *,
    repo_dir: Path | None = None,
    variant: str | None = None,
) -> DiffReport:
    """Semantically diff two Git refs or local architecture directories."""
    with (
        _materialize_ref_or_path(base_ref_or_path, repo_dir=repo_dir) as base_dir,
        _materialize_ref_or_path(head_ref_or_path, repo_dir=repo_dir) as head_dir,
    ):
        base_proj = load_project(base_dir)
        head_proj = load_project(head_dir)
        return diff_projects(
            base_proj,
            head_proj,
            base_label=base_ref_or_path,
            head_label=head_ref_or_path,
            variant=variant,
        )


def render_diff_markdown(report: DiffReport) -> str:
    """Render a GitHub PR-ready Markdown impact report with Mermaid diff subgraph."""
    breaking_status = "YES (approval required)" if report.has_breaking_changes else "None"
    safety_status = "YES" if report.requires_safety_review else "No"
    n_add = len(report.added_entities)
    n_mod = len(report.modified_entities)
    n_rem = len(report.removed_entities)
    lines: list[str] = [
        f"## Arction Architecture Diff (`{report.base}` -> `{report.head}`)",
        "",
        f"- **Variants Evaluated:** {', '.join(f'`{v}`' for v in report.variants_evaluated)}",
        f"- **Breaking Changes:** {breaking_status}",
        f"- **Safety Review Required (ASIL != QM touched):** {safety_status}",
        f"- **Changed Entities:** +{n_add} added / ~{n_mod} modified / -{n_rem} removed",
        "",
    ]

    if report.requires_safety_review:
        lines.append("### Safety-Relevant Entities Modified (ISO 26262 Review Required)")
        for eid in report.safety_impacted_entities:
            lines.append(f"- `{eid}`")
        lines.append("")

    if report.breaking_changes:
        lines.append("### Breaking Interface Changes")
        lines.append("| Kind | Entity | Reason |")
        lines.append("| :--- | :--- | :--- |")
        for bc in report.breaking_changes:
            lines.append(f"| `{bc.kind}` | `{bc.entity_id}` | {bc.reason} |")
        lines.append("")

    lines.append("### Per-Variant Bus Load Deltas")
    if report.bus_load_deltas:
        lines.append("| Variant | Bus | Base Load | Head Load | Delta |")
        lines.append("| :--- | :--- | ---: | ---: | ---: |")
        for bl in report.bus_load_deltas:
            sign = "+" if bl.delta_pct > 0 else ""
            lines.append(
                f"| `{bl.variant}` | `{bl.bus_id}` ({bl.bus_name}) | "
                f"{bl.base_load_pct:.2f}% | {bl.head_load_pct:.2f}% | {sign}{bl.delta_pct:.2f}% |"
            )
    else:
        lines.append("_No CAN/CAN-FD/LIN buses evaluated._")
    lines.append("")

    lines.append("### Impact Summary")
    lines.append(
        "- **Affected ECUs:** "
        + (", ".join(f"`{e}`" for e in report.affected_ecus) or "_none_")
    )
    lines.append(
        "- **Affected Buses:** "
        + (", ".join(f"`{b}`" for b in report.affected_buses) or "_none_")
    )
    lines.append(
        "- **Affected Functional Chains:** "
        + (", ".join(f"`{c}`" for c in report.affected_chains) or "_none_")
    )
    lines.append("")

    if report.diff_subgraph_mermaid:
        lines.append("### Impacted Subgraph Diff (2-Hop Neighborhood)")
        lines.append("```mermaid")
        lines.append(report.diff_subgraph_mermaid.rstrip())
        lines.append("```")
        lines.append("")

    return "\n".join(lines).rstrip() + "\n"
