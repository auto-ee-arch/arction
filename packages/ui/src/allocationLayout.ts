import { MarkerType, Position, type Edge, type Node } from "@xyflow/react";
import ELK from "elkjs/lib/elk.bundled.js";
import {
  buildClearOrthogonalRoute,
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
import type {
  CheckStatus,
  ComputeDimensionUtilization,
  LogicalFunction,
  PagesModelBundle,
  ViewLayout,
} from "./types";

const PAD = 16;
const GAP = 16;
const FN_WIDTH = 272;
const FN_HEIGHT = 104;
const PART_WIDTH = FN_WIDTH + PAD * 2;
const BAR_ROW_HEIGHT = 32;
const CONTAINER_HEADER_HEIGHT = 86;
const PART_HEADER_HEIGHT = 82;
const SWITCH_BLOCK_HEIGHT = 104;

function estimateSwitchBlockHeight(
  switchWidth: number,
  ports: AllocationSwitchPortSummary[],
): number {
  if (ports.length === 0) {
    return 80;
  }
  const innerWidth = Math.max(160, switchWidth - 24);
  let rows = 1;
  let rowWidth = 0;
  for (const port of ports) {
    const textLen = port.label.length + (port.phy ? port.phy.length + 3 : 0);
    const chipWidth = Math.min(innerWidth, Math.max(76, Math.ceil(textLen * 7.2 + 22)));
    if (rowWidth > 0 && rowWidth + 6 + chipWidth > innerWidth) {
      rows += 1;
      rowWidth = chipWidth;
    } else {
      rowWidth = rowWidth === 0 ? chipWidth : rowWidth + 6 + chipWidth;
    }
  }
  return Math.max(SWITCH_BLOCK_HEIGHT, 74 + rows * 28 + Math.max(0, rows - 1) * 6);
}

const DIMENSION_ORDER = ["cpu_cores", "ram_mb", "flash_mb", "npu_tops"] as const;
const DIMENSION_META: Record<string, { label: string; unit: string }> = {
  cpu_cores: { label: "CPU", unit: "cores" },
  ram_mb: { label: "RAM", unit: "MB" },
  flash_mb: { label: "Flash", unit: "MB" },
  npu_tops: { label: "NPU", unit: "TOPS" },
};

const elk = new ELK();

export interface AllocationDimensionBar {
  key: string;
  label: string;
  unit: string;
  demand: number;
  capacity: number | null;
  utilizationPct: number | null;
  status: CheckStatus;
}

export type AllocationRole =
  | "node"
  | "compute_partition"
  | "integrated_switch"
  | "logical_function"
  | "unallocated_group";

export interface AllocationSwitchPortSummary {
  id: string;
  label: string;
  phy?: string;
}

export interface AllocationNodeData extends Record<string, unknown> {
  entityId: string;
  name: string;
  role: AllocationRole;
  subtitle: string;
  parentEntityId?: string;
  domain?: string;
  owner?: string;
  status: CheckStatus;
  maxUtilizationPct: number | null;
  dimensions: AllocationDimensionBar[];
  demandSummary?: string;
  switchPorts?: AllocationSwitchPortSummary[];
  isContext: boolean;
  isHighlighted: boolean;
  traceRole: TraceRole;
  layoutSource: "auto" | "override";
  layoutX: number;
  layoutY: number;
}

export interface AllocationEdgeData extends Record<string, unknown> {
  entityId: string;
  name: string;
  interfaceKind: "signal" | "service";
  peakMbps?: number;
  routeKind?: "intra_node" | "inferred" | "explicit" | "unrouted";
  routePoints?: RoutePoint[];
  status: CheckStatus;
  isHighlighted: boolean;
  traceRole: TraceRole;
}

export type AllocationFlowNode = Node<AllocationNodeData>;
export type AllocationFlowEdge = Edge<AllocationEdgeData>;

export interface AllocationGraphInput {
  nodes: AllocationFlowNode[];
  edges: AllocationFlowEdge[];
}

export interface AllocationGraphLayout {
  nodes: AllocationFlowNode[];
  edges: AllocationFlowEdge[];
}

function makeArrowMarker(color: string) {
  return {
    type: MarkerType.ArrowClosed,
    width: 12,
    height: 12,
    color,
  };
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

function formatDimensions(
  dims?: Record<string, ComputeDimensionUtilization>,
): AllocationDimensionBar[] {
  if (!dims) {
    return [];
  }
  const orderedKeys: string[] = [];
  for (const key of DIMENSION_ORDER) {
    if (dims[key]) {
      orderedKeys.push(key);
    }
  }
  for (const key of Object.keys(dims).sort()) {
    if (!orderedKeys.includes(key)) {
      orderedKeys.push(key);
    }
  }
  return orderedKeys.map((key) => {
    const dim = dims[key];
    const meta = DIMENSION_META[key] ?? { label: key, unit: "" };
    return {
      key,
      label: meta.label,
      unit: meta.unit,
      demand: dim.demand,
      capacity: dim.capacity,
      utilizationPct: dim.utilization_pct,
      status: dim.status,
    };
  });
}

function formatFnDemand(fn: LogicalFunction): string | undefined {
  const d = fn.compute_demand;
  if (!d) return undefined;
  const parts: string[] = [];
  if (d.cpu_cores != null) parts.push(`${d.cpu_cores}c`);
  if (d.ram_mb != null) parts.push(`${d.ram_mb}MB`);
  if (d.flash_mb != null) parts.push(`${d.flash_mb}MB Fl`);
  if (d.npu_tops != null) parts.push(`${d.npu_tops}T NPU`);
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

export function buildAllocationGraph(
  bundle: PagesModelBundle,
  scope: ScopeCriteria,
): AllocationGraphInput {
  const hasScopeFilter =
    scope.domainId.trim().length > 0 || scope.teamId.trim().length > 0;

  const fnById = new Map(bundle.model.functions.map((f) => [f.id, f]));
  const allocByFn = new Map(
    bundle.model.function_allocations.map((a) => [a.function, a]),
  );

  // Group allocated functions by node and optional partition
  const fnsByNodeDirect = new Map<string, LogicalFunction[]>();
  const fnsByPartition = new Map<string, LogicalFunction[]>();
  const unallocatedFns: LogicalFunction[] = [];

  for (const fn of [...bundle.model.functions].sort((a, b) =>
    a.id.localeCompare(b.id),
  )) {
    const owner = resolveEntityOwner(fn, bundle);
    const fnMatches = !hasScopeFilter || matchesScope(fn.domain, owner, scope);
    const alloc = allocByFn.get(fn.id);

    if (!alloc) {
      if (fnMatches) {
        unallocatedFns.push(fn);
      }
      continue;
    }

    if (alloc.partition) {
      const list = fnsByPartition.get(alloc.partition) ?? [];
      list.push(fn);
      fnsByPartition.set(alloc.partition, list);
    } else {
      const list = fnsByNodeDirect.get(alloc.node) ?? [];
      list.push(fn);
      fnsByNodeDirect.set(alloc.node, list);
    }
  }

  const nodes: AllocationFlowNode[] = [];
  const includedFnIds = new Set<string>();

  const sortedHardwareNodes = [...bundle.model.nodes].sort((a, b) =>
    a.id.localeCompare(b.id),
  );

  // Collect integrated switch Nodes grouped by their parent_node host ECU
  const integratedSwitchesByHost = new Map<string, typeof sortedHardwareNodes>();
  const integratedSwitchIds = new Set<string>();
  for (const hwNode of sortedHardwareNodes) {
    if (hwNode.kind === "switch" && hwNode.parent_node) {
      integratedSwitchIds.add(hwNode.id);
      const list = integratedSwitchesByHost.get(hwNode.parent_node) ?? [];
      list.push(hwNode);
      integratedSwitchesByHost.set(hwNode.parent_node, list);
    }
  }

  for (const hwNode of sortedHardwareNodes) {
    if (integratedSwitchIds.has(hwNode.id)) {
      continue;
    }
    const computeUtil = bundle.budgets.compute.nodes[hwNode.id];
    const directFns = fnsByNodeDirect.get(hwNode.id) ?? [];
    const partitionFns = hwNode.partitions.flatMap(
      (p) => fnsByPartition.get(p.id) ?? [],
    );
    const hostedSwitches = integratedSwitchesByHost.get(hwNode.id) ?? [];
    const hasComputeContent =
      hwNode.partitions.length > 0 ||
      hwNode.compute_capacity != null ||
      directFns.length > 0 ||
      partitionFns.length > 0 ||
      hostedSwitches.length > 0 ||
      (computeUtil && Object.keys(computeUtil.dimensions).length > 0);

    if (!hasComputeContent) {
      continue;
    }

    const nodeOwner = resolveEntityOwner(hwNode, bundle);
    const nodeMatches =
      !hasScopeFilter || matchesScope(hwNode.domain, nodeOwner, scope);

    const visibleDirectFns = directFns.filter(
      (fn) =>
        !hasScopeFilter ||
        nodeMatches ||
        matchesScope(fn.domain, resolveEntityOwner(fn, bundle), scope),
    );
    const visiblePartMap = new Map<string, LogicalFunction[]>();
    let anyPartFnMatches = false;
    for (const part of hwNode.partitions) {
      const pFns = (fnsByPartition.get(part.id) ?? []).filter(
        (fn) =>
          !hasScopeFilter ||
          nodeMatches ||
          matchesScope(fn.domain, resolveEntityOwner(fn, bundle), scope),
      );
      if (pFns.length > 0) {
        anyPartFnMatches = true;
      }
      visiblePartMap.set(part.id, pFns);
    }
    const visibleHostedSwitches = hostedSwitches.filter(
      (sw) =>
        !hasScopeFilter ||
        nodeMatches ||
        matchesScope(sw.domain, resolveEntityOwner(sw, bundle), scope),
    );

    if (
      !nodeMatches &&
      visibleDirectFns.length === 0 &&
      !anyPartFnMatches &&
      visibleHostedSwitches.length === 0
    ) {
      continue;
    }

    const nodeDims = formatDimensions(computeUtil?.dimensions);
    const nodeStatus = worstStatus(
      computeUtil?.status,
      getDiagnosticStatus(bundle, hwNode.id),
    );
    const nodeHeaderBlockHeight =
      CONTAINER_HEADER_HEIGHT +
      (nodeDims.length > 0 ? nodeDims.length * BAR_ROW_HEIGHT + 12 : 0);

    // Build child ComputePartition nodes + their child LogicalFunctions
    const childNodes: AllocationFlowNode[] = [];
    const sortedPartitions = [...hwNode.partitions].sort((a, b) =>
      a.id.localeCompare(b.id),
    );

    let cursorY = nodeHeaderBlockHeight + PAD;
    let contentWidth = FN_WIDTH + PAD * 2;

    if (sortedPartitions.length > 0) {
      let partX = PAD;
      let maxPartHeight = 0;

      for (const part of sortedPartitions) {
        const partUtil = computeUtil?.partitions[part.id];
        const partDims = formatDimensions(partUtil?.dimensions);
        const partStatus = worstStatus(
          partUtil?.status,
          getDiagnosticStatus(bundle, part.id),
        );
        const hostedFns = visiblePartMap.get(part.id) ?? [];
        const partHeaderBlockHeight =
          PART_HEADER_HEIGHT +
          (partDims.length > 0 ? partDims.length * BAR_ROW_HEIGHT + 12 : 0);
        const fnsStackHeight =
          hostedFns.length > 0
            ? hostedFns.length * FN_HEIGHT + (hostedFns.length - 1) * GAP
            : 28;
        const partHeight = partHeaderBlockHeight + PAD + fnsStackHeight + PAD;

        childNodes.push({
          id: part.id,
          type: "partitionContainer",
          parentId: hwNode.id,
          extent: "parent",
          position: { x: partX, y: cursorY },
          width: PART_WIDTH,
          height: partHeight,
          style: { width: PART_WIDTH, height: partHeight },
          data: {
            entityId: part.id,
            name: part.name,
            role: "compute_partition",
            subtitle: "ComputePartition",
            parentEntityId: hwNode.id,
            domain: hwNode.domain ?? undefined,
            owner: nodeOwner,
            status: partStatus,
            maxUtilizationPct: partUtil?.max_utilization_pct ?? null,
            dimensions: partDims,
            isContext: !nodeMatches,
            isHighlighted: false,
            traceRole: "none",
            layoutSource: "auto",
            layoutX: partX,
            layoutY: cursorY,
          },
        });

        let fnY = partHeaderBlockHeight + PAD;
        for (const fn of hostedFns) {
          includedFnIds.add(fn.id);
          const fnOwner = resolveEntityOwner(fn, bundle);
          const fnStatus = worstStatus(
            getDiagnosticStatus(bundle, fn.id),
            partStatus,
          );
          childNodes.push({
            id: fn.id,
            type: "allocatedFunctionNode",
            parentId: part.id,
            extent: "parent",
            position: { x: PAD, y: fnY },
            width: FN_WIDTH,
            height: FN_HEIGHT,
            style: { width: FN_WIDTH, height: FN_HEIGHT },
            data: {
              entityId: fn.id,
              name: fn.name,
              role: "logical_function",
              subtitle: fn.domain ?? "LogicalFunction",
              parentEntityId: part.id,
              domain: fn.domain ?? undefined,
              owner: fnOwner,
              status: fnStatus,
              maxUtilizationPct: null,
              dimensions: [],
              demandSummary: formatFnDemand(fn),
              isContext: false,
              isHighlighted: false,
              traceRole: "none",
              layoutSource: "auto",
              layoutX: PAD,
              layoutY: fnY,
            },
          });
          fnY += FN_HEIGHT + GAP;
        }

        partX += PART_WIDTH + GAP;
        maxPartHeight = Math.max(maxPartHeight, partHeight);
      }

      contentWidth = Math.max(contentWidth, partX - GAP + PAD);
      cursorY += maxPartHeight + GAP;
    }

    // Directly allocated LogicalFunctions (no ComputePartition)
    if (visibleDirectFns.length > 0) {
      let fnY = cursorY;
      for (const fn of visibleDirectFns) {
        includedFnIds.add(fn.id);
        const fnOwner = resolveEntityOwner(fn, bundle);
        const fnStatus = worstStatus(
          getDiagnosticStatus(bundle, fn.id),
          nodeStatus,
        );
        childNodes.push({
          id: fn.id,
          type: "allocatedFunctionNode",
          parentId: hwNode.id,
          extent: "parent",
          position: { x: PAD, y: fnY },
          width: FN_WIDTH,
          height: FN_HEIGHT,
          style: { width: FN_WIDTH, height: FN_HEIGHT },
          data: {
            entityId: fn.id,
            name: fn.name,
            role: "logical_function",
            subtitle: fn.domain ?? "LogicalFunction",
            parentEntityId: hwNode.id,
            domain: fn.domain ?? undefined,
            owner: fnOwner,
            status: fnStatus,
            maxUtilizationPct: null,
            dimensions: [],
            demandSummary: formatFnDemand(fn),
            isContext: false,
            isHighlighted: false,
            traceRole: "none",
            layoutSource: "auto",
            layoutX: PAD,
            layoutY: fnY,
          },
        });
        fnY += FN_HEIGHT + GAP;
      }
      cursorY = fnY;
    }

    const nodeWidth = Math.max(contentWidth, 304);

    // Embedded integrated switch hardware sub-blocks hosted inside this ECU (e.g., CCU Ethernet Switch)
    if (visibleHostedSwitches.length > 0) {
      const switchWidth = nodeWidth - PAD * 2;
      for (const swNode of visibleHostedSwitches) {
        const swOwner = resolveEntityOwner(swNode, bundle);
        const swStatus = getDiagnosticStatus(bundle, swNode.id);
        const switchPorts: AllocationSwitchPortSummary[] = (swNode.ports ?? []).map((p) => ({
          id: p.id,
          label: (p.name && p.name.trim()) || p.id.toUpperCase(),
          phy: p.phy ?? (p.max_bandwidth_mbps != null ? `${p.max_bandwidth_mbps}M` : undefined),
        }));
        const swHeight = estimateSwitchBlockHeight(switchWidth, switchPorts);
        childNodes.push({
          id: swNode.id,
          type: "integratedSwitchBlock",
          parentId: hwNode.id,
          extent: "parent",
          position: { x: PAD, y: cursorY },
          width: switchWidth,
          height: swHeight,
          style: { width: switchWidth, height: swHeight },
          data: {
            entityId: swNode.id,
            name: swNode.name,
            role: "integrated_switch",
            subtitle: "Integrated Switch",
            parentEntityId: hwNode.id,
            domain: swNode.domain ?? undefined,
            owner: swOwner,
            status: swStatus,
            maxUtilizationPct: null,
            dimensions: [],
            switchPorts,
            isContext: !nodeMatches,
            isHighlighted: false,
            traceRole: "none",
            layoutSource: "auto",
            layoutX: PAD,
            layoutY: cursorY,
          },
        });
        cursorY += swHeight + GAP;
      }
    }

    const nodeHeight = Math.max(cursorY + PAD, nodeHeaderBlockHeight + PAD * 2);

    // Push parent Node container FIRST, followed by its nested partitions and functions
    nodes.push({
      id: hwNode.id,
      type: "allocationNodeContainer",
      position: { x: 0, y: 0 },
      width: nodeWidth,
      height: nodeHeight,
      style: { width: nodeWidth, height: nodeHeight },
      data: {
        entityId: hwNode.id,
        name: hwNode.name,
        role: "node",
        subtitle: hwNode.kind.replace(/_/g, " "),
        domain: hwNode.domain ?? undefined,
        owner: nodeOwner,
        status: nodeStatus,
        maxUtilizationPct: computeUtil?.max_utilization_pct ?? null,
        dimensions: nodeDims,
        isContext: !nodeMatches,
        isHighlighted: false,
        traceRole: "none",
        layoutSource: "auto",
        layoutX: 0,
        layoutY: 0,
      },
    });
    nodes.push(...childNodes);
  }

  // Group any unallocated LogicalFunctions into a dedicated warning container
  if (unallocatedFns.length > 0) {
    const groupId = "__unallocated__";
    const groupWidth = FN_WIDTH + PAD * 2;
    const groupHeight =
      CONTAINER_HEADER_HEIGHT +
      PAD +
      unallocatedFns.length * FN_HEIGHT +
      (unallocatedFns.length - 1) * GAP +
      PAD;

    nodes.push({
      id: groupId,
      type: "unallocatedContainer",
      position: { x: 0, y: 0 },
      width: groupWidth,
      height: groupHeight,
      style: { width: groupWidth, height: groupHeight },
      data: {
        entityId: groupId,
        name: "Unallocated Functions",
        role: "unallocated_group",
        subtitle: "Pending Allocation",
        status: "warning",
        maxUtilizationPct: null,
        dimensions: [],
        isContext: false,
        isHighlighted: false,
        traceRole: "none",
        layoutSource: "auto",
        layoutX: 0,
        layoutY: 0,
      },
    });

    let fnY = CONTAINER_HEADER_HEIGHT + PAD;
    for (const fn of unallocatedFns) {
      includedFnIds.add(fn.id);
      nodes.push({
        id: fn.id,
        type: "allocatedFunctionNode",
        parentId: groupId,
        extent: "parent",
        position: { x: PAD, y: fnY },
        width: FN_WIDTH,
        height: FN_HEIGHT,
        style: { width: FN_WIDTH, height: FN_HEIGHT },
        data: {
          entityId: fn.id,
          name: fn.name,
          role: "logical_function",
          subtitle: fn.domain ?? "LogicalFunction",
          parentEntityId: groupId,
          domain: fn.domain ?? undefined,
          owner: resolveEntityOwner(fn, bundle),
          status: worstStatus("warning", getDiagnosticStatus(bundle, fn.id)),
          maxUtilizationPct: null,
          dimensions: [],
          demandSummary: formatFnDemand(fn),
          isContext: false,
          isHighlighted: false,
          traceRole: "none",
          layoutSource: "auto",
          layoutX: PAD,
          layoutY: fnY,
        },
      });
      fnY += FN_HEIGHT + GAP;
    }
  }

  // Add subtle directed cross-function Interface edges (highlighted brightly during traceability)
  const edges: AllocationFlowEdge[] = [];
  for (const iface of [...bundle.model.interfaces].sort((a, b) =>
    a.id.localeCompare(b.id),
  )) {
    const producer = iface.producer;
    if (!producer || !includedFnIds.has(producer) || !fnById.has(producer)) {
      continue;
    }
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

    const consumers = [...iface.consumers]
      .filter((c) => includedFnIds.has(c))
      .sort((a, b) => a.localeCompare(b));
    const multi = consumers.length > 1;
    const peakMbps = route?.peak_mbps ?? iface.peak_mbps ?? iface.bandwidth_mbps ?? undefined;

    for (const consumer of consumers) {
      edges.push({
        id: multi ? `alloc-${iface.id}::${consumer}` : `alloc-${iface.id}`,
        source: producer,
        target: consumer,
        type: "orthogonalElk",
        markerEnd: makeArrowMarker("#64748b"),
        style: {
          stroke: "#64748b",
          strokeWidth: 1.5,
          strokeDasharray: "4 4",
          opacity: 0.65,
        },
        data: {
          entityId: iface.id,
          name: iface.name,
          interfaceKind: iface.kind,
          peakMbps,
          routeKind: route?.kind,
          status,
          isHighlighted: false,
          traceRole: "none",
        },
      });
    }
  }

  return { nodes, edges };
}

export function applyAllocationHighlights(
  layout: AllocationGraphLayout,
  query: string,
  selectedEntityId?: string | null,
  traceChain?: TraceabilityChain | null,
  showAllEdges = true,
): AllocationGraphLayout {
  const trimmedQuery = query.trim();

  const nodes = layout.nodes.map((node) => {
    const traceRole =
      node.data.role === "unallocated_group"
        ? "none"
        : getEntityTraceRole(node.id, traceChain);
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

  const edges: AllocationFlowEdge[] = [];
  for (const edge of layout.edges) {
    const data = edge.data;
    const entityId = data?.entityId ?? edge.id;
    const traceRole = getEdgeTraceRole(entityId, edge.source, edge.target, traceChain);
    const isTraceActive =
      traceRole === "selected" ||
      traceRole === "upstream" ||
      traceRole === "downstream" ||
      traceRole === "both" ||
      traceRole === "related";
    const isSearchMatch = matchesSearchText(
      [entityId, data?.name, edge.source, edge.target],
      trimmedQuery,
    );
    const isHighlighted =
      selectedEntityId === entityId || isTraceActive || isSearchMatch;

    if (!showAllEdges && !isHighlighted) {
      continue;
    }

    const stroke = isTraceActive
      ? traceStrokeColor(traceRole, "#64748b")
      : isHighlighted
        ? "#38bdf8"
        : "#64748b";

    const classNames = [
      isHighlighted ? "arction-rf-edge--highlighted" : "",
      traceRole !== "none" ? `arction-rf-edge--trace-${traceRole}` : "",
    ]
      .filter(Boolean)
      .join(" ");

    edges.push({
      ...edge,
      className: classNames || undefined,
      markerEnd: makeArrowMarker(stroke),
      style: {
        ...edge.style,
        stroke,
        strokeWidth: isHighlighted ? 2.6 : 1.5,
        opacity: isHighlighted ? 1 : traceRole === "dimmed" ? 0.14 : 0.65,
      },
      data: data
        ? {
            ...data,
            isHighlighted,
            traceRole,
          }
        : data,
    });
  }

  return { nodes, edges };
}

export async function layoutAllocationGraph(
  graph: AllocationGraphInput,
  layoutOverride?: ViewLayout | null,
): Promise<AllocationGraphLayout> {
  const topLevelNodes = graph.nodes.filter((n) => !n.parentId);
  if (topLevelNodes.length === 0) {
    return { nodes: graph.nodes, edges: graph.edges };
  }

  // Map every node/partition/function to its top-level container so ELKjs groups communicating Nodes near each other
  const parentMap = new Map<string, string>();
  for (const node of graph.nodes) {
    if (node.parentId) {
      parentMap.set(node.id, node.parentId);
    }
  }
  const resolveTopContainer = (id: string): string => {
    let curr = id;
    const seen = new Set<string>();
    while (parentMap.has(curr) && !seen.has(curr)) {
      seen.add(curr);
      curr = parentMap.get(curr)!;
    }
    return curr;
  };

  const topContainerIds = new Set(topLevelNodes.map((n) => n.id));
  const seenEdgePairs = new Set<string>();
  const topEdges: Array<{ id: string; sources: string[]; targets: string[] }> = [];
  for (const edge of graph.edges) {
    const srcTop = resolveTopContainer(edge.source);
    const tgtTop = resolveTopContainer(edge.target);
    if (
      srcTop !== tgtTop &&
      topContainerIds.has(srcTop) &&
      topContainerIds.has(tgtTop)
    ) {
      const pairKey = `${srcTop}->${tgtTop}`;
      if (!seenEdgePairs.has(pairKey)) {
        seenEdgePairs.add(pairKey);
        topEdges.push({ id: `top-${pairKey}`, sources: [srcTop], targets: [tgtTop] });
      }
    }
  }

  const elkGraph = {
    id: "allocation-root",
    layoutOptions: {
      "elk.algorithm": "layered",
      "elk.direction": "RIGHT",
      "elk.spacing.nodeNode": "64",
      "elk.layered.spacing.nodeNodeBetweenLayers": "124",
      "elk.layered.nodePlacement.strategy": "SIMPLE",
      "elk.randomSeed": "1",
    },
    children: topLevelNodes.map((node) => ({
      id: node.id,
      width: layoutOverride?.nodes[node.id]?.width ?? node.width ?? 304,
      height: layoutOverride?.nodes[node.id]?.height ?? node.height ?? 180,
    })),
    edges: topEdges,
  };

  const laidOut = await elk.layout(elkGraph);
  const autoCoords = new Map<string, { x: number; y: number }>();
  for (const child of laidOut.children ?? []) {
    autoCoords.set(child.id, {
      x: Math.round(child.x ?? 0),
      y: Math.round(child.y ?? 0),
    });
  }

  const positionedNodes: AllocationFlowNode[] = graph.nodes.map((node) => {
    if (node.parentId) {
      return node;
    }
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
      style: {
        ...node.style,
        width,
        height,
      },
      data: {
        ...node.data,
        layoutSource: override ? "override" : "auto",
        layoutX: x,
        layoutY: y,
      },
    };
  });

  // Compute obstacle-avoiding orthogonal routes for cross-function edges (around unrelated top-level containers & sibling cards)
  const positionedById = new Map(positionedNodes.map((n) => [n.id, n]));
  const absRect = (id: string): RectBox | null => {
    const n = positionedById.get(id);
    if (!n) return null;
    let x = n.position.x;
    let y = n.position.y;
    let curr = n.parentId;
    while (curr) {
      const p = positionedById.get(curr);
      if (!p) break;
      x += p.position.x;
      y += p.position.y;
      curr = p.parentId;
    }
    return {
      id: n.id,
      x,
      y,
      width: n.width ?? 272,
      height: n.height ?? 104,
    };
  };

  const ancestorSet = (id: string): Set<string> => {
    const out = new Set<string>([id]);
    let curr = positionedById.get(id)?.parentId;
    while (curr) {
      out.add(curr);
      curr = positionedById.get(curr)?.parentId;
    }
    return out;
  };

  const topContainerRects: RectBox[] = positionedNodes
    .filter((n) => !n.parentId)
    .map((n) => absRect(n.id)!)
    .filter(Boolean);
  const partitionRects: RectBox[] = positionedNodes
    .filter((n) => n.data.role === "compute_partition" || n.data.role === "integrated_switch")
    .map((n) => absRect(n.id)!)
    .filter(Boolean);
  const fnRects: RectBox[] = positionedNodes
    .filter((n) => n.data.role === "logical_function" || n.data.role === "integrated_switch")
    .map((n) => absRect(n.id)!)
    .filter(Boolean);

  const routedEdges: AllocationFlowEdge[] = graph.edges.map((edge, idx) => {
    const srcRect = absRect(edge.source);
    const tgtRect = absRect(edge.target);
    if (!srcRect || !tgtRect) {
      return edge;
    }

    const srcAnc = ancestorSet(edge.source);
    const tgtAnc = ancestorSet(edge.target);

    const obstacles: RectBox[] = [
      ...fnRects.filter((r) => r.id !== edge.source && r.id !== edge.target),
      ...partitionRects.filter((r) => !r.id || (!srcAnc.has(r.id) && !tgtAnc.has(r.id))),
      ...topContainerRects.filter((r) => !r.id || (!srcAnc.has(r.id) && !tgtAnc.has(r.id))),
    ];

    const startPt: RoutePoint = {
      x: srcRect.x + srcRect.width,
      y: srcRect.y + srcRect.height / 2,
    };
    const endPt: RoutePoint = {
      x: tgtRect.x,
      y: tgtRect.y + tgtRect.height / 2,
    };

    const routePoints = buildClearOrthogonalRoute(
      startPt,
      endPt,
      Position.Right,
      Position.Left,
      obstacles,
      idx,
    );

    return {
      ...edge,
      type: "orthogonalElk",
      data: edge.data
        ? {
            ...edge.data,
            routePoints,
          }
        : edge.data,
    };
  });

  return {
    nodes: positionedNodes,
    edges: routedEdges,
  };
}
