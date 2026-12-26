import type { CommunicationPort } from "@arction/ui";
import { parseValues, protocolFields, type Field, type Values } from "./authoringFields";
import {
  defaultBandwidthForPhy,
  defaultPortPrefixForTechnology,
  phyStandardsForTechnology,
  portPhyOptions,
  portTechnologyOptions,
} from "./communicationCatalog";

export const PORT_KEYS = [
  "id",
  "name",
  "technology",
  "phy",
  "max_bandwidth_mbps",
  "description",
] as const;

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

  return {
    ...normalizePortValues(source),
    id: nextId,
    name: nextId.toUpperCase(),
  };
}

export function portFieldsFor(port: Values): Field[] {
  const techOptions = portTechnologyOptions(port.technology);
  const phyOptions = portPhyOptions(port.technology, port.phy);
  return PORT_KEYS.map<Field>((key) => ({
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
  })).concat(protocolFields(port.technology, "port"));
}

export function updatePortField(
  port: Values,
  key: string,
  value: string,
  savedPort?: Values,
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
        next.max_bandwidth_mbps = savedPort?.max_bandwidth_mbps ?? "";
      }
    }
  }
  return next;
}

export function normalizePortValues(port: Values): Values {
  const normalized: Values = {};
  for (const key of [...PORT_KEYS, "can_fd", "ethernet"]) {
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
    for (const key of [...PORT_KEYS, "can_fd", "ethernet"]) {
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
