import type { SafetyEvidencePayload, SafetyQuantPayload } from './safety14';
import type { ArchitectureViewsPayload, CoverageRatio } from './architecture14';
import type { VariantsPayload } from './variants14';
import type { V08ViewsPayload } from './v08';
import type { V09ViewsPayload } from './v09';

import type { CoverageEntry } from '../studio/ArchitectureOverview';
import type { Issue } from '../studio/model';
import type { NetworkResult } from '../studio/NetworkAnalysis';
import type { ArchitectureResourceReport } from '../studio/ResourceReports';

export type AsilLevel = 'QM' | 'ASIL_A' | 'ASIL_B' | 'ASIL_C' | 'ASIL_D';

export type ViewpointId =
  | 'overview'
  | 'functional'
  | 'network'
  | 'physical'
  | 'power'
  | 'behavior'
  | 'variants'
  | 'safety'
  | 'qos'
  | 'diagnostics'
  | 'cybersecurity';

export type SearchViewpoint = ViewpointId | 'requirements';

export type DiffStatus = 'added' | 'removed' | 'modified' | 'unchanged';

export interface SnapshotCounts {
  requirements: number;
  functions?: number;
  components: number;
  chains: number;
  signals: number;
  frames: number;
  services: number;
  dids?: number;
  dtcs?: number;
  ecus: number;
  ethernet_links?: number;
  buses: number;
  power_domains: number;
  fuse_channels: number;
  allocations: number;
  io_allocations?: number;
  comm_bindings: number;
  routings: number;
  pinouts: number;
  state_machines?: number;
  sequences?: number;
  timing_constraints?: number;
  harnesses?: number;
  wires?: number;
  fmea_rows?: number;
  single_point_faults?: number;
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
  project_schema_version?: string;
  design_scope?: string | null;
  architecture_scope?: Record<string, string>;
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
  description?: string;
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

export interface FunctionalFunctionInfo {
  id: string;
  name: string;
  description?: string;
  parent_ref?: string | null;
  asil?: AsilLevel;
  component_refs?: string[];
  req_refs?: string[];
  tags?: string[];
}

export interface FunctionalViewpoint {
  nodes: FunctionalNode[];
  edges: FunctionalEdge[];
  chains: FunctionalChain[];
  functions?: FunctionalFunctionInfo[];
}

export interface BusMetric {
  id: string;
  name: string;
  description: string;
  bus_type: string;
  bitrate_kbps: number;
  bitrate_bps?: number;
  data_bitrate_kbps: number | null;
  data_bitrate_bps?: number | null;
  lin_master_ref?: string | null;
  lin_schedule_tables?: Array<{
    id: string;
    name: string;
    operating_mode: string;
    slots: Array<{
      frame_ref?: string | null;
      slot_type: string;
      delay_ms: number;
      jitter_ms?: number;
      description?: string;
    }>;
  }>;
  vlan_id: number | null;
  security_zone?: string | null;
  wake_capable: boolean;
  load_percent: number;
  warn_threshold_pct: number;
  error_threshold_pct: number;
  status: 'ok' | 'warn' | 'error';
  frame_count: number;
  service_count: number;
  nodes: string[];
}

export type NetworkBusInfo = BusMetric;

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
  locked?: boolean;
  pdu_id?: string | null;
  is_multiplexer?: boolean;
  mux_switch_value?: number | null;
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
  data_id_scope?: 'global' | 'bus' | 'frame_group';
  crc_signal_ref: string;
  counter_signal_ref: string;
  receiver_policy?: 'strict' | 'monitor' | 'pass_through' | string;
  forwarding_mode?: 'terminate' | 'pass_through' | string;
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
  gateway_delay_ms?: number | null;
  target_cycle_time_ms?: number | null;
  conversion?: string | null;
  timeout_ms?: number | null;
  e2e_mode?: string | null;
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
  connector_id?: string | null;
  pin?: string | null;
}

export interface EthernetPort {
  name: string;
  phy: '100BASE-T1' | '1000BASE-T1';
  speed_mbps: 100 | 1000;
  vlan_ids: number[];
  connector_id: string | null;
  pins: string[];
}

export interface EthernetSwitch {
  name: string;
  ports: string[];
  vlan_ids: number[];
}

export interface EthernetEndpoint {
  ecu_ref: string;
  port: string;
}

export interface EthernetLink {
  id: string;
  name: string;
  a: EthernetEndpoint;
  b: EthernetEndpoint;
  speed_mbps: 100 | 1000;
  harness_ref: string | null;
  description: string;
  asil: AsilLevel;
  req_refs: string[];
  variants: string | string[];
  tags: string[];
}

export interface HardwareChannelInfo {
  name: string;
  channel_type: string;
  capacity: number;
}

export interface IoAllocationInfo {
  id: string;
  name: string;
  port_ref: string;
  ecu_ref: string;
  channel: string;
  channel_type: string;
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
  power_in_redundant?: PowerInInfo | null;
  power_consumption?: {
    typical_w?: number | null;
    peak_w?: number | null;
    sleep_w?: number | null;
    operating_modes?: Record<string, number>;
  } | null;
  power_redundant?: boolean;
  hardware_channels?: HardwareChannelInfo[];
  req_refs: string[];
  allocated_components: string[];
  connectors: PhysicalConnector[];
  ethernet_ports?: EthernetPort[];
  ethernet_switches?: EthernetSwitch[];
}

export interface HarnessWireInfo {
  id: string;
  name: string;
  from_label: string;
  to_label: string;
  gauge_mm2: number;
  color: string;
  signal_or_bus: string | null;
  twisted_with: string | null;
}

export interface HarnessInfo {
  id: string;
  name: string;
  asil: AsilLevel;
  wire_count: number;
  wires: HarnessWireInfo[];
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
  controller_names?: Record<string, string>;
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
  kind: 'bus_connection' | 'pin_connection' | 'ethernet_link';
  source: string;
  target: string;
  label: string;
}

export interface PhysicalViewpoint {
  ecus: PhysicalEcu[];
  buses: PhysicalBus[];
  ethernet_links?: EthernetLink[];
  io_allocations?: IoAllocationInfo[];
  harnesses?: HarnessInfo[];
  nodes: PhysicalTopologyNode[];
  edges: PhysicalTopologyEdge[];
}

export interface FuseConsumerInfo {
  ecu_id: string;
  ecu_name: string;
  max_current_a: number;
  feed_kind?: 'primary' | 'redundant';
}

export interface FuseChannelInfo {
  id: string;
  name: string;
  rated_current_a: number;
  derating_factor: number;
  derated_limit_a: number;
  total_load_a: number;
  utilization_pct: number | null;
  status: 'ok' | 'warn' | 'error';
  wire_gauge_mm2?: number | null;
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

export interface StateInfo {
  name: string;
  power_class: 'SLEEP' | 'STANDBY' | 'ACTIVE';
  active_chains: string[];
  description: string;
}

export interface TransitionInfo {
  from: string;
  to: string;
  trigger: string | null;
  guard: string;
  max_duration_ms: number | null;
}

export interface StateMachineInfo {
  id: string;
  name: string;
  kind: 'SYSTEM_POWER' | 'SYSTEM_MODE' | 'COMPONENT';
  owner_ref: string | null;
  asil: AsilLevel;
  initial_state: string;
  req_refs: string[];
  states: StateInfo[];
  transitions: TransitionInfo[];
}

export interface SequenceMessageInfo {
  index: number;
  from_comp: string;
  from_port: string;
  to_comp: string;
  to_port: string;
  interface: string;
  kind: 'async' | 'sync_call' | 'reply';
  label: string;
}

export interface SequenceInfo {
  id: string;
  name: string;
  asil: AsilLevel;
  chain_ref: string | null;
  in_state: string | null;
  req_refs: string[];
  participants: Array<{ id: string; name: string }>;
  messages: SequenceMessageInfo[];
}

export interface TimingConstraintInfo {
  id: string;
  name: string;
  kind: 'E2E_LATENCY' | 'MODE_TRANSITION' | 'REACTION';
  asil: AsilLevel;
  chain_ref: string | null;
  transition_from: string | null;
  transition_to: string | null;
  max_ms: number;
  max_jitter_ms: number | null;
  req_refs: string[];
}

export interface TimingHopDecomposition {
  entity_id: string;
  label: string;
  kind: 'component' | 'frame' | 'routing' | 'rpc';
  period_ms?: number | null;
  wcet_ms?: number | null;
  bcet_ms?: number | null;
  queuing_ms?: number | null;
  tx_ms?: number | null;
  jitter_ms?: number | null;
  gateway_ms?: number | null;
  total_ms?: number;
  latency_ms?: number;
  budget_share_ms?: number | null;
  slack_ms?: number | null;
  source_kind?: 'measured' | 'estimated' | 'model_default' | string;
  assumptions?: string[];
}

export interface LinScheduleMetricsInfo {
  bus_id: string;
  bus_name: string;
  table_id: string;
  table_name: string;
  operating_mode: string;
  bitrate_bps?: number;
  cycle_time_ms?: number;
  total_cycle_ms?: number;
  airtime_worst_ms?: number;
  total_tx_ms?: number;
  utilization_worst?: number;
  utilization_nominal?: number;
  utilization_pct?: number;
  overrun_slots?: number[];
  slot_overruns?: number;
  slots: Array<{
    index?: number;
    frame_ref?: string | null;
    slot_type: string;
    delay_ms: number;
    tx_ms?: number;
    airtime_worst_ms?: number;
    overrun?: boolean;
  }>;
}

export interface ChainLatencyInfo {
  chain_id: string;
  chain_name: string;
  asil: AsilLevel;
  budget_ms: number;
  model: 'wcrt' | 'summation';
  wcrt_ms: number | null;
  best_case_ms: number;
  jitter_ms: number | null;
  slack_ms: number | null;
  within_budget: boolean;
  assumed_wcet_components?: string[];
  unschedulable_frames?: string[];
  critical_path?: Array<string | TimingHopDecomposition>;
  hops?: TimingHopDecomposition[];
  ftti_verified?: string;
  ftti_notice?: string;
}

export interface CanBusRtaInfo {
  bus_id: string;
  bus_name: string;
  bus_type: string;
  bitrate_kbps: number;
  bitrate_bps?: number;
  data_bitrate_kbps: number | null;
  data_bitrate_bps?: number | null;
  utilization_pct: number;
  all_schedulable: boolean;
  frame_count: number;
  worst_frame_wcrt_ms: number;
  lin_schedules?: LinScheduleMetricsInfo[];
}

export interface BehaviorViewpoint {
  state_machines: StateMachineInfo[];
  sequences: SequenceInfo[];
  timing_constraints: TimingConstraintInfo[];
  timing: {
    latency_model: 'wcrt' | 'summation';
    can_stuffing: string;
    ftti_verified?: string;
    ftti_notice?: string;
    chains: ChainLatencyInfo[];
    can_rta: CanBusRtaInfo[];
    lin_schedules?: LinScheduleMetricsInfo[];
  };
}

export interface FmeaChainImpact {
  chain_id: string;
  asil: AsilLevel;
  impact: 'LOST' | 'DEGRADED' | 'UNAFFECTED';
  via: string[];
}

export interface FmeaRowInfo {
  failure_mode_id: string;
  element_id: string;
  element_name: string;
  element_type: string;
  failure_mode: string;
  local_effect: string;
  affected_chains: FmeaChainImpact[];
  max_asil_affected: AsilLevel;
  safety_goals: string[];
  detection: string;
  severity: number | null;
  occurrence: number | null;
  detection_rating: number | null;
  rpn: number | null;
  recommended_action: string;
  status: string;
}

export interface FaultTreeNodeInfo {
  id: string;
  kind: 'TOP' | 'AND' | 'OR' | 'BASIC';
  label: string;
  entity_id: string | null;
  failure_mode_id: string | null;
}

export interface FaultTreeEdgeInfo {
  source: string;
  target: string;
}

export interface FaultTreeInfo {
  chain_id: string;
  chain_name: string;
  asil: AsilLevel;
  safety_goal_ref: string | null;
  top_event_id: string;
  nodes: FaultTreeNodeInfo[];
  edges: FaultTreeEdgeInfo[];
  minimal_cut_sets: string[][];
  total_cut_sets: number;
  truncated: boolean;
  single_point_faults: string[];
}

export interface SinglePointFaultInfo {
  chain_id: string;
  chain_name: string;
  asil: AsilLevel;
  safety_goal_ref: string | null;
  failure_mode_id: string;
  element_id: string;
  element_type: string;
  failure_mode: string;
}

export interface SafetySpfRecordInfo {
  chain_id: string;
  chain_name: string;
  asil: string;
  safety_goal_ref: string | null;
  failure_mode_id: string;
  element_id: string;
  element_name: string;
  element_type: string;
  failure_mode: string;
}

export interface SafetyBreakdownItemInfo {
  key: string;
  label: string;
  record_count: number;
  unique_failure_modes: number;
  asil_b_to_d_count: number;
  chain_ids: string[];
  failure_mode_ids: string[];
}

export interface SafetySummaryInfo {
  scope_note: string;
  total_fault_trees: number;
  evaluated_chains_by_asil: Record<string, number>;
  all_asil_spf_records: number;
  asil_b_to_d_spf_records: number;
  unique_failure_mode_count: number;
  unique_asil_b_to_d_count: number;
  multi_point_cut_set_count: number;
  qm_chain_spf_records?: number;
  unreviewed_fmea_count?: number;
  all_asil_records?: SafetySpfRecordInfo[];
  by_asil?: SafetyBreakdownItemInfo[];
  by_chain?: SafetyBreakdownItemInfo[];
  by_element?: SafetyBreakdownItemInfo[];
  by_failure_mode?: SafetyBreakdownItemInfo[];
  shared_dependencies?: SafetyBreakdownItemInfo[];
}

export interface SafetyViewpoint {
  fmea: FmeaRowInfo[];
  fault_trees: FaultTreeInfo[];
  single_point_faults: SinglePointFaultInfo[];
  summary?: SafetySummaryInfo;
}

export interface RequirementTraceRelations {
  parents?: string[];
  children?: string[];
  direct?: string[];
  derived?: string[];
  deployment?: string[];
  communication?: string[];
}

export interface RequirementTraceMatrixRow {
  req_id: string;
  title: string;
  asil: AsilLevel;
  status: string;
  source: string;
  elements: string[];
  artifacts: string[];
  fmea_rows: string[];
  relations?: RequirementTraceRelations;
}

export interface TraceCoverageInfo {
  total_requirements: number;
  linked_requirements: number;
  unlinked_requirements: string[];
  total_elements: number;
  traced_elements: number;
  /** Schema 1.4 (ADR 0042): direct requirement links vs complete realization paths. */
  direct_link_coverage?: CoverageRatio;
  end_to_end_trace_coverage?: CoverageRatio;
}

export interface TraceabilityIndex {
  forward: Record<string, string[]>;
  backward: Record<string, string[]>;
  requirements_matrix?: RequirementTraceMatrixRow[];
  artifacts?: Record<string, string[]>;
  artifact_hashes?: Record<string, string>;
  coverage?: TraceCoverageInfo;
}

export interface SearchIndexEntry {
  id: string;
  kind: string;
  name: string;
  subtitle: string;
  asil: AsilLevel | null;
  viewpoint: SearchViewpoint;
  req_refs: string[];
  tags: string[];
}

export interface DrcFinding {
  rule_id: string;
  severity: 'error' | 'warning' | 'info' | 'ERROR' | 'WARNING' | 'INFO' | string;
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
  asil: AsilLevel | null;
  hash: string;
  summary: Record<string, unknown>;
}

export interface HealthDimensionInfo {
  key: string;
  label: string;
  status: 'passed' | 'warning' | 'failed' | 'not_assessed' | 'not_applicable' | 'blocked';
  numerator: number | null;
  denominator: number | null;
  display: string;
  detail: string;
  not_assessed: number;
  waived: number;
  affected_ids: string[];
  metrics: Record<string, Record<string, unknown>>;
}

export interface HealthSummaryInfo {
  analyzed_revision: number;
  maturity_stage: string;
  policy_version: string;
  variant: string;
  dimensions: Record<string, HealthDimensionInfo>;
  active_waivers: Record<string, unknown>[];
  waiver_diagnostics: Record<string, unknown>[];
  not_assessed_scopes: string[];
}

export interface ReadinessSummary {
  coverage: CoverageEntry[];
  release_blockers: Issue[];
}

export interface GraphPayload {
  readiness?: ReadinessSummary;
  health_summary?: HealthSummaryInfo | null;
  architecture_resources?: ArchitectureResourceReport;
  network_analysis?: Record<string, NetworkResult>;
  meta: GraphMeta;
  viewpoints: {
    functional: FunctionalViewpoint;
    network: NetworkViewpoint;
    physical: PhysicalViewpoint;
    power: PowerViewpoint;
    behavior?: BehaviorViewpoint;
    safety?: SafetyViewpoint;
  };
  traceability: TraceabilityIndex;
  /** Schema 1.4 / Arction 0.7 additive sections (absent in graph.json from older exporters). */
  safety_evidence?: SafetyEvidencePayload;
  safety_quant?: SafetyQuantPayload;
  architecture_views?: ArchitectureViewsPayload;
  variants?: VariantsPayload;
  /** Schema 1.5 / Arction 0.8 additive sections (Web Explorer 2.5.0). */
  v08_views?: V08ViewsPayload;
  /** Schema 1.6 / Arction 0.9 additive sections (Web Explorer 2.6.0). */
  v09_views?: V09ViewsPayload;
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
