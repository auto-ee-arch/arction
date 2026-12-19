"""Headless CI validation engine sharing Studio's exact validation pipeline (COL05, ADR 0049).

Exit codes (COL05-AC1):
- 0: Validation and selected maturity policy passed.
- 2: DRC error, maturity policy blocker, or variant slice failure.
- 3: CLI input error, missing project/variant, invalid YAML syntax, or Schema error.
- 4: Unexpected internal execution exception.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal

from arction import __version__
from arction.core.baseline_diff import compare_baselines
from arction.core.loader import load_project
from arction.editor.documents import Record, entities, parse, render
from arction.editor.persistence import Sources, read_sources
from arction.editor.validation import validate
from arction.schema.project import MaturityStage

EXIT_OK = 0
EXIT_VALIDATION_FAILED = 2
EXIT_INPUT_ERROR = 3
EXIT_INTERNAL_ERROR = 4

CiFormat = Literal["json", "sarif", "markdown"]

_VALID_POLICIES: frozenset[str] = frozenset(
    {"concept", "architecture", "detailed_design", "safety_review", "production_baseline"}
)
_INPUT_SCHEMA_CODES: frozenset[str] = frozenset(
    {
        "LOAD-IO",
        "LOAD-MANIFEST",
        "LOAD-YAML",
        "LOAD-SCHEMA",
        "LOAD-LAYER",
        "LOAD-SCHEMA-VERSION",
        "LOAD-LEGACY-ELECTRICAL",
        "LOAD-FUTURE-SCHEMA",
    }
)
_UNIX_HOME_RE = re.compile(r"/(?:home|Users)/[^/\s'\"]+")
_WIN_USER_RE = re.compile(r"[A-Za-z]:\\Users\\[^\\\s'\"]+")


def redact_host_text(text: str, *, root: Path | None = None) -> str:
    """Relativize or redact local host filesystem paths from logs and CI artifacts (COL05-AC4)."""
    out = text
    candidates: list[tuple[str, str]] = []
    if root is not None:
        resolved = root.resolve()
        for prefix in (str(resolved), str(root)):
            if prefix and prefix not in {".", "/"}:
                candidates.append((prefix + "/", ""))
                candidates.append((prefix + "\\", ""))
                candidates.append((prefix, "<project>"))
    try:
        home_str = str(Path.home())
        if home_str and home_str != "/":
            candidates.append((home_str, "<home>"))
    except RuntimeError:
        pass
    for needle, repl in sorted(candidates, key=lambda pair: len(pair[0]), reverse=True):
        out = out.replace(needle, repl)
    out = _UNIX_HOME_RE.sub("<home>", out)
    out = _WIN_USER_RE.sub("<home>", out)
    return out


def _redact_obj(obj: Any, *, root: Path) -> Any:
    if isinstance(obj, str):
        return redact_host_text(obj, root=root)
    if isinstance(obj, list):
        return [_redact_obj(item, root=root) for item in obj]
    if isinstance(obj, dict):
        return {k: _redact_obj(v, root=root) for k, v in obj.items()}
    return obj


def _override_policy_in_sources(sources: Sources, policy: str) -> Sources:
    """Override release_policy.maturity_stage in-memory without touching disk."""
    updated = dict(sources)
    manifest_text = updated.get("arction.yaml", "")
    doc = parse(manifest_text)
    rp = doc.get("release_policy")
    if not isinstance(rp, dict):
        rp = {}
        doc["release_policy"] = rp
    rp["maturity_stage"] = policy
    updated["arction.yaml"] = render(doc, manifest_text)
    return updated


def _read_rows_safe(sources: Sources) -> list[Record]:
    docs: dict[str, Record] = {}
    for name, text in sources.items():
        try:
            docs[name] = parse(text)
        except Exception:
            continue
    if "arction.yaml" not in docs:
        return []
    return entities(docs)


@dataclass
class CiValidationResult:
    """Deterministic CI validation output shared by CLI and SDK."""

    exit_code: int
    status: Literal["passed", "failed", "input_error", "internal_error"]
    project_name: str
    schema_version: str
    policy: str
    variants_checked: list[str] = field(default_factory=list)
    issues: list[Record] = field(default_factory=list)
    release_blockers: list[Record] = field(default_factory=list)
    per_variant: dict[str, Record] = field(default_factory=dict)
    baseline_diff: dict[str, Any] | None = None
    error_message: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "tool": "arction",
            "version": __version__,
            "exit_code": self.exit_code,
            "status": self.status,
            "project_name": self.project_name,
            "schema_version": self.schema_version,
            "policy": self.policy,
            "variants_checked": list(self.variants_checked),
            "summary": {
                "error_count": sum(1 for i in self.issues if i.get("severity") == "ERROR"),
                "warning_count": sum(1 for i in self.issues if i.get("severity") == "WARNING"),
                "blocker_count": len(self.release_blockers),
                "variants_failed": sorted(
                    v
                    for v, info in self.per_variant.items()
                    if info.get("status") != "passed"
                ),
            },
            "per_variant": self.per_variant,
            "issues": self.issues,
            "release_blockers": self.release_blockers,
            "baseline_diff": self.baseline_diff,
            "error_message": self.error_message,
        }


def run_ci_validate(
    project_path: Path,
    *,
    policy: MaturityStage | str | None = None,
    variant: str | None = None,
    all_variants: bool = False,
    baseline: Path | None = None,
    redact_paths: bool = True,
) -> CiValidationResult:
    """Run headless CI validation using Studio's exact validation & readiness pipeline."""
    try:
        if policy is not None and policy not in _VALID_POLICIES:
            msg = (
                f"Unknown maturity policy {policy!r}; expected one of: "
                f"{', '.join(sorted(_VALID_POLICIES))}."
            )
            return CiValidationResult(
                exit_code=EXIT_INPUT_ERROR,
                status="input_error",
                project_name="",
                schema_version="",
                policy=str(policy),
                error_message=redact_host_text(msg) if redact_paths else msg,
            )

        if variant is not None and all_variants:
            return CiValidationResult(
                exit_code=EXIT_INPUT_ERROR,
                status="input_error",
                project_name="",
                schema_version="",
                policy=str(policy or ""),
                error_message="Specify either --variant or --all-variants, not both.",
            )

        root = project_path.resolve()
        if root.is_file() and root.name == "arction.yaml":
            root = root.parent
        if not root.is_dir() or not (root / "arction.yaml").is_file():
            raw_msg = f"Project manifest 'arction.yaml' not found under {root}"
            return CiValidationResult(
                exit_code=EXIT_INPUT_ERROR,
                status="input_error",
                project_name=root.name,
                schema_version="",
                policy=str(policy or ""),
                error_message=redact_host_text(raw_msg, root=root) if redact_paths else raw_msg,
            )

        try:
            sources = read_sources(root)
        except (OSError, ValueError) as exc:
            raw_msg = f"Failed to read project sources: {exc}"
            return CiValidationResult(
                exit_code=EXIT_INPUT_ERROR,
                status="input_error",
                project_name=root.name,
                schema_version="",
                policy=str(policy or ""),
                error_message=redact_host_text(raw_msg, root=root) if redact_paths else raw_msg,
            )

        # Quick parse check for arction.yaml before applying optional policy override
        try:
            manifest_doc = parse(sources["arction.yaml"])
        except Exception as exc:
            raw_msg = f"Invalid YAML in arction.yaml: {exc}"
            return CiValidationResult(
                exit_code=EXIT_INPUT_ERROR,
                status="input_error",
                project_name=root.name,
                schema_version="",
                policy=str(policy or ""),
                error_message=redact_host_text(raw_msg, root=root) if redact_paths else raw_msg,
            )

        effective_sources = (
            _override_policy_in_sources(sources, str(policy))
            if policy is not None
            else sources
        )

        # Check load errors first to classify schema/YAML errors distinctly as exit code 3
        loaded = load_project(root, sources=effective_sources)
        rows = _read_rows_safe(effective_sources)
        report = validate(root, effective_sources, rows, incremental=False, revision=0)

        project_name = str(manifest_doc.get("project_name") or loaded.config.project_name)
        schema_ver = str(loaded.future_schema_version or loaded.config.schema_version)
        eff_policy = str(
            policy
            or (
                loaded.config.release_policy.maturity_stage
                if loaded.config.release_policy is not None
                else "architecture"
            )
        )

        # Determine requested variants
        declared_variants = [v.id for v in loaded.variants]
        if variant is not None:
            if declared_variants and variant not in declared_variants:
                raw_msg = (
                    f"Unknown variant {variant!r} (declared: {', '.join(declared_variants)})."
                )
                return CiValidationResult(
                    exit_code=EXIT_INPUT_ERROR,
                    status="input_error",
                    project_name=project_name,
                    schema_version=schema_ver,
                    policy=eff_policy,
                    error_message=raw_msg,
                )
            selected_variants = [variant]
        elif all_variants or declared_variants:
            selected_variants = declared_variants or [""]
        else:
            selected_variants = [""]

        # Filter issues and blockers to selected variants (+ global issues where variant == "")
        allowed_scopes = set(selected_variants) | {""}
        filtered_issues = [
            dict(item)
            for item in report.issues
            if str(item.get("variant") or "") in allowed_scopes
        ]
        filtered_blockers = [
            dict(item)
            for item in report.release_blockers
            if str(item.get("variant") or "") in allowed_scopes
        ]
        # Ensure canonical entity_id alias is present alongside Studio's `id`
        for rec in (*filtered_issues, *filtered_blockers):
            rec["entity_id"] = rec.get("id")

        if redact_paths:
            filtered_issues = _redact_obj(filtered_issues, root=root)
            filtered_blockers = _redact_obj(filtered_blockers, root=root)

        # Build per-variant independent tracking (COL05-AC3)
        per_variant: dict[str, Record] = {}
        for vid in selected_variants:
            v_key = vid or "default"
            v_issues = [
                i for i in filtered_issues if (i.get("variant") or "") in {vid, ""}
            ]
            v_blockers = [
                b for b in filtered_blockers if (b.get("variant") or "") in {vid, ""}
            ]
            v_errors = [i for i in v_issues if i.get("severity") == "ERROR"]
            v_warnings = [i for i in v_issues if i.get("severity") == "WARNING"]
            v_health = report.health_summary.get(vid) or report.health_summary.get("")
            if redact_paths and v_health is not None:
                v_health = _redact_obj(v_health, root=root)
            v_failed = bool(v_errors or v_blockers)
            per_variant[v_key] = {
                "variant": v_key,
                "status": "failed" if v_failed else "passed",
                "error_count": len(v_errors),
                "warning_count": len(v_warnings),
                "blocker_count": len(v_blockers),
                "issue_keys": [str(i.get("issue_key", "")) for i in v_issues],
                "blocker_keys": [str(b.get("issue_key", "")) for b in v_blockers],
                "health_summary": v_health,
            }

        # Optional baseline comparison
        baseline_diff: dict[str, Any] | None = None
        if baseline is not None:
            try:
                base_resolved = baseline.resolve(strict=True)
                if (base_resolved / "graph.json").is_file() or any(
                    (d / "graph.json").is_file()
                    for d in base_resolved.iterdir()
                    if d.is_dir()
                ):
                    # Compare against release bundle if current dir also has bundle
                    if (root / "graph.json").is_file():
                        baseline_diff = compare_baselines(base_resolved, root, variant=variant)
                    else:
                        baseline_diff = {
                            "note": (
                                "Baseline bundle provided; use arction pr-summary for "
                                "source-to-source diff."
                            )
                        }
                else:
                    from arction.editor.session import compute_object_diff

                    baseline_diff = compute_object_diff(read_sources(base_resolved), sources)
                if redact_paths and baseline_diff is not None:
                    baseline_diff = _redact_obj(baseline_diff, root=root)
            except (OSError, ValueError) as exc:
                raw_msg = f"Invalid --baseline {baseline}: {exc}"
                return CiValidationResult(
                    exit_code=EXIT_INPUT_ERROR,
                    status="input_error",
                    project_name=project_name,
                    schema_version=schema_ver,
                    policy=eff_policy,
                    error_message=redact_host_text(raw_msg, root=root) if redact_paths else raw_msg,
                )

        # Classify exit code: 3 for input/YAML/schema errors, 2 for DRC/policy errors, 0 for pass
        has_input_schema_err = any(
            i.get("severity") == "ERROR" and str(i.get("code") or "") in _INPUT_SCHEMA_CODES
            for i in filtered_issues
        )
        has_validation_err = any(
            i.get("severity") == "ERROR" for i in filtered_issues
        ) or bool(filtered_blockers)

        if has_input_schema_err:
            exit_code = EXIT_INPUT_ERROR
            status: Literal["passed", "failed", "input_error", "internal_error"] = "input_error"
        elif has_validation_err:
            exit_code = EXIT_VALIDATION_FAILED
            status = "failed"
        else:
            exit_code = EXIT_OK
            status = "passed"

        return CiValidationResult(
            exit_code=exit_code,
            status=status,
            project_name=project_name,
            schema_version=schema_ver,
            policy=eff_policy,
            variants_checked=[v or "default" for v in selected_variants],
            issues=filtered_issues,
            release_blockers=filtered_blockers,
            per_variant=per_variant,
            baseline_diff=baseline_diff,
        )
    except Exception as exc:  # pragma: no cover - defensive exit code 4 guard
        msg = f"Internal CI validation error: {type(exc).__name__}: {exc}"
        return CiValidationResult(
            exit_code=EXIT_INTERNAL_ERROR,
            status="internal_error",
            project_name="",
            schema_version="",
            policy=str(policy or ""),
            error_message=redact_host_text(msg) if redact_paths else msg,
        )


def render_sarif(result: CiValidationResult) -> dict[str, Any]:
    """Render CiValidationResult as SARIF 2.1.0 for GitHub Code Scanning."""
    rules_seen: dict[str, dict[str, Any]] = {}
    sarif_results: list[dict[str, Any]] = []

    all_items = [*result.issues, *result.release_blockers]
    for item in all_items:
        code = str(item.get("code") or "ARCTION")
        if code not in rules_seen:
            rules_seen[code] = {
                "id": code,
                "name": code,
                "shortDescription": {"text": f"Arction check {code}"},
            }
        sev = str(item.get("severity") or "ERROR").upper()
        level = "error" if sev == "ERROR" else "warning" if sev == "WARNING" else "note"
        rel_file = str(item.get("file") or "arction.yaml").lstrip("/")
        line = int(item["line"]) if isinstance(item.get("line"), int) and item["line"] > 0 else 1
        sarif_results.append(
            {
                "ruleId": code,
                "level": level,
                "message": {"text": str(item.get("message") or code)},
                "locations": [
                    {
                        "physicalLocation": {
                            "artifactLocation": {"uri": rel_file},
                            "region": {"startLine": line},
                        }
                    }
                ],
                "partialFingerprints": {
                    "arctionIssueKey": str(item.get("issue_key") or code),
                },
                "properties": {
                    "entity_id": item.get("entity_id") or item.get("id"),
                    "variant": item.get("variant") or "global",
                    "field": item.get("field"),
                },
            }
        )

    return {
        "$schema": "https://json.schemastore.org/sarif-2.1.0.json",
        "version": "2.1.0",
        "runs": [
            {
                "tool": {
                    "driver": {
                        "name": "Arction",
                        "version": __version__,
                        "rules": [rules_seen[k] for k in sorted(rules_seen)],
                    }
                },
                "results": sarif_results,
            }
        ],
    }


def render_ci_markdown(result: CiValidationResult) -> str:
    """Render concise GitHub-flavored Markdown summary for CI logs / job summaries."""
    icon = "PASSED" if result.exit_code == EXIT_OK else "FAILED"
    lines = [
        f"# Arction CI Validation — {icon}",
        "",
        f"- **Project:** `{result.project_name}` (Schema `{result.schema_version}`)",
        f"- **Maturity Policy:** `{result.policy}`",
        f"- **Exit Code:** `{result.exit_code}` (`{result.status}`)",
        f"- **Variants Checked:** "
        f"{', '.join(f'`{v}`' for v in result.variants_checked) or 'default'}",
        "",
    ]
    if result.error_message:
        lines.extend([f"> **Error:** {result.error_message}", ""])
    if result.per_variant:
        lines.extend(
            [
                "## Variant Status",
                "",
                "| Variant | Status | Errors | Warnings | Blockers |",
                "| --- | --- | ---: | ---: | ---: |",
            ]
        )
        for v_key, info in sorted(result.per_variant.items()):
            lines.append(
                f"| `{v_key}` | **{info['status']}** | {info['error_count']} | "
                f"{info['warning_count']} | {info['blocker_count']} |"
            )
        lines.append("")
    if result.issues or result.release_blockers:
        lines.extend(
            [
                "## Findings & Blockers",
                "",
                "| Severity | Code | Variant | Entity | Location | Message |",
                "| --- | --- | --- | --- | --- | --- |",
            ]
        )
        for item in (*result.issues, *result.release_blockers):
            loc = item.get("file") or ""
            if item.get("line"):
                loc = f"{loc}:{item['line']}"
            lines.append(
                f"| {item.get('severity', 'ERROR')} | `{item.get('code', '')}` | "
                f"`{item.get('variant') or 'global'}` | `{item.get('entity_id') or '-'}` | "
                f"`{loc or '-'}` | {str(item.get('message', '')).replace('|', '/')} |"
            )
        lines.append("")
    return "\n".join(lines)


def write_ci_outputs(
    result: CiValidationResult,
    *,
    fmt: CiFormat,
    out_dir: Path | None,
) -> tuple[str, Path | None]:
    """Serialize CI validation output in `fmt` and optionally write to `out_dir`."""
    if fmt == "json":
        text = json.dumps(result.to_dict(), indent=2, sort_keys=True) + "\n"
        filename = "ci-report.json"
    elif fmt == "sarif":
        text = json.dumps(render_sarif(result), indent=2, sort_keys=True) + "\n"
        filename = "ci-report.sarif"
    else:
        text = render_ci_markdown(result)
        filename = "ci-report.md"

    written: Path | None = None
    if out_dir is not None:
        out_dir.mkdir(parents=True, exist_ok=True)
        written = out_dir / filename
        written.write_text(text, encoding="utf-8")
    return text, written
