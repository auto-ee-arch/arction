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
  SafetyBreakdownItemInfo,
  SafetySummaryInfo,
  SafetyViewpoint,
} from '../types/graph';
import type { SafetyQuantReport } from '../types/safety14';
import { Dfa } from './safety/Dfa';
import { Faults } from './safety/Faults';
import { Fmea } from './safety/Fmea';
import { Fmeda } from './safety/Fmeda';
import { Hara } from './safety/Hara';
import { Mechanisms } from './safety/Mechanisms';
import { Propagation } from './safety/Propagation';
import { Note } from './safety/shared';
import { ReportButton, SafetyContext, useReport, type SafetyStudio } from './safety/workflow';
import './safety/safety.css';

interface SafetyViewProps {
  studio?: SafetyStudio;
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

const tabs = [
  'Overview & SPF', 'HARA & Goals', 'ASIL Propagation', 'Safety Mechanisms',
  'DFA & Independence', 'FMEDA Metrics', 'Fault Scenarios', 'FMEA Actions',
] as const;
type SafetyTab = typeof tabs[number];

export function SafetyView(props: SafetyViewProps) {
  const { payload, studio, snapshotId } = props;
  const [active, setActive] = useState<SafetyTab>(tabs[0]);
  // Pre-0.7 snapshots retain their existing single view. Never enable writes for legacy projects.
  if (!payload.safety_evidence?.enabled) return <Overview {...props} />;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="safety-tabs" role="group" aria-label="Safety views">
        {tabs.map(tab => (
          <button type="button" key={tab} aria-pressed={tab === active} onClick={() => setActive(tab)}>
            {tab}
          </button>
        ))}
      </div>
      {active === tabs[0] ? <Overview {...props} /> : (
        <SafetyContext.Provider value={{ studio, jump: props.onHighlightImpact, evidence: payload.safety_evidence }}>
          <div className="safety-panel min-h-0 flex-1 space-y-3 overflow-auto p-3 text-xs" key={snapshotId + active}>
            <EvidencePanel active={active} {...props} />
          </div>
        </SafetyContext.Provider>
      )}
    </div>
  );
}

function EvidencePanel({ active, payload, studio, onHighlightImpact }: SafetyViewProps & { active: SafetyTab }) {
  const refreshed = useReport<NonNullable<GraphPayload['safety_evidence']>>('safety.getHaraPayload');
  const quant = useReport<SafetyQuantReport>('safety.quantPayload');
  const data = refreshed.data ?? payload.safety_evidence!;
  const quantitative = quant.data ?? payload.safety_quant;
  const showQuant = tabs.indexOf(active) >= tabs.indexOf('DFA & Independence');
  return (
    <SafetyContext.Provider value={{ studio, jump: onHighlightImpact, evidence: data }}>
      {studio && <div className="flex flex-wrap items-center justify-between gap-2">
        <span>Variant · {studio.variant}</span>
        {studio.readOnly && <Note tone="info">Read-only preview</Note>}
        <ReportButton report={showQuant ? quant : refreshed}>Refresh evidence</ReportButton>
      </div>}
      {active === 'HARA & Goals' && <Hara payload={data} />}
      {active === 'ASIL Propagation' && <Propagation data={data.asil} />}
      {active === 'Safety Mechanisms' && <Mechanisms payload={data} />}
      {showQuant && (quantitative && quantitative.enabled !== false ? (
        <>
          <div className="text-slate-500 dark:text-slate-400">Evidence evaluated on {quantitative.reference_date}</div>
          {active === 'DFA & Independence' && <Dfa payload={quantitative.dfa} />}
          {active === 'FMEDA Metrics' && <Fmeda payload={quantitative.fmeda} />}
          {active === 'Fault Scenarios' && <Faults payload={quantitative.fault_scenarios} />}
          {active === 'FMEA Actions' && <Fmea payload={quantitative.fmea_closure} />}
        </>
      ) : <Note>This snapshot has no quantitative safety report. Export the graph with Arction 0.7.</Note>)}
    </SafetyContext.Provider>
  );
}

function Overview({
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
  const [spfScope, setSpfScope] = useState<'all_asil' | 'asil_b_to_d'>('asil_b_to_d');
  const [breakdownMode, setBreakdownMode] = useState<'by_chain' | 'by_element' | 'by_failure_mode' | 'shared'>('by_chain');
  const [ftNodes, setFtNodes] = useState<Node[]>([]);
  const [ftEdges, setFtEdges] = useState<Edge[]>([]);
  const [ftLayoutKey, setFtLayoutKey] = useState<string>('');

  // Fallback SafetySummary computation for older graph.json files lacking viewpoints.safety.summary (ADR 0032)
  const summary: SafetySummaryInfo = useMemo(() => {
    if (safety?.summary) return safety.summary;
    const allRecs = faultTrees.flatMap((ft) =>
      ft.single_point_faults.map((fmId) => ({
        chain_id: ft.chain_id,
        chain_name: ft.chain_name,
        asil: ft.asil,
        safety_goal_ref: ft.safety_goal_ref,
        failure_mode_id: fmId,
        element_id: fmId,
        element_name: fmId,
        element_type: 'Unknown',
        failure_mode: 'unknown',
      })),
    );
    const uniqAll = new Set(allRecs.map((r) => r.failure_mode_id));
    const uniqBd = new Set(spfs.map((s) => s.failure_mode_id));
    const multiCount = faultTrees.reduce(
      (sum, ft) => sum + ft.minimal_cut_sets.filter((cs) => cs.length >= 2).length,
      0,
    );
    const byChain: SafetyBreakdownItemInfo[] = faultTrees
      .map((ft) => ({
        key: ft.chain_id,
        label: ft.chain_name,
        record_count: ft.single_point_faults.length,
        unique_failure_modes: new Set(ft.single_point_faults).size,
        asil_b_to_d_count: ['ASIL_B', 'ASIL_C', 'ASIL_D'].includes(ft.asil)
          ? ft.single_point_faults.length
          : 0,
        chain_ids: [ft.chain_id],
        failure_mode_ids: ft.single_point_faults,
      }))
      .sort((a, b) => b.record_count - a.record_count || a.key.localeCompare(b.key));
    return {
      scope_note:
        'Computed fallback summary (legacy graph.json). Structural single-point counts only; not quantitative ISO 26262 Diagnostic Coverage (DC).',
      total_fault_trees: faultTrees.length,
      evaluated_chains_by_asil: {},
      all_asil_spf_records: allRecs.length,
      asil_b_to_d_spf_records: spfs.length,
      unique_failure_mode_count: uniqAll.size,
      unique_asil_b_to_d_count: uniqBd.size,
      multi_point_cut_set_count: multiCount,
      all_asil_records: allRecs,
      by_chain: byChain,
      by_element: [],
      by_failure_mode: [],
      shared_dependencies: [],
    };
  }, [safety?.summary, faultTrees, spfs]);

  const activeBreakdown: SafetyBreakdownItemInfo[] = useMemo(() => {
    if (breakdownMode === 'by_element') return summary.by_element ?? [];
    if (breakdownMode === 'by_failure_mode') return summary.by_failure_mode ?? [];
    if (breakdownMode === 'shared') return summary.shared_dependencies ?? [];
    return summary.by_chain ?? [];
  }, [summary, breakdownMode]);

  function drillDownItem(item: SafetyBreakdownItemInfo) {
    if (item.chain_ids[0] && faultTrees.some((ft) => ft.chain_id === item.chain_ids[0])) {
      setSelectedFtChain(item.chain_ids[0]);
    }
    if (item.failure_mode_ids.length === 1) {
      setSelectedFmId(item.failure_mode_ids[0]!);
      setQuery(item.failure_mode_ids[0]!);
      setPage(1);
    } else {
      setQuery(item.key);
      setPage(1);
    }
  }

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
      {/* SAF04: Explicit Scope & Deduplication KPI Cards (ADR 0032) */}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5" aria-label="Safety SPF summary cards">
        <button
          type="button"
          onClick={() => {
            setSpfScope('all_asil');
            setAsilFilter('ALL');
            setQuery('');
          }}
          className={`rounded-lg border p-3 text-left transition ${
            spfScope === 'all_asil'
              ? 'border-cyan-500 bg-cyan-500/10'
              : 'border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900'
          }`}
        >
          <div className="text-[11px] text-slate-500 dark:text-slate-400">
            All-ASIL SPF Records
          </div>
          <div className="mt-1 font-mono text-xl font-bold">{summary.all_asil_spf_records}</div>
          <div className="mt-0.5 text-[10px] text-slate-500 dark:text-slate-400">
            Order-1 cut sets ({summary.total_fault_trees} safety trees)
          </div>
        </button>

        <button
          type="button"
          onClick={() => {
            setSpfScope('asil_b_to_d');
            setQuery('');
          }}
          className={`rounded-lg border p-3 text-left transition ${
            spfScope === 'asil_b_to_d'
              ? 'border-rose-500 bg-rose-500/10'
              : 'border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900'
          }`}
        >
          <div className="text-[11px] text-slate-500 dark:text-slate-400">
            Single-Point Faults (ASIL ≥ B)
          </div>
          <div className="mt-1 flex items-center gap-2 font-mono text-xl font-bold text-rose-500">
            <AlertOctagon className="h-5 w-5" />
            <span>{summary.asil_b_to_d_spf_records}</span>
          </div>
          <div className="mt-0.5 text-[10px] text-slate-500 dark:text-slate-400">
            {summary.unique_asil_b_to_d_count} unique ASIL B–D modes
          </div>
        </button>

        <button
          type="button"
          onClick={() => setBreakdownMode('by_failure_mode')}
          className="rounded-lg border border-slate-200 bg-white p-3 text-left transition hover:border-cyan-500 dark:border-slate-800 dark:bg-slate-900"
        >
          <div className="text-[11px] text-slate-500 dark:text-slate-400">
            Unique Failure Modes (Dedup)
          </div>
          <div className="mt-1 font-mono text-xl font-bold text-amber-500">
            {summary.unique_failure_mode_count}
          </div>
          <div className="mt-0.5 text-[10px] text-slate-500 dark:text-slate-400">
            Deduplicated by failure_mode_id
          </div>
        </button>

        <div className="rounded-lg border border-slate-200 bg-white p-3 dark:border-slate-800 dark:bg-slate-900">
          <div className="text-[11px] text-slate-500 dark:text-slate-400">
            Multi-Point Cut Sets (Order ≥ 2)
          </div>
          <div className="mt-1 font-mono text-xl font-bold text-emerald-500">
            {summary.multi_point_cut_set_count}
          </div>
          <div className="mt-0.5 text-[10px] text-slate-500 dark:text-slate-400">
            Combination faults (excluded from SPF)
          </div>
        </div>

        <div className="rounded-lg border border-slate-200 bg-white p-3 dark:border-slate-800 dark:bg-slate-900">
          <div className="text-[11px] text-slate-500 dark:text-slate-400">
            Affected Failure Modes (FMEA)
          </div>
          <div className="mt-1 font-mono text-xl font-bold">{fmeaRows.length}</div>
          <div className="mt-0.5 text-[10px] text-slate-500 dark:text-slate-400">
            {faultTrees.length} Safety Fault Trees
          </div>
        </div>
      </div>

      {/* Explicit non-DC scope disclosure + Grouped SPF Drill-Down (SAF04-AC4) */}
      <section
        className="rounded-lg border border-slate-200 bg-white p-3 text-xs dark:border-slate-800 dark:bg-slate-900"
        aria-label="SPF Breakdown and Scope Disclosure"
      >
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-semibold">SPF Breakdown:</span>
            {(
              [
                ['by_chain', 'By Chain'],
                ['by_element', 'By Element'],
                ['by_failure_mode', 'By Failure Mode'],
                ['shared', `Shared Dependencies (${summary.shared_dependencies?.length ?? 0})`],
              ] as const
            ).map(([mode, lbl]) => (
              <button
                key={mode}
                type="button"
                onClick={() => setBreakdownMode(mode)}
                className={`rounded border px-2 py-0.5 text-[11px] transition ${
                  breakdownMode === mode
                    ? 'border-cyan-500 bg-cyan-500/10 font-semibold text-cyan-700 dark:text-cyan-300'
                    : 'border-slate-300 text-slate-600 dark:border-slate-700 dark:text-slate-300'
                }`}
              >
                {lbl}
              </button>
            ))}
          </div>
          <span className="rounded border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-[10px] text-amber-700 dark:text-amber-300">
            Structural SPF counts only — not quantitative ISO 26262 Diagnostic Coverage (DC)
          </span>
        </div>

        {activeBreakdown.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {activeBreakdown.slice(0, 14).map((item) => {
              const shownCount =
                spfScope === 'asil_b_to_d' ? item.asil_b_to_d_count : item.record_count;
              if (shownCount === 0 && spfScope === 'asil_b_to_d') return null;
              return (
                <button
                  key={item.key}
                  type="button"
                  onClick={() => drillDownItem(item)}
                  className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] transition hover:border-cyan-500 dark:border-slate-700 dark:bg-slate-800"
                >
                  <span className="max-w-[180px] truncate font-medium">{item.label}</span>
                  <span className="rounded bg-rose-500/15 px-1.5 font-mono text-[10px] font-semibold text-rose-500">
                    {shownCount}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </section>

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
