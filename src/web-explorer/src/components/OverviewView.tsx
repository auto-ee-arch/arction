import { useMemo } from 'react';
import { CheckCircle2, Cpu, Layers, ShieldCheck, Zap } from 'lucide-react';
import { buildOverviewRowsFromPayload, mapStudioViewToExplorer } from '../lib/studioAdapters';
import { ArchitectureOverview } from '../studio/ArchitectureOverview';
import type { View } from '../studio/model';
import type { GraphPayload, ViewpointId } from '../types/graph';

interface OverviewViewProps {
  payload: GraphPayload;
  onNavigateViewpoint: (viewpoint: ViewpointId) => void;
  onOpenTraceability: () => void;
  onJumpToEntity: (entityId: string) => void;
}

const statusTone = (status?: string) => {
  switch (status) {
    case 'passed':
      return 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300';
    case 'failed':
    case 'blocked':
      return 'border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300';
    case 'not_applicable':
      return 'border-slate-300 bg-slate-100 text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-400';
    default:
      return 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300';
  }
};

export function OverviewView({
  payload,
  onNavigateViewpoint,
  onOpenTraceability,
  onJumpToEntity,
}: OverviewViewProps) {
  const rows = useMemo(() => buildOverviewRowsFromPayload(payload), [payload]);

  const handleStudioNavigate = (view: View) => {
    const target = mapStudioViewToExplorer(view);
    if (target === 'traceability') {
      onOpenTraceability();
      return;
    }
    onNavigateViewpoint(target);
  };

  const powerStatus = payload.architecture_resources?.power.status;
  const ioStatus = payload.architecture_resources?.hardware_io.status;
  const ethCount = Object.keys(payload.network_analysis ?? {}).length;

  return (
    <div className="h-full overflow-y-auto bg-[var(--arction-bg)]">
      <div className="mx-auto max-w-6xl space-y-4 p-4 sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-800 dark:bg-slate-900">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <Layers className="h-4 w-4 text-cyan-500" />
              <span className="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                Read-Only Studio Overview
              </span>
              {payload.meta.project_schema_version && (
                <span className="rounded-full border border-cyan-500/30 bg-cyan-500/10 px-2 py-0.5 font-mono text-[10px] font-semibold text-cyan-700 dark:text-cyan-300">
                  Schema {payload.meta.project_schema_version}
                </span>
              )}
              {payload.meta.design_scope && (
                <span className="rounded-full border border-slate-300 bg-slate-100 px-2 py-0.5 font-mono text-[10px] text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300">
                  {payload.meta.design_scope}
                </span>
              )}
            </div>
            {payload.meta.description && (
              <p className="text-xs text-slate-600 dark:text-slate-300">
                {payload.meta.description}
              </p>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2 text-[11px] font-medium">
            <button
              type="button"
              onClick={() => onNavigateViewpoint('physical')}
              className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 transition hover:opacity-85 ${statusTone(
                ioStatus,
              )}`}
            >
              <Cpu className="h-3.5 w-3.5" />
              <span>Hardware I/O: {ioStatus ?? 'n/a'}</span>
            </button>
            <button
              type="button"
              onClick={() => onNavigateViewpoint('power')}
              className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 transition hover:opacity-85 ${statusTone(
                powerStatus,
              )}`}
            >
              <Zap className="h-3.5 w-3.5" />
              <span>Power: {powerStatus ?? 'n/a'}</span>
            </button>
            {ethCount > 0 && (
              <button
                type="button"
                onClick={() => onNavigateViewpoint('network')}
                className="inline-flex items-center gap-1.5 rounded-md border border-cyan-500/30 bg-cyan-500/10 px-2.5 py-1 text-cyan-700 transition hover:opacity-85 dark:text-cyan-300"
              >
                <ShieldCheck className="h-3.5 w-3.5" />
                <span>Ethernet Analysis ({ethCount})</span>
              </button>
            )}
            <button
              type="button"
              onClick={onOpenTraceability}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-slate-50 px-2.5 py-1 text-slate-700 transition hover:border-cyan-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
            >
              <CheckCircle2 className="h-3.5 w-3.5 text-cyan-500" />
              <span>Traceability Matrix</span>
            </button>
          </div>
        </div>

        <div className="explorer-studio-panel overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm dark:border-slate-800 dark:bg-slate-900">
          <ArchitectureOverview
            rows={rows}
            project={payload.meta.project_name}
            schema={payload.meta.project_schema_version ?? payload.meta.schema_version}
            variant={payload.meta.variant ?? 'All variants'}
            architectureScope={payload.meta.architecture_scope}
            errorCount={payload.drc_summary?.error_count}
            coverage={payload.readiness?.coverage}
            release_blockers={payload.readiness?.release_blockers}
            healthSummary={payload.health_summary}
            onNavigate={handleStudioNavigate}
            onSelect={onJumpToEntity}
          />
        </div>
      </div>
    </div>
  );
}
