import type { Edge, Node } from "@xyflow/react";
import ELK from "elkjs/lib/elk.bundled.js";
import { formatPct } from "./format";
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
import type { CheckStatus, PagesModelBundle, ViewLayout } from "./types";

const DEFAULT_NODE_WIDTH = 228;
const DEFAULT_NODE_HEIGHT = 96;
const DEFAULT_NETWORK_WIDTH = 248;
const DEFAULT_NETWORK_HEIGHT = 104;

const elk = new ELK();

export interface CommunicationNodeData extends Record<string, unknown> {
  entityId: string;
  name: string;
  role: "node" | "network";
  subtitle: string;
  domain?: string;
  owner?: string;
  status: CheckStatus;
  avgMbps?: number;
  peakMbps?: number;
  maxBandwidthMbps?: number | null;
  peakUtilizationPct?: number | null;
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
  domain?: string;
  owner?: string;
  status: CheckStatus;
  avgMbps?: number;
  peakMbps?: number;
  maxBandwidthMbps?: number | null;
  peakUtilizationPct?: number | null;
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

function statusStrokeColor(status: CheckStatus): string {
  switch (status) {
    case "error":
      return "#ef4444";
    case "warning":
      return "#f59e0b";
    case "ok":
      return "#64748b";
  }
}

function formatLinkLabel(
  name: string,
  peakMbps: number | undefined,
  peakPct: number | null | undefined,
): string {
  const formattedPct = formatPct(peakPct, "");
  if (formattedPct) {
    return `${name} · ${formattedPct}`;
  }
  if (peakMbps !== undefined && peakMbps > 0) {
    return `${name} · ${peakMbps.toFixed(2)} Mbps`;
  }
  return name;
}

export function buildCommunicationGraph(
  bundle: PagesModelBundle,
  scope: ScopeCriteria,
): CommunicationGraphInput {
  const hasScopeFilter =
    scope.domainId.trim().length > 0 || scope.teamId.trim().length > 0;

  const nodeById = new Map(bundle.model.nodes.map((n) => [n.id, n]));
  const netById = new Map(bundle.model.networks.map((n) => [n.id, n]));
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

  const edges: CommunicationFlowEdge[] = [];
  const sortedLinks = [...bundle.model.links].sort((a, b) => a.id.localeCompare(b.id));

  for (const link of sortedLinks) {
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
    const linkMatches =
      !hasScopeFilter ||
      matchesScope(link.domain, owner, scope) ||
      (directVertexIds.has(sourceId) && directVertexIds.has(targetId));

    if (!linkMatches) {
      continue;
    }

    if (!directVertexIds.has(sourceId)) {
      contextVertexIds.add(sourceId);
    }
    if (!directVertexIds.has(targetId)) {
      contextVertexIds.add(targetId);
    }

    const util = bundle.budgets.network.links[link.id];
    const status: CheckStatus = worstStatus(
      util?.status,
      getDiagnosticStatus(bundle, link.id),
    );
    const stroke = statusStrokeColor(status);

    edges.push({
      id: link.id,
      source: sourceId,
      target: targetId,
      type: "smoothstep",
      label: formatLinkLabel(link.name, util?.peak_mbps, util?.peak_utilization_pct),
      style: {
        stroke,
        strokeWidth: status === "ok" ? 1.8 : 2.6,
      },
      labelStyle: {
        fill: "#e2e8f0",
        fontSize: 11,
        fontFamily: "var(--arction-font-mono)",
      },
      labelBgStyle: {
        fill: "#0f172a",
        fillOpacity: 0.9,
      },
      data: {
        linkId: link.id,
        name: link.name,
        domain: link.domain ?? undefined,
        owner,
        status,
        avgMbps: util?.avg_mbps,
        peakMbps: util?.peak_mbps,
        maxBandwidthMbps: util?.max_bandwidth_mbps ?? link.max_bandwidth_mbps ?? null,
        peakUtilizationPct: util?.peak_utilization_pct ?? null,
        isHighlighted: false,
        traceRole: "none",
      },
    });
  }

  const visibleVertexIds = new Set<string>([...directVertexIds, ...contextVertexIds]);
  const nodes: CommunicationFlowNode[] = [];

  const sortedNodes = [...bundle.model.nodes].sort((a, b) => a.id.localeCompare(b.id));
  for (const node of sortedNodes) {
    if (!visibleVertexIds.has(node.id)) {
      continue;
    }
    const owner = ownerById.get(node.id);
    const computeUtil = bundle.budgets.compute.nodes[node.id];
    const status: CheckStatus = worstStatus(
      computeUtil?.status,
      getDiagnosticStatus(bundle, node.id),
    );

    nodes.push({
      id: node.id,
      type: "hardwareNode",
      position: { x: 0, y: 0 },
      width: DEFAULT_NODE_WIDTH,
      height: DEFAULT_NODE_HEIGHT,
      data: {
        entityId: node.id,
        name: node.name,
        role: "node",
        subtitle: node.kind.replace(/_/g, " "),
        domain: node.domain ?? undefined,
        owner,
        status,
        isContext: !directVertexIds.has(node.id),
        isHighlighted: false,
        traceRole: "none",
        layoutSource: "auto",
        layoutX: 0,
        layoutY: 0,
      },
    });
  }

  const sortedNetworks = [...bundle.model.networks].sort((a, b) =>
    a.id.localeCompare(b.id),
  );
  for (const net of sortedNetworks) {
    if (!visibleVertexIds.has(net.id)) {
      continue;
    }
    const owner = ownerById.get(net.id);
    const netUtil = bundle.budgets.network.networks[net.id];
    const status: CheckStatus = worstStatus(
      netUtil?.status,
      getDiagnosticStatus(bundle, net.id),
    );

    nodes.push({
      id: net.id,
      type: "networkNode",
      position: { x: 0, y: 0 },
      width: DEFAULT_NETWORK_WIDTH,
      height: DEFAULT_NETWORK_HEIGHT,
      data: {
        entityId: net.id,
        name: net.name,
        role: "network",
        subtitle: (net.technology ?? "network").replace(/_/g, " "),
        domain: net.domain ?? undefined,
        owner,
        status,
        avgMbps: netUtil?.avg_mbps,
        peakMbps: netUtil?.peak_mbps,
        maxBandwidthMbps: netUtil?.max_bandwidth_mbps ?? net.max_bandwidth_mbps ?? null,
        peakUtilizationPct: netUtil?.peak_utilization_pct ?? null,
        isContext: !directVertexIds.has(net.id),
        isHighlighted: false,
        traceRole: "none",
        layoutSource: "auto",
        layoutX: 0,
        layoutY: 0,
      },
    });
  }

  nodes.sort((a, b) => a.id.localeCompare(b.id));

  return { nodes, edges };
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
    const isHighlighted =
      selectedEntityId === node.id ||
      isTraceActive ||
      matchesSearchText(
        [node.id, node.data.name, node.data.subtitle, node.data.domain, node.data.owner],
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
    const traceRole = getEdgeTraceRole(edge.id, edge.source, edge.target, traceChain);
    const isTraceActive =
      traceRole === "selected" ||
      traceRole === "upstream" ||
      traceRole === "downstream" ||
      traceRole === "both" ||
      traceRole === "related";
    const isSearchMatch = matchesSearchText(
      [edge.id, data?.name, edge.source, edge.target, data?.domain, data?.owner],
      trimmedQuery,
    );
    const isHighlighted = selectedEntityId === edge.id || isTraceActive || isSearchMatch;
    const baseStroke = statusStrokeColor(status);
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
        strokeWidth: isHighlighted ? 3.2 : status === "ok" ? 1.8 : 2.6,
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

export async function layoutCommunicationGraph(
  graph: CommunicationGraphInput,
  layoutOverride?: ViewLayout | null,
): Promise<CommunicationGraphLayout> {
  if (graph.nodes.length === 0) {
    return { nodes: [], edges: graph.edges };
  }

  const elkGraph = {
    id: "communication-root",
    layoutOptions: {
      "elk.algorithm": "layered",
      "elk.direction": "RIGHT",
      "elk.spacing.nodeNode": "48",
      "elk.layered.spacing.nodeNodeBetweenLayers": "96",
      "elk.layered.nodePlacement.strategy": "SIMPLE",
      "elk.randomSeed": "1",
    },
    children: graph.nodes.map((node) => ({
      id: node.id,
      width:
        layoutOverride?.nodes[node.id]?.width ??
        node.width ??
        DEFAULT_NODE_WIDTH,
      height:
        layoutOverride?.nodes[node.id]?.height ??
        node.height ??
        DEFAULT_NODE_HEIGHT,
    })),
    edges: graph.edges.map((edge) => ({
      id: edge.id,
      sources: [edge.source],
      targets: [edge.target],
    })),
  };

  const laidOut = await elk.layout(elkGraph);
  const autoCoords = new Map<string, { x: number; y: number }>();
  for (const child of laidOut.children ?? []) {
    autoCoords.set(child.id, {
      x: Math.round(child.x ?? 0),
      y: Math.round(child.y ?? 0),
    });
  }

  const positionedNodes: CommunicationFlowNode[] = graph.nodes.map((node) => {
    const override = layoutOverride?.nodes[node.id];
    const auto = autoCoords.get(node.id) ?? { x: 0, y: 0 };
    const x = override ? override.x : auto.x;
    const y = override ? override.y : auto.y;
    const width = override?.width ?? node.width;
    const height = override?.height ?? node.height;

    return {
      ...node,
      position: { x, y },
      width,
      height,
      data: {
        ...node.data,
        layoutSource: override ? "override" : "auto",
        layoutX: x,
        layoutY: y,
      },
    };
  });

  return {
    nodes: positionedNodes,
    edges: graph.edges,
  };
}
