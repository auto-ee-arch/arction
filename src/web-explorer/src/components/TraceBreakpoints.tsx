// Direct-link vs end-to-end requirement coverage and end-to-end breakpoints (ADR 0042, ARC01).
// Shared by Studio (Requirements, Traceability) and the Web Explorer traceability matrix.
import { AlertTriangle, ArrowRight, CheckCircle2 } from 'lucide-react';
import type { CoverageRatio, TraceGap, TraceHop } from '../types/architecture14';

export const hopLabels: Record<TraceHop, string> = {
  direct_link: 'Direct link',
  implementation: 'Implementation',
  deployment: 'Deployment',
  binding: 'Communication binding',
  child_requirement: 'Child requirement',
};

export function percentText(ratio: CoverageRatio) {
  if (ratio.percent === null || ratio.percent === undefined) return '—';
  return `${Math.round(ratio.percent * 10) / 10}%`;
}

/** Group gaps by requirement ID, preserving order. */
export function gapsByRequirement(gaps: TraceGap[] | undefined) {
  const out = new Map<string, TraceGap[]>();
  for (const gap of gaps ?? []) {
    const list = out.get(gap.requirement_id) ?? [];
    list.push(gap);
    out.set(gap.requirement_id, list);
  }
  return out;
}

export function CoverageSplit({
  direct, endToEnd, compact = false, className = '',
}: {
  direct?: CoverageRatio;
  endToEnd?: CoverageRatio;
  compact?: boolean;
  className?: string;
}) {
  if (!direct && !endToEnd) return null;
  const chip = (label: string, title: string, ratio: CoverageRatio | undefined, tone: string) =>
    ratio && (
      <span
        title={title}
        aria-label={`${label} ${ratio.covered}/${ratio.total}`}
        className={`inline-flex items-center gap-1 rounded px-2 py-0.5 font-mono text-[11px] ${
          ratio.covered < ratio.total
            ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
            : tone
        }`}
      >
        <span className="font-sans font-semibold">{label}</span>
        {ratio.covered}/{ratio.total}
        {!compact && <span className="opacity-80">({percentText(ratio)})</span>}
      </span>
    );
  return (
    <span className={`inline-flex flex-wrap items-center gap-1.5 ${className}`}>
      {chip(
        'Direct links',
        'Requirements linked to at least one design object (own or via child requirements).',
        direct,
        'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
      )}
      {chip(
        'End-to-end',
        'Requirements whose realization path is complete: function, component, deployment and communication bindings.',
        endToEnd,
        'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
      )}
    </span>
  );
}

/** The exact broken hops of one requirement's realization path. */
export function BreakpointList({
  gaps, onNavigate, canNavigate = () => true, limit, className = '',
}: {
  gaps: TraceGap[];
  onNavigate?: (id: string) => void;
  canNavigate?: (id: string) => boolean;
  limit?: number;
  className?: string;
}) {
  if (!gaps.length) {
    return (
      <p className={`inline-flex items-center gap-1 text-[11px] text-emerald-600 dark:text-emerald-400 ${className}`}>
        <CheckCircle2 className="h-3 w-3" /> End-to-end trace complete
      </p>
    );
  }
  const shown = limit ? gaps.slice(0, limit) : gaps;
  return (
    <ul aria-label="End-to-end breakpoints" className={`space-y-1 ${className}`}>
      {shown.map((gap, i) => {
        const navigable = !!onNavigate && canNavigate(gap.entity_id);
        return (
          <li key={`${gap.hop}:${gap.entity_id}:${i}`}>
            <button
              type="button"
              disabled={!navigable}
              onClick={() => onNavigate?.(gap.entity_id)}
              title={gap.path.join(' → ')}
              className="flex w-full items-start gap-1.5 rounded border border-amber-500/30 bg-amber-500/10 px-1.5 py-1 text-left text-[11px] hover:bg-amber-500/20 disabled:cursor-default disabled:hover:bg-amber-500/10"
            >
              <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0 text-amber-500" />
              <span className="min-w-0 flex-1">
                <span className="block font-semibold text-amber-800 dark:text-amber-200">
                  {hopLabels[gap.hop] ?? gap.hop} missing
                </span>
                <span className="block text-slate-700 dark:text-slate-200">{gap.message}</span>
                {gap.path.length > 1 && (
                  <span className="block truncate font-mono text-[10px] text-slate-500">
                    {gap.path.join(' → ')}
                  </span>
                )}
              </span>
              {navigable && <ArrowRight className="mt-0.5 h-3 w-3 shrink-0 text-slate-400" />}
            </button>
          </li>
        );
      })}
      {limit && gaps.length > limit && (
        <li className="text-[10px] text-slate-500">+{gaps.length - limit} more breakpoints</li>
      )}
    </ul>
  );
}
