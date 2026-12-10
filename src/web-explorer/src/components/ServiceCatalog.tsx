import { useMemo, useState } from 'react';
import {
  getAsilBadgeClasses,
  getDiffBadgeClasses,
  getDiffNodeBorderClasses,
} from '../lib/badgeStyles';
import type { DiffResult, ServiceCatalogItem } from '../types/graph';

interface ServiceCatalogProps {
  services: ServiceCatalogItem[];
  baseServices?: ServiceCatalogItem[];
  diffResult?: DiffResult | null;
  selectedBusId: string | null;
  onSelectEntity: (entityId: string) => void;
}

export function ServiceCatalog({
  services,
  baseServices,
  diffResult,
  selectedBusId,
  onSelectEntity,
}: ServiceCatalogProps) {
  const [query, setQuery] = useState('');

  const mergedServices = useMemo(() => {
    if (!baseServices || !diffResult) {
      return services;
    }
    const existing = new Set(services.map((s) => s.id));
    const removed = baseServices.filter(
      (s) => !existing.has(s.id) && diffResult.statusById.get(s.id) === 'removed',
    );
    return [...services, ...removed];
  }, [services, baseServices, diffResult]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return mergedServices.filter((svc) => {
      if (selectedBusId && !svc.bindings.some((b) => b.bus_ref === selectedBusId)) {
        return false;
      }
      if (!q) {
        return true;
      }
      return (
        svc.id.toLowerCase().includes(q) ||
        svc.name.toLowerCase().includes(q) ||
        svc.service_id_hex.toLowerCase().includes(q) ||
        svc.methods.some((m) => m.name.toLowerCase().includes(q)) ||
        svc.events.some((e) => e.name.toLowerCase().includes(q))
      );
    });
  }, [mergedServices, selectedBusId, query]);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search SOME/IP services, IDs, methods, events..."
          className="w-full max-w-md rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-900 placeholder-slate-400 focus:border-cyan-500 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
        />
        <span className="font-mono text-xs text-slate-500 dark:text-slate-400">
          {filtered.length} / {services.length} services
        </span>
      </div>

      {filtered.length === 0 ? (
        <div className="rounded-lg border border-slate-200 bg-white p-6 text-center text-xs text-slate-500 dark:border-slate-800 dark:bg-slate-900">
          No matching SOA services.
        </div>
      ) : (
        <div className="grid gap-3 md:grid-cols-2">
          {filtered.map((svc) => {
            const diffStatus = diffResult?.statusById.get(svc.id);
            const diffBorder = getDiffNodeBorderClasses(diffStatus);
            return (
            <div
              key={svc.id}
              className={`rounded-lg border border-slate-200 bg-white p-3.5 shadow-sm dark:border-slate-800 dark:bg-slate-900 ${diffBorder}`}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => onSelectEntity(svc.id)}
                      className="truncate text-sm font-semibold text-cyan-600 hover:underline dark:text-cyan-400"
                    >
                      {svc.name}
                    </button>
                    {diffStatus && diffStatus !== 'unchanged' && (
                      <span
                        className={`rounded border px-1 py-0.5 font-mono text-[9px] font-semibold uppercase ${getDiffBadgeClasses(
                          diffStatus,
                        )}`}
                      >
                        {diffStatus}
                      </span>
                    )}
                  </div>
                  <div className="truncate font-mono text-[11px] text-slate-500 dark:text-slate-400">
                    {svc.id} &middot; {svc.service_id_hex} &middot; v{svc.major_version}.
                    {svc.minor_version}
                  </div>
                </div>
                <span
                  className={`shrink-0 rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${getAsilBadgeClasses(
                    svc.asil,
                  )}`}
                >
                  {svc.asil}
                </span>
              </div>

              {svc.description && (
                <p className="mt-1.5 text-xs text-slate-600 dark:text-slate-300">
                  {svc.description}
                </p>
              )}

              {/* Bindings */}
              {svc.bindings.length > 0 && (
                <div className="mt-2.5 space-y-1">
                  <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                    Network Bindings
                  </div>
                  {svc.bindings.map((b) => (
                    <div
                      key={b.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded bg-slate-50 px-2 py-1 font-mono text-[11px] dark:bg-slate-950"
                    >
                      <span>
                        {b.provider_ecu_ref} &rarr; {b.consumer_ecu_refs.join(', ')}
                      </span>
                      <span className="text-cyan-600 dark:text-cyan-400">
                        {b.protocol}:{b.port}
                        {b.vlan_id !== null ? ` · VLAN ${b.vlan_id}` : ''}
                        {b.multicast_ip ? ` · ${b.multicast_ip}` : ''}
                      </span>
                    </div>
                  ))}
                </div>
              )}

              {/* Methods, Events, Fields, Datatypes */}
              <div className="mt-2.5 grid gap-2 text-xs sm:grid-cols-2">
                {svc.methods.length > 0 && (
                  <div>
                    <div className="text-[10px] font-semibold uppercase text-slate-500">
                      Methods ({svc.methods.length})
                    </div>
                    <ul className="mt-1 space-y-1 font-mono text-[11px]">
                      {svc.methods.map((m) => (
                        <li
                          key={m.name}
                          className="rounded bg-slate-100 px-2 py-1 dark:bg-slate-800/70"
                        >
                          <div className="font-semibold text-slate-800 dark:text-slate-200">
                            {m.name}({m.inputs.map((i) => `${i.name}: ${i.type}`).join(', ')})
                          </div>
                          <div className="text-[10px] text-slate-500">
                            &rarr;{' '}
                            {m.fire_and_forget
                              ? 'fire-and-forget'
                              : m.outputs.map((o) => `${o.name}: ${o.type}`).join(', ') || 'void'}
                          </div>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {svc.events.length > 0 && (
                  <div>
                    <div className="text-[10px] font-semibold uppercase text-slate-500">
                      Events ({svc.events.length})
                    </div>
                    <ul className="mt-1 space-y-1 font-mono text-[11px]">
                      {svc.events.map((ev) => (
                        <li
                          key={ev.name}
                          className="rounded bg-slate-100 px-2 py-1 dark:bg-slate-800/70"
                        >
                          <div className="font-semibold text-slate-800 dark:text-slate-200">
                            {ev.name} (0x{ev.event_id.toString(16).toUpperCase()})
                          </div>
                          <div className="text-[10px] text-slate-500">
                            {ev.payload.map((p) => `${p.name}: ${p.type}`).join(', ') || 'empty'}
                          </div>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {svc.fields.length > 0 && (
                  <div>
                    <div className="text-[10px] font-semibold uppercase text-slate-500">
                      Fields ({svc.fields.length})
                    </div>
                    <ul className="mt-1 space-y-1 font-mono text-[11px]">
                      {svc.fields.map((fld) => (
                        <li
                          key={fld.name}
                          className="rounded bg-slate-100 px-2 py-1 dark:bg-slate-800/70"
                        >
                          {fld.name}: {fld.type} [
                          {[
                            fld.has_getter ? 'G' : '',
                            fld.has_setter ? 'S' : '',
                            fld.has_notifier ? 'N' : '',
                          ]
                            .filter(Boolean)
                            .join('/')}
                          ]
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {svc.datatypes.length > 0 && (
                  <div>
                    <div className="text-[10px] font-semibold uppercase text-slate-500">
                      Datatypes ({svc.datatypes.length})
                    </div>
                    <ul className="mt-1 space-y-1 font-mono text-[11px]">
                      {svc.datatypes.map((dt) => (
                        <li
                          key={dt.name}
                          className="rounded bg-slate-100 px-2 py-1 dark:bg-slate-800/70"
                        >
                          <span className="font-semibold">{dt.name}</span> ({dt.kind})
                          {dt.kind === 'enum' && (
                            <div className="text-[10px] text-slate-500">
                              {Object.entries(dt.values)
                                .map(([k, v]) => `${k}=${v}`)
                                .join(', ')}
                            </div>
                          )}
                          {dt.kind === 'struct' && dt.fields.length > 0 && (
                            <div className="text-[10px] text-slate-500">
                              {dt.fields.map((f) => `${f.name}: ${f.type}`).join(', ')}
                            </div>
                          )}
                          {dt.kind === 'array' && dt.element_type && (
                            <div className="text-[10px] text-slate-500">
                              element: {dt.element_type}[]
                            </div>
                          )}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
