import { MarkerType, Position, type Edge, type Node } from "@xyflow/react";
import { formatComputeDemand } from "./format";
import { layoutLayeredElkGraph } from "./layeredElkLayout";
import type { DynamicHandleSpec, RoutePoint } from "./orthogonalRouting";
import {
  matchesScope,
  matchesSearchText,
  resolveEntityOwner,
  type ScopeCriteria,
} from "./search";
import {
  getDiagnosticStatus,
  getEdgeTraceRole,
  getEntityTraceRole,
  isActiveTraceRole,
  traceStrokeColor,
  worstStatus,
  type TraceabilityChain,
  type TraceRole,
} from "./traceability";
import type { CheckStatus, PagesModelBundle, ViewLayout } from "./types";

const DEFAULT_FUNCTION_WIDTH = 248;
const DEFAULT_FUNCTION_HEIGHT = 122;

export interface LogicalNodeData extends Record<string, unknown> {
  entityId: string;
  name: string;
  role: "logical_function";
  domain?: string;
  owner?: string;
  hostLabel: string;
  demandSummary?: string;
  status: CheckStatus;
  estimatedWidth: number;
  estimatedHeight: number;
  handles?: DynamicHandleSpec[];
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
  avgMbps?: number;
  peakMbps?: number;
  routeKind?: "intra_node" | "inferred" | "explicit" | "unrouted";
  traversedNetworks?: string[];
  routePoints?: RoutePoint[];
  labelPoint?: RoutePoint;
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

function makeArrowMarker(color: string) {
  return {
    type: MarkerType.ArrowClosed,
    width: 14,
    height: 14,
    color,
  };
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

function formatCompactLogicalLabel(
  kind: "signal" | "service",
  routeKind: "intra_node" | "inferred" | "explicit" | "unrouted" | undefined,
  peakMbps: number | undefined,
): string {
  const kindTag = kind === "signal" ? "Signal" : "Service";
  if (routeKind === "intra_node") {
    return `${kindTag} · intra-node`;
  }
  if (peakMbps !== undefined && peakMbps > 0) {
    const rate = peakMbps;
    return `${kindTag} · ${rate} Mbps`;
  }
  return kindTag;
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
    const avgMbps = route?.avg_mbps ?? iface.avg_mbps ?? iface.bandwidth_mbps ?? undefined;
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

      const label = formatCompactLogicalLabel(iface.kind, route?.kind, peakMbps);
      const stroke = statusStrokeColor(status);
      const edgeId = multiConsumer ? `${iface.id}::${consumerId}` : iface.id;

      edges.push({
        id: edgeId,
        source: producerId,
        target: consumerId,
        type: "orthogonalElk",
        label,
        markerEnd: makeArrowMarker(stroke),
        style: {
          stroke,
          strokeWidth: status === "ok" ? 1.8 : 2.6,
          strokeDasharray: iface.kind === "signal" ? undefined : "5 3",
        },
        labelStyle: {
          fill: "#e2e8f0",
          fontSize: 10,
          fontFamily: "var(--arction-font-mono)",
        },
        labelBgStyle: {
          fill: "#0f172a",
          fillOpacity: 0.92,
        },
        labelBgPadding: [5, 2],
        labelBgBorderRadius: 4,
        data: {
          entityId: iface.id,
          name: iface.name,
          interfaceKind: iface.kind,
          domain: iface.domain ?? undefined,
          owner,
          status,
          avgMbps,
          peakMbps,
          routeKind: route?.kind,
          traversedNetworks: route?.traversed_networks,
          isHighlighted: false,
          traceRole: "none",
        },
      });
    }
  }

  // Antiparallel edge separation is handled by ELKjs orthogonal port placement
  return { nodes: buildLogicalNodes(bundle, directFnIds, contextFnIds, ownerById, allocByFn), edges };
}

function buildLogicalNodes(
  bundle: PagesModelBundle,
  directFnIds: Set<string>,
  contextFnIds: Set<string>,
  ownerById: Map<string, string | undefined>,
  allocByFn: Map<string, PagesModelBundle["model"]["function_allocations"][number]>,
): LogicalFlowNode[] {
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
    const demandSummary = formatComputeDemand(fn.compute_demand);
    const estimatedHeight =
      DEFAULT_FUNCTION_HEIGHT +
      (fn.name.length > 26 ? 22 : 0) +
      (demandSummary ? 20 : 0);

    nodes.push({
      id: fn.id,
      type: "logicalFunctionNode",
      position: { x: 0, y: 0 },
      style: { width: DEFAULT_FUNCTION_WIDTH },
      data: {
        entityId: fn.id,
        name: fn.name,
        role: "logical_function",
        domain: fn.domain ?? undefined,
        owner,
        hostLabel,
        demandSummary,
        status,
        estimatedWidth: DEFAULT_FUNCTION_WIDTH,
        estimatedHeight,
        isContext: !directFnIds.has(fn.id),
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

export function applyLogicalHighlights(
  layout: LogicalGraphLayout,
  query: string,
  selectedEntityId?: string | null,
  traceChain?: TraceabilityChain | null,
): LogicalGraphLayout {
  const trimmedQuery = query.trim();

  const nodes = layout.nodes.map((node) => {
    const traceRole = getEntityTraceRole(node.id, traceChain);
    const isTraceActive = isActiveTraceRole(traceRole);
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
    const isTraceActive = isActiveTraceRole(traceRole);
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
      markerEnd: makeArrowMarker(stroke),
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
  const domains = new Map(graph.nodes.map(n => [n.id, n.data.domain]));
  return layoutLayeredElkGraph(graph, layoutOverride, {
    groupBy: id => domains.get(id),
    rootId: "logical-root",
    direction: "RIGHT",
    spacingNodeNode: 68,
    spacingBetweenLayers: 220,
    defaultWidth: DEFAULT_FUNCTION_WIDTH,
    defaultHeight: DEFAULT_FUNCTION_HEIGHT,
    defaultSourceSide: Position.Right,
    defaultTargetSide: Position.Left,
    sourceHandlePrefix: "s-",
    targetHandlePrefix: "t-",
    computeLabelPoint: () => true,
  });
}
