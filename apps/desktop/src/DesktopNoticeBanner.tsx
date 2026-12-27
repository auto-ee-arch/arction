import type { ReactNode } from "react";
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

function NoticeBanner({
  testId,
  label,
  message,
  actionLabel,
  onAction,
  children,
}: {
  testId: string;
  label: string;
  message: string;
  actionLabel: string;
  onAction: () => void;
  children?: ReactNode;
}) {
  return (
    <div
      className="arction-desktop-reload-banner"
      role="alert"
      data-testid={testId}
    >
      <div>
        <strong>{label}</strong> {message}
        {children}
      </div>
      <div className="arction-desktop-banner-actions">
        <button
          type="button"
          className="arction-desktop-btn arction-desktop-btn--secondary"
          onClick={onAction}
        >
          {actionLabel}
        </button>
      </div>
    </div>
  );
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
      <NoticeBanner
        testId="desktop-reload-error-banner"
        label="Live reload error:"
        message={reloadError.message}
        actionLabel="Retry Reload"
        onAction={onRetryReload}
      >
        {reloadError.changedPaths.length > 0 && (
          <span> [{reloadError.changedPaths.join(", ")}]</span>
        )}
        {reloadError.problems.length > 0 && (
          <span>
            {" "}
            Problems ({reloadError.problems.length}): {reloadError.problems.map((d) => d.message).join("; ")}
          </span>
        )}
      </NoticeBanner>
    );
  }

  if (authoringError) {
    return (
      <NoticeBanner
        testId="desktop-authoring-error-banner"
        label="Authoring error:"
        message={authoringError}
        actionLabel="Dismiss"
        onAction={onDismissAuthoringError}
      />
    );
  }

  if (hasOpenProject && openError) {
    return (
      <NoticeBanner
        testId="desktop-open-error-banner"
        label="Unable to open Architecture Project:"
        message={openError.message}
        actionLabel="Dismiss"
        onAction={onDismissOpenError}
      >
        {openError.problems.length > 0 && (
          <span>
            {" "}
            Problems ({openError.problems.length}): {openError.problems.map((d) => d.message).join("; ")}
          </span>
        )}
      </NoticeBanner>
    );
  }

  return null;
}
