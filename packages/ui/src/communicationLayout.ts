import type { Edge, Node } from "@xyflow/react";
import ELK from "elkjs/lib/elk.bundled.js";
import type { FilterCriteria } from "./search";
import type { CheckStatus, PagesModelBundle, ViewLayout } from "./types";

const DEFAULT_NODE_WIDTH = 228;
const DEFAULT_NODE_HEIGHT = 96;
const DEFAULT_NETWORK_WIDTH = 248;
const DEFAULT_NETWORK_HEIGHT = 104;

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
  layoutSource: "auto" | "override";
  layoutX: number;
  layoutY: number;
}

export interface CommunicationEdgeData extends Record<string, unknown> {
  linkId: string;
  name: string;
  status: CheckStatus;
  avgMbps?: number;
  peakMbps?: number;
  maxBandwidthMbps?: number | null;
  peakUtilizationPct?: number | null;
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

function matchesScope(
  domain: string | null | undefined,
  owner: string | null | undefined,
  criteria: FilterCriteria,
): boolean {
  if (criteria.domainId && domain !== criteria.domainId) {
    return false;
  }
  if (criteria.teamId && owner !== criteria.teamId) {
    return false;
  }
  return true;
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
  if (peakPct !== null && peakPct !== undefined && Number.isFinite(peakPct)) {
    return `${name} · ${peakPct.toFixed(1)}%`;
  }
  if (peakMbps !== undefined && peakMbps > 0) {
    return `${name} · ${peakMbps.toFixed(2)} Mbps`;
  }
  return name;
}

export function buildCommunicationGraph(
  bundle: PagesModelBundle,
  criteria: FilterCriteria,
  selectedEntityId?: string | null,
): CommunicationGraphInput {
  const hasScopeFilter =
    criteria.domainId.trim().length > 0 || criteria.teamId.trim().length > 0;
  const query = criteria.query.trim();

  const nodeById = new Map(bundle.model.nodes.map((n) => [n.id, n]));
  const netById = new Map(bundle.model.networks.map((n) => [n.id, n]));

  const directVertexIds = new Set<string>();
  const contextVertexIds = new Set<string>();

  for (const node of bundle.model.nodes) {
    const owner = node.resolved_owner ?? node.owner ?? bundle.resolved_owners[node.id];
    if (!hasScopeFilter || matchesScope(node.domain, owner, criteria)) {
      directVertexIds.add(node.id);
    }
  }

  for (const net of bundle.model.networks) {
    const owner = net.resolved_owner ?? net.owner ?? bundle.resolved_owners[net.id];
    if (!hasScopeFilter || matchesScope(net.domain, owner, criteria)) {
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

    const owner = link.resolved_owner ?? link.owner ?? bundle.resolved_owners[link.id];
    const linkMatches =
      !hasScopeFilter ||
      matchesScope(link.domain, owner, criteria) ||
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
    const status: CheckStatus = util?.status ?? "ok";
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
        status,
        avgMbps: util?.avg_mbps,
        peakMbps: util?.peak_mbps,
        maxBandwidthMbps: util?.max_bandwidth_mbps ?? link.max_bandwidth_mbps ?? null,
        peakUtilizationPct: util?.peak_utilization_pct ?? null,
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
    const owner = node.resolved_owner ?? node.owner ?? bundle.resolved_owners[node.id];
    const computeUtil = bundle.budgets.compute.nodes[node.id];
    const status: CheckStatus = computeUtil?.status ?? "ok";
    const isHighlighted =
      selectedEntityId === node.id ||
      matchesSearchText([node.id, node.name, node.kind, node.domain, owner], query);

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
        isHighlighted,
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
    const owner = net.resolved_owner ?? net.owner ?? bundle.resolved_owners[net.id];
    const netUtil = bundle.budgets.network.networks[net.id];
    const status: CheckStatus = netUtil?.status ?? "ok";
    const isHighlighted =
      selectedEntityId === net.id ||
      matchesSearchText(
        [net.id, net.name, net.technology, net.domain, owner],
        query,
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
        isHighlighted,
        layoutSource: "auto",
        layoutX: 0,
        layoutY: 0,
      },
    });
  }

  nodes.sort((a, b) => a.id.localeCompare(b.id));

  return { nodes, edges };
}

export async function layoutCommunicationGraph(
  graph: CommunicationGraphInput,
  layoutOverride?: ViewLayout | null,
): Promise<CommunicationGraphLayout> {
  if (graph.nodes.length === 0) {
    return { nodes: [], edges: graph.edges };
  }

  const elk = new ELK();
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
