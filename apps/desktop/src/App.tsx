import {
  ArctionShell,
  resolvePowerModes,
  type ArctionViewId,
  type CanvasConnectRequest,
  type InspectorAuthoringContext,
} from "@arction/ui";
import { useCallback, useMemo, useState, type FormEvent } from "react";
import { createActionsByView, resolveCanvasConnectDraft } from "./canvasConnect";
import { DesktopEmptyState } from "./DesktopEmptyState";
import { DesktopNoticeBanner } from "./DesktopNoticeBanner";
import { DesktopStatusBar } from "./DesktopStatusBar";
import { EntityAuthoringForm } from "./EntityAuthoringForm";
import { ImpactPreview } from "./ImpactPreview";
import { createTauriBackend, type DesktopBackend } from "./ipc";
import { NewProjectWizardModal } from "./NewProjectWizardModal";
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
  const [entityDraft, setEntityDraft] = useState<EntityDraftSeed | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [wizardOpen, setWizardOpen] = useState(false);
  const [setupGuideOpen, setSetupGuideOpen] = useState(false);
  const [yamlPaneExpanded, setYamlPaneExpanded] = useState<boolean>(false);
  const [yamlJumpRequest, setYamlJumpRequest] = useState(0);

  const project = useDesktopProject({
    backend: resolvedBackend,
    onProjectOpened: (openedSnapshot) => {
      setSelectedEntityId(null);
      setSelectedPowerMode(null);
      setEntityDraft(null);
      setYamlJumpRequest(0);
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
    onEntityCreated: (entityId) => setSelectedEntityId(entityId),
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
  } = project;

  const activePowerMode = useMemo(() => {
    if (!snapshot) return "normal";
    const modes = resolvePowerModes(snapshot.bundle);
    if (selectedPowerMode && modes.includes(selectedPowerMode)) {
      return selectedPowerMode;
    }
    return modes.includes("normal") ? "normal" : (modes[0] ?? "normal");
  }, [snapshot, selectedPowerMode]);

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
      } else {
        // Step 7 (Zero Errors): clear selection so the Budget & Diagnostics panel is visible
        setSelectedEntityId(null);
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
      const actions = createActionsByView[view];
      const hasCustomLayout = Boolean(
        snapshot?.bundle.layouts[view] &&
          Object.keys(snapshot.bundle.layouts[view].nodes).length > 0,
      );
      return (
        <div className="arction-desktop-view-actions">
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
          <select
            className="arction-desktop-select arction-desktop-select--sm"
            aria-label="Add Team or Domain"
            disabled={authoringBusy}
            value=""
            onChange={(event) => {
              const chosen = event.currentTarget.value;
              if (chosen === "team" || chosen === "domain") {
                setEntityDraft({ kind: chosen });
              }
            }}
          >
            <option value="">+ Team / Domain</option>
            <option value="team">+ Add Team</option>
            <option value="domain">+ Add Domain</option>
          </select>
          {hasCustomLayout && (
            <span className="arction-muted">Custom layout · saved</span>
          )}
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
      <button
        type="button"
        className="arction-desktop-btn"
        onClick={() => setWizardOpen(true)}
        disabled={project.loading}
      >
        New Project…
      </button>
      <button
        type="button"
        className="arction-desktop-btn arction-desktop-btn--secondary"
        onClick={() => void project.handlePickFolder()}
        disabled={project.loading}
      >
        Open Folder…
      </button>
      {snapshot && (
        <>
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
          <button
            type="button"
            className="arction-desktop-btn arction-desktop-btn--secondary"
            onClick={() => void project.handleManualReload()}
            disabled={project.loading}
          >
            Reload
          </button>
        </>
      )}
    </>
  );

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
        activePowerMode={activePowerMode}
        onActivePowerModeChange={setSelectedPowerMode}
        noticeBanner={
          <>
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
        onSelectedEntityChange={setSelectedEntityId}
        renderViewToolbarActions={renderViewToolbarActions}
        renderInspectorAuthoring={renderInspectorAuthoring}
        onSaveNodeLayouts={(view, updates) =>
          void project.handleSaveNodeLayouts(view, updates)
        }
        onCanvasConnect={handleCanvasConnect}
      />
      {snapshot && previewOpen && (
        <ImpactPreview
          key={snapshot.project_path}
          backend={resolvedBackend}
          refreshRevision={project.previewRevision}
          onClose={() => setPreviewOpen(false)}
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
