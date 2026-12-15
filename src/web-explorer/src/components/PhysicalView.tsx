import { useMemo } from 'react';
import type { DiffResult, GraphPayload } from '../types/graph';
import {
  ArchitectureCanvas,
  type CanvasEdgeInput,
  type CanvasNodeInput,
} from './ArchitectureCanvas';
import { PinoutInspector } from './PinoutInspector';

interface PhysicalViewProps {
  snapshotId: string;
  compareSnapshotId?: string | null;
  payload: GraphPayload;
  basePayload: GraphPayload | null;
  diffResult: DiffResult | null;
  selectedEntityId: string | null;
  highlightedNodeIds: Set<string>;
  highlightedEdgeIds: Set<string>;
  traceActive: boolean;
  onSelectEntity: (entityId: string) => void;
}

export function PhysicalView({
  snapshotId,
  compareSnapshotId,
  payload,
  basePayload,
  diffResult,
  selectedEntityId,
  highlightedNodeIds,
  highlightedEdgeIds,
  traceActive,
  onSelectEntity,
}: PhysicalViewProps) {
  const vp = payload.viewpoints.physical;

  const canvasNodes: CanvasNodeInput[] = useMemo(() => {
    const map = new Map<string, CanvasNodeInput>();
    for (const n of vp.nodes) {
      map.set(n.id, {
        id: n.id,
        kind: n.kind,
        name: n.name,
        subtitle: n.kind === 'ecu' ? n.ecu_type : n.bus_type,
        asil: n.asil,
        metaLine: [n.os_platform ?? null, n.wake_capable ? 'Wake Capable' : null]
          .filter(Boolean)
          .join(' · '),
        diffStatus: diffResult?.statusById.get(n.id),
      });
    }
    if (basePayload && diffResult) {
      for (const baseNode of basePayload.viewpoints.physical.nodes) {
        if (!map.has(baseNode.id) && diffResult.statusById.get(baseNode.id) === 'removed') {
          map.set(baseNode.id, {
            id: baseNode.id,
            kind: baseNode.kind,
            name: baseNode.name,
            subtitle: baseNode.id,
            asil: baseNode.asil,
            metaLine: 'Removed in active snapshot',
            diffStatus: 'removed',
          });
        }
      }
    }
    return Array.from(map.values());
  }, [vp.nodes, basePayload, diffResult]);

  const canvasEdges: CanvasEdgeInput[] = useMemo(() => {
    const controllers = new Map(vp.buses.map((bus) => [bus.id, bus.controller_names]));
    const edges: CanvasEdgeInput[] = vp.edges.map((e) => ({
      id: e.id,
      source: e.source,
      target: e.target,
      label: [controllers.get(e.target)?.[e.source], e.label].filter(Boolean).join(' · '),
      kind: e.kind,
      diffStatus:
        diffResult?.statusById.get(e.id) ??
        (diffResult?.statusById.get(e.source) === 'added' ||
        diffResult?.statusById.get(e.target) === 'added'
          ? 'added'
          : undefined),
    }));
    if (basePayload && diffResult) {
      const existing = new Set(edges.map((e) => e.id));
      for (const be of basePayload.viewpoints.physical.edges) {
        if (
          !existing.has(be.id) &&
          (diffResult.statusById.get(be.id) === 'removed' ||
            diffResult.statusById.get(be.source) === 'removed' ||
            diffResult.statusById.get(be.target) === 'removed')
        ) {
          edges.push({
            id: `removed::${be.id}`,
            source: be.source,
            target: be.target,
            label: be.label,
            kind: be.kind,
            diffStatus: 'removed',
          });
        }
      }
    }
    return edges;
  }, [vp.edges, vp.buses, basePayload, diffResult]);

  return (
    <div className="flex h-full min-h-0 flex-col lg:flex-row">
      <div className="min-h-[340px] flex-1">
        <ArchitectureCanvas
          snapshotId={snapshotId}
          viewpoint="physical"
          nodes={canvasNodes}
          edges={canvasEdges}
          selectedEntityId={selectedEntityId}
          highlightedNodeIds={highlightedNodeIds}
          highlightedEdgeIds={highlightedEdgeIds}
          traceActive={traceActive}
          cacheTag={compareSnapshotId ? `diff:${compareSnapshotId}` : ''}
          onSelectNode={onSelectEntity}
        />
      </div>
      <aside className="h-80 w-full shrink-0 border-t border-slate-200 dark:border-slate-800 lg:h-full lg:w-96 lg:border-l lg:border-t-0">
        <PinoutInspector
          ecus={vp.ecus}
          links={vp.ethernet_links}
          ioAllocations={vp.io_allocations}
          isSchema12={payload.meta.project_schema_version === '1.2'}
          harnesses={vp.harnesses ?? []}
          diffResult={diffResult}
          selectedEntityId={selectedEntityId}
          onSelectEntity={onSelectEntity}
        />
      </aside>
    </div>
  );
}
