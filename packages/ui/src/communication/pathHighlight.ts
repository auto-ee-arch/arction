import {
  isEthernetNetwork,
  resolveNetworkTopology,
  type Frame,
  type LinkEntity,
  type NetworkEntity,
  type PagesModelBundle,
  type Pdu,
  type ScheduleTable,
  type SocketConnection,
} from "../types";
import { vlanLinkSets, type EthernetHighlight } from "../vlan";

function effectiveLinkNetwork(
  link: LinkEntity,
  portNetworkByNodePort: Map<string, string>,
): string | undefined {
  if (link.network) return link.network;
  if (link.from_port) {
    const net = portNetworkByNodePort.get(`${link.from_node}:${link.from_port}`);
    if (net) return net;
  }
  if (link.to_node && link.to_port) {
    const net = portNetworkByNodePort.get(`${link.to_node}:${link.to_port}`);
    if (net) return net;
  }
  return undefined;
}

function segmentLinksBetween(
  fromNode: string,
  toNode: string,
  allowedLinkIds: Set<string>,
  linkById: Map<string, LinkEntity>,
): Set<string> | null {
  if (fromNode === toNode) return new Set<string>();

  const adj = new Map<string, Array<{ nbr: string; linkId: string }>>();
  const addEdge = (u: string, v: string, linkId: string) => {
    if (u === v) return;
    let uList = adj.get(u);
    if (!uList) {
      uList = [];
      adj.set(u, uList);
    }
    uList.push({ nbr: v, linkId });
    let vList = adj.get(v);
    if (!vList) {
      vList = [];
      adj.set(v, vList);
    }
    vList.push({ nbr: u, linkId });
  };

  for (const linkId of allowedLinkIds) {
    const link = linkById.get(linkId);
    if (!link) continue;
    const u = `node:${link.from_node}`;
    const v = link.to_node
      ? `node:${link.to_node}`
      : link.network
        ? `net:${link.network}`
        : null;
    if (!v) continue;
    addEdge(u, v, linkId);
  }

  const start = `node:${fromNode}`;
  const target = `node:${toNode}`;
  if (!adj.has(start) || !adj.has(target)) return null;

  // Prune degree-1 dead-end branches other than start/target (mirrors arction-core socket routing).
  const degree = new Map<string, number>();
  for (const [v, edges] of adj.entries()) {
    degree.set(v, edges.length);
  }
  const removedVertices = new Set<string>();
  const removedLinks = new Set<string>();
  const leaves: string[] = [];
  for (const [v, d] of degree.entries()) {
    if (v !== start && v !== target && d <= 1) {
      leaves.push(v);
    }
  }
  while (leaves.length > 0) {
    const leaf = leaves.shift()!;
    if (removedVertices.has(leaf)) continue;
    removedVertices.add(leaf);
    for (const { nbr, linkId } of adj.get(leaf) ?? []) {
      if (removedLinks.has(linkId)) continue;
      removedLinks.add(linkId);
      const nextDeg = Math.max(0, (degree.get(nbr) ?? 0) - 1);
      degree.set(nbr, nextDeg);
      if (nbr !== start && nbr !== target && nextDeg <= 1 && !removedVertices.has(nbr)) {
        leaves.push(nbr);
      }
    }
  }

  const visited = new Set<string>([start]);
  const queue: string[] = [start];
  const componentLinks = new Set<string>();
  while (queue.length > 0) {
    const curr = queue.shift()!;
    for (const { nbr, linkId } of adj.get(curr) ?? []) {
      if (removedLinks.has(linkId) || removedVertices.has(nbr)) continue;
      componentLinks.add(linkId);
      if (!visited.has(nbr)) {
        visited.add(nbr);
        queue.push(nbr);
      }
    }
  }
  return visited.has(target) ? componentLinks : null;
}

function shortestPathLinks(
  fromNode: string,
  toNode: string,
  candidateLinks: LinkEntity[],
): Set<string> | null {
  if (fromNode === toNode) return new Set<string>();
  const adj = new Map<string, Array<{ nbr: string; linkId: string }>>();
  const addEdge = (u: string, v: string, linkId: string) => {
    if (u === v) return;
    const uList = adj.get(u) ?? [];
    uList.push({ nbr: v, linkId });
    adj.set(u, uList);
    const vList = adj.get(v) ?? [];
    vList.push({ nbr: u, linkId });
    adj.set(v, vList);
  };
  for (const link of candidateLinks) {
    const u = `node:${link.from_node}`;
    const v = link.to_node
      ? `node:${link.to_node}`
      : link.network
        ? `net:${link.network}`
        : null;
    if (v) addEdge(u, v, link.id);
  }
  const start = `node:${fromNode}`;
  const target = `node:${toNode}`;
  if (!adj.has(start) || !adj.has(target)) return null;

  const prev = new Map<string, { parent: string; linkId: string }>();
  const visited = new Set<string>([start]);
  const queue: string[] = [start];
  while (queue.length > 0) {
    const curr = queue.shift()!;
    if (curr === target) break;
    for (const { nbr, linkId } of adj.get(curr) ?? []) {
      if (visited.has(nbr)) continue;
      visited.add(nbr);
      prev.set(nbr, { parent: curr, linkId });
      queue.push(nbr);
    }
  }
  if (!visited.has(target)) return null;
  const result = new Set<string>();
  let curr = target;
  while (curr !== start) {
    const step = prev.get(curr);
    if (!step) break;
    result.add(step.linkId);
    curr = step.parent;
  }
  return result;
}

/**
 * Projects a selected communication entity (`Frame`, `ScheduleTable`, `SocketConnection`,
 * or `PDU`) onto its actual physical carrier `Network`(s), traversed `Link`(s), and
 * endpoint/switch `Node`(s) on the Communication Topology canvas (ADR 0016).
 */
export function communicationPathHighlight(
  bundle: PagesModelBundle,
  entityId: string | null | undefined,
): EthernetHighlight | undefined {
  if (!entityId) return undefined;
  const model = bundle.model;
  const frame = model.frames?.find((f) => f.id === entityId);
  const scheduleTable = !frame ? model.schedule_tables?.find((t) => t.id === entityId) : undefined;
  const socket = !frame && !scheduleTable
    ? model.socket_connections?.find((s) => s.id === entityId)
    : undefined;
  const pdu = !frame && !scheduleTable && !socket
    ? model.pdus?.find((p) => p.id === entityId)
    : undefined;

  if (!frame && !scheduleTable && !socket && !pdu) {
    return undefined;
  }

  const nodes = new Set<string>();
  const links = new Set<string>();
  const ports = new Map<string, Set<string>>();

  const netById = new Map<string, NetworkEntity>(model.networks.map((n) => [n.id, n]));
  const linkById = new Map<string, LinkEntity>(model.links.map((l) => [l.id, l]));
  const pduById = new Map<string, Pdu>((model.pdus ?? []).map((p) => [p.id, p]));
  const frameById = new Map<string, Frame>((model.frames ?? []).map((f) => [f.id, f]));

  const portNetworkByNodePort = new Map<string, string>();
  for (const node of model.nodes) {
    for (const port of node.ports ?? []) {
      if (port.ethernet?.vlan_network) {
        portNetworkByNodePort.set(`${node.id}:${port.id}`, port.ethernet.vlan_network);
      }
    }
  }

  const elementToInterface = new Map<string, string>();
  for (const iface of model.interfaces) {
    for (const element of iface.data_elements ?? []) {
      elementToInterface.set(element.id, iface.id);
    }
  }

  const funcToNode = new Map<string, string>();
  for (const alloc of model.function_allocations) {
    funcToNode.set(alloc.function, alloc.node);
  }
  const ifaceById = new Map(model.interfaces.map((i) => [i.id, i]));

  const markPort = (nodeId: string, portId: string | null | undefined) => {
    if (!portId) return;
    let set = ports.get(nodeId);
    if (!set) {
      set = new Set<string>();
      ports.set(nodeId, set);
    }
    set.add(portId);
  };

  const addCanvasNetwork = (netId: string | null | undefined) => {
    if (!netId) return;
    const net = netById.get(netId);
    if (net && !isEthernetNetwork(net)) {
      nodes.add(net.id);
    }
  };

  const addLink = (link: LinkEntity) => {
    links.add(link.id);
    nodes.add(link.from_node);
    markPort(link.from_node, link.from_port);
    if (link.to_node) {
      nodes.add(link.to_node);
      markPort(link.to_node, link.to_port);
    } else if (link.network) {
      addCanvasNetwork(link.network);
    }
  };

  const resolvePduInterfaceIds = (targetPdu: Pdu | undefined): string[] => {
    if (!targetPdu) return [];
    const seen = new Set<string>();
    for (const mapping of targetPdu.mappings) {
      if (mapping.interface) {
        seen.add(mapping.interface);
      } else if (mapping.element) {
        const ifaceId = elementToInterface.get(mapping.element);
        if (ifaceId) seen.add(ifaceId);
      }
    }
    return Array.from(seen);
  };

  const projectFrame = (targetFrame: Frame) => {
    addCanvasNetwork(targetFrame.network);
    const sender = "transmitter" in targetFrame ? targetFrame.transmitter : targetFrame.publisher;
    nodes.add(sender);

    const ifaceIds = resolvePduInterfaceIds(pduById.get(targetFrame.pdu));
    let matchedRouteLink = false;
    for (const ifaceId of ifaceIds) {
      const route = bundle.budgets.network.routes[ifaceId];
      for (const linkId of route?.traversed_links ?? []) {
        const link = linkById.get(linkId);
        if (link && effectiveLinkNetwork(link, portNetworkByNodePort) === targetFrame.network) {
          addLink(link);
          matchedRouteLink = true;
        }
      }
    }

    if (!matchedRouteLink) {
      const endpointNodes = new Set<string>([sender]);
      for (const ifaceId of ifaceIds) {
        const iface = ifaceById.get(ifaceId);
        if (!iface) continue;
        if (iface.producer) {
          const pNode = funcToNode.get(iface.producer);
          if (pNode) endpointNodes.add(pNode);
        }
        for (const consumer of iface.consumers) {
          const cNode = funcToNode.get(consumer);
          if (cNode) endpointNodes.add(cNode);
        }
      }
      for (const link of model.links) {
        if (effectiveLinkNetwork(link, portNetworkByNodePort) !== targetFrame.network) continue;
        if (
          endpointNodes.has(link.from_node) ||
          (link.to_node && endpointNodes.has(link.to_node))
        ) {
          addLink(link);
        }
      }
    }
  };

  const projectScheduleTable = (table: ScheduleTable) => {
    addCanvasNetwork(table.network);
    for (const slot of table.slots) {
      const slotFrame = frameById.get(slot.frame);
      if (slotFrame) {
        projectFrame(slotFrame);
      }
    }
  };

  const projectSocket = (sc: SocketConnection) => {
    addCanvasNetwork(sc.network);
    nodes.add(sc.provider.node);
    for (const consumer of sc.consumers) {
      nodes.add(consumer.node);
    }

    const ifaceIds = new Set<string>();
    for (const pduId of sc.pdus) {
      for (const ifaceId of resolvePduInterfaceIds(pduById.get(pduId))) {
        ifaceIds.add(ifaceId);
      }
    }

    const allowedVlanLinks = sc.vlan_id != null
      ? vlanLinkSets(model, sc.vlan_id).reduce((acc, set) => {
          set.forEach((id) => acc.add(id));
          return acc;
        }, new Set<string>())
      : null;

    const fallbackCandidates = model.links.filter((link) => {
      const effNet = effectiveLinkNetwork(link, portNetworkByNodePort);
      const net = effNet ? netById.get(effNet) : undefined;
      if (net && resolveNetworkTopology(net) === "bus" && !isEthernetNetwork(net)) {
        return false;
      }
      if (sc.network && effNet && effNet !== sc.network) {
        return false;
      }
      if (allowedVlanLinks && !allowedVlanLinks.has(link.id)) {
        return false;
      }
      return true;
    });

    for (const consumer of sc.consumers) {
      if (consumer.node === sc.provider.node) continue;
      let foundRouteSegment = false;
      for (const ifaceId of ifaceIds) {
        const route = bundle.budgets.network.routes[ifaceId];
        if (!route?.traversed_links.length) continue;
        const seg = segmentLinksBetween(
          sc.provider.node,
          consumer.node,
          new Set(route.traversed_links),
          linkById,
        );
        if (seg && seg.size > 0) {
          foundRouteSegment = true;
          for (const linkId of seg) {
            const link = linkById.get(linkId);
            if (link) addLink(link);
          }
        }
      }
      if (!foundRouteSegment) {
        const fallback = shortestPathLinks(sc.provider.node, consumer.node, fallbackCandidates);
        if (fallback) {
          for (const linkId of fallback) {
            const link = linkById.get(linkId);
            if (link) addLink(link);
          }
        }
      }
    }
  };

  const projectPdu = (targetPdu: Pdu) => {
    const carryingFrames = (model.frames ?? []).filter((f) => f.pdu === targetPdu.id);
    const carryingSockets = (model.socket_connections ?? []).filter((s) =>
      s.pdus.includes(targetPdu.id),
    );
    for (const carryingFrame of carryingFrames) {
      projectFrame(carryingFrame);
    }
    for (const carryingSocket of carryingSockets) {
      projectSocket(carryingSocket);
    }
    if (carryingFrames.length === 0 && carryingSockets.length === 0) {
      for (const ifaceId of resolvePduInterfaceIds(targetPdu)) {
        const route = bundle.budgets.network.routes[ifaceId];
        for (const linkId of route?.traversed_links ?? []) {
          const link = linkById.get(linkId);
          if (link) addLink(link);
        }
        for (const netId of route?.traversed_networks ?? []) {
          addCanvasNetwork(netId);
        }
      }
    }
  };

  if (frame) projectFrame(frame);
  else if (scheduleTable) projectScheduleTable(scheduleTable);
  else if (socket) projectSocket(socket);
  else if (pdu) projectPdu(pdu);

  return { nodes, links, ports };
}
