import {
  buildPlannedFileTree,
  type InitWizardState,
  type PlannedFileTreeNode,
} from "../initWizardState";
import type { InitProjectPreview } from "../ipc";

function PlannedFileTreeList({
  nodes,
  root = false,
}: {
  nodes: PlannedFileTreeNode[];
  root?: boolean;
}) {
  return (
    <ul
      className={
        root
          ? "arction-wizard-tree arction-mono"
          : "arction-wizard-tree__children"
      }
      role={root ? "tree" : "group"}
      aria-label={root ? "Planned Files" : undefined}
    >
      {nodes.map((node) => (
        <li
          key={node.path}
          role="treeitem"
          aria-expanded={node.kind === "dir" ? true : undefined}
          data-path={node.path}
          className={`arction-wizard-tree__node arction-wizard-tree__node--${node.kind}`}
        >
          <span className="arction-wizard-tree__label" title={node.path}>
            {node.kind === "dir" ? `${node.name}/` : node.name}
          </span>
          {node.kind === "dir" && node.children.length > 0 && (
            <PlannedFileTreeList nodes={node.children} />
          )}
        </li>
      ))}
    </ul>
  );
}

export interface WizardReviewStepProps {
  state: InitWizardState;
  resolvedTargetDir: string;
  preview: InitProjectPreview | null;
  previewLoading: boolean;
  previewError: string | null;
  creating: boolean;
  createError: string | null;
  onRefreshPreview: () => void;
}

export function WizardReviewStep({
  state,
  resolvedTargetDir,
  preview,
  previewLoading,
  previewError,
  creating,
  createError,
  onRefreshPreview,
}: WizardReviewStepProps) {
  return (
    <div className="arction-wizard-section" data-testid="wizard-review-step">
      <div className="arction-wizard-review-summary">
        <div>
          <strong>Target Directory:</strong>{" "}
          <span className="arction-mono">{resolvedTargetDir}</span>
        </div>
        <div>
          <strong>Template:</strong> {state.template}
        </div>
        <div>
          <strong>Project:</strong>{" "}
          {state.projectName.trim() || "(derived)"}{" "}
          {state.projectId.trim() && (
            <span className="arction-mono">({state.projectId.trim()})</span>
          )}
        </div>
      </div>

      {previewLoading && (
        <p className="arction-muted">Validating planned project…</p>
      )}
      {previewError && (
        <div className="arction-authoring-error" role="alert">
          {previewError}
        </div>
      )}

      {preview && (
        <>
          <div className="arction-wizard-status-row">
            <span className="arction-mono">schema_version: {preview.schema_version}</span>
            <span>
              Validation status:{" "}
              <strong
                className={`arction-wizard-status arction-wizard-status--${preview.status}`}
              >
                {preview.status}
              </strong>
            </span>
            <button
              type="button"
              className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
              disabled={previewLoading || creating}
              onClick={onRefreshPreview}
            >
              Refresh Preview
            </button>
          </div>

          {preview.conflicts.length > 0 && (
            <div className="arction-authoring-error" role="alert">
              <strong>
                Path conflicts ({preview.conflicts.length}) — existing files will not be overwritten:
              </strong>
              <ul className="arction-wizard-list">
                {preview.conflicts.map((conflict) => (
                  <li key={conflict.path}>
                    <code>{conflict.path}</code>: {conflict.reason}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {preview.problems.length > 0 && (
            <div
              className={
                preview.status === "error"
                  ? "arction-authoring-error"
                  : "arction-wizard-warning-box"
              }
              role={preview.status === "error" ? "alert" : "status"}
            >
              <strong>Problems ({preview.problems.length}):</strong>
              <ul className="arction-wizard-list">
                {preview.problems.map((d, idx) => (
                  <li key={`${d.code}-${idx}`}>
                    <code>{d.code}</code> ({d.severity}): {d.message}
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div>
            <h4>Planned Files ({preview.planned_files.length})</h4>
            <PlannedFileTreeList
              nodes={buildPlannedFileTree(preview.planned_files)}
              root
            />
          </div>
        </>
      )}

      {createError && (
        <div className="arction-authoring-error" role="alert">
          {createError}
        </div>
      )}
    </div>
  );
}
