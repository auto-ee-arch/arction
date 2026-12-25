import {
  ArctionShell,
  type ArctionViewId,
  type CanvasConnectRequest,
  type InspectorAuthoringContext,
} from "@arction/ui";
import { useCallback, useMemo, useState, type FormEvent } from "react";
import { relationByView, resolveCanvasConnectDraft } from "./canvasConnect";
import { DesktopEmptyState } from "./DesktopEmptyState";
import { DesktopNoticeBanner } from "./DesktopNoticeBanner";
import { DesktopStatusBar } from "./DesktopStatusBar";
import { EntityAuthoringForm } from "./EntityAuthoringForm";
import { ImpactPreview } from "./ImpactPreview";
import { createTauriBackend, type DesktopBackend } from "./ipc";
import {
  RelationComposerModal,
  type RelationDraftSeed,
} from "./RelationComposerModal";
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

  const [selectedEntityId, setSelectedEntityId] = useState<string | null>(null);
  const [relationDraft, setRelationDraft] = useState<RelationDraftSeed | null>(
    null,
  );
  const [previewOpen, setPreviewOpen] = useState(false);
  const [yamlPaneExpanded, setYamlPaneExpanded] = useState<boolean>(false);
  const [yamlJumpRequest, setYamlJumpRequest] = useState(0);

  const project = useDesktopProject({
    backend: resolvedBackend,
    onProjectOpened: () => {
      setSelectedEntityId(null);
      setRelationDraft(null);
      setYamlJumpRequest(0);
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
    handleDeleteEntity,
  } = project;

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
        setRelationDraft(draft);
      }
    },
    [snapshot],
  );

  const handleJumpToYaml = useCallback(() => {
    setYamlPaneExpanded(true);
    setYamlJumpRequest((seq) => seq + 1);
  }, []);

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

  const headerActions = (
    <>
      <button
        type="button"
        className="arction-desktop-btn"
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
        noticeBanner={
          <DesktopNoticeBanner
            hasOpenProject={Boolean(snapshot)}
            reloadError={project.reloadError}
            authoringError={project.authoringError}
            openError={project.openError}
            onRetryReload={() => void project.handleManualReload()}
            onDismissAuthoringError={() => project.setAuthoringError(null)}
            onDismissOpenError={() => project.setOpenError(null)}
          />
        }
        emptyState={
          <DesktopEmptyState
            loading={project.loading}
            pathInput={project.pathInput}
            openError={project.openError}
            onPathInputChange={project.setPathInput}
            onPickFolder={() => void project.handlePickFolder()}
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
      {snapshot && relationDraft && (
        <RelationComposerModal
          model={snapshot.bundle}
          seed={relationDraft}
          busy={project.authoringBusy}
          onCreate={project.handleCreateEntity}
          onClose={() => setRelationDraft(null)}
        />
      )}
    </>
  );
}
