import { useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react';
import type { Data, Row, State } from './model';
import { caption, list, records } from './authoring';
import { formatBitrate } from '../lib/schemaVersion';
import type { ChainLatencyInfo, LinScheduleMetricsInfo } from '../types/graph';

interface LinSlot {
  frame_ref?: string;
  slot_type: 'unconditional' | 'event_triggered' | 'sporadic' | 'diagnostic';
  delay_ms: number;
  jitter_ms?: number;
  description?: string;
}

interface LinTable {
  id: string;
  name: string;
  operating_mode: string;
  slots: LinSlot[];
}

export interface LinSchedulePanelProps {
  project: State;
  readOnly?: boolean;
  linSchedules?: LinScheduleMetricsInfo[];
  chains?: ChainLatencyInfo[];
  onCommitBus: (busRow: Row, nextData: Data) => Promise<void>;
  onSelectEntity?: (id: string) => void;
}

function estimateLinFrameMs(dlc: number, bitrateBps: number): number {
  const safeBps = Math.max(1000, bitrateBps);
  const bits = 44 + 10 * Math.max(1, dlc);
  return ((bits * 1.4) / safeBps) * 1000;
}

export function LinSchedulePanel({
  project,
  readOnly = false,
  linSchedules = [],
  chains = [],
  onCommitBus,
  onSelectEntity,
}: LinSchedulePanelProps) {
  const linBuses = useMemo(
    () => records(project.rows, 'networks').filter((b) => b.data.bus_type === 'LIN'),
    [project.rows],
  );
  const framesById = useMemo(
    () => new Map(records(project.rows, 'frames').map((f) => [f.id, f])),
    [project.rows],
  );
  const bindings = useMemo(() => records(project.rows, 'communication_bindings'), [project.rows]);

  const [selectedBusId, setSelectedBusId] = useState(
    () =>
      linBuses.find((b) => list(b.data.lin_schedule_tables).length > 0)?.id ??
      linBuses[0]?.id ??
      '',
  );
  const activeBus = linBuses.find((b) => b.id === selectedBusId) ?? linBuses[0];

  const tables: LinTable[] = useMemo(() => {
    if (!activeBus) return [];
    return list(activeBus.data.lin_schedule_tables) as LinTable[];
  }, [activeBus]);

  const [selectedTableId, setSelectedTableId] = useState('');
  const activeTable =
    tables.find((t) => t.id === selectedTableId) ?? tables[0];

  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);

  if (linBuses.length === 0 || !activeBus) {
    return null;
  }

  const busFrameIds = bindings
    .filter((b) => b.data.frame_binding?.bus_ref === activeBus.id)
    .map((b) => String(b.data.frame_binding.frame_ref));

  const bitrateBps = Number(
    activeBus.data.bitrate_bps ?? (Number(activeBus.data.bitrate_kbps ?? 19.2) * 1000),
  );

  const slots = activeTable?.slots ?? [];
  const totalCycleMs = slots.reduce((sum, s) => sum + (Number(s.delay_ms) || 0), 0);
  const totalTxMs = slots.reduce((sum, s) => {
    const dlc = s.frame_ref ? Number(framesById.get(s.frame_ref)?.data.dlc ?? 8) : 8;
    return sum + estimateLinFrameMs(dlc, bitrateBps);
  }, 0);
  const utilizationPct = totalCycleMs > 0 ? (totalTxMs / totalCycleMs) * 100 : 0;

  const backendMetric = linSchedules.find(
    (m) => m.bus_id === activeBus.id && (!activeTable || m.table_id === activeTable.id),
  );

  async function saveTables(nextTables: LinTable[]) {
    if (!activeBus || readOnly) return;
    setSaving(true);
    try {
      await onCommitBus(activeBus, {
        ...activeBus.data,
        lin_schedule_tables: nextTables,
      });
    } finally {
      setSaving(false);
    }
  }

  function updateActiveSlots(nextSlots: LinSlot[]) {
    if (!activeTable) return;
    const nextTables = tables.map((t) =>
      t.id === activeTable.id ? { ...t, slots: nextSlots } : t,
    );
    void saveTables(nextTables);
  }

  function moveSlot(from: number, to: number) {
    if (to < 0 || to >= slots.length || from === to) return;
    const copy = [...slots];
    const [moved] = copy.splice(from, 1);
    if (moved) {
      copy.splice(to, 0, moved);
      updateActiveSlots(copy);
    }
  }

  function addDefaultTable() {
    const newId = `sched_${tables.length + 1}`;
    const defaultSlots: LinSlot[] =
      busFrameIds.length > 0
        ? busFrameIds.map((fid) => ({
            frame_ref: fid,
            slot_type: 'unconditional',
            delay_ms: 15,
          }))
        : [{ slot_type: 'diagnostic', delay_ms: 15 }];
    const nextTable: LinTable = {
      id: newId,
      name: tables.length === 0 ? 'NormalSchedule' : `ModeSchedule${tables.length + 1}`,
      operating_mode: tables.length === 0 ? 'normal' : `mode_${tables.length + 1}`,
      slots: defaultSlots,
    };
    setSelectedTableId(newId);
    void saveTables([...tables, nextTable]);
  }

  const affectedChains = chains.filter((c) =>
    (c.hops ?? []).some((h) => busFrameIds.includes(h.entity_id)),
  );

  return (
    <section
      aria-label="LIN Schedule Co-Design Panel"
      className="rounded-lg border border-slate-200 bg-white p-3 dark:border-slate-800 dark:bg-slate-900 space-y-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-2 dark:border-slate-800">
        <div>
          <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-700 dark:text-slate-200">
            LIN Schedule Co-Design ({caption(activeBus)})
          </h3>
          <p className="font-mono text-[11px] text-slate-500">
            Bitrate: {formatBitrate(activeBus.data.bitrate_bps, activeBus.data.bitrate_kbps)} ·
            Master: {activeBus.data.lin_master_ref ?? 'Auto-elected'} · Cycle:{' '}
            {totalCycleMs.toFixed(1)} ms · Utilization:{' '}
            <strong className={utilizationPct > 80 ? 'text-rose-600' : 'text-emerald-600'}>
              {(
                backendMetric?.utilization_pct ??
                (backendMetric?.utilization_worst != null
                  ? backendMetric.utilization_worst * 100
                  : utilizationPct)
              ).toFixed(1)}%
            </strong>
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {linBuses.length > 1 && (
            <select
              aria-label="Select LIN bus"
              value={activeBus.id}
              onChange={(e) => setSelectedBusId(e.target.value)}
              className="rounded border border-slate-300 bg-slate-50 px-2 py-1 text-xs dark:border-slate-700 dark:bg-slate-800"
            >
              {linBuses.map((b) => (
                <option key={b.id} value={b.id}>
                  {caption(b)}
                </option>
              ))}
            </select>
          )}
          {tables.length > 0 && (
            <select
              aria-label="Select LIN schedule operating mode"
              value={activeTable?.id ?? ''}
              onChange={(e) => setSelectedTableId(e.target.value)}
              className="rounded border border-slate-300 bg-slate-50 px-2 py-1 text-xs dark:border-slate-700 dark:bg-slate-800"
            >
              {tables.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name} ({t.operating_mode})
                </option>
              ))}
            </select>
          )}
          {!readOnly && (
            <button
              type="button"
              disabled={saving}
              onClick={addDefaultTable}
              className="inline-flex items-center gap-1 rounded border border-cyan-500/40 bg-cyan-500/10 px-2 py-1 text-xs text-cyan-700 dark:text-cyan-300"
            >
              <Plus size={12} /> Add Schedule Table
            </button>
          )}
        </div>
      </div>

      {!activeTable ? (
        <p className="text-xs text-slate-500">
          No LIN schedule tables defined yet. Add a schedule table to model exact slot delays and bus utilization.
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-slate-200 text-[11px] text-slate-500 dark:border-slate-800">
              <tr>
                <th className="py-1 pr-2">#</th>
                <th className="py-1 pr-2">Slot Target Frame</th>
                <th className="py-1 pr-2">Slot Type</th>
                <th className="py-1 pr-2 text-right">Delay (ms)</th>
                <th className="py-1 pr-2 text-right">Worst TX (ms)</th>
                <th className="py-1 pr-2">Status</th>
                {!readOnly && <th className="py-1">Order / Actions</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {slots.map((slot, idx) => {
                const dlc = slot.frame_ref ? Number(framesById.get(slot.frame_ref)?.data.dlc ?? 8) : 8;
                const txMs = estimateLinFrameMs(dlc, bitrateBps);
                const overrun = txMs > (Number(slot.delay_ms) || 0);
                return (
                  <tr
                    key={`${idx}-${slot.frame_ref ?? slot.slot_type}`}
                    draggable={!readOnly}
                    onDragStart={() => setDragIdx(idx)}
                    onDragOver={(e) => {
                      if (!readOnly && dragIdx !== null) e.preventDefault();
                    }}
                    onDrop={() => {
                      if (!readOnly && dragIdx !== null) {
                        moveSlot(dragIdx, idx);
                        setDragIdx(null);
                      }
                    }}
                  >
                    <td className="py-1 pr-2 font-mono">{idx + 1}</td>
                    <td className="py-1 pr-2 font-mono">
                      {!readOnly ? (
                        <select
                          aria-label={`Slot ${idx + 1} frame`}
                          value={slot.frame_ref ?? ''}
                          onChange={(e) => {
                            const next = slots.map((s, i) =>
                              i === idx
                                ? {
                                    ...s,
                                    frame_ref: e.target.value || undefined,
                                    slot_type: e.target.value ? 'unconditional' : 'diagnostic',
                                  }
                                : s,
                            );
                            updateActiveSlots(next as LinSlot[]);
                          }}
                          className="rounded border border-slate-300 bg-slate-50 px-1.5 py-0.5 text-[11px] dark:border-slate-700 dark:bg-slate-800"
                        >
                          <option value="">Diagnostic / MasterReq</option>
                          {busFrameIds.map((fid) => (
                            <option key={fid} value={fid}>
                              {fid}
                            </option>
                          ))}
                        </select>
                      ) : (
                        slot.frame_ref ?? 'MasterReq (diagnostic)'
                      )}
                    </td>
                    <td className="py-1 pr-2 font-mono">{slot.slot_type}</td>
                    <td className="py-1 pr-2 text-right font-mono">
                      {!readOnly ? (
                        <input
                          type="number"
                          step="0.5"
                          min="1"
                          aria-label={`Slot ${idx + 1} delay ms`}
                          defaultValue={slot.delay_ms}
                          onBlur={(e) => {
                            const val = Number(e.target.value);
                            if (Number.isFinite(val) && val > 0 && val !== slot.delay_ms) {
                              const next = slots.map((s, i) =>
                                i === idx ? { ...s, delay_ms: val } : s,
                              );
                              updateActiveSlots(next);
                            }
                          }}
                          className="w-16 rounded border border-slate-300 bg-slate-50 px-1 py-0.5 text-right font-mono text-[11px] dark:border-slate-700 dark:bg-slate-800"
                        />
                      ) : (
                        `${slot.delay_ms}ms`
                      )}
                    </td>
                    <td className="py-1 pr-2 text-right font-mono">{txMs.toFixed(2)}ms</td>
                    <td className="py-1 pr-2">
                      <span
                        className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
                          overrun
                            ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                            : 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                        }`}
                      >
                        {overrun ? 'OVERRUN' : 'OK'}
                      </span>
                    </td>
                    {!readOnly && (
                      <td className="py-1">
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            aria-label={`Move slot ${idx + 1} up`}
                            disabled={idx === 0 || saving}
                            onClick={() => moveSlot(idx, idx - 1)}
                          >
                            <ArrowUp size={12} />
                          </button>
                          <button
                            type="button"
                            aria-label={`Move slot ${idx + 1} down`}
                            disabled={idx === slots.length - 1 || saving}
                            onClick={() => moveSlot(idx, idx + 1)}
                          >
                            <ArrowDown size={12} />
                          </button>
                          <button
                            type="button"
                            aria-label={`Remove slot ${idx + 1}`}
                            disabled={saving}
                            onClick={() => updateActiveSlots(slots.filter((_, i) => i !== idx))}
                          >
                            <Trash2 size={12} />
                          </button>
                        </div>
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
          {!readOnly && (
            <button
              type="button"
              disabled={saving}
              onClick={() =>
                updateActiveSlots([
                  ...slots,
                  {
                    frame_ref: busFrameIds[0],
                    slot_type: busFrameIds[0] ? 'unconditional' : 'diagnostic',
                    delay_ms: 15,
                  },
                ])
              }
              className="mt-2 inline-flex items-center gap-1 rounded border border-slate-300 px-2 py-1 text-[11px] hover:bg-slate-100 dark:border-slate-700 dark:hover:bg-slate-800"
            >
              <Plus size={12} /> Add Slot
            </button>
          )}
        </div>
      )}

      {affectedChains.length > 0 && (
        <div className="border-t border-slate-200 pt-2 text-[11px] dark:border-slate-800">
          <strong>Linked Functional Chains:</strong>{' '}
          {affectedChains.map((c) => (
            <button
              key={c.chain_id}
              type="button"
              onClick={() => onSelectEntity?.(c.chain_id)}
              className="mr-2 rounded border border-slate-300 px-1.5 py-0.5 font-mono text-[10px] hover:bg-slate-100 dark:border-slate-700 dark:hover:bg-slate-800"
            >
              {c.chain_id}: {c.wcrt_ms != null ? `${c.wcrt_ms.toFixed(2)}ms` : 'UNBOUNDED'} /{' '}
              {c.budget_ms}ms ({c.within_budget ? 'PASS' : 'FAIL'})
            </button>
          ))}
        </div>
      )}
    </section>
  );
}
