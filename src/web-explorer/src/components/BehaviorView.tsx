import { ArrowDown, Clock, GitBranch, MessageSquare } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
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
  BehaviorViewpoint,
  ChainLatencyInfo,
  DiffResult,
  GraphPayload,
  SequenceInfo,
  StateMachineInfo,
} from '../types/graph';

interface BehaviorViewProps {
  snapshotId: string;
  payload: GraphPayload;
  selectedEntityId?: string | null;
  diffResult?: DiffResult | null;
  onJumpToEntity: (entityId: string) => void;
}

function summarizeTiming(chains: ChainLatencyInfo[]) {
  let minimumSlack: number | null = null;
  let overBudget = 0;
  let unbounded = 0;
  let unschedulable = 0;
  let missing = 0;
  const rows = [];
  for (const chain of chains) {
    const wcrt = chain.wcrt_ms;
    const hasFrameFailure = Boolean(chain.unschedulable_frames?.length);
    if (hasFrameFailure) unschedulable++;
    // Historical snapshots may omit slack. Never coerce an unbounded WCRT to zero.
    let slack = null;
    if (wcrt === null) {
      unbounded++;
    } else if (Number.isFinite(wcrt) && Number.isFinite(chain.budget_ms)) {
      slack =
        chain.slack_ms !== null && Number.isFinite(chain.slack_ms)
          ? chain.slack_ms
          : chain.budget_ms - wcrt;
      minimumSlack = minimumSlack === null ? slack : Math.min(minimumSlack, slack);
      // The engine compares before rounding slack. A frame failure can also
      // set within_budget to false, without a numeric overrun.
      if (slack < 0 || (slack === 0 && !hasFrameFailure && chain.within_budget === false)) {
        overBudget++;
      }
    } else {
      missing++;
    }
    rows.push({ chain, slack });
  }
  return { rows, minimumSlack, overBudget, unbounded, unschedulable, missing };
}

const POWER_CLASS_COLORS: Record<string, { border: string; bg: string; badge: string }> = {
  SLEEP: {
    border: '#6366f1',
    bg: 'rgba(99, 102, 241, 0.12)',
    badge: 'bg-indigo-500/20 text-indigo-700 dark:text-indigo-300',
  },
  STANDBY: {
    border: '#f59e0b',
    bg: 'rgba(245, 158, 11, 0.12)',
    badge: 'bg-amber-500/20 text-amber-700 dark:text-amber-300',
  },
  ACTIVE: {
    border: '#10b981',
    bg: 'rgba(16, 185, 129, 0.12)',
    badge: 'bg-emerald-500/20 text-emerald-700 dark:text-emerald-300',
  },
};

function transitionText(tr: StateMachineInfo['transitions'][number]) {
  return [
    tr.trigger,
    tr.guard && `[${tr.guard}]`,
    tr.max_duration_ms != null && `≤ ${tr.max_duration_ms} ms`,
  ].filter(Boolean).join(' ');
}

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

function SequenceDiagramSvg({ sequence }: { sequence: SequenceInfo }) {
  const participants = sequence.participants;
  const colW = 190;
  const padX = 32;
  const headerY = 24;
  const rowH = 54;
  const width = Math.max(540, participants.length * colW + padX * 2 + 64);
  const height = headerY + 60 + sequence.messages.length * rowH + 34;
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
          const isSelf = m.from_comp === m.to_comp || sIdx === dIdx;

          if (isSelf) {
            const loopW = 44;
            const loopH = 22;
            const pathD = `M ${x1} ${y} H ${x1 + loopW} V ${y + loopH} H ${x1 + 2}`;
            return (
              <g key={`${m.index}-${m.interface}`}>
                <path
                  d={pathD}
                  fill="none"
                  stroke="#06b6d4"
                  strokeWidth={1.6}
                  strokeDasharray={m.kind === 'reply' ? '5 3' : undefined}
                  markerEnd="url(#seq-arrow)"
                />
                <text
                  x={x1 + loopW + 6}
                  y={y + 14}
                  textAnchor="start"
                  fontSize={10.5}
                  fontFamily="monospace"
                  fill="currentColor"
                >
                  {mIdx + 1}. {m.label}
                </text>
              </g>
            );
          }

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

export function BehaviorView({
  snapshotId,
  payload,
  selectedEntityId,
  diffResult,
  onJumpToEntity,
}: BehaviorViewProps) {
  const behavior: BehaviorViewpoint | undefined = payload.viewpoints.behavior;
  const stateMachines = useMemo(() => behavior?.state_machines ?? [], [behavior?.state_machines]);
  const sequences = useMemo(() => behavior?.sequences ?? [], [behavior?.sequences]);
  const timing = behavior?.timing;
  const constraints = useMemo(
    () => behavior?.timing_constraints ?? [],
    [behavior?.timing_constraints],
  );
  const timingChains = useMemo(() => timing?.chains ?? [], [timing?.chains]);
  const summary = useMemo(() => summarizeTiming(timingChains), [timingChains]);
  const wcrtHeading = useRef<HTMLHeadingElement>(null);
  const canRta = useMemo(() => timing?.can_rta ?? [], [timing?.can_rta]);
  const linSchedules = useMemo(() => {
    if (timing?.lin_schedules && timing.lin_schedules.length > 0) {
      return timing.lin_schedules;
    }
    return canRta.flatMap((b) =>
      (b.lin_schedules ?? []).map((s) => ({
        ...s,
        bus_id: s.bus_id ?? b.bus_id,
        bus_name: s.bus_name ?? b.bus_name,
        bitrate_bps: s.bitrate_bps ?? Math.round((b.bitrate_kbps ?? 19.2) * 1000),
      })),
    );
  }, [timing?.lin_schedules, canRta]);
  const [expandedChainId, setExpandedChainId] = useState<string | null>(null);

  const [activeSmId, setActiveSmId] = useState<string>(stateMachines[0]?.id ?? '');
  const [activeSeqId, setActiveSeqId] = useState<string>(sequences[0]?.id ?? '');
  const [selectedStateName, setSelectedStateName] = useState<string | null>(null);
  const [rfNodes, setRfNodes] = useState<Node[]>([]);
  const [rfEdges, setRfEdges] = useState<Edge[]>([]);
  const [layoutSeq, setLayoutSeq] = useState<string>('');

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

  // Respond to external entity jumps (sm:*, seq:*, tc:*)
  useEffect(() => {
    if (!selectedEntityId) {
      return;
    }
    if (stateMachines.some((sm) => sm.id === selectedEntityId)) {
      setActiveSmId(selectedEntityId);
      setSelectedStateName(null);
    } else if (sequences.some((s) => s.id === selectedEntityId)) {
      setActiveSeqId(selectedEntityId);
    }
  }, [selectedEntityId, stateMachines, sequences]);

  useEffect(() => {
    if (!activeSm) {
      setRfNodes([]);
      setRfEdges([]);
      setLayoutSeq('');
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
                    <span
                      className={`rounded px-1.5 py-0.5 text-[9px] font-semibold ${palette.badge}`}
                    >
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
              color: 'var(--arction-text)',
              padding: '8px 10px',
            },
          };
        });
        // Opposite edges share a midpoint. Show their conditions below the canvas.
        const edges: Edge[] = activeSm.transitions.map((tr, i) => ({
          ...layoutEdges[i]!,
          ariaLabel: `${tr.from} → ${tr.to} ${transitionText(tr)}`,
          markerEnd: { type: MarkerType.ArrowClosed },
          style: { stroke: '#06b6d4', strokeWidth: 1.5 },
        }));
        setRfNodes(nodes);
        setRfEdges(edges);
        setLayoutSeq(`${snapshotId}::${activeSm.id}::${nodes.length}`);
      },
    );

    return () => {
      cancelled = true;
    };
  }, [snapshotId, activeSm]);

  const selectedState = activeSm?.states.find((s) => s.name === selectedStateName) ?? null;
  const activeSmDiff = activeSm ? diffResult?.statusById.get(activeSm.id) : undefined;
  const activeSeqDiff = activeSeq ? diffResult?.statusById.get(activeSeq.id) : undefined;

  return (
    <div className="flex h-full flex-col gap-4 overflow-y-auto p-4">
      <section
        aria-label="Timing summary"
        className="flex flex-wrap items-center gap-x-6 gap-y-2 rounded-lg border border-slate-200 bg-white px-4 py-3 text-xs dark:border-slate-800 dark:bg-slate-900"
      >
        <h2 className="flex items-center gap-2 text-sm font-semibold">
          <Clock className="h-4 w-4 text-cyan-500" />
          Timing
        </h2>
        {summary.rows.length === 0 ? (
          <span className="text-slate-500 dark:text-slate-400">
            No chain timing results in this snapshot.
          </span>
        ) : (
          <>
            <span
              className={summary.overBudget ? 'font-semibold text-rose-700 dark:text-rose-300' : ''}
            >
              {summary.overBudget} of {summary.rows.length} over budget
            </span>
            <span>
              Minimum slack{' '}
              <strong className="font-mono">
                {summary.minimumSlack === null
                  ? 'unavailable'
                  : `${summary.minimumSlack.toFixed(3)} ms`}
              </strong>
            </span>
            {summary.unbounded > 0 && (
              <span className="text-rose-700 dark:text-rose-300">{summary.unbounded} unbounded</span>
            )}
            {summary.unschedulable > 0 && (
              <span className="text-rose-700 dark:text-rose-300">
                {summary.unschedulable} with unschedulable frames
              </span>
            )}
            {summary.missing > 0 && (
              <span className="text-amber-700 dark:text-amber-300">{summary.missing} incomplete</span>
            )}
          </>
        )}
        {(summary.rows.length > 0 || canRta.length > 0) && (
          <button
            type="button"
            className="ml-auto inline-flex items-center gap-1 rounded px-2 py-1 text-cyan-700 hover:underline dark:text-cyan-400"
            onClick={() => {
              wcrtHeading.current?.focus({ preventScroll: true });
              wcrtHeading.current?.scrollIntoView({ block: 'start' });
            }}
          >
            View WCRT
            <ArrowDown className="h-3.5 w-3.5" />
          </button>
        )}
      </section>

      {/* State Machine Diagram */}
      <section className="rounded-lg border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <GitBranch className="h-4 w-4 text-cyan-500" />
            <h2 className="text-sm font-semibold">State Machines (Power &amp; System Modes)</h2>
            {activeSmDiff && activeSmDiff !== 'unchanged' && (
              <span
                className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase ${getDiffBadgeClasses(
                  activeSmDiff,
                )}`}
              >
                {activeSmDiff}
              </span>
            )}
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
          <p className="text-xs text-slate-500">
            No behavioral state machines declared in this snapshot.
          </p>
        ) : (
          <div className="grid gap-3 lg:grid-cols-3">
            <div className="h-72 rounded-lg border border-slate-200 bg-slate-50 lg:col-span-2 dark:border-slate-800 dark:bg-slate-950">
              <ReactFlowProvider>
                <ReactFlow
                  nodes={rfNodes}
                  edges={rfEdges}
                  fitView
                  nodesDraggable={false}
                  nodesConnectable={false}
                  proOptions={{ hideAttribution: true }}
                  onNodeClick={(_evt, node) => setSelectedStateName(node.id)}
                >
                  <FitViewOnLayout layoutKey={layoutSeq} />
                  <Background gap={16} size={1} />
                  <Controls showInteractive={false} />
                </ReactFlow>
              </ReactFlowProvider>
            </div>
            <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs dark:border-slate-800 dark:bg-slate-950">
              <div className="flex items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={() => onJumpToEntity(activeSm.id)}
                  className="truncate font-mono font-semibold text-cyan-700 hover:underline dark:text-cyan-400"
                >
                  {activeSm.id}
                </button>
                <span
                  className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${getAsilBadgeClasses(
                    activeSm.asil,
                  )}`}
                >
                  {activeSm.asil}
                </span>
              </div>
              <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                Click a state to inspect active chains.
              </p>
              {selectedState ? (
                <div className="mt-3 space-y-2 border-t border-slate-200 pt-2 dark:border-slate-800">
                  <div className="font-mono text-xs font-semibold">
                    State: {selectedState.name} ({selectedState.power_class})
                  </div>
                  {selectedState.description && (
                    <p className="text-[11px] text-slate-600 dark:text-slate-400">
                      {selectedState.description}
                    </p>
                  )}
                  <div>
                    <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
                      Active Functional Chains
                    </div>
                    {selectedState.active_chains.length === 0 ? (
                      <p className="text-[11px] text-slate-500 dark:text-slate-400">None</p>
                    ) : (
                      <ul className="mt-1 space-y-1">
                        {selectedState.active_chains.map((cid) => (
                          <li key={cid}>
                            <button
                              type="button"
                              onClick={() => onJumpToEntity(cid)}
                              className="font-mono text-[11px] text-cyan-700 hover:underline dark:text-cyan-400"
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
                      <span className="text-[10px] text-slate-500 dark:text-slate-400">
                        {st.power_class} · {st.active_chains.length} chain(s)
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
            {activeSm.transitions.length > 0 && (
              <ul
                aria-label="State transitions"
                className="grid gap-2 text-[11px] [overflow-wrap:anywhere] lg:col-span-3 lg:grid-cols-2"
              >
                {activeSm.transitions.map((tr, i) => (
                  <li key={i}>
                    <strong className="mr-2 text-cyan-700 dark:text-cyan-400">
                      {tr.from} → {tr.to}
                    </strong>
                    {transitionText(tr)}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </section>

      {/* Sequence Diagram */}
      <section className="rounded-lg border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <MessageSquare className="h-4 w-4 text-cyan-500" />
            <h2 className="text-sm font-semibold">Sequence Interactions</h2>
            {activeSeqDiff && activeSeqDiff !== 'unchanged' && (
              <span
                className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase ${getDiffBadgeClasses(
                  activeSeqDiff,
                )}`}
              >
                {activeSeqDiff}
              </span>
            )}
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

      {/* WCRT Latency, CAN RTA & Timing Constraints */}
      <section className="rounded-lg border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900 space-y-5">
        <div>
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <Clock className="h-4 w-4 text-cyan-500" />
              <h2 ref={wcrtHeading} tabIndex={-1} className="scroll-mt-4 text-sm font-semibold">
                WCRT End-to-End Latency &amp; CAN RTA ({timing?.latency_model ?? 'wcrt'})
              </h2>
              <span
                className="rounded border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 font-mono text-[10px] font-semibold text-amber-800 dark:text-amber-300"
                title={
                  timing?.ftti_notice ??
                  'Communication timing budget only. ISO 26262 FTTI is not evaluated here.'
                }
              >
                Communication Budget Only · FTTI Not Evaluated
              </span>
            </div>
            <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
              {constraints.length} TimingConstraint(s) · {canRta.length} Bus(es)
              {linSchedules.length > 0 ? ` · ${linSchedules.length} LIN Schedule(s)` : ''}
            </span>
          </div>
          {timing?.ftti_notice && (
            <p className="mb-3 rounded border border-amber-500/30 bg-amber-500/5 px-2.5 py-1.5 text-[11px] text-amber-800 dark:text-amber-200">
              {timing.ftti_notice}
            </p>
          )}

          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200 text-[11px] text-slate-500 dark:border-slate-800 dark:text-slate-400">
                <tr>
                  <th className="py-1.5 pr-3">Functional Chain</th>
                  <th className="py-1.5 pr-3">ASIL</th>
                  <th className="py-1.5 pr-3 text-right">Budget</th>
                  <th className="py-1.5 pr-3 text-right">WCRT</th>
                  <th className="py-1.5 pr-3 text-right">Jitter</th>
                  <th className="py-1.5 pr-3 text-right">Slack</th>
                  <th className="py-1.5">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800/60">
                {summary.rows.map(({ chain: c, slack }) => {
                  const chainDiff = diffResult?.statusById.get(c.chain_id);
                  const pct =
                    slack !== null && c.budget_ms > 0
                      ? Math.round((1 - slack / c.budget_ms) * 100)
                      : null;
                  const incomplete = slack === null && c.wcrt_ms !== null;
                  const hops =
                    c.hops && c.hops.length > 0
                      ? c.hops
                      : (c.critical_path ?? []).filter(
                          (item): item is Exclude<typeof item, string> =>
                            typeof item === 'object' && item !== null,
                        );
                  const isExpanded = expandedChainId === c.chain_id;
                  return [
                    <tr key={c.chain_id}>
                      <td className="py-1.5 pr-3 font-mono">
                        <div className="flex items-center gap-1.5">
                          {hops.length > 0 && (
                            <button
                              type="button"
                              aria-label={`Toggle hop breakdown for ${c.chain_id}`}
                              onClick={() =>
                                setExpandedChainId(isExpanded ? null : c.chain_id)
                              }
                              className="rounded border border-slate-300 px-1 text-[10px] text-slate-600 hover:bg-slate-100 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                            >
                              {isExpanded ? '▾' : '▸'} {hops.length}
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => onJumpToEntity(c.chain_id)}
                            className="text-cyan-700 hover:underline dark:text-cyan-400"
                          >
                            {c.chain_id}
                          </button>
                          {chainDiff && chainDiff !== 'unchanged' && (
                            <span
                              className={`rounded border px-1 py-0.5 text-[9px] font-semibold uppercase ${getDiffBadgeClasses(
                                chainDiff,
                              )}`}
                            >
                              {chainDiff}
                            </span>
                          )}
                        </div>
                        {c.assumed_wcet_components && c.assumed_wcet_components.length > 0 && (
                          <div className="mt-0.5 text-[10px] text-amber-700 dark:text-amber-300">
                            Assumed WCET: {c.assumed_wcet_components.join(', ')}
                          </div>
                        )}
                        {c.unschedulable_frames && c.unschedulable_frames.length > 0 && (
                          <div className="mt-0.5 text-[10px] text-rose-700 dark:text-rose-300">
                            Unschedulable: {c.unschedulable_frames.join(', ')}
                          </div>
                        )}
                      </td>
                      <td className="py-1.5 pr-3">
                        <span
                          className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${getAsilBadgeClasses(
                            c.asil,
                          )}`}
                        >
                          {c.asil}
                        </span>
                      </td>
                      <td className="py-1.5 pr-3 text-right font-mono">
                        {Number.isFinite(c.budget_ms) ? `${c.budget_ms}ms` : '—'}
                      </td>
                      <td className="py-1.5 pr-3 text-right font-mono">
                        {c.wcrt_ms === null
                          ? 'UNBOUNDED'
                          : Number.isFinite(c.wcrt_ms)
                            ? `${c.wcrt_ms.toFixed(3)}ms`
                            : '—'}
                      </td>
                      <td className="py-1.5 pr-3 text-right font-mono">
                        {c.jitter_ms != null ? `${c.jitter_ms.toFixed(3)}ms` : '-'}
                      </td>
                      <td className="py-1.5 pr-3 text-right font-mono">
                        {slack === null ? '—' : `${slack.toFixed(3)}ms`}
                        {pct !== null && (
                          <div
                            title={`${pct}% of budget used`}
                            className="ml-auto mt-1 h-1 w-16 overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800"
                          >
                            <div
                              className={`h-full ${
                                !c.within_budget
                                  ? 'bg-rose-500'
                                  : pct > 85 ? 'bg-amber-500' : 'bg-emerald-500'
                              }`}
                              style={{ width: `${Math.min(100, pct)}%` }}
                            />
                          </div>
                        )}
                      </td>
                      <td className="py-1.5">
                        <div className="flex flex-wrap items-center gap-1">
                          <span
                            className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                              incomplete
                                ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                                : c.within_budget
                                  ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                                  : 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                            }`}
                          >
                            {incomplete ? 'INCOMPLETE' : c.within_budget ? 'PASS' : 'FAIL'}
                          </span>
                          <span className="rounded bg-slate-100 px-1 py-0.5 font-mono text-[9px] text-slate-600 dark:bg-slate-800 dark:text-slate-400">
                            FTTI: N/E
                          </span>
                        </div>
                      </td>
                    </tr>,
                    isExpanded && hops.length > 0 ? (
                      <tr key={`${c.chain_id}-hops`} className="bg-slate-50/70 dark:bg-slate-950/60">
                        <td colSpan={7} className="px-3 py-2.5">
                          <div className="space-y-2">
                            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                              <span className="font-semibold text-slate-700 dark:text-slate-200">
                                Hop-by-Hop Timing Decomposition ({hops.length} hops)
                              </span>
                              <span className="font-mono text-[10px] text-slate-500">
                                Budget: {c.budget_ms}ms · WCRT:{' '}
                                {c.wcrt_ms != null ? `${c.wcrt_ms.toFixed(3)}ms` : 'UNBOUNDED'}
                              </span>
                            </div>
                            {/* Stacked timing contribution bar */}
                            <div
                              className="flex h-3 w-full overflow-hidden rounded bg-slate-200 dark:bg-slate-800"
                              aria-label={`Timing breakdown bar for ${c.chain_id}`}
                            >
                              {hops.map((hop, hIdx) => {
                                const hopMs = hop.total_ms ?? hop.latency_ms ?? 0;
                                const denom = Math.max(c.wcrt_ms ?? 0, c.budget_ms || 1, 0.001);
                                const widthPct = Math.max(2, (hopMs / denom) * 100);
                                const barColor =
                                  hop.kind === 'component'
                                    ? 'bg-cyan-500'
                                    : hop.kind === 'frame'
                                      ? 'bg-indigo-500'
                                      : hop.kind === 'routing'
                                        ? 'bg-amber-500'
                                        : 'bg-emerald-500';
                                return (
                                  <div
                                    key={`${hop.entity_id}-${hIdx}`}
                                    style={{ width: `${Math.min(100, widthPct)}%` }}
                                    title={`${hop.label}: ${hopMs.toFixed(3)} ms (${hop.source_kind ?? 'model_default'})`}
                                    className={`${barColor} border-r border-white/40`}
                                  />
                                );
                              })}
                            </div>
                            <table className="w-full text-left font-mono text-[10px]">
                              <thead className="border-b border-slate-200 text-slate-500 dark:border-slate-800">
                                <tr>
                                  <th className="py-1 pr-2">Hop</th>
                                  <th className="py-1 pr-2">Kind</th>
                                  <th className="py-1 pr-2 text-right">Period</th>
                                  <th className="py-1 pr-2 text-right">WCET/BCET</th>
                                  <th className="py-1 pr-2 text-right">Queue/TX/GW</th>
                                  <th className="py-1 pr-2 text-right">Total</th>
                                  <th className="py-1 pr-2">Source</th>
                                  <th className="py-1">Assumptions</th>
                                </tr>
                              </thead>
                              <tbody className="divide-y divide-slate-200/60 dark:divide-slate-800/60">
                                {hops.map((hop, hIdx) => {
                                  const src = hop.source_kind ?? 'model_default';
                                  const srcClass =
                                    src === 'measured'
                                      ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                                      : src === 'estimated'
                                        ? 'bg-sky-500/15 text-sky-700 dark:text-sky-300'
                                        : 'bg-amber-500/15 text-amber-700 dark:text-amber-300';
                                  return (
                                    <tr key={`${hop.entity_id}-${hIdx}`}>
                                      <td className="py-1 pr-2">
                                        <button
                                          type="button"
                                          onClick={() => onJumpToEntity(hop.entity_id)}
                                          className="text-cyan-700 hover:underline dark:text-cyan-400"
                                        >
                                          {hop.label}
                                        </button>
                                      </td>
                                      <td className="py-1 pr-2">{hop.kind}</td>
                                      <td className="py-1 pr-2 text-right">
                                        {hop.period_ms != null ? `${hop.period_ms}ms` : '—'}
                                      </td>
                                      <td className="py-1 pr-2 text-right">
                                        {hop.wcet_ms != null ? `${hop.wcet_ms}ms` : '—'}
                                        {hop.bcet_ms != null ? ` / ${hop.bcet_ms}ms` : ''}
                                      </td>
                                      <td className="py-1 pr-2 text-right">
                                        {hop.queuing_ms != null ? `Q:${hop.queuing_ms.toFixed(2)}` : ''}
                                        {hop.tx_ms != null ? ` TX:${hop.tx_ms.toFixed(2)}` : ''}
                                        {hop.gateway_ms != null ? ` GW:${hop.gateway_ms.toFixed(2)}` : ''}
                                        {hop.queuing_ms == null &&
                                        hop.tx_ms == null &&
                                        hop.gateway_ms == null
                                          ? '—'
                                          : ''}
                                      </td>
                                      <td className="py-1 pr-2 text-right font-semibold">
                                        {(hop.total_ms ?? hop.latency_ms ?? 0).toFixed(3)}ms
                                      </td>
                                      <td className="py-1 pr-2">
                                        <span className={`rounded px-1 py-0.5 text-[9px] font-semibold ${srcClass}`}>
                                          {src}
                                        </span>
                                      </td>
                                      <td className="py-1 text-slate-600 dark:text-slate-400">
                                        {hop.assumptions?.length ? hop.assumptions.join('; ') : '—'}
                                      </td>
                                    </tr>
                                  );
                                })}
                              </tbody>
                            </table>
                          </div>
                        </td>
                      </tr>
                    ) : null,
                  ];
                })}
              </tbody>
            </table>
          </div>
        </div>

        {/* CAN RTA Bus Schedulability Table */}
        {canRta.length > 0 && (
          <div className="border-t border-slate-200 pt-4 dark:border-slate-800">
            <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-600 dark:text-slate-300">
              CAN RTA Bus Schedulability ({canRta.length})
            </h3>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-200 text-[11px] text-slate-500 dark:border-slate-800 dark:text-slate-400">
                  <tr>
                    <th className="py-1.5 pr-3">Bus</th>
                    <th className="py-1.5 pr-3">Type</th>
                    <th className="py-1.5 pr-3 text-right">Bitrate</th>
                    <th className="py-1.5 pr-3 text-right">Frames</th>
                    <th className="py-1.5 pr-3 text-right">Utilization</th>
                    <th className="py-1.5 pr-3 text-right">Worst Frame WCRT</th>
                    <th className="py-1.5">Schedulability</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800/60">
                  {canRta.map((bus) => {
                    const busDiff = diffResult?.statusById.get(bus.bus_id);
                    return (
                      <tr key={bus.bus_id}>
                        <td className="py-1.5 pr-3 font-mono">
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => onJumpToEntity(bus.bus_id)}
                              className="text-cyan-700 hover:underline dark:text-cyan-400"
                            >
                              {bus.bus_name}
                            </button>
                            <span className="text-[10px] text-slate-500 dark:text-slate-400">
                              ({bus.bus_id})
                            </span>
                            {busDiff && busDiff !== 'unchanged' && (
                              <span
                                className={`rounded border px-1 py-0.5 text-[9px] font-semibold uppercase ${getDiffBadgeClasses(
                                  busDiff,
                                )}`}
                              >
                                {busDiff}
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="py-1.5 pr-3 font-mono text-[11px]">{bus.bus_type}</td>
                        <td className="py-1.5 pr-3 text-right font-mono">
                          {bus.bitrate_kbps} kbps
                          {bus.data_bitrate_kbps ? ` / ${bus.data_bitrate_kbps} kbps` : ''}
                        </td>
                        <td className="py-1.5 pr-3 text-right font-mono">{bus.frame_count}</td>
                        <td className="py-1.5 pr-3 text-right font-mono">
                          {bus.utilization_pct.toFixed(2)}%
                        </td>
                        <td className="py-1.5 pr-3 text-right font-mono">
                          {bus.worst_frame_wcrt_ms.toFixed(2)}ms
                        </td>
                        <td className="py-1.5">
                          <span
                            className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                              bus.all_schedulable
                                ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                                : 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                            }`}
                          >
                            {bus.all_schedulable ? 'SCHEDULABLE' : 'UNSCHEDULABLE'}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* LIN Schedule Timing Table (NET06) */}
        {linSchedules.length > 0 && (
          <div className="border-t border-slate-200 pt-4 dark:border-slate-800">
            <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-600 dark:text-slate-300">
              LIN Schedule Tables ({linSchedules.length})
            </h3>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-200 text-[11px] text-slate-500 dark:border-slate-800 dark:text-slate-400">
                  <tr>
                    <th className="py-1.5 pr-3">Bus / Schedule</th>
                    <th className="py-1.5 pr-3">Mode</th>
                    <th className="py-1.5 pr-3 text-right">Bitrate</th>
                    <th className="py-1.5 pr-3 text-right">Cycle</th>
                    <th className="py-1.5 pr-3 text-right">Utilization</th>
                    <th className="py-1.5">Overruns</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800/60">
                  {linSchedules.map((sch) => {
                    const bps = sch.bitrate_bps ?? 19200;
                    const cycleMs = sch.cycle_time_ms ?? sch.total_cycle_ms ?? 0;
                    const utilPct =
                      sch.utilization_pct != null
                        ? sch.utilization_pct
                        : sch.utilization_worst != null
                          ? sch.utilization_worst * 100
                          : 0;
                    const overrunCount =
                      sch.overrun_slots != null
                        ? sch.overrun_slots.length
                        : (sch.slot_overruns ?? 0);
                    return (
                      <tr key={`${sch.bus_id}:${sch.table_id}`}>
                        <td className="py-1.5 pr-3 font-mono">
                          <button
                            type="button"
                            onClick={() => onJumpToEntity(sch.bus_id)}
                            className="text-cyan-700 hover:underline dark:text-cyan-400"
                          >
                            {sch.bus_name}
                          </button>{' '}
                          / {sch.table_name}
                        </td>
                        <td className="py-1.5 pr-3 font-mono text-[11px]">{sch.operating_mode}</td>
                        <td className="py-1.5 pr-3 text-right font-mono">
                          {(bps / 1000).toFixed(1)} kbps ({bps} bit/s)
                        </td>
                        <td className="py-1.5 pr-3 text-right font-mono">
                          {cycleMs.toFixed(1)}ms ({sch.slots?.length ?? 0} slots)
                        </td>
                        <td className="py-1.5 pr-3 text-right font-mono">
                          {utilPct.toFixed(1)}%
                        </td>
                        <td className="py-1.5">
                          <span
                            className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                              overrunCount === 0
                                ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                                : 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                            }`}
                          >
                            {overrunCount === 0 ? 'OK' : `${overrunCount} OVERRUN`}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* Timing Constraints Table */}
        {constraints.length > 0 && (
          <div className="border-t border-slate-200 pt-4 dark:border-slate-800">
            <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-600 dark:text-slate-300">
              Timing Constraints ({constraints.length})
            </h3>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-200 text-[11px] text-slate-500 dark:border-slate-800 dark:text-slate-400">
                  <tr>
                    <th className="py-1.5 pr-3">Constraint</th>
                    <th className="py-1.5 pr-3">Kind</th>
                    <th className="py-1.5 pr-3">ASIL</th>
                    <th className="py-1.5 pr-3">Target</th>
                    <th className="py-1.5 pr-3 text-right">Max</th>
                    <th className="py-1.5 text-right">Max Jitter</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800/60">
                  {constraints.map((tc) => {
                    const isSelected = selectedEntityId === tc.id;
                    const tcDiff = diffResult?.statusById.get(tc.id);
                    return (
                      <tr
                        key={tc.id}
                        className={isSelected ? 'bg-cyan-500/10' : undefined}
                      >
                        <td className="py-1.5 pr-3">
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => onJumpToEntity(tc.id)}
                              className="font-mono text-cyan-700 hover:underline dark:text-cyan-400"
                            >
                              {tc.id}
                            </button>
                            {tcDiff && tcDiff !== 'unchanged' && (
                              <span
                                className={`rounded border px-1 py-0.5 font-mono text-[9px] font-semibold uppercase ${getDiffBadgeClasses(
                                  tcDiff,
                                )}`}
                              >
                                {tcDiff}
                              </span>
                            )}
                          </div>
                          <div className="text-[11px] text-slate-600 dark:text-slate-400">
                            {tc.name}
                          </div>
                        </td>
                        <td className="py-1.5 pr-3 font-mono text-[11px]">{tc.kind}</td>
                        <td className="py-1.5 pr-3">
                          <span
                            className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${getAsilBadgeClasses(
                              tc.asil,
                            )}`}
                          >
                            {tc.asil}
                          </span>
                        </td>
                        <td className="py-1.5 pr-3 font-mono text-[11px]">
                          {tc.chain_ref ? (
                            <button
                              type="button"
                              onClick={() => onJumpToEntity(tc.chain_ref!)}
                              className="text-cyan-700 hover:underline dark:text-cyan-400"
                            >
                              {tc.chain_ref}
                            </button>
                          ) : tc.transition_from || tc.transition_to ? (
                            <span>
                              {tc.transition_from ?? '*'} &rarr; {tc.transition_to ?? '*'}
                            </span>
                          ) : (
                            '-'
                          )}
                        </td>
                        <td className="py-1.5 pr-3 text-right font-mono">{tc.max_ms}ms</td>
                        <td className="py-1.5 text-right font-mono">
                          {tc.max_jitter_ms !== null ? `${tc.max_jitter_ms}ms` : '-'}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
