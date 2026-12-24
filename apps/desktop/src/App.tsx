import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { ArctionShell } from "@arction/ui";
import {
  createTauriBackend,
  formatDesktopError,
  type DesktopBackend,
  type DesktopErrorDisplay,
  type DesktopProjectSnapshot,
  type DesktopReloadEvent,
  type GitStatus,
} from "./ipc";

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
    } catch (err: unknown) {
      const formatted = formatDesktopError(err);
      setReloadError({
        message: formatted.message,
        diagnostics: formatted.diagnostics,
        changedPaths: [],
      });
    }
  }, [resolvedBackend, snapshot]);

  const handlePathSubmit = useCallback(
    (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      void openProjectAtPath(pathInput);
    },
    [openProjectAtPath, pathInput],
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
      } else {
        setGitStatus(event.git_status);
        setReloadError({
          message: event.message,
          diagnostics: event.diagnostics,
          changedPaths: event.changed_paths,
        });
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
        <button
          type="button"
          className="arction-desktop-btn arction-desktop-btn--secondary"
          onClick={() => void handleManualReload()}
          disabled={loading}
        >
          Reload
        </button>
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
    />
  );
}
