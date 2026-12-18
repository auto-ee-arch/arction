import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronRight, Search } from 'lucide-react';
import type { Row } from './model';
import './explorer.css';

type Props = {
  files: readonly string[];
  rows: readonly Row[];
  dirty: readonly string[];
  selected: string;
  selectedIds?: readonly string[];
  query: string;
  onQueryChange: (q: string) => void;
  onPick: (id: string) => void;
  onSelectIds?: (ids: string[]) => void;
};

const domainNames = {
  requirements: 'Requirements',
  functional: 'Functional architecture',
  interfaces: 'Communication interfaces',
  topology: 'Physical architecture',
  deployment: 'Software deployment',
  variants: 'Variability',
  behavior: 'Behavior',
  safety: 'Safety',
  security: 'Cybersecurity',
  alm: 'Lifecycle management',
  schema: 'Schema definitions',
} as const;
type Domain = keyof typeof domainNames | 'other';

type Entry = { row: Row; label: string };
type Group = {
  id: string;
  label: string;
  path?: string;
  changed: boolean;
  groups: Map<string, Group>;
  items: Entry[];
};

const VIRTUAL_THRESHOLD = 140;
const ROW_HEIGHT = 28;
const OVERSCAN = 12;

function makeGroup(id: string, label: string, path?: string): Group {
  return { id, label, path, changed: false, groups: new Map(), items: [] };
}

const normalizePath = (path: string) => path.replaceAll('\\', '/');
const canonicalSort = (a: string, b: string) => a.localeCompare(b, 'en', { numeric: true });

function makeExplorer(files: readonly string[], rows: readonly Row[], dirty: readonly string[]) {
  const sources = new Map<string, Entry[]>();
  const changed = new Set(dirty.map(normalizePath));
  const roots = new Map<Domain, Group>();
  const paths = new Map<string, string[]>();
  const groupIds: string[] = [];
  let settings: Entry | undefined;
  for (const row of rows) {
    const file = normalizePath(row.file);
    if (row.kind === 'project') {
      settings = { row, label: 'Project settings' };
      continue;
    }
    const items = sources.get(file) ?? [];
    items.push({ row, label: String(row.data.name || row.data.title || row.id) });
    sources.set(file, items);
  }

  for (const file of [...new Set([...files.map(normalizePath), ...sources.keys()])].sort(canonicalSort)) {
    if (file === 'arction.yaml' && settings && !sources.has(file)) continue;
    const parts = file.split('/');
    const name = parts.pop() ?? file;
    const first = parts[0]?.toLowerCase();
    const known = first && Object.hasOwn(domainNames, first);
    const domain: Domain = known ? (first as keyof typeof domainNames) : 'other';
    const domainGroup = roots.get(domain);
    let group: Group =
      domainGroup ??
      makeGroup('domain:' + domain, domain === 'other' ? 'Other sources' : domainNames[domain]);
    if (!domainGroup) {
      roots.set(domain, group);
      groupIds.push(group.id);
    }
    const ancestors = [group.id];
    const start = known ? 1 : 0;
    for (const [index, subfolder] of parts.entries()) {
      if (index < start) continue;
      const path = parts.slice(0, index + 1).join('/');
      const id = 'folder:' + path;
      let next = group.groups.get(id);
      if (!next) {
        next = makeGroup(id, subfolder, path);
        group.groups.set(id, next);
        groupIds.push(id);
      }
      group.changed ||= changed.has(file);
      group = next;
      ancestors.push(id);
    }
    const leaf = makeGroup('file:' + file, name, file);
    group.groups.set(leaf.id, leaf);
    groupIds.push(leaf.id);
    group.changed ||= changed.has(file);
    leaf.changed = changed.has(file);
    leaf.items = (sources.get(file) ?? []).sort((a, b) => canonicalSort(a.label, b.label));
    for (const entry of leaf.items) paths.set(entry.row.id, [...ancestors, leaf.id]);
  }
  const order = [...Object.keys(domainNames), 'other'] as Domain[];
  return { groups: order.flatMap((domain) => roots.get(domain) ?? []), groupIds, paths, settings, changed };
}

type VisibleGroup = Omit<Group, 'groups'> & { groups: VisibleGroup[] };

type FlatNode =
  | { kind: 'group'; group: VisibleGroup; level: number; open: boolean }
  | { kind: 'item'; entry: Entry; level: number; settingsDirty: boolean };

function visible(
  group: Group,
  matches: (text: string) => boolean,
  parents = '',
  include = false,
): VisibleGroup | null {
  const context = [parents, group.label, group.path ?? ''].join(' ');
  const whole = include || matches(context);
  const items = whole
    ? group.items
    : group.items.filter(({ row, label }) =>
        matches([context, row.id, label, row.data.name, row.data.title, row.data.description].join(' ')),
      );
  const groups = [...group.groups.values()].flatMap(
    (node) => visible(node, matches, context, whole) ?? [],
  );
  return whole || items.length || groups.length ? { ...group, items, groups } : null;
}

export function ExplorerTree({
  files,
  rows,
  dirty,
  selected,
  selectedIds,
  query,
  onQueryChange,
  onPick,
  onSelectIds,
}: Props) {
  const tree = useMemo(() => makeExplorer(files, rows, dirty), [files, rows, dirty]);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [searchClosed, setSearchClosed] = useState<Set<string>>(() => new Set());
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(500);
  const scrollRef = useRef<HTMLDivElement>(null);

  const selectedSet = useMemo(
    () => new Set(selectedIds?.length ? selectedIds : selected ? [selected] : []),
    [selectedIds, selected],
  );

  const path = tree.paths.get(selected)?.join('\u0000') ?? '';
  useEffect(() => {
    if (path) setExpanded((old) => new Set([...old, ...path.split('\u0000')]));
  }, [path, selected]);

  const tokens = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const searching = tokens.length > 0;
  const matches = (text: string) => tokens.every((token) => text.toLowerCase().includes(token));
  const groups = tree.groups.flatMap((group) => visible(group, matches) ?? []);
  const settings = tree.settings;
  const showSettings =
    settings && matches([`Project settings`, settings.row.id, settings.row.file].join(' '));

  const flatNodes = useMemo(() => {
    const out: FlatNode[] = [];
    if (showSettings && settings) {
      out.push({
        kind: 'item',
        entry: settings,
        level: 0,
        settingsDirty: tree.changed.has(normalizePath(settings.row.file)),
      });
    }
    const walk = (group: VisibleGroup, level: number) => {
      const open = searching ? !searchClosed.has(group.id) : expanded.has(group.id);
      out.push({ kind: 'group', group, level, open });
      if (open) {
        for (const sub of group.groups) walk(sub, level + 1);
        for (const entry of group.items) {
          out.push({ kind: 'item', entry, level: level + 1, settingsDirty: false });
        }
      }
    };
    for (const group of groups) walk(group, 0);
    return out;
  }, [showSettings, settings, tree.changed, groups, searching, searchClosed, expanded]);

  const visibleItemIds = useMemo(
    () => flatNodes.filter((n): n is Extract<FlatNode, { kind: 'item' }> => n.kind === 'item').map((n) => n.entry.row.id),
    [flatNodes],
  );

  const setOpen = (id: string) => {
    const set = searching ? setSearchClosed : setExpanded;
    set((old) => {
      const updated = new Set(old);
      if (updated.has(id)) updated.delete(id);
      else updated.add(id);
      return updated;
    });
  };

  function handleItemClick(id: string, e: React.MouseEvent) {
    if (onSelectIds && (e.ctrlKey || e.metaKey)) {
      const next = new Set(selectedSet);
      if (next.has(id) && next.size > 1) next.delete(id);
      else next.add(id);
      onSelectIds([...next]);
      return;
    }
    if (onSelectIds && e.shiftKey && selected) {
      const a = visibleItemIds.indexOf(selected);
      const b = visibleItemIds.indexOf(id);
      if (a >= 0 && b >= 0) {
        const [lo, hi] = a <= b ? [a, b] : [b, a];
        onSelectIds(visibleItemIds.slice(lo, hi + 1));
        return;
      }
    }
    onPick(id);
  }

  function handleTreeKeyDown(e: React.KeyboardEvent) {
    if (!visibleItemIds.length) return;
    const idx = visibleItemIds.indexOf(selected);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      const next = visibleItemIds[Math.min(visibleItemIds.length - 1, idx + 1)] ?? visibleItemIds[0]!;
      onPick(next);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      const prev = visibleItemIds[Math.max(0, idx - 1)] ?? visibleItemIds[0]!;
      onPick(prev);
    } else if (e.key === 'Home') {
      e.preventDefault();
      onPick(visibleItemIds[0]!);
    } else if (e.key === 'End') {
      e.preventDefault();
      onPick(visibleItemIds[visibleItemIds.length - 1]!);
    }
  }

  // Keep selected item scrolled into view for long-list / last-row stability (UX05-AC1)
  useEffect(() => {
    if (!selected || !scrollRef.current) return;
    if (flatNodes.length > VIRTUAL_THRESHOLD) {
      const idx = flatNodes.findIndex((n) => n.kind === 'item' && n.entry.row.id === selected);
      if (idx >= 0) {
        const targetTop = idx * ROW_HEIGHT;
        if (targetTop < scrollRef.current.scrollTop || targetTop > scrollRef.current.scrollTop + viewportHeight - ROW_HEIGHT) {
          scrollRef.current.scrollTop = Math.max(0, targetTop - viewportHeight / 2);
        }
      }
    }
  }, [selected, flatNodes, viewportHeight]);

  function renderItem(entry: Entry, settingsDirty = false) {
    const { row, label } = entry;
    const current = selectedSet.has(row.id);
    return (
      <li key={row.id}>
        <button
          type="button"
          className={'clip explorerItem' + (current ? ' active' : '')}
          title={row.id}
          aria-current={row.id === selected || undefined}
          aria-selected={current || undefined}
          aria-description={settingsDirty ? 'Unsaved changes' : undefined}
          onClick={(e) => handleItemClick(row.id, e)}
        >
          {settingsDirty && (
            <span className="explorerDirty" aria-hidden="true">
              ●{' '}
            </span>
          )}
          {label}
        </button>
      </li>
    );
  }

  function renderGroup(group: VisibleGroup, level: number) {
    const open = searching ? !searchClosed.has(group.id) : expanded.has(group.id);
    return (
      <li key={group.id}>
        <button
          type="button"
          className="explorerDisclosure"
          data-level={level === 0 ? 'domain' : 'nested'}
          aria-expanded={open}
          title={group.path ?? group.label}
          aria-description={group.changed ? 'Unsaved changes' : undefined}
          onClick={() => setOpen(group.id)}
        >
          <ChevronRight size={13} aria-hidden="true" />
          <span className="clip">{group.label}</span>
          {group.changed && (
            <span className="explorerDirty" aria-hidden="true">
              ●
            </span>
          )}
        </button>
        {open && (
          <ul>
            {group.groups.map((node) => renderGroup(node, level + 1))}
            {group.items.map((entry) => renderItem(entry))}
            {!group.groups.length && !group.items.length && (
              <li className="explorerEmpty">No objects</li>
            )}
          </ul>
        )}
      </li>
    );
  }

  const useVirtual = flatNodes.length > VIRTUAL_THRESHOLD;
  const startIdx = useVirtual ? Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN) : 0;
  const endIdx = useVirtual
    ? Math.min(flatNodes.length, Math.ceil((scrollTop + viewportHeight) / ROW_HEIGHT) + OVERSCAN)
    : flatNodes.length;

  return (
    <>
      <div className="filter inline">
        <Search size={14} aria-hidden="true" />
        <input
          aria-label="Search"
          placeholder="Find an object"
          value={query}
          onChange={(event) => {
            setSearchClosed(new Set());
            onQueryChange(event.target.value);
          }}
        />
      </div>
      <div className="explorerControls" aria-label="Explorer group controls" role="group">
        <button
          type="button"
          disabled={!groups.length}
          onClick={() =>
            searching ? setSearchClosed(new Set()) : setExpanded(new Set(tree.groupIds))
          }
        >
          Expand all
        </button>
        <button
          type="button"
          disabled={!groups.length}
          onClick={() =>
            searching ? setSearchClosed(new Set(tree.groupIds)) : setExpanded(new Set())
          }
        >
          Collapse all
        </button>
      </div>
      <div
        ref={scrollRef}
        className="treeList explorerTree"
        aria-label="Project sources"
        role="region"
        tabIndex={0}
        onKeyDown={handleTreeKeyDown}
        onScroll={(e) => {
          setScrollTop(e.currentTarget.scrollTop);
          if (e.currentTarget.clientHeight > 0) setViewportHeight(e.currentTarget.clientHeight);
        }}
      >
        {useVirtual ? (
          <div style={{ height: flatNodes.length * ROW_HEIGHT, position: 'relative' }}>
            <ul
              style={{
                position: 'absolute',
                top: startIdx * ROW_HEIGHT,
                left: 0,
                right: 0,
              }}
            >
              {flatNodes.slice(startIdx, endIdx).map((node) => {
                if (node.kind === 'group') {
                  return (
                    <li
                      key={node.group.id}
                      style={{ height: ROW_HEIGHT, paddingLeft: node.level * 12 }}
                    >
                      <button
                        type="button"
                        className="explorerDisclosure"
                        data-level={node.level === 0 ? 'domain' : 'nested'}
                        aria-expanded={node.open}
                        onClick={() => setOpen(node.group.id)}
                      >
                        <ChevronRight size={13} aria-hidden="true" />
                        <span className="clip">{node.group.label}</span>
                      </button>
                    </li>
                  );
                }
                const isSel = selectedSet.has(node.entry.row.id);
                return (
                  <li
                    key={node.entry.row.id}
                    style={{ height: ROW_HEIGHT, paddingLeft: node.level * 12 }}
                  >
                    <button
                      type="button"
                      className={'clip explorerItem' + (isSel ? ' active' : '')}
                      title={node.entry.row.id}
                      aria-current={node.entry.row.id === selected || undefined}
                      aria-selected={isSel || undefined}
                      onClick={(e) => handleItemClick(node.entry.row.id, e)}
                    >
                      {node.entry.label}
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        ) : (
          <ul>
            {showSettings &&
              renderItem(settings, tree.changed.has(normalizePath(settings.row.file)))}
            {groups.map((group) => renderGroup(group, 0))}
          </ul>
        )}
        {!showSettings && !groups.length && (
          <p className="explorerEmpty" role="status">
            {searching ? 'No matching sources or objects.' : 'No project sources.'}
          </p>
        )}
      </div>
    </>
  );
}
