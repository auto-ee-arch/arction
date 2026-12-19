/**
 * Schema 1.6 / Arction 0.9 UI types: BOM Cost, Pareto Optimization, Offline OTA, ReqIF 1.2,
 * and Object-Level Three-Way Merge (ADRs 0049-0053).
 * Shared between Desktop Studio and static Web Explorer 2.6.0.
 */

export interface BomLineItem {
  bom_id: string;
  name: string;
  part_number: string;
  part_version: string;
  category: string;
  estimate_source: string;
  shared_unit: boolean;
  currency: string;
  unit_cost: number | null;
  weight_g: number | null;
  raw_reference_count: number;
  counted_quantity: number;
  deduplicated: boolean;
  line_cost: number | null;
  line_weight_g: number | null;
  referencing_entities: string[];
}

export interface BomUnknownItem {
  bom_id: string;
  name: string;
  part_number: string;
  category: string;
  quantity: number;
  currency: string;
  referencing_entities: string[];
  reason: string;
}

export interface NetworkHardwareSummary {
  bus_id: string;
  bus_name: string;
  bus_type: string;
  endpoints: string[];
  endpoint_count: number;
  wire_length_m: number | null;
  wire_cross_section_mm2: number | null;
  bom_items: {
    bom_id: string;
    part_number: string;
    category: string;
    quantity: number;
    shared_unit: boolean;
    unit_cost: number | null;
    currency: string;
    line_cost: number | null;
    owners: string[];
  }[];
  known_subtotal_by_currency: Record<string, number>;
  unknown_items: string[];
}

export interface BomAnalysisReport {
  line_items: BomLineItem[];
  known_subtotal_by_currency: Record<string, number>;
  unknown_items: BomUnknownItem[];
  has_unknown_costs: boolean;
  unknown_weight_items: string[];
  total_wire_length_m: number;
  total_weight_g: number;
  entity_weight_g: number;
  bom_weight_g: number;
  networks: NetworkHardwareSummary[];
  unreferenced_catalog_items: string[];
}

export interface OptimizationCandidate {
  candidate_id: string;
  assignments: Record<string, string>;
  changes: { component_ref: string; from_ecu: string; to_ecu: string }[];
  objectives: Record<string, number>;
  unknown_cost_item_count: number;
  reused_existing_links: boolean;
  validation_passed: boolean;
  rationale: string;
}

export interface OptimizationReport {
  feasible: boolean;
  search_mode: 'exact' | 'bounded_pareto';
  search_space_size: number;
  evaluated_count: number;
  objectives: string[];
  constraints: Record<string, unknown>;
  baseline_objectives: Record<string, number>;
  pareto_frontier: OptimizationCandidate[];
  conflicting_constraints: {
    constraint: string;
    violation_count?: number;
    detail: string;
  }[];
}

export interface OtaFinding {
  code: string;
  severity: 'ERROR' | 'WARNING';
  campaign_id: string;
  message: string;
  hint: string;
  field?: string | null;
  cycle_path: string[];
}

export interface OtaInterlockRow {
  scenario: string;
  park_confirmed: boolean;
  driver_consent: boolean;
  diag_active: boolean;
  expected_allowed: boolean;
  actual_allowed: boolean;
  passed: boolean;
  reasons: string[];
}

export interface OtaPowerLossTrace {
  target_ecu_ref: string;
  target_version: string;
  rollback_supported: boolean;
  recovery_state: string | null;
  traceable: boolean;
  state_trace: string[];
}

export interface OtaCampaignReport {
  campaign_id: string;
  name: string;
  master_ecu_ref: string;
  downloader_ecu_ref: string;
  state_machine_ref: string;
  sequence_ref: string | null;
  diagnostic_interlock_path_refs: string[];
  flashing_order: string[];
  dependency_cycles: string[][];
  interlock_matrix: OtaInterlockRow[];
  power_loss_traces: OtaPowerLossTrace[];
  packages: {
    target_ecu_ref: string;
    target_version: string;
    depends_on_ecu_refs: string[];
    rollback_supported: boolean;
    power_loss_recovery_state: string | null;
    signature_control_ref: string | null;
  }[];
  findings: OtaFinding[];
  offline_only: boolean;
}

export interface OtaAnalysisReport {
  offline_only: boolean;
  campaign_count: number;
  error_count: number;
  warning_count: number;
  campaigns: OtaCampaignReport[];
  findings: OtaFinding[];
}

export interface OtaSimulationResult {
  campaign_id: string;
  offline_only: boolean;
  inputs: {
    park_confirmed: boolean;
    driver_consent: boolean;
    diag_active: boolean;
    inject_power_loss_ecu: string | null;
  };
  allowed_to_flash: boolean;
  blocked_reasons: string[];
  flashing_order: string[];
  dependency_cycles: string[][];
  state_trace: string[];
  recovery_state: string | null;
  final_state: string;
}

export interface ReqifPreviewReport {
  source_name: string;
  added: { id: string; external_id: string; title: string; file: string; parent_ref?: string | null }[];
  updated: {
    id: string;
    external_id: string;
    title: string;
    file: string;
    changed_fields: string[];
    suspect_review: boolean;
    impacted_references: { entity_id: string; kind: string; file: string; path: string }[];
  }[];
  unchanged_count: number;
  externally_deleted: {
    id: string;
    external_id: string;
    title: string;
    file: string;
    retained: boolean;
    impacted_references: { entity_id: string; kind: string; file: string; path: string }[];
  }[];
  exchange_report: {
    format: string;
    version: string;
    direction: string;
    mapped_entities: Record<string, number>;
    unsupported_fields: { source_path: string; field: string; reason: string; value_preview?: string }[];
    warnings: string[];
  };
}

export interface V09ViewsPayload {
  bom?: BomAnalysisReport;
  ota?: OtaAnalysisReport;
}
