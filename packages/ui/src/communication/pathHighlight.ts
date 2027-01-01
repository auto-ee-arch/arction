import {
  isEthernetNetwork,
  type Frame,
  type LinkEntity,
  type NetworkEntity,
  type PagesModelBundle,
  type Pdu,
  type ScheduleTable,
  type ServiceBinding,
  type SocketConnection,
} from "../types";
import { addHighlightPort, vlanLinkSets, type TopologyPathHighlight } from "../vlan";

type LinkAdjacency = Map<string, Array<{ nbr: string; linkId: string }>>;

function buildLinkAdjacency(links: Iterable<LinkEntity>): LinkAdjacency {
  const adj: LinkAdjacency = new Map();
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
  for (const link of links) {
    const u = `node:${link.from_node}`;
    const v = link.to_node
      ? `node:${link.to_node}`
      : link.network
        ? `net:${link.network}`
        : null;
    if (v) addEdge(u, v, link.id);
  }
  return adj;
}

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

  const candidateLinks: LinkEntity[] = [];
  for (const linkId of allowedLinkIds) {
    const link = linkById.get(linkId);
    if (link) candidateLinks.push(link);
  }
  const adj = buildLinkAdjacency(candidateLinks);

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
  const adj = buildLinkAdjacency(candidateLinks);
  const start = `node:${fromNode}`;
  const target = `node:${toNode}`;
  if (!adj.has(start) || !adj.has(target)) return null;

  const prev = new Map<string, { parent: string; linkId: string }>();
  const distance = new Map([[start, 0]]);
  const queue: string[] = [start];
  while (queue.length > 0) {
    const curr = queue.shift()!;
    if (curr === target) break;
    for (const { nbr, linkId } of adj.get(curr) ?? []) {
      const depth = distance.get(curr)! + 1;
      if (distance.has(nbr)) {
        // A second shortest predecessor makes this hop ambiguous.
        if (distance.get(nbr) === depth) prev.delete(nbr);
        continue;
      }
      distance.set(nbr, depth);
      prev.set(nbr, { parent: curr, linkId });
      queue.push(nbr);
    }
  }
  const result = new Set<string>();
  let curr = target;
  while (curr !== start) {
    const step = prev.get(curr);
    if (!step) return null;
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
): TopologyPathHighlight | undefined {
  if (!entityId) return undefined;
  const model = bundle.model;
  const frame = model.frames?.find((f) => f.id === entityId);
  const scheduleTable = !frame ? model.schedule_tables?.find((t) => t.id === entityId) : undefined;
  const socket = !frame && !scheduleTable
    ? model.socket_connections?.find((s) => s.id === entityId)
    : undefined;
  const serviceBinding = !frame && !scheduleTable && !socket
    ? model.service_bindings?.find((s) => s.id === entityId)
    : undefined;
  const pdu = !frame && !scheduleTable && !socket && !serviceBinding
    ? model.pdus?.find((p) => p.id === entityId)
    : undefined;

  if (!frame && !scheduleTable && !socket && !serviceBinding && !pdu) {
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
  const portIsEthByNodePort = new Map<string, boolean>();
  for (const node of model.nodes) {
    for (const port of node.ports ?? []) {
      const key = `${node.id}:${port.id}`;
      if (port.ethernet?.vlan_network) {
        portNetworkByNodePort.set(key, port.ethernet.vlan_network);
      }
      const tech = port.technology?.toLowerCase() ?? "";
      portIsEthByNodePort.set(
        key,
        port.ethernet != null || tech === "eth" || tech.includes("ethernet"),
      );
    }
  }

  const isEthernetLink = (link: LinkEntity): boolean => {
    const effNet = effectiveLinkNetwork(link, portNetworkByNodePort);
    if (effNet) {
      const net = netById.get(effNet);
      return net ? isEthernetNetwork(net) : false;
    }
    const fromEth = link.from_port
      ? portIsEthByNodePort.get(`${link.from_node}:${link.from_port}`) ?? false
      : false;
    const toEth = link.to_node && link.to_port
      ? portIsEthByNodePort.get(`${link.to_node}:${link.to_port}`) ?? false
      : false;
    return link.ethernet != null || fromEth || toEth;
  };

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
    addHighlightPort(ports, link.from_node, link.from_port);
    if (link.to_node) {
      nodes.add(link.to_node);
      addHighlightPort(ports, link.to_node, link.to_port);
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

  const projectEthernetBinding = (
    networkId: string | null | undefined,
    vlanId: number | null | undefined,
    providerNode: string,
    consumerNodes: string[],
    ifaceIds: Iterable<string>,
  ) => {
    addCanvasNetwork(networkId);
    nodes.add(providerNode);
    for (const cNode of consumerNodes) {
      nodes.add(cNode);
    }

    const allowedVlanLinks = vlanId != null
      ? vlanLinkSets(model, vlanId).reduce((acc, set) => {
          set.forEach((id) => acc.add(id));
          return acc;
        }, new Set<string>())
      : null;

    const linkMatches = (link: LinkEntity, onRoute = false): boolean => {
      if (!isEthernetLink(link)) return false;
      const effNet = effectiveLinkNetwork(link, portNetworkByNodePort);
      if (networkId && effNet !== networkId && !(onRoute && !effNet)) {
        return false;
      }
      return true;
    };

    const fallbackCandidates = model.links.filter((link) => {
      if (!linkMatches(link)) return false;
      if (allowedVlanLinks && !allowedVlanLinks.has(link.id)) {
        return false;
      }
      return true;
    });

    const ifaceList = Array.from(ifaceIds);
    for (const consumerNode of consumerNodes) {
      if (consumerNode === providerNode) continue;

      for (const ifaceId of ifaceList) {
        const route = bundle.budgets.network.routes[ifaceId];
        if (!route?.traversed_links.length || route.kind === "unrouted") continue;
        if (networkId && !route.traversed_networks.includes(networkId)) continue;
        const routeEthLinks = new Set<string>();
        for (const linkId of route.traversed_links) {
          const link = linkById.get(linkId);
          if (link && linkMatches(link, true)) {
            routeEthLinks.add(linkId);
          }
        }
        if (routeEthLinks.size === 0) continue;
        const seg = segmentLinksBetween(
          providerNode,
          consumerNode,
          routeEthLinks,
          linkById,
        );
        if (seg && seg.size > 0) {
          for (const linkId of seg) {
            const link = linkById.get(linkId);
            if (link) addLink(link);
          }
        }
      }
      if (!ifaceList.some((id) => bundle.budgets.network.routes[id])) {
        const fallback = shortestPathLinks(providerNode, consumerNode, fallbackCandidates);
        if (fallback) {
          for (const linkId of fallback) {
            const link = linkById.get(linkId);
            if (link) addLink(link);
          }
        }
      }
    }
  };

  const projectSocket = (sc: SocketConnection) => {
    const ifaceIds = new Set<string>();
    for (const pduId of sc.pdus) {
      for (const ifaceId of resolvePduInterfaceIds(pduById.get(pduId))) {
        ifaceIds.add(ifaceId);
      }
    }
    projectEthernetBinding(
      sc.network,
      sc.vlan_id,
      sc.provider.node,
      sc.consumers.map((c) => c.node),
      ifaceIds,
    );
  };

  const projectServiceBinding = (sb: ServiceBinding) => {
    const iface = ifaceById.get(sb.interface);
    projectEthernetBinding(
      sb.network,
      sb.vlan_id ?? iface?.vlan_id,
      sb.provider.node,
      sb.consumers.map((c) => c.node),
      [sb.interface],
    );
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
  else if (serviceBinding) projectServiceBinding(serviceBinding);
  else if (pdu) projectPdu(pdu);

  return { nodes, links, ports };
}
