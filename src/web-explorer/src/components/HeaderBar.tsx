import {
  AlertTriangle,
  CheckCircle2,
  GitCompare,
  Layers,
  Moon,
  Search,
  Sun,
  XCircle,
} from 'lucide-react';
import type { DatasetMeta, DrcSummary, SnapshotMeta } from '../types/graph';

interface HeaderBarProps {
  datasets: DatasetMeta[];
  snapshots: SnapshotMeta[];
  activeDataset: string;
  activeRelease: string;
  activeVariant: string;
  compareSnapshotId: string | null;
  drcSummary: DrcSummary | null;
  theme: 'dark' | 'light';
  onDatasetChange: (dataset: string) => void;
  onReleaseChange: (release: string) => void;
  onVariantChange: (variant: string) => void;
  onCompareChange: (snapshotId: string | null) => void;
  onOpenSearch: () => void;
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
  theme,
  onDatasetChange,
  onReleaseChange,
  onVariantChange,
  onCompareChange,
  onOpenSearch,
  onToggleTheme,
}: HeaderBarProps) {
  const currentDatasetMeta = datasets.find((d) => d.id === activeDataset);
  const releases = currentDatasetMeta?.releases ?? [activeRelease];
  const variants = currentDatasetMeta?.variants ?? [activeVariant];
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
            ISO 42010 Static Portal &middot; Schema v2.0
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

        {/* DRC Status badge */}
        <div
          title={
            errorCount === 0 && warningCount === 0
              ? 'All automotive DRC checks passed'
              : `${errorCount} DRC errors, ${warningCount} warnings`
          }
          className={`flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs font-medium ${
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
        </div>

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
