// Cross-view Function Focus (ADR 0042, ARC03), shared by Studio and Web Explorer.
//
// Studio feeds the full `analysis.relatedObjects` result for the active variant; Web Explorer
// feeds the compact `architecture_views.related_objects` index from graph.json (read-only). Both are normalized into a FocusModel.
import type { Diagram } from '../studio/diagram';
import { useCallback, useRef, useState } from 'react';
import { AlertTriangle, ChevronRight, Crosshair, ListTree, Share2, X } from 'lucide-react';
import {
  RELATED_CATEGORIES,
  type ArchitectureViewsPayload,
  type RelatedCategory,
  type RelatedObjectItem,
  type RelatedObjectsResult,
} from '../types/architecture14';

export interface FocusItem {
  id: string;
  kind: string;
  name: string;
  relation?: string;
  message?: string;
  shared?: boolean;
  sharedBy?: string[];
  sharedCount?: number;
  variants?: string[];
}

export interface FocusModel {
  entityId: string;
  name: string;
  kind: string;
  variant: string | null;
  active: boolean;
  groups: Record<RelatedCategory, FocusItem[]>;
  /** Exact counts; may exceed the listed items when graph.json lists are capped. */
  counts: Record<RelatedCategory, number>;
  notes: string[];
  readOnly: boolean;
  crossVariantAvailable?: boolean;
}

export const categoryTitles: Record<RelatedCategory, string> = {
  direct: 'Direct',
  indirect: 'Indirect',
  shared: 'Shared',
  cross_variant: 'Other variants only',
  missing_relations: 'Missing relations',
};

const categoryHints: Record<RelatedCategory, string> = {
  direct: 'Requirements, components, chains and functions referenced directly.',
  indirect: 'Deployment, communication, power and safety objects reached through direct ones.',
  shared: 'Related objects also used by at least two functions.',
  cross_variant: 'Relations that exist only in other variants.',
  missing_relations: 'Links that are not modeled. Nothing is inferred.',
};

export function kindLabel(kind: string) {
  const text = kind.replaceAll('_', ' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function item(entry: RelatedObjectItem): FocusItem {
  return {
    id: entry.id,
    kind: entry.kind,
    name: entry.name,
    relation: entry.relation,
    message: entry.message,
    shared: entry.shared,
    sharedBy: entry.shared_by,
    sharedCount: entry.shared_count,
    variants: entry.variants,
  };
}

/** Normalize a Studio `analysis.relatedObjects` result. */
export function focusFromResult(result: RelatedObjectsResult): FocusModel {
  const groups = Object.fromEntries(
    RELATED_CATEGORIES.map((cat) => [cat, (result[cat] ?? []).map(item)]),
  ) as Record<RelatedCategory, FocusItem[]>;
  const counts = Object.fromEntries(
    RELATED_CATEGORIES.map((cat) => [cat, result.summary?.[cat] ?? groups[cat].length]),
  ) as Record<RelatedCategory, number>;
  const notes: string[] = [];
  if (!result.active) {
    notes.push(
      `${result.entity_id} is not active in ${
        result.variant ? `variant ${result.variant}` : 'this model'
      }. Only relations from other variants are listed.`,
    );
  }
  if (result.graph_errors) {
    notes.push(`${result.graph_errors} graph error(s): related objects may be incomplete.`);
  }
  return {
    entityId: result.entity_id,
    name: result.name,
    kind: result.kind,
    variant: result.variant,
    active: result.active,
    groups,
    counts,
    notes,
    readOnly: false,
  };
}

export type EntityLookup = (id: string) => { name: string; kind: string } | undefined;

/** Normalize the compact graph.json index (Web Explorer, read-only). */
export function focusFromIndex(
  views: Pick<ArchitectureViewsPayload, 'related_objects'> | undefined,
  entityId: string,
  lookup: EntityLookup,
): FocusModel | null {
  const index = views?.related_objects;
  const entry = index?.functions[entityId] ?? index?.chains[entityId];
  if (!index || !entry) return null;
  const sharedIds = new Set(entry.shared.ids);
  const resolve = (id: string, extra: Partial<FocusItem> = {}): FocusItem => {
    const known = lookup(id);
    return {
      id,
      name: known?.name ?? id,
      kind: known?.kind ?? guessKind(id),
      shared: sharedIds.has(id),
      ...extra,
    };
  };
  const self = lookup(entityId);
  const cross = entry.cross_variant;
  const notes = cross ? [] : ['Cross-variant comparisons are unavailable in this snapshot.'];
  const truncated = (['direct', 'indirect', 'shared'] as const).filter((k) => entry[k].truncated);
  if (truncated.length || entry.missing.truncated || cross?.truncated) {
    notes.push(`Lists show up to ${index.list_cap} objects. Counts include all matches.`);
  }
  return {
    entityId,
    name: self?.name ?? entityId,
    kind: self?.kind ?? (index.chains[entityId] ? 'functional_chain' : 'function'),
    variant: null,
    active: true,
    groups: {
      direct: entry.direct.ids.map((id) => resolve(id)),
      indirect: entry.indirect.ids.map((id) => resolve(id)),
      shared: entry.shared.ids.map((id) => resolve(id)),
      cross_variant: cross?.ids.map((id) => resolve(id, { variants: cross.variants[id] })) ?? [],
      missing_relations: entry.missing.items.map((m) =>
        resolve(m.id, { relation: m.relation, message: m.message, shared: false }),
      ),
    },
    counts: {
      direct: entry.direct.count,
      indirect: entry.indirect.count,
      shared: entry.shared.count,
      cross_variant: cross?.count ?? 0,
      missing_relations: entry.missing.count,
    },
    notes,
    readOnly: true,
    crossVariantAvailable: !!cross,
  };
}

const prefixes: Record<string, string> = {
  req: 'requirement', fn: 'function', comp: 'logical_component', fc: 'functional_chain',
  sig: 'signal', svc: 'service', frm: 'frame', ecu: 'ecu', bus: 'bus', alloc: 'allocation',
  bind: 'communication_binding', pwr: 'power_domain', fm: 'failure_mode', sg: 'safety_goal',
  sm: 'state_machine', smech: 'safety_mechanism',
};

function guessKind(id: string) {
  if (id.includes('#')) return 'partition';
  return prefixes[id.split(':', 1)[0] ?? ''] ?? 'object';
}

/** Preserve only modeled connections between visible objects. */
export function focusDiagram(diagram: Diagram, ids: ReadonlySet<string>): Diagram {
  return {
    nodes: diagram.nodes.filter(node => ids.has(node.id)),
    edges: diagram.edges.filter(edge => ids.has(edge.source) && ids.has(edge.target)),
  };
}

/** IDs to emphasize on canvases: the focused object plus active direct/indirect objects. */
export function focusHighlightIds(model: FocusModel): string[] {
  return [
    model.entityId,
    ...model.groups.direct.map((i) => i.id),
    ...model.groups.indirect.map((i) => i.id),
  ];
}

/**
 * Stores the view state captured on entering focus mode so Exit restores it exactly
 * (ARC03-AC3). Re-focusing on another object keeps the originally captured state.
 */
export function useFocusMode<S>() {
  const saved = useRef<{ state: S } | null>(null);
  const [focused, setFocused] = useState(false);
  const enter = useCallback((capture: () => S) => {
    if (!saved.current) saved.current = { state: capture() };
    setFocused(true);
  }, []);
  const exit = useCallback((): S | undefined => {
    const state = saved.current?.state;
    saved.current = null;
    setFocused(false);
    return state;
  }, []);
  return { focused, enter, exit };
}

type BarProps = {
  model: FocusModel | null;
  entityId: string;
  loading?: boolean;
  error?: string;
  panelOpen: boolean;
  onTogglePanel: () => void;
  onExit: () => void;
  className?: string;
};

export function FocusBar({
  model, entityId, loading, error, panelOpen, onTogglePanel, onExit, className = '',
}: BarProps) {
  return (
    <div
      role="region"
      aria-label="Function focus"
      className={`flex flex-wrap items-center gap-2 border-b border-cyan-500/40 bg-cyan-500/10 px-3 py-1.5 text-xs text-cyan-900 dark:text-cyan-100 ${className}`}
    >
      <Crosshair className="h-3.5 w-3.5 shrink-0" />
      <span className="font-semibold">Focus</span>
      <span className="truncate" title={entityId}>{model?.name ?? entityId}</span>
      {model?.variant && (
        <span className="rounded bg-cyan-500/20 px-1.5 py-0.5 font-mono text-[10px]">
          {model.variant}
        </span>
      )}
      {loading && <span className="text-slate-500 dark:text-slate-400">Loading…</span>}
      {error && <span role="alert" className="text-rose-600 dark:text-rose-300">{error}</span>}
      {model && !loading && (
        <span className="text-slate-600 dark:text-slate-300">
          {model.counts.direct} direct · {model.counts.indirect} indirect · {model.counts.shared}{' '}
          shared
          {model.counts.missing_relations > 0 && (
            <> · <b className="text-amber-700 dark:text-amber-300">
              {model.counts.missing_relations} missing
            </b></>
          )}
        </span>
      )}
      <span className="flex-1" />
      <button
        type="button"
        onClick={onTogglePanel}
        aria-pressed={panelOpen}
        className="inline-flex items-center gap-1 rounded border border-cyan-500/40 px-2 py-0.5 hover:bg-cyan-500/20"
      >
        <ListTree className="h-3 w-3" />
        {panelOpen ? 'Hide related objects' : 'Related objects'}
      </button>
      <button
        type="button"
        onClick={onExit}
        className="inline-flex items-center gap-1 rounded border border-cyan-500/40 px-2 py-0.5 font-medium hover:bg-cyan-500/20"
      >
        <X className="h-3 w-3" />
        Exit focus
      </button>
    </div>
  );
}

type PanelProps = {
  model: FocusModel | null;
  loading?: boolean;
  error?: string;
  onNavigate: (id: string) => void;
  canNavigate?: (id: string) => boolean;
  onClose?: () => void;
  className?: string;
};

const PAGE = 60;

export function RelatedObjectsPanel({
  model, loading, error, onNavigate, canNavigate = () => true, onClose, className = '',
}: PanelProps) {
  const [expanded, setExpanded] = useState<Partial<Record<RelatedCategory, boolean>>>({});
  const [query, setQuery] = useState('');
  const term = query.trim().toLowerCase();
  return (
    <section
      aria-label="Related objects"
      className={`flex min-h-0 flex-col overflow-hidden rounded-lg border border-slate-200 bg-white text-xs dark:border-slate-700 dark:bg-slate-900 ${className}`}
    >
      <div className="flex items-center gap-2 border-b border-slate-200 px-3 py-2 dark:border-slate-700">
        <ListTree className="h-4 w-4 text-cyan-500" />
        <div className="min-w-0 flex-1">
          <h3 className="break-words text-xs font-semibold">
            Related objects{model ? ` · ${model.name}` : ''}
          </h3>
          {model && (
            <p className="break-words font-mono text-[10px] text-slate-500">
              {kindLabel(model.kind)} · {model.entityId}
              {model.variant ? ` · variant ${model.variant}` : ''}
              {model.readOnly ? ' · read-only' : ''}
            </p>
          )}
        </div>
        {onClose && (
          <button
            type="button"
            aria-label="Close related objects"
            onClick={onClose}
            className="rounded p-1 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
      {model && <input type="search" aria-label="Filter related objects" placeholder="Filter by name, ID or type"
        className="mx-3 my-1 rounded border border-slate-400/40 bg-transparent px-2 py-1"
        value={query} onChange={event => setQuery(event.target.value)} />}
      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-2">
        {loading && <p className="text-slate-500">Loading related objects…</p>}
        {error && <p role="alert" className="text-rose-600 dark:text-rose-300">{error}</p>}
        {model?.notes.map((note) => (
          <p key={note} className="text-[11px] text-slate-500 dark:text-slate-400">{note}</p>
        ))}
        {model && RELATED_CATEGORIES.map((cat) => {
          const all = model.groups[cat];
          const items = term ? all.filter(i =>
            [i.name, i.id, i.message, i.kind, i.relation, ...(i.variants ?? [])]
              .join(' ').toLowerCase().includes(term)) : all;
          const count = model.counts[cat];
          if (cat === 'cross_variant' && model.crossVariantAvailable === false) return null;
          const visible = expanded[cat] ? items : items.slice(0, PAGE);
          return (
            <details
              key={cat}
              open={term ? items.length > 0 : cat !== 'indirect' || count <= 12}
              aria-label={categoryTitles[cat]}
              className="rounded border border-slate-200 dark:border-slate-800"
            >
              <summary
                title={categoryHints[cat]}
                className="cursor-pointer select-none px-2 py-1 font-semibold text-slate-700 dark:text-slate-200"
              >
                {categoryTitles[cat]}{' '}
                <span
                  className={`ml-1 rounded px-1.5 font-mono text-[10px] ${
                    cat === 'missing_relations' && count
                      ? 'bg-amber-500/20 text-amber-700 dark:text-amber-300'
                      : 'bg-slate-200/70 text-slate-600 dark:bg-slate-800 dark:text-slate-300'
                  }`}
                >
                  {term && items.length + " / "}{count}
                </span>
              </summary>
              {!items.length && (
                <p className="px-2 pb-1.5 text-[11px] text-slate-500">
                  {cat === 'missing_relations' ? 'No missing relations.' : 'None.'}
                </p>
              )}
              <ul className="space-y-0.5 px-1 pb-1">
                {visible.map((entry) => (
                  <li key={`${cat}:${entry.id}:${entry.relation ?? ''}:${entry.message ?? ''}`}>
                    <button
                      type="button"
                      disabled={!canNavigate(entry.id)}
                      onClick={() => onNavigate(entry.id)}
                      title={entry.id}
                      className="flex w-full flex-wrap items-start gap-1.5 rounded px-1.5 py-1 text-left hover:bg-cyan-500/10 disabled:cursor-default disabled:hover:bg-transparent"
                    >
                      {cat === 'missing_relations' && (
                        <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0 text-amber-500" />
                      )}
                      <span className="min-w-28 flex-1">
                        <span className="block break-words font-medium text-slate-800 dark:text-slate-100">
                          {cat === 'missing_relations' ? entry.message : entry.name}
                        </span>
                        <span className="block break-words font-mono text-[10px] text-slate-500">
                          {kindLabel(entry.kind)} · {entry.id}
                          {entry.relation && cat !== 'shared' ? ` · ${entry.relation}` : ''}
                        </span>
                        {cat === 'shared' && entry.sharedBy && (
                          <span className="block break-words text-[10px] text-slate-500">
                            Used by {entry.sharedCount ?? entry.sharedBy.length} functions:{' '}
                            {entry.sharedBy.join(', ')}
                          </span>
                        )}
                      </span>
                      {entry.shared && cat !== 'shared' && (
                        <span
                          title="Referenced by two or more functions"
                          className="inline-flex shrink-0 items-center gap-0.5 rounded bg-violet-500/15 px-1 text-[10px] text-violet-700 dark:text-violet-300"
                        >
                          <Share2 className="h-2.5 w-2.5" />
                          Shared
                        </span>
                      )}
                      {entry.variants?.map((v) => (
                        <span key={v} className="shrink-0 rounded bg-indigo-500/15 px-1 font-mono text-[10px] text-indigo-700 dark:text-indigo-300">
                          {v}
                        </span>
                      ))}
                      {canNavigate(entry.id) && (
                        <ChevronRight className="mt-0.5 h-3 w-3 shrink-0 text-slate-400" />
                      )}
                    </button>
                  </li>
                ))}
              </ul>
              {items.length > PAGE && !expanded[cat] && (
                <button
                  type="button"
                  className="mx-2 mb-1.5 text-[11px] text-cyan-600 hover:underline dark:text-cyan-300"
                  onClick={() => setExpanded((prev) => ({ ...prev, [cat]: true }))}
                >
                  Show all {items.length}
                </button>
              )}
              {count > all.length && (
                <p className="px-2 pb-1.5 text-[10px] text-slate-500">
                  {count - all.length} more not listed in this export.
                </p>
              )}
            </details>
          );
        })}
      </div>
    </section>
  );
}

/** "Show Related Objects" and "Focus on Selected Function" actions. */
export function FocusActions({
  entityId, kind, onShow, onFocus, className = '',
}: {
  entityId: string;
  kind: 'function' | 'chain';
  onShow: (id: string) => void;
  onFocus: (id: string) => void;
  className?: string;
}) {
  const btn =
    'inline-flex items-center gap-1 rounded border border-cyan-500/40 bg-cyan-500/10 px-2 py-0.5 text-[11px] font-medium text-cyan-700 hover:bg-cyan-500/20 dark:text-cyan-300';
  return (
    <span className={`inline-flex flex-wrap gap-1.5 ${className}`}>
      <button type="button" className={btn} onClick={() => onShow(entityId)}>
        <ListTree className="h-3 w-3" />
        Show related objects
      </button>
      <button type="button" className={btn} onClick={() => onFocus(entityId)}>
        <Crosshair className="h-3 w-3" />
        {kind === 'chain' ? 'Focus on selected chain' : 'Focus on selected function'}
      </button>
    </span>
  );
}
