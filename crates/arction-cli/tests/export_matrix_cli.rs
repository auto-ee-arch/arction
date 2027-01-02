#[path = "../../../tests/auto_pack_fixture.rs"]
mod fixture;
use fixture::{auto_pack_project, copy_dir_recursive};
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

fn after_label(text: &str) -> &str {
    let mut chars = text.strip_prefix('"').unwrap().chars();
    while let Some(c) = chars.next() {
        match c {
            '\\' => {
                chars.next().unwrap();
            }
            '"' => return chars.as_str(),
            _ => {}
        }
    }
    panic!("unterminated label")
}

fn check_dbc(text: &str) {
    let mut signals = std::collections::BTreeSet::new();
    let mut messages = BTreeMap::new();
    let mut current = None;
    let mut nodes = vec![];
    for line in text.lines().filter(|l| !l.is_empty()) {
        let fields: Vec<_> = line.split_whitespace().collect();
        match fields[0] {
            "VERSION" | "NS_" | "BS_:" => {}
            "BU_:" => nodes.extend_from_slice(&fields[1..]),
            "BO_" => {
                let id = fields[1].parse::<u32>().unwrap();
                assert!(id <= 2047 || (0x80000000..=0x9fffffff).contains(&id));
                assert!(fields[2].ends_with(':') && nodes.contains(&fields[4]));
                let bits = fields[3].parse::<usize>().unwrap() * 8;
                assert!(bits <= 512 && messages.insert(id, bits).is_none());
                current = Some(id);
            }
            "SG_" => {
                assert!(signals.insert((current.unwrap(), fields[1])));
                assert_eq!(fields[2], ":");
                let (position, order) = fields[3].split_once('@').unwrap();
                assert!(matches!(order, "1+" | "1-" | "0+" | "0-"));
                let (start, len) = position.split_once('|').unwrap();
                let mut bit = start.parse::<usize>().unwrap();
                for _ in 0..len.parse::<usize>().unwrap() {
                    assert!(bit < messages[&current.unwrap()]);
                    bit = if order.starts_with('1') {
                        bit + 1
                    } else if bit % 8 == 0 {
                        bit + 15
                    } else {
                        bit - 1
                    };
                }
                for receiver in fields.last().unwrap().split(',') {
                    assert!(nodes.contains(&receiver));
                }
            }
            "VAL_" => {
                assert!(signals.contains(&(fields[1].parse().unwrap(), fields[2])));
                let mut values = line
                    .strip_suffix(';')
                    .unwrap()
                    .splitn(4, ' ')
                    .nth(3)
                    .unwrap();
                loop {
                    let (key, label) = values.split_once(' ').unwrap();
                    key.parse::<i128>().unwrap();
                    let rest = after_label(label);
                    if rest.is_empty() {
                        break;
                    }
                    values = rest.strip_prefix(' ').unwrap();
                }
            }
            "BA_" | "BA_DEF_" => {
                assert!(line.ends_with(';'));
                if fields.get(2) == Some(&"BO_") {
                    assert!(messages.contains_key(&fields[3].parse::<u32>().unwrap()));
                }
            }
            _ => panic!("invalid DBC line {line}"),
        }
    }
    assert!(!messages.is_empty());
}

#[test]
fn export_dbc_bus() {
    let out = run_cli(&[
        "export-matrix",
        golden_dir().join("matrix-fixture").to_str().unwrap(),
        "--format",
        "dbc",
        "--network",
        "net-canfd",
    ]);
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let dbc = String::from_utf8(out.stdout).unwrap();
    check_dbc(&dbc);
    assert_eq!(dbc, include_str!("golden/net-canfd.dbc"));
}

#[test]
fn export_extended_motorola_can() {
    let dir = TempDir::new().unwrap();
    copy_dir_recursive(&golden_dir().join("matrix-fixture"), dir.path());
    let file = dir.path().join("communication/matrix.yaml");
    let yaml = fs::read_to_string(&file)
        .unwrap()
        .replace(
            "0x100\n    id_format: standard",
            "0x12345\n    id_format: extended",
        )
        .replace("fd: true", "fd: false")
        .replace("brs: true", "brs: false")
        .replacen("little_endian", "big_endian", 1);
    fs::write(file, yaml).unwrap();
    let out = run_cli(&[
        "export-matrix",
        dir.path().to_str().unwrap(),
        "--format",
        "dbc",
        "--network",
        "net-canfd",
    ]);
    let text = String::from_utf8(out.stdout).unwrap();
    check_dbc(&text);
    assert!(text.contains("BO_ 2147558213 frame_radar: 8 node_radar"));
    assert!(text.contains(" SG_ de_radar_dist : 7|16@0+"));
    assert!(!text.contains("CANFD_BRS"));
}

#[test]
fn export_example3_dbc_per_bus() {
    let builtin = auto_pack_project();
    for project in std::iter::once(builtin.path().to_path_buf()).chain(example3_dir()) {
        let temp = TempDir::new().unwrap();
        let dir = temp.path().join("buses");
        let out = run_cli(&[
            "export-matrix",
            project.to_str().unwrap(),
            "--format",
            "dbc",
            "--out",
            dir.to_str().unwrap(),
        ]);
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        assert_eq!(dir.read_dir().unwrap().count(), 2);
        for filename in ["net-canfd-front.dbc", "net-canfd-rear.dbc"] {
            let text = fs::read_to_string(dir.join(filename)).unwrap();
            check_dbc(&text);
            assert_eq!(
                text,
                fs::read_to_string(golden_dir().join(filename)).unwrap()
            );
        }
    }
}

fn check_ldf(text: &str) {
    let mut stack = vec![];
    let mut frames = BTreeMap::new();
    let mut signals = BTreeMap::new();
    let mut encodings = std::collections::BTreeSet::new();
    let mut slaves = BTreeMap::new();
    let mut nads = std::collections::BTreeSet::new();
    let mut slots = 0;
    assert!(text.starts_with("LIN_description_file;"));
    for line in text.lines().map(str::trim).filter(|l| !l.is_empty()) {
        if line.starts_with("//") {
            continue;
        }
        let parts = line
            .trim_end_matches(';')
            .split([' ', ':', ','])
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>();
        if line.ends_with('{') {
            if stack.first() == Some(&"Frames") {
                assert!(parts[1].parse::<u8>().unwrap() <= 59);
                let bytes = parts[3].parse::<usize>().unwrap();
                assert!((1..=8).contains(&bytes));
                assert!(frames.insert(parts[0], bytes).is_none());
            }
            if stack.first() == Some(&"Node_attributes") {
                assert_eq!(slaves.get(parts[0]), Some(&0));
            }
            if stack.first() == Some(&"Signal_encoding_types") {
                assert!(encodings.insert(parts[0]));
            }
            stack.push(parts[0]);
        } else if line == "}" {
            stack.pop().unwrap();
        } else {
            assert!(line.ends_with(';'));
            match stack.first().copied() {
                Some("Nodes") if parts[0] == "Slaves" => {
                    for &slave in &parts[1..] {
                        slaves.insert(slave, 0);
                    }
                }
                Some("Node_attributes") => {
                    let flags = slaves.get_mut(stack[1]).unwrap();
                    assert_eq!(parts[1], "=");
                    match parts[0] {
                        "LIN_protocol" => {
                            assert_eq!(parts[2], r#""1.3""#);
                            *flags |= 1;
                        }
                        "configured_NAD" => {
                            let nad = parts[2].parse::<u8>().unwrap();
                            assert!((1..=125).contains(&nad) && nads.insert(nad));
                            *flags |= 2;
                        }
                        _ => panic!("unexpected slave attribute"),
                    }
                }
                Some("Signals") => {
                    assert!(parts.len() >= 5);
                    signals.insert(parts[0], parts[1].parse::<usize>().unwrap());
                }
                Some("Frames") => assert!(
                    parts[1].parse::<usize>().unwrap() + signals[parts[0]] <= 8 * frames[stack[1]]
                ),
                Some("Schedule_tables") => {
                    assert!(frames.contains_key(parts[0]));
                    assert_eq!(parts[1], "delay");
                    assert!(parts[2].parse::<f64>().unwrap() > 0.);
                    assert_eq!(parts[3], "ms");
                    slots += 1;
                }
                Some("Signal_encoding_types") => {
                    let mut fields = line
                        .strip_suffix(';')
                        .unwrap()
                        .splitn(if parts[0] == "logical_value" { 3 } else { 6 }, ", ");
                    let mode = fields.next().unwrap();
                    let lo = fields.next().unwrap().parse::<u16>().unwrap();
                    if mode == "physical_value" {
                        assert!(lo <= fields.next().unwrap().parse::<u16>().unwrap());
                        for _ in 0..2 {
                            assert!(fields.next().unwrap().parse::<f64>().unwrap().is_finite());
                        }
                    } else {
                        assert_eq!(mode, "logical_value");
                    }
                    assert!(after_label(fields.next().unwrap()).is_empty());
                }
                Some("Signal_representation") => {
                    assert!(encodings.contains(parts[0]) && signals.contains_key(parts[1]))
                }
                _ => {}
            }
        }
    }
    assert!(!slaves.is_empty() && slaves.values().all(|flags| *flags == 3));
    assert!(stack.is_empty() && slots > 0);
}

#[test]
fn export_lin_schedule() {
    let builtin = auto_pack_project();
    for (project, network) in [
        (Some(builtin.path().to_path_buf()), "net-lin-latch"),
        (Some(golden_dir().join("matrix-fixture")), "net-lin"),
        (example3_dir(), "net-lin-latch"),
    ] {
        let Some(project) = project else { continue };
        let out = run_cli(&[
            "export-matrix",
            project.to_str().unwrap(),
            "--format",
            "ldf",
            "--network",
            network,
        ]);
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        let text = String::from_utf8(out.stdout).unwrap();
        check_ldf(&text);
        if network == "net-lin-latch" {
            assert_eq!(text, include_str!("golden/net-lin-latch.ldf"));
        } else {
            assert!(text.contains("frame_latch delay 20 ms;"));
        }
    }
}

#[test]
fn export_pages_bus_manifest() {
    let dir = TempDir::new().unwrap();
    let out = run_cli(&[
        "build-pages",
        golden_dir().join("matrix-fixture").to_str().unwrap(),
        "--out",
        dir.path().to_str().unwrap(),
    ]);
    assert!(out.status.success());
    let json: Value =
        serde_json::from_slice(&fs::read(dir.path().join("model.json")).unwrap()).unwrap();
    assert_eq!(
        json["matrix_exports"]["buses"],
        serde_json::json!(["exports/net-canfd.dbc", "exports/net-lin.ldf"])
    );
    check_dbc(&fs::read_to_string(dir.path().join("exports/net-canfd.dbc")).unwrap());
    check_ldf(&fs::read_to_string(dir.path().join("exports/net-lin.ldf")).unwrap());
}

#[test]
fn export_dbc_keeps_distinct_slug_ids_after_normalization() {
    let dir = TempDir::new().unwrap();
    copy_dir_recursive(&golden_dir().join("matrix-fixture"), dir.path());
    let file = dir.path().join("communication/matrix.yaml");
    let yaml = fs::read_to_string(&file).unwrap().replace(
        "  - id: frame-latch",
        "  - id: frame_radar
    name: Second Radar
    network: net-canfd
    pdu: pdu-radar
    can_id: 0x101
    id_format: extended
    fd: true
    brs: false
    length_bytes: 8
    send_type: event
    transmitter: node_ccu
  - id: frame-latch",
    );
    fs::write(
        dir.path().join("physical/nodes/extra.yaml"),
        "nodes: [{id: node_ccu, name: Extra, kind: ecu, domain: domain-platform}]",
    )
    .unwrap();
    fs::write(
        file,
        yaml.replacen("fd: true", "fd: false", 1)
            .replace("brs: true", "brs: false"),
    )
    .unwrap();
    let text = bus_text(&dir, "dbc").unwrap();
    assert!(text.contains(r#"BA_ "VFrameFormat" BO_ 256 0;"#));
    assert!(
        text.contains("BO_ 2147483905 frame_radar_2: 8 node_ccu_2"),
        "{text}"
    );
    assert!(text.contains("BA_ \"VFrameFormat\" BO_ 2147483905 15;"));
}

#[test]
fn export_single_matching_bus_to_named_file_and_reject_wrong_protocol() {
    let dir = TempDir::new().unwrap();
    let target = dir.path().join("custom.ldf");
    let project = golden_dir().join("matrix-fixture");
    let args = [
        "export-matrix",
        project.to_str().unwrap(),
        "--format",
        "ldf",
        "--out",
        target.to_str().unwrap(),
    ];
    assert!(run_cli(&args).status.success());
    let saved = fs::read_to_string(&target).unwrap();
    check_ldf(&saved);
    let mut invalid = args.to_vec();
    invalid.extend(["--network", "net-canfd"]);
    assert!(!run_cli(&invalid).status.success());
    assert_eq!(fs::read_to_string(target).unwrap(), saved);
}

#[test]
fn export_replaces_hard_links_without_modifying_sources() {
    for (command, output, target) in [
        ("export-matrix", "one.dbc", "one.dbc"),
        ("export-matrix", "dir", "dir/net-canfd.dbc"),
        ("build-pages", "dir", "dir/exports/net-canfd.dbc"),
        ("build-pages", "dir", "dir/exports/communication-matrix.csv"),
    ] {
        let dir = TempDir::new().unwrap();
        copy_dir_recursive(&golden_dir().join("matrix-fixture"), dir.path());
        let src = dir.path().join("communication/matrix.yaml");
        let before = fs::read(&src).unwrap();
        let dst = dir.path().join(target);
        fs::create_dir_all(dst.parent().unwrap()).unwrap();
        fs::hard_link(&src, &dst).unwrap();
        let path = dir.path().join(output);
        let mut args = vec![
            command,
            dir.path().to_str().unwrap(),
            "--out",
            path.to_str().unwrap(),
        ];
        if command == "export-matrix" {
            args.extend(["--format", "dbc"]);
        }
        assert!(run_cli(&args).status.success());
        assert!(fs::read(src).unwrap() == before, "{target}");
        assert!(fs::read(dst).unwrap() != before);
    }
}

#[cfg(unix)]
#[test]
fn export_follows_safe_symlinks_only() {
    use std::os::unix::fs::symlink;
    let dir = TempDir::new().unwrap();
    let project = golden_dir().join("matrix-fixture");
    for format in ["csv", "xlsx", "html"] {
        let link = dir.path().join(format!("latest.{format}"));
        let args = [
            "export-matrix",
            project.to_str().unwrap(),
            "--format",
            format,
            "--out",
            link.to_str().unwrap(),
        ];
        for (target, ok) in [("artifact.csv", true), ("source.yaml", false)] {
            let file = dir.path().join(target);
            fs::write(&file, "original").unwrap();
            symlink(target, &link).unwrap();
            assert_eq!(run_cli(&args).status.success(), ok);
            assert!(link.is_symlink());
            assert_eq!(fs::read(file).unwrap() != b"original", ok);
            fs::remove_file(&link).unwrap();
        }
    }
}
fn variant(matrix: &[(&str, &str)], logical: &[(&str, &str)]) -> TempDir {
    let dir = TempDir::new().unwrap();
    copy_dir_recursive(&golden_dir().join("matrix-fixture"), dir.path());
    for (name, changes) in [
        ("communication/matrix.yaml", matrix),
        ("logical/all.yaml", logical),
    ] {
        let file = dir.path().join(name);
        let mut yaml = fs::read_to_string(&file).unwrap();
        for (old, new) in changes {
            assert!(yaml.contains(old), "{old}");
            yaml = yaml.replacen(old, new, 1);
        }
        fs::write(file, yaml).unwrap();
    }
    dir
}

fn bus_text(dir: &TempDir, format: &str) -> Result<String, String> {
    let out = run_cli(&[
        "export-matrix",
        dir.path().to_str().unwrap(),
        "--format",
        format,
    ]);
    if out.status.success() {
        Ok(String::from_utf8(out.stdout).unwrap())
    } else {
        Err(String::from_utf8(out.stderr).unwrap())
    }
}

#[test]
fn motorola_preserves_the_exact_linear_bit_set() {
    for (start, len, msb) in [
        (0, 2, Some(1)),
        (2, 4, Some(5)),
        (8, 16, Some(15)),
        (6, 4, None),
        (0, 12, None),
    ] {
        let dir = variant(
            &[(
                "start_bit: 0, byte_order: little_endian",
                &format!("start_bit: {start}, byte_order: big_endian"),
            )],
            &[("length_bits: 16", &format!("length_bits: {len}"))],
        );
        let result = bus_text(&dir, "dbc");
        if let Some(bit) = msb {
            assert!(result
                .unwrap()
                .contains(&format!("de_radar_dist : {bit}|{len}@0+")));
        } else {
            assert!(result.unwrap_err().contains("de-radar-dist"));
        }
    }
}

#[test]
fn ldf_distinguishes_arrays() {
    for (kind, len, order) in [
        ("opaque", 32, "little_endian"),
        ("uint", 17, "little_endian"),
        ("uint", 16, "big_endian"),
    ] {
        let dir = variant(
            &[
                (
                    "de-latch-pos, start_bit: 0, byte_order: little_endian",
                    &format!("de-latch-pos, start_bit: 0, byte_order: {order}"),
                ),
                ("length_bytes: 2", "length_bytes: 4"),
                ("length_bytes: 2", "length_bytes: 4"),
            ],
            &[(
                "type: uint\n        length_bits: 8",
                &format!("type: {kind}\n        length_bits: {len}"),
            )],
        );
        let result = bus_text(&dir, "ldf");
        if kind == "opaque" {
            let text = result.unwrap();
            assert!(text.contains("de_latch_pos: 32, {0, 0, 0, 0},"));
            assert!(!text.contains("enc_de_latch_pos"));
        } else {
            assert!(result.unwrap_err().contains("de-latch-pos"));
        }
    }
}

#[test]
fn lin_frame_id_boundary() {
    for id in 59..=63 {
        let dir = variant(&[("frame_id: 16", &format!("frame_id: {id}"))], &[]);
        let result = bus_text(&dir, "ldf");
        if id == 59 {
            assert!(result.unwrap().contains("frame_latch: 59,"));
        } else {
            let err = result.unwrap_err();
            assert!(
                err.contains("frame-latch") && err.contains("net-lin"),
                "{err}"
            );
        }
    }
}

#[test]
fn lin_schedule_base() {
    let dir = variant(
        &[(
            "delay_ms: 20}",
            "delay_ms: 7.5}\n      - {frame: frame-latch, delay_ms: 10}",
        )],
        &[],
    );
    let text = bus_text(&dir, "ldf").unwrap();
    assert!(text.contains("Master: node_zcu, 2.5 ms, 0 ms;"));
    assert!(text.contains("frame_latch delay 7.5 ms;\n        frame_latch delay 10 ms;"));
    let dir = variant(&[("delay_ms: 20", "delay_ms: 0.0001")], &[]);
    assert!(bus_text(&dir, "ldf").unwrap_err().contains("sched-latch"));
}

#[test]
fn enum_keys() {
    for (fmt, id, old, bad) in [
        (
            "dbc",
            "de-radar-dist",
            r#"enum: {"0": Idle, "1": Track, "2": Hold}"#,
            "65536",
        ),
        ("ldf", "de-latch-pos", "max: 1", "256"),
    ] {
        for key in ["no", bad, "1\\n2", "1"] {
            let dir = variant(&[], &[(old, &format!("enum: {{\"{key}\": Active}}"))]);
            let result = bus_text(&dir, fmt);
            if key == "1" {
                assert!(result.unwrap().contains("\"Active\""));
            } else {
                assert!(result.unwrap_err().contains(id));
            }
        }
    }
}

#[test]
fn pages_skips_unsupported_bus() {
    let dir = variant(&[("frame_id: 16", "frame_id: 60")], &[]);
    let outdir = TempDir::new().unwrap();
    let out = run_cli(&[
        "build-pages",
        dir.path().to_str().unwrap(),
        "--out",
        outdir.path().to_str().unwrap(),
    ]);
    assert!(out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("net-lin"));
    let model: Value =
        serde_json::from_slice(&fs::read(outdir.path().join("model.json")).unwrap()).unwrap();
    assert_eq!(
        model["matrix_exports"]["buses"],
        serde_json::json!(["exports/net-canfd.dbc"])
    );
}

#[test]
fn reject_unknown_signal_type() {
    let dir = variant(&[], &[("type: uint", "type: arbitrary")]);
    assert!(bus_text(&dir, "dbc").unwrap_err().contains("de-radar-dist"));
}

#[test]
fn ldf_repeated_mapping() {
    let dir = variant(
        &[
            (
                "schedule_tables:",
                r#"  - id: a-b
    name: Second latch frame
    network: net-lin
    pdu: pdu-latch
    frame_id: 17
    length_bytes: 2
    publisher: node-zcu
  - id: a_b
    name: Third latch frame
    network: net-lin
    pdu: pdu-latch
    frame_id: 18
    length_bytes: 2
    publisher: node-zcu
schedule_tables:"#,
            ),
            (
                "delay_ms: 20}",
                "delay_ms: 20}\n      - {frame: a_b, delay_ms: 10}",
            ),
        ],
        &[],
    );
    let text = bus_text(&dir, "ldf").unwrap();
    assert!(text.contains("a_b_2 delay 10 ms;"));
    assert!(text.contains("a_b_2: 18, node_zcu, 2 {\n        de_latch_pos_3, 0;"));
}

#[test]
fn validators_reject_broken_references() {
    let dbc = include_str!("golden/net-canfd.dbc");
    for broken in [
        dbc.replace("VAL_ 256 de_radar_dist", "VAL_ 256 missing"),
        dbc.replace("0 \"Idle\"", "x \"Idle\""),
        dbc.replace("0 \"Idle\"", "0"),
    ] {
        assert!(
            std::panic::catch_unwind(|| check_dbc(&broken)).is_err(),
            "{broken}"
        );
    }
    let ldf = include_str!("golden/net-lin-latch.ldf");
    let start = ldf.find("Node_attributes").unwrap();
    let end = ldf.find("Schedule_tables").unwrap();
    for broken in [
        ldf.replace(&ldf[start..end], ""),
        ldf.replace(&ldf[start..end], "Node_attributes {\n}\n"),
        ldf.replace("node_latch {", "unknown {"),
        ldf.replace("enc_de_latch_target:", "missing:"),
        ldf.replace("physical_value, 0", "logical_value, x"),
        ldf.replace("physical_value, 0, 1000, 0.1, 0, \"%\"", "logical_value, 1"),
    ] {
        assert!(
            std::panic::catch_unwind(|| check_ldf(&broken)).is_err(),
            "{broken}"
        );
    }
}

#[test]
fn ldf_requires_schedule() {
    let dir=variant(&[("schedule_tables:\n  - id: sched-latch\n    name: Latch Schedule\n    network: net-lin\n    slots:\n      - {frame: frame-latch, delay_ms: 20}","schedule_tables: []")],&[]);
    assert!(bus_text(&dir, "ldf").unwrap_err().contains("ScheduleTable"));
}

#[test]
fn ldf_requires_receiver() {
    let dir=variant(&[("de-latch-pos, start_bit: 0, byte_order: little_endian}","de-latch-pos, start_bit: 0, byte_order: little_endian}\n      - {element: de-ctrl-mode, start_bit: 8, byte_order: little_endian}")],&[]);
    assert!(bus_text(&dir, "ldf").unwrap_err().contains("de-ctrl-mode"));
}

#[test]
fn intel_dbc_requires_the_mapping_to_fit_the_frame() {
    for start in [6, 7] {
        let dir = variant(
            &[("brs: true\n    length_bytes: 8", "brs: true\n    length_bytes: 1"),
              ("start_bit: 0", &format!("start_bit: {start}"))],
            &[("length_bits: 16", "length_bits: 2")],
        );
        let result = bus_text(&dir, "dbc");
        if start == 6 {
            assert!(result.unwrap().contains("de_radar_dist : 6|2@1+"));
            continue;
        }
        assert!(result.unwrap_err().contains("de-radar-dist"));
        let outdir = TempDir::new().unwrap();
        let out = run_cli(&["build-pages", dir.path().to_str().unwrap(), "--out", outdir.path().to_str().unwrap()]);
        assert!(out.status.success());
        assert!(String::from_utf8_lossy(&out.stderr).contains("net-canfd"));
        let model: Value = serde_json::from_slice(&fs::read(outdir.path().join("model.json")).unwrap()).unwrap();
        assert_eq!(model["matrix_exports"]["buses"], serde_json::json!(["exports/net-lin.ldf"]));
    }
}
