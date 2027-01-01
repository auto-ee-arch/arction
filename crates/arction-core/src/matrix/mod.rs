mod bus;
mod csv;
mod html;
mod xlsx;

use crate::diagnostics::{DiagnosticCanIdKind, DiagnosticRouteKind, ResolvedDiagnosticRoute};
use crate::model::{
    ByteOrder, DataElement, DdsDurability, DdsHistory, DdsQos, DdsReliability, DiagnosticRole,
    FrameFields, IdFormat, Interface, L4Port, LengthKind, Link, Network, Node, Pdu, SendType,
    ServiceBinding, ServiceEndpoint, ServiceProtocol, SignalMapping, SocketConnection,
    SocketEndpoint, SocketProtocol, SomeIpMethodKind, SomeIpTransport, TcpConnectionMode, TcpRole,
};
use crate::pages_bundle::{build_semantic_pages_bundle, BuildPagesError, PagesModelBundle};
use crate::problems::{CheckStatus, Problem};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::fs;
use std::net::Ipv4Addr;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum MatrixExportFormat {
    Csv,
    Xlsx,
    Html,
    Dbc,
    Ldf,
}

impl MatrixExportFormat {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Csv => "csv",
            Self::Xlsx => "xlsx",
            Self::Html => "html",
            Self::Dbc => "dbc",
            Self::Ldf => "ldf",
        }
    }

    pub const fn default_filename(self) -> &'static str {
        match self {
            Self::Csv => "communication-matrix.csv",
            Self::Xlsx => "communication-matrix.xlsx",
            Self::Html => "communication-matrix.html",
            Self::Dbc => "communication-matrix.dbc",
            Self::Ldf => "communication-matrix.ldf",
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, Serialize)]
pub struct MatrixExportOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub network: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MatrixExportError {
    LoadFailed(Vec<Problem>),
    UnknownNetwork(String),
    InvalidBus(String),
    InvalidOutputPath(String),
    IoError(String),
}

impl fmt::Display for MatrixExportError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::LoadFailed(problems) => write!(f, "{}", BuildPagesError::LoadFailed(problems.clone())),
            Self::InvalidBus(msg) => f.write_str(msg),
            Self::UnknownNetwork(id) => write!(f, "unknown network '{id}'"),
            Self::InvalidOutputPath(msg) => write!(f, "invalid matrix export path: {msg}"),
            Self::IoError(msg) => write!(f, "matrix export I/O error: {msg}"),
        }
    }
}

impl std::error::Error for MatrixExportError {}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MappedSignalFields {
    pub signal_name: String,
    pub element_or_interface_id: String,
    pub data_type: String,
    pub start_bit: Option<u64>,
    pub length_bits: Option<u64>,
    pub byte_order: String,
    pub factor: Option<f64>,
    pub offset: Option<f64>,
    pub min: Option<f64>,
    pub max: Option<f64>,
    pub unit: String,
    pub enum_values: String,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub values: BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CanMatrixRow {
    pub network: String,
    pub can_id: i64,
    pub can_id_hex: String,
    pub id_format: String,
    pub bus_type: String,
    pub brs: bool,
    pub dlc: Option<u8>,
    pub length_bytes: u64,
    pub send_type: String,
    pub cycle_ms: Option<f64>,
    pub frame_id: String,
    pub frame_name: String,
    pub transmitter: String,
    pub bus_receivers: Vec<String>,
    pub pdu_id: String,
    pub pdu_name: String,
    pub pdu_protection: String,
    #[serde(flatten)]
    pub signal: MappedSignalFields,
    pub consumers: Vec<String>,
    pub owner: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LinMatrixRow {
    pub network: String,
    #[serde(default)]
    pub speed_kbps: Option<f64>,
    pub lin_id: i64,
    pub length_bytes: u64,
    pub frame_id: String,
    pub frame_name: String,
    pub publisher: String,
    pub bus_receivers: Vec<String>,
    pub pdu_id: String,
    pub pdu_name: String,
    pub pdu_protection: String,
    #[serde(flatten)]
    pub signal: MappedSignalFields,
    pub consumers: Vec<String>,
    pub schedule_tables: Vec<String>,
    pub owner: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LinScheduleRow {
    pub network: String,
    pub schedule_id: String,
    pub schedule_name: String,
    pub cycle_ms: f64,
    pub slot_index: usize,
    pub frame_id: String,
    pub lin_id: Option<i64>,
    pub delay_ms: f64,
    pub owner: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SocketMatrixRow {
    pub socket_id: String,
    pub socket_name: String,
    pub protocol: String,
    pub network: String,
    pub vlan: String,
    pub priority: Option<u8>,
    pub provider: String,
    pub consumers: Vec<String>,
    pub tcp_role: String,
    pub tcp_connection: String,
    pub pdu_id: String,
    pub pdu_name: String,
    pub pdu_length: String,
    pub pdu_protection: String,
    #[serde(flatten)]
    pub signal: MappedSignalFields,
    pub bandwidth_mbps: String,
    pub end_to_end_consumers: Vec<String>,
    pub owner: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SomeIpMatrixRow {
    pub binding_id: String,
    pub service_name: String,
    pub interface_id: String,
    pub service_id: u16,
    pub service_id_hex: String,
    pub instance_id: u16,
    pub instance_id_hex: String,
    pub version: String,
    pub transport: String,
    pub network: String,
    pub vlan: String,
    pub priority: Option<u8>,
    pub provider: String,
    pub consumers: Vec<String>,
    pub sd_summary: String,
    pub member_kind: String,
    pub member_id: String,
    pub member_name: String,
    pub member_detail: String,
    pub member_bandwidth: String,
    pub eventgroups: Vec<String>,
    pub owner: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DdsMatrixRow {
    pub binding_id: String,
    pub service_name: String,
    pub interface_id: String,
    pub domain_id: u32,
    pub topic_name: String,
    pub type_name: String,
    pub network: String,
    pub vlan: String,
    pub priority: Option<u8>,
    pub provider: String,
    pub consumers: Vec<String>,
    pub writer_qos: String,
    pub reader_qos: Vec<String>,
    pub topic_bandwidth: String,
    pub owner: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiagnosticNodeRow {
    pub node_id: String,
    pub node_name: String,
    pub role: String,
    pub doip_logical_address: String,
    pub doip_routing_activation: Vec<String>,
    pub cantp_physical_request: String,
    pub cantp_functional_request: String,
    pub cantp_response: String,
    pub uds_services: Vec<String>,
    pub uds_sessions: Vec<String>,
    pub uds_security_levels: Vec<String>,
    pub resolved_paths: Vec<String>,
    pub translation_nodes: Vec<String>,
    pub owner: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiagnosticCanMatrixRow {
    pub network_id: String,
    pub can_id: u32,
    pub can_id_hex: String,
    pub kind: String,
    pub target_node_id: String,
    pub target_node_name: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReprogrammingBudgetRow {
    pub node_id: String,
    pub node_name: String,
    pub tester_id: String,
    pub route_id: String,
    pub image_mb: f64,
    pub max_time_min: f64,
    pub efficiency: f64,
    pub bottleneck: String,
    pub bottleneck_mbps: Option<f64>,
    pub estimated_time_min: Option<f64>,
    pub margin_min: Option<f64>,
    pub utilization_pct: Option<f64>,
    pub status: CheckStatus,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CommunicationMatrix {
    pub project_id: String,
    pub project_name: String,
    pub schema_version: u32,
    pub network_filter: Option<String>,
    pub can_rows: Vec<CanMatrixRow>,
    pub lin_rows: Vec<LinMatrixRow>,
    pub lin_schedule_rows: Vec<LinScheduleRow>,
    pub socket_rows: Vec<SocketMatrixRow>,
    pub someip_rows: Vec<SomeIpMatrixRow>,
    pub dds_rows: Vec<DdsMatrixRow>,
    pub diagnostic_node_rows: Vec<DiagnosticNodeRow>,
    pub diagnostic_can_rows: Vec<DiagnosticCanMatrixRow>,
    pub reprogramming_rows: Vec<ReprogrammingBudgetRow>,
    pub reprogramming_efficiency: f64,
    pub reprogramming_warning_pct: f64,
    pub reprogramming_error_pct: f64,
}

pub fn derive_communication_matrix(
    project_root: &Path,
    options: &MatrixExportOptions,
) -> Result<CommunicationMatrix, MatrixExportError> {
    let bundle = build_semantic_pages_bundle(project_root).map_err(|err| match err {
        BuildPagesError::LoadFailed(problems) => MatrixExportError::LoadFailed(problems),
        other => MatrixExportError::IoError(other.to_string()),
    })?;
    derive_communication_matrix_from_bundle(&bundle, options)
}

pub fn export_communication_matrix(
    project_root: &Path,
    format: MatrixExportFormat,
    options: &MatrixExportOptions,
) -> Result<Vec<u8>, MatrixExportError> {
    let matrix = derive_communication_matrix(project_root, options)?;
    render_communication_matrix(&matrix, format)
}

pub fn render_communication_matrix(
    matrix: &CommunicationMatrix,
    format: MatrixExportFormat,
) -> Result<Vec<u8>, MatrixExportError> {
    Ok(match format {
        MatrixExportFormat::Csv => csv::render_csv(matrix).into_bytes(),
        MatrixExportFormat::Xlsx => xlsx::render_xlsx(matrix),
        MatrixExportFormat::Html => html::render_html(matrix).into_bytes(),
        MatrixExportFormat::Dbc | MatrixExportFormat::Ldf => {
            let files = bus_files(matrix, format).collect::<Result<Vec<_>, _>>()?;
            if files.len() != 1 {
                return Err(MatrixExportError::InvalidBus(
                    "select one matching --network or use --out DIRECTORY for all buses".into(),
                ));
            }
            files.into_iter().next().unwrap().1
        }
    })
}

pub(crate) fn bus_files(
    matrix: &CommunicationMatrix,
    format: MatrixExportFormat,
) -> impl Iterator<Item = Result<(String, Vec<u8>), MatrixExportError>> + '_ {
    let networks: BTreeSet<_> = match format {
        MatrixExportFormat::Dbc => matrix.can_rows.iter().map(|r| &r.network).collect(),
        MatrixExportFormat::Ldf => matrix.lin_rows.iter().map(|r| &r.network).collect(),
        _ => BTreeSet::new(),
    };
    networks.into_iter().map(move |network| {
        if network.is_empty()
            || !network
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_' | b'.'))
        {
            return Err(MatrixExportError::InvalidBus(format!(
                "invalid bus filename: {network}"
            )));
        }
        let content = if format == MatrixExportFormat::Dbc {
            bus::dbc(matrix, network)
        } else {
            bus::ldf(matrix, network)
        }
        .map_err(|err| MatrixExportError::InvalidBus(format!("{network}: {err}")))?;
        Ok((format!("{network}.{}", format.as_str()), content.into_bytes()))
    })
}

fn has_yaml_extension(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("yaml") || ext.eq_ignore_ascii_case("yml"))
}

fn targets_yaml_path(path: &Path) -> bool {
    has_yaml_extension(path)
        || fs::canonicalize(path)
            .ok()
            .is_some_and(|resolved| has_yaml_extension(&resolved))
        || fs::read_link(path)
            .ok()
            .is_some_and(|target| has_yaml_extension(&target))
}

pub fn write_matrix_export(
    project_root: &Path,
    format: MatrixExportFormat,
    output_path: &Path,
    options: &MatrixExportOptions,
) -> Result<(PathBuf, usize), MatrixExportError> {
    if output_path.as_os_str().is_empty() {
        return Err(MatrixExportError::InvalidOutputPath(
            "output path must not be empty".to_string(),
        ));
    }
    if targets_yaml_path(output_path) {
        return Err(MatrixExportError::InvalidOutputPath(
            "Communication Matrix exports cannot be written to YAML files".to_string(),
        ));
    }

    let named_file = output_path
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case(format.as_str()));
    if matches!(format, MatrixExportFormat::Dbc | MatrixExportFormat::Ldf)
        && ((options.network.is_none() && !named_file) || output_path.is_dir())
    {
        let matrix = derive_communication_matrix(project_root, options)?;
        let files = bus_files(&matrix, format).collect::<Result<Vec<_>, _>>()?;
        if files.is_empty() {
            return Err(MatrixExportError::InvalidBus(format!(
                "no matching {} Networks with frames",
                format.as_str()
            )));
        }
        let mut total = 0;
        for (name, bytes) in &files {
            let target = output_path.join(name);
            write_export_bytes(&target, bytes)?;
            total += bytes.len();
        }
        let path = if files.len() == 1 {
            output_path.join(&files[0].0)
        } else {
            output_path.to_path_buf()
        };
        return Ok((path, total));
    }
    let target = if output_path.is_dir() {
        output_path.join(format.default_filename())
    } else {
        output_path.to_path_buf()
    };

    let bytes = export_communication_matrix(project_root, format, options)?;
    if target.is_symlink() && !matches!(format, MatrixExportFormat::Dbc | MatrixExportFormat::Ldf) {
        let link = fs::read_link(&target).map_err(|e| MatrixExportError::IoError(e.to_string()))?;
        let resolved = fs::canonicalize(&target).unwrap_or_else(|_| target.with_file_name(link));
        write_export_bytes(&resolved, &bytes)?;
    } else {
        write_export_bytes(&target, &bytes)?;
    }
    Ok((target, bytes.len()))
}

pub(crate) fn write_export_bytes(target: &Path, bytes: &[u8]) -> Result<(), MatrixExportError> {
    if targets_yaml_path(target) || target.is_symlink() {
        return Err(MatrixExportError::InvalidOutputPath(
            target.display().to_string(),
        ));
    }
    crate::mutation::atomic_write_file(target, bytes).map_err(|err| {
        MatrixExportError::IoError(format!("failed to write '{}': {err}", target.display()))
    })?;
    Ok(())
}

struct DerivationContext<'a> {
    bundle: &'a PagesModelBundle,
    active_net: Option<&'a str>,
    pdus: BTreeMap<&'a str, &'a Pdu>,
    interfaces: BTreeMap<&'a str, &'a Interface>,
    elements: BTreeMap<&'a str, (&'a Interface, &'a DataElement)>,
    links: BTreeMap<&'a str, &'a Link>,
    networks: BTreeMap<&'a str, &'a Network>,
    nodes: BTreeMap<&'a str, &'a Node>,
    hosts: BTreeMap<&'a str, &'a str>,
}

impl<'a> DerivationContext<'a> {
    fn carrier_vlan(
        &self,
        network: Option<&str>,
        explicit: Option<u16>,
        iface: Option<&str>,
    ) -> String {
        let route = iface.and_then(|id| self.bundle.budgets.network.routes.get(id));
        let vlan = explicit
            .or_else(|| iface.and_then(|id| self.interfaces.get(id)?.vlan_id))
            .or_else(|| route?.vlan_id);
        let net = network.or_else(|| {
            let mut candidates = route?.traversed_networks.iter().filter(|id| {
                self.networks
                    .get(id.as_str())
                    .is_some_and(|n| n.is_ethernet())
            });
            let first = candidates.next()?;
            candidates.next().is_none().then_some(first.as_str())
        });
        format_vlan(net, vlan, &self.networks)
    }

    fn new(bundle: &'a PagesModelBundle, active_net: Option<&'a str>) -> Self {
        let model = &bundle.model;
        let pdus = model
            .pdus
            .iter()
            .map(|p| (p.item.id.as_str(), &p.item))
            .collect();
        let interfaces = model
            .interfaces
            .iter()
            .map(|i| (i.item.id.as_str(), &i.item))
            .collect();
        let mut elements = BTreeMap::new();
        for iface in &model.interfaces {
            for elem in &iface.item.data_elements {
                elements.insert(elem.id.as_str(), (&iface.item, elem));
            }
        }
        let links = model
            .links
            .iter()
            .map(|l| (l.item.id.as_str(), &l.item))
            .collect();
        let networks = model
            .networks
            .iter()
            .map(|n| (n.item.id.as_str(), &n.item))
            .collect();
        let nodes = model
            .nodes
            .iter()
            .map(|n| (n.item.id.as_str(), &n.item))
            .collect();
        let hosts = model
            .function_allocations
            .iter()
            .map(|a| (a.item.function.as_str(), a.item.node.as_str()))
            .collect();
        Self {
            bundle,
            active_net,
            pdus,
            interfaces,
            elements,
            links,
            networks,
            nodes,
            hosts,
        }
    }
}

pub fn derive_communication_matrix_from_bundle(
    bundle: &PagesModelBundle,
    options: &MatrixExportOptions,
) -> Result<CommunicationMatrix, MatrixExportError> {
    let filter_net = options
        .network
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let active_net = filter_net.as_deref();

    if let Some(net_id) = active_net {
        if !bundle.model.networks.iter().any(|n| n.item.id == net_id) {
            return Err(MatrixExportError::UnknownNetwork(net_id.to_string()));
        }
    }

    let ctx = DerivationContext::new(bundle, active_net);
    let (lin_schedule_rows, frame_to_schedules) = derive_lin_schedules(&ctx);
    let can_rows = derive_can_rows(&ctx);
    let lin_rows = derive_lin_rows(&ctx, &frame_to_schedules);
    let socket_rows = derive_socket_rows(&ctx);
    let someip_rows = derive_someip_rows(&ctx);
    let dds_rows = derive_dds_rows(&ctx);
    let diagnostic_node_rows = derive_diagnostic_node_rows(&ctx);
    let diagnostic_can_rows = derive_diagnostic_can_rows(&ctx);
    let reprogramming_rows = derive_reprogramming_rows(&ctx);
    let reprog = &bundle.budgets.reprogramming;

    Ok(CommunicationMatrix {
        project_id: bundle.project.id.clone(),
        project_name: bundle.project.name.clone(),
        schema_version: bundle.schema_version,
        network_filter: filter_net,
        can_rows,
        lin_rows,
        lin_schedule_rows,
        socket_rows,
        someip_rows,
        dds_rows,
        diagnostic_node_rows,
        diagnostic_can_rows,
        reprogramming_rows,
        reprogramming_efficiency: reprog.efficiency,
        reprogramming_warning_pct: reprog.warning_pct,
        reprogramming_error_pct: reprog.error_pct,
    })
}

fn derive_lin_schedules<'a>(
    ctx: &DerivationContext<'a>,
) -> (Vec<LinScheduleRow>, BTreeMap<&'a str, Vec<String>>) {
    let model = &ctx.bundle.model;
    let mut frame_lin_ids: BTreeMap<&str, i64> = BTreeMap::new();
    for f in &model.frames {
        if let FrameFields::Lin { frame_id, .. } = f.item.fields {
            frame_lin_ids.insert(f.item.id.as_str(), frame_id);
        }
    }

    let mut frame_to_schedules: BTreeMap<&'a str, Vec<String>> = BTreeMap::new();
    let mut lin_schedule_rows = Vec::new();
    let mut schedules: Vec<_> = model
        .schedule_tables
        .iter()
        .filter(|st| ctx.active_net.is_none_or(|n| st.item.network == n))
        .collect();
    schedules.sort_by(|a, b| (&a.item.network, &a.item.id).cmp(&(&b.item.network, &b.item.id)));

    for st in schedules {
        let cycle_ms: f64 = st.item.slots.iter().map(|s| s.delay_ms).sum();
        let owner = st.resolved_owner.clone().unwrap_or_default();
        let summary_label = format!("{} ({} ms)", st.item.id, fmt_num(cycle_ms));
        let mut seen_frames = BTreeSet::new();
        for (idx, slot) in st.item.slots.iter().enumerate() {
            if seen_frames.insert(slot.frame.as_str()) {
                frame_to_schedules
                    .entry(slot.frame.as_str())
                    .or_default()
                    .push(summary_label.clone());
            }
            lin_schedule_rows.push(LinScheduleRow {
                network: st.item.network.clone(),
                schedule_id: st.item.id.clone(),
                schedule_name: st.item.name.clone(),
                cycle_ms,
                slot_index: idx + 1,
                frame_id: slot.frame.clone(),
                lin_id: frame_lin_ids.get(slot.frame.as_str()).copied(),
                delay_ms: slot.delay_ms,
                owner: owner.clone(),
            });
        }
        if st.item.slots.is_empty() {
            lin_schedule_rows.push(LinScheduleRow {
                network: st.item.network.clone(),
                schedule_id: st.item.id.clone(),
                schedule_name: st.item.name.clone(),
                cycle_ms: 0.0,
                slot_index: 0,
                frame_id: String::new(),
                lin_id: None,
                delay_ms: 0.0,
                owner,
            });
        }
    }
    (lin_schedule_rows, frame_to_schedules)
}

fn derive_can_rows(ctx: &DerivationContext<'_>) -> Vec<CanMatrixRow> {
    let mut can_frames = Vec::new();
    for frame in &ctx.bundle.model.frames {
        if ctx.active_net.is_some_and(|n| frame.item.network != n) {
            continue;
        }
        if let FrameFields::Can { can_id, .. } = &frame.item.fields {
            can_frames.push((*can_id, frame));
        }
    }
    can_frames.sort_by(|(id_a, a), (id_b, b)| {
        (&a.item.network, id_a, &a.item.id).cmp(&(&b.item.network, id_b, &b.item.id))
    });

    let mut can_rows = Vec::new();
    for (_, frame) in can_frames {
        let FrameFields::Can {
            can_id,
            id_format,
            fd,
            brs,
            send_type,
            cycle_ms,
            transmitter,
        } = &frame.item.fields
        else {
            continue;
        };
        let pdu = ctx.pdus.get(frame.item.pdu.as_str()).copied();
        let pdu_protection = format_pdu_protection(pdu);
        let owner = frame.resolved_owner.clone().unwrap_or_default();
        let mappings: Vec<Option<&SignalMapping>> = match pdu {
            Some(p) if !p.mappings.is_empty() => p.mappings.iter().map(Some).collect(),
            _ => vec![None],
        };
        for mapping in mappings {
            let (elem, sig) = resolve_mapping_target(mapping, &ctx.elements, &ctx.interfaces);
            let bus_receivers = compute_bus_receivers(
                &frame.item.network,
                transmitter,
                sig,
                ctx.bundle,
                &ctx.links,
            );
            let signal = build_mapped_signal_fields(
                mapping,
                elem,
                sig,
                pdu,
                Some(frame.item.length_bytes),
            );
            can_rows.push(CanMatrixRow {
                network: frame.item.network.clone(),
                can_id: *can_id,
                can_id_hex: format!("0x{:X}", can_id),
                id_format: match id_format {
                    IdFormat::Standard => "standard",
                    IdFormat::Extended => "extended",
                }
                .to_string(),
                bus_type: if *fd { "CAN-FD" } else { "CAN" }.to_string(),
                brs: *brs,
                dlc: crate::model::Frame::can_dlc_code(frame.item.length_bytes),
                length_bytes: frame.item.length_bytes,
                send_type: match send_type {
                    SendType::Cyclic => "cyclic",
                    SendType::Event => "event",
                    SendType::Mixed => "mixed",
                }
                .to_string(),
                cycle_ms: *cycle_ms,
                frame_id: frame.item.id.clone(),
                frame_name: frame.item.name.clone(),
                transmitter: transmitter.clone(),
                bus_receivers,
                pdu_id: frame.item.pdu.clone(),
                pdu_name: pdu.map(|p| p.name.clone()).unwrap_or_default(),
                pdu_protection: pdu_protection.clone(),
                signal,
                consumers: format_signal_consumers(sig, &ctx.hosts),
                owner: owner.clone(),
            });
        }
    }
    can_rows
}

fn derive_lin_rows(
    ctx: &DerivationContext<'_>,
    frame_to_schedules: &BTreeMap<&str, Vec<String>>,
) -> Vec<LinMatrixRow> {
    let mut lin_frames = Vec::new();
    for frame in &ctx.bundle.model.frames {
        if ctx.active_net.is_some_and(|n| frame.item.network != n) {
            continue;
        }
        if let FrameFields::Lin { frame_id, .. } = &frame.item.fields {
            lin_frames.push((*frame_id, frame));
        }
    }
    lin_frames.sort_by(|(id_a, a), (id_b, b)| {
        (&a.item.network, id_a, &a.item.id).cmp(&(&b.item.network, id_b, &b.item.id))
    });

    let mut lin_rows = Vec::new();
    for (_, frame) in lin_frames {
        let FrameFields::Lin {
            frame_id: lin_id,
            publisher,
        } = &frame.item.fields
        else {
            continue;
        };
        let pdu = ctx.pdus.get(frame.item.pdu.as_str()).copied();
        let pdu_protection = format_pdu_protection(pdu);
        let owner = frame.resolved_owner.clone().unwrap_or_default();
        let schedule_tables = frame_to_schedules
            .get(frame.item.id.as_str())
            .cloned()
            .unwrap_or_default();
        let mappings: Vec<Option<&SignalMapping>> = match pdu {
            Some(p) if !p.mappings.is_empty() => p.mappings.iter().map(Some).collect(),
            _ => vec![None],
        };
        for mapping in mappings {
            let (elem, sig) = resolve_mapping_target(mapping, &ctx.elements, &ctx.interfaces);
            let bus_receivers = compute_bus_receivers(
                &frame.item.network,
                publisher,
                sig,
                ctx.bundle,
                &ctx.links,
            );
            let signal = build_mapped_signal_fields(
                mapping,
                elem,
                sig,
                pdu,
                Some(frame.item.length_bytes),
            );
            lin_rows.push(LinMatrixRow {
                speed_kbps: ctx.networks.get(frame.item.network.as_str())
                    .and_then(|n| n.max_bandwidth_mbps)
                    .map(|v| v * 1000.),
                network: frame.item.network.clone(),
                lin_id: *lin_id,
                length_bytes: frame.item.length_bytes,
                frame_id: frame.item.id.clone(),
                frame_name: frame.item.name.clone(),
                publisher: publisher.clone(),
                bus_receivers,
                pdu_id: frame.item.pdu.clone(),
                pdu_name: pdu.map(|p| p.name.clone()).unwrap_or_default(),
                pdu_protection: pdu_protection.clone(),
                signal,
                consumers: format_signal_consumers(sig, &ctx.hosts),
                schedule_tables: schedule_tables.clone(),
                owner: owner.clone(),
            });
        }
    }
    lin_rows
}

fn derive_socket_rows(ctx: &DerivationContext<'_>) -> Vec<SocketMatrixRow> {
    let mut sockets: Vec<_> = ctx
        .bundle
        .model
        .socket_connections
        .iter()
        .filter(|sc| {
            socket_matches_network(
                &sc.item,
                ctx.active_net,
                &ctx.networks,
                &ctx.pdus,
                &ctx.elements,
                ctx.bundle,
            )
        })
        .collect();
    sockets.sort_by(|a, b| {
        (
            a.item.network.as_deref().unwrap_or(""),
            a.item.protocol,
            a.item.id.as_str(),
        )
            .cmp(&(
                b.item.network.as_deref().unwrap_or(""),
                b.item.protocol,
                b.item.id.as_str(),
            ))
    });

    let mut socket_rows = Vec::new();
    for sc_ent in sockets {
        let sc = &sc_ent.item;
        let owner = sc_ent.resolved_owner.clone().unwrap_or_default();
        let network = sc.network.as_deref().or_else(|| {
            match ctx.bundle.socket_carrier_networks.get(&sc.id)?.as_slice() {
                [id] => Some(id.as_str()),
                _ => None,
            }
        });
        let provider = format_socket_endpoint(&sc.provider);
        let consumers: Vec<String> = sc.consumers.iter().map(format_socket_endpoint).collect();
        let tcp_role = sc
            .tcp
            .as_ref()
            .and_then(|t| t.role)
            .map(|r| match r {
                TcpRole::Server => "server",
                TcpRole::Client => "client",
            })
            .unwrap_or("")
            .to_string();
        let tcp_connection = sc
            .tcp
            .as_ref()
            .and_then(|t| t.connection)
            .map(|c| match c {
                TcpConnectionMode::Persistent => "persistent",
                TcpConnectionMode::PerRequest => "per_request",
            })
            .unwrap_or("")
            .to_string();
        let protocol = match sc.protocol {
            SocketProtocol::Udp => "UDP",
            SocketProtocol::Tcp => "TCP",
        }
        .to_string();

        let pdu_ids: Vec<Option<&str>> = if sc.pdus.is_empty() {
            vec![None]
        } else {
            sc.pdus.iter().map(|id| Some(id.as_str())).collect()
        };
        for pdu_id_opt in pdu_ids {
            let pdu = pdu_id_opt.and_then(|id| ctx.pdus.get(id).copied());
            let pdu_length = pdu.map(format_pdu_length).unwrap_or_default();
            let pdu_protection = format_pdu_protection(pdu);
            let mappings: Vec<Option<&SignalMapping>> = match pdu {
                Some(p) if !p.mappings.is_empty() => p.mappings.iter().map(Some).collect(),
                _ => vec![None],
            };
            for mapping in mappings {
                let (elem, sig) = resolve_mapping_target(mapping, &ctx.elements, &ctx.interfaces);
                let signal = build_mapped_signal_fields(
                    mapping,
                    elem,
                    sig,
                    pdu,
                    pdu.and_then(|p| p.length_bytes),
                );
                let bandwidth_mbps = sig
                    .map(|s| format_bandwidth_pair(s.avg_mbps, s.peak_mbps))
                    .unwrap_or_default();
                socket_rows.push(SocketMatrixRow {
                    socket_id: sc.id.clone(),
                    socket_name: sc.name.clone(),
                    protocol: protocol.clone(),
                    network: sc.network.clone().unwrap_or_default(),
                    vlan: ctx.carrier_vlan(network, sc.vlan_id, sig.map(|s| s.id.as_str())),
                    priority: sc.priority,
                    provider: provider.clone(),
                    consumers: consumers.clone(),
                    tcp_role: tcp_role.clone(),
                    tcp_connection: tcp_connection.clone(),
                    pdu_id: pdu_id_opt.unwrap_or("").to_string(),
                    pdu_name: pdu.map(|p| p.name.clone()).unwrap_or_default(),
                    pdu_length: pdu_length.clone(),
                    pdu_protection: pdu_protection.clone(),
                    signal,
                    bandwidth_mbps,
                    end_to_end_consumers: format_signal_consumers(sig, &ctx.hosts),
                    owner: owner.clone(),
                });
            }
        }
    }
    socket_rows
}

fn derive_someip_rows(ctx: &DerivationContext<'_>) -> Vec<SomeIpMatrixRow> {
    let mut someip_bindings: Vec<_> = ctx
        .bundle
        .model
        .service_bindings
        .iter()
        .filter(|sb| {
            sb.item.protocol == ServiceProtocol::Someip
                && service_matches_network(&sb.item, ctx.active_net, ctx.bundle)
        })
        .collect();
    someip_bindings.sort_by(|a, b| {
        let ka = a
            .item
            .someip
            .as_ref()
            .map(|s| (s.service_id, s.instance_id))
            .unwrap_or((0, 0));
        let kb = b
            .item
            .someip
            .as_ref()
            .map(|s| (s.service_id, s.instance_id))
            .unwrap_or((0, 0));
        (ka, a.item.id.as_str()).cmp(&(kb, b.item.id.as_str()))
    });

    let mut someip_rows = Vec::new();
    for sb_ent in someip_bindings {
        let sb = &sb_ent.item;
        let owner = sb_ent.resolved_owner.clone().unwrap_or_default();
        let vlan = ctx.carrier_vlan(sb.network.as_deref(), sb.vlan_id, Some(&sb.interface));
        let provider = format_service_endpoint(&sb.provider);
        let consumers: Vec<String> = sb.consumers.iter().map(format_service_endpoint).collect();
        let Some(cfg) = sb.someip.as_ref() else {
            continue;
        };
        let transport = match cfg.transport {
            SomeIpTransport::Udp => "UDP",
            SomeIpTransport::Tcp => "TCP",
            SomeIpTransport::Both => "BOTH",
        }
        .to_string();
        let sd_summary = cfg
            .sd
            .as_ref()
            .map(|sd| {
                let mut parts = Vec::new();
                if let Some(ip) = sd.multicast_ip.as_deref() {
                    if let Some(port) = sd.port {
                        parts.push(format!("{ip}:{port}"));
                    } else {
                        parts.push(ip.to_string());
                    }
                } else if let Some(port) = sd.port {
                    parts.push(format!("port {port}"));
                }
                if let Some(ttl) = sd.ttl_s {
                    parts.push(format!("TTL {ttl}s"));
                }
                if let Some(init) = sd.initial_delay_ms {
                    parts.push(format!("init {}ms", fmt_num(init)));
                }
                if let Some(cyc) = sd.cyclic_offer_ms {
                    parts.push(format!("offer {}ms", fmt_num(cyc)));
                }
                parts.join(", ")
            })
            .unwrap_or_default();

        struct MemberRowSpec {
            kind: &'static str,
            id: String,
            name: String,
            detail: String,
            bandwidth: String,
            event_ids: Vec<u16>,
        }
        let mut members = Vec::new();
        for m in &cfg.methods {
            members.push(MemberRowSpec {
                kind: "method",
                id: format!("0x{:04X}", m.id),
                name: m.name.clone(),
                detail: match m.kind.unwrap_or(SomeIpMethodKind::RequestResponse) {
                    SomeIpMethodKind::RequestResponse => "request_response",
                    SomeIpMethodKind::FireAndForget => "fire_and_forget",
                }
                .to_string(),
                bandwidth: format_bandwidth_pair(m.avg_mbps, m.peak_mbps),
                event_ids: Vec::new(),
            });
        }
        for ev in &cfg.events {
            members.push(MemberRowSpec {
                kind: "event",
                id: format!("0x{:04X}", ev.id),
                name: ev.name.clone(),
                detail: "event".to_string(),
                bandwidth: format_bandwidth_pair(ev.avg_mbps, ev.peak_mbps),
                event_ids: vec![ev.id],
            });
        }
        for f in &cfg.fields {
            let mut id_parts = Vec::new();
            let mut ev_ids = Vec::new();
            if let Some(g) = f.getter_id {
                id_parts.push(format!("get 0x{g:04X}"));
            }
            if let Some(s) = f.setter_id {
                id_parts.push(format!("set 0x{s:04X}"));
            }
            if let Some(n) = f.notifier_id {
                id_parts.push(format!("notify 0x{n:04X}"));
                ev_ids.push(n);
            }
            members.push(MemberRowSpec {
                kind: "field",
                id: id_parts.join(" / "),
                name: f.name.clone(),
                detail: "field".to_string(),
                bandwidth: format_bandwidth_pair(f.avg_mbps, f.peak_mbps),
                event_ids: ev_ids,
            });
        }
        let has_members = !members.is_empty();
        if !has_members {
            members.push(MemberRowSpec {
                kind: "",
                id: String::new(),
                name: String::new(),
                detail: String::new(),
                bandwidth: ctx
                    .interfaces
                    .get(sb.interface.as_str())
                    .map(|i| format_bandwidth_pair(i.avg_mbps, i.peak_mbps))
                    .unwrap_or_default(),
                event_ids: Vec::new(),
            });
        }

        for member in members {
            let eventgroups: Vec<String> = cfg
                .eventgroups
                .iter()
                .filter(|eg| !has_members || member.event_ids.iter().any(|id| eg.events.contains(id)))
                .map(|eg| {
                    let mut label = format!("0x{:04X} {}", eg.id, eg.name);
                    if let Some(mip) = eg.multicast_ip.as_deref() {
                        if let Some(mp) = eg.multicast_port {
                            label.push_str(&format!(" ({mip}:{mp})"));
                        } else {
                            label.push_str(&format!(" ({mip})"));
                        }
                    }
                    label
                })
                .collect();

            someip_rows.push(SomeIpMatrixRow {
                binding_id: sb.id.clone(),
                service_name: sb.name.clone(),
                interface_id: sb.interface.clone(),
                service_id: cfg.service_id,
                service_id_hex: format!("0x{:04X}", cfg.service_id),
                instance_id: cfg.instance_id,
                instance_id_hex: format!("0x{:04X}", cfg.instance_id),
                version: format!("v{}.{}", cfg.major_version, cfg.minor_version),
                transport: transport.clone(),
                network: sb.network.clone().unwrap_or_default(),
                vlan: vlan.clone(),
                priority: sb.priority,
                provider: provider.clone(),
                consumers: consumers.clone(),
                sd_summary: sd_summary.clone(),
                member_kind: member.kind.to_string(),
                member_id: member.id,
                member_name: member.name,
                member_detail: member.detail,
                member_bandwidth: member.bandwidth,
                eventgroups,
                owner: owner.clone(),
            });
        }
    }
    someip_rows
}

fn derive_dds_rows(ctx: &DerivationContext<'_>) -> Vec<DdsMatrixRow> {
    let mut dds_bindings: Vec<_> = ctx
        .bundle
        .model
        .service_bindings
        .iter()
        .filter(|sb| {
            sb.item.protocol == ServiceProtocol::Dds
                && service_matches_network(&sb.item, ctx.active_net, ctx.bundle)
        })
        .collect();
    dds_bindings.sort_by(|a, b| {
        let da = a.item.dds.as_ref().map(|d| d.domain_id).unwrap_or(0);
        let db = b.item.dds.as_ref().map(|d| d.domain_id).unwrap_or(0);
        (da, a.item.id.as_str()).cmp(&(db, b.item.id.as_str()))
    });

    let mut dds_rows = Vec::new();
    for sb_ent in dds_bindings {
        let sb = &sb_ent.item;
        let owner = sb_ent.resolved_owner.clone().unwrap_or_default();
        let vlan = ctx.carrier_vlan(sb.network.as_deref(), sb.vlan_id, Some(&sb.interface));
        let provider = format_service_endpoint(&sb.provider);
        let consumers: Vec<String> = sb.consumers.iter().map(format_service_endpoint).collect();
        let Some(cfg) = sb.dds.as_ref() else {
            continue;
        };
        if cfg.topics.is_empty() {
            dds_rows.push(DdsMatrixRow {
                binding_id: sb.id.clone(),
                service_name: sb.name.clone(),
                interface_id: sb.interface.clone(),
                domain_id: cfg.domain_id,
                topic_name: String::new(),
                type_name: String::new(),
                network: sb.network.clone().unwrap_or_default(),
                vlan,
                priority: sb.priority,
                provider,
                consumers,
                writer_qos: String::new(),
                reader_qos: Vec::new(),
                topic_bandwidth: ctx
                    .interfaces
                    .get(sb.interface.as_str())
                    .map(|i| format_bandwidth_pair(i.avg_mbps, i.peak_mbps))
                    .unwrap_or_default(),
                owner,
            });
        } else {
            let mut topics: Vec<_> = cfg.topics.iter().collect();
            topics.sort_by(|a, b| a.name.cmp(&b.name));
            for topic in topics {
                let reader_qos: Vec<String> = topic
                    .readers
                    .iter()
                    .map(|r| format!("{}: {}", r.node, format_dds_qos(&r.qos)))
                    .collect();
                dds_rows.push(DdsMatrixRow {
                    binding_id: sb.id.clone(),
                    service_name: sb.name.clone(),
                    interface_id: sb.interface.clone(),
                    domain_id: cfg.domain_id,
                    topic_name: topic.name.clone(),
                    type_name: topic.type_name.clone(),
                    network: sb.network.clone().unwrap_or_default(),
                    vlan: vlan.clone(),
                    priority: sb.priority,
                    provider: provider.clone(),
                    consumers: consumers.clone(),
                    writer_qos: format_dds_qos(&topic.qos),
                    reader_qos,
                    topic_bandwidth: format_bandwidth_pair(topic.avg_mbps, topic.peak_mbps),
                    owner: owner.clone(),
                });
            }
        }
    }
    dds_rows
}

fn derive_diagnostic_node_rows(ctx: &DerivationContext<'_>) -> Vec<DiagnosticNodeRow> {
    let mut diagnostic_node_rows = Vec::new();
    let mut diag_nodes: Vec<_> = ctx
        .bundle
        .model
        .nodes
        .iter()
        .filter(|n| {
            n.item.diagnostics.is_some()
                && diag_node_matches_network(
                    &n.item.id,
                    ctx.active_net,
                    &ctx.bundle.resolved_diagnostic_routes,
                    &ctx.bundle.derived_diagnostic_can_rows,
                )
        })
        .collect();
    diag_nodes.sort_by(|a, b| a.item.id.cmp(&b.item.id));

    for node_ent in diag_nodes {
        let node = &node_ent.item;
        let Some(diag) = node.diagnostics.as_ref() else {
            continue;
        };
        let role = match diag.role {
            DiagnosticRole::Tester => "tester",
            DiagnosticRole::Gateway => "gateway",
            DiagnosticRole::Edge => "edge",
            DiagnosticRole::Node => "node",
        }
        .to_string();
        let doip_logical_address = diag
            .doip
            .as_ref()
            .map(|d| format!("0x{:04X}", d.logical_address))
            .unwrap_or_default();
        let doip_routing_activation = diag
            .doip
            .as_ref()
            .map(|d| d.routing_activation.clone())
            .unwrap_or_default();
        let cantp_physical_request = diag
            .cantp
            .as_ref()
            .and_then(|c| c.physical_request_id)
            .map(|id| format!("0x{id:X}"))
            .unwrap_or_default();
        let cantp_functional_request = diag
            .cantp
            .as_ref()
            .and_then(|c| c.functional_request_id)
            .map(|id| format!("0x{id:X}"))
            .unwrap_or_default();
        let cantp_response = diag
            .cantp
            .as_ref()
            .and_then(|c| c.response_id)
            .map(|id| format!("0x{id:X}"))
            .unwrap_or_default();
        let uds_services = diag
            .uds
            .as_ref()
            .map(|u| u.services.clone())
            .unwrap_or_default();
        let uds_sessions = diag
            .uds
            .as_ref()
            .map(|u| u.sessions.clone())
            .unwrap_or_default();
        let uds_security_levels = diag
            .uds
            .as_ref()
            .map(|u| u.security_levels.clone())
            .unwrap_or_default();

        let mut resolved_paths = Vec::new();
        let mut translation_set = BTreeSet::new();
        if diag.role == DiagnosticRole::Tester {
            let target_count = ctx
                .bundle
                .resolved_diagnostic_routes
                .iter()
                .filter(|r| {
                    r.tester == node.id
                        && ctx
                            .active_net
                            .is_none_or(|net| r.traversed_networks.iter().any(|n| n == net))
                })
                .count();
            resolved_paths.push(format!("Initiator ({target_count} targets)"));
        } else {
            for r in ctx.bundle.resolved_diagnostic_routes.iter().filter(|r| {
                r.target == node.id
                    && ctx
                        .active_net
                        .is_none_or(|net| r.traversed_networks.iter().any(|n| n == net))
            }) {
                let hops = if r.traversed_nodes.is_empty() {
                    format!("{} -> {}", r.tester, r.target)
                } else {
                    r.traversed_nodes.join(" -> ")
                };
                let kind_str = match r.kind {
                    DiagnosticRouteKind::Inferred => "inferred",
                    DiagnosticRouteKind::Explicit => "explicit",
                    DiagnosticRouteKind::Unrouted => "unrouted",
                };
                let label = match r.route_id.as_deref() {
                    Some(rid) => format!("{hops} [{kind_str}: {rid}]"),
                    None => format!("{hops} [{kind_str}]"),
                };
                resolved_paths.push(label);
                for tn in &r.translation_nodes {
                    translation_set.insert(tn.clone());
                }
            }
        }

        diagnostic_node_rows.push(DiagnosticNodeRow {
            node_id: node.id.clone(),
            node_name: node.name.clone(),
            role,
            doip_logical_address,
            doip_routing_activation,
            cantp_physical_request,
            cantp_functional_request,
            cantp_response,
            uds_services,
            uds_sessions,
            uds_security_levels,
            resolved_paths,
            translation_nodes: translation_set.into_iter().collect(),
            owner: node_ent.resolved_owner.clone().unwrap_or_default(),
        });
    }
    diagnostic_node_rows
}

fn derive_diagnostic_can_rows(ctx: &DerivationContext<'_>) -> Vec<DiagnosticCanMatrixRow> {
    let mut diagnostic_can_rows: Vec<DiagnosticCanMatrixRow> = ctx
        .bundle
        .derived_diagnostic_can_rows
        .iter()
        .filter(|r| ctx.active_net.is_none_or(|n| r.network_id == n))
        .map(|r| DiagnosticCanMatrixRow {
            network_id: r.network_id.clone(),
            can_id: r.can_id,
            can_id_hex: format!("0x{:X}", r.can_id),
            kind: match r.kind {
                DiagnosticCanIdKind::PhysicalRequest => "Physical Request",
                DiagnosticCanIdKind::FunctionalRequest => "Functional Request",
                DiagnosticCanIdKind::Response => "Response",
            }
            .to_string(),
            target_node_id: r.node_id.clone(),
            target_node_name: ctx
                .nodes
                .get(r.node_id.as_str())
                .map(|n| n.name.clone())
                .unwrap_or_else(|| r.node_id.clone()),
        })
        .collect();
    diagnostic_can_rows.sort_by(|a, b| {
        (
            a.network_id.as_str(),
            a.can_id,
            a.target_node_id.as_str(),
            a.kind.as_str(),
        )
            .cmp(&(
                b.network_id.as_str(),
                b.can_id,
                b.target_node_id.as_str(),
                b.kind.as_str(),
            ))
    });
    diagnostic_can_rows
}

fn derive_reprogramming_rows(ctx: &DerivationContext<'_>) -> Vec<ReprogrammingBudgetRow> {
    let reprog = &ctx.bundle.budgets.reprogramming;
    let mut reprogramming_rows = Vec::new();
    for entry in reprog.nodes.values() {
        if !reprogramming_entry_matches_network(
            entry,
            ctx.active_net,
            &ctx.bundle.resolved_diagnostic_routes,
            &ctx.bundle.derived_diagnostic_can_rows,
        ) {
            continue;
        }
        let bottleneck = match (entry.bottleneck_kind, entry.bottleneck_id.as_deref()) {
            (Some(kind), Some(id)) => format!("{} {}", kind.display_name(), id),
            _ => String::new(),
        };
        reprogramming_rows.push(ReprogrammingBudgetRow {
            node_id: entry.node_id.clone(),
            node_name: ctx
                .nodes
                .get(entry.node_id.as_str())
                .map(|n| n.name.clone())
                .unwrap_or_else(|| entry.node_id.clone()),
            tester_id: entry.tester_id.clone().unwrap_or_default(),
            route_id: entry.route_id.clone().unwrap_or_default(),
            image_mb: entry.image_mb,
            max_time_min: entry.max_time_min,
            efficiency: entry.efficiency,
            bottleneck,
            bottleneck_mbps: entry.bottleneck_mbps,
            estimated_time_min: entry.estimated_time_min,
            margin_min: entry.margin_min,
            utilization_pct: entry.utilization_pct,
            status: entry.status,
        });
    }
    reprogramming_rows
}

pub(crate) fn format_id_name(id: &str, name: &str) -> String {
    match (id.is_empty(), name.is_empty()) {
        (true, true) => String::new(),
        (false, true) => id.to_string(),
        (true, false) => name.to_string(),
        (false, false) if id == name => id.to_string(),
        (false, false) => format!("{id} ({name})"),
    }
}

fn byte_order_str(order: ByteOrder) -> &'static str {
    match order {
        ByteOrder::LittleEndian => "little_endian",
        ByteOrder::BigEndian => "big_endian",
    }
}

fn build_mapped_signal_fields(
    mapping: Option<&SignalMapping>,
    elem: Option<&DataElement>,
    sig: Option<&Interface>,
    pdu: Option<&Pdu>,
    fallback_len_bytes: Option<u64>,
) -> MappedSignalFields {
    let length_bits = mapping.and_then(|_| {
        pdu.and_then(|p| p.effective_mapping_bits(elem, sig))
            .or_else(|| elem.map(|e| e.length_bits))
            .or_else(|| sig.and_then(|s| s.payload_bytes).map(|b| b * 8))
            .or_else(|| fallback_len_bytes.map(|b| b * 8))
    });
    MappedSignalFields {
        signal_name: elem
            .map(|e| e.name.clone())
            .or_else(|| sig.map(|s| s.name.clone()))
            .unwrap_or_default(),
        element_or_interface_id: elem
            .map(|e| e.id.clone())
            .or_else(|| sig.map(|s| s.id.clone()))
            .or_else(|| mapping.and_then(|m| m.element.clone().or_else(|| m.interface.clone())))
            .unwrap_or_default(),
        data_type: elem
            .map(|e| e.data_type.clone())
            .or_else(|| sig.map(|_| "opaque".to_string()))
            .unwrap_or_default(),
        start_bit: mapping.map(|m| m.start_bit),
        length_bits,
        byte_order: mapping
            .map(|m| byte_order_str(m.byte_order).to_string())
            .unwrap_or_default(),
        factor: elem.and_then(|e| e.factor),
        offset: elem.and_then(|e| e.offset),
        min: elem.and_then(|e| e.min),
        max: elem.and_then(|e| e.max),
        unit: elem.and_then(|e| e.unit.clone()).unwrap_or_default(),
        values: elem.and_then(|e| e.values.clone()).unwrap_or_default(),
        enum_values: format_enum_values(elem.and_then(|e| e.values.as_ref())),
    }
}

fn format_enum_values(values: Option<&BTreeMap<String, String>>) -> String {
    let Some(map) = values else {
        return String::new();
    };
    if map.is_empty() {
        return String::new();
    }
    let mut entries: Vec<(&String, &String)> = map.iter().collect();
    entries.sort_by(|(ka, _), (kb, _)| match (ka.parse::<i128>(), kb.parse::<i128>()) {
        (Ok(na), Ok(nb)) => na.cmp(&nb).then_with(|| ka.cmp(kb)),
        (Ok(_), Err(_)) => std::cmp::Ordering::Less,
        (Err(_), Ok(_)) => std::cmp::Ordering::Greater,
        (Err(_), Err(_)) => ka.cmp(kb),
    });
    entries
        .into_iter()
        .map(|(k, v)| format!("{k}={v}"))
        .collect::<Vec<_>>()
        .join("; ")
}

fn format_pdu_protection(pdu: Option<&Pdu>) -> String {
    let Some(pdu) = pdu else {
        return String::new();
    };
    let mut parts = Vec::new();
    if let Some(e2e) = &pdu.e2e {
        parts.push(format!("E2E ({}b)", e2e.reserved_bits));
    }
    if let Some(secoc) = &pdu.secoc {
        parts.push(format!("SecOC ({}b)", secoc.reserved_bits));
    }
    parts.join(", ")
}

fn resolve_mapping_target<'a>(
    mapping: Option<&SignalMapping>,
    elements: &BTreeMap<&'a str, (&'a Interface, &'a DataElement)>,
    interfaces: &BTreeMap<&'a str, &'a Interface>,
) -> (Option<&'a DataElement>, Option<&'a Interface>) {
    let Some(m) = mapping else {
        return (None, None);
    };
    if let Some(elem_id) = m.element.as_deref() {
        if let Some((sig, elem)) = elements.get(elem_id) {
            return (Some(*elem), Some(*sig));
        }
    }
    if let Some(iface_id) = m.interface.as_deref() {
        if let Some(sig) = interfaces.get(iface_id) {
            return (None, Some(*sig));
        }
    }
    (None, None)
}

fn compute_bus_receivers(
    network_id: &str,
    sender: &str,
    sig: Option<&Interface>,
    bundle: &PagesModelBundle,
    links: &BTreeMap<&str, &Link>,
) -> Vec<String> {
    let mut receivers = BTreeSet::new();
    if let Some(signal) = sig {
        if let Some(route) = bundle.budgets.network.routes.get(&signal.id) {
            for link_id in &route.traversed_links {
                let Some(link) = links.get(link_id.as_str()) else {
                    continue;
                };
                if link.network.as_deref() != Some(network_id) {
                    continue;
                }
                if link.from_node != sender {
                    receivers.insert(link.from_node.clone());
                }
                if let Some(to) = link.to_node.as_deref() {
                    if to != sender {
                        receivers.insert(to.to_string());
                    }
                }
            }
        }
    }
    receivers.into_iter().collect()
}

fn format_signal_consumers(sig: Option<&Interface>, hosts: &BTreeMap<&str, &str>) -> Vec<String> {
    let Some(signal) = sig else {
        return Vec::new();
    };
    signal
        .consumers
        .iter()
        .map(|fn_id| match hosts.get(fn_id.as_str()) {
            Some(node) => format!("{fn_id} ({node})"),
            None => fn_id.clone(),
        })
        .collect()
}

fn socket_matches_network(
    sc: &SocketConnection,
    active_net: Option<&str>,
    networks: &BTreeMap<&str, &Network>,
    pdus: &BTreeMap<&str, &Pdu>,
    elements: &BTreeMap<&str, (&Interface, &DataElement)>,
    bundle: &PagesModelBundle,
) -> bool {
    let Some(net_id) = active_net else {
        return true;
    };
    if let Some(declared) = sc.network.as_deref() {
        return declared == net_id;
    }
    if let Some(carriers) = bundle.socket_carrier_networks.get(&sc.id) {
        return carriers.iter().any(|n| n == net_id);
    }
    if !networks.get(net_id).is_some_and(|n| n.is_ethernet()) {
        return false;
    }
    for pdu_id in &sc.pdus {
        if let Some(pdu) = pdus.get(pdu_id.as_str()) {
            for m in &pdu.mappings {
                let sig_id = m
                    .element
                    .as_deref()
                    .and_then(|e| elements.get(e).map(|(s, _)| s.id.as_str()))
                    .or(m.interface.as_deref());
                if let Some(id) = sig_id {
                    if bundle
                        .budgets
                        .network
                        .routes
                        .get(id)
                        .is_some_and(|r| r.traversed_networks.iter().any(|n| n == net_id))
                    {
                        return true;
                    }
                }
            }
        }
    }
    false
}

fn service_matches_network(
    sb: &ServiceBinding,
    active_net: Option<&str>,
    bundle: &PagesModelBundle,
) -> bool {
    let Some(net_id) = active_net else {
        return true;
    };
    if let Some(declared) = sb.network.as_deref() {
        return declared == net_id;
    }
    bundle
        .budgets
        .network
        .routes
        .get(&sb.interface)
        .is_some_and(|r| r.traversed_networks.iter().any(|n| n == net_id))
}

fn diag_node_matches_network(
    node_id: &str,
    active_net: Option<&str>,
    routes: &[ResolvedDiagnosticRoute],
    can_rows: &[crate::diagnostics::DerivedDiagnosticCanRow],
) -> bool {
    let Some(net_id) = active_net else {
        return true;
    };
    if can_rows
        .iter()
        .any(|r| r.node_id == node_id && r.network_id == net_id)
    {
        return true;
    }
    routes.iter().any(|r| {
        (r.target == node_id || r.tester == node_id)
            && r.traversed_networks.iter().any(|n| n == net_id)
    })
}

fn reprogramming_entry_matches_network(
    entry: &crate::problems::ReprogrammingNodeBudget,
    active_net: Option<&str>,
    routes: &[ResolvedDiagnosticRoute],
    can_rows: &[crate::diagnostics::DerivedDiagnosticCanRow],
) -> bool {
    let Some(net_id) = active_net else {
        return true;
    };
    if can_rows
        .iter()
        .any(|r| r.node_id == entry.node_id && r.network_id == net_id)
    {
        return true;
    }
    routes.iter().any(|r| {
        r.target == entry.node_id
            && entry
                .route_id
                .as_deref()
                .is_none_or(|rid| r.route_id.as_deref() == Some(rid))
            && entry
                .tester_id
                .as_deref()
                .is_none_or(|tid| r.tester == tid)
            && r.traversed_networks.iter().any(|n| n == net_id)
    })
}

fn format_vlan(
    net_id: Option<&str>,
    vlan_id: Option<u16>,
    networks: &BTreeMap<&str, &Network>,
) -> String {
    let Some(vid) = vlan_id else {
        return String::new();
    };
    let vlan_meta = net_id
        .and_then(|id| networks.get(id))
        .and_then(|net| net.ethernet.as_ref())
        .and_then(|eth| eth.vlans.iter().find(|v| v.id == vid));
    match vlan_meta {
        Some(v) => {
            let mut out = format!("VLAN {vid}");
            if let Some(name) = v.name.as_deref() {
                out.push_str(&format!(" ({name})"));
            }
            if let Some(subnet) = v.subnet.as_deref() {
                out.push_str(&format!(" [{subnet}]"));
            }
            out
        }
        None => format!("VLAN {vid}"),
    }
}

fn format_port(port: L4Port) -> String {
    match port {
        L4Port::Fixed(p) => p.to_string(),
        L4Port::Dynamic => "dynamic".to_string(),
    }
}

fn is_multicast(ip: &str) -> bool {
    ip.parse::<Ipv4Addr>().is_ok_and(|addr| addr.is_multicast())
}

fn format_socket_endpoint(ep: &SocketEndpoint) -> String {
    let mcast = if is_multicast(&ep.ip) {
        " [multicast]"
    } else {
        ""
    };
    format!("{} ({}:{}{})", ep.node, ep.ip, format_port(ep.l4_port), mcast)
}

fn format_service_endpoint(ep: &ServiceEndpoint) -> String {
    let proto = match ep.l4_protocol {
        SocketProtocol::Udp => "UDP",
        SocketProtocol::Tcp => "TCP",
    };
    let ver = ep
        .major_version
        .map(|v| format!(", v{v}"))
        .unwrap_or_default();
    let mcast = if is_multicast(&ep.ip) {
        " [multicast]"
    } else {
        ""
    };
    format!(
        "{} ({}:{} {proto}{ver}{mcast})",
        ep.node,
        ep.ip,
        format_port(ep.l4_port)
    )
}

fn format_pdu_length(pdu: &Pdu) -> String {
    match pdu.length_kind {
        LengthKind::Fixed => match pdu.length_bytes {
            Some(b) => format!("fixed: {b} B"),
            None => "fixed".to_string(),
        },
        LengthKind::Variable => match pdu.max_length_bytes {
            Some(b) => format!("variable (max {b} B)"),
            None => "variable".to_string(),
        },
    }
}

fn format_bandwidth_pair(avg: Option<f64>, peak: Option<f64>) -> String {
    match (avg, peak) {
        (Some(a), Some(p)) => format!("{} / {} Mbps", fmt_num(a), fmt_num(p)),
        (Some(a), None) => format!("{} Mbps avg", fmt_num(a)),
        (None, Some(p)) => format!("{} Mbps peak", fmt_num(p)),
        (None, None) => String::new(),
    }
}

fn format_dds_qos(qos: &DdsQos) -> String {
    let rel = match qos.reliability {
        DdsReliability::BestEffort => "best_effort",
        DdsReliability::Reliable => "reliable",
    };
    let dur = match qos.durability {
        DdsDurability::Volatile => "volatile",
        DdsDurability::TransientLocal => "transient_local",
        DdsDurability::Transient => "transient",
        DdsDurability::Persistent => "persistent",
    };
    let mut parts = vec![rel.to_string(), dur.to_string()];
    if let Some(hist) = qos.history {
        let h = match hist {
            DdsHistory::KeepLast => match qos.depth {
                Some(d) => format!("keep_last({d})"),
                None => "keep_last".to_string(),
            },
            DdsHistory::KeepAll => "keep_all".to_string(),
        };
        parts.push(h);
    }
    if let Some(dl) = qos.deadline_ms {
        parts.push(format!("deadline {}ms", fmt_num(dl)));
    }
    if let Some(lb) = qos.latency_budget_ms {
        parts.push(format!("latency {}ms", fmt_num(lb)));
    }
    parts.join(" / ")
}

pub(crate) fn fmt_num(value: f64) -> String {
    if !value.is_finite() {
        return String::new();
    }
    let normalized = if value == 0.0 { 0.0 } else { value };
    if normalized.fract() == 0.0 && normalized.abs() <= ((1i64 << 53) as f64) {
        format!("{}", normalized as i64)
    } else {
        format!("{normalized}")
    }
}

pub(crate) fn fmt_opt_num(value: Option<f64>) -> String {
    value.map(fmt_num).unwrap_or_default()
}

pub(crate) fn fmt_opt_fixed2(value: Option<f64>) -> String {
    value
        .filter(|v| v.is_finite())
        .map(|v| format!("{v:.2}"))
        .unwrap_or_default()
}

pub(crate) fn fmt_opt_fixed1(value: Option<f64>) -> String {
    value
        .filter(|v| v.is_finite())
        .map(|v| format!("{v:.1}"))
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fmt_num_preserves_precision_normalizes_negative_zero_and_avoids_i64_saturation() {
        assert_eq!(fmt_num(0.0), "0");
        assert_eq!(fmt_num(-0.0), "0");
        assert_eq!(fmt_num(42.0), "42");
        assert_eq!(fmt_num(-42.0), "-42");
        assert_eq!(fmt_num(0.1), "0.1");
        assert_eq!(fmt_num(1e-7), "0.0000001");
        assert_eq!(fmt_num(-1e-7), "-0.0000001");
        assert_eq!(fmt_num(1.0 / 65536.0), "0.0000152587890625");
        assert_eq!(fmt_num(1e20).parse::<f64>().unwrap(), 1e20);
        assert_eq!(fmt_num(-1e20).parse::<f64>().unwrap(), -1e20);
        assert_ne!(fmt_num(1e20), i64::MAX.to_string());
        assert_eq!(fmt_num(f64::NAN), "");
        assert_eq!(fmt_num(f64::INFINITY), "");
        assert_eq!(fmt_num(f64::NEG_INFINITY), "");
    }
}
