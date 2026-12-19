"""Recursive layer-scoped YAML loader with line tracking and per-layer JSON Schema export."""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from pydantic import BaseModel, ValidationError
from ruamel.yaml import YAML
from ruamel.yaml.comments import CommentedMap, CommentedSeq
from ruamel.yaml.error import YAMLError

from arction.schema.architecture_resources import IOAllocation
from arction.schema.behavior import Sequence, StateMachine, TimingConstraint
from arction.schema.common import SourceLocation
from arction.schema.deployment import (
    SCHEMA_1_5_DEPLOYMENT_COLLECTIONS,
    CommunicationBinding,
    DeploymentFile,
    DiagnosticPath,
    EthernetFlow,
    PinoutMapping,
    ServiceEndpoint,
    ServiceInstance,
    SignalRouting,
    SoftwareAllocation,
)
from arction.schema.functional import Function, FunctionalChain, FunctionalFile, LogicalComponent
from arction.schema.harness import Harness
from arction.schema.interfaces import (
    SCHEMA_1_5_INTERFACE_COLLECTIONS,
    DiagnosticDid,
    DiagnosticDtc,
    DiagnosticService,
    Frame,
    InterfacesFile,
    Pdu,
    ServiceInterface,
    Signal,
)
from arction.schema.project import (
    DEFAULT_SCHEMA_VERSION as DEFAULT_SCHEMA_VERSION,
)
from arction.schema.project import (
    MAX_SUPPORTED_SCHEMA_VERSION as MAX_SUPPORTED_SCHEMA_VERSION,
)
from arction.schema.project import (
    NATIVE_SCHEMA_VERSIONS,
    ArctionConfig,
)
from arction.schema.project import (
    SUPPORTED_SCHEMA_VERSIONS as SUPPORTED_SCHEMA_VERSIONS,
)
from arction.schema.project import (
    is_future_schema_version as is_future_schema_version,
)
from arction.schema.project import (
    is_native_architecture_schema as is_native_architecture_schema,
)
from arction.schema.project import (
    parse_schema_version as parse_schema_version,
)
from arction.schema.project import (
    schema_at_least as schema_at_least,
)
from arction.schema.requirements import (
    SCHEMA_1_6_REQUIREMENT_FIELDS,
    RequirementsFile,
    RequirementStub,
)
from arction.schema.safety import (
    SCHEMA_1_4_FMEA_FIELDS,
    SCHEMA_1_4_SAFETY_COLLECTIONS,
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
    SafetyFile,
    SafetyGoal,
    SafetyMechanism,
    TechnicalSafetyRequirement,
    VerificationEvidence,
)
from arction.schema.security import (
    SCHEMA_1_5_SECURITY_COLLECTIONS,
    SCHEMA_1_6_SECURITY_COLLECTIONS,
    CyberAsset,
    CybersecurityGoal,
    IdpsPipeline,
    OtaCampaign,
    SecurityAccessRule,
    SecurityControl,
    SecurityDataFlow,
    SecurityFile,
    SecurityZone,
    ThreatScenario,
    TrustBoundary,
)
from arction.schema.topology import (
    ECU,
    SCHEMA_1_5_BUS_FIELDS,
    SCHEMA_1_5_ETH_PORT_FIELDS,
    SCHEMA_1_5_TOPOLOGY_COLLECTIONS,
    SCHEMA_1_6_BOM_ENTITY_FIELDS,
    SCHEMA_1_6_TOPOLOGY_COLLECTIONS,
    BomCatalogItem,
    EthernetLink,
    NetworkBus,
    NmCluster,
    PowerDomain,
    TopologyFile,
)
from arction.schema.variants import (
    FeatureConstraint,
    FeatureFlag,
    VariantsFile,
    VehicleVariant,
)


@dataclass(frozen=True)
class Diagnostic:
    """Structured error or diagnostic emitted during load or graph resolution."""

    code: str
    message: str
    location: SourceLocation | None = None
    entity_id: str | None = None

    def format(self) -> str:
        loc = f"{self.location.format()}: " if self.location else ""
        return f"[{self.code}] {loc}{self.message}"


@dataclass(frozen=True)
class LayerSpec:
    """Mapping from layer directory name to its strict Pydantic file container."""

    directory: str
    model: type[BaseModel]
    schema_filename: str
    allowed_keys: frozenset[str]


LAYER_SPECS: tuple[LayerSpec, ...] = (
    LayerSpec(
        directory="requirements",
        model=RequirementsFile,
        schema_filename="requirements.schema.json",
        allowed_keys=frozenset({"requirements"}),
    ),
    LayerSpec(
        directory="functional",
        model=FunctionalFile,
        schema_filename="functional.schema.json",
        allowed_keys=frozenset(
            {
                "functions",
                "logical_components",
                "functional_chains",
                "state_machines",
                "sequences",
                "timing_constraints",
            }
        ),
    ),
    LayerSpec(
        directory="interfaces",
        model=InterfacesFile,
        schema_filename="interfaces.schema.json",
        allowed_keys=frozenset(
            {"signals", "frames", "services", "dids", "dtcs", *SCHEMA_1_5_INTERFACE_COLLECTIONS}
        ),
    ),
    LayerSpec(
        directory="topology",
        model=TopologyFile,
        schema_filename="topology.schema.json",
        allowed_keys=frozenset(
            {
                "ecus",
                "networks",
                "ethernet_links",
                "power_domains",
                "harnesses",
                *SCHEMA_1_5_TOPOLOGY_COLLECTIONS,
                *SCHEMA_1_6_TOPOLOGY_COLLECTIONS,
            }
        ),
    ),
    LayerSpec(
        directory="deployment",
        model=DeploymentFile,
        schema_filename="deployment.schema.json",
        allowed_keys=frozenset(
            {
                "software_allocations",
                "communication_bindings",
                "signal_routings",
                "pinout_mappings",
                "io_allocations",
                *SCHEMA_1_5_DEPLOYMENT_COLLECTIONS,
            }
        ),
    ),
    LayerSpec(
        directory="variants",
        model=VariantsFile,
        schema_filename="variants.schema.json",
        allowed_keys=frozenset({"features", "variants", "constraints"}),
    ),
    LayerSpec(
        directory="safety",
        model=SafetyFile,
        schema_filename="safety.schema.json",
        allowed_keys=frozenset({"fmea_ratings", *SCHEMA_1_4_SAFETY_COLLECTIONS}),
    ),
    LayerSpec(
        directory="security",
        model=SecurityFile,
        schema_filename="security.schema.json",
        allowed_keys=frozenset(
            (*SCHEMA_1_5_SECURITY_COLLECTIONS, *SCHEMA_1_6_SECURITY_COLLECTIONS)
        ),
    ),
)

_KEY_TO_LAYER: dict[str, str] = {
    key: spec.directory for spec in LAYER_SPECS for key in spec.allowed_keys
}


@dataclass
class LoadedProject:
    """Raw parsed entities from an Arction repository prior to graph resolution."""

    root: Path
    config: ArctionConfig
    requirements: list[RequirementStub] = field(default_factory=list)
    functions: list[Function] = field(default_factory=list)
    logical_components: list[LogicalComponent] = field(default_factory=list)
    functional_chains: list[FunctionalChain] = field(default_factory=list)
    state_machines: list[StateMachine] = field(default_factory=list)
    sequences: list[Sequence] = field(default_factory=list)
    timing_constraints: list[TimingConstraint] = field(default_factory=list)
    signals: list[Signal] = field(default_factory=list)
    frames: list[Frame] = field(default_factory=list)
    pdus: list[Pdu] = field(default_factory=list)
    services: list[ServiceInterface] = field(default_factory=list)
    dids: list[DiagnosticDid] = field(default_factory=list)
    dtcs: list[DiagnosticDtc] = field(default_factory=list)
    diagnostic_services: list[DiagnosticService] = field(default_factory=list)
    ecus: list[ECU] = field(default_factory=list)
    networks: list[NetworkBus] = field(default_factory=list)
    ethernet_links: list[EthernetLink] = field(default_factory=list)
    power_domains: list[PowerDomain] = field(default_factory=list)
    harnesses: list[Harness] = field(default_factory=list)
    nm_clusters: list[NmCluster] = field(default_factory=list)
    bom_catalog: list[BomCatalogItem] = field(default_factory=list)
    software_allocations: list[SoftwareAllocation] = field(default_factory=list)
    communication_bindings: list[CommunicationBinding] = field(default_factory=list)
    signal_routings: list[SignalRouting] = field(default_factory=list)
    pinout_mappings: list[PinoutMapping] = field(default_factory=list)
    io_allocations: list[IOAllocation] = field(default_factory=list)
    service_endpoints: list[ServiceEndpoint] = field(default_factory=list)
    service_instances: list[ServiceInstance] = field(default_factory=list)
    ethernet_flows: list[EthernetFlow] = field(default_factory=list)
    diagnostic_paths: list[DiagnosticPath] = field(default_factory=list)
    features: list[FeatureFlag] = field(default_factory=list)
    variants: list[VehicleVariant] = field(default_factory=list)
    constraints: list[FeatureConstraint] = field(default_factory=list)
    fmea_ratings: list[FmeaRating] = field(default_factory=list)
    item_definitions: list[ItemDefinition] = field(default_factory=list)
    operational_scenarios: list[OperationalScenario] = field(default_factory=list)
    hazards: list[Hazard] = field(default_factory=list)
    hazardous_events: list[HazardousEvent] = field(default_factory=list)
    safety_goals: list[SafetyGoal] = field(default_factory=list)
    fsrs: list[FunctionalSafetyRequirement] = field(default_factory=list)
    tsrs: list[TechnicalSafetyRequirement] = field(default_factory=list)
    verification_evidences: list[VerificationEvidence] = field(default_factory=list)
    asil_assignments: list[AsilAssignment] = field(default_factory=list)
    asil_decompositions: list[AsilDecomposition] = field(default_factory=list)
    safety_mechanisms: list[SafetyMechanism] = field(default_factory=list)
    common_cause_groups: list[CommonCauseGroup] = field(default_factory=list)
    dfa_reviews: list[DfaReview] = field(default_factory=list)
    fmeda_entries: list[FmedaEntry] = field(default_factory=list)
    fault_scenarios: list[FaultScenario] = field(default_factory=list)
    fault_runs: list[FaultRun] = field(default_factory=list)
    # Schema 1.5 eighth layer: security/ (ISO/SAE 21434 cybersecurity & IDPS)
    security_zones: list[SecurityZone] = field(default_factory=list)
    trust_boundaries: list[TrustBoundary] = field(default_factory=list)
    access_rules: list[SecurityAccessRule] = field(default_factory=list)
    cyber_assets: list[CyberAsset] = field(default_factory=list)
    security_data_flows: list[SecurityDataFlow] = field(default_factory=list)
    threat_scenarios: list[ThreatScenario] = field(default_factory=list)
    cybersecurity_goals: list[CybersecurityGoal] = field(default_factory=list)
    security_controls: list[SecurityControl] = field(default_factory=list)
    idps_pipelines: list[IdpsPipeline] = field(default_factory=list)
    # Schema 1.6 offline OTA campaigns (ADR 0053)
    ota_campaigns: list[OtaCampaign] = field(default_factory=list)
    locations: dict[str, SourceLocation] = field(default_factory=dict)
    all_locations: dict[str, list[SourceLocation]] = field(default_factory=dict)
    errors: list[Diagnostic] = field(default_factory=list)
    future_schema_version: str | None = None
    # IDs present in the 150% model but inactive in this variant slice (set by the slicer).
    inactive_ids: frozenset[str] = frozenset()
    # Variant this LoadedProject was sliced for (None = full 150% model).
    active_variant: str | None = None
    # Unsliced 150% project this slice was cut from (reference only, never copied).
    variant_source: LoadedProject | None = field(default=None, repr=False, compare=False)

    def register_location(self, entity_id: str, loc: SourceLocation) -> None:
        self.all_locations.setdefault(entity_id, []).append(loc)
        if entity_id not in self.locations:
            self.locations[entity_id] = loc


def _extract_location(node: Any, rel_file: str, default_line: int = 1) -> SourceLocation:
    lc = getattr(node, "lc", None)
    if lc is not None and lc.line is not None:
        col = (lc.col + 1) if lc.col is not None else 1
        return SourceLocation(file=rel_file, line=lc.line + 1, column=col)
    return SourceLocation(file=rel_file, line=default_line, column=1)


def _locate_error_path(raw: Any, loc_path: tuple[int | str, ...], rel_file: str) -> SourceLocation:
    """Walk a ruamel.yaml AST along a Pydantic error loc tuple to recover file:line."""
    current = raw
    last_loc = _extract_location(raw, rel_file)
    alias_fallbacks = {
        "from_port": "from",
        "to_port": "to",
        "from_state": "from",
        "to_state": "to",
        "from_end": "from",
        "to_end": "to",
    }

    for idx, part in enumerate(loc_path):
        if isinstance(current, CommentedMap) and isinstance(part, str):
            lookup = part if part in current else alias_fallbacks.get(part)
            if lookup is not None and lookup in current:
                key_pos = current.lc.key(lookup)
                if key_pos is not None:
                    last_loc = SourceLocation(
                        file=rel_file, line=key_pos[0] + 1, column=key_pos[1] + 1
                    )
                current = current[lookup]
                continue
            # Skip Pydantic v2 discriminated-union branch tags (e.g. 'ecu_pin', 'fuse_channel')
            # when a subsequent path segment exists inside the current mapping.
            if idx + 1 < len(loc_path):
                next_part = loc_path[idx + 1]
                if isinstance(next_part, str):
                    next_lookup = (
                        next_part if next_part in current else alias_fallbacks.get(next_part)
                    )
                    if next_lookup is not None and next_lookup in current:
                        continue
            return last_loc
        if isinstance(current, CommentedSeq) and isinstance(part, int):
            if 0 <= part < len(current):
                item_pos = current.lc.item(part)
                if item_pos is not None:
                    last_loc = SourceLocation(
                        file=rel_file, line=item_pos[0] + 1, column=item_pos[1] + 1
                    )
                current = current[part]
                continue
            return last_loc
        break
    return last_loc


def _parse_yaml_file(
    path: Path, rel_file: str, content: str | None = None
) -> tuple[Any, Diagnostic | None]:
    yaml = YAML(typ="rt")
    try:
        text = content if content is not None else path.read_text(encoding="utf-8")
        data = yaml.load(text)
    except YAMLError as exc:
        mark = getattr(exc, "problem_mark", None)
        line = (mark.line + 1) if mark is not None else 1
        col = (mark.column + 1) if mark is not None else 1
        return None, Diagnostic(
            code="LOAD-YAML",
            message=f"YAML syntax error: {exc}",
            location=SourceLocation(file=rel_file, line=line, column=col),
        )
    except OSError as exc:
        return None, Diagnostic(
            code="LOAD-IO",
            message=f"Failed to read file: {exc}",
            location=SourceLocation(file=rel_file, line=1, column=1),
        )
    return data, None


def _record_list_locations(
    raw_map: Any,
    key: str,
    rel_file: str,
    project: LoadedProject,
    *,
    nested_key: str | None = None,
    nested_keys: tuple[str, ...] = (),
    id_field: str = "id",
) -> None:
    if not isinstance(raw_map, CommentedMap) or key not in raw_map:
        return
    seq = raw_map[key]
    if not isinstance(seq, CommentedSeq):
        return
    all_nested = (*((nested_key,) if nested_key else ()), *nested_keys)
    for idx, item in enumerate(seq):
        if not isinstance(item, CommentedMap):
            continue
        item_id = item.get(id_field)
        if isinstance(item_id, str):
            pos = seq.lc.item(idx)
            loc = (
                SourceLocation(file=rel_file, line=pos[0] + 1, column=pos[1] + 1)
                if pos is not None
                else _extract_location(item, rel_file)
            )
            project.register_location(item_id, loc)
        for n_key in all_nested:
            if n_key in item and isinstance(item[n_key], CommentedSeq):
                nested_seq = item[n_key]
                for n_idx, n_item in enumerate(nested_seq):
                    if isinstance(n_item, CommentedMap) and isinstance(n_item.get("id"), str):
                        n_pos = nested_seq.lc.item(n_idx)
                        n_loc = (
                            SourceLocation(file=rel_file, line=n_pos[0] + 1, column=n_pos[1] + 1)
                            if n_pos is not None
                            else _extract_location(n_item, rel_file)
                        )
                        project.register_location(n_item["id"], n_loc)


def _is_contained_non_symlink(root: Path, candidate: Path) -> bool:
    """Return True if candidate and every ancestor below root are real files/dirs inside root."""
    try:
        rel = candidate.relative_to(root)
    except ValueError:
        return False
    cur = root
    for part in rel.parts:
        cur = cur / part
        if cur.is_symlink():
            return False
    try:
        return candidate.resolve().is_relative_to(root)
    except OSError:
        return False


def load_project(root: Path, *, sources: dict[str, str] | None = None) -> LoadedProject:
    """Discover and parse an Arction repository into a LoadedProject."""
    root = root.resolve()
    config_path = root / "arction.yaml"
    errors: list[Diagnostic] = []

    fallback_name = root.name or "arction-project"
    if sources is None and config_path.is_symlink():
        dummy_config = ArctionConfig(project_name=fallback_name)
        errors.append(
            Diagnostic(
                code="LOAD-IO",
                message="Symlinked project manifest 'arction.yaml' is not supported",
                location=SourceLocation(file="arction.yaml", line=1, column=1),
            )
        )
        return LoadedProject(root=root, config=dummy_config, errors=errors)
    if not (config_path.is_file() if sources is None else "arction.yaml" in sources):
        dummy_config = ArctionConfig(project_name=fallback_name)
        errors.append(
            Diagnostic(
                code="LOAD-MANIFEST",
                message=f"Missing required project manifest 'arction.yaml' in {root}",
                location=SourceLocation(file="arction.yaml", line=1, column=1),
            )
        )
        return LoadedProject(root=root, config=dummy_config, errors=errors)

    raw_cfg, cfg_err = _parse_yaml_file(
        config_path, "arction.yaml", None if sources is None else sources["arction.yaml"]
    )
    if cfg_err is not None:
        return LoadedProject(
            root=root,
            config=ArctionConfig(project_name=fallback_name),
            errors=[cfg_err],
        )

    if not isinstance(raw_cfg, dict):
        return LoadedProject(
            root=root,
            config=ArctionConfig(project_name=fallback_name),
            errors=[
                Diagnostic(
                    code="LOAD-SCHEMA",
                    message="arction.yaml must contain a YAML mapping",
                    location=SourceLocation(file="arction.yaml", line=1, column=1),
                )
            ],
        )

    raw_schema_version = raw_cfg.get("schema_version")
    if is_future_schema_version(raw_schema_version):
        ver_str = str(raw_schema_version).strip()
        loc = _locate_error_path(raw_cfg, ("schema_version",), "arction.yaml")
        errors.append(
            Diagnostic(
                code="LOAD-FUTURE-SCHEMA",
                message=(
                    f"Project declares schema_version '{ver_str}', which is newer than the "
                    f"maximum supported version '{MAX_SUPPORTED_SCHEMA_VERSION}'. "
                    "Opened in protected read-only mode; upgrade Arction before editing or saving."
                ),
                location=loc,
                entity_id="@project",
            )
        )
        raw_name = raw_cfg.get("project_name")
        safe_name = raw_name if isinstance(raw_name, str) and raw_name.strip() else fallback_name
        return LoadedProject(
            root=root,
            config=ArctionConfig(
                project_name=safe_name,
                schema_version=MAX_SUPPORTED_SCHEMA_VERSION,
            ),
            errors=errors,
            future_schema_version=ver_str,
        )

    try:
        config = ArctionConfig.model_validate(raw_cfg)
    except ValidationError as exc:
        for err in exc.errors():
            loc = _locate_error_path(raw_cfg, err["loc"], "arction.yaml")
            field_path = ".".join(str(p) for p in err["loc"])
            errors.append(
                Diagnostic(
                    code="LOAD-SCHEMA",
                    message=f"{field_path}: {err['msg']}" if field_path else err["msg"],
                    location=loc,
                )
            )
        return LoadedProject(
            root=root,
            config=ArctionConfig(project_name=fallback_name),
            errors=errors,
        )

    project = LoadedProject(root=root, config=config)
    if "default_variant" in raw_cfg:
        project.register_location(
            "__config__.default_variant",
            _locate_error_path(raw_cfg, ("default_variant",), "arction.yaml"),
        )

    for spec in LAYER_SPECS:
        layer_dir = root / spec.directory
        if sources is None:
            if layer_dir.is_symlink():
                project.errors.append(
                    Diagnostic(
                        code="LOAD-IO",
                        message=f"Symlinked layer directory '{spec.directory}' is not supported",
                        location=SourceLocation(file=spec.directory, line=1, column=1),
                    )
                )
                continue
            if not layer_dir.is_dir():
                continue

            yaml_files = []
            for p in sorted(
                layer_dir.rglob("*"),
                key=lambda path: path.relative_to(root).as_posix(),
            ):
                if p.suffix not in {".yaml", ".yml"} or any(
                    part.startswith(".") for part in p.relative_to(layer_dir).parts
                ):
                    continue
                if not _is_contained_non_symlink(root, p):
                    project.errors.append(
                        Diagnostic(
                            code="LOAD-IO",
                            message=(
                                f"Symlinked or out-of-root source file "
                                f"'{p.relative_to(root).as_posix()}' is not supported"
                            ),
                            location=SourceLocation(
                                file=p.relative_to(root).as_posix(), line=1, column=1
                            ),
                        )
                    )
                    continue
                if p.is_file():
                    yaml_files.append(p)

        else:
            yaml_files = [
                root / name for name in sorted(sources) if name.startswith(spec.directory + "/")
            ]
        for file_path in yaml_files:
            rel_file = file_path.relative_to(root).as_posix()
            raw, parse_err = _parse_yaml_file(
                file_path, rel_file, None if sources is None else sources[rel_file]
            )
            if parse_err is not None:
                project.errors.append(parse_err)
                continue
            if raw is None:
                continue
            if not isinstance(raw, dict):
                project.errors.append(
                    Diagnostic(
                        code="LOAD-SCHEMA",
                        message="File root must be a YAML mapping",
                        location=SourceLocation(file=rel_file, line=1, column=1),
                    )
                )
                continue

            # Strictly forbid cross-layer or unknown top-level keys before Pydantic validation
            bad_keys = [k for k in raw if k not in spec.allowed_keys]
            if bad_keys:
                for bad_key in bad_keys:
                    loc = _locate_error_path(raw, (bad_key,), rel_file)
                    owner = _KEY_TO_LAYER.get(bad_key)
                    if owner:
                        msg = (
                            f"Cross-layer key '{bad_key}' is not allowed under "
                            f"'{spec.directory}/'; move it to '{owner}/'"
                        )
                        code = "LOAD-LAYER"
                    else:
                        allowed = ", ".join(sorted(spec.allowed_keys))
                        msg = (
                            f"Unknown top-level key '{bad_key}' under '{spec.directory}/' "
                            f"(allowed: {allowed})"
                        )
                        code = "LOAD-SCHEMA"
                    project.errors.append(Diagnostic(code=code, message=msg, location=loc))
                continue

            if is_native_architecture_schema(config.schema_version):
                _validate_architecture_fields(raw, rel_file, project, config.schema_version)
            if not schema_at_least(config.schema_version, "1.4"):
                _reject_schema_1_4_content(
                    raw, spec.directory, rel_file, project, config.schema_version
                )
            if not schema_at_least(config.schema_version, "1.5"):
                _reject_schema_1_5_content(
                    raw, spec.directory, rel_file, project, config.schema_version
                )
            if not schema_at_least(config.schema_version, "1.6"):
                _reject_schema_1_6_content(
                    raw, spec.directory, rel_file, project, config.schema_version
                )
            try:
                parsed = spec.model.model_validate(raw)
            except ValidationError as exc:
                for err in exc.errors():
                    loc = _locate_error_path(raw, err["loc"], rel_file)
                    field_path = ".".join(str(p) for p in err["loc"])
                    project.errors.append(
                        Diagnostic(
                            code="LOAD-SCHEMA",
                            message=f"{field_path}: {err['msg']}" if field_path else err["msg"],
                            location=loc,
                        )
                    )
                continue

            _merge_parsed_file(parsed, raw, rel_file, project)

    return project


def _merge_parsed_file(
    parsed: BaseModel,
    raw: Any,
    rel_file: str,
    project: LoadedProject,
) -> None:
    if isinstance(parsed, RequirementsFile):
        project.requirements.extend(parsed.requirements)
        _record_list_locations(raw, "requirements", rel_file, project)
    elif isinstance(parsed, FunctionalFile):
        project.functions.extend(parsed.functions)
        project.logical_components.extend(parsed.logical_components)
        project.functional_chains.extend(parsed.functional_chains)
        project.state_machines.extend(parsed.state_machines)
        project.sequences.extend(parsed.sequences)
        project.timing_constraints.extend(parsed.timing_constraints)
        _record_list_locations(raw, "functions", rel_file, project)
        _record_list_locations(raw, "logical_components", rel_file, project)
        _record_list_locations(raw, "functional_chains", rel_file, project)
        _record_list_locations(raw, "state_machines", rel_file, project)
        _record_list_locations(raw, "sequences", rel_file, project)
        _record_list_locations(raw, "timing_constraints", rel_file, project)
    elif isinstance(parsed, InterfacesFile):
        project.signals.extend(parsed.signals)
        project.frames.extend(parsed.frames)
        project.pdus.extend(parsed.pdus)
        project.services.extend(parsed.services)
        project.dids.extend(parsed.dids)
        project.dtcs.extend(parsed.dtcs)
        project.diagnostic_services.extend(parsed.diagnostic_services)
        _record_list_locations(raw, "signals", rel_file, project)
        _record_list_locations(raw, "frames", rel_file, project)
        _record_list_locations(raw, "pdus", rel_file, project)
        _record_list_locations(raw, "services", rel_file, project)
        _record_list_locations(raw, "dids", rel_file, project)
        _record_list_locations(raw, "dtcs", rel_file, project)
        _record_list_locations(raw, "diagnostic_services", rel_file, project)
    elif isinstance(parsed, TopologyFile):
        project.ecus.extend(parsed.ecus)
        project.networks.extend(parsed.networks)
        project.ethernet_links.extend(parsed.ethernet_links)
        project.power_domains.extend(parsed.power_domains)
        project.harnesses.extend(parsed.harnesses)
        project.nm_clusters.extend(parsed.nm_clusters)
        project.bom_catalog.extend(parsed.bom_catalog)
        _record_list_locations(raw, "ecus", rel_file, project, nested_key="connectors")
        _record_list_locations(raw, "networks", rel_file, project)
        _record_list_locations(raw, "ethernet_links", rel_file, project)
        _record_list_locations(raw, "power_domains", rel_file, project, nested_key="channels")
        _record_list_locations(
            raw,
            "harnesses",
            rel_file,
            project,
            nested_keys=("splices", "inline_connectors", "wires"),
        )
        _record_list_locations(raw, "nm_clusters", rel_file, project)
        _record_list_locations(raw, "bom_catalog", rel_file, project)
    elif isinstance(parsed, DeploymentFile):
        project.software_allocations.extend(parsed.software_allocations)
        project.communication_bindings.extend(parsed.communication_bindings)
        project.signal_routings.extend(parsed.signal_routings)
        project.pinout_mappings.extend(parsed.pinout_mappings)
        project.io_allocations.extend(parsed.io_allocations)
        project.service_endpoints.extend(parsed.service_endpoints)
        project.service_instances.extend(parsed.service_instances)
        project.ethernet_flows.extend(parsed.ethernet_flows)
        project.diagnostic_paths.extend(parsed.diagnostic_paths)
        _record_list_locations(raw, "io_allocations", rel_file, project)
        _record_list_locations(raw, "software_allocations", rel_file, project)
        _record_list_locations(raw, "communication_bindings", rel_file, project)
        _record_list_locations(raw, "signal_routings", rel_file, project)
        _record_list_locations(raw, "pinout_mappings", rel_file, project)
        _record_list_locations(raw, "service_endpoints", rel_file, project)
        _record_list_locations(raw, "service_instances", rel_file, project)
        _record_list_locations(raw, "ethernet_flows", rel_file, project)
        _record_list_locations(raw, "diagnostic_paths", rel_file, project)
    elif isinstance(parsed, VariantsFile):
        project.features.extend(parsed.features)
        project.variants.extend(parsed.variants)
        project.constraints.extend(parsed.constraints)
        _record_list_locations(raw, "features", rel_file, project)
        _record_list_locations(raw, "variants", rel_file, project)
        _record_list_locations(raw, "constraints", rel_file, project)
    elif isinstance(parsed, SafetyFile):
        project.fmea_ratings.extend(parsed.fmea_ratings)
        _record_list_locations(raw, "fmea_ratings", rel_file, project, id_field="failure_mode_id")
        for key in SCHEMA_1_4_SAFETY_COLLECTIONS:
            getattr(project, key).extend(getattr(parsed, key))
            _record_list_locations(raw, key, rel_file, project)
    elif isinstance(parsed, SecurityFile):
        for key in (*SCHEMA_1_5_SECURITY_COLLECTIONS, *SCHEMA_1_6_SECURITY_COLLECTIONS):
            getattr(project, key).extend(getattr(parsed, key))
            _record_list_locations(raw, key, rel_file, project)


LEGACY_ELECTRICAL_FIELDS: dict[str, tuple[str, ...]] = {
    "TopologyFile": ("harnesses",),
    "DeploymentFile": ("pinout_mappings",),
    "ECU": ("connectors",),
    "PowerInput": ("connector_id", "pin"),
    "EthernetPort": ("connector_id", "pins"),
    "EthernetLink": ("harness_ref",),
    "FuseChannel": ("wire_gauge_mm2", "output_terminal"),
}

_LEGACY_ELECTRICAL_DEFS: frozenset[str] = frozenset(
    {
        "Connector",
        "Pin",
        "Harness",
        "Wire",
        "Splice",
        "InlineConnector",
        "PinoutMapping",
        "EcuPinEndpoint",
        "FuseEndpoint",
        "InlineEndpoint",
        "SpliceEndpoint",
    }
)


def schema_document(model: type[BaseModel], *, native: bool = False) -> dict[str, Any]:
    """Preserve legacy parsers without exposing wiring fields to native authoring."""
    schema = model.model_json_schema()
    if not native:
        return schema
    definitions = schema.get("$defs", {})
    for name, fields in LEGACY_ELECTRICAL_FIELDS.items():
        entry = schema if model.__name__ == name else definitions.get(name, {})
        properties = entry.get("properties", {})
        for field_name in fields:
            properties.pop(field_name, None)
    for dead_def in _LEGACY_ELECTRICAL_DEFS:
        definitions.pop(dead_def, None)
    if model is ArctionConfig:
        props = schema["properties"]["schema_version"]
        props["enum"] = list(NATIVE_SCHEMA_VERSIONS)
        props["default"] = DEFAULT_SCHEMA_VERSION
        schema.setdefault("required", []).append("schema_version")
    return schema


def export_json_schemas(out_dir: Path, *, native: bool = True) -> list[Path]:
    """Export per-layer JSON Schemas (Draft 2020-12) for IDE autocomplete and validation."""
    out_dir.mkdir(parents=True, exist_ok=True)
    targets: list[tuple[str, type[BaseModel], str]] = [
        ("arction-config.schema.json", ArctionConfig, "Arction Project Manifest (arction.yaml)"),
        *[
            (spec.schema_filename, spec.model, f"Arction {spec.directory}/ Layer Schema")
            for spec in LAYER_SPECS
        ],
    ]

    written: list[Path] = []
    for filename, model_cls, title in targets:
        schema = schema_document(model_cls, native=native)
        schema["$schema"] = "https://json-schema.org/draft/2020-12/schema"
        version = DEFAULT_SCHEMA_VERSION if native else "1"
        schema["$id"] = f"https://arction.dev/schemas/v{version}/{filename}"
        schema["title"] = title
        target_path = out_dir / filename
        target_path.write_text(
            json.dumps(schema, indent=2, sort_keys=True) + "\n",
            encoding="utf-8",
        )
        written.append(target_path)

    return written


@dataclass(frozen=True)
class LegacyElectricalField:
    """A source field shared by native validation and the migration preview."""

    node: dict[str, Any]
    key: str
    path: str
    location: SourceLocation
    entity_id: str | None


def legacy_electrical_fields(raw: dict[str, Any], rel_file: str) -> list[LegacyElectricalField]:
    """Find legacy fields in the same model positions excluded from native JSON Schema."""
    fields: list[LegacyElectricalField] = []

    def inspect(
        node: Any, path: tuple[int | str, ...], model: str, owner: object = None
    ) -> None:
        if not isinstance(node, dict):
            return
        entity_id = node.get("id", owner)
        for field_name in LEGACY_ELECTRICAL_FIELDS[model]:
            if field_name not in node:
                continue
            fields.append(
                LegacyElectricalField(
                    node,
                    field_name,
                    ".".join(map(str, (*path, field_name))),
                    _locate_error_path(raw, (*path, field_name), rel_file),
                    entity_id if isinstance(entity_id, str) else None,
                )
            )

    def rows(node: dict[str, Any], key: str) -> list[Any]:
        value = node.get(key)
        return value if isinstance(value, list) else []

    inspect(raw, (), "TopologyFile")
    inspect(raw, (), "DeploymentFile")
    for index, ecu in enumerate(rows(raw, "ecus")):
        path: tuple[int | str, ...] = ("ecus", index)
        inspect(ecu, path, "ECU")
        if not isinstance(ecu, dict):
            continue
        for key in ("power_in", "power_in_redundant"):
            inspect(ecu.get(key), (*path, key), "PowerInput", ecu.get("id"))
        for idx, port in enumerate(rows(ecu, "ethernet_ports")):
            inspect(port, (*path, "ethernet_ports", idx), "EthernetPort", ecu.get("id"))
    for index, link in enumerate(rows(raw, "ethernet_links")):
        inspect(link, ("ethernet_links", index), "EthernetLink")
    for index, domain in enumerate(rows(raw, "power_domains")):
        if not isinstance(domain, dict):
            continue
        for idx, channel in enumerate(rows(domain, "channels")):
            inspect(channel, ("power_domains", index, "channels", idx), "FuseChannel",
                    domain.get("id"))
    return fields


def _validate_architecture_fields(
    raw: dict[str, Any], rel_file: str, project: LoadedProject, schema_version: str = "1.2"
) -> None:
    """Reject manufacturing data in native 1.2+ schemas while preserving legacy readability."""
    for item in legacy_electrical_fields(raw, rel_file):
        project.errors.append(
            Diagnostic(
                "LOAD-LEGACY-ELECTRICAL",
                f"{item.path} is not part of schema {schema_version}. "
                "Preview legacy wiring repair in Studio or run 'arction migrate'.",
                item.location,
                item.entity_id,
            )
        )


_SCHEMA_1_4_REQUIREMENT_FIELDS: tuple[str, ...] = (
    "version",
    "acceptance_criteria",
    "suspect_review",
    "suspect_reason",
    "content_hash",
)


def _reject_schema_1_4_content(
    raw: dict[str, Any],
    directory: str,
    rel_file: str,
    project: LoadedProject,
    schema_version: str,
) -> None:
    """Keep pre-1.4 projects readable by Arction 0.6 by rejecting Schema 1.4-only content.

    Reported as ``LOAD-SCHEMA-VERSION`` with migration guidance (ADR 0039). Nothing is
    rewritten; the user upgrades explicitly via ``arction migrate`` or Studio.
    """
    hint = (
        "requires schema_version '1.4'. Run 'arction migrate --target 1.4 --apply' "
        "or use Upgrade schema in Studio."
    )
    found: list[tuple[tuple[int | str, ...], str]] = []

    def rows(key: str) -> list[tuple[int, dict[str, Any]]]:
        seq = raw.get(key)
        if not isinstance(seq, list):
            return []
        return [(i, row) for i, row in enumerate(seq) if isinstance(row, dict)]

    if directory == "safety":
        for key in SCHEMA_1_4_SAFETY_COLLECTIONS:
            if key in raw:
                found.append(((key,), f"Collection '{key}'"))
        for idx, row in rows("fmea_ratings"):
            for fld in SCHEMA_1_4_FMEA_FIELDS:
                if fld in row:
                    found.append((("fmea_ratings", idx, fld), f"FMEA field '{fld}'"))
            for fld in ("severity", "occurrence", "detection"):
                if row.get(fld) is None:
                    found.append(
                        (("fmea_ratings", idx), f"Unscored FMEA rating (missing '{fld}')")
                    )
                    break
    elif directory == "requirements":
        for idx, row in rows("requirements"):
            for fld in _SCHEMA_1_4_REQUIREMENT_FIELDS:
                if fld in row:
                    found.append((("requirements", idx, fld), f"Requirement field '{fld}'"))
    elif directory == "variants":
        if "constraints" in raw:
            found.append((("constraints",), "Collection 'constraints'"))
        for idx, row in rows("variants"):
            if "extends" in row:
                found.append((("variants", idx, "extends"), "Variant field 'extends'"))
    elif directory == "functional":
        for idx, row in rows("functional_chains"):
            ref = row.get("safety_goal_ref")
            if isinstance(ref, str) and ref.startswith("sg:"):
                found.append(
                    (("functional_chains", idx, "safety_goal_ref"), "Native safety goal reference")
                )
    for path, what in found:
        entity_id: str | None = None
        if len(path) >= 2 and isinstance(path[0], str) and isinstance(path[1], int):
            row_obj = raw[path[0]][path[1]]
            candidate = row_obj.get("id", row_obj.get("failure_mode_id"))
            entity_id = candidate if isinstance(candidate, str) else None
        project.errors.append(
            Diagnostic(
                code="LOAD-SCHEMA-VERSION",
                message=f"{what} in schema {schema_version} project {hint}",
                location=_locate_error_path(raw, path, rel_file),
                entity_id=entity_id,
            )
        )


def _reject_schema_1_5_content(
    raw: dict[str, Any],
    directory: str,
    rel_file: str,
    project: LoadedProject,
    schema_version: str,
) -> None:
    """Keep pre-1.5 projects compatible with Arction 0.7 by rejecting Schema 1.5-only content.

    Reported as ``LOAD-SCHEMA-VERSION`` with explicit migration guidance (ADR 0044).
    """
    hint = (
        "requires schema_version '1.5'. Run 'arction migrate --target 1.5 --apply' "
        "or use Upgrade to 1.5 in Studio."
    )
    found: list[tuple[tuple[int | str, ...], str]] = []

    def rows(key: str) -> list[tuple[int, dict[str, Any]]]:
        seq = raw.get(key)
        if not isinstance(seq, list):
            return []
        return [(i, row) for i, row in enumerate(seq) if isinstance(row, dict)]

    if directory == "security":
        for key in SCHEMA_1_5_SECURITY_COLLECTIONS:
            if key in raw:
                found.append(((key,), f"Security collection '{key}'"))
    elif directory == "interfaces":
        for key in SCHEMA_1_5_INTERFACE_COLLECTIONS:
            if key in raw:
                found.append(((key,), f"Collection '{key}'"))
        for idx, row in rows("frames"):
            if "pdu_refs" in row:
                found.append((("frames", idx, "pdu_refs"), "Frame field 'pdu_refs'"))
    elif directory == "topology":
        for key in SCHEMA_1_5_TOPOLOGY_COLLECTIONS:
            if key in raw:
                found.append(((key,), f"Collection '{key}'"))
        for idx, row in rows("networks"):
            for fld in SCHEMA_1_5_BUS_FIELDS:
                if fld in row:
                    found.append((("networks", idx, fld), f"NetworkBus field '{fld}'"))
        for idx, ecu in rows("ecus"):
            ports = ecu.get("ethernet_ports")
            if isinstance(ports, list):
                for p_idx, port in enumerate(ports):
                    if not isinstance(port, dict):
                        continue
                    for fld in SCHEMA_1_5_ETH_PORT_FIELDS:
                        if fld in port:
                            found.append(
                                (
                                    ("ecus", idx, "ethernet_ports", p_idx, fld),
                                    f"EthernetPort field '{fld}'",
                                )
                            )
    elif directory == "deployment":
        for key in SCHEMA_1_5_DEPLOYMENT_COLLECTIONS:
            if key in raw:
                found.append(((key,), f"Collection '{key}'"))

    for path, what in found:
        entity_id: str | None = None
        if len(path) >= 2 and isinstance(path[0], str) and isinstance(path[1], int):
            row_obj = raw[path[0]][path[1]]
            candidate = row_obj.get("id")
            entity_id = candidate if isinstance(candidate, str) else None
        project.errors.append(
            Diagnostic(
                code="LOAD-SCHEMA-VERSION",
                message=f"{what} in schema {schema_version} project {hint}",
                location=_locate_error_path(raw, path, rel_file),
                entity_id=entity_id,
            )
        )


def _reject_schema_1_6_content(
    raw: dict[str, Any],
    directory: str,
    rel_file: str,
    project: LoadedProject,
    schema_version: str,
) -> None:
    """Keep pre-1.6 projects compatible with Arction 0.8 by rejecting Schema 1.6-only content.

    Reported as ``LOAD-SCHEMA-VERSION`` with explicit migration guidance (ADR 0049).
    """
    hint = (
        "requires schema_version '1.6'. Run 'arction migrate --target 1.6 --apply' "
        "or use Upgrade to 1.6 in Studio."
    )
    found: list[tuple[tuple[int | str, ...], str]] = []

    def rows(key: str) -> list[tuple[int, dict[str, Any]]]:
        seq = raw.get(key)
        if not isinstance(seq, list):
            return []
        return [(i, row) for i, row in enumerate(seq) if isinstance(row, dict)]

    if directory == "requirements":
        for idx, row in rows("requirements"):
            for fld in SCHEMA_1_6_REQUIREMENT_FIELDS:
                if fld in row:
                    found.append((("requirements", idx, fld), f"Requirement field '{fld}'"))
    elif directory == "topology":
        for key in SCHEMA_1_6_TOPOLOGY_COLLECTIONS:
            if key in raw:
                found.append(((key,), f"Collection '{key}'"))
        for col_name, label in (
            ("ecus", "ECU"),
            ("networks", "NetworkBus"),
            ("ethernet_links", "EthernetLink"),
            ("power_domains", "PowerDomain"),
        ):
            for idx, row in rows(col_name):
                for fld in SCHEMA_1_6_BOM_ENTITY_FIELDS:
                    if fld in row:
                        found.append(((col_name, idx, fld), f"{label} field '{fld}'"))
    elif directory == "security":
        for key in SCHEMA_1_6_SECURITY_COLLECTIONS:
            if key in raw:
                found.append(((key,), f"Security collection '{key}'"))

    for path, what in found:
        entity_id: str | None = None
        if len(path) >= 2 and isinstance(path[0], str) and isinstance(path[1], int):
            row_obj = raw[path[0]][path[1]]
            candidate = row_obj.get("id")
            entity_id = candidate if isinstance(candidate, str) else None
        project.errors.append(
            Diagnostic(
                code="LOAD-SCHEMA-VERSION",
                message=f"{what} in schema {schema_version} project {hint}",
                location=_locate_error_path(raw, path, rel_file),
                entity_id=entity_id,
            )
        )
