import type { PagesModelBundle, SearchableEntityKind } from "@arction/ui";
import {
  BUS_NETWORK_TECHNOLOGY_OPTIONS,
  NODE_KIND_OPTIONS,
  type SelectOption,
} from "./communicationCatalog";
import { RoutePathBuilder } from "./RoutePathBuilder";

export type Values = Record<string, string>;
type Option = SelectOption;
export interface Field {
  key: string;
  path: string[];
  label: string;
  type: "text" | "number" | "integer" | "select" | "list";
  editor?: "route_path";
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
export type PowerDrawMetric = "power_w" | "current_a";
export type ModeLimitMetric = "max_current_a" | "max_power_w";

export function powerDrawKey(mode: string, metric: PowerDrawMetric): string {
  return `power_draw.${mode}.${metric}`;
}

export function modeLimitKey(mode: string, metric: ModeLimitMetric): string {
  return `mode_limits.${mode}.${metric}`;
}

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
    ...model.power_modes,
    ...model.budgets.power.power_modes,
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
): Field[] {
  if (!group) return fields;
  const seen = new Set(fields.map((f) => f.key));
  const extra: Field[] = [];
  for (const mode of relevantModes) {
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
      const baselineSet = new Set(parseList(preserved[f.key] ?? ""));
      const extra: Option[] = [];
      for (const item of parseList(values[f.key] ?? "")) {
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
  creating = false,
  initialValues?: Values,
): Field[] {
  const m = bundle.model;
  const nodes = options(m.nodes);
  const functions = options(m.functions);
  const node = (id: string) => m.nodes.find(n => n.id === id);
  const ownership = [select("domain", options(m.domains)), select("owner", options(m.teams))];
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
        name, select("kind", choices(...NODE_KIND_OPTIONS), true),
        ...(values.kind === "switch" ? [select("parent_node", options(m.nodes.filter(n =>
          n.id !== values.id && n.kind !== "switch" && !n.parent_node)))] : []),
        ...ownership, quantity("voltage_v"),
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
        select("topology", creating ? choices("bus") : choices("bus", "switched", "point_to_point")),
        quantity("max_bandwidth_mbps"),
        ...ownership,
        description,
      ];
      break;
    }
    case "PowerRail":
      result = [name, field("voltage_v", "number", { positive: true, required: true }),
        ...capacity, ...ownership, description];
      break;
    case "PowerChannel":
      result = [name, select("source", [...options(m.power_rails), ...nodes], true),
        field("targets", "list", { required: true, options: nodes }),
        quantity("voltage_v"), ...capacity,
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
        field("path", "list", {
          label: "path (ordered Networks / Links)",
          editor: "route_path",
          required: true,
        }),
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
  if (key === "interface") next.domain = model.model.interfaces.find(iface => iface.id === value)?.domain ?? "";
  if (key === "kind" && value !== "switch") next.parent_node = "";
  return next;
}

export function parseList(raw: string): string[] {
  return raw.split(",").map(s => s.trim()).filter(Boolean);
}

export function parseField(field: Field, raw = "") {
  const text = raw.trim();
  if (!text) {
    if (field.required) throw new Error(`'${field.label}' is required.`);
    return undefined;
  }
  if (field.type === "list") {
    const items = parseList(text);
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

export function assertExclusivePowerDraw(
  fields: Field[],
  parsed: Record<string, unknown>,
  mode: string,
): void {
  const filled = fields.filter(
    (f) =>
      f.path[0] === "power_draw" &&
      f.path[1] === mode &&
      parsed[f.key] !== undefined,
  );
  if (filled.length > 1) {
    throw new Error(`Choose either power_w or current_a for ${mode}.`);
  }
}

export function buildEntityPayload(fields: Field[], values: Values): Record<string, unknown> {
  const flat = parseValues(fields, values);
  const powerDrawModes = new Set<string>();
  for (const spec of fields) {
    if (spec.path[0] === "power_draw" && spec.path.length === 3) {
      powerDrawModes.add(spec.path[1]);
    }
  }
  for (const mode of powerDrawModes) {
    assertExclusivePowerDraw(fields, flat, mode);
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

export function Fields({ fields, values, busy, model, onChange }: {
  fields: Field[];
  values: Values;
  busy: boolean;
  model?: PagesModelBundle;
  onChange: (key: string, value: string) => void;
}) {
  return fields.map(({ key, label, type, editor, options, required }) => {
    const value = values[key] ?? "";
    if (editor === "route_path" && model) {
      return (
        <RoutePathBuilder
          key={key}
          model={model}
          label={label}
          value={value}
          busy={busy}
          required={required}
          onChange={(next) => onChange(key, next)}
        />
      );
    }
    const numeric = type === "number" || type === "integer";
    const multiple = type === "list" && !!options;
    return (
      <label key={key} className={`arction-authoring-field${numeric ? " arction-authoring-field--number" : ""}`}>
        <span className={`arction-authoring-field__label arction-mono${required ? " arction-authoring-field__label--required" : ""}`}>{label}</span>
        {options ? (
          <select aria-label={label} disabled={busy} multiple={multiple}
            value={multiple ? parseList(value) : value}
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
