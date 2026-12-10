import { ArrowDownRight, ArrowUpRight, Copy, FileCode, Route, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { getAsilBadgeClasses, getDiffBadgeClasses } from '../lib/badgeStyles';
import type { DiffResult, GraphPayload, SearchIndexEntry } from '../types/graph';

interface InspectorDrawerProps {
  entityId: string | null;
  payload: GraphPayload;
  basePayload: GraphPayload | null;
  diffResult: DiffResult | null;
  traceActive: boolean;
  onHighlightTrace: (entityId: string) => void;
  onClearTrace: () => void;
  onSelectEntity: (entityId: string) => void;
  onClose: () => void;
}

function findReqRefs(payload: GraphPayload, entityId: string): string[] {
  const fromSearch = payload.search_index.find((e) => e.id === entityId)?.req_refs;
  if (fromSearch && fromSearch.length > 0) {
    return fromSearch;
  }
  const fnNode = payload.viewpoints.functional.nodes.find((n) => n.id === entityId);
  if (fnNode) return fnNode.req_refs;
  const fnChain = payload.viewpoints.functional.chains.find((c) => c.id === entityId);
  if (fnChain) return fnChain.req_refs;
  const frm = payload.viewpoints.network.frames.find((f) => f.id === entityId);
  if (frm) return frm.req_refs;
  const svc = payload.viewpoints.network.services.find((s) => s.id === entityId);
  if (svc) return svc.req_refs;
  const ecu = payload.viewpoints.physical.ecus.find((e) => e.id === entityId);
  if (ecu) return ecu.req_refs;
  return [];
}

export function InspectorDrawer({
  entityId,
  payload,
  basePayload,
  diffResult,
  traceActive,
  onHighlightTrace,
  onClearTrace,
  onSelectEntity,
  onClose,
}: InspectorDrawerProps) {
  const [copiedLoc, setCopiedLoc] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  if (!entityId) {
    return null;
  }

  const inHead = Boolean(payload.entities[entityId]);
  const entity = payload.entities[entityId] ?? basePayload?.entities[entityId];
  const searchEntry: SearchIndexEntry | undefined =
    payload.search_index.find((e) => e.id === entityId) ??
    basePayload?.search_index.find((e) => e.id === entityId);
  const location = payload.locations[entityId] ?? basePayload?.locations[entityId];
  const headReqRefs = findReqRefs(payload, entityId);
  const reqRefs =
    headReqRefs.length > 0 || inHead
      ? headReqRefs
      : (basePayload ? findReqRefs(basePayload, entityId) : []);
  const diffStatus = diffResult?.statusById.get(entityId);
  const fieldDiffs = diffResult?.fieldDiffs[entityId] ?? [];

  const upstream =
    inHead || !basePayload
      ? (payload.traceability.backward[entityId] ?? [])
      : (basePayload.traceability.backward[entityId] ?? []);
  const downstream =
    inHead || !basePayload
      ? (payload.traceability.forward[entityId] ?? [])
      : (basePayload.traceability.forward[entityId] ?? []);

  const handleCopyLocation = () => {
    if (!location || !navigator.clipboard) {
      return;
    }
    navigator.clipboard
      .writeText(location)
      .then(() => {
        setCopiedLoc(true);
        if (copyTimerRef.current) {
          clearTimeout(copyTimerRef.current);
        }
        copyTimerRef.current = setTimeout(() => setCopiedLoc(false), 1200);
      })
      .catch(() => {
        // Ignore clipboard permission errors in non-secure contexts
      });
  };

  return (
    <aside
      aria-label="Entity Inspector"
      className="flex h-full w-full shrink-0 flex-col border-l border-slate-200 bg-white shadow-xl dark:border-slate-800 dark:bg-slate-900 sm:w-96"
    >
      {/* Header */}
      <div className="flex items-start justify-between gap-2 border-b border-slate-200 px-4 py-3 dark:border-slate-800">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="rounded bg-slate-200 px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase text-slate-700 dark:bg-slate-800 dark:text-slate-300">
              {entity?.kind ?? searchEntry?.kind ?? 'entity'}
            </span>
            {entity?.asil && (
              <span
                className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${getAsilBadgeClasses(
                  entity.asil,
                )}`}
              >
                {entity.asil}
              </span>
            )}
            {diffStatus && diffStatus !== 'unchanged' && (
              <span
                className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-bold uppercase ${getDiffBadgeClasses(
                  diffStatus,
                )}`}
              >
                {diffStatus}
              </span>
            )}
          </div>
          <h3 className="mt-1.5 truncate text-sm font-semibold text-slate-900 dark:text-slate-100">
            {entity?.name ?? searchEntry?.name ?? entityId}
          </h3>
          <p className="truncate font-mono text-[11px] text-slate-500 dark:text-slate-400">
            {entityId}
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close inspector"
          className="rounded p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:hover:bg-slate-800 dark:hover:text-slate-100"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* Trace actions */}
      <div className="flex items-center gap-2 border-b border-slate-200 bg-slate-50 px-4 py-2 dark:border-slate-800 dark:bg-slate-950/60">
        <button
          type="button"
          onClick={() => onHighlightTrace(entityId)}
          className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-md bg-cyan-600 px-2.5 py-1.5 text-xs font-medium text-white transition hover:bg-cyan-500"
        >
          <Route className="h-3.5 w-3.5" />
          Highlight E2E Path
        </button>
        {traceActive && (
          <button
            type="button"
            onClick={onClearTrace}
            className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
          >
            Clear Trace
          </button>
        )}
      </div>

      {/* Body */}
      <div className="flex-1 space-y-4 overflow-y-auto p-4 text-xs">
        {/* Source Location */}
        <div>
          <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
            Source Location
          </div>
          {location ? (
            <div className="mt-1 flex items-center justify-between gap-2 rounded border border-slate-200 bg-slate-50 px-2.5 py-1.5 font-mono text-[11px] text-slate-700 dark:border-slate-800 dark:bg-slate-950 dark:text-slate-300">
              <span className="inline-flex min-w-0 items-center gap-1.5 truncate">
                <FileCode className="h-3.5 w-3.5 shrink-0 text-cyan-500" />
                <span className="truncate">{location}</span>
              </span>
              <button
                type="button"
                onClick={handleCopyLocation}
                title="Copy file:line"
                className="shrink-0 text-slate-500 hover:text-cyan-500"
              >
                {copiedLoc ? (
                  <span className="text-[10px] text-emerald-500">Copied</span>
                ) : (
                  <Copy className="h-3.5 w-3.5" />
                )}
              </button>
            </div>
          ) : (
            <p className="mt-1 text-slate-500">No source location recorded.</p>
          )}
        </div>

        {/* Diff Comparison */}
        {diffResult && diffStatus && diffStatus !== 'unchanged' && (
          <div>
            <div className="text-[10px] font-semibold uppercase tracking-wider text-amber-600 dark:text-amber-400">
              Diff vs Baseline ({diffStatus.toUpperCase()})
            </div>
            {fieldDiffs.length > 0 ? (
              <div className="mt-1.5 space-y-1.5">
                {fieldDiffs.map((fd) => (
                  <div
                    key={fd.field}
                    className="rounded border border-amber-500/30 bg-amber-500/5 p-2 font-mono text-[11px]"
                  >
                    <div className="font-semibold text-slate-800 dark:text-slate-200">
                      {fd.field}
                    </div>
                    <div className="mt-0.5 text-rose-600 dark:text-rose-400">- {fd.before}</div>
                    <div className="text-emerald-600 dark:text-emerald-400">+ {fd.after}</div>
                  </div>
                ))}
              </div>
            ) : (
              <p className="mt-1 text-slate-500">
                Entity was {diffStatus} compared to baseline.
              </p>
            )}
          </div>
        )}

        {/* Requirement References */}
        <div>
          <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
            Requirement References ({reqRefs.length})
          </div>
          {reqRefs.length > 0 ? (
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {reqRefs.map((req) => (
                <button
                  key={req}
                  type="button"
                  onClick={() => onSelectEntity(req)}
                  className="rounded border border-indigo-500/30 bg-indigo-500/10 px-2 py-0.5 font-mono text-[11px] font-medium text-indigo-700 hover:bg-indigo-500/20 dark:text-indigo-300"
                >
                  {req}
                </button>
              ))}
            </div>
          ) : (
            <p className="mt-1 text-slate-500">None linked.</p>
          )}
        </div>

        {/* Summary Properties */}
        {entity && Object.keys(entity.summary).length > 0 && (
          <div>
            <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Attributes
            </div>
            <dl className="mt-1.5 divide-y divide-slate-100 rounded border border-slate-200 dark:divide-slate-800 dark:border-slate-800">
              {Object.entries(entity.summary).map(([key, val]) => (
                <div key={key} className="flex items-center justify-between gap-2 px-2.5 py-1.5">
                  <dt className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                    {key}
                  </dt>
                  <dd className="truncate font-mono text-[11px] font-medium text-slate-900 dark:text-slate-100">
                    {val === null || val === undefined ? '—' : String(val)}
                  </dd>
                </div>
              ))}
            </dl>
          </div>
        )}

        {/* Traceability Neighbors */}
        <div className="space-y-3">
          <div>
            <div className="flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              <ArrowUpRight className="h-3 w-3" />
              Upstream Dependencies ({upstream.length})
            </div>
            {upstream.length > 0 ? (
              <div className="mt-1.5 flex flex-wrap gap-1">
                {upstream.map((id) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => onSelectEntity(id)}
                    className="rounded border border-slate-200 bg-slate-50 px-1.5 py-0.5 font-mono text-[10px] text-slate-700 hover:border-cyan-500 hover:text-cyan-600 dark:border-slate-800 dark:bg-slate-950 dark:text-slate-300 dark:hover:text-cyan-400"
                  >
                    {id}
                  </button>
                ))}
              </div>
            ) : (
              <p className="mt-1 text-slate-500">None</p>
            )}
          </div>

          <div>
            <div className="flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              <ArrowDownRight className="h-3 w-3" />
              Downstream Dependents ({downstream.length})
            </div>
            {downstream.length > 0 ? (
              <div className="mt-1.5 flex flex-wrap gap-1">
                {downstream.map((id) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => onSelectEntity(id)}
                    className="rounded border border-slate-200 bg-slate-50 px-1.5 py-0.5 font-mono text-[10px] text-slate-700 hover:border-cyan-500 hover:text-cyan-600 dark:border-slate-800 dark:bg-slate-950 dark:text-slate-300 dark:hover:text-cyan-400"
                  >
                    {id}
                  </button>
                ))}
              </div>
            ) : (
              <p className="mt-1 text-slate-500">None</p>
            )}
          </div>
        </div>
      </div>
    </aside>
  );
}
