import { memo, useEffect, useMemo, useState } from 'react';
import {
  Background,
  BackgroundVariant,
  Controls,
  Handle,
  MarkerType,
  MiniMap,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Edge,
  type Node,
  type NodeProps,
} from '@xyflow/react';
import { computeElkLayout, type LayoutInputPort } from '../lib/elkLayout';
import {
  formatKindShort,
  getAsilBadgeClasses,
  getDiffBadgeClasses,
  getDiffNodeBorderClasses,
} from '../lib/badgeStyles';
import type { AsilLevel, DiffStatus, ViewpointId } from '../types/graph';

export interface CanvasNodeInput {
  id: string;
  kind: string;
  name: string;
  subtitle?: string;
  asil?: AsilLevel;
  metaLine?: string;
  status?: 'ok' | 'warn' | 'error';
  diffStatus?: DiffStatus;
  inputs?: string[];
  outputs?: string[];
  ports?: LayoutInputPort[];
}

export interface CanvasEdgeInput {
  id: string;
  source: string;
  target: string;
  label?: string;
  kind?: string;
  diffStatus?: DiffStatus;
  sourcePort?: string;
  targetPort?: string;
}

export interface EntityNodeData extends Record<string, unknown> {
  entityId: string;
  kind: string;
  name: string;
  subtitle?: string;
  asil?: AsilLevel;
  metaLine?: string;
  status?: 'ok' | 'warn' | 'error';
  diffStatus?: DiffStatus;
  selected: boolean;
  traceActive: boolean;
  highlighted: boolean;
  direction: 'LR' | 'TB';
}

export type EntityFlowNode = Node<EntityNodeData, 'entity'>;

function getKindAccent(kind: string): string {
  switch (kind) {
    case 'component':
      return 'bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 border-indigo-500/30';
    case 'ecu':
      return 'bg-cyan-500/15 text-cyan-700 dark:text-cyan-300 border-cyan-500/30';
    case 'bus':
      return 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30';
    case 'power_domain':
      return 'bg-violet-500/15 text-violet-700 dark:text-violet-300 border-violet-500/30';
    case 'fuse_channel':
      return 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30';
    default:
      return 'bg-slate-500/15 text-slate-600 dark:text-slate-300 border-slate-500/30';
  }
}

export const EntityNode = memo(function EntityNode({ data }: NodeProps<EntityFlowNode>) {
  const isDimmed = data.traceActive && !data.highlighted;
  const targetPos = data.direction === 'TB' ? Position.Top : Position.Left;
  const sourcePos = data.direction === 'TB' ? Position.Bottom : Position.Right;

  const diffBorder = getDiffNodeBorderClasses(data.diffStatus);
  const highlightClasses = data.selected
    ? 'ring-2 ring-cyan-400 border-cyan-400 shadow-lg shadow-cyan-500/20'
    : data.highlighted
      ? 'ring-2 ring-emerald-400 border-emerald-400 shadow-md shadow-emerald-500/15'
      : diffBorder || 'border-slate-300 dark:border-slate-700';

  return (
    <div
      data-testid={`entity-node-${data.entityId}`}
      className={`w-[236px] rounded-lg border bg-white px-3 py-2 text-left shadow-sm transition-opacity dark:bg-slate-900 ${highlightClasses} ${
        isDimmed ? 'opacity-25' : 'opacity-100'
      }`}
    >
      <Handle
        type="target"
        position={targetPos}
        isConnectable={false}
        className="!h-2 !w-2 !border-slate-400 !bg-cyan-500 dark:!border-slate-600"
      />
      <div className="flex items-center justify-between gap-1.5">
        <span
          className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${getKindAccent(
            data.kind,
          )}`}
        >
          {formatKindShort(data.kind)}
        </span>
        <div className="flex items-center gap-1">
          {data.diffStatus && data.diffStatus !== 'unchanged' && (
            <span
              className={`rounded border px-1 py-0.5 font-mono text-[9px] font-bold uppercase ${getDiffBadgeClasses(
                data.diffStatus,
              )}`}
            >
              {data.diffStatus}
            </span>
          )}
          {data.asil && (
            <span
              className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${getAsilBadgeClasses(
                data.asil,
              )}`}
            >
              {data.asil}
            </span>
          )}
        </div>
      </div>

      <div className="mt-1.5 truncate text-xs font-semibold text-slate-900 dark:text-slate-100">
        {data.name}
      </div>

      <div className="mt-0.5 truncate font-mono text-[10px] text-slate-500 dark:text-slate-400">
        {data.subtitle ?? data.entityId}
      </div>

      {data.metaLine && (
        <div
          className={`mt-1 truncate font-mono text-[10px] ${
            data.status === 'error'
              ? 'text-rose-500'
              : data.status === 'warn'
                ? 'text-amber-500'
                : 'text-slate-500 dark:text-slate-400'
          }`}
        >
          {data.metaLine}
        </div>
      )}

      <Handle
        type="source"
        position={sourcePos}
        isConnectable={false}
        className="!h-2 !w-2 !border-slate-400 !bg-cyan-500 dark:!border-slate-600"
      />
    </div>
  );
});

const nodeTypes = { entity: EntityNode };

interface ArchitectureCanvasProps {
  snapshotId: string;
  viewpoint: ViewpointId;
  nodes: CanvasNodeInput[];
  edges: CanvasEdgeInput[];
  selectedEntityId: string | null;
  highlightedNodeIds: Set<string>;
  highlightedEdgeIds: Set<string>;
  traceActive: boolean;
  direction?: 'LR' | 'TB';
  cacheTag?: string;
  onSelectNode: (entityId: string) => void;
  className?: string;
}

function InnerCanvas({
  snapshotId,
  viewpoint,
  nodes,
  edges,
  selectedEntityId,
  highlightedNodeIds,
  highlightedEdgeIds,
  traceActive,
  direction = 'LR',
  cacheTag = '',
  onSelectNode,
}: ArchitectureCanvasProps) {
  const { fitView } = useReactFlow();
  const [positions, setPositions] = useState<Record<string, { x: number; y: number }>>({});
  const [isLayouting, setIsLayouting] = useState(false);

  const layoutSignature = useMemo(() => {
    const nIds = nodes.map((n) => n.id).sort().join(',');
    const eIds = edges.map((e) => e.id).sort().join(',');
    return `${snapshotId}::${viewpoint}::${cacheTag}::${nIds}::${eIds}`;
  }, [snapshotId, viewpoint, cacheTag, nodes, edges]);

  useEffect(() => {
    let cancelled = false;
    setIsLayouting(true);

    computeElkLayout(
      snapshotId,
      viewpoint,
      nodes.map((n) => ({
        id: n.id,
        inputs: n.inputs,
        outputs: n.outputs,
        ports: n.ports,
      })),
      edges.map((e) => ({
        id: e.id,
        source: e.source,
        target: e.target,
        sourcePort: e.sourcePort,
        targetPort: e.targetPort,
      })),
      cacheTag,
    ).then((res) => {
      if (cancelled) {
        return;
      }
      setPositions(res.positions);
      setIsLayouting(false);
      requestAnimationFrame(() => {
        fitView({ padding: 0.14, duration: 180 });
      });
    });

    return () => {
      cancelled = true;
    };
  }, [layoutSignature, snapshotId, viewpoint, cacheTag, nodes, edges, fitView]);

  const flowNodes: EntityFlowNode[] = useMemo(() => {
    return nodes.map((node, index) => {
      const pos = positions[node.id] ?? { x: (index % 5) * 270, y: Math.floor(index / 5) * 120 };
      const isHighlighted = highlightedNodeIds.has(node.id) || selectedEntityId === node.id;
      return {
        id: node.id,
        type: 'entity',
        position: pos,
        data: {
          entityId: node.id,
          kind: node.kind,
          name: node.name,
          subtitle: node.subtitle,
          asil: node.asil,
          metaLine: node.metaLine,
          status: node.status,
          diffStatus: node.diffStatus,
          selected: selectedEntityId === node.id,
          traceActive,
          highlighted: isHighlighted,
          direction,
        },
      };
    });
  }, [nodes, positions, highlightedNodeIds, selectedEntityId, traceActive, direction]);

  const flowEdges: Edge[] = useMemo(() => {
    const showLabels = edges.length <= 45;
    return edges.map((edge) => {
      const isHighlighted = highlightedEdgeIds.has(edge.id);
      const isDimmed = traceActive && !isHighlighted;
      const diffColor =
        edge.diffStatus === 'added'
          ? '#10b981'
          : edge.diffStatus === 'removed'
            ? '#f43f5e'
            : edge.diffStatus === 'modified'
              ? '#f59e0b'
              : null;
      const strokeColor = isHighlighted ? '#22d3ee' : (diffColor ?? '#64748b');
      return {
        id: edge.id,
        source: edge.source,
        target: edge.target,
        label: showLabels || isHighlighted || Boolean(diffColor) ? edge.label : undefined,
        animated: isHighlighted || edge.diffStatus === 'added',
        markerEnd: {
          type: MarkerType.ArrowClosed,
          width: 14,
          height: 14,
          color: strokeColor,
        },
        style: {
          stroke: strokeColor,
          strokeWidth: isHighlighted || diffColor ? 2.4 : 1.3,
          strokeDasharray: edge.diffStatus === 'removed' ? '6 4' : undefined,
          opacity: isDimmed ? 0.14 : isHighlighted || diffColor ? 1 : 0.72,
        },
        labelStyle: {
          fill: isHighlighted ? '#22d3ee' : (diffColor ?? '#94a3b8'),
          fontSize: 10,
          fontFamily: 'JetBrains Mono, monospace',
        },
        labelBgStyle: {
          fill: 'var(--arction-surface)',
          fillOpacity: 0.85,
        },
      };
    });
  }, [edges, highlightedEdgeIds, traceActive]);

  if (nodes.length === 0) {
    return (
      <div className="flex h-full items-center justify-center text-xs text-slate-500 dark:text-slate-400">
        No nodes in this viewpoint.
      </div>
    );
  }

  return (
    <div className="relative h-full w-full">
      {isLayouting && (
        <div className="pointer-events-none absolute right-3 top-3 z-10 rounded-md border border-slate-300 bg-white/90 px-2.5 py-1 text-[11px] font-medium text-slate-600 shadow dark:border-slate-700 dark:bg-slate-900/90 dark:text-slate-300">
          Computing ELK layout...
        </div>
      )}
      <ReactFlow
        nodes={flowNodes}
        edges={flowEdges}
        nodeTypes={nodeTypes}
        onNodeClick={(_evt, node) => onSelectNode(node.id)}
        nodesDraggable={false}
        nodesConnectable={false}
        onlyRenderVisibleElements
        minZoom={0.12}
        maxZoom={2}
        fitView
        proOptions={{ hideAttribution: true }}
      >
        <Background
          variant={BackgroundVariant.Dots}
          gap={20}
          size={1}
          color="var(--arction-grid-dot)"
        />
        <Controls showInteractive={false} />
        {nodes.length > 10 && <MiniMap
          pannable
          zoomable
          nodeColor={(node) => {
            const d = node.data as EntityNodeData | undefined;
            if (d?.diffStatus === 'added') return '#10b981';
            if (d?.diffStatus === 'removed') return '#f43f5e';
            if (d?.diffStatus === 'modified') return '#f59e0b';
            if (d?.highlighted) return '#22d3ee';
            return '#475569';
          }}
        />}
      </ReactFlow>
    </div>
  );
}

export function ArchitectureCanvas(props: ArchitectureCanvasProps) {
  return (
    <div className={props.className ?? 'h-full w-full bg-[var(--arction-canvas-bg)]'}>
      <ReactFlowProvider>
        <InnerCanvas {...props} />
      </ReactFlowProvider>
    </div>
  );
}
