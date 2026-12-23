use arction_core::{BandwidthUtilization, check_project, CheckReport, CheckStatus, Severity};
use clap::{Parser, Subcommand, ValueEnum};
use std::path::{Path, PathBuf};
use std::process::ExitCode;

#[derive(Debug, Parser)]
#[command(name = "arction-cli", about = "Arction Architecture-as-Code CLI")]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Debug, Subcommand)]
enum Commands {
    /// Load and validate an Architecture Project
    Check {
        /// Path to the Architecture Project root directory
        #[arg(default_value = ".")]
        path: PathBuf,

        /// Output format
        #[arg(long, value_enum, default_value_t = OutputFormat::Human)]
        format: OutputFormat,
    },
}

#[derive(Debug, Clone, Copy, ValueEnum)]
enum OutputFormat {
    Human,
    Json,
}

fn main() -> ExitCode {
    let cli = Cli::parse();
    match cli.command {
        Commands::Check { path, format } => run_check(&path, format),
    }
}

fn run_check(path: &Path, format: OutputFormat) -> ExitCode {
    let report = check_project(path);
    match format {
        OutputFormat::Json => match serde_json::to_string_pretty(&report) {
            Ok(json) => println!("{json}"),
            Err(err) => {
                eprintln!("failed to serialize check report: {err}");
                return ExitCode::from(1);
            }
        },
        OutputFormat::Human => print_human_report(&report),
    }

    if report.summary.errors > 0 {
        ExitCode::from(1)
    } else {
        ExitCode::SUCCESS
    }
}

fn print_human_report(report: &CheckReport) {
    let status_label = match report.status {
        CheckStatus::Ok => "OK",
        CheckStatus::Warning => "WARNING",
        CheckStatus::Error => "ERROR",
    };

    println!(
        "{status_label}: {} errors, {} warnings ({})",
        report.summary.errors, report.summary.warnings, report.project_root
    );

    for diag in &report.diagnostics {
        let sev = match diag.severity {
            Severity::Error => "error",
            Severity::Warning => "warning",
        };
        let location = match (&diag.file, diag.line) {
            (Some(file), Some(line)) => format!("{file}:{line}"),
            (Some(file), None) => file.clone(),
            (None, _) => "<project>".to_string(),
        };
        let entity_suffix = diag
            .entity_id
            .as_deref()
            .map(|id| format!(" [{id}]"))
            .unwrap_or_default();

        println!(
            "  {sev}[{}]: {location}{entity_suffix}: {}",
            diag.code, diag.message
        );
    }

    let net_budget = &report.budgets.network;
    if !net_budget.networks.is_empty() || !net_budget.links.is_empty() {
        println!(
            "Network Budget (warn > {:.1}%, error > {:.1}%):",
            net_budget.warning_pct, net_budget.error_pct
        );
        for util in net_budget.networks.values() {
            print_bandwidth_line("Network", util);
        }
        for util in net_budget.links.values() {
            print_bandwidth_line("Link", util);
        }
    }
}

fn print_bandwidth_line(kind: &str, util: &BandwidthUtilization) {
    let status = match util.status {
        CheckStatus::Ok => "ok",
        CheckStatus::Warning => "warning",
        CheckStatus::Error => "error",
    };
    match (
        util.max_bandwidth_mbps,
        util.avg_utilization_pct,
        util.peak_utilization_pct,
    ) {
        (Some(cap), Some(avg_pct), Some(peak_pct)) => {
            println!(
                "  {kind} {}: avg {:.2} Mbps ({avg_pct:.1}%), peak {:.2} Mbps ({peak_pct:.1}%) / {cap:.2} Mbps [{status}]",
                util.id, util.avg_mbps, util.peak_mbps
            );
        }
        (Some(cap), _, _) => {
            println!(
                "  {kind} {}: avg {:.2} Mbps, peak {:.2} Mbps / {cap:.2} Mbps [{status}]",
                util.id, util.avg_mbps, util.peak_mbps
            );
        }
        (None, _, _) => {
            println!(
                "  {kind} {}: avg {:.2} Mbps, peak {:.2} Mbps (unbounded) [{status}]",
                util.id, util.avg_mbps, util.peak_mbps
            );
        }
    }
}
