import type { NodeVisibility } from "../unconnectedNodes";
import { formatPct } from "../format";
import {
  matchesScope,
  matchesSearchText,
  resolveEntityOwner,
  type ScopeCriteria,
} from "../search";
import {
  getProblemStatus,
  getEntityTraceRole,
  isActiveTraceRole,
  traceStrokeColor,
  worstStatus,
  type TraceabilityChain,
} from "../traceability";
import {
  isEthernetNetwork,
  resolveNetworkTopology,
  type CheckStatus,
  type NetworkEntity,
  type NetworkTopology,
  type NodeEntity,
  type PagesModelBundle,
} from "../types";
import type { DiagnosticOverlayHighlight } from "./diagnosticOverlay";
import type { TopologyPathHighlight } from "../vlan";
import { resolveNodePorts } from "./ports";
import {
  BUS_PILL_WIDTH,
  BUS_RAIL_HEIGHT,
  DEFAULT_NODE_WIDTH,
  DEFAULT_SWITCH_WIDTH,
  INTEGRATED_HOST_PAD,
  INTEGRATED_HOST_SUBBLOCK_H,
  SWITCHED_NET_CHILD_GAP,
  SWITCHED_NET_CONTAINER_PAD,
  SWITCHED_NET_HEADER_H,
  baseEdgeStrokeColor,
  baseEdgeStrokeWidth,
  computeHardwareCardHeight,
  computeIntegratedHostGeometry,
  computeSwitchCardHeight,
  formatCompactLinkLabel,
  type CommunicationFlowEdge,
  type CommunicationFlowNode,
  type CommunicationGraphInput,
  type CommunicationGraphLayout,
  type CommunicationLinkKind,
  type DisplayPort,
  type IncidentLinkInfo,
} from "./types";

interface GraphIndex {
  nodeById: Map<string, NodeEntity>;
  netById: Map<string, NetworkEntity>;
  netTopologyById: Map<string, NetworkTopology>;
  ownerById: Map<string, string | undefined>;
  directVertexIds: Set<string>;
}

interface FilteredGraphEdges {
  edges: CommunicationFlowEdge[];
  visibleVertexIds: Set<string>;
  incidentByNode: Map<string, IncidentLinkInfo[]>;
  switchPortCounts: Map<string, number>;
  switchAttachedSwitchedNets: Map<string, Set<string>>;
}

interface SwitchGrouping {
  integratedSwitchesByHost: Map<string, string[]>;
  integratedSwitchParent: Map<string, string>;
  switchedNetsHandledByIntegratedSwitch: Set<string>;
  switchChildrenByNet: Map<string, string[]>;
  switchParentNet: Map<string, string>;
}

function indexBundleEntities(
  bundle: PagesModelBundle,
  scope: ScopeCriteria,
  hasScopeFilter: boolean,
): GraphIndex {
  const nodeById = new Map(bundle.model.nodes.map((n) => [n.id, n]));
  const netById = new Map(bundle.model.networks.map((n) => [n.id, n]));
  const netTopologyById = new Map<string, NetworkTopology>(
    bundle.model.networks.map((n) => [n.id, resolveNetworkTopology(n)]),
  );
  const ownerById = new Map<string, string | undefined>();
  const directVertexIds = new Set<string>();

  for (const node of bundle.model.nodes) {
    const owner = resolveEntityOwner(node, bundle);
    ownerById.set(node.id, owner);
    if (!hasScopeFilter || matchesScope(node.domain, owner, scope)) {
      directVertexIds.add(node.id);
    }
  }

  for (const net of bundle.model.networks) {
    const owner = resolveEntityOwner(net, bundle);
    ownerById.set(net.id, owner);
    if (!hasScopeFilter || matchesScope(net.domain, owner, scope)) {
      directVertexIds.add(net.id);
    }
  }

  return { nodeById, netById, netTopologyById, ownerById, directVertexIds };
}

function collectFilteredEdgesAndVertices(
  bundle: PagesModelBundle,
  index: GraphIndex,
  scope: ScopeCriteria,
  hasScopeFilter: boolean,
  selectedNetSet: Set<string>,
  unconnected?: NodeVisibility,
): FilteredGraphEdges {
  const { nodeById, netById, netTopologyById, directVertexIds } = index;
  const hasNetworkFilter = selectedNetSet.size > 0;
  const sortedLinks = [...bundle.model.links].sort((a, b) => a.id.localeCompare(b.id));
  const contextVertexIds = new Set<string>();

  const nodesInSelectedNetworks = new Set<string>();
  const networkFilteredLinkIds = new Set<string>();

  if (hasNetworkFilter) {
    for (const link of sortedLinks) {
      if (link.network && selectedNetSet.has(link.network)) {
        networkFilteredLinkIds.add(link.id);
        if (nodeById.has(link.from_node)) {
          nodesInSelectedNetworks.add(link.from_node);
        }
        if (link.to_node && nodeById.has(link.to_node)) {
          nodesInSelectedNetworks.add(link.to_node);
        }
      }
    }

    for (const link of sortedLinks) {
      if (!link.network && link.to_node) {
        if (
          nodesInSelectedNetworks.has(link.from_node) ||
          nodesInSelectedNetworks.has(link.to_node)
        ) {
          networkFilteredLinkIds.add(link.id);
          if (nodeById.has(link.from_node)) {
            nodesInSelectedNetworks.add(link.from_node);
          }
          if (nodeById.has(link.to_node)) {
            nodesInSelectedNetworks.add(link.to_node);
          }
        }
      }
    }
  }

  const edges: CommunicationFlowEdge[] = [];
  const incidentByNode = new Map<string, IncidentLinkInfo[]>();
  const switchPortCounts = new Map<string, number>();
  const switchAttachedSwitchedNets = new Map<string, Set<string>>();

  const addIncident = (nodeId: string, info: IncidentLinkInfo) => {
    const list = incidentByNode.get(nodeId) ?? [];
    list.push(info);
    incidentByNode.set(nodeId, list);
  };

  const recordSwitchAttachment = (
    node: NodeEntity | undefined,
    networkId: string | null | undefined,
    netTopology: NetworkTopology | undefined,
  ) => {
    if (node?.kind !== "switch") return;
    switchPortCounts.set(node.id, (switchPortCounts.get(node.id) ?? 0) + 1);
    if (networkId && netTopology === "switched") {
      const set = switchAttachedSwitchedNets.get(node.id) ?? new Set<string>();
      set.add(networkId);
      switchAttachedSwitchedNets.set(node.id, set);
    }
  };

  for (const link of sortedLinks) {
    if (hasNetworkFilter && !networkFilteredLinkIds.has(link.id)) {
      continue;
    }

    const sourceId = link.from_node;
    const targetId = link.to_node ?? link.network ?? null;
    if (!targetId) {
      continue;
    }
    const sourceExists = nodeById.has(sourceId) || netById.has(sourceId);
    const targetExists = nodeById.has(targetId) || netById.has(targetId);
    if (!sourceExists || !targetExists) {
      continue;
    }

    const owner = resolveEntityOwner(link, bundle);
    const linkMatchesScope =
      !hasScopeFilter ||
      matchesScope(link.domain, owner, scope) ||
      (directVertexIds.has(sourceId) && directVertexIds.has(targetId));

    if (!linkMatchesScope) {
      continue;
    }

    if (!directVertexIds.has(sourceId)) {
      contextVertexIds.add(sourceId);
    }
    if (!directVertexIds.has(targetId)) {
      contextVertexIds.add(targetId);
    }

    const netEntity = link.network ? netById.get(link.network) : undefined;
    const netTopology = link.network ? netTopologyById.get(link.network) : undefined;

    if (link.network && netById.has(link.network) && !directVertexIds.has(link.network)) {
      contextVertexIds.add(link.network);
    }

    const linkKind: CommunicationLinkKind = !link.network
      ? "direct_p2p"
      : netTopology === "bus" && !(netEntity && isEthernetNetwork(netEntity))
        ? "bus_tap"
        : "switched_p2p";

    const fromNode = nodeById.get(sourceId);
    const toNode = link.to_node ? nodeById.get(link.to_node) : undefined;
    const isInternalHostLink = Boolean(
      (fromNode?.parent_node && fromNode.parent_node === toNode?.id) ||
        (toNode?.parent_node && toNode.parent_node === fromNode?.id),
    );

    if (fromNode) {
      addIncident(sourceId, {
        link,
        linkKind,
        isFrom: true,
        peerId: targetId,
        portId: link.from_port ?? undefined,
        network: netEntity,
      });
    }
    if (toNode) {
      addIncident(toNode.id, {
        link,
        linkKind,
        isFrom: false,
        peerId: sourceId,
        portId: link.to_port ?? undefined,
        network: netEntity,
      });
    }

    recordSwitchAttachment(fromNode, link.network, netTopology);
    recordSwitchAttachment(toNode, link.network, netTopology);

    // Keep an attachment's port, but never invent a physical peer for an Ethernet catalog.
    if (!toNode && netEntity && isEthernetNetwork(netEntity)) continue;

    const util = bundle.budgets.network.links[link.id];
    const status: CheckStatus = worstStatus(
      util?.status,
      getProblemStatus(bundle, link.id),
    );
    const stroke = baseEdgeStrokeColor(status, linkKind);
    const strokeWidth = baseEdgeStrokeWidth(status, linkKind);
    const maxBw = util?.max_bandwidth_mbps ?? link.max_bandwidth_mbps ?? null;

    edges.push({
      id: link.id,
      source: sourceId,
      target: targetId,
      type: "orthogonalElk",
      zIndex: isInternalHostLink ? 20 : 2,
      label: formatCompactLinkLabel(
        linkKind,
        maxBw,
        util?.peak_mbps,
        util?.peak_utilization_pct,
      ),
      style: {
        stroke,
        strokeWidth,
        strokeDasharray: linkKind === "bus_tap" ? "5 3" : undefined,
      },
      labelStyle: {
        fill: "#e2e8f0",
        fontSize: 10,
        fontFamily: "var(--arction-font-mono)",
      },
      labelBgStyle: {
        fill: "#0f172a",
        fillOpacity: 0.94,
      },
      labelBgPadding: [5, 2],
      labelBgBorderRadius: 4,
      data: {
        linkId: link.id,
        name: link.name,
        linkKind,
        isInternalHostLink,
        fromNodeId: sourceId,
        fromPortId: link.from_port ?? undefined,
        toTargetId: targetId,
        toPortId: link.to_port ?? undefined,
        networkId: link.network ?? undefined,
        networkName: netEntity?.name,
        networkTopology: netTopology,
        domain: link.domain ?? undefined,
        owner,
        status,
        avgMbps: util?.avg_mbps,
        peakMbps: util?.peak_mbps,
        maxBandwidthMbps: maxBw,
        peakUtilizationPct: util?.peak_utilization_pct ?? null,
        isHighlighted: false,
        traceRole: "none",
      },
    });
  }

  const visibleVertexIds = new Set<string>();
  if (hasNetworkFilter) {
    for (const netId of selectedNetSet) {
      if (netById.has(netId) && (directVertexIds.has(netId) || contextVertexIds.has(netId))) {
        visibleVertexIds.add(netId);
      }
    }
    for (const edge of edges) {
      visibleVertexIds.add(edge.source);
      visibleVertexIds.add(edge.target);
      if (edge.data?.networkId && selectedNetSet.has(edge.data.networkId)) {
        visibleVertexIds.add(edge.data.networkId);
      }
    }
  } else {
    for (const id of directVertexIds) {
      visibleVertexIds.add(id);
    }
    for (const id of contextVertexIds) {
      visibleVertexIds.add(id);
    }
  }

  // An unwired node belongs to no bus yet. Keep it available for wiring
  // even when the target bus is the only selected network.
  unconnected?.ids.forEach(id => {
    if (unconnected.hidden.has(id)) visibleVertexIds.delete(id);
    else visibleVertexIds.add(id);
  });

  // If an integrated switch is visible, ensure its host parent_node is also visible
  for (const node of bundle.model.nodes) {
    if (
      node.kind === "switch" &&
      node.parent_node &&
      visibleVertexIds.has(node.id) &&
      nodeById.has(node.parent_node)
    ) {
      visibleVertexIds.add(node.parent_node);
    }
  }

  return {
    edges,
    visibleVertexIds,
    incidentByNode,
    switchPortCounts,
    switchAttachedSwitchedNets,
  };
}

function groupSwitchContainers(
  bundle: PagesModelBundle,
  visibleVertexIds: Set<string>,
  switchAttachedSwitchedNets: Map<string, Set<string>>,
): SwitchGrouping {
  const integratedSwitchesByHost = new Map<string, string[]>();
  const integratedSwitchParent = new Map<string, string>();
  const switchedNetsHandledByIntegratedSwitch = new Set<string>();

  for (const node of bundle.model.nodes) {
    if (
      node.kind === "switch" &&
      node.parent_node &&
      visibleVertexIds.has(node.id) &&
      visibleVertexIds.has(node.parent_node)
    ) {
      integratedSwitchParent.set(node.id, node.parent_node);
      const list = integratedSwitchesByHost.get(node.parent_node) ?? [];
      list.push(node.id);
      list.sort((a, b) => a.localeCompare(b));
      integratedSwitchesByHost.set(node.parent_node, list);

      for (const netId of switchAttachedSwitchedNets.get(node.id) ?? []) {
        switchedNetsHandledByIntegratedSwitch.add(netId);
      }
    }
  }

  const switchChildrenByNet = new Map<string, string[]>();
  const switchParentNet = new Map<string, string>();
  for (const [switchId, netIds] of switchAttachedSwitchedNets.entries()) {
    if (
      integratedSwitchParent.has(switchId) ||
      !visibleVertexIds.has(switchId) ||
      netIds.size !== 1
    ) {
      continue;
    }
    const [netId] = [...netIds];
    if (!visibleVertexIds.has(netId)) {
      continue;
    }
    switchParentNet.set(switchId, netId);
    const list = switchChildrenByNet.get(netId) ?? [];
    list.push(switchId);
    list.sort((a, b) => a.localeCompare(b));
    switchChildrenByNet.set(netId, list);
  }

  return {
    integratedSwitchesByHost,
    integratedSwitchParent,
    switchedNetsHandledByIntegratedSwitch,
    switchChildrenByNet,
    switchParentNet,
  };
}

function bindVisibleNodePorts(
  bundle: PagesModelBundle,
  visibleVertexIds: Set<string>,
  integratedSwitchesByHost: Map<string, string[]>,
  incidentByNode: Map<string, IncidentLinkInfo[]>,
  edges: CommunicationFlowEdge[],
): Map<string, DisplayPort[]> {
  const portsByNode = new Map<string, DisplayPort[]>();
  const edgeSourceHandle = new Map<string, string>();
  const edgeTargetHandle = new Map<string, string>();

  for (const node of bundle.model.nodes) {
    if (!visibleVertexIds.has(node.id)) {
      continue;
    }
    const internalPeers = new Set<string>();
    if (node.parent_node) {
      internalPeers.add(node.parent_node);
    }
    for (const swId of integratedSwitchesByHost.get(node.id) ?? []) {
      internalPeers.add(swId);
    }
    const inc = incidentByNode.get(node.id) ?? [];
    const { ports, linkPortHandleMap } = resolveNodePorts(node, inc, internalPeers);
    portsByNode.set(node.id, ports);

    for (const item of inc) {
      const hId = linkPortHandleMap.get(item.link.id);
      if (!hId) continue;
      if (item.isFrom) {
        edgeSourceHandle.set(item.link.id, hId);
      } else {
        edgeTargetHandle.set(item.link.id, hId);
      }
    }
  }

  for (const edge of edges) {
    const sh = edgeSourceHandle.get(edge.id);
    if (sh) {
      edge.sourceHandle = sh;
    }
    const th = edgeTargetHandle.get(edge.id);
    if (th) {
      edge.targetHandle = th;
    }
  }

  return portsByNode;
}

function buildNetworkFlowNodes(
  bundle: PagesModelBundle,
  index: GraphIndex,
  filtered: FilteredGraphEdges,
  grouping: SwitchGrouping,
  portsByNode: Map<string, DisplayPort[]>,
): CommunicationFlowNode[] {
  const { nodeById, netTopologyById, ownerById, directVertexIds } = index;
  const { edges, visibleVertexIds, switchPortCounts } = filtered;
  const { switchChildrenByNet, switchedNetsHandledByIntegratedSwitch } = grouping;
  const nodes: CommunicationFlowNode[] = [];

  const sortedNetworks = [...bundle.model.networks].sort((a, b) =>
    a.id.localeCompare(b.id),
  );
  for (const net of sortedNetworks) {
    if (!visibleVertexIds.has(net.id)) {
      continue;
    }
    const topology = netTopologyById.get(net.id) ?? "bus";
    const childSwitchIds = switchChildrenByNet.get(net.id) ?? [];

    const hasDirectNetEdge = edges.some((e) => e.source === net.id || e.target === net.id);
    if (
      topology === "switched" &&
      childSwitchIds.length === 0 &&
      switchedNetsHandledByIntegratedSwitch.has(net.id) &&
      !hasDirectNetEdge
    ) {
      continue;
    }

    const owner = ownerById.get(net.id);
    const netUtil = bundle.budgets.network.networks[net.id];
    const status: CheckStatus = worstStatus(
      netUtil?.status,
      getProblemStatus(bundle, net.id),
    );
    const isContainer = topology === "switched" && childSwitchIds.length > 0;

    if (isContainer) {
      const containerWidth = DEFAULT_SWITCH_WIDTH + SWITCHED_NET_CONTAINER_PAD * 2;
      const childHeights = childSwitchIds.map((swId) => {
        const swNode = nodeById.get(swId);
        const swPorts = portsByNode.get(swId) ?? [];
        return computeSwitchCardHeight(swNode?.name ?? swId, swPorts, false);
      });
      const childrenStackHeight =
        childHeights.reduce((acc, h) => acc + h, 0) +
        Math.max(0, childSwitchIds.length - 1) * SWITCHED_NET_CHILD_GAP;
      const containerHeight =
        SWITCHED_NET_HEADER_H +
        SWITCHED_NET_CONTAINER_PAD +
        childrenStackHeight +
        SWITCHED_NET_CONTAINER_PAD;

      nodes.push({
        id: net.id,
        type: "switchedNetworkContainer",
        position: { x: 0, y: 0 },
        width: containerWidth,
        height: containerHeight,
        style: { width: containerWidth, height: containerHeight },
        data: {
          entityId: net.id,
          name: net.name,
          role: "network",
          networkTopology: topology,
          isContainer: true,
          subtitle: `Switched · ${(net.technology ?? "ethernet").replace(/_/g, " ")}`,
          technology: net.technology ?? undefined,
          domain: net.domain ?? undefined,
          owner,
          status,
          avgMbps: netUtil?.avg_mbps,
          peakMbps: netUtil?.peak_mbps,
          maxBandwidthMbps: netUtil?.max_bandwidth_mbps ?? net.max_bandwidth_mbps ?? null,
          peakUtilizationPct: netUtil?.peak_utilization_pct ?? null,
          estimatedWidth: containerWidth,
          estimatedHeight: containerHeight,
          isContext: !directVertexIds.has(net.id),
          isHighlighted: false,
          traceRole: "none",
          layoutSource: "auto",
          layoutX: 0,
          layoutY: 0,
        },
      });

      let childY = SWITCHED_NET_HEADER_H + SWITCHED_NET_CONTAINER_PAD;
      for (let i = 0; i < childSwitchIds.length; i += 1) {
        const swId = childSwitchIds[i];
        const swNode = nodeById.get(swId);
        if (!swNode) continue;
        const swOwner = ownerById.get(swId);
        const computeUtil = bundle.budgets.compute.nodes[swId];
        const swStatus: CheckStatus = worstStatus(
          computeUtil?.status,
          getProblemStatus(bundle, swId),
        );
        const swPorts = portsByNode.get(swId) ?? [];
        const swHeight = childHeights[i];

        nodes.push({
          id: swNode.id,
          type: "switchNode",
          parentId: net.id,
          extent: "parent",
          position: { x: SWITCHED_NET_CONTAINER_PAD, y: childY },
          width: DEFAULT_SWITCH_WIDTH,
          height: swHeight,
          style: { width: DEFAULT_SWITCH_WIDTH, height: swHeight },
          data: {
            entityId: swNode.id,
            name: swNode.name,
            role: "node",
            nodeKind: swNode.kind,
            parentEntityId: net.id,
            connectedPortCount: switchPortCounts.get(swNode.id) ?? 0,
            ports: swPorts,
            subtitle: "Ethernet Switch",
            domain: swNode.domain ?? undefined,
            owner: swOwner,
            status: swStatus,
            estimatedWidth: DEFAULT_SWITCH_WIDTH,
            estimatedHeight: swHeight,
            isContext: !directVertexIds.has(swNode.id),
            isHighlighted: false,
            traceRole: "none",
            layoutSource: "auto",
            layoutX: SWITCHED_NET_CONTAINER_PAD,
            layoutY: childY,
          },
        });
        childY += swHeight + SWITCHED_NET_CHILD_GAP;
      }
      continue;
    }

    const isBus = topology === "bus";
    const cardWidth = isBus ? BUS_PILL_WIDTH + 180 : 272;
    const cardHeight = isBus ? BUS_RAIL_HEIGHT : 126;
    const topologyPrefix =
      topology === "bus"
        ? "Bus"
        : topology === "switched"
          ? "Switched"
          : "Point-to-Point";

    nodes.push({
      id: net.id,
      type: isBus ? "busNetworkNode" : "switchedNetworkNode",
      position: { x: 0, y: 0 },
      width: cardWidth,
      height: cardHeight,
      style: { width: cardWidth, height: cardHeight },
      data: {
        entityId: net.id,
        name: net.name,
        role: "network",
        networkTopology: topology,
        isContainer: false,
        busRailPillWidth: isBus ? BUS_PILL_WIDTH : undefined,
        busTapAnchors: isBus ? [] : undefined,
        subtitle: `${topologyPrefix} · ${(net.technology ?? "network").replace(/_/g, " ")}`,
        technology: net.technology ?? undefined,
        domain: net.domain ?? undefined,
        owner,
        status,
        avgMbps: netUtil?.avg_mbps,
        peakMbps: netUtil?.peak_mbps,
        maxBandwidthMbps: netUtil?.max_bandwidth_mbps ?? net.max_bandwidth_mbps ?? null,
        peakUtilizationPct: netUtil?.peak_utilization_pct ?? null,
        estimatedWidth: cardWidth,
        estimatedHeight: cardHeight,
        isContext: !directVertexIds.has(net.id),
        isHighlighted: false,
        traceRole: "none",
        layoutSource: "auto",
        layoutX: 0,
        layoutY: 0,
      },
    });
  }

  return nodes;
}

function buildIntegratedHostNodes(
  bundle: PagesModelBundle,
  node: NodeEntity,
  owner: string | undefined,
  status: CheckStatus,
  hostedSwitchIds: string[],
  nodePorts: DisplayPort[],
  index: GraphIndex,
  filtered: FilteredGraphEdges,
  portsByNode: Map<string, DisplayPort[]>,
): CommunicationFlowNode[] {
  const { nodeById, netById, ownerById, directVertexIds } = index;
  const { switchPortCounts, switchAttachedSwitchedNets } = filtered;
  const result: CommunicationFlowNode[] = [];

  const hostPorts = nodePorts.filter((p) => p.isInternalHost);
  const busPorts = nodePorts.filter(
    (p) => !p.isInternalHost && (p.protocolKind === "can" || p.protocolKind === "lin"),
  );
  const externalSidePorts = nodePorts.filter(
    (p) => !p.isInternalHost && p.protocolKind !== "can" && p.protocolKind !== "lin",
  );
  for (const hp of hostPorts) {
    hp.side = "bottom";
  }
  for (const bp of busPorts) {
    bp.side = "bottom";
  }
  externalSidePorts.forEach((ep, idx) => {
    ep.side = idx % 2 === 0 ? "left" : "right";
  });

  const containerWidth = DEFAULT_SWITCH_WIDTH + INTEGRATED_HOST_PAD * 2;
  const hostBlockH = hostPorts.length > 0 ? INTEGRATED_HOST_SUBBLOCK_H : 0;
  const { hostHeaderH, extSidePortsH, hostPortTop, internalGap, busFooterH } =
    computeIntegratedHostGeometry(
      node.name,
      externalSidePorts,
      hostBlockH,
      busPorts.length,
    );

  const childSpecs = hostedSwitchIds.map((swId) => {
    const swNode = nodeById.get(swId)!;
    const swPorts = portsByNode.get(swId) ?? [];
    const swNets = [...(switchAttachedSwitchedNets.get(swId) ?? [])];
    const primaryNetId = swNets[0];
    const primaryNet = primaryNetId ? netById.get(primaryNetId) : undefined;
    const primaryNetUtil = primaryNetId
      ? bundle.budgets.network.networks[primaryNetId]
      : undefined;
    const hostedNetworkLabel = primaryNet
      ? `${primaryNet.name}${
          primaryNetUtil?.peak_utilization_pct != null
            ? ` · ${formatPct(primaryNetUtil.peak_utilization_pct)}`
            : ""
        }`
      : undefined;
    const hostedNetworkStatus: CheckStatus | undefined =
      swNets.length > 0
        ? worstStatus(
            ...swNets.flatMap((netId) => [
              bundle.budgets.network.networks[netId]?.status,
              getProblemStatus(bundle, netId),
            ]),
          )
        : undefined;

    const topPorts = swPorts.filter((p) => p.isInternalHost);
    const extPorts = swPorts.filter((p) => !p.isInternalHost);
    topPorts.forEach((p) => {
      p.side = "top";
    });
    const half = Math.ceil(extPorts.length / 2);
    extPorts.forEach((p, i) => {
      p.side = i < half ? "left" : "right";
    });

    const swHeight = computeSwitchCardHeight(
      swNode.name,
      swPorts,
      Boolean(hostedNetworkLabel),
    );
    return {
      swNode,
      swPorts,
      swHeight,
      hostedNetworkLabel,
      hostedNetworkStatus,
    };
  });

  const switchesStackH =
    childSpecs.reduce((acc, s) => acc + s.swHeight, 0) +
    Math.max(0, childSpecs.length - 1) * SWITCHED_NET_CHILD_GAP;
  const containerHeight =
    hostHeaderH +
    extSidePortsH +
    hostBlockH +
    internalGap +
    switchesStackH +
    busFooterH +
    INTEGRATED_HOST_PAD;

  result.push({
    id: node.id,
    type: "integratedHostContainer",
    position: { x: 0, y: 0 },
    width: containerWidth,
    height: containerHeight,
    style: { width: containerWidth, height: containerHeight },
    data: {
      entityId: node.id,
      name: node.name,
      role: "node",
      nodeKind: node.kind,
      isContainer: true,
      isIntegratedHost: true,
      hostBlockHeight: hostBlockH,
      hostPortTop,
      hostPorts,
      externalSidePorts,
      busPorts,
      ports: nodePorts,
      subtitle: node.kind.replace(/_/g, " "),
      domain: node.domain ?? undefined,
      owner,
      status,
      estimatedWidth: containerWidth,
      estimatedHeight: containerHeight,
      isContext: !directVertexIds.has(node.id),
      isHighlighted: false,
      traceRole: "none",
      layoutSource: "auto",
      layoutX: 0,
      layoutY: 0,
    },
  });

  let childY = hostPortTop + internalGap;
  for (const spec of childSpecs) {
    const swOwner = ownerById.get(spec.swNode.id);
    const swCompute = bundle.budgets.compute.nodes[spec.swNode.id];
    const swStatus: CheckStatus = worstStatus(
      swCompute?.status,
      getProblemStatus(bundle, spec.swNode.id),
      spec.hostedNetworkStatus,
    );

    result.push({
      id: spec.swNode.id,
      type: "switchNode",
      parentId: node.id,
      extent: "parent",
      position: { x: INTEGRATED_HOST_PAD, y: childY },
      width: DEFAULT_SWITCH_WIDTH,
      height: spec.swHeight,
      style: { width: DEFAULT_SWITCH_WIDTH, height: spec.swHeight },
      data: {
        entityId: spec.swNode.id,
        name: spec.swNode.name,
        role: "node",
        nodeKind: spec.swNode.kind,
        parentEntityId: node.id,
        connectedPortCount: switchPortCounts.get(spec.swNode.id) ?? 0,
        hostedNetworkLabel: spec.hostedNetworkLabel,
        hostedNetworkStatus: spec.hostedNetworkStatus,
        ports: spec.swPorts,
        subtitle: "Integrated Switch",
        domain: spec.swNode.domain ?? undefined,
        owner: swOwner,
        status: swStatus,
        estimatedWidth: DEFAULT_SWITCH_WIDTH,
        estimatedHeight: spec.swHeight,
        isContext: !directVertexIds.has(spec.swNode.id),
        isHighlighted: false,
        traceRole: "none",
        layoutSource: "auto",
        layoutX: INTEGRATED_HOST_PAD,
        layoutY: childY,
      },
    });
    childY += spec.swHeight + SWITCHED_NET_CHILD_GAP;
  }

  return result;
}

function buildHardwareFlowNodes(
  bundle: PagesModelBundle,
  index: GraphIndex,
  filtered: FilteredGraphEdges,
  grouping: SwitchGrouping,
  portsByNode: Map<string, DisplayPort[]>,
): CommunicationFlowNode[] {
  const { ownerById, directVertexIds } = index;
  const { visibleVertexIds, switchPortCounts } = filtered;
  const { integratedSwitchesByHost, integratedSwitchParent, switchParentNet } = grouping;
  const nodes: CommunicationFlowNode[] = [];

  const sortedNodes = [...bundle.model.nodes].sort((a, b) => a.id.localeCompare(b.id));
  for (const node of sortedNodes) {
    if (
      !visibleVertexIds.has(node.id) ||
      switchParentNet.has(node.id) ||
      integratedSwitchParent.has(node.id)
    ) {
      continue;
    }

    const owner = ownerById.get(node.id);
    const computeUtil = bundle.budgets.compute.nodes[node.id];
    const reprogUtil = bundle.budgets.reprogramming?.nodes[node.id];
    const status: CheckStatus = worstStatus(
      computeUtil?.status,
      reprogUtil?.status,
      getProblemStatus(bundle, node.id),
    );
    const hostedSwitchIds = integratedSwitchesByHost.get(node.id) ?? [];
    const nodePorts = portsByNode.get(node.id) ?? [];

    if (hostedSwitchIds.length > 0) {
      nodes.push(
        ...buildIntegratedHostNodes(
          bundle,
          node,
          owner,
          status,
          hostedSwitchIds,
          nodePorts,
          index,
          filtered,
          portsByNode,
        ),
      );
      continue;
    }

    const isSwitch = node.kind === "switch";
    if (isSwitch) {
      const half = Math.ceil(nodePorts.length / 2);
      nodePorts.forEach((p, idx) => {
        p.side = idx < half ? "left" : "right";
      });
    }
    const cardWidth = isSwitch ? DEFAULT_SWITCH_WIDTH : DEFAULT_NODE_WIDTH;
    const cardHeight = isSwitch
      ? computeSwitchCardHeight(node.name, nodePorts, false)
      : computeHardwareCardHeight(node.name, nodePorts);

    nodes.push({
      id: node.id,
      type: isSwitch ? "switchNode" : "hardwareNode",
      position: { x: 0, y: 0 },
      width: cardWidth,
      height: cardHeight,
      style: { width: cardWidth, height: cardHeight },
      data: {
        entityId: node.id,
        name: node.name,
        role: "node",
        nodeKind: node.kind,
        connectedPortCount: isSwitch ? (switchPortCounts.get(node.id) ?? 0) : undefined,
        ports: nodePorts,
        subtitle: isSwitch ? "Ethernet Switch" : node.kind.replace(/_/g, " "),
        domain: node.domain ?? undefined,
        owner,
        status,
        estimatedWidth: cardWidth,
        estimatedHeight: cardHeight,
        isContext: !directVertexIds.has(node.id),
        isHighlighted: false,
        traceRole: "none",
        layoutSource: "auto",
        layoutX: 0,
        layoutY: 0,
      },
    });
  }

  return nodes;
}

function orderParentBeforeChild(
  nodes: CommunicationFlowNode[],
): CommunicationFlowNode[] {
  const topLevel = nodes
    .filter((n) => !n.parentId)
    .sort((a, b) => a.id.localeCompare(b.id));
  const childrenByParent = new Map<string, CommunicationFlowNode[]>();
  for (const n of nodes) {
    if (n.parentId) {
      const list = childrenByParent.get(n.parentId) ?? [];
      list.push(n);
      childrenByParent.set(n.parentId, list);
    }
  }
  const orderedNodes: CommunicationFlowNode[] = [];
  for (const parent of topLevel) {
    orderedNodes.push(parent);
    const kids = childrenByParent.get(parent.id);
    if (kids) {
      orderedNodes.push(...kids);
    }
  }
  return orderedNodes;
}

export function buildCommunicationGraph(
  bundle: PagesModelBundle,
  scope: ScopeCriteria,
  selectedNetworkIds?: string[],
  unconnected?: NodeVisibility,
): CommunicationGraphInput {
  const hasScopeFilter =
    scope.domainId.trim().length > 0 || scope.teamId.trim().length > 0;
  const selectedNetSet = new Set(
    (selectedNetworkIds ?? []).map((id) => id.trim()).filter((id) => id.length > 0),
  );

  const index = indexBundleEntities(bundle, scope, hasScopeFilter);
  const filtered = collectFilteredEdgesAndVertices(
    bundle,
    index,
    scope,
    hasScopeFilter,
    selectedNetSet,
    unconnected,
  );
  // Ethernet scopes Links and VLAN definitions. Only hardware can parent its switches.
  for (const net of bundle.model.networks) {
    if (isEthernetNetwork(net)) filtered.visibleVertexIds.delete(net.id);
  }
  const grouping = groupSwitchContainers(
    bundle,
    filtered.visibleVertexIds,
    filtered.switchAttachedSwitchedNets,
  );
  const portsByNode = bindVisibleNodePorts(
    bundle,
    filtered.visibleVertexIds,
    grouping.integratedSwitchesByHost,
    filtered.incidentByNode,
    filtered.edges,
  );

  const nodes = [
    ...buildNetworkFlowNodes(bundle, index, filtered, grouping, portsByNode),
    ...buildHardwareFlowNodes(bundle, index, filtered, grouping, portsByNode),
  ];

  return { nodes: orderParentBeforeChild(nodes), edges: filtered.edges };
}

export function applyCommunicationHighlights(
  layout: CommunicationGraphLayout,
  query: string,
  selectedEntityId?: string | null,
  traceChain?: TraceabilityChain | null,
  pathHighlight?: TopologyPathHighlight,
  diagnosticOverlay?: DiagnosticOverlayHighlight,
): CommunicationGraphLayout {
  const effectiveHighlight = diagnosticOverlay ?? pathHighlight;
  const trimmedQuery = effectiveHighlight ? "" : query.trim();

  const nodes = layout.nodes.map((node) => {
    const traceRole = effectiveHighlight
      ? effectiveHighlight.nodes.has(node.id) ? "related" : "dimmed"
      : getEntityTraceRole(node.id, traceChain);
    const isTraceActive = isActiveTraceRole(traceRole);
    const portSearchTokens = (node.data.ports ?? []).flatMap((p) => [
      p.id,
      p.label,
      p.phy,
      p.technology,
    ]);
    const isHighlighted =
      selectedEntityId === node.id ||
      isTraceActive ||
      matchesSearchText(
        [
          node.id,
          node.data.name,
          node.data.subtitle,
          node.data.nodeKind,
          node.data.networkTopology,
          node.data.domain,
          node.data.owner,
          ...portSearchTokens,
        ],
        trimmedQuery,
      );
    const nextDiagOverlay = diagnosticOverlay?.nodeOverlays.get(node.id);
    if (
      !effectiveHighlight &&
      !node.data.diagnosticOverlay &&
      node.data.isHighlighted === isHighlighted &&
      node.data.traceRole === traceRole
    ) {
      return node;
    }
    const markPorts = (ports?: DisplayPort[]) => ports?.map(port => ({
      ...port,
      highlighted: !!effectiveHighlight?.ports.get(node.id)?.has(port.id) ||
        port.connectedLinkIds.some(id => effectiveHighlight?.links.has(id)),
    }));
    return {
      ...node,
      data: {
        ...node.data,
        ...(effectiveHighlight && {
          ports: markPorts(node.data.ports),
          hostPorts: markPorts(node.data.hostPorts),
          externalSidePorts: markPorts(node.data.externalSidePorts),
          busPorts: markPorts(node.data.busPorts),
        }),
        diagnosticOverlay: nextDiagOverlay,
        isHighlighted,
        traceRole,
      },
    };
  });

  const edges = layout.edges.map((edge) => {
    const data = edge.data;
    const status: CheckStatus = data?.status ?? "ok";
    const linkKind: CommunicationLinkKind = data?.linkKind ?? "switched_p2p";
    const traceRole = effectiveHighlight
      ? effectiveHighlight.links.has(edge.id) ? "related" : "dimmed"
      : getEntityTraceRole(edge.id, traceChain);
    const isTraceActive = isActiveTraceRole(traceRole);
    const isSearchMatch = matchesSearchText(
      [
        edge.id,
        data?.name,
        data?.networkId,
        data?.networkName,
        data?.fromPortId,
        data?.toPortId,
        edge.source,
        edge.target,
        data?.domain,
        data?.owner,
      ],
      trimmedQuery,
    );
    const isHighlighted = selectedEntityId === edge.id || isTraceActive || isSearchMatch;
    const diagLinkStatus = diagnosticOverlay?.linkStatuses.get(edge.id);
    const baseStroke = baseEdgeStrokeColor(status, linkKind);
    const stroke =
      diagnosticOverlay && diagLinkStatus
        ? diagLinkStatus === "error"
          ? "#ef4444"
          : diagLinkStatus === "warning"
            ? "#f59e0b"
            : "#a855f7"
        : isTraceActive
          ? traceStrokeColor(traceRole, baseStroke)
          : isHighlighted
            ? "#38bdf8"
            : baseStroke;

    const classNames = [
      isHighlighted ? "arction-rf-edge--highlighted" : "",
      traceRole !== "none" ? `arction-rf-edge--trace-${traceRole}` : "",
      diagnosticOverlay && diagLinkStatus ? "arction-rf-edge--diagnostic" : "",
    ]
      .filter(Boolean)
      .join(" ");

    return {
      ...edge,
      className: classNames || undefined,
      style: {
        ...edge.style,
        stroke,
        strokeWidth: isHighlighted ? 3.4 : baseEdgeStrokeWidth(status, linkKind),
        opacity: traceRole === "dimmed" && !isSearchMatch ? 0.25 : 1,
      },
      data: data
        ? {
            ...data,
            isHighlighted,
            traceRole,
          }
        : data,
    };
  });

  return { nodes, edges };
}
