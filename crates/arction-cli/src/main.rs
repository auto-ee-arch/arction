use arction_core::{
    apply_pack, assemble_pages_site_with_options, check_project, check_schemas_in_dir,
    diff_revisions, export_communication_matrix, export_schemas_to_dir, init_project,
    render_diff_markdown, suggest_pack, sync_codeowners, write_matrix_export,
    write_pages_bundle_with_options, BandwidthUtilization, BuildPagesOptions, CheckReport,
    CheckStatus, CompanionFilesConfig, ComputeDimensionUtilization, InitProjectRequest,
    InitTemplate, MatrixExportFormat, MatrixExportOptions, PackOptions, PowerModeUtilization,
    SchemaCheckOutcome, SchemaMismatch, Severity, SyncCodeownersOutcome,
};
use clap::{Parser, Subcommand, ValueEnum};
use std::io::{self, Write};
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
    /// Scaffold a new offline Architecture Project from a built-in template
    Init {
        /// Target directory for the new Architecture Project
        dir: PathBuf,

        /// Built-in starter template
        #[arg(long, value_enum, default_value_t = InitTemplateArg::Minimal)]
        template: InitTemplateArg,

        /// Explicit Architecture Project slug id (derived from name or directory when omitted)
        #[arg(long)]
        id: Option<String>,

        /// Human-readable Architecture Project name
        #[arg(long)]
        name: Option<String>,

        /// Optional Architecture Project description
        #[arg(long)]
        description: Option<String>,

        /// Skip exporting .arction/schemas/*.schema.json and .vscode/settings.json
        #[arg(long)]
        no_schemas: bool,

        /// Skip generating .github/CODEOWNERS
        #[arg(long)]
        no_codeowners: bool,

        /// Generate reusable .github/workflows/{pr-review,deploy-pages}.yml stubs
        #[arg(long)]
        with_workflows: bool,

        /// Generate a starter .gitignore file
        #[arg(long)]
        with_gitignore: bool,
    },
    /// Load and validate an Architecture Project
    Check {
        /// Path to the Architecture Project root directory
        #[arg(default_value = ".")]
        path: PathBuf,

        /// Output format
        #[arg(long, value_enum, default_value_t = OutputFormat::Human)]
        format: OutputFormat,
    },
    /// Compare two Architecture Project revisions (directories or Git refs)
    Diff {
        /// Base Architecture Project directory or Git reference
        #[arg(long)]
        base: String,

        /// Head Architecture Project directory or Git reference
        #[arg(long)]
        head: String,

        /// Repository directory used to resolve Git references (defaults to current directory)
        #[arg(long, default_value = ".")]
        repo: PathBuf,

        /// Output format
        #[arg(long, value_enum, default_value_t = DiffOutputFormat::Markdown)]
        format: DiffOutputFormat,
    },
    /// Export or verify JSON Schema documents for arction.yaml and entity YAML files
    ExportSchema {
        /// Output directory where JSON Schema files will be written or checked
        #[arg(short, long, default_value = ".arction/schemas")]
        out_dir: PathBuf,

        /// Verify that exported JSON Schema files are up to date without modifying them
        #[arg(long)]
        check: bool,
    },
    /// Generate or verify .github/CODEOWNERS from resolved file-level entity Owners
    SyncCodeowners {
        /// Path to the Architecture Project root directory
        #[arg(default_value = ".")]
        path: PathBuf,

        /// Verify that .github/CODEOWNERS is up to date without modifying it
        #[arg(long)]
        check: bool,

        /// Optional output path (defaults to <path>/.github/CODEOWNERS)
        #[arg(short, long)]
        output: Option<PathBuf>,
    },
    /// Compile an Architecture Project into a static model.json bundle or ready-to-deploy Pages site
    BuildPages {
        /// Path to the Architecture Project root directory
        #[arg(default_value = ".")]
        path: PathBuf,

        /// Optional path to a prebuilt arction-pages-ui directory or .tar.gz archive
        #[arg(long)]
        ui_bundle: Option<PathBuf>,

        /// Output directory or .json file path (writes <dir>/model.json for directories; must be a directory with --ui-bundle)
        #[arg(short, long, default_value = "model.json")]
        out: PathBuf,

        /// Precompute deterministic diff.json comparisons from one or more Git base refs to the current revision (repeatable)
        #[arg(long = "compare", value_name = "REF")]
        compare: Vec<String>,
    },
    /// Generate or apply deterministic draft Packing for unpacked cross-Node Interfaces (schema v2)
    Pack {
        /// Path to the Architecture Project root directory
        #[arg(default_value = ".")]
        path: PathBuf,

        /// Suggest a deterministic draft YAML patch without mutating the project unless --apply is also set
        #[arg(long)]
        suggest: bool,

        /// Apply the suggested Packing atomically with comment-preserving YAML writes
        #[arg(long)]
        apply: bool,

        /// Output format (yaml prints the draft patch; json prints the structured plan and file preview)
        #[arg(long, value_enum, default_value_t = PackOutputFormat::Yaml)]
        format: PackOutputFormat,

        /// Optional Interface ID(s) to pack (repeatable; defaults to all unpacked cross-Node Interfaces)
        #[arg(long = "interface")]
        interfaces: Vec<String>,

        /// Optional target communication YAML file relative to the Architecture Project root
        #[arg(long)]
        target_file: Option<String>,
    },
    /// Export the derived Communication Matrix to CSV, XLSX, HTML, per-bus DBC or LDF
    ExportMatrix {
        /// Path to the Architecture Project root directory
        #[arg(default_value = ".")]
        path: PathBuf,

        /// Export format
        #[arg(long, value_enum)]
        format: MatrixFormatArg,

        /// File or directory (all DBC/LDF buses require a directory). Single file defaults to stdout.
        #[arg(short, long)]
        out: Option<PathBuf>,

        /// Optional Network ID filter
        #[arg(long)]
        network: Option<String>,
    },
}

#[derive(Debug, Clone, Copy, ValueEnum)]
enum InitTemplateArg {
    Blank,
    Minimal,
}

impl From<InitTemplateArg> for InitTemplate {
    fn from(value: InitTemplateArg) -> Self {
        match value {
            InitTemplateArg::Blank => Self::Blank,
            InitTemplateArg::Minimal => Self::Minimal,
        }
    }
}

#[derive(Debug, Clone, Copy, ValueEnum)]
enum OutputFormat {
    Human,
    Json,
}

#[derive(Debug, Clone, Copy, ValueEnum)]
enum DiffOutputFormat {
    Markdown,
    Json,
}

#[derive(Debug, Clone, Copy, ValueEnum)]
enum PackOutputFormat {
    Yaml,
    Json,
}

#[derive(Debug, Clone, Copy, ValueEnum)]
enum MatrixFormatArg {
    Csv,
    Xlsx,
    Html,
    Dbc,
    Ldf,
}

impl From<MatrixFormatArg> for MatrixExportFormat {
    fn from(value: MatrixFormatArg) -> Self {
        match value {
            MatrixFormatArg::Csv => Self::Csv,
            MatrixFormatArg::Xlsx => Self::Xlsx,
            MatrixFormatArg::Html => Self::Html,
            MatrixFormatArg::Dbc => Self::Dbc,
            MatrixFormatArg::Ldf => Self::Ldf,
        }
    }
}

fn main() -> ExitCode {
    let cli = Cli::parse();
    match cli.command {
        Commands::Init {
            dir,
            template,
            id,
            name,
            description,
            no_schemas,
            no_codeowners,
            with_workflows,
            with_gitignore,
        } => run_init(InitProjectRequest {
            target_dir: dir,
            template: template.into(),
            project_id: id,
            project_name: name,
            description,
            companion_files: CompanionFilesConfig {
                schemas: !no_schemas,
                codeowners: !no_codeowners,
                workflows: with_workflows,
                gitignore: with_gitignore,
                workflow_release_tag: None,
            },
            ..InitProjectRequest::default()
        }),
        Commands::Check { path, format } => run_check(&path, format),
        Commands::Diff {
            base,
            head,
            repo,
            format,
        } => run_diff(&repo, &base, &head, format),
        Commands::ExportSchema { out_dir, check } => run_export_schema(&out_dir, check),
        Commands::SyncCodeowners {
            path,
            check,
            output,
        } => run_sync_codeowners(&path, output.as_deref(), check),
        Commands::BuildPages {
            path,
            ui_bundle,
            out,
            compare,
        } => run_build_pages(&path, ui_bundle.as_deref(), &out, compare),
        Commands::Pack {
            path,
            suggest,
            apply,
            format,
            interfaces,
            target_file,
        } => run_pack(&path, suggest, apply, format, interfaces, target_file),
        Commands::ExportMatrix {
            path,
            format,
            out,
            network,
        } => run_export_matrix(&path, format.into(), out.as_deref(), network),
    }
}

fn run_export_matrix(
    path: &Path,
    format: MatrixExportFormat,
    out: Option<&Path>,
    network: Option<String>,
) -> ExitCode {
    let options = MatrixExportOptions { network };
    match out {
        Some(target) => match write_matrix_export(path, format, target, &options) {
            Ok((written_path, _)) => {
                println!("{}", written_path.display());
                ExitCode::SUCCESS
            }
            Err(err) => {
                eprintln!("ERROR: {err}");
                ExitCode::from(1)
            }
        },
        None => match export_communication_matrix(path, format, &options) {
            Ok(bytes) => {
                let mut stdout = io::stdout().lock();
                if let Err(err) = stdout.write_all(&bytes) {
                    eprintln!("ERROR: failed to write matrix export to stdout: {err}");
                    return ExitCode::from(1);
                }
                ExitCode::SUCCESS
            }
            Err(err) => {
                eprintln!("ERROR: {err}");
                ExitCode::from(1)
            }
        },
    }
}

fn run_pack(
    path: &Path,
    suggest: bool,
    apply: bool,
    format: PackOutputFormat,
    interfaces: Vec<String>,
    target_file: Option<String>,
) -> ExitCode {
    if !suggest && !apply {
        eprintln!(
            "ERROR: specify --suggest to preview a draft Packing patch (add --apply to write files)"
        );
        return ExitCode::from(2);
    }

    let options = PackOptions {
        interface_ids: (!interfaces.is_empty()).then_some(interfaces),
        target_file,
    };

    let result = if apply {
        apply_pack(path, &options).map(|outcome| {
            print_pack_output(format, || serde_json::to_string_pretty(&outcome), || {
                if outcome.written_files.is_empty() {
                    println!("# No unpacked cross-Node Interfaces found.");
                } else {
                    println!(
                        "Applied Auto-pack ({} entities across {} file(s)):",
                        outcome.created_entities.len(),
                        outcome.written_files.len()
                    );
                    for file in &outcome.written_files {
                        println!("  {file}");
                    }
                }
            })
        })
    } else {
        suggest_pack(path, &options).map(|plan| {
            print_pack_output(format, || serde_json::to_string_pretty(&plan), || {
                for msg in &plan.conflict_messages {
                    eprintln!("WARNING: {msg}");
                }
                if plan.draft_yaml.is_empty() && !plan.has_conflicts {
                    println!("# No unpacked cross-Node Interfaces found.");
                } else {
                    print!("{}", plan.draft_yaml);
                }
            })
        })
    };
    result.unwrap_or_else(|err| {
        eprintln!("ERROR: {err}");
        ExitCode::FAILURE
    })
}

fn print_pack_output(
    format: PackOutputFormat,
    json: impl FnOnce() -> serde_json::Result<String>,
    yaml: impl FnOnce(),
) -> ExitCode {
    if matches!(format, PackOutputFormat::Yaml) {
        yaml();
        return ExitCode::SUCCESS;
    }
    match json() {
        Ok(json) => {
            println!("{json}");
            ExitCode::SUCCESS
        }
        Err(err) => {
            eprintln!("ERROR: failed to serialize pack output: {err}");
            ExitCode::FAILURE
        }
    }
}

fn run_init(request: InitProjectRequest) -> ExitCode {
    match init_project(&request) {
        Ok(outcome) => {
            println!(
                "Initialized Architecture Project at {} ({} files)",
                outcome.target_dir.display(),
                outcome.created_files.len()
            );
            for file in &outcome.created_files {
                println!("  {file}");
            }
            ExitCode::SUCCESS
        }
        Err(err) => {
            eprintln!("ERROR: {err}");
            ExitCode::from(1)
        }
    }
}

fn run_build_pages(
    path: &Path,
    ui_bundle: Option<&Path>,
    out: &Path,
    compare: Vec<String>,
) -> ExitCode {
    let options = BuildPagesOptions {
        compare_refs: compare,
    };
    let result = match ui_bundle {
        Some(bundle) => assemble_pages_site_with_options(path, bundle, out, &options),
        None => write_pages_bundle_with_options(path, out, &options),
    };
    match result {
        Ok(written_path) => {
            println!("{}", written_path.display());
            ExitCode::SUCCESS
        }
        Err(err) => {
            eprintln!("ERROR: {err}");
            ExitCode::from(1)
        }
    }
}

fn run_diff(repo: &Path, base: &str, head: &str, format: DiffOutputFormat) -> ExitCode {
    match diff_revisions(repo, base, head) {
        Ok(report) => match format {
            DiffOutputFormat::Json => match serde_json::to_string_pretty(&report) {
                Ok(json) => {
                    println!("{json}");
                    ExitCode::SUCCESS
                }
                Err(err) => {
                    eprintln!("ERROR: failed to serialize diff report: {err}");
                    ExitCode::from(1)
                }
            },
            DiffOutputFormat::Markdown => {
                print!("{}", render_diff_markdown(&report));
                ExitCode::SUCCESS
            }
        },
        Err(err) => {
            eprintln!("ERROR: {err}");
            ExitCode::from(1)
        }
    }
}

fn run_sync_codeowners(path: &Path, output: Option<&Path>, check: bool) -> ExitCode {
    match sync_codeowners(path, output, check) {
        Ok(SyncCodeownersOutcome::UpToDate { path, rule_count }) => {
            println!("OK: {} is up to date ({rule_count} rules)", path.display());
            ExitCode::SUCCESS
        }
        Ok(SyncCodeownersOutcome::Updated { path, rule_count }) => {
            println!("Updated {} ({rule_count} rules)", path.display());
            ExitCode::SUCCESS
        }
        Ok(SyncCodeownersOutcome::OutOfDate { path, diff }) => {
            eprintln!(
                "ERROR: {} is out of date. Run `arction-cli sync-codeowners` to update it.\n{diff}",
                path.display()
            );
            // Exit 3 for CODEOWNERS drift so callers can distinguish it from general errors (1)
            // and clap argument-parsing errors (2).
            ExitCode::from(3)
        }
        Err(err) => {
            eprintln!("ERROR: {err}");
            ExitCode::from(1)
        }
    }
}

fn run_export_schema(out_dir: &Path, check: bool) -> ExitCode {
    if check {
        return match check_schemas_in_dir(out_dir) {
            Ok(SchemaCheckOutcome::UpToDate { count }) => {
                println!(
                    "OK: JSON Schemas in {} are up to date ({count} files)",
                    out_dir.display()
                );
                ExitCode::SUCCESS
            }
            Ok(SchemaCheckOutcome::OutOfDate { mismatches }) => {
                eprintln!(
                    "ERROR: JSON Schemas in {} are out of date. Run `arction-cli export-schema --out-dir {}` to refresh them:",
                    out_dir.display(),
                    out_dir.display()
                );
                for mismatch in mismatches {
                    match mismatch {
                        SchemaMismatch::Missing(path) => {
                            eprintln!("  missing: {}", path.display());
                        }
                        SchemaMismatch::OutOfDate(path) => {
                            eprintln!("  stale:   {}", path.display());
                        }
                    }
                }
                ExitCode::from(1)
            }
            Err(err) => {
                eprintln!(
                    "ERROR: failed to check JSON Schemas in {}: {err}",
                    out_dir.display()
                );
                ExitCode::from(1)
            }
        };
    }

    match export_schemas_to_dir(out_dir) {
        Ok(paths) => {
            for path in &paths {
                println!("{}", path.display());
            }
            ExitCode::SUCCESS
        }
        Err(err) => {
            eprintln!(
                "failed to export JSON Schemas to {}: {err}",
                out_dir.display()
            );
            ExitCode::from(1)
        }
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
        "{status_label}: Problems ({} errors, {} warnings) — {}",
        report.summary.errors, report.summary.warnings, report.project_root
    );

    for problem in &report.problems {
        let sev = match problem.severity {
            Severity::Error => "error",
            Severity::Warning => "warning",
        };
        let location = match (&problem.file, problem.line) {
            (Some(file), Some(line)) => format!("{file}:{line}"),
            (Some(file), None) => file.clone(),
            (None, _) => "<project>".to_string(),
        };
        let entity_suffix = problem
            .entity_id
            .as_deref()
            .map(|id| format!(" [{id}]"))
            .unwrap_or_default();

        println!(
            "  {sev}[{}]: {location}{entity_suffix}: {}",
            problem.code, problem.message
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

    let power_budget = &report.budgets.power;
    if !power_budget.rails.is_empty() || !power_budget.channels.is_empty() {
        let mut mode_overrides: Vec<String> = Vec::new();
        for mode in &power_budget.power_modes {
            if let Some(t) = power_budget.mode_thresholds.get(mode) {
                if (t.warning_pct - power_budget.warning_pct).abs() > 1e-9
                    || (t.error_pct - power_budget.error_pct).abs() > 1e-9
                {
                    mode_overrides.push(format!(
                        "{mode}: warn > {:.1}%, error > {:.1}%",
                        t.warning_pct, t.error_pct
                    ));
                }
            }
        }
        let overrides_suffix = if mode_overrides.is_empty() {
            String::new()
        } else {
            format!("; {}", mode_overrides.join("; "))
        };
        println!(
            "Power Budget (warn > {:.1}%, error > {:.1}%{overrides_suffix}):",
            power_budget.warning_pct, power_budget.error_pct
        );
        for rail in power_budget.rails.values() {
            println!(
                "  PowerRail {} ({:.1}V) [{}]:",
                rail.id,
                rail.voltage_v,
                status_str(rail.status)
            );
            for mode in &power_budget.power_modes {
                if let Some(util) = rail.modes.get(mode) {
                    print_power_mode_line(mode, util);
                }
            }
        }
        for ch in power_budget.channels.values() {
            let v_label = ch
                .voltage_v
                .map(|v| format!("{v:.1}V"))
                .unwrap_or_else(|| "unknown V".to_string());
            println!(
                "  PowerChannel {} ({v_label}) [{}]:",
                ch.id,
                status_str(ch.status)
            );
            for mode in &power_budget.power_modes {
                if let Some(util) = ch.modes.get(mode) {
                    print_power_mode_line(mode, util);
                }
            }
        }
    }

    let compute_budget = &report.budgets.compute;
    let active_nodes: Vec<_> = compute_budget
        .nodes
        .values()
        .filter(|n| !n.dimensions.is_empty() || !n.partitions.is_empty() || !n.functions.is_empty())
        .collect();
    if !active_nodes.is_empty() {
        println!(
            "Compute Budget (warn > {:.1}%, error > {:.1}%):",
            compute_budget.warning_pct, compute_budget.error_pct
        );
        for node in active_nodes {
            println!(
                "  Node {} ({} functions) [{}]:",
                node.id,
                node.functions.len(),
                status_str(node.status)
            );
            for (dim, util) in &node.dimensions {
                print_compute_dimension_line("    ", dim, util);
            }
            for part in node.partitions.values() {
                println!(
                    "    ComputePartition {} ({} functions) [{}]:",
                    part.id,
                    part.functions.len(),
                    status_str(part.status)
                );
                for (dim, util) in &part.dimensions {
                    print_compute_dimension_line("      ", dim, util);
                }
            }
        }
    }

    let reprog_budget = &report.budgets.reprogramming;
    if !reprog_budget.nodes.is_empty() {
        println!(
            "Reprogramming Budget (efficiency {:.2}, warn > {:.1}%, error > {:.1}%):",
            reprog_budget.efficiency, reprog_budget.warning_pct, reprog_budget.error_pct
        );
        for node in reprog_budget.nodes.values() {
            let bn_part = match (
                node.bottleneck_kind,
                node.bottleneck_id.as_deref(),
                node.bottleneck_mbps,
            ) {
                (Some(kind), Some(id), Some(cap)) => {
                    let unit = arction_core::bandwidth::BandwidthUnit::for_capacity(Some(cap));
                    format!(" via {} {} ({})", kind.display_name(), id, unit.measurement(cap))
                }
                _ => String::new(),
            };
            match (node.estimated_time_min, node.utilization_pct) {
                (Some(est), Some(pct)) => {
                    println!(
                        "  Node {}: {:.2} / {:.2} min ({pct:.1}%, {:.2} MB){bn_part} [{}]",
                        node.node_id,
                        est,
                        node.max_time_min,
                        node.image_mb,
                        status_str(node.status)
                    );
                }
                _ => {
                    println!(
                        "  Node {}: n/a / {:.2} min ({:.2} MB){bn_part} [{}]",
                        node.node_id,
                        node.max_time_min,
                        node.image_mb,
                        status_str(node.status)
                    );
                }
            }
        }
    }
}

fn print_compute_dimension_line(indent: &str, dim: &str, util: &ComputeDimensionUtilization) {
    let status = status_str(util.status);
    match (util.capacity, util.utilization_pct) {
        (Some(cap), Some(pct)) => {
            println!(
                "{indent}{dim}: {:.2} / {cap:.2} ({pct:.1}%) [{status}]",
                util.demand
            );
        }
        (Some(cap), None) => {
            println!("{indent}{dim}: {:.2} / {cap:.2} [{status}]", util.demand);
        }
        (None, _) => {
            println!("{indent}{dim}: {:.2} (unbounded) [{status}]", util.demand);
        }
    }
}

fn status_str(status: CheckStatus) -> &'static str {
    match status {
        CheckStatus::Ok => "ok",
        CheckStatus::Warning => "warning",
        CheckStatus::Error => "error",
    }
}

fn print_power_mode_line(mode: &str, util: &PowerModeUtilization) {
    use arction_core::power_budget::format_current;
    let current_part = match (util.current_a, util.max_current_a) {
        (Some(i), Some(cap)) => format!(", {} / {}", format_current(i), format_current(cap)),
        (Some(i), None) => format!(", {}", format_current(i)),
        (None, _) => String::new(),
    };
    let power_cap_part = util
        .max_power_w
        .map(|cap| format!(" / {cap:.2} W"))
        .unwrap_or_default();
    let pct_part = match util.utilization_pct {
        Some(pct) => format!(" ({pct:.1}%)"),
        None if util.max_power_w.is_none() && util.max_current_a.is_none() => {
            " (unbounded)".to_string()
        }
        None => String::new(),
    };
    println!(
        "    {mode}: {:.2} W{power_cap_part}{current_part}{pct_part} [{}]",
        util.power_w,
        status_str(util.status)
    );
}

fn print_bandwidth_line(kind: &str, util: &BandwidthUtilization) {
    let status = status_str(util.status);
    let unit = arction_core::bandwidth::BandwidthUnit::for_capacity(util.max_bandwidth_mbps);
    let pct = |p: Option<f64>| p.map(|v| format!(" ({v:.1}%)")).unwrap_or_default();
    let peak = match util.max_bandwidth_mbps {
        Some(cap) => format!(
            "{} / {}",
            unit.load(util.peak_mbps),
            unit.measurement(cap)
        ),
        None => format!("{} (unbounded)", unit.measurement(util.peak_mbps)),
    };
    println!(
        "  {kind} {}: avg {}{}, peak {peak}{} [{status}]",
        util.id,
        unit.measurement(util.avg_mbps),
        pct(util.avg_utilization_pct),
        pct(util.peak_utilization_pct)
    );
}
