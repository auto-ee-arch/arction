"""Pluggable Design Rule Check (DRC) engine base abstractions and plugin loader."""

from __future__ import annotations

import importlib
import importlib.metadata
from abc import ABC, abstractmethod
from collections.abc import Callable, Collection
from enum import StrEnum
from typing import Any, ClassVar

from pydantic import Field

from arction.core.graph import ArchitectureGraph
from arction.schema.common import SourceLocation, StrictModel


class ValidationCancelledError(Exception):
    """Raised cooperatively when an in-flight validation run is cancelled."""


class Severity(StrEnum):
    """DRC finding severity level."""

    ERROR = "ERROR"
    WARNING = "WARNING"
    INFO = "INFO"


_SEVERITY_RANK: dict[Severity, int] = {
    Severity.ERROR: 0,
    Severity.WARNING: 1,
    Severity.INFO: 2,
}


class Finding(StrictModel):
    """Single Design Rule Check diagnostic finding."""

    rule_id: str
    severity: Severity
    message: str
    entity_id: str | None = None
    location: SourceLocation | None = None
    hint: str | None = None
    field: str | None = None
    actual_value: str | int | float | None = None
    threshold: str | int | float | None = None
    dependency_chain: list[dict[str, str]] = Field(default_factory=list)
    quick_fixes: list[dict[str, Any]] = Field(default_factory=list)

    def format(self) -> str:
        loc = f"{self.location.format()}: " if self.location else ""
        base = f"[{self.severity.value}] [{self.rule_id}] {loc}{self.message}"
        if self.hint:
            return f"{base} (hint: {self.hint})"
        return base


class BaseRule(ABC):
    """Base class for pluggable automotive Design Rule Checks."""

    rule_id: ClassVar[str]
    description: ClassVar[str]
    default_severity: ClassVar[Severity] = Severity.ERROR

    @abstractmethod
    def check(self, graph: ArchitectureGraph) -> list[Finding]:
        """Execute this rule against a validated ArchitectureGraph."""


def load_plugin_rules(plugin_specs: list[str] | None = None) -> list[BaseRule]:
    """Load custom DRC rules from `module:Class` specs and Python entry points."""
    loaded: list[BaseRule] = []
    seen_ids: set[str] = set()

    for spec in plugin_specs or []:
        if ":" not in spec:
            raise ValueError(
                f"Invalid DRC plugin spec {spec!r}; expected 'module.path:RuleClass'"
            )
        mod_name, attr_name = spec.split(":", 1)
        module = importlib.import_module(mod_name)
        cls = getattr(module, attr_name)
        if not (isinstance(cls, type) and issubclass(cls, BaseRule)):
            raise TypeError(f"DRC plugin {spec!r} must be a subclass of BaseRule")
        inst = cls()
        if inst.rule_id not in seen_ids:
            seen_ids.add(inst.rule_id)
            loaded.append(inst)

    for ep in importlib.metadata.entry_points(group="arction.drc_rules"):
        cls = ep.load()
        if isinstance(cls, type) and issubclass(cls, BaseRule):
            inst = cls()
            if inst.rule_id not in seen_ids:
                seen_ids.add(inst.rule_id)
                loaded.append(inst)

    return loaded


class DRCEngine:
    """Executes registered DRC rules with deterministic finding ordering."""

    def __init__(self, rules: list[BaseRule] | None = None) -> None:
        self._rules_by_id: dict[str, BaseRule] = {}
        for rule in rules or []:
            self.register(rule)

    def register(self, rule: BaseRule) -> None:
        """Register or replace a rule by rule_id (deduplicates colliding rule IDs)."""
        self._rules_by_id[rule.rule_id] = rule

    @property
    def rules(self) -> tuple[BaseRule, ...]:
        return tuple(self._rules_by_id[k] for k in sorted(self._rules_by_id))

    @staticmethod
    def sort_findings(findings: list[Finding]) -> list[Finding]:
        return sorted(
            findings,
            key=lambda f: (
                _SEVERITY_RANK[f.severity],
                f.rule_id,
                f.location.file if f.location else "",
                f.location.line if f.location else 0,
                f.entity_id or "",
                f.message,
            ),
        )

    def run_grouped(
        self,
        graph: ArchitectureGraph,
        *,
        cancel_check: Callable[[], bool] | None = None,
        rule_ids: Collection[str] | None = None,
    ) -> dict[str, list[Finding]]:
        overrides = graph.config.drc.severity_overrides
        grouped: dict[str, list[Finding]] = {}
        allowed = set(rule_ids) if rule_ids is not None else None
        for rule in self.rules:
            if cancel_check is not None and cancel_check():
                raise ValidationCancelledError("DRC validation cancelled.")
            if allowed is not None and rule.rule_id not in allowed:
                continue
            raw_findings = rule.check(graph)
            if cancel_check is not None and cancel_check():
                raise ValidationCancelledError("DRC validation cancelled.")
            rule_override = overrides.get(rule.rule_id)
            adjusted: list[Finding] = []
            for f in raw_findings:
                finding_override = overrides.get(f.rule_id)
                if finding_override is not None:
                    adjusted.append(f.model_copy(update={"severity": Severity(finding_override)}))
                elif rule_override is not None and f.severity != Severity.INFO:
                    adjusted.append(f.model_copy(update={"severity": Severity(rule_override)}))
                else:
                    adjusted.append(f)
            grouped[rule.rule_id] = adjusted
        return grouped

    def run(
        self,
        graph: ArchitectureGraph,
        *,
        cancel_check: Callable[[], bool] | None = None,
        rule_ids: Collection[str] | None = None,
    ) -> list[Finding]:
        grouped = self.run_grouped(graph, cancel_check=cancel_check, rule_ids=rule_ids)
        findings = [f for items in grouped.values() for f in items]
        return self.sort_findings(findings)
