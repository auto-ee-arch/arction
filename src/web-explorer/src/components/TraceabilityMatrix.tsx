import { CheckSquare, X } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { getAsilBadgeClasses } from '../lib/badgeStyles';
import type { GraphPayload } from '../types/graph';
import { BreakpointList, CoverageSplit, gapsByRequirement } from './TraceBreakpoints';

interface TraceabilityMatrixProps {
  payload: GraphPayload;
  onClose: () => void;
  onJumpToEntity: (entityId: string) => void;
}

const PAGE_SIZE = 50;

export function TraceabilityMatrix({
  payload,
  onClose,
  onJumpToEntity,
}: TraceabilityMatrixProps) {
  const rows = payload.traceability.requirements_matrix ?? [];
  const coverage = payload.traceability.coverage;
  const archTrace = payload.architecture_views?.traceability;
  const governance = payload.architecture_views?.requirement_governance?.requirements;
  const directCoverage = coverage?.direct_link_coverage ?? archTrace?.direct_link_coverage;
  const e2eCoverage = coverage?.end_to_end_trace_coverage ?? archTrace?.end_to_end_trace_coverage;
  const gapIndex = useMemo(() => gapsByRequirement(archTrace?.gaps), [archTrace]);
  const hasEndToEnd = !!archTrace;

  const [query, setQuery] = useState('');
  const [asilFilter, setAsilFilter] = useState('ALL');
  const [gapsOnly, setGapsOnly] = useState(false);
  const [breakpointsOnly, setBreakpointsOnly] = useState(false);
  const [orphansOnly, setOrphansOnly] = useState(false);
  const [page, setPage] = useState(1);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return rows.filter((r) => {
      if (asilFilter !== 'ALL' && r.asil !== asilFilter) {
        return false;
      }
      if (orphansOnly && !governance?.[r.req_id]?.orphan) return false;
      if (gapsOnly && r.elements.length > 0) {
        return false;
      }
      if (breakpointsOnly && archTrace?.requirements[r.req_id]?.end_to_end !== false) {
        return false;
      }
      if (q) {
        const relIds = r.relations
          ? Object.values(r.relations).flat().join(' ')
          : '';
        const hay = `${r.req_id} ${r.title} ${r.elements.join(' ')} ${relIds} ${r.artifacts.join(' ')}`.toLowerCase();
        if (!hay.includes(q)) {
          return false;
        }
      }
      return true;
    });
  }, [rows, query, asilFilter, gapsOnly, breakpointsOnly, archTrace, orphansOnly, governance]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pageRows = filtered.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="ASPICE Traceability Matrix"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/70 p-4 backdrop-blur-sm"
    >
      <div className="flex max-h-[90vh] w-full max-w-6xl flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-2xl dark:border-slate-700 dark:bg-slate-900">
        <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3 dark:border-slate-800">
          <div className="flex items-center gap-2">
            <CheckSquare className="h-4 w-4 text-cyan-500" />
            <h2 className="text-sm font-semibold">
              ASPICE SYS.3 / ISO 26262 Traceability Matrix
            </h2>
            {coverage && (
              <span className="rounded bg-emerald-500/15 px-2 py-0.5 font-mono text-[11px] text-emerald-600 dark:text-emerald-400">
                Reqs {coverage.linked_requirements}/{coverage.total_requirements} · Elements{' '}
                {coverage.traced_elements}/{coverage.total_elements}
              </span>
            )}
            <CoverageSplit direct={directCoverage} endToEnd={e2eCoverage} />
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close Traceability Matrix"
            className="rounded p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:hover:bg-slate-800 dark:hover:text-slate-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2 border-b border-slate-200 px-4 py-2 text-xs dark:border-slate-800">
          <input
            type="search"
            aria-label="Search requirements"
            placeholder="Search REQ ID, title, element, artifact…"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setPage(1);
            }}
            className="w-64 rounded border border-slate-300 bg-slate-50 px-2 py-1 text-xs dark:border-slate-700 dark:bg-slate-800"
          />
          <select
            aria-label="Filter requirements by ASIL"
            value={asilFilter}
            onChange={(e) => {
              setAsilFilter(e.target.value);
              setPage(1);
            }}
            className="rounded border border-slate-300 bg-slate-50 px-2 py-1 text-xs dark:border-slate-700 dark:bg-slate-800"
          >
            <option value="ALL">All ASIL</option>
            <option value="ASIL_D">ASIL_D</option>
            <option value="ASIL_C">ASIL_C</option>
            <option value="ASIL_B">ASIL_B</option>
            <option value="ASIL_A">ASIL_A</option>
            <option value="QM">QM</option>
          </select>
          <label className="flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-300">
            <input
              type="checkbox"
              checked={gapsOnly}
              onChange={(e) => {
                setGapsOnly(e.target.checked);
                setPage(1);
              }}
            />
            <span>Coverage gaps only</span>
          </label>
          {hasEndToEnd && (
            <label className="flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-300">
              <input
                type="checkbox"
                checked={breakpointsOnly}
                onChange={(e) => {
                  setBreakpointsOnly(e.target.checked);
                  setPage(1);
                }}
              />
              <span>End-to-end breakpoints only</span>
            </label>
          )}
          {governance && (
            <label className="flex items-center gap-1.5 text-xs">
              <input type="checkbox" checked={orphansOnly}
                onChange={e => { setOrphansOnly(e.target.checked); setPage(1); }} />
              Orphans only
            </label>
          )}
          {archTrace?.gaps_truncated && (
            <span className="text-[11px] text-amber-600 dark:text-amber-400">
              Showing the first {archTrace.gaps.length} of {archTrace.gap_count} breakpoints.
            </span>
          )}
        </div>

        <div className="min-h-0 flex-1 overflow-auto p-4">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-slate-200 text-[11px] text-slate-500 dark:border-slate-800">
              <tr>
                <th className="py-1.5 pr-3">Requirement</th>
                <th className="py-1.5 pr-3">ASIL</th>
                <th className="py-1.5 pr-3">Status</th>
                <th className="py-1.5 pr-3">Architecture Elements</th>
                {hasEndToEnd && <th className="py-1.5 pr-3">End-to-End Trace</th>}
                <th className="py-1.5 pr-3">Compiled Artifacts</th>
                <th className="py-1.5">FMEA Rows</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800/60">
              {pageRows.map((r) => (
                <tr key={r.req_id}>
                  <td className="py-2 pr-3 align-top">
                    <div className="font-mono font-semibold">{r.req_id}</div>
                    <div className="text-[11px] text-slate-500">{r.title}</div>
                    {governance?.[r.req_id]?.suspect_review && (
                      <span className="mt-1 inline-block rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700 dark:text-amber-300">
                        SUSPECT
                      </span>
                    )}
                    {governance?.[r.req_id]?.orphan && (
                      <span className="ml-1 mt-1 inline-block rounded bg-slate-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-slate-600 dark:text-slate-300">
                        ORPHAN
                      </span>
                    )}
                  </td>
                  <td className="py-2 pr-3 align-top">
                    <span className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${getAsilBadgeClasses(r.asil)}`}>
                      {r.asil}
                    </span>
                  </td>
                  <td className="py-2 pr-3 align-top font-mono text-[11px]">{r.status}</td>
                  <td className="py-2 pr-3 align-top">
                    {r.elements.length === 0 ? (
                      <span className="rounded bg-rose-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-rose-500">
                        UNLINKED GAP
                      </span>
                    ) : (
                      <div className="space-y-1.5">
                        <div className="flex flex-wrap gap-1">
                          {r.elements.slice(0, 8).map((eid) => (
                            <button
                              key={eid}
                              type="button"
                              onClick={() => {
                                onJumpToEntity(eid);
                                onClose();
                              }}
                              className="rounded bg-cyan-500/10 px-1.5 py-0.5 font-mono text-[10px] text-cyan-600 hover:underline dark:text-cyan-400"
                            >
                              {eid}
                            </button>
                          ))}
                          {r.elements.length > 8 && (
                            <span className="text-[10px] text-slate-500">
                              +{r.elements.length - 8} more
                            </span>
                          )}
                        </div>
                        {r.relations && (
                          <div className="flex flex-wrap gap-1 text-[10px]">
                            {(
                              [
                                ['parents', 'Parent', 'bg-slate-200/80 text-slate-700 dark:bg-slate-800 dark:text-slate-300'],
                                ['children', 'Child', 'bg-slate-200/80 text-slate-700 dark:bg-slate-800 dark:text-slate-300'],
                                ['derived', 'Derived', 'bg-indigo-500/15 text-indigo-700 dark:text-indigo-300'],
                                ['deployment', 'Deploy', 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'],
                                ['communication', 'Comm', 'bg-amber-500/15 text-amber-700 dark:text-amber-300'],
                              ] as const
                            ).map(([key, label, cls]) => {
                              const ids = r.relations?.[key] ?? [];
                              if (!ids.length) return null;
                              return (
                                <span
                                  key={key}
                                  className={`inline-flex flex-wrap items-center gap-1 rounded px-1.5 py-0.5 ${cls}`}
                                >
                                  <span className="font-semibold">{label}:</span>
                                  {ids.slice(0, 4).map((id) => (
                                    <button
                                      key={id}
                                      type="button"
                                      onClick={() => {
                                        onJumpToEntity(id);
                                        onClose();
                                      }}
                                      className="font-mono hover:underline"
                                    >
                                      {id}
                                    </button>
                                  ))}
                                  {ids.length > 4 && <span>+{ids.length - 4}</span>}
                                </span>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    )}
                  </td>
                  {hasEndToEnd && (
                    <td className="w-72 py-2 pr-3 align-top">
                      {archTrace?.requirements[r.req_id]?.end_to_end === false &&
                        !gapIndex.has(r.req_id) ? (
                        <span className="text-xs text-amber-500">Incomplete trace · details omitted from this export</span>
                      ) : archTrace?.requirements[r.req_id] ? (
                        <BreakpointList
                          gaps={gapIndex.get(r.req_id) ?? []}
                          onNavigate={(id) => {
                            onJumpToEntity(id);
                            onClose();
                          }}
                        />
                      ) : (
                        <span className="text-[10px] text-slate-500">Not analyzed</span>
                      )}
                    </td>
                  )}
                  <td className="py-2 pr-3 align-top font-mono text-[10px] text-slate-500">
                    {r.artifacts.slice(0, 5).join(', ')}
                    {r.artifacts.length > 5 ? ` (+${r.artifacts.length - 5})` : ''}
                  </td>
                  <td className="py-2 align-top font-mono text-[11px]">
                    {r.fmea_rows.length} row(s)
                  </td>
                </tr>
              ))}
              {pageRows.length === 0 && (
                <tr>
                  <td colSpan={hasEndToEnd ? 7 : 6} className="py-6 text-center text-slate-500">
                    No requirements match the current filter.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>

        <div className="flex items-center justify-between border-t border-slate-200 px-4 py-2 text-xs dark:border-slate-800">
          <span className="text-slate-500">
            Page {safePage} of {totalPages} ({filtered.length} requirements)
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={safePage <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              className="rounded border border-slate-300 px-2 py-0.5 disabled:opacity-40 dark:border-slate-700"
            >
              Prev
            </button>
            <button
              type="button"
              disabled={safePage >= totalPages}
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              className="rounded border border-slate-300 px-2 py-0.5 disabled:opacity-40 dark:border-slate-700"
            >
              Next
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
