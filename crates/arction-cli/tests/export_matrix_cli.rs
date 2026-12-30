use flate2::read::DeflateDecoder;
use flate2::Crc;
use serde_json::Value;
use std::collections::BTreeMap;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Command;
use tempfile::TempDir;

fn run_cli(args: &[&str]) -> std::process::Output {
    Command::new(env!("CARGO_BIN_EXE_arction-cli"))
        .args(args)
        .output()
        .expect("run arction-cli")
}

fn zonal_vehicle_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/fixtures/zonal-vehicle")
}

fn golden_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/golden")
}

fn example3_dir() -> Option<PathBuf> {
    if let Ok(env_dir) = std::env::var("ARCTION_EXAMPLE3_DIR") {
        let p = PathBuf::from(env_dir);
        if p.join("arction.yaml").is_file() {
            return Some(p);
        }
    }
    let sibling = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../ee-arch-example3");
    if sibling.join("arction.yaml").is_file() {
        Some(sibling)
    } else {
        None
    }
}

fn read_zip_entries(zip: &[u8]) -> BTreeMap<String, Vec<u8>> {
    let mut entries = BTreeMap::new();
    let eocd_pos = (0..=zip.len().saturating_sub(22))
        .rev()
        .find(|&i| &zip[i..i + 4] == b"PK\x05\x06")
        .expect("ZIP EOCD");
    let cd_count = u16::from_le_bytes([zip[eocd_pos + 10], zip[eocd_pos + 11]]) as usize;
    let cd_offset = u32::from_le_bytes([
        zip[eocd_pos + 16],
        zip[eocd_pos + 17],
        zip[eocd_pos + 18],
        zip[eocd_pos + 19],
    ]) as usize;

    let mut pos = cd_offset;
    for _ in 0..cd_count {
        assert_eq!(&zip[pos..pos + 4], b"PK\x01\x02");
        let method = u16::from_le_bytes([zip[pos + 10], zip[pos + 11]]);
        let expected_crc = u32::from_le_bytes([
            zip[pos + 16],
            zip[pos + 17],
            zip[pos + 18],
            zip[pos + 19],
        ]);
        let comp_size = u32::from_le_bytes([
            zip[pos + 20],
            zip[pos + 21],
            zip[pos + 22],
            zip[pos + 23],
        ]) as usize;
        let uncomp_size = u32::from_le_bytes([
            zip[pos + 24],
            zip[pos + 25],
            zip[pos + 26],
            zip[pos + 27],
        ]) as usize;
        let name_len = u16::from_le_bytes([zip[pos + 28], zip[pos + 29]]) as usize;
        let extra_len = u16::from_le_bytes([zip[pos + 30], zip[pos + 31]]) as usize;
        let comment_len = u16::from_le_bytes([zip[pos + 32], zip[pos + 33]]) as usize;
        let local_offset = u32::from_le_bytes([
            zip[pos + 42],
            zip[pos + 43],
            zip[pos + 44],
            zip[pos + 45],
        ]) as usize;
        let name = std::str::from_utf8(&zip[pos + 46..pos + 46 + name_len])
            .unwrap()
            .to_string();

        let l_name_len =
            u16::from_le_bytes([zip[local_offset + 26], zip[local_offset + 27]]) as usize;
        let l_extra_len =
            u16::from_le_bytes([zip[local_offset + 28], zip[local_offset + 29]]) as usize;
        let data_start = local_offset + 30 + l_name_len + l_extra_len;
        let comp_slice = &zip[data_start..data_start + comp_size];

        let data = match method {
            0 => comp_slice.to_vec(),
            8 => {
                let mut dec = DeflateDecoder::new(comp_slice);
                let mut buf = Vec::with_capacity(uncomp_size);
                dec.read_to_end(&mut buf).expect("inflate");
                buf
            }
            m => panic!("unexpected ZIP method {m}"),
        };
        assert_eq!(data.len(), uncomp_size);
        let mut crc = Crc::new();
        crc.update(&data);
        assert_eq!(crc.sum(), expected_crc);
        entries.insert(name, data);
        pos += 46 + name_len + extra_len + comment_len;
    }
    entries
}

fn extract_sheet_names(workbook_xml: &str) -> Vec<String> {
    let mut names = Vec::new();
    let mut rest = workbook_xml;
    while let Some(idx) = rest.find("<sheet ") {
        rest = &rest[idx + 7..];
        let end = rest.find('>').unwrap();
        let attrs = &rest[..end];
        if let Some(n_idx) = attrs.find("name=\"") {
            let after = &attrs[n_idx + 6..];
            let q_end = after.find('"').unwrap();
            names.push(after[..q_end].to_string());
        }
        rest = &rest[end + 1..];
    }
    names
}

#[test]
fn cli_export_matrix_writes_deterministic_csv_xlsx_and_html_without_mutating_project() {
    let project = zonal_vehicle_dir();
    let out_dir = TempDir::new().expect("out dir");

    let csv_path = out_dir.path().join("matrix.csv");
    let xlsx_path = out_dir.path().join("matrix.xlsx");
    let html_path = out_dir.path().join("matrix.html");

    for (fmt, path) in [
        ("csv", &csv_path),
        ("xlsx", &xlsx_path),
        ("html", &html_path),
    ] {
        let res = run_cli(&[
            "export-matrix",
            project.to_str().unwrap(),
            "--format",
            fmt,
            "--out",
            path.to_str().unwrap(),
        ]);
        assert!(
            res.status.success(),
            "export-matrix --format {fmt} failed: {}",
            String::from_utf8_lossy(&res.stderr)
        );
        assert!(path.is_file(), "expected output file {}", path.display());
    }

    // Stdout mode for CSV matches file output byte-for-byte
    let stdout_csv = run_cli(&["export-matrix", project.to_str().unwrap(), "--format", "csv"]);
    assert!(stdout_csv.status.success());
    assert_eq!(stdout_csv.stdout, fs::read(&csv_path).unwrap());

    // Verify structural invariants on zonal-vehicle exports
    let csv_content = fs::read_to_string(&csv_path).unwrap();
    let html_content = fs::read_to_string(&html_path).unwrap();
    assert!(csv_content.starts_with("protocol,network,vlan,entity_id,"));
    assert!(html_content.starts_with("<!DOCTYPE html>"));
    assert!(!html_content.to_ascii_lowercase().contains("http://"));
    assert!(!html_content.to_ascii_lowercase().contains("https://"));

    let xlsx_entries = read_zip_entries(&fs::read(&xlsx_path).unwrap());
    let sheets = extract_sheet_names(std::str::from_utf8(&xlsx_entries["xl/workbook.xml"]).unwrap());
    assert_eq!(
        sheets,
        vec![
            "CAN and CAN-FD",
            "LIN",
            "Ethernet UDP-TCP",
            "SOME-IP",
            "DDS",
            "Diagnostics",
        ]
    );

    // Reject writing to YAML
    let bad = run_cli(&[
        "export-matrix",
        project.to_str().unwrap(),
        "--format",
        "csv",
        "--out",
        out_dir.path().join("bad.yaml").to_str().unwrap(),
    ]);
    assert!(!bad.status.success());
    assert!(String::from_utf8_lossy(&bad.stderr).contains("YAML"));
}

#[test]
fn cli_build_pages_bundles_static_csv_xlsx_and_html_matrix_exports_alongside_model_json() {
    let project = zonal_vehicle_dir();
    let out_dir = TempDir::new().expect("out dir");

    let res = run_cli(&[
        "build-pages",
        project.to_str().unwrap(),
        "--out",
        out_dir.path().to_str().unwrap(),
    ]);
    assert!(
        res.status.success(),
        "build-pages failed: {}",
        String::from_utf8_lossy(&res.stderr)
    );

    let model_json: Value =
        serde_json::from_str(&fs::read_to_string(out_dir.path().join("model.json")).unwrap())
            .expect("valid model.json");
    let exports = &model_json["matrix_exports"];
    assert_eq!(exports["csv"], "exports/communication-matrix.csv");
    assert_eq!(exports["xlsx"], "exports/communication-matrix.xlsx");
    assert_eq!(exports["html"], "exports/communication-matrix.html");

    let bundled_csv = fs::read(out_dir.path().join("exports/communication-matrix.csv")).unwrap();
    let bundled_xlsx = fs::read(out_dir.path().join("exports/communication-matrix.xlsx")).unwrap();
    let bundled_html = fs::read(out_dir.path().join("exports/communication-matrix.html")).unwrap();

    // Bundled files match `export-matrix` byte-for-byte
    let cli_csv = run_cli(&["export-matrix", project.to_str().unwrap(), "--format", "csv"]);
    let cli_xlsx = run_cli(&["export-matrix", project.to_str().unwrap(), "--format", "xlsx"]);
    let cli_html = run_cli(&["export-matrix", project.to_str().unwrap(), "--format", "html"]);
    assert_eq!(bundled_csv, cli_csv.stdout);
    assert_eq!(bundled_xlsx, cli_xlsx.stdout);
    assert_eq!(bundled_html, cli_html.stdout);
}

#[test]
fn cli_export_matrix_and_build_pages_verify_ee_arch_example3_when_present() {
    let Some(example3) = example3_dir() else {
        return;
    };
    let out_dir = TempDir::new().expect("out dir");
    let res = run_cli(&[
        "build-pages",
        example3.to_str().unwrap(),
        "--out",
        out_dir.path().to_str().unwrap(),
    ]);
    assert!(
        res.status.success(),
        "build-pages on ee-arch-example3 failed: {}",
        String::from_utf8_lossy(&res.stderr)
    );

    let csv_bytes = fs::read(out_dir.path().join("exports/communication-matrix.csv")).unwrap();
    let xlsx_bytes = fs::read(out_dir.path().join("exports/communication-matrix.xlsx")).unwrap();
    let html_bytes = fs::read(out_dir.path().join("exports/communication-matrix.html")).unwrap();

    // Determinism check via direct export-matrix
    assert_eq!(
        csv_bytes,
        run_cli(&["export-matrix", example3.to_str().unwrap(), "--format", "csv"]).stdout
    );
    assert_eq!(
        xlsx_bytes,
        run_cli(&["export-matrix", example3.to_str().unwrap(), "--format", "xlsx"]).stdout
    );
    assert_eq!(
        html_bytes,
        run_cli(&["export-matrix", example3.to_str().unwrap(), "--format", "html"]).stdout
    );

    let csv_text = String::from_utf8(csv_bytes).unwrap();
    let html_text = String::from_utf8(html_bytes).unwrap();
    let csv_header = csv_text.lines().next().unwrap();
    assert!(!csv_header.to_ascii_lowercase().contains("segment"));

    // Verify all protocol entities & diagnostics & reprogramming budget from ee-arch-example3
    for needle in [
        "frame-front-radar",
        "0x100",
        "frame-lin-request",
        "schedule-latch",
        "sock-camera-video",
        "sock-motion-control-tcp",
        "sb-display-video-someip",
        "0x1001",
        "sb-vehicle-body-state-dds",
        "Vehicle/DoorAndLockState",
        "node-diag-tester",
        "0x0E00",
        "droute-inverter-ecu",
        "REPROGRAMMING_BUDGET",
    ] {
        assert!(csv_text.contains(needle), "ee-arch-example3 CSV missing '{needle}'");
    }

    assert!(!html_text.to_ascii_lowercase().contains("http://"));
    assert!(!html_text.to_ascii_lowercase().contains("https://"));
    assert!(html_text.contains("Reprogramming Budget Summary"));

    let entries = read_zip_entries(&xlsx_bytes);
    let sheets = extract_sheet_names(std::str::from_utf8(&entries["xl/workbook.xml"]).unwrap());
    assert_eq!(
        sheets,
        vec![
            "CAN and CAN-FD",
            "LIN",
            "Ethernet UDP-TCP",
            "SOME-IP",
            "DDS",
            "Diagnostics",
        ]
    );
    let can_xml = std::str::from_utf8(&entries["xl/worksheets/sheet1.xml"]).unwrap();
    let lin_xml = std::str::from_utf8(&entries["xl/worksheets/sheet2.xml"]).unwrap();
    let sock_xml = std::str::from_utf8(&entries["xl/worksheets/sheet3.xml"]).unwrap();
    let someip_xml = std::str::from_utf8(&entries["xl/worksheets/sheet4.xml"]).unwrap();
    let dds_xml = std::str::from_utf8(&entries["xl/worksheets/sheet5.xml"]).unwrap();
    let diag_xml = std::str::from_utf8(&entries["xl/worksheets/sheet6.xml"]).unwrap();

    assert!(can_xml.contains("frame-front-radar"));
    assert!(can_xml.contains("0=Idle; 1=Open; 2=Close; 3=Stop"));
    assert!(can_xml.contains("E2E (16b), SecOC (64b)"));
    assert!(lin_xml.contains("schedule-latch"));
    assert!(sock_xml.contains("sock-motion-control-tcp"));
    assert!(sock_xml.contains("sock-front-zonal-telemetry"));
    assert!(sock_xml.contains("E2E (32b)"));
    assert!(sock_xml.contains("N·m"));
    assert!(sock_xml.contains("-1200"));
    assert!(sock_xml.contains("°C"));
    assert!(!sock_xml.to_ascii_lowercase().contains("segment"));
    assert!(someip_xml.contains("SetDisplayLayout"));
    assert!(dds_xml.contains("DoorLockStateMsg"));
    assert!(diag_xml.contains("0x0E00"));
    assert!(diag_xml.contains("Reprogramming Budget Summary"));

    assert!(csv_text.contains("0=Idle; 1=Open; 2=Close; 3=Stop"));
    assert!(csv_text.contains("E2E (16b), SecOC (64b)"));
    let front_telem_line = csv_text
        .lines()
        .find(|l| l.contains("sock-front-zonal-telemetry") && l.contains("de-motor-torque"))
        .expect("sock-front-zonal-telemetry de-motor-torque CSV line");
    assert!(front_telem_line.contains("E2E (32b)"));
    assert!(front_telem_line.contains("int"));
    assert!(front_telem_line.contains("N·m"));
    assert!(front_telem_line.contains("-1200..1200"));
    assert!(html_text.contains("0=Idle; 1=Open; 2=Close; 3=Stop"));
    assert!(html_text.contains("E2E (16b), SecOC (64b)"));
}

#[test]
fn cli_export_matrix_matches_committed_golden_csv_xlsx_and_html_snapshots() {
    let golden = golden_dir();
    let fixture = golden.join("matrix-fixture");

    let csv_out = run_cli(&["export-matrix", fixture.to_str().unwrap(), "--format", "csv"]);
    assert!(
        csv_out.status.success(),
        "golden csv export failed: {}",
        String::from_utf8_lossy(&csv_out.stderr)
    );
    let expected_csv = fs::read_to_string(golden.join("expected.csv")).unwrap();
    assert_eq!(
        String::from_utf8(csv_out.stdout).unwrap(),
        expected_csv,
        "CSV output drifted from committed golden snapshot"
    );

    let html_out = run_cli(&["export-matrix", fixture.to_str().unwrap(), "--format", "html"]);
    assert!(html_out.status.success());
    let expected_html = fs::read_to_string(golden.join("expected.html")).unwrap();
    assert_eq!(
        String::from_utf8(html_out.stdout).unwrap(),
        expected_html,
        "HTML output drifted from committed golden snapshot"
    );

    let xlsx_out = run_cli(&["export-matrix", fixture.to_str().unwrap(), "--format", "xlsx"]);
    assert!(xlsx_out.status.success());
    let expected_xlsx = fs::read(golden.join("expected.xlsx")).unwrap();
    assert_eq!(
        read_zip_entries(&xlsx_out.stdout),
        read_zip_entries(&expected_xlsx),
        "XLSX OOXML entries drifted from committed golden snapshot"
    );
}

#[test]
fn cli_export_matrix_rejects_unknown_network_and_filters_example3_diagnostics_accurately() {
    let project = zonal_vehicle_dir();
    let bad = run_cli(&[
        "export-matrix",
        project.to_str().unwrap(),
        "--format",
        "csv",
        "--network",
        "net-nonexistent",
    ]);
    assert!(!bad.status.success(), "unknown --network must exit non-zero");
    assert!(
        String::from_utf8_lossy(&bad.stderr).contains("net-nonexistent"),
        "stderr should mention unknown network ID: {}",
        String::from_utf8_lossy(&bad.stderr)
    );

    let Some(example3) = example3_dir() else {
        return;
    };

    // Filtering ee-arch-example3 by net-lin-latch must exclude node-rear-body-module from DIAGNOSTICS_NODE
    let lin_out = run_cli(&[
        "export-matrix",
        example3.to_str().unwrap(),
        "--format",
        "csv",
        "--network",
        "net-lin-latch",
    ]);
    assert!(
        lin_out.status.success(),
        "net-lin-latch export failed: {}",
        String::from_utf8_lossy(&lin_out.stderr)
    );
    let lin_csv = String::from_utf8(lin_out.stdout).unwrap();
    assert!(
        !lin_csv.contains("DIAGNOSTICS_NODE,,,node-rear-body-module,"),
        "net-lin-latch must exclude node-rear-body-module from DIAGNOSTICS_NODE"
    );

    // Filtering ee-arch-example3 by net-canfd-front must exclude Ethernet-only node-zcu-front
    // from REPROGRAMMING_BUDGET and report the filtered tester target count.
    let can_out = run_cli(&[
        "export-matrix",
        example3.to_str().unwrap(),
        "--format",
        "csv",
        "--network",
        "net-canfd-front",
    ]);
    assert!(
        can_out.status.success(),
        "net-canfd-front export failed: {}",
        String::from_utf8_lossy(&can_out.stderr)
    );
    let can_csv = String::from_utf8(can_out.stdout).unwrap();
    assert!(
        !can_csv.contains("REPROGRAMMING_BUDGET,,,node-zcu-front,"),
        "net-canfd-front must exclude Ethernet-only node-zcu-front from REPROGRAMMING_BUDGET"
    );
    assert!(
        can_csv.contains("REPROGRAMMING_BUDGET,,,node-inverter-ecu,"),
        "net-canfd-front must include CAN-FD reprogramming target node-inverter-ecu"
    );

    // Tester target count must be strictly less than the unfiltered full-project count
    let full_out = run_cli(&["export-matrix", example3.to_str().unwrap(), "--format", "csv"]);
    assert!(full_out.status.success());
    let full_csv = String::from_utf8(full_out.stdout).unwrap();
    let full_tester_line = full_csv
        .lines()
        .find(|l| l.starts_with("DIAGNOSTICS_NODE,,,node-diag-tester,"))
        .expect("full tester row");
    let can_tester_line = can_csv
        .lines()
        .find(|l| l.starts_with("DIAGNOSTICS_NODE,,,node-diag-tester,"))
        .expect("filtered tester row");
    assert_ne!(
        full_tester_line, can_tester_line,
        "filtered tester row must report filtered target count rather than all project targets"
    );
}
