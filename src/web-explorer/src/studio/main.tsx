import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import {
  Activity,
  Check,
  CircleAlert,
  FileCode2,
  FileDiff,
  FolderOpen,
  Layers,
  PanelLeft,
  Pencil,
  Plus,
  Redo2,
  Save,
  Trash2,
  Undo2,
  X,
} from 'lucide-react';
import { ArchitectureOverview, ValidationCoverage } from './ArchitectureOverview';
import { ExplorerTree } from './ExplorerTree';
import { ResourceReports } from './ResourceReports';
import { ReleaseIntegrity } from './ReleaseIntegrity';
import { MigrationDetails } from './MigrationDetails';
import { ConnectionMatrix } from './ConnectionMatrix';
import { NetworkAnalysis } from './NetworkAnalysis';
import { BehaviorView } from '../components/BehaviorView';
import { SafetyView } from '../components/SafetyView';
import { FrameBitMatrix } from '../components/FrameBitMatrix';
import { CableEditor, type CableSeed } from './CableEditor';
import { NetworkBar, displayDefaults } from './NetworkBar';
import { PhysicalCanvas } from './PhysicalCanvas';
import { allNetworks, domains, projectNetwork } from './networkViews';
import { Canvas, storePosition } from './Canvas';
import { connect, diagram, disconnect, type Link } from './diagram';
import { Catalog, DesignBar, Release } from './Design';
import { Wizard, type Launch } from './Wizard';
import { Traceability } from './Traceability';
import { Welcome } from './Welcome';
import { Fields } from './Fields';
import {
  type Data,
  type Draft,
  type Reference,
  type Snapshot,
  type State,
  type View,
  label,
  newRow,
  palettes,
  singular,
  views,
} from './model';
import '../index.css';
import './studio.css';

const api = window.studio;
type Dialog = {
  title: string;
  body?: ReactNode;
  accept?: string;
  action?: () => void;
  discard?: () => void;
  rename?: string;
  closeLabel?: string;
};
function Logo() {
  return (
    <div className="brand inline">
      <img src="../../Arction_1.png" alt="" width={30} height={30} />
      Arction <b>Studio</b>
    </div>
  );
}
type ExternalStatus = {
  changed: boolean;
  revision: number;
  error?: string;
  files?: { path: string; kind: string }[];
};
type ExternalFile = {
  path: string;
  base: string | null;
  studio: string | null;
  disk: string | null;
  merged: string | null;
  conflict: boolean;
};
type ExternalReview = { revision: number; files: ExternalFile[] };
type Resolution = 'studio' | 'disk' | { text: string };

function ExternalChanges({
  review,
  close,
  merge,
  busy,
  error,
}: {
  review: ExternalReview;
  close: () => void;
  merge: (resolutions: Record<string, Resolution>) => void;
  busy: boolean;
  error: string;
}) {
  const [results, setResults] = useState<Record<string, Resolution>>({});
  return (
    <div className="shade">
      <div className="modal" role="dialog" aria-modal="true" aria-label="External project changes">
        <h2>Review external project changes</h2>
        {error && <p role="alert">{error}</p>}
        <p>Reload applies disk changes, keeps nonconflicting Studio edits and never writes to disk.</p>
        <section>
          {review.files.map((file) => (
            <details key={file.path} open={file.conflict || undefined}>
              <summary>{file.path} · {file.conflict ? 'Conflict' : 'Ready to reload'}</summary>
              {(['base', 'studio', 'disk', 'merged'] as const).map((side) => (
                <details key={side} open={file.conflict && side !== 'merged' ? true : undefined}>
                  <summary>{side}</summary>
                  <pre>{file[side] ?? '(file absent)'}</pre>
                </details>
              ))}
              {file.conflict && (
                <>
                  <label>
                    Resolution
                    <select
                      value={typeof results[file.path] === 'object' ? 'manual' : String(results[file.path] ?? '')}
                      onChange={(event) => {
                        const value = event.target.value;
                        const updated = { ...results };
                        if (value === 'manual') updated[file.path] = { text: file.studio ?? '' };
                        else if (value === 'studio' || value === 'disk') updated[file.path] = value;
                        else delete updated[file.path];
                        setResults(updated);
                      }}
                    >
                      <option value="">Choose a resolution</option>
                      <option value="studio">Keep Studio</option>
                      <option value="disk">Keep disk</option>
                      <option value="manual">Edit YAML manually</option>
                    </select>
                  </label>
                  {typeof results[file.path] === 'object' && (
                    <textarea
                      aria-label={`Merged YAML for ${file.path}`}
                      value={(results[file.path] as { text: string }).text}
                      onChange={(event) =>
                        setResults({ ...results, [file.path]: { text: event.target.value } })
                      }
                    />
                  )}
                </>
              )}
            </details>
          ))}
        </section>
        <footer className="inline">
          <button disabled={busy} onClick={close}>Later</button>
          <button
            disabled={busy || review.files.some((f) => f.conflict && !results[f.path])}
            onClick={() => merge(results)}
          >
            Reload and keep edits
          </button>
        </footer>
      </div>
    </div>
  );
}

function Studio() {
  const [external, setExternal] = useState<ExternalStatus>();
  const [externalReview, setExternalReview] = useState<ExternalReview>();
  const [launch, setLaunch] = useState<Launch>();
  const [delivery, setDelivery] = useState(false);
  const [cable, setCable] = useState<CableSeed>();
  const [filters, setFilters] = useState(allNetworks);
  const [display, setDisplay] = useState(displayDefaults);
  const [scope, setScope] = useState('');
  const [project, setProject] = useState<State>();
  const [view, setView] = useState<View>('Overview');
  const [variant, setVariant] = useState('');
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [selected, setSelected] = useState('');
  const [draft, setDraft] = useState<Draft>();
  const [child, setChild] = useState('');
  const [edge, setEdge] = useState<Link>();
  const [refs, setRefs] = useState<Reference[]>([]);
  const [query, setQuery] = useState('');
  const [container, setContainer] = useState('');
  const [dialog, setDialog] = useState<Dialog>();
  const [rename, setRename] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [panel, setPanel] = useState('Issues');
  const [expanded, setExpanded] = useState(false);
  const [status, setStatus] = useState('Ready');
  const form = useRef<HTMLFormElement>(null);
  const editing = project?.rows.find((r) => r.id === selected);
  const current: Draft | undefined = draft ?? editing;
  const nativeSchemaEarly = project?.rows[0]?.data.schema_version === '1.2';
  const nestedIds: string[] = editing
    ? (nativeSchemaEarly
        ? ['channels']
        : ['channels', 'connectors', 'wires', 'splices', 'inline_connectors']
      ).flatMap((key) =>
        (Array.isArray(editing.data[key]) ? editing.data[key] : [])
          .map((child: Data) => child?.id)
          .filter(Boolean),
      )
    : [];
  const modified = !!(draft || project?.dirty.length);
  const graphView = ['Matrix', 'Timing', 'Safety'].includes(view);
  const preview =
    variant ||
    project?.rows[0]?.data.default_variant ||
    Object.keys(project?.active ?? {})[0] ||
    '';
  const storage =
    'layout:' +
    JSON.stringify([
      project?.root,
      view,
      variant,
      ...(view === 'Functions' && scope ? [scope] : []),
    ]);
  const source = useMemo(() => {
    const rows = project?.rows ?? [];
    if (!variant) return rows;
    return rows.flatMap((r) => {
      const data = snapshot?.preview[r.id];
      return data ? [{ ...r, data }] : [];
    });
  }, [project, snapshot, variant]);
  const activeScope = source.some((r) => r.kind === 'functions' && r.id === scope) ? scope : '';
  const complete = useMemo(() => diagram(view, source, activeScope), [view, source, activeScope]);
  const physical = view === 'Topology';
  const networkView = physical || view === 'Network';
  const index = useMemo(() => domains(networkView ? source : []), [source, networkView]);
  const focusNetwork = useMemo(
    () => projectNetwork(complete, networkView ? source : [], physical, index, filters),
    [complete, source, networkView, physical, index, filters],
  );
  const projection = useMemo(() => focusNetwork(selected), [focusNetwork, selected]);
  const drawing = networkView ? projection.drawing : complete;
  const Surface = physical ? PhysicalCanvas : Canvas;
  useEffect(() => {
    api.dirty(modified);
    document.title =
      (modified ? '* ' : '') +
      (project?.rows[0]?.data.project_name ?? 'Welcome') +
      ' — Arction Studio';
  }, [modified, project]);
  useEffect(() => {
    let live = true;
    setSnapshot(undefined);
    if (project && (variant || graphView) && project.active[preview]) {
      api
        .request('project.getGraph', { variant: preview, version: project.version })
        .then((s) => {
          if (live) setSnapshot(s);
        })
        .catch((e) => {
          if (live) setError(e.message);
        });
    }
    return () => {
      live = false;
    };
  }, [project, variant, preview, graphView]);
  const projectRoot = project?.root;
  const projectVersion = project?.version;
  useEffect(() => {
    if (!projectRoot) {
      setExternal(undefined);
      setExternalReview(undefined);
      return;
    }
    let active = true;
    let inFlight = false;
    async function check() {
      if (inFlight) return;
      inFlight = true;
      try {
        const state = await api.request('project.externalStatus', {});
        if (active) setExternal(state.changed ? state : undefined);
      } catch {
        // A project may be closing or reopening; the next check retries.
      } finally {
        inFlight = false;
      }
    }
    const timer = window.setInterval(() => void check(), 1500);
    const onFocus = () => void check();
    const stopWatching = api.onExternalChange?.(onFocus);
    window.addEventListener('focus', onFocus);
    void check();
    return () => {
      active = false;
      window.clearInterval(timer);
      window.removeEventListener('focus', onFocus);
      stopWatching?.();
    };
  }, [projectRoot, projectVersion]);
  async function run(task: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await task();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  function select(id: string) {
    setDraft(undefined);
    setChild('');
    setEdge(undefined);
    setSelected(id);
    setRefs([]);
    setError('');
  }
  function guarded(action: () => void) {
    if (!draft) return action();
    setDialog({
      title: 'Discard unapplied properties?',
      accept: 'Discard',
      action: () => {
        setDraft(undefined);
        action();
      },
    });
  }
  function pick(id: string) {
    if (project?.rows.some((row) => row.id === id)) guarded(() => select(id));
  }
  async function request(method: string, p: Data = {}, base = project) {
    return api.request(method, { ...p, version: base?.version });
  }
  async function mutate(method: string, p: Data = {}, id = selected, base = project) {
    const state: State = { ...base, ...(await request(method, p, base)) };
    setProject(state);
    select(state.rows.some((r) => r.id === id) ? id : '');
    if (filters.network && !state.rows.some((r) => r.id === filters.network))
      setFilters(allNetworks);
    if (variant && !state.active[variant]) setVariant('');
    if (state.issues.length) {
      setExpanded(true);
      setPanel('Issues');
    }
    setStatus(
      method === 'project.save'
        ? 'Saved'
        : state.issues.length
          ? state.issues.length + ' findings'
          : 'Validation passed',
    );
    return state;
  }
  async function apply(): Promise<State | undefined> {
    if (!draft) return project;
    const id = draft.data.id ?? draft.data.failure_mode_id ?? draft.id;
    const operation = draft.create
      ? 'entity.create'
      : draft.relation
        ? 'relation.connect'
        : 'entity.update';
    const result = await mutate(operation, draft, id);
    if (draft.position) storePosition(storage, id, draft.position);
    return result;
  }
  function review(after?: () => void) {
    void run(async () => {
      const state = await apply();
      if (!state) return;
      if (!state.dirty.length) {
        after?.();
        return;
      }
      const { diff } = await request('project.diff', {}, state);
      const failures = state.issues.filter((i) => i.severity === 'ERROR');
      setDialog({
        title: 'Review changes · ' + state.dirty.length + ' files',
        body: (
          <>
            {failures.length > 0 && (
              <p className="warning">
                {failures.length} errors will remain visible after saving. Resolve them before
                release.
              </p>
            )}
            <pre>
              {diff.split('\n').map((line: string, i: number) => (
                <div
                  key={i}
                  className={line.startsWith('+') ? 'plus' : line.startsWith('-') ? 'minus' : ''}
                >
                  {line}
                </div>
              ))}
            </pre>
          </>
        ),
        accept: 'Save files',
        action: () =>
          void run(async () => {
            await mutate('project.save', {}, selected, state);
            after?.();
          }),
      });
    });
  }
  function leave(action: () => void) {
    if (!modified) return action();
    setDialog({
      title: 'Save your changes?',
      body: 'Unapplied properties and unsaved file changes will be lost if discarded.',
      accept: 'Review and save',
      action: () => review(action),
      discard: () =>
        void run(async () => {
          if (project?.dirty.length) await mutate('project.discard');
          select('');
          action();
        }),
    });
  }
  function open(folder: boolean | number | Data) {
    leave(
      () =>
        void run(async () => {
          const opened =
            typeof folder === 'object'
              ? await api.request('project.create', folder)
              : await api.request(
                  'project.open',
                  typeof folder === 'number' ? { recent: folder } : { folder },
                );
          if (!opened) return;
          setProject(opened);
          select('@project');
          setVariant('');
          setQuery('');
          setScope('');
          setLaunch(undefined);
          setDelivery(false);
          setFilters(allNetworks);
          setCable(undefined);
          setView(opened.rows[0]?.data.schema_version === '1.2' ? 'Overview' : 'Topology');
          setContainer('');
          setExpanded(!!opened.issues.length);
          setPanel('Issues');
          setStatus('Project opened');
        }),
    );
  }
  function history(method: string) {
    guarded(
      () =>
        void run(async () => {
          await mutate('history.' + method);
        }),
    );
  }
  function remove() {
    if (!project || !editing || selected === '@project' || variant || draft) return;
    if (child) {
      setError('Remove this item in the parent properties.');
      return;
    }
    void run(async () => {
      if (edge?.field != null) {
        const change = disconnect(edge);
        if (change)
          setDialog({
            title: 'Disconnect ' + edge.label + '?',
            body: edge.source + ' → ' + edge.target,
            accept: 'Disconnect',
            action: () =>
              void run(async () => {
                await mutate('relation.disconnect', change);
              }),
          });
        return;
      }
      const { references } = await request('entity.references', { id: selected });
      if (references.length) {
        setRefs(references);
        setPanel('References');
        setExpanded(true);
        setError('Disconnect incoming references before deleting ' + selected + '.');
        return;
      }
      setDialog({
        title: 'Delete ' + selected + '?',
        body: editing.file,
        accept: 'Delete',
        action: () =>
          void run(async () => {
            await mutate('entity.delete', { id: selected });
          }),
      });
    });
  }
  function showReferences(renaming = false, id = selected) {
    void run(async () => {
      const { references } = await request('entity.references', { id });
      setRefs(references);
      if (renaming) {
        setRename(id);
        setDialog({
          title: 'Rename identifier',
          rename: id,
          accept: 'Rename',
          body: (
            <>
              <p>Update {references.length} structured references in one operation.</p>
              {references.map((r: Reference, i: number) => (
                <p key={i}>
                  {r.file} · {r.path}
                </p>
              ))}
            </>
          ),
        });
      } else {
        setPanel('References');
        setExpanded(true);
      }
    });
  }
  const closeHandlerRef = useRef<() => void>(() => {});
  closeHandlerRef.current = () => {
    if (!busy) leave(api.exit);
  };
  useEffect(() => api.onClose(() => closeHandlerRef.current()), []);

  const keyHandlerRef = useRef<(e: KeyboardEvent) => void>(() => {});
  keyHandlerRef.current = (e: KeyboardEvent) => {
    if (busy || project?.recovery) return;
    if (delivery || launch || cable) {
      if (e.key === 'Escape') {
        setDelivery(false);
        setCable(undefined);
        setLaunch(undefined);
      }
      return;
    }
    if (externalReview) {
      if (e.key === 'Escape' && !busy) setExternalReview(undefined);
      return;
    }
    if (dialog) {
      if (e.key === 'Escape') setDialog(undefined);
      return;
    }
    const key = e.key.toLowerCase();
    const typing = (e.target as HTMLElement)?.matches('input,textarea,select');
    if (e.ctrlKey || e.metaKey) {
      if (key === 's' && project) {
        e.preventDefault();
        review();
      }
      if (key === 'o') {
        e.preventDefault();
        open(true);
      }
      if (!typing && key === 'z' && project?.undo) {
        e.preventDefault();
        history('undo');
      }
      if (!typing && key === 'y' && project?.redo) {
        e.preventDefault();
        history('redo');
      }
    }
    if (!typing && key === 'delete') remove();
  };
  useEffect(() => {
    const listener = (e: KeyboardEvent) => keyHandlerRef.current(e);
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  }, []);
  const modal = dialog && (
    <div className="shade">
      <div role="dialog" aria-modal="true" className="modal">
        <h2>{dialog.title}</h2>
        {dialog.rename && (
          <input
            autoFocus
            aria-label="New ID"
            value={rename}
            onChange={(e) => setRename(e.target.value)}
          />
        )}
        <section>{dialog.body}</section>
        <footer className="inline">
          {dialog.discard && (
            <button
              className="warning"
              onClick={() => {
                setDialog(undefined);
                dialog.discard?.();
              }}
            >
              Discard
            </button>
          )}
          <span />
          <button onClick={() => setDialog(undefined)}>{dialog.closeLabel ?? 'Cancel'}</button>
          {dialog.accept && (
            <button
              className="primary"
              onClick={() => {
                setDialog(undefined);
                if (dialog.rename)
                  void run(async () => {
                    await mutate(
                      'entity.rename',
                      { id: dialog.rename, new: rename },
                      dialog.rename === selected ? rename : selected,
                    );
                  });
                else dialog.action?.();
              }}
            >
              {dialog.accept}
            </button>
          )}
        </footer>
      </div>
    </div>
  );
  const notice = (
    <>
      {error && (
        <div className="notice inline">
          <CircleAlert size={18} />
          <span>{error}</span>
          <button onClick={() => setError('')}>
            <X size={15} />
          </button>
        </div>
      )}
      {busy && <div className="loading">Processing…</div>}
      {modal}
    </>
  );
  if (!project) return <Welcome busy={busy} error={error} open={open} logo={<Logo />} />;
  const containers = project.rows.filter((r) =>
    ['Interfaces', 'Functions'].includes(view)
      ? r.kind === 'functional_chains'
      : view === 'Harness' && r.kind === 'harnesses',
  );
  const analysis = snapshot?.graph;
  const nativeSchema = project?.rows[0]?.data.schema_version === '1.2';
  const legacySchema = ['1.0', '1.1'].includes(project?.rows[0]?.data.schema_version ?? '1.0');
  const resourceReport = project?.resources?.[preview];
  const editingMode = !variant;
  function enter(id: string) {
    guarded(() => {
      select(id);
      setScope(id);
    });
  }
  const designProps = {
    view,
    rows: source,
    traceIndex: project.trace_index?.[variant],
    selected,
    pick,
    scope: activeScope,
    enter,
    launch: editingMode ? (w: Launch) => guarded(() => setLaunch(w)) : undefined,
  };
  function create(kind: string, position?: { x: number; y: number }) {
    if (!project || !project.layers[kind]) return;
    guarded(() => {
      select('');
      setDraft({ ...newRow(project, kind), position });
    });
  }
  return (
    <main className="studio workspace">
      <header className="inline">
        <Logo />
        <div className="projectName clip" title={project.root}>
          {String(project.rows[0]?.data.project_name ?? 'Untitled')}
        </div>
        <button
          title="Start page"
          onClick={() =>
            leave(() => {
              void api.request('project.close', {}).catch(() => {});
              select('');
              setProject(undefined);
            })
          }
        >
          <Plus size={16} /> New
        </button>
        {external && (
          <button
            role="status"
            disabled={busy || Boolean(project.recovery)}
            title={external.error ?? external.files?.map((file) => file.kind + ': ' + file.path).join(', ')}
            onClick={() => {
              const openExternalReview = (applyDraftFirst: boolean) =>
                void run(async () => {
                  if (external.error) throw new Error(external.error);
                  const state = applyDraftFirst ? await apply() : project;
                  if (!state) return;
                  const review = await request(
                    'project.externalReview',
                    { revision: external.revision },
                    state,
                  );
                  setExternalReview(review);
                });
              if (draft) {
                setDialog({
                  title: 'Un-applied form edits',
                  body:
                    'You have un-applied changes in the property editor. Review external changes ' +
                    'without overwriting your form draft, or discard the form draft first.',
                  accept: 'Review without applying draft',
                  action: () => openExternalReview(false),
                  discard: () => {
                    setDraft(undefined);
                    openExternalReview(false);
                  },
                });
                return;
              }
              openExternalReview(false);
            }}
          >
            External changes · Review{external.files ? ` (${external.files.length})` : ''}
          </button>
        )}
        <button title="Open project folder (Ctrl+O)" onClick={() => open(true)}>
          <FolderOpen size={16} />
          Open
        </button>
        <button title="Open arction.yaml" onClick={() => open(false)}>
          <FileCode2 size={16} />
        </button>
        <button title="Undo (Ctrl+Z)" disabled={!project.undo} onClick={() => history('undo')}>
          <Undo2 size={16} />
        </button>
        <button title="Redo (Ctrl+Y)" disabled={!project.redo} onClick={() => history('redo')}>
          <Redo2 size={16} />
        </button>
        <button
          onClick={() =>
            void run(async () => {
              const state = await apply();
              if (state) {
                await mutate('project.validate', {}, selected, state);
                setPanel('Validation');
                setExpanded(true);
              }
            })
          }
        >
          <Activity size={16} />
          Validate
        </button>
        {legacySchema && (
          <button
            disabled={modified || !!external || !!project.recovery}
            onClick={() => void run(async () => {
              const plan = await request('project.migrationPreview');
              setDialog({
                title: 'Review schema upgrade',
                body: <MigrationDetails plan={plan} />,
                accept: 'Back up and upgrade',
                action: () => void run(async () => {
                  const result = await request('project.migrate', { confirmed: true });
                  setProject(result.state);
                  setVariant('');
                  select('@project');
                  setView('Overview');
                  setDialog({ title: 'Schema 1.2 upgrade complete', closeLabel: 'Done',
                    body: 'Original project and electrical archive saved in ' + result.backup });
                }),
              });
            })}
          >Upgrade schema</button>
        )}
        <button
          disabled={!!external}
          onClick={() => {
            if (modified) {
              review(() => setDelivery(true));
            } else {
              void run(async () => {
                await mutate('project.validate');
                setDelivery(true);
              });
            }
          }}
        >
          Release
        </button>
        <select
          aria-label="Variant preview"
          value={variant}
          onChange={(e) => {
            const v = e.target.value;
            guarded(() => {
              select('');
              setVariant(v);
              setFilters(allNetworks);
            });
          }}
        >
          <option value="">All variants · Edit source</option>
          {Object.keys(project.active)
            .filter(Boolean)
            .map((v) => (
              <option key={v} value={v}>
                Preview · {v}
              </option>
            ))}
        </select>
        <button
          className="primary"
          disabled={!modified}
          title="Review and save (Ctrl+S)"
          onClick={() => review()}
        >
          <Save size={16} />
          Save{modified ? ' *' : ''}
        </button>
      </header>
      <aside className="tree">
        <h3>
          <PanelLeft size={15} />
          Explorer
        </h3>
        <ExplorerTree
          key={project.root}
          files={project.files}
          rows={project.rows}
          dirty={project.dirty}
          selected={selected}
          query={query}
          onQueryChange={setQuery}
          onPick={pick}
        />
        {editingMode && (
          <div className="toolbox">
            <h3>
              <Layers size={15} />
              Toolbox
            </h3>
            <div className="tools">
              {palettes[view]?.map((kind) => (
                <button
                  key={kind}
                  draggable
                  onDragStart={(e) => {
                    e.dataTransfer.effectAllowed = 'copy';
                    e.dataTransfer.setData('application/arction', kind);
                  }}
                  onClick={() => create(kind)}
                >
                  <Plus size={13} />
                  {singular[kind]}
                </button>
              ))}
            </div>
            <select aria-label="Add object" value="" onChange={(e) => create(e.target.value)}>
              <option disabled value="">
                Add any object…
              </option>
              {Object.keys(project.layers)
                .sort()
                .map((k) => (
                  <option value={k} key={k}>
                    {label(k)}
                  </option>
                ))}
            </select>
          </div>
        )}
      </aside>
      <section className="center">
        <nav>
          {views.filter((v) => !nativeSchema || !['Pinout', 'Harness'].includes(v)).map((v) => (
            <button
              className={view === v ? 'active' : ''}
              key={v}
              onClick={() =>
                guarded(() => {
                  if (!['Topology', 'Network'].includes(v)) setFilters(allNetworks);
                  setView(v);
                  setChild('');
                  setEdge(undefined);
                  setContainer('');
                })
              }
            >
              {v === 'Topology' ? 'Physical Topology' : v === 'Network' ? 'Logical Network' : v}
            </button>
          ))}
        </nav>
        <DesignBar {...designProps} />
        {networkView && (
          <NetworkBar
            {...{ physical, filters, display, setDisplay, projection, selected, pick }}
            map={index}
            setFilters={(next) =>
              guarded(() => {
                setFilters(next);
                select(next.network);
              })
            }
            connect={
              physical && editingMode
                ? () =>
                    guarded(() =>
                      setCable({ a: { ecu: editing?.kind === 'ecus' ? editing.id : '' } }),
                    )
                : undefined
            }
            jump={(row, link) =>
              guarded(() => {
                const keepEcu =
                  editing?.kind === 'ecus' &&
                  (!row || index.get(row.id)?.members.includes(selected));
                const next = keepEcu
                  ? selected
                  : (row?.id ?? (projection.related.length ? selected : ''));
                setFilters({ protocol: '', network: row?.id ?? '' });
                select(link ?? next);
                setView(physical ? 'Network' : 'Topology');
              })
            }
          />
        )}
        {editingMode && ['Interfaces', 'Harness'].includes(view) && (
          <div className="destination inline">
            Add connections to
            <select value={container} onChange={(e) => setContainer(e.target.value)}>
              <option value="">New {view === 'Interfaces' ? 'chain' : 'harness'}</option>
              {containers.map((c) => (
                <option key={c.id}>{c.id}</option>
              ))}
            </select>
          </div>
        )}
        <div className="stage">
          {view === 'Overview' ? (
            <ArchitectureOverview
              rows={source}
              project={project.rows[0]?.data.project_name}
              schema={project.rows[0]?.data.schema_version}
              variant={preview}
              architectureScope={project.rows[0]?.data.architecture_scope}
              coverage={project.coverage}
              release_blockers={project.release_blockers}
              onNavigate={(next) => guarded(() => setView(next))}
              onSelect={pick}
            />
          ) : view === 'Network Analysis' ? (
            <NetworkAnalysis report={project.network_analysis?.[preview]}
              onTopology={(ref) => guarded(() => { setView('Topology'); select(ref); })} />
          ) : nativeSchema && (view === 'Power' || view === 'Hardware I/O') ? (
            resourceReport ? (
              <ResourceReports
                key={`${preview}:${view}`}
                report={resourceReport}
                variant={preview}
                section={view === 'Power' ? 'power' : 'hardware_io'}
                existingIds={project.rows.map((row) => row.id)}
                onApply={draft || external ? undefined : async (rows) => {
                  await mutate('project.batch', { rows }, rows[0]?.data.id);
                }}
              />
            ) : (
              <div className="architectureOverview">
                <h2>{view === 'Power' ? 'Power architecture' : 'Hardware I/O'}</h2>
                <p>Resource analysis is blocked until project validation errors are resolved.</p>
              </div>
            )
          ) : view === 'Requirements' || view === 'Variants' ? (
            <Catalog {...designProps} />
          ) : view === 'Traceability' ? (
            <Traceability
              rows={source}
              selected={selected}
              pick={pick}
              traceIndex={project.trace_index?.[preview] ?? project.trace_index?.['']}
              nativeSchema={nativeSchema}
            />
          ) : !graphView ? (
            <Surface
              diagram={drawing}
              {...display}
              highlight={networkView ? projection.highlight : []}
              errors={project.issues
                .filter((i) => i.severity === 'ERROR' && i.id)
                .map((i) => i.id!)}
              {...{ view, selected, storage, create, enter }}
              pick={(id, part) =>
                guarded(() => {
                  select(id);
                  if (part !== id) {
                    setChild(part);
                    requestAnimationFrame(() =>
                      form.current
                        ?.querySelectorAll('details.nested')
                        .forEach((d) => d.setAttribute('open', '')),
                    );
                  }
                })
              }
              readOnly={!editingMode}
              edge={(e) =>
                guarded(() => {
                  select(e.owner.id);
                  setEdge(e);
                })
              }
              link={(a, b) =>
                guarded(() => {
                  try {
                    if (physical && a.owner.kind === 'ecus' && b.owner.kind === 'ecus') {
                      setCable({
                        a: {
                          ecu: a.owner.id,
                          port: a.kind === 'ethernet_port' ? a.value.name : '',
                        },
                        b: {
                          ecu: b.owner.id,
                          port: b.kind === 'ethernet_port' ? b.value.name : '',
                        },
                      });
                      return;
                    }
                    const relation = connect(
                      project,
                      view,
                      a,
                      b,
                      containers.find((c) => c.id === container),
                    );
                    select(relation.id);
                    setDraft(relation);
                    requestAnimationFrame(() => {
                      const list = form.current?.querySelectorAll('details.nested');
                      list?.forEach((d) => d.setAttribute('open', ''));
                      form.current?.querySelector('.fields')?.scrollTo(0, 0);
                    });
                  } catch (e) {
                    setError(String(e));
                  }
                })
              }
            />
          ) : !analysis ? (
            <div className="empty">
              {project.active[preview]
                ? 'Loading preview…'
                : 'Resolve validation errors to see analysis'}
            </div>
          ) : (
            <div className="analysis">
              <p>Analysis · {preview || 'Full architecture'}</p>
              {view === 'Matrix' ? (
                <>
                <ConnectionMatrix rows={source} />
                <FrameBitMatrix
                  frames={analysis.viewpoints.network.frames}
                  selectedEntityId={selected}
                  selectedBusId={null}
                  onSelectEntity={pick}
                />
                </>
              ) : view === 'Timing' ? (
                <BehaviorView
                  snapshotId={storage + project.version}
                  payload={analysis}
                  onJumpToEntity={pick}
                />
              ) : (
                <SafetyView
                  snapshotId={storage + project.version}
                  payload={analysis}
                  onHighlightImpact={pick}
                />
              )}
            </div>
          )}
        </div>
        <div className="bottom">
          <div className="inline">
            {['Issues', 'Changes', 'References', 'Validation'].map((name, i) => (
              <button
                key={name}
                disabled={i === 2 && (!editing || selected === '@project')}
                className={expanded && panel === name ? 'active' : ''}
                onClick={() => {
                  if (name === 'References' && (!expanded || panel !== name)) {
                    showReferences();
                    return;
                  }
                  setExpanded(panel !== name || !expanded);
                  setPanel(name);
                }}
              >
                {name} {[project.issues.length, project.dirty.length, ''][i]}
              </button>
            ))}
            <span />
            <button disabled={!modified} onClick={() => review()}>
              <FileDiff size={15} />
              Review diff
            </button>
          </div>
          {expanded && (
            <div className="results">
              {panel === 'Validation' ? (
                <ValidationCoverage coverage={project.coverage}
                  release_blockers={project.release_blockers} onSelect={pick} />
              ) : panel === 'Issues'
                ? project.issues.length
                  ? project.issues.map((f, i) => (
                      <button
                        key={i}
                        title={[f.file, f.line].filter(Boolean).join(':')}
                        onClick={() =>
                          guarded(() => {
                            const row =
                              project.rows.find((r) => r.id === f.id) ??
                              project.rows.find((r) => r.file === f.file);
                            if (!row) return;
                            select(row.id);
                            requestAnimationFrame(() => {
                              const field = form.current?.querySelector<HTMLElement>(
                                '[data-field="' + CSS.escape(f.field ?? '') + '"]',
                              );
                              if (!field) return;
                              let details = field.closest('details');
                              while (details) {
                                details.open = true;
                                details = details.parentElement?.closest('details') ?? null;
                              }
                              field.scrollIntoView({ block: 'center' });
                              field
                                .querySelector<HTMLElement>('input, select, textarea, button')
                                ?.focus();
                            });
                          })
                        }
                      >
                        <b className={f.severity === 'ERROR' ? 'warning' : ''}>
                          {f.severity} · {f.code}
                        </b>{' '}
                        {f.variant} {f.message} {f.hint}
                      </button>
                    ))
                  : 'No findings'
                : panel === 'Changes'
                  ? project.dirty.join(' · ') || 'No changes'
                  : refs.length
                    ? refs.map((r, i) => (
                        <button key={i} onClick={() => pick(r.id)}>
                          {r.id} · {r.file} · {r.path}
                        </button>
                      ))
                    : 'No incoming references'}
            </div>
          )}
        </div>
      </section>
      <aside className="inspector">
        <h3 className="inline">
          {draft?.create ? 'New object' : draft?.relation ? 'Connect' : 'Properties'}
          <span />
          {editingMode && editing && selected !== '@project' && !child && !draft && (
            <>
              {!selected.startsWith('@draft:') && (
                <button title="Rename ID" onClick={() => showReferences(true)}>
                  <Pencil size={14} />
                </button>
              )}
              <button title={edge ? 'Disconnect' : 'Delete'} onClick={remove}>
                <Trash2 size={14} />
              </button>
            </>
          )}
        </h3>
        {current ? (
          <form
            noValidate
            ref={form}
            onSubmit={(e) => {
              e.preventDefault();
              void run(async () => {
                await apply();
              });
            }}
          >
            <div className="summary">
              <b>{singular[current.kind] ?? label(current.kind)}</b>
              {child && <small>Editing parent of {child}</small>}
              <small>{current.file}</small>
              {edge && <small>Connection · {edge.label}</small>}
              <small>
                {variant
                  ? 'Preview only · source properties'
                  : 'Applies to · ' +
                    (current.create || selected === '@project'
                      ? 'shared source'
                      : Object.entries(project.active)
                          .filter(([, ids]) => ids.includes(selected))
                          .map(([v]) => v)
                          .join(', ') || 'full project')}
              </small>
              {editingMode && nestedIds.length > 0 && !draft && (
                <select
                  aria-label="Rename child ID"
                  value=""
                  onChange={(e) => showReferences(true, e.target.value)}
                >
                  <option value="" disabled>
                    Rename child ID…
                  </option>
                  {nestedIds.map((id) => (
                    <option key={id}>{id}</option>
                  ))}
                </select>
              )}
            </div>
            <fieldset
              key={JSON.stringify([
                project.root,
                current.kind,
                current.id,
                project.version,
                current.relation,
              ])}
              disabled={!editingMode}
              className="fields"
            >
              <Fields project={project} draft={current} change={setDraft} />
            </fieldset>
            {draft && (
              <div className="actions inline">
                <button type="button" onClick={() => setDraft(undefined)}>
                  Cancel
                </button>
                <span />
                <button className="primary" type="submit">
                  <Check size={14} />
                  Apply
                </button>
              </div>
            )}
          </form>
        ) : (
          <div className="hint">Select a node, connection or file to inspect its properties.</div>
        )}
      </aside>
      <footer className="status inline">
        <span>{status}</span>
        {drawing.nodes.length} nodes · {drawing.edges.length} connections{' '}
        <b>{variant ? 'PREVIEW' : 'SOURCE'}</b>
      </footer>
      {cable && (
        <CableEditor
          project={project}
          seed={cable}
          cancel={() => setCable(undefined)}
          apply={(rows) =>
            void run(async () => {
              await mutate('project.batch', { rows }, rows[0]?.data.id);
              setFilters(allNetworks);
              setCable(undefined);
            })
          }
        />
      )}
      {launch && (
        <Wizard
          project={project}
          launch={launch}
          cancel={() => setLaunch(undefined)}
          apply={(rows) =>
            void run(async () => {
              const state = await mutate('project.batch', { rows }, rows[0]?.data.id);
              if (launch.stage === 'Topology') {
                select('');
                setFilters(allNetworks);
              }
              if (launch.stage === 'Functions') {
                setView('Functions');
                setScope(rows[0]?.data.parent_ref || '');
              }
              setLaunch(undefined);
              if (!state.issues.length) setExpanded(false);
            })
          }
        />
      )}
      {externalReview && (
        <ExternalChanges
          key={externalReview.revision}
          review={externalReview}
          close={() => setExternalReview(undefined)}
          busy={busy}
          error={error}
          merge={(resolutions) => void run(async () => {
            await mutate('project.externalApply', { revision: externalReview.revision, resolutions });
            setExternal(undefined);
            setExternalReview(undefined);
          })}
        />
      )}
      {delivery && (
        <Release
          project={project}
          close={() => setDelivery(false)}
          publish={(variants) =>
            void run(async () => {
              const result = await request('project.release', { variants });
              if (result) {
                setDelivery(false);
                setDialog({
                  title: 'Release complete',
                  closeLabel: 'Done',
                  body: <ReleaseIntegrity path={result.path} verify={() => request('project.verifyRelease')} />,
                });
              }
            })
          }
        />
      )}
      {project.recovery && (
        <div className="shade">
          <div className="modal" role="dialog" aria-modal="true">
            <h2>Unsaved workspace found</h2>
            <p>
              {project.recovery === 'conflict'
                ? 'The project has changed on disk. Keep the recovery copy and go back, or discard it to use the current files.'
                : 'Restore your last applied edits or discard the local snapshot and use the saved project.'}
            </p>
            <footer className="inline">
              <button onClick={() => setProject(undefined)}>Back</button>
              <span />
              <button
                className="warning"
                onClick={() =>
                  void run(async () => {
                    await mutate('project.discard');
                  })
                }
              >
                Discard recovery
              </button>
              {project.recovery === 'available' && (
                <button
                  className="primary"
                  onClick={() =>
                    void run(async () => {
                      await mutate('project.restore');
                    })
                  }
                >
                  Restore edits
                </button>
              )}
            </footer>
          </div>
        </div>
      )}
      {notice}
    </main>
  );
}

createRoot(document.getElementById('root')!).render(<Studio />);
