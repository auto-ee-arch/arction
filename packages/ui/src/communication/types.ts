import type { Edge, Node } from "@xyflow/react";
import { bandwidthRow, formatBandwidthLimit, formatPct } from "../format";
import type { RoutePoint } from "../orthogonalRouting";
import type { TraceRole } from "../traceability";
import type { DiagnosticNodeOverlay, DiagnosticOverlayHighlight } from "./diagnosticOverlay";
import type { TopologyPathHighlight } from "../vlan";
import type {
  CheckStatus,
  LinkEntity,
  NetworkEntity,
  NetworkTopology,
  NodeKind,
} from "../types";

export const DEFAULT_NODE_WIDTH = 256;
export const DEFAULT_SWITCH_WIDTH = 340;
export const INTEGRATED_HOST_PAD = 18;
export const INTEGRATED_HOST_HEADER_H = 82;
export const INTEGRATED_HOST_SUBBLOCK_H = 74;
export const INTEGRATED_HOST_INTERNAL_GAP = 38;
export const INTEGRATED_HOST_BUS_FOOTER_H = 44;
export const SWITCHED_NET_CONTAINER_PAD = 16;
export const SWITCHED_NET_HEADER_H = 108;
export const SWITCHED_NET_CHILD_GAP = 14;
export const BUS_PILL_WIDTH = 286;
export const BUS_RAIL_HEIGHT = 64;
export const PORT_ROW_HEIGHT = 28;
export const PORT_ROW_GAP = 6;
export const CARD_BASE_HEADER_H = 72;
export const SWITCH_BASE_HEADER_H = 72;

export type CommunicationLinkKind = "bus_tap" | "switched_p2p" | "direct_p2p";
export type PortProtocolKind = "ethernet" | "can" | "lin" | "other";

export interface DisplayPort {
  tsnLabel?: string;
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
  highlighted?: boolean;
  isSpare: boolean;
  isInternalHost?: boolean;
}

export interface BusTapAnchor {
  linkId: string;
  handleId: string;
  side: "top" | "bottom";
  offsetX: number;
  status: CheckStatus;
}

export interface CommunicationNodeData extends Record<string, unknown> {
  tsnBadge?: string;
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
  hostPortTop?: number;
  hostPorts?: DisplayPort[];
  externalSidePorts?: DisplayPort[];
  busPorts?: DisplayPort[];
  ports?: DisplayPort[];
  busTapAnchors?: BusTapAnchor[];
  busRailPillWidth?: number;
  branch?: {count: number; collapsed: boolean; toggle: () => void};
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
  diagnosticOverlay?: DiagnosticNodeOverlay;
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

export interface IncidentLinkInfo {
  link: LinkEntity;
  linkKind: CommunicationLinkKind;
  isFrom: boolean;
  peerId: string;
  portId?: string;
  network?: NetworkEntity;
}

export type CommunicationHighlight =
  | { kind: "path"; highlight: TopologyPathHighlight }
  | { kind: "diagnostic"; highlight: DiagnosticOverlayHighlight };

export function diagnosticEdgeStrokeColor(status: CheckStatus): string {
  switch (status) {
    case "error":
      return "#ef4444";
    case "warning":
      return "#f59e0b";
    case "ok":
      return "#a855f7";
  }
}

export function baseEdgeStrokeColor(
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

export function baseEdgeStrokeWidth(
  status: CheckStatus,
  linkKind: CommunicationLinkKind,
): number {
  if (status !== "ok") {
    return 2.8;
  }
  return linkKind === "bus_tap" ? 2.0 : 2.5;
}

export function formatSpeedTag(mbps: number | null | undefined): string | null {
  if (mbps == null || !Number.isFinite(mbps) || mbps <= 0) {
    return null;
  }
  return formatBandwidthLimit(mbps);
}

export function formatCompactLinkLabel(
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
    return bandwidthRow(peakMbps, maxBandwidthMbps);
  }
  if (speedTag) {
    return speedTag;
  }
  return linkKind === "bus_tap" ? "Bus tap" : "P2P";
}

export function computeHardwareCardHeight(name: string, ports: DisplayPort[]): number {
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

export function computeSwitchCardHeight(
  name: string,
  ports: DisplayPort[],
  hasHostedBadge: boolean,
): number {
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

export function computeExternalSidePortsHeight(ports: DisplayPort[]): number {
  if (ports.length === 0) {
    return 0;
  }
  const leftCount = ports.filter((p) => p.side === "left").length;
  const rightCount = ports.filter((p) => p.side === "right").length;
  const maxRows = Math.max(1, leftCount, rightCount);
  return maxRows * PORT_ROW_HEIGHT + Math.max(0, maxRows - 1) * PORT_ROW_GAP + 14;
}

export function computeIntegratedHostHeaderHeight(name: string): number {
  return INTEGRATED_HOST_HEADER_H + (name.length > 30 ? 18 : 0);
}

export function computeIntegratedHostGeometry(
  name: string,
  externalSidePorts: DisplayPort[],
  hostBlockHeight: number,
  busPortCount: number,
): {
  hostHeaderH: number;
  extSidePortsH: number;
  hostPortTop: number;
  internalGap: number;
  busFooterH: number;
} {
  const hostHeaderH = computeIntegratedHostHeaderHeight(name);
  const extSidePortsH = computeExternalSidePortsHeight(externalSidePorts);
  const hostPortTop = hostHeaderH + extSidePortsH + hostBlockHeight;
  const internalGap = hostBlockHeight > 0 ? INTEGRATED_HOST_INTERNAL_GAP : 12;
  const busFooterH = busPortCount > 0 ? INTEGRATED_HOST_BUS_FOOTER_H : 0;
  return { hostHeaderH, extSidePortsH, hostPortTop, internalGap, busFooterH };
}
