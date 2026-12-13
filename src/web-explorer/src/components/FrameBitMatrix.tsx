import { useEffect, useMemo, useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import { getAsilBadgeClasses, getDiffBadgeClasses } from '../lib/badgeStyles';
import type { BitSignalInfo, DiffResult, FrameLayout } from '../types/graph';

export interface BitGridCell {
  byte: number;
  bit: number;
  bitIndex: number;
  signal: BitSignalInfo | null;
  colorIndex: number | null;
  overlap?: boolean;
}

export interface BitGridRow {
  byteIndex: number;
  cells: BitGridCell[];
}

export interface FrameBitGrid {
  dlc: number;
  totalBits: number;
  rows: BitGridRow[];
  overlaps: number[];
}

const SIGNAL_PALETTE = [
  'bg-cyan-500/25 border-cyan-500/60 text-cyan-800 dark:text-cyan-200',
  'bg-indigo-500/25 border-indigo-500/60 text-indigo-800 dark:text-indigo-200',
  'bg-emerald-500/25 border-emerald-500/60 text-emerald-800 dark:text-emerald-200',
  'bg-amber-500/25 border-amber-500/60 text-amber-800 dark:text-amber-200',
  'bg-violet-500/25 border-violet-500/60 text-violet-800 dark:text-violet-200',
  'bg-rose-500/25 border-rose-500/60 text-rose-800 dark:text-rose-200',
  'bg-teal-500/25 border-teal-500/60 text-teal-800 dark:text-teal-200',
  'bg-fuchsia-500/25 border-fuchsia-500/60 text-fuchsia-800 dark:text-fuchsia-200',
];

/**
 * Pure helper mapping a FrameLayout's signals and occupied bit indices onto an 8-bit x DLC-byte matrix.
 */
export function buildFrameBitGrid(frame: FrameLayout): FrameBitGrid {
  const dlc = frame.bit_layout.dlc || frame.dlc;
  const totalBits = dlc * 8;
  const occupancy = new Map<number, { signal: BitSignalInfo; colorIndex: number }>();
  const overlapSet = new Set<number>();

  frame.bit_layout.signals.forEach((sig, idx) => {
    const colorIndex = idx % SIGNAL_PALETTE.length;
    const bitList =
      sig.occupied_bits.length > 0
        ? sig.occupied_bits
        : sig.byte_cells.map((c) => c.byte * 8 + c.bit);

    for (const bitIdx of bitList) {
      if (bitIdx < 0 || bitIdx >= totalBits) {
        continue;
      }
      if (occupancy.has(bitIdx)) {
        overlapSet.add(bitIdx);
      } else {
        occupancy.set(bitIdx, { signal: sig, colorIndex });
      }
    }
  });

  const rows: BitGridRow[] = [];
  for (let byteIndex = 0; byteIndex < dlc; byteIndex++) {
    const cells: BitGridCell[] = [];
    for (let bit = 7; bit >= 0; bit--) {
      const bitIndex = byteIndex * 8 + bit;
      const entry = occupancy.get(bitIndex);
      cells.push({
        byte: byteIndex,
        bit,
        bitIndex,
        signal: entry?.signal ?? null,
        colorIndex: entry?.colorIndex ?? null,
        overlap: overlapSet.has(bitIndex),
      });
    }
    rows.push({ byteIndex, cells });
  }

  return {
    dlc,
    totalBits,
    rows,
    overlaps: Array.from(overlapSet).sort((a, b) => a - b),
  };
}

interface FrameBitMatrixProps {
  frames: FrameLayout[];
  baseFrames?: FrameLayout[];
  diffResult?: DiffResult | null;
  selectedEntityId?: string | null;
  selectedBusId: string | null;
  onSelectEntity: (entityId: string) => void;
}

export function FrameBitMatrix({
  frames,
  baseFrames,
  diffResult,
  selectedEntityId,
  selectedBusId,
  onSelectEntity,
}: FrameBitMatrixProps) {
  const [query, setQuery] = useState('');
  const [selectedFrameId, setSelectedFrameId] = useState<string>('');
  const [hoveredSignalRef, setHoveredSignalRef] = useState<string | null>(null);

  const mergedFrames = useMemo(() => {
    if (!baseFrames || !diffResult) {
      return frames;
    }
    const existing = new Set(frames.map((f) => f.id));
    const removed = baseFrames.filter(
      (f) => !existing.has(f.id) && diffResult.statusById.get(f.id) === 'removed',
    );
    return [...frames, ...removed];
  }, [frames, baseFrames, diffResult]);

  const filteredFrames = useMemo(() => {
    const q = query.trim().toLowerCase();
    return mergedFrames.filter((f) => {
      if (selectedBusId && !f.bindings.some((b) => b.bus_ref === selectedBusId)) {
        return false;
      }
      if (!q) {
        return true;
      }
      return (
        f.id.toLowerCase().includes(q) ||
        f.name.toLowerCase().includes(q) ||
        f.can_id_hex.toLowerCase().includes(q) ||
        f.bit_layout.signals.some(
          (s) => s.name.toLowerCase().includes(q) || s.signal_ref.toLowerCase().includes(q),
        )
      );
    });
  }, [mergedFrames, selectedBusId, query]);

  useEffect(() => {
    if (!selectedEntityId) {
      return;
    }
    const directFrame = filteredFrames.find((f) => f.id === selectedEntityId);
    if (directFrame) {
      setSelectedFrameId(directFrame.id);
      return;
    }
    const containingFrame = filteredFrames.find((f) =>
      f.bit_layout.signals.some((s) => s.signal_ref === selectedEntityId),
    );
    if (containingFrame) {
      setSelectedFrameId(containingFrame.id);
    }
  }, [selectedEntityId, filteredFrames]);

  useEffect(() => {
    if (filteredFrames.length === 0) {
      setSelectedFrameId('');
      return;
    }
    if (!filteredFrames.some((f) => f.id === selectedFrameId)) {
      const first = filteredFrames[0];
      if (first) {
        setSelectedFrameId(first.id);
      }
    }
  }, [filteredFrames, selectedFrameId]);

  const activeFrame = useMemo(
    () => filteredFrames.find((f) => f.id === selectedFrameId) ?? filteredFrames[0] ?? null,
    [filteredFrames, selectedFrameId],
  );

  const grid = useMemo(() => (activeFrame ? buildFrameBitGrid(activeFrame) : null), [activeFrame]);

  const removedFrameSignals = useMemo(() => {
    if (!activeFrame || !baseFrames || !diffResult) {
      return [];
    }
    const baseFrame = baseFrames.find((f) => f.id === activeFrame.id);
    if (!baseFrame) {
      return [];
    }
    const currentRefs = new Set(activeFrame.bit_layout.signals.map((s) => s.signal_ref));
    return baseFrame.bit_layout.signals.filter((s) => !currentRefs.has(s.signal_ref));
  }, [activeFrame, baseFrames, diffResult]);

  return (
    <div className="flex flex-col gap-3 lg:flex-row">
      {/* Frame selector list */}
      <div className="flex w-full shrink-0 flex-col rounded-lg border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900 lg:w-72">
        <div className="border-b border-slate-200 p-2 dark:border-slate-800">
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search frames, CAN ID, signals..."
            className="w-full rounded border border-slate-300 bg-slate-50 px-2.5 py-1.5 text-xs text-slate-900 placeholder-slate-400 focus:border-cyan-500 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
          />
        </div>
        <div className="max-h-96 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800">
          {filteredFrames.length === 0 ? (
            <div className="p-4 text-center text-xs text-slate-500">No matching frames.</div>
          ) : (
            filteredFrames.map((frm) => {
              const isActive = activeFrame?.id === frm.id;
              const frmDiff = diffResult?.statusById.get(frm.id);
              const hasChangedSig = Boolean(
                diffResult &&
                  frm.bit_layout.signals.some((s) => {
                    const st = diffResult.statusById.get(s.signal_ref);
                    return st && st !== 'unchanged';
                  }),
              );
              const effectiveBadge =
                frmDiff && frmDiff !== 'unchanged'
                  ? frmDiff
                  : hasChangedSig
                    ? ('modified' as const)
                    : null;
              return (
                <button
                  key={frm.id}
                  type="button"
                  onClick={() => setSelectedFrameId(frm.id)}
                  className={`w-full px-3 py-2 text-left transition ${
                    isActive
                      ? 'bg-cyan-500/10 text-cyan-700 dark:text-cyan-300'
                      : 'hover:bg-slate-50 dark:hover:bg-slate-800/60'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-xs font-semibold text-slate-900 dark:text-slate-100">
                      {frm.name}
                    </span>
                    <div className="flex shrink-0 items-center gap-1">
                      {effectiveBadge && (
                        <span
                          className={`rounded border px-1 py-0.5 font-mono text-[9px] font-semibold uppercase ${getDiffBadgeClasses(
                            effectiveBadge,
                          )}`}
                        >
                          {effectiveBadge}
                        </span>
                      )}
                      <span className="rounded bg-slate-200 px-1.5 py-0.5 font-mono text-[10px] text-slate-700 dark:bg-slate-800 dark:text-slate-300">
                        {frm.can_id_hex}
                      </span>
                    </div>
                  </div>
                  <div className="mt-0.5 flex items-center justify-between font-mono text-[10px] text-slate-500 dark:text-slate-400">
                    <span>
                      {frm.bus_type} &middot; DLC {frm.dlc}B
                    </span>
                    <span>{frm.bit_layout.signals.length} sig</span>
                  </div>
                </button>
              );
            })
          )}
        </div>
      </div>

      {/* Bit layout & signal details */}
      {activeFrame && grid ? (
        <div className="min-w-0 flex-1 space-y-3 rounded-lg border border-slate-200 bg-white p-3 dark:border-slate-800 dark:bg-slate-900">
          {/* Frame metadata */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-2.5 dark:border-slate-800">
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => onSelectEntity(activeFrame.id)}
                  className="text-sm font-semibold text-cyan-600 hover:underline dark:text-cyan-400"
                >
                  {activeFrame.name}
                </button>
                <span className="rounded bg-slate-200 px-1.5 py-0.5 font-mono text-xs font-semibold text-slate-800 dark:bg-slate-800 dark:text-slate-200">
                  {activeFrame.can_id_hex}
                </span>
                <span
                  className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${getAsilBadgeClasses(
                    activeFrame.asil,
                  )}`}
                >
                  {activeFrame.asil}
                </span>
                {activeFrame.e2e_protection && (
                  <span className="inline-flex items-center gap-1 rounded border border-emerald-500/40 bg-emerald-500/10 px-1.5 py-0.5 font-mono text-[10px] text-emerald-700 dark:text-emerald-300">
                    <ShieldCheck className="h-3 w-3" />
                    E2E {activeFrame.e2e_protection.profile} (ID {activeFrame.e2e_protection.data_id})
                  </span>
                )}
              </div>
              <p className="mt-0.5 font-mono text-[11px] text-slate-500 dark:text-slate-400">
                {activeFrame.id} &middot; {activeFrame.bus_type} &middot; DLC {activeFrame.dlc}B (
                {grid.totalBits}b) &middot; {activeFrame.send_type} ({activeFrame.effective_period_ms}ms)
              </p>
            </div>
            {grid.overlaps.length > 0 && (
              <span className="rounded bg-rose-500/15 px-2 py-1 font-mono text-xs font-semibold text-rose-500">
                Overlap detected at bits: {grid.overlaps.join(', ')}
              </span>
            )}
          </div>

          {/* Byte-by-bit grid */}
          <div className="overflow-x-auto">
            <table className="w-full border-collapse font-mono text-[11px]">
              <thead>
                <tr className="text-slate-500 dark:text-slate-400">
                  <th className="w-16 px-2 py-1 text-left">Byte</th>
                  {[7, 6, 5, 4, 3, 2, 1, 0].map((bit) => (
                    <th key={bit} className="min-w-[68px] px-1 py-1 text-center">
                      Bit {bit}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {grid.rows.map((row) => (
                  <tr key={row.byteIndex}>
                    <td className="border border-slate-200 bg-slate-50 px-2 py-1 font-semibold text-slate-600 dark:border-slate-800 dark:bg-slate-950 dark:text-slate-300">
                      B{row.byteIndex}
                    </td>
                    {row.cells.map((cell) => {
                      const sig = cell.signal;
                      const isHovered = sig && hoveredSignalRef === sig.signal_ref;
                      const sigDiff = sig ? diffResult?.statusById.get(sig.signal_ref) : undefined;
                      const diffRing =
                        sigDiff === 'added'
                          ? 'ring-2 ring-emerald-500'
                          : sigDiff === 'removed'
                            ? 'ring-2 ring-rose-500'
                            : sigDiff === 'modified'
                              ? 'ring-2 ring-amber-500'
                              : '';
                      const paletteClass = cell.overlap
                        ? 'bg-rose-500/35 border-rose-500 text-rose-900 dark:text-rose-100 font-bold'
                        : cell.colorIndex !== null
                          ? SIGNAL_PALETTE[cell.colorIndex]
                          : 'bg-slate-50/50 border-slate-200 text-slate-400 dark:bg-slate-950/40 dark:border-slate-800 dark:text-slate-600';

                      return (
                        <td
                          key={cell.bitIndex}
                          role={sig ? 'button' : undefined}
                          tabIndex={sig ? 0 : undefined}
                          onMouseEnter={() => sig && setHoveredSignalRef(sig.signal_ref)}
                          onMouseLeave={() => setHoveredSignalRef(null)}
                          onClick={() => sig && onSelectEntity(sig.signal_ref)}
                          onKeyDown={(e) => {
                            if (sig && (e.key === 'Enter' || e.key === ' ')) {
                              e.preventDefault();
                              onSelectEntity(sig.signal_ref);
                            }
                          }}
                          title={
                            sig
                              ? `${sig.name} (bit ${cell.bitIndex}, ${sig.byte_order}, ${sig.bit_length}b${sigDiff && sigDiff !== 'unchanged' ? `, ${sigDiff}` : ''})`
                              : `Empty bit ${cell.bitIndex}`
                          }
                          className={`border px-1 py-1 text-center transition ${paletteClass} ${
                            sig ? 'cursor-pointer' : ''
                          } ${diffRing} ${isHovered ? 'ring-2 ring-cyan-400 brightness-110' : ''}`}
                        >
                          {sig ? (
                            <div className="flex flex-col items-center leading-tight">
                              <span className="max-w-[64px] truncate text-[10px] font-semibold">
                                {sig.name}
                              </span>
                              <span className="text-[9px] opacity-75">
                                {sig.is_e2e_crc
                                  ? 'CRC'
                                  : sig.is_e2e_counter
                                    ? 'CNT'
                                    : `b${cell.bitIndex}`}
                              </span>
                            </div>
                          ) : (
                            <span className="text-[9px]">{cell.bitIndex}</span>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Signal table */}
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200 text-[11px] uppercase text-slate-500 dark:border-slate-800 dark:text-slate-400">
                <tr>
                  <th className="px-2 py-1.5">Signal</th>
                  <th className="px-2 py-1.5">Start / Len</th>
                  <th className="px-2 py-1.5">Order</th>
                  <th className="px-2 py-1.5">Type</th>
                  <th className="px-2 py-1.5">Scale / Offset</th>
                  <th className="px-2 py-1.5">Range / Unit</th>
                  <th className="px-2 py-1.5">Tags / Enums</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {activeFrame.bit_layout.signals.map((sig) => {
                  const isHovered = hoveredSignalRef === sig.signal_ref;
                  const enumKeys = Object.entries(sig.values ?? {});
                  const sigDiff = diffResult?.statusById.get(sig.signal_ref);
                  const rowDiffBg =
                    sigDiff === 'added'
                      ? 'bg-emerald-500/10'
                      : sigDiff === 'removed'
                        ? 'bg-rose-500/10'
                        : sigDiff === 'modified'
                          ? 'bg-amber-500/10'
                          : '';
                  return (
                    <tr
                      key={sig.signal_ref}
                      role="button"
                      tabIndex={0}
                      onMouseEnter={() => setHoveredSignalRef(sig.signal_ref)}
                      onMouseLeave={() => setHoveredSignalRef(null)}
                      onClick={() => onSelectEntity(sig.signal_ref)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          onSelectEntity(sig.signal_ref);
                        }
                      }}
                      className={`cursor-pointer transition ${
                        isHovered
                          ? 'bg-cyan-500/10'
                          : `${rowDiffBg} hover:bg-slate-50 dark:hover:bg-slate-800/50`
                      }`}
                    >
                      <td className="px-2 py-1.5">
                        <div className="flex items-center gap-1.5 font-semibold text-slate-900 dark:text-slate-100">
                          <span>{sig.name}</span>
                          {sigDiff && sigDiff !== 'unchanged' && (
                            <span
                              className={`rounded border px-1 py-0.5 font-mono text-[9px] font-semibold uppercase ${getDiffBadgeClasses(
                                sigDiff,
                              )}`}
                            >
                              {sigDiff}
                            </span>
                          )}
                        </div>
                        <div className="font-mono text-[10px] text-slate-500">
                          {sig.signal_ref}
                        </div>
                      </td>
                      <td className="px-2 py-1.5 font-mono text-[11px]">
                        {sig.start_bit} / {sig.bit_length}b
                      </td>
                      <td className="px-2 py-1.5">
                        <span className="rounded bg-slate-200 px-1.5 py-0.5 font-mono text-[10px] dark:bg-slate-800">
                          {sig.byte_order}
                        </span>
                      </td>
                      <td className="px-2 py-1.5 font-mono text-[11px]">{sig.datatype}</td>
                      <td className="px-2 py-1.5 font-mono text-[11px]">
                        {sig.scale} / {sig.offset}
                      </td>
                      <td className="px-2 py-1.5 font-mono text-[11px]">
                        {sig.min !== null || sig.max !== null
                          ? `[${sig.min ?? '-∞'}, ${sig.max ?? '∞'}]`
                          : '—'}{' '}
                        {sig.unit}
                      </td>
                      <td className="px-2 py-1.5">
                        <div className="flex flex-wrap gap-1">
                          {sig.is_e2e_crc && (
                            <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[10px] text-emerald-700 dark:text-emerald-300">
                              E2E CRC
                            </span>
                          )}
                          {sig.is_e2e_counter && (
                            <span className="rounded bg-sky-500/15 px-1.5 py-0.5 font-mono text-[10px] text-sky-700 dark:text-sky-300">
                              E2E Counter
                            </span>
                          )}
                          {enumKeys.slice(0, 4).map(([k, v]) => (
                            <span
                              key={k}
                              className="rounded bg-slate-100 px-1 py-0.5 font-mono text-[10px] text-slate-600 dark:bg-slate-800 dark:text-slate-300"
                            >
                              {k}:{v}
                            </span>
                          ))}
                          {enumKeys.length > 4 && (
                            <span className="self-center font-mono text-[10px] text-slate-500">
                              +{enumKeys.length - 4} more
                            </span>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
                {removedFrameSignals.map((sig) => {
                  const enumKeys = Object.entries(sig.values ?? {});
                  return (
                    <tr
                      key={`removed-${sig.signal_ref}`}
                      role="button"
                      tabIndex={0}
                      onClick={() => onSelectEntity(sig.signal_ref)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          onSelectEntity(sig.signal_ref);
                        }
                      }}
                      className="cursor-pointer bg-rose-500/10 opacity-85 transition hover:bg-rose-500/15"
                    >
                      <td className="px-2 py-1.5">
                        <div className="flex items-center gap-1.5 font-semibold text-slate-900 line-through dark:text-slate-100">
                          <span>{sig.name}</span>
                          <span
                            className={`rounded border px-1 py-0.5 font-mono text-[9px] font-semibold uppercase no-underline ${getDiffBadgeClasses(
                              'removed',
                            )}`}
                          >
                            removed
                          </span>
                        </div>
                        <div className="font-mono text-[10px] text-slate-500">
                          {sig.signal_ref}
                        </div>
                      </td>
                      <td className="px-2 py-1.5 font-mono text-[11px]">
                        {sig.start_bit} / {sig.bit_length}b
                      </td>
                      <td className="px-2 py-1.5">
                        <span className="rounded bg-slate-200 px-1.5 py-0.5 font-mono text-[10px] dark:bg-slate-800">
                          {sig.byte_order}
                        </span>
                      </td>
                      <td className="px-2 py-1.5 font-mono text-[11px]">{sig.datatype}</td>
                      <td className="px-2 py-1.5 font-mono text-[11px]">
                        {sig.scale} / {sig.offset}
                      </td>
                      <td className="px-2 py-1.5 font-mono text-[11px]">
                        {sig.min !== null || sig.max !== null
                          ? `[${sig.min ?? '-∞'}, ${sig.max ?? '∞'}]`
                          : '—'}{' '}
                        {sig.unit}
                      </td>
                      <td className="px-2 py-1.5">
                        <div className="flex flex-wrap gap-1">
                          {enumKeys.slice(0, 4).map(([k, v]) => (
                            <span
                              key={k}
                              className="rounded bg-slate-100 px-1 py-0.5 font-mono text-[10px] text-slate-600 dark:bg-slate-800 dark:text-slate-300"
                            >
                              {k}:{v}
                            </span>
                          ))}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      ) : (
        <div className="flex flex-1 items-center justify-center rounded-lg border border-slate-200 bg-white p-8 text-xs text-slate-500 dark:border-slate-800 dark:bg-slate-900">
          Select a frame to inspect its signal bit layout.
        </div>
      )}
    </div>
  );
}
