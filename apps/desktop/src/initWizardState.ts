import type { NodeKind, PowerDraw } from "@arction/ui";
import type {
  InitDomainInput,
  InitNetworkInput,
  InitNodeInput,
  InitPowerRailInput,
  InitProjectRequest,
  InitTeamInput,
  InitTemplate,
} from "./ipc";

export const WIZARD_STEPS = [
  { id: 1, title: "Basics & Location" },
  { id: 2, title: "Teams & Domains" },
  { id: 3, title: "PowerModes, Budgets & Companion Files" },
  { id: 4, title: "Initial Physical Backbone (Optional)" },
  { id: 5, title: "Review & Create" },
] as const;

export type WizardStepId = (typeof WIZARD_STEPS)[number]["id"];

export type BudgetDimension = "network" | "power" | "compute";

export interface BudgetThresholdDraft {
  warn: string;
  err: string;
}

export interface CompanionFilesDraft {
  schemas: boolean;
  codeowners: boolean;
  workflows: boolean;
  gitignore: boolean;
}

export interface WizardTeamDraft {
  id: string;
  name: string;
  github_team: string;
}

export interface WizardDomainDraft {
  id: string;
  name: string;
  default_owner: string;
}

export interface WizardNodeDraft {
  id: string;
  name: string;
  kind: NodeKind;
  domain: string;
  voltage_v: string;
  cpu_cores: string;
  ram_mb: string;
  flash_mb: string;
  power_scale: number;
}

export interface WizardNetworkDraft {
  id: string;
  name: string;
  technology: string;
  max_bandwidth_mbps: string;
  domain: string;
}

export interface WizardPowerRailDraft {
  id: string;
  name: string;
  voltage_v: string;
  max_current_a: string;
  max_power_w: string;
  domain: string;
}

export interface InitWizardState {
  targetDir: string;
  subfolder: string;
  projectName: string;
  projectId: string;
  projectIdManuallyEdited: boolean;
  description: string;
  template: InitTemplate;
  teams: WizardTeamDraft[];
  teamsCustomized: boolean;
  domains: WizardDomainDraft[];
  domainsCustomized: boolean;
  powerModes: string[];
  budgets: Record<BudgetDimension, BudgetThresholdDraft>;
  powerModeBudgets: Record<string, BudgetThresholdDraft>;
  companionFiles: CompanionFilesDraft;
  nodes: WizardNodeDraft[];
  networks: WizardNetworkDraft[];
  powerRails: WizardPowerRailDraft[];
  backboneCustomized: boolean;
}

export const NON_COMPUTE_NODE_KINDS: ReadonlySet<NodeKind> = new Set<NodeKind>([
  "switch",
  "pdu",
  "sensor",
  "actuator",
]);

export function isNonComputeNodeKind(kind: NodeKind): boolean {
  return NON_COMPUTE_NODE_KINDS.has(kind);
}

export function isValidSlugId(raw: string): boolean {
  return /^[a-z0-9][a-z0-9_-]*$/.test(raw);
}

function isGithubSlugSegment(seg: string): boolean {
  return seg.length > 0 && /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(seg);
}

function isValidEmailHandle(raw: string): boolean {
  const atIndex = raw.indexOf("@");
  if (atIndex <= 0 || raw.indexOf("@", atIndex + 1) !== -1) return false;
  const local = raw.slice(0, atIndex);
  const domain = raw.slice(atIndex + 1);
  if (!local || !domain || /[\s@#/]/.test(local)) return false;
  const labels = domain.split(".");
  return labels.length >= 2 && labels.every((l) => l.length > 0 && !/[\s@#/]/.test(l));
}

export function isValidGithubHandle(raw: string): boolean {
  if (!raw || /[\s#]/.test(raw)) return false;
  if (!raw.startsWith("@") && raw.includes("@")) {
    return isValidEmailHandle(raw);
  }
  const slug = raw.startsWith("@") ? raw.slice(1) : raw;
  const parts = slug.split("/");
  if (parts.length === 1) return isGithubSlugSegment(parts[0]);
  if (parts.length === 2) {
    return isGithubSlugSegment(parts[0]) && isGithubSlugSegment(parts[1]);
  }
  return false;
}

export function isPlaceholderOrgHandle(raw: string): boolean {
  const trimmed = raw.trim();
  return /^@?org\//i.test(trimmed);
}

export interface GovernanceValidation {
  errors: string[];
  invalidTeamIds: Set<number>;
  invalidTeamHandles: Set<number>;
  invalidDomainIds: Set<number>;
  placeholderOrgTeams: string[];
}

export function validateGovernanceStep(state: InitWizardState): GovernanceValidation {
  const errors: string[] = [];
  const invalidTeamIds = new Set<number>();
  const invalidTeamHandles = new Set<number>();
  const invalidDomainIds = new Set<number>();
  const placeholderOrgTeams: string[] = [];
  const seenIds = new Set<string>();

  state.teams.forEach((team, idx) => {
    const id = team.id.trim();
    if (!id) {
      invalidTeamIds.add(idx);
      errors.push(`Team ${idx + 1} ID is required.`);
    } else if (!isValidSlugId(id)) {
      invalidTeamIds.add(idx);
      errors.push(
        `Team ${idx + 1} ID '${id}' must be a valid slug (lowercase letters, digits, '-', '_').`,
      );
    } else if (seenIds.has(id)) {
      invalidTeamIds.add(idx);
      errors.push(`Duplicate ID '${id}' on Team ${idx + 1}.`);
    } else {
      seenIds.add(id);
    }

    const handle = team.github_team.trim();
    if (handle) {
      if (!isValidGithubHandle(handle)) {
        invalidTeamHandles.add(idx);
        errors.push(
          `Team ${idx + 1} GitHub Team '${handle}' is invalid (expected '@org/team', '@user', or email without spaces or '#').`,
        );
      } else if (isPlaceholderOrgHandle(handle)) {
        placeholderOrgTeams.push(`${team.id.trim() || `Team ${idx + 1}`} (${handle})`);
      }
    }
  });

  state.domains.forEach((domain, idx) => {
    const id = domain.id.trim();
    if (!id) {
      invalidDomainIds.add(idx);
      errors.push(`Domain ${idx + 1} ID is required.`);
    } else if (!isValidSlugId(id)) {
      invalidDomainIds.add(idx);
      errors.push(
        `Domain ${idx + 1} ID '${id}' must be a valid slug (lowercase letters, digits, '-', '_').`,
      );
    } else if (seenIds.has(id)) {
      invalidDomainIds.add(idx);
      errors.push(`Duplicate ID '${id}' on Domain ${idx + 1}.`);
    } else {
      seenIds.add(id);
    }
  });

  return {
    errors,
    invalidTeamIds,
    invalidTeamHandles,
    invalidDomainIds,
    placeholderOrgTeams,
  };
}

export interface ConfigValidation {
  errors: string[];
  invalidPowerModes: Set<number>;
  invalidBudgets: Set<string>;
}

const DEFAULT_BUDGET_THRESHOLDS: Record<BudgetDimension, [number, number]> = {
  network: [70, 85],
  power: [80, 95],
  compute: [80, 95],
};

function parseThresholdInput(raw: string): { value: number | null; invalid: boolean } {
  const trimmed = raw.trim();
  if (!trimmed) return { value: null, invalid: false };
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return { value: null, invalid: true };
  }
  return { value: parsed, invalid: false };
}

export function validateConfigStep(state: InitWizardState): ConfigValidation {
  const errors: string[] = [];
  const invalidPowerModes = new Set<number>();
  const invalidBudgets = new Set<string>();
  const seenModes = new Set<string>();

  state.powerModes.forEach((rawMode, idx) => {
    const mode = rawMode.trim();
    if (!mode) {
      invalidPowerModes.add(idx);
      errors.push(`PowerMode ${idx + 1} cannot be empty.`);
    } else if (!isValidSlugId(mode)) {
      invalidPowerModes.add(idx);
      errors.push(
        `PowerMode '${mode}' must be a valid slug (lowercase letters, digits, '-', '_').`,
      );
    } else if (seenModes.has(mode)) {
      invalidPowerModes.add(idx);
      errors.push(`Duplicate PowerMode '${mode}'.`);
    } else {
      seenModes.add(mode);
    }
  });

  const dims: ReadonlyArray<{ key: BudgetDimension; label: string }> = [
    { key: "network", label: "Network" },
    { key: "power", label: "Power" },
    { key: "compute", label: "Compute" },
  ];

  let resolvedPowerWarn = DEFAULT_BUDGET_THRESHOLDS.power[0];
  let resolvedPowerErr = DEFAULT_BUDGET_THRESHOLDS.power[1];

  for (const { key, label } of dims) {
    const draft = state.budgets[key];
    const w = parseThresholdInput(draft.warn);
    const e = parseThresholdInput(draft.err);
    if (w.invalid || e.invalid) {
      invalidBudgets.add(key);
      errors.push(`${label} thresholds must be non-negative numbers.`);
      continue;
    }
    const effWarn = w.value ?? DEFAULT_BUDGET_THRESHOLDS[key][0];
    const effErr = e.value ?? DEFAULT_BUDGET_THRESHOLDS[key][1];
    if (key === "power") {
      resolvedPowerWarn = effWarn;
      resolvedPowerErr = effErr;
    }
    if (effWarn > effErr) {
      invalidBudgets.add(key);
      errors.push(
        `${label} Warning (${effWarn}%) must be <= Error (${effErr}%).`,
      );
    }
  }

  for (const mode of seenModes) {
    const draft = state.powerModeBudgets[mode];
    if (!draft || (!draft.warn.trim() && !draft.err.trim())) continue;
    const w = parseThresholdInput(draft.warn);
    const e = parseThresholdInput(draft.err);
    if (w.invalid || e.invalid) {
      invalidBudgets.add(`mode:${mode}`);
      errors.push(`PowerMode '${mode}' thresholds must be non-negative numbers.`);
      continue;
    }
    const effWarn = w.value ?? resolvedPowerWarn;
    const effErr = e.value ?? resolvedPowerErr;
    if (effWarn > effErr) {
      invalidBudgets.add(`mode:${mode}`);
      errors.push(
        `PowerMode '${mode}' Warning (${effWarn}%) must be <= Error (${effErr}%).`,
      );
    }
  }

  return { errors, invalidPowerModes, invalidBudgets };
}

export function renamePowerModeInState(
  prev: InitWizardState,
  idx: number,
  nextName: string,
): InitWizardState {
  const oldName = prev.powerModes[idx]?.trim();
  const powerModes = prev.powerModes.map((m, i) => (i === idx ? nextName : m));
  const nextTrimmed = nextName.trim();
  if (!oldName || oldName === nextTrimmed || !(oldName in prev.powerModeBudgets)) {
    return { ...prev, powerModes };
  }
  const oldStillPresent = powerModes.some((m) => m.trim() === oldName);
  if (oldStillPresent) {
    return { ...prev, powerModes };
  }
  const nextModeBudgets = { ...prev.powerModeBudgets };
  if (nextTrimmed) {
    const existing = nextModeBudgets[oldName];
    delete nextModeBudgets[oldName];
    if (!(nextTrimmed in nextModeBudgets)) {
      nextModeBudgets[nextTrimmed] = existing;
    }
  }
  return { ...prev, powerModes, powerModeBudgets: nextModeBudgets };
}

export function removePowerModeInState(
  prev: InitWizardState,
  idx: number,
): InitWizardState {
  const removed = prev.powerModes[idx]?.trim();
  const powerModes = prev.powerModes.filter((_, i) => i !== idx);
  if (
    !removed ||
    !(removed in prev.powerModeBudgets) ||
    powerModes.some((m) => m.trim() === removed)
  ) {
    return { ...prev, powerModes };
  }
  const nextModeBudgets = { ...prev.powerModeBudgets };
  delete nextModeBudgets[removed];
  return { ...prev, powerModes, powerModeBudgets: nextModeBudgets };
}

export const VEHICLE_DOMAIN_PRESETS: ReadonlyArray<{
  id: string;
  name: string;
  label: string;
}> = [
  { id: "domain-adas", name: "ADAS", label: "ADAS" },
  { id: "domain-cockpit", name: "Cockpit", label: "Cockpit" },
  { id: "domain-body", name: "Body", label: "Body" },
  { id: "domain-powertrain", name: "Powertrain", label: "Powertrain" },
  { id: "domain-platform", name: "Platform", label: "Platform" },
];

export function slugifyProjectId(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "");
}

export function resolveTargetDir(parentDir: string, subfolder: string): string {
  const base = parentDir.trim();
  const sub = subfolder.trim().replace(/^[/\\]+|[/\\]+$/g, "");
  if (!base) return "";
  if (!sub) return base;
  const sep = base.includes("\\") && !base.includes("/") ? "\\" : "/";
  const trimmedBase = base.replace(/[/\\]+$/, "");
  return `${trimmedBase}${sep}${sub}`;
}

export function deriveProjectId(
  state: Pick<
    InitWizardState,
    "targetDir" | "subfolder" | "projectName" | "projectId" | "projectIdManuallyEdited"
  >,
): string {
  if (state.projectIdManuallyEdited) {
    return state.projectId;
  }
  const source =
    state.projectName.trim() ||
    state.subfolder.trim() ||
    state.targetDir.split(/[/\\]/).filter(Boolean).pop() ||
    "";
  return slugifyProjectId(source);
}

export function renameTeamInState(
  prev: InitWizardState,
  idx: number,
  nextId: string,
): InitWizardState {
  const oldId = prev.teams[idx]?.id;
  const teams = prev.teams.map((t, i) => (i === idx ? { ...t, id: nextId } : t));
  const domains =
    oldId !== undefined && oldId !== nextId
      ? prev.domains.map((d) =>
          d.default_owner === oldId ? { ...d, default_owner: nextId } : d,
        )
      : prev.domains;
  return { ...prev, teamsCustomized: true, teams, domains };
}

export function removeTeamInState(
  prev: InitWizardState,
  idx: number,
): InitWizardState {
  const removedId = prev.teams[idx]?.id;
  const teams = prev.teams.filter((_, i) => i !== idx);
  const domains =
    removedId !== undefined
      ? prev.domains.map((d) =>
          d.default_owner === removedId ? { ...d, default_owner: "" } : d,
        )
      : prev.domains;
  return { ...prev, teamsCustomized: true, teams, domains };
}

export function renameDomainInState(
  prev: InitWizardState,
  idx: number,
  nextId: string,
): InitWizardState {
  const oldId = prev.domains[idx]?.id;
  const domains = prev.domains.map((d, i) => (i === idx ? { ...d, id: nextId } : d));
  if (oldId === undefined || oldId === nextId) {
    return { ...prev, domainsCustomized: true, domains };
  }
  const rebind = <T extends { domain: string }>(items: T[]): T[] =>
    items.map((item) => (item.domain === oldId ? { ...item, domain: nextId } : item));
  return {
    ...prev,
    domainsCustomized: true,
    domains,
    nodes: rebind(prev.nodes),
    networks: rebind(prev.networks),
    powerRails: rebind(prev.powerRails),
  };
}

export function removeDomainInState(
  prev: InitWizardState,
  idx: number,
): InitWizardState {
  const removedId = prev.domains[idx]?.id;
  const domains = prev.domains.filter((_, i) => i !== idx);
  const fallback = domains[0]?.id ?? "";
  const rebind = <T extends { domain: string }>(items: T[]): T[] =>
    removedId === undefined
      ? items
      : items.map((item) =>
          item.domain === removedId ? { ...item, domain: fallback } : item,
        );
  return {
    ...prev,
    domainsCustomized: true,
    domains,
    nodes: rebind(prev.nodes),
    networks: rebind(prev.networks),
    powerRails: rebind(prev.powerRails),
  };
}

export function defaultMinimalNodes(defaultDomain: string): WizardNodeDraft[] {
  return [
    {
      id: "node-ccu",
      name: "Central Compute Unit",
      kind: "central_compute",
      domain: defaultDomain,
      voltage_v: "12",
      cpu_cores: "8",
      ram_mb: "8192",
      flash_mb: "32768",
      power_scale: 1.0,
    },
    {
      id: "node-zone-front",
      name: "Front Zone Controller",
      kind: "zone_controller",
      domain: defaultDomain,
      voltage_v: "12",
      cpu_cores: "2",
      ram_mb: "512",
      flash_mb: "4096",
      power_scale: 0.4,
    },
  ];
}

export function defaultMinimalNetworks(defaultDomain: string): WizardNetworkDraft[] {
  return [
    {
      id: "net-canfd-front",
      name: "Front CAN-FD Bus",
      technology: "can_fd",
      max_bandwidth_mbps: "5",
      domain: defaultDomain,
    },
  ];
}

export function defaultMinimalPowerRails(defaultDomain: string): WizardPowerRailDraft[] {
  return [
    {
      id: "rail-12v",
      name: "12V Primary Power Rail",
      voltage_v: "12",
      max_current_a: "100",
      max_power_w: "",
      domain: defaultDomain,
    },
  ];
}

export function createInitialWizardState(): InitWizardState {
  const defaultDomain = "domain-platform";
  return {
    targetDir: "",
    subfolder: "",
    projectName: "",
    projectId: "",
    projectIdManuallyEdited: false,
    description: "",
    template: "minimal",
    teams: [
      {
        id: "team-architecture",
        name: "E/E Architecture Team",
        github_team: "@org/ee-architecture",
      },
    ],
    teamsCustomized: false,
    domains: [
      {
        id: defaultDomain,
        name: "Platform",
        default_owner: "team-architecture",
      },
    ],
    domainsCustomized: false,
    powerModes: ["sleep", "standby", "normal", "peak"],
    budgets: {
      network: { warn: "70", err: "85" },
      power: { warn: "80", err: "95" },
      compute: { warn: "80", err: "95" },
    },
    powerModeBudgets: {},
    companionFiles: {
      schemas: true,
      codeowners: true,
      workflows: false,
      gitignore: false,
    },
    nodes: defaultMinimalNodes(defaultDomain),
    networks: defaultMinimalNetworks(defaultDomain),
    powerRails: defaultMinimalPowerRails(defaultDomain),
    backboneCustomized: false,
  };
}

function parseOptionalNumber(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function buildStarterPowerDraw(
  powerModes: string[],
  scale: number,
): Record<string, PowerDraw> {
  const draw: Record<string, PowerDraw> = {};
  for (const mode of powerModes) {
    const trimmed = mode.trim();
    if (!trimmed) continue;
    const base =
      trimmed === "sleep"
        ? 0.2
        : trimmed === "standby"
          ? 4.0
          : trimmed === "normal"
            ? 25.0
            : trimmed === "peak"
              ? 45.0
              : 15.0;
    draw[trimmed] = {
      power_w: Math.round(base * scale * 100) / 100,
    };
  }
  return draw;
}

export interface PlannedFileTreeNode {
  name: string;
  path: string;
  kind: "dir" | "file";
  children: PlannedFileTreeNode[];
}

export function buildPlannedFileTree(paths: string[]): PlannedFileTreeNode[] {
  interface MutableDir {
    name: string;
    path: string;
    dirs: Map<string, MutableDir>;
    files: Map<string, string>;
  }

  const root: MutableDir = {
    name: "",
    path: "",
    dirs: new Map(),
    files: new Map(),
  };

  for (const raw of paths) {
    const normalized = raw.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    if (!normalized) continue;
    const segments = normalized.split("/").filter(Boolean);
    let cursor = root;
    let prefix = "";
    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i];
      prefix = prefix ? `${prefix}/${seg}` : seg;
      const isLeaf = i === segments.length - 1;
      if (isLeaf) {
        cursor.files.set(seg, prefix);
      } else {
        let next = cursor.dirs.get(seg);
        if (!next) {
          next = { name: seg, path: prefix, dirs: new Map(), files: new Map() };
          cursor.dirs.set(seg, next);
        }
        cursor = next;
      }
    }
  }

  const toNodes = (dir: MutableDir): PlannedFileTreeNode[] => {
    const dirNodes: PlannedFileTreeNode[] = Array.from(dir.dirs.values())
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((child) => ({
        name: child.name,
        path: child.path,
        kind: "dir",
        children: toNodes(child),
      }));
    const fileNodes: PlannedFileTreeNode[] = Array.from(dir.files.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, filePath]) => ({
        name,
        path: filePath,
        kind: "file",
        children: [],
      }));
    return [...dirNodes, ...fileNodes];
  };

  return toNodes(root);
}

export function buildInitProjectRequest(state: InitWizardState): InitProjectRequest {
  const targetDir = resolveTargetDir(state.targetDir, state.subfolder);
  const powerModes = state.powerModes
    .map((m) => m.trim())
    .filter((m) => m.length > 0);

  const teams: InitTeamInput[] | undefined = state.teamsCustomized
    ? state.teams.map((t) => ({
        id: t.id.trim(),
        name: t.name.trim(),
        github_team: t.github_team.trim() || null,
      }))
    : undefined;

  const validTeamIds = new Set(state.teams.map((t) => t.id.trim()).filter(Boolean));
  const domains: InitDomainInput[] | undefined = state.domainsCustomized
    ? state.domains.map((d) => {
        const owner = d.default_owner.trim();
        return {
          id: d.id.trim(),
          name: d.name.trim(),
          default_owner: owner && validTeamIds.has(owner) ? owner : null,
        };
      })
    : undefined;

  const validDomainIds = new Set(state.domains.map((d) => d.id.trim()).filter(Boolean));
  const resolveEntityDomain = (raw: string): string | null => {
    const trimmed = raw.trim();
    return trimmed && validDomainIds.has(trimmed) ? trimmed : null;
  };

  let nodes: InitNodeInput[] | undefined;
  let networks: InitNetworkInput[] | undefined;
  let powerRails: InitPowerRailInput[] | undefined;

  if (state.backboneCustomized) {
    nodes = state.nodes.map((n) => {
      const cpu = parseOptionalNumber(n.cpu_cores);
      const ram = parseOptionalNumber(n.ram_mb);
      const flash = parseOptionalNumber(n.flash_mb);
      const hasCompute = cpu !== null || ram !== null || flash !== null;
      return {
        id: n.id.trim(),
        name: n.name.trim(),
        kind: n.kind,
        domain: resolveEntityDomain(n.domain),
        voltage_v: parseOptionalNumber(n.voltage_v),
        power_draw: buildStarterPowerDraw(powerModes, n.power_scale),
        compute_capacity: hasCompute
          ? {
              cpu_cores: cpu,
              ram_mb: ram,
              flash_mb: flash,
              npu_tops: null,
            }
          : null,
      };
    });

    networks = state.networks.map((net) => ({
      id: net.id.trim(),
      name: net.name.trim(),
      technology: net.technology.trim() || null,
      max_bandwidth_mbps: parseOptionalNumber(net.max_bandwidth_mbps),
      domain: resolveEntityDomain(net.domain),
    }));

    powerRails = state.powerRails.map((rail) => ({
      id: rail.id.trim(),
      name: rail.name.trim(),
      voltage_v: parseOptionalNumber(rail.voltage_v) ?? 0,
      max_current_a: parseOptionalNumber(rail.max_current_a),
      max_power_w: parseOptionalNumber(rail.max_power_w),
      domain: resolveEntityDomain(rail.domain),
    }));
  }

  const powerModeThresholds: Record<
    string,
    { warning_pct: number | null; error_pct: number | null }
  > = {};
  for (const mode of powerModes) {
    const draft = state.powerModeBudgets[mode];
    if (!draft) continue;
    const warning_pct = parseOptionalNumber(draft.warn);
    const error_pct = parseOptionalNumber(draft.err);
    if (warning_pct !== null || error_pct !== null) {
      powerModeThresholds[mode] = { warning_pct, error_pct };
    }
  }

  return {
    target_dir: targetDir,
    template: state.template,
    project_id: state.projectId.trim() || null,
    project_name: state.projectName.trim() || null,
    description: state.description.trim() || null,
    teams,
    domains,
    power_modes: powerModes.length > 0 ? powerModes : undefined,
    budgets: {
      network: {
        warning_pct: parseOptionalNumber(state.budgets.network.warn),
        error_pct: parseOptionalNumber(state.budgets.network.err),
      },
      power: {
        warning_pct: parseOptionalNumber(state.budgets.power.warn),
        error_pct: parseOptionalNumber(state.budgets.power.err),
        ...(Object.keys(powerModeThresholds).length > 0
          ? { modes: powerModeThresholds }
          : {}),
      },
      compute: {
        warning_pct: parseOptionalNumber(state.budgets.compute.warn),
        error_pct: parseOptionalNumber(state.budgets.compute.err),
      },
    },
    nodes,
    networks,
    power_rails: powerRails,
    companion_files: { ...state.companionFiles },
  };
}
