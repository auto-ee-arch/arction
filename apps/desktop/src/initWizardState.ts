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
  domains: WizardDomainDraft[];
  powerModes: string[];
  networkWarnPct: string;
  networkErrPct: string;
  powerWarnPct: string;
  powerErrPct: string;
  computeWarnPct: string;
  computeErrPct: string;
  companionSchemas: boolean;
  companionCodeowners: boolean;
  companionWorkflows: boolean;
  companionGitignore: boolean;
  nodes: WizardNodeDraft[];
  networks: WizardNetworkDraft[];
  powerRails: WizardPowerRailDraft[];
  backboneCustomized: boolean;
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

export const NODE_KIND_OPTIONS: ReadonlyArray<NodeKind> = [
  "central_compute",
  "zone_controller",
  "ecu",
  "gateway",
  "switch",
  "sensor",
  "actuator",
  "pdu",
];

export function slugifyProjectId(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "");
  return cleaned;
}

export function resolveTargetDir(parentDir: string, subfolder: string): string {
  const base = parentDir.trim();
  const sub = subfolder.trim().replace(/^[/\\]+|[/\\]+$/g, "");
  if (!base) return sub;
  if (!sub) return base;
  const sep = base.includes("\\") && !base.includes("/") ? "\\" : "/";
  const trimmedBase = base.replace(/[/\\]+$/, "");
  return `${trimmedBase}${sep}${sub}`;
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
      id: "net-eth-backbone",
      name: "Automotive Ethernet Backbone",
      technology: "ethernet",
      max_bandwidth_mbps: "1000",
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
      max_power_w: "1200",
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
    domains: [
      {
        id: defaultDomain,
        name: "Platform",
        default_owner: "team-architecture",
      },
    ],
    powerModes: ["sleep", "standby", "normal", "peak"],
    networkWarnPct: "70",
    networkErrPct: "85",
    powerWarnPct: "80",
    powerErrPct: "95",
    computeWarnPct: "80",
    computeErrPct: "95",
    companionSchemas: true,
    companionCodeowners: true,
    companionWorkflows: false,
    companionGitignore: false,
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

  const teams: InitTeamInput[] = state.teams.map((t) => ({
    id: t.id.trim(),
    name: t.name.trim(),
    github_team: t.github_team.trim() || null,
  }));

  const domains: InitDomainInput[] = state.domains.map((d) => ({
    id: d.id.trim(),
    name: d.name.trim(),
    default_owner: d.default_owner.trim() || null,
  }));

  const fallbackDomain = domains[0]?.id ?? null;

  const nodes: InitNodeInput[] = state.nodes.map((n) => {
    const cpu = parseOptionalNumber(n.cpu_cores);
    const ram = parseOptionalNumber(n.ram_mb);
    const flash = parseOptionalNumber(n.flash_mb);
    const hasCompute = cpu !== null || ram !== null || flash !== null;
    return {
      id: n.id.trim(),
      name: n.name.trim(),
      kind: n.kind,
      domain: n.domain.trim() || fallbackDomain,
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

  const networks: InitNetworkInput[] = state.networks.map((net) => ({
    id: net.id.trim(),
    name: net.name.trim(),
    technology: net.technology.trim() || null,
    max_bandwidth_mbps: parseOptionalNumber(net.max_bandwidth_mbps),
    domain: net.domain.trim() || fallbackDomain,
  }));

  const powerRails: InitPowerRailInput[] = state.powerRails.map((rail) => ({
    id: rail.id.trim(),
    name: rail.name.trim(),
    voltage_v: parseOptionalNumber(rail.voltage_v) ?? 12,
    max_current_a: parseOptionalNumber(rail.max_current_a),
    max_power_w: parseOptionalNumber(rail.max_power_w),
    domain: rail.domain.trim() || fallbackDomain,
  }));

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
        warning_pct: parseOptionalNumber(state.networkWarnPct),
        error_pct: parseOptionalNumber(state.networkErrPct),
      },
      power: {
        warning_pct: parseOptionalNumber(state.powerWarnPct),
        error_pct: parseOptionalNumber(state.powerErrPct),
      },
      compute: {
        warning_pct: parseOptionalNumber(state.computeWarnPct),
        error_pct: parseOptionalNumber(state.computeErrPct),
      },
    },
    nodes,
    networks,
    power_rails: powerRails,
    companion_files: {
      schemas: state.companionSchemas,
      codeowners: state.companionCodeowners,
      workflows: state.companionWorkflows,
      gitignore: state.companionGitignore,
    },
  };
}
