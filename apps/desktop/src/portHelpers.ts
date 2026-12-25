import type { CommunicationPort } from "@arction/ui";
import {
  PORT_TECHNOLOGY_OPTIONS,
  defaultBandwidthForPhy,
  parseValues,
  phyStandardsForTechnology,
  type Field,
  type Values,
} from "./authoringFields";

export const PORT_KEYS = [
  "id",
  "name",
  "technology",
  "phy",
  "max_bandwidth_mbps",
  "description",
] as const;

export function defaultPortPrefixForTechnology(technology: string): string {
  switch (technology.trim().toLowerCase()) {
    case "ethernet":
      return "eth";
    case "can_fd":
      return "canfd";
    case "can":
      return "can";
    case "lin":
      return "lin";
    case "flexray":
      return "fr";
    case "gmsl":
      return "gmsl";
    case "lvds":
      return "lvds";
    default:
      return "port";
  }
}

export function defaultPhyForTechnology(technology: string): string {
  switch (technology.trim().toLowerCase()) {
    case "ethernet":
      return "1000BASE-T1";
    case "can_fd":
      return "CAN-FD-5M";
    case "can":
      return "HS-CAN-500k";
    case "lin":
      return "LIN-2.1";
    case "flexray":
      return "FlexRay-10M";
    case "gmsl":
      return "GMSL2";
    case "lvds":
      return "LVDS-3G";
    default:
      return phyStandardsForTechnology(technology)[0]?.value ?? "";
  }
}

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function nextPortNumber(ports: Values[], prefix: string): number {
  const trimmed = prefix.trim();
  if (!trimmed) return 0;
  const pattern = new RegExp(`^${escapeRegExp(trimmed)}(\\d+)$`, "i");
  let max = -1;
  for (const port of ports) {
    const id = (port.id ?? "").trim();
    const match = pattern.exec(id);
    if (match) {
      const n = Number(match[1]);
      if (Number.isSafeInteger(n) && n > max) {
        max = n;
      }
    }
  }
  return max + 1;
}

export interface BatchPortSpec {
  count: number;
  prefix: string;
  startIndex: number;
  technology: string;
  phy: string;
  maxBandwidthMbps: string;
}

export function generateBatchPorts(
  existingPorts: Values[],
  spec: BatchPortSpec,
): Values[] {
  const count = Math.max(1, Math.min(64, Math.floor(spec.count)));
  const prefix = spec.prefix.trim() || defaultPortPrefixForTechnology(spec.technology);
  const usedIds = new Set(
    existingPorts.map((p) => (p.id ?? "").trim().toLowerCase()).filter(Boolean),
  );
  const generated: Values[] = [];
  let cursor = Math.max(0, Math.floor(spec.startIndex));

  while (generated.length < count) {
    const id = `${prefix}${cursor}`;
    cursor += 1;
    if (usedIds.has(id.toLowerCase())) continue;
    usedIds.add(id.toLowerCase());
    const entry: Values = {
      id,
      name: id.toUpperCase(),
    };
    if (spec.technology.trim()) entry.technology = spec.technology.trim();
    if (spec.phy.trim()) entry.phy = spec.phy.trim();
    if (spec.maxBandwidthMbps.trim()) {
      entry.max_bandwidth_mbps = spec.maxBandwidthMbps.trim();
    }
    generated.push(entry);
  }
  return generated;
}

export function duplicatePort(existingPorts: Values[], source: Values): Values {
  const srcId = (source.id ?? "").trim();
  const match = /^(.*?)(\d+)$/.exec(srcId);
  const basePrefix =
    (match ? match[1] : srcId) ||
    defaultPortPrefixForTechnology(source.technology ?? "");
  const start = nextPortNumber(existingPorts, basePrefix);
  const usedIds = new Set(
    existingPorts.map((p) => (p.id ?? "").trim().toLowerCase()).filter(Boolean),
  );
  let cursor = start;
  let nextId = `${basePrefix}${cursor}`;
  while (usedIds.has(nextId.toLowerCase())) {
    cursor += 1;
    nextId = `${basePrefix}${cursor}`;
  }

  const next: Values = {
    ...normalizePortValues(source),
    id: nextId,
    name: nextId.toUpperCase(),
  };
  return next;
}

export function portFieldsFor(port: Values): Field[] {
  const currentTech = (port.technology ?? "").trim();
  const techOptions = [
    { value: "", label: "(none)" },
    ...PORT_TECHNOLOGY_OPTIONS,
    ...(currentTech &&
    !PORT_TECHNOLOGY_OPTIONS.some((o) => o.value === currentTech)
      ? [{ value: currentTech, label: currentTech }]
      : []),
  ];
  const phyStandards = phyStandardsForTechnology(currentTech);
  const currentPhy = (port.phy ?? "").trim();
  const phyOptions = [
    { value: "", label: "(none)" },
    ...phyStandards.map((s) => ({ value: s.value, label: s.label })),
    ...(currentPhy && !phyStandards.some((s) => s.value === currentPhy)
      ? [{ value: currentPhy, label: currentPhy }]
      : []),
  ];
  return PORT_KEYS.map((key) => ({
    key,
    label: `port.${key}`,
    path: [key],
    required: key === "id",
    type:
      key === "max_bandwidth_mbps"
        ? "number"
        : key === "technology" || key === "phy"
          ? "select"
          : "text",
    options:
      key === "technology"
        ? techOptions
        : key === "phy"
          ? phyOptions
          : undefined,
  }));
}

export function updatePortField(
  port: Values,
  key: string,
  value: string,
  initialPort?: Values,
): Values {
  const next: Values = { ...port, [key]: value };
  if (key === "technology") {
    const trimmedTech = value.trim();
    const currentPhy = (next.phy ?? "").trim();
    if (
      trimmedTech &&
      currentPhy &&
      !phyStandardsForTechnology(trimmedTech).some((s) => s.value === currentPhy)
    ) {
      next.phy = "";
    }
  } else if (key === "phy") {
    const matchedBandwidth = defaultBandwidthForPhy(value);
    if (matchedBandwidth !== undefined) {
      next.max_bandwidth_mbps = String(matchedBandwidth);
    } else if (!value.trim()) {
      const prevDefault = defaultBandwidthForPhy(port.phy);
      if (
        prevDefault !== undefined &&
        (port.max_bandwidth_mbps ?? "").trim() === String(prevDefault)
      ) {
        next.max_bandwidth_mbps = initialPort?.max_bandwidth_mbps ?? "";
      }
    }
  }
  return next;
}

export function normalizePortValues(port: Values): Values {
  const normalized: Values = {};
  for (const key of PORT_KEYS) {
    const val = (port[key] ?? "").trim();
    if (val !== "") {
      normalized[key] = val;
    }
  }
  return normalized;
}

export function portsEqual(a: Values[], b: Values[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const na = normalizePortValues(a[i]);
    const nb = normalizePortValues(b[i]);
    for (const key of PORT_KEYS) {
      if ((na[key] ?? "") !== (nb[key] ?? "")) return false;
    }
  }
  return true;
}

export function parsePorts(ports: Values[]): CommunicationPort[] {
  const ids = new Set<string>();
  return ports.map((port) => {
    const parsed = parseValues(portFieldsFor(port), port);
    const id = String(parsed.id);
    if (ids.has(id)) throw new Error(`Duplicate port ID '${id}'.`);
    ids.add(id);
    return { ...parsed, id };
  });
}
