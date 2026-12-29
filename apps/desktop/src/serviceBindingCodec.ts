import {
  isMulticastIp,
  parseIp,
  type DdsConfig,
  type DdsDurability,
  type DdsHistory,
  type DdsQos,
  type DdsReliability,
  type ServiceEndpoint,
  type SocketProtocol,
  type SomeIpConfig,
  type SomeIpMethodKind,
  type SomeIpTransport,
} from "@arction/ui";
import { parseL4PortValue } from "./SocketEndpoints";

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

export function fmtHex(n?: number | null): string {
  return n == null ? "" : "0x" + n.toString(16).toUpperCase().padStart(4, "0");
}

export function fmtNum(n?: number | null): string {
  return n == null ? "" : String(n);
}

export function parseUintId(raw: string, label: string, max: number): number {
  const text = raw.trim();
  if (!text) throw new Error(`${label} is required.`);
  if (!/^(?:0x[0-9a-fA-F]+|\d+)$/.test(text)) {
    throw new Error(`${label} must be a non-negative integer (decimal or 0x hex).`);
  }
  const n = text.toLowerCase().startsWith("0x")
    ? Number.parseInt(text.slice(2), 16)
    : Number(text);
  if (!Number.isSafeInteger(n) || n < 0 || n > max) {
    throw new Error(`${label} must be in 0..${max}.`);
  }
  return n;
}

export function tryParseUint(raw: string): number | null {
  const text = raw.trim();
  if (!text || !/^(?:0x[0-9a-fA-F]+|\d+)$/.test(text)) return null;
  const n = text.toLowerCase().startsWith("0x")
    ? Number.parseInt(text.slice(2), 16)
    : Number(text);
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

function assertPeakGteAvg(label: string, avg?: number, peak?: number) {
  if (avg != null && peak != null && peak < avg) {
    throw new Error(`${label} peak_mbps (${peak}) must be >= avg_mbps (${avg}).`);
  }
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

export function parseEndpointDraft(raw: string): ServiceEndpointDraft {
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

export function parseConsumersDraft(raw: string): ServiceEndpointDraft[] {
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

export function stripEndpointDraftMajorVersion(raw: string): string {
  const draft = parseEndpointDraft(raw);
  return draft.major_version ? JSON.stringify({ ...draft, major_version: "" }) : raw;
}

export function stripConsumersDraftMajorVersion(raw: string): string {
  const list = parseConsumersDraft(raw);
  if (!list.some((ep) => ep.major_version)) return raw;
  return JSON.stringify(list.map((ep) => ({ ...ep, major_version: "" })));
}

export function parseServiceEndpoint(
  raw: string,
  label: string,
  allowDynamic: boolean,
  isSomeip: boolean,
): ServiceEndpoint {
  return validateEndpointDraft(parseEndpointDraft(raw), label, allowDynamic, isSomeip);
}

export function parseServiceConsumers(raw: string, isSomeip: boolean): ServiceEndpoint[] {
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

export function parseSomeIpDraft(raw: string): SomeIpConfigDraft {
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
  if (d.sd_multicast_ip.trim()) {
    const ip = d.sd_multicast_ip.trim();
    if (!parseIp(ip) || !isMulticastIp(ip)) {
      throw new Error(`SD multicast_ip '${ip}' must be a valid IPv4 multicast address (224.0.0.0/4).`);
    }
    sd.multicast_ip = ip;
  }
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
      assertPeakGteAvg(`Method '${name}'`, avg, peak);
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
      assertPeakGteAvg(`Event '${name}'`, avg, peak);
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
      assertPeakGteAvg(`Field '${name}'`, avg, peak);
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
        .map((tok) => {
          const evId = parseUintId(tok, `Eventgroup ${name} event ID`, 0xffff);
          if (evId < 0x8000) throw new Error(`Eventgroup '${name}' event ID ${fmtHex(evId)} must be >= 0x8000.`);
          return evId;
        });
      if (!events.length) throw new Error(`Eventgroup '${name}' must reference at least one event ID.`);
      if (new Set(events).size !== events.length) {
        throw new Error(`Eventgroup '${name}' lists duplicate event IDs.`);
      }
      const out: NonNullable<SomeIpConfig["eventgroups"]>[number] = { id, name, events };
      const mcastIp = eg.multicast_ip.trim();
      if (mcastIp) {
        if (!parseIp(mcastIp) || !isMulticastIp(mcastIp)) {
          throw new Error(`Eventgroup '${name}' multicast_ip '${mcastIp}' must be a valid IPv4 multicast address (224.0.0.0/4).`);
        }
        out.multicast_ip = mcastIp;
      }
      const port = parseOptionalUint(eg.multicast_port, `Eventgroup ${name} multicast_port`, 1, 65535);
      if (port != null) {
        if (!mcastIp) throw new Error(`Eventgroup '${name}' multicast_port requires multicast_ip.`);
        out.multicast_port = port;
      }
      return out;
    });
  }
  return cfg;
}

export function encodeQosDraft(qos?: DdsQos | null): DdsQosDraft {
  return {
    reliability: qos?.reliability ?? "reliable",
    durability: qos?.durability ?? "volatile",
    history: qos?.history ?? "",
    depth: fmtNum(qos?.depth),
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

export function parseDdsDraft(raw: string): DdsConfigDraft {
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
    assertPeakGteAvg(`Topic '${name}'`, avg, peak);
    if (avg != null) out.avg_mbps = avg;
    if (peak != null) out.peak_mbps = peak;
    return out;
  });
  return { domain_id, topics };
}
