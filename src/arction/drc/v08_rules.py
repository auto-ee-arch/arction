"""Schema 1.5 / Arction 0.8 DRC rules: NET05, NET08, NET09, NET10, and SEC01 (ADRs 0046-0047)."""

from __future__ import annotations

from arction.analysis.cybersecurity import analyze_cybersecurity
from arction.analysis.diagnostics import analyze_diagnostics
from arction.analysis.ethernet_qos import analyze_ethernet_qos
from arction.analysis.pdu_nm import analyze_pdu_and_nm
from arction.analysis.soa_instances import analyze_soa_instances
from arction.core.graph import ArchitectureGraph
from arction.drc.base import BaseRule, Finding, Severity


class PduAndNmRule(BaseRule):
    """DRC-NET-009: PDU receive timeout bounds and NM sleep-state silence (NET05, ADR 0046)."""

    rule_id = "DRC-NET-009"
    description = "Validate PDU RX timeout bounds and Network Management sleep-state silence."
    default_severity = Severity.ERROR

    def check(self, graph: ArchitectureGraph) -> list[Finding]:
        if not graph.pdus and not graph.nm_clusters:
            return []
        report = analyze_pdu_and_nm(graph)
        findings: list[Finding] = []

        for tv in report["timeout_violations"]:
            pdu_id = str(tv["pdu_id"])
            findings.append(
                Finding(
                    rule_id=self.rule_id,
                    severity=Severity.WARNING,
                    message=(
                        f"PDU '{pdu_id}' rx_timeout_ms ({tv['rx_timeout_ms']} ms) is shorter "
                        f"than worst-case arrival upper bound "
                        f"({tv['arrival_upper_bound_ms']} ms) in mode '{tv['mode']}' "
                        f"on frame '{tv['frame_id']}'."
                    ),
                    entity_id=pdu_id,
                    location=graph.location_of(pdu_id),
                    field="rx_timeout_ms",
                    actual_value=tv["rx_timeout_ms"],
                    threshold=tv["arrival_upper_bound_ms"],
                    hint="Increase rx_timeout_ms above period + WCRT + jitter margin.",
                )
            )

        for sv in report["sleep_violations"]:
            pdu_id = str(sv["pdu_id"])
            findings.append(
                Finding(
                    rule_id=self.rule_id,
                    severity=Severity.ERROR,
                    message=str(sv["reason"]),
                    entity_id=pdu_id,
                    location=graph.location_of(pdu_id),
                    field="mode_triggers.sleep.active_in_sleep",
                    hint=(
                        "Set active_in_sleep=false for sleep mode or explicitly list the PDU "
                        "in NmCluster.sleep_allowed_pdu_refs."
                    ),
                )
            )

        return findings


class SoaInstanceConsistencyRule(BaseRule):
    """DRC-NET-010: SOA ServiceInstance version, instance_id, and eventgroup checks (NET08)."""

    rule_id = "DRC-NET-010"
    description = "Validate separated SOA ServiceInstance versions, IDs, endpoints, and SD."
    default_severity = Severity.ERROR

    def check(self, graph: ArchitectureGraph) -> list[Finding]:
        if not graph.service_instances and not graph.service_endpoints:
            return []
        report = analyze_soa_instances(graph)
        findings: list[Finding] = []
        for issue in report["issues"]:
            eid = str(issue["entity_id"])
            sev = Severity.WARNING if issue["severity"] == "WARNING" else Severity.ERROR
            findings.append(
                Finding(
                    rule_id=self.rule_id,
                    severity=sev,
                    message=str(issue["message"]),
                    entity_id=eid,
                    location=graph.location_of(eid),
                    field=str(issue["issue_type"]),
                )
            )
        return findings


class EthernetQosAndTsnRule(BaseRule):
    """DRC-NET-011: Ethernet VLAN routing breakpoints, OTA queue congestion, and TSN inputs."""

    rule_id = "DRC-NET-011"
    description = "Validate Ethernet cross-VLAN routing, QoS queue budgets, and TSN inputs."
    default_severity = Severity.ERROR

    def check(self, graph: ArchitectureGraph) -> list[Finding]:
        if not graph.ethernet_flows:
            return []
        report = analyze_ethernet_qos(graph)
        findings: list[Finding] = []

        for bp in report["vlan_breakpoints"]:
            fid = str(bp["flow_id"])
            findings.append(
                Finding(
                    rule_id=self.rule_id,
                    severity=Severity.ERROR,
                    message=str(bp["reason"]),
                    entity_id=fid,
                    location=graph.location_of(fid),
                    field="dest_vlan_id",
                    hint="Configure an allowed_vlan_routers ECU bridging both VLANs.",
                )
            )

        for port_key in report["overloaded_ports"]:
            ecu_id = port_key.split(".", 1)[0]
            findings.append(
                Finding(
                    rule_id=self.rule_id,
                    severity=Severity.ERROR,
                    message=(
                        f"Ethernet port '{port_key}' exceeds physical link capacity under "
                        "OTA burst traffic overlay."
                    ),
                    entity_id=ecu_id,
                    location=graph.location_of(ecu_id),
                    field="ethernet_ports",
                )
            )

        for q in report["overloaded_queues"]:
            ecu_id = str(q["ecu_id"])
            findings.append(
                Finding(
                    rule_id=self.rule_id,
                    severity=Severity.WARNING,
                    message=(
                        f"Ethernet QoS queue PCP {q['pcp']} on '{ecu_id}.{q['port_name']}' "
                        f"reaches {q['with_ota_mbps']} Mbps ({q['with_ota_util_pct']}%) "
                        f"exceeding budget {q['budget_mbps']} Mbps under burst overlay."
                    ),
                    entity_id=ecu_id,
                    location=graph.location_of(ecu_id),
                    field="queues",
                    actual_value=q["with_ota_mbps"],
                    threshold=q["budget_mbps"],
                )
            )

        for unassessed in report["unassessed_checks"]:
            fid = str(unassessed["flow_id"])
            findings.append(
                Finding(
                    rule_id=self.rule_id,
                    severity=Severity.WARNING,
                    message=(
                        f"EthernetFlow '{fid}' time-sync/TSN check is 'not_assessed': "
                        f"{unassessed['reason']}"
                    ),
                    entity_id=fid,
                    location=graph.location_of(fid),
                    field="requires_tsn_schedule",
                    hint="Declare EthernetPort.time_sync_role and NetworkBus.tsn_schedule_defined.",
                )
            )

        return findings


class OfflineDiagnosticsRule(BaseRule):
    """DRC-DIAG-001: Offline UDS request/response paths, addressing, sessions, and DTC clear."""

    rule_id = "DRC-DIAG-001"
    description = "Validate offline UDS diagnostic paths, addressing, sessions, and authorization."
    default_severity = Severity.ERROR

    def check(self, graph: ArchitectureGraph) -> list[Finding]:
        if not graph.diagnostic_paths and not graph.diagnostic_services:
            return []
        report = analyze_diagnostics(graph)
        findings: list[Finding] = []
        for issue in report["issues"]:
            eid = str(issue["entity_id"])
            findings.append(
                Finding(
                    rule_id=self.rule_id,
                    severity=Severity.ERROR,
                    message=str(issue["message"]),
                    entity_id=eid,
                    location=graph.location_of(eid),
                    field=str(issue["issue_type"]),
                )
            )
        return findings


class CybersecurityAndIdpsRule(BaseRule):
    """DRC-SEC-001: Offline ISO/SAE 21434 cross-zone policy, auth != E2E, and IDPS checks."""

    rule_id = "DRC-SEC-001"
    description = "Validate cybersecurity zone policies, cryptographic auth, and IDPS traceability."
    default_severity = Severity.ERROR

    def check(self, graph: ArchitectureGraph) -> list[Finding]:
        has_security = any(
            getattr(graph, coll)
            for coll in (
                "security_zones",
                "trust_boundaries",
                "access_rules",
                "cyber_assets",
                "security_data_flows",
                "threat_scenarios",
                "cybersecurity_goals",
                "security_controls",
                "idps_pipelines",
            )
        )
        if not has_security:
            return []
        report = analyze_cybersecurity(graph)
        findings: list[Finding] = []
        for issue in report["issues"]:
            eid = str(issue["entity_id"])
            findings.append(
                Finding(
                    rule_id=self.rule_id,
                    severity=Severity.ERROR,
                    message=str(issue["message"]),
                    entity_id=eid,
                    location=graph.location_of(eid),
                    field=str(issue["issue_type"]),
                )
            )
        return findings


def builtin_rules() -> list[BaseRule]:
    """Return all Schema 1.5 / Arction 0.8 DRC rules."""
    return [
        PduAndNmRule(),
        SoaInstanceConsistencyRule(),
        EthernetQosAndTsnRule(),
        OfflineDiagnosticsRule(),
        CybersecurityAndIdpsRule(),
    ]
