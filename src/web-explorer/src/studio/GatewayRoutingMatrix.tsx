import { useMemo, useState } from 'react';
import { GitFork, Sparkles, Unplug } from 'lucide-react';
import type { Data, State } from './model';
import { caption, records } from './authoring';

export interface GatewayRoutingMatrixProps {
  project: State;
  variant?: string;
  readOnly?: boolean;
  request: (method: string, params?: Data) => Promise<any>;
  onCommitBatch: (rows: Data[]) => Promise<void>;
  onSelectEntity?: (id: string) => void;
}

export function GatewayRoutingMatrix({
  project,
  variant,
  readOnly = false,
  request,
  onCommitBatch,
  onSelectEntity,
}: GatewayRoutingMatrixProps) {
  const routings = useMemo(() => records(project.rows, 'signal_routings'), [project.rows]);
  const ecus = useMemo(() => records(project.rows, 'ecus'), [project.rows]);
  const buses = useMemo(() => records(project.rows, 'networks'), [project.rows]);

  // Candidate gateway ECUs: ECUs connected to >= 2 buses (or referenced by existing routings)
  const gatewayEcus = useMemo(() => {
    const busCountByEcu = new Map<string, number>();
    for (const b of buses) {
      const nodes = Array.isArray(b.data.nodes) ? b.data.nodes : [];
      for (const n of nodes) {
        if (typeof n === 'string') {
          busCountByEcu.set(n, (busCountByEcu.get(n) ?? 0) + 1);
        }
      }
    }
    const existingGws = new Set(routings.map((r) => String(r.data.gateway_ecu_ref ?? '')));
    return ecus.filter((e) => (busCountByEcu.get(e.id) ?? 0) >= 2 || existingGws.has(e.id));
  }, [ecus, buses, routings]);

  const [selectedGw, setSelectedGw] = useState(gatewayEcus[0]?.id ?? '');
  const [suggestions, setSuggestions] = useState<Data[] | null>(null);
  const [offlineResult, setOfflineResult] = useState<Data | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function suggestPaths() {
    setBusy(true);
    setError('');
    try {
      const res = await request('routing.suggestPaths', { variant: variant || '' });
      setSuggestions(Array.isArray(res?.suggestions) ? res.suggestions : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function applySuggestions() {
    if (!suggestions || suggestions.length === 0 || readOnly) return;
    setBusy(true);
    setError('');
    try {
      const rows = suggestions.map((s) => ({
        create: true,
        kind: 'signal_routings',
        file: 'deployment/signal_routings.yaml',
        data: {
          id: s.id,
          name: s.name,
          gateway_ecu_ref: s.gateway_ecu_ref,
          source_bus_ref: s.source_bus_ref,
          target_bus_ref: s.target_bus_ref,
          signal_ref: s.signal_ref,
          frame_ref: s.frame_ref,
          target_frame_ref: s.target_frame_ref,
          gateway_delay_ms: s.gateway_delay_ms ?? 2.0,
          e2e_mode: s.e2e_mode ?? 'pass_through',
          asil: s.asil ?? 'QM',
        },
      }));
      await onCommitBatch(rows);
      setSuggestions(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function runOfflineQuery(gwId: string) {
    if (!gwId) return;
    setBusy(true);
    setError('');
    try {
      const res = await request('routing.queryWithoutGateway', {
        gateway_ecu_id: gwId,
        variant: variant || '',
      });
      setOfflineResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      aria-label="Gateway Routing Matrix"
      className="rounded-lg border border-slate-200 bg-white p-3 dark:border-slate-800 dark:bg-slate-900 space-y-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-2 dark:border-slate-800">
        <div className="flex items-center gap-2">
          <GitFork className="h-4 w-4 text-cyan-500" />
          <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-700 dark:text-slate-200">
            Gateway Routing Matrix ({routings.length} rule(s))
          </h3>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {!readOnly && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void suggestPaths()}
              className="inline-flex items-center gap-1 rounded border border-cyan-500/40 bg-cyan-500/10 px-2 py-1 text-xs text-cyan-700 dark:text-cyan-300"
            >
              <Sparkles size={12} /> Suggest Routing Paths
            </button>
          )}
          {gatewayEcus.length > 0 && (
            <div className="inline-flex items-center gap-1">
              <select
                aria-label="Gateway ECU for offline simulation"
                value={selectedGw || gatewayEcus[0]?.id || ''}
                onChange={(e) => {
                  setSelectedGw(e.target.value);
                  setOfflineResult(null);
                }}
                className="rounded border border-slate-300 bg-slate-50 px-2 py-1 text-xs dark:border-slate-700 dark:bg-slate-800"
              >
                {gatewayEcus.map((gw) => (
                  <option key={gw.id} value={gw.id}>
                    {caption(gw)} ({gw.id})
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={busy}
                onClick={() => void runOfflineQuery(selectedGw || gatewayEcus[0]?.id || '')}
                className="inline-flex items-center gap-1 rounded border border-amber-500/50 bg-amber-500/10 px-2 py-1 text-xs text-amber-800 dark:text-amber-300"
              >
                <Unplug size={12} /> Simulate Gateway Offline
              </button>
            </div>
          )}
        </div>
      </div>

      {error && <p role="alert" className="text-xs text-rose-600">{error}</p>}

      {routings.length === 0 ? (
        <p className="text-xs text-slate-500">
          No cross-bus gateway routing rules defined. Use &ldquo;Suggest Routing Paths&rdquo; to discover candidate cross-bus signal paths.
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-slate-200 text-[11px] text-slate-500 dark:border-slate-800">
              <tr>
                <th className="py-1 pr-2">Rule</th>
                <th className="py-1 pr-2">Signal / Frame</th>
                <th className="py-1 pr-2">Source → Target Bus</th>
                <th className="py-1 pr-2">Gateway ECU</th>
                <th className="py-1 pr-2">Delay / Cycle</th>
                <th className="py-1 pr-2">Conversion</th>
                <th className="py-1">E2E Mode</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {routings.map((r) => (
                <tr key={r.id}>
                  <td className="py-1 pr-2 font-mono">
                    <button
                      type="button"
                      onClick={() => onSelectEntity?.(r.id)}
                      className="text-cyan-700 hover:underline dark:text-cyan-400"
                    >
                      {r.id}
                    </button>
                  </td>
                  <td className="py-1 pr-2 font-mono">
                    {r.data.signal_ref ?? r.data.frame_ref ?? '—'}
                    {r.data.target_frame_ref ? ` → ${r.data.target_frame_ref}` : ''}
                  </td>
                  <td className="py-1 pr-2 font-mono">
                    {r.data.source_bus_ref} → {r.data.target_bus_ref}
                  </td>
                  <td className="py-1 pr-2 font-mono">{r.data.gateway_ecu_ref}</td>
                  <td className="py-1 pr-2 font-mono">
                    {r.data.gateway_delay_ms ?? r.data.latency_ms ?? 0}ms
                    {r.data.target_cycle_time_ms ? ` / ${r.data.target_cycle_time_ms}ms` : ''}
                  </td>
                  <td className="py-1 pr-2 font-mono">{r.data.conversion ?? 'none'}</td>
                  <td className="py-1 font-mono">{r.data.e2e_mode ?? 'pass_through'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {suggestions && (
        <div className="rounded border border-cyan-500/40 bg-cyan-500/5 p-2.5 text-xs space-y-2">
          <div className="flex items-center justify-between">
            <strong>Suggested Cross-Bus Routing Paths ({suggestions.length})</strong>
            <div className="flex gap-2">
              {suggestions.length > 0 && !readOnly && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void applySuggestions()}
                  className="rounded bg-cyan-600 px-2 py-0.5 text-white text-[11px]"
                >
                  Apply all ({suggestions.length})
                </button>
              )}
              <button type="button" onClick={() => setSuggestions(null)} className="text-[11px] underline">
                Dismiss
              </button>
            </div>
          </div>
          {suggestions.length === 0 ? (
            <p className="text-slate-500">No missing cross-bus signal paths found.</p>
          ) : (
            <ul className="space-y-1 font-mono text-[11px]">
              {suggestions.map((s) => (
                <li key={s.id}>
                  <code>{s.signal_ref}</code>: {s.source_bus_ref} → {s.target_bus_ref} via{' '}
                  <code>{s.gateway_ecu_ref}</code>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {offlineResult && (() => {
        const directList: string[] = Array.isArray(offlineResult.direct_unaffected)
          ? offlineResult.direct_unaffected.map((item: Data) => String(item.chain_id ?? item))
          : Array.isArray(offlineResult.direct_chains)
            ? offlineResult.direct_chains
            : [];
        const severedList: string[] = Array.isArray(offlineResult.gateway_dependent)
          ? offlineResult.gateway_dependent.map((item: Data) => String(item.chain_id ?? item))
          : Array.isArray(offlineResult.severed_chains)
            ? offlineResult.severed_chains
            : [];
        return (
          <div
            aria-label="Gateway offline simulation results"
            className="rounded border border-amber-500/40 bg-amber-500/5 p-2.5 text-xs space-y-1.5"
          >
            <div className="flex items-center justify-between">
              <strong>
                Gateway Offline Query ({offlineResult.gateway_ecu_id}):{' '}
                {directList.length} direct chain(s) survive ·{' '}
                {severedList.length} chain(s) severed
              </strong>
              <button type="button" onClick={() => setOfflineResult(null)} className="text-[11px] underline">
                Clear
              </button>
            </div>
            {directList.length > 0 && (
              <div className="font-mono text-[11px] text-emerald-700 dark:text-emerald-300">
                Direct (surviving without gateway): {directList.join(', ')}
              </div>
            )}
            {severedList.length > 0 && (
              <div className="font-mono text-[11px] text-rose-700 dark:text-rose-300">
                Severed (gateway-dependent): {severedList.join(', ')}
              </div>
            )}
          </div>
        );
      })()}
    </section>
  );
}
