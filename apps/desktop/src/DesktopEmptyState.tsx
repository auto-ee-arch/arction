import type { FormEvent } from "react";
import type { DesktopErrorDisplay } from "./ipc";

export interface DesktopEmptyStateProps {
  loading: boolean;
  pathInput: string;
  openError: DesktopErrorDisplay | null;
  onPathInputChange: (value: string) => void;
  onPickFolder: () => void;
  onSubmitPath: (event: FormEvent<HTMLFormElement>) => void;
}

export function DesktopEmptyState({
  loading,
  pathInput,
  openError,
  onPathInputChange,
  onPickFolder,
  onSubmitPath,
}: DesktopEmptyStateProps) {
  return (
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
          onClick={onPickFolder}
          disabled={loading}
        >
          Open Project Folder…
        </button>
      </div>
      <form className="arction-desktop-path-form" onSubmit={onSubmitPath}>
        <input
          type="text"
          aria-label="Architecture Project Path"
          placeholder="/path/to/architecture-project"
          value={pathInput}
          onChange={(e) => onPathInputChange(e.target.value)}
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
}
