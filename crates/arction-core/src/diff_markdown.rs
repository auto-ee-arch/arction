use crate::problems::CheckStatus;
use crate::diff::{
    normalize_zero, BudgetStateChange, ComputeResourceKind, DiffReport, FieldChange,
};
use crate::impact::TeamRef;
use serde_json::Value;
use std::fmt::Write;

pub fn render_diff_markdown(report: &DiffReport) -> String {
    let mut out = String::new();

    writeln!(out, "## Arction Architecture Impact Report").unwrap();
    writeln!(out).unwrap();
    writeln!(
        out,
        "- **Comparison:** {} → {}",
        format_code_span(&report.base),
        format_code_span(&report.head)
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
            let team_label = format_team_heading(&owner.team);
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
                    change.change.as_str(),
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
        for impacted in &report.impacted_teams {
            let team_label = format_team_heading(&impacted.team);
            writeln!(out, "- **{team_label}**").unwrap();
            for reason in &impacted.reasons {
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
                e.layer.display_name(),
                e.kind.display_name(),
                escape_table_cell(&e.id),
                e.change.as_str(),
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
        && report.budgets.reprogramming.is_empty()
    {
        writeln!(out, "No budget utilization changes detected.").unwrap();
    } else {
        if !report.budgets.network.is_empty() {
            writeln!(out, "#### Network & Link Budgets").unwrap();
            writeln!(out).unwrap();
            writeln!(
                out,
                "| Kind | Resource | Avg | Peak | Capacity | Peak Util | Status |"
            )
            .unwrap();
            writeln!(out, "| :--- | :--- | :--- | :--- | :--- | :--- | :--- |").unwrap();
            for d in &report.budgets.network {
                let unit = crate::bandwidth::BandwidthUnit::for_capacity(
                    d.after_max_bandwidth_mbps.or(d.before_max_bandwidth_mbps),
                );
                let avg = unit.delta(d.before_avg_mbps, d.after_avg_mbps, d.delta_avg_mbps);
                let peak = unit.delta(d.before_peak_mbps, d.after_peak_mbps, d.delta_peak_mbps);
                let limit =
                    |v: Option<f64>| v.map(|c| unit.measurement(c)).unwrap_or_else(|| "—".into());
                let capacity = format!(
                    "{} → {}",
                    limit(d.before_max_bandwidth_mbps),
                    limit(d.after_max_bandwidth_mbps)
                );
                let util = format_metric_delta(
                    d.before_peak_utilization_pct,
                    d.after_peak_utilization_pct,
                    d.delta_peak_utilization_pct,
                    1,
                    "%",
                    "pp",
                );
                let status = format_state_change(d.before_status, d.after_status, d.state_change);
                writeln!(
                    out,
                    "| {} | `{}` | {avg} | {peak} | {capacity} | {util} | {status} |",
                    d.kind.display_name(),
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
                let power = format_metric_delta(
                    d.before_power_w,
                    d.after_power_w,
                    Some(d.delta_power_w),
                    2,
                    "",
                    "",
                );
                let current = format_metric_delta(
                    d.before_current_a,
                    d.after_current_a,
                    d.delta_current_a,
                    3,
                    "",
                    "",
                );
                let util = format_metric_delta(
                    d.before_utilization_pct,
                    d.after_utilization_pct,
                    d.delta_utilization_pct,
                    1,
                    "%",
                    "pp",
                );
                let status = format_state_change(d.before_status, d.after_status, d.state_change);
                writeln!(
                    out,
                    "| {} | `{}` | `{}` | {power} | {current} | {util} | {status} |",
                    d.kind.display_name(),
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
                "| Node | ComputePartition | Dimension | Demand | Util | Status |"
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
                let demand = format_metric_delta(
                    d.before_demand,
                    d.after_demand,
                    Some(d.delta_demand),
                    2,
                    "",
                    "",
                );
                let util = format_metric_delta(
                    d.before_utilization_pct,
                    d.after_utilization_pct,
                    d.delta_utilization_pct,
                    1,
                    "%",
                    "pp",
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
            writeln!(out).unwrap();
        }

        if !report.budgets.reprogramming.is_empty() {
            writeln!(out, "#### Reprogramming Budgets").unwrap();
            writeln!(out).unwrap();
            writeln!(
                out,
                "| Node | Image (MB) | Est. Time (min) | Max Time (min) | Efficiency | Bottleneck | Util | Status |"
            )
            .unwrap();
            writeln!(out, "| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |").unwrap();
            for d in &report.budgets.reprogramming {
                let image = format_metric_delta(d.before_image_mb, d.after_image_mb, None, 2, "", "");
                let est = format_metric_delta(
                    d.before_estimated_time_min,
                    d.after_estimated_time_min,
                    d.delta_estimated_time_min,
                    2,
                    "",
                    "",
                );
                let max_t = format_metric_delta(
                    d.before_max_time_min,
                    d.after_max_time_min,
                    None,
                    2,
                    "",
                    "",
                );
                let eff = format_metric_delta(
                    d.before_efficiency,
                    d.after_efficiency,
                    None,
                    2,
                    "",
                    "",
                );
                let fmt_bn = |id: Option<&str>, mbps: Option<f64>| match (id, mbps) {
                    (Some(id), Some(cap)) => {
                        let unit = crate::bandwidth::BandwidthUnit::for_capacity(Some(cap));
                        format!("`{}` ({})", escape_table_cell(id), unit.measurement(cap))
                    }
                    (Some(id), None) => format!("`{}`", escape_table_cell(id)),
                    _ => "—".to_string(),
                };
                let bn = if d.before_bottleneck_id == d.after_bottleneck_id
                    && d.before_bottleneck_mbps == d.after_bottleneck_mbps
                {
                    fmt_bn(d.after_bottleneck_id.as_deref(), d.after_bottleneck_mbps)
                } else {
                    format!(
                        "{} → {}",
                        fmt_bn(d.before_bottleneck_id.as_deref(), d.before_bottleneck_mbps),
                        fmt_bn(d.after_bottleneck_id.as_deref(), d.after_bottleneck_mbps)
                    )
                };
                let util = format_metric_delta(
                    d.before_utilization_pct,
                    d.after_utilization_pct,
                    d.delta_utilization_pct,
                    1,
                    "%",
                    "pp",
                );
                let status = format_state_change(d.before_status, d.after_status, d.state_change);
                writeln!(
                    out,
                    "| `{}` | {image} | {est} | {max_t} | {eff} | {bn} | {util} | {status} |",
                    escape_table_cell(&d.node_id)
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

fn format_team_heading(team: &TeamRef) -> String {
    match team
        .github_team
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(handle) => {
            let mention = if handle.starts_with('@') || handle.contains('@') {
                handle.to_string()
            } else {
                format!("@{handle}")
            };
            format!("{} (`{}`, {mention})", team.team_name, team.team_id)
        }
        None => format!("{} (`{}`)", team.team_name, team.team_id),
    }
}

fn status_label(status: CheckStatus) -> &'static str {
    status.as_str()
}

fn format_field_change(fc: &FieldChange) -> String {
    format!(
        "{}: {} → {}",
        format_code_span(&fc.field),
        compact_json(&fc.before),
        compact_json(&fc.after)
    )
}

fn compact_json(v: &Value) -> String {
    match v {
        Value::Null => "none".to_string(),
        Value::String(s) => format_code_span(s),
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => b.to_string(),
        _ => {
            let s = serde_json::to_string(v).unwrap_or_else(|_| "...".to_string());
            if s.chars().count() > 60 {
                let prefix: String = s.chars().take(57).collect();
                format_code_span(&format!("{prefix}..."))
            } else {
                format_code_span(&s)
            }
        }
    }
}

fn format_code_span(raw: &str) -> String {
    let s = raw.replace(['\r', '\n'], " ");
    if s.is_empty() {
        return "`\"\"`".to_string();
    }
    let mut max_run = 0usize;
    let mut cur_run = 0usize;
    for ch in s.chars() {
        if ch == '`' {
            cur_run += 1;
            max_run = max_run.max(cur_run);
        } else {
            cur_run = 0;
        }
    }
    let fence = "`".repeat(max_run + 1);
    let needs_padding = s.starts_with('`')
        || s.ends_with('`')
        || (s.starts_with(' ') && s.ends_with(' ') && s.chars().any(|c| c != ' '));
    if needs_padding {
        format!("{fence} {s} {fence}")
    } else {
        format!("{fence}{s}{fence}")
    }
}

fn format_metric_delta(
    before: Option<f64>,
    after: Option<f64>,
    delta: Option<f64>,
    decimals: usize,
    value_suffix: &str,
    delta_suffix: &str,
) -> String {
    if before.is_none() && after.is_none() {
        return "—".to_string();
    }
    let before_text = before
        .map(|v| format!("{:.decimals$}{value_suffix}", normalize_zero(v)))
        .unwrap_or_else(|| "—".to_string());
    let after_text = after
        .map(|v| format!("{:.decimals$}{value_suffix}", normalize_zero(v)))
        .unwrap_or_else(|| "—".to_string());
    let delta_text = delta
        .map(|v| format!(" ({:+.decimals$}{delta_suffix})", normalize_zero(v)))
        .unwrap_or_default();
    format!("{before_text} → {after_text}{delta_text}")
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

fn escape_table_cell(s: &str) -> String {
    s.replace('|', "\\|").replace(['\r', '\n'], " ")
}
