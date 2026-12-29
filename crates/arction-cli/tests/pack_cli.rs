use serde_json::Value;
use std::fs;
use std::path::Path;
use std::process::Command;
use tempfile::TempDir;

fn arction_cli() -> Command {
    Command::new(env!("CARGO_BIN_EXE_arction-cli"))
}

fn write_file(root: &Path, rel: &str, content: &str) {
    let path = root.join(rel);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(path, content).unwrap();
}

fn copy_dir_recursive(src: &Path, dst: &Path) {
    fs::create_dir_all(dst).unwrap();
    for entry in fs::read_dir(src).unwrap() {
        let entry = entry.unwrap();
        let name = entry.file_name();
        if name == ".git" {
            continue;
        }
        let src_path = entry.path();
        let dst_path = dst.join(name);
        if entry.file_type().unwrap().is_dir() {
            copy_dir_recursive(&src_path, &dst_path);
        } else {
            fs::copy(&src_path, &dst_path).unwrap();
        }
    }
}

#[test]
fn cli_pack_suggest_against_temp_copy_of_ee_arch_example3_previews_without_mutating_then_applies() {
    let example3 = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../ee-arch-example3");
    if !example3.join("arction.yaml").exists() {
        return;
    }
    let dir = TempDir::new().unwrap();
    copy_dir_recursive(&example3, dir.path());

    write_file(
        dir.path(),
        "logical/unpacked-cli.yaml",
        r#"
interfaces:
  - id: if-cli-canfd
    name: CLI Draft CAN-FD Signal
    kind: signal
    domain: domain-adas
    producer: fn-front-radar-acq
    consumers: [fn-front-zone-io]
    payload_bytes: 6
    rate_hz: 100
    data_elements:
      - id: de-cli-ax
        name: Accel X
        type: int
        length_bits: 16
      - id: de-cli-ay
        name: Accel Y
        type: int
        length_bits: 16
  - id: if-cli-lin
    name: CLI Draft LIN Signal
    kind: signal
    domain: domain-body
    producer: fn-latch-drive
    consumers: [fn-rear-access-ctrl]
    payload_bytes: 2
    rate_hz: 20
  - id: if-cli-udp
    name: CLI Draft UDP Signal
    kind: signal
    domain: domain-adas
    producer: fn-camera-capture
    consumers: [fn-perception]
    payload_bytes: 32
    rate_hz: 50
    vlan_id: 10
  - id: if-cli-service
    name: CLI Draft Cockpit Service
    kind: service
    domain: domain-cockpit
    producer: fn-cluster-hmi
    consumers: [fn-display-render]
    avg_mbps: 3.0
    peak_mbps: 6.0
    vlan_id: 20
  - id: if-cli-intra
    name: CLI Draft Intra CCU Signal
    kind: signal
    domain: domain-adas
    producer: fn-perception
    consumers: [fn-sensor-fusion]
    payload_bytes: 8
    rate_hz: 50
"#,
    );

    // 1. Default YAML preview must exit 0, print valid draft YAML, and NOT mutate disk.
    let yaml_out = arction_cli()
        .args(["pack", dir.path().to_str().unwrap(), "--suggest"])
        .output()
        .expect("run arction-cli pack --suggest");
    assert!(
        yaml_out.status.success(),
        "pack --suggest failed:\n{}",
        String::from_utf8_lossy(&yaml_out.stderr)
    );
    let draft_yaml = String::from_utf8(yaml_out.stdout).unwrap();
    let parsed: arction_core::model::CommunicationFile =
        serde_yaml_ng::from_str(&draft_yaml).expect("stdout must be valid CommunicationFile YAML");
    assert_eq!(parsed.pdus.len(), 3);
    assert_eq!(parsed.frames.len(), 2);
    assert_eq!(parsed.schedule_tables.len(), 1);
    assert_eq!(parsed.socket_connections.len(), 1);
    assert_eq!(parsed.service_bindings.len(), 1);
    assert!(
        !dir.path().join("communication/auto-pack.yaml").exists(),
        "pack --suggest must not write files without --apply"
    );

    // 2. Structured JSON preview must include file_patches and validation preview without mutating disk.
    let json_out = arction_cli()
        .args([
            "pack",
            dir.path().to_str().unwrap(),
            "--suggest",
            "--format",
            "json",
        ])
        .output()
        .expect("run arction-cli pack --suggest --format json");
    assert!(
        json_out.status.success(),
        "pack --suggest --format json failed:\n{}",
        String::from_utf8_lossy(&json_out.stderr)
    );
    let plan: Value = serde_json::from_slice(&json_out.stdout).unwrap();
    assert_eq!(
        plan["ordered_interface_ids"],
        serde_json::json!(["if-cli-canfd", "if-cli-udp", "if-cli-lin", "if-cli-service"])
    );
    assert_eq!(plan["has_conflicts"], false);
    assert_eq!(plan["remaining_unpacked"].as_array().unwrap().len(), 0);
    assert_eq!(plan["file_patches"].as_array().unwrap().len(), 1);
    assert!(!dir.path().join("communication/auto-pack.yaml").exists());

    // 3. Explicit --apply writes communication/auto-pack.yaml and clears all unpacked_interface Errors.
    let apply_out = arction_cli()
        .args([
            "pack",
            dir.path().to_str().unwrap(),
            "--suggest",
            "--apply",
            "--format",
            "json",
        ])
        .output()
        .expect("run arction-cli pack --suggest --apply");
    assert!(
        apply_out.status.success(),
        "pack --suggest --apply failed:\n{}",
        String::from_utf8_lossy(&apply_out.stderr)
    );
    let outcome: Value = serde_json::from_slice(&apply_out.stdout).unwrap();
    assert_eq!(
        outcome["written_files"],
        serde_json::json!(["communication/auto-pack.yaml"])
    );
    assert!(dir.path().join("communication/auto-pack.yaml").exists());

    let check_out = arction_cli()
        .args(["check", dir.path().to_str().unwrap(), "--format", "json"])
        .output()
        .expect("run arction-cli check");
    assert!(
        check_out.status.success(),
        "check after apply failed:\n{}",
        String::from_utf8_lossy(&check_out.stdout)
    );
    let check_json: Value = serde_json::from_slice(&check_out.stdout).unwrap();
    assert_eq!(check_json["summary"]["errors"], 0);
    let unpacked_after: Vec<_> = check_json["problems"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|p| p["code"] == "unpacked_interface")
        .collect();
    assert!(unpacked_after.is_empty());

    // 4. Subsequent pack --suggest is cleanly empty.
    let second_out = arction_cli()
        .args(["pack", dir.path().to_str().unwrap(), "--suggest"])
        .output()
        .expect("run second pack --suggest");
    assert!(second_out.status.success());
    let second_text = String::from_utf8(second_out.stdout).unwrap();
    assert!(second_text.contains("No unpacked cross-Node Interfaces"));
}

#[test]
fn cli_pack_suggest_rejects_v1_and_supports_target_file_and_interface_filter() {
    // v1 minimal-project fixture should fail clearly.
    let v1_fixture =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/fixtures/minimal-project");
    let v1_out = arction_cli()
        .args(["pack", v1_fixture.to_str().unwrap(), "--suggest"])
        .output()
        .expect("run pack on v1 fixture");
    assert!(!v1_out.status.success());
    let stderr = String::from_utf8_lossy(&v1_out.stderr);
    assert!(
        stderr.contains("schema_version: 2"),
        "expected schema_version: 2 error, got: {stderr}"
    );

    // Test --interface filter and --target-file comment preservation on a temp v2 project.
    let dir = filter_project();
    let out = arction_cli()
        .args([
            "pack",
            dir.path().to_str().unwrap(),
            "--suggest",
            "--interface",
            "if-one",
            "--target-file",
            "communication/custom.yaml",
            "--apply",
        ])
        .output()
        .expect("run filtered pack --apply");
    assert!(
        out.status.success(),
        "filtered pack failed:\n{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let custom = fs::read_to_string(dir.path().join("communication/custom.yaml")).unwrap();
    assert!(custom.contains("# Keep this header comment"));
    assert!(custom.contains("pdu-one"));
    assert!(!custom.contains("pdu-two"));
}

fn filter_project() -> TempDir {
    let dir = TempDir::new().unwrap();
    write_file(
        dir.path(),
        "arction.yaml",
        "schema_version: 2\nproject:\n  id: cli-filter\n  name: CLI Filter\n",
    );
    write_file(
        dir.path(),
        "teams.yaml",
        "teams:\n  - { id: team-a, name: Team A, github_team: '@org/a' }\ndomains:\n  - { id: dom-a, name: Domain A, default_owner: team-a }\n",
    );
    write_file(
        dir.path(),
        "physical/nodes/nodes.yaml",
        "nodes:\n  - { id: n1, name: N1, kind: ecu, domain: dom-a }\n  - { id: n2, name: N2, kind: ecu, domain: dom-a }\n",
    );
    write_file(
        dir.path(),
        "physical/networks/nets.yaml",
        "networks:\n  - { id: net-can, name: CAN, technology: can_fd, topology: bus, max_bandwidth_mbps: 5.0, domain: dom-a }\nlinks:\n  - { id: l1, name: L1, from_node: n1, network: net-can, domain: dom-a }\n  - { id: l2, name: L2, from_node: n2, network: net-can, domain: dom-a }\n",
    );
    write_file(
        dir.path(),
        "logical/sig.yaml",
        "functions:\n  - { id: f1, name: F1, domain: dom-a }\n  - { id: f2, name: F2, domain: dom-a }\ninterfaces:\n  - { id: if-one, name: One, kind: signal, domain: dom-a, producer: f1, consumers: [f2], payload_bytes: 4, rate_hz: 50 }\n  - { id: if-two, name: Two, kind: signal, domain: dom-a, producer: f1, consumers: [f2], payload_bytes: 4, rate_hz: 10 }\n",
    );
    write_file(
        dir.path(),
        "allocations/alloc.yaml",
        "function_allocations:\n  - { id: a1, function: f1, node: n1, domain: dom-a }\n  - { id: a2, function: f2, node: n2, domain: dom-a }\n",
    );
    write_file(
        dir.path(),
        "communication/custom.yaml",
        "# Keep this header comment\npdus: []\n",
    );

    dir
}

#[test]
fn cli_apply_rejects_invalid_can_fd_length_without_writing_any_entities() {
    let dir = filter_project();
    let sig = dir.path().join("logical/sig.yaml");
    fs::write(
        &sig,
        fs::read_to_string(&sig).unwrap().replace(
            "payload_bytes: 4, rate_hz: 50",
            "payload_bytes: 65, rate_hz: 50",
        ),
    )
    .unwrap();
    let target = dir.path().join("communication/custom.yaml");
    let before = fs::read(&target).unwrap();
    let out = arction_cli()
        .arg("pack")
        .arg(dir.path())
        .args(["--apply", "--target-file", "communication/custom.yaml"])
        .output()
        .unwrap();
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("invalid_can_dlc"));
    assert_eq!(fs::read(target).unwrap(), before);
}

#[test]
fn cli_does_not_claim_unrouted_targets_are_already_packed() {
    let dir = filter_project();
    write_file(
        dir.path(),
        "physical/networks/nets.yaml",
        "networks: []\nlinks: []\n",
    );
    let out = arction_cli()
        .arg("pack")
        .arg(dir.path())
        .arg("--suggest")
        .output()
        .unwrap();
    assert!(String::from_utf8_lossy(&out.stderr).contains("no resolved route"));
    assert!(!String::from_utf8_lossy(&out.stdout).contains("No unpacked"));
}
