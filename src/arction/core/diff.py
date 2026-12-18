"""Semantic architecture diff, breaking-change detection, and safety impact analysis."""

from __future__ import annotations

import io
import subprocess
import sys
import tarfile
import tempfile
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any

from pydantic import BaseModel, Field

from arction.analysis.safety import SafetyScopeComparison, compare_safety_reports
from arction.core.graph import ArchitectureGraph, build_graph
from arction.core.loader import LoadedProject, load_project
from arction.core.slicer import slice_project_variant
from arction.schema.common import ASIL
from arction.schema.interfaces import Frame, ServiceInterface, Signal


class BreakingChange(BaseModel):
    """Detected backward-incompatible interface mutation."""

    kind: str
    entity_id: str
    variant: str | None = None
    variants: list[str] = Field(default_factory=list)
    reason: str


class DiffDRCFinding(BaseModel):
    """Serialized DRC finding included in PR review diff reports."""

    variant: str
    severity: str
    rule_id: str
    entity_id: str | None = None
    location: str = "-"
    message: str


class BusLoadDelta(BaseModel):
    """Per-variant, per-bus utilization change between base and head."""

    variant: str
    bus_id: str
    bus_name: str
    base_load_pct: float
    head_load_pct: float
    delta_pct: float


class LatencyDelta(BaseModel):
    """Per-variant, per-chain WCRT latency delta between base and head."""

    variant: str
    chain_id: str
    budget_ms: float
    base_wcrt_ms: float | None = None
    head_wcrt_ms: float | None = None
    delta_ms: float | None = None
    removed: bool = False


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
    drc_findings: list[DiffDRCFinding] = Field(default_factory=list)
    has_drc_errors: bool = False
    bus_load_deltas: list[BusLoadDelta] = Field(default_factory=list)
    latency_deltas: list[LatencyDelta] = Field(default_factory=list)
    new_single_point_faults: list[str] = Field(default_factory=list)
    safety_comparison: dict[str, SafetyScopeComparison] = Field(default_factory=dict)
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
    return Path(proc.stdout.strip()).resolve()


def _safe_tar_extract(tar: tarfile.TarFile, dest: Path) -> None:
    """Extract tar archive safely across Python 3.11.0+ (uses data filter on >= 3.11.4)."""
    if sys.version_info >= (3, 11, 4):
        tar.extractall(path=dest, filter="data")
    else:
        resolved_dest = dest.resolve()
        for member in tar.getmembers():
            if member.issym() or member.islnk():
                raise RuntimeError(f"Unsafe tar link entry '{member.name}'")
            member_path = (dest / member.name).resolve()
            if not member_path.is_relative_to(resolved_dest):
                raise RuntimeError(f"Unsafe tar path '{member.name}'")
        tar.extractall(path=dest)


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

    if ref_or_path.startswith("-"):
        raise ValueError(f"Invalid Git ref '{ref_or_path}': refs must not start with '-'")

    anchor = (repo_dir or Path.cwd()).resolve()
    git_root = _resolve_git_top_level(anchor)
    rel_subpath = anchor.relative_to(git_root).as_posix()

    # Validate & resolve ref safely to a tree SHA before invoking git archive
    rev_proc = subprocess.run(
        [
            "git",
            "-C",
            str(git_root),
            "rev-parse",
            "--verify",
            "--end-of-options",
            f"{ref_or_path}^{{tree}}",
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    if rev_proc.returncode != 0:
        if candidate.is_dir():
            yield candidate.resolve()
            return
        raise RuntimeError(
            f"Failed to resolve Git ref '{ref_or_path}': {rev_proc.stderr.strip()}"
        )
    tree_sha = rev_proc.stdout.strip()

    cmd = ["git", "-C", str(git_root), "archive", "--format=tar", tree_sha]
    if rel_subpath and rel_subpath != ".":
        cmd.extend(["--", rel_subpath])

    proc = subprocess.run(cmd, capture_output=True, check=False)
    if proc.returncode != 0:
        stderr = proc.stderr.decode("utf-8", errors="replace").strip()
        raise RuntimeError(f"Failed to materialize Git ref '{ref_or_path}': {stderr}")

    with tempfile.TemporaryDirectory(prefix="arction-diff-") as tmp:
        tmp_path = Path(tmp)
        with tarfile.open(fileobj=io.BytesIO(proc.stdout), mode="r:") as tar:
            _safe_tar_extract(tar, tmp_path)
        target = tmp_path / rel_subpath if (rel_subpath and rel_subpath != ".") else tmp_path
        yield target


def _entity_snapshots(graph: ArchitectureGraph) -> dict[str, tuple[dict[str, Any], ASIL]]:
    """Return canonical serialized snapshots and effective ASIL (including indirect safety)."""
    snaps: dict[str, tuple[dict[str, Any], ASIL]] = {}
    for collection in (graph.features, graph.variants, graph.constraints):
        for key, definition in collection.items():
            snaps[key] = (definition.model_dump(mode="json"), ASIL.QM)
    for key, _, evidence in graph.safety_records():
        # Match the conservative FMEA review fallback for safety records with no
        # assigned integrity level. This never writes a default ASIL into the model.
        level = (
            getattr(evidence, "asil", None)
            or getattr(evidence, "approved_asil", None)
            or getattr(evidence, "required_asil", None)
            or getattr(evidence, "original_asil", None)
            or ASIL.ASIL_A
        )
        snaps[key] = (evidence.model_dump(mode="json"), level)
    for req in graph.requirements.values():
        snaps[req.id] = (req.model_dump(mode="json"), req.asil)
    for fn in graph.functions.values():
        snaps[fn.id] = (fn.model_dump(mode="json"), fn.asil)
    for comp in graph.components.values():
        snaps[comp.id] = (comp.model_dump(mode="json"), comp.asil)
    for chain in graph.chains.values():
        snaps[chain.id] = (chain.model_dump(mode="json"), chain.asil)
    for sm in graph.state_machines.values():
        eff = sm.asil
        for st in sm.states:
            for cid in st.active_chains:
                linked_chain = graph.chains.get(cid)
                if linked_chain is not None:
                    eff = max(eff, linked_chain.asil)
        snaps[sm.id] = (sm.model_dump(mode="json"), eff)
    for seq in graph.sequences.values():
        eff = seq.asil
        if seq.chain_ref is not None and seq.chain_ref in graph.chains:
            eff = max(eff, graph.chains[seq.chain_ref].asil)
        snaps[seq.id] = (seq.model_dump(mode="json"), eff)
    for tc in graph.timing_constraints.values():
        eff = tc.asil
        if tc.chain_ref is not None and tc.chain_ref in graph.chains:
            eff = max(eff, graph.chains[tc.chain_ref].asil)
        snaps[tc.id] = (tc.model_dump(mode="json"), eff)
    for sig in graph.signals.values():
        snaps[sig.id] = (sig.model_dump(mode="json"), sig.asil)
    for frm in graph.frames.values():
        eff = frm.asil
        for m in frm.signals:
            mapped_sig = graph.signals.get(m.signal_ref)
            if mapped_sig is not None:
                eff = max(eff, mapped_sig.asil)
        snaps[frm.id] = (frm.model_dump(mode="json"), eff)
    for svc in graph.services.values():
        snaps[svc.id] = (svc.model_dump(mode="json"), svc.asil)
    for did in graph.dids.values():
        snaps[did.id] = (did.model_dump(mode="json"), did.asil)
    for dtc in graph.dtcs.values():
        snaps[dtc.id] = (dtc.model_dump(mode="json"), dtc.asil)
    for ecu in graph.ecus.values():
        eff_asil = max(ecu.asil, ecu.asil_capability)
        snaps[ecu.id] = (ecu.model_dump(mode="json"), eff_asil)
    for link in graph.ethernet_links.values():
        snaps[link.id] = (link.model_dump(mode="json"), link.asil)
    for bus in graph.buses.values():
        eff = bus.asil
        for bind in graph.frame_bindings_by_bus.get(bus.id, []):
            if bind.frame_binding is not None and bind.frame_binding.frame_ref in snaps:
                eff = max(eff, snaps[bind.frame_binding.frame_ref][1])
        for bind in graph.service_bindings_by_bus.get(bus.id, []):
            if bind.service_binding is not None and bind.service_binding.service_ref in snaps:
                eff = max(eff, snaps[bind.service_binding.service_ref][1])
        snaps[bus.id] = (bus.model_dump(mode="json"), eff)
    for pdom in graph.power_domains.values():
        eff = pdom.asil
        ch_ids = {ch.id for ch in pdom.channels}
        for ch in pdom.channels:
            eff = max(eff, ch.asil)
        for ecu in graph.ecus.values():
            if (ecu.power_in is not None and ecu.power_in.source_ref in ch_ids) or (
                ecu.power_in_redundant is not None
                and ecu.power_in_redundant.source_ref in ch_ids
            ):
                eff = max(eff, ecu.asil, ecu.asil_capability)
        snaps[pdom.id] = (pdom.model_dump(mode="json"), eff)
    for hrn in graph.harnesses.values():
        eff = hrn.asil
        for w in hrn.wires:
            if w.bus_ref is not None and w.bus_ref in snaps:
                eff = max(eff, snaps[w.bus_ref][1])
            if w.fuse_ref is not None:
                pdom_id = graph.fuse_to_domain.get(w.fuse_ref)
                if pdom_id is not None and pdom_id in snaps:
                    eff = max(eff, snaps[pdom_id][1])
            for ep in (w.from_end, w.to_end):
                ecu_ref = getattr(ep, "ecu_ref", None)
                if ecu_ref is not None and ecu_ref in snaps:
                    eff = max(eff, snaps[ecu_ref][1])
        snaps[hrn.id] = (hrn.model_dump(mode="json"), eff)
    for alloc in graph.allocations.values():
        eff_asil = alloc.asil
        if alloc.partition_asil is not None:
            eff_asil = max(eff_asil, alloc.partition_asil)
        alloc_comp = graph.components.get(alloc.component_ref)
        if alloc_comp is not None:
            eff_asil = max(eff_asil, alloc_comp.asil)
        snaps[alloc.id] = (alloc.model_dump(mode="json"), eff_asil)
    for bind in graph.comm_bindings.values():
        eff = bind.asil
        if bind.frame_binding is not None and bind.frame_binding.frame_ref in snaps:
            eff = max(eff, snaps[bind.frame_binding.frame_ref][1])
        elif bind.service_binding is not None and bind.service_binding.service_ref in snaps:
            eff = max(eff, snaps[bind.service_binding.service_ref][1])
        snaps[bind.id] = (bind.model_dump(mode="json"), eff)
    for route in graph.routings.values():
        eff = route.asil
        if route.signal_ref is not None and route.signal_ref in snaps:
            eff = max(eff, snaps[route.signal_ref][1])
        if route.frame_ref is not None and route.frame_ref in snaps:
            eff = max(eff, snaps[route.frame_ref][1])
        if route.target_frame_ref is not None and route.target_frame_ref in snaps:
            eff = max(eff, snaps[route.target_frame_ref][1])
        snaps[route.id] = (route.model_dump(mode="json"), eff)
    for pinout in graph.pinouts.values():
        eff = pinout.asil
        if pinout.logical_ref.startswith("bus:") and pinout.logical_ref in snaps:
            eff = max(eff, snaps[pinout.logical_ref][1])
        elif pinout.logical_ref.startswith("comp:"):
            comp_id = pinout.logical_ref.split(".in.", 1)[0].split(".out.", 1)[0]
            if comp_id in snaps:
                eff = max(eff, snaps[comp_id][1])
        snaps[pinout.id] = (pinout.model_dump(mode="json"), eff)
    for io_alloc in graph.io_allocations.values():
        eff = io_alloc.asil
        comp_id = io_alloc.port_ref.split(".in.", 1)[0].split(".out.", 1)[0]
        if comp_id in snaps:
            eff = max(eff, snaps[comp_id][1])
        if io_alloc.ecu_ref in snaps:
            eff = max(eff, snaps[io_alloc.ecu_ref][1])
        snaps[io_alloc.id] = (io_alloc.model_dump(mode="json"), eff)
    # Propagate effective ASIL to FmeaRating overlays (never blindly QM) so modifying
    # safety FMEA ratings or closing action items requires Safety Engineer review.
    for rating in graph.fmea_ratings.values():
        eff = ASIL.QM
        fm_id = rating.failure_mode_id
        if fm_id.startswith("fm:"):
            body = fm_id[3:]
            # failure_mode_id formats:
            # - fm:<kind>.<slug>::<mode_suffix> (canonical safety analysis format)
            # - fm:<entity_id>.<mode_suffix> (legacy format)
            candidates: list[str] = []
            if "::" in body:
                entity_token = body.split("::", 1)[0]
                candidates.append(entity_token)
                if "." in entity_token:
                    candidates.append(entity_token.replace(".", ":", 1))
            if "." in body:
                candidates.append(body.rsplit(".", 1)[0])
            candidates.append(body)
            matched = False
            for candidate_eid in candidates:
                if candidate_eid in snaps:
                    eff = max(eff, snaps[candidate_eid][1])
                    matched = True
                    break
                if candidate_eid in graph.fuse_to_domain:
                    pdom_id = graph.fuse_to_domain[candidate_eid]
                    if pdom_id in snaps:
                        eff = max(eff, snaps[pdom_id][1])
                        matched = True
                        break
            if not matched:
                # Fallback: any unmatched/safety-file overlay conservatively requires safety review
                eff = ASIL.ASIL_A
        else:
            eff = ASIL.ASIL_A
        snaps[rating.failure_mode_id] = (rating.model_dump(mode="json"), eff)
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
        for field_name in (
            "datatype",
            "bit_length",
            "scale",
            "offset",
            "unit",
            "values",
            "e2e_profile",
            "invalid_value",
        ):
            old_v = getattr(base_sig, field_name)
            new_v = getattr(head_sig, field_name)
            if old_v != new_v:
                changes.append(
                    BreakingChange(
                        kind="SIGNAL_MUTATED",
                        entity_id=sig_id,
                        variant=variant,
                        variants=[variant] if variant else [],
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
        if (
            base_frm.bus_type != head_frm.bus_type
            or base_frm.is_extended != head_frm.is_extended
            or base_frm.is_fd != head_frm.is_fd
        ):
            changes.append(
                BreakingChange(
                    kind="FRAME_FORMAT_CHANGED",
                    entity_id=frm_id,
                    variant=variant,
                    variants=[variant] if variant else [],
                    reason=(
                        f"Frame '{frm_id}' bus_type/CAN-FD/extended flag changed "
                        f"({base_frm.bus_type} -> {head_frm.bus_type})"
                    ),
                )
            )
        if base_frm.e2e_protection != head_frm.e2e_protection:
            changes.append(
                BreakingChange(
                    kind="FRAME_E2E_CHANGED",
                    entity_id=frm_id,
                    variant=variant,
                    variants=[variant] if variant else [],
                    reason=f"Frame '{frm_id}' e2e_protection contract changed",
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
        elif head_frm.dlc > base_frm.dlc:
            changes.append(
                BreakingChange(
                    kind="FRAME_DLC_GROWN",
                    entity_id=frm_id,
                    variant=variant,
                    reason=f"Frame '{frm_id}' DLC grew: {base_frm.dlc} -> {head_frm.dlc}",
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
        def _canonical_svc_contract(svc: ServiceInterface) -> dict[str, Any]:
            def _strip_param(p: Any) -> dict[str, Any]:
                return {"name": p.name, "type": p.type}

            return {
                "datatypes": [
                    {
                        "name": d.name,
                        "kind": d.kind,
                        "fields": [_strip_param(f) for f in d.fields],
                        "element_type": d.element_type,
                        "values": d.values,
                    }
                    for d in sorted(svc.datatypes, key=lambda x: x.name)
                ],
                "methods": [
                    {
                        "name": m.name,
                        "method_id": m.method_id,
                        "fire_and_forget": m.fire_and_forget,
                        "inputs": [_strip_param(p) for p in m.inputs],
                        "outputs": [_strip_param(p) for p in m.outputs],
                    }
                    for m in sorted(svc.methods, key=lambda x: (x.method_id, x.name))
                ],
                "events": [
                    {
                        "name": e.name,
                        "event_id": e.event_id,
                        "eventgroup_id": e.eventgroup_id,
                        "payload": [_strip_param(p) for p in e.payload],
                    }
                    for e in sorted(svc.events, key=lambda x: (x.event_id, x.name))
                ],
                "fields": [
                    {
                        "name": f.name,
                        "type": f.type,
                        "has_getter": f.has_getter,
                        "has_setter": f.has_setter,
                        "has_notifier": f.has_notifier,
                    }
                    for f in sorted(svc.fields, key=lambda x: x.name)
                ],
            }

        if (
            _canonical_svc_contract(base_svc) != _canonical_svc_contract(head_svc)
            and head_svc.major_version <= base_svc.major_version
        ):
            changes.append(
                BreakingChange(
                    kind="SERVICE_MAJOR_VERSION_UNBUMPED",
                    entity_id=svc_id,
                    variant=variant,
                    variants=[variant] if variant else [],
                    reason=(
                        f"Service '{svc_id}' payload/methods changed without bumping "
                        f"major_version ({base_svc.major_version} -> {head_svc.major_version})"
                    ),
                )
            )

    # 4. Communication Bindings (transport endpoint / bus / sender changes & deletions)
    for bind_id, base_bind in sorted(base_graph.comm_bindings.items()):
        head_bind = head_graph.comm_bindings.get(bind_id)
        if head_bind is None:
            changes.append(
                BreakingChange(
                    kind="BINDING_DELETED",
                    entity_id=bind_id,
                    variant=variant,
                    variants=[variant] if variant else [],
                    reason=f"CommunicationBinding '{bind_id}' was deleted",
                )
            )
            continue
        if base_bind.frame_binding is not None and head_bind.frame_binding is not None:
            bfb = base_bind.frame_binding
            hfb = head_bind.frame_binding
            if (
                bfb.frame_ref != hfb.frame_ref
                or bfb.bus_ref != hfb.bus_ref
                or bfb.tx_ecu_ref != hfb.tx_ecu_ref
            ):
                changes.append(
                    BreakingChange(
                        kind="FRAME_BINDING_CHANGED",
                        entity_id=bind_id,
                        variant=variant,
                        variants=[variant] if variant else [],
                        reason=(
                            f"FrameBinding '{bind_id}' frame/bus/sender changed: "
                            f"({bfb.frame_ref}, {bfb.bus_ref}, {bfb.tx_ecu_ref}) -> "
                            f"({hfb.frame_ref}, {hfb.bus_ref}, {hfb.tx_ecu_ref})"
                        ),
                    )
                )
            removed_rx = sorted(set(bfb.rx_ecu_refs) - set(hfb.rx_ecu_refs))
            if removed_rx:
                changes.append(
                    BreakingChange(
                        kind="FRAME_BINDING_RX_REMOVED",
                        entity_id=bind_id,
                        variant=variant,
                        variants=[variant] if variant else [],
                        reason=(
                            f"FrameBinding '{bind_id}' removed receiver ECU(s): "
                            f"{', '.join(removed_rx)}"
                        ),
                    )
                )
        elif base_bind.service_binding is not None and head_bind.service_binding is not None:
            bsb = base_bind.service_binding
            hsb = head_bind.service_binding
            if bsb.service_ref != hsb.service_ref:
                changes.append(
                    BreakingChange(
                        kind="SERVICE_BINDING_CHANGED",
                        entity_id=bind_id,
                        variant=variant,
                        variants=[variant] if variant else [],
                        reason=(
                            f"ServiceBinding '{bind_id}' service_ref changed: "
                            f"{bsb.service_ref} -> {hsb.service_ref}"
                        ),
                    )
                )
            removed_cons = sorted(set(bsb.consumer_ecu_refs) - set(hsb.consumer_ecu_refs))
            if removed_cons:
                changes.append(
                    BreakingChange(
                        kind="SERVICE_BINDING_CONSUMER_REMOVED",
                        entity_id=bind_id,
                        variant=variant,
                        variants=[variant] if variant else [],
                        reason=(
                            f"ServiceBinding '{bind_id}' removed consumer ECU(s): "
                            f"{', '.join(removed_cons)}"
                        ),
                    )
                )
            if (
                bsb.bus_ref != hsb.bus_ref
                or bsb.provider_ecu_ref != hsb.provider_ecu_ref
                or bsb.vlan_id != hsb.vlan_id
                or bsb.protocol != hsb.protocol
                or bsb.port != hsb.port
                or bsb.multicast_ip != hsb.multicast_ip
            ):
                changes.append(
                    BreakingChange(
                        kind="SERVICE_BINDING_CHANGED",
                        entity_id=bind_id,
                        variant=variant,
                        variants=[variant] if variant else [],
                        reason=(
                            f"ServiceBinding '{bind_id}' transport endpoint changed "
                            f"(VLAN {bsb.vlan_id} {bsb.protocol}:{bsb.port} -> "
                            f"VLAN {hsb.vlan_id} {hsb.protocol}:{hsb.port})"
                        ),
                    )
                )

    # 6. Behavioral & timing contracts
    for sm_id, base_sm in sorted(base_graph.state_machines.items()):
        head_sm = head_graph.state_machines.get(sm_id)
        if head_sm is None:
            changes.append(
                BreakingChange(
                    kind="STATE_MACHINE_DELETED",
                    entity_id=sm_id,
                    variant=variant,
                    variants=[variant] if variant else [],
                    reason=f"StateMachine '{sm_id}' was deleted",
                )
            )
            continue
        head_state_names = {s.name for s in head_sm.states}
        for st in base_sm.states:
            if st.name not in head_state_names:
                changes.append(
                    BreakingChange(
                        kind="STATE_DELETED",
                        entity_id=sm_id,
                        variant=variant,
                        variants=[variant] if variant else [],
                        reason=f"State '{st.name}' removed from StateMachine '{sm_id}'",
                    )
                )

    for seq_id in sorted(base_graph.sequences):
        if seq_id not in head_graph.sequences:
            changes.append(
                BreakingChange(
                    kind="SEQUENCE_DELETED",
                    entity_id=seq_id,
                    variant=variant,
                    variants=[variant] if variant else [],
                    reason=f"Sequence '{seq_id}' was deleted",
                )
            )

    for tc_id, base_tc in sorted(base_graph.timing_constraints.items()):
        head_tc = head_graph.timing_constraints.get(tc_id)
        if head_tc is None:
            continue
        if head_tc.max_ms < base_tc.max_ms:
            changes.append(
                BreakingChange(
                    kind="TIMING_CONSTRAINT_TIGHTENED",
                    entity_id=tc_id,
                    variant=variant,
                    variants=[variant] if variant else [],
                    reason=(
                        f"TimingConstraint '{tc_id}' max_ms tightened: "
                        f"{base_tc.max_ms:g}ms -> {head_tc.max_ms:g}ms"
                    ),
                )
            )

    # 5. UDS Diagnostics (DIDs & DTCs)
    for did_id, base_did in sorted(base_graph.dids.items()):
        head_did = head_graph.dids.get(did_id)
        if head_did is None:
            changes.append(
                BreakingChange(
                    kind="DID_DELETED",
                    entity_id=did_id,
                    variant=variant,
                    variants=[variant] if variant else [],
                    reason=f"DiagnosticDid '{did_id}' (0x{base_did.did:04X}) was deleted",
                )
            )
        elif (
            base_did.did != head_did.did
            or base_did.data_length_bytes != head_did.data_length_bytes
            or base_did.access != head_did.access
            or base_did.security_level != head_did.security_level
        ):
            changes.append(
                BreakingChange(
                    kind="DID_CONTRACT_CHANGED",
                    entity_id=did_id,
                    variant=variant,
                    variants=[variant] if variant else [],
                    reason=(
                        f"DiagnosticDid '{did_id}' contract changed: "
                        f"0x{base_did.did:04X}/{base_did.data_length_bytes}B/{base_did.access} -> "
                        f"0x{head_did.did:04X}/{head_did.data_length_bytes}B/{head_did.access}"
                    ),
                )
            )

    for dtc_id, base_dtc in sorted(base_graph.dtcs.items()):
        head_dtc = head_graph.dtcs.get(dtc_id)
        if head_dtc is None:
            changes.append(
                BreakingChange(
                    kind="DTC_DELETED",
                    entity_id=dtc_id,
                    variant=variant,
                    variants=[variant] if variant else [],
                    reason=f"DiagnosticDtc '{dtc_id}' ({base_dtc.dtc_code}) was deleted",
                )
            )
        elif base_dtc.dtc_code.upper() != head_dtc.dtc_code.upper():
            changes.append(
                BreakingChange(
                    kind="DTC_CODE_CHANGED",
                    entity_id=dtc_id,
                    variant=variant,
                    variants=[variant] if variant else [],
                    reason=(
                        f"DiagnosticDtc '{dtc_id}' code changed: "
                        f"{base_dtc.dtc_code} -> {head_dtc.dtc_code}"
                    ),
                )
            )

    return changes


def _build_checked_graph(
    project: LoadedProject,
    label: str,
    *,
    enforce_slot_uniqueness: bool = True,
) -> ArchitectureGraph:
    graph, diags = build_graph(project, enforce_slot_uniqueness=enforce_slot_uniqueness)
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
            src_comp = step.from_port.split(".out.", 1)[0].split(".in.", 1)[0]
            dst_comp = step.to_port.split(".in.", 1)[0].split(".out.", 1)[0]
            if step.interface in visited or src_comp in visited or dst_comp in visited:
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
    include_drc: bool = False,
    allow_plugins: bool = False,
) -> DiffReport:
    """Semantically diff two LoadedProjects with per-variant bus-load calculation."""
    # Imported lazily: arction.drc depends on arction.core (cycle at import time).
    from arction.drc import Severity, create_default_engine
    from arction.drc.network import compute_bus_loads
    from arction.exporters.diagram import render_diff_subgraph_mermaid

    base_var_ids = {v.id for v in base_project.variants}
    head_var_ids = {v.id for v in head_project.variants}
    all_var_ids = base_var_ids | head_var_ids

    if variant is not None and variant not in all_var_ids:
        available = ", ".join(sorted(all_var_ids)) or "(none)"
        raise ValueError(f"Unknown variant '{variant}' (declared: {available})")

    base_full = _build_checked_graph(
        base_project, base_label, enforce_slot_uniqueness=not bool(base_var_ids)
    )
    head_full = _build_checked_graph(
        head_project, head_label, enforce_slot_uniqueness=not bool(head_var_ids)
    )

    target_variants = [variant] if variant is not None else sorted(all_var_ids)

    added_set: set[str] = set()
    removed_set: set[str] = set()
    modified_set: set[str] = set()
    safety_impacted: set[str] = set()
    if base_project.config.drc.severity_overrides != head_project.config.drc.severity_overrides:
        safety_impacted.add("arction.yaml:drc.severity_overrides")

    all_breaking: list[BreakingChange] = []
    breaking_by_key: dict[tuple[str, str, str], BreakingChange] = {}
    drc_findings: list[DiffDRCFinding] = []
    has_drc_errors = False
    bus_load_deltas: list[BusLoadDelta] = []
    latency_deltas: list[LatencyDelta] = []
    new_spfs: set[str] = set()
    safety_comparisons: dict[str, SafetyScopeComparison] = {}
    affected_ecus: set[str] = set()
    affected_buses: set[str] = set()
    affected_chains: set[str] = set()

    def compare_pair(
        b_graph: ArchitectureGraph | None,
        h_graph: ArchitectureGraph | None,
        var_name: str,
    ) -> None:
        nonlocal has_drc_errors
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
                existing = breaking_by_key.get(dedup_key)
                if existing is None:
                    if not bc.variants and var_name:
                        bc = bc.model_copy(update={"variants": [var_name]})
                    breaking_by_key[dedup_key] = bc
                    all_breaking.append(bc)
                elif var_name and var_name not in existing.variants:
                    existing.variants.append(var_name)

        if include_drc and h_graph is not None:
            engine = create_default_engine(h_graph.config, plugins=allow_plugins)
            for finding in engine.run(h_graph):
                if finding.severity == Severity.ERROR:
                    has_drc_errors = True
                drc_findings.append(
                    DiffDRCFinding(
                        variant=var_name,
                        severity=finding.severity.value,
                        rule_id=finding.rule_id,
                        entity_id=finding.entity_id,
                        location=finding.location.format() if finding.location else "-",
                        message=finding.message,
                    )
                )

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

        # WCRT latency deltas + new single-point faults (ASIL >= B)
        from arction.analysis.latency import analyze_latency
        from arction.analysis.safety import analyze_safety

        b_lat = (
            {c.chain_id: c for c in analyze_latency(b_graph, variant=var_name).chains}
            if b_graph is not None
            else {}
        )
        h_lat = (
            {c.chain_id: c for c in analyze_latency(h_graph, variant=var_name).chains}
            if h_graph is not None
            else {}
        )
        for cid in sorted(set(b_lat) | set(h_lat)):
            b_c = b_lat.get(cid)
            h_c = h_lat.get(cid)
            b_w = b_c.wcrt_ms if b_c else None
            h_w = h_c.wcrt_ms if h_c else None
            if b_w != h_w:
                delta_w = round(h_w - b_w, 3) if (b_w is not None and h_w is not None) else None
                latency_deltas.append(
                    LatencyDelta(
                        variant=var_name,
                        chain_id=cid,
                        budget_ms=(
                            h_c.budget_ms if h_c is not None else (b_c.budget_ms if b_c else 0.0)
                        ),
                        base_wcrt_ms=b_w,
                        head_wcrt_ms=h_w,
                        delta_ms=delta_w,
                        removed=(h_c is None),
                    )
                )

        if h_graph is not None and (local_added or local_modified or local_removed):
            b_safety = (
                analyze_safety(
                    b_graph, variant=var_name, include_unaffected=False, fta_safety_only=True
                )
                if b_graph is not None
                else None
            )
            h_safety = analyze_safety(
                h_graph, variant=var_name, include_unaffected=False, fta_safety_only=True
            )
            b_spf_set = (
                {f"{s.chain_id}::{s.failure_mode_id}" for s in b_safety.single_point_faults}
                if b_safety is not None
                else set()
            )
            h_spf_set = {
                f"{s.chain_id}::{s.failure_mode_id}" for s in h_safety.single_point_faults
            }
            new_spfs.update(h_spf_set - b_spf_set)
            if b_safety is not None:
                safety_comparisons[var_name] = compare_safety_reports(b_safety, h_safety)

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

    # Entities moved between trims appear in both added_set and removed_set -> classify as modified
    reassigned = added_set & removed_set
    if reassigned:
        added_set -= reassigned
        removed_set -= reassigned
        modified_set |= reassigned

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
        drc_findings=drc_findings,
        has_drc_errors=has_drc_errors,
        bus_load_deltas=bus_load_deltas,
        latency_deltas=latency_deltas,
        new_single_point_faults=sorted(new_spfs),
        safety_comparison=safety_comparisons,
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
    include_drc: bool = False,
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
            include_drc=include_drc,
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
        lines.append("| Kind | Entity | Variants | Reason |")
        lines.append("| :--- | :--- | :--- | :--- |")
        for bc in report.breaking_changes:
            v_str = ", ".join(bc.variants) if bc.variants else (bc.variant or "-")
            reason_esc = bc.reason.replace("|", "\\|").replace("\n", " ")
            lines.append(f"| `{bc.kind}` | `{bc.entity_id}` | `{v_str}` | {reason_esc} |")
        lines.append("")

    if report.drc_findings:
        lines.append("### Automotive DRC Findings")
        lines.append("| Variant | Severity | Rule | Location | Message |")
        lines.append("| :--- | :--- | :--- | :--- | :--- |")
        for f in report.drc_findings:
            msg_esc = f.message.replace("|", "\\|").replace("\n", " ")
            lines.append(
                f"| `{f.variant}` | **{f.severity}** | `{f.rule_id}` | `{f.location}` | {msg_esc} |"
            )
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

    if report.latency_deltas:
        lines.append("### WCRT E2E Latency Deltas")
        lines.append("| Variant | Chain | Budget (ms) | Base WCRT (ms) | Head WCRT (ms) | Delta |")
        lines.append("| :--- | :--- | ---: | ---: | ---: | ---: |")
        for ld in report.latency_deltas:
            b_s = f"{ld.base_wcrt_ms:.3f}" if ld.base_wcrt_ms is not None else "-"
            if ld.removed:
                h_s = "REMOVED"
            elif ld.head_wcrt_ms is not None:
                h_s = f"{ld.head_wcrt_ms:.3f}"
            else:
                h_s = "UNBOUNDED"
            d_s = f"{ld.delta_ms:+.3f}ms" if ld.delta_ms is not None else "-"
            lines.append(
                f"| `{ld.variant}` | `{ld.chain_id}` | {ld.budget_ms:g} | {b_s} | {h_s} | {d_s} |"
            )
        lines.append("")

    if report.safety_comparison:
        lines.append("### Structural Single-Point Fault Comparison (Scope-Aware)")
        lines.append(
            "_Note: Structural single-point record deltas only; never interpret as quantitative "
            "ISO 26262 Diagnostic Coverage (DC), SPFM, LFM, or PMHF._"
        )
        lines.append(
            "| Variant | Scope | Base (ASIL B-D) | Head (ASIL B-D) | Same-Scope Delta "
            "| Added Chains SPF | Unique Failure Modes |"
        )
        lines.append("| :--- | :--- | ---: | ---: | ---: | ---: | :--- |")
        for vid, comp in sorted(report.safety_comparison.items()):
            bd = comp.asil_b_to_d
            lines.append(
                f"| `{vid}` | {len(comp.same_scope_chains)} shared / "
                f"+{len(comp.added_scope_chains)} added | {bd.base_total} | {bd.head_total} "
                f"| {bd.same_scope_base} -> {bd.same_scope_head} ({bd.same_scope_delta:+d}) "
                f"| +{bd.added_scope_count} | {comp.unique_failure_modes_base} -> "
                f"{comp.unique_failure_modes_head} ({comp.unique_failure_modes_delta:+d}) |"
            )
        lines.append("")

    if report.new_single_point_faults:
        lines.append("### New Single-Point Faults Introduced (ASIL >= ASIL_B)")
        for spf in report.new_single_point_faults[:20]:
            lines.append(f"- `{spf}`")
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
