use crate::diagnostics::{CheckStatus, Severity};
use crate::model::LoadedProject;
use crate::validator::rule_severity;

pub const THRESHOLD_EPSILON: f64 = 1e-9;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BudgetThresholds {
    pub warning_pct: f64,
    pub error_pct: f64,
}

impl BudgetThresholds {
    pub fn valid(warning_pct: f64, error_pct: f64) -> Option<Self> {
        (warning_pct.is_finite()
            && error_pct.is_finite()
            && warning_pct >= 0.0
            && error_pct >= 0.0
            && warning_pct <= error_pct)
            .then_some(Self {
                warning_pct,
                error_pct,
            })
    }
}

#[derive(Debug, Clone, Copy)]
pub struct ThresholdBreach {
    pub code: &'static str,
    pub severity: Severity,
    pub level_name: &'static str,
    pub limit_pct: f64,
}

pub fn compute_pct(load: f64, capacity: Option<f64>) -> Option<f64> {
    match capacity {
        Some(c) if c > 0.0 && c.is_finite() => Some((load / c) * 100.0),
        Some(c) if c == 0.0 && load == 0.0 => Some(0.0),
        _ => None,
    }
}

pub fn severity_to_status(severity: Severity) -> CheckStatus {
    match severity {
        Severity::Error => CheckStatus::Error,
        Severity::Warning => CheckStatus::Warning,
    }
}

pub fn worst_status(a: CheckStatus, b: CheckStatus) -> CheckStatus {
    match (a, b) {
        (CheckStatus::Error, _) | (_, CheckStatus::Error) => CheckStatus::Error,
        (CheckStatus::Warning, _) | (_, CheckStatus::Warning) => CheckStatus::Warning,
        _ => CheckStatus::Ok,
    }
}

pub fn resolve_zero_capacity_breach(
    project: &LoadedProject,
    warn_code: &'static str,
    err_code: &'static str,
) -> Option<(&'static str, Severity)> {
    rule_severity(project, err_code, Severity::Error)
        .map(|sev| (err_code, sev))
        .or_else(|| rule_severity(project, warn_code, Severity::Warning).map(|sev| (warn_code, sev)))
}

pub fn resolve_utilization_breach(
    project: &LoadedProject,
    util_pct: f64,
    thresholds: BudgetThresholds,
    warn_code: &'static str,
    err_code: &'static str,
) -> Option<ThresholdBreach> {
    if util_pct > thresholds.error_pct + THRESHOLD_EPSILON {
        rule_severity(project, err_code, Severity::Error)
            .map(|severity| ThresholdBreach {
                code: err_code,
                severity,
                level_name: "error",
                limit_pct: thresholds.error_pct,
            })
            .or_else(|| {
                rule_severity(project, warn_code, Severity::Warning).map(|severity| {
                    ThresholdBreach {
                        code: warn_code,
                        severity,
                        level_name: "warning",
                        limit_pct: thresholds.warning_pct,
                    }
                })
            })
    } else if util_pct > thresholds.warning_pct + THRESHOLD_EPSILON {
        rule_severity(project, warn_code, Severity::Warning).map(|severity| ThresholdBreach {
            code: warn_code,
            severity,
            level_name: "warning",
            limit_pct: thresholds.warning_pct,
        })
    } else {
        None
    }
}
