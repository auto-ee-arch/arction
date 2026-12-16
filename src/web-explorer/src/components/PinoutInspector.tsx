import { useEffect, useMemo, useState } from 'react';
import { getAsilBadgeClasses, getDiffBadgeClasses } from '../lib/badgeStyles';
import type {
  DiffResult,
  EthernetEndpoint,
  EthernetLink,
  HarnessInfo,
  IoAllocationInfo,
  PhysicalEcu,
} from '../types/graph';

interface PinoutInspectorProps {
  ecus: PhysicalEcu[];
  links?: EthernetLink[];
  ioAllocations?: IoAllocationInfo[];
  isSchema12?: boolean;
  harnesses?: HarnessInfo[];
  diffResult?: DiffResult | null;
  selectedEntityId: string | null;
  onSelectEntity: (entityId: string) => void;
}

function vlans(ids: number[]) {
  return ids.length ? 'VLAN ' + ids.join(', ') : 'All VLANs';
}

function EthernetDetails({
  ecu,
  links,
  selectedEntityId,
  onSelectEntity,
  diffResult,
}: Omit<PinoutInspectorProps, 'ecus' | 'harnesses'> & { ecu: PhysicalEcu }) {
  if (!ecu.ethernet_ports?.length) return null;
  const peers = new Map<string, { link: EthernetLink; peer: EthernetEndpoint }>();
  for (const link of links ?? []) {
    if (link.a.ecu_ref === ecu.id) peers.set(link.a.port, { link, peer: link.b });
    if (link.b.ecu_ref === ecu.id) peers.set(link.b.port, { link, peer: link.a });
  }
  return (
    <section className="divide-y divide-slate-200 rounded-lg border border-slate-200 text-xs dark:divide-slate-800 dark:border-slate-800">
      <h3 className="bg-slate-100 px-2.5 py-1.5 font-semibold dark:bg-slate-800">
        Ethernet ports ({ecu.ethernet_ports.length})
      </h3>
      {ecu.ethernet_switches?.map((sw) => (
        <div key={sw.name} className="break-words px-2.5 py-2">
          <strong>Embedded switch · {sw.name}</strong>
          <div className="text-slate-500 dark:text-slate-400">
            {sw.ports.join(', ')} · {vlans(sw.vlan_ids)}
          </div>
        </div>
      ))}
      {ecu.ethernet_ports.map((port) => {
        const remote = peers.get(port.name);
        const status = remote && diffResult?.statusById.get(remote.link.id);
        return (
          <div key={port.name} className="break-words px-2.5 py-2">
            <strong>
              {port.name} · {port.phy}
            </strong>{' '}
            · {vlans(port.vlan_ids)}
            {port.connector_id && (
              <div className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                {[port.connector_id, ...port.pins].join(' · ')}
              </div>
            )}
            {remote ? (
              <button
                type="button"
                onClick={() => onSelectEntity(remote.link.id)}
                className="mt-1 block text-left text-cyan-700 hover:underline aria-pressed:underline dark:text-cyan-400"
                aria-pressed={remote.link.id === selectedEntityId}
              >
                {remote.link.speed_mbps} Mbps ↔ {remote.peer.ecu_ref} · {remote.peer.port}
                {status && status !== 'unchanged' && (
                  <span
                    className={`ml-1 rounded border px-1 text-[10px] ${getDiffBadgeClasses(status)}`}
                  >
                    {status}
                  </span>
                )}
              </button>
            ) : (
              <div className="text-slate-500">Unconnected</div>
            )}
          </div>
        );
      })}
    </section>
  );
}

export function PinoutInspector({
  ecus,
  links,
  ioAllocations = [],
  isSchema12 = false,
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
    } else {
      const link = links?.find((item) => item.id === selectedEntityId);
      if (link) setActiveEcuId((id) => (id === link.b.ecu_ref ? id : link.a.ecu_ref));
    }
  }, [selectedEntityId, ecus, links]);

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
        e.ethernet_ports?.some((p) => p.name.includes(q) || p.phy.toLowerCase().includes(q)) ||
        e.ethernet_switches?.some((sw) => sw.name.includes(q)) ||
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
          {isSchema12 ? `ECU Hardware Inspector (${ecus.length})` : `ECU Pinout Inspector (${ecus.length})`}
        </h2>
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          aria-label="Filter ECUs, ports, switches, connectors, pins and roles"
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
              {isSchema12
                ? `${ecu.name} (${ecu.hardware_channels?.length ?? 0} I/O)`
                : `${ecu.name} (${ecu.connectors.length} conn)`}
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

            <EthernetDetails
              ecu={activeEcu}
              links={links}
              selectedEntityId={selectedEntityId}
              onSelectEntity={onSelectEntity}
              diffResult={diffResult}
            />
            {isSchema12 ? (
              <div className="rounded-lg border border-slate-200 dark:border-slate-800">
                <div className="border-b border-slate-200 bg-slate-100 px-2.5 py-1.5 font-mono text-[11px] font-semibold text-slate-700 dark:border-slate-800 dark:bg-slate-800/70 dark:text-slate-200">
                  Hardware I/O Channels ({activeEcu.hardware_channels?.length ?? 0})
                </div>
                {!activeEcu.hardware_channels?.length ? (
                  <div className="p-2.5 text-xs text-slate-500">
                    No hardware I/O channels declared for this ECU.
                  </div>
                ) : (
                  <div className="divide-y divide-slate-100 dark:divide-slate-800">
                    {activeEcu.hardware_channels.map((ch) => {
                      const assigned = ioAllocations.filter(
                        (a) => a.ecu_ref === activeEcu.id && a.channel === ch.name,
                      );
                      return (
                        <div key={ch.name} className="px-2.5 py-2 text-xs">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-mono text-[11px] font-semibold text-slate-800 dark:text-slate-200">
                              {ch.name} &middot; {ch.channel_type}
                            </span>
                            <span className="font-mono text-[10px] text-slate-500">
                              {assigned.length}/{ch.capacity}
                            </span>
                          </div>
                          {assigned.map((a) => (
                            <button
                              key={a.id}
                              type="button"
                              onClick={() => onSelectEntity(a.id)}
                              className="mt-1 block truncate font-mono text-[10px] text-cyan-600 hover:underline dark:text-cyan-400"
                            >
                              {a.port_ref}
                            </button>
                          ))}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            ) : activeEcu.connectors.length === 0 ? (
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
