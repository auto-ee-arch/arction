use serde_json::Value;
use std::fs;
use std::path::Path;
use std::process::Command;
use tempfile::TempDir;

fn arction_cli() -> Command {
    Command::new(env!("CARGO_BIN_EXE_arction-cli"))
}

fn assert_project_checks(target: &Path) -> Value {
    let manifest = fs::read_to_string(target.join("arction.yaml")).unwrap();
    assert!(manifest.lines().any(|line| line == "schema_version: 2"));
    assert!(target.join("communication/communication.yaml").is_file());
    let settings: Value = serde_json::from_slice(
        &fs::read(target.join(".vscode/settings.json")).unwrap(),
    ).unwrap();
    assert_eq!(
        settings["yaml.schemas"]["./.arction/schemas/communication.schema.json"],
        "communication/**/*.y*ml"
    );
    let check = arction_cli()
        .args(["check", target.to_str().unwrap(), "--format", "json"])
        .output()
        .expect("run arction-cli check");
    assert!(
        check.status.success(),
        "check failed:\n{}",
        String::from_utf8_lossy(&check.stderr)
    );
    let report: Value = serde_json::from_slice(&check.stdout).expect("parse check json");

    assert_eq!(report["summary"]["errors"], 0);

    let schema_check = arction_cli()
        .args([
            "export-schema",
            "--out-dir",
            target.join(".arction/schemas").to_str().unwrap(),
            "--check",
        ])
        .output()
        .expect("run export-schema --check");
    assert!(
        schema_check.status.success(),
        "export-schema --check failed:\n{}",
        String::from_utf8_lossy(&schema_check.stderr)
    );

    let codeowners_check = arction_cli()
        .args(["sync-codeowners", target.to_str().unwrap(), "--check"])
        .output()
        .expect("run sync-codeowners --check");
    assert!(
        codeowners_check.status.success(),
        "sync-codeowners --check failed:\n{}",
        String::from_utf8_lossy(&codeowners_check.stderr)
    );

    report
}

#[test]
fn cli_init_blank_passes_check_schema_check_and_codeowners_check() {
    let parent = TempDir::new().expect("create parent tempdir");
    let target = parent.path().join("blank-vehicle");

    let init = arction_cli()
        .args(["init", target.to_str().unwrap(), "--template", "blank"])
        .output()
        .expect("run arction-cli init");
    assert!(
        init.status.success(),
        "expected init success, stderr:\n{}",
        String::from_utf8_lossy(&init.stderr)
    );
    assert!(!target.join(".git").exists(), "init must not run git init");

    let report = assert_project_checks(&target);
    assert_eq!(report["status"], "ok");
    assert_eq!(report["summary"]["entities"]["nodes"], 0);
}

#[test]
fn cli_init_minimal_with_metadata_workflows_and_gitignore_passes_all_checks() {
    let parent = TempDir::new().expect("create parent tempdir");
    let target = parent.path().join("alpha-program");

    let init = arction_cli()
        .args([
            "init",
            target.to_str().unwrap(),
            "--template",
            "minimal",
            "--id",
            "vehicle-alpha",
            "--name",
            "Vehicle Alpha E/E",
            "--description",
            "Alpha architecture baseline",
            "--with-workflows",
            "--with-gitignore",
        ])
        .output()
        .expect("run arction-cli init minimal");
    assert!(
        init.status.success(),
        "expected init minimal success, stderr:\n{}",
        String::from_utf8_lossy(&init.stderr)
    );

    let manifest = fs::read_to_string(target.join("arction.yaml")).expect("read arction.yaml");
    assert!(manifest.contains("id: vehicle-alpha"));
    assert!(manifest.contains("name: Vehicle Alpha E/E"));
    assert!(manifest.contains("description: Alpha architecture baseline"));
    assert!(target.join(".github/workflows/pr-review.yml").is_file());
    assert!(target.join(".github/workflows/deploy-pages.yml").is_file());
    assert!(target.join(".gitignore").is_file());
    assert!(target.join(".vscode/settings.json").is_file());
    assert!(target.join(".github/CODEOWNERS").is_file());

    let report = assert_project_checks(&target);
    assert_eq!(report["status"], "warning");
    assert_eq!(report["summary"]["warnings"], 1);
    assert_eq!(report["problems"][0]["code"], "unattached_network");
    assert_eq!(report["problems"][0]["entity_id"], "net-canfd-front");
    assert_eq!(report["summary"]["entities"]["nodes"], 2);
    assert_eq!(report["summary"]["entities"]["networks"], 1);
    assert_eq!(report["summary"]["entities"]["links"], 1);
    assert_eq!(report["summary"]["entities"]["power_rails"], 1);
    assert_eq!(report["summary"]["entities"]["power_channels"], 1);
    assert_eq!(report["summary"]["entities"]["functions"], 2);
    assert_eq!(report["summary"]["entities"]["interfaces"], 1);
    assert_eq!(report["summary"]["entities"]["function_allocations"], 2);
    let link_peak = report["budgets"]["network"]["links"]["link-ccu-zone-front"]["peak_mbps"]
        .as_f64()
        .expect("starter link peak_mbps");
    assert_eq!(link_peak, 0.0);
}

#[test]
fn cli_init_respects_no_schemas_and_no_codeowners_flags() {
    let parent = TempDir::new().expect("create parent tempdir");
    let target = parent.path().join("lean-project");

    let init = arction_cli()
        .args([
            "init",
            target.to_str().unwrap(),
            "--no-schemas",
            "--no-codeowners",
        ])
        .output()
        .expect("run arction-cli init --no-schemas --no-codeowners");
    assert!(
        init.status.success(),
        "stderr:\n{}",
        String::from_utf8_lossy(&init.stderr)
    );
    assert!(!target.join(".arction/schemas").exists());
    assert!(!target.join(".vscode/settings.json").exists());
    assert!(!target.join(".github/CODEOWNERS").exists());

    let check = arction_cli()
        .args(["check", target.to_str().unwrap()])
        .output()
        .expect("run check");
    assert!(check.status.success());
}

#[test]
fn cli_init_succeeds_in_cloned_git_repo_and_rejects_conflicts_and_invalid_id() {
    let parent = TempDir::new().expect("create parent tempdir");
    let repo = parent.path().join("cloned-repo");
    fs::create_dir(&repo).expect("create repo dir");

    let git_init = Command::new("git")
        .args(["init", "-q"])
        .current_dir(&repo)
        .status()
        .expect("git init");
    assert!(git_init.success());

    fs::write(repo.join("README.md"), "# Cloned Repo\n").expect("write README");
    fs::write(repo.join("LICENSE"), "MIT\n").expect("write LICENSE");
    let head_before = fs::read(repo.join(".git/HEAD")).expect("read .git/HEAD");

    let init = arction_cli()
        .args(["init", repo.to_str().unwrap()])
        .output()
        .expect("run init in cloned repo");
    assert!(
        init.status.success(),
        "expected success in cloned repo, stderr:\n{}",
        String::from_utf8_lossy(&init.stderr)
    );
    assert_eq!(
        fs::read_to_string(repo.join("README.md")).unwrap(),
        "# Cloned Repo\n"
    );
    assert_eq!(fs::read_to_string(repo.join("LICENSE")).unwrap(), "MIT\n");
    assert_eq!(fs::read(repo.join(".git/HEAD")).unwrap(), head_before);
    assert!(!repo.join(".git/index").exists());

    // Running init again must fail non-zero due to existing arction.yaml and scheduled files.
    let second_init = arction_cli()
        .args(["init", repo.to_str().unwrap()])
        .output()
        .expect("run second init");
    assert!(!second_init.status.success());
    let stderr = String::from_utf8_lossy(&second_init.stderr);
    assert!(
        stderr.contains("arction.yaml"),
        "expected conflict message mentioning arction.yaml, got:\n{stderr}"
    );

    // Invalid project id must fail validation with non-zero exit and create nothing.
    let bad_dir = parent.path().join("bad-id-project");
    let bad_init = arction_cli()
        .args(["init", bad_dir.to_str().unwrap(), "--id", "Not Valid Slug!"])
        .output()
        .expect("run init with invalid id");
    assert!(!bad_init.status.success());
    let bad_stderr = String::from_utf8_lossy(&bad_init.stderr);
    assert!(
        bad_stderr.contains("invalid_slug_id"),
        "expected invalid_slug_id problem, got:\n{bad_stderr}"
    );
    assert!(!bad_dir.exists(), "invalid init must not create target dir");
}
