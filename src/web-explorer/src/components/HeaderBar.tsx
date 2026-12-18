import {
  AlertTriangle,
  CheckCircle2,
  CheckSquare,
  GitCompare,
  Layers,
  Moon,
  Search,
  Sun,
  XCircle,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { WEB_EXPLORER_VERSION } from '../lib/schemaVersion';
import type { DatasetMeta, DrcSummary, SnapshotMeta } from '../types/graph';

interface HeaderBarProps {
  datasets: DatasetMeta[];
  snapshots: SnapshotMeta[];
  activeDataset: string;
  activeRelease: string;
  activeVariant: string;
  compareSnapshotId: string | null;
  drcSummary: DrcSummary | null;
  schemaVersion?: string;
  projectSchemaVersion?: string;
  theme: 'dark' | 'light';
  onDatasetChange: (dataset: string) => void;
  onReleaseChange: (release: string) => void;
  onVariantChange: (variant: string) => void;
  onCompareChange: (snapshotId: string | null) => void;
  onOpenSearch: () => void;
  onOpenTraceability: () => void;
  onOpenOverview?: () => void;
  onToggleTheme: () => void;
}

export function HeaderBar({
  datasets,
  snapshots,
  activeDataset,
  activeRelease,
  activeVariant,
  compareSnapshotId,
  drcSummary,
  schemaVersion,
  projectSchemaVersion,
  theme,
  onDatasetChange,
  onReleaseChange,
  onVariantChange,
  onCompareChange,
  onOpenSearch,
  onOpenTraceability,
  onOpenOverview,
  onToggleTheme,
}: HeaderBarProps) {
  const [drcOpen, setDrcOpen] = useState(false);
  const drcPopoverRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!drcOpen) {
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setDrcOpen(false);
      }
    };
    const onMouseDown = (e: MouseEvent) => {
      if (drcPopoverRef.current && !drcPopoverRef.current.contains(e.target as Node)) {
        setDrcOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    document.addEventListener('mousedown', onMouseDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('mousedown', onMouseDown);
    };
  }, [drcOpen]);
  const currentDatasetMeta = datasets.find((d) => d.id === activeDataset);
  const releases = currentDatasetMeta?.releases ?? [activeRelease];
  const releaseVariants = Array.from(
    new Set(
      snapshots
        .filter((s) => s.dataset === activeDataset && s.release === activeRelease)
        .map((s) => s.variant),
    ),
  );
  const variants =
    releaseVariants.length > 0 ? releaseVariants : (currentDatasetMeta?.variants ?? [activeVariant]);
  const currentSnapshotId = `${activeDataset}:${activeRelease}:${activeVariant}`;

  const comparableSnapshots = snapshots.filter((s) => s.id !== currentSnapshotId);

  const errorCount = drcSummary?.error_count ?? 0;
  const warningCount = drcSummary?.warning_count ?? 0;

  return (
    <header className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 bg-white px-4 py-2.5 dark:border-slate-800 dark:bg-slate-900">
      <div className="flex items-center gap-3">
        <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-cyan-500/15 text-cyan-600 ring-1 ring-cyan-500/30 dark:text-cyan-400">
          <Layers className="h-4 w-4" />
        </div>
        <div>
          <h1 className="text-sm font-semibold tracking-tight text-slate-900 dark:text-slate-100">
            Arction Architecture Explorer
          </h1>
          <p className="text-[11px] text-slate-500 dark:text-slate-400">
            ISO 42010 Static Portal v{WEB_EXPLORER_VERSION}
            {projectSchemaVersion ? ` · Project ${projectSchemaVersion}` : ''} &middot; Schema v
            {schemaVersion ?? '2.1'}
          </p>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {/* Dataset selector */}
        <label className="flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-400">
          <span className="hidden sm:inline">Dataset</span>
          <select
            aria-label="Dataset"
            value={activeDataset}
            onChange={(e) => onDatasetChange(e.target.value)}
            className="rounded-md border border-slate-300 bg-slate-50 px-2 py-1 text-xs font-medium text-slate-900 focus:border-cyan-500 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
          >
            {datasets.map((ds) => (
              <option key={ds.id} value={ds.id}>
                {ds.label}
              </option>
            ))}
          </select>
        </label>

        {/* Release selector */}
        <label className="flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-400">
          <span className="hidden sm:inline">Release</span>
          <select
            aria-label="Release"
            value={activeRelease}
            onChange={(e) => onReleaseChange(e.target.value)}
            className="rounded-md border border-slate-300 bg-slate-50 px-2 py-1 font-mono text-xs text-slate-900 focus:border-cyan-500 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
          >
            {releases.map((rel) => (
              <option key={rel} value={rel}>
                {rel}
              </option>
            ))}
          </select>
        </label>

        {/* Variant selector */}
        <label className="flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-400">
          <span className="hidden sm:inline">Variant</span>
          <select
            aria-label="Variant"
            value={activeVariant}
            onChange={(e) => onVariantChange(e.target.value)}
            className="rounded-md border border-slate-300 bg-slate-50 px-2 py-1 font-mono text-xs text-slate-900 focus:border-cyan-500 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
          >
            {variants.map((v) => (
              <option key={v} value={v}>
                {v}
              </option>
            ))}
          </select>
        </label>

        {/* Diff baseline selector */}
        <label className="flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-400">
          <GitCompare className="h-3.5 w-3.5 text-amber-500" />
          <span className="hidden md:inline">Compare</span>
          <select
            aria-label="Compare baseline"
            value={compareSnapshotId ?? ''}
            onChange={(e) => onCompareChange(e.target.value || null)}
            className="rounded-md border border-slate-300 bg-slate-50 px-2 py-1 font-mono text-xs text-slate-900 focus:border-cyan-500 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
          >
            <option value="">None (Live View)</option>
            {comparableSnapshots.map((snap) => (
              <option key={snap.id} value={snap.id}>
                {snap.dataset === activeDataset
                  ? `${snap.release} / ${snap.variant}`
                  : `${snap.dataset_label} (${snap.variant})`}
              </option>
            ))}
          </select>
        </label>

        {/* DRC Status badge with findings popover */}
        <div ref={drcPopoverRef} className="relative">
          <button
            type="button"
            onClick={() => setDrcOpen((prev) => !prev)}
            aria-expanded={drcOpen}
            title={
              errorCount === 0 && warningCount === 0
                ? 'All automotive DRC checks passed'
                : `${errorCount} DRC errors, ${warningCount} warnings (click to inspect)`
            }
            className={`flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs font-medium transition ${
              errorCount > 0
                ? 'border-rose-500/40 bg-rose-500/10 text-rose-600 dark:text-rose-300'
                : warningCount > 0
                  ? 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300'
                  : 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
            }`}
          >
            {errorCount > 0 ? (
              <XCircle className="h-3.5 w-3.5" />
            ) : warningCount > 0 ? (
              <AlertTriangle className="h-3.5 w-3.5" />
            ) : (
              <CheckCircle2 className="h-3.5 w-3.5" />
            )}
            <span>
              {errorCount} Errors / {warningCount} Warnings
            </span>
          </button>

          {drcOpen && (
            <div className="absolute right-0 top-full z-40 mt-1.5 w-96 max-w-[90vw] rounded-lg border border-slate-200 bg-white p-3 shadow-xl dark:border-slate-700 dark:bg-slate-900">
              <div className="mb-2 flex items-center justify-between border-b border-slate-200 pb-1.5 dark:border-slate-800">
                <span className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                  Automotive DRC Findings ({drcSummary?.findings.length ?? 0})
                </span>
                <div className="flex items-center gap-2">
                  {onOpenOverview && (
                    <button
                      type="button"
                      onClick={() => {
                        setDrcOpen(false);
                        onOpenOverview();
                      }}
                      className="text-[11px] font-medium text-cyan-600 hover:underline dark:text-cyan-400"
                    >
                      Overview
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setDrcOpen(false)}
                    className="text-[11px] text-slate-500 hover:text-slate-800 dark:hover:text-slate-200"
                  >
                    Close
                  </button>
                </div>
              </div>
              {!drcSummary || drcSummary.findings.length === 0 ? (
                <p className="text-xs text-emerald-600 dark:text-emerald-400">
                  All automotive DRC rules passed with 0 findings.
                </p>
              ) : (
                <ul className="max-h-72 space-y-2 overflow-y-auto text-xs">
                  {drcSummary.findings.map((f, idx) => (
                    <li
                      key={`${f.rule_id}-${f.entity_id ?? idx}-${idx}`}
                      className="rounded border border-slate-200 bg-slate-50 p-2 dark:border-slate-800 dark:bg-slate-950"
                    >
                      <div className="flex items-center justify-between gap-2 font-mono text-[10px]">
                        <span
                          className={
                            f.severity.toUpperCase() === 'ERROR'
                              ? 'font-bold text-rose-600 dark:text-rose-400'
                              : 'font-bold text-amber-600 dark:text-amber-400'
                          }
                        >
                          [{f.severity.toUpperCase()}] {f.rule_id}
                        </span>
                        {f.location && (
                          <span className="truncate text-slate-500">{f.location}</span>
                        )}
                      </div>
                      <p className="mt-0.5 text-[11px] text-slate-700 dark:text-slate-300">
                        {f.message}
                      </p>
                      {f.hint && (
                        <p className="mt-0.5 text-[10px] text-slate-500">Hint: {f.hint}</p>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>

        {/* Traceability Matrix trigger */}
        <button
          type="button"
          onClick={onOpenTraceability}
          className="flex items-center gap-1.5 rounded-md border border-slate-300 bg-slate-50 px-2.5 py-1 text-xs font-medium text-slate-700 transition hover:border-cyan-500 hover:text-cyan-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:border-cyan-400 dark:hover:text-cyan-300"
        >
          <CheckSquare className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">Traceability</span>
        </button>

        {/* Search trigger */}
        <button
          type="button"
          onClick={onOpenSearch}
          className="flex items-center gap-2 rounded-md border border-slate-300 bg-slate-50 px-2.5 py-1 text-xs font-medium text-slate-700 transition hover:border-cyan-500 hover:text-cyan-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:border-cyan-400 dark:hover:text-cyan-300"
        >
          <Search className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">Search</span>
          <kbd className="rounded bg-slate-200 px-1 py-0.5 font-mono text-[10px] text-slate-600 dark:bg-slate-700 dark:text-slate-300">
            Ctrl+K
          </kbd>
        </button>

        {/* Theme toggle */}
        <button
          type="button"
          onClick={onToggleTheme}
          aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
          className="rounded-md border border-slate-300 bg-slate-50 p-1.5 text-slate-700 transition hover:border-cyan-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
        >
          {theme === 'dark' ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
        </button>
      </div>
    </header>
  );
}
