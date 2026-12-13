import { AlertOctagon, Crosshair, ShieldAlert } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import {
  Background,
  Controls,
  MarkerType,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Edge,
  type Node,
} from '@xyflow/react';
import { getAsilBadgeClasses, getDiffBadgeClasses } from '../lib/badgeStyles';
import { computeElkLayout } from '../lib/elkLayout';
import type {
  DiffResult,
  FaultTreeInfo,
  FmeaRowInfo,
  GraphPayload,
  SafetyViewpoint,
} from '../types/graph';

interface SafetyViewProps {
  snapshotId: string;
  payload: GraphPayload;
  selectedEntityId?: string | null;
  diffResult?: DiffResult | null;
  onHighlightImpact: (entityId: string) => void;
}

const PAGE_SIZE = 50;

function FitViewOnLayout({ layoutKey }: { layoutKey: string }) {
  const { fitView } = useReactFlow();
  useEffect(() => {
    if (!layoutKey) {
      return;
    }
    const rafId = requestAnimationFrame(() => {
      fitView({ padding: 0.14 });
    });
    return () => cancelAnimationFrame(rafId);
  }, [fitView, layoutKey]);
  return null;
}

export function SafetyView({
  snapshotId,
  payload,
  selectedEntityId,
  diffResult,
  onHighlightImpact,
}: SafetyViewProps) {
  const safety: SafetyViewpoint | undefined = payload.viewpoints.safety;
  const fmeaRows = useMemo(() => safety?.fmea ?? [], [safety?.fmea]);
  const faultTrees = useMemo(() => safety?.fault_trees ?? [], [safety?.fault_trees]);
  const spfs = useMemo(() => safety?.single_point_faults ?? [], [safety?.single_point_faults]);

  const [query, setQuery] = useState('');
  const [asilFilter, setAsilFilter] = useState<string>('ALL');
  const [impactFilter, setImpactFilter] = useState<string>('ALL');
  const [typeFilter, setTypeFilter] = useState<string>('ALL');
  const [page, setPage] = useState(1);
  const [selectedFmId, setSelectedFmId] = useState<string | null>(null);
  const [selectedFtChain, setSelectedFtChain] = useState<string>(faultTrees[0]?.chain_id ?? '');
  const [ftNodes, setFtNodes] = useState<Node[]>([]);
  const [ftEdges, setFtEdges] = useState<Edge[]>([]);
  const [ftLayoutKey, setFtLayoutKey] = useState<string>('');

  useEffect(() => {
    setPage(1);
    setSelectedFmId(null);
    setSelectedFtChain(faultTrees[0]?.chain_id ?? '');
  }, [snapshotId, faultTrees]);

  // Respond to external entity jumps (fm:* rows or fc:* fault tree chains)
  useEffect(() => {
    if (!selectedEntityId) {
      return;
    }
    const matchedFmIdx = fmeaRows.findIndex((r) => r.failure_mode_id === selectedEntityId);
    if (matchedFmIdx >= 0) {
      setQuery('');
      setAsilFilter('ALL');
      setImpactFilter('ALL');
      setTypeFilter('ALL');
      setSelectedFmId(selectedEntityId);
      setPage(Math.floor(matchedFmIdx / PAGE_SIZE) + 1);
      return;
    }
    if (faultTrees.some((ft) => ft.chain_id === selectedEntityId)) {
      setSelectedFtChain(selectedEntityId);
    }
  }, [selectedEntityId, fmeaRows, faultTrees]);

  const elementTypes = useMemo(
    () => Array.from(new Set(fmeaRows.map((r) => r.element_type))).sort(),
    [fmeaRows],
  );

  const filteredRows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return fmeaRows.filter((r) => {
      if (asilFilter !== 'ALL' && r.max_asil_affected !== asilFilter) {
        return false;
      }
      if (typeFilter !== 'ALL' && r.element_type !== typeFilter) {
        return false;
      }
      if (
        impactFilter !== 'ALL' &&
        !r.affected_chains.some((ci) => ci.impact === impactFilter)
      ) {
        return false;
      }
      if (q) {
        const hay = `${r.failure_mode_id} ${r.element_id} ${r.element_name} ${r.failure_mode} ${r.affected_chains.map((c) => c.chain_id).join(' ')}`.toLowerCase();
        if (!hay.includes(q)) {
          return false;
        }
      }
      return true;
    });
  }, [fmeaRows, query, asilFilter, impactFilter, typeFilter]);

  const totalPages = Math.max(1, Math.ceil(filteredRows.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pageRows = useMemo(
    () => filteredRows.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE),
    [filteredRows, safePage],
  );

  const selectedRow: FmeaRowInfo | undefined = useMemo(
    () => fmeaRows.find((r) => r.failure_mode_id === selectedFmId) ?? pageRows[0],
    [fmeaRows, selectedFmId, pageRows],
  );

  const activeFt: FaultTreeInfo | undefined = useMemo(
    () => faultTrees.find((ft) => ft.chain_id === selectedFtChain) ?? faultTrees[0],
    [faultTrees, selectedFtChain],
  );

  useEffect(() => {
    if (!activeFt) {
      setFtNodes([]);
      setFtEdges([]);
      setFtLayoutKey('');
      return;
    }
    let cancelled = false;
    const lNodes = activeFt.nodes.map((n) => ({
      id: n.id,
      width: 190,
      height: 54,
    }));
    const lEdges = activeFt.edges.map((e, i) => ({
      id: `fte-${i}`,
      source: e.source,
      target: e.target,
    }));

    computeElkLayout(snapshotId, 'safety', lNodes, lEdges, activeFt.chain_id).then((res) => {
      if (cancelled) {
        return;
      }
      const nodes: Node[] = activeFt.nodes.map((n) => {
        const pos = res.positions[n.id] ?? { x: 0, y: 0 };
        const border =
          n.kind === 'TOP'
            ? '#ef4444'
            : n.kind === 'AND'
              ? '#10b981'
              : n.kind === 'OR'
                ? '#f59e0b'
                : '#64748b';
        return {
          id: n.id,
          position: pos,
          data: {
            label: (
              <div className="text-left text-[10px]">
                <span className="font-mono font-bold">[{n.kind}]</span>{' '}
                <span>{n.label}</span>
              </div>
            ),
          },
          style: {
            width: 190,
            borderRadius: n.kind === 'BASIC' ? 6 : 10,
            border: `1.5px solid ${border}`,
            background: 'var(--arction-surface)',
            color: 'var(--arction-text)',
            padding: '6px 8px',
          },
        };
      });
      const edges: Edge[] = activeFt.edges.map((e, i) => ({
        id: `fte-${i}`,
        source: e.source,
        target: e.target,
        markerEnd: { type: MarkerType.ArrowClosed },
        style: { stroke: '#94a3b8', strokeWidth: 1.2 },
      }));
      setFtNodes(nodes);
      setFtEdges(edges);
      setFtLayoutKey(`${snapshotId}::${activeFt.chain_id}::${nodes.length}`);
    });
    return () => {
      cancelled = true;
    };
  }, [snapshotId, activeFt]);

  return (
    <div className="flex h-full flex-col gap-4 overflow-y-auto p-4">
      {/* KPI summary */}
      <div className="grid gap-3 sm:grid-cols-3">
        <div className="rounded-lg border border-slate-200 bg-white p-3 dark:border-slate-800 dark:bg-slate-900">
          <div className="text-[11px] text-slate-500 dark:text-slate-400">
            Affected Failure Modes (FMEA)
          </div>
          <div className="mt-1 font-mono text-xl font-bold">{fmeaRows.length}</div>
        </div>
        <div className="rounded-lg border border-slate-200 bg-white p-3 dark:border-slate-800 dark:bg-slate-900">
          <div className="text-[11px] text-slate-500 dark:text-slate-400">
            Single-Point Faults (ASIL ≥ B)
          </div>
          <div className="mt-1 flex items-center gap-2 font-mono text-xl font-bold text-rose-500">
            <AlertOctagon className="h-5 w-5" />
            <span>{spfs.length}</span>
          </div>
        </div>
        <div className="rounded-lg border border-slate-200 bg-white p-3 dark:border-slate-800 dark:bg-slate-900">
          <div className="text-[11px] text-slate-500 dark:text-slate-400">Safety Fault Trees</div>
          <div className="mt-1 font-mono text-xl font-bold">{faultTrees.length}</div>
        </div>
      </div>

      {/* Paginated FMEA Table + Selected Impact Inspector */}
      <section className="rounded-lg border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <ShieldAlert className="h-4 w-4 text-rose-500" />
            <h2 className="text-sm font-semibold">
              Failure Modes &amp; Effects Analysis ({filteredRows.length} matching)
            </h2>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs">
            <input
              type="search"
              aria-label="Filter FMEA"
              placeholder="Search element, mode, chain…"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setPage(1);
              }}
              className="rounded border border-slate-300 bg-slate-50 px-2 py-1 text-xs dark:border-slate-700 dark:bg-slate-800"
            />
            <select
              aria-label="Filter FMEA by ASIL"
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
            <select
              aria-label="Filter FMEA by Impact"
              value={impactFilter}
              onChange={(e) => {
                setImpactFilter(e.target.value);
                setPage(1);
              }}
              className="rounded border border-slate-300 bg-slate-50 px-2 py-1 text-xs dark:border-slate-700 dark:bg-slate-800"
            >
              <option value="ALL">All Impacts</option>
              <option value="LOST">LOST</option>
              <option value="DEGRADED">DEGRADED</option>
            </select>
            <select
              aria-label="Filter FMEA by Element Type"
              value={typeFilter}
              onChange={(e) => {
                setTypeFilter(e.target.value);
                setPage(1);
              }}
              className="rounded border border-slate-300 bg-slate-50 px-2 py-1 text-xs dark:border-slate-700 dark:bg-slate-800"
            >
              <option value="ALL">All Types</option>
              {elementTypes.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-slate-200 text-[11px] text-slate-500 dark:border-slate-800 dark:text-slate-400">
              <tr>
                <th className="py-1.5 pr-3">Element</th>
                <th className="py-1.5 pr-3">Type</th>
                <th className="py-1.5 pr-3">Mode</th>
                <th className="py-1.5 pr-3">Affected Chains</th>
                <th className="py-1.5 pr-3">Max ASIL</th>
                <th className="py-1.5 pr-3 text-right">RPN</th>
                <th className="py-1.5">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800/60">
              {pageRows.map((row) => {
                const isSel = selectedRow?.failure_mode_id === row.failure_mode_id;
                const rowDiff =
                  diffResult?.statusById.get(row.failure_mode_id) ??
                  diffResult?.statusById.get(row.element_id);
                return (
                  <tr
                    key={row.failure_mode_id}
                    onClick={() => setSelectedFmId(row.failure_mode_id)}
                    className={`cursor-pointer transition ${
                      isSel
                        ? 'bg-cyan-500/10'
                        : 'hover:bg-slate-100/70 dark:hover:bg-slate-800/50'
                    }`}
                  >
                    <td className="py-1.5 pr-3 font-mono">
                      <div className="flex items-center gap-1.5">
                        <span>{row.element_id}</span>
                        {rowDiff && rowDiff !== 'unchanged' && (
                          <span
                            className={`rounded border px-1 py-0.5 text-[9px] font-semibold uppercase ${getDiffBadgeClasses(
                              rowDiff,
                            )}`}
                          >
                            {rowDiff}
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="py-1.5 pr-3 text-slate-500 dark:text-slate-400">
                      {row.element_type}
                    </td>
                    <td className="py-1.5 pr-3 font-mono">{row.failure_mode}</td>
                    <td className="py-1.5 pr-3">
                      <div className="flex flex-wrap gap-1">
                        {row.affected_chains.map((ci) => (
                          <span
                            key={ci.chain_id}
                            className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
                              ci.impact === 'LOST'
                                ? 'bg-rose-500/15 text-rose-700 dark:text-rose-400'
                                : 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                            }`}
                          >
                            {ci.chain_id.replace(/^fc:/, '')}: {ci.impact}
                          </span>
                        ))}
                      </div>
                    </td>
                    <td className="py-1.5 pr-3">
                      <span
                        className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${getAsilBadgeClasses(
                          row.max_asil_affected,
                        )}`}
                      >
                        {row.max_asil_affected}
                      </span>
                    </td>
                    <td className="py-1.5 pr-3 text-right font-mono">
                      {row.rpn !== null ? row.rpn : '-'}
                    </td>
                    <td className="py-1.5">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onHighlightImpact(row.element_id);
                        }}
                        className="inline-flex items-center gap-1 rounded border border-cyan-500/40 px-2 py-0.5 text-[10px] font-medium text-cyan-700 hover:bg-cyan-500/10 dark:text-cyan-400"
                      >
                        <Crosshair className="h-3 w-3" />
                        <span>Highlight</span>
                      </button>
                    </td>
                  </tr>
                );
              })}
              {pageRows.length === 0 && (
                <tr>
                  <td colSpan={7} className="py-4 text-center text-slate-500">
                    No FMEA rows match the current filter.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination controls */}
        <div className="mt-3 flex items-center justify-between border-t border-slate-200 pt-2 text-xs dark:border-slate-800">
          <span className="text-slate-500 dark:text-slate-400">
            Page {safePage} of {totalPages} ({filteredRows.length} rows)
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

        {selectedRow && (
          <div className="mt-3 rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs dark:border-slate-800 dark:bg-slate-950">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-mono font-semibold">{selectedRow.failure_mode_id}</span>
              <span className="text-[11px] text-slate-500 dark:text-slate-400">
                Status: {selectedRow.status}
              </span>
            </div>
            <p className="mt-1 text-slate-600 dark:text-slate-300">{selectedRow.local_effect}</p>
            <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
              Detection: {selectedRow.detection || '-'}
              {selectedRow.recommended_action
                ? ` · Action: ${selectedRow.recommended_action}`
                : ''}
            </p>
          </div>
        )}
      </section>

      {/* Lazy-rendered Fault Tree Viewer */}
      <section className="rounded-lg border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold">Fault Tree &amp; Minimal Cut Sets (MOCUS)</h2>
          {faultTrees.length > 0 && (
            <select
              aria-label="Select Fault Tree Chain"
              value={activeFt?.chain_id ?? ''}
              onChange={(e) => setSelectedFtChain(e.target.value)}
              className="rounded border border-slate-300 bg-slate-50 px-2 py-1 font-mono text-xs dark:border-slate-700 dark:bg-slate-800"
            >
              {faultTrees.map((ft) => (
                <option key={ft.chain_id} value={ft.chain_id}>
                  {ft.chain_name} ({ft.asil} · {ft.single_point_faults.length} SPF)
                </option>
              ))}
            </select>
          )}
        </div>

        {!activeFt ? (
          <p className="text-xs text-slate-500">No safety fault trees available.</p>
        ) : (
          <div className="grid gap-3 lg:grid-cols-3">
            <div className="h-80 rounded-lg border border-slate-200 bg-slate-50 lg:col-span-2 dark:border-slate-800 dark:bg-slate-950">
              <ReactFlowProvider>
                <ReactFlow
                  nodes={ftNodes}
                  edges={ftEdges}
                  fitView
                  nodesDraggable={false}
                  nodesConnectable={false}
                  proOptions={{ hideAttribution: true }}
                >
                  <FitViewOnLayout layoutKey={ftLayoutKey} />
                  <Background gap={16} size={1} />
                  <Controls showInteractive={false} />
                </ReactFlow>
              </ReactFlowProvider>
            </div>
            <div className="max-h-80 overflow-y-auto rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs dark:border-slate-800 dark:bg-slate-950">
              <div className="font-semibold">
                Minimal Cut Sets ({activeFt.minimal_cut_sets.length}
                {activeFt.truncated ? ` of ${activeFt.total_cut_sets}` : ''})
              </div>
              <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                Order-1 cut sets are Single-Point Faults (red).
              </p>
              <ul className="mt-2 space-y-1">
                {activeFt.minimal_cut_sets.map((cs, i) => (
                  <li
                    key={`${cs.join('+')}-${i}`}
                    className={`rounded px-2 py-1 font-mono text-[10px] ${
                      cs.length === 1
                        ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                        : 'bg-slate-200/70 text-slate-700 dark:bg-slate-800 dark:text-slate-300'
                    }`}
                  >
                    {`{${cs.join(' ∧ ')}}`}
                  </li>
                ))}
              </ul>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
