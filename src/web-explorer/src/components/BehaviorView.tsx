import { Clock, GitBranch, MessageSquare } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import {
  Background,
  Controls,
  MarkerType,
  ReactFlow,
  type Edge,
  type Node,
} from '@xyflow/react';
import { getAsilBadgeClasses } from '../lib/badgeStyles';
import { computeElkLayout } from '../lib/elkLayout';
import type {
  BehaviorViewpoint,
  GraphPayload,
  SequenceInfo,
  StateMachineInfo,
} from '../types/graph';

interface BehaviorViewProps {
  snapshotId: string;
  payload: GraphPayload;
  onJumpToEntity: (entityId: string) => void;
}

const POWER_CLASS_COLORS: Record<string, { border: string; bg: string; badge: string }> = {
  SLEEP: {
    border: '#6366f1',
    bg: 'rgba(99, 102, 241, 0.12)',
    badge: 'bg-indigo-500/20 text-indigo-300',
  },
  STANDBY: {
    border: '#f59e0b',
    bg: 'rgba(245, 158, 11, 0.12)',
    badge: 'bg-amber-500/20 text-amber-300',
  },
  ACTIVE: {
    border: '#10b981',
    bg: 'rgba(16, 185, 129, 0.12)',
    badge: 'bg-emerald-500/20 text-emerald-300',
  },
};

function SequenceDiagramSvg({ sequence }: { sequence: SequenceInfo }) {
  const participants = sequence.participants;
  const colW = 190;
  const padX = 32;
  const headerY = 24;
  const rowH = 54;
  const width = Math.max(540, participants.length * colW + padX * 2);
  const height = headerY + 60 + sequence.messages.length * rowH + 28;
  const colCenter = (idx: number) => padX + idx * colW + colW / 2;
  const idxMap = new Map(participants.map((p, i) => [p.id, i]));

  return (
    <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white p-3 dark:border-slate-800 dark:bg-slate-950">
      <svg
        width={width}
        height={height}
        viewBox={`0 0 ${width} ${height}`}
        className="mx-auto block text-slate-800 dark:text-slate-100"
        role="img"
        aria-label={`Sequence diagram for ${sequence.name}`}
      >
        <defs>
          <marker
            id="seq-arrow"
            markerWidth="8"
            markerHeight="8"
            refX="7"
            refY="4"
            orient="auto"
          >
            <path d="M0,0 L8,4 L0,8 Z" fill="#06b6d4" />
          </marker>
        </defs>
        {participants.map((p, idx) => {
          const cx = colCenter(idx);
          return (
            <g key={p.id}>
              <line
                x1={cx}
                y1={headerY + 34}
                x2={cx}
                y2={height - 14}
                stroke="currentColor"
                strokeOpacity={0.25}
                strokeDasharray="4 4"
              />
              <rect
                x={cx - 76}
                y={headerY}
                width={152}
                height={34}
                rx={6}
                fill="rgba(6, 182, 212, 0.12)"
                stroke="#06b6d4"
                strokeWidth={1.2}
              />
              <text
                x={cx}
                y={headerY + 21}
                textAnchor="middle"
                fontSize={11}
                fontWeight={600}
                fill="currentColor"
              >
                {p.name.length > 20 ? `${p.name.slice(0, 19)}…` : p.name}
              </text>
            </g>
          );
        })}

        {sequence.messages.map((m, mIdx) => {
          const sIdx = idxMap.get(m.from_comp) ?? 0;
          const dIdx = idxMap.get(m.to_comp) ?? 0;
          const x1 = colCenter(sIdx);
          const x2 = colCenter(dIdx);
          const y = headerY + 64 + mIdx * rowH;
          const midX = (x1 + x2) / 2;
          return (
            <g key={`${m.index}-${m.interface}`}>
              <line
                x1={x1}
                y1={y}
                x2={x2}
                y2={y}
                stroke="#06b6d4"
                strokeWidth={1.6}
                strokeDasharray={m.kind === 'reply' ? '5 3' : undefined}
                markerEnd="url(#seq-arrow)"
              />
              <text
                x={midX}
                y={y - 8}
                textAnchor="middle"
                fontSize={10.5}
                fontFamily="monospace"
                fill="currentColor"
              >
                {mIdx + 1}. {m.label}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

export function BehaviorView({ snapshotId, payload, onJumpToEntity }: BehaviorViewProps) {
  const behavior: BehaviorViewpoint | undefined = payload.viewpoints.behavior;
  const stateMachines = behavior?.state_machines ?? [];
  const sequences = behavior?.sequences ?? [];
  const timing = behavior?.timing;
  const constraints = behavior?.timing_constraints ?? [];

  const [activeSmId, setActiveSmId] = useState<string>(stateMachines[0]?.id ?? '');
  const [activeSeqId, setActiveSeqId] = useState<string>(sequences[0]?.id ?? '');
  const [selectedStateName, setSelectedStateName] = useState<string | null>(null);
  const [rfNodes, setRfNodes] = useState<Node[]>([]);
  const [rfEdges, setRfEdges] = useState<Edge[]>([]);

  const activeSm: StateMachineInfo | undefined = useMemo(
    () => stateMachines.find((sm) => sm.id === activeSmId) ?? stateMachines[0],
    [stateMachines, activeSmId],
  );
  const activeSeq: SequenceInfo | undefined = useMemo(
    () => sequences.find((s) => s.id === activeSeqId) ?? sequences[0],
    [sequences, activeSeqId],
  );

  useEffect(() => {
    setActiveSmId(stateMachines[0]?.id ?? '');
    setActiveSeqId(sequences[0]?.id ?? '');
    setSelectedStateName(null);
  }, [snapshotId, stateMachines, sequences]);

  useEffect(() => {
    if (!activeSm) {
      setRfNodes([]);
      setRfEdges([]);
      return;
    }
    let cancelled = false;
    const layoutNodes = activeSm.states.map((st) => ({
      id: st.name,
      width: 175,
      height: 68,
    }));
    const layoutEdges = activeSm.transitions.map((tr, i) => ({
      id: `tr-${i}-${tr.from}-${tr.to}`,
      source: tr.from,
      target: tr.to,
    }));

    computeElkLayout(snapshotId, 'behavior', layoutNodes, layoutEdges, activeSm.id).then(
      (res) => {
        if (cancelled) {
          return;
        }
        const nodes: Node[] = activeSm.states.map((st) => {
          const pos = res.positions[st.name] ?? { x: 0, y: 0 };
          const palette = POWER_CLASS_COLORS[st.power_class] ?? POWER_CLASS_COLORS.ACTIVE!;
          const isInitial = st.name === activeSm.initial_state;
          return {
            id: st.name,
            position: pos,
            data: {
              label: (
                <div className="text-left">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-xs font-semibold">
                      {isInitial ? `● ${st.name}` : st.name}
                    </span>
                    <span className={`rounded px-1.5 py-0.5 text-[9px] font-semibold ${palette.badge}`}>
                      {st.power_class}
                    </span>
                  </div>
                  <div className="mt-1 text-[10px] opacity-75">
                    {st.active_chains.length} active chain(s)
                  </div>
                </div>
              ),
            },
            style: {
              width: 175,
              borderRadius: 10,
              border: `2px solid ${palette.border}`,
              background: palette.bg,
              color: 'inherit',
              padding: '8px 10px',
            },
          };
        });
        const edges: Edge[] = activeSm.transitions.map((tr, i) => {
          const lblParts = [
            tr.trigger ? tr.trigger.replace(/^(sig|svc):/, '') : '',
            tr.guard ? `[${tr.guard}]` : '',
            tr.max_duration_ms ? `<= ${tr.max_duration_ms}ms` : '',
          ].filter(Boolean);
          return {
            id: `tr-${i}-${tr.from}-${tr.to}`,
            source: tr.from,
            target: tr.to,
            label: lblParts.join(' '),
            markerEnd: { type: MarkerType.ArrowClosed },
            style: { stroke: '#06b6d4', strokeWidth: 1.5 },
            labelStyle: { fontSize: 10, fill: '#94a3b8' },
          };
        });
        setRfNodes(nodes);
        setRfEdges(edges);
      },
    );

    return () => {
      cancelled = true;
    };
  }, [snapshotId, activeSm]);

  const selectedState = activeSm?.states.find((s) => s.name === selectedStateName) ?? null;

  return (
    <div className="flex h-full flex-col gap-4 overflow-y-auto p-4">
      {/* Top Row: State Machine Diagram */}
      <section className="rounded-lg border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <GitBranch className="h-4 w-4 text-cyan-500" />
            <h2 className="text-sm font-semibold">State Machines (Power &amp; System Modes)</h2>
          </div>
          {stateMachines.length > 0 && (
            <select
              aria-label="Select State Machine"
              value={activeSm?.id ?? ''}
              onChange={(e) => {
                setActiveSmId(e.target.value);
                setSelectedStateName(null);
              }}
              className="rounded border border-slate-300 bg-slate-50 px-2 py-1 font-mono text-xs dark:border-slate-700 dark:bg-slate-800"
            >
              {stateMachines.map((sm) => (
                <option key={sm.id} value={sm.id}>
                  {sm.name} ({sm.kind})
                </option>
              ))}
            </select>
          )}
        </div>

        {!activeSm ? (
          <p className="text-xs text-slate-500">No behavioral state machines declared in this snapshot.</p>
        ) : (
          <div className="grid gap-3 lg:grid-cols-3">
            <div className="h-72 rounded-lg border border-slate-200 bg-slate-50 lg:col-span-2 dark:border-slate-800 dark:bg-slate-950">
              <ReactFlow
                nodes={rfNodes}
                edges={rfEdges}
                fitView
                nodesDraggable={false}
                nodesConnectable={false}
                onNodeClick={(_evt, node) => setSelectedStateName(node.id)}
              >
                <Background gap={16} size={1} />
                <Controls showInteractive={false} />
              </ReactFlow>
            </div>
            <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs dark:border-slate-800 dark:bg-slate-950">
              <div className="flex items-center justify-between">
                <span className="font-mono font-semibold">{activeSm.id}</span>
                <span className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${getAsilBadgeClasses(activeSm.asil)}`}>
                  {activeSm.asil}
                </span>
              </div>
              <p className="mt-1 text-[11px] text-slate-500">
                Click a state to inspect active chains.
              </p>
              {selectedState ? (
                <div className="mt-3 space-y-2 border-t border-slate-200 pt-2 dark:border-slate-800">
                  <div className="font-mono text-xs font-semibold">
                    State: {selectedState.name} ({selectedState.power_class})
                  </div>
                  {selectedState.description && (
                    <p className="text-[11px] text-slate-500">{selectedState.description}</p>
                  )}
                  <div>
                    <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                      Active Functional Chains
                    </div>
                    {selectedState.active_chains.length === 0 ? (
                      <p className="text-[11px] text-slate-400">None</p>
                    ) : (
                      <ul className="mt-1 space-y-1">
                        {selectedState.active_chains.map((cid) => (
                          <li key={cid}>
                            <button
                              type="button"
                              onClick={() => onJumpToEntity(cid)}
                              className="font-mono text-[11px] text-cyan-600 hover:underline dark:text-cyan-400"
                            >
                              {cid}
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
              ) : (
                <div className="mt-3 space-y-1 border-t border-slate-200 pt-2 dark:border-slate-800">
                  {activeSm.states.map((st) => (
                    <button
                      key={st.name}
                      type="button"
                      onClick={() => setSelectedStateName(st.name)}
                      className="flex w-full items-center justify-between rounded px-2 py-1 text-left hover:bg-slate-200/60 dark:hover:bg-slate-800"
                    >
                      <span className="font-mono">{st.name}</span>
                      <span className="text-[10px] text-slate-500">
                        {st.power_class} · {st.active_chains.length} chain(s)
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </section>

      {/* Sequence Diagram */}
      <section className="rounded-lg border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <MessageSquare className="h-4 w-4 text-cyan-500" />
            <h2 className="text-sm font-semibold">Sequence Interactions</h2>
          </div>
          {sequences.length > 0 && (
            <select
              aria-label="Select Sequence"
              value={activeSeq?.id ?? ''}
              onChange={(e) => setActiveSeqId(e.target.value)}
              className="rounded border border-slate-300 bg-slate-50 px-2 py-1 font-mono text-xs dark:border-slate-700 dark:bg-slate-800"
            >
              {sequences.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name} ({s.messages.length} msgs)
                </option>
              ))}
            </select>
          )}
        </div>
        {!activeSeq ? (
          <p className="text-xs text-slate-500">No sequences declared in this snapshot.</p>
        ) : (
          <SequenceDiagramSvg sequence={activeSeq} />
        )}
      </section>

      {/* WCRT Latency & Timing Constraints */}
      <section className="rounded-lg border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Clock className="h-4 w-4 text-cyan-500" />
            <h2 className="text-sm font-semibold">
              WCRT End-to-End Latency &amp; CAN RTA ({timing?.latency_model ?? 'wcrt'})
            </h2>
          </div>
          <span className="font-mono text-[11px] text-slate-500">
            {constraints.length} TimingConstraint(s) · {timing?.can_rta.length ?? 0} Bus(es)
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-slate-200 text-[11px] text-slate-500 dark:border-slate-800">
              <tr>
                <th className="py-1.5 pr-3">Functional Chain</th>
                <th className="py-1.5 pr-3">ASIL</th>
                <th className="py-1.5 pr-3 text-right">Budget</th>
                <th className="py-1.5 pr-3 text-right">WCRT</th>
                <th className="py-1.5 pr-3 text-right">Jitter</th>
                <th className="py-1.5 pr-3">Headroom</th>
                <th className="py-1.5">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800/60">
              {(timing?.chains ?? []).map((c) => {
                const pct =
                  c.wcrt_ms !== null && c.budget_ms > 0
                    ? Math.min(100, Math.round((c.wcrt_ms / c.budget_ms) * 100))
                    : 100;
                return (
                  <tr key={c.chain_id}>
                    <td className="py-1.5 pr-3 font-mono">
                      <button
                        type="button"
                        onClick={() => onJumpToEntity(c.chain_id)}
                        className="text-cyan-600 hover:underline dark:text-cyan-400"
                      >
                        {c.chain_id}
                      </button>
                    </td>
                    <td className="py-1.5 pr-3">
                      <span className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${getAsilBadgeClasses(c.asil)}`}>
                        {c.asil}
                      </span>
                    </td>
                    <td className="py-1.5 pr-3 text-right font-mono">{c.budget_ms}ms</td>
                    <td className="py-1.5 pr-3 text-right font-mono">
                      {c.wcrt_ms !== null ? `${c.wcrt_ms.toFixed(2)}ms` : 'UNBOUNDED'}
                    </td>
                    <td className="py-1.5 pr-3 text-right font-mono">
                      {c.jitter_ms !== null ? `${c.jitter_ms.toFixed(2)}ms` : '-'}
                    </td>
                    <td className="py-1.5 pr-3">
                      <div className="h-2 w-28 overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800">
                        <div
                          className={`h-full ${
                            !c.within_budget
                              ? 'bg-rose-500'
                              : pct > 85
                                ? 'bg-amber-500'
                                : 'bg-emerald-500'
                          }`}
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                    </td>
                    <td className="py-1.5">
                      <span
                        className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                          c.within_budget
                            ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                            : 'bg-rose-500/15 text-rose-600 dark:text-rose-400'
                        }`}
                      >
                        {c.within_budget ? 'PASS' : 'FAIL'}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
