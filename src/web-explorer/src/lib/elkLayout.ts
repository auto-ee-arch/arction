import ELK from 'elkjs/lib/elk.bundled';
import type { ViewpointId } from '../types/graph';

export interface LayoutInputNode {
  id: string;
  width?: number;
  height?: number;
}

export interface LayoutInputEdge {
  id: string;
  source: string;
  target: string;
}

export interface NodePosition {
  x: number;
  y: number;
}

export interface LayoutResult {
  positions: Record<string, NodePosition>;
  usedFallback: boolean;
}

const DEFAULT_NODE_WIDTH = 236;
const DEFAULT_NODE_HEIGHT = 82;

const layoutCache = new Map<string, LayoutResult>();
const pendingLayouts = new Map<string, Promise<LayoutResult>>();

const elk = new ELK();

/**
 * Deterministic fallback grid layout when ELK cannot run (e.g. headless test DOM or malformed graph).
 */
export function computeFallbackGridLayout(
  nodes: readonly LayoutInputNode[],
  viewpoint: ViewpointId,
): LayoutResult {
  const sorted = [...nodes].sort((a, b) => a.id.localeCompare(b.id));
  const cols = viewpoint === 'power' ? Math.max(2, Math.ceil(Math.sqrt(sorted.length))) : Math.max(3, Math.ceil(Math.sqrt(sorted.length)));
  const xStep = DEFAULT_NODE_WIDTH + 56;
  const yStep = DEFAULT_NODE_HEIGHT + 44;
  const positions: Record<string, NodePosition> = {};

  sorted.forEach((node, idx) => {
    const col = idx % cols;
    const row = Math.floor(idx / cols);
    positions[node.id] = {
      x: col * xStep,
      y: row * yStep,
    };
  });

  return { positions, usedFallback: true };
}

function buildElkOptions(viewpoint: ViewpointId, nodeCount: number): Record<string, string> {
  const isLarge = nodeCount > 40;
  const direction = viewpoint === 'power' || viewpoint === 'safety' ? 'DOWN' : 'RIGHT';

  if (isLarge) {
    return {
      'elk.algorithm': 'layered',
      'elk.direction': direction,
      'elk.edgeRouting': 'POLYLINE',
      'elk.layered.thoroughness': '1',
      'elk.layered.nodePlacement.strategy': 'SIMPLE',
      'elk.layered.crossingMinimization.strategy': 'LAYER_SWEEP',
      'elk.spacing.nodeNode': '24',
      'elk.layered.spacing.nodeNodeBetweenLayers': '64',
      'elk.layered.spacing.edgeNodeBetweenLayers': '24',
      'elk.padding': '[top=24,left=24,bottom=24,right=24]',
    };
  }

  return {
    'elk.algorithm': 'layered',
    'elk.direction': direction,
    'elk.edgeRouting': 'ORTHOGONAL',
    'elk.layered.thoroughness': '7',
    'elk.layered.nodePlacement.strategy': 'BRANDES_KOEPF',
    'elk.layered.crossingMinimization.strategy': 'LAYER_SWEEP',
    'elk.spacing.nodeNode': '36',
    'elk.layered.spacing.nodeNodeBetweenLayers': '90',
    'elk.layered.spacing.edgeNodeBetweenLayers': '30',
    'elk.padding': '[top=28,left=28,bottom=28,right=28]',
  };
}

/**
 * Compute deterministic ELK layered layout memoized by `(snapshotId, viewpoint, variantTag)`.
 * Automatically tunes ELK parameters for 50+ ECU graphs and falls back cleanly if ELK fails.
 */
export async function computeElkLayout(
  snapshotId: string,
  viewpoint: ViewpointId,
  nodes: readonly LayoutInputNode[],
  edges: readonly LayoutInputEdge[],
  cacheTag = '',
): Promise<LayoutResult> {
  if (nodes.length === 0) {
    return { positions: {}, usedFallback: false };
  }

  const sortedNodes = [...nodes].sort((a, b) => a.id.localeCompare(b.id));
  const nodeIds = new Set(sortedNodes.map((n) => n.id));
  const sortedEdges = edges
    .filter((e) => nodeIds.has(e.source) && nodeIds.has(e.target) && e.source !== e.target)
    .sort((a, b) => a.id.localeCompare(b.id));

  let idHash = 2166136261;
  for (const n of sortedNodes) {
    for (let i = 0; i < n.id.length; i++) {
      idHash = Math.imul(idHash ^ n.id.charCodeAt(i), 16777619);
    }
  }
  for (const e of sortedEdges) {
    for (let i = 0; i < e.id.length; i++) {
      idHash = Math.imul(idHash ^ e.id.charCodeAt(i), 16777619);
    }
  }
  const cacheKey = `${snapshotId}::${viewpoint}::${cacheTag}::${sortedNodes.length}:${sortedEdges.length}:${idHash >>> 0}`;
  const cached = layoutCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const inflight = pendingLayouts.get(cacheKey);
  if (inflight) {
    return inflight;
  }

  const graphSpec = {
    id: `root-${viewpoint}`,
    layoutOptions: buildElkOptions(viewpoint, sortedNodes.length),
    children: sortedNodes.map((node) => ({
      id: node.id,
      width: node.width ?? DEFAULT_NODE_WIDTH,
      height: node.height ?? DEFAULT_NODE_HEIGHT,
    })),
    edges: sortedEdges.map((edge) => ({
      id: edge.id,
      sources: [edge.source],
      targets: [edge.target],
    })),
  };

  const promise = elk
    .layout(graphSpec)
    .then((laidOut): LayoutResult => {
      const positions: Record<string, NodePosition> = {};
      for (const child of laidOut.children ?? []) {
        positions[child.id] = {
          x: typeof child.x === 'number' && Number.isFinite(child.x) ? child.x : 0,
          y: typeof child.y === 'number' && Number.isFinite(child.y) ? child.y : 0,
        };
      }
      // Guarantee every input node has a position
      for (const node of sortedNodes) {
        if (!positions[node.id]) {
          positions[node.id] = { x: 0, y: 0 };
        }
      }
      const result: LayoutResult = { positions, usedFallback: false };
      layoutCache.set(cacheKey, result);
      pendingLayouts.delete(cacheKey);
      return result;
    })
    .catch((): LayoutResult => {
      const fallback = computeFallbackGridLayout(sortedNodes, viewpoint);
      layoutCache.set(cacheKey, fallback);
      pendingLayouts.delete(cacheKey);
      return fallback;
    });

  pendingLayouts.set(cacheKey, promise);
  return promise;
}

/**
 * Clear memoized ELK layout results.
 */
export function clearLayoutCache(): void {
  layoutCache.clear();
  pendingLayouts.clear();
}
