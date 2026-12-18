"""DRC-VAR-001: variant feature constraints and slice consistency (ADR 0043, ARC06)."""

from __future__ import annotations

from typing import ClassVar

from arction.core.graph import ArchitectureGraph
from arction.drc.base import BaseRule, Finding, Severity


class VariantConsistencyRule(BaseRule):
    """DRC-VAR-001: reject illegal feature combinations and inconsistent variant trims.

    Attribution: on a variant slice (``graph.active_variant`` set) only that variant is
    evaluated, so per-variant validation reports each problem exactly once and attributes
    it to the violating variant. On the unsliced 150% model every declared variant is
    evaluated and each message names the variant.
    """

    rule_id: ClassVar[str] = "DRC-VAR-001"
    description: ClassVar[str] = (
        "Every concrete vehicle variant must satisfy the declared feature constraints, and "
        "entities active in a variant must not depend on entities that variant trims "
        "(orphaned receivers, dangling deployments, broken interfaces or chains)."
    )
    default_severity: ClassVar[Severity] = Severity.ERROR

    def check(self, graph: ArchitectureGraph) -> list[Finding]:
        if not graph.variants:
            return []
        # Imported lazily: arction.core imports the DRC package, which imports this module.
        from arction.analysis.variant_consistency import (
            VariantModel,
            evaluate_constraints,
            trim_consistency,
        )

        model = VariantModel.from_graph(graph)
        if graph.active_variant is not None:
            targets = [graph.active_variant] if graph.active_variant in model.variants else []
        else:
            targets = sorted(model.variants)
        findings: list[Finding] = []
        for res in evaluate_constraints(model.constraints, model.variants, model.features, targets):
            if not res.violated:
                continue
            constraint = model.constraints[res.constraint_id]
            findings.append(
                Finding(
                    rule_id=self.rule_id,
                    severity=Severity.ERROR,
                    entity_id=res.constraint_id,
                    location=model.locations.get(res.constraint_id)
                    or model.locations.get(res.variant),
                    field="when",
                    message=res.message,
                    actual_value=res.values_text() or None,
                    hint=(
                        f"Change the feature values of variant '{res.variant}' "
                        f"(or its parent) or revise {constraint.id}."
                    ),
                    dependency_chain=[
                        {"role": "variant", "id": res.variant},
                        {"role": "constraint", "id": res.constraint_id},
                    ],
                )
            )
        # Trim checks need the unsliced model; a slice without it only carries what survived.
        if graph.active_variant is None or graph.variant_source is not None:
            for vid in targets:
                for issue in trim_consistency(model, vid):
                    findings.append(
                        Finding(
                            rule_id=self.rule_id,
                            severity=Severity(issue.severity),
                            entity_id=issue.entity_id,
                            location=issue.location,
                            field=issue.field,
                            message=issue.message,
                            hint=(
                                "Tag the dependent entity with the same variant condition as "
                                "the trimmed dependency, or keep the dependency active."
                            ),
                            dependency_chain=[
                                {"role": "variant", "id": vid},
                                {"role": issue.category, "id": issue.entity_id},
                                *[{"role": "trimmed", "id": m} for m in issue.missing],
                            ],
                        )
                    )
        return findings


def builtin_rules() -> list[BaseRule]:
    """Return fresh instances of this module's built-in rules."""
    return [VariantConsistencyRule()]
