import { useEffect, useMemo, useState } from 'react';
import { getAsilBadgeClasses, getDiffBadgeClasses } from '../lib/badgeStyles';
import type { DiffResult, HarnessInfo, PhysicalEcu } from '../types/graph';

interface PinoutInspectorProps {
  ecus: PhysicalEcu[];
  harnesses?: HarnessInfo[];
  diffResult?: DiffResult | null;
  selectedEntityId: string | null;
  onSelectEntity: (entityId: string) => void;
}

export function PinoutInspector({
  ecus,
  harnesses = [],
  diffResult,
  selectedEntityId,
  onSelectEntity,
}: PinoutInspectorProps) {
  const [query, setQuery] = useState('');
  const [activeEcuId, setActiveEcuId] = useState<string>(ecus[0]?.id ?? '');

  useEffect(() => {
    if (selectedEntityId && ecus.some((e) => e.id === selectedEntityId)) {
      setActiveEcuId(selectedEntityId);
    }
  }, [selectedEntityId, ecus]);

  const filteredEcus = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) {
      return ecus;
    }
    return ecus.filter(
      (e) =>
        e.id.toLowerCase().includes(q) ||
        e.name.toLowerCase().includes(q) ||
        e.ecu_type.toLowerCase().includes(q) ||
        e.connectors.some(
          (c) =>
            c.id.toLowerCase().includes(q) ||
            c.pins.some(
              (p) =>
                p.role.toLowerCase().includes(q) ||
                p.pinout_mapping?.logical_ref.toLowerCase().includes(q),
            ),
        ),
    );
  }, [ecus, query]);

  const activeEcu = useMemo(
    () => filteredEcus.find((e) => e.id === activeEcuId) ?? filteredEcus[0] ?? null,
    [filteredEcus, activeEcuId],
  );

  const activeEcuDiff = activeEcu ? diffResult?.statusById.get(activeEcu.id) : undefined;

  return (
    <div className="flex h-full min-h-0 flex-col bg-white dark:bg-slate-900">
      <div className="border-b border-slate-200 p-3 dark:border-slate-800">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-700 dark:text-slate-200">
          ECU Pinout Inspector ({ecus.length})
        </h2>
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Filter ECUs, connectors, pins, roles..."
          className="mt-2 w-full rounded-md border border-slate-300 bg-slate-50 px-2.5 py-1.5 text-xs text-slate-900 placeholder-slate-400 focus:border-cyan-500 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
        />
        <select
          aria-label="Select ECU for pinout inspection"
          value={activeEcu?.id ?? ''}
          onChange={(e) => {
            setActiveEcuId(e.target.value);
            onSelectEntity(e.target.value);
          }}
          className="mt-2 w-full rounded-md border border-slate-300 bg-slate-50 px-2.5 py-1.5 text-xs font-medium text-slate-900 focus:border-cyan-500 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
        >
          {filteredEcus.map((ecu) => (
            <option key={ecu.id} value={ecu.id}>
              {ecu.name} ({ecu.connectors.length} conn)
            </option>
          ))}
        </select>
      </div>

      <div className="flex-1 space-y-3 overflow-y-auto p-3">
        {activeEcu ? (
          <>
            <div className="rounded-lg border border-slate-200 bg-slate-50 p-2.5 dark:border-slate-800 dark:bg-slate-950">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                  {activeEcu.name}
                </span>
                <div className="flex items-center gap-1">
                  {activeEcuDiff && activeEcuDiff !== 'unchanged' && (
                    <span
                      className={`rounded border px-1 py-0.5 font-mono text-[9px] font-bold uppercase ${getDiffBadgeClasses(
                        activeEcuDiff,
                      )}`}
                    >
                      {activeEcuDiff}
                    </span>
                  )}
                  <span
                    className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${getAsilBadgeClasses(
                      activeEcu.asil_capability,
                    )}`}
                  >
                    {activeEcu.asil_capability}
                  </span>
                </div>
              </div>
              <div className="mt-1 font-mono text-[10px] text-slate-500 dark:text-slate-400">
                {activeEcu.ecu_type} &middot; {activeEcu.os_platform}
                {activeEcu.ip_address ? ` · ${activeEcu.ip_address}` : ''}
                {activeEcu.wake_capable ? ' · Wake' : ''}
              </div>
              {activeEcu.power_in && (
                <div className="mt-1 font-mono text-[10px] text-amber-700 dark:text-amber-400">
                  Power: {activeEcu.power_in.source_ref} ({activeEcu.power_in.nominal_voltage_v}V /{' '}
                  {activeEcu.power_in.max_current_a}A max)
                </div>
              )}
              {activeEcu.power_in_redundant && (
                <div className="mt-0.5 font-mono text-[10px] text-emerald-700 dark:text-emerald-400">
                  Redundant Power: {activeEcu.power_in_redundant.source_ref} (
                  {activeEcu.power_in_redundant.nominal_voltage_v}V /{' '}
                  {activeEcu.power_in_redundant.max_current_a}A max)
                </div>
              )}
            </div>

            {activeEcu.connectors.length === 0 ? (
              <div className="text-xs text-slate-500">No connectors declared for this ECU.</div>
            ) : (
              activeEcu.connectors.map((conn) => (
                <div
                  key={conn.id}
                  className="rounded-lg border border-slate-200 dark:border-slate-800"
                >
                  <div className="border-b border-slate-200 bg-slate-100 px-2.5 py-1.5 font-mono text-[11px] font-semibold text-slate-700 dark:border-slate-800 dark:bg-slate-800/70 dark:text-slate-200">
                    {conn.id} ({conn.pins.length} pins)
                  </div>
                  <div className="divide-y divide-slate-100 dark:divide-slate-800">
                    {conn.pins.map((pin) => {
                      const util = pin.utilization_pct ?? 0;
                      const barColor =
                        util > 95 ? 'bg-rose-500' : util > 80 ? 'bg-amber-500' : 'bg-emerald-500';
                      const pinDiff = pin.pinout_mapping
                        ? diffResult?.statusById.get(pin.pinout_mapping.id)
                        : undefined;
                      return (
                        <div key={pin.pin} className="px-2.5 py-2 text-xs">
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-1.5">
                              <span className="font-mono text-[11px] font-semibold text-slate-800 dark:text-slate-200">
                                Pin {pin.pin} &middot; {pin.role}
                              </span>
                              {pinDiff && pinDiff !== 'unchanged' && (
                                <span
                                  className={`rounded border px-1 py-0.5 font-mono text-[9px] font-semibold uppercase ${getDiffBadgeClasses(
                                    pinDiff,
                                  )}`}
                                >
                                  {pinDiff}
                                </span>
                              )}
                            </div>
                            {pin.max_current_a !== null && (
                              <span className="font-mono text-[10px] text-slate-500">
                                {pin.load_current_a ?? 0}A / {pin.max_current_a}A
                              </span>
                            )}
                          </div>
                          {pin.pinout_mapping && (
                            <button
                              type="button"
                              onClick={() => onSelectEntity(pin.pinout_mapping!.logical_ref)}
                              className="mt-0.5 block truncate font-mono text-[10px] text-cyan-600 hover:underline dark:text-cyan-400"
                            >
                              &rarr; {pin.pinout_mapping.logical_ref}
                            </button>
                          )}
                          {pin.max_current_a !== null && pin.load_current_a !== null && (
                            <div className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800">
                              <div
                                className={`h-full rounded-full ${barColor}`}
                                style={{ width: `${Math.min(100, util)}%` }}
                              />
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              ))
            )}
          </>
        ) : (
          <div className="text-xs text-slate-500">No ECUs match the filter.</div>
        )}

        {/* Harnesses & Wires Summary */}
        {harnesses.length > 0 && (
          <div className="space-y-2 border-t border-slate-200 pt-3 dark:border-slate-800">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-700 dark:text-slate-200">
              Harnesses &amp; Wires ({harnesses.length})
            </h3>
            {harnesses.map((hrn) => {
              const hrnDiff = diffResult?.statusById.get(hrn.id);
              const isSelectedHrn = selectedEntityId === hrn.id;
              return (
                <div
                  key={hrn.id}
                  className={`rounded-lg border ${
                    isSelectedHrn
                      ? 'border-cyan-500 bg-cyan-500/5'
                      : 'border-slate-200 dark:border-slate-800'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => onSelectEntity(hrn.id)}
                    className="flex w-full items-center justify-between gap-2 border-b border-slate-200 bg-slate-100 px-2.5 py-1.5 text-left dark:border-slate-800 dark:bg-slate-800/70"
                  >
                    <div className="min-w-0">
                      <div className="truncate font-mono text-[11px] font-semibold text-slate-800 dark:text-slate-200">
                        {hrn.name}
                      </div>
                      <div className="truncate font-mono text-[10px] text-slate-500 dark:text-slate-400">
                        {hrn.id} &middot; {hrn.wire_count} wire(s)
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      {hrnDiff && hrnDiff !== 'unchanged' && (
                        <span
                          className={`rounded border px-1 py-0.5 font-mono text-[9px] font-semibold uppercase ${getDiffBadgeClasses(
                            hrnDiff,
                          )}`}
                        >
                          {hrnDiff}
                        </span>
                      )}
                      <span
                        className={`rounded border px-1.5 py-0.5 font-mono text-[9px] font-semibold ${getAsilBadgeClasses(
                          hrn.asil,
                        )}`}
                      >
                        {hrn.asil}
                      </span>
                    </div>
                  </button>
                  {hrn.wires.length > 0 && (
                    <div className="divide-y divide-slate-100 dark:divide-slate-800">
                      {hrn.wires.map((w) => {
                        const wireDiff = diffResult?.statusById.get(w.id);
                        return (
                          <button
                            key={w.id}
                            type="button"
                            onClick={() => onSelectEntity(w.id)}
                            className={`block w-full px-2.5 py-1.5 text-left text-[11px] transition hover:bg-slate-50 dark:hover:bg-slate-800/50 ${
                              selectedEntityId === w.id ? 'bg-cyan-500/10' : ''
                            }`}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="truncate font-mono font-medium text-slate-800 dark:text-slate-200">
                                {w.name}
                              </span>
                              <div className="flex shrink-0 items-center gap-1">
                                {wireDiff && wireDiff !== 'unchanged' && (
                                  <span
                                    className={`rounded border px-1 py-0.5 font-mono text-[9px] font-semibold uppercase ${getDiffBadgeClasses(
                                      wireDiff,
                                    )}`}
                                  >
                                    {wireDiff}
                                  </span>
                                )}
                                <span className="font-mono text-[10px] text-slate-500 dark:text-slate-400">
                                  {w.gauge_mm2}mm² &middot; {w.color}
                                </span>
                              </div>
                            </div>
                            <div className="mt-0.5 truncate font-mono text-[10px] text-slate-500 dark:text-slate-400">
                              {w.from_label} &rarr; {w.to_label}
                            </div>
                            {(w.signal_or_bus || w.twisted_with) && (
                              <div className="mt-0.5 flex flex-wrap gap-1.5 font-mono text-[9px] text-cyan-700 dark:text-cyan-400">
                                {w.signal_or_bus && <span>{w.signal_or_bus}</span>}
                                {w.twisted_with && (
                                  <span className="text-slate-500 dark:text-slate-400">
                                    twisted: {w.twisted_with}
                                  </span>
                                )}
                              </div>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
