import type { DesktopProjectSnapshot, GitStatus } from "./ipc";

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

export interface DesktopStatusBarProps {
  projectPath: string | null;
  lastChangedPaths: string[];
  yamlPaneExpanded: boolean;
  loading: boolean;
  authoringBusy: boolean;
  codeowners: DesktopProjectSnapshot["codeowners"];
  onSyncCodeowners: () => void;
  gitStatus: GitStatus | null;
  onOpenImpactPreview: () => void;
}

export function DesktopStatusBar({
  projectPath,
  lastChangedPaths,
  yamlPaneExpanded,
  loading,
  authoringBusy,
  codeowners,
  onSyncCodeowners,
  gitStatus,
  onOpenImpactPreview,
}: DesktopStatusBarProps) {
  return (
    <footer
      className="arction-desktop-status-bar"
      role="status"
      aria-label="Desktop Status Bar"
      data-testid="desktop-status-bar"
    >
      <div className="arction-desktop-status-bar__group">
        <span className="arction-mono" data-testid="status-project-path">
          {projectPath ?? "No Architecture Project open"}
        </span>
        {projectPath && (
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
        {codeowners?.status === "drift" && (
          <>
            <span className="arction-desktop-status-pill arction-desktop-status-pill--git-dirty">
              CODEOWNERS out of date
            </span>
            <button
              className="arction-desktop-btn arction-desktop-btn--sm"
              disabled={loading || authoringBusy}
              aria-label="Sync CODEOWNERS"
              title="Regenerate .github/CODEOWNERS from saved Owners"
              onClick={onSyncCodeowners}
            >
              Sync
            </button>
          </>
        )}
        {codeowners?.status === "current" && <span>CODEOWNERS current</span>}
        {codeowners?.status === "unavailable" && (
          <span title={codeowners.message}>CODEOWNERS unavailable</span>
        )}
        {yamlPaneExpanded && <span>Ctrl/Cmd+S · Save YAML</span>}
        {projectPath && (
          <button
            className="arction-desktop-btn arction-desktop-btn--sm"
            disabled={!gitStatus?.is_git_repo || loading || authoringBusy}
            title={
              gitStatus?.is_git_repo
                ? undefined
                : "Open a Git repository with Git installed to preview changes"
            }
            onClick={onOpenImpactPreview}
          >
            Local Impact Preview
          </button>
        )}
        {gitStatus && (
          <span
            className={`arction-desktop-status-pill${
              gitStatus.is_git_repo && gitStatus.modified_files > 0
                ? " arction-desktop-status-pill--git-dirty"
                : ""
            }`}
            data-testid="status-git"
          >
            {formatGitStatusLabel(gitStatus)}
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
}
