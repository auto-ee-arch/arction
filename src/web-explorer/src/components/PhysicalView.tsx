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
        metaLine: [
          n.os_platform ?? null,
          n.wake_capable ? 'Wake Capable' : null,
        ]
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
    return vp.edges.map((e) => ({
      id: e.id,
      source: e.source,
      target: e.target,
      label: e.label,
      kind: e.kind,
    }));
  }, [vp.edges]);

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
          cacheTag={diffResult ? 'diff' : ''}
          onSelectNode={onSelectEntity}
        />
      </div>
      <aside className="h-80 w-full shrink-0 border-t border-slate-200 dark:border-slate-800 lg:h-full lg:w-96 lg:border-l lg:border-t-0">
        <PinoutInspector
          ecus={vp.ecus}
          selectedEntityId={selectedEntityId}
          onSelectEntity={onSelectEntity}
        />
      </aside>
    </div>
  );
}
