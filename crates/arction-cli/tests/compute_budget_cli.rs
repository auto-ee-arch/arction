use serde_json::Value;
use std::fs;
use std::path::Path;
use std::process::Command;
use tempfile::TempDir;

fn write_file(root: &Path, rel_path: &str, content: &str) {
    let path = root.join(rel_path);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).expect("create parent dirs");
    }
    fs::write(&path, content).expect("write fixture file");
}

fn run_arction_cli(args: &[&str]) -> std::process::Output {
    Command::new(env!("CARGO_BIN_EXE_arction-cli"))
        .args(args)
        .output()
        .expect("run arction-cli")
}

fn assert_approx(actual: f64, expected: f64, context: &str) {
    assert!(
        (actual - expected).abs() < 1e-6,
        "{context}: expected {expected}, got {actual}"
    );
}

#[test]
fn single_pool_node_aggregates_multidimensional_compute_demand_and_utilization() {
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    write_file(
        root,
        "arction.yaml",
        r#"
schema_version: 1
project:
  id: compute-single-pool
  name: Single Pool Compute Test
"#,
    );
    write_file(
        root,
        "teams.yaml",
        r#"
teams:
  - id: team-adas
    name: ADAS Team
domains:
  - id: domain-adas
    name: ADAS
    default_owner: team-adas
"#,
    );
    write_file(
        root,
        "logical/funcs.yaml",
        r#"
functions:
  - id: fn-perception
    name: Perception
    domain: domain-adas
    compute_demand:
      cpu_cores: 1.5
      ram_mb: 2048.0
      flash_mb: 512.0
      npu_tops: 30.0
  - id: fn-fusion
    name: Sensor Fusion
    domain: domain-adas
    compute_demand:
      cpu_cores: 2.5
      ram_mb: 1024.0
      flash_mb: 256.0
      npu_tops: 10.0
  - id: fn-logger
    name: Telemetry Logger
    domain: domain-adas
    compute_demand:
      cpu_cores: 0.5
      ram_mb: 128.0
"#,
    );
    write_file(
        root,
        "physical/nodes/nodes.yaml",
        r#"
nodes:
  - id: node-ecu
    name: ADAS Domain ECU
    kind: ecu
    domain: domain-adas
    compute_capacity:
      cpu_cores: 8.0
      ram_mb: 8192.0
      flash_mb: 2048.0
      npu_tops: 80.0
  - id: node-unbounded
    name: Unbounded Gateway
    kind: ecu
    domain: domain-adas
"#,
    );
    write_file(
        root,
        "allocations/alloc.yaml",
        r#"
function_allocations:
  - id: alloc-perception
    function: fn-perception
    node: node-ecu
    domain: domain-adas
  - id: alloc-fusion
    function: fn-fusion
    node: node-ecu
    domain: domain-adas
  - id: alloc-logger
    function: fn-logger
    node: node-unbounded
    domain: domain-adas
"#,
    );

    let out = run_arction_cli(&["check", root.to_str().unwrap(), "--format", "json"]);
    assert!(
        out.status.success(),
        "expected exit 0, stdout: {}, stderr: {}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );

    let report: Value = serde_json::from_slice(&out.stdout).expect("valid JSON");
    assert_eq!(report["status"], "ok");
    assert_eq!(report["summary"]["errors"], 0);
    assert_eq!(report["summary"]["warnings"], 0);

    let compute = &report["budgets"]["compute"];
    assert_approx(
        compute["warning_pct"].as_f64().unwrap(),
        80.0,
        "default compute warning_pct",
    );
    assert_approx(
        compute["error_pct"].as_f64().unwrap(),
        95.0,
        "default compute error_pct",
    );

    let ecu = &compute["nodes"]["node-ecu"];
    assert_eq!(ecu["status"], "ok");
    let ecu_fns: Vec<&str> = ecu["functions"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert_eq!(ecu_fns, vec!["fn-fusion", "fn-perception"]);
    assert_eq!(ecu["partitions"].as_object().unwrap().len(), 0);

    // cpu_cores: 4.0 / 8.0 = 50%
    assert_approx(ecu["dimensions"]["cpu_cores"]["demand"].as_f64().unwrap(), 4.0, "ecu cpu demand");
    assert_approx(ecu["dimensions"]["cpu_cores"]["capacity"].as_f64().unwrap(), 8.0, "ecu cpu cap");
    assert_approx(
        ecu["dimensions"]["cpu_cores"]["utilization_pct"].as_f64().unwrap(),
        50.0,
        "ecu cpu util",
    );
    assert_eq!(ecu["dimensions"]["cpu_cores"]["status"], "ok");

    // ram_mb: 3072 / 8192 = 37.5%
    assert_approx(ecu["dimensions"]["ram_mb"]["demand"].as_f64().unwrap(), 3072.0, "ecu ram demand");
    assert_approx(ecu["dimensions"]["ram_mb"]["capacity"].as_f64().unwrap(), 8192.0, "ecu ram cap");
    assert_approx(
        ecu["dimensions"]["ram_mb"]["utilization_pct"].as_f64().unwrap(),
        37.5,
        "ecu ram util",
    );

    // flash_mb: 768 / 2048 = 37.5%
    assert_approx(ecu["dimensions"]["flash_mb"]["demand"].as_f64().unwrap(), 768.0, "ecu flash demand");
    assert_approx(
        ecu["dimensions"]["flash_mb"]["utilization_pct"].as_f64().unwrap(),
        37.5,
        "ecu flash util",
    );

    // npu_tops: 40 / 80 = 50%
    assert_approx(ecu["dimensions"]["npu_tops"]["demand"].as_f64().unwrap(), 40.0, "ecu npu demand");
    assert_approx(
        ecu["dimensions"]["npu_tops"]["utilization_pct"].as_f64().unwrap(),
        50.0,
        "ecu npu util",
    );
    assert_approx(ecu["max_utilization_pct"].as_f64().unwrap(), 50.0, "ecu max util");

    // Unbounded node aggregates demand without utilization_pct
    let gw = &compute["nodes"]["node-unbounded"];
    assert_eq!(gw["status"], "ok");
    assert_approx(gw["dimensions"]["cpu_cores"]["demand"].as_f64().unwrap(), 0.5, "gw cpu demand");
    assert!(gw["dimensions"]["cpu_cores"]["capacity"].is_null());
    assert!(gw["dimensions"]["cpu_cores"]["utilization_pct"].is_null());
    assert_approx(gw["dimensions"]["ram_mb"]["demand"].as_f64().unwrap(), 128.0, "gw ram demand");
    assert!(gw["max_utilization_pct"].is_null());
}

#[test]
fn multi_partition_node_aggregates_per_partition_and_per_node_dimensions() {
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    write_file(root, "arction.yaml", "schema_version: 1\n");
    write_file(
        root,
        "teams.yaml",
        r#"
teams:
  - id: team-adas
    name: ADAS Team
  - id: team-platform
    name: Platform Team
domains:
  - id: domain-adas
    name: ADAS
    default_owner: team-adas
  - id: domain-platform
    name: Platform
    default_owner: team-platform
"#,
    );
    write_file(
        root,
        "logical/funcs.yaml",
        r#"
functions:
  - id: fn-safety-mon
    name: Safety Monitor
    domain: domain-platform
    compute_demand:
      cpu_cores: 2.0
      ram_mb: 8.0
      flash_mb: 16.0
  - id: fn-planning
    name: Motion Planning
    domain: domain-adas
    compute_demand:
      cpu_cores: 4.0
      ram_mb: 4096.0
      flash_mb: 1024.0
  - id: fn-perception
    name: Vision Perception
    domain: domain-adas
    compute_demand:
      ram_mb: 2048.0
      npu_tops: 60.0
  - id: fn-envelope-a
    name: Envelope Func A
    domain: domain-adas
    compute_demand:
      ram_mb: 4096.0
  - id: fn-envelope-b
    name: Envelope Func B
    domain: domain-adas
    compute_demand:
      ram_mb: 2048.0
"#,
    );
    write_file(
        root,
        "physical/nodes/ccu.yaml",
        r#"
nodes:
  - id: node-ccu
    name: Central Compute Unit
    kind: ecu
    domain: domain-platform
    partitions:
      - id: part-safety-mcu
        name: Safety MCU (ASIL-D)
        compute_capacity:
          cpu_cores: 4.0
          ram_mb: 16.0
          flash_mb: 32.0
      - id: part-app-soc
        name: Application SoC
        compute_capacity:
          cpu_cores: 8.0
          ram_mb: 16384.0
          flash_mb: 4096.0
      - id: part-npu
        name: AI NPU Accelerator
        compute_capacity:
          ram_mb: 8192.0
          npu_tops: 100.0
  - id: node-shared-mem
    name: Shared Memory Envelope SoC
    kind: ecu
    domain: domain-platform
    compute_capacity:
      ram_mb: 10000.0
    partitions:
      - id: part-a
        name: Partition A
        compute_capacity:
          ram_mb: 8192.0
      - id: part-b
        name: Partition B
        compute_capacity:
          ram_mb: 8192.0
"#,
    );
    write_file(
        root,
        "allocations/alloc.yaml",
        r#"
function_allocations:
  - id: alloc-safety
    function: fn-safety-mon
    node: node-ccu
    partition: part-safety-mcu
    domain: domain-platform
  - id: alloc-planning
    function: fn-planning
    node: node-ccu
    partition: part-app-soc
    domain: domain-adas
  - id: alloc-perception
    function: fn-perception
    node: node-ccu
    partition: part-npu
    domain: domain-adas
  - id: alloc-env-a
    function: fn-envelope-a
    node: node-shared-mem
    partition: part-a
    domain: domain-adas
  - id: alloc-env-b
    function: fn-envelope-b
    node: node-shared-mem
    partition: part-b
    domain: domain-adas
"#,
    );

    let out = run_arction_cli(&["check", root.to_str().unwrap(), "--format", "json"]);
    assert!(
        out.status.success(),
        "expected exit 0, stdout: {}, stderr: {}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );

    let report: Value = serde_json::from_slice(&out.stdout).expect("valid JSON");
    assert_eq!(report["status"], "ok");

    let ccu = &report["budgets"]["compute"]["nodes"]["node-ccu"];
    assert_eq!(ccu["status"], "ok");
    let ccu_fns: Vec<&str> = ccu["functions"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert_eq!(ccu_fns, vec!["fn-perception", "fn-planning", "fn-safety-mon"]);

    // Partition-level checks
    let mcu = &ccu["partitions"]["part-safety-mcu"];
    assert_approx(mcu["dimensions"]["cpu_cores"]["demand"].as_f64().unwrap(), 2.0, "mcu cpu");
    assert_approx(mcu["dimensions"]["cpu_cores"]["utilization_pct"].as_f64().unwrap(), 50.0, "mcu cpu pct");
    assert_approx(mcu["dimensions"]["ram_mb"]["utilization_pct"].as_f64().unwrap(), 50.0, "mcu ram pct");
    assert_approx(mcu["dimensions"]["flash_mb"]["utilization_pct"].as_f64().unwrap(), 50.0, "mcu flash pct");
    assert!(mcu["dimensions"].get("npu_tops").is_none());

    let soc = &ccu["partitions"]["part-app-soc"];
    assert_approx(soc["dimensions"]["cpu_cores"]["utilization_pct"].as_f64().unwrap(), 50.0, "soc cpu pct");
    assert_approx(soc["dimensions"]["ram_mb"]["utilization_pct"].as_f64().unwrap(), 25.0, "soc ram pct");
    assert_approx(soc["dimensions"]["flash_mb"]["utilization_pct"].as_f64().unwrap(), 25.0, "soc flash pct");

    let npu = &ccu["partitions"]["part-npu"];
    assert_approx(npu["dimensions"]["npu_tops"]["demand"].as_f64().unwrap(), 60.0, "npu tops");
    assert_approx(npu["dimensions"]["npu_tops"]["utilization_pct"].as_f64().unwrap(), 60.0, "npu pct");
    assert_approx(npu["dimensions"]["ram_mb"]["utilization_pct"].as_f64().unwrap(), 25.0, "npu ram pct");
    assert_approx(npu["max_utilization_pct"].as_f64().unwrap(), 60.0, "npu max pct");

    // Node-level rollup across partitions (capacities summed when node.compute_capacity omitted):
    // cpu_cores: 6 / 12 = 50%
    // ram_mb: (8 + 4096 + 2048) / (16 + 16384 + 8192) = 6152 / 24592
    // flash_mb: (16 + 1024) / (32 + 4096) = 1040 / 4128
    // npu_tops: 60 / 100 = 60%
    assert_approx(ccu["dimensions"]["cpu_cores"]["demand"].as_f64().unwrap(), 6.0, "ccu total cpu");
    assert_approx(ccu["dimensions"]["cpu_cores"]["capacity"].as_f64().unwrap(), 12.0, "ccu total cpu cap");
    assert_approx(ccu["dimensions"]["cpu_cores"]["utilization_pct"].as_f64().unwrap(), 50.0, "ccu total cpu pct");
    assert_approx(ccu["dimensions"]["ram_mb"]["demand"].as_f64().unwrap(), 6152.0, "ccu total ram");
    assert_approx(ccu["dimensions"]["ram_mb"]["capacity"].as_f64().unwrap(), 24592.0, "ccu total ram cap");
    assert_approx(ccu["dimensions"]["npu_tops"]["demand"].as_f64().unwrap(), 60.0, "ccu total npu");
    assert_approx(ccu["dimensions"]["npu_tops"]["capacity"].as_f64().unwrap(), 100.0, "ccu total npu cap");

    // Explicit Node-level capacity envelope overrides implicit partition sum (6144 / 10000 = 61.44%)
    let shared = &report["budgets"]["compute"]["nodes"]["node-shared-mem"];
    assert_approx(shared["dimensions"]["ram_mb"]["demand"].as_f64().unwrap(), 6144.0, "shared ram demand");
    assert_approx(shared["dimensions"]["ram_mb"]["capacity"].as_f64().unwrap(), 10000.0, "shared ram cap");
    assert_approx(
        shared["dimensions"]["ram_mb"]["utilization_pct"].as_f64().unwrap(),
        61.44,
        "shared ram pct",
    );
}

#[test]
fn missing_invalid_partition_references_and_duplicate_allocations_emit_blocking_errors() {
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    write_file(root, "arction.yaml", "schema_version: 1\n");
    write_file(
        root,
        "teams.yaml",
        r#"
teams:
  - id: team-platform
    name: Platform Team
domains:
  - id: domain-platform
    name: Platform
    default_owner: team-platform
"#,
    );
    write_file(
        root,
        "logical/funcs.yaml",
        r#"
functions:
  - id: fn-missing-part
    name: Missing Partition Func
    domain: domain-platform
    compute_demand:
      cpu_cores: 1.0
  - id: fn-bad-part
    name: Unknown Partition Func
    domain: domain-platform
    compute_demand:
      cpu_cores: 1.0
  - id: fn-unexpected-part
    name: Single-Pool Unexpected Partition Func
    domain: domain-platform
    compute_demand:
      cpu_cores: 1.0
  - id: fn-dup
    name: Duplicate Allocated Func
    domain: domain-platform
    compute_demand:
      cpu_cores: 2.0
"#,
    );
    write_file(
        root,
        "physical/nodes/nodes.yaml",
        r#"
nodes:
  - id: node-partitioned
    name: Partitioned CCU
    kind: ecu
    domain: domain-platform
    partitions:
      - id: part-mcu
        name: Safety MCU
        compute_capacity:
          cpu_cores: 4.0
      - id: part-soc
        name: Application SoC
        compute_capacity:
          cpu_cores: 8.0
  - id: node-single
    name: Single-Pool ECU
    kind: ecu
    domain: domain-platform
    compute_capacity:
      cpu_cores: 4.0
"#,
    );
    write_file(
        root,
        "allocations/alloc.yaml",
        r#"
function_allocations:
  - id: alloc-missing-part
    function: fn-missing-part
    node: node-partitioned
    domain: domain-platform
  - id: alloc-bad-part
    function: fn-bad-part
    node: node-partitioned
    partition: part-nonexistent
    domain: domain-platform
  - id: alloc-unexpected-part
    function: fn-unexpected-part
    node: node-single
    partition: part-does-not-exist
    domain: domain-platform
  - id: alloc-dup-1
    function: fn-dup
    node: node-single
    domain: domain-platform
  - id: alloc-dup-2
    function: fn-dup
    node: node-partitioned
    partition: part-soc
    domain: domain-platform
"#,
    );

    let out = run_arction_cli(&["check", root.to_str().unwrap(), "--format", "json"]);
    assert!(
        !out.status.success(),
        "expected non-zero exit for invalid/missing partitions and duplicate allocation"
    );

    let report: Value = serde_json::from_slice(&out.stdout).expect("valid JSON");
    assert_eq!(report["status"], "error");
    let problems = report["problems"].as_array().unwrap();

    // 1. Missing partition on partitioned Node
    assert!(
        problems.iter().any(|d| {
            d["code"] == "missing_compute_partition"
                && d["severity"] == "error"
                && d["file"] == "allocations/alloc.yaml"
                && d["entity_id"] == "alloc-missing-part"
        }),
        "expected missing_compute_partition error, got: {problems:?}"
    );

    // 2. Invalid partition on partitioned Node
    assert!(
        problems.iter().any(|d| {
            d["code"] == "dangling_reference"
                && d["severity"] == "error"
                && d["entity_id"] == "alloc-bad-part"
                && d["message"].as_str().unwrap_or("").contains("part-nonexistent")
        }),
        "expected dangling_reference for unknown partition on partitioned node, got: {problems:?}"
    );

    // 3. Partition specified on single-pool Node (which defines no partitions)
    assert!(
        problems.iter().any(|d| {
            d["code"] == "dangling_reference"
                && d["severity"] == "error"
                && d["entity_id"] == "alloc-unexpected-part"
                && d["message"]
                    .as_str()
                    .unwrap_or("")
                    .contains("part-does-not-exist")
        }),
        "expected dangling_reference for partition on single-pool node, got: {problems:?}"
    );

    // 4. Duplicate FunctionAllocation for the same LogicalFunction
    assert!(
        problems.iter().any(|d| {
            d["code"] == "duplicate_function_allocation"
                && d["severity"] == "error"
                && d["file"] == "allocations/alloc.yaml"
                && d["entity_id"] == "alloc-dup-2"
                && d["message"].as_str().unwrap_or("").contains("fn-dup")
        }),
        "expected duplicate_function_allocation error, got: {problems:?}"
    );

    // First allocation wins; fn-dup is not double-counted on node-partitioned
    assert_approx(
        report["budgets"]["compute"]["nodes"]["node-single"]["dimensions"]["cpu_cores"]["demand"]
            .as_f64()
            .unwrap(),
        2.0,
        "node-single cpu demand from first alloc-dup-1 only",
    );
    assert_approx(
        report["budgets"]["compute"]["nodes"]["node-partitioned"]["partitions"]["part-soc"]
            ["dimensions"]["cpu_cores"]["demand"]
            .as_f64()
            .unwrap(),
        0.0,
        "part-soc should not double-count duplicate fn-dup",
    );
}

#[test]
fn multidimensional_compute_overload_thresholds_zero_capacity_rules_and_human_output() {
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    // Exact boundary test: default warn=80%, error=95%.
    // Set custom warn=70%, error=90% in arction.yaml.
    write_file(
        root,
        "arction.yaml",
        r#"
schema_version: 1
budgets:
  compute:
    warning_pct: 70.0
    error_pct: 90.0
"#,
    );
    write_file(
        root,
        "teams.yaml",
        r#"
teams:
  - id: team-adas
    name: ADAS Team
domains:
  - id: domain-adas
    name: ADAS
    default_owner: team-adas
"#,
    );
    write_file(
        root,
        "physical/nodes/nodes.yaml",
        r#"
nodes:
  - id: node-ecu
    name: Single-Pool ECU
    kind: ecu
    domain: domain-adas
    compute_capacity:
      cpu_cores: 10.0
      ram_mb: 1000.0
      flash_mb: 1000.0
  - id: node-ccu
    name: Partitioned CCU
    kind: ecu
    domain: domain-adas
    compute_capacity:
      ram_mb: 10000.0
    partitions:
      - id: part-mcu
        name: Safety MCU
        compute_capacity:
          cpu_cores: 4.0
          npu_tops: 0.0
      - id: part-npu
        name: AI NPU
        compute_capacity:
          ram_mb: 8000.0
          npu_tops: 100.0
"#,
    );

    // 1. Exact boundary: 70% is OK, 90% is Warning (exit 0)
    write_file(
        root,
        "logical/funcs.yaml",
        r#"
functions:
  - id: fn-ecu
    name: ECU App
    domain: domain-adas
    compute_demand:
      cpu_cores: 7.0
      ram_mb: 900.0
      flash_mb: 700.0
  - id: fn-mcu
    name: MCU Safety
    domain: domain-adas
    compute_demand:
      cpu_cores: 2.8
      npu_tops: 0.0
  - id: fn-npu
    name: NPU Vision
    domain: domain-adas
    compute_demand:
      ram_mb: 6000.0
      npu_tops: 85.0
"#,
    );
    write_file(
        root,
        "allocations/alloc.yaml",
        r#"
function_allocations:
  - id: alloc-ecu
    function: fn-ecu
    node: node-ecu
    domain: domain-adas
  - id: alloc-mcu
    function: fn-mcu
    node: node-ccu
    partition: part-mcu
    domain: domain-adas
  - id: alloc-npu
    function: fn-npu
    node: node-ccu
    partition: part-npu
    domain: domain-adas
"#,
    );

    let warn_out = run_arction_cli(&["check", root.to_str().unwrap(), "--format", "json"]);
    assert!(
        warn_out.status.success(),
        "warning-only compute budget must exit 0, stdout: {}",
        String::from_utf8_lossy(&warn_out.stdout)
    );
    let warn_rep: Value = serde_json::from_slice(&warn_out.stdout).expect("valid JSON");
    assert_eq!(warn_rep["status"], "warning");
    assert_eq!(warn_rep["summary"]["errors"], 0);
    // Warnings:
    // 1. node-ecu ram_mb = 90.0% (> 70% warn, <= 90% error) -> compute_node_budget_warning
    // 2. part-npu ram_mb = 75.0% (> 70% warn) -> compute_partition_budget_warning
    // 3. part-npu npu_tops = 85.0% (> 70% warn) -> compute_partition_budget_warning
    // (node-ecu cpu_cores = 70.0% OK, flash_mb = 70.0% OK, part-mcu cpu_cores = 70.0% OK, npu_tops = 0/0 OK, node-ccu ram_mb = 60% OK)
    assert_eq!(warn_rep["summary"]["warnings"], 3);

    let warn_problems = warn_rep["problems"].as_array().unwrap();
    assert!(warn_problems.iter().any(|d| {
        d["code"] == "compute_node_budget_warning"
            && d["severity"] == "warning"
            && d["entity_id"] == "node-ecu"
            && d["message"].as_str().unwrap_or("").contains("ram_mb")
    }));
    assert_eq!(
        warn_problems
            .iter()
            .filter(|d| d["code"] == "compute_partition_budget_warning"
                && d["entity_id"] == "part-npu")
            .count(),
        2
    );
    assert_eq!(
        warn_rep["budgets"]["compute"]["nodes"]["node-ecu"]["status"],
        "warning"
    );
    assert_eq!(
        warn_rep["budgets"]["compute"]["nodes"]["node-ecu"]["dimensions"]["cpu_cores"]["status"],
        "ok"
    );
    assert_eq!(
        warn_rep["budgets"]["compute"]["nodes"]["node-ecu"]["dimensions"]["ram_mb"]["status"],
        "warning"
    );
    assert_eq!(
        warn_rep["budgets"]["compute"]["nodes"]["node-ccu"]["status"],
        "warning"
    );
    assert_eq!(
        warn_rep["budgets"]["compute"]["nodes"]["node-ccu"]["dimensions"]["npu_tops"]["status"],
        "ok"
    );
    assert_eq!(
        warn_rep["budgets"]["compute"]["nodes"]["node-ccu"]["dimensions"]["ram_mb"]["status"],
        "ok"
    );
    assert_approx(
        warn_rep["budgets"]["compute"]["nodes"]["node-ccu"]["max_utilization_pct"]
            .as_f64()
            .unwrap(),
        85.0,
        "node-ccu max_utilization_pct reflects worst partition utilization",
    );
    assert_eq!(
        warn_rep["budgets"]["compute"]["nodes"]["node-ccu"]["partitions"]["part-mcu"]["status"],
        "ok"
    );
    assert_eq!(
        warn_rep["budgets"]["compute"]["nodes"]["node-ccu"]["partitions"]["part-npu"]["status"],
        "warning"
    );

    // Verify human output renders Compute Budget summary with nodes and partitions
    let human_out = run_arction_cli(&["check", root.to_str().unwrap()]);
    assert!(human_out.status.success());
    let human_str = String::from_utf8_lossy(&human_out.stdout);
    assert!(
        human_str.contains("Compute Budget (warn > 70.0%, error > 90.0%)"),
        "expected Compute Budget header in human output:\n{human_str}"
    );
    assert!(
        human_str.contains("Node node-ecu") && human_str.contains("ram_mb"),
        "expected node-ecu compute summary in human output:\n{human_str}"
    );
    assert!(
        human_str.contains("ComputePartition part-npu") && human_str.contains("npu_tops"),
        "expected part-npu compute summary in human output:\n{human_str}"
    );

    // 2. Overload multiple dimensions + zero-capacity breach + explicit node-level envelope breach
    write_file(
        root,
        "logical/funcs.yaml",
        r#"
functions:
  - id: fn-ecu
    name: ECU App
    domain: domain-adas
    compute_demand:
      cpu_cores: 9.5
      ram_mb: 1100.0
      flash_mb: 500.0
  - id: fn-mcu
    name: MCU Safety
    domain: domain-adas
    compute_demand:
      cpu_cores: 2.0
      ram_mb: 3500.0
      npu_tops: 5.0
  - id: fn-npu
    name: NPU Vision
    domain: domain-adas
    compute_demand:
      ram_mb: 6000.0
      npu_tops: 95.0
"#,
    );

    let err_out = run_arction_cli(&["check", root.to_str().unwrap(), "--format", "json"]);
    assert!(
        !err_out.status.success(),
        "overloaded compute budget must exit non-zero"
    );
    let err_rep: Value = serde_json::from_slice(&err_out.stdout).expect("valid JSON");
    assert_eq!(err_rep["status"], "error");
    let err_problems = err_rep["problems"].as_array().unwrap();

    // node-ecu: cpu_cores 95% > 90% (error), ram_mb 110% > 90% (error)
    assert_eq!(
        err_problems
            .iter()
            .filter(|d| d["code"] == "compute_node_budget_exceeded"
                && d["entity_id"] == "node-ecu")
            .count(),
        2,
        "expected 2 exceeded errors on node-ecu, got: {err_problems:?}"
    );
    // part-mcu: npu_tops 5.0 against 0.0 capacity -> compute_partition_budget_exceeded
    assert!(
        err_problems.iter().any(|d| {
            d["code"] == "compute_partition_budget_exceeded"
                && d["entity_id"] == "part-mcu"
                && d["message"].as_str().unwrap_or("").contains("npu_tops")
        }),
        "expected zero-capacity breach on part-mcu npu_tops, got: {err_problems:?}"
    );
    // part-npu: npu_tops 95% > 90% -> compute_partition_budget_exceeded; ram_mb 75% -> warning
    assert!(err_problems.iter().any(|d| {
        d["code"] == "compute_partition_budget_exceeded"
            && d["entity_id"] == "part-npu"
            && d["message"].as_str().unwrap_or("").contains("npu_tops")
    }));
    assert!(err_problems.iter().any(|d| {
        d["code"] == "compute_partition_budget_warning"
            && d["entity_id"] == "part-npu"
            && d["message"].as_str().unwrap_or("").contains("ram_mb")
    }));
    // node-ccu explicit ram_mb envelope: 3500 + 6000 = 9500 / 10000 = 95% > 90% -> compute_node_budget_exceeded
    assert!(
        err_problems.iter().any(|d| {
            d["code"] == "compute_node_budget_exceeded"
                && d["entity_id"] == "node-ccu"
                && d["message"].as_str().unwrap_or("").contains("ram_mb")
        }),
        "expected explicit node-level envelope breach on node-ccu ram_mb, got: {err_problems:?}"
    );
    // Partition breaches roll up to node-ccu's overall status without overwriting healthy node dimensions
    assert_eq!(
        err_rep["budgets"]["compute"]["nodes"]["node-ccu"]["status"],
        "error"
    );
    assert_eq!(
        err_rep["budgets"]["compute"]["nodes"]["node-ccu"]["dimensions"]["ram_mb"]["status"],
        "error"
    );
    assert_eq!(
        err_rep["budgets"]["compute"]["nodes"]["node-ccu"]["dimensions"]["npu_tops"]["status"],
        "ok"
    );
    assert_approx(
        err_rep["budgets"]["compute"]["nodes"]["node-ccu"]["max_utilization_pct"]
            .as_f64()
            .unwrap(),
        100.0,
        "node-ccu max_utilization_pct reflects worst node/partition utilization",
    );

    // 3. Rule severity overrides: turning exceeded off falls through to warning; turning both off silences
    write_file(
        root,
        "arction.yaml",
        r#"
schema_version: 1
budgets:
  compute:
    warning_pct: 70.0
    error_pct: 90.0
rules:
  compute_node_budget_exceeded: off
  compute_partition_budget_exceeded: off
"#,
    );
    let fallthrough_out = run_arction_cli(&["check", root.to_str().unwrap(), "--format", "json"]);
    assert!(
        fallthrough_out.status.success(),
        "when exceeded rules are off, breaches fall through to warnings and exit 0, stdout: {}",
        String::from_utf8_lossy(&fallthrough_out.stdout)
    );
    let ft_rep: Value = serde_json::from_slice(&fallthrough_out.stdout).expect("valid JSON");
    assert_eq!(ft_rep["status"], "warning");
    assert_eq!(ft_rep["summary"]["errors"], 0);
    // All 5 exceeded + 1 warning become 6 warnings
    assert_eq!(ft_rep["summary"]["warnings"], 6);
}

#[test]
fn unallocated_functions_and_orphaned_interfaces_emit_configurable_warnings() {
    let dir = TempDir::new().expect("create tempdir");
    let root = dir.path();

    write_file(root, "arction.yaml", "schema_version: 1\n");
    write_file(
        root,
        "teams.yaml",
        r#"
teams:
  - id: team-adas
    name: ADAS Team
domains:
  - id: domain-adas
    name: ADAS
    default_owner: team-adas
"#,
    );
    write_file(
        root,
        "logical/orphans.yaml",
        r#"
functions:
  - id: fn-allocated
    name: Allocated Function
    domain: domain-adas
    compute_demand:
      cpu_cores: 1.0
  - id: fn-orphan
    name: Unallocated Orphan Function
    domain: domain-adas
    compute_demand:
      cpu_cores: 1.0
interfaces:
  - id: if-no-producer
    name: Interface Missing Producer
    kind: signal
    domain: domain-adas
    consumers:
      - fn-allocated
    bandwidth_mbps: 1.0
  - id: if-empty-producer
    name: Interface Empty Producer
    kind: signal
    domain: domain-adas
    producer: "  "
    consumers:
      - fn-allocated
    bandwidth_mbps: 1.0
  - id: if-no-consumers
    name: Unused Interface Without Consumers
    kind: service
    domain: domain-adas
    producer: fn-allocated
    consumers: []
    avg_mbps: 2.0
  - id: if-fully-orphaned
    name: Fully Orphaned Interface
    kind: signal
    domain: domain-adas
    bandwidth_mbps: 1.0
"#,
    );
    write_file(
        root,
        "physical/nodes/ecu.yaml",
        r#"
nodes:
  - id: node-ecu
    name: ADAS ECU
    kind: ecu
    domain: domain-adas
    compute_capacity:
      cpu_cores: 4.0
"#,
    );
    write_file(
        root,
        "allocations/alloc.yaml",
        r#"
function_allocations:
  - id: alloc-1
    function: fn-allocated
    node: node-ecu
    domain: domain-adas
"#,
    );

    // 1. Default severities: all emit Warnings, exit code 0
    let out = run_arction_cli(&["check", root.to_str().unwrap(), "--format", "json"]);
    assert!(
        out.status.success(),
        "orphan warnings alone must exit 0, stdout: {}, stderr: {}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    let rep: Value = serde_json::from_slice(&out.stdout).expect("valid JSON");
    assert_eq!(rep["status"], "warning");
    assert_eq!(rep["summary"]["errors"], 0);
    // Warnings:
    // - unallocated_function: fn-orphan (1)
    // - interface_missing_producer: if-no-producer, if-empty-producer, if-fully-orphaned (3)
    // - interface_no_consumers: if-no-consumers, if-fully-orphaned (2)
    assert_eq!(rep["summary"]["warnings"], 6);

    let problems = rep["problems"].as_array().unwrap();
    assert!(problems.iter().any(|d| {
        d["code"] == "unallocated_function"
            && d["severity"] == "warning"
            && d["file"] == "logical/orphans.yaml"
            && d["entity_id"] == "fn-orphan"
    }));
    assert!(!problems
        .iter()
        .any(|d| d["code"] == "unallocated_function" && d["entity_id"] == "fn-allocated"));
    for iface_id in ["if-no-producer", "if-empty-producer", "if-fully-orphaned"] {
        assert!(
            problems.iter().any(|d| {
                d["code"] == "interface_missing_producer"
                    && d["severity"] == "warning"
                    && d["entity_id"] == iface_id
            }),
            "expected interface_missing_producer for {iface_id}, got: {problems:?}"
        );
    }
    for iface_id in ["if-no-consumers", "if-fully-orphaned"] {
        assert!(
            problems.iter().any(|d| {
                d["code"] == "interface_no_consumers"
                    && d["severity"] == "warning"
                    && d["entity_id"] == iface_id
            }),
            "expected interface_no_consumers for {iface_id}, got: {problems:?}"
        );
    }

    // 2. Configure severities in arction.yaml: escalate unallocated_function and
    //    interface_missing_producer to error, disable interface_no_consumers.
    write_file(
        root,
        "arction.yaml",
        r#"
schema_version: 1
rules:
  unallocated_function: error
  interface_missing_producer: error
  interface_no_consumers: off
"#,
    );
    let escalated_out = run_arction_cli(&["check", root.to_str().unwrap(), "--format", "json"]);
    assert!(
        !escalated_out.status.success(),
        "escalated orphan rules must fail with non-zero exit"
    );
    let escalated_rep: Value =
        serde_json::from_slice(&escalated_out.stdout).expect("valid JSON");
    assert_eq!(escalated_rep["status"], "error");
    assert_eq!(escalated_rep["summary"]["errors"], 4);
    assert_eq!(escalated_rep["summary"]["warnings"], 0);

    // 3. Disable all three orphan rules -> clean OK
    write_file(
        root,
        "arction.yaml",
        r#"
schema_version: 1
rules:
  unallocated_function: off
  interface_missing_producer: off
  interface_no_consumers: off
"#,
    );
    let off_out = run_arction_cli(&["check", root.to_str().unwrap(), "--format", "json"]);
    assert!(off_out.status.success());
    let off_rep: Value = serde_json::from_slice(&off_out.stdout).expect("valid JSON");
    assert_eq!(off_rep["status"], "ok");
    assert_eq!(off_rep["summary"]["errors"], 0);
    assert_eq!(off_rep["summary"]["warnings"], 0);
}
