import { MarkerType, Position, type Edge, type Node } from "@xyflow/react";
import ELK from "elkjs/lib/elk.bundled.js";
import { formatPct } from "./format";
import {
  buildClearOrthogonalRoute,
  extractElkEdgeRoutes,
  inferSideAndOffset,
  pickOrthogonalLabelPoint,
  polylineIntersectsObstacles,
  type DynamicHandleSpec,
  type RectBox,
  type RoutePoint,
} from "./orthogonalRouting";
import { matchesScope, resolveEntityOwner, type ScopeCriteria } from "./search";
import {
  getDiagnosticStatus,
  getEdgeTraceRole,
  getEntityTraceRole,
  getNonModePowerDiagnosticStatus,
  traceStrokeColor,
  worstStatus,
  type TraceabilityChain,
  type TraceRole,
} from "./traceability";
import type {
  CheckStatus,
  PagesModelBundle,
  PowerModeUtilization,
  ViewLayout,
} from "./types";

const DEFAULT_RAIL_WIDTH = 264;
const DEFAULT_CHANNEL_WIDTH = 264;
const DEFAULT_NODE_WIDTH = 248;

const elk = new ELK();

export type PowerVertexRole = "power_rail" | "power_channel" | "node";

export interface PowerNodeData extends Record<string, unknown> {
  entityId: string;
  name: string;
  role: PowerVertexRole;
  subtitle: string;
  voltageLabel?: string;
  domain?: string;
  owner?: string;
  metricText: string;
  utilizationPct: number | null;
  status: CheckStatus;
  isRedundant: boolean;
  redundancyLabel?: string;
  feedCount?: number;
  efficiencyPct?: number;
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

export interface PowerEdgeData extends Record<string, unknown> {
  entityId: string;
  channelId: string;
  channelName: string;
  edgeStage: "source_to_channel" | "channel_to_target";
  isRedundant: boolean;
  shareRatio?: number | null;
  efficiencyPct?: number;
  voltageV?: number | null;
  metricText: string;
  routePoints?: RoutePoint[];
  labelPoint?: RoutePoint;
  status: CheckStatus;
  isHighlighted: boolean;
  traceRole: TraceRole;
}

export type PowerFlowNode = Node<PowerNodeData>;
export type PowerFlowEdge = Edge<PowerEdgeData>;

export interface PowerGraphInput {
  nodes: PowerFlowNode[];
  edges: PowerFlowEdge[];
}

export interface PowerGraphLayout {
  nodes: PowerFlowNode[];
  edges: PowerFlowEdge[];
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

function statusStrokeColor(status: CheckStatus, isRedundant: boolean): string {
  switch (status) {
    case "error":
      return "#ef4444";
    case "warning":
      return "#f59e0b";
    case "ok":
      return isRedundant ? "#2dd4bf" : "#64748b";
  }
}

function makeArrowMarker(color: string) {
  return {
    type: MarkerType.ArrowClosed,
    width: 14,
    height: 14,
    color,
  };
}

function estimatePowerCardHeight(opts: {
  name: string;
  hasTags: boolean;
  hasBar: boolean;
  metricText: string;
}): number {
  let height = 98;
  if (opts.name.length > 26) {
    height += 18;
  }
  if (opts.hasTags) {
    height += 24;
  }
  if (opts.metricText.length > 32) {
    height += 18;
  }
  if (opts.hasBar) {
    height += 14;
  }
  return height;
}

function formatModeUtilization(modeUtil?: PowerModeUtilization): string {
  if (!modeUtil) {
    return "0.00 W";
  }
  const powerPart =
    modeUtil.max_power_w != null
      ? `${modeUtil.power_w.toFixed(2)} W / ${modeUtil.max_power_w.toFixed(1)} W`
      : `${modeUtil.power_w.toFixed(2)} W`;
  const currentPart =
    modeUtil.current_a != null
      ? modeUtil.max_current_a != null
        ? ` · ${modeUtil.current_a.toFixed(3)} A / ${modeUtil.max_current_a.toFixed(3)} A`
        : ` · ${modeUtil.current_a.toFixed(3)} A`
      : modeUtil.max_current_a != null
        ? ` · max ${modeUtil.max_current_a.toFixed(3)} A`
        : "";
  const pctPart =
    modeUtil.utilization_pct != null ? ` (${formatPct(modeUtil.utilization_pct)})` : "";
  return `${powerPart}${currentPart}${pctPart}`;
}

function formatNodeDraw(
  bundle: PagesModelBundle,
  nodeId: string,
  activePowerMode: string,
): string {
  const node = bundle.model.nodes.find((n) => n.id === nodeId);
  const draw = node?.power_draw[activePowerMode];
  if (!draw) {
    return "0.00 W";
  }
  const parts: string[] = [];
  if (draw.power_w != null) {
    parts.push(`${draw.power_w.toFixed(2)} W`);
  }
  if (draw.current_a != null) {
    parts.push(`${draw.current_a.toFixed(3)} A`);
  }
  if (parts.length === 0) {
    return "0.00 W";
  }
  return parts.join(" · ");
}

function computePowerMetricsForMode(
  bundle: PagesModelBundle,
  role: PowerVertexRole,
  entityId: string,
  activePowerMode: string,
): { metricText: string; utilizationPct: number | null; status: CheckStatus } {
  if (role === "power_rail") {
    const nonModeDiagStatus = getNonModePowerDiagnosticStatus(bundle, entityId);
    const railUtil = bundle.budgets.power.rails[entityId];
    const modeUtil = railUtil?.modes[activePowerMode];
    return {
      metricText: formatModeUtilization(modeUtil),
      utilizationPct: modeUtil?.utilization_pct ?? null,
      status: worstStatus(modeUtil?.status, nonModeDiagStatus),
    };
  }

  if (role === "power_channel") {
    const nonModeDiagStatus = getNonModePowerDiagnosticStatus(bundle, entityId);
    const chUtil = bundle.budgets.power.channels[entityId];
    const modeUtil = chUtil?.modes[activePowerMode];
    return {
      metricText: formatModeUtilization(modeUtil),
      utilizationPct: modeUtil?.utilization_pct ?? null,
      status: worstStatus(modeUtil?.status, nonModeDiagStatus),
    };
  }

  return {
    metricText: formatNodeDraw(bundle, entityId, activePowerMode),
    utilizationPct: null,
    status: getDiagnosticStatus(bundle, entityId),
  };
}

function resolveAllPowerModes(bundle: PagesModelBundle, activePowerMode: string): string[] {
  const modes =
    bundle.budgets.power.power_modes.length > 0
      ? bundle.budgets.power.power_modes
      : bundle.power_modes;
  if (modes.includes(activePowerMode)) {
    return modes;
  }
  return [...modes, activePowerMode];
}

export function buildPowerGraph(
  bundle: PagesModelBundle,
  scope: ScopeCriteria,
  activePowerMode: string,
  includeUnpowered = false,
): PowerGraphInput {
  const hasScopeFilter =
    scope.domainId.trim().length > 0 || scope.teamId.trim().length > 0;

  const railById = new Map(bundle.model.power_rails.map((r) => [r.id, r]));
  const channelById = new Map(bundle.model.power_channels.map((c) => [c.id, c]));
  const nodeById = new Map(bundle.model.nodes.map((n) => [n.id, n]));

  // Detect dual/multi-fed redundant targets across the full power graph
  const feedsByTarget = new Map<string, string[]>();
  for (const ch of bundle.model.power_channels) {
    for (const target of ch.targets) {
      const list = feedsByTarget.get(target) ?? [];
      list.push(ch.id);
      feedsByTarget.set(target, list);
    }
  }

  const redundantTargets = new Set<string>();
  for (const [targetId, feeds] of feedsByTarget.entries()) {
    if (feeds.length >= 2) {
      redundantTargets.add(targetId);
    }
  }

  const connectedPowerNodes = new Set<string>();
  for (const ch of bundle.model.power_channels) {
    if (nodeById.has(ch.source)) {
      connectedPowerNodes.add(ch.source);
    }
    for (const target of ch.targets) {
      if (nodeById.has(target)) {
        connectedPowerNodes.add(target);
      }
    }
  }

  const directVertexIds = new Set<string>();
  const contextVertexIds = new Set<string>();

  for (const rail of bundle.model.power_rails) {
    const owner = resolveEntityOwner(rail, bundle);
    if (!hasScopeFilter || matchesScope(rail.domain, owner, scope)) {
      directVertexIds.add(rail.id);
    }
  }

  for (const ch of bundle.model.power_channels) {
    const owner = resolveEntityOwner(ch, bundle);
    if (!hasScopeFilter || matchesScope(ch.domain, owner, scope)) {
      directVertexIds.add(ch.id);
    }
  }

  for (const node of bundle.model.nodes) {
    if (!includeUnpowered && !connectedPowerNodes.has(node.id)) {
      continue;
    }
    const owner = resolveEntityOwner(node, bundle);
    if (!hasScopeFilter || matchesScope(node.domain, owner, scope)) {
      directVertexIds.add(node.id);
    }
  }

  const edges: PowerFlowEdge[] = [];
  const sortedChannels = [...bundle.model.power_channels].sort((a, b) =>
    a.id.localeCompare(b.id),
  );

  for (const ch of sortedChannels) {
    const sourceExists =
      railById.has(ch.source) ||
      nodeById.has(ch.source) ||
      channelById.has(ch.source);

    const chOwner = resolveEntityOwner(ch, bundle);
    const chMetrics = computePowerMetricsForMode(
      bundle,
      "power_channel",
      ch.id,
      activePowerMode,
    );
    const chUtil = bundle.budgets.power.channels[ch.id];
    const eff = ch.efficiency ?? chUtil?.efficiency ?? 1;
    const effPct = eff < 1 ? Math.round(eff * 100) : undefined;
    const voltageV = ch.voltage_v ?? chUtil?.voltage_v ?? null;

    const validTargets = [...ch.targets]
      .filter((t) => nodeById.has(t) || channelById.has(t))
      .sort((a, b) => a.localeCompare(b));

    const channelMatchesScope =
      !hasScopeFilter ||
      matchesScope(ch.domain, chOwner, scope) ||
      directVertexIds.has(ch.source) ||
      validTargets.some((t) => directVertexIds.has(t));

    if (!channelMatchesScope) {
      continue;
    }

    if (!directVertexIds.has(ch.id)) {
      contextVertexIds.add(ch.id);
    }

    if (sourceExists) {
      if (!directVertexIds.has(ch.source)) {
        contextVertexIds.add(ch.source);
      }
      const isRedundantFeed = validTargets.some((t) => redundantTargets.has(t));
      const stroke = statusStrokeColor(chMetrics.status, isRedundantFeed);
      edges.push({
        id: `edge-src-${ch.id}`,
        source: ch.source,
        target: ch.id,
        type: "orthogonalElk",
        className: isRedundantFeed ? "arction-rf-edge--redundant" : undefined,
        markerEnd: makeArrowMarker(stroke),
        style: {
          stroke,
          strokeWidth: isRedundantFeed || chMetrics.status !== "ok" ? 2.4 : 1.8,
          strokeDasharray: isRedundantFeed ? "6 3" : undefined,
        },
        data: {
          entityId: ch.id,
          channelId: ch.id,
          channelName: ch.name,
          edgeStage: "source_to_channel",
          isRedundant: isRedundantFeed,
          shareRatio: ch.share_ratio ?? null,
          efficiencyPct: effPct,
          voltageV,
          metricText: chMetrics.metricText,
          status: chMetrics.status,
          isHighlighted: false,
          traceRole: "none",
        },
      });
    }

    for (const targetId of validTargets) {
      if (!directVertexIds.has(targetId)) {
        contextVertexIds.add(targetId);
      }
      const isRedundantTarget = redundantTargets.has(targetId);
      const stroke = statusStrokeColor(chMetrics.status, isRedundantTarget);
      const redundancyTag = isRedundantTarget
        ? ch.share_ratio != null && ch.share_ratio < 1
          ? `Share ${Math.round(ch.share_ratio * 100)}%`
          : "N-1 100%"
        : undefined;

      edges.push({
        id: `edge-tgt-${ch.id}-${targetId}`,
        source: ch.id,
        target: targetId,
        type: "orthogonalElk",
        label: redundancyTag,
        className: isRedundantTarget ? "arction-rf-edge--redundant" : undefined,
        markerEnd: makeArrowMarker(stroke),
        style: {
          stroke,
          strokeWidth: isRedundantTarget || chMetrics.status !== "ok" ? 2.4 : 1.8,
          strokeDasharray: isRedundantTarget ? "6 3" : undefined,
        },
        labelStyle: {
          fill: "#5eead4",
          fontSize: 10,
          fontWeight: 600,
          fontFamily: "var(--arction-font-mono)",
        },
        labelBgStyle: {
          fill: "#0f172a",
          fillOpacity: 0.92,
        },
        labelBgPadding: [4, 2],
        labelBgBorderRadius: 4,
        data: {
          entityId: ch.id,
          channelId: ch.id,
          channelName: ch.name,
          edgeStage: "channel_to_target",
          isRedundant: isRedundantTarget,
          shareRatio: ch.share_ratio ?? null,
          efficiencyPct: effPct,
          voltageV,
          metricText: chMetrics.metricText,
          status: chMetrics.status,
          isHighlighted: false,
          traceRole: "none",
        },
      });
    }
  }

  const visibleVertexIds = new Set<string>([
    ...directVertexIds,
    ...contextVertexIds,
  ]);
  const allPowerModes = resolveAllPowerModes(bundle, activePowerMode);
  const nodes: PowerFlowNode[] = [];

  for (const rail of [...bundle.model.power_rails].sort((a, b) =>
    a.id.localeCompare(b.id),
  )) {
    if (!visibleVertexIds.has(rail.id)) {
      continue;
    }
    const metrics = computePowerMetricsForMode(
      bundle,
      "power_rail",
      rail.id,
      activePowerMode,
    );
    const estHeight = Math.max(
      ...allPowerModes.map((mode) => {
        const modeMetrics = computePowerMetricsForMode(bundle, "power_rail", rail.id, mode);
        return estimatePowerCardHeight({
          name: rail.name,
          hasTags: false,
          hasBar: modeMetrics.utilizationPct !== null,
          metricText: modeMetrics.metricText,
        });
      }),
    );
    nodes.push({
      id: rail.id,
      type: "powerRailNode",
      position: { x: 0, y: 0 },
      style: { width: DEFAULT_RAIL_WIDTH },
      data: {
        entityId: rail.id,
        name: rail.name,
        role: "power_rail",
        subtitle: "PowerRail",
        voltageLabel: `${rail.voltage_v.toFixed(0)}V`,
        domain: rail.domain ?? undefined,
        owner: resolveEntityOwner(rail, bundle),
        metricText: metrics.metricText,
        utilizationPct: metrics.utilizationPct,
        status: metrics.status,
        isRedundant: false,
        estimatedWidth: DEFAULT_RAIL_WIDTH,
        estimatedHeight: estHeight,
        isContext: !directVertexIds.has(rail.id),
        isHighlighted: false,
        traceRole: "none",
        layoutSource: "auto",
        layoutX: 0,
        layoutY: 0,
      },
    });
  }

  for (const ch of sortedChannels) {
    if (!visibleVertexIds.has(ch.id)) {
      continue;
    }
    const metrics = computePowerMetricsForMode(
      bundle,
      "power_channel",
      ch.id,
      activePowerMode,
    );
    const chUtil = bundle.budgets.power.channels[ch.id];
    const eff = ch.efficiency ?? chUtil?.efficiency ?? 1;
    const voltage = ch.voltage_v ?? chUtil?.voltage_v;
    const isRedundant = ch.targets.some((t) => redundantTargets.has(t));
    const redundancyLabel = isRedundant
      ? ch.share_ratio != null && ch.share_ratio < 1
        ? `Dual-Fed · Share ${Math.round(ch.share_ratio * 100)}%`
        : "N-1 100%"
      : undefined;
    const efficiencyPct = eff < 1 ? Math.round(eff * 100) : undefined;
    const estHeight = Math.max(
      ...allPowerModes.map((mode) => {
        const modeMetrics = computePowerMetricsForMode(bundle, "power_channel", ch.id, mode);
        return estimatePowerCardHeight({
          name: ch.name,
          hasTags: Boolean(redundancyLabel || efficiencyPct !== undefined),
          hasBar: modeMetrics.utilizationPct !== null,
          metricText: modeMetrics.metricText,
        });
      }),
    );

    nodes.push({
      id: ch.id,
      type: "powerChannelNode",
      position: { x: 0, y: 0 },
      style: { width: DEFAULT_CHANNEL_WIDTH },
      data: {
        entityId: ch.id,
        name: ch.name,
        role: "power_channel",
        subtitle: "PowerChannel",
        voltageLabel: voltage != null ? `${voltage.toFixed(0)}V` : undefined,
        domain: ch.domain ?? undefined,
        owner: resolveEntityOwner(ch, bundle),
        metricText: metrics.metricText,
        utilizationPct: metrics.utilizationPct,
        status: metrics.status,
        isRedundant,
        redundancyLabel,
        efficiencyPct,
        estimatedWidth: DEFAULT_CHANNEL_WIDTH,
        estimatedHeight: estHeight,
        isContext: !directVertexIds.has(ch.id),
        isHighlighted: false,
        traceRole: "none",
        layoutSource: "auto",
        layoutX: 0,
        layoutY: 0,
      },
    });
  }

  for (const node of [...bundle.model.nodes].sort((a, b) =>
    a.id.localeCompare(b.id),
  )) {
    if (!visibleVertexIds.has(node.id)) {
      continue;
    }
    const metrics = computePowerMetricsForMode(
      bundle,
      "node",
      node.id,
      activePowerMode,
    );
    const feeds = feedsByTarget.get(node.id) ?? [];
    const isRedundant = feeds.length >= 2;
    const hasShared = feeds.some((chId) => {
      const ch = channelById.get(chId);
      return ch?.share_ratio != null && ch.share_ratio < 1;
    });
    const redundancyLabel = isRedundant
      ? hasShared
        ? `Dual-Fed (${feeds.length} channels)`
        : `N-1 Redundant (${feeds.length} channels)`
      : undefined;
    const estHeight = Math.max(
      ...allPowerModes.map((mode) => {
        const modeMetrics = computePowerMetricsForMode(bundle, "node", node.id, mode);
        return estimatePowerCardHeight({
          name: node.name,
          hasTags: Boolean(redundancyLabel),
          hasBar: false,
          metricText: modeMetrics.metricText,
        });
      }),
    );

    nodes.push({
      id: node.id,
      type: "powerConsumerNode",
      position: { x: 0, y: 0 },
      style: { width: DEFAULT_NODE_WIDTH },
      data: {
        entityId: node.id,
        name: node.name,
        role: "node",
        subtitle: node.kind.replace(/_/g, " "),
        voltageLabel: node.voltage_v != null ? `${node.voltage_v.toFixed(0)}V` : undefined,
        domain: node.domain ?? undefined,
        owner: resolveEntityOwner(node, bundle),
        metricText: metrics.metricText,
        utilizationPct: null,
        status: metrics.status,
        isRedundant,
        redundancyLabel,
        feedCount: feeds.length,
        estimatedWidth: DEFAULT_NODE_WIDTH,
        estimatedHeight: estHeight,
        isContext: !directVertexIds.has(node.id),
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

export function applyPowerHighlights(
  layout: PowerGraphLayout,
  bundle: PagesModelBundle,
  activePowerMode: string,
  query: string,
  selectedEntityId?: string | null,
  traceChain?: TraceabilityChain | null,
): PowerGraphLayout {
  const trimmedQuery = query.trim();

  const nodes = layout.nodes.map((node) => {
    const metrics = computePowerMetricsForMode(
      bundle,
      node.data.role,
      node.id,
      activePowerMode,
    );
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
          node.data.subtitle,
          node.data.domain,
          node.data.owner,
          node.data.redundancyLabel,
        ],
        trimmedQuery,
      );

    return {
      ...node,
      data: {
        ...node.data,
        metricText: metrics.metricText,
        utilizationPct: metrics.utilizationPct,
        status: metrics.status,
        isHighlighted,
        traceRole,
      },
    };
  });

  const edges = layout.edges.map((edge) => {
    const data = edge.data;
    const channelId = data?.channelId ?? edge.id;
    const chMetrics = computePowerMetricsForMode(
      bundle,
      "power_channel",
      channelId,
      activePowerMode,
    );
    const isRedundant = data?.isRedundant ?? false;
    const traceRole = getEdgeTraceRole(channelId, edge.source, edge.target, traceChain);
    const isTraceActive =
      traceRole === "selected" ||
      traceRole === "upstream" ||
      traceRole === "downstream" ||
      traceRole === "both" ||
      traceRole === "related";
    const isSearchMatch = matchesSearchText(
      [channelId, edge.source, edge.target],
      trimmedQuery,
    );
    const isHighlighted =
      selectedEntityId === channelId || isTraceActive || isSearchMatch;
    const baseStroke = statusStrokeColor(chMetrics.status, isRedundant);
    const stroke = isTraceActive
      ? traceStrokeColor(traceRole, baseStroke)
      : isHighlighted
        ? "#38bdf8"
        : baseStroke;

    const classNames = [
      isRedundant ? "arction-rf-edge--redundant" : "",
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
        strokeWidth: isHighlighted
          ? 3.2
          : isRedundant || chMetrics.status !== "ok"
            ? 2.4
            : 1.8,
        opacity: traceRole === "dimmed" && !isSearchMatch ? 0.25 : 1,
      },
      data: data
        ? {
            ...data,
            metricText: chMetrics.metricText,
            status: chMetrics.status,
            isHighlighted,
            traceRole,
          }
        : data,
    };
  });

  return { nodes, edges };
}

export async function layoutPowerGraph(
  graph: PowerGraphInput,
  layoutOverride?: ViewLayout | null,
): Promise<PowerGraphLayout> {
  if (graph.nodes.length === 0) {
    return { nodes: [], edges: graph.edges };
  }

  const elkGraph = {
    id: "power-root",
    layoutOptions: {
      "elk.algorithm": "layered",
      "elk.direction": "DOWN",
      "elk.edgeRouting": "ORTHOGONAL",
      "elk.spacing.nodeNode": "56",
      "elk.spacing.edgeNode": "28",
      "elk.spacing.edgeEdge": "18",
      "elk.layered.spacing.nodeNodeBetweenLayers": "124",
      "elk.layered.spacing.edgeNodeBetweenLayers": "32",
      "elk.layered.spacing.edgeEdgeBetweenLayers": "18",
      "elk.layered.nodePlacement.strategy": "NETWORK_SIMPLEX",
      "elk.layered.crossingMinimization.strategy": "LAYER_SWEEP",
      "elk.randomSeed": "1",
    },
    children: graph.nodes.map((node) => ({
      id: node.id,
      width:
        layoutOverride?.nodes[node.id]?.width ??
        node.data.estimatedWidth ??
        DEFAULT_NODE_WIDTH,
      height:
        layoutOverride?.nodes[node.id]?.height ??
        node.data.estimatedHeight ??
        148,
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

  const elkRoutes = extractElkEdgeRoutes(laidOut);
  const nodeBoxes = new Map<string, RectBox>();
  const handlesByNode = new Map<string, DynamicHandleSpec[]>();

  const baseNodes: PowerFlowNode[] = graph.nodes.map((node) => {
    const override = layoutOverride?.nodes[node.id];
    const auto = autoCoords.get(node.id) ?? { x: 0, y: 0 };
    const x = override ? override.x : auto.x;
    const y = override ? override.y : auto.y;
    const width = override?.width ?? node.data.estimatedWidth;
    const height = override?.height ?? node.data.estimatedHeight;
    nodeBoxes.set(node.id, { id: node.id, x, y, width, height });
    handlesByNode.set(node.id, []);

    return {
      ...node,
      position: { x, y },
      initialWidth: width,
      initialHeight: height,
      style: {
        ...node.style,
        width,
        minHeight: height,
        ...(override?.height !== undefined ? { height: override.height } : {}),
      },
      data: {
        ...node.data,
        layoutSource: override ? "override" : "auto",
        layoutX: x,
        layoutY: y,
      },
    };
  });

  const allBoxes = Array.from(nodeBoxes.values());
  const placedLabels: RoutePoint[] = [];

  const routedEdges: PowerFlowEdge[] = graph.edges.map((edge, idx) => {
    const srcBox = nodeBoxes.get(edge.source);
    const tgtBox = nodeBoxes.get(edge.target);
    if (!srcBox || !tgtBox) {
      return edge;
    }

    const srcOverridden = Boolean(layoutOverride?.nodes[edge.source]);
    const tgtOverridden = Boolean(layoutOverride?.nodes[edge.target]);
    const obstacles = allBoxes.filter(
      (b) => b.id !== edge.source && b.id !== edge.target,
    );

    let routePoints =
      !srcOverridden && !tgtOverridden ? elkRoutes.get(edge.id) : undefined;

    if (!routePoints || polylineIntersectsObstacles(routePoints, obstacles, 3)) {
      const startPt: RoutePoint = {
        x: srcBox.x + srcBox.width / 2,
        y: srcBox.y + srcBox.height,
      };
      const endPt: RoutePoint = {
        x: tgtBox.x + tgtBox.width / 2,
        y: tgtBox.y,
      };
      routePoints = buildClearOrthogonalRoute(
        startPt,
        endPt,
        Position.Bottom,
        Position.Top,
        obstacles,
        idx,
      );
    }

    const startPt = routePoints[0];
    const endPt = routePoints[routePoints.length - 1];
    const srcSide = inferSideAndOffset(startPt, srcBox, Position.Bottom);
    const tgtSide = inferSideAndOffset(endPt, tgtBox, Position.Top);

    const srcHandleId = `ps-${idx}`;
    const tgtHandleId = `pt-${idx}`;
    handlesByNode.get(edge.source)?.push({
      id: srcHandleId,
      type: "source",
      position: srcSide.side,
      offsetPx: srcSide.offsetPx,
    });
    handlesByNode.get(edge.target)?.push({
      id: tgtHandleId,
      type: "target",
      position: tgtSide.side,
      offsetPx: tgtSide.offsetPx,
    });

    const labelPoint = edge.label
      ? pickOrthogonalLabelPoint(routePoints, allBoxes, placedLabels)
      : undefined;
    if (labelPoint) {
      placedLabels.push(labelPoint);
    }

    return {
      ...edge,
      type: "orthogonalElk",
      sourceHandle: srcHandleId,
      targetHandle: tgtHandleId,
      data: edge.data
        ? {
            ...edge.data,
            routePoints,
            labelPoint,
          }
        : edge.data,
    };
  });

  const positionedNodes = baseNodes.map((node) => ({
    ...node,
    data: {
      ...node.data,
      handles: handlesByNode.get(node.id) ?? [],
    },
  }));

  return {
    nodes: positionedNodes,
    edges: routedEdges,
  };
}
