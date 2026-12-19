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
import {
  ExternalChanges,
  type ExternalMergePayload,
  type ExternalReview,
  type ExternalStatus,
} from './ExternalSyncModal';
import { ReqifModal } from './ReqifModal';
import { ExplorerTree } from './ExplorerTree';
import { ResourceReports } from './ResourceReports';
import { ReleaseIntegrity } from './ReleaseIntegrity';
import { MigrationDetails } from './MigrationDetails';
import { ConnectionMatrix } from './ConnectionMatrix';
import { NetworkAnalysis } from './NetworkAnalysis';
import { NetworkStageEditor } from './NetworkStageEditor';
import { Diagnostics, inScope, type NavigateIssue, type PreviewFixHandler } from './diagnostics';
import { BehaviorView } from '../components/BehaviorView';
import { SafetyView } from '../components/SafetyView';
import { FrameBitMatrix, type FrameSignalEditPatch } from '../components/FrameBitMatrix';
import {
  MAX_SUPPORTED_SCHEMA_VERSION,
  isNativeArchitectureSchema,
  isSchema14,
} from '../lib/schemaVersion';
import { FunctionFilterBar, type FunctionFilterDepth } from '../components/FunctionFilterBar';
import { AlternativesView } from './AlternativesView';
import { CommAdvancedView } from './CommAdvancedView';
import { CybersecurityView } from './CybersecurityView';
import { DiagnosticsView } from './DiagnosticsView';
import { NetworkTopologyActionsModal } from './NetworkTopologyActionsModal';
import { BatchE2EModal } from './BatchE2EModal';
import { LinSchedulePanel } from './LinSchedulePanel';
import { GatewayRoutingMatrix } from './GatewayRoutingMatrix';
import { ExchangeModal } from './ExchangeModal';
import { BaselineCompareModal } from './BaselineCompareModal';
import { CableEditor, type CableSeed } from './CableEditor';
import { NetworkBar, displayDefaults } from './NetworkBar';
import { PhysicalCanvas } from './PhysicalCanvas';
import { allNetworks, domains, projectNetwork } from './networkViews';
import { VariantsView } from './VariantsView';
import { useArchitectureReview, useRelatedObjects, destinationFor } from './architectureReview';
import { FocusActions, FocusBar, RelatedObjectsPanel, focusDiagram, useFocusMode } from '../components/FunctionFocus';
import { Canvas, layoutStorage, storePosition } from './Canvas';
import { connect, diagram, disconnect, type Link } from './diagram';
import { Catalog, DesignBar, Release } from './Design';
import { Wizard, type Launch } from './Wizard';
import { Traceability } from './Traceability';
import { Welcome } from './Welcome';
import { Fields, managedFields } from './Fields';
import { CategorizedInspector, type InspectorTab } from './CategorizedInspector';
import { CommandPalette, type PaletteCommand } from './CommandPalette';
import { EngineeringMatrices } from './EngineeringMatrices';
import { DEFAULT_SHORTCUTS, type ShortcutBinding, matchShortcutAction } from './shortcuts';
import { uniqueId } from './ids';
import {
  type Data,
  type Draft,
  type Reference,
  type Row,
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

function Studio() {
  const [external, setExternal] = useState<ExternalStatus>();
  const [externalReview, setExternalReview] = useState<ExternalReview>();
  const [launch, setLaunch] = useState<Launch>();
  const [delivery, setDelivery] = useState(false);
  const [editStages, setEditStages] = useState(false);
  const [topoOpsOpen, setTopoOpsOpen] = useState(false);
  const [batchE2EFrames, setBatchE2EFrames] = useState<string[] | null>(null);
  const [exchangeOpen, setExchangeOpen] = useState(false);
  const [reqifOpen, setReqifOpen] = useState(false);
  const [compareBaselinesOpen, setCompareBaselinesOpen] = useState(false);
  const [cable, setCable] = useState<CableSeed>();
  const [filters, setFilters] = useState(allNetworks);
  const [display, setDisplay] = useState(displayDefaults);
  const [scope, setScope] = useState('');
  const [project, setProject] = useState<State>();
  const [view, setView] = useState<View>('Overview');
  const [variant, setVariant] = useState('');
  const [snapshot, setSnapshot] = useState<Snapshot & { key: string; revision: number }>();
  const [selected, setSelected] = useState('');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('General');
  const [focusField, setFocusField] = useState<string>();
  const [paletteMode, setPaletteMode] = useState<'commands' | 'jump' | 'shortcuts' | null>(null);
  const [shortcuts, setShortcuts] = useState<ShortcutBinding[]>(() =>
    DEFAULT_SHORTCUTS.map((s) => ({ ...s })),
  );
  const [validationProgress, setValidationProgress] = useState<{
    version: number;
    stage: string;
    percent: number;
  } | null>(null);
  const [recoveryPreview, setRecoveryPreview] = useState<{
    files: string[];
    added: { id: string; kind: string; name: string }[];
    modified: { id: string; kind: string; name: string; changes: { field: string; before: unknown; after: unknown }[] }[];
    deleted: { id: string; kind: string; name: string }[];
  } | null>(null);
  const navHistory = useRef<
    { view: View; selected: string; filters: typeof allNetworks; scope: string }[]
  >([]);
  const navCursor = useRef(-1);
  const lastFocusedBeforeModal = useRef<HTMLElement | null>(null);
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
  const selectedRows = useMemo(() => {
    if (!project) return [];
    const ids = selectedIds.length > 1 ? selectedIds : selected ? [selected] : [];
    return ids.flatMap((id) => {
      const found = project.rows.find((r) => r.id === id);
      return found ? [found] : [];
    });
  }, [project, selected, selectedIds]);
  const archivedKind = editing && editing.kind !== 'project' && !project?.layers[editing.kind];
  const projectVersionRef = useRef(0);
  projectVersionRef.current = project?.version ?? 0;

  // Subscribe to revision-tagged backend validation events (VAL04)
  useEffect(() => {
    if (!api.onEvent) return;
    return api.onEvent(({ event, params }) => {
      if (event === 'validation.progress') {
        const ver = Number(params.version ?? 0);
        if (ver < projectVersionRef.current) return;
        const stage = String(params.stage ?? '');
        if (stage === 'complete' || stage === 'cancelled') {
          setValidationProgress(null);
        } else {
          setValidationProgress({
            version: ver,
            stage,
            percent: Number(params.percent ?? 0),
          });
        }
      } else if (event === 'validation.updated') {
        const ver = Number(params.version ?? 0);
        if (ver < projectVersionRef.current) return;
        setValidationProgress(null);
        if (params.state && typeof params.state === 'object') {
          setProject((prev) => (prev ? { ...prev, ...(params.state as Partial<State>) } : prev));
          setStatus(`Validation complete · v${ver}`);
        }
      }
    });
  }, []);

  // Load object-level crash recovery preview whenever recovery is detected (PERF02-AC2)
  useEffect(() => {
    if (!project?.recovery) {
      setRecoveryPreview(null);
      return;
    }
    let active = true;
    api
      .request('project.recoveryPreview', { version: project.version })
      .then((res) => {
        if (active) setRecoveryPreview(res);
      })
      .catch(() => {
        if (active) setRecoveryPreview(null);
      });
    return () => {
      active = false;
    };
  }, [project?.recovery, project?.version]);

  // Sync current selection to secondary Electron pop-out inspector window (UX03-AC3)
  useEffect(() => {
    if (!project || !api.syncPopout) return;
    api.syncPopout({
      project,
      selectedRows,
      readOnly: Boolean(project.read_only || variant),
      activeTab: inspectorTab,
    });
  }, [project, selectedRows, variant, inspectorTab]);

  useEffect(() => {
    if (!api.onPopoutCommit) return;
    return api.onPopoutCommit((payload) => {
      if (payload?.rows && Array.isArray(payload.rows)) {
        void run(async () => {
          await batchCommitRows(payload.rows as Row[], Number(payload.version));
        });
      } else if (payload?.row) {
        void run(async () => {
          await autoCommitRow(payload.row as Row, Number(payload.version));
        });
      }
    });
  }, [project, variant]);
  const nativeSchemaEarly = isNativeArchitectureSchema(project?.rows[0]?.data.schema_version);
  const modified = !!(draft || project?.dirty.length);
  const graphView = ['Matrix', 'Timing', 'Safety'].includes(view);
  const preview =
    variant ||
    project?.rows[0]?.data.default_variant ||
    Object.keys(project?.active ?? {})[0] ||
    '';
  const snapshotKey = JSON.stringify([project?.root, preview]);
  const refreshing = project?.validation_status === 'pending' || snapshot?.revision !== project?.version;
  const source = useMemo(() => {
    const rows = project?.rows ?? [];
    if (!variant) return rows;
    return rows.flatMap((r) => {
      const data = snapshot?.key === snapshotKey ? snapshot.preview[r.id] : undefined;
      return data ? [{ ...r, data }] : [];
    });
  }, [project, snapshot, variant, snapshotKey]);
  const activeScope = source.some((r) => r.kind === 'functions' && r.id === scope) ? scope : '';
  const reviewData = useArchitectureReview(project, view, variant);
  const [requirementFilter, setRequirementFilter] = useState('all');
  const [directOnly, setDirectOnly] = useState(false);
  const [focusId, setFocusId] = useState('');
  const [focusDepth, setFocusDepth] = useState<FunctionFilterDepth>('all');
  const [followSelection, setFollowSelection] = useState(false);
  const [relatedId, setRelatedId] = useState('');
  const { enter: captureFocus, exit: restoreFocus } = useFocusMode<{
    view: View; filters: typeof filters; query: string; selected: string; scope: string;
    display: typeof display; variant: string; container: string; panel: string;
    requirementFilter: string; directOnly: boolean;
  }>();
  const focused = useRelatedObjects(project, preview, focusId);
  const separate = useRelatedObjects(project, preview, relatedId !== focusId ? relatedId : '');
  const related = relatedId === focusId ? focused : separate;
  const primaryFunctionFilterViews: readonly View[] = ['Functions', 'Interfaces', 'Network'];
  const secondaryFunctionFilterViews: readonly View[] = ['Deployment', 'Topology'];
  const functionFilterViews: readonly View[] = [
    ...primaryFunctionFilterViews,
    ...secondaryFunctionFilterViews,
  ];
  const showFunctionFilter =
    primaryFunctionFilterViews.includes(view) ||
    (Boolean(focusId) && secondaryFunctionFilterViews.includes(view));
  const functionFilterOptions = useMemo(
    () =>
      source
        .filter((r) => r.kind === 'functions' || r.kind === 'functional_chains')
        .map((r) => ({
          id: r.id,
          name: String(r.data.name || r.id),
          kind: (r.kind === 'functions' ? 'function' : 'chain') as 'function' | 'chain',
        }))
        .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)),
    [source],
  );
  const complete = useMemo(
    () => diagram(view, source, activeScope, !!focusId && view === 'Functions'),
    [view, source, activeScope, focusId],
  );
  const physical = view === 'Topology';
  const networkView = physical || view === 'Network';
  const index = useMemo(() => domains(networkView ? source : [], nativeSchemaEarly),
    [source, networkView, nativeSchemaEarly]);
  const focusNetwork = useMemo(
    () => projectNetwork(complete, networkView ? source : [], physical, index, filters),
    [complete, source, networkView, physical, index, filters],
  );
  const projection = useMemo(() => focusNetwork(selected), [focusNetwork, selected]);
  const focusedCanvas = !!focusId && functionFilterViews.includes(view);
  const focusAllowedIds = useMemo(() => {
    if (!focused.model) return null;
    if (focusDepth === 'direct') {
      return new Set([focused.model.entityId, ...focused.model.groups.direct.map((i) => i.id)]);
    }
    return new Set(focused.highlight);
  }, [focused.model, focused.highlight, focusDepth]);
  const baseDrawing = networkView ? projection.drawing : complete;
  const storage =
    layoutStorage(project?.root, view, variant, activeScope) +
    (focusedCanvas
      ? `:focus:${focusId}:${focusDepth}:${filters.protocol}:${filters.network}`
      : '');
  const drawing = useMemo(() => {
    if (!focusedCanvas || !focusAllowedIds) return baseDrawing;
    return focusDiagram(baseDrawing, focusAllowedIds);
  }, [baseDrawing, focusedCanvas, focusAllowedIds]);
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
    if (!project || !(variant || graphView) || !project.active[preview]) {
      setSnapshot(undefined);
    } else if (!busy && project.validation_status !== 'pending') {
      // Undo/redo can supersede an in-flight validation and its graph request.
      // Resume reads only once the command has installed the new revision.
      api
        .request('project.getGraph', { variant: preview, version: project.version })
        .then((s) => {
          if (live) setSnapshot({ ...s, key: snapshotKey, revision: project.version });
        })
        .catch((e) => {
          if (live) { setSnapshot(undefined); setError(e.message); }
        });
    }
    return () => {
      live = false;
    };
  }, [project, variant, preview, graphView, snapshotKey, busy]);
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
  function pushNavHistory(nextView: View, nextSelected: string, nextFilters = filters, nextScope = scope) {
    const entry = { view: nextView, selected: nextSelected, filters: nextFilters, scope: nextScope };
    const head = navHistory.current[navCursor.current];
    if (
      head &&
      head.view === entry.view &&
      head.selected === entry.selected &&
      head.scope === entry.scope &&
      head.filters.network === entry.filters.network
    ) {
      return;
    }
    navHistory.current = navHistory.current.slice(0, navCursor.current + 1);
    navHistory.current.push(entry);
    if (navHistory.current.length > 50) navHistory.current.shift();
    navCursor.current = navHistory.current.length - 1;
  }

  function navigateHistory(delta: -1 | 1) {
    const targetIdx = navCursor.current + delta;
    if (targetIdx < 0 || targetIdx >= navHistory.current.length) return;
    navCursor.current = targetIdx;
    const entry = navHistory.current[targetIdx]!;
    setDraft(undefined);
    setView(entry.view);
    setFilters(entry.filters);
    setScope(entry.scope);
    setSelected(entry.selected);
    setSelectedIds(entry.selected ? [entry.selected] : []);
  }

  function select(id: string, recordNav = true) {
    setDraft(undefined);
    setChild('');
    setEdge(undefined);
    setSelected(id);
    setSelectedIds(id ? [id] : []);
    setFocusField(undefined);
    setRefs([]);
    setError('');
    if (recordNav && id) pushNavHistory(view, id);
  }

  function selectMultiple(ids: string[]) {
    setDraft(undefined);
    setChild('');
    setEdge(undefined);
    setSelectedIds(ids);
    setSelected(ids[0] ?? '');
    setFocusField(undefined);
    setError('');
  }

  useEffect(() => {
    if (!followSelection || !selected) return;
    const hit = source.find(
      (r) => r.id === selected && (r.kind === 'functions' || r.kind === 'functional_chains'),
    );
    if (hit && hit.id !== focusId) {
      setFocusId(hit.id);
    }
  }, [followSelection, selected, source, focusId]);

  function duplicateSelected() {
    if (!project || !editing || editing.kind === 'project' || project.read_only || variant) return;
    const governed = isSchema14(project.rows[0]?.data.schema_version);
    if (governed && editing.kind === 'fmea_ratings') {
      setError('Select the target failure mode in Safety → FMEA Actions to create a review.');
      return;
    }
    const reserved = new Set(project.rows.map((r) => r.data.id || r.id));
    const copyName = String(editing.data.name || editing.data.title || editing.id) + ' Copy';
    const freshId = uniqueId(editing.kind, copyName, reserved);
    const clonedData: Data = JSON.parse(JSON.stringify(editing.data));
    if (governed) {
      for (const field of managedFields(editing.kind)) delete clonedData[field];
    }
    if (editing.kind === 'fmea_ratings') {
      clonedData.failure_mode_id = freshId;
    } else {
      clonedData.id = freshId;
    }
    if ('name' in clonedData) clonedData.name = copyName;
    else if ('title' in clonedData) clonedData.title = copyName;
    void run(async () => {
      await mutate(
        'entity.create',
        { kind: editing.kind, file: editing.file, data: clonedData },
        freshId,
      );
      setStatus(`Duplicated as ${freshId}`);
    });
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
    if (selectedIds.length <= 1) {
      select(state.rows.some((r) => r.id === id) ? id : '', false);
    }
    if (filters.network && !state.rows.some((r) => r.id === filters.network))
      setFilters(allNetworks);
    if (variant && !state.active[variant]) setVariant('');
    if (state.issues.length || state.release_blockers?.length) {
      setExpanded(true);
      setPanel('Issues');
    }
    setStatus(
      method === 'project.save'
        ? 'Saved'
        : state.validation_status === 'pending'
          ? `Committed v${state.version} · validating…`
          : `Validation complete · v${state.version}`,
    );
    return state;
  }

  const pendingCommitRef = useRef<Promise<State | undefined> | null>(null);
  const projectRef = useRef<State | undefined>(project);
  projectRef.current = project;

  async function autoCommitRow(row: Row, expectedVersion: number): Promise<void> {
    if (!project || project.read_only || variant) return;
    if (expectedVersion !== project.version) return;
    const commitPromise = (async () => {
      const operation = !isSchema14(project.rows[0]?.data.schema_version) ? 'entity.update'
        : row.kind === 'requirements' && !row.id.startsWith('@draft:')
        ? 'requirements.update'
        : ['operational_scenarios', 'hazards'].includes(row.kind) ? 'safety.editHaraSource'
        : 'entity.update';
      const result = await api.request(operation, { ...row, version: expectedVersion });
      const state: State = { ...project, ...(result.state ?? result) };
      projectRef.current = state;
      setProject(state);
      setStatus(
        state.validation_status === 'pending'
          ? `Auto-applied v${state.version} · validating…`
          : `Auto-applied · v${state.version}`,
      );
      return state;
    })();
    pendingCommitRef.current = commitPromise;
    try {
      await commitPromise;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (pendingCommitRef.current === commitPromise) {
        pendingCommitRef.current = null;
      }
    }
  }

  async function batchCommitRows(rowsToUpdate: Row[], expectedVersion: number) {
    if (!project || project.read_only || variant) return;
    if (expectedVersion !== project.version) return;
    const commitPromise = (async () => {
      const state: State = {
        ...project,
        ...(await api.request('project.batch', { rows: rowsToUpdate, version: expectedVersion })),
      };
      projectRef.current = state;
      setProject(state);
      setStatus(`Updated ${rowsToUpdate.length} objects · v${state.version}`);
      return state;
    })();
    pendingCommitRef.current = commitPromise;
    try {
      await commitPromise;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (pendingCommitRef.current === commitPromise) {
        pendingCommitRef.current = null;
      }
    }
  }
  async function apply(): Promise<State | undefined> {
    const activeEl = document.activeElement as HTMLElement | null;
    if (activeEl?.closest?.('.categorizedInspector') && activeEl.matches('input,textarea')) {
      activeEl.blur();
      await new Promise((resolve) => window.setTimeout(resolve, 10));
    }
    if (pendingCommitRef.current) {
      await pendingCommitRef.current;
    }
    if (!draft) return projectRef.current;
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
          restoreFocus();
          setRequirementFilter('all');
          setDirectOnly(false);
          setFocusId('');
          setRelatedId('');
          setProject(opened);
          select('@project');
          setVariant('');
          setQuery('');
          setScope('');
          setLaunch(undefined);
          setDelivery(false);
          setFilters(allNetworks);
          setCable(undefined);
          setView(isNativeArchitectureSchema(opened.rows[0]?.data.schema_version) ? 'Overview' : 'Topology');
          setContainer('');
          setExpanded(!!(opened.issues.length || opened.release_blockers?.length));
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
    if (!project || !editing || archivedKind || selected === '@project' || variant || draft) return;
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
    if (busy || project?.recovery || document.querySelector('dialog[open], .requirementDialog')) return;
    if (delivery || launch || cable || editStages) {
      if (e.key === 'Escape') {
        setDelivery(false);
        setEditStages(false);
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
      if (e.key === 'Escape') {
        setDialog(undefined);
        lastFocusedBeforeModal.current?.focus();
      } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && dialog.accept) {
        e.preventDefault();
        const act = dialog.action;
        const ren = dialog.rename;
        setDialog(undefined);
        if (ren) {
          void run(async () => {
            await mutate('entity.rename', { id: ren, new: rename }, ren === selected ? rename : selected);
          });
        } else {
          act?.();
        }
      }
      return;
    }
    if (paletteMode) {
      if (e.key === 'Escape') {
        setPaletteMode(null);
        lastFocusedBeforeModal.current?.focus();
      }
      return;
    }
    const key = e.key.toLowerCase();
    const typing = (e.target as HTMLElement)?.matches('input,textarea,select');
    const matchedAction = matchShortcutAction(e, shortcuts);
    if (matchedAction === 'commandPalette' && project) {
      e.preventDefault();
      lastFocusedBeforeModal.current = document.activeElement as HTMLElement | null;
      setPaletteMode('commands');
      return;
    }
    if ((matchedAction === 'quickJump' || matchedAction === 'globalSearch') && project) {
      e.preventDefault();
      lastFocusedBeforeModal.current = document.activeElement as HTMLElement | null;
      setPaletteMode('jump');
      return;
    }
    if (matchedAction === 'findInView' && project) {
      e.preventDefault();
      document.querySelector<HTMLInputElement>('.tree .filter input')?.focus();
      return;
    }
    if (matchedAction === 'navBack' && project) {
      e.preventDefault();
      navigateHistory(-1);
      return;
    }
    if (matchedAction === 'navForward' && project) {
      e.preventDefault();
      navigateHistory(1);
      return;
    }
    if (matchedAction === 'duplicate' && !typing && project) {
      e.preventDefault();
      duplicateSelected();
      return;
    }
    if (matchedAction === 'rename' && !typing && project && editing && selected !== '@project') {
      e.preventDefault();
      showReferences(true);
      return;
    }
    if (matchedAction === 'focusInspector' && project) {
      e.preventDefault();
      document.querySelector<HTMLElement>('.inspector input, .inspector select')?.focus();
      return;
    }
    if (matchedAction === 'forceValidate' && project) {
      e.preventDefault();
      void run(async () => {
        await mutate('validation.forceFull');
      });
      return;
    }
    if (e.ctrlKey || e.metaKey) {
      if (key === 's' && project && !project.read_only) {
        e.preventDefault();
        review();
      }
      if (key === 'o') {
        e.preventDefault();
        open(true);
      }
      if (!typing && key === 'z' && project?.undo && !project.read_only) {
        e.preventDefault();
        history('undo');
      }
      if (!typing && key === 'y' && project?.redo && !project.read_only) {
        e.preventDefault();
        history('redo');
      }
    }
    if (!typing && key === 'delete' && !project?.read_only) remove();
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
  const analysis = snapshot?.key === snapshotKey ? snapshot.graph : undefined;
  const schemaVersion = String(project?.rows[0]?.data.schema_version ?? '1.0');
  const nativeSchema = isNativeArchitectureSchema(schemaVersion);
  const legacySchema = ['1.0', '1.1'].includes(schemaVersion);
  const canUpgradeTo16 =
    schemaVersion === '1.2' ||
    schemaVersion === '1.3' ||
    schemaVersion === '1.4' ||
    schemaVersion === '1.5';
  const repair = nativeSchema && project.issues.some(f => f.code === 'LOAD-LEGACY-ELECTRICAL');
  const scopeVariants = variant ? [variant] : undefined;
  const issues = inScope(project.issues, scopeVariants);
  const coverage = project.coverage && inScope(project.coverage, scopeVariants);
  const blockers = project.release_blockers && inScope(project.release_blockers, scopeVariants);
  const editNetworkStages = nativeSchema && !variant
    ? () => guarded(() => setEditStages(true)) : undefined;
  const navigateIssue: NavigateIssue = issue => guarded(() => {
    const row = project.rows.find(r => r.id === issue.id) ??
      project.rows.find(r => r.file === issue.file);
    if (!row) {
      setError(issue.code === 'LOAD-LEGACY-ELECTRICAL'
        ? 'Choose Repair legacy wiring to review archived fields.'
        : 'Open the source file to review this finding.');
      return;
    }
    if (variant && !project.active[variant]?.includes(row.id)) setVariant('');
    select(row.id);
    if (issue.field) {
      setFocusField(issue.field);
    }
    requestAnimationFrame(() => {
      const baseField = issue.field?.split('.')[0];
      const targetEl =
        (issue.field &&
          document.querySelector<HTMLElement>(
            '.inspector [data-field="' + CSS.escape(issue.field) + '"]',
          )) ||
        (baseField &&
          document.querySelector<HTMLElement>(
            '.inspector [data-field="' + CSS.escape(baseField) + '"]',
          ));
      if (!targetEl) {
        form.current?.querySelector('.fields')?.scrollTo(0, 0);
        return;
      }
      let details = targetEl.closest('details');
      while (details) {
        details.open = true;
        details = details.parentElement?.closest('details') ?? null;
      }
      targetEl.scrollIntoView({ block: 'center' });
      targetEl.querySelector<HTMLElement>('input, select, textarea, button')?.focus();
    });
  });
  const resourceReport = project?.resources?.[preview];
  const editingMode = !variant && !project.read_only;
  const activeHealthSummary =
    project.health_summary?.[preview] ??
    project.health_summary?.[''] ??
    Object.values(project.health_summary ?? {})[0] ??
    null;

  const previewQuickFix: PreviewFixHandler = (issue, fixId) => {
    if (!issue.issue_key || project.read_only) return;
    void run(async () => {
      const previewRes = await request('diagnostic.previewFix', {
        issue_key: issue.issue_key,
        fix_id: fixId,
      });
      setDialog({
        title: `Preview Quick Fix · ${issue.code}`,
        accept: 'Apply Fix',
        body: (
          <>
            <p>{previewRes.summary}</p>
            {Array.isArray(previewRes.warnings) &&
              previewRes.warnings.map((w: string, idx: number) => (
                <p key={idx} className="warning">
                  {w}
                </p>
              ))}
            <p>
              <small>Affected objects: {(previewRes.affected_ids ?? []).join(', ')}</small>
            </p>
            <pre>
              {String(previewRes.diff || '')
                .split('\n')
                .map((line: string, i: number) => (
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
        action: () =>
          void run(async () => {
            const applied = await request('diagnostic.applyFix', {
              issue_key: issue.issue_key,
              fix_id: fixId,
            });
            if (applied?.state) {
              setProject((prev) => (prev ? { ...prev, ...applied.state } : prev));
              setStatus(`Quick Fix applied (${fixId}) · v${applied.state.version}`);
            }
          }),
      });
    });
  };

  function changeMaturityStage(stage: string) {
    if (!project || project.read_only) return;
    const manifestRow = project.rows.find((r) => r.kind === 'project');
    if (!manifestRow) return;
    const nextPolicy = {
      ...(manifestRow.data.release_policy ?? { policy_version: '1.0' }),
      maturity_stage: stage,
    };
    const nextRow = {
      ...manifestRow,
      data: { ...manifestRow.data, release_policy: nextPolicy },
    };
    void run(async () => {
      await mutate('entity.update', nextRow, selected);
      setStatus(`Maturity policy set to ${stage}`);
    });
  }
  const paletteCommands: PaletteCommand[] = [
    {
      id: 'validate-full',
      category: 'Validation',
      label: 'Force Full Validation',
      shortcut: 'F5',
      run: () => void run(async () => { await mutate('validation.forceFull'); }),
    },
    {
      id: 'cancel-val',
      category: 'Validation',
      label: 'Cancel Running Validation',
      run: () => void api.request('validation.cancel', {}),
    },
    {
      id: 'open-matrices',
      category: 'Navigation',
      label: 'Open Engineering Matrices',
      run: () => setView('Matrices'),
    },
    {
      id: 'network-topo-ops',
      category: 'Network',
      label: 'Create / Attach / Migrate Bus Nodes',
      run: () => { if (!project.read_only) setTopoOpsOpen(true); },
    },
    {
      id: 'batch-e2e',
      category: 'Network',
      label: 'Open Batch E2E Protection Wizard',
      run: () => { if (!project.read_only) setBatchE2EFrames([]); },
    },
    {
      id: 'format-exchange',
      category: 'Exchange',
      label: 'Format Exchange (DBC / LDF / ARXML)',
      run: () => setExchangeOpen(true),
    },
    {
      id: 'reqif-exchange',
      category: 'Exchange',
      label: 'Local ReqIF 1.2 Import / Export',
      run: () => setReqifOpen(true),
    },
    {
      id: 'compare-baselines',
      category: 'Release',
      label: 'Compare Immutable Baselines',
      run: () => setCompareBaselinesOpen(true),
    },
    {
      id: 'duplicate-obj',
      category: 'Editing',
      label: 'Safe Duplicate Selected Object',
      shortcut: 'Ctrl+D',
      run: duplicateSelected,
    },
    {
      id: 'popout-inspector',
      category: 'Workspace',
      label: 'Pop Out Property Inspector Window',
      run: () => void api.openPopout?.(),
    },
    {
      id: 'configure-shortcuts',
      category: 'Workspace',
      label: 'Configure Keyboard Shortcuts',
      run: () => setPaletteMode('shortcuts'),
    },
    {
      id: 'save-project',
      category: 'Workspace',
      label: 'Review & Save Changes',
      shortcut: 'Ctrl+S',
      run: () => { if (!project.read_only) review(); },
    },
    {
      id: 'revert-project',
      category: 'Editing',
      label: 'Revert All Unsaved Project Changes',
      run: () => {
        if (!project.read_only && project.dirty.length) {
          void run(async () => { await mutate('project.revert'); });
        }
      },
    },
  ];
  function onApplied(state: State, message: string, focus?: string) {
    const next = { ...project!, ...state };
    projectRef.current = next;
    setProject(next);
    if (focus || !next.rows.some((row) => row.id === selected)) select(focus ?? '', false);
    setStatus(message);
  }
  function focusOn(id: string) {
    guarded(() => {
      captureFocus(() => ({ view, filters, query, selected, scope, display, variant, container, panel: relatedId, requirementFilter, directOnly }));
      setFilters(allNetworks);
      setQuery('');
      setRequirementFilter('all');
      setDirectOnly(false);
      setFocusId(id);
      setRelatedId(id);
    });
  }
  function exitFocus() {
    guarded(() => {
      const saved = restoreFocus();
      setFocusId('');
      setRelatedId(saved?.panel ?? '');
      if (!saved) return;
      setRequirementFilter(saved.requirementFilter);
      setDirectOnly(saved.directOnly);
      setView(saved.view);
      setFilters(saved.filters);
      setDisplay(saved.display);
      setQuery(saved.query);
      setScope(saved.scope);
      setContainer(saved.container);
      setVariant(saved.variant && project?.active[saved.variant] ? saved.variant : '');
      select(saved.selected, false);
    });
  }
  function jumpRelated(id: string) {
    const row = project?.rows.find(r => r.id === id);
    if (!row) return;
    guarded(() => {
      setRelatedId('');
      if (variant && !project?.active[variant]?.includes(id)) setVariant('');
      const destination = destinationFor(row.kind);
      if (destination) setView(destination);
      if (row.kind === 'functions') setScope(row.data.parent_ref ?? '');
      setFilters(allNetworks);
      select(id);
    });
  }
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
    reviewData,
    requirementFilter,
    onFilter: setRequirementFilter,
    author: editingMode ? { project, request, onApplied, guarded } : undefined,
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
      setRelatedId('');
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
        <button
          title="Command Palette (Ctrl+K)"
          aria-label="Command Palette"
          onClick={() => setPaletteMode('commands')}
        >
          Commands
        </button>
        <button
          title="Undo (Ctrl+Z)"
          aria-label="Undo"
          disabled={!project.undo || project.read_only}
          onClick={() => history('undo')}
        >
          <Undo2 size={16} />
        </button>
        <button
          title="Redo (Ctrl+Y)"
          aria-label="Redo"
          disabled={!project.redo || project.read_only}
          onClick={() => history('redo')}
        >
          <Redo2 size={16} />
        </button>
        <button
          title="Force full validation (F5)"
          onClick={() =>
            void run(async () => {
              const state = await apply();
              if (state) {
                await mutate('validation.forceFull', {}, selected, state);
                setPanel('Validation');
                setExpanded(true);
              }
            })
          }
        >
          <Activity size={16} />
          Validate
        </button>
        {validationProgress && (
          <button
            type="button"
            className="warning"
            title="Cancel background validation"
            onClick={() => void api.request('validation.cancel', {})}
          >
            Validating {validationProgress.percent}% · Cancel
          </button>
        )}
        {(legacySchema || repair || canUpgradeTo16) && (
          <button
            disabled={modified || !!external || !!project.recovery}
            onClick={() => void run(async () => {
              const plan = await request(
                'project.migrationPreview',
                canUpgradeTo16 && !repair ? { target_version: '1.6' } : {},
              );
              setDialog({
                title: repair
                  ? 'Review legacy wiring repair'
                  : canUpgradeTo16
                    ? `Review Schema ${schemaVersion} → 1.6 upgrade`
                    : 'Review schema upgrade',
                body: <MigrationDetails plan={plan} />,
                accept: plan.changed_files.length && !plan.blockers?.length
                  ? repair ? 'Back up and repair' : 'Back up and upgrade'
                  : undefined,
                action: () => void run(async () => {
                  const result = await request('project.migrate', { confirmed: true });
                  setProject(result.state);
                  setVariant('');
                  setExternal(undefined);
                  setFilters(allNetworks);
                  setExpanded(!!(result.state.issues.length || result.state.release_blockers?.length));
                  setPanel('Issues');
                  setStatus(repair ? 'Legacy wiring repaired' : 'Schema upgraded');
                  select('@project');
                  setView('Overview');
                  setDialog({
                    title: repair ? 'Legacy wiring repair complete' : 'Schema upgrade complete',
                    closeLabel: 'Done',
                    body: 'Original project and backup saved in ' + result.backup,
                  });
                }),
              });
            })}
          >{repair ? 'Repair legacy wiring' : canUpgradeTo16 ? 'Upgrade to 1.6' : 'Upgrade schema'}</button>
        )}
        <button
          type="button"
          title="Import / Export DBC, LDF, ARXML with Loss Report"
          onClick={() => setExchangeOpen(true)}
        >
          Exchange
        </button>
        <button
          type="button"
          title="Local OMG ReqIF 1.2 Import / Export"
          onClick={() => setReqifOpen(true)}
        >
          ReqIF
        </button>
        <button
          type="button"
          title="Compare two immutable release directories"
          onClick={() => setCompareBaselinesOpen(true)}
        >
          Compare
        </button>
        <button
          disabled={!!external || project.read_only || project.validation_status === 'pending'}
          title={
            project.validation_status === 'pending'
              ? 'Wait for validation to complete before releasing'
              : 'Release validated architecture bundle'
          }
          onClick={() => {
            if (modified) {
              review(() => setDelivery(true));
            } else {
              void run(async () => {
                await mutate('validation.forceFull');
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
          disabled={!modified || project.read_only}
          title="Review and save (Ctrl+S)"
          onClick={() => review()}
        >
          <Save size={16} />
          Save{modified ? ' *' : ''}
        </button>
      </header>
      {project.read_only && (
        <div className="readOnlyBanner" role="alert">
          Protected Read-Only Mode ({project.future_schema_version
            ? `Schema ${project.future_schema_version} > supported ${MAX_SUPPORTED_SCHEMA_VERSION}`
            : project.read_only_reason}
          ): all edits, saves, autosaves, and migrations are blocked so original files remain untouched.
        </div>
      )}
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
          selectedIds={selectedIds}
          query={query}
          onQueryChange={setQuery}
          onPick={pick}
          onSelectIds={selectMultiple}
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
        {editing && editing.id !== focusId && ['functions', 'functional_chains'].includes(editing.kind) && (
          <FocusActions className="px-3 py-1" entityId={editing.id}
            kind={editing.kind === 'functions' ? 'function' : 'chain'}
            onShow={setRelatedId} onFocus={focusOn} />
        )}
        {showFunctionFilter && (
          <FunctionFilterBar
            options={functionFilterOptions}
            value={focusId}
            onChange={(nextId) => {
              if (!nextId) {
                setFocusId('');
                setRelatedId('');
              } else {
                setFocusId(nextId);
              }
            }}
            followSelection={followSelection}
            onFollowChange={setFollowSelection}
            depth={focusDepth}
            onDepthChange={setFocusDepth}
            shownNodes={drawing.nodes.length}
            totalNodes={baseDrawing.nodes.length}
            shownEdges={drawing.edges.length}
            totalEdges={baseDrawing.edges.length}
            loading={!!focusId && focused.loading}
            intersectionHint={
              networkView && (filters.protocol || filters.network) && focusId
                ? `∩ ${filters.network || filters.protocol}`
                : undefined
            }
            onReset={() => {
              setFocusId('');
              setRelatedId('');
              setFollowSelection(false);
              setFocusDepth('all');
            }}
          />
        )}
        {focusId && (
          <FocusBar {...focused} entityId={focusId} panelOpen={relatedId === focusId}
            onTogglePanel={() => setRelatedId(relatedId === focusId ? '' : focusId)}
            onExit={exitFocus} />
        )}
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
            manageNodes={editingMode ? () => guarded(() => setTopoOpsOpen(true)) : undefined}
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
              variant={variant || undefined}
              architectureScope={project.rows[0]?.data.architecture_scope}
              coverage={coverage}
              release_blockers={blockers}
              healthSummary={activeHealthSummary}
              errorCount={issues.filter(issue => issue.severity === 'ERROR').length}
              onIssue={navigateIssue}
              onPreviewFix={editingMode ? previewQuickFix : undefined}
              onMaturityChange={editingMode ? changeMaturityStage : undefined}
              onEditStages={editNetworkStages}
              onNavigate={(next) => guarded(() => setView(next))}
              onSelect={pick}
            />
          ) : view === 'Matrices' ? (
            <EngineeringMatrices
              project={project}
              readOnly={!editingMode}
              onSelect={pick}
              onCommitBatch={async (rows) => {
                await mutate('project.batch', { rows }, selected);
              }}
            />
          ) : view === 'Network Analysis' ? (
            <NetworkAnalysis report={project.network_analysis?.[preview]}
              variant={preview} onEditStages={editNetworkStages}
              onTopology={(ref) => guarded(() => { setView('Topology'); select(ref); })} />
          ) : view === 'Comm & QoS' ? (
            <CommAdvancedView
              project={project}
              previewVariant={preview}
              readOnly={!editingMode || !!draft}
              request={request}
              onApplied={onApplied}
            />
          ) : view === 'Diagnostics' ? (
            <DiagnosticsView
              project={project}
              previewVariant={preview}
              request={request}
            />
          ) : view === 'Cybersecurity' ? (
            <CybersecurityView
              project={project}
              previewVariant={preview}
              request={request}
            />
          ) : view === 'Alternatives' ? (
            <AlternativesView
              project={project}
              previewVariant={preview}
              readOnly={!editingMode || !!draft}
              request={request}
              onApplied={onApplied}
            />
          ) : nativeSchema && (view === 'Power' || view === 'Hardware I/O') ? (
            resourceReport ? (
              <div className="analysis resourceReportsPane">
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
              </div>
            ) : (
              <div className="architectureOverview">
                <h2>{view === 'Power' ? 'Power architecture' : 'Hardware I/O'}</h2>
                <p>Resource analysis is blocked until project validation errors are resolved.</p>
              </div>
            )
          ) : view === 'Variants' ? (
            <VariantsView project={project} previewVariant={preview} readOnly={!editingMode || !!draft}
              request={request} onApplied={onApplied} onSelect={pick} onIssue={navigateIssue}
              catalog={<Catalog {...designProps} />} />
          ) : view === 'Requirements' ? (
            <Catalog {...designProps} />
          ) : view === 'Traceability' ? (
            <Traceability
              rows={source}
              selected={selected}
              pick={pick}
              traceIndex={project.trace_index?.[variant]}
              reviewData={reviewData}
              directOnly={directOnly}
              onDirectChange={setDirectOnly}
              nativeSchema={nativeSchema}
            />
          ) : !graphView ? (
            <Surface
              diagram={drawing}
              {...display}
              wiring={{ project, request, onApplied, guarded, chainId: container }}
              highlight={focused.highlight.length ? focused.highlight : networkView ? projection.highlight : []}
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
                    setRelatedId('');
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
              <p>Analysis · {preview || 'Full architecture'}{refreshing && ' · Updating previous results…'}</p>
              {view === 'Matrix' ? (
                <div className="space-y-4">
                  <ConnectionMatrix rows={source} />
                  <FrameBitMatrix
                    frames={analysis.viewpoints.network.frames}
                    selectedEntityId={selected}
                    selectedBusId={null}
                    onSelectEntity={pick}
                    interactive={editingMode}
                    onEditSignal={async (frameId: string, patch: FrameSignalEditPatch) => {
                      const frmRow = project.rows.find(
                        (r) => r.kind === 'frames' && r.id === frameId,
                      );
                      if (!frmRow) return;
                      const sigs = Array.isArray(frmRow.data.signals)
                        ? frmRow.data.signals.map((m: Data) =>
                            m.signal_ref === patch.signal_ref ? { ...m, ...patch } : m,
                          )
                        : [];
                      await run(async () => {
                        await mutate(
                          'entity.update',
                          { ...frmRow, data: { ...frmRow.data, signals: sigs } },
                          frameId,
                        );
                      });
                    }}
                    onChangeDlc={async (frameId: string, nextDlc: number) => {
                      const frmRow = project.rows.find(
                        (r) => r.kind === 'frames' && r.id === frameId,
                      );
                      if (!frmRow) return;
                      await run(async () => {
                        await mutate(
                          'entity.update',
                          { ...frmRow, data: { ...frmRow.data, dlc: nextDlc } },
                          frameId,
                        );
                      });
                    }}
                    onAutoPack={async (frameId: string) => {
                      await run(async () => {
                        const res = await request('frame.autoPack', {
                          frame_id: frameId,
                          apply: true,
                        });
                        if (res?.state) setProject(res.state);
                      });
                    }}
                    onOpenBatchE2E={(frameId: string) => setBatchE2EFrames([frameId])}
                  />
                  <LinSchedulePanel
                    project={project}
                    readOnly={!editingMode}
                    linSchedules={analysis.viewpoints.behavior?.timing?.lin_schedules}
                    chains={analysis.viewpoints.behavior?.timing?.chains}
                    onSelectEntity={pick}
                    onCommitBus={async (busRow, nextData) => {
                      await run(async () => {
                        await mutate('entity.update', { ...busRow, data: nextData }, busRow.id);
                      });
                    }}
                  />
                  <GatewayRoutingMatrix
                    project={project}
                    variant={preview}
                    readOnly={!editingMode}
                    request={request}
                    onSelectEntity={pick}
                    onCommitBatch={async (rows) => {
                      await run(async () => {
                        await mutate('project.batch', { rows }, selected);
                      });
                    }}
                  />
                </div>
              ) : view === 'Timing' ? (
                <div className="space-y-4">
                  <LinSchedulePanel
                    project={project}
                    readOnly={!editingMode}
                    linSchedules={analysis.viewpoints.behavior?.timing?.lin_schedules}
                    chains={analysis.viewpoints.behavior?.timing?.chains}
                    onSelectEntity={pick}
                    onCommitBus={async (busRow, nextData) => {
                      await run(async () => {
                        await mutate('entity.update', { ...busRow, data: nextData }, busRow.id);
                      });
                    }}
                  />
                  <BehaviorView
                    snapshotId={storage + project.version}
                    payload={analysis}
                    onJumpToEntity={pick}
                  />
                </div>
              ) : (
                <SafetyView
                  snapshotId={storage + project.version}
                  payload={analysis}
                  studio={{ project, request, readOnly: !editingMode || !!draft || refreshing, variant: preview, onApplied }}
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
                {name} {[issues.length, project.dirty.length, '', ''][i]}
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
                <ValidationCoverage
                  coverage={coverage}
                  release_blockers={blockers}
                  onSelect={pick}
                  onIssue={navigateIssue}
                  onPreviewFix={editingMode ? previewQuickFix : undefined}
                />
              ) : panel === 'Issues'
                ? (
                  <>
                    {!!blockers?.length && (
                      <Diagnostics
                        items={blockers}
                        blockers
                        onIssue={navigateIssue}
                        onPreviewFix={editingMode ? previewQuickFix : undefined}
                      />
                    )}
                    <Diagnostics
                      items={issues}
                      onIssue={navigateIssue}
                      onPreviewFix={editingMode ? previewQuickFix : undefined}
                    />
                    {!issues.length && !blockers?.length && 'No findings'}
                  </>
                )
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
      {relatedId ? (
        <RelatedObjectsPanel key={relatedId} {...related} className="m-2 min-w-0"
          onNavigate={jumpRelated} onClose={() => setRelatedId('')}
          canNavigate={(id) => project.rows.some((row) => row.id === id)} />
      ) : <aside className="inspector">
        <h3 className="inline">
          {draft?.create ? 'New object' : draft?.relation ? 'Connect' : 'Properties'}
          <span />
          {editingMode && editing && !archivedKind && selected !== '@project' && !child && !draft && (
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
        {archivedKind && editing ? (
          <div className="summary">
            <b>{editing.id}</b>
            <small>{editing.file}</small>
            <p>This source contains legacy wiring. Choose Repair legacy wiring to review the archive before changing files.</p>
          </div>
        ) : draft ? (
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
              <b>{singular[draft.kind] ?? label(draft.kind)}</b>
              <small>{draft.file}</small>
              <small>{draft.create ? 'New object' : 'Connection draft'}</small>
            </div>
            <fieldset
              key={JSON.stringify([project.root, draft.kind, draft.id, project.version, draft.relation])}
              disabled={!editingMode}
              className="fields"
            >
              <Fields project={project} draft={draft} change={setDraft} />
            </fieldset>
            <div className="actions inline">
              <button type="button" onClick={() => setDraft(undefined)}>
                Cancel
              </button>
              <span />
              <button className="primary" type="submit">
                <Check size={14} />
                {draft.create ? 'Create' : 'Connect'}
              </button>
            </div>
          </form>
        ) : selectedRows.length > 0 ? (
          <CategorizedInspector
            project={project}
            rows={selectedRows}
            readOnly={!editingMode}
            activeTab={inspectorTab}
            onTabChange={setInspectorTab}
            focusField={focusField}
            onAutoCommit={autoCommitRow}
            onBatchCommit={batchCommitRows}
            onRevertEntity={
              editingMode
                ? (id) =>
                    void run(async () => {
                      await mutate('entity.revert', { id }, id);
                    })
                : undefined
            }
            onPopout={api.openPopout ? () => void api.openPopout?.() : undefined}
            onSelectEntity={pick}
          />
        ) : (
          <div className="hint">Select a node, connection or file to inspect its properties.</div>
        )}
      </aside>}
      <footer className="status inline">
        <span>{status}</span>
        {!!blockers?.length && (
          <button className="blockerLink" onClick={() => { setPanel('Issues'); setExpanded(true); }}>
            {blockers.length} release {blockers.length === 1 ? 'blocker' : 'blockers'}
          </button>
        )}
        {drawing.nodes.length} nodes · {drawing.edges.length} connections{' '}
        <b>{variant ? 'PREVIEW' : 'SOURCE'}</b>
      </footer>
      {editStages && (
        <NetworkStageEditor
          project={project}
          blocked={!!external || !!draft || busy}
          cancel={() => setEditStages(false)}
          apply={rows => void run(async () => {
            const disk = await request('project.externalStatus');
            if (disk.changed) {
              setExternal(disk);
              return;
            }
            await mutate('project.batch', { rows }, rows[0]?.id);
            setEditStages(false);
          })}
        />
      )}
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
              if (!state.issues.length && !state.release_blockers?.length) setExpanded(false);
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
          merge={(payload: ExternalMergePayload) => void run(async () => {
            await mutate('project.externalApply', {
              revision: externalReview.revision,
              ...payload,
            });
            setExternal(undefined);
            setExternalReview(undefined);
          })}
        />
      )}
      {delivery && (
        <Release
          project={project}
          onIssue={navigateIssue}
          close={() => setDelivery(false)}
          onExportPrSummary={() => request('pr.summary', {})}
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
                : 'Inspect recovered object changes before restoring or discarding the local snapshot.'}
            </p>
            {recoveryPreview && (
              <div className="recoveryPreviewList" aria-label="Object-level recovery preview">
                <p>
                  <strong>{recoveryPreview.files.length} file(s)</strong> · +
                  {recoveryPreview.added.length} added · ~{recoveryPreview.modified.length} modified
                  · -{recoveryPreview.deleted.length} deleted
                </p>
                {recoveryPreview.added.map((item) => (
                  <div key={'add-' + item.id} className="recoveryItem plus">
                    + [{item.kind}] {item.name} (<code>{item.id}</code>)
                  </div>
                ))}
                {recoveryPreview.modified.map((item) => (
                  <div key={'mod-' + item.id} className="recoveryItem">
                    ~ [{item.kind}] {item.name} (<code>{item.id}</code>):{' '}
                    {item.changes.map((c) => `${c.field}: ${JSON.stringify(c.before)} → ${JSON.stringify(c.after)}`).join(', ')}
                  </div>
                ))}
                {recoveryPreview.deleted.map((item) => (
                  <div key={'del-' + item.id} className="recoveryItem minus">
                    - [{item.kind}] {item.name} (<code>{item.id}</code>)
                  </div>
                ))}
              </div>
            )}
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
      {paletteMode && (
        <CommandPalette
          mode={paletteMode}
          rows={project.rows}
          commands={paletteCommands}
          shortcuts={shortcuts}
          onUpdateShortcuts={setShortcuts}
          onJump={(id) => pick(id)}
          onClose={() => {
            setPaletteMode(null);
            lastFocusedBeforeModal.current?.focus();
          }}
        />
      )}
      {topoOpsOpen && (
        <NetworkTopologyActionsModal
          project={project}
          initialSelectedEcuIds={selectedRows.filter((r) => r.kind === 'ecus').map((r) => r.id)}
          request={request}
          onApplied={(nextState, focusId) => {
            setProject(nextState);
            if (focusId) select(focusId);
            setStatus('Network topology updated');
          }}
          onClose={() => setTopoOpsOpen(false)}
        />
      )}
      {batchE2EFrames !== null && (
        <BatchE2EModal
          project={project}
          initialFrameIds={batchE2EFrames}
          request={request}
          onApplied={(nextState) => {
            setProject(nextState);
            setStatus('Batch E2E protection applied');
          }}
          onClose={() => setBatchE2EFrames(null)}
        />
      )}
      {exchangeOpen && (
        <ExchangeModal
          readOnly={!editingMode}
          request={request}
          onApplied={(nextState) => {
            setProject(nextState);
            setStatus('Format exchange import applied');
          }}
          onClose={() => setExchangeOpen(false)}
        />
      )}
      <ReqifModal
        open={reqifOpen}
        readOnly={!editingMode || !!draft}
        request={request}
        onApplied={onApplied}
        onClose={() => setReqifOpen(false)}
      />
      {compareBaselinesOpen && (
        <BaselineCompareModal
          request={(method, params) => api.request(method, params ?? {})}
          onClose={() => setCompareBaselinesOpen(false)}
        />
      )}
      {notice}
    </main>
  );
}

function PopoutInspectorHost() {
  const [payload, setPayload] = useState<{
    project: State;
    selectedRows: Row[];
    readOnly: boolean;
    activeTab: InspectorTab;
  } | null>(null);
  const [tab, setTab] = useState<InspectorTab>('General');

  useEffect(() => {
    if (!api.onPopoutState) return;
    return api.onPopoutState((data) => {
      if (data?.project) {
        setPayload({
          project: data.project as State,
          selectedRows: (data.selectedRows as Row[]) ?? [],
          readOnly: Boolean(data.readOnly),
          activeTab: (data.activeTab as InspectorTab) ?? 'General',
        });
      }
    });
  }, []);

  if (!payload) {
    return (
      <main className="studio popoutHost">
        <div className="hint">Waiting for selection from main Arction Studio window…</div>
      </main>
    );
  }
  return (
    <main className="studio popoutHost">
      <CategorizedInspector
        project={payload.project}
        rows={payload.selectedRows}
        readOnly={payload.readOnly}
        activeTab={tab}
        onTabChange={setTab}
        onAutoCommit={async (row, version) => {
          api.commitFromPopout?.({ row, version });
        }}
        onBatchCommit={async (rows, version) => {
          api.commitFromPopout?.({ rows, version });
        }}
      />
    </main>
  );
}

const isPopout = new URLSearchParams(window.location.search).get('popout') === 'inspector';
createRoot(document.getElementById('root')!).render(isPopout ? <PopoutInspectorHost /> : <Studio />);
