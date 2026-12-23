import type { Edge, Node } from "@xyflow/react";
import ELK from "elkjs/lib/elk.bundled.js";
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

const DEFAULT_FUNCTION_WIDTH = 240;
const DEFAULT_FUNCTION_HEIGHT = 112;

const elk = new ELK();

export interface LogicalNodeData extends Record<string, unknown> {
  entityId: string;
  name: string;
  role: "logical_function";
  domain?: string;
  owner?: string;
  hostLabel: string;
  demandSummary?: string;
  status: CheckStatus;
  isContext: boolean;
  isHighlighted: boolean;
  traceRole: TraceRole;
  layoutSource: "auto" | "override";
  layoutX: number;
  layoutY: number;
}

export interface LogicalEdgeData extends Record<string, unknown> {
  entityId: string;
  name: string;
  interfaceKind: "signal" | "service";
  domain?: string;
  owner?: string;
  status: CheckStatus;
  peakMbps?: number;
  routeKind?: "intra_node" | "inferred" | "explicit" | "unrouted";
  isHighlighted: boolean;
  traceRole: TraceRole;
}

export type LogicalFlowNode = Node<LogicalNodeData>;
export type LogicalFlowEdge = Edge<LogicalEdgeData>;

export interface LogicalGraphInput {
  nodes: LogicalFlowNode[];
  edges: LogicalFlowEdge[];
}

export interface LogicalGraphLayout {
  nodes: LogicalFlowNode[];
  edges: LogicalFlowEdge[];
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

function formatDemandSummary(
  demand?: {
    cpu_cores?: number | null;
    ram_mb?: number | null;
    flash_mb?: number | null;
    npu_tops?: number | null;
  } | null,
): string | undefined {
  if (!demand) return undefined;
  const parts: string[] = [];
  if (demand.cpu_cores != null) parts.push(`${demand.cpu_cores}c`);
  if (demand.ram_mb != null) parts.push(`${demand.ram_mb}MB`);
  if (demand.npu_tops != null) parts.push(`${demand.npu_tops}T NPU`);
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

export function buildLogicalGraph(
  bundle: PagesModelBundle,
  scope: ScopeCriteria,
): LogicalGraphInput {
  const hasScopeFilter =
    scope.domainId.trim().length > 0 || scope.teamId.trim().length > 0;

  const fnById = new Map(bundle.model.functions.map((f) => [f.id, f]));
  const ownerById = new Map<string, string | undefined>();
  const allocByFn = new Map(
    bundle.model.function_allocations.map((a) => [a.function, a]),
  );

  const directFnIds = new Set<string>();
  const contextFnIds = new Set<string>();

  for (const fn of bundle.model.functions) {
    const owner = resolveEntityOwner(fn, bundle);
    ownerById.set(fn.id, owner);
    if (!hasScopeFilter || matchesScope(fn.domain, owner, scope)) {
      directFnIds.add(fn.id);
    }
  }

  const edges: LogicalFlowEdge[] = [];
  const sortedInterfaces = [...bundle.model.interfaces].sort((a, b) =>
    a.id.localeCompare(b.id),
  );

  for (const iface of sortedInterfaces) {
    const producerId = iface.producer;
    if (!producerId || !fnById.has(producerId)) {
      continue;
    }

    const owner = resolveEntityOwner(iface, bundle);
    const route = bundle.budgets.network.routes[iface.id];
    let status: CheckStatus = getDiagnosticStatus(bundle, iface.id);
    if (route) {
      for (const netId of route.traversed_networks) {
        status = worstStatus(status, bundle.budgets.network.networks[netId]?.status);
      }
      for (const linkId of route.traversed_links) {
        status = worstStatus(status, bundle.budgets.network.links[linkId]?.status);
      }
    }

    const validConsumers = [...iface.consumers]
      .filter((c) => fnById.has(c))
      .sort((a, b) => a.localeCompare(b));

    const multiConsumer = validConsumers.length > 1;
    const peakMbps = route?.peak_mbps ?? iface.peak_mbps ?? iface.bandwidth_mbps ?? undefined;

    for (const consumerId of validConsumers) {
      const edgeMatches =
        !hasScopeFilter ||
        matchesScope(iface.domain, owner, scope) ||
        directFnIds.has(producerId) ||
        directFnIds.has(consumerId);

      if (!edgeMatches) {
        continue;
      }

      if (!directFnIds.has(producerId)) {
        contextFnIds.add(producerId);
      }
      if (!directFnIds.has(consumerId)) {
        contextFnIds.add(consumerId);
      }

      const kindTag = iface.kind === "signal" ? "Signal" : "Service";
      const ratePart =
        route?.kind === "intra_node"
          ? "intra-node"
          : peakMbps !== undefined && peakMbps > 0
            ? `${peakMbps.toFixed(2)} Mbps`
            : "";
      const label = ratePart
        ? `${iface.name} (${kindTag}) · ${ratePart}`
        : `${iface.name} (${kindTag})`;

      const stroke = statusStrokeColor(status);
      const edgeId = multiConsumer ? `${iface.id}::${consumerId}` : iface.id;

      edges.push({
        id: edgeId,
        source: producerId,
        target: consumerId,
        type: "smoothstep",
        label,
        style: {
          stroke,
          strokeWidth: status === "ok" ? 1.8 : 2.6,
          strokeDasharray: iface.kind === "signal" ? undefined : "5 3",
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
          entityId: iface.id,
          name: iface.name,
          interfaceKind: iface.kind,
          domain: iface.domain ?? undefined,
          owner,
          status,
          peakMbps,
          routeKind: route?.kind,
          isHighlighted: false,
          traceRole: "none",
        },
      });
    }
  }

  const visibleFnIds = new Set<string>([...directFnIds, ...contextFnIds]);
  const nodes: LogicalFlowNode[] = [];
  const sortedFunctions = [...bundle.model.functions].sort((a, b) =>
    a.id.localeCompare(b.id),
  );

  for (const fn of sortedFunctions) {
    if (!visibleFnIds.has(fn.id)) {
      continue;
    }

    const owner = ownerById.get(fn.id);
    const alloc = allocByFn.get(fn.id);
    const hostLabel = alloc
      ? alloc.partition
        ? `${alloc.node} / ${alloc.partition}`
        : alloc.node
      : "Unallocated";
    const hostBudget = alloc ? bundle.budgets.compute.nodes[alloc.node] : undefined;
    const hostStatus = alloc?.partition
      ? hostBudget?.partitions[alloc.partition]?.status
      : hostBudget?.status;
    const status = worstStatus(getDiagnosticStatus(bundle, fn.id), hostStatus);

    nodes.push({
      id: fn.id,
      type: "logicalFunctionNode",
      position: { x: 0, y: 0 },
      width: DEFAULT_FUNCTION_WIDTH,
      height: DEFAULT_FUNCTION_HEIGHT,
      data: {
        entityId: fn.id,
        name: fn.name,
        role: "logical_function",
        domain: fn.domain ?? undefined,
        owner,
        hostLabel,
        demandSummary: formatDemandSummary(fn.compute_demand),
        status,
        isContext: !directFnIds.has(fn.id),
        isHighlighted: false,
        traceRole: "none",
        layoutSource: "auto",
        layoutX: 0,
        layoutY: 0,
      },
    });
  }

  return { nodes, edges };
}

export function applyLogicalHighlights(
  layout: LogicalGraphLayout,
  query: string,
  selectedEntityId?: string | null,
  traceChain?: TraceabilityChain | null,
): LogicalGraphLayout {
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
        [
          node.id,
          node.data.name,
          node.data.domain,
          node.data.owner,
          node.data.hostLabel,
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
    const entityId = data?.entityId ?? edge.id;
    const status: CheckStatus = data?.status ?? "ok";
    const traceRole = getEdgeTraceRole(entityId, edge.source, edge.target, traceChain);
    const isTraceActive =
      traceRole === "selected" ||
      traceRole === "upstream" ||
      traceRole === "downstream" ||
      traceRole === "both" ||
      traceRole === "related";
    const isSearchMatch = matchesSearchText(
      [
        entityId,
        data?.name,
        data?.interfaceKind,
        edge.source,
        edge.target,
        data?.domain,
        data?.owner,
      ],
      trimmedQuery,
    );
    const isHighlighted =
      selectedEntityId === entityId || isTraceActive || isSearchMatch;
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

export async function layoutLogicalGraph(
  graph: LogicalGraphInput,
  layoutOverride?: ViewLayout | null,
): Promise<LogicalGraphLayout> {
  if (graph.nodes.length === 0) {
    return { nodes: [], edges: graph.edges };
  }

  const elkGraph = {
    id: "logical-root",
    layoutOptions: {
      "elk.algorithm": "layered",
      "elk.direction": "RIGHT",
      "elk.spacing.nodeNode": "48",
      "elk.layered.spacing.nodeNodeBetweenLayers": "120",
      "elk.layered.nodePlacement.strategy": "SIMPLE",
      "elk.randomSeed": "1",
    },
    children: graph.nodes.map((node) => ({
      id: node.id,
      width:
        layoutOverride?.nodes[node.id]?.width ??
        node.width ??
        DEFAULT_FUNCTION_WIDTH,
      height:
        layoutOverride?.nodes[node.id]?.height ??
        node.height ??
        DEFAULT_FUNCTION_HEIGHT,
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

  const positionedNodes: LogicalFlowNode[] = graph.nodes.map((node) => {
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
