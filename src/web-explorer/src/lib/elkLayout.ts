import ELKApi, { type ELK, type ElkExtendedEdge, type ElkNode, type ElkPort } from 'elkjs/lib/elk-api';
import elkWorkerUrl from 'elkjs/lib/elk-worker.min.js?url';
import type { ViewpointId } from '../types/graph';

export type ElkPortSide = 'WEST' | 'EAST' | 'NORTH' | 'SOUTH';

export interface LayoutInputPort {
  id: string;
  side: ElkPortSide;
}

export interface LayoutInputNode {
  id: string;
  width?: number;
  height?: number;
  /** Optional input port names (mapped onto WEST/NORTH side with FIXED_SIDE constraints). */
  inputs?: readonly string[];
  /** Optional output port names (mapped onto EAST/SOUTH side with FIXED_SIDE constraints). */
  outputs?: readonly string[];
  /** Optional explicit ELK port hints. */
  ports?: readonly LayoutInputPort[];
}

export interface LayoutInputEdge {
  id: string;
  source: string;
  target: string;
  sourcePort?: string;
  targetPort?: string;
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

let elkInstancePromise: Promise<ELK> | null = null;

/**
 * Lazily initialize ELK:
 * - In browsers (where `Worker` is available), run ELK off the main thread via
 *   `elkjs/lib/elk-api` + a dedicated classic Web Worker loaded from `elk-worker.min.js`.
 * - In Node / Vitest / SSR (or if Worker instantiation fails), fall back to `elkjs/lib/elk.bundled`.
 */
async function getElkInstance(): Promise<ELK> {
  if (elkInstancePromise) {
    return elkInstancePromise;
  }

  elkInstancePromise = (async () => {
    if (typeof Worker !== 'undefined') {
      try {
        return new ELKApi({
          workerFactory: () => new Worker(elkWorkerUrl, { type: 'classic' }),
        });
      } catch {
        // Fall through to bundled ELK when Web Worker construction is restricted
      }
    }
    const { default: ELKBundled } = await import('elkjs/lib/elk.bundled');
    return new ELKBundled();
  })();

  return elkInstancePromise;
}

/**
 * Deterministic fallback grid layout when ELK cannot run (e.g. headless test DOM or malformed graph).
 */
export function computeFallbackGridLayout(
  nodes: readonly LayoutInputNode[],
  viewpoint: ViewpointId,
): LayoutResult {
  const sorted = [...nodes].sort((a, b) => a.id.localeCompare(b.id));
  const cols =
    viewpoint === 'power'
      ? Math.max(2, Math.ceil(Math.sqrt(sorted.length)))
      : Math.max(3, Math.ceil(Math.sqrt(sorted.length)));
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
    'elk.layered.spacing.nodeNodeBetweenLayers': viewpoint === 'functional' ? '158' : '90',
    'elk.layered.spacing.edgeNodeBetweenLayers': '30',
    'elk.padding': '[top=28,left=28,bottom=28,right=28]',
  };
}

function buildChildPorts(
  node: LayoutInputNode,
  direction: 'RIGHT' | 'DOWN',
): ElkPort[] | undefined {
  const inSide: ElkPortSide = direction === 'DOWN' ? 'NORTH' : 'WEST';
  const outSide: ElkPortSide = direction === 'DOWN' ? 'SOUTH' : 'EAST';
  const ports: ElkPort[] = [];
  const seen = new Set<string>();

  if (node.ports && node.ports.length > 0) {
    for (const p of node.ports) {
      if (!seen.has(p.id)) {
        seen.add(p.id);
        ports.push({
          id: p.id,
          width: 6,
          height: 6,
          layoutOptions: { 'elk.port.side': p.side },
        });
      }
    }
  } else {
    for (const inputName of node.inputs ?? []) {
      const pid = `${node.id}::in::${inputName}`;
      if (!seen.has(pid)) {
        seen.add(pid);
        ports.push({
          id: pid,
          width: 6,
          height: 6,
          layoutOptions: { 'elk.port.side': inSide },
        });
      }
    }
    for (const outputName of node.outputs ?? []) {
      const pid = `${node.id}::out::${outputName}`;
      if (!seen.has(pid)) {
        seen.add(pid);
        ports.push({
          id: pid,
          width: 6,
          height: 6,
          layoutOptions: { 'elk.port.side': outSide },
        });
      }
    }
  }

  return ports.length > 0 ? ports : undefined;
}

/**
 * Compute deterministic ELK layered layout memoized by `(snapshotId, viewpoint, variantTag)`.
 * Supports port-aware layout (`elk.portConstraints: 'FIXED_SIDE'`) when nodes provide port hints,
 * automatically tunes ELK parameters for 50+ ECU graphs, and falls back cleanly if ELK fails.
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

  const hashString = (h: number, s: string): number => {
    let acc = h;
    for (let i = 0; i < s.length; i++) {
      acc = Math.imul(acc ^ s.charCodeAt(i), 16777619);
    }
    return acc;
  };

  let idHash = 2166136261;
  for (const n of sortedNodes) {
    idHash = hashString(idHash, n.id);
    if (n.ports?.length) {
      for (const p of n.ports) {
        idHash = hashString(idHash, `${p.id}:${p.side}`);
      }
    } else {
      for (const p of n.inputs ?? []) idHash = hashString(idHash, `in:${p}`);
      for (const p of n.outputs ?? []) idHash = hashString(idHash, `out:${p}`);
    }
  }
  for (const e of sortedEdges) {
    idHash = hashString(idHash, e.id);
    if (e.sourcePort) idHash = hashString(idHash, e.sourcePort);
    if (e.targetPort) idHash = hashString(idHash, e.targetPort);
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

  const direction: 'RIGHT' | 'DOWN' =
    viewpoint === 'power' || viewpoint === 'safety' ? 'DOWN' : 'RIGHT';
  const validPortIds = new Set<string>();

  const children: ElkNode[] = sortedNodes.map((node) => {
    const ports = buildChildPorts(node, direction);
    if (ports) {
      for (const p of ports) {
        validPortIds.add(p.id);
      }
      return {
        id: node.id,
        width: node.width ?? DEFAULT_NODE_WIDTH,
        height: node.height ?? DEFAULT_NODE_HEIGHT,
        ports,
        layoutOptions: {
          'elk.portConstraints': 'FIXED_SIDE',
        },
      };
    }
    return {
      id: node.id,
      width: node.width ?? DEFAULT_NODE_WIDTH,
      height: node.height ?? DEFAULT_NODE_HEIGHT,
    };
  });

  const elkEdges: ElkExtendedEdge[] = sortedEdges.map((edge) => {
    const srcPortCandidate = edge.sourcePort
      ? validPortIds.has(edge.sourcePort)
        ? edge.sourcePort
        : `${edge.source}::out::${edge.sourcePort}`
      : null;
    const dstPortCandidate = edge.targetPort
      ? validPortIds.has(edge.targetPort)
        ? edge.targetPort
        : `${edge.target}::in::${edge.targetPort}`
      : null;
    const sourceRef =
      srcPortCandidate && validPortIds.has(srcPortCandidate) ? srcPortCandidate : edge.source;
    const targetRef =
      dstPortCandidate && validPortIds.has(dstPortCandidate) ? dstPortCandidate : edge.target;
    return {
      id: edge.id,
      sources: [sourceRef],
      targets: [targetRef],
    };
  });

  const graphSpec: ElkNode = {
    id: `root-${viewpoint}`,
    layoutOptions: buildElkOptions(viewpoint, sortedNodes.length),
    children,
    edges: elkEdges,
  };

  const promise = getElkInstance()
    .then((elk) => elk.layout(graphSpec))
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
