import type { PagesModelBundle, SearchableEntityKind } from "@arction/ui";

export type Values = Record<string, string>;
type Option = { value: string; label: string };
export interface Field {
  key: string;
  path: string[];
  label: string;
  type: "text" | "number" | "integer" | "select" | "list";
  required?: boolean;
  positive?: boolean;
  max?: number;
  options?: Option[];
}

function field(key: string, type: Field["type"] = "text", props: Partial<Field> = {}): Field {
  return { key, path: [key], label: key, type, ...props };
}

function options(items: { id: string; name?: string | null }[]): Option[] {
  return items.map(({ id, name }) => ({ value: id, label: name ? `${name} (${id})` : id }));
}

function choices(...values: string[]): Option[] {
  return values.map(value => ({ value, label: value }));
}

function select(key: string, items: Option[], required = false, label = key): Field {
  return field(key, "select", {
    label, required, options: required ? items : [{ value: "", label: "(none)" }, ...items],
  });
}

function quantity(key: string, positive = true, max?: number): Field {
  return field(key, "number", { positive, max });
}

const name = field("name", "text", { required: true });
const description = field("description");
const capacity = [quantity("max_current_a"), quantity("max_power_w")];
export const BUS_NETWORK_TECHNOLOGY_OPTIONS: ReadonlyArray<Option> = [
  { value: "can_fd", label: "CAN-FD" },
  { value: "can", label: "CAN" },
  { value: "lin", label: "LIN" },
  { value: "flexray", label: "FlexRay" },
];

export const PORT_TECHNOLOGY_OPTIONS: ReadonlyArray<Option> = [
  { value: "ethernet", label: "Ethernet" },
  { value: "can_fd", label: "CAN-FD" },
  { value: "can", label: "CAN" },
  { value: "lin", label: "LIN" },
  { value: "flexray", label: "FlexRay" },
  { value: "gmsl", label: "GMSL SerDes" },
  { value: "lvds", label: "LVDS" },
];

export interface PhyStandard {
  value: string;
  label: string;
  bandwidthMbps: number;
}

export const PORT_PHY_STANDARDS_BY_TECH: Readonly<
  Record<string, ReadonlyArray<PhyStandard>>
> = {
  ethernet: [
    { value: "10BASE-T1S", label: "10BASE-T1S (10 Mbps)", bandwidthMbps: 10 },
    { value: "100BASE-T1", label: "100BASE-T1 (100 Mbps)", bandwidthMbps: 100 },
    { value: "100BASE-TX", label: "100BASE-TX (100 Mbps)", bandwidthMbps: 100 },
    { value: "1000BASE-T1", label: "1000BASE-T1 (1 Gbps)", bandwidthMbps: 1000 },
    { value: "2.5GBASE-T1", label: "2.5GBASE-T1 (2.5 Gbps)", bandwidthMbps: 2500 },
    { value: "5GBASE-T1", label: "5GBASE-T1 (5 Gbps)", bandwidthMbps: 5000 },
    { value: "10GBASE-T1", label: "10GBASE-T1 (10 Gbps)", bandwidthMbps: 10000 },
    { value: "10GBASE-KR", label: "10GBASE-KR (10 Gbps)", bandwidthMbps: 10000 },
    { value: "RGMII", label: "RGMII (1 Gbps)", bandwidthMbps: 1000 },
    { value: "SGMII", label: "SGMII (1 Gbps)", bandwidthMbps: 1000 },
    { value: "XFI", label: "XFI (10 Gbps)", bandwidthMbps: 10000 },
  ],
  can_fd: [
    { value: "CAN-FD-2M", label: "CAN-FD 2M (2 Mbps)", bandwidthMbps: 2 },
    { value: "CAN-FD-5M", label: "CAN-FD 5M (5 Mbps)", bandwidthMbps: 5 },
    { value: "CAN-FD-8M", label: "CAN-FD 8M (8 Mbps)", bandwidthMbps: 8 },
  ],
  can: [
    { value: "HS-CAN-500k", label: "HS-CAN 500k (0.5 Mbps)", bandwidthMbps: 0.5 },
    { value: "HS-CAN-1M", label: "HS-CAN 1M (1 Mbps)", bandwidthMbps: 1 },
    { value: "LS-CAN-125k", label: "LS-CAN 125k (0.125 Mbps)", bandwidthMbps: 0.125 },
  ],
  lin: [
    { value: "LIN-2.1", label: "LIN 2.1 (19.2 kbps)", bandwidthMbps: 0.0192 },
    { value: "LIN-2.2", label: "LIN 2.2 (20 kbps)", bandwidthMbps: 0.02 },
  ],
  flexray: [
    { value: "FlexRay-10M", label: "FlexRay 10M (10 Mbps)", bandwidthMbps: 10 },
    { value: "FlexRay-5M", label: "FlexRay 5M (5 Mbps)", bandwidthMbps: 5 },
  ],
  gmsl: [
    { value: "GMSL1", label: "GMSL1 (3 Gbps)", bandwidthMbps: 3000 },
    { value: "GMSL2", label: "GMSL2 (6 Gbps)", bandwidthMbps: 6000 },
    { value: "GMSL3", label: "GMSL3 (12 Gbps)", bandwidthMbps: 12000 },
  ],
  lvds: [
    { value: "LVDS-1.5G", label: "LVDS 1.5G (1.5 Gbps)", bandwidthMbps: 1500 },
    { value: "LVDS-3G", label: "LVDS 3G (3 Gbps)", bandwidthMbps: 3000 },
    { value: "FPD-Link-III", label: "FPD-Link III (4 Gbps)", bandwidthMbps: 4000 },
    { value: "FPD-Link-IV", label: "FPD-Link IV (7.5 Gbps)", bandwidthMbps: 7500 },
  ],
};

const ALL_PHY_STANDARDS: ReadonlyArray<PhyStandard> = Object.values(
  PORT_PHY_STANDARDS_BY_TECH,
).flat();

const PHY_BANDWIDTH_LOOKUP = new Map<string, number>(
  ALL_PHY_STANDARDS.map((std) => [std.value, std.bandwidthMbps]),
);

export function phyStandardsForTechnology(
  technology?: string,
): ReadonlyArray<PhyStandard> {
  const key = (technology ?? "").trim().toLowerCase();
  if (!key) return ALL_PHY_STANDARDS;
  return PORT_PHY_STANDARDS_BY_TECH[key] ?? ALL_PHY_STANDARDS;
}

export function defaultBandwidthForPhy(phy?: string): number | undefined {
  const key = (phy ?? "").trim();
  if (!key) return undefined;
  return PHY_BANDWIDTH_LOOKUP.get(key);
}

export const rateKeys = {
  signal: ["payload_bytes", "rate_hz", "overhead_factor", "bandwidth_mbps"],
  service: ["avg_mbps", "peak_mbps"],
};

function compute(group: string) {
  return ["cpu_cores", "ram_mb", "flash_mb", "npu_tops"].map(key =>
    field(`${group}.${key}`, "number", { path: [group, key], label: key }));
}

function perMode(group: string, mode: string, keys: string[]) {
  return keys.map(key => field(`${group}.${mode}.${key}`, "number", {
    path: [group, mode, key], label: `${key} (${mode})`,
  }));
}

export type ModeFieldGroup = "power_draw" | "mode_limits";

export function perModeFields(group: ModeFieldGroup, mode: string): Field[] {
  const keys = group === "power_draw" ? ["power_w", "current_a"] : ["max_current_a", "max_power_w"];
  return perMode(group, mode, keys);
}

export function modeGroupForKind(kind: SearchableEntityKind): ModeFieldGroup | null {
  if (kind === "Node") return "power_draw";
  if (kind === "PowerRail" || kind === "PowerChannel") return "mode_limits";
  return null;
}

export function collectRelevantModes(
  group: ModeFieldGroup,
  model: PagesModelBundle,
  activePowerMode: string,
  initial: Values,
  values: Values,
): string[] {
  const modes = new Set<string>([
    ...model.budgets.power.power_modes,
    ...model.power_modes,
    activePowerMode,
  ]);
  const prefix = `${group}.`;
  for (const source of [initial, values]) {
    for (const key of Object.keys(source)) {
      if (!key.startsWith(prefix)) continue;
      const rest = key.slice(prefix.length);
      const dot = rest.indexOf(".");
      if (dot > 0) modes.add(rest.slice(0, dot));
    }
  }
  return Array.from(modes).filter(Boolean);
}

export function trackableFieldsFor(
  fields: Field[],
  group: ModeFieldGroup | null,
  relevantModes: string[],
  activePowerMode: string,
): Field[] {
  if (!group) return fields;
  const seen = new Set(fields.map((f) => f.key));
  const extra: Field[] = [];
  for (const mode of relevantModes) {
    if (mode === activePowerMode) continue;
    for (const mf of perModeFields(group, mode)) {
      if (!seen.has(mf.key)) {
        seen.add(mf.key);
        extra.push(mf);
      }
    }
  }
  return [...fields, ...extra];
}

function preserveDanglingSelectOptions(
  fields: Field[],
  values: Values,
  initialValues?: Values,
): Field[] {
  const preserved = initialValues ?? values;
  return fields.map((f) => {
    if (!f.options) return f;
    if (f.type === "select") {
      const current = (values[f.key] ?? "").trim();
      const baseline = (preserved[f.key] ?? "").trim();
      if (current && current === baseline && !f.options.some((o) => o.value === current)) {
        return {
          ...f,
          options: [...f.options, { value: current, label: `${current} (missing)` }],
        };
      }
      return f;
    }
    if (f.type === "list") {
      const baselineSet = new Set(list(preserved[f.key] ?? ""));
      const extra: Option[] = [];
      for (const item of list(values[f.key] ?? "")) {
        if (
          baselineSet.has(item) &&
          !f.options.some((o) => o.value === item) &&
          !extra.some((o) => o.value === item)
        ) {
          extra.push({ value: item, label: `${item} (missing)` });
        }
      }
      return extra.length ? { ...f, options: [...f.options, ...extra] } : f;
    }
    return f;
  });
}

export function fieldsFor(
  kind: SearchableEntityKind,
  bundle: PagesModelBundle,
  values: Values,
  mode: string,
  creating = false,
  initialValues?: Values,
): Field[] {
  const m = bundle.model;
  const nodes = options(m.nodes);
  const functions = options(m.functions);
  const node = (id: string) => m.nodes.find(n => n.id === id);
  const ownership = [select("domain", options(m.domains)), select("owner", options(m.teams))];
  const limits = perModeFields("mode_limits", mode);
  let result: Field[];
  switch (kind) {
    case "Team":
      result = [name, field("github_team"), field("email"), description];
      break;
    case "Domain":
      result = [name, select("default_owner", options(m.teams)), description];
      break;
    case "LogicalFunction":
      result = [name, ...ownership, ...compute("compute_demand"), description];
      break;
    case "ComputePartition":
      result = [name, ...compute("compute_capacity"), description];
      break;
    case "Node":
      result = [
        name, select("kind", choices("central_compute", "zone_controller", "ecu",
          "gateway", "switch", "sensor", "actuator", "pdu"), true),
        ...(values.kind === "switch" ? [select("parent_node", options(m.nodes.filter(n =>
          n.id !== values.id && n.kind !== "switch" && !n.parent_node)))] : []),
        ...ownership, quantity("voltage_v"),
        ...perModeFields("power_draw", mode),
        ...compute("compute_capacity"), description,
      ];
      break;
    case "Network": {
      const currentTech = (values.technology ?? "").trim();
      const techOptions: Option[] =
        !creating &&
        currentTech &&
        !BUS_NETWORK_TECHNOLOGY_OPTIONS.some((o) => o.value === currentTech)
          ? [...BUS_NETWORK_TECHNOLOGY_OPTIONS, { value: currentTech, label: currentTech }]
          : [...BUS_NETWORK_TECHNOLOGY_OPTIONS];
      result = [
        name,
        select("technology", techOptions),
        select("topology", choices("bus", "switched", "point_to_point")),
        quantity("max_bandwidth_mbps"),
        ...ownership,
        description,
      ];
      break;
    }
    case "PowerRail":
      result = [name, field("voltage_v", "number", { positive: true, required: true }),
        ...capacity, ...limits, ...ownership, description];
      break;
    case "PowerChannel":
      result = [name, select("source", [...options(m.power_rails), ...nodes], true),
        field("targets", "list", { required: true, options: nodes }),
        quantity("voltage_v"), ...capacity, ...(creating ? [] : limits),
        quantity("efficiency", true, 1), quantity("share_ratio", false, 1),
        ...ownership, description];
      break;
    case "Link":
      result = [
        name, select("from_node", nodes, true),
        select("from_port", options(node(values.from_node)?.ports ?? [])),
        select("to_node", nodes),
        select("to_port", options(node(values.to_node)?.ports ?? [])),
        select("network", options(m.networks)), quantity("max_bandwidth_mbps"),
        ...ownership, description,
      ];
      break;
    case "Interface":
      result = [
        name, select("kind", choices("service", "signal"), true),
        select("producer", functions),
        field("consumers", "list", { options: functions }),
        ...rateKeys[values.kind === "signal" ? "signal" : "service"].map(key =>
          key === "payload_bytes" ? field(key, "integer") : quantity(key, key === "overhead_factor")),
        ...ownership, description,
      ];
      break;
    case "FunctionAllocation":
      result = [
        select("function", functions, true, creating ? "LogicalFunction" : "function"),
        select("node", nodes, true, creating ? "Target Node" : "node"),
        select("partition", options(node(values.node)?.partitions ?? []), false,
          creating ? "ComputePartition" : "partition"), ...ownership,
      ];
      break;
    case "InterfaceRoute":
      result = [select("interface", options(m.interfaces), true),
        field("path", "list", { label: "path (ordered Network/Link IDs, comma-separated)", required: true }),
        ...ownership];
      break;
  }
  return creating ? result : preserveDanglingSelectOptions(result, values, initialValues);
}

export function changeValue(values: Values, key: string, value: string, model: PagesModelBundle): Values {
  const next = { ...values, [key]: value };
  if (key === "node") next.partition = "";
  if (key === "from_node") next.from_port = "";
  if (key === "to_node") next.to_port = "";
  if (key === "function") next.domain = model.model.functions.find(fn => fn.id === value)?.domain ?? "";
  if (key === "kind" && value !== "switch") next.parent_node = "";
  return next;
}

function list(raw: string) {
  return raw.split(",").map(s => s.trim()).filter(Boolean);
}

export function parseField(field: Field, raw = "") {
  const text = raw.trim();
  if (!text) {
    if (field.required) throw new Error(`'${field.label}' is required.`);
    return undefined;
  }
  if (field.type === "list") {
    const items = list(text);
    if (!items.length && field.required) throw new Error(`'${field.label}' requires at least one item.`);
    return items;
  }
  if (field.type === "select" && !field.options?.some(o => o.value === text)) {
    throw new Error(`Choose a valid '${field.label}'.`);
  }
  if (field.type !== "number" && field.type !== "integer") return text;
  const n = Number(text);
  if (!Number.isFinite(n) || (field.type === "integer" && !Number.isSafeInteger(n))) {
    throw new Error(`'${field.label}' must be a valid ${field.type}.`);
  }
  if (field.positive ? n <= 0 : n < 0) throw new Error(`'${field.label}' must be ${field.positive ? ">" : ">="} 0.`);
  if (field.max !== undefined && n > field.max) throw new Error(`'${field.label}' must be <= ${field.max}.`);
  return n;
}

export function parseValues(fields: Field[], values: Values): Record<string, unknown> {
  const parsed: Record<string, unknown> = {};
  for (const spec of fields) {
    const value = parseField(spec, values[spec.key]);
    if (value !== undefined) parsed[spec.key] = value;
  }
  if (parsed.from_node) {
    if (!parsed.to_node && !parsed.network) throw new Error("Specify 'to_node' or 'network'.");
    if (parsed.from_node === parsed.to_node) throw new Error("A Link cannot connect a Node to itself.");
  }
  if (parsed.source && Array.isArray(parsed.targets) && parsed.targets.includes(parsed.source)) {
    throw new Error("A PowerChannel cannot supply its own source.");
  }
  return parsed;
}

export function buildEntityPayload(fields: Field[], values: Values): Record<string, unknown> {
  const flat = parseValues(fields, values);
  const powerDrawModes = new Map<string, string[]>();
  for (const spec of fields) {
    if (flat[spec.key] === undefined) continue;
    if (spec.path[0] === "power_draw" && spec.path.length === 3) {
      const mode = spec.path[1];
      const existing = powerDrawModes.get(mode) ?? [];
      existing.push(spec.path[2]);
      powerDrawModes.set(mode, existing);
    }
  }
  for (const [mode, keys] of powerDrawModes) {
    if (keys.length > 1) {
      throw new Error(`Choose either power_w or current_a for ${mode}.`);
    }
  }

  const payload: Record<string, unknown> = {};
  for (const spec of fields) {
    const value = flat[spec.key];
    if (value === undefined) continue;
    let cursor = payload;
    for (let i = 0; i < spec.path.length - 1; i += 1) {
      const segment = spec.path[i];
      if (!cursor[segment] || typeof cursor[segment] !== "object") {
        cursor[segment] = {};
      }
      cursor = cursor[segment] as Record<string, unknown>;
    }
    cursor[spec.path[spec.path.length - 1]] = value;
  }
  return payload;
}

export function Fields({ fields, values, busy, onChange }: {
  fields: Field[];
  values: Values;
  busy: boolean;
  onChange: (key: string, value: string) => void;
}) {
  return fields.map(({ key, label, type, options, required }) => {
    const numeric = type === "number" || type === "integer";
    const multiple = type === "list" && !!options;
    const value = values[key] ?? "";
    return (
      <label key={key} className={`arction-authoring-field${numeric ? " arction-authoring-field--number" : ""}`}>
        <span className={`arction-authoring-field__label arction-mono${required ? " arction-authoring-field__label--required" : ""}`}>{label}</span>
        {options ? (
          <select aria-label={label} disabled={busy} multiple={multiple}
            value={multiple ? list(value) : value}
            onChange={e => onChange(key, multiple
              ? Array.from(e.currentTarget.selectedOptions, opt => opt.value).join(", ")
              : e.currentTarget.value)}>
            {options.map(opt => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
          </select>
        ) : (
          <input aria-label={label} disabled={busy} type={numeric ? "number" : "text"}
            step={type === "integer" ? "1" : "any"} value={value}
            onChange={e => onChange(key, e.currentTarget.value)} />
        )}
      </label>
    );
  });
}
