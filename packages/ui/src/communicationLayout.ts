import { Position, type Edge, type Node } from "@xyflow/react";
import { formatPct } from "./format";
import {
  buildClearOrthogonalRoute,
  pickOrthogonalLabelPoint,
  polylineIntersectsObstacles,
  simplifyOrthogonalPoints,
  type RectBox,
  type RoutePoint,
} from "./orthogonalRouting";
import { matchesScope, resolveEntityOwner, type ScopeCriteria } from "./search";
import {
  getDiagnosticStatus,
  getEdgeTraceRole,
  getEntityTraceRole,
  traceStrokeColor,
  worstStatus,
  type TraceabilityChain,
  type TraceRole,
} from "./traceability";
import {
  resolveNetworkTopology,
  type CheckStatus,
  type CommunicationPort,
  type LinkEntity,
  type NetworkEntity,
  type NetworkTopology,
  type NodeEntity,
  type NodeKind,
  type PagesModelBundle,
  type ViewLayout,
} from "./types";

const DEFAULT_NODE_WIDTH = 256;
const DEFAULT_SWITCH_WIDTH = 340;
const INTEGRATED_HOST_PAD = 18;
const INTEGRATED_HOST_HEADER_H = 82;
const INTEGRATED_HOST_SUBBLOCK_H = 74;
const INTEGRATED_HOST_INTERNAL_GAP = 38;
const INTEGRATED_HOST_BUS_FOOTER_H = 44;
const SWITCHED_NET_CONTAINER_PAD = 16;
const SWITCHED_NET_HEADER_H = 108;
const SWITCHED_NET_CHILD_GAP = 14;
const BUS_PILL_WIDTH = 286;
const BUS_RAIL_HEIGHT = 64;
const PORT_ROW_HEIGHT = 28;
const PORT_ROW_GAP = 6;
const CARD_BASE_HEADER_H = 72;
const SWITCH_BASE_HEADER_H = 72;

export type CommunicationLinkKind = "bus_tap" | "switched_p2p" | "direct_p2p";
export type PortProtocolKind = "ethernet" | "can" | "lin" | "other";

export interface DisplayPort {
  id: string;
  label: string;
  technology?: string;
  phy?: string;
  maxBandwidthMbps?: number | null;
  protocolKind: PortProtocolKind;
  side: "left" | "right" | "top" | "bottom";
  handleId: string;
  offsetPx: number;
  connectedLinkIds: string[];
  isSpare: boolean;
  isInternalHost?: boolean;
}

export interface BusTapPin {
  linkId: string;
  handleId: string;
  side: "top" | "bottom";
  offsetX: number;
  status: CheckStatus;
}

export interface CommunicationNodeData extends Record<string, unknown> {
  entityId: string;
  name: string;
  role: "node" | "network";
  nodeKind?: NodeKind;
  networkTopology?: NetworkTopology;
  isContainer?: boolean;
  isIntegratedHost?: boolean;
  parentEntityId?: string;
  connectedPortCount?: number;
  hostedNetworkLabel?: string;
  hostedNetworkStatus?: CheckStatus;
  hostBlockHeight?: number;
  hostPinTop?: number;
  hostPorts?: DisplayPort[];
  externalSidePorts?: DisplayPort[];
  busPorts?: DisplayPort[];
  ports?: DisplayPort[];
  busTapPins?: BusTapPin[];
  busRailPillWidth?: number;
  subtitle: string;
  technology?: string;
  domain?: string;
  owner?: string;
  status: CheckStatus;
  avgMbps?: number;
  peakMbps?: number;
  maxBandwidthMbps?: number | null;
  peakUtilizationPct?: number | null;
  estimatedWidth: number;
  estimatedHeight: number;
  isContext: boolean;
  isHighlighted: boolean;
  traceRole: TraceRole;
  layoutSource: "auto" | "override";
  layoutX: number;
  layoutY: number;
}

export interface CommunicationEdgeData extends Record<string, unknown> {
  linkId: string;
  name: string;
  linkKind: CommunicationLinkKind;
  isInternalHostLink?: boolean;
  fromNodeId: string;
  fromPortId?: string;
  toTargetId: string;
  toPortId?: string;
  networkId?: string;
  networkName?: string;
  networkTopology?: NetworkTopology;
  domain?: string;
  owner?: string;
  status: CheckStatus;
  avgMbps?: number;
  peakMbps?: number;
  maxBandwidthMbps?: number | null;
  peakUtilizationPct?: number | null;
  routePoints?: RoutePoint[];
  labelPoint?: RoutePoint;
  isHighlighted: boolean;
  traceRole: TraceRole;
}

export type CommunicationFlowNode = Node<CommunicationNodeData>;
export type CommunicationFlowEdge = Edge<CommunicationEdgeData>;

export interface CommunicationGraphInput {
  nodes: CommunicationFlowNode[];
  edges: CommunicationFlowEdge[];
}

export interface CommunicationGraphLayout {
  nodes: CommunicationFlowNode[];
  edges: CommunicationFlowEdge[];
}

function matchesSearchText(
  parts: Array<string | null | undefined>,
  query: string,
): boolean {
  const q = query.trim().toLowerCase();
  if (!q) {
    return false;
  }
  return parts.join(" ").toLowerCase().includes(q);
}

function baseEdgeStrokeColor(
  status: CheckStatus,
  linkKind: CommunicationLinkKind,
): string {
  switch (status) {
    case "error":
      return "#ef4444";
    case "warning":
      return "#f59e0b";
    case "ok":
      switch (linkKind) {
        case "switched_p2p":
          return "#38bdf8";
        case "direct_p2p":
          return "#818cf8";
        case "bus_tap":
          return "#94a3b8";
      }
  }
}

function baseEdgeStrokeWidth(
  status: CheckStatus,
  linkKind: CommunicationLinkKind,
): number {
  if (status !== "ok") {
    return 2.8;
  }
  return linkKind === "bus_tap" ? 2.0 : 2.5;
}

function formatSpeedTag(mbps: number | null | undefined): string | null {
  if (mbps == null || !Number.isFinite(mbps) || mbps <= 0) {
    return null;
  }
  if (mbps >= 1000) {
    const gbps = mbps / 1000;
    return Number.isInteger(gbps) ? `${gbps}G` : `${gbps.toFixed(1)}G`;
  }
  if (mbps < 1) {
    return `${Math.round(mbps * 1000)}k`;
  }
  return Number.isInteger(mbps) ? `${mbps}M` : `${mbps.toFixed(1)}M`;
}

function formatCompactLinkLabel(
  linkKind: CommunicationLinkKind,
  maxBandwidthMbps: number | null | undefined,
  peakMbps: number | undefined,
  peakPct: number | null | undefined,
): string {
  const speedTag = formatSpeedTag(maxBandwidthMbps);
  const formattedPct = formatPct(peakPct, "");
  if (speedTag && formattedPct) {
    return `${speedTag} · ${formattedPct}`;
  }
  if (formattedPct) {
    return formattedPct;
  }
  if (peakMbps !== undefined && peakMbps > 0) {
    return `${peakMbps.toFixed(2)} Mbps`;
  }
  if (speedTag) {
    return speedTag;
  }
  return linkKind === "bus_tap" ? "Bus tap" : "P2P";
}

function classifyPortProtocol(
  technology?: string | null,
  phy?: string | null,
  linkKind?: CommunicationLinkKind,
): PortProtocolKind {
  const combined = `${technology ?? ""} ${phy ?? ""}`.toLowerCase();
  if (combined.includes("lin")) {
    return "lin";
  }
  if (combined.includes("can")) {
    return "can";
  }
  if (
    combined.includes("eth") ||
    combined.includes("base-t") ||
    combined.includes("base-kr") ||
    combined.includes("rgmii") ||
    combined.includes("sgmii") ||
    combined.includes("someip")
  ) {
    return "ethernet";
  }
  if (linkKind === "bus_tap") {
    return "can";
  }
  if (linkKind === "switched_p2p" || linkKind === "direct_p2p") {
    return "ethernet";
  }
  return "other";
}

function defaultPortPhy(
  port: CommunicationPort,
  fallbackLink?: LinkEntity,
  fallbackNet?: NetworkEntity,
): string | undefined {
  if (port.phy && port.phy.trim().length > 0) {
    return port.phy.trim();
  }
  const tech = (port.technology ?? fallbackNet?.technology ?? "").toLowerCase();
  const bw = port.max_bandwidth_mbps ?? fallbackLink?.max_bandwidth_mbps ?? fallbackNet?.max_bandwidth_mbps;
  if (tech.includes("lin")) {
    return bw != null && bw > 0 ? `${Math.round(bw * 1000)} kbit/s` : "LIN";
  }
  if (tech.includes("can_fd") || tech.includes("can-fd")) {
    return bw != null && bw > 0 ? `CAN-FD ${bw}M` : "CAN-FD";
  }
  if (tech.includes("can")) {
    return bw != null && bw > 0 ? `${Math.round(bw * 1000)} kbit/s` : "CAN";
  }
  const speed = formatSpeedTag(bw);
  return speed ?? undefined;
}

interface IncidentLinkInfo {
  link: LinkEntity;
  linkKind: CommunicationLinkKind;
  isFrom: boolean;
  peerId: string;
  portId?: string;
  network?: NetworkEntity;
}

function resolveNodePorts(
  node: NodeEntity,
  incidentLinks: IncidentLinkInfo[],
  internalPeerIds: Set<string>,
): {
  ports: DisplayPort[];
  linkPortHandleMap: Map<string, string>;
} {
  const linkPortHandleMap = new Map<string, string>();
  const declared = node.ports ?? [];

  if (declared.length > 0) {
    const byId = new Map<string, DisplayPort>();
    const ordered: DisplayPort[] = [];

    for (const p of declared) {
      const protocolKind = classifyPortProtocol(p.technology, p.phy);
      const dp: DisplayPort = {
        id: p.id,
        label: (p.name && p.name.trim()) || p.id.toUpperCase(),
        technology: p.technology ?? undefined,
        phy: defaultPortPhy(p),
        maxBandwidthMbps: p.max_bandwidth_mbps ?? null,
        protocolKind,
        side: protocolKind === "can" || protocolKind === "lin" ? "bottom" : "right",
        handleId: portHandleId(p.id),
        offsetPx: 0,
        connectedLinkIds: [],
        isSpare: true,
        isInternalHost: false,
      };
      byId.set(p.id, dp);
      ordered.push(dp);
    }

    const unmatchedLinks: IncidentLinkInfo[] = [];
    for (const inc of incidentLinks) {
      if (inc.portId && byId.has(inc.portId)) {
        const dp = byId.get(inc.portId)!;
        dp.connectedLinkIds.push(inc.link.id);
        dp.isSpare = false;
        if (internalPeerIds.has(inc.peerId)) {
          dp.isInternalHost = true;
        }
        if (!dp.phy) {
          dp.phy = defaultPortPhy(
            { id: dp.id, technology: dp.technology, max_bandwidth_mbps: dp.maxBandwidthMbps },
            inc.link,
            inc.network,
          );
        }
        linkPortHandleMap.set(inc.link.id, dp.handleId);
      } else {
        unmatchedLinks.push(inc);
      }
    }

    // Bind any links that omitted from_port/to_port to first unused compatible port or synthesize one
    let synthIdx = 0;
    for (const inc of unmatchedLinks) {
      const wantKind = classifyPortProtocol(inc.network?.technology, undefined, inc.linkKind);
      const freePort = ordered.find((dp) => dp.isSpare && dp.protocolKind === wantKind);
      if (freePort) {
        freePort.connectedLinkIds.push(inc.link.id);
        freePort.isSpare = false;
        if (internalPeerIds.has(inc.peerId)) {
          freePort.isInternalHost = true;
        }
        linkPortHandleMap.set(inc.link.id, freePort.handleId);
      } else {
        const sid = `auto-${synthIdx}`;
        synthIdx += 1;
        const prefix =
          wantKind === "can"
            ? "CAN"
            : wantKind === "lin"
              ? "LIN"
              : node.kind === "switch"
                ? "P"
                : "ETH";
        const dp: DisplayPort = {
          id: sid,
          label: `${prefix}${synthIdx}`,
          technology: inc.network?.technology ?? undefined,
          phy: defaultPortPhy({ id: sid }, inc.link, inc.network),
          maxBandwidthMbps: inc.link.max_bandwidth_mbps ?? inc.network?.max_bandwidth_mbps ?? null,
          protocolKind: wantKind,
          side: wantKind === "can" || wantKind === "lin" ? "bottom" : "right",
          handleId: portHandleId(sid),
          offsetPx: 0,
          connectedLinkIds: [inc.link.id],
          isSpare: false,
          isInternalHost: internalPeerIds.has(inc.peerId),
        };
        ordered.push(dp);
        linkPortHandleMap.set(inc.link.id, dp.handleId);
      }
    }

    return { ports: ordered, linkPortHandleMap };
  }

  // Synthesize display ports automatically from incident links (100% backwards-compatible)
  const ports: DisplayPort[] = [];
  const counts: Record<PortProtocolKind, number> = {
    ethernet: 0,
    can: 0,
    lin: 0,
    other: 0,
  };

  for (const inc of incidentLinks) {
    const proto = classifyPortProtocol(inc.network?.technology, undefined, inc.linkKind);
    const num = counts[proto];
    counts[proto] = num + 1;
    const isInternal = internalPeerIds.has(inc.peerId);
    const label = isInternal
      ? node.kind === "switch"
        ? "HOST"
        : "ETH0"
      : proto === "can"
        ? `CAN${num}`
        : proto === "lin"
          ? `LIN${num}`
          : node.kind === "switch"
            ? `P${num + 1}`
            : `ETH${num}`;
    const pid = inc.portId ?? `${proto}-${num}`;
    const dp: DisplayPort = {
      id: pid,
      label,
      technology: inc.network?.technology ?? undefined,
      phy: defaultPortPhy({ id: pid }, inc.link, inc.network),
      maxBandwidthMbps: inc.link.max_bandwidth_mbps ?? inc.network?.max_bandwidth_mbps ?? null,
      protocolKind: proto,
      side: proto === "can" || proto === "lin" ? "bottom" : "right",
      handleId: portHandleId(pid),
      offsetPx: 0,
      connectedLinkIds: [inc.link.id],
      isSpare: false,
      isInternalHost: isInternal,
    };
    ports.push(dp);
    linkPortHandleMap.set(inc.link.id, dp.handleId);
  }

  return { ports, linkPortHandleMap };
}

function computeHardwareCardHeight(name: string, ports: DisplayPort[]): number {
  const titleExtra = name.length > 26 ? 18 : 0;
  const sidePorts = ports.filter((p) => p.side === "left" || p.side === "right");
  const tbPorts = ports.filter((p) => p.side === "top" || p.side === "bottom");
  const sideRows = sidePorts.length;
  const sideSectionH =
    sideRows > 0 ? sideRows * PORT_ROW_HEIGHT + Math.max(0, sideRows - 1) * PORT_ROW_GAP + 14 : 0;
  const tbSectionH = tbPorts.length > 0 ? PORT_ROW_HEIGHT + 12 : 0;
  const metaFooterH = ports.length === 0 ? 22 : 10;
  return CARD_BASE_HEADER_H + titleExtra + sideSectionH + tbSectionH + metaFooterH;
}

function computeSwitchCardHeight(name: string, ports: DisplayPort[], hasHostedBadge: boolean): number {
  const titleExtra = name.length > 28 ? 18 : 0;
  const badgeExtra = hasHostedBadge ? 22 : 0;
  const topPorts = ports.filter((p) => p.side === "top");
  const leftPorts = ports.filter((p) => p.side === "left");
  const rightPorts = ports.filter((p) => p.side === "right");
  const maxRows = Math.max(1, leftPorts.length, rightPorts.length);
  const topH = topPorts.length > 0 ? PORT_ROW_HEIGHT + 10 : 0;
  const rowsH = maxRows * PORT_ROW_HEIGHT + Math.max(0, maxRows - 1) * PORT_ROW_GAP + 16;
  return SWITCH_BASE_HEADER_H + titleExtra + badgeExtra + topH + rowsH + 14;
}

function computeExternalSidePortsHeight(ports: DisplayPort[]): number {
  if (ports.length === 0) {
    return 0;
  }
  const leftCount = ports.filter((p) => p.side === "left").length;
  const rightCount = ports.filter((p) => p.side === "right").length;
  const maxRows = Math.max(1, leftCount, rightCount);
  return maxRows * PORT_ROW_HEIGHT + Math.max(0, maxRows - 1) * PORT_ROW_GAP + 14;
}

function assignPortOffsets(node: CommunicationFlowNode): void {
  const data = node.data;
  const width = node.width ?? data.estimatedWidth;
  const height = node.height ?? data.estimatedHeight;

  if (node.type === "switchNode" && data.ports) {
    const titleExtra = data.name.length > 28 ? 18 : 0;
    const badgeExtra = data.hostedNetworkLabel ? 22 : 0;
    const topPorts = data.ports.filter((p) => p.side === "top");
    const topH = topPorts.length > 0 ? PORT_ROW_HEIGHT + 10 : 0;
    const listStartY = SWITCH_BASE_HEADER_H + titleExtra + badgeExtra + topH + 6;

    for (let i = 0; i < topPorts.length; i += 1) {
      topPorts[i].offsetPx = Math.round(((i + 1) / (topPorts.length + 1)) * width);
    }

    const leftPorts = data.ports.filter((p) => p.side === "left");
    leftPorts.forEach((p, idx) => {
      p.offsetPx = Math.round(
        listStartY + idx * (PORT_ROW_HEIGHT + PORT_ROW_GAP) + PORT_ROW_HEIGHT / 2,
      );
    });

    const rightPorts = data.ports.filter((p) => p.side === "right");
    rightPorts.forEach((p, idx) => {
      p.offsetPx = Math.round(
        listStartY + idx * (PORT_ROW_HEIGHT + PORT_ROW_GAP) + PORT_ROW_HEIGHT / 2,
      );
    });
    return;
  }

  if (node.type === "integratedHostContainer") {
    const innerPad = INTEGRATED_HOST_PAD;
    const innerWidth = Math.max(40, width - innerPad * 2);
    const hostPorts = data.hostPorts ?? [];
    for (let i = 0; i < hostPorts.length; i += 1) {
      hostPorts[i].offsetPx = Math.round(
        innerPad + ((i + 0.5) / hostPorts.length) * innerWidth,
      );
    }
    const extSidePorts = data.externalSidePorts ?? [];
    const leftExt = extSidePorts.filter((p) => p.side === "left");
    const rightExt = extSidePorts.filter((p) => p.side === "right");
    const hostHeaderH = INTEGRATED_HOST_HEADER_H + (data.name.length > 30 ? 18 : 0);
    const sideStartY = hostHeaderH + 4 + PORT_ROW_HEIGHT / 2;
    leftExt.forEach((p, idx) => {
      p.offsetPx = Math.round(sideStartY + idx * (PORT_ROW_HEIGHT + PORT_ROW_GAP));
    });
    rightExt.forEach((p, idx) => {
      p.offsetPx = Math.round(sideStartY + idx * (PORT_ROW_HEIGHT + PORT_ROW_GAP));
    });
    const busPorts = data.busPorts ?? [];
    for (let i = 0; i < busPorts.length; i += 1) {
      busPorts[i].offsetPx = Math.round(
        innerPad + ((i + 0.5) / busPorts.length) * innerWidth,
      );
    }
    return;
  }

  if (node.type === "hardwareNode" && data.ports) {
    const titleExtra = data.name.length > 26 ? 18 : 0;
    const sidePorts = data.ports.filter((p) => p.side === "left" || p.side === "right");
    const topPorts = data.ports.filter((p) => p.side === "top");
    const bottomPorts = data.ports.filter((p) => p.side === "bottom");

    const listStartY = CARD_BASE_HEADER_H + titleExtra + 6;
    const cardPad = 12;
    const innerWidth = Math.max(40, width - cardPad * 2);
    sidePorts.forEach((p, idx) => {
      p.offsetPx = Math.round(
        listStartY + idx * (PORT_ROW_HEIGHT + PORT_ROW_GAP) + PORT_ROW_HEIGHT / 2,
      );
    });
    topPorts.forEach((p, idx) => {
      p.offsetPx = Math.round(cardPad + ((idx + 0.5) / topPorts.length) * innerWidth);
    });
    bottomPorts.forEach((p, idx) => {
      p.offsetPx = Math.round(cardPad + ((idx + 0.5) / bottomPorts.length) * innerWidth);
    });
    void height;
  }
}

export function buildCommunicationGraph(
  bundle: PagesModelBundle,
  scope: ScopeCriteria,
  selectedNetworkIds?: string[],
): CommunicationGraphInput {
  const hasScopeFilter =
    scope.domainId.trim().length > 0 || scope.teamId.trim().length > 0;
  const normalizedSelectedNets = (selectedNetworkIds ?? [])
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
  const hasNetworkFilter = normalizedSelectedNets.length > 0;
  const selectedNetSet = new Set(normalizedSelectedNets);

  const nodeById = new Map(bundle.model.nodes.map((n) => [n.id, n]));
  const netById = new Map(bundle.model.networks.map((n) => [n.id, n]));
  const netTopologyById = new Map<string, NetworkTopology>(
    bundle.model.networks.map((n) => [n.id, resolveNetworkTopology(n)]),
  );
  const ownerById = new Map<string, string | undefined>();

  const directVertexIds = new Set<string>();
  const contextVertexIds = new Set<string>();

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

  const sortedLinks = [...bundle.model.links].sort((a, b) => a.id.localeCompare(b.id));

  // Determine which links and nodes pass the multi-select Network filter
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
      : netTopology === "bus"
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

    if (fromNode?.kind === "switch") {
      switchPortCounts.set(sourceId, (switchPortCounts.get(sourceId) ?? 0) + 1);
      if (link.network && netTopology === "switched") {
        const set = switchAttachedSwitchedNets.get(sourceId) ?? new Set<string>();
        set.add(link.network);
        switchAttachedSwitchedNets.set(sourceId, set);
      }
    }
    if (toNode?.kind === "switch") {
      switchPortCounts.set(toNode.id, (switchPortCounts.get(toNode.id) ?? 0) + 1);
      if (link.network && netTopology === "switched") {
        const set = switchAttachedSwitchedNets.get(toNode.id) ?? new Set<string>();
        set.add(link.network);
        switchAttachedSwitchedNets.set(toNode.id, set);
      }
    }

    const util = bundle.budgets.network.links[link.id];
    const status: CheckStatus = worstStatus(
      util?.status,
      getDiagnosticStatus(bundle, link.id),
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

  // Compute visible vertices under both scope and optional multi-select Network filter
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

  // If an integrated switch is visible, ensure its host parent_node is also visible (as context if needed)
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

  // Group integrated switches under their host ECU (Node.parent_node)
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

  // Group standalone switch Nodes inside their parent switched Network container when uniquely attached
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

  // Resolve display ports and link->port handle bindings for every visible hardware Node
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

  const nodes: CommunicationFlowNode[] = [];

  // 1. Networks (bus rails + standalone switched network containers/cards)
  const sortedNetworks = [...bundle.model.networks].sort((a, b) =>
    a.id.localeCompare(b.id),
  );
  for (const net of sortedNetworks) {
    if (!visibleVertexIds.has(net.id)) {
      continue;
    }
    const topology = netTopologyById.get(net.id) ?? "bus";
    const childSwitchIds = switchChildrenByNet.get(net.id) ?? [];

    // When a switched Network's switch is integrated into a host Node (parent_node),
    // omit the redundant standalone Network node only if no edges directly target the Network ID.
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
      getDiagnosticStatus(bundle, net.id),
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
          getDiagnosticStatus(bundle, swId),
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
        busTapPins: isBus ? [] : undefined,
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

  // 2. Hardware Nodes (including integratedHostContainer with nested switchNode children)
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
    const status: CheckStatus = worstStatus(
      computeUtil?.status,
      getDiagnosticStatus(bundle, node.id),
    );
    const hostedSwitchIds = integratedSwitchesByHost.get(node.id) ?? [];
    const nodePorts = portsByNode.get(node.id) ?? [];

    if (hostedSwitchIds.length > 0) {
      // Integrated Host Node container (e.g., Central Compute Unit hosting Central Ethernet Switch)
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
      const hostHeaderH = INTEGRATED_HOST_HEADER_H + (node.name.length > 30 ? 18 : 0);
      const extSidePortsH = computeExternalSidePortsHeight(externalSidePorts);
      const hasHostBlock = hostPorts.length > 0;
      const hostBlockH = hasHostBlock ? INTEGRATED_HOST_SUBBLOCK_H : 0;
      const hostPinTop = hostHeaderH + extSidePortsH + hostBlockH;
      const internalGap = hasHostBlock ? INTEGRATED_HOST_INTERNAL_GAP : 12;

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
                  getDiagnosticStatus(bundle, netId),
                ]),
              )
            : undefined;

        // Place internal host uplink port at top, split external ports initially left/right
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
      const busFooterH = busPorts.length > 0 ? INTEGRATED_HOST_BUS_FOOTER_H : 0;
      const containerHeight =
        hostHeaderH +
        extSidePortsH +
        hostBlockH +
        internalGap +
        switchesStackH +
        busFooterH +
        INTEGRATED_HOST_PAD;

      nodes.push({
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
          hostPinTop,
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

      let childY = hostPinTop + internalGap;
      for (const spec of childSpecs) {
        const swOwner = ownerById.get(spec.swNode.id);
        const swCompute = bundle.budgets.compute.nodes[spec.swNode.id];
        const swStatus: CheckStatus = worstStatus(
          swCompute?.status,
          getDiagnosticStatus(bundle, spec.swNode.id),
          spec.hostedNetworkStatus,
        );

        nodes.push({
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

  // Strict parent-before-child ordering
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

  return { nodes: orderedNodes, edges };
}

export function applyCommunicationHighlights(
  layout: CommunicationGraphLayout,
  query: string,
  selectedEntityId?: string | null,
  traceChain?: TraceabilityChain | null,
): CommunicationGraphLayout {
  const trimmedQuery = query.trim();

  const nodes = layout.nodes.map((node) => {
    const traceRole = getEntityTraceRole(node.id, traceChain);
    const isTraceActive =
      traceRole === "selected" ||
      traceRole === "upstream" ||
      traceRole === "downstream" ||
      traceRole === "both" ||
      traceRole === "related";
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
    if (
      node.data.isHighlighted === isHighlighted &&
      node.data.traceRole === traceRole
    ) {
      return node;
    }
    return {
      ...node,
      data: {
        ...node.data,
        isHighlighted,
        traceRole,
      },
    };
  });

  const edges = layout.edges.map((edge) => {
    const data = edge.data;
    const status: CheckStatus = data?.status ?? "ok";
    const linkKind: CommunicationLinkKind = data?.linkKind ?? "switched_p2p";
    const traceRole = getEdgeTraceRole(edge.id, edge.source, edge.target, traceChain);
    const isTraceActive =
      traceRole === "selected" ||
      traceRole === "upstream" ||
      traceRole === "downstream" ||
      traceRole === "both" ||
      traceRole === "related";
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
    const baseStroke = baseEdgeStrokeColor(status, linkKind);
    const stroke = isTraceActive
      ? traceStrokeColor(traceRole, baseStroke)
      : isHighlighted
        ? "#38bdf8"
        : baseStroke;

    const classNames = [
      isHighlighted ? "arction-rf-edge--highlighted" : "",
      traceRole !== "none" ? `arction-rf-edge--trace-${traceRole}` : "",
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

function getAbsoluteNodeRect(
  node: CommunicationFlowNode,
  nodeById: Map<string, CommunicationFlowNode>,
): RectBox {
  let x = node.position.x;
  let y = node.position.y;
  let parentId = node.parentId;
  while (parentId) {
    const parent = nodeById.get(parentId);
    if (!parent) break;
    x += parent.position.x;
    y += parent.position.y;
    parentId = parent.parentId;
  }
  return {
    id: node.id,
    x,
    y,
    width: node.width ?? node.data.estimatedWidth,
    height: node.height ?? node.data.estimatedHeight,
  };
}

function getPortAnchorPoint(
  node: CommunicationFlowNode,
  handleId: string | undefined,
  nodeById: Map<string, CommunicationFlowNode>,
  fallbackSide: Position,
): { point: RoutePoint; side: Position } {
  const rect = getAbsoluteNodeRect(node, nodeById);

  if (node.type === "busNetworkNode" && handleId) {
    const pin = (node.data.busTapPins ?? []).find((p) => p.handleId === handleId);
    if (pin) {
      return {
        point: {
          x: rect.x + pin.offsetX,
          y: pin.side === "top" ? rect.y : rect.y + rect.height,
        },
        side: pin.side === "top" ? Position.Top : Position.Bottom,
      };
    }
  }

  if (node.type === "integratedHostContainer" && handleId) {
    const hp = (node.data.hostPorts ?? []).find((p) => p.handleId === handleId);
    if (hp) {
      const hostBottomY =
        rect.y +
        (node.data.hostPinTop ??
          INTEGRATED_HOST_HEADER_H + (node.data.hostBlockHeight ?? INTEGRATED_HOST_SUBBLOCK_H));
      return {
        point: { x: rect.x + hp.offsetPx, y: hostBottomY },
        side: Position.Bottom,
      };
    }
    const ep = (node.data.externalSidePorts ?? []).find((p) => p.handleId === handleId);
    if (ep) {
      return {
        point: {
          x: ep.side === "left" ? rect.x : rect.x + rect.width,
          y: rect.y + ep.offsetPx,
        },
        side: ep.side === "left" ? Position.Left : Position.Right,
      };
    }
    const bp = (node.data.busPorts ?? []).find((p) => p.handleId === handleId);
    if (bp) {
      return {
        point: { x: rect.x + bp.offsetPx, y: rect.y + rect.height },
        side: Position.Bottom,
      };
    }
  }

  if (handleId && node.data.ports) {
    const port = node.data.ports.find((p) => p.handleId === handleId);
    if (port) {
      switch (port.side) {
        case "left":
          return {
            point: { x: rect.x, y: rect.y + port.offsetPx },
            side: Position.Left,
          };
        case "right":
          return {
            point: { x: rect.x + rect.width, y: rect.y + port.offsetPx },
            side: Position.Right,
          };
        case "top":
          return {
            point: { x: rect.x + port.offsetPx, y: rect.y },
            side: Position.Top,
          };
        case "bottom":
          return {
            point: { x: rect.x + port.offsetPx, y: rect.y + rect.height },
            side: Position.Bottom,
          };
      }
    }
  }

  switch (fallbackSide) {
    case Position.Left:
      return { point: { x: rect.x, y: rect.y + rect.height / 2 }, side: Position.Left };
    case Position.Right:
      return {
        point: { x: rect.x + rect.width, y: rect.y + rect.height / 2 },
        side: Position.Right,
      };
    case Position.Top:
      return { point: { x: rect.x + rect.width / 2, y: rect.y }, side: Position.Top };
    case Position.Bottom:
      return {
        point: { x: rect.x + rect.width / 2, y: rect.y + rect.height },
        side: Position.Bottom,
      };
  }
}

export async function layoutCommunicationGraph(
  graph: CommunicationGraphInput,
  layoutOverride?: ViewLayout | null,
): Promise<CommunicationGraphLayout> {
  const topLevelNodes = graph.nodes.filter((n) => !n.parentId);
  if (topLevelNodes.length === 0) {
    return { nodes: [], edges: graph.edges };
  }

  // Clone nodes shallowly so layout passes never mutate input state
  const nodes: CommunicationFlowNode[] = graph.nodes.map((n) => ({
    ...n,
    position: { ...n.position },
    style: n.style ? { ...n.style } : undefined,
    data: {
      ...n.data,
      ports: n.data.ports ? n.data.ports.map((p) => ({ ...p })) : undefined,
      hostPorts: n.data.hostPorts ? n.data.hostPorts.map((p) => ({ ...p })) : undefined,
      externalSidePorts: n.data.externalSidePorts
        ? n.data.externalSidePorts.map((p) => ({ ...p }))
        : undefined,
      busPorts: n.data.busPorts ? n.data.busPorts.map((p) => ({ ...p })) : undefined,
      busTapPins: n.data.busTapPins ? [...n.data.busTapPins] : undefined,
    },
  }));
  const edges: CommunicationFlowEdge[] = graph.edges.map((e) => ({
    ...e,
    data: e.data ? { ...e.data } : undefined,
  }));

  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const parentMap = new Map<string, string>();
  for (const node of nodes) {
    if (node.parentId) {
      parentMap.set(node.id, node.parentId);
    }
  }
  const resolveTop = (id: string): string => parentMap.get(id) ?? id;

  const topNodes = nodes.filter((n) => !n.parentId);
  const busNodes = topNodes.filter((n) => n.type === "busNetworkNode");
  const busIdSet = new Set(busNodes.map((n) => n.id));

  // Build adjacency for P2P (non-bus) and bus taps at top-level container granularity
  const p2pAdj = new Map<string, Set<string>>();
  const busAttachedTop = new Map<string, Set<string>>();
  const topConnectedToBus = new Map<string, Set<string>>();
  const hasAnyEdge = new Set<string>();

  for (const edge of edges) {
    const srcTop = resolveTop(edge.source);
    const tgtTop = resolveTop(edge.target);
    if (srcTop === tgtTop) {
      hasAnyEdge.add(srcTop);
      continue;
    }
    hasAnyEdge.add(srcTop);
    hasAnyEdge.add(tgtTop);

    if (edge.data?.linkKind === "bus_tap" && (busIdSet.has(srcTop) || busIdSet.has(tgtTop))) {
      const busId = busIdSet.has(tgtTop) ? tgtTop : srcTop;
      const ecuId = busId === tgtTop ? srcTop : tgtTop;
      const bSet = busAttachedTop.get(busId) ?? new Set<string>();
      bSet.add(ecuId);
      busAttachedTop.set(busId, bSet);
      const eSet = topConnectedToBus.get(ecuId) ?? new Set<string>();
      eSet.add(busId);
      topConnectedToBus.set(ecuId, eSet);
    } else {
      const sSet = p2pAdj.get(srcTop) ?? new Set<string>();
      sSet.add(tgtTop);
      p2pAdj.set(srcTop, sSet);
      const tSet = p2pAdj.get(tgtTop) ?? new Set<string>();
      tSet.add(srcTop);
      p2pAdj.set(tgtTop, tSet);
    }
  }

  // Classify top-level non-bus nodes
  const p2pTopIds = new Set<string>();
  const pureBusLeafIds = new Set<string>();
  const isolatedTopIds = new Set<string>();

  for (const n of topNodes) {
    if (busIdSet.has(n.id)) continue;
    const inP2P =
      (p2pAdj.get(n.id)?.size ?? 0) > 0 ||
      n.type === "integratedHostContainer" ||
      n.type === "switchedNetworkContainer" ||
      n.type === "switchNode";
    if (inP2P) {
      p2pTopIds.add(n.id);
    } else if ((topConnectedToBus.get(n.id)?.size ?? 0) > 0) {
      pureBusLeafIds.add(n.id);
    } else {
      isolatedTopIds.add(n.id);
    }
  }

  // Choose primary hub (integrated switch host > switched network container > switch > highest-degree P2P)
  const p2pCandidates = topNodes.filter((n) => p2pTopIds.has(n.id));
  const hubPriority = (n: CommunicationFlowNode): number => {
    if (n.type === "integratedHostContainer") return 4;
    if (n.type === "switchedNetworkContainer") return 3;
    if (n.type === "switchNode") return 2;
    return 1;
  };
  const sortedHubs = [...p2pCandidates].sort((a, b) => {
    const dp = hubPriority(b) - hubPriority(a);
    if (dp !== 0) return dp;
    const dd = (p2pAdj.get(b.id)?.size ?? 0) - (p2pAdj.get(a.id)?.size ?? 0);
    if (dd !== 0) return dd;
    return a.id.localeCompare(b.id);
  });

  const primaryHub = sortedHubs[0];
  const autoCoords = new Map<string, { x: number; y: number }>();

  // Track which side of the primary hub each P2P node sits on (negative = left, positive = right)
  const colByTopId = new Map<string, number>();

  if (primaryHub && p2pCandidates.length > 0) {
    // Lay out each connected P2P component around its own hub; disconnected components
    // receive disjoint column ranges to the right instead of collapsing onto column 1.
    for (const hub of sortedHubs) {
      if (colByTopId.has(hub.id)) continue;

      const localCols = new Map<string, number>();
      localCols.set(hub.id, 0);

      // Direct neighbors of hub, prioritizing nodes that bridge to a bus so buses get clean left/right columns
      const directNeighbors = [...(p2pAdj.get(hub.id) ?? [])]
        .filter((id) => p2pTopIds.has(id) && id !== hub.id && !colByTopId.has(id))
        .sort((a, b) => {
          const busA = topConnectedToBus.get(a)?.size ?? 0;
          const busB = topConnectedToBus.get(b)?.size ?? 0;
          if (busB !== busA) return busB - busA;
          return a.localeCompare(b);
        });

      let leftWeight = 0;
      let rightWeight = 0;
      const queue: Array<{ id: string; side: -1 | 1; depth: number }> = [];

      for (const nbrId of directNeighbors) {
        const side: -1 | 1 = leftWeight <= rightWeight ? -1 : 1;
        const weight = 1 + (topConnectedToBus.get(nbrId)?.size ?? 0);
        if (side === -1) {
          leftWeight += weight;
        } else {
          rightWeight += weight;
        }
        localCols.set(nbrId, side);
        queue.push({ id: nbrId, side, depth: 1 });
      }

      // Expand multi-hop P2P leaves outward away from the hub (e.g. Front Camera left of Front ZCU)
      while (queue.length > 0) {
        const curr = queue.shift()!;
        const neighbors = [...(p2pAdj.get(curr.id) ?? [])]
          .filter((id) => p2pTopIds.has(id) && !colByTopId.has(id) && !localCols.has(id))
          .sort((a, b) => a.localeCompare(b));
        for (const nextId of neighbors) {
          const nextCol = curr.side * (curr.depth + 1);
          localCols.set(nextId, nextCol);
          queue.push({ id: nextId, side: curr.side, depth: curr.depth + 1 });
        }
      }

      const shift =
        colByTopId.size === 0
          ? 0
          : Math.max(...colByTopId.values()) + 1 - Math.min(...localCols.values());
      for (const [id, col] of localCols.entries()) {
        colByTopId.set(id, col + shift);
      }
    }

    // Orient port sides on every P2P hardware node & switch to face their connected peers!
    for (const n of nodes) {
      const topId = resolveTop(n.id);
      const myCol = colByTopId.get(topId);
      if (myCol === undefined) continue;

      if (n.type === "switchNode" && n.data.ports) {
        const topPorts = n.data.ports.filter((p) => p.isInternalHost);
        const extPorts = n.data.ports.filter((p) => !p.isInternalHost);
        topPorts.forEach((p) => {
          p.side = "top";
        });
        const leftAssigned: DisplayPort[] = [];
        const rightAssigned: DisplayPort[] = [];
        const spares: DisplayPort[] = [];

        for (const p of extPorts) {
          if (p.isSpare) {
            spares.push(p);
            continue;
          }
          const link = edges.find((e) => e.id === p.connectedLinkIds[0]);
          const peerId = link
            ? link.source === n.id
              ? resolveTop(link.target)
              : resolveTop(link.source)
            : undefined;
          const peerCol = peerId ? (colByTopId.get(peerId) ?? 0) : 0;
          if (peerCol < myCol) {
            p.side = "left";
            leftAssigned.push(p);
          } else {
            p.side = "right";
            rightAssigned.push(p);
          }
        }
        // Balance spare ports neatly across the shorter side
        for (const sp of spares) {
          if (leftAssigned.length <= rightAssigned.length) {
            sp.side = "left";
            leftAssigned.push(sp);
          } else {
            sp.side = "right";
            rightAssigned.push(sp);
          }
        }
        const h = computeSwitchCardHeight(
          n.data.name,
          n.data.ports,
          Boolean(n.data.hostedNetworkLabel),
        );
        n.height = h;
        n.data.estimatedHeight = h;
        n.style = { ...n.style, height: h };
      } else if (n.type === "hardwareNode" && n.data.ports) {
        for (const p of n.data.ports) {
          if (p.protocolKind === "can" || p.protocolKind === "lin") {
            p.side = "bottom";
            continue;
          }
          const link = edges.find((e) => e.id === p.connectedLinkIds[0]);
          const peerId = link
            ? link.source === n.id
              ? resolveTop(link.target)
              : resolveTop(link.source)
            : undefined;
          const peerCol = peerId ? (colByTopId.get(peerId) ?? 0) : 0;
          p.side = peerCol < myCol ? "left" : "right";
        }
        const h = computeHardwareCardHeight(n.data.name, n.data.ports);
        n.height = h;
        n.data.estimatedHeight = h;
        n.style = { ...n.style, height: h };
      } else if (n.type === "integratedHostContainer" && n.data.externalSidePorts) {
        const leftAssigned: DisplayPort[] = [];
        const rightAssigned: DisplayPort[] = [];
        const spares: DisplayPort[] = [];
        for (const p of n.data.externalSidePorts) {
          if (p.isSpare) {
            spares.push(p);
            continue;
          }
          const link = edges.find((e) => e.id === p.connectedLinkIds[0]);
          const peerId = link
            ? link.source === n.id
              ? resolveTop(link.target)
              : resolveTop(link.source)
            : undefined;
          const peerCol = peerId ? (colByTopId.get(peerId) ?? 0) : 0;
          if (peerCol < myCol) {
            p.side = "left";
            leftAssigned.push(p);
          } else {
            p.side = "right";
            rightAssigned.push(p);
          }
        }
        for (const sp of spares) {
          if (leftAssigned.length <= rightAssigned.length) {
            sp.side = "left";
            leftAssigned.push(sp);
          } else {
            sp.side = "right";
            rightAssigned.push(sp);
          }
        }
      }
    }

    // Recompute container heights for integratedHostContainer / switchedNetworkContainer after switch port balancing
    for (const parent of topNodes) {
      if (parent.type === "integratedHostContainer") {
        const kids = nodes.filter((n) => n.parentId === parent.id);
        const hostHeaderH = INTEGRATED_HOST_HEADER_H + (parent.data.name.length > 30 ? 18 : 0);
        const extSidePortsH = computeExternalSidePortsHeight(parent.data.externalSidePorts ?? []);
        const hostBlockH = parent.data.hostBlockHeight ?? 0;
        const hostPinTop = hostHeaderH + extSidePortsH + hostBlockH;
        parent.data.hostPinTop = hostPinTop;
        const internalGap = hostBlockH > 0 ? INTEGRATED_HOST_INTERNAL_GAP : 12;
        const busFooterH =
          (parent.data.busPorts?.length ?? 0) > 0 ? INTEGRATED_HOST_BUS_FOOTER_H : 0;
        let childY = hostPinTop + internalGap;
        for (const kid of kids) {
          kid.position = { x: INTEGRATED_HOST_PAD, y: childY };
          kid.data.layoutX = INTEGRATED_HOST_PAD;
          kid.data.layoutY = childY;
          childY += (kid.height ?? kid.data.estimatedHeight) + SWITCHED_NET_CHILD_GAP;
        }
        const totalH =
          childY - (kids.length > 0 ? SWITCHED_NET_CHILD_GAP : 0) + busFooterH + INTEGRATED_HOST_PAD;
        parent.height = totalH;
        parent.data.estimatedHeight = totalH;
        parent.style = { ...parent.style, height: totalH };
      } else if (parent.type === "switchedNetworkContainer") {
        const kids = nodes.filter((n) => n.parentId === parent.id);
        let childY = SWITCHED_NET_HEADER_H + SWITCHED_NET_CONTAINER_PAD;
        for (const kid of kids) {
          kid.position = { x: SWITCHED_NET_CONTAINER_PAD, y: childY };
          kid.data.layoutX = SWITCHED_NET_CONTAINER_PAD;
          kid.data.layoutY = childY;
          childY += (kid.height ?? kid.data.estimatedHeight) + SWITCHED_NET_CHILD_GAP;
        }
        const totalH =
          childY - (kids.length > 0 ? SWITCHED_NET_CHILD_GAP : 0) + SWITCHED_NET_CONTAINER_PAD;
        parent.height = totalH;
        parent.data.estimatedHeight = totalH;
        parent.style = { ...parent.style, height: totalH };
      }
    }

    // Group P2P top-level nodes into ordered horizontal columns
    const columns = new Map<number, CommunicationFlowNode[]>();
    for (const n of p2pCandidates) {
      const col = colByTopId.get(n.id) ?? 0;
      const list = columns.get(col) ?? [];
      list.push(n);
      columns.set(col, list);
    }
    const sortedCols = [...columns.keys()].sort((a, b) => a - b);

    const COL_GAP = 204;
    const ROW_GAP = 54;
    const colWidths = new Map<number, number>();
    const colHeights = new Map<number, number>();
    let maxColHeight = 0;

    for (const col of sortedCols) {
      const list = columns.get(col)!;
      // Put bus-bridging nodes (like ZCUs) at the bottom of their column so their bus drops never cross sibling cards!
      list.sort((a, b) => {
        const busA = topConnectedToBus.get(a.id)?.size ?? 0;
        const busB = topConnectedToBus.get(b.id)?.size ?? 0;
        if (busA !== busB) return busA - busB;
        return a.id.localeCompare(b.id);
      });
      const maxW = Math.max(...list.map((n) => n.width ?? n.data.estimatedWidth));
      const totalH =
        list.reduce((acc, n) => acc + (n.height ?? n.data.estimatedHeight), 0) +
        Math.max(0, list.length - 1) * ROW_GAP;
      colWidths.set(col, maxW);
      colHeights.set(col, totalH);
      maxColHeight = Math.max(maxColHeight, totalH);
    }

    let cursorX = 80;
    const topTierStartY = 60;
    for (const col of sortedCols) {
      const list = columns.get(col)!;
      const colW = colWidths.get(col)!;
      const colH = colHeights.get(col)!;
      // Align columns nicely centered vertically against the tallest column (the hub)
      let cursorY = topTierStartY + Math.round((maxColHeight - colH) / 2);
      for (const n of list) {
        const nw = n.width ?? n.data.estimatedWidth;
        const nh = n.height ?? n.data.estimatedHeight;
        const nx = cursorX + Math.round((colW - nw) / 2);
        autoCoords.set(n.id, { x: nx, y: cursorY });
        cursorY += nh + ROW_GAP;
      }
      cursorX += colW + COL_GAP;
    }
  }

  // Apply any layout overrides to P2P upper-tier nodes first so bus rails align with their true X coordinates!
  for (const n of topNodes) {
    if (p2pTopIds.has(n.id)) {
      const override = layoutOverride?.nodes[n.id];
      const auto = autoCoords.get(n.id) ?? { x: 80, y: 60 };
      const x = override ? override.x : auto.x;
      const y = override ? override.y : auto.y;
      n.position = { x, y };
      n.data.layoutSource = override ? "override" : "auto";
      n.data.layoutX = x;
      n.data.layoutY = y;
      if (override?.width) {
        n.width = override.width;
        n.data.estimatedWidth = override.width;
        n.style = { ...n.style, width: override.width };
      }
      if (override?.height) {
        n.height = override.height;
        n.data.estimatedHeight = override.height;
        n.style = { ...n.style, height: override.height };
      }
    }
  }

  // Assign port offsets on upper-tier nodes before placing bus rails
  for (const n of nodes) {
    if (p2pTopIds.has(resolveTop(n.id))) {
      assignPortOffsets(n);
    }
  }

  // Compute bottom Y of upper P2P tier
  let upperTierMaxY = 60;
  for (const n of topNodes) {
    if (p2pTopIds.has(n.id)) {
      upperTierMaxY = Math.max(
        upperTierMaxY,
        n.position.y + (n.height ?? n.data.estimatedHeight),
      );
    }
  }

  // 3. Layout horizontal Bus Rails + their pure bus-leaf ECU rows below the upper tier
  const BUS_TOP_GAP = 86;
  const BUS_LEAF_GAP_Y = 64;
  const BUS_LEAF_GAP_X = 28;
  const BUS_BAND_GAP_Y = 76;
  const BUS_SIDE_GAP_X = 96;

  interface BusBlockPlan {
    busNode: CommunicationFlowNode;
    bridgeIds: string[];
    leafNodes: CommunicationFlowNode[];
    preferredCenterX: number;
    railWidth: number;
    leafRowWidth: number;
    leafMaxHeight: number;
  }

  const claimedLeafIds = new Set<string>();
  const busPlans: BusBlockPlan[] = busNodes.map((busNode, busIdx) => {
    const attached = [...(busAttachedTop.get(busNode.id) ?? [])].sort((a, b) =>
      a.localeCompare(b),
    );
    const bridgeIds = attached.filter((id) => p2pTopIds.has(id));
    const leafNodes = attached
      .filter((id) => pureBusLeafIds.has(id) && !claimedLeafIds.has(id))
      .map((id) => nodeById.get(id)!)
      .filter(Boolean);

    for (const leaf of leafNodes) {
      claimedLeafIds.add(leaf.id);
      // Leaf ECUs sit directly below their bus rail -> bus port on TOP edge!
      for (const p of leaf.data.ports ?? []) {
        if (p.protocolKind === "can" || p.protocolKind === "lin") {
          p.side = "top";
        }
      }
      const h = computeHardwareCardHeight(leaf.data.name, leaf.data.ports ?? []);
      leaf.height = h;
      leaf.data.estimatedHeight = h;
      leaf.style = { ...leaf.style, height: h };
      assignPortOffsets(leaf);
    }

    const leafRowWidth =
      leafNodes.reduce((acc, n) => acc + (n.width ?? n.data.estimatedWidth), 0) +
      Math.max(0, leafNodes.length - 1) * BUS_LEAF_GAP_X;
    const leafMaxHeight =
      leafNodes.length > 0
        ? Math.max(...leafNodes.map((n) => n.height ?? n.data.estimatedHeight))
        : 0;

    let preferredCenterX = 240 + busIdx * 760;
    if (bridgeIds.length > 0) {
      const xs = bridgeIds.map((id) => {
        const bn = nodeById.get(id)!;
        return bn.position.x + (bn.width ?? bn.data.estimatedWidth) / 2;
      });
      preferredCenterX = xs.reduce((a, b) => a + b, 0) / xs.length;
    }

    const railWidth = Math.max(BUS_PILL_WIDTH + 180, BUS_PILL_WIDTH + 48 + leafRowWidth);
    return {
      busNode,
      bridgeIds,
      leafNodes,
      preferredCenterX,
      railWidth,
      leafRowWidth,
      leafMaxHeight,
    };
  });

  // Sort bus plans left-to-right by their bridge center X
  busPlans.sort((a, b) => a.preferredCenterX - b.preferredCenterX || a.busNode.id.localeCompare(b.busNode.id));

  // Decide whether bus blocks can sit side-by-side (when they have disjoint bridges) or stacked vertically
  const sharedBridgeExists = (() => {
    const seen = new Set<string>();
    for (const plan of busPlans) {
      for (const bId of plan.bridgeIds) {
        if (seen.has(bId)) return true;
        seen.add(bId);
      }
    }
    return false;
  })();

  let busSectionBottomY = upperTierMaxY;

  if (!sharedBridgeExists && busPlans.length > 0) {
    // Side-by-side horizontal bus blocks aligned beneath their respective upper-tier ZCU/Gateway bridges!
    const busY = upperTierMaxY + (p2pCandidates.length > 0 ? BUS_TOP_GAP : 20);
    let minNextX = 60;

    for (const plan of busPlans) {
      const bridgeXs = plan.bridgeIds.map((id) => {
        const bn = nodeById.get(id)!;
        return bn.position.x + (bn.width ?? bn.data.estimatedWidth) / 2;
      });
      const minBridgeX = bridgeXs.length > 0 ? Math.min(...bridgeXs) : minNextX + BUS_PILL_WIDTH + 60;
      const maxBridgeX = bridgeXs.length > 0 ? Math.max(...bridgeXs) : minBridgeX;

      const leafStartX = Math.max(
        minNextX + BUS_PILL_WIDTH + 28,
        Math.round(plan.preferredCenterX - plan.leafRowWidth / 2),
      );
      const busX = Math.max(minNextX, leafStartX - BUS_PILL_WIDTH - 28);
      const leavesRight = leafStartX + plan.leafRowWidth;
      const railRight = Math.max(leavesRight + 24, maxBridgeX + 40, busX + BUS_PILL_WIDTH + 180);
      const finalRailW = Math.round(railRight - busX);

      const busOverride = layoutOverride?.nodes[plan.busNode.id];
      const finalBusX = busOverride ? busOverride.x : busX;
      const finalBusY = busOverride ? busOverride.y : busY;
      plan.busNode.position = { x: finalBusX, y: finalBusY };
      plan.busNode.width = busOverride?.width ?? finalRailW;
      plan.busNode.height = busOverride?.height ?? BUS_RAIL_HEIGHT;
      plan.busNode.data.estimatedWidth = plan.busNode.width;
      plan.busNode.data.estimatedHeight = plan.busNode.height;
      plan.busNode.style = {
        ...plan.busNode.style,
        width: plan.busNode.width,
        height: plan.busNode.height,
      };
      plan.busNode.data.layoutSource = busOverride ? "override" : "auto";
      plan.busNode.data.layoutX = finalBusX;
      plan.busNode.data.layoutY = finalBusY;

      // Ensure bridge X falls inside the rail bar segment (to the right of pill)
      let lx = Math.max(finalBusX + BUS_PILL_WIDTH + 28, leafStartX);
      const leafY = finalBusY + BUS_RAIL_HEIGHT + BUS_LEAF_GAP_Y;
      for (const leaf of plan.leafNodes) {
        const leafOverride = layoutOverride?.nodes[leaf.id];
        const fx = leafOverride ? leafOverride.x : lx;
        const fy = leafOverride ? leafOverride.y : leafY;
        leaf.position = { x: fx, y: fy };
        leaf.data.layoutSource = leafOverride ? "override" : "auto";
        leaf.data.layoutX = fx;
        leaf.data.layoutY = fy;
        lx += (leaf.width ?? leaf.data.estimatedWidth) + BUS_LEAF_GAP_X;
      }

      minNextX = Math.max(finalBusX + plan.busNode.width, lx) + BUS_SIDE_GAP_X;
      busSectionBottomY = Math.max(
        busSectionBottomY,
        leafY + plan.leafMaxHeight,
        finalBusY + BUS_RAIL_HEIGHT,
      );
    }
  } else {
    // Stacked horizontal bus bands (e.g. Gateway feeding both CAN and LIN rails vertically like the reference diagram)
    let bandY = upperTierMaxY + (p2pCandidates.length > 0 ? BUS_TOP_GAP : 20);
    for (const plan of busPlans) {
      const bridgeXs = plan.bridgeIds.map((id) => {
        const bn = nodeById.get(id)!;
        return bn.position.x + (bn.width ?? bn.data.estimatedWidth) / 2;
      });
      const leafStartX = 60 + BUS_PILL_WIDTH + 28;
      const leavesRight = leafStartX + plan.leafRowWidth;
      const maxBridgeX = bridgeXs.length > 0 ? Math.max(...bridgeXs) : leavesRight;
      const busX = 60;
      const finalRailW = Math.round(
        Math.max(leavesRight + 28, maxBridgeX + 48, busX + BUS_PILL_WIDTH + 180) - busX,
      );

      const busOverride = layoutOverride?.nodes[plan.busNode.id];
      const finalBusX = busOverride ? busOverride.x : busX;
      const finalBusY = busOverride ? busOverride.y : bandY;
      plan.busNode.position = { x: finalBusX, y: finalBusY };
      plan.busNode.width = busOverride?.width ?? finalRailW;
      plan.busNode.height = busOverride?.height ?? BUS_RAIL_HEIGHT;
      plan.busNode.data.estimatedWidth = plan.busNode.width;
      plan.busNode.data.estimatedHeight = plan.busNode.height;
      plan.busNode.style = {
        ...plan.busNode.style,
        width: plan.busNode.width,
        height: plan.busNode.height,
      };
      plan.busNode.data.layoutSource = busOverride ? "override" : "auto";
      plan.busNode.data.layoutX = finalBusX;
      plan.busNode.data.layoutY = finalBusY;

      let lx = finalBusX + BUS_PILL_WIDTH + 28;
      const leafY = finalBusY + BUS_RAIL_HEIGHT + BUS_LEAF_GAP_Y;
      for (const leaf of plan.leafNodes) {
        const leafOverride = layoutOverride?.nodes[leaf.id];
        const fx = leafOverride ? leafOverride.x : lx;
        const fy = leafOverride ? leafOverride.y : leafY;
        leaf.position = { x: fx, y: fy };
        leaf.data.layoutSource = leafOverride ? "override" : "auto";
        leaf.data.layoutX = fx;
        leaf.data.layoutY = fy;
        lx += (leaf.width ?? leaf.data.estimatedWidth) + BUS_LEAF_GAP_X;
      }

      bandY = leafY + plan.leafMaxHeight + BUS_BAND_GAP_Y;
      busSectionBottomY = Math.max(busSectionBottomY, leafY + plan.leafMaxHeight);
    }
  }

  // 4. Place disconnected / power-only isolated nodes in a clean separate bottom row
  const isolatedNodes = topNodes
    .filter((n) => isolatedTopIds.has(n.id))
    .sort((a, b) => a.id.localeCompare(b.id));
  if (isolatedNodes.length > 0) {
    let isoX = 60;
    const isoY = busSectionBottomY + 72;
    for (const n of isolatedNodes) {
      const override = layoutOverride?.nodes[n.id];
      const fx = override ? override.x : isoX;
      const fy = override ? override.y : isoY;
      n.position = { x: fx, y: fy };
      n.data.layoutSource = override ? "override" : "auto";
      n.data.layoutX = fx;
      n.data.layoutY = fy;
      assignPortOffsets(n);
      isoX += (n.width ?? n.data.estimatedWidth) + 28;
    }
  }

  // Place any unclaimed pure bus leaf (attached to multiple buses)
  const unclaimedLeaves = topNodes.filter(
    (n) => pureBusLeafIds.has(n.id) && !claimedLeafIds.has(n.id),
  );
  if (unclaimedLeaves.length > 0) {
    let ux = 60;
    const uy = busSectionBottomY + 72;
    for (const n of unclaimedLeaves) {
      const override = layoutOverride?.nodes[n.id];
      n.position = { x: override ? override.x : ux, y: override ? override.y : uy };
      n.data.layoutSource = override ? "override" : "auto";
      n.data.layoutX = n.position.x;
      n.data.layoutY = n.position.y;
      assignPortOffsets(n);
      ux += (n.width ?? n.data.estimatedWidth) + 28;
    }
  }

  // 5. Compute exact bus rail junction pins (BusTapPin) aligned to every attached ECU's port X!
  for (const busNode of busNodes) {
    const busRect = getAbsoluteNodeRect(busNode, nodeById);
    const pillW = busNode.data.busRailPillWidth ?? BUS_PILL_WIDTH;
    const minPinX = pillW + 24;
    const pins: BusTapPin[] = [];

    const busEdges = edges.filter(
      (e) =>
        e.data?.linkKind === "bus_tap" &&
        (e.target === busNode.id || e.source === busNode.id),
    );

    let maxRequiredRight = busRect.x + busRect.width;
    for (const edge of busEdges) {
      const ecuId = edge.source === busNode.id ? edge.target : edge.source;
      const ecuNode = nodeById.get(ecuId);
      if (!ecuNode) continue;
      const ecuHandleId = edge.source === busNode.id ? edge.targetHandle : edge.sourceHandle;
      const anchor = getPortAnchorPoint(
        ecuNode,
        ecuHandleId ?? undefined,
        nodeById,
        Position.Bottom,
      );
      const ecuCenterY = getAbsoluteNodeRect(ecuNode, nodeById).y;
      const side: "top" | "bottom" = ecuCenterY < busRect.y ? "top" : "bottom";
      let offsetX = Math.round(anchor.point.x - busRect.x);
      if (offsetX < minPinX) {
        offsetX = minPinX;
      }
      maxRequiredRight = Math.max(maxRequiredRight, busRect.x + offsetX + 28);
      const handleId = `tap-${edge.id}`;
      pins.push({
        linkId: edge.id,
        handleId,
        side,
        offsetX,
        status: edge.data?.status ?? "ok",
      });
      if (edge.target === busNode.id) {
        edge.targetHandle = handleId;
      } else {
        edge.sourceHandle = handleId;
      }
    }

    // Spread any coincident pins on the same side slightly so taps never merge
    for (const side of ["top", "bottom"] as const) {
      const sidePins = pins
        .filter((p) => p.side === side)
        .sort((a, b) => a.offsetX - b.offsetX);
      for (let i = 1; i < sidePins.length; i += 1) {
        if (sidePins[i].offsetX - sidePins[i - 1].offsetX < 26) {
          sidePins[i].offsetX = sidePins[i - 1].offsetX + 26;
          maxRequiredRight = Math.max(maxRequiredRight, busRect.x + sidePins[i].offsetX + 28);
        }
      }
    }

    const updatedWidth = Math.max(busRect.width, Math.round(maxRequiredRight - busRect.x));
    busNode.width = updatedWidth;
    busNode.data.estimatedWidth = updatedWidth;
    busNode.style = { ...busNode.style, width: updatedWidth };
    busNode.data.busTapPins = pins;
  }

  // 6. Compute exact obstacle-avoiding orthogonal routes & collision-free label anchors for EVERY edge!
  const allRects = nodes.map((n) => getAbsoluteNodeRect(n, nodeById));
  const placedLabels: RoutePoint[] = [];

  // Precompute staggered vertical channel lane indices per column-pair gap so P2P links stay neatly separated
  const corridorCounts = new Map<string, number>();

  for (let idx = 0; idx < edges.length; idx += 1) {
    const edge = edges[idx];
    const srcNode = nodeById.get(edge.source);
    const tgtNode = nodeById.get(edge.target);
    if (!srcNode || !tgtNode) continue;

    const srcAnchor = getPortAnchorPoint(
      srcNode,
      edge.sourceHandle ?? undefined,
      nodeById,
      Position.Right,
    );
    const tgtAnchor = getPortAnchorPoint(
      tgtNode,
      edge.targetHandle ?? undefined,
      nodeById,
      Position.Left,
    );

    // Ancestors/descendants of source or target are allowed container boundaries (not unrelated obstacles)
    const excludedIds = new Set<string>([srcNode.id, tgtNode.id]);
    if (srcNode.parentId) excludedIds.add(srcNode.parentId);
    if (tgtNode.parentId) excludedIds.add(tgtNode.parentId);
    for (const n of nodes) {
      if (n.parentId === srcNode.id || n.parentId === tgtNode.id) {
        excludedIds.add(n.id);
      }
    }
    const obstacles = allRects.filter((r) => !r.id || !excludedIds.has(r.id));

    let routePoints: RoutePoint[];

    if (edge.data?.isInternalHostLink) {
      // Straight vertical internal connection from Host ECU port down into integrated Switch HOST port
      const midY = (srcAnchor.point.y + tgtAnchor.point.y) / 2;
      routePoints = simplifyOrthogonalPoints([
        srcAnchor.point,
        { x: srcAnchor.point.x, y: midY },
        { x: tgtAnchor.point.x, y: midY },
        tgtAnchor.point,
      ]);
    } else if (edge.data?.linkKind === "bus_tap") {
      // Clean vertical drop-tap into horizontal bus rail
      const dx = Math.abs(srcAnchor.point.x - tgtAnchor.point.x);
      if (dx < 2) {
        routePoints = simplifyOrthogonalPoints([srcAnchor.point, tgtAnchor.point]);
      } else {
        const midY = (srcAnchor.point.y + tgtAnchor.point.y) / 2;
        routePoints = simplifyOrthogonalPoints([
          srcAnchor.point,
          { x: srcAnchor.point.x, y: midY },
          { x: tgtAnchor.point.x, y: midY },
          tgtAnchor.point,
        ]);
      }
      if (polylineIntersectsObstacles(routePoints, obstacles, 4)) {
        routePoints = buildClearOrthogonalRoute(
          srcAnchor.point,
          tgtAnchor.point,
          srcAnchor.side,
          tgtAnchor.side,
          obstacles,
          idx,
        );
      }
    } else {
      // Switched / Direct P2P Ethernet link: orthogonal Z-route in open inter-column corridor
      const minX = Math.min(srcAnchor.point.x, tgtAnchor.point.x);
      const maxX = Math.max(srcAnchor.point.x, tgtAnchor.point.x);
      const corridorKey = `${Math.round(minX / 120)}-${Math.round(maxX / 120)}`;
      const laneIdx = corridorCounts.get(corridorKey) ?? 0;
      corridorCounts.set(corridorKey, laneIdx + 1);

      const corridorCenter = (srcAnchor.point.x + tgtAnchor.point.x) / 2;
      const laneOffset = (laneIdx % 2 === 0 ? 1 : -1) * Math.ceil(laneIdx / 2) * 26;
      const midX = Math.round(corridorCenter + laneOffset);

      const candidate = simplifyOrthogonalPoints([
        srcAnchor.point,
        { x: midX, y: srcAnchor.point.y },
        { x: midX, y: tgtAnchor.point.y },
        tgtAnchor.point,
      ]);

      if (!polylineIntersectsObstacles(candidate, obstacles, 6)) {
        routePoints = candidate;
      } else {
        routePoints = buildClearOrthogonalRoute(
          srcAnchor.point,
          tgtAnchor.point,
          srcAnchor.side,
          tgtAnchor.side,
          obstacles,
          idx,
        );
      }
    }

    // For internal host-to-switch link, omit floating text pill if gap is tight (keep info in tooltip + port PHY chips!)
    const labelPoint = pickOrthogonalLabelPoint(
      routePoints,
      allRects.filter((r) => r.id !== srcNode.parentId && r.id !== tgtNode.parentId),
      placedLabels,
    );
    placedLabels.push(labelPoint);

    if (edge.data) {
      edge.data.routePoints = routePoints;
      edge.data.labelPoint = labelPoint;
    }
    if (edge.data?.isInternalHostLink) {
      edge.label = undefined;
    }
  }

  return { nodes, edges };
}


function portHandleId(id: string) {
  return `port-${id}`;
}

/** Layout-only placeholder ports must never become semantic Link bindings. */
export function resolvePortId(model: PagesModelBundle, nodeId: string, handle?: string | null) {
  return model.model.nodes.find((n) => n.id === nodeId)?.ports
    ?.find((port) => portHandleId(port.id) === handle)?.id;
}
