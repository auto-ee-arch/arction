import type { LinkEntity, NetworkEntity, PagesModelBundle, PortEthernet } from "./types";

export function boundNetwork(links: LinkEntity[], node: string, port: string) {
  return links.find(l => l.network && (
    (l.from_node === node && l.from_port === port) ||
    (l.to_node === node && l.to_port === port)
  ))?.network;
}

export function vlanLabel(network: NetworkEntity | undefined, vid: number) {
  const name = network?.ethernet?.vlans.find(v => v.id === vid)?.name;
  return name ? `${vid} · ${name}` : String(vid);
}

export interface EthernetHighlight {
  nodes: Set<string>;
  links: Set<string>;
  ports: Map<string, Set<string>>;
}

function membership(port: PortEthernet | undefined, vid: number) {
  if (port?.pvid === vid) return "untagged";
  if (port?.tagged_vlans?.includes(vid)) return "tagged";
  if (port?.pvid != null || port?.tagged_vlans?.length) return "excluded";
  return undefined;
}

export function ethernetHighlight(
  model: PagesModelBundle["model"], network: NetworkEntity, vid?: number,
): EthernetHighlight {
  const links = new Set<string>();
  const nodes = new Set<string>();
  const ports = new Map<string, Set<string>>();
  const configs = new Map(model.nodes.map(node => [
    node.id, new Map(node.ports?.map(p => [p.id, p.ethernet])),
  ]));
  function markPort(node: string, port: string) {
    nodes.add(node);
    const members = ports.get(node) ?? new Set<string>();
    members.add(port);
    ports.set(node, members);
  }

  for (const link of model.links) {
    if (link.network !== network.id) continue;
    if (vid !== undefined) {
      // Keep explicitly configured members visible even if the wire blocks this VID.
      const endpoint = (node?: string | null, port?: string | null) => {
        if (!node || !port) return undefined;
        const mode = membership(configs.get(node)?.get(port), vid);
        if (mode && mode !== "excluded") markPort(node, port);
        return mode;
      };
      const from = endpoint(link.from_node, link.from_port);
      const to = endpoint(link.to_node, link.to_port);
      if (link.ethernet?.allowed_vlans?.includes(vid) === false ||
          from === "excluded" || to === "excluded" || (from && to && from !== to)) continue;
    }
    links.add(link.id);
    nodes.add(link.from_node);
    if (link.to_node) nodes.add(link.to_node);
  }
  for (const node of model.nodes) {
    for (const port of node.ports ?? []) {
      if (port.ethernet?.vlan_network !== network.id) continue;
      const mode = vid === undefined ? undefined : membership(port.ethernet, vid);
      if (vid === undefined || mode === "tagged" || mode === "untagged") markPort(node.id, port.id);
    }
  }
  return {nodes, links, ports};
}
