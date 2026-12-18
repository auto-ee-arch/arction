import { useMemo, useState } from 'react';
import { Clock, ShieldAlert, X } from 'lucide-react';
import { getAsilBadgeClasses, getDiffBadgeClasses } from '../lib/badgeStyles';
import type { DiffResult, GraphPayload } from '../types/graph';
import {
  ArchitectureCanvas,
  type CanvasEdgeInput,
  type CanvasNodeInput,
} from './ArchitectureCanvas';
import { FocusActions } from './FunctionFocus';

export type FunctionalFilters = { query: string; tab: 'chains' | 'functions' };

interface FunctionalViewProps {
  snapshotId: string;
  compareSnapshotId?: string | null;
  payload: GraphPayload;
  basePayload: GraphPayload | null;
  diffResult: DiffResult | null;
  selectedEntityId: string | null;
  activeChainId: string | null;
  highlightedNodeIds: Set<string>;
  highlightedEdgeIds: Set<string>;
  traceActive: boolean;
  focusId?: string | null;
  onSelectEntity: (entityId: string) => void;
  filters?: FunctionalFilters;
  onFilters?: (filters: FunctionalFilters) => void;
  onShowRelated?: (id: string) => void;
  onFocus?: (id: string) => void;
  onSelectChain: (chainId: string | null) => void;
}

export function FunctionalView({
  snapshotId,
  compareSnapshotId,
  payload,
  basePayload,
  diffResult,
  selectedEntityId,
  activeChainId,
  highlightedNodeIds,
  highlightedEdgeIds,
  traceActive,
  focusId,
  onSelectEntity,
  onSelectChain,
  filters,
  onFilters,
  onShowRelated,
  onFocus,
}: FunctionalViewProps) {
  const [local, setLocal] = useState<FunctionalFilters>({ query: '', tab: 'chains' });
  const current = filters ?? local;
  const { query: chainQuery, tab: sidebarTab } = current;
  const setChainQuery = (query: string) => (onFilters ?? setLocal)({ ...current, query });
  const setSidebarTab = (tab: FunctionalFilters['tab']) => (onFilters ?? setLocal)({ ...current, tab });
  const vp = payload.viewpoints.functional;
  const functions = vp.functions ?? [];
  const relatedSupported = !!payload.architecture_views?.related_objects && onShowRelated && onFocus;

  const filteredFunctions = useMemo(() => {
    const q = chainQuery.trim().toLowerCase();
    if (!q) return functions;
    return functions.filter(
      (fn) =>
        fn.id.toLowerCase().includes(q) ||
        fn.name.toLowerCase().includes(q) ||
        (fn.description ?? '').toLowerCase().includes(q) ||
        (fn.component_refs ?? []).some((c) => c.toLowerCase().includes(q)),
    );
  }, [functions, chainQuery]);

  const orderedFunctions = useMemo(() => {
    const byId = new Map(filteredFunctions.map((fn) => [fn.id, fn]));
    const childrenMap = new Map<string, typeof filteredFunctions>();
    const roots: typeof filteredFunctions = [];
    for (const fn of filteredFunctions) {
      if (fn.parent_ref && byId.has(fn.parent_ref)) {
        const list = childrenMap.get(fn.parent_ref) ?? [];
        list.push(fn);
        childrenMap.set(fn.parent_ref, list);
      } else {
        roots.push(fn);
      }
    }
    const flat: Array<{ fn: (typeof filteredFunctions)[number]; depth: number }> = [];
    const visited = new Set<string>();
    const walk = (fn: (typeof filteredFunctions)[number], depth: number) => {
      if (visited.has(fn.id)) return;
      visited.add(fn.id);
      flat.push({ fn, depth });
      for (const child of childrenMap.get(fn.id) ?? []) {
        walk(child, depth + 1);
      }
    };
    for (const root of roots) walk(root, 0);
    for (const fn of filteredFunctions) walk(fn, 0);
    return flat;
  }, [filteredFunctions]);

  const filteredChains = useMemo(() => {
    const q = chainQuery.trim().toLowerCase();
    if (!q) {
      return vp.chains;
    }
    return vp.chains.filter(
      (c) =>
        c.id.toLowerCase().includes(q) ||
        c.name.toLowerCase().includes(q) ||
        c.asil.toLowerCase().includes(q),
    );
  }, [vp.chains, chainQuery]);

  const canvasNodes: CanvasNodeInput[] = useMemo(() => {
    const map = new Map<string, CanvasNodeInput>();
    for (const n of vp.nodes) {
      map.set(n.id, {
        id: n.id,
        kind: 'component',
        name: n.name,
        subtitle: n.allocated_ecu ?? n.id,
        asil: n.asil,
        metaLine: [
          n.period_ms !== null ? `${n.period_ms}ms` : null,
          n.partition ?? null,
          `${n.inputs.length} in / ${n.outputs.length} out`,
        ]
          .filter(Boolean)
          .join(' · '),
        diffStatus: diffResult?.statusById.get(n.id),
        inputs: n.inputs.map((p) => p.name),
        outputs: n.outputs.map((p) => p.name),
      });
    }
    if (basePayload && diffResult) {
      for (const baseNode of basePayload.viewpoints.functional.nodes) {
        if (!map.has(baseNode.id) && diffResult.statusById.get(baseNode.id) === 'removed') {
          map.set(baseNode.id, {
            id: baseNode.id,
            kind: 'component',
            name: baseNode.name,
            subtitle: baseNode.allocated_ecu ?? baseNode.id,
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
    const edges: CanvasEdgeInput[] = vp.edges.map((e) => ({
      id: e.id,
      source: e.source,
      target: e.target,
      label: e.interface,
      kind: e.chain_id,
      diffStatus: diffResult?.statusById.get(e.interface),
      sourcePort: e.from_port.split('.').pop(),
      targetPort: e.to_port.split('.').pop(),
    }));
    if (basePayload && diffResult) {
      const existing = new Set(edges.map((e) => `${e.source}->${e.target}::${e.label}`));
      for (const be of basePayload.viewpoints.functional.edges) {
        const key = `${be.source}->${be.target}::${be.interface}`;
        const isRemoved =
          diffResult.statusById.get(be.interface) === 'removed' ||
          diffResult.statusById.get(be.source) === 'removed' ||
          diffResult.statusById.get(be.target) === 'removed';
        if (isRemoved && !existing.has(key)) {
          edges.push({
            id: `removed::${be.id}`,
            source: be.source,
            target: be.target,
            label: be.interface,
            kind: be.chain_id,
            diffStatus: 'removed',
          });
        }
      }
    }
    return focusId
      ? edges.filter(e => highlightedNodeIds.has(e.source) && highlightedNodeIds.has(e.target))
      : edges;
  }, [vp.edges, basePayload, diffResult, focusId, highlightedNodeIds]);

  return (
    <div className="flex h-full min-h-0 flex-col lg:flex-row">
      {/* Functional Chains & Decomposition Sidebar */}
      <aside className="flex max-h-[45%] w-full shrink-0 flex-col border-b lg:max-h-full border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900 lg:w-80 lg:border-b-0 lg:border-r">
        {functions.length > 0 && (
          <div className="flex border-b border-slate-200 px-2 pt-1.5 text-xs dark:border-slate-800">
            <button
              type="button"
              onClick={() => setSidebarTab('chains')}
              className={`border-b-2 px-3 py-1.5 font-medium transition ${
                sidebarTab === 'chains'
                  ? 'border-cyan-500 text-cyan-600 dark:text-cyan-300'
                  : 'border-transparent text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200'
              }`}
            >
              Chains ({vp.chains.length})
            </button>
            <button
              type="button"
              onClick={() => setSidebarTab('functions')}
              className={`border-b-2 px-3 py-1.5 font-medium transition ${
                sidebarTab === 'functions'
                  ? 'border-cyan-500 text-cyan-600 dark:text-cyan-300'
                  : 'border-transparent text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200'
              }`}
            >
              Functions ({functions.length})
            </button>
          </div>
        )}

        <div className="flex items-center justify-between border-b border-slate-200 px-3 py-2.5 dark:border-slate-800">
          <div>
            <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-700 dark:text-slate-200">
              {sidebarTab === 'functions' && functions.length > 0
                ? `Functional Decomposition (${functions.length})`
                : `Functional Chains (${vp.chains.length})`}
            </h2>
            <p className="text-[11px] text-slate-500 dark:text-slate-400">
              {sidebarTab === 'functions' && functions.length > 0
                ? 'Select a function or implementing component'
                : 'Click a chain to isolate its E2E flow'}
            </p>
          </div>
          {activeChainId && (
            <button
              type="button"
              onClick={() => onSelectChain(null)}
              className="flex items-center gap-1 rounded border border-cyan-500/40 bg-cyan-500/10 px-2 py-0.5 text-[11px] font-medium text-cyan-600 hover:bg-cyan-500/20 dark:text-cyan-300"
            >
              <X className="h-3 w-3" />
              Clear
            </button>
          )}
        </div>

        <div className="border-b border-slate-200 p-2 dark:border-slate-800">
          <input
            type="search"
            value={chainQuery}
            onChange={(e) => setChainQuery(e.target.value)}
            placeholder={
              sidebarTab === 'functions' && functions.length > 0
                ? 'Filter functions or components...'
                : 'Filter chains...'
            }
            className="w-full rounded-md border border-slate-300 bg-slate-50 px-2.5 py-1.5 text-xs text-slate-900 placeholder-slate-400 focus:border-cyan-500 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
          />
        </div>

        <div className="flex-1 space-y-2 overflow-y-auto p-2.5">
          {sidebarTab === 'functions' && functions.length > 0 ? (
            orderedFunctions.map(({ fn, depth }) => {
              const isSelected = selectedEntityId === fn.id;
              return (
                <div
                  key={fn.id}
                  style={{ marginLeft: `${Math.min(depth, 3) * 12}px` }}
                  className={`rounded-lg border p-2.5 transition ${
                    isSelected
                      ? 'border-cyan-500 bg-cyan-500/10 ring-1 ring-cyan-500/40'
                      : 'border-slate-200 bg-slate-50/70 hover:border-slate-300 dark:border-slate-800 dark:bg-slate-950/60 dark:hover:border-slate-700'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => onSelectEntity(fn.id)}
                    className="flex w-full items-start justify-between gap-2 text-left"
                  >
                    <div className="min-w-0">
                      <div className="truncate text-xs font-semibold text-slate-900 dark:text-slate-100">
                        {fn.name}
                      </div>
                      <div className="truncate font-mono text-[10px] text-slate-500 dark:text-slate-400">
                        {fn.id}
                      </div>
                    </div>
                    {fn.asil && (
                      <span
                        className={`shrink-0 rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${getAsilBadgeClasses(
                          fn.asil,
                        )}`}
                      >
                        {fn.asil}
                      </span>
                    )}
                  </button>
                  {fn.description && (
                    <p className="mt-1 line-clamp-2 text-[11px] text-slate-500 dark:text-slate-400">
                      {fn.description}
                    </p>
                  )}
                  {isSelected && relatedSupported && focusId !== fn.id && (
                    <FocusActions
                      className="mt-2"
                      entityId={fn.id}
                      kind="function"
                      onShow={onShowRelated}
                      onFocus={onFocus}
                    />
                  )}
                  {!!fn.component_refs?.length && (
                    <div className="mt-2 flex flex-wrap gap-1">
                      {fn.component_refs.map((cid) => (
                        <button
                          key={cid}
                          type="button"
                          onClick={() => onSelectEntity(cid)}
                          className="rounded bg-cyan-500/10 px-1.5 py-0.5 font-mono text-[10px] text-cyan-700 hover:underline dark:text-cyan-300"
                        >
                          {cid}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              );
            })
          ) : (
            filteredChains.map((chain) => {
            const isSelected = activeChainId === chain.id;
            const diffStatus = diffResult?.statusById.get(chain.id);
            const ratioPct =
              chain.e2e_latency_budget_ms > 0
                ? Math.min(100, (chain.computed_latency_ms / chain.e2e_latency_budget_ms) * 100)
                : 0;

            return (
              <div
                key={chain.id}
                role="button"
                tabIndex={0}
                onClick={() => onSelectChain(isSelected ? null : chain.id)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSelectChain(isSelected ? null : chain.id);
                  }
                }}
                className={`cursor-pointer rounded-lg border p-2.5 transition ${
                  isSelected
                    ? 'border-cyan-500 bg-cyan-500/10 ring-1 ring-cyan-500/40'
                    : 'border-slate-200 bg-slate-50/70 hover:border-slate-300 dark:border-slate-800 dark:bg-slate-950/60 dark:hover:border-slate-700'
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="truncate text-xs font-semibold text-slate-900 dark:text-slate-100">
                      {chain.name}
                    </div>
                    <div className="truncate font-mono text-[10px] text-slate-500 dark:text-slate-400">
                      {chain.id}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {diffStatus && diffStatus !== 'unchanged' && (
                      <span
                        className={`rounded border px-1 py-0.5 font-mono text-[9px] font-bold uppercase ${getDiffBadgeClasses(
                          diffStatus,
                        )}`}
                      >
                        {diffStatus}
                      </span>
                    )}
                    <span
                      className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${getAsilBadgeClasses(
                        chain.asil,
                      )}`}
                    >
                      {chain.asil}
                    </span>
                  </div>
                </div>

                <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[10px]">
                  {chain.active_in_standby && (
                    <span className="rounded bg-indigo-500/15 px-1.5 py-0.5 font-medium text-indigo-700 dark:text-indigo-300">
                      Standby Active
                    </span>
                  )}
                  {chain.safety_goal_ref && (
                    <span className="inline-flex items-center gap-1 rounded bg-amber-500/15 px-1.5 py-0.5 font-mono text-amber-700 dark:text-amber-300">
                      <ShieldAlert className="h-2.5 w-2.5" />
                      {chain.safety_goal_ref}
                    </span>
                  )}
                </div>

                {/* Latency Budget Bar */}
                <div className="mt-2.5">
                  <div className="flex items-center justify-between font-mono text-[10px]">
                    <span className="inline-flex items-center gap-1 text-slate-600 dark:text-slate-300">
                      <Clock className="h-3 w-3" />
                      {chain.computed_latency_ms}ms / {chain.e2e_latency_budget_ms}ms
                    </span>
                    <span
                      className={
                        chain.latency_status === 'ok'
                          ? 'text-emerald-600 dark:text-emerald-400'
                          : 'text-rose-500'
                      }
                    >
                      {chain.latency_margin_ms >= 0
                        ? `+${chain.latency_margin_ms}ms margin`
                        : `${chain.latency_margin_ms}ms over`}
                    </span>
                  </div>
                  <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800">
                    <div
                      className={`h-full rounded-full ${
                        chain.latency_status === 'ok' ? 'bg-emerald-500' : 'bg-rose-500'
                      }`}
                      style={{ width: `${ratioPct}%` }}
                    />
                  </div>
                </div>

                {/* Breakdown & Steps when selected */}
                {isSelected && (
                  <div className="mt-2.5 space-y-2 border-t border-slate-200 pt-2 dark:border-slate-800">
                    {relatedSupported && focusId !== chain.id && (
                      <div onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
                        <FocusActions
                          entityId={chain.id}
                          kind="chain"
                          onShow={onShowRelated}
                          onFocus={onFocus}
                        />
                      </div>
                    )}
                    <div>
                      <div className="text-[10px] font-semibold uppercase text-slate-500 dark:text-slate-400">
                        Latency Breakdown
                      </div>
                      <ul className="mt-1 space-y-0.5 font-mono text-[10px] text-slate-600 dark:text-slate-300">
                        {chain.breakdown.map((b, idx) => (
                          <li key={`${b.entity_id}-${idx}`} className="flex justify-between gap-2">
                            <span className="truncate">{b.entity_id}</span>
                            <span className="shrink-0 text-cyan-600 dark:text-cyan-400">
                              {b.latency_ms}ms
                            </span>
                          </li>
                        ))}
                      </ul>
                    </div>
                    <div>
                      <div className="text-[10px] font-semibold uppercase text-slate-500 dark:text-slate-400">
                        Steps ({chain.steps.length})
                      </div>
                      <ul className="mt-1 space-y-1 font-mono text-[10px] text-slate-600 dark:text-slate-300">
                        {chain.steps.map((s, idx) => (
                          <li
                            key={`${s.from_port}-${s.to_port}-${idx}`}
                            className="rounded bg-slate-100 px-1.5 py-1 dark:bg-slate-900"
                          >
                            <div className="truncate">
                              {s.from_comp} &rarr; {s.to_comp}
                            </div>
                            <div className="truncate text-[9px] text-cyan-600 dark:text-cyan-400">
                              {s.interface}
                            </div>
                          </li>
                        ))}
                      </ul>
                    </div>
                  </div>
                )}
              </div>
            );
          })
          )}
        </div>
      </aside>

      {/* Functional Graph Canvas */}
      <div className="min-h-0 min-w-0 flex-1">
        <ArchitectureCanvas
          snapshotId={snapshotId}
          viewpoint="functional"
          nodes={canvasNodes}
          edges={canvasEdges}
          selectedEntityId={selectedEntityId}
          highlightedNodeIds={highlightedNodeIds}
          highlightedEdgeIds={highlightedEdgeIds}
          traceActive={traceActive}
          cacheTag={[compareSnapshotId, focusId].filter(Boolean).join(':')}
          onSelectNode={onSelectEntity}
        />
      </div>
    </div>
  );
}
