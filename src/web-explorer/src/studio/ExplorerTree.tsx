import { useEffect, useMemo, useState } from 'react';
import { ChevronRight, Search } from 'lucide-react';
import type { Row } from './model';
import './explorer.css';

type Props = {
  files: readonly string[];
  rows: readonly Row[];
  dirty: readonly string[];
  selected: string;
  query: string;
  onQueryChange: (q: string) => void;
  onPick: (id: string) => void;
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
    const domain: Domain = known ? first as keyof typeof domainNames : 'other';
    const domainGroup = roots.get(domain);
    let group: Group = domainGroup ?? makeGroup(
      'domain:' + domain, domain === 'other' ? 'Other sources' : domainNames[domain],
    );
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

function visible(group: Group, matches: (text: string) => boolean, parents = '', include = false): VisibleGroup | null {
  const context = [parents, group.label, group.path ?? ''].join(' ');
  const whole = include || matches(context);
  const items = whole ? group.items : group.items.filter(({row, label}) =>
    matches([context, row.id, label, row.data.name, row.data.title].join(' ')));
  const groups = [...group.groups.values()].flatMap((node) => visible(node, matches, context, whole) ?? []);
  return whole || items.length || groups.length ? { ...group, items, groups } : null;
}

export function ExplorerTree({ files, rows, dirty, selected, query, onQueryChange, onPick }: Props) {
  const tree = useMemo(() => makeExplorer(files, rows, dirty), [files, rows, dirty]);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [searchClosed, setSearchClosed] = useState<Set<string>>(() => new Set());
  const path = tree.paths.get(selected)?.join('\u0000') ?? '';
  useEffect(() => {
    if (path) setExpanded((old) => new Set([...old, ...path.split('\u0000')]));
  }, [path, selected]);
  const tokens = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const searching = tokens.length > 0;
  const matches = (text: string) => tokens.every((token) => text.toLowerCase().includes(token));
  const groups = tree.groups.flatMap((group) => visible(group, matches) ?? []);
  const settings = tree.settings;
  const showSettings = settings && matches([`Project settings`, settings.row.id, settings.row.file].join(' '));
  const setOpen = (id: string) => {
    const set = searching ? setSearchClosed : setExpanded;
    set((old) => {
      const updated = new Set(old);
      if (updated.has(id)) updated.delete(id);
      else updated.add(id);
      return updated;
    });
  };
  function renderItem(entry: Entry, settingsDirty = false) {
    const { row, label } = entry;
    const current = row.id === selected;
    return (
      <li key={row.id}>
        <button type="button" className={'clip explorerItem' + (current ? ' active' : '')}
          title={row.id} aria-current={current || undefined}
          aria-description={settingsDirty ? 'Unsaved changes' : undefined}
          onClick={() => onPick(row.id)}>
          {settingsDirty && <span className="explorerDirty" aria-hidden="true">● </span>}
          {label}
        </button>
      </li>
    );
  }
  function renderGroup(group: VisibleGroup, level: number) {
    const open = searching ? !searchClosed.has(group.id) : expanded.has(group.id);
    return (
      <li key={group.id}>
        <button type="button" className="explorerDisclosure"
          data-level={level === 0 ? 'domain' : 'nested'} aria-expanded={open}
          title={group.path ?? group.label} aria-description={group.changed ? 'Unsaved changes' : undefined}
          onClick={() => setOpen(group.id)}>
          <ChevronRight size={13} aria-hidden="true" />
          <span className="clip">{group.label}</span>
          {group.changed && <span className="explorerDirty" aria-hidden="true">●</span>}
        </button>
        {open && <ul>
          {group.groups.map((node) => renderGroup(node, level + 1))}
          {group.items.map((entry) => renderItem(entry))}
          {!group.groups.length && !group.items.length && <li className="explorerEmpty">No objects</li>}
        </ul>}
      </li>
    );
  }
  return (
    <>
      <div className="filter inline">
        <Search size={14} aria-hidden="true" />
        <input aria-label="Search" placeholder="Find an object" value={query} onChange={(event) => {
          setSearchClosed(new Set());
          onQueryChange(event.target.value);
        }} />
      </div>
      <div className="explorerControls" aria-label="Explorer group controls" role="group">
        <button type="button" disabled={!groups.length} onClick={() => searching
          ? setSearchClosed(new Set()) : setExpanded(new Set(tree.groupIds))}>Expand all</button>
        <button type="button" disabled={!groups.length} onClick={() => searching
          ? setSearchClosed(new Set(tree.groupIds)) : setExpanded(new Set())}>Collapse all</button>
      </div>
      <div className="treeList explorerTree" aria-label="Project sources" role="region">
        <ul>
          {showSettings && renderItem(settings, tree.changed.has(normalizePath(settings.row.file)))}
          {groups.map((group) => renderGroup(group, 0))}
        </ul>
        {!showSettings && !groups.length && <p className="explorerEmpty" role="status">
          {searching ? 'No matching sources or objects.' : 'No project sources.'}
        </p>}
      </div>
    </>
  );
}
