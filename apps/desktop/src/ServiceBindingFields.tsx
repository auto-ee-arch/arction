import {
  cidrContainsIp,
  isMulticastIp,
  parseCidr,
  parseIp,
  type DdsConfig,
  type DdsDurability,
  type DdsHistory,
  type DdsQos,
  type DdsReliability,
  type NodeEntity,
  type PagesModelBundle,
  type ServiceEndpoint,
  type SocketProtocol,
  type SomeIpConfig,
  type SomeIpMethodKind,
  type SomeIpTransport,
} from "@arction/ui";
import { parseL4PortValue, type SocketLiveHints } from "./SocketEndpoints";

export interface ServiceEndpointDraft {
  node: string;
  ip: string;
  l4_port: string;
  l4_protocol: SocketProtocol;
  major_version: string;
}

export interface SomeIpMethodDraft {
  id: string;
  name: string;
  kind: "" | SomeIpMethodKind;
  avg_mbps: string;
  peak_mbps: string;
}

export interface SomeIpEventDraft {
  id: string;
  name: string;
  avg_mbps: string;
  peak_mbps: string;
}

export interface SomeIpFieldDraft {
  name: string;
  getter_id: string;
  setter_id: string;
  notifier_id: string;
  avg_mbps: string;
  peak_mbps: string;
}

export interface SomeIpEventgroupDraft {
  id: string;
  name: string;
  events: string;
  multicast_ip: string;
  multicast_port: string;
}

export interface SomeIpConfigDraft {
  service_id: string;
  instance_id: string;
  major_version: string;
  minor_version: string;
  transport: SomeIpTransport;
  sd_multicast_ip: string;
  sd_port: string;
  sd_ttl_s: string;
  sd_initial_delay_ms: string;
  sd_cyclic_offer_ms: string;
  methods: SomeIpMethodDraft[];
  events: SomeIpEventDraft[];
  fields: SomeIpFieldDraft[];
  eventgroups: SomeIpEventgroupDraft[];
}

export interface DdsQosDraft {
  reliability: DdsReliability;
  durability: DdsDurability;
  history: "" | DdsHistory;
  depth: string;
  deadline_ms: string;
  latency_budget_ms: string;
}

export interface DdsReaderDraft {
  node: string;
  qos: DdsQosDraft;
}

export interface DdsTopicDraft {
  name: string;
  type_name: string;
  qos: DdsQosDraft;
  readers: DdsReaderDraft[];
  avg_mbps: string;
  peak_mbps: string;
}

export interface DdsConfigDraft {
  domain_id: string;
  topics: DdsTopicDraft[];
}

const RELIABILITY_RANK: Record<DdsReliability, number> = {
  best_effort: 0,
  reliable: 1,
};

const DURABILITY_RANK: Record<DdsDurability, number> = {
  volatile: 0,
  transient_local: 1,
  transient: 2,
  persistent: 3,
};

function fmtHex(n?: number | null): string {
  return n == null ? "" : "0x" + n.toString(16).toUpperCase().padStart(4, "0");
}

function fmtNum(n?: number | null): string {
  return n == null ? "" : String(n);
}

export function parseUintId(raw: string, label: string, max: number): number {
  const text = raw.trim();
  if (!text) throw new Error(`${label} is required.`);
  if (!/^(?:0x[0-9a-fA-F]+|\d+)$/.test(text)) {
    throw new Error(`${label} must be a non-negative integer (decimal or 0x hex).`);
  }
  const n = text.toLowerCase().startsWith("0x") ? Number.parseInt(text.slice(2), 16) : Number(text);
  if (!Number.isSafeInteger(n) || n < 0 || n > max) {
    throw new Error(`${label} must be in 0..${max}.`);
  }
  return n;
}

function tryParseUint(raw: string): number | null {
  const text = raw.trim();
  if (!text || !/^(?:0x[0-9a-fA-F]+|\d+)$/.test(text)) return null;
  const n = text.toLowerCase().startsWith("0x") ? Number.parseInt(text.slice(2), 16) : Number(text);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function parseOptionalNumber(raw: string, label: string, positive = false): number | undefined {
  const text = raw.trim();
  if (!text) return undefined;
  const n = Number(text);
  if (!Number.isFinite(n) || (positive ? n <= 0 : n < 0)) {
    throw new Error(`${label} must be a finite number ${positive ? ">" : ">="} 0.`);
  }
  return n;
}

function parseOptionalUint(raw: string, label: string, min: number, max: number): number | undefined {
  const text = raw.trim();
  if (!text) return undefined;
  const n = parseUintId(text, label, max);
  if (n < min) throw new Error(`${label} must be in ${min}..${max}.`);
  return n;
}

export function encodeServiceEndpoint(ep?: ServiceEndpoint | null): string {
  return JSON.stringify({
    node: ep?.node ?? "",
    ip: ep?.ip ?? "",
    l4_port: ep?.l4_port != null ? String(ep.l4_port) : "",
    l4_protocol: ep?.l4_protocol ?? "udp",
    major_version: ep?.major_version != null ? String(ep.major_version) : "",
  });
}

export function encodeServiceConsumers(consumers?: ServiceEndpoint[] | null): string {
  return JSON.stringify(
    (consumers ?? []).map((ep) => ({
      node: ep.node ?? "",
      ip: ep.ip ?? "",
      l4_port: ep.l4_port != null ? String(ep.l4_port) : "",
      l4_protocol: ep.l4_protocol ?? "udp",
      major_version: ep.major_version != null ? String(ep.major_version) : "",
    })),
  );
}

function parseEndpointDraft(raw: string): ServiceEndpointDraft {
  try {
    const p = JSON.parse(raw || "{}") as Partial<ServiceEndpointDraft>;
    return {
      node: String(p.node ?? ""),
      ip: String(p.ip ?? ""),
      l4_port: String(p.l4_port ?? ""),
      l4_protocol: p.l4_protocol === "tcp" ? "tcp" : "udp",
      major_version: String(p.major_version ?? ""),
    };
  } catch {
    return { node: "", ip: "", l4_port: "", l4_protocol: "udp", major_version: "" };
  }
}

function parseConsumersDraft(raw: string): ServiceEndpointDraft[] {
  try {
    const p = JSON.parse(raw || "[]");
    if (!Array.isArray(p)) return [];
    return p.map((item: Partial<ServiceEndpointDraft>) => ({
      node: String(item?.node ?? ""),
      ip: String(item?.ip ?? ""),
      l4_port: String(item?.l4_port ?? ""),
      l4_protocol: item?.l4_protocol === "tcp" ? "tcp" : "udp",
      major_version: String(item?.major_version ?? ""),
    }));
  } catch {
    return [];
  }
}

function validateEndpointDraft(
  draft: ServiceEndpointDraft,
  label: string,
  allowDynamic: boolean,
  isSomeip: boolean,
): ServiceEndpoint {
  const node = draft.node.trim();
  const ip = draft.ip.trim();
  if (!node) throw new Error(`${label} Node is required.`);
  if (!ip) throw new Error(`${label} IP address is required.`);
  if (!parseIp(ip)) throw new Error(`${label} IP '${ip}' is not a valid IPv4 address.`);
  const l4_port = parseL4PortValue(draft.l4_port, label, allowDynamic);
  const out: ServiceEndpoint = {
    node,
    ip,
    l4_port,
    l4_protocol: draft.l4_protocol === "tcp" ? "tcp" : "udp",
  };
  if (isSomeip && draft.major_version.trim()) {
    out.major_version = parseUintId(draft.major_version, `${label} Major Version`, 255);
  }
  return out;
}

export function parseServiceEndpoint(
  raw: string,
  label: string,
  allowDynamic: boolean,
  isSomeip: boolean,
): ServiceEndpoint {
  return validateEndpointDraft(parseEndpointDraft(raw), label, allowDynamic, isSomeip);
}

export function parseServiceConsumers(
  raw: string,
  isSomeip: boolean,
): ServiceEndpoint[] {
  const list = parseConsumersDraft(raw);
  if (!list.length) throw new Error("Add at least one consumer endpoint.");
  return list.map((draft, i) =>
    validateEndpointDraft(draft, `Consumer ${i + 1}`, true, isSomeip),
  );
}

export function encodeSomeIpConfig(cfg?: SomeIpConfig | null): string {
  const draft: SomeIpConfigDraft = {
    service_id: fmtHex(cfg?.service_id ?? 0x1001),
    instance_id: fmtNum(cfg?.instance_id ?? 1),
    major_version: fmtNum(cfg?.major_version ?? 1),
    minor_version: fmtNum(cfg?.minor_version ?? 0),
    transport: cfg?.transport ?? "udp",
    sd_multicast_ip: cfg?.sd?.multicast_ip ?? "",
    sd_port: fmtNum(cfg?.sd?.port),
    sd_ttl_s: fmtNum(cfg?.sd?.ttl_s),
    sd_initial_delay_ms: fmtNum(cfg?.sd?.initial_delay_ms),
    sd_cyclic_offer_ms: fmtNum(cfg?.sd?.cyclic_offer_ms),
    methods: (cfg?.methods ?? []).map((m) => ({
      id: fmtHex(m.id),
      name: m.name,
      kind: m.kind ?? "",
      avg_mbps: fmtNum(m.avg_mbps),
      peak_mbps: fmtNum(m.peak_mbps),
    })),
    events: (cfg?.events ?? []).map((ev) => ({
      id: fmtHex(ev.id),
      name: ev.name,
      avg_mbps: fmtNum(ev.avg_mbps),
      peak_mbps: fmtNum(ev.peak_mbps),
    })),
    fields: (cfg?.fields ?? []).map((f) => ({
      name: f.name,
      getter_id: fmtHex(f.getter_id),
      setter_id: fmtHex(f.setter_id),
      notifier_id: fmtHex(f.notifier_id),
      avg_mbps: fmtNum(f.avg_mbps),
      peak_mbps: fmtNum(f.peak_mbps),
    })),
    eventgroups: (cfg?.eventgroups ?? []).map((eg) => ({
      id: fmtNum(eg.id),
      name: eg.name,
      events: eg.events.map((id) => fmtHex(id)).join(", "),
      multicast_ip: eg.multicast_ip ?? "",
      multicast_port: fmtNum(eg.multicast_port),
    })),
  };
  return JSON.stringify(draft);
}

function parseSomeIpDraft(raw: string): SomeIpConfigDraft {
  try {
    const p = JSON.parse(raw || "{}") as Partial<SomeIpConfigDraft>;
    return {
      service_id: String(p.service_id ?? "0x1001"),
      instance_id: String(p.instance_id ?? "1"),
      major_version: String(p.major_version ?? "1"),
      minor_version: String(p.minor_version ?? "0"),
      transport: p.transport === "tcp" || p.transport === "both" ? p.transport : "udp",
      sd_multicast_ip: String(p.sd_multicast_ip ?? ""),
      sd_port: String(p.sd_port ?? ""),
      sd_ttl_s: String(p.sd_ttl_s ?? ""),
      sd_initial_delay_ms: String(p.sd_initial_delay_ms ?? ""),
      sd_cyclic_offer_ms: String(p.sd_cyclic_offer_ms ?? ""),
      methods: Array.isArray(p.methods) ? p.methods : [],
      events: Array.isArray(p.events) ? p.events : [],
      fields: Array.isArray(p.fields) ? p.fields : [],
      eventgroups: Array.isArray(p.eventgroups) ? p.eventgroups : [],
    };
  } catch {
    return JSON.parse(encodeSomeIpConfig(null)) as SomeIpConfigDraft;
  }
}

export function parseSomeIpConfig(raw: string): SomeIpConfig {
  const d = parseSomeIpDraft(raw);
  const cfg: SomeIpConfig = {
    service_id: parseUintId(d.service_id, "SOME/IP Service ID", 0xffff),
    instance_id: parseUintId(d.instance_id, "SOME/IP Instance ID", 0xffff),
    major_version: parseUintId(d.major_version, "SOME/IP Major Version", 255),
    minor_version: parseUintId(d.minor_version, "SOME/IP Minor Version", 0xffffffff),
    transport: d.transport,
  };
  const sd: NonNullable<SomeIpConfig["sd"]> = {};
  if (d.sd_multicast_ip.trim()) sd.multicast_ip = d.sd_multicast_ip.trim();
  const sdPort = parseOptionalUint(d.sd_port, "SD Port", 1, 65535);
  if (sdPort != null) sd.port = sdPort;
  const sdTtl = parseOptionalUint(d.sd_ttl_s, "SD TTL (s)", 0, 0xffffffff);
  if (sdTtl != null) sd.ttl_s = sdTtl;
  const sdInit = parseOptionalNumber(d.sd_initial_delay_ms, "SD Initial Delay (ms)");
  if (sdInit != null) sd.initial_delay_ms = sdInit;
  const sdOffer = parseOptionalNumber(d.sd_cyclic_offer_ms, "SD Cyclic Offer (ms)", true);
  if (sdOffer != null) sd.cyclic_offer_ms = sdOffer;
  if (Object.keys(sd).length) cfg.sd = sd;

  if (d.methods.length) {
    cfg.methods = d.methods.map((m, i) => {
      const id = parseUintId(m.id, `Method ${i + 1} ID`, 0x7fff);
      const name = m.name.trim();
      if (!name) throw new Error(`Method ${i + 1} name is required.`);
      const out: NonNullable<SomeIpConfig["methods"]>[number] = { id, name };
      if (m.kind) out.kind = m.kind;
      const avg = parseOptionalNumber(m.avg_mbps, `Method ${name} avg_mbps`);
      const peak = parseOptionalNumber(m.peak_mbps, `Method ${name} peak_mbps`);
      if (avg != null) out.avg_mbps = avg;
      if (peak != null) out.peak_mbps = peak;
      return out;
    });
  }
  if (d.events.length) {
    cfg.events = d.events.map((ev, i) => {
      const id = parseUintId(ev.id, `Event ${i + 1} ID`, 0xffff);
      if (id < 0x8000) throw new Error(`Event ${i + 1} ID must be >= 0x8000.`);
      const name = ev.name.trim();
      if (!name) throw new Error(`Event ${i + 1} name is required.`);
      const out: NonNullable<SomeIpConfig["events"]>[number] = { id, name };
      const avg = parseOptionalNumber(ev.avg_mbps, `Event ${name} avg_mbps`);
      const peak = parseOptionalNumber(ev.peak_mbps, `Event ${name} peak_mbps`);
      if (avg != null) out.avg_mbps = avg;
      if (peak != null) out.peak_mbps = peak;
      return out;
    });
  }
  if (d.fields.length) {
    cfg.fields = d.fields.map((f, i) => {
      const name = f.name.trim();
      if (!name) throw new Error(`Field ${i + 1} name is required.`);
      const getter_id = parseOptionalUint(f.getter_id, `Field ${name} getter_id`, 0, 0x7fff);
      const setter_id = parseOptionalUint(f.setter_id, `Field ${name} setter_id`, 0, 0x7fff);
      const notifier_id = parseOptionalUint(f.notifier_id, `Field ${name} notifier_id`, 0x8000, 0xffff);
      if (getter_id == null && setter_id == null && notifier_id == null) {
        throw new Error(`Field '${name}' needs at least one of getter_id, setter_id, or notifier_id.`);
      }
      const out: NonNullable<SomeIpConfig["fields"]>[number] = { name };
      if (getter_id != null) out.getter_id = getter_id;
      if (setter_id != null) out.setter_id = setter_id;
      if (notifier_id != null) out.notifier_id = notifier_id;
      const avg = parseOptionalNumber(f.avg_mbps, `Field ${name} avg_mbps`);
      const peak = parseOptionalNumber(f.peak_mbps, `Field ${name} peak_mbps`);
      if (avg != null) out.avg_mbps = avg;
      if (peak != null) out.peak_mbps = peak;
      return out;
    });
  }
  if (d.eventgroups.length) {
    cfg.eventgroups = d.eventgroups.map((eg, i) => {
      const id = parseUintId(eg.id, `Eventgroup ${i + 1} ID`, 0xffff);
      const name = eg.name.trim();
      if (!name) throw new Error(`Eventgroup ${i + 1} name is required.`);
      const events = eg.events
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
        .map((tok) => parseUintId(tok, `Eventgroup ${name} event ID`, 0xffff));
      if (!events.length) throw new Error(`Eventgroup '${name}' must reference at least one event ID.`);
      const out: NonNullable<SomeIpConfig["eventgroups"]>[number] = { id, name, events };
      if (eg.multicast_ip.trim()) out.multicast_ip = eg.multicast_ip.trim();
      const port = parseOptionalUint(eg.multicast_port, `Eventgroup ${name} multicast_port`, 1, 65535);
      if (port != null) out.multicast_port = port;
      return out;
    });
  }
  return cfg;
}

function encodeQosDraft(qos?: DdsQos | null): DdsQosDraft {
  return {
    reliability: qos?.reliability ?? "reliable",
    durability: qos?.durability ?? "volatile",
    history: qos?.history ?? "keep_last",
    depth: fmtNum(qos?.depth ?? 10),
    deadline_ms: fmtNum(qos?.deadline_ms),
    latency_budget_ms: fmtNum(qos?.latency_budget_ms),
  };
}

export function encodeDdsConfig(cfg?: DdsConfig | null): string {
  const draft: DdsConfigDraft = {
    domain_id: fmtNum(cfg?.domain_id ?? 0),
    topics: (cfg?.topics ?? []).map((t) => ({
      name: t.name,
      type_name: t.type_name,
      qos: encodeQosDraft(t.qos),
      readers: (t.readers ?? []).map((r) => ({
        node: r.node,
        qos: encodeQosDraft(r.qos),
      })),
      avg_mbps: fmtNum(t.avg_mbps),
      peak_mbps: fmtNum(t.peak_mbps),
    })),
  };
  return JSON.stringify(draft);
}

function parseDdsDraft(raw: string): DdsConfigDraft {
  try {
    const p = JSON.parse(raw || "{}") as Partial<DdsConfigDraft>;
    return {
      domain_id: String(p.domain_id ?? "0"),
      topics: Array.isArray(p.topics) ? p.topics : [],
    };
  } catch {
    return { domain_id: "0", topics: [] };
  }
}

function parseQosDraft(d: DdsQosDraft, label: string): DdsQos {
  const out: DdsQos = {
    reliability: d.reliability,
    durability: d.durability,
  };
  if (d.history) out.history = d.history;
  if (d.history !== "keep_all") {
    const depth = parseOptionalUint(d.depth, `${label} depth`, 1, 0xffffffff);
    if (depth != null) out.depth = depth;
  }
  const deadline = parseOptionalNumber(d.deadline_ms, `${label} deadline_ms`, true);
  if (deadline != null) out.deadline_ms = deadline;
  const budget = parseOptionalNumber(d.latency_budget_ms, `${label} latency_budget_ms`);
  if (budget != null) out.latency_budget_ms = budget;
  return out;
}

export function parseDdsConfig(raw: string): DdsConfig {
  const d = parseDdsDraft(raw);
  const domain_id = parseUintId(d.domain_id, "DDS Domain ID", 232);
  if (!d.topics.length) throw new Error("Add at least one DDS topic.");
  const topics = d.topics.map((t, i) => {
    const name = t.name.trim();
    const type_name = t.type_name.trim();
    if (!name) throw new Error(`Topic ${i + 1} name is required.`);
    if (!type_name) throw new Error(`Topic ${i + 1} type_name is required.`);
    const out: DdsConfig["topics"][number] = {
      name,
      type_name,
      qos: parseQosDraft(t.qos, `Topic '${name}' writer QoS`),
    };
    if (t.readers.length) {
      out.readers = t.readers.map((r, ri) => {
        const node = r.node.trim();
        if (!node) throw new Error(`Topic '${name}' reader ${ri + 1} Node is required.`);
        return {
          node,
          qos: parseQosDraft(r.qos, `Topic '${name}' reader '${node}' QoS`),
        };
      });
    }
    const avg = parseOptionalNumber(t.avg_mbps, `Topic '${name}' avg_mbps`);
    const peak = parseOptionalNumber(t.peak_mbps, `Topic '${name}' peak_mbps`);
    if (avg != null) out.avg_mbps = avg;
    if (peak != null) out.peak_mbps = peak;
    return out;
  });
  return { domain_id, topics };
}

function resolveVlanNetwork(
  bundle: PagesModelBundle,
  networkId: string | undefined,
  vlanId: number | undefined,
) {
  if (networkId) return bundle.model.networks.find((n) => n.id === networkId);
  if (vlanId != null) {
    const matches = bundle.model.networks.filter((n) =>
      n.ethernet?.vlans.some((v) => v.id === vlanId),
    );
    return matches.length === 1 ? matches[0] : undefined;
  }
  return undefined;
}

export function computeServiceBindingLiveHints(
  bundle: PagesModelBundle,
  values: Record<string, string>,
  creating: boolean,
): SocketLiveHints {
  const errors: string[] = [];
  const notes: string[] = [];
  const protocol = values.protocol === "dds" ? "dds" : "someip";
  const ifaceId = values.interface?.trim() ?? "";
  const iface = bundle.model.interfaces.find((i) => i.id === ifaceId);

  if (iface && iface.kind !== "service") {
    errors.push(`Interface '${iface.id}' is a Signal; ServiceBindings only apply to Service Interfaces.`);
  }
  const existingOnIface = (bundle.model.service_bindings ?? []).find(
    (sb) => sb.interface === ifaceId && (creating || sb.id !== values.id),
  );
  if (existingOnIface) {
    errors.push(
      `Interface '${ifaceId}' is already bound by '${existingOnIface.id}' (at most one SOME/IP or DDS binding per Service).`,
    );
  }

  const explicitVlan = values.vlan_id?.trim() ? Number(values.vlan_id) : undefined;
  const vlanId = explicitVlan ?? iface?.vlan_id;
  const networkId = values.network?.trim() || undefined;
  const net = resolveVlanNetwork(bundle, networkId, vlanId);
  const subnet =
    vlanId != null ? net?.ethernet?.vlans.find((v) => v.id === vlanId)?.subnet ?? undefined : undefined;
  const resolvedNetId = net?.id ?? networkId;

  const existingNodeIps = new Map<string, { ip: string; entity: string }>();
  const existingProviders = new Map<string, string>();
  const recordEndpoint = (
    entityId: string,
    netKey: string | undefined,
    vlanKey: number | undefined,
    node: string,
    ip: string,
    port: number | "dynamic",
    l4Proto: SocketProtocol,
    isProvider: boolean,
  ) => {
    const parsed = parseIp(ip);
    if (parsed && !isMulticastIp(ip)) {
      const key = `${node}|${netKey ?? ""}|${vlanKey ?? ""}`;
      if (!existingNodeIps.has(key)) {
        existingNodeIps.set(key, { ip: parsed.normalized, entity: entityId });
      }
    }
    if (isProvider && typeof port === "number" && parsed) {
      existingProviders.set(`${parsed.normalized}|${port}|${l4Proto}`, entityId);
    }
  };

  for (const sc of bundle.model.socket_connections ?? []) {
    const scNet = resolveVlanNetwork(bundle, sc.network ?? undefined, sc.vlan_id ?? undefined)?.id ?? sc.network ?? undefined;
    recordEndpoint(sc.id, scNet, sc.vlan_id ?? undefined, sc.provider.node, sc.provider.ip, sc.provider.l4_port, sc.protocol, true);
    for (const c of sc.consumers) {
      recordEndpoint(sc.id, scNet, sc.vlan_id ?? undefined, c.node, c.ip, c.l4_port, sc.protocol, false);
    }
  }
  for (const sb of bundle.model.service_bindings ?? []) {
    if (!creating && sb.id === values.id) continue;
    const sbIface = bundle.model.interfaces.find((i) => i.id === sb.interface);
    const sbVlan = sb.vlan_id ?? sbIface?.vlan_id;
    const sbNet = resolveVlanNetwork(bundle, sb.network ?? undefined, sbVlan)?.id ?? sb.network ?? undefined;
    recordEndpoint(sb.id, sbNet, sbVlan, sb.provider.node, sb.provider.ip, sb.provider.l4_port, sb.provider.l4_protocol, true);
    for (const c of sb.consumers) {
      recordEndpoint(sb.id, sbNet, sbVlan, c.node, c.ip, c.l4_port, c.l4_protocol, false);
    }
  }

  const provider = parseEndpointDraft(values.provider ?? "");
  const consumers = parseConsumersDraft(values.consumers ?? "[]");
  const draftNodeIps = new Map<string, string>();
  const checkEndpoint = (ep: ServiceEndpointDraft, label: string, isProvider: boolean) => {
    const ipText = ep.ip.trim();
    const portText = ep.l4_port.trim();
    if (isProvider && portText === "dynamic") {
      errors.push(`${label} must declare a fixed L4 port instead of 'dynamic'.`);
    }
    if (!ipText) return;
    const parsed = parseIp(ipText);
    if (!parsed) {
      errors.push(`${label} IP '${ipText}' is not a valid IPv4 address.`);
      return;
    }
    if (isMulticastIp(ipText)) {
      if (ep.l4_protocol === "tcp") {
        errors.push(`${label} multicast IP '${ipText}' is forbidden on TCP (UDP only).`);
      } else {
        notes.push(`${label} uses UDP multicast (${ipText}) — requires VLAN reachability.`);
      }
    } else {
      if (subnet && parseCidr(subnet) && cidrContainsIp(subnet, ipText) === false) {
        errors.push(`${label} IP '${ipText}' is outside VLAN ${vlanId} subnet ${subnet}.`);
      }
      if (ep.node) {
        const key = `${ep.node}|${resolvedNetId ?? ""}|${vlanId ?? ""}`;
        const existing = existingNodeIps.get(key);
        if (existing && existing.ip !== parsed.normalized) {
          errors.push(`Node '${ep.node}' already uses IP ${existing.ip} in this VLAN (${existing.entity}).`);
        } else {
          const prev = draftNodeIps.get(key);
          if (prev && prev !== parsed.normalized) {
            errors.push(`Node '${ep.node}' cannot declare multiple unicast IPs (${prev} and ${parsed.normalized}) in the same VLAN.`);
          } else {
            draftNodeIps.set(key, parsed.normalized);
          }
        }
      }
    }
    if (isProvider && portText && portText !== "dynamic" && /^\d+$/.test(portText)) {
      const owner = existingProviders.get(`${parsed.normalized}|${Number(portText)}|${ep.l4_protocol}`);
      if (owner) {
        errors.push(`Provider (${ipText}, ${portText}, ${ep.l4_protocol}) conflicts with ${owner}.`);
      }
    }
  };
  checkEndpoint(provider, "Provider", true);
  consumers.forEach((c, i) => checkEndpoint(c, `Consumer ${i + 1}`, false));

  const parentAvg = iface?.bandwidth_mbps ?? iface?.avg_mbps ?? iface?.peak_mbps;
  const parentPeak = iface?.bandwidth_mbps ?? iface?.peak_mbps ?? iface?.avg_mbps;
  const checkBwSum = (rows: Array<{ avg_mbps: string; peak_mbps: string }>) => {
    let anyAvg = false;
    let anyPeak = false;
    let sumAvg = 0;
    let sumPeak = 0;
    for (const r of rows) {
      if (r.avg_mbps.trim()) {
        const v = Number(r.avg_mbps);
        if (Number.isFinite(v)) {
          anyAvg = true;
          sumAvg += v;
        }
      }
      if (r.peak_mbps.trim()) {
        const v = Number(r.peak_mbps);
        if (Number.isFinite(v)) {
          anyPeak = true;
          sumPeak += v;
        }
      }
    }
    if (anyAvg && parentAvg != null && Math.abs(sumAvg - parentAvg) > 1e-6 * Math.max(1, parentAvg)) {
      errors.push(`Member avg_mbps sum (${sumAvg}) does not match parent Interface (${parentAvg} Mbps).`);
    }
    if (anyPeak && parentPeak != null && Math.abs(sumPeak - parentPeak) > 1e-6 * Math.max(1, parentPeak)) {
      errors.push(`Member peak_mbps sum (${sumPeak}) does not match parent Interface (${parentPeak} Mbps).`);
    }
  };

  if (protocol === "someip") {
    const s = parseSomeIpDraft(values.someip ?? "");
    const sid = tryParseUint(s.service_id);
    const iid = tryParseUint(s.instance_id);
    const major = tryParseUint(s.major_version);
    if (sid != null && iid != null) {
      const dup = (bundle.model.service_bindings ?? []).find(
        (sb) =>
          sb.protocol === "someip" &&
          sb.someip?.service_id === sid &&
          sb.someip?.instance_id === iid &&
          (creating || sb.id !== values.id),
      );
      if (dup) {
        errors.push(`SOME/IP (${fmtHex(sid)}, instance ${iid}) is already used by '${dup.id}'.`);
      }
    }
    if (major != null) {
      const provMajor = tryParseUint(provider.major_version);
      if (provMajor != null && provMajor !== major) {
        errors.push(`Provider major_version (${provMajor}) does not match SOME/IP major_version (${major}).`);
      }
      consumers.forEach((c, i) => {
        const cm = tryParseUint(c.major_version);
        if (cm != null && cm !== major) {
          errors.push(`Consumer ${i + 1} major_version (${cm}) does not match provider major_version (${major}).`);
        }
      });
    }
    if (s.transport !== "both") {
      if (provider.l4_protocol !== s.transport) {
        errors.push(`Provider protocol '${provider.l4_protocol}' conflicts with SOME/IP transport '${s.transport}'.`);
      }
      consumers.forEach((c, i) => {
        if (c.l4_protocol !== s.transport) {
          errors.push(`Consumer ${i + 1} protocol '${c.l4_protocol}' conflicts with SOME/IP transport '${s.transport}'.`);
        }
      });
    }
    const validEventIds = new Set<number>();
    for (const m of s.methods) {
      const id = tryParseUint(m.id);
      if (id != null && id >= 0x8000) {
        errors.push(`Method '${m.name || m.id}' ID must be < 0x8000.`);
      }
    }
    for (const ev of s.events) {
      const id = tryParseUint(ev.id);
      if (id != null) {
        if (id < 0x8000) errors.push(`Event '${ev.name || ev.id}' ID must be >= 0x8000.`);
        else validEventIds.add(id);
      }
    }
    for (const f of s.fields) {
      const g = tryParseUint(f.getter_id);
      const st = tryParseUint(f.setter_id);
      const n = tryParseUint(f.notifier_id);
      if (g != null && g >= 0x8000) errors.push(`Field '${f.name}' getter_id must be < 0x8000.`);
      if (st != null && st >= 0x8000) errors.push(`Field '${f.name}' setter_id must be < 0x8000.`);
      if (n != null) {
        if (n < 0x8000) errors.push(`Field '${f.name}' notifier_id must be >= 0x8000.`);
        else validEventIds.add(n);
      }
    }
    for (const eg of s.eventgroups) {
      for (const tok of eg.events.split(",").map((t) => t.trim()).filter(Boolean)) {
        const id = tryParseUint(tok);
        if (id != null && !validEventIds.has(id)) {
          errors.push(`Eventgroup '${eg.name || eg.id}' references unknown event ${fmtHex(id)}.`);
        }
      }
    }
    checkBwSum([...s.methods, ...s.events, ...s.fields]);
  } else {
    const d = parseDdsDraft(values.dds ?? "");
    const consumerNodes = new Set(consumers.map((c) => c.node).filter(Boolean));
    for (const topic of d.topics) {
      const wRel = RELIABILITY_RANK[topic.qos.reliability];
      const wDur = DURABILITY_RANK[topic.qos.durability];
      const wDead = topic.qos.deadline_ms.trim() ? Number(topic.qos.deadline_ms) : null;
      for (const r of topic.readers) {
        if (r.node && !consumerNodes.has(r.node)) {
          errors.push(`Topic '${topic.name}' reader Node '${r.node}' is not in consumer endpoints.`);
        }
        if (wRel < RELIABILITY_RANK[r.qos.reliability]) {
          errors.push(
            `Topic '${topic.name}' RxO mismatch: writer offers ${topic.qos.reliability}, reader '${r.node || "?"}' requests ${r.qos.reliability}.`,
          );
        }
        if (wDur < DURABILITY_RANK[r.qos.durability]) {
          errors.push(
            `Topic '${topic.name}' RxO mismatch: writer offers ${topic.qos.durability}, reader '${r.node || "?"}' requests ${r.qos.durability}.`,
          );
        }
        const rDead = r.qos.deadline_ms.trim() ? Number(r.qos.deadline_ms) : null;
        if (rDead != null && Number.isFinite(rDead) && (wDead == null || wDead > rDead)) {
          errors.push(
            `Topic '${topic.name}' RxO deadline mismatch: writer deadline (${wDead ?? "infinite"} ms) cannot satisfy reader '${r.node || "?"}' (${rDead} ms).`,
          );
        }
      }
    }
    checkBwSum(d.topics);
  }

  return { errors, notes };
}

function ServiceEndpointRow({
  label,
  draft,
  nodes,
  allowDynamic,
  isSomeip,
  busy,
  onChange,
  onRemove,
}: {
  label: string;
  draft: ServiceEndpointDraft;
  nodes: NodeEntity[];
  allowDynamic: boolean;
  isSomeip: boolean;
  busy: boolean;
  onChange: (next: ServiceEndpointDraft) => void;
  onRemove?: () => void;
}) {
  return (
    <div className="arction-socket-ep-row">
      <label>
        {label} Node
        <select value={draft.node} disabled={busy} onChange={(e) => onChange({ ...draft, node: e.target.value })}>
          <option value="">Select Node</option>
          {draft.node && !nodes.some((n) => n.id === draft.node) && (
            <option value={draft.node}>{draft.node} (missing)</option>
          )}
          {nodes.map((n) => (
            <option key={n.id} value={n.id}>
              {n.name} ({n.id})
            </option>
          ))}
        </select>
      </label>
      <label>
        {label} IP
        <input type="text" disabled={busy} placeholder="10.10.0.10" value={draft.ip} onChange={(e) => onChange({ ...draft, ip: e.target.value })} />
      </label>
      <label>
        {label} Port
        <input type="text" disabled={busy} placeholder={allowDynamic ? "30510 or dynamic" : "30510"} value={draft.l4_port} onChange={(e) => onChange({ ...draft, l4_port: e.target.value })} />
      </label>
      <label>
        {label} L4
        <select value={draft.l4_protocol} disabled={busy} onChange={(e) => onChange({ ...draft, l4_protocol: e.target.value === "tcp" ? "tcp" : "udp" })}>
          <option value="udp">udp</option>
          <option value="tcp">tcp</option>
        </select>
      </label>
      {isSomeip && (
        <label>
          {label} Major Ver
          <input type="number" min="0" max="255" disabled={busy} placeholder="auto" value={draft.major_version} onChange={(e) => onChange({ ...draft, major_version: e.target.value })} />
        </label>
      )}
      {allowDynamic && (
        <button
          type="button"
          className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
          disabled={busy}
          onClick={() => onChange({ ...draft, l4_port: draft.l4_port.trim() === "dynamic" ? "" : "dynamic" })}
        >
          {draft.l4_port.trim() === "dynamic" ? "Fixed" : "Dynamic"}
        </button>
      )}
      {onRemove && (
        <button type="button" className="arction-desktop-btn arction-desktop-btn--sm" aria-label={`Remove ${label}`} disabled={busy} onClick={onRemove}>
          ×
        </button>
      )}
    </div>
  );
}

export function ServiceProviderField({
  value,
  nodes,
  isSomeip,
  busy,
  hints,
  onChange,
}: {
  value: string;
  nodes: NodeEntity[];
  isSomeip: boolean;
  busy: boolean;
  hints?: SocketLiveHints;
  onChange: (raw: string) => void;
}) {
  const draft = parseEndpointDraft(value);
  return (
    <fieldset className="arction-subitems arction-socket-endpoints" disabled={busy}>
      <legend>Provider Endpoint</legend>
      <ServiceEndpointRow
        label="Provider"
        draft={draft}
        nodes={nodes}
        allowDynamic={false}
        isSomeip={isSomeip}
        busy={busy}
        onChange={(next) => onChange(JSON.stringify(next))}
      />
      {hints?.notes.map((note, i) => (
        <small key={`note-${i}`} className="arction-muted">
          {note}
        </small>
      ))}
      {hints?.errors.map((err, i) => (
        <div key={`err-${i}`} role="alert" className="arction-authoring-error">
          {err}
        </div>
      ))}
    </fieldset>
  );
}

export function ServiceConsumersField({
  value,
  nodes,
  isSomeip,
  busy,
  onChange,
}: {
  value: string;
  nodes: NodeEntity[];
  isSomeip: boolean;
  busy: boolean;
  onChange: (raw: string) => void;
}) {
  const list = parseConsumersDraft(value);
  const save = (next: ServiceEndpointDraft[]) => onChange(JSON.stringify(next));
  return (
    <fieldset className="arction-subitems arction-socket-endpoints" disabled={busy}>
      <legend>Consumer Endpoints</legend>
      {list.map((ep, i) => (
        <ServiceEndpointRow
          key={i}
          label={`Consumer ${i + 1}`}
          draft={ep}
          nodes={nodes}
          allowDynamic={true}
          isSomeip={isSomeip}
          busy={busy}
          onChange={(next) => save(list.map((item, idx) => (idx === i ? next : item)))}
          onRemove={() => save(list.filter((_, idx) => idx !== i))}
        />
      ))}
      <button
        type="button"
        className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
        disabled={busy}
        onClick={() =>
          save([
            ...list,
            { node: nodes[0]?.id ?? "", ip: "", l4_port: "dynamic", l4_protocol: "udp", major_version: "" },
          ])
        }
      >
        + Add Consumer Endpoint
      </button>
    </fieldset>
  );
}

export function SomeIpConfigField({
  value,
  busy,
  onChange,
}: {
  value: string;
  busy: boolean;
  onChange: (raw: string) => void;
}) {
  const draft = parseSomeIpDraft(value);
  const save = (next: SomeIpConfigDraft) => onChange(JSON.stringify(next));
  return (
    <fieldset className="arction-subitems" disabled={busy}>
      <legend>SOME/IP Configuration</legend>
      <div className="arction-socket-ep-row">
        <label>
          Service ID
          <input type="text" value={draft.service_id} onChange={(e) => save({ ...draft, service_id: e.target.value })} />
        </label>
        <label>
          Instance ID
          <input type="text" value={draft.instance_id} onChange={(e) => save({ ...draft, instance_id: e.target.value })} />
        </label>
        <label>
          Major Version
          <input type="number" min="0" max="255" value={draft.major_version} onChange={(e) => save({ ...draft, major_version: e.target.value })} />
        </label>
        <label>
          Minor Version
          <input type="number" min="0" value={draft.minor_version} onChange={(e) => save({ ...draft, minor_version: e.target.value })} />
        </label>
        <label>
          Transport
          <select value={draft.transport} onChange={(e) => save({ ...draft, transport: e.target.value as SomeIpTransport })}>
            <option value="udp">udp</option>
            <option value="tcp">tcp</option>
            <option value="both">both</option>
          </select>
        </label>
      </div>
      <div className="arction-socket-ep-row">
        <label>
          SD Multicast IP
          <input type="text" placeholder="224.244.224.245" value={draft.sd_multicast_ip} onChange={(e) => save({ ...draft, sd_multicast_ip: e.target.value })} />
        </label>
        <label>
          SD Port
          <input type="number" min="1" max="65535" placeholder="30490" value={draft.sd_port} onChange={(e) => save({ ...draft, sd_port: e.target.value })} />
        </label>
        <label>
          SD TTL (s)
          <input type="number" min="0" placeholder="3" value={draft.sd_ttl_s} onChange={(e) => save({ ...draft, sd_ttl_s: e.target.value })} />
        </label>
      </div>

      <div>
        <strong>Methods (&lt; 0x8000)</strong>
        {draft.methods.map((m, i) => (
          <div key={i} className="arction-socket-ep-row">
            <label>
              Method {i + 1} ID
              <input type="text" value={m.id} onChange={(e) => save({ ...draft, methods: draft.methods.map((x, j) => (j === i ? { ...x, id: e.target.value } : x)) })} />
            </label>
            <label>
              Method {i + 1} Name
              <input type="text" value={m.name} onChange={(e) => save({ ...draft, methods: draft.methods.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)) })} />
            </label>
            <label>
              Method {i + 1} Avg Mbps
              <input type="number" step="any" value={m.avg_mbps} onChange={(e) => save({ ...draft, methods: draft.methods.map((x, j) => (j === i ? { ...x, avg_mbps: e.target.value } : x)) })} />
            </label>
            <label>
              Method {i + 1} Peak Mbps
              <input type="number" step="any" value={m.peak_mbps} onChange={(e) => save({ ...draft, methods: draft.methods.map((x, j) => (j === i ? { ...x, peak_mbps: e.target.value } : x)) })} />
            </label>
            <button type="button" className="arction-desktop-btn arction-desktop-btn--sm" aria-label={`Remove Method ${i + 1}`} onClick={() => save({ ...draft, methods: draft.methods.filter((_, j) => j !== i) })}>
              ×
            </button>
          </div>
        ))}
        <button
          type="button"
          className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
          onClick={() =>
            save({
              ...draft,
              methods: [
                ...draft.methods,
                { id: fmtHex(draft.methods.length + 1), name: "", kind: "request_response", avg_mbps: "", peak_mbps: "" },
              ],
            })
          }
        >
          + Add Method
        </button>
      </div>

      <div>
        <strong>Events (≥ 0x8000)</strong>
        {draft.events.map((ev, i) => (
          <div key={i} className="arction-socket-ep-row">
            <label>
              Event {i + 1} ID
              <input type="text" value={ev.id} onChange={(e) => save({ ...draft, events: draft.events.map((x, j) => (j === i ? { ...x, id: e.target.value } : x)) })} />
            </label>
            <label>
              Event {i + 1} Name
              <input type="text" value={ev.name} onChange={(e) => save({ ...draft, events: draft.events.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)) })} />
            </label>
            <label>
              Event {i + 1} Avg Mbps
              <input type="number" step="any" value={ev.avg_mbps} onChange={(e) => save({ ...draft, events: draft.events.map((x, j) => (j === i ? { ...x, avg_mbps: e.target.value } : x)) })} />
            </label>
            <label>
              Event {i + 1} Peak Mbps
              <input type="number" step="any" value={ev.peak_mbps} onChange={(e) => save({ ...draft, events: draft.events.map((x, j) => (j === i ? { ...x, peak_mbps: e.target.value } : x)) })} />
            </label>
            <button type="button" className="arction-desktop-btn arction-desktop-btn--sm" aria-label={`Remove Event ${i + 1}`} onClick={() => save({ ...draft, events: draft.events.filter((_, j) => j !== i) })}>
              ×
            </button>
          </div>
        ))}
        <button
          type="button"
          className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
          onClick={() =>
            save({
              ...draft,
              events: [...draft.events, { id: fmtHex(0x8001 + draft.events.length), name: "", avg_mbps: "", peak_mbps: "" }],
            })
          }
        >
          + Add Event
        </button>
      </div>

      <div>
        <strong>Eventgroups</strong>
        {draft.eventgroups.map((eg, i) => (
          <div key={i} className="arction-socket-ep-row">
            <label>
              Group {i + 1} ID
              <input type="text" value={eg.id} onChange={(e) => save({ ...draft, eventgroups: draft.eventgroups.map((x, j) => (j === i ? { ...x, id: e.target.value } : x)) })} />
            </label>
            <label>
              Group {i + 1} Name
              <input type="text" value={eg.name} onChange={(e) => save({ ...draft, eventgroups: draft.eventgroups.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)) })} />
            </label>
            <label>
              Group {i + 1} Events
              <input type="text" placeholder="0x8001" value={eg.events} onChange={(e) => save({ ...draft, eventgroups: draft.eventgroups.map((x, j) => (j === i ? { ...x, events: e.target.value } : x)) })} />
            </label>
            <label>
              Group {i + 1} Multicast IP
              <input type="text" placeholder="239.10.0.1" value={eg.multicast_ip} onChange={(e) => save({ ...draft, eventgroups: draft.eventgroups.map((x, j) => (j === i ? { ...x, multicast_ip: e.target.value } : x)) })} />
            </label>
            <label>
              Group {i + 1} Port
              <input type="number" min="1" max="65535" value={eg.multicast_port} onChange={(e) => save({ ...draft, eventgroups: draft.eventgroups.map((x, j) => (j === i ? { ...x, multicast_port: e.target.value } : x)) })} />
            </label>
            <button type="button" className="arction-desktop-btn arction-desktop-btn--sm" aria-label={`Remove Eventgroup ${i + 1}`} onClick={() => save({ ...draft, eventgroups: draft.eventgroups.filter((_, j) => j !== i) })}>
              ×
            </button>
          </div>
        ))}
        <button
          type="button"
          className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
          onClick={() =>
            save({
              ...draft,
              eventgroups: [
                ...draft.eventgroups,
                { id: String(draft.eventgroups.length + 1), name: "", events: draft.events[0]?.id ?? "0x8001", multicast_ip: "", multicast_port: "" },
              ],
            })
          }
        >
          + Add Eventgroup
        </button>
      </div>
    </fieldset>
  );
}

export function DdsConfigField({
  value,
  nodes,
  busy,
  onChange,
}: {
  value: string;
  nodes: NodeEntity[];
  busy: boolean;
  onChange: (raw: string) => void;
}) {
  const draft = parseDdsDraft(value);
  const save = (next: DdsConfigDraft) => onChange(JSON.stringify(next));
  const updateTopic = (idx: number, patch: Partial<DdsTopicDraft>) =>
    save({ ...draft, topics: draft.topics.map((t, i) => (i === idx ? { ...t, ...patch } : t)) });
  return (
    <fieldset className="arction-subitems" disabled={busy}>
      <legend>DDS Configuration</legend>
      <label>
        DDS Domain ID
        <input type="number" min="0" max="232" value={draft.domain_id} onChange={(e) => save({ ...draft, domain_id: e.target.value })} />
      </label>
      {draft.topics.map((topic, ti) => (
        <fieldset key={ti} className="arction-subitems">
          <legend>Topic {ti + 1}</legend>
          <div className="arction-socket-ep-row">
            <label>
              Topic {ti + 1} Name
              <input type="text" value={topic.name} onChange={(e) => updateTopic(ti, { name: e.target.value })} />
            </label>
            <label>
              Topic {ti + 1} Type
              <input type="text" value={topic.type_name} onChange={(e) => updateTopic(ti, { type_name: e.target.value })} />
            </label>
            <label>
              Topic {ti + 1} Avg Mbps
              <input type="number" step="any" value={topic.avg_mbps} onChange={(e) => updateTopic(ti, { avg_mbps: e.target.value })} />
            </label>
            <label>
              Topic {ti + 1} Peak Mbps
              <input type="number" step="any" value={topic.peak_mbps} onChange={(e) => updateTopic(ti, { peak_mbps: e.target.value })} />
            </label>
            <button type="button" className="arction-desktop-btn arction-desktop-btn--sm" aria-label={`Remove Topic ${ti + 1}`} onClick={() => save({ ...draft, topics: draft.topics.filter((_, i) => i !== ti) })}>
              ×
            </button>
          </div>
          <div className="arction-socket-ep-row">
            <label>
              Topic {ti + 1} Writer Reliability
              <select value={topic.qos.reliability} onChange={(e) => updateTopic(ti, { qos: { ...topic.qos, reliability: e.target.value as DdsReliability } })}>
                <option value="reliable">reliable</option>
                <option value="best_effort">best_effort</option>
              </select>
            </label>
            <label>
              Topic {ti + 1} Writer Durability
              <select value={topic.qos.durability} onChange={(e) => updateTopic(ti, { qos: { ...topic.qos, durability: e.target.value as DdsDurability } })}>
                <option value="volatile">volatile</option>
                <option value="transient_local">transient_local</option>
                <option value="transient">transient</option>
                <option value="persistent">persistent</option>
              </select>
            </label>
            <label>
              Topic {ti + 1} History
              <select value={topic.qos.history} onChange={(e) => updateTopic(ti, { qos: { ...topic.qos, history: e.target.value as "" | DdsHistory } })}>
                <option value="keep_last">keep_last</option>
                <option value="keep_all">keep_all</option>
              </select>
            </label>
            {topic.qos.history !== "keep_all" && (
              <label>
                Topic {ti + 1} Depth
                <input type="number" min="1" value={topic.qos.depth} onChange={(e) => updateTopic(ti, { qos: { ...topic.qos, depth: e.target.value } })} />
              </label>
            )}
            <label>
              Topic {ti + 1} Writer Deadline (ms)
              <input type="number" step="any" value={topic.qos.deadline_ms} onChange={(e) => updateTopic(ti, { qos: { ...topic.qos, deadline_ms: e.target.value } })} />
            </label>
            <label>
              Topic {ti + 1} Latency Budget (ms)
              <input type="number" step="any" value={topic.qos.latency_budget_ms} onChange={(e) => updateTopic(ti, { qos: { ...topic.qos, latency_budget_ms: e.target.value } })} />
            </label>
          </div>
          {topic.readers.map((reader, ri) => (
            <div key={ri} className="arction-socket-ep-row">
              <label>
                Topic {ti + 1} Reader {ri + 1} Node
                <select
                  value={reader.node}
                  onChange={(e) =>
                    updateTopic(ti, {
                      readers: topic.readers.map((r, j) => (j === ri ? { ...r, node: e.target.value } : r)),
                    })
                  }
                >
                  <option value="">Select Node</option>
                  {nodes.map((n) => (
                    <option key={n.id} value={n.id}>
                      {n.name} ({n.id})
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Topic {ti + 1} Reader {ri + 1} Reliability
                <select
                  value={reader.qos.reliability}
                  onChange={(e) =>
                    updateTopic(ti, {
                      readers: topic.readers.map((r, j) =>
                        j === ri ? { ...r, qos: { ...r.qos, reliability: e.target.value as DdsReliability } } : r,
                      ),
                    })
                  }
                >
                  <option value="reliable">reliable</option>
                  <option value="best_effort">best_effort</option>
                </select>
              </label>
              <label>
                Topic {ti + 1} Reader {ri + 1} Durability
                <select
                  value={reader.qos.durability}
                  onChange={(e) =>
                    updateTopic(ti, {
                      readers: topic.readers.map((r, j) =>
                        j === ri ? { ...r, qos: { ...r.qos, durability: e.target.value as DdsDurability } } : r,
                      ),
                    })
                  }
                >
                  <option value="volatile">volatile</option>
                  <option value="transient_local">transient_local</option>
                  <option value="transient">transient</option>
                  <option value="persistent">persistent</option>
                </select>
              </label>
              <label>
                Topic {ti + 1} Reader {ri + 1} Deadline (ms)
                <input
                  type="number"
                  step="any"
                  value={reader.qos.deadline_ms}
                  onChange={(e) =>
                    updateTopic(ti, {
                      readers: topic.readers.map((r, j) =>
                        j === ri ? { ...r, qos: { ...r.qos, deadline_ms: e.target.value } } : r,
                      ),
                    })
                  }
                />
              </label>
              <button
                type="button"
                className="arction-desktop-btn arction-desktop-btn--sm"
                aria-label={`Remove Topic ${ti + 1} Reader ${ri + 1}`}
                onClick={() => updateTopic(ti, { readers: topic.readers.filter((_, j) => j !== ri) })}
              >
                ×
              </button>
            </div>
          ))}
          <button
            type="button"
            className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
            onClick={() =>
              updateTopic(ti, {
                readers: [...topic.readers, { node: nodes[0]?.id ?? "", qos: encodeQosDraft(null) }],
              })
            }
          >
            + Add Reader QoS
          </button>
        </fieldset>
      ))}
      <button
        type="button"
        className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
        onClick={() =>
          save({
            ...draft,
            topics: [
              ...draft.topics,
              { name: "", type_name: "", qos: encodeQosDraft(null), readers: [], avg_mbps: "", peak_mbps: "" },
            ],
          })
        }
      >
        + Add DDS Topic
      </button>
    </fieldset>
  );
}
