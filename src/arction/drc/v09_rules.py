"""Built-in Schema 1.6 DRC rules: DRC-SEC-002 (Offline OTA Orchestration & Interlocks)."""

from __future__ import annotations

from arction.analysis.ota import analyze_ota
from arction.core.graph import ArchitectureGraph
from arction.drc.base import BaseRule, Finding, Severity


class OtaOrchestrationInterlockRule(BaseRule):
    """DRC-SEC-002: Verify offline OTA DAG acyclicity, flashing interlocks, and rollback."""

    rule_id = "DRC-SEC-002"
    name = "OTA Orchestration & Diagnostic Interlock"

    def check(self, graph: ArchitectureGraph) -> list[Finding]:
        if not graph.ota_campaigns:
            return []
        report = analyze_ota(graph)
        findings: list[Finding] = []
        for item in report.findings:
            sev = Severity.ERROR if item.severity == "ERROR" else Severity.WARNING
            findings.append(
                Finding(
                    rule_id=self.rule_id,
                    severity=sev,
                    message=item.message,
                    entity_id=item.campaign_id,
                    location=graph.location_of(item.campaign_id),
                    hint=item.hint,
                    field=item.field,
                )
            )
        return findings


def builtin_rules() -> list[BaseRule]:
    return [OtaOrchestrationInterlockRule()]
