import { ChevronDown, ChevronUp, GitCompare, X } from 'lucide-react';
import { useState } from 'react';
import type { DiffResult, GraphPayload } from '../types/graph';

interface DiffSummaryPanelProps {
  diffResult: DiffResult;
  baseLabel: string;
  headLabel: string;
  payload: GraphPayload;
  basePayload: GraphPayload;
  onFocusEntity: (entityId: string) => void;
  onClearDiff: () => void;
}

export function DiffSummaryPanel({
  diffResult,
  baseLabel,
  headLabel,
  payload,
  basePayload,
  onFocusEntity,
  onClearDiff,
}: DiffSummaryPanelProps) {
  const [expanded, setExpanded] = useState(false);

  const changedBusDeltas = diffResult.busLoadDeltas.filter(
    (b) => Math.abs(b.deltaPct) > 0.0001 || b.basePct !== b.headPct,
  );

  return (
    <section
      aria-label="Variant and Release Diff Summary"
      className="border-b border-amber-500/30 bg-amber-500/5 px-4 py-2"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="inline-flex items-center gap-1.5 font-semibold text-amber-700 dark:text-amber-300">
            <GitCompare className="h-3.5 w-3.5" />
            Diff: <span className="font-mono">{baseLabel}</span> &rarr;{' '}
            <span className="font-mono">{headLabel}</span>
          </span>

          <span className="rounded border border-emerald-500/40 bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
            +{diffResult.addedIds.length} Added
          </span>
          <span className="rounded border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-amber-700 dark:text-amber-300">
            ~{diffResult.modifiedIds.length} Modified
          </span>
          <span className="rounded border border-rose-500/40 bg-rose-500/15 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-rose-700 dark:text-rose-300">
            -{diffResult.removedIds.length} Removed
          </span>
          <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
            {diffResult.unchangedCount} unchanged
          </span>

          {changedBusDeltas.map((b) => (
            <span
              key={b.busId}
              className="rounded bg-slate-200/70 px-1.5 py-0.5 font-mono text-[10px] text-slate-700 dark:bg-slate-800 dark:text-slate-300"
            >
              {b.busName}: {b.basePct.toFixed(2)}% &rarr; {b.headPct.toFixed(2)}% (
              {b.deltaPct >= 0 ? `+${b.deltaPct.toFixed(2)}%` : `${b.deltaPct.toFixed(2)}%`})
            </span>
          ))}
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            className="inline-flex items-center gap-1 rounded border border-slate-300 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
          >
            {expanded ? (
              <>
                <ChevronUp className="h-3 w-3" /> Hide Changes
              </>
            ) : (
              <>
                <ChevronDown className="h-3 w-3" /> Inspect Changes
              </>
            )}
          </button>
          <button
            type="button"
            onClick={onClearDiff}
            aria-label="Exit diff mode"
            className="rounded p-1 text-slate-500 hover:bg-slate-200/70 dark:hover:bg-slate-800"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {expanded && (
        <div className="mt-2.5 grid max-h-56 gap-3 overflow-y-auto border-t border-amber-500/20 pt-2.5 md:grid-cols-3">
          {/* Added */}
          <div>
            <div className="mb-1 text-[10px] font-semibold uppercase text-emerald-600 dark:text-emerald-400">
              Added ({diffResult.addedIds.length})
            </div>
            <div className="flex flex-wrap gap-1">
              {diffResult.addedIds.slice(0, 60).map((id) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => onFocusEntity(id)}
                  title={payload.entities[id]?.name ?? id}
                  className="rounded border border-emerald-500/40 bg-emerald-500/10 px-1.5 py-0.5 font-mono text-[10px] text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300"
                >
                  +{id}
                </button>
              ))}
              {diffResult.addedIds.length > 60 && (
                <span className="self-center font-mono text-[10px] text-emerald-600 dark:text-emerald-400">
                  +{diffResult.addedIds.length - 60} more
                </span>
              )}
            </div>
          </div>

          {/* Modified */}
          <div>
            <div className="mb-1 text-[10px] font-semibold uppercase text-amber-600 dark:text-amber-400">
              Modified ({diffResult.modifiedIds.length})
            </div>
            <div className="flex flex-wrap gap-1">
              {diffResult.modifiedIds.slice(0, 60).map((id) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => onFocusEntity(id)}
                  title={payload.entities[id]?.name ?? id}
                  className="rounded border border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[10px] text-amber-700 hover:bg-amber-500/20 dark:text-amber-300"
                >
                  ~{id}
                </button>
              ))}
              {diffResult.modifiedIds.length > 60 && (
                <span className="self-center font-mono text-[10px] text-amber-600 dark:text-amber-400">
                  +{diffResult.modifiedIds.length - 60} more
                </span>
              )}
            </div>
          </div>

          {/* Removed */}
          <div>
            <div className="mb-1 text-[10px] font-semibold uppercase text-rose-600 dark:text-rose-400">
              Removed ({diffResult.removedIds.length})
            </div>
            <div className="flex flex-wrap gap-1">
              {diffResult.removedIds.slice(0, 60).map((id) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => onFocusEntity(id)}
                  title={basePayload.entities[id]?.name ?? id}
                  className="rounded border border-rose-500/40 bg-rose-500/10 px-1.5 py-0.5 font-mono text-[10px] text-rose-700 hover:bg-rose-500/20 dark:text-rose-300"
                >
                  -{id}
                </button>
              ))}
              {diffResult.removedIds.length > 60 && (
                <span className="self-center font-mono text-[10px] text-rose-600 dark:text-rose-400">
                  +{diffResult.removedIds.length - 60} more
                </span>
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
