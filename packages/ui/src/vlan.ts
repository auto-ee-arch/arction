import { isEthernetNetwork } from "./types";
import type { LinkEntity, NetworkEntity, PagesModelBundle, PortEthernet, ServiceBinding, SocketConnection } from "./types";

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

export function formatVlanWithSubnet(
  vlan: { id: number; name?: string | null; subnet?: string | null } | undefined,
  vid: number,
): string {
  const name = vlan?.name ? ` · ${vlan.name}` : "";
  const subnet = vlan?.subnet ? ` (${vlan.subnet})` : "";
  return `VLAN ${vid}${name}${subnet}`;
}

export interface TopologyPathHighlight {
  nodes: Set<string>;
  links: Set<string>;
  ports: Map<string, Set<string>>;
}

export function addHighlightPort(
  ports: Map<string, Set<string>>,
  nodeId: string,
  portId: string | null | undefined,
): void {
  if (!portId) return;
  let members = ports.get(nodeId);
  if (!members) {
    members = new Set<string>();
    ports.set(nodeId, members);
  }
  members.add(portId);
}

export type EthernetHighlight = TopologyPathHighlight;

function membership(port: PortEthernet | undefined, vid: number) {
  if (port?.pvid === vid) return "untagged";
  if (port?.tagged_vlans?.includes(vid)) return "tagged";
  if (port?.pvid != null || port?.tagged_vlans?.length) return "excluded";
  return undefined;
}

function compatible(from: ReturnType<typeof membership>, to: ReturnType<typeof membership>) {
  return from !== "excluded" && to !== "excluded" && (!from || !to || from === to);
}

// Each set describes a whole graph for one VID. Combining graphs would allow
// a path to change VID mid-route. An undefined VID covers unrestricted Links.
export function vlanLinkSets(model: PagesModelBundle["model"], declared?: number) {
  const catalogs = new Map(model.networks.filter(isEthernetNetwork).map(n =>
    [n.id, new Set(n.ethernet?.vlans.map(v => v.id))]));
  const ports = new Map(model.nodes.map(n => [n.id, new Map(n.ports?.map(p => [p.id, p.ethernet]))]));
  const candidates = new Set<number | undefined>([declared]);
  const wires = model.links.map(link => {
    const from = ports.get(link.from_node)?.get(link.from_port ?? "");
    const to = ports.get(link.to_node ?? "")?.get(link.to_port ?? "");
    const effNet = link.network ?? from?.vlan_network ?? to?.vlan_network ?? "";
    const catalog = catalogs.get(effNet);
    const allowed = link.ethernet?.allowed_vlans;
    const members = [from, to].flatMap(p => [...(p?.tagged_vlans ?? []), ...(p?.pvid ? [p.pvid] : [])]);
    if (declared == null) {
      for (const id of allowed ?? (catalog?.size ? catalog : members)) candidates.add(id);
    }
    return {id: link.id, catalog, allowed, from, to, unrestricted: !catalog?.size && !allowed && !members.length};
  });
  const distinct = new Map<string, Set<string>>();
  for (const vid of candidates) {
    const ids = wires.filter(w => vid == null ? w.unrestricted :
      w.catalog?.has(vid) !== false && w.allowed?.includes(vid) !== false &&
      compatible(membership(w.from, vid), membership(w.to, vid))).map(w => w.id);
    distinct.set(JSON.stringify(ids), new Set(ids));
  }
  return [...distinct.values()];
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
    addHighlightPort(ports, node, port);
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
          !compatible(from, to)) continue;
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

export function resolveEffectiveSocketVlan(
  bundle: PagesModelBundle,
  explicitVlan: number | undefined,
  pduIds: string[],
): number | undefined {
  if (explicitVlan != null) return explicitVlan;
  const pduById = new Map((bundle.model.pdus ?? []).map((p) => [p.id, p]));
  const ifaceById = new Map(bundle.model.interfaces.map((i) => [i.id, i]));
  const elementToIface = new Map(
    bundle.model.interfaces.flatMap((i) =>
      (i.data_elements ?? []).map((de) => [de.id, i] as const),
    ),
  );
  const vlans = new Set<number>();
  for (const pduId of pduIds) {
    const pdu = pduById.get(pduId);
    for (const m of pdu?.mappings ?? []) {
      const iface = m.element
        ? elementToIface.get(m.element)
        : m.interface
          ? ifaceById.get(m.interface)
          : undefined;
      if (!iface) continue;
      const vid = iface.vlan_id ?? bundle.budgets.network.routes[iface.id]?.vlan_id;
      if (vid != null) vlans.add(vid);
    }
  }
  return vlans.size === 1 ? [...vlans][0] : undefined;
}

export function carrierVlanLabel(
  bundle: PagesModelBundle,
  carrier: SocketConnection | ServiceBinding,
): string | undefined {
  const routes = bundle.budgets.network.routes;
  const isSocket = "pdus" in carrier;
  const vid = isSocket
    ? resolveEffectiveSocketVlan(bundle, carrier.vlan_id ?? undefined, carrier.pdus)
    : carrier.vlan_id ?? bundle.model.interfaces.find(i => i.id === carrier.interface)?.vlan_id
      ?? routes[carrier.interface]?.vlan_id;
  if (vid == null) return undefined;
  const candidates = isSocket
    ? bundle.socket_carrier_networks?.[carrier.id]
    : routes[carrier.interface]?.traversed_networks;
  const nets = bundle.model.networks.filter(n => carrier.network
    ? n.id === carrier.network
    : candidates?.includes(n.id) && isEthernetNetwork(n));
  const vlan = nets.length === 1 ? nets[0].ethernet?.vlans.find(v => v.id === vid) : undefined;
  return formatVlanWithSubnet(vlan, vid);
}
