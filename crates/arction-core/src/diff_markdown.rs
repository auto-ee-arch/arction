use crate::diagnostics::CheckStatus;
use crate::diff::{
    BudgetStateChange, ChangeKind, ComputeResourceKind, DiffReport, EntityLayer, FieldChange,
    NetworkResourceKind, PowerResourceKind,
};
use serde_json::Value;
use std::fmt::Write;

pub fn render_diff_markdown(report: &DiffReport) -> String {
    let mut out = String::new();

    writeln!(out, "## Arction Architecture Impact Report").unwrap();
    writeln!(out).unwrap();
    writeln!(
        out,
        "- **Comparison:** `{}` → `{}`",
        escape_code(&report.base),
        escape_code(&report.head)
    )
    .unwrap();
    writeln!(
        out,
        "- **Validation Status:** `{}` → `{}`",
        status_label(report.base_status),
        status_label(report.head_status)
    )
    .unwrap();
    writeln!(
        out,
        "- **Summary:** {} added, {} modified, {} removed | {} budget delta(s) ({} new errors, {} new warnings, {} resolved errors, {} resolved warnings) | {} direct owner team(s), {} indirectly impacted team(s)",
        report.summary.added,
        report.summary.modified,
        report.summary.removed,
        report.summary.budget_changes,
        report.summary.introduced_errors,
        report.summary.introduced_warnings,
        report.summary.resolved_errors,
        report.summary.resolved_warnings,
        report.summary.direct_teams,
        report.summary.impacted_teams
    )
    .unwrap();

    // Direct Changes
    writeln!(out).unwrap();
    writeln!(out, "### Direct Changes").unwrap();
    writeln!(out).unwrap();
    if report.direct_changes.is_empty() {
        writeln!(out, "No direct semantic changes detected.").unwrap();
    } else {
        for owner in &report.direct_changes {
            let team_label = format_team_heading(
                &owner.team_name,
                &owner.team_id,
                owner.github_team.as_deref(),
            );
            writeln!(out, "- **{team_label}**").unwrap();
            for change in &owner.changes {
                let name_suffix = change
                    .name
                    .as_deref()
                    .map(|n| format!(" ({n})"))
                    .unwrap_or_default();
                writeln!(
                    out,
                    "  - `{}` {} `{}`{name_suffix}",
                    change_label(change.change),
                    change.kind.display_name(),
                    change.id
                )
                .unwrap();
            }
        }
    }

    // Indirectly Impacted Teams
    writeln!(out).unwrap();
    writeln!(out, "### Indirectly Impacted Teams").unwrap();
    writeln!(out).unwrap();
    if report.impacted_teams.is_empty() {
        writeln!(out, "No indirectly impacted teams detected.").unwrap();
    } else {
        for team in &report.impacted_teams {
            let team_label = format_team_heading(
                &team.team_name,
                &team.team_id,
                team.github_team.as_deref(),
            );
            writeln!(out, "- **{team_label}**").unwrap();
            for reason in &team.reasons {
                writeln!(out, "  - {}", reason.reason).unwrap();
            }
        }
    }

    // Semantic Entity Diff
    writeln!(out).unwrap();
    writeln!(out, "### Semantic Entity Diff").unwrap();
    writeln!(out).unwrap();
    if report.entities.is_empty() {
        writeln!(out, "No entity additions, modifications, or removals.").unwrap();
    } else {
        writeln!(out, "| Layer | Type | ID | Change | Owner | Details |").unwrap();
        writeln!(out, "| :--- | :--- | :--- | :--- | :--- | :--- |").unwrap();
        for e in &report.entities {
            let owner = match (&e.base_owner, &e.head_owner) {
                (Some(b), Some(h)) if b != h => format!("`{b}` → `{h}`"),
                (_, Some(h)) => format!("`{h}`"),
                (Some(b), None) => format!("`{b}`"),
                (None, None) => "—".to_string(),
            };
            let details = if e.field_changes.is_empty() {
                e.name.clone().unwrap_or_else(|| "—".to_string())
            } else {
                e.field_changes
                    .iter()
                    .map(format_field_change)
                    .collect::<Vec<_>>()
                    .join("; ")
            };
            writeln!(
                out,
                "| {} | {} | `{}` | {} | {} | {} |",
                layer_label(e.layer),
                e.kind.display_name(),
                escape_table_cell(&e.id),
                change_label(e.change),
                escape_table_cell(&owner),
                escape_table_cell(&details),
            )
            .unwrap();
        }
    }

    // Budget Deltas
    writeln!(out).unwrap();
    writeln!(out, "### Budget Deltas").unwrap();
    writeln!(out).unwrap();
    if report.budgets.network.is_empty()
        && report.budgets.power.is_empty()
        && report.budgets.compute.is_empty()
    {
        writeln!(out, "No budget utilization changes detected.").unwrap();
    } else {
        if !report.budgets.network.is_empty() {
            writeln!(out, "#### Network & Link Budgets").unwrap();
            writeln!(out).unwrap();
            writeln!(
                out,
                "| Kind | Resource | Avg (Mbps) | Peak (Mbps) | Peak Util | Status |"
            )
            .unwrap();
            writeln!(out, "| :--- | :--- | :--- | :--- | :--- | :--- |").unwrap();
            for d in &report.budgets.network {
                let kind = match d.kind {
                    NetworkResourceKind::Network => "Network",
                    NetworkResourceKind::Link => "Link",
                };
                let avg = format_opt_f64_delta(d.before_avg_mbps, d.after_avg_mbps, d.delta_avg_mbps, "");
                let peak =
                    format_opt_f64_delta(d.before_peak_mbps, d.after_peak_mbps, d.delta_peak_mbps, "");
                let util = format_opt_pct_delta(
                    d.before_peak_utilization_pct,
                    d.after_peak_utilization_pct,
                    d.delta_peak_utilization_pct,
                );
                let status = format_state_change(d.before_status, d.after_status, d.state_change);
                writeln!(
                    out,
                    "| {kind} | `{}` | {avg} | {peak} | {util} | {status} |",
                    escape_table_cell(&d.id)
                )
                .unwrap();
            }
            writeln!(out).unwrap();
        }

        if !report.budgets.power.is_empty() {
            writeln!(out, "#### Power Budgets").unwrap();
            writeln!(out).unwrap();
            writeln!(
                out,
                "| Kind | Resource | PowerMode | Power (W) | Current (A) | Util | Status |"
            )
            .unwrap();
            writeln!(out, "| :--- | :--- | :--- | :--- | :--- | :--- | :--- |").unwrap();
            for d in &report.budgets.power {
                let kind = match d.kind {
                    PowerResourceKind::PowerRail => "PowerRail",
                    PowerResourceKind::PowerChannel => "PowerChannel",
                };
                let power =
                    format_opt_f64_delta(d.before_power_w, d.after_power_w, d.delta_power_w, "");
                let current = format_opt_current_delta(
                    d.before_current_a,
                    d.after_current_a,
                    d.delta_current_a,
                );
                let util = format_opt_pct_delta(
                    d.before_utilization_pct,
                    d.after_utilization_pct,
                    d.delta_utilization_pct,
                );
                let status = format_state_change(d.before_status, d.after_status, d.state_change);
                writeln!(
                    out,
                    "| {kind} | `{}` | `{}` | {power} | {current} | {util} | {status} |",
                    escape_table_cell(&d.id),
                    escape_table_cell(&d.mode)
                )
                .unwrap();
            }
            writeln!(out).unwrap();
        }

        if !report.budgets.compute.is_empty() {
            writeln!(out, "#### Compute Budgets").unwrap();
            writeln!(out).unwrap();
            writeln!(
                out,
                "| Node | Partition | Dimension | Demand | Util | Status |"
            )
            .unwrap();
            writeln!(out, "| :--- | :--- | :--- | :--- | :--- | :--- |").unwrap();
            for d in &report.budgets.compute {
                let part = match (d.kind, d.partition_id.as_deref()) {
                    (ComputeResourceKind::ComputePartition, Some(p)) => {
                        format!("`{}`", escape_table_cell(p))
                    }
                    _ => "—".to_string(),
                };
                let demand =
                    format_opt_f64_delta(d.before_demand, d.after_demand, d.delta_demand, "");
                let util = format_opt_pct_delta(
                    d.before_utilization_pct,
                    d.after_utilization_pct,
                    d.delta_utilization_pct,
                );
                let status = format_state_change(d.before_status, d.after_status, d.state_change);
                writeln!(
                    out,
                    "| `{}` | {part} | `{}` | {demand} | {util} | {status} |",
                    escape_table_cell(&d.node_id),
                    escape_table_cell(&d.dimension)
                )
                .unwrap();
            }
        }
    }

    if !out.ends_with('\n') {
        out.push('\n');
    }
    out
}

fn format_team_heading(team_name: &str, team_id: &str, github_team: Option<&str>) -> String {
    match github_team.map(str::trim).filter(|s| !s.is_empty()) {
        Some(handle) => {
            let mention = if handle.starts_with('@') || handle.contains('@') {
                handle.to_string()
            } else {
                format!("@{handle}")
            };
            format!("{team_name} (`{team_id}`, {mention})")
        }
        None => format!("{team_name} (`{team_id}`)"),
    }
}

fn status_label(status: CheckStatus) -> &'static str {
    match status {
        CheckStatus::Ok => "ok",
        CheckStatus::Warning => "warning",
        CheckStatus::Error => "error",
    }
}

fn layer_label(layer: EntityLayer) -> &'static str {
    match layer {
        EntityLayer::Governance => "Governance",
        EntityLayer::Logical => "Logical",
        EntityLayer::Physical => "Physical",
        EntityLayer::Allocation => "Allocation",
    }
}

fn change_label(change: ChangeKind) -> &'static str {
    match change {
        ChangeKind::Added => "added",
        ChangeKind::Modified => "modified",
        ChangeKind::Removed => "removed",
    }
}

fn format_field_change(fc: &FieldChange) -> String {
    format!(
        "`{}`: {} → {}",
        fc.field,
        compact_json(&fc.before),
        compact_json(&fc.after)
    )
}

fn compact_json(v: &Value) -> String {
    match v {
        Value::Null => "none".to_string(),
        Value::String(s) => format!("`{s}`"),
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => b.to_string(),
        _ => {
            let s = serde_json::to_string(v).unwrap_or_else(|_| "...".to_string());
            if s.chars().count() > 60 {
                let prefix: String = s.chars().take(57).collect();
                format!("`{prefix}...`")
            } else {
                format!("`{s}`")
            }
        }
    }
}

fn format_opt_f64_delta(before: Option<f64>, after: Option<f64>, delta: f64, unit: &str) -> String {
    let b = before
        .map(|v| format!("{v:.2}{unit}"))
        .unwrap_or_else(|| "—".to_string());
    let a = after
        .map(|v| format!("{v:.2}{unit}"))
        .unwrap_or_else(|| "—".to_string());
    format!("{b} → {a} ({delta:+.2}{unit})")
}

fn format_opt_current_delta(
    before: Option<f64>,
    after: Option<f64>,
    delta: Option<f64>,
) -> String {
    match (before, after, delta) {
        (None, None, _) => "—".to_string(),
        (b, a, d) => {
            let bs = b.map(|v| format!("{v:.3}")).unwrap_or_else(|| "—".to_string());
            let as_ = a.map(|v| format!("{v:.3}")).unwrap_or_else(|| "—".to_string());
            let ds = d
                .map(|v| format!(" ({v:+.3})"))
                .unwrap_or_default();
            format!("{bs} → {as_}{ds}")
        }
    }
}

fn format_opt_pct_delta(
    before: Option<f64>,
    after: Option<f64>,
    delta: Option<f64>,
) -> String {
    match (before, after, delta) {
        (None, None, _) => "—".to_string(),
        (b, a, d) => {
            let bs = b
                .map(|v| format!("{v:.1}%"))
                .unwrap_or_else(|| "—".to_string());
            let as_ = a
                .map(|v| format!("{v:.1}%"))
                .unwrap_or_else(|| "—".to_string());
            let ds = d
                .map(|v| format!(" ({v:+.1}pp)"))
                .unwrap_or_default();
            format!("{bs} → {as_}{ds}")
        }
    }
}

fn format_state_change(
    before: Option<CheckStatus>,
    after: Option<CheckStatus>,
    state: BudgetStateChange,
) -> String {
    let transition = match (before, after) {
        (Some(b), Some(a)) if b == a => format!("`{}`", status_label(a)),
        (Some(b), Some(a)) => format!("`{}` → `{}`", status_label(b), status_label(a)),
        (None, Some(a)) => format!("— → `{}`", status_label(a)),
        (Some(b), None) => format!("`{}` → —", status_label(b)),
        (None, None) => "—".to_string(),
    };

    match state {
        BudgetStateChange::Unchanged => transition,
        BudgetStateChange::IntroducedWarning => format!("{transition} (**New Warning**)"),
        BudgetStateChange::IntroducedError => format!("{transition} (**New Error**)"),
        BudgetStateChange::ResolvedWarning => format!("{transition} (Resolved Warning)"),
        BudgetStateChange::ResolvedError => format!("{transition} (Resolved Error)"),
        BudgetStateChange::DowngradedToWarning => {
            format!("{transition} (Error Resolved, Warning Remains)")
        }
    }
}

fn escape_code(s: &str) -> String {
    s.replace('`', "'")
}

fn escape_table_cell(s: &str) -> String {
    s.replace('|', "\\|").replace(['\r', '\n'], " ")
}
