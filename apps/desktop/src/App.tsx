import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  ArctionShell,
  resolvePortId,
  type ArctionViewId,
  type CanvasConnectRequest,
  type ComputePartition,
  type EntityKind,
  type InspectorAuthoringContext,
  type NodeLayout,
} from "@arction/ui";
import { EntityAuthoringForm } from "./EntityAuthoringForm";
import {
  createTauriBackend,
  formatDesktopError,
  type DesktopBackend,
  type DesktopErrorDisplay,
  type DesktopProjectSnapshot,
  type DesktopReloadEvent,
  type GitStatus,
  type IpcFieldPatch,
} from "./ipc";
import {
  RelationComposerModal,
  type RelationDraftKind,
  type RelationDraftSeed,
} from "./RelationComposerModal";
import { ImpactPreview } from "./ImpactPreview";
import { YamlSourcePane } from "./YamlSourcePane";

const relationByView: Record<ArctionViewId, { label: string; kind: RelationDraftKind }> = {
  logical: { label: "+ Add Interface", kind: "interface" },
  communication: { label: "+ Add Link", kind: "link" },
  power: { label: "+ Add PowerChannel", kind: "power_channel" },
  allocation: { label: "+ Add Allocation", kind: "function_allocation" },
};

export interface AppProps {
  backend?: DesktopBackend;
}

interface ReloadBannerState extends DesktopErrorDisplay {
  changedPaths: string[];
}

function formatGitStatusLabel(git: GitStatus): string {
  if (!git.is_git_repo) {
    return "Not a Git repository";
  }
  const branch = git.branch ?? "HEAD";
  if (git.modified_files === 0) {
    return `Git: ${branch} · clean`;
  }
  return `Git: ${branch} · ${git.modified_files} modified`;
}

export function App({ backend }: AppProps) {
  const resolvedBackend = useMemo(
    () => backend ?? createTauriBackend(),
    [backend],
  );

  const [snapshot, setSnapshot] = useState<DesktopProjectSnapshot | null>(null);
  const [gitStatus, setGitStatus] = useState<GitStatus | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [openError, setOpenError] = useState<DesktopErrorDisplay | null>(null);
  const [reloadError, setReloadError] = useState<ReloadBannerState | null>(null);
  const [lastChangedPaths, setLastChangedPaths] = useState<string[]>([]);
  const [pathInput, setPathInput] = useState<string>("");
  const [selectedEntityId, setSelectedEntityId] = useState<string | null>(null);
  const [authoringBusy, setAuthoringBusy] = useState<boolean>(false);
  const [authoringError, setAuthoringError] = useState<string | null>(null);
  const [relationDraft, setRelationDraft] = useState<RelationDraftSeed | null>(
    null,
  );
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewRevision, setPreviewRevision] = useState<number>(0);
  const [yamlPaneExpanded, setYamlPaneExpanded] = useState<boolean>(false);
  const [modelRevision, setModelRevision] = useState<number>(0);
  const [yamlJumpRequest, setYamlJumpRequest] = useState(0);

  const activeProjectPathRef = useRef<string | null>(null);
  const openRequestSeqRef = useRef<number>(0);

  const openProjectAtPath = useCallback(
    async (projectPath: string) => {
      const trimmed = projectPath.trim();
      if (!trimmed) {
        return;
      }
      const requestId = ++openRequestSeqRef.current;
      setPathInput(trimmed);
      setLoading(true);
      setOpenError(null);
      setReloadError(null);

      try {
        const nextSnapshot = await resolvedBackend.openProject(trimmed);
        if (requestId !== openRequestSeqRef.current) {
          return;
        }
        activeProjectPathRef.current = nextSnapshot.project_path;
        setSnapshot(nextSnapshot);
        setGitStatus(nextSnapshot.git_status);
        setPathInput(nextSnapshot.project_path);
        setLastChangedPaths([]);
        setSelectedEntityId(null);
        setRelationDraft(null);
        setAuthoringError(null);
        setYamlJumpRequest(0);
        setModelRevision((r) => r + 1);
        setPreviewRevision((r) => r + 1);
      } catch (err: unknown) {
        if (requestId !== openRequestSeqRef.current) {
          return;
        }
        setOpenError(formatDesktopError(err));
      } finally {
        if (requestId === openRequestSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [resolvedBackend],
  );

  const handlePickFolder = useCallback(async () => {
    try {
      const selected = await resolvedBackend.pickProjectDirectory();
      if (selected) {
        await openProjectAtPath(selected);
      }
    } catch (err: unknown) {
      setOpenError(formatDesktopError(err));
    }
  }, [resolvedBackend, openProjectAtPath]);

  const handleManualReload = useCallback(async () => {
    if (!snapshot) {
      return;
    }
    setReloadError(null);
    setOpenError(null);
    try {
      const nextSnapshot = await resolvedBackend.reloadProject();
      activeProjectPathRef.current = nextSnapshot.project_path;
      setSnapshot(nextSnapshot);
      setGitStatus(nextSnapshot.git_status);
      setModelRevision((r) => r + 1);
      setPreviewRevision((r) => r + 1);
    } catch (err: unknown) {
      const formatted = formatDesktopError(err);
      setReloadError({
        message: formatted.message,
        diagnostics: formatted.diagnostics,
        changedPaths: [],
      });
      setPreviewRevision((r) => r + 1);
    }
  }, [resolvedBackend, snapshot]);

  const handlePathSubmit = useCallback(
    (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      void openProjectAtPath(pathInput);
    },
    [openProjectAtPath, pathInput],
  );

  const applyUpdatedSnapshot = useCallback((nextSnapshot: DesktopProjectSnapshot) => {
    activeProjectPathRef.current = nextSnapshot.project_path;
    setSnapshot(nextSnapshot);
    setGitStatus(nextSnapshot.git_status);
    setReloadError(null);
    setAuthoringError(null);
    setModelRevision((r) => r + 1);
    setPreviewRevision((r) => r + 1);
  }, []);

  const handlePatchFields = useCallback(
    async (entityId: string, patches: IpcFieldPatch[]) => {
      setAuthoringBusy(true);
      try {
        const res = await resolvedBackend.patchEntityFields(entityId, patches);
        applyUpdatedSnapshot(res.snapshot);
      } catch (err: unknown) {
        const formatted = formatDesktopError(err);
        throw new Error(formatted.message);
      } finally {
        setAuthoringBusy(false);
      }
    },
    [resolvedBackend, applyUpdatedSnapshot],
  );

  const handleUpdatePartition = useCallback(
    async (nodeId: string, partition: ComputePartition) => {
      setAuthoringBusy(true);
      try {
        const res = await resolvedBackend.updateComputePartition(
          nodeId,
          partition,
        );
        applyUpdatedSnapshot(res.snapshot);
      } catch (err: unknown) {
        const formatted = formatDesktopError(err);
        throw new Error(formatted.message);
      } finally {
        setAuthoringBusy(false);
      }
    },
    [resolvedBackend, applyUpdatedSnapshot],
  );

  const handleCreateEntity = useCallback(
    async (kind: EntityKind, data: Record<string, unknown>) => {
      setAuthoringBusy(true);
      try {
        const res = await resolvedBackend.createEntity(kind, data);
        applyUpdatedSnapshot(res.snapshot);
        setSelectedEntityId(res.outcome.entity_id);
      } catch (err: unknown) {
        const formatted = formatDesktopError(err);
        throw new Error(formatted.message);
      } finally {
        setAuthoringBusy(false);
      }
    },
    [resolvedBackend, applyUpdatedSnapshot],
  );

  const handleDeleteEntity = useCallback(
    async (entityId: string) => {
      setAuthoringBusy(true);
      setAuthoringError(null);
      try {
        const res = await resolvedBackend.deleteEntity(entityId);
        applyUpdatedSnapshot(res.snapshot);
        if (selectedEntityId === entityId) {
          setSelectedEntityId(null);
        }
      } catch (err: unknown) {
        setAuthoringError(formatDesktopError(err).message);
      } finally {
        setAuthoringBusy(false);
      }
    },
    [resolvedBackend, applyUpdatedSnapshot, selectedEntityId],
  );

  const handleSaveNodeLayouts = useCallback(
    async (view: ArctionViewId, updates: Record<string, NodeLayout>) => {
      try {
        const res = await resolvedBackend.upsertViewLayout(view, updates);
        applyUpdatedSnapshot(res.snapshot);
      } catch (err: unknown) {
        setAuthoringError(formatDesktopError(err).message);
      }
    },
    [resolvedBackend, applyUpdatedSnapshot],
  );

  const handleResetViewLayout = useCallback(
    async (view: ArctionViewId) => {
      setAuthoringBusy(true);
      setAuthoringError(null);
      try {
        const res = await resolvedBackend.resetViewLayout(view);
        applyUpdatedSnapshot(res.snapshot);
      } catch (err: unknown) {
        setAuthoringError(formatDesktopError(err).message);
      } finally {
        setAuthoringBusy(false);
      }
    },
    [resolvedBackend, applyUpdatedSnapshot],
  );

  const handleCanvasConnect = useCallback((req: CanvasConnectRequest) => {
    if (!snapshot) return;
    const model = snapshot.bundle;
    const { kind } = relationByView[req.view];
    let { sourceId, targetId, sourceHandle, targetHandle } = req;
    if (kind === "link" && model.model.networks.some((net) => net.id === sourceId)) {
      [sourceId, targetId] = [targetId, sourceId];
      [sourceHandle, targetHandle] = [targetHandle, sourceHandle];
    }
    const nodeExists = (id: string) => model.model.nodes.some((node) => node.id === id);
    if (kind === "link" && !nodeExists(sourceId)) return;
    if (kind === "power_channel" && (!nodeExists(targetId) ||
      !(nodeExists(sourceId) || model.model.power_rails.some((r) => r.id === sourceId)))) return;
    if (kind === "function_allocation" && !model.model.nodes.some((node) =>
      node.id === targetId || node.partitions.some((part) => part.id === targetId))) return;
    setRelationDraft({
      kind, sourceId, targetId,
      sourcePort: resolvePortId(model, sourceId, sourceHandle),
      targetPort: resolvePortId(model, targetId, targetHandle),
    });
  }, [snapshot]);

  const renderViewToolbarActions = useCallback(
    (view: ArctionViewId) => {
      const addConfig = relationByView[view];
      const hasCustomLayout = Boolean(
        snapshot?.bundle.layouts[view] &&
          Object.keys(snapshot.bundle.layouts[view].nodes).length > 0,
      );
      return (
        <div className="arction-desktop-view-actions">
          <button
            type="button"
            className="arction-desktop-btn arction-desktop-btn--sm"
            disabled={authoringBusy}
            onClick={() => setRelationDraft({ kind: addConfig.kind })}
          >
            {addConfig.label}
          </button>
          {hasCustomLayout && <span className="arction-muted">Custom layout · saved</span>}
          <button
            type="button"
            className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
            disabled={authoringBusy || !hasCustomLayout}
            data-testid={`reset-layout-${view}`}
            onClick={() => void handleResetViewLayout(view)}
          >
            Reset Auto-Layout
          </button>
        </div>
      );
    },
    [snapshot, authoringBusy, handleResetViewLayout],
  );

  const handleJumpToYaml = useCallback(() => {
    setYamlPaneExpanded(true);
    setYamlJumpRequest(seq => seq + 1);
  }, []);

  const handleReadProjectFile = useCallback(
    async (relPath: string) => {
      try {
        const res = await resolvedBackend.readProjectFile(relPath);
        return res.content;
      } catch (err: unknown) {
        throw new Error(formatDesktopError(err).message);
      }
    },
    [resolvedBackend],
  );

  const handleSaveProjectFile = useCallback(
    async (relPath: string, content: string) => {
      try {
        const res = await resolvedBackend.writeProjectFile(relPath, content);
        applyUpdatedSnapshot(res.snapshot);
      } catch (err: unknown) {
        throw new Error(formatDesktopError(err).message);
      }
    },
    [resolvedBackend, applyUpdatedSnapshot],
  );

  const renderInspectorAuthoring = useCallback(
    (ctx: InspectorAuthoringContext) => (
      <EntityAuthoringForm
        key={ctx.entityId}
        model={ctx.model}
        entityId={ctx.entityId}
        activePowerMode={ctx.activePowerMode}
        busy={authoringBusy}
        onPatchFields={handlePatchFields}
        onUpdatePartition={handleUpdatePartition}
        onDeleteEntity={handleDeleteEntity}
        onJumpToYaml={handleJumpToYaml}
      />
    ),
    [
      authoringBusy,
      handlePatchFields,
      handleUpdatePartition,
      handleDeleteEntity,
      handleJumpToYaml,
    ],
  );

  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | null = null;

    const handleReloadEvent = (event: DesktopReloadEvent) => {
      if (!active) {
        return;
      }
      const eventProjectPath =
        event.kind === "reloaded"
          ? event.snapshot.project_path
          : event.project_path;
      if (
        activeProjectPathRef.current === null ||
        eventProjectPath !== activeProjectPathRef.current
      ) {
        return;
      }

      if (event.kind === "reloaded") {
        activeProjectPathRef.current = event.snapshot.project_path;
        setSnapshot(event.snapshot);
        setGitStatus(event.snapshot.git_status);
        setReloadError(null);
        setOpenError(null);
        setLastChangedPaths(event.changed_paths);
        setModelRevision((r) => r + 1);
        setPreviewRevision((r) => r + 1);
      } else {
        setGitStatus(event.git_status);
        setReloadError({
          message: event.message,
          diagnostics: event.diagnostics,
          changedPaths: event.changed_paths,
        });
        setPreviewRevision((r) => r + 1);
      }
    };

    void resolvedBackend.onProjectReloaded(handleReloadEvent).then((fn) => {
      if (active) {
        unlisten = fn;
      } else {
        fn();
      }
    });

    void resolvedBackend.getInitialProjectPath().then((initialPath) => {
      if (active && initialPath) {
        void openProjectAtPath(initialPath);
      }
    });

    return () => {
      active = false;
      unlisten?.();
    };
  }, [resolvedBackend, openProjectAtPath]);

  const headerActions = (
    <>
      <button
        type="button"
        className="arction-desktop-btn"
        onClick={() => void handlePickFolder()}
        disabled={loading}
      >
        Open Folder…
      </button>
      {snapshot && (
        <>
          <button
            type="button"
            className="arction-desktop-btn arction-desktop-btn--secondary"
            aria-pressed={yamlPaneExpanded}
            onClick={() => setYamlPaneExpanded((prev) => !prev)}
          >
            YAML Source
          </button>
          <button
            type="button"
            className="arction-desktop-btn arction-desktop-btn--secondary"
            onClick={() => void handleManualReload()}
            disabled={loading}
          >
            Reload
          </button>
        </>
      )}
    </>
  );

  const noticeBanner = reloadError ? (
    <div
      className="arction-desktop-reload-banner"
      role="alert"
      data-testid="desktop-reload-error-banner"
    >
      <div>
        <strong>Live reload error:</strong> {reloadError.message}
        {reloadError.changedPaths.length > 0 && (
          <span> [{reloadError.changedPaths.join(", ")}]</span>
        )}
        {reloadError.diagnostics.length > 0 && (
          <span>
            {" "}
            ({reloadError.diagnostics.map((d) => d.message).join("; ")})
          </span>
        )}
      </div>
      <div className="arction-desktop-banner-actions">
        <button
          type="button"
          className="arction-desktop-btn arction-desktop-btn--secondary"
          onClick={() => void handleManualReload()}
        >
          Retry Reload
        </button>
      </div>
    </div>
  ) : authoringError ? (
    <div
      className="arction-desktop-reload-banner"
      role="alert"
      data-testid="desktop-authoring-error-banner"
    >
      <div>
        <strong>Authoring error:</strong> {authoringError}
      </div>
      <div className="arction-desktop-banner-actions">
        <button
          type="button"
          className="arction-desktop-btn arction-desktop-btn--secondary"
          onClick={() => setAuthoringError(null)}
        >
          Dismiss
        </button>
      </div>
    </div>
  ) : snapshot && openError ? (
    <div
      className="arction-desktop-reload-banner"
      role="alert"
      data-testid="desktop-open-error-banner"
    >
      <div>
        <strong>Unable to open Architecture Project:</strong> {openError.message}
        {openError.diagnostics.length > 0 && (
          <span>
            {" "}
            ({openError.diagnostics.map((d) => d.message).join("; ")})
          </span>
        )}
      </div>
      <div className="arction-desktop-banner-actions">
        <button
          type="button"
          className="arction-desktop-btn arction-desktop-btn--secondary"
          onClick={() => setOpenError(null)}
        >
          Dismiss
        </button>
      </div>
    </div>
  ) : null;

  const emptyState = (
    <div className="arction-desktop-empty">
      <h2>Open an Architecture Project</h2>
      <p>
        Browse all four interactive views, quantitative Budgets, diagnostics,
        and live YAML updates 100% offline with zero telemetry.
      </p>
      <div>
        <button
          type="button"
          className="arction-desktop-btn"
          onClick={() => void handlePickFolder()}
          disabled={loading}
        >
          Open Project Folder…
        </button>
      </div>
      <form className="arction-desktop-path-form" onSubmit={handlePathSubmit}>
        <input
          type="text"
          aria-label="Architecture Project Path"
          placeholder="/path/to/architecture-project"
          value={pathInput}
          onChange={(e) => setPathInput(e.target.value)}
        />
        <button
          type="submit"
          className="arction-desktop-btn arction-desktop-btn--secondary"
          disabled={loading || pathInput.trim().length === 0}
        >
          Open Path
        </button>
      </form>
      {openError && (
        <div className="arction-desktop-error-box" role="alert">
          <div>{openError.message}</div>
          {openError.diagnostics.length > 0 && (
            <ul>
              {openError.diagnostics.map((diag, idx) => (
                <li key={`${diag.code}-${idx}`}>
                  <code>{diag.code}</code>: {diag.message}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );

  const activeGitStatus = gitStatus ?? snapshot?.git_status ?? null;
  const statusBar = (
    <footer
      className="arction-desktop-status-bar"
      role="status"
      aria-label="Desktop Status Bar"
      data-testid="desktop-status-bar"
    >
      <div className="arction-desktop-status-bar__group">
        <span className="arction-mono" data-testid="status-project-path">
          {snapshot ? snapshot.project_path : "No Architecture Project open"}
        </span>
        {snapshot && (
          <span
            className="arction-desktop-status-pill"
            data-testid="status-live-reload"
          >
            {lastChangedPaths.length > 0
              ? `Live reloaded (${lastChangedPaths.join(", ")})`
              : "Live reload active"}
          </span>
        )}
      </div>

      <div className="arction-desktop-status-bar__group">
        {yamlPaneExpanded && <span>Ctrl/Cmd+S · Save YAML</span>}
        {snapshot && (
          <button
            className="arction-desktop-btn arction-desktop-btn--sm"
            disabled={!activeGitStatus?.is_git_repo || loading || authoringBusy}
            title={activeGitStatus?.is_git_repo ? undefined : "Open a Git repository with Git installed to preview changes"}
            onClick={() => setPreviewOpen(true)}
          >
            Local Impact Preview
          </button>
        )}
        {activeGitStatus && (
          <span
            className={`arction-desktop-status-pill${
              activeGitStatus.is_git_repo && activeGitStatus.modified_files > 0
                ? " arction-desktop-status-pill--git-dirty"
                : ""
            }`}
            data-testid="status-git"
          >
            {formatGitStatusLabel(activeGitStatus)}
          </span>
        )}
        <span
          className="arction-desktop-status-pill arction-desktop-status-pill--offline"
          data-testid="status-offline"
        >
          Offline · Zero Telemetry
        </span>
      </div>
    </footer>
  );

  return (
    <>
      <ArctionShell
        key={snapshot?.project_path ?? "empty"}
        mode="desktop"
        projectName="Arction Desktop"
        model={snapshot?.bundle ?? null}
        loading={loading}
        headerActions={headerActions}
        noticeBanner={noticeBanner}
        emptyState={emptyState}
        statusBar={statusBar}
        bottomPane={
          snapshot ? (
            <YamlSourcePane
              model={snapshot.bundle}
              layoutFiles={snapshot.layout_files}
              modelRevision={modelRevision}
              selectedEntityId={selectedEntityId}
              expanded={yamlPaneExpanded}
              jumpRequest={yamlJumpRequest}
              onToggleExpanded={() => setYamlPaneExpanded((prev) => !prev)}
              onReadFile={handleReadProjectFile}
              onSaveFile={handleSaveProjectFile}
            />
          ) : null
        }
        selectedEntityId={selectedEntityId}
        onSelectedEntityChange={setSelectedEntityId}
        renderViewToolbarActions={renderViewToolbarActions}
        renderInspectorAuthoring={renderInspectorAuthoring}
        onSaveNodeLayouts={(view, updates) => void handleSaveNodeLayouts(view, updates)}
        onCanvasConnect={handleCanvasConnect}
      />
      {snapshot && previewOpen && (
        <ImpactPreview
          key={snapshot.project_path}
          backend={resolvedBackend}
          refreshRevision={previewRevision}
          onClose={() => setPreviewOpen(false)}
        />
      )}
      {snapshot && relationDraft && (
        <RelationComposerModal
          model={snapshot.bundle}
          seed={relationDraft}
          busy={authoringBusy}
          onCreate={handleCreateEntity}
          onClose={() => setRelationDraft(null)}
        />
      )}
    </>
  );
}
