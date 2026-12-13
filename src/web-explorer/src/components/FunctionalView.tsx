import { useMemo, useState } from 'react';
import { Clock, ShieldAlert, X } from 'lucide-react';
import { getAsilBadgeClasses, getDiffBadgeClasses } from '../lib/badgeStyles';
import type { DiffResult, GraphPayload } from '../types/graph';
import {
  ArchitectureCanvas,
  type CanvasEdgeInput,
  type CanvasNodeInput,
} from './ArchitectureCanvas';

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
  onSelectEntity: (entityId: string) => void;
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
  onSelectEntity,
  onSelectChain,
}: FunctionalViewProps) {
  const [chainQuery, setChainQuery] = useState('');
  const vp = payload.viewpoints.functional;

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
    return Array.from(map.values());
  }, [vp.nodes, basePayload, diffResult]);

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
    return edges;
  }, [vp.edges, basePayload, diffResult]);

  return (
    <div className="flex h-full min-h-0 flex-col lg:flex-row">
      {/* Functional Chains Sidebar */}
      <aside className="flex w-full shrink-0 flex-col border-b border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900 lg:w-80 lg:border-b-0 lg:border-r">
        <div className="flex items-center justify-between border-b border-slate-200 px-3 py-2.5 dark:border-slate-800">
          <div>
            <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-700 dark:text-slate-200">
              Functional Chains ({vp.chains.length})
            </h2>
            <p className="text-[11px] text-slate-500 dark:text-slate-400">
              Click a chain to isolate its E2E flow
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
            placeholder="Filter chains..."
            className="w-full rounded-md border border-slate-300 bg-slate-50 px-2.5 py-1.5 text-xs text-slate-900 placeholder-slate-400 focus:border-cyan-500 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
          />
        </div>

        <div className="flex-1 space-y-2 overflow-y-auto p-2.5">
          {filteredChains.map((chain) => {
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
          })}
        </div>
      </aside>

      {/* Functional Graph Canvas */}
      <div className="min-h-[360px] flex-1">
        <ArchitectureCanvas
          snapshotId={snapshotId}
          viewpoint="functional"
          nodes={canvasNodes}
          edges={canvasEdges}
          selectedEntityId={selectedEntityId}
          highlightedNodeIds={highlightedNodeIds}
          highlightedEdgeIds={highlightedEdgeIds}
          traceActive={traceActive}
          cacheTag={compareSnapshotId ? `diff:${compareSnapshotId}` : ''}
          onSelectNode={onSelectEntity}
        />
      </div>
    </div>
  );
}
