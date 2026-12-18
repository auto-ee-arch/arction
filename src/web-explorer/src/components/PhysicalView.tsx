import { useEffect, useMemo, useState } from 'react';
import { isNativeArchitectureSchema } from '../lib/schemaVersion';
import { buildPhysicalDiagramFromPayload } from '../lib/studioAdapters';
import { focusDiagram } from './FunctionFocus';
import { PhysicalCanvas } from '../studio/PhysicalCanvas';
import { ResourceReports } from '../studio/ResourceReports';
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
  focusId?: string;
  onSelectEntity: (entityId: string) => void;
}

const noopLink = () => {};
const noopCreate = () => {};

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
  focusId,
  onSelectEntity,
}: PhysicalViewProps) {
  const vp = payload.viewpoints.physical;
  const isSchema12 = isNativeArchitectureSchema(payload.meta.project_schema_version);
  const hasHardwareIoReport = Boolean(
    payload.architecture_resources &&
      (isSchema12 ||
        payload.architecture_resources.hardware_io.channels.length > 0 ||
        (payload.architecture_resources.hardware_io.inventory?.length ?? 0) > 0 ||
        payload.architecture_resources.hardware_io.unallocated_ports.length > 0),
  );

  // Use Studio's shared PhysicalCanvas in Live View; automatically switch to
  // ArchitectureCanvas when Diff Mode is active so added/removed/modified overlays render.
  const [canvasMode, setCanvasMode] = useState<'studio' | 'graph'>('studio');
  const [showPorts, setShowPorts] = useState(true);
  const [showSpeed, setShowSpeed] = useState(true);
  const [showIds, setShowIds] = useState(false);
  const [asideTab, setAsideTab] = useState<'inspector' | 'hardware_io'>('inspector');

  useEffect(() => {
    setAsideTab('inspector');
  }, [snapshotId]);

  const effectiveMode = diffResult ? 'graph' : canvasMode;

  const fullDiagram = useMemo(() => buildPhysicalDiagramFromPayload(payload), [payload]);
  const studioDiagram = useMemo(() => focusId ? focusDiagram(fullDiagram, highlightedNodeIds) : fullDiagram,
    [fullDiagram, focusId, highlightedNodeIds]);

  const studioErrors = useMemo(
    () =>
      payload.drc_summary.findings
        .filter((f) => f.severity.toUpperCase() === 'ERROR' && f.entity_id)
        .map((f) => f.entity_id as string),
    [payload.drc_summary.findings],
  );

  const studioHighlight = useMemo(() => {
    if (!traceActive) return [];
    return Array.from(new Set([...highlightedNodeIds, ...highlightedEdgeIds]));
  }, [traceActive, highlightedNodeIds, highlightedEdgeIds]);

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
    const nodes = Array.from(map.values());
    return focusId ? nodes.filter(n => highlightedNodeIds.has(n.id)) : nodes;
  }, [vp.nodes, basePayload, diffResult, focusId, highlightedNodeIds]);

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
    return focusId ? edges.filter(e => highlightedNodeIds.has(e.source) && highlightedNodeIds.has(e.target)) : edges;
  }, [vp.edges, vp.buses, basePayload, diffResult, focusId, highlightedNodeIds]);

  return (
    <div className="flex h-full min-h-0 flex-col lg:flex-row">
      <div className="relative flex min-h-[340px] flex-1 flex-col overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-50 px-3 py-1.5 text-[11px] dark:border-slate-800 dark:bg-slate-900/80">
          <div className="flex items-center gap-1" role="group" aria-label="Physical Canvas Mode">
            <button
              type="button"
              disabled={Boolean(diffResult)}
              onClick={() => setCanvasMode('studio')}
              className={`rounded px-2 py-0.5 font-medium transition ${
                effectiveMode === 'studio'
                  ? 'bg-cyan-500/15 text-cyan-700 ring-1 ring-cyan-500/40 dark:text-cyan-300'
                  : 'text-slate-600 hover:text-slate-900 disabled:opacity-40 dark:text-slate-400 dark:hover:text-slate-200'
              }`}
            >
              Studio Topology
            </button>
            <button
              type="button"
              onClick={() => setCanvasMode('graph')}
              className={`rounded px-2 py-0.5 font-medium transition ${
                effectiveMode === 'graph'
                  ? 'bg-cyan-500/15 text-cyan-700 ring-1 ring-cyan-500/40 dark:text-cyan-300'
                  : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200'
              }`}
            >
              {diffResult ? 'Diff Graph' : 'Compact Graph'}
            </button>
          </div>

          {effectiveMode === 'studio' && (
            <div className="flex flex-wrap items-center gap-3 text-slate-600 dark:text-slate-300">
              <label className="flex cursor-pointer items-center gap-1">
                <input
                  type="checkbox"
                  checked={showPorts}
                  onChange={(e) => setShowPorts(e.target.checked)}
                />
                <span>Ports</span>
              </label>
              <label className="flex cursor-pointer items-center gap-1">
                <input
                  type="checkbox"
                  checked={showSpeed}
                  onChange={(e) => setShowSpeed(e.target.checked)}
                />
                <span>Speed</span>
              </label>
              <label className="flex cursor-pointer items-center gap-1">
                <input
                  type="checkbox"
                  checked={showIds}
                  onChange={(e) => setShowIds(e.target.checked)}
                />
                <span>IDs</span>
              </label>
            </div>
          )}
        </div>

        <div className="min-h-0 flex-1">
          {effectiveMode === 'studio' ? (
            <div className="explorer-physical-host">
              <PhysicalCanvas
                diagram={studioDiagram}
                view="Topology"
                storage={`explorer:physical:${snapshotId}` + (focusId ? ':focus:' + focusId : '')}
                selected={selectedEntityId ?? undefined}
                readOnly
                showPorts={showPorts}
                showSpeed={showSpeed}
                showIds={showIds}
                highlight={studioHighlight}
                errors={studioErrors}
                pick={(id) => {
                  if (id) onSelectEntity(id);
                }}
                edge={(e) => onSelectEntity(e.owner.id)}
                link={noopLink}
                create={noopCreate}
              />
            </div>
          ) : (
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
          )}
        </div>
      </div>

      <aside className="flex h-80 w-full shrink-0 flex-col border-t border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900 lg:h-full lg:w-[420px] lg:border-l lg:border-t-0">
        {hasHardwareIoReport && (
          <div className="flex border-b border-slate-200 px-2 pt-1.5 text-xs dark:border-slate-800">
            <button
              type="button"
              onClick={() => setAsideTab('inspector')}
              className={`border-b-2 px-3 py-1.5 font-medium transition ${
                asideTab === 'inspector'
                  ? 'border-cyan-500 text-cyan-600 dark:text-cyan-300'
                  : 'border-transparent text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200'
              }`}
            >
              ECU Inspector
            </button>
            <button
              type="button"
              onClick={() => setAsideTab('hardware_io')}
              className={`border-b-2 px-3 py-1.5 font-medium transition ${
                asideTab === 'hardware_io'
                  ? 'border-cyan-500 text-cyan-600 dark:text-cyan-300'
                  : 'border-transparent text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200'
              }`}
            >
              Hardware I/O Report
            </button>
          </div>
        )}

        <div className="min-h-0 flex-1 overflow-hidden">
          {asideTab === 'hardware_io' && payload.architecture_resources ? (
            <div className="explorer-studio-panel h-full overflow-y-auto p-3">
              <ResourceReports
                report={payload.architecture_resources}
                variant={payload.meta.variant ?? undefined}
                section="hardware_io"
              />
            </div>
          ) : (
            <PinoutInspector
              ecus={vp.ecus}
              links={vp.ethernet_links}
              ioAllocations={vp.io_allocations}
              isSchema12={isSchema12}
              harnesses={vp.harnesses ?? []}
              diffResult={diffResult}
              selectedEntityId={selectedEntityId}
              onSelectEntity={onSelectEntity}
            />
          )}
        </div>
      </aside>
    </div>
  );
}
