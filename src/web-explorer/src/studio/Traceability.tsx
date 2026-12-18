import type { ArchitectureReview } from './architectureReview';
import { CoverageSplit, BreakpointList } from '../components/TraceBreakpoints';
import { ArrowDownRight, ArrowUpLeft, ChevronRight, GitBranch } from 'lucide-react';
import { useMemo, useState } from 'react';
import { traceEntityBidirectional } from '../lib/traceability';
import type { TraceabilityIndex } from '../types/graph';
import type { TraceIndex } from './Design';
import { label, singular, type Row } from './model';
import './traceability.css';

type Props = {
  rows: Row[];
  selected: string;
  pick: (id: string) => void;
  traceIndex?: TraceIndex;
  nativeSchema?: boolean;
  reviewData?: ArchitectureReview;
  directOnly?: boolean;
  onDirectChange?: (direct: boolean) => void;
};

function nameOf(row: Row) {
  const name = row.data.title || row.data.name;
  if (typeof name === 'string' && name.trim()) return name;
  return row.id.startsWith('@draft:') ? 'Untitled draft' : row.id;
}

function kindOf(row: Row) {
  return singular[row.kind] ?? label(row.kind);
}

function list(value: unknown): any[] {
  return Array.isArray(value) ? value : [];
}

// Build from editable rows so a missing field or an unresolved reference never
// forces a fallback to an older compiled snapshot.
function designLinks(rows: Row[], nativeSchema = false) {
  const index: TraceabilityIndex = {
    forward: Object.create(null),
    backward: Object.create(null),
  };
  const owners = new Map<string, string | null>();
  const missing = new Map<string, Set<string>>();
  const register = (ref: unknown, owner: string) => {
    if (typeof ref !== 'string' || !ref) return;
    owners.set(ref, owners.has(ref) ? null : owner);
  };
  for (const { id, data } of rows) {
    register(data.id ?? id, id);
    for (const channel of list(data.channels)) register(channel?.id, id);
    for (const wire of list(data.wires)) register(wire?.id, id);
  }

  for (const { id, kind, data: d } of rows) {
    function connect(ref: unknown, downstream = false) {
      if (typeof ref !== 'string' || !ref) return;
      const owner = owners.get(ref);
      if (!owner) {
        if (!missing.has(id)) missing.set(id, new Set());
        missing.get(id)!.add(ref);
        return;
      }
      if (owner === id) return;
      const [source, target] = downstream ? [id, owner] : [owner, id];
      (index.forward[source] ??= []).push(target);
      (index.backward[target] ??= []).push(source);
    }

    const upstream = (ref: unknown) => connect(ref);
    const downstream = (ref: unknown) => connect(ref, true);
    for (const ref of list(d.req_refs)) upstream(ref);
    for (const ref of list(d.variants)) if (ref !== 'all') upstream(ref);
    if (typeof d.variants === 'string') {
      // Only identifiers outside quoted literals represent features.
      const tokens = d.variants.match(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[a-z][a-z0-9_]*/g);
      for (const token of tokens ?? []) {
        if (owners.has(token)) upstream(token);
      }
    }
    if (kind === 'variants' && d.features && typeof d.features === 'object') {
      for (const feature of Object.keys(d.features)) upstream(feature);
    }
    if (kind === 'fmea_ratings' && typeof d.failure_mode_id === 'string') {
      upstream(d.failure_mode_id.match(/^fm:(.+)::/)?.[1]?.replace('.', ':'));
    }
    upstream(d.parent_ref);
    upstream(d.safety_goal_ref);
    upstream(d.chain_ref);
    upstream(d.owner_ref);
    upstream(d.host_ecu_ref);
    for (const ref of list(d.component_refs)) downstream(ref);
    for (const port of list(d.inputs)) upstream(port?.interface_ref);
    for (const port of list(d.outputs)) downstream(port?.interface_ref);
    for (const mapping of list(d.signals)) upstream(mapping?.signal_ref);
    for (const ref of list(d.signal_refs)) upstream(ref);
    for (const member of list(d.nodes)) upstream(member);
    for (const state of list(d.states)) {
      for (const ref of list(state?.active_chains)) downstream(ref);
    }
    for (const step of [...list(d.steps), ...list(d.messages)]) {
      downstream(step?.interface);
      downstream(component(step?.from ?? step?.from_port));
      downstream(component(step?.to ?? step?.to_port));
    }

    if (kind === 'ethernet_links') {
      upstream(d.a?.ecu_ref);
      upstream(d.b?.ecu_ref);
      if (!nativeSchema) downstream(d.harness_ref);
    } else if (kind === 'software_allocations') {
      upstream(d.component_ref);
      downstream(d.ecu_ref);
    } else if (kind === 'io_allocations') {
      upstream(component(d.port_ref));
      downstream(d.ecu_ref);
    } else if (kind === 'communication_bindings') {
      const binding = d.frame_binding ?? d.service_binding;
      upstream(binding?.frame_ref ?? binding?.service_ref);
      upstream(binding?.tx_ecu_ref ?? binding?.provider_ecu_ref);
      downstream(binding?.bus_ref);
      for (const ref of list(binding?.rx_ecu_refs ?? binding?.consumer_ecu_refs)) downstream(ref);
    } else if (kind === 'signal_routings') {
      upstream(d.signal_ref);
      upstream(d.frame_ref);
      upstream(d.source_bus_ref);
      downstream(d.gateway_ecu_ref);
      downstream(d.target_frame_ref);
      downstream(d.target_bus_ref);
    } else if (kind === 'pinout_mappings' && !nativeSchema) {
      upstream(d.ecu_ref);
      downstream(component(d.logical_ref));
    } else if (kind === 'ecus') {
      upstream(d.power_in?.source_ref);
      upstream(d.power_in_redundant?.source_ref);
    } else if (kind === 'harnesses' && !nativeSchema) {
      for (const wire of list(d.wires)) {
        upstream(wire?.bus_ref);
        upstream(wire?.fuse_ref);
        for (const end of [wire?.from ?? wire?.from_end, wire?.to ?? wire?.to_end]) {
          upstream(end?.fuse_ref);
          downstream(end?.ecu_ref);
        }
      }
    }
  }
  return { index, missing };
}

function component(ref: unknown) {
  return typeof ref === 'string' && ref.startsWith('comp:')
    ? ref.replace(/\.(in|out)\.[^.]+$/, '')
    : ref;
}

export function Traceability({ rows, selected, pick, traceIndex, nativeSchema, reviewData, directOnly, onDirectChange }: Props) {
  const [local, setLocal] = useState(false);
  const direct = directOnly ?? local;
  const setDirect = onDirectChange ?? setLocal;
  const objects = useMemo(() => rows.filter((row) => row.kind !== 'project'), [rows]);
  const byId = useMemo(() => new Map(objects.map((row) => [row.id, row])), [objects]);
  const { index, missing } = useMemo(() => designLinks(objects, nativeSchema), [objects, nativeSchema]);
  const focus =
    byId.get(selected) ?? objects.find((row) => row.kind === 'requirements') ?? objects[0];

  if (!focus) {
    return (
      <p className="designTrace">Add a requirement or design object to start tracing links.</p>
    );
  }
  const { upstreamIds, downstreamIds } = traceEntityBidirectional(index, focus.id);
  const unresolved = missing.get(focus.id);
  const trace = reviewData?.trace;
  const path = trace?.requirements.find(r => r.requirement_id === focus.id);
  const reqTrace = focus.kind === 'requirements' ? traceIndex?.[focus.id] : undefined;

  function results(title: string, ids: Set<string>, neighbors: string[] = []) {
    const linked = new Set(neighbors);
    const visible = direct ? linked : ids;
    return (
      <section aria-label={title}>
        <h3>
          {ids === upstreamIds ? <ArrowUpLeft size={16} /> : <ArrowDownRight size={16} />}
          {title}
          <span>{visible.size}</span>
        </h3>
        {!visible.size && <p>No links in this direction.</p>}
        {[...visible].map((id) => {
          const row = byId.get(id)!;
          return (
            <button key={id} title={row.id} onClick={() => pick(id)}>
              <span>
                <small>
                  {kindOf(row)}
                  {linked.has(id) && ' · Direct'}
                </small>
                <strong>{nameOf(row)}</strong>
              </span>
              <ChevronRight size={15} />
            </button>
          );
        })}
      </section>
    );
  }

  return (
    <div className="designTrace">
      <h2>
        <GitBranch size={19} /> Traceability
      </h2>
      <p>Choose an object to inspect its sources and see which objects a change could affect.</p>
      <select aria-label="Trace from" value={focus.id} onChange={(e) => pick(e.target.value)}>
        {objects.map((row) => (
          <option key={row.id} value={row.id}>
            {kindOf(row)} · {nameOf(row)}
          </option>
        ))}
      </select>
      <label>
        <input type="checkbox" checked={direct} onChange={(e) => setDirect(e.target.checked)} />
        Direct links only
      </label>
      {reviewData?.error && <p role="alert">{reviewData.error}</p>}
      <CoverageSplit direct={trace?.direct_link_coverage} endToEnd={trace?.end_to_end_trace_coverage} />
      {path && <BreakpointList gaps={path.gaps} onNavigate={pick} canNavigate={id => byId.has(id)} />}
      {unresolved && (
        <p role="status">Missing or ambiguous references · {[...unresolved].join(', ')}</p>
      )}
      {reqTrace && (
        <section className="requirementReferences" aria-label="Unified requirement traceability">
          {(
            [
              ['Parent requirements', reqTrace.parents],
              ['Child requirements', reqTrace.children],
              ['Explicit references', reqTrace.direct],
              ['Derived design links', reqTrace.derived],
              ['Deployment impact', reqTrace.deployment],
              ['Communication impact', reqTrace.communication],
            ] as const
          ).map(([title, entries]) =>
            entries.length > 0 ? (
              <div key={title}>
                <h4>
                  {title} ({entries.length})
                </h4>
                <ul>
                  {entries.map((entry) => (
                    <li key={`${title}:${entry.id}`}>
                      <button type="button" onClick={() => pick(entry.id)}>
                        <strong>{entry.id}</strong>
                        <small>
                          {entry.kind}
                          {entry.file ? ` · ${entry.file}${entry.line != null ? ':' + entry.line : ''}` : ''}
                        </small>
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null,
          )}
        </section>
      )}
      <div className="traceDirections">
        {results('Upstream', upstreamIds, index.backward[focus.id])}
        {results('Downstream impact', downstreamIds, index.forward[focus.id])}
      </div>
    </div>
  );
}
