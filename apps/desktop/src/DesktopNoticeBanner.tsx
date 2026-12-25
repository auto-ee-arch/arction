import type { DesktopErrorDisplay } from "./ipc";

export interface ReloadBannerState extends DesktopErrorDisplay {
  changedPaths: string[];
}

export interface DesktopNoticeBannerProps {
  hasOpenProject: boolean;
  reloadError: ReloadBannerState | null;
  authoringError: string | null;
  openError: DesktopErrorDisplay | null;
  onRetryReload: () => void;
  onDismissAuthoringError: () => void;
  onDismissOpenError: () => void;
}

export function DesktopNoticeBanner({
  hasOpenProject,
  reloadError,
  authoringError,
  openError,
  onRetryReload,
  onDismissAuthoringError,
  onDismissOpenError,
}: DesktopNoticeBannerProps) {
  if (reloadError) {
    return (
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
            onClick={onRetryReload}
          >
            Retry Reload
          </button>
        </div>
      </div>
    );
  }

  if (authoringError) {
    return (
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
            onClick={onDismissAuthoringError}
          >
            Dismiss
          </button>
        </div>
      </div>
    );
  }

  if (hasOpenProject && openError) {
    return (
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
            onClick={onDismissOpenError}
          >
            Dismiss
          </button>
        </div>
      </div>
    );
  }

  return null;
}
