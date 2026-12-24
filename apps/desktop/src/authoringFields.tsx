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

export function fieldsFor(
  kind: SearchableEntityKind,
  bundle: PagesModelBundle,
  values: Values,
  mode: string,
  creating = false,
): Field[] {
  const m = bundle.model;
  const nodes = options(m.nodes);
  const functions = options(m.functions);
  const node = (id: string) => m.nodes.find(n => n.id === id);
  const ownership = [select("domain", options(m.domains)), select("owner", options(m.teams))];
  const limits = perMode("mode_limits", mode, ["max_current_a", "max_power_w"]);
  switch (kind) {
    case "Team":
      return [name, field("github_team"), field("email"), description];
    case "Domain":
      return [name, select("default_owner", options(m.teams)), description];
    case "LogicalFunction":
      return [name, ...ownership, ...compute("compute_demand"), description];
    case "ComputePartition":
      return [name, ...compute("compute_capacity"), description];
    case "Node":
      return [
        name, select("kind", choices("central_compute", "zone_controller", "ecu",
          "gateway", "switch", "sensor", "actuator", "pdu"), true),
        ...(values.kind === "switch" ? [select("parent_node", options(m.nodes.filter(n =>
          n.id !== values.id && n.kind !== "switch" && !n.parent_node)))] : []),
        ...ownership, quantity("voltage_v"),
        ...perMode("power_draw", mode, ["power_w", "current_a"]),
        ...compute("compute_capacity"), description,
      ];
    case "Network":
      return [name, field("technology"), select("topology", choices("bus", "switched", "point_to_point")),
        quantity("max_bandwidth_mbps"), ...ownership, description];
    case "PowerRail":
      return [name, field("voltage_v", "number", { positive: true, required: true }),
        ...capacity, ...limits, ...ownership, description];
    case "PowerChannel":
      return [name, select("source", [...options(m.power_rails), ...nodes], true),
        field("targets", "list", { required: true, options: nodes }),
        quantity("voltage_v"), ...capacity, ...(creating ? [] : limits),
        quantity("efficiency", true, 1), quantity("share_ratio", true, 1),
        ...ownership, description];
    case "Link":
      return [
        name, select("from_node", nodes, true),
        select("from_port", options(node(values.from_node)?.ports ?? [])),
        select("to_node", nodes),
        select("to_port", options(node(values.to_node)?.ports ?? [])),
        select("network", options(m.networks)), quantity("max_bandwidth_mbps"),
        ...ownership, description,
      ];
    case "Interface":
      return [
        name, select("kind", choices("service", "signal"), true),
        select("producer", functions),
        field("consumers", "list", { options: functions }),
        ...rateKeys[values.kind === "signal" ? "signal" : "service"].map(key =>
          key === "payload_bytes" ? field(key, "integer") : quantity(key, key === "overhead_factor")),
        ...ownership, description,
      ];
    case "FunctionAllocation":
      return [
        select("function", functions, true, creating ? "LogicalFunction" : "function"),
        select("node", nodes, true, creating ? "Target Node" : "node"),
        select("partition", options(node(values.node)?.partitions ?? []), false,
          creating ? "ComputePartition" : "partition"), ...ownership,
      ];
    case "InterfaceRoute":
      return [select("interface", options(m.interfaces), true),
        field("path", "list", { label: "path (ordered Network/Link IDs, comma-separated)", required: true }),
        ...ownership];
  }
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
