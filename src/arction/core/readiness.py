"""Common validation coverage and architecture-release policy for Studio and CLI."""

from __future__ import annotations

from dataclasses import asdict, dataclass
from typing import TYPE_CHECKING, Literal

from arction.core.network_analysis import EthernetAnalysis, analyze_ethernet_network
from arction.schema.project import ArchitectureScope

if TYPE_CHECKING:
    from arction.core.graph import ArchitectureGraph

Status = Literal["passed", "failed", "not_assessed", "not_applicable", "blocked"]


@dataclass(frozen=True)
class Coverage:
    key: str
    status: Status
    scope: str
    detail: str
    refs: tuple[str, ...] = ()
    variant: str = ""

    def as_record(self) -> dict[str, object]:
        return asdict(self)


@dataclass(frozen=True)
class Readiness:
    coverage: tuple[Coverage, ...]
    blockers: tuple[Coverage, ...]
    networks: dict[str, EthernetAnalysis]

    def network_report(self) -> dict[str, dict[str, object]]:
        return {key: asdict(value) for key, value in self.networks.items()}


def blocked_coverage(reason: str, *, schema: bool = True, variant: str = "") -> list[Coverage]:
    """Explain which pipeline stage prevented assessment instead of showing an empty pass."""
    return [
        Coverage(
            "schema", "failed" if schema else "passed", "project sources",
            reason if schema else "Project sources conform to the declared schema.",
            variant=variant,
        ),
        Coverage(
            "architecture", "blocked", "graph and design rules", reason, variant=variant,
        ),
    ]


def assess_architecture(
    graph: ArchitectureGraph, variant: str = "", *, findings: tuple[str, ...] = (),
    resources: dict[str, object] | None = None,
) -> Readiness:
    scope = graph.config.architecture_scope or ArchitectureScope.for_design_scope(
        graph.config.design_scope,
    )
    rows: list[Coverage] = []
    blockers: list[Coverage] = []
    networks: dict[str, EthernetAnalysis] = {}
    new_policy = graph.config.schema_version == "1.2"

    def record(
        key: str, status: Status, label: str, detail: str, refs: tuple[str, ...] = (),
        *, mandatory: bool = False,
    ) -> None:
        row = Coverage(key, status, label, detail, refs, variant)
        rows.append(row)
        if new_policy and (status == "failed" or (mandatory and status != "passed")):
            blockers.append(row)

    record("schema", "passed", "project sources", "Project schema and references checked.")
    for key, items, label, application in (
        ("requirements", graph.requirements, "requirements", scope.requirements),
        ("functional_architecture", graph.functions or graph.components,
         "functions and components", scope.functional_architecture),
        ("software_deployment", graph.allocations, "software allocations",
         scope.software_deployment),
        ("logical_networks", graph.buses, "logical network definitions",
         scope.communication_architecture),
    ):
        status: Status = "passed" if items else (
            "not_applicable" if application == "not_applicable" else "not_assessed"
        )
        record(
            key, status, label,
            f"{len(items)} present." if items else f"No {label} authored.",
            tuple(sorted(items)), mandatory=application == "required",
        )

    if not graph.buses:
        record(
            "physical_network", "not_applicable" if scope.physical_network == "not_applicable"
            else "not_assessed", "network connectivity", "No networks to assess.",
            mandatory=scope.physical_network == "required",
        )

    for bus in graph.sorted_values(graph.buses):
        if bus.bus_type != "AUTOMOTIVE_ETHERNET":
            stage_assessed = bus.modeling_stage != "logical"
            status = "passed" if stage_assessed and bus.nodes else "not_assessed"
            record(
                "physical_network", status, bus.name,
                f"{len(bus.nodes)} modeled shared-bus attachment(s)." if stage_assessed
                else "Shared-bus connectivity is not assessed in the logical stage.",
                (bus.id,), mandatory=True,
            )
            continue
        result = analyze_ethernet_network(graph, bus)
        networks[bus.id] = result
        if not result.assessed:
            record(
                "physical_network", "not_assessed", bus.name,
                "Physical Ethernet reachability is not assessed in the logical stage.",
                (bus.id,), mandatory=True,
            )
            continue
        failed = result.scenarios[0].disconnected_members if result.scenarios else ()
        detail = (
            "Disconnected members: " + ", ".join(failed) if failed
            else "Normal Ethernet reachability checked for all members in this VLAN."
        )
        if result.configuration_errors:
            detail += " " + " ".join(result.configuration_errors)
        if result.loop_links:
            detail += " Uncontrolled forwarding loop: " + ", ".join(result.loop_links)
        record(
            "physical_network", "failed"
            if failed or result.configuration_errors or result.loop_links else "passed",
            bus.name, detail, (bus.id, *failed), mandatory=True,
        )
        if bus.redundancy_requirement != "none":
            failures = [scenario for scenario in result.scenarios[1:]
                        if scenario.disconnected_members or scenario.frer_unreachable_streams]
            blocked = not failed and (bool(result.loop_links) or len(result.scenarios) <= 1)
            record(
                "redundancy", "failed" if failed or failures else
                "blocked" if blocked else "passed", bus.name,
                "Failed scenarios: " + ", ".join(
                    (s.failed_link or "normal operation")
                    + (f" (unreachable FRER streams: {', '.join(s.frer_unreachable_streams)})"
                       if s.frer_unreachable_streams else "")
                    for s in failures
                ) if failures else
                "Single-link tolerance requires a connected normal forwarding topology and "
                "at least one relevant modeled link." if failed or blocked else
                "All modeled single-link failure scenarios preserve connectivity.",
                (bus.id, *(s.failed_link for s in failures if s.failed_link)), mandatory=True,
            )

    for key, label, application in (
        ("power_architecture", "power architecture", scope.power_architecture),
        ("hardware_io", "hardware I/O", scope.hardware_io),
    ):
        source_key = "power" if key == "power_architecture" else "hardware_io"
        data = (resources or {}).get(source_key)
        status_value = data.get("status") if isinstance(data, dict) else None
        if status_value == "failed":
            status = "failed"
        elif status_value == "passed":
            status = "passed"
        else:
            status = "not_applicable" if application == "not_applicable" else "not_assessed"
        detail = "See the resource report for supply and allocation findings."
        record(key, status, label, detail, mandatory=application == "required")

    design_scope = {
        "DESIGN-REQUIREMENT": scope.functional_architecture,
        "DESIGN-FUNCTION": scope.functional_architecture,
        "DESIGN-TRACE": scope.requirements,
        "DESIGN-DEPLOYMENT": scope.software_deployment,
    }
    for issue in graph.design_findings:
        mandatory = design_scope.get(issue.code) == "required"
        record(
            "design_completeness", "failed" if mandatory else "not_assessed",
            "design completeness", issue.message,
            (issue.entity_id,) if issue.entity_id else (), mandatory=mandatory,
        )

    record(
        "design_rules", "failed" if findings else "passed", "built-in design rules",
        f"{len(findings)} error finding(s)." if findings else "No error findings.",
        findings,
    )
    return Readiness(tuple(rows), tuple(blockers), networks)


def require_release_ready(graph: ArchitectureGraph, variant: str = "") -> None:
    """Apply the same policy after structural validation and DRC at either entry point."""
    if graph.config.schema_version != "1.2":
        return
    from arction.core.resource_reports import build_resource_report

    readiness = assess_architecture(graph, variant, resources=build_resource_report(graph))
    if readiness.blockers:
        first = readiness.blockers[0]
        raise ValueError(f"Release blocked ({first.scope}): {first.detail}")
