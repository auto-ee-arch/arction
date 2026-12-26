import type { Values } from "./authoringFields";
import { isEthernetNetwork, type LinkEntity, type PagesModelBundle } from "@arction/ui";

export function linkNetwork(bundle: PagesModelBundle, link: Values | LinkEntity) {
  const { nodes, networks } = bundle.model;
  const endpoint = (node: string, port?: string | null) => {
    const p = nodes.find(n => n.id === node)?.ports?.find(p => p.id === port);
    if (!p || !/ethernet|^eth$/i.test(p.technology ?? "")) return undefined;
    const id = p.ethernet?.vlan_network;
    return id && networks.some(n => n.id === id && isEthernetNetwork(n)) ? id : undefined;
  };
  const from = endpoint(link.from_node, link.from_port);
  const to = link.to_node ? endpoint(link.to_node, link.to_port) : undefined;
  const source = link.from_node + "." + link.from_port;
  const target = link.to_node + "." + link.to_port;
  const conflict = from && to && from !== to;
  const inherited = link.to_node && !conflict ? from || to : undefined;
  const error = conflict
    ? `Network conflict: ${source} uses '${from}' but ${target} uses '${to}'. Choose the same Network on both ports.`
    : link.network && (from || to) && link.network !== (from || to)
      ? `Network conflict: ${from ? source : target} uses '${from || to}' but the Link specifies '${link.network}'.`
      : undefined;
  return { from, to, inherited, effective: link.network || inherited, error };
}

export function portCatalog(bundle: PagesModelBundle, node: string, port: string) {
  const link = bundle.model.links.find(l =>
    (l.from_node === node && l.from_port === port) || (l.to_node === node && l.to_port === port));
  if (!link) return {};
  if (link.network && !bundle.inherited_link_ids?.includes(link.id)) return { bound: link.network };
  const { from, to } = linkNetwork(bundle, link);
  return { peer: link.from_node === node ? to : from };
}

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
