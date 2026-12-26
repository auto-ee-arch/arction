import type { Values } from "./authoringFields";
import type { PagesModelBundle } from "@arction/ui";

export function portOccupancy(bundle: PagesModelBundle, node: string, port: string) {
  const links = bundle.model.links.filter(link =>
    (link.from_node === node && link.from_port === port) ||
    (link.to_node === node && link.to_port === port));
  return links.length ? `used by ${links.map(link => link.id).join(", ")}` : "free";
}

function portLimit(bundle: PagesModelBundle, values: Values) {
  const speed = (node: string, port: string) => bundle.model.nodes
    .find(n => n.id === node)?.ports?.find(p => p.id === port)?.max_bandwidth_mbps;
  const from = speed(values.from_node, values.from_port);
  const to = speed(values.to_node, values.to_port);
  return from != null && to != null ? Math.min(from, to) : undefined;
}

export function withLinkBandwidth(bundle: PagesModelBundle, next: Values, previous?: Values): Values {
  // YAML has no override flag. Preserve an existing cap if the old limit is unknown.
  const oldLimit = previous && portLimit(bundle, previous);
  const savedCap = previous?.max_bandwidth_mbps &&
    (oldLimit == null || Number(previous.max_bandwidth_mbps) < oldLimit);
  const mode = next.bandwidthMode ?? (savedCap ? "manual" : "auto");
  if (mode === "manual") return { ...next, bandwidthMode: mode };
  const limit = portLimit(bundle, next);
  if (limit == null && !next.bandwidthMode && oldLimit == null) return next;
  return { ...next, max_bandwidth_mbps: limit == null ? "" : String(limit), bandwidthMode: mode };
}
