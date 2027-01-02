import { FrerFields, parseFrer } from "./FrerFields";
import { ScheduleSlots, parseSlots } from "./ScheduleSlots";
import type { AddressingLiveHints } from "./addressingHints";
import {
  SocketConsumersField,
  SocketProviderField,
  computeSocketLiveHints,
  parseSocketConsumers,
  parseSocketEndpoint,
  socketPortPermissions,
} from "./SocketEndpoints";
import {
  DdsConfigField,
  ServiceConsumersField,
  ServiceProviderField,
  SomeIpConfigField,
  computeServiceBindingLiveHints,
  encodeDdsConfig,
  encodeSomeIpConfig,
  parseDdsConfig,
  parseServiceConsumers,
  parseServiceEndpoint,
  parseSomeIpConfig,
  stripConsumersDraftMajorVersion,
  stripEndpointDraftMajorVersion,
} from "./ServiceBindingFields";
import {
  DataElementFields,
  SignalMappingFields,
  hasPackingRows,
  parseDataElements,
  parseSignalMappings,
} from "./PackingFields";
import { ProtocolFields, parseProtocol } from "./ProtocolFields";
import { NodeDiagnosticsField } from "./NodeDiagnosticsField";
import {
  computeDiagnosticRouteLiveHints,
  computeNodeDiagnosticsLiveHints,
  parseNodeDiagnostics,
  type DiagnosticsLiveHints,
} from "./diagnosticsHints";
import { endpoints, prefillRoute, routeLabels } from "./routePlanner";
import { useId, useState } from "react";
import {
  CAN_CLASSIC_MAX_LENGTH_BYTES,
  formatVlanWithSubnet,
  isEthernetNetwork,
  isFrameBusNetwork,
  isLinBusNetwork,
  isValidCanLength,
  supportsV2Packing,
  type PagesModelBundle,
  type SearchableEntityKind,
} from "@arction/ui";
import {
  BUS_NETWORK_TECHNOLOGY_OPTIONS,
  NODE_KIND_OPTIONS,
  type SelectOption,
} from "./communicationCatalog";
import { linkNetwork, portOccupancy, withLinkBandwidth } from "./linkPorts";
import { defaultPartitionId } from "./partitionHelpers";
import { DiagnosticRoutePathBuilder, RedundantPaths, RoutePathBuilder } from "./RoutePathBuilder";

export type Values = Record<string, string> & { bandwidthMode?: "auto" | "manual" };
type Option = SelectOption;
export interface Field {
  key: string;
  path: string[];
  removePath?: string[];
  label: string;
  yamlKey?: string;
  type: "text" | "number" | "integer" | "select" | "list";
  scope?: "network" | "port" | "link";
  networkId?: string;
  error?: string;
  liveHints?: AddressingLiveHints;
  diagHints?: DiagnosticsLiveHints;
  editor?:
    | "slots"
    | "data_elements"
    | "mappings"
    | "protocol"
    | "tsn_stream"
    | "frer"
    | "redundant_paths"
    | "route_path"
    | "diagnostic_route_path"
    | "signal_mode"
    | "socket_provider"
    | "socket_consumers"
    | "service_provider"
    | "service_consumers"
    | "someip_config"
    | "dds_config"
    | "node_diagnostics";
  single?: boolean;
  hint?: string;
  required?: boolean;
  positive?: boolean;
  max?: number;
  options?: Option[];
}

const HUMAN_FIELD_LABELS: Readonly<Record<string, string>> = {
  id: "ID",
  name: "Name",
  length_kind: "Length kind",
  length_bytes: "Length (bytes)",
  max_length_bytes: "Maximum length (bytes)",
  description: "Description",
  github_team: "GitHub Team",
  email: "Email",
  default_owner: "Default Owner",
  domain: "Domain",
  owner: "Owner",
  kind: "Kind",
  parent_node: "Parent Node",
  voltage_v: "Voltage (V)",
  cpu_cores: "CPU (cores)",
  ram_mb: "RAM (MB)",
  flash_mb: "Flash (MB)",
  npu_tops: "NPU (TOPS)",
  technology: "Technology",
  topology: "Topology",
  max_bandwidth_mbps: "Max Bandwidth (Mbps)",
  max_current_a: "Max Current (A)",
  max_power_w: "Max Power (W)",
  power_w: "Power (W)",
  current_a: "Current (A)",
  source: "Source",
  targets: "Targets",
  efficiency: "Efficiency",
  share_ratio: "Share Ratio",
  from_node: "From Node",
  from_port: "From Port",
  to_node: "To Node",
  to_port: "To Port",
  network: "Network",
  producer: "Producer",
  consumers: "Consumers",
  payload_bytes: "Payload (bytes)",
  rate_hz: "Rate (Hz)",
  overhead_factor: "Overhead Factor",
  bandwidth_mbps: "Bandwidth (Mbps)",
  avg_mbps: "Average Bandwidth (Mbps)",
  peak_mbps: "Peak Bandwidth (Mbps)",
  function: "LogicalFunction",
  node: "Target Node",
  partition: "ComputePartition",
  interface: "Interface",
  path: "Route Path (ordered Networks / Links)",
  protocol: "Protocol",
  vlan_id: "VLAN ID",
  priority: "Priority (PCP)",
  pdus: "PDUs",
  provider: "Provider Endpoint",
  role: "TCP Role",
  connection: "TCP Connection",
};

export function humanLabelForKey(key: string): string {
  return HUMAN_FIELD_LABELS[key] ?? key;
}

function field(key: string, type: Field["type"] = "text", props: Partial<Field> = {}): Field {
  const path = props.path ?? [key];
  const leaf = path[path.length - 1];
  return {
    key,
    path,
    label: props.label ?? humanLabelForKey(leaf),
    yamlKey: props.yamlKey ?? leaf,
    type,
    ...props,
  };
}

function options(items: { id: string; name?: string | null }[]): Option[] {
  return items.map(({ id, name }) => ({ value: id, label: name ? `${name} (${id})` : id }));
}

function choices(...values: string[]): Option[] {
  return values.map(value => ({ value, label: value }));
}

function select(
  key: string,
  items: Option[],
  required = false,
  label?: string,
  emptyLabel = "(none)",
  extra?: Partial<Field>,
): Field {
  return field(key, "select", {
    label: label ?? humanLabelForKey(key),
    required,
    options: required ? items : [{ value: "", label: emptyLabel }, ...items],
    ...extra,
  });
}

function quantity(key: string, positive = true, max?: number): Field {
  return field(key, "number", { positive, max });
}

const name = field("name", "text", { required: true });
const description = field("description");
const capacity = [quantity("max_current_a"), quantity("max_power_w")];

const payloadRates = [
  field("payload_bytes", "integer"), quantity("rate_hz", false), quantity("overhead_factor", false),
];
const serviceRates = [quantity("avg_mbps", false), quantity("peak_mbps", false)];
const bandwidth = quantity("bandwidth_mbps", false);
export const rateKeys = [...payloadRates, ...serviceRates, bandwidth].map(f => f.key);

export function signalMode(values: Values) {
  return values.signalMode ?? (values.bandwidth_mbps ? "explicit" : "payload");
}

function interfaceRates(values: Values, v2: boolean): Field[] {
  if (values.kind !== "signal") return [
    ...serviceRates,
    { ...bandwidth, hint: "Use instead of average and peak rates." },
  ];
  const rates = signalMode(values) === "explicit" ? [bandwidth] :
    v2 && signalMode(values) === "media" ? serviceRates.map(f => ({...f, required:true})) : payloadRates;
  return [field("signalMode", "text", { editor: "signal_mode" }), ...rates];
}

function compute(group: string) {
  return ["cpu_cores", "ram_mb", "flash_mb", "npu_tops"].map(key =>
    field(`${group}.${key}`, "number", {
      path: [group, key],
      label: humanLabelForKey(key),
      yamlKey: key,
    }));
}

function perMode(group: string, mode: string, keys: string[]) {
  return keys.map(key => field(`${group}.${mode}.${key}`, "number", {
    path: [group, mode, key],
    label: `${humanLabelForKey(key)} [${mode}]`,
    yamlKey: key,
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
          !(f.key === "targets" && item === values.source) &&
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

export function protocolFields(technology = "", scope: Field["scope"] = "network"): Field[] {
  const key = /^can[_-]?fd$/i.test(technology) ? "can_fd" : /ethernet|^eth$/i.test(technology) ? "ethernet" : "";
  return key ? [field(key,"text",{editor:"protocol",scope})] : [];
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
  const ports = (id: string) => options(node(id)?.ports ?? []).map(opt => ({
    ...opt, label: `${opt.label} [${portOccupancy(bundle, id, opt.value)}]`,
  }));
  const selectedDomain = values.domain
    ? m.domains.find((d) => d.id === values.domain)
    : undefined;
  const ownerEmptyLabel = selectedDomain?.default_owner
    ? `(inherit: ${selectedDomain.id} → ${selectedDomain.default_owner})`
    : "(none)";
  const ownership = [
    select("domain", options(m.domains)),
    select("owner", options(m.teams), false, undefined, ownerEmptyLabel),
  ];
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
    case "Node": {
      const v2 = supportsV2Packing(bundle.schema_version);
      const diagHints = v2
        ? computeNodeDiagnosticsLiveHints(bundle, values, creating)
        : { errors: [], warnings: [] };
      result = [
        name, select("kind", choices(...NODE_KIND_OPTIONS), true),
        ...(values.kind === "switch" ? [select("parent_node", options(m.nodes.filter(n =>
          n.id !== values.id && n.kind !== "switch" && !n.parent_node)))] : []),
        ...ownership, quantity("voltage_v"),
        ...compute("compute_capacity"),
        ...(v2
          ? [
              field("diagnostics", "text", {
                editor: "node_diagnostics",
                label: "Vehicle Diagnostics",
                error: diagHints.errors[0],
                diagHints,
              }),
            ]
          : []),
        description,
      ];
      break;
    }
    case "Network": {
      const currentTech = (values.technology ?? "").trim();
      const techOptions: Option[] =
        !creating &&
        currentTech &&
        !BUS_NETWORK_TECHNOLOGY_OPTIONS.some((o) => o.value === currentTech)
          ? [...BUS_NETWORK_TECHNOLOGY_OPTIONS, { value: currentTech, label: currentTech }]
          : [...BUS_NETWORK_TECHNOLOGY_OPTIONS, {value:"ethernet", label:"Ethernet"}];
      result = [
        name,
        select("technology", techOptions),
        select("topology", creating ? currentTech === "ethernet" ? choices("switched") : choices("bus") : choices("bus", "switched", "point_to_point")),
        quantity("max_bandwidth_mbps"),
        ...protocolFields(currentTech),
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
        field("targets", "list", { required: true, options: nodes.filter(n => n.value !== values.source) }),
        quantity("voltage_v"), ...capacity,
        { ...quantity("efficiency", true, 1), hint: "Cross-voltage conversion: enter output/input power, e.g. 0.9 for 90%." },
        { ...quantity("share_ratio", false, 1), hint: "N-1: use 1 for full load, 0 for cold standby." },
        ...ownership, description];
      break;
    case "Link": {
      const { inherited, effective, error } = linkNetwork(bundle, values);
      const technology = m.networks.find(n => n.id === effective)?.technology ?? "ethernet";
      result = [
        name, select("from_node", nodes, true),
        select("from_port", ports(values.from_node)),
        select("to_node", nodes),
        select("to_port", ports(values.to_node)),
        { ...select("network", options(m.networks), false, undefined,
          inherited ? "(inherit: " + inherited + ")" : "(none)"), error },
        quantity("max_bandwidth_mbps", false),
        ...protocolFields(technology, "link").filter(f => f.key === "ethernet")
          .map(f => ({ ...f, networkId: effective })),
        ...ownership, description,
      ];
      break;
    }
    case "DataElement":
      result = [field("data_elements", "text", { editor: "data_elements", single: true })];
      break;
    case "ScheduleTable":
      result = [
        name,
        select("network", options(m.networks.filter(isLinBusNetwork)), true),
        field("slots", "text", { editor: "slots", required: true }),
        select("owner", options(m.teams), false, "Owner", "(inherit network domain)"),
      ];
      break;
    case "SocketConnection": {
      const ethNetworks = m.networks.filter(isEthernetNetwork);
      const selectedNet = values.network
        ? ethNetworks.find((n) => n.id === values.network)
        : undefined;
      const vlanChoices = selectedNet?.ethernet?.vlans.map((v) => ({
        value: String(v.id),
        label: formatVlanWithSubnet(v, v.id),
      }));
      const liveHints = computeSocketLiveHints(bundle, values, creating);
      result = [
        name,
        select("protocol", choices("udp", "tcp"), true, "Protocol"),
        select("network", options(ethNetworks), false, "Ethernet Network", "(optional)"),
        vlanChoices && vlanChoices.length > 0
          ? select("vlan_id", vlanChoices, false, "VLAN", "(none)")
          : field("vlan_id", "integer", { positive: true, max: 4094, label: "VLAN ID" }),
        field("priority", "integer", { max: 7, label: "Priority (PCP)" }),
        field("pdus", "list", { required: true, options: options(m.pdus ?? []), label: "PDUs" }),
        field("provider", "text", {
          editor: "socket_provider",
          required: true,
          error: liveHints.errors[0],
          liveHints,
        }),
        field("consumers", "text", { editor: "socket_consumers", required: true }),
        ...(values.protocol === "tcp"
          ? [
              select("tcp.role", choices("server", "client"), false, "TCP Role", "(default: server)"),
              select("tcp.connection", choices("persistent", "per_request"), false, "TCP Connection", "(none)"),
              field("tcp.overhead_factor", "number", {
                label: "TCP Overhead Factor",
                yamlKey: "overhead_factor",
                hint: "Optional multiplier (>= 1.0) overriding the default MSS + delayed-ACK overhead estimate.",
              }),
            ].map((f) => ({
              ...f,
              path: f.key.split("."),
            }))
          : []),
        select("owner", options(m.teams), false, "Owner", "(inherit network / PDU domain)"),
      ];
      break;
    }
    case "ServiceBinding": {
      const ethNetworks = m.networks.filter(isEthernetNetwork);
      const selectedNet = values.network
        ? ethNetworks.find((n) => n.id === values.network)
        : undefined;
      const vlanChoices = selectedNet?.ethernet?.vlans.map((v) => ({
        value: String(v.id),
        label: formatVlanWithSubnet(v, v.id),
      }));
      const serviceInterfaces = m.interfaces.filter((i) => i.kind === "service");
      const liveHints = computeServiceBindingLiveHints(bundle, values, creating);
      result = [
        name,
        select("interface", options(serviceInterfaces), true, "Service Interface"),
        select("protocol", choices("someip", "dds"), true, "Middleware Protocol"),
        select("network", options(ethNetworks), false, "Ethernet Network", "(optional)"),
        vlanChoices && vlanChoices.length > 0
          ? select("vlan_id", vlanChoices, false, "VLAN", "(none)")
          : field("vlan_id", "integer", { positive: true, max: 4094, label: "VLAN ID" }),
        field("priority", "integer", { max: 7, label: "Priority (PCP)" }),
        field("provider", "text", {
          editor: "service_provider",
          required: true,
          error: liveHints.errors[0],
          liveHints,
        }),
        field("consumers", "text", { editor: "service_consumers", required: true }),
        ...(values.protocol === "dds"
          ? [field("dds", "text", { editor: "dds_config", required: true })]
          : [field("someip", "text", { editor: "someip_config", required: true })]),
        select("owner", options(m.teams), false, "Owner", "(inherit producer domain)"),
      ];
      break;
    }
    case "Frame": {
      const networks = m.networks.filter(isFrameBusNetwork);
      const lin = isLinBusNetwork(networks.find(n => n.id === values.network));
      const fd = !lin && values.fd === "true";
      const key = lin ? "frame_id" : "can_id";
      const conflict = m.frames?.find(f => f.network === values.network && (creating || f.id !== values.id)
        && values[key] && ("can_id" in f ? f.can_id : f.frame_id) === Number(values[key]));
      const parsedLen = values.length_bytes?.trim() ? Number(values.length_bytes) : undefined;
      const dlcError =
        !lin &&
        parsedLen !== undefined &&
        Number.isSafeInteger(parsedLen) &&
        parsedLen > 0 &&
        !isValidCanLength(parsedLen, fd)
          ? fd
            ? "CAN-FD length must be a valid DLC (1–8, 12, 16, 20, 24, 32, 48, or 64 bytes)."
            : "Classic CAN length must be 1–8 bytes."
          : undefined;
      const brsError = !lin && !fd && values.brs === "true"
        ? "BRS requires CAN FD to be enabled."
        : undefined;
      result = [
        name, select("network", options(networks), true),
        select("pdu", options(m.pdus?.filter(p => p.length_kind === "fixed") ?? []), true, "PDU"),
        field("length_bytes", "integer", {
          required: true,
          positive: true,
          max: lin || !fd ? CAN_CLASSIC_MAX_LENGTH_BYTES : 64,
          error: dlcError,
        }),
        field(key,"integer",{label:lin ? "LIN ID" : "CAN ID", required:true,
          max:lin ? 63 : values.id_format === "extended" ? 0x1fffffff : 0x7ff,
          error:conflict && `ID already used by ${conflict.id} on ${conflict.network}.`}),
      ];
      if (lin) result.push(select("publisher",nodes,true,"Publisher"));
      else result.push(
        select("id_format", choices("standard","extended"),true,"ID format"),
        select("fd", choices("true","false"),true,"CAN FD"),
        select("brs", fd ? choices("true", "false") : choices("false"), true, "BRS", undefined, {
          error: brsError,
        }),
        select("send_type", choices("cyclic","event","mixed"),true,"Send type"),
        field("cycle_ms","number",{label:"Cycle (ms)",positive:true,required:values.send_type !== "event"}),
        select("transmitter",nodes,true,"Transmitter"),
      );
      result.push(select("owner", options(m.teams), false, "Owner", "(inherit network domain)"));
      break;
    }
    case "PDU":
      result = [
        name, select("length_kind", choices("fixed", "variable"), true),
        field(values.length_kind === "variable" ? "max_length_bytes" : "length_bytes", "integer", {positive:true, required:true}),
        field("e2e.reserved_bits", "integer", {label:"E2E reserved bits", path:["e2e","reserved_bits"], removePath:["e2e"]}),
        field("secoc.reserved_bits", "integer", {label:"SecOC reserved bits", path:["secoc","reserved_bits"], removePath:["secoc"]}),
        field("mappings", "text", {editor:"mappings"}),
        select("owner", options(m.teams), false, "Owner", "(inherit producer domain)"),
      ];
      break;
    case "Interface": {
      const v2 = supportsV2Packing(bundle.schema_version);
      result = [
        name, select("kind", choices("service", "signal"), true),
        select("producer", functions),
        field("consumers", "list", { options: functions }),
        ...interfaceRates(values, v2),
        ...(values.kind === "signal" && v2 ?
          [field("data_elements", "text", {editor:"data_elements"})] : []),
        ...(v2 ? [field("tsn_stream","text",{editor:"tsn_stream"})] : []),
        field("max_latency_ms", "number", { positive:true, label:"Maximum latency (ms)", hint:"Declarative constraint only · no timing simulation" }),
        field("vlan_id","integer",{ positive:true, max:4094, label:"VLAN ID" }),
        field("priority","integer",{ max:7, label:"Priority (PCP)" }),
        ...ownership, description,
      ];
      break;
    }
    case "FunctionAllocation":
      result = [
        select("function", functions, true),
        select("node", nodes, true),
        select("partition", options(node(values.node)?.partitions ?? []), !!node(values.node)?.partitions.length),
        ...ownership,
      ];
      break;
    case "InterfaceRoute":
      result = [select("interface", options(m.interfaces), true),
        field("path", "list", {
          editor: "route_path",
          required: true,
        }),
        ...(supportsV2Packing(bundle.schema_version) ? [
          field("redundant_paths","text",{editor:"redundant_paths"}),
          field("frer","text",{editor:"frer"}),
          field("shared_points","list",{label:"Shared points",options:options([...m.nodes,...m.links])}),
        ] : []),
        ...ownership];
      break;
    case "DiagnosticRoute": {
      const testerNodes = m.nodes.filter((n) => n.diagnostics?.role === "tester");
      const targetNodes = m.nodes.filter(
        (n) => n.diagnostics != null && n.diagnostics.role !== "tester",
      );
      const routeHints = computeDiagnosticRouteLiveHints(bundle, values, creating);
      result = [
        select("tester", options(testerNodes.length ? testerNodes : m.nodes), true, "Tester Node"),
        {
          ...select("target", options(targetNodes.length ? targetNodes : m.nodes), true, "Target Node"),
          error: routeHints.errors[0],
        },
        field("path", "list", {
          editor: "diagnostic_route_path",
          label: "Path (ordered Networks / Links)",
          required: true,
          hint: "Ordered Network and/or Link IDs from Tester to target Node.",
        }),
        select("domain", options(m.domains), false, "Domain", "(inherit target Node domain)"),
        select("owner", options(m.teams), false, "Owner", "(inherit domain default_owner)"),
      ];
      break;
    }
  }
  return creating ? result : preserveDanglingSelectOptions(result, values, initialValues);
}

export function changeValue(
  values: Values,
  key: string,
  value: string,
  model: PagesModelBundle,
  kind?: SearchableEntityKind,
): Values {
  const next = { ...values, [key]: value };
  const isSocketOrService =
    kind === "SocketConnection" ||
    kind === "ServiceBinding" ||
    (!kind && "protocol" in values);
  const isServiceBinding =
    kind === "ServiceBinding" || (!kind && "protocol" in values && "interface" in values);
  const isFrame = kind === "Frame" || (!kind && "pdu" in values);
  const isInterfaceRoute =
    kind === "InterfaceRoute" || (!kind && "path" in values && "interface" in values);

  if (key === "pdu") next.length_bytes = String(model.model.pdus?.find(p => p.id === value)?.length_bytes ?? "");
  if (key === "fd" && value === "false") next.brs = "false";
  if (key === "network" && isSocketOrService && next.vlan_id) {
    const vlans = model.model.networks.find(n => n.id === value)?.ethernet?.vlans;
    if (vlans && vlans.length > 0 && !vlans.some(v => String(v.id) === next.vlan_id)) {
      next.vlan_id = "";
    }
  }
  if (key === "protocol" && isServiceBinding) {
    if (value === "dds") {
      if (!next.dds) next.dds = encodeDdsConfig(null);
      if (next.provider) next.provider = stripEndpointDraftMajorVersion(next.provider);
      if (next.consumers) next.consumers = stripConsumersDraftMajorVersion(next.consumers);
    }
    if (value === "someip" && !next.someip) next.someip = encodeSomeIpConfig(null);
  }
  if (key === "network" && isFrame) {
    const tech = model.model.networks.find(n => n.id === value)?.technology;
    next.publisher ??= next.transmitter;
    next.transmitter ??= next.publisher;
    next.id_format ??= "standard";
    next.send_type ??= "cyclic";
    next.fd = next.brs = String(/^can[-_]?fd$/i.test(tech ?? ""));
  }
  if (key === "bandwidth_mbps" && values.kind === "signal") next.signalMode = "explicit";
  if (key === "source") next.targets = parseList(values.targets ?? "").filter(id => id !== value).join(", ");
  if (key === "node") next.partition = defaultPartitionId(model.model.nodes.find(n => n.id === value));
  if (key === "from_node") next.from_port = "";
  if (key === "to_node") next.to_port = "";
  if (key === "max_bandwidth_mbps" && values.from_node) next.bandwidthMode = value ? "manual" : "auto";
  if (["from_node", "to_node", "from_port", "to_port"].includes(key)) {
    return withLinkBandwidth(model, next, values);
  }
  if (key === "function") next.domain = model.model.functions.find(fn => fn.id === value)?.domain ?? "";
  if (key === "redundant_paths" && !value) {
    next.shared_points = "";
    next.frer = "";
  }
  if (key === "interface" || key === "target") {
    if (isInterfaceRoute) {
      Object.assign(next, prefillRoute(model.model, next.interface, key === "target" ? value : "", next.id));
    }
  }
  if (key === "interface" && !isServiceBinding) next.domain = model.model.interfaces.find(iface => iface.id === value)?.domain ?? "";
  if (key === "kind" && value !== "switch") next.parent_node = "";
  return next;
}

export function parseList(raw: string): string[] {
  return raw.split(",").map(s => s.trim()).filter(Boolean);
}

function fieldErrorName(spec: Field): string {
  return spec.yamlKey && spec.yamlKey !== spec.label.toLowerCase()
    ? `'${spec.label}' (${spec.yamlKey})`
    : `'${spec.label}'`;
}

export function parseField(field: Field, raw = "") {
  const text = raw.trim();
  const display = fieldErrorName(field);
  if (!text) {
    if (field.required) throw new Error(`${display} is required.`);
    return undefined;
  }
  if (field.editor === "data_elements") return parseDataElements(text);
  if (field.editor === "slots") return parseSlots(text);
  if (field.editor === "mappings") return parseSignalMappings(text);
  if (field.editor === "frer") return parseFrer(text);
  if (field.editor === "redundant_paths") {
    const paths:string[][] = JSON.parse(text);
    if (paths.some(path => !path.length)) throw new Error("Add hops to each Redundant Path.");
    return paths;
  }
  if (field.editor === "tsn_stream") {
    const stream = JSON.parse(text);
    if (!stream.stream_id.trim()) throw new Error("Enter a TSN Stream ID.");
    return {...stream, stream_id:stream.stream_id.trim()};
  }
  if (field.editor === "protocol") return parseProtocol(field.key, text, field.scope);
  if (field.editor === "socket_provider") return text;
  if (field.editor === "socket_consumers") return text;
  if (field.editor === "service_provider") return text;
  if (field.editor === "service_consumers") return text;
  if (field.editor === "someip_config") return parseSomeIpConfig(text);
  if (field.editor === "dds_config") return parseDdsConfig(text);
  if (field.editor === "node_diagnostics") return parseNodeDiagnostics(text);
  if (field.type === "list") {
    const items = parseList(text);
    if (!items.length && field.required) throw new Error(`${display} requires at least one item.`);
    return items;
  }
  if (field.type === "select" && !field.options?.some(o => o.value === text)) {
    throw new Error(`Choose a valid ${display}.`);
  }
  if (field.key === "fd" || field.key === "brs") return text === "true";
  if (field.type !== "number" && field.type !== "integer") return text;
  const n = Number(text);
  if (!Number.isFinite(n) || (field.type === "integer" && !Number.isSafeInteger(n))) {
    throw new Error(`${display} must be a valid ${field.type}.`);
  }
  if (field.positive ? n <= 0 : n < 0) throw new Error(`${display} must be ${field.positive ? ">" : ">="} 0.`);
  if (field.max !== undefined && n > field.max) throw new Error(`${display} must be <= ${field.max}.`);
  return n;
}

export function parseValues(fields: Field[], values: Values): Record<string, unknown> {
  const parsed: Record<string, unknown> = {};
  const { providerDynamic, consumerDynamic } = socketPortPermissions(
    values.protocol ?? "udp",
    values["tcp.role"],
  );
  for (const spec of fields) {
    if (spec.editor === "signal_mode") continue;
    let value: unknown = parseField(spec, values[spec.key]);
    if (spec.editor === "socket_provider" && typeof value === "string") {
      value = parseSocketEndpoint(value, "Provider", providerDynamic);
    } else if (spec.editor === "socket_consumers" && typeof value === "string") {
      value = parseSocketConsumers(value, consumerDynamic);
    } else if (spec.editor === "service_provider" && typeof value === "string") {
      value = parseServiceEndpoint(value, "Provider", false, values.protocol !== "dds");
    } else if (spec.editor === "service_consumers" && typeof value === "string") {
      value = parseServiceConsumers(value, values.protocol !== "dds");
    } else if (spec.key === "vlan_id" && spec.type === "select" && typeof value === "string") {
      value = Number(value);
    }
    if (value !== undefined) parsed[spec.key] = value;
  }
  if (parsed["tcp.overhead_factor"] !== undefined && Number(parsed["tcp.overhead_factor"]) < 1) {
    throw new Error("'TCP Overhead Factor' (overhead_factor) must be >= 1.0.");
  }
  if (parsed.kind === "service") {
    if (hasPackingRows(values.data_elements)) {
      throw new Error("Switch back to Signal and remove its DataElements before saving as a Service.");
    }
    if (parsed.bandwidth_mbps !== undefined && (parsed.avg_mbps !== undefined || parsed.peak_mbps !== undefined)) {
      throw new Error("Clear 'bandwidth_mbps' before using 'avg_mbps' or 'peak_mbps'.");
    }
    if (Number(parsed.peak_mbps) < Number(parsed.avg_mbps)) {
      throw new Error("'peak_mbps' must be >= 'avg_mbps'.");
    }
  }
  if (parsed.kind === "signal") {
    if (Number(parsed.peak_mbps) < Number(parsed.avg_mbps)) {
      throw new Error("'peak_mbps' must be >= 'avg_mbps'.");
    }
    if (Number(parsed.overhead_factor) < 1) throw new Error("'overhead_factor' must be >= 1.0.");
    const hasPayload = parsed.payload_bytes !== undefined;
    const hasRate = parsed.rate_hz !== undefined;
    if (hasPayload !== hasRate || (!hasPayload && parsed.overhead_factor !== undefined)) {
      throw new Error("Specify both 'payload_bytes' and 'rate_hz'.");
    }
  }
  if (parsed.can_id !== undefined) {
    const fd = Boolean(parsed.fd);
    const len = Number(parsed.length_bytes);
    if (!isValidCanLength(len, fd)) {
      throw new Error(
        fd
          ? "CAN-FD length must be a valid DLC (1–8, 12, 16, 20, 24, 32, 48, or 64 bytes)."
          : "Classic CAN length must be 1–8 bytes.",
      );
    }
    if (!fd && parsed.brs === true) {
      throw new Error("BRS requires CAN FD to be enabled.");
    }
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

function CheckboxList({ label, yamlKey, options, value, busy, required, onChange }: {
  label: string;
  yamlKey?: string;
  options: Option[];
  value: string;
  busy: boolean;
  required?: boolean;
  onChange: (value: string) => void;
}) {
  const [query, setQuery] = useState("");
  const selected = parseList(value);
  const matches = options.filter(o => o.label.toLowerCase().includes(query.trim().toLowerCase()));
  return (
    <fieldset className="arction-subitems arction-authoring-field" disabled={busy} data-yaml-key={yamlKey}>
      <legend
        className={required ? "arction-authoring-field__label--required" : ""}
        title={yamlKey ? `YAML field: ${yamlKey}` : undefined}
      >
        {label}
      </legend>
      <input type="search" aria-label={`Search ${label}`} placeholder={`Search ${label} · ${selected.length} selected`}
        value={query} onChange={e => setQuery(e.currentTarget.value)} />
      <div className="arction-checkbox-list">
        {matches.map(option => (
          <label key={option.value}>
            <input type="checkbox" checked={selected.includes(option.value)}
              onChange={e => onChange((e.currentTarget.checked
                ? [...selected, option.value]
                : selected.filter(id => id !== option.value)).join(", "))} />
            {option.label}
          </label>
        ))}
        {!matches.length && <span className="arction-muted">No matches</span>}
      </div>
    </fieldset>
  );
}

export function FieldHeader({
  label,
  yamlKey,
  yamlPath,
  required,
  htmlFor,
}: {
  label: string;
  yamlKey?: string;
  yamlPath?: string;
  required?: boolean;
  htmlFor?: string;
}) {
  const showYamlKey =
    Boolean(yamlKey) && yamlKey !== label.toLowerCase();
  const title = yamlPath || yamlKey ? `YAML field: ${yamlPath ?? yamlKey}` : undefined;
  const content = (
    <>
      <span
        className={`arction-authoring-field__label${required ? " arction-authoring-field__label--required" : ""}`}
      >
        {label}
      </span>
      {showYamlKey && (
        <>
          {" "}
          <code className="arction-authoring-field__yaml-key">{yamlKey}</code>
        </>
      )}
    </>
  );
  if (htmlFor) {
    return (
      <label htmlFor={htmlFor} className="arction-authoring-field__head" title={title}>
        {content}
      </label>
    );
  }
  return (
    <span className="arction-authoring-field__head" title={title}>
      {content}
    </span>
  );
}

export function Fields({ fields, values, busy, model, nodeId, kind, onChange }: {
  nodeId?: string;
  kind?: SearchableEntityKind;
  fields: Field[];
  values: Values;
  busy: boolean;
  model?: PagesModelBundle;
  onChange: (key: string, value: string) => void;
}) {
  const idPrefix = useId();
  return fields.map(({ key, path, label, yamlKey, type, editor, single, scope, networkId, options, required, hint, error, liveHints, diagHints }) => {
    const value = values[key] ?? "";
    const resolvedYamlKey = yamlKey ?? path[path.length - 1];
    const yamlPath = path.join(".");
    const controlId = `${idPrefix}-${key}`;
    const hintId = hint ? `${controlId}-hint` : undefined;
    if (editor === "data_elements") {
      return <DataElementFields key={key} busy={busy} value={value}
        single={single} onChange={next => onChange(key, next)} />;
    }
    if (editor === "slots" && model) {
      const frames = model.model.frames?.filter(f => "frame_id" in f && f.network === values.network) ?? [];
      return <ScheduleSlots key={key} value={value} busy={busy} frames={frames} onChange={raw => onChange(key, raw)} />;
    }
    if (editor === "socket_provider" && model && liveHints) {
      const { providerDynamic } = socketPortPermissions(values.protocol ?? "udp", values["tcp.role"]);
      return (
        <SocketProviderField
          key={key}
          value={value}
          nodes={model.model.nodes}
          allowDynamic={providerDynamic}
          busy={busy}
          hints={liveHints}
          onChange={(raw) => onChange(key, raw)}
        />
      );
    }
    if (editor === "socket_consumers" && model) {
      const { consumerDynamic } = socketPortPermissions(values.protocol ?? "udp", values["tcp.role"]);
      return (
        <SocketConsumersField
          key={key}
          value={value}
          nodes={model.model.nodes}
          allowDynamic={consumerDynamic}
          busy={busy}
          onChange={(raw) => onChange(key, raw)}
        />
      );
    }
    if (editor === "service_provider" && model && liveHints) {
      return (
        <ServiceProviderField
          key={key}
          value={value}
          nodes={model.model.nodes}
          isSomeip={values.protocol !== "dds"}
          busy={busy}
          hints={liveHints}
          onChange={(raw) => onChange(key, raw)}
        />
      );
    }
    if (editor === "service_consumers" && model) {
      return (
        <ServiceConsumersField
          key={key}
          value={value}
          nodes={model.model.nodes}
          isSomeip={values.protocol !== "dds"}
          busy={busy}
          onChange={(raw) => onChange(key, raw)}
        />
      );
    }
    if (editor === "someip_config") {
      return (
        <SomeIpConfigField
          key={key}
          value={value}
          busy={busy}
          onChange={(raw) => onChange(key, raw)}
        />
      );
    }
    if (editor === "dds_config" && model) {
      return (
        <DdsConfigField
          key={key}
          value={value}
          nodes={model.model.nodes}
          busy={busy}
          onChange={(raw) => onChange(key, raw)}
        />
      );
    }
    if (editor === "node_diagnostics") {
      return (
        <NodeDiagnosticsField
          key={key}
          value={value}
          busy={busy}
          hints={diagHints ?? { errors: [], warnings: [] }}
          onChange={(raw) => onChange(key, raw)}
        />
      );
    }
    if (editor === "mappings" && model) {
      return <SignalMappingFields key={key} model={model} busy={busy} value={value}
        onChange={next => onChange(key, next)} />;
    }
    if (editor === "signal_mode") {
      return (
        <fieldset key={key} className="arction-subitems" disabled={busy}>
          <legend>Signal bandwidth</legend>
          {(supportsV2Packing(model?.schema_version) ? ["payload", "explicit", "media"] : ["payload", "explicit"]).map(mode => (
            <label key={mode}>
              <input type="radio" name="signalMode" checked={signalMode(values) === mode}
                onChange={() => onChange(key, mode)} />
              {mode === "payload" ? "Payload × Rate" : mode === "media" ? "Average & Peak" : "Explicit Bandwidth"}
            </label>
          ))}
        </fieldset>
      );
    }
    if (editor === "protocol") return <ProtocolFields key={key} protocol={key} value={value} scope={scope} networkId={networkId} model={model} nodeId={nodeId} portId={values.id}
      busy={busy} onChange={next => onChange(key, next)} />;
    if (editor === "tsn_stream") {
      const stream = JSON.parse(value || '{"stream_id":"","traffic_class":0}');
      return <fieldset key={key} className="arction-subitems" disabled={busy}>
        <legend>TSN Stream</legend>
        <label>TSN Stream ID
          <input value={stream.stream_id} placeholder="Leave empty to disable"
            onChange={e => onChange(key, e.target.value ? JSON.stringify({...stream,stream_id:e.target.value}) : "")} />
        </label>
        {value && <label>Traffic class
          <select value={stream.traffic_class} onChange={e => onChange(key,
            JSON.stringify({...stream,traffic_class:Number(e.target.value)}))}>
            {[0,1,2,3,4,5,6,7].map(n => <option key={n}>{n}</option>)}
          </select>
        </label>}
      </fieldset>;
    }
    if (editor === "frer" && model) {
      return <FrerFields key={key} model={model.model} draft={values} busy={busy} onChange={next => onChange(key, next)} />;
    }
    if (editor === "redundant_paths" && model) {
      return <RedundantPaths key={key} draft={values} model={model} value={value} busy={busy} onChange={next => onChange(key,next)} />;
    }
    if (editor === "route_path" && model) {
      return (
        <RoutePathBuilder
          key={key}
          model={model}
          draft={values}
          onTarget={id => onChange("target", id)}
          label={label}
          yamlKey={resolvedYamlKey}
          value={value}
          busy={busy}
          required={required}
          onChange={(next) => onChange(key, next)}
        />
      );
    }
    if (editor === "diagnostic_route_path" && model) {
      return (
        <DiagnosticRoutePathBuilder
          key={key}
          model={model}
          label={label}
          yamlKey={resolvedYamlKey}
          hint={hint}
          value={value}
          busy={busy}
          required={required}
          onChange={(next) => onChange(key, next)}
        />
      );
    }
    const numeric = type === "number" || type === "integer";
    if (type === "list" && options) {
      return <CheckboxList key={key} label={label} yamlKey={resolvedYamlKey} options={options} value={value}
        busy={busy} required={required} onChange={next => onChange(key, next)} />;
    }
    return (
      <div
        key={key}
        className={`arction-authoring-field${numeric ? " arction-authoring-field--number" : ""}`}
        data-yaml-key={resolvedYamlKey}
      >
        <FieldHeader
          label={label}
          yamlKey={resolvedYamlKey}
          yamlPath={yamlPath}
          required={required}
          htmlFor={controlId}
        />
        {options ? (
          <select id={controlId} required={required} disabled={busy}
            aria-describedby={hintId}
            value={value} onChange={e => onChange(key, e.currentTarget.value)}>
            {key === "interface" && kind === "InterfaceRoute" && model ? [...new Set(options.map(opt => endpoints(model.model, opt.value).group))]
              .map(group => <optgroup key={group} label={routeLabels[group]}>
                {options.filter(opt => endpoints(model.model, opt.value).group === group).map(opt => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
              </optgroup>) : options.map(opt => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
          </select>
        ) : (
          <input id={controlId} disabled={busy} type={numeric ? "number" : "text"}
            aria-describedby={hintId}
            step={type === "integer" ? "1" : "any"} value={value}
            onChange={e => onChange(key, e.currentTarget.value)} />
        )}
        {error && <div role="alert" className="arction-authoring-error">{error}</div>}
        {hint && <small id={hintId} className="arction-muted">{hint}</small>}
      </div>
    );
  });
}
