import {
  ArctionShell,
  DEFAULT_REPROGRAMMING_BUDGET,
  resolveActivePowerMode,
  supportsV2Packing,
  type ArctionViewId,
  type CanvasConnectRequest,
  type InspectorAuthoringContext,
  type Problem,
} from "@arction/ui";
import { useCallback, useMemo, useRef, useState, type FormEvent } from "react";
import { findEntity } from "./entitySources";
import { AutoPackModal } from "./AutoPackModal";
import { createActionsByView, resolveCanvasConnectDraft } from "./canvasConnect";
import { DesktopEmptyState } from "./DesktopEmptyState";
import { DesktopNoticeBanner } from "./DesktopNoticeBanner";
import { DesktopStatusBar } from "./DesktopStatusBar";
import { BitLayoutModal, type LayoutSession } from "./BitLayoutModal";
import { EntityAuthoringForm } from "./EntityAuthoringForm";
import { ExportMatrixModal } from "./ExportMatrixModal";
import { ImpactPreview } from "./ImpactPreview";
import { createTauriBackend, type DesktopBackend } from "./ipc";
import { NewProjectWizardModal } from "./NewProjectWizardModal";
import { ReprogrammingSettingsModal } from "./ReprogrammingSettingsModal";
import {
  EntityComposerModal,
  type EntityDraftKind,
  type EntityDraftSeed,
} from "./EntityComposerModal";
import {
  markProjectInitialized,
  setSetupGuideDismissed,
  SetupGuide,
  shouldAutoOpenSetupGuide,
} from "./SetupGuide";
import { useDesktopProject } from "./useDesktopProject";
import { YamlSourcePane } from "./YamlSourcePane";

function isCreateActionAvailable(action: { kind: EntityDraftKind }, schemaVersion?: number): boolean {
  return (
    !["pdu", "frame", "schedule_table", "socket_connection", "service_binding", "diagnostic_route"].includes(action.kind) ||
    supportsV2Packing(schemaVersion)
  );
}

export interface AppProps {
  backend?: DesktopBackend;
}

export function App({ backend }: AppProps) {
  const resolvedBackend = useMemo(
    () => backend ?? createTauriBackend(),
    [backend],
  );

  const [activeView, setActiveView] = useState<ArctionViewId>("communication");
  const [selectedPowerMode, setSelectedPowerMode] = useState<string | null>(null);
  const [selectedEntityId, setSelectedEntityId] = useState<string | null>(null);
  const inspectorDraft = useRef<string | null>(null);
  const [recovered, setRecovered] = useState<{ id: string; text: string }[]>([]);
  const [entityDraft, setEntityDraft] = useState<EntityDraftSeed | null>(null);
  const [autoPackSession, setAutoPackSession] = useState<{ interfaceId?: string } | null>(null);
  const [layout, setLayout] = useState<LayoutSession | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [wizardOpen, setWizardOpen] = useState(false);
  const [reprogSettingsOpen, setReprogSettingsOpen] = useState(false);
  const [exportMatrixOpen, setExportMatrixOpen] = useState(false);
  const [locateRequest, setLocateRequest] = useState<{id: string; createdNode?: boolean}>();
  const [setupGuideOpen, setSetupGuideOpen] = useState(false);
  const [yamlPaneExpanded, setYamlPaneExpanded] = useState<boolean>(false);
  const [yamlJumpRequest, setYamlJumpRequest] = useState(0);
  const [problemsRevealRequest, setProblemsRevealRequest] = useState(0);

  const project = useDesktopProject({
    backend: resolvedBackend,
    onProjectOpened: (openedSnapshot) => {
      setSelectedEntityId(null);
      inspectorDraft.current = null;
      setRecovered([]);
      setLocateRequest(undefined);
      setSelectedPowerMode(null);
      setEntityDraft(null);
      setAutoPackSession(null);
      setExportMatrixOpen(false);
      setLayout(null);
      setYamlJumpRequest(0);
      setProblemsRevealRequest(0);
      setSetupGuideOpen(
        shouldAutoOpenSetupGuide(
          openedSnapshot.project_path,
          openedSnapshot.bundle,
        ),
      );
    },
    onProjectInitialized: (initializedSnapshot) => {
      markProjectInitialized(initializedSnapshot.project_path);
      setSetupGuideOpen(true);
    },
    onEntityCreated: (id, kind) => {
      setSelectedEntityId(id);
      if (kind === "node") setLocateRequest({ id, createdNode: true });
    },
    onEntityDeleted: (entityId) => {
      setSelectedEntityId((cur) => (cur === entityId ? null : cur));
    },
  });

  const {
    snapshot,
    pathInput,
    authoringBusy,
    openProjectAtPath,
    handleResetViewLayout,
    handlePatchFields,
    handleUpdatePartition,
    handleSetPartitions,
    handleDeleteEntity,
    handleUpdateReprogrammingBudgetConfig,
  } = project;

  const activePowerMode = useMemo(
    () =>
      snapshot
        ? resolveActivePowerMode(snapshot.bundle, selectedPowerMode)
        : "normal",
    [snapshot, selectedPowerMode],
  );

  const handlePathSubmit = useCallback(
    (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      void openProjectAtPath(pathInput);
    },
    [openProjectAtPath, pathInput],
  );

  const handleCanvasConnect = useCallback(
    (req: CanvasConnectRequest) => {
      if (!snapshot) return;
      const draft = resolveCanvasConnectDraft(snapshot.bundle, req);
      if (draft) {
        setEntityDraft(draft);
      }
    },
    [snapshot],
  );

  const handleJumpToYaml = useCallback(() => {
    setYamlPaneExpanded(true);
    setYamlJumpRequest((seq) => seq + 1);
  }, []);

  const handleSetupGuideTrigger = useCallback(
    (view: ArctionViewId | undefined, kind: EntityDraftKind | undefined) => {
      if (view) {
        setActiveView(view);
      }
      if (kind) {
        setEntityDraft({ kind });
      } else if (!view) {
        // Model Validation step: reveal the right Details dock, switch to Budget, and scroll to Problems
        setProblemsRevealRequest((seq) => seq + 1);
      }
    },
    [],
  );

  const handleDismissSetupGuide = useCallback(() => {
    if (snapshot) {
      setSetupGuideDismissed(snapshot.project_path, true);
    }
    setSetupGuideOpen(false);
  }, [snapshot]);

  const handleToggleSetupGuide = useCallback(() => {
    setSetupGuideOpen((prev) => {
      const next = !prev;
      if (snapshot && next) {
        setSetupGuideDismissed(snapshot.project_path, false);
      }
      return next;
    });
  }, [snapshot]);

  const renderViewToolbarActions = useCallback(
    (view: ArctionViewId) => {
      const actions = (view === "comparison" ? [] : createActionsByView[view]).filter(
        (action) => isCreateActionAvailable(action, snapshot?.bundle.schema_version),
      );
      const hasCustomLayout = Boolean(
        snapshot?.bundle.layouts[view] &&
          Object.keys(snapshot.bundle.layouts[view].nodes).length > 0,
      );
      const v2 = supportsV2Packing(snapshot?.bundle.schema_version);
      const unpackedCount = v2 ? (snapshot?.bundle.unpacked_interfaces?.length ?? 0) : 0;
      return (
        <div className="arction-desktop-view-actions">
          {view === "matrix" && (
            <button
              type="button"
              className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
              disabled={authoringBusy}
              data-testid="matrix-export-btn"
              onClick={() => setExportMatrixOpen(true)}
            >
              Export Matrix…
            </button>
          )}
          {view === "matrix" && v2 && (
            <button
              type="button"
              className="arction-desktop-btn arction-desktop-btn--sm"
              disabled={authoringBusy}
              data-testid="matrix-auto-pack-btn"
              onClick={() => setAutoPackSession({})}
            >
              {unpackedCount > 0 ? `Auto-pack (${unpackedCount})…` : "Auto-pack…"}
            </button>
          )}
          {actions.map((action) => (
            <button
              key={action.kind}
              type="button"
              className="arction-desktop-btn arction-desktop-btn--sm"
              disabled={authoringBusy}
              onClick={() => setEntityDraft({ kind: action.kind })}
            >
              {action.label}
            </button>
          ))}
          {hasCustomLayout && (
            <span className="arction-muted">Custom layout · saved</span>
          )}
          {view !== "matrix" && (<button
            type="button"
            className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
            disabled={authoringBusy || !hasCustomLayout}
            data-testid={`reset-layout-${view}`}
            onClick={() => void handleResetViewLayout(view)}
          >
            Reset Auto-Layout
          </button>)}
        </div>
      );
    },
    [snapshot, authoringBusy, handleResetViewLayout],
  );

  const renderProblemAction = useCallback(
    (problem: Problem) => {
      if (
        problem.code !== "unpacked_interface" ||
        !supportsV2Packing(snapshot?.bundle.schema_version)
      ) {
        return null;
      }
      return (
        <button
          type="button"
          className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm arction-problem-action"
          disabled={authoringBusy}
          data-testid={`problem-auto-pack-${problem.entity_id ?? "all"}`}
          onClick={() =>
            setAutoPackSession({ interfaceId: problem.entity_id ?? undefined })
          }
        >
          Auto-pack…
        </button>
      );
    },
    [snapshot?.bundle.schema_version, authoringBusy],
  );

  const renderReprogrammingAction = useCallback(() => {
    if (!supportsV2Packing(snapshot?.bundle.schema_version)) {
      return null;
    }
    return (
      <button
        type="button"
        className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
        disabled={authoringBusy}
        data-testid="reprogramming-settings-btn"
        onClick={() => setReprogSettingsOpen(true)}
      >
        Settings…
      </button>
    );
  }, [snapshot?.bundle.schema_version, authoringBusy]);

  const renderInspectorAuthoring = useCallback(
    (ctx: InspectorAuthoringContext) => (
      <EntityAuthoringForm
        key={ctx.entityId}
        onDraftChange={text => { inspectorDraft.current = text; }}
        model={ctx.model}
        entityId={ctx.entityId}
        activePowerMode={ctx.activePowerMode}
        busy={authoringBusy}
        onOpenLayout={setLayout}
        onPatchFields={handlePatchFields}
        onUpdatePartition={handleUpdatePartition}
        onSetPartitions={handleSetPartitions}
        onDeleteEntity={handleDeleteEntity}
        onJumpToYaml={handleJumpToYaml}
      />
    ),
    [
      authoringBusy,
      handlePatchFields,
      handleUpdatePartition,
      handleSetPartitions,
      handleDeleteEntity,
      handleJumpToYaml,
    ],
  );

  const headerActions = (
    <>
      <select aria-label="Project actions" value="" disabled={project.loading || authoringBusy}
        onChange={event => {
          switch (event.currentTarget.value) {
            case "new": setWizardOpen(true); break;
            case "open": void project.handlePickFolder(); break;
            case "reload": void project.handleManualReload(); break;
          }
        }}>
        <option value="">Project</option>
        <option value="new">New Project…</option>
        <option value="open">Open Folder…</option>
        {snapshot && <option value="reload">Reload</option>}
      </select>
      {snapshot && (
        <>
          <select aria-label="Create entity" value="" disabled={project.loading || authoringBusy}
            onChange={event => {
              const kind = event.currentTarget.value;
              if (kind) setEntityDraft({ kind: kind as EntityDraftKind });
            }}>
            <option value="">+ Create</option>
            <optgroup label="Governance">
              <option value="team">Team</option>
              <option value="domain">Domain</option>
            </optgroup>
            <optgroup label="Architecture">
              {Object.values(createActionsByView).flat().filter((action) =>
                isCreateActionAvailable(action, snapshot.bundle.schema_version)).map(({ kind, label }) => (
                <option key={kind} value={kind}>{label.replace("+ Add ", "")}</option>
              ))}
            </optgroup>
          </select>
          <button
            type="button"
            className="arction-desktop-btn arction-desktop-btn--secondary"
            aria-pressed={setupGuideOpen}
            onClick={handleToggleSetupGuide}
          >
            Setup Guide
          </button>
          <button
            type="button"
            className="arction-desktop-btn arction-desktop-btn--secondary"
            aria-pressed={yamlPaneExpanded}
            onClick={() => setYamlPaneExpanded((prev) => !prev)}
          >
            YAML Source
          </button>
        </>
      )}
    </>
  );

  const currentPdu = layout && snapshot?.bundle.model.pdus?.find(pdu => pdu.id === layout.pdu.id);

  return (
    <>
      <ArctionShell
        key={snapshot?.project_path ?? "empty"}
        mode="desktop"
        projectName="Arction Desktop"
        model={snapshot?.bundle ?? null}
        loading={project.loading}
        headerActions={headerActions}
        activeView={activeView}
        onActiveViewChange={setActiveView}
        locateRequest={locateRequest}
        activePowerMode={activePowerMode}
        onActivePowerModeChange={setSelectedPowerMode}
        noticeBanner={
          <>
            {recovered.map(({ id, text }, index) => (
              <div role="alert" key={index}>
                {id} was removed or renamed. Copy your unsaved fields before discarding.
                <textarea readOnly aria-label={`Recovered draft for ${id}`} value={text} />
                <button type="button" onClick={() => setRecovered(items => items.filter((_, i) => i !== index))}>
                  Discard recovered draft
                </button>
              </div>
            ))}
            <DesktopNoticeBanner
              hasOpenProject={Boolean(snapshot)}
              reloadError={project.reloadError}
              authoringError={project.authoringError}
              openError={project.openError}
              onRetryReload={() => void project.handleManualReload()}
              onDismissAuthoringError={() => project.setAuthoringError(null)}
              onDismissOpenError={() => project.setOpenError(null)}
            />
            {snapshot && setupGuideOpen && (
              <SetupGuide
                model={snapshot.bundle}
                busy={project.authoringBusy}
                onTriggerStep={handleSetupGuideTrigger}
                onLocate={(id, view = "communication") => {
                  setActiveView(view);
                  setSelectedEntityId(id);
                  setLocateRequest({ id });
                }}
                onAutoPack={(interfaceId) => setAutoPackSession({ interfaceId })}
                onDismiss={handleDismissSetupGuide}
              />
            )}
          </>
        }
        emptyState={
          <DesktopEmptyState
            loading={project.loading}
            pathInput={project.pathInput}
            openError={project.openError}
            onPathInputChange={project.setPathInput}
            onPickFolder={() => void project.handlePickFolder()}
            onNewProject={() => setWizardOpen(true)}
            onSubmitPath={handlePathSubmit}
          />
        }
        statusBar={
          <DesktopStatusBar
            projectPath={snapshot?.project_path ?? null}
            lastChangedPaths={project.lastChangedPaths}
            yamlPaneExpanded={yamlPaneExpanded}
            loading={project.loading}
            authoringBusy={project.authoringBusy}
            gitStatus={project.activeGitStatus}
            codeowners={snapshot?.codeowners}
            onSyncCodeowners={project.handleSyncCodeowners}
            onOpenImpactPreview={() => setPreviewOpen(true)}
          />
        }
        bottomPane={
          snapshot ? (
            <YamlSourcePane
              model={snapshot.bundle}
              layoutFiles={snapshot.layout_files}
              modelRevision={project.modelRevision}
              selectedEntityId={selectedEntityId}
              expanded={yamlPaneExpanded}
              jumpRequest={yamlJumpRequest}
              onToggleExpanded={() => setYamlPaneExpanded((prev) => !prev)}
              onReadFile={project.handleReadProjectFile}
              onSaveFile={project.handleSaveProjectFile}
            />
          ) : null
        }
        selectedEntityId={selectedEntityId}
        onSelectedEntityChange={id => {
          const text = inspectorDraft.current;
          if (!id && selectedEntityId && text && snapshot && !findEntity(snapshot.bundle, selectedEntityId)) {
            setRecovered(items => [...items, { id: selectedEntityId, text }]);
            inspectorDraft.current = null;
          }
          setSelectedEntityId(id);
          if (id && activeView === "matrix") handleJumpToYaml();
        }}
        revealProblemsRequest={problemsRevealRequest}
        renderViewToolbarActions={renderViewToolbarActions}
        renderInspectorAuthoring={renderInspectorAuthoring}
        renderProblemAction={renderProblemAction}
        renderReprogrammingAction={renderReprogrammingAction}
        onSaveNodeLayouts={(view, updates) =>
          void project.handleSaveNodeLayouts(view, updates)
        }
        onCanvasConnect={handleCanvasConnect}
      />
      {snapshot && layout && (
        <BitLayoutModal
          pdu={currentPdu ?? layout.pdu}
          missing={!currentPdu}
          model={snapshot.bundle}
          busy={authoringBusy}
          onPreview={resolvedBackend.previewPduLayout}
          onSave={layout.onSave}
          onClose={() => setLayout(null)}
        />
      )}
      {snapshot && previewOpen && (
        <ImpactPreview
          key={snapshot.project_path}
          backend={resolvedBackend}
          refreshRevision={project.previewRevision}
          onClose={() => setPreviewOpen(false)}
        />
      )}
      {snapshot && reprogSettingsOpen && (
        <ReprogrammingSettingsModal
          initialConfig={{
            efficiency:
              snapshot.bundle.budgets.reprogramming?.efficiency ??
              DEFAULT_REPROGRAMMING_BUDGET.efficiency,
            warning_pct:
              snapshot.bundle.budgets.reprogramming?.warning_pct ??
              DEFAULT_REPROGRAMMING_BUDGET.warning_pct,
            error_pct:
              snapshot.bundle.budgets.reprogramming?.error_pct ??
              DEFAULT_REPROGRAMMING_BUDGET.error_pct,
          }}
          busy={authoringBusy}
          onSave={handleUpdateReprogrammingBudgetConfig}
          onClose={() => setReprogSettingsOpen(false)}
        />
      )}
      {snapshot && entityDraft && (
        <EntityComposerModal
          model={snapshot.bundle}
          seed={entityDraft}
          activePowerMode={activePowerMode}
          busy={project.authoringBusy}
          onCreate={project.handleCreateEntity}
          onClose={() => setEntityDraft(null)}
        />
      )}
      {snapshot && autoPackSession && (
        <AutoPackModal
          model={snapshot.bundle}
          backend={resolvedBackend}
          initialInterfaceId={autoPackSession.interfaceId}
          busy={project.authoringBusy}
          onApply={project.handleApplyAutoPack}
          onClose={() => setAutoPackSession(null)}
        />
      )}
      {snapshot && exportMatrixOpen && (
        <ExportMatrixModal
          model={snapshot.bundle}
          backend={resolvedBackend}
          onClose={() => setExportMatrixOpen(false)}
        />
      )}
      {wizardOpen && (
        <NewProjectWizardModal
          backend={resolvedBackend}
          onCreateProject={project.handleInitProject}
          onClose={() => setWizardOpen(false)}
        />
      )}
    </>
  );
}
