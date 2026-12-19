import { useMemo } from 'react';
import { getDiffBadgeClasses, getHealthBarColor, getHealthTextColor } from '../lib/badgeStyles';
import { isNativeArchitectureSchema } from '../lib/schemaVersion';
import { ResourceReports } from '../studio/ResourceReports';
import type { DiffResult, GraphPayload } from '../types/graph';
import {
  ArchitectureCanvas,
  type CanvasEdgeInput,
  type CanvasNodeInput,
} from './ArchitectureCanvas';

interface PowerViewProps {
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

export function PowerView({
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
}: PowerViewProps) {
  const vp = payload.viewpoints.power;

  const canvasNodes: CanvasNodeInput[] = useMemo(() => {
    const map = new Map<string, CanvasNodeInput>();
    for (const n of vp.nodes) {
      let subtitle = n.id;
      let metaLine: string | undefined;
      if (n.kind === 'power_domain') {
        subtitle = `${n.supply_voltage_v ?? 12}V Domain`;
      } else if (n.kind === 'fuse_channel') {
        subtitle = `${n.rated_current_a ?? 0}A rated (${n.derated_limit_a ?? 0}A derated)`;
        metaLine = `Load ${n.total_load_a ?? 0}A (${n.utilization_pct ?? 0}%)${
          n.wake_capable ? ' · Wake' : ''
        }`;
      } else if (n.kind === 'ecu') {
        subtitle = n.ecu_type ?? 'ECU';
      }
      map.set(n.id, {
        id: n.id,
        kind: n.kind,
        name: n.name,
        subtitle,
        asil: n.asil,
        status: n.status,
        metaLine,
        diffStatus: diffResult?.statusById.get(n.id),
      });
    }
    if (basePayload && diffResult) {
      for (const baseNode of basePayload.viewpoints.power.nodes) {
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
    const edges: CanvasEdgeInput[] = vp.edges.map((e) => ({
      id: e.id,
      source: e.source,
      target: e.target,
      label: e.label,
      kind: e.kind,
      diffStatus:
        diffResult?.statusById.get(e.source) === 'added' ||
        diffResult?.statusById.get(e.target) === 'added'
          ? 'added'
          : undefined,
    }));
    if (basePayload && diffResult) {
      const existing = new Set(edges.map((e) => e.id));
      for (const be of basePayload.viewpoints.power.edges) {
        if (
          !existing.has(be.id) &&
          (diffResult.statusById.get(be.source) === 'removed' ||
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
  }, [vp.edges, basePayload, diffResult]);

  return (
    <div className="flex h-full min-h-0 flex-col lg:flex-row">
      {/* Hierarchical eFuse Power Tree */}
      {(canvasNodes.length > 0 || !(payload.v09_views?.bom?.line_items?.length)) && (
        <div className="min-h-[340px] flex-1">
          <ArchitectureCanvas
            snapshotId={snapshotId}
            viewpoint="power"
            nodes={canvasNodes}
            edges={canvasEdges}
            selectedEntityId={selectedEntityId}
            highlightedNodeIds={highlightedNodeIds}
            highlightedEdgeIds={highlightedEdgeIds}
            traceActive={traceActive}
            direction="TB"
            cacheTag={compareSnapshotId ? `diff:${compareSnapshotId}` : ''}
            onSelectNode={onSelectEntity}
          />
        </div>
      )}

      {/* Fuse Channel Current Budget / Operating-Mode Power Budget */}
      <aside
        className={`flex w-full shrink-0 flex-col border-t border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900 lg:h-full lg:border-t-0 ${
          canvasNodes.length === 0 && (payload.v09_views?.bom?.line_items?.length ?? 0) > 0
            ? 'h-full flex-1'
            : (payload.v09_views?.bom?.line_items?.length ?? 0) > 0
              ? 'h-80 lg:w-[640px] lg:border-l'
              : 'h-80 lg:w-[440px] lg:border-l'
        }`}
      >
        <div className="border-b border-slate-200 px-3 py-2.5 dark:border-slate-800">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-700 dark:text-slate-200">
            {isNativeArchitectureSchema(payload.meta.project_schema_version)
              ? `Power Architecture (${vp.power_domains.length} domains)`
              : `eFuse Current Budget (${vp.power_domains.length} domains)`}
          </h2>
          <p className="text-[11px] text-slate-500 dark:text-slate-400">
            {isNativeArchitectureSchema(payload.meta.project_schema_version)
              ? 'Operating-mode wattage budgets, redundancy & supply feeds'
              : 'Derated limits vs. ECU peak current draw'}
          </p>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto p-3">
          {payload.architecture_resources &&
            (Object.keys(payload.architecture_resources.power.modes).length > 0 ||
              (payload.v09_views?.bom?.line_items?.length ?? 0) > 0 ||
              (payload.architecture_resources.bom?.line_items?.length ?? 0) > 0) && (
              <div className="explorer-studio-panel overflow-x-auto rounded-lg border border-slate-200 bg-slate-50/70 p-3 dark:border-slate-800 dark:bg-slate-950/60">
                <ResourceReports
                  report={payload.architecture_resources}
                  bomOverride={payload.v09_views?.bom}
                  section="power"
                />
              </div>
            )}
          {vp.power_domains.map((domain) => {
            const domainDiff = diffResult?.statusById.get(domain.id);
            return (
            <div key={domain.id} className="space-y-2">
              <button
                type="button"
                onClick={() => onSelectEntity(domain.id)}
                className="flex w-full items-center justify-between gap-2 rounded-md bg-slate-100 px-2.5 py-1.5 text-left dark:bg-slate-800"
              >
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate text-xs font-semibold text-slate-900 dark:text-slate-100">
                    {domain.name}
                  </span>
                  {domainDiff && domainDiff !== 'unchanged' && (
                    <span
                      className={`shrink-0 rounded border px-1 py-0.5 font-mono text-[9px] font-bold uppercase ${getDiffBadgeClasses(
                        domainDiff,
                      )}`}
                    >
                      {domainDiff}
                    </span>
                  )}
                </div>
                <span className="shrink-0 font-mono text-[11px] text-cyan-600 dark:text-cyan-400">
                  {domain.supply_voltage_v}V &middot; {domain.channels.length} ch
                </span>
              </button>

              <div className="space-y-2">
                {domain.channels.map((ch) => {
                  const chDiff = diffResult?.statusById.get(ch.id);
                  return (
                  <div
                    key={ch.id}
                    role="button"
                    tabIndex={0}
                    onClick={() => onSelectEntity(ch.id)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onSelectEntity(ch.id);
                      }
                    }}
                    className={`cursor-pointer rounded-lg border p-2.5 transition ${
                      selectedEntityId === ch.id
                        ? 'border-cyan-500 bg-cyan-500/10'
                        : 'border-slate-200 bg-slate-50/70 hover:border-slate-300 dark:border-slate-800 dark:bg-slate-950/60 dark:hover:border-slate-700'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span className="truncate text-xs font-semibold text-slate-900 dark:text-slate-100">
                          {ch.name}
                        </span>
                        {chDiff && chDiff !== 'unchanged' && (
                          <span
                            className={`shrink-0 rounded border px-1 py-0.5 font-mono text-[9px] font-bold uppercase ${getDiffBadgeClasses(
                              chDiff,
                            )}`}
                          >
                            {chDiff}
                          </span>
                        )}
                      </div>
                      <span
                        className={`shrink-0 font-mono text-xs font-bold ${getHealthTextColor(
                          ch.status,
                        )}`}
                      >
                        {ch.total_load_a}A / {ch.derated_limit_a}A
                      </span>
                    </div>

                    <div className="mt-1 flex flex-wrap items-center gap-2 font-mono text-[10px] text-slate-500 dark:text-slate-400">
                      <span>Rated {ch.rated_current_a}A</span>
                      <span>Derate {Math.round(ch.derating_factor * 100)}%</span>
                      {ch.wire_gauge_mm2 != null && <span>{ch.wire_gauge_mm2} mm²</span>}
                      {ch.wake_capable && (
                        <span className="rounded bg-indigo-500/15 px-1 py-0.5 text-indigo-600 dark:text-indigo-300">
                          Wake
                        </span>
                      )}
                    </div>

                    <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800">
                      <div
                        className={`h-full rounded-full ${getHealthBarColor(ch.status)}`}
                        style={{ width: `${Math.min(100, ch.utilization_pct ?? 0)}%` }}
                      />
                    </div>

                    {ch.consumers.length > 0 && (
                      <div className="mt-1.5 flex flex-wrap gap-1">
                        {ch.consumers.map((c) => (
                          <button
                            key={`${c.ecu_id}:${c.feed_kind ?? 'primary'}`}
                            type="button"
                            onClick={(ev) => {
                              ev.stopPropagation();
                              onSelectEntity(c.ecu_id);
                            }}
                            className="inline-flex items-center gap-1 rounded bg-slate-200/70 px-1.5 py-0.5 font-mono text-[10px] text-slate-700 hover:bg-cyan-500/20 dark:bg-slate-800 dark:text-slate-300"
                          >
                            <span>
                              {c.ecu_name} ({c.max_current_a}A)
                            </span>
                            {c.feed_kind === 'redundant' && (
                              <span className="rounded bg-emerald-500/20 px-1 py-0.5 text-[9px] font-semibold text-emerald-700 dark:text-emerald-300">
                                Redundant
                              </span>
                            )}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                  );
                })}
              </div>
            </div>
            );
          })}
        </div>
      </aside>
    </div>
  );
}
