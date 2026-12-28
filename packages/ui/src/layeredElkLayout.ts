import { Position, type Edge, type Node } from "@xyflow/react";
import ELK from "elkjs/lib/elk.bundled.js";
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
import type { NodeLayout, ViewLayout } from "./types";

const elk = new ELK();

export interface LayeredElkNodeData extends Record<string, unknown> {
  estimatedWidth: number;
  estimatedHeight: number;
  handles?: DynamicHandleSpec[];
  layoutSource: "auto" | "override";
  layoutX: number;
  layoutY: number;
}

export interface LayeredElkEdgeData extends Record<string, unknown> {
  routePoints?: RoutePoint[];
  labelPoint?: RoutePoint;
}

export interface LayeredElkLayoutOptions {
  rootId: string;
  groupBy?: (id: string) => string | undefined;
  direction: "RIGHT" | "DOWN";
  spacingNodeNode: number;
  spacingBetweenLayers: number;
  defaultWidth: number;
  defaultHeight: number;
  defaultSourceSide: Position;
  defaultTargetSide: Position;
  sourceHandlePrefix: string;
  targetHandlePrefix: string;
  computeLabelPoint: (edge: Edge) => boolean;
}

export function positionFlowNode<N extends Node<LayeredElkNodeData>>(
  node: N,
  auto: { x: number; y: number },
  override?: NodeLayout,
) {
  const { x, y } = override ?? auto;
  const width = override?.width ?? node.data.estimatedWidth;
  const height = override?.height ?? node.data.estimatedHeight;
  return {
    ...node,
    position: { x, y },
    initialWidth: width,
    initialHeight: height,
    ...(override?.width !== undefined && node.width !== undefined ? { width } : {}),
    ...(override?.height !== undefined && node.height !== undefined ? { height } : {}),
    style: {
      ...node.style,
      width,
      minHeight: height,
      ...(override?.height !== undefined ? { height } : {}),
    },
    data: {
      ...node.data,
      layoutSource: override ? "override" : "auto",
      layoutX: x,
      layoutY: y,
    },
  };
}

function defaultAnchorPoint(box: RectBox, side: Position): RoutePoint {
  switch (side) {
    case Position.Left:
      return { x: box.x, y: box.y + box.height / 2 };
    case Position.Right:
      return { x: box.x + box.width, y: box.y + box.height / 2 };
    case Position.Top:
      return { x: box.x + box.width / 2, y: box.y };
    case Position.Bottom:
      return { x: box.x + box.width / 2, y: box.y + box.height };
  }
}

export async function layoutLayeredElkGraph<
  TNode extends Node<LayeredElkNodeData>,
  TEdge extends Edge<LayeredElkEdgeData>,
>(
  graph: { nodes: TNode[]; edges: TEdge[] },
  layoutOverride: ViewLayout | null | undefined,
  options: LayeredElkLayoutOptions,
): Promise<{ nodes: TNode[]; edges: TEdge[] }> {
  if (graph.nodes.length === 0) {
    return { nodes: [], edges: graph.edges };
  }

  const elkGraph = {
    id: options.rootId,
    layoutOptions: {
      "elk.algorithm": "layered",
      "elk.direction": options.direction,
      "elk.edgeRouting": "ORTHOGONAL",
      "elk.spacing.nodeNode": String(options.spacingNodeNode),
      "elk.spacing.edgeNode": "28",
      "elk.spacing.edgeEdge": "18",
      "elk.layered.spacing.nodeNodeBetweenLayers": String(
        options.spacingBetweenLayers,
      ),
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
        options.defaultWidth,
      height:
        layoutOverride?.nodes[node.id]?.height ??
        node.data.estimatedHeight ??
        options.defaultHeight,
    })),
    edges: graph.edges.map((edge) => ({
      id: edge.id,
      sources: [edge.source],
      targets: [edge.target],
    })),
  };

  const groups = new Map<string, typeof elkGraph.children>();
  if (options.groupBy) {
    for (const child of elkGraph.children) {
      const group = options.groupBy(child.id);
      if (!group) continue;
      const members = groups.get(group) ?? [];
      members.push(child);
      groups.set(group, members);
    }
  }
  const laidOut = await elk.layout(groups.size ? {
    ...elkGraph,
    layoutOptions: {...elkGraph.layoutOptions, "elk.hierarchyHandling":"INCLUDE_CHILDREN"},
    children: [
      ...elkGraph.children.filter(child => !options.groupBy?.(child.id)),
      ...Array.from(groups, ([id, children]) => ({
        id: "group:" + id, children,
        layoutOptions: {"elk.padding":"[top=56,left=32,bottom=32,right=32]", "elk.spacing.nodeNode":"68"}
      }))
    ]
  } : elkGraph);
  const autoCoords = new Map<string, { x: number; y: number }>();
  for (const child of laidOut.children ?? []) {
    for (const member of child.children ?? []) {
      autoCoords.set(member.id, {
        x: Math.round((member.x ?? 0) + (child.x ?? 0)),
        y: Math.round((member.y ?? 0) + (child.y ?? 0)),
      });
    }
    autoCoords.set(child.id, {
      x: Math.round(child.x ?? 0),
      y: Math.round(child.y ?? 0),
    });
  }

  const elkRoutes = extractElkEdgeRoutes(laidOut);
  const nodeBoxes = new Map<string, RectBox>();
  const handlesByNode = new Map<string, DynamicHandleSpec[]>();

  const baseNodes: TNode[] = graph.nodes.map((node) => {
    const override = layoutOverride?.nodes[node.id];
    const auto = autoCoords.get(node.id) ?? { x: 0, y: 0 };
    const placed = positionFlowNode(node, auto, override);
    nodeBoxes.set(node.id, {
      id: node.id, ...placed.position, width: placed.initialWidth, height: placed.initialHeight,
    });
    handlesByNode.set(node.id, []);
    return placed;
  });

  const allBoxes = Array.from(nodeBoxes.values());
  const placedLabels: RoutePoint[] = [];

  const routedEdges: TEdge[] = graph.edges.map((edge, idx) => {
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
      !groups.size && !srcOverridden && !tgtOverridden ? elkRoutes.get(edge.id) : undefined;

    if (!routePoints || polylineIntersectsObstacles(routePoints, obstacles, 3)) {
      const startPt = defaultAnchorPoint(srcBox, options.defaultSourceSide);
      const endPt = defaultAnchorPoint(tgtBox, options.defaultTargetSide);
      routePoints = buildClearOrthogonalRoute(
        startPt,
        endPt,
        options.defaultSourceSide,
        options.defaultTargetSide,
        obstacles,
        idx,
      );
    }

    const startPt = routePoints[0];
    const endPt = routePoints[routePoints.length - 1];
    const srcSide = inferSideAndOffset(startPt, srcBox, options.defaultSourceSide);
    const tgtSide = inferSideAndOffset(endPt, tgtBox, options.defaultTargetSide);

    const srcHandleId = `${options.sourceHandlePrefix}${idx}`;
    const tgtHandleId = `${options.targetHandlePrefix}${idx}`;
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

    const labelPoint = options.computeLabelPoint(edge)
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

  const positionedNodes: TNode[] = baseNodes.map((node) => ({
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
