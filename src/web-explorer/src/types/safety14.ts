// Schema 1.4 safety evidence payloads (graph.json `safety_evidence` / `safety_quant`).
// Shapes mirror the Python exporters:
//   - `safety_evidence`: arction/analysis/hara.py::export_hara_payload (version "1.0")
//   - `safety_quant`: arction/analysis/safety_evidence_export.py::export_safety_quant_payload
//     (format "arction.safety_quant/1")
// Both payloads are additive; graph.json files exported before Arction 0.7 omit them.

export type AsilValue = 'QM' | 'ASIL_A' | 'ASIL_B' | 'ASIL_C' | 'ASIL_D';
export type SuggestedAsil = AsilValue | 'undetermined';
export type ApprovalStatus = 'draft' | 'pending_review' | 'approved' | 'invalidated';
export type EvidenceKind = 'analysis' | 'review' | 'simulation' | 'bench_hil' | 'test_report';
export type EvidenceStatus = 'draft' | 'valid' | 'expired' | 'revoked';
/** Effective validity of an evidence reference (status + expiry), or `missing` when unknown. */
export type EvidenceValidity = EvidenceStatus | 'missing';

// --------------------------------------------------------------------------------------
// safety_evidence (HARA, safety goals, ASIL, mechanisms)
// --------------------------------------------------------------------------------------

export interface ItemDefinitionRow {
  id: string;
  name: string;
  description: string;
  boundary_refs: string[];
  req_refs: string[];
}

export interface OperationalScenarioRow {
  id: string;
  name: string;
  description: string;
  operating_mode: string;
  environment: string;
}

export interface HazardRow {
  id: string;
  name: string;
  item_ref: string | null;
  description: string;
  malfunction: string;
}

export interface HazardousEventRow {
  id: string;
  name: string;
  item_ref: string | null;
  scenario_ref: string | null;
  hazard_ref: string | null;
  severity: string | null;
  exposure: string | null;
  controllability: string | null;
  rationale: string;
  matrix_version: string;
  suggested_asil: SuggestedAsil;
  missing_ratings: string[];
  approved_asil: AsilValue | null;
  approval_status: ApprovalStatus;
  approver: string;
  approved_at: string | null;
  stale: boolean;
  stale_reason: string | null;
  source_req_ref: string | null;
  original_text: string;
  audit_count: number;
}

export interface SafetyGoalRow {
  id: string;
  code: string;
  title: string;
  asil: AsilValue;
  hazardous_event_refs: string[];
  safe_state: string;
  ftti_ms: number | null;
  approval_status: ApprovalStatus;
  approver: string;
  approved_at: string | null;
  stale: boolean;
  stale_reason: string | null;
  source_req_ref: string | null;
  req_refs: string[];
  original_text: string;
  fsr_refs: string[];
}

export interface FsrRow {
  id: string;
  title: string;
  safety_goal_ref: string | null;
  asil: AsilValue;
  allocated_refs: string[];
  approval_status: ApprovalStatus;
}

export interface TsrRow {
  id: string;
  title: string;
  fsr_ref: string | null;
  asil: AsilValue;
  allocated_refs: string[];
  verification_evidence_refs: string[];
  valid_evidence_refs: string[];
  approval_status: ApprovalStatus;
}

export interface EvidenceRow {
  id: string;
  title: string;
  kind: EvidenceKind;
  status: EvidenceStatus;
  effective_validity: EvidenceValidity;
  artifact_ref: string;
  owner: string;
  verified_at: string | null;
  expires_at: string | null;
}

export interface AsilAssignmentRow {
  id: string;
  entity_ref: string;
  required_asil: AsilValue | null;
  allocated_responsibility: AsilValue | null;
  target_capability: AsilValue | null;
  verified_capability: AsilValue | null;
  decomposition_ref: string | null;
  manual_lock: boolean;
  waiver_ref: string | null;
  approval_status: string;
}

export interface AsilDecompositionRow {
  id: string;
  parent_ref: string;
  original_asil: AsilValue;
  decomposition_scheme: string;
  element_refs: string[];
  independence_status: string;
  independence_evidence_ref: string | null;
  evidence_validity: EvidenceValidity | null;
  scheme_error: string | null;
  waiver_ref: string | null;
}

export interface AsilGapRow {
  entity_id: string;
  severity: 'ERROR' | 'WARNING' | 'INFO';
  code: string;
  message: string;
  field: string | null;
  required: string | null;
  available: string | null;
  hint: string | null;
}

export interface AsilOverview {
  assignments: AsilAssignmentRow[];
  decompositions: AsilDecompositionRow[];
  gaps: AsilGapRow[];
}

export type MechanismStatus = 'planned' | 'implemented' | 'verified';
export type MechanismEvidenceState = 'valid' | 'invalid' | 'missing' | string;

export interface SafetyMechanismRow {
  id: string;
  code: string;
  name: string;
  status: MechanismStatus;
  mechanism_type: string;
  template_ref: string | null;
  template_version: string | null;
  protected_element_refs: string[];
  failure_mode_ids: string[];
  diagnostic_test_interval_ms: number | null;
  fault_reaction_time_ms: number | null;
  safe_state: string;
  diagnostic_coverage_pct: number | null;
  owner: string;
  evidence_refs: string[];
  evidence_validity: Record<string, EvidenceValidity>;
  valid_evidence_refs: string[];
  evidence_state: MechanismEvidenceState;
  /** `status: verified` without valid evidence (DRC-SAF-007). */
  verification_blocked: boolean;
  original_text: string;
}

export interface SafetyEvidenceSummary {
  items: number;
  scenarios: number;
  hazards: number;
  hazardous_events: number;
  safety_goals: number;
  fsrs: number;
  tsrs: number;
  evidences: number;
  event_approval: Record<ApprovalStatus, number>;
  stale_approvals: number;
  mechanisms: number;
  mechanism_status: Record<MechanismStatus, number>;
  mechanisms_verification_blocked: number;
  asil_gaps: number;
}

export interface SafetyEvidencePayload {
  version: string;
  /** False on Schema 1.2/1.3 projects: every collection is empty. */
  enabled: boolean;
  matrix_versions: string[];
  items: ItemDefinitionRow[];
  scenarios: OperationalScenarioRow[];
  hazards: HazardRow[];
  hazardous_events: HazardousEventRow[];
  safety_goals: SafetyGoalRow[];
  fsrs: FsrRow[];
  tsrs: TsrRow[];
  evidences: EvidenceRow[];
  asil: AsilOverview;
  mechanisms: SafetyMechanismRow[];
  summary: SafetyEvidenceSummary;
  /** Collection name -> total count, present only for capped collections. */
  truncated: Record<string, number>;
}

// --------------------------------------------------------------------------------------
// safety_quant (DFA, FMEDA, fault scenarios, FMEA closure)
// --------------------------------------------------------------------------------------

export type DfaCategoryStatus = 'independent' | 'shared' | 'pending_confirmation' | 'not_applicable';

export interface DfaReviewRef {
  id: string;
  source: 'dfa_review' | 'common_cause_group' | 'asil_decomposition';
  independence_status: string;
  evidence_refs: string[];
  valid_evidence: boolean;
}

export interface DfaCategoryResult {
  category: string;
  status: DfaCategoryStatus;
  reason: string;
  detail: string;
  shared_refs: string[];
  shared_refs_total?: number;
  branch_refs: string[][];
  paths: string[];
  paths_total?: number;
  confirmation: 'none' | 'review';
  review_conflict: boolean;
  reviews: DfaReviewRef[];
}

export interface DfaBranch {
  label: string;
  refs: string[];
  refs_total?: number;
  components: string[];
  ecus: string[];
  path: string;
}

export interface DfaSinglePoint {
  failure_mode_id: string;
  element_id: string;
  element_type: string;
}

export interface DfaDecisionSource {
  function_id: string;
  components: string[];
  ecus: string[];
  status: 'pending_confirmation' | 'shared';
  reason: string;
}

export interface DfaGroup {
  id: string;
  kind: string;
  subject_ref: string;
  label: string;
  asil: string | null;
  safety_goal_ref: string | null;
  branches: DfaBranch[];
  common_endpoints: string[];
  single_points: DfaSinglePoint[];
  decision_sources: DfaDecisionSource[];
  categories: DfaCategoryResult[];
  overall_status: 'independent' | 'shared' | 'pending_confirmation';
  shared_categories: string[];
  pending_categories: string[];
  /** Always false: DFA never certifies independence automatically (SAF05-AC4). */
  auto_certified: false;
  decomposition_independence: 'not_confirmed' | 'confirmed_by_review' | null;
}

export interface DfaChain {
  chain_id: string;
  chain_name: string;
  asil: string;
  safety_goal_ref: string | null;
  redundancy_groups: string[];
  single_points: DfaSinglePoint[];
  dependencies: Record<string, string[]>;
  pending_categories: string[];
}

export interface DfaPayload {
  categories: string[];
  status_counts: Record<string, number>;
  single_points_evaluated: boolean;
  note: string;
  group_count: number;
  groups: DfaGroup[];
  groups_truncated: boolean;
  chain_count: number;
  chains: DfaChain[];
  chains_truncated: boolean;
}

export type FmedaStatus = 'computed' | 'blocked' | 'empty';

export interface FmedaMetrics {
  lambda_total: number | null;
  lambda_s: number | null;
  lambda_spf: number | null;
  lambda_rf: number | null;
  lambda_mpf_d: number | null;
  lambda_mpf_l: number | null;
  lambda_pv: number | null;
  dc_pct: number | null;
  spfm_pct: number | null;
  lfm_pct: number | null;
  pmhf_fit: number | null;
}

export interface FmedaProvenance {
  entry_fit_provenance: Record<string, number>;
  mode_provenance: Record<string, number>;
  fit_by_mode_provenance: Record<string, number>;
}

export interface FmedaGap {
  entry_id: string;
  mode: string | null;
  code: string;
  field: string;
  message: string;
}

export interface FmedaEntryResult {
  id: string;
  element_ref: string;
  safety_goal_ref: string | null;
  status: 'computed' | 'blocked';
  gaps: FmedaGap[];
  metrics: FmedaMetrics;
  provenance: FmedaProvenance;
}

export interface FmedaScopeResult {
  scope: string;
  entry_ids: string[];
  status: FmedaStatus;
  blocked_entries: string[];
  metrics: FmedaMetrics;
  provenance: FmedaProvenance;
}

export interface FmedaPayload {
  formula_version: string;
  units: Record<string, string>;
  formulas: Record<string, string>;
  pmhf_method: string;
  goals: FmedaScopeResult[];
  overall: FmedaScopeResult;
  gap_count: number;
  note: string;
  entry_count: number;
  entries: FmedaEntryResult[];
  entries_truncated: boolean;
}

export type FttiVerdict = 'pass' | 'fail' | 'undetermined';
export type FaultSourceKind = 'simulation' | 'bench_hil';

export interface FaultRunResult {
  id: string;
  scenario_ref: string;
  source_kind: FaultSourceKind;
  injected_at_ms: number | null;
  detected_at_ms: number | null;
  reacted_at_ms: number | null;
  recovered_at_ms: number | null;
  reaction_time_ms: number | null;
  verdict: FttiVerdict;
  reason: string;
  evidence_ref: string | null;
  trace_artifact_ref: string;
  variant: string | null;
}

export interface FaultVerdictSummary {
  verdict: FttiVerdict;
  runs: number;
  passed: number;
  failed: number;
  undetermined: number;
}

export interface FaultScenarioResult {
  id: string;
  name: string;
  fault_type: string;
  targets: string[];
  approved_ftti_ms: number | null;
  expected_safe_state: string;
  safety_goal_ref: string | null;
  runs: FaultRunResult[];
  runs_total?: number;
  verdicts_by_source_kind: Partial<Record<FaultSourceKind, FaultVerdictSummary>>;
}

export interface FaultScenariosPayload {
  event_vocabulary: string[];
  scenario_count: number;
  scenarios: FaultScenarioResult[];
  scenarios_truncated: boolean;
  run_count: number;
  orphan_runs: FaultRunResult[];
}

export type FmeaReviewStatus = 'unreviewed' | 'open' | 'pending_verification' | 'closed' | 'reopened';

export interface FmeaReopenReason {
  code: string;
  action_id?: string | null;
  evidence_ref?: string | null;
  expired_at?: string | null;
  message: string;
}

export interface FmeaActionRow {
  id: string;
  description: string;
  owner: string;
  due_date: string | null;
  status: string;
  evidence_refs: string[];
  evidence_expires_at: string | null;
  /** Materialized from a legacy single `recommended_action`. */
  legacy: boolean;
  expired_evidence: string[];
}

export interface FmeaAuditEntry {
  at: string;
  action: string;
  actor: string;
  field?: string | null;
  from_value?: unknown;
  to_value?: unknown;
  reason?: string;
}

export interface FmeaClosureItem {
  failure_mode_id: string;
  element_id: string;
  element_type: string;
  failure_mode: string;
  in_catalog: boolean;
  affected_chains: { chain_id: string; chain_name: string; asil: string; impact: string }[];
  severity: number | null;
  occurrence: number | null;
  detection: number | null;
  rpn: number | null;
  rating_rationale: string;
  residual_risk: string;
  review_status: FmeaReviewStatus;
  effective_status: FmeaReviewStatus;
  reopen_reasons: FmeaReopenReason[];
  actions: FmeaActionRow[];
  history: FmeaAuditEntry[];
}

export interface FmeaChainActionRef {
  failure_mode_id: string;
  action_id: string;
  status: string;
  owner: string;
  effective_status: FmeaReviewStatus;
}

export interface FmeaClosurePayload {
  items_scope?: "authored" | "all";
  status_counts: Record<string, number>;
  reopened_count: number;
  unrated_count: number;
  action_count: number;
  item_count: number;
  items: FmeaClosureItem[];
  items_truncated: boolean;
  chain_actions: Record<string, FmeaChainActionRef[]>;
  chain_actions_truncated: boolean;
}

export type SafetyQuantPayload = SafetyQuantReport | { format: string; schema?: string; enabled: false };

export interface SafetyQuantReport {
  schema?: string;
  enabled?: true;
  format: string;
  reference_date: string;
  dfa: DfaPayload;
  fmeda: FmedaPayload;
  fault_scenarios: FaultScenariosPayload;
  fmea_closure: FmeaClosurePayload;
}

// Studio-only RPC reports. Impact rows include review-only entities that cannot be accepted.
export interface AsilImpactAnalysis {
  target: { id: string; current_asil: AsilValue; proposed_asil: AsilValue };
  impacted: {
    entity_id: string;
    action: string;
    current_asil: AsilValue | null;
    required_asil: AsilValue | null;
    reasons: string[];
    notes: string[];
    paths: string[][];
    shared_with: string[];
    manual_lock: boolean;
  }[];
  changes: {
    change_id: string;
    entity_id: string;
    field: string;
    from: AsilValue | null;
    to: AsilValue;
    reason: string;
  }[];
  capability_gaps: { entity_id: string; message: string; path: string[] }[];
  decompositions: { id: string; messages: string[] }[];
  warnings: string[];
}

export interface MechanismTemplate {
  template_id: string;
  version: string;
  name: string;
  description: string;
  safe_state: string;
  mechanism_type: string;
}

export interface TrajectoryReport {
  errors: string[];
  warnings: string[];
  analysis: {
    note: string;
    analyses: Record<string, {
      source_kind: FaultSourceKind;
      event_count: number;
      ftti: { verdict: FttiVerdict; reason: string };
      duplicate_actuations: {
        actuator: string;
        count: number;
        request_id: string | null;
        channels: string[];
        timestamps_ms: number[];
      }[];
      deduplicated_requests: { request_id: string; executions: number }[];
      signatures: { kind: string; source: string; detail: string }[];
      receiver_timeouts: string[];
    }>;
  };
}
