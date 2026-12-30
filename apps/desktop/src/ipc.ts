import type {
  ArctionViewId,
  CheckStatus,
  ComputePartition,
  ComputeResources,
  Problem,
  SignalMapping,
  Pdu,
  EntityKind,
  EntityLayer,
  NetworkTopology,
  NodeKind,
  NodeLayout,
  PagesModelBundle,
  PowerDraw,
  SourceSpan,
  UnpackedInterface,
  ViewLayout,
} from "@arction/ui";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";

export const PROJECT_RELOADED_EVENT = "arction://project-reloaded";

export interface GitStatus {
  is_git_repo: boolean;
  branch: string | null;
  modified_files: number;
  repo_root: string | null;
}

export interface DesktopProjectSnapshot {
  project_path: string;
  bundle: PagesModelBundle;
  git_status: GitStatus;
  loaded_at_ms: number;
  codeowners?: { status: "current" | "drift" } | { status: "unavailable"; message: string };
  layout_files?: Record<string, string>;
}

export type CodeownersSyncResponse = Required<
  Pick<DesktopProjectSnapshot, "project_path" | "git_status" | "codeowners">
>;

export type DesktopReloadEvent =
  | {
      kind: "reloaded";
      snapshot: DesktopProjectSnapshot;
      changed_paths: string[];
    }
  | {
      kind: "reload_error";
      project_path: string;
      message: string;
      problems: Problem[];
      git_status: GitStatus;
      changed_paths: string[];
    };

export type DesktopErrorCode =
  | "invalid_project_path"
  | "project_load_failed"
  | "init_project_failed"
  | "impact_preview_failed"
  | "matrix_export_failed"
  | "layout_error"
  | "mutation_error"
  | "file_error"
  | "state_lock_error"
  | "no_project_open"
  | "watcher_init_failed"
  | "watcher_start_failed"
  | "watcher_thread_failed"
  | "task_join_error"
  | "tauri_runtime_unavailable";

export type InitTemplate = "blank" | "minimal";

export interface CompanionFilesConfig {
  schemas: boolean;
  codeowners: boolean;
  workflows: boolean;
  gitignore: boolean;
  workflow_release_tag?: string | null;
}

export interface ThresholdConfigInput {
  warning_pct?: number | null;
  error_pct?: number | null;
}

export interface PowerBudgetConfigInput {
  warning_pct?: number | null;
  error_pct?: number | null;
  modes?: Record<string, ThresholdConfigInput>;
}

export interface ReprogrammingBudgetConfigInput {
  efficiency?: number | null;
  warning_pct?: number | null;
  error_pct?: number | null;
}

export interface BudgetConfigInput {
  network?: ThresholdConfigInput;
  power?: PowerBudgetConfigInput;
  compute?: ThresholdConfigInput;
  reprogramming?: ReprogrammingBudgetConfigInput;
}

export interface InitTeamInput {
  id: string;
  name: string;
  github_team?: string | null;
  email?: string | null;
  description?: string | null;
}

export interface InitDomainInput {
  id: string;
  name: string;
  default_owner?: string | null;
  description?: string | null;
}

export interface InitNodeInput {
  id: string;
  name: string;
  kind: NodeKind;
  parent_node?: string | null;
  domain?: string | null;
  owner?: string | null;
  voltage_v?: number | null;
  power_draw?: Record<string, PowerDraw>;
  compute_capacity?: ComputeResources | null;
  description?: string | null;
}

export interface InitNetworkInput {
  id: string;
  name: string;
  technology?: string | null;
  topology?: NetworkTopology | null;
  max_bandwidth_mbps?: number | null;
  domain?: string | null;
  owner?: string | null;
  description?: string | null;
}

export interface InitPowerRailInput {
  id: string;
  name: string;
  voltage_v: number;
  max_current_a?: number | null;
  max_power_w?: number | null;
  domain?: string | null;
  owner?: string | null;
  description?: string | null;
}

export interface InitProjectRequest {
  target_dir: string;
  template: InitTemplate;
  project_id?: string | null;
  project_name?: string | null;
  description?: string | null;
  teams?: InitTeamInput[] | null;
  domains?: InitDomainInput[] | null;
  power_modes?: string[] | null;
  budgets?: BudgetConfigInput | null;
  nodes?: InitNodeInput[] | null;
  networks?: InitNetworkInput[] | null;
  power_rails?: InitPowerRailInput[] | null;
  companion_files: CompanionFilesConfig;
}

export interface PathConflict {
  path: string;
  reason: string;
}

export interface InitProjectPreview {
  target_dir: string;
  planned_files: string[];
  status: CheckStatus;
  problems: Problem[];
  conflicts: PathConflict[];
  can_create: boolean;
}

export interface InitProjectOutcome {
  target_dir: string;
  created_files: string[];
  status: CheckStatus;
  problems: Problem[];
}

export interface InitProjectResponse {
  outcome: InitProjectOutcome;
  snapshot: DesktopProjectSnapshot;
}

export type IpcPatchOp = "set" | "remove";

export interface IpcFieldPatch {
  expected_pdu?: Pdu;
  mapping_rows?: (number | null)[];
  path: string[];
  op: IpcPatchOp;
  value?: unknown;
}

export interface MutationOutcome {
  entity_id: string;
  kind: EntityKind;
  file: string;
  span?: SourceSpan | null;
}

export interface DeleteOutcome {
  entity_id: string;
  kind: EntityKind;
  file: string;
}

export interface EntityMutationResponse {
  outcome: MutationOutcome;
  snapshot: DesktopProjectSnapshot;
}

export interface EntityDeleteResponse {
  outcome: DeleteOutcome;
  snapshot: DesktopProjectSnapshot;
}

export interface LayoutMutationResponse {
  layout: ViewLayout;
  snapshot: DesktopProjectSnapshot;
}

export interface LayoutResetResponse {
  removed: boolean;
  snapshot: DesktopProjectSnapshot;
}

export interface ProjectFileContent {
  rel_path: string;
  content: string;
}

export interface ProjectFileWriteResponse {
  rel_path: string;
  content: string;
  snapshot: DesktopProjectSnapshot;
}

export interface PackOptions {
  interface_ids?: string[];
  target_file?: string;
}

export interface PlannedPackEntity {
  kind: EntityKind;
  id: string;
  name: string;
  target_file: string;
  interface_id: string;
  summary: string;
}

export interface SkippedPackInterface {
  interface_id: string;
  name: string;
  reason: string;
}

export interface PackFilePatch {
  file: string;
  existed: boolean;
  content: string;
  patch_yaml: string;
}

export interface PackPlan {
  plan_revision: string;
  target_file: string;
  ordered_interface_ids: string[];
  entities: PlannedPackEntity[];
  skipped: SkippedPackInterface[];
  draft_yaml: string;
  file_patches: PackFilePatch[];
  preview_status: CheckStatus;
  preview_problems: Problem[];
  remaining_unpacked: UnpackedInterface[];
  has_conflicts: boolean;
  conflict_messages: string[];
}

export interface PackApplyOutcome {
  written_files: string[];
  created_entities: PlannedPackEntity[];
  status: CheckStatus;
  problems: Problem[];
  remaining_unpacked: UnpackedInterface[];
}

export interface AutoPackApplyResponse {
  outcome: PackApplyOutcome;
  snapshot: DesktopProjectSnapshot;
}

export type MatrixExportFormat = "csv" | "xlsx" | "html" | "dbc" | "ldf";

export interface MatrixExportResponse {
  output_path: string;
  format: MatrixExportFormat;
  bytes_written: number;
}

export interface DesktopCommandError {
  code: DesktopErrorCode;
  message: string;
  problems?: Problem[];
}

export interface DesktopErrorDisplay {
  message: string;
  problems: Problem[];
}

interface Team {
  team_id: string;
  team_name: string;
  github_team?: string;
}

interface EntityChange {
  layer: EntityLayer;
  kind: EntityKind;
  id: string;
  name?: string;
  change: "added" | "modified" | "removed";
}

type NetworkMetric = "avg_mbps" | "peak_mbps" | "max_bandwidth_mbps"
  | "avg_utilization_pct" | "peak_utilization_pct";
type PowerMetric = "power_w" | "current_a" | "max_power_w" | "max_current_a" | "utilization_pct";
type ComputeMetric = "demand" | "capacity" | "utilization_pct";
type ReprogrammingMetric =
  | "image_mb"
  | "max_time_min"
  | "efficiency"
  | "bottleneck_mbps"
  | "estimated_time_min"
  | "utilization_pct";
export type BudgetMetric = NetworkMetric | PowerMetric | ComputeMetric | ReprogrammingMetric;

export type Measurements<M extends BudgetMetric> =
  Record<`before_${M}` | `after_${M}`, number | null>
  & Partial<Record<`delta_${M}`, number | null>>;

interface BudgetStatus {
  before_status: CheckStatus | null;
  after_status: CheckStatus | null;
  state_change: "unchanged" | "introduced_warning" | "introduced_error"
    | "resolved_warning" | "resolved_error" | "downgraded_to_warning";
}

type NetworkDelta = BudgetStatus & Measurements<NetworkMetric> & {
  kind: "network" | "link";
  id: string;
  added_interfaces?: string[];
  removed_interfaces?: string[];
};
type PowerDelta = BudgetStatus & Measurements<PowerMetric> & {
  kind: "power_rail" | "power_channel";
  id: string;
  mode: string;
};
type ComputeDelta = BudgetStatus & Measurements<ComputeMetric> & {
  kind: "node" | "compute_partition";
  node_id: string;
  partition_id?: string;
  dimension: keyof ComputeResources;
};
type ReprogrammingDelta = BudgetStatus & Measurements<ReprogrammingMetric> & {
  node_id: string;
  before_bottleneck_id?: string | null;
  after_bottleneck_id?: string | null;
};

export type ImpactCategory =
  | "logical_interface"
  | "communication"
  | "network_budget"
  | "power_topology"
  | "compute_node"
  | "allocation";

export interface DiffReport {
  base: string;
  full_ref?: string;
  head: string;
  base_status: CheckStatus;
  head_status: CheckStatus;
  summary: {
    added: number;
    modified: number;
    removed: number;
    budget_changes: number;
    introduced_errors: number;
    introduced_warnings: number;
    resolved_errors: number;
    resolved_warnings: number;
  };
  entities: (EntityChange & {
    base_owner?: string;
    head_owner?: string;
    base_file?: string;
    head_file?: string;
    field_changes?: { field: string; before: unknown; after: unknown }[];
  })[];
  budgets: {
    network: NetworkDelta[];
    power: PowerDelta[];
    compute: ComputeDelta[];
    reprogramming?: ReprogrammingDelta[];
  };
  direct_changes: (Team & { changes: EntityChange[] })[];
  impacted_teams: (Team & {
    reasons: {
      category: ImpactCategory;
      affected_entity_id: string;
      via_entity_id: string;
      reason: string;
    }[];
  })[];
}

export interface DesktopBackend {
  getInitialProjectPath(): Promise<string | null>;
  pickProjectDirectory(): Promise<string | null>;
  openProject(path: string): Promise<DesktopProjectSnapshot>;
  previewInitProject(request: InitProjectRequest): Promise<InitProjectPreview>;
  initProject(request: InitProjectRequest): Promise<InitProjectResponse>;
  syncCodeowners(): Promise<CodeownersSyncResponse>;
  reloadProject(): Promise<DesktopProjectSnapshot>;
  listGitRefs(): Promise<string[]>;
  previewImpact(base: string): Promise<DiffReport>;
  getGitStatus(path?: string): Promise<GitStatus>;
  closeProject(): Promise<void>;
  onProjectReloaded(
    handler: (event: DesktopReloadEvent) => void,
  ): Promise<() => void>;
  previewAutoPack(options?: PackOptions): Promise<PackPlan>;
  applyAutoPack(options: PackOptions, expectedRevision: string): Promise<AutoPackApplyResponse>;
  previewPduLayout(entityId: string, mappings: SignalMapping[]): Promise<Problem[]>;
  patchEntityFields(
    entityId: string,
    patches: IpcFieldPatch[],
  ): Promise<EntityMutationResponse>;
  updateComputePartition(
    nodeId: string,
    partition: ComputePartition,
  ): Promise<EntityMutationResponse>;
  setNodeComputePartitions(
    nodeId: string,
    partitions: ComputePartition[],
  ): Promise<EntityMutationResponse>;
  createEntity(
    kind: EntityKind,
    data: Record<string, unknown>,
    targetFile?: string | null,
  ): Promise<EntityMutationResponse>;
  deleteEntity(entityId: string): Promise<EntityDeleteResponse>;
  upsertViewLayout(
    view: ArctionViewId,
    nodes: Record<string, NodeLayout>,
  ): Promise<LayoutMutationResponse>;
  resetViewLayout(view: ArctionViewId): Promise<LayoutResetResponse>;
  readProjectFile(relPath: string): Promise<ProjectFileContent>;
  writeProjectFile(
    relPath: string,
    content: string,
  ): Promise<ProjectFileWriteResponse>;
  updateReprogrammingBudgetConfig(
    config: ReprogrammingBudgetConfigInput,
  ): Promise<DesktopProjectSnapshot>;
  pickMatrixExportPath(
    format: MatrixExportFormat,
    defaultFilename?: string,
  ): Promise<string | null>;
  exportMatrix(
    format: MatrixExportFormat,
    outputPath: string,
    network?: string | null,
  ): Promise<MatrixExportResponse>;
}

export function isTauriRuntime(): boolean {
  return (
    typeof window !== "undefined" &&
    "__TAURI_INTERNALS__" in (window as unknown as Record<string, unknown>)
  );
}

function assertTauriRuntime(): void {
  if (!isTauriRuntime()) {
    throw {
      code: "tauri_runtime_unavailable",
      message:
        "Desktop IPC is unavailable outside the Tauri desktop runtime.",
    } satisfies DesktopCommandError;
  }
}

export function formatDesktopError(err: unknown): DesktopErrorDisplay {
  if (err && typeof err === "object") {
    const obj = err as Partial<DesktopCommandError>;
    if (typeof obj.message === "string" && obj.message.trim().length > 0) {
      return {
        message: obj.message,
        problems: Array.isArray(obj.problems) ? obj.problems : [],
      };
    }
  }
  if (err instanceof Error) {
    return { message: err.message, problems: [] };
  }
  if (typeof err === "string" && err.trim().length > 0) {
    return { message: err, problems: [] };
  }
  return { message: "Unexpected desktop IPC error", problems: [] };
}

export function createTauriBackend(): DesktopBackend {
  return {
    async getInitialProjectPath() {
      if (!isTauriRuntime()) {
        return null;
      }
      return invoke<string | null>("get_initial_project_path");
    },

    async pickProjectDirectory() {
      if (!isTauriRuntime()) {
        return null;
      }
      const selected = await openDialog({
        directory: true,
        multiple: false,
        title: "Open Architecture Project Folder",
      });
      if (typeof selected === "string" && selected.length > 0) {
        return selected;
      }
      if (Array.isArray(selected) && typeof selected[0] === "string") {
        return selected[0];
      }
      return null;
    },

    async openProject(path: string) {
      assertTauriRuntime();
      return invoke<DesktopProjectSnapshot>("open_project", { path });
    },

    async previewInitProject(request: InitProjectRequest) {
      assertTauriRuntime();
      return invoke<InitProjectPreview>("preview_init_project", { request });
    },

    async initProject(request: InitProjectRequest) {
      assertTauriRuntime();
      return invoke<InitProjectResponse>("init_project", { request });
    },

    async syncCodeowners() {
      assertTauriRuntime();
      return invoke<CodeownersSyncResponse>("sync_codeowners");
    },

    async reloadProject() {
      assertTauriRuntime();
      return invoke<DesktopProjectSnapshot>("reload_project");
    },

    async listGitRefs() {
      if (!isTauriRuntime()) {
        return [];
      }
      return invoke<string[]>("list_git_refs");
    },

    async previewImpact(base) {
      assertTauriRuntime();
      return invoke<DiffReport>("preview_impact", { base });
    },

    async getGitStatus(path?: string) {
      if (!isTauriRuntime()) {
        return {
          is_git_repo: false,
          branch: null,
          modified_files: 0,
          repo_root: null,
        };
      }
      return invoke<GitStatus>("get_git_status", { path: path ?? null });
    },

    async closeProject() {
      if (!isTauriRuntime()) {
        return;
      }
      await invoke<void>("close_project");
    },

    async onProjectReloaded(handler) {
      if (!isTauriRuntime()) {
        return () => {};
      }
      const unlisten = await listen<DesktopReloadEvent>(
        PROJECT_RELOADED_EVENT,
        (event) => {
          handler(event.payload);
        },
      );
      return unlisten;
    },

    async previewAutoPack(options) {
      assertTauriRuntime();
      return invoke<PackPlan>("preview_auto_pack", {
        options: options ?? null,
      });
    },

    async applyAutoPack(options, expectedRevision) {
      assertTauriRuntime();
      return invoke<AutoPackApplyResponse>("apply_auto_pack", {
        options,
        expectedRevision,
      });
    },

    async previewPduLayout(entityId, mappings) {
      assertTauriRuntime();
      return invoke<Problem[]>("preview_pdu_layout", { entityId, mappings });
    },

    async patchEntityFields(entityId, patches) {
      assertTauriRuntime();
      return invoke<EntityMutationResponse>("patch_entity_fields", {
        entityId,
        patches,
      });
    },

    async updateComputePartition(nodeId, partition) {
      assertTauriRuntime();
      return invoke<EntityMutationResponse>("update_compute_partition", {
        nodeId,
        partition,
      });
    },

    async setNodeComputePartitions(nodeId, partitions) {
      assertTauriRuntime();
      return invoke<EntityMutationResponse>("set_node_compute_partitions", {
        nodeId,
        partitions,
      });
    },

    async createEntity(kind, data, targetFile = null) {
      assertTauriRuntime();
      return invoke<EntityMutationResponse>("create_entity", {
        kind,
        targetFile,
        data,
      });
    },

    async deleteEntity(entityId) {
      assertTauriRuntime();
      return invoke<EntityDeleteResponse>("delete_entity", { entityId });
    },

    async upsertViewLayout(view, nodes) {
      assertTauriRuntime();
      return invoke<LayoutMutationResponse>("upsert_view_layout", {
        view,
        nodes,
      });
    },

    async resetViewLayout(view) {
      assertTauriRuntime();
      return invoke<LayoutResetResponse>("reset_view_layout", { view });
    },

    async readProjectFile(relPath) {
      assertTauriRuntime();
      return invoke<ProjectFileContent>("read_project_file", { relPath });
    },

    async writeProjectFile(relPath, content) {
      assertTauriRuntime();
      return invoke<ProjectFileWriteResponse>("write_project_file", {
        relPath,
        content,
      });
    },

    async updateReprogrammingBudgetConfig(config) {
      assertTauriRuntime();
      return invoke<DesktopProjectSnapshot>(
        "update_reprogramming_budget_config",
        { config },
      );
    },

    async pickMatrixExportPath(format, defaultFilename) {
      if (!isTauriRuntime()) {
        return null;
      }
      if ((format === "dbc" || format === "ldf") && !defaultFilename) {
        return openDialog({ title: "Export all buses to directory", directory: true, multiple: false });
      }
      const filterMap: Record<MatrixExportFormat, { name: string; extensions: string[] }> = {
        dbc: { name: "CAN / CAN-FD Database", extensions: ["dbc"] },
        ldf: { name: "LIN Description File", extensions: ["ldf"] },
        csv: { name: "CSV (Comma-Separated Values)", extensions: ["csv"] },
        xlsx: { name: "Excel Workbook (XLSX)", extensions: ["xlsx"] },
        html: { name: "Self-Contained HTML", extensions: ["html"] },
      };
      const selected = await saveDialog({
        title: "Export Communication Matrix",
        defaultPath: defaultFilename ?? `communication-matrix.${format}`,
        filters: [filterMap[format]],
      });
      return typeof selected === "string" && selected.length > 0 ? selected : null;
    },

    async exportMatrix(format, outputPath, network = null) {
      assertTauriRuntime();
      return invoke<MatrixExportResponse>("export_matrix", {
        format,
        outputPath,
        network,
      });
    },
  };
}
