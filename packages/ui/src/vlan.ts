import type { LinkEntity, NetworkEntity } from "./types";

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
