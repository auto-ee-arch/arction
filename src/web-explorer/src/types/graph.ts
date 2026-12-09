export type AsilLevel = 'QM' | 'ASIL_A' | 'ASIL_B' | 'ASIL_C' | 'ASIL_D';

export type ViewpointId = 'functional' | 'network' | 'physical' | 'power';

export type SearchViewpoint = ViewpointId | 'requirements';

export type DiffStatus = 'added' | 'removed' | 'modified' | 'unchanged';

export interface SnapshotCounts {
  requirements: number;
  components: number;
  chains: number;
  signals: number;
  frames: number;
  services: number;
  ecus: number;
  buses: number;
  power_domains: number;
  fuse_channels: number;
  allocations: number;
  comm_bindings: number;
  routings: number;
  pinouts: number;
}

export interface DatasetMeta {
  id: string;
  label: string;
  description: string;
  releases: string[];
  variants: string[];
}

export interface SnapshotMeta {
  id: string;
  dataset: string;
  dataset_label: string;
  release: string;
  variant: string;
  path: string;
  counts: SnapshotCounts;
  is_default: boolean;
}

export interface PortalManifest {
  schema_version: string;
  generated_from: {
    project_name: string;
    source_dir: string;
  };
  default_snapshot_id: string | null;
  datasets: DatasetMeta[];
  snapshots: SnapshotMeta[];
}

export interface GraphMeta {
  schema_version: string;
  project_name: string;
  description: string;
  dataset: string;
  release: string;
  variant: string | null;
  counts: SnapshotCounts;
}

export interface FunctionalAllocation {
  id: string;
  ecu_ref: string;
  partition: string | null;
  partition_asil: AsilLevel | null;
  core: string | null;
}

export interface FunctionalPort {
  name: string;
  interface_ref: string;
  description: string;
}

export interface FunctionalNode {
  id: string;
  name: string;
  description: string;
  asil: AsilLevel;
  period_ms: number | null;
  allocated_ecu: string | null;
  partition: string | null;
  partition_asil: AsilLevel | null;
  allocations: FunctionalAllocation[];
  inputs: FunctionalPort[];
  outputs: FunctionalPort[];
  req_refs: string[];
  tags: string[];
}

export interface FunctionalEdge {
  id: string;
  chain_id: string;
  source: string;
  target: string;
  interface: string;
  from_port: string;
  to_port: string;
}

export interface LatencyBreakdownItem {
  entity_id: string;
  kind: 'component' | 'frame' | 'routing' | 'rpc';
  latency_ms: number;
  label: string;
}

export interface ChainStep {
  from_comp: string;
  to_comp: string;
  from_port: string;
  to_port: string;
  interface: string;
}

export interface FunctionalChain {
  id: string;
  name: string;
  description: string;
  asil: AsilLevel;
  e2e_latency_budget_ms: number;
  computed_latency_ms: number;
  latency_margin_ms: number;
  latency_status: 'ok' | 'error';
  breakdown: LatencyBreakdownItem[];
  active_in_standby: boolean;
  safety_goal_ref: string | null;
  req_refs: string[];
  steps: ChainStep[];
}

export interface FunctionalViewpoint {
  nodes: FunctionalNode[];
  edges: FunctionalEdge[];
  chains: FunctionalChain[];
}

export interface BusMetric {
  id: string;
  name: string;
  description: string;
  bus_type: string;
  bitrate_kbps: number;
  data_bitrate_kbps: number | null;
  vlan_id: number | null;
  wake_capable: boolean;
  load_percent: number;
  warn_threshold_pct: number;
  error_threshold_pct: number;
  status: 'ok' | 'warn' | 'error';
  frame_count: number;
  service_count: number;
  nodes: string[];
}

export interface ByteCell {
  byte: number;
  bit: number;
}

export interface BitSignalInfo {
  signal_ref: string;
  name: string;
  datatype: string;
  bit_length: number;
  start_bit: number;
  byte_order: 'intel' | 'motorola';
  occupied_bits: number[];
  byte_cells: ByteCell[];
  is_e2e_crc: boolean;
  is_e2e_counter: boolean;
  asil: AsilLevel;
  e2e_profile: string;
  scale: number;
  offset: number;
  min: number | null;
  max: number | null;
  unit: string;
  values: Record<string, string>;
}

export interface FrameBinding {
  id: string;
  bus_ref: string;
  tx_ecu_ref: string;
  rx_ecu_refs: string[];
}

export interface E2EProtectionInfo {
  profile: string;
  data_id: number;
  crc_signal_ref: string;
  counter_signal_ref: string;
}

export interface FrameBitLayout {
  dlc: number;
  total_bits: number;
  signals: BitSignalInfo[];
}

export interface FrameLayout {
  id: string;
  name: string;
  description: string;
  bus_type: string;
  can_id: number;
  can_id_hex: string;
  is_extended: boolean;
  is_fd: boolean;
  dlc: number;
  send_type: string;
  cycle_time_ms: number | null;
  min_debounce_ms: number | null;
  effective_period_ms: number;
  asil: AsilLevel;
  req_refs: string[];
  e2e_protection: E2EProtectionInfo | null;
  bindings: FrameBinding[];
  bit_layout: FrameBitLayout;
}

export interface ServiceFieldParam {
  name: string;
  type: string;
  description: string;
}

export interface ServiceDatatype {
  name: string;
  kind: 'struct' | 'array' | 'enum';
  fields: ServiceFieldParam[];
  element_type: string | null;
  values: Record<string, string>;
}

export interface ServiceMethod {
  name: string;
  method_id: number;
  fire_and_forget: boolean;
  inputs: ServiceFieldParam[];
  outputs: ServiceFieldParam[];
}

export interface ServiceEvent {
  name: string;
  event_id: number;
  eventgroup_id: number;
  payload: ServiceFieldParam[];
}

export interface ServiceField {
  name: string;
  type: string;
  has_getter: boolean;
  has_setter: boolean;
  has_notifier: boolean;
}

export interface ServiceBinding {
  id: string;
  bus_ref: string;
  provider_ecu_ref: string;
  consumer_ecu_refs: string[];
  vlan_id: number | null;
  protocol: string;
  port: number;
  multicast_ip: string | null;
  max_rpc_latency_ms: number;
}

export interface ServiceCatalogItem {
  id: string;
  name: string;
  description: string;
  service_id: number;
  service_id_hex: string;
  major_version: number;
  minor_version: number;
  asil: AsilLevel;
  req_refs: string[];
  datatypes: ServiceDatatype[];
  methods: ServiceMethod[];
  events: ServiceEvent[];
  fields: ServiceField[];
  bindings: ServiceBinding[];
}

export interface RoutingRule {
  id: string;
  name: string;
  gateway_ecu_ref: string;
  source_bus_ref: string;
  target_bus_ref: string;
  signal_ref: string | null;
  frame_ref: string | null;
  target_frame_ref: string | null;
  latency_ms: number;
  asil: AsilLevel;
}

export interface NetworkTopologyNode {
  id: string;
  kind: 'ecu' | 'bus';
  name: string;
  asil: AsilLevel;
  ecu_type?: string;
  ip_address?: string | null;
  bus_type?: string;
  vlan_id?: number | null;
  load_percent?: number;
  status?: 'ok' | 'warn' | 'error';
}

export interface NetworkTopologyEdge {
  id: string;
  kind: 'frame_tx' | 'frame_rx' | 'service_provide' | 'service_consume' | 'routing_in' | 'routing_out';
  source: string;
  target: string;
  label: string;
  binding_id?: string;
  frame_ref?: string | null;
  service_ref?: string | null;
  signal_ref?: string | null;
  routing_id?: string;
  protocol?: string;
  port?: number;
  latency_ms?: number;
}

export interface NetworkViewpoint {
  buses: BusMetric[];
  frames: FrameLayout[];
  services: ServiceCatalogItem[];
  routings: RoutingRule[];
  nodes: NetworkTopologyNode[];
  edges: NetworkTopologyEdge[];
}

export interface PinoutMappingInfo {
  id: string;
  logical_ref: string;
  expected_role: string | null;
  load_current_a: number | null;
}

export interface PinInfo {
  pin: string;
  role: string;
  max_current_a: number | null;
  description: string;
  load_current_a: number | null;
  utilization_pct: number | null;
  pinout_mapping: PinoutMappingInfo | null;
}

export interface PhysicalConnector {
  id: string;
  pins: PinInfo[];
}

export interface PowerInInfo {
  source_ref: string;
  nominal_voltage_v: number;
  max_current_a: number;
}

export interface PhysicalEcu {
  id: string;
  name: string;
  description: string;
  ecu_type: string;
  asil_capability: AsilLevel;
  os_platform: string;
  wake_capable: boolean;
  ip_address: string | null;
  power_in: PowerInInfo | null;
  req_refs: string[];
  allocated_components: string[];
  connectors: PhysicalConnector[];
}

export interface PhysicalBus {
  id: string;
  name: string;
  bus_type: string;
  bitrate_kbps: number;
  data_bitrate_kbps: number | null;
  vlan_id: number | null;
  wake_capable: boolean;
  nodes: string[];
}

export interface PhysicalTopologyNode {
  id: string;
  kind: 'ecu' | 'bus';
  name: string;
  asil: AsilLevel;
  ecu_type?: string;
  os_platform?: string;
  bus_type?: string;
  wake_capable: boolean;
}

export interface PhysicalTopologyEdge {
  id: string;
  kind: 'bus_connection' | 'pin_connection';
  source: string;
  target: string;
  label: string;
}

export interface PhysicalViewpoint {
  ecus: PhysicalEcu[];
  buses: PhysicalBus[];
  nodes: PhysicalTopologyNode[];
  edges: PhysicalTopologyEdge[];
}

export interface FuseConsumerInfo {
  ecu_id: string;
  ecu_name: string;
  max_current_a: number;
}

export interface FuseChannelInfo {
  id: string;
  name: string;
  rated_current_a: number;
  derating_factor: number;
  derated_limit_a: number;
  total_load_a: number;
  utilization_pct: number;
  status: 'ok' | 'warn' | 'error';
  wire_gauge_mm2: number | null;
  wake_capable: boolean;
  description: string;
  consumers: FuseConsumerInfo[];
}

export interface PowerDomainInfo {
  id: string;
  name: string;
  description: string;
  supply_voltage_v: number;
  host_ecu_ref: string | null;
  asil: AsilLevel;
  channels: FuseChannelInfo[];
}

export interface PowerTopologyNode {
  id: string;
  kind: 'power_domain' | 'fuse_channel' | 'ecu';
  name: string;
  asil?: AsilLevel;
  supply_voltage_v?: number;
  ecu_type?: string;
  rated_current_a?: number;
  derated_limit_a?: number;
  total_load_a?: number;
  utilization_pct?: number;
  status?: 'ok' | 'warn' | 'error';
  wake_capable?: boolean;
}

export interface PowerTopologyEdge {
  id: string;
  kind: 'hosts_power_domain' | 'has_fuse_channel' | 'powers_ecu';
  source: string;
  target: string;
  label: string;
  max_current_a?: number;
}

export interface PowerViewpoint {
  power_domains: PowerDomainInfo[];
  nodes: PowerTopologyNode[];
  edges: PowerTopologyEdge[];
}

export interface TraceabilityIndex {
  forward: Record<string, string[]>;
  backward: Record<string, string[]>;
}

export interface SearchIndexEntry {
  id: string;
  kind: string;
  name: string;
  subtitle: string;
  asil: AsilLevel;
  viewpoint: SearchViewpoint;
  req_refs: string[];
  tags: string[];
}

export interface DrcFinding {
  rule_id: string;
  severity: 'error' | 'warning' | 'info' | string;
  entity_id: string | null;
  location: string | null;
  message: string;
  hint: string | null;
}

export interface DrcSummary {
  error_count: number;
  warning_count: number;
  findings: DrcFinding[];
}

export interface EntitySnapshot {
  kind: string;
  name: string;
  asil: AsilLevel;
  hash: string;
  summary: Record<string, unknown>;
}

export interface GraphPayload {
  meta: GraphMeta;
  viewpoints: {
    functional: FunctionalViewpoint;
    network: NetworkViewpoint;
    physical: PhysicalViewpoint;
    power: PowerViewpoint;
  };
  traceability: TraceabilityIndex;
  search_index: SearchIndexEntry[];
  drc_summary: DrcSummary;
  locations: Record<string, string>;
  entities: Record<string, EntitySnapshot>;
}

export interface EntityFieldDiff {
  field: string;
  before: string;
  after: string;
}

export interface BusLoadDelta {
  busId: string;
  busName: string;
  busType: string;
  basePct: number;
  headPct: number;
  deltaPct: number;
}

export interface DiffResult {
  addedIds: string[];
  removedIds: string[];
  modifiedIds: string[];
  unchangedCount: number;
  fieldDiffs: Record<string, EntityFieldDiff[]>;
  busLoadDeltas: BusLoadDelta[];
  statusById: Map<string, DiffStatus>;
}
