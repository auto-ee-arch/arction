import { useState } from 'react';

export type ExternalStatus = {
  changed: boolean;
  revision: number;
  error?: string;
  files?: { path: string; kind: string }[];
};

export type ExternalFile = {
  path: string;
  base: string | null;
  studio: string | null;
  disk: string | null;
  merged: string | null;
  conflict: boolean;
};

export type ExternalReview = { revision: number; files: ExternalFile[] };
export type Resolution = 'studio' | 'disk' | { text: string };

export function ExternalChanges({
  review,
  close,
  merge,
  busy,
  error,
}: {
  review: ExternalReview;
  close: () => void;
  merge: (resolutions: Record<string, Resolution>) => void;
  busy: boolean;
  error: string;
}) {
  const [results, setResults] = useState<Record<string, Resolution>>({});
  return (
    <div className="shade">
      <div className="modal" role="dialog" aria-modal="true" aria-label="External project changes">
        <h2>Review external project changes</h2>
        {error && <p role="alert">{error}</p>}
        <p>Reload applies disk changes, keeps nonconflicting Studio edits and never writes to disk.</p>
        <section>
          {review.files.map((file) => (
            <details key={file.path} open={file.conflict || undefined}>
              <summary>
                {file.path} · {file.conflict ? 'Conflict' : 'Ready to reload'}
              </summary>
              {(['base', 'studio', 'disk', 'merged'] as const).map((side) => (
                <details key={side} open={file.conflict && side !== 'merged' ? true : undefined}>
                  <summary>{side}</summary>
                  <pre>{file[side] ?? '(file absent)'}</pre>
                </details>
              ))}
              {file.conflict && (
                <>
                  <label>
                    Resolution
                    <select
                      value={
                        typeof results[file.path] === 'object'
                          ? 'manual'
                          : String(results[file.path] ?? '')
                      }
                      onChange={(event) => {
                        const value = event.target.value;
                        const updated = { ...results };
                        if (value === 'manual') updated[file.path] = { text: file.studio ?? '' };
                        else if (value === 'studio' || value === 'disk') updated[file.path] = value;
                        else delete updated[file.path];
                        setResults(updated);
                      }}
                    >
                      <option value="">Choose a resolution</option>
                      <option value="studio">Keep Studio</option>
                      <option value="disk">Keep disk</option>
                      <option value="manual">Edit YAML manually</option>
                    </select>
                  </label>
                  {typeof results[file.path] === 'object' && (
                    <textarea
                      aria-label={`Merged YAML for ${file.path}`}
                      value={(results[file.path] as { text: string }).text}
                      onChange={(event) =>
                        setResults({ ...results, [file.path]: { text: event.target.value } })
                      }
                    />
                  )}
                </>
              )}
            </details>
          ))}
        </section>
        <footer className="inline">
          <button disabled={busy} onClick={close}>
            Later
          </button>
          <button
            disabled={busy || review.files.some((f) => f.conflict && !results[f.path])}
            onClick={() => merge(results)}
          >
            Reload and keep edits
          </button>
        </footer>
      </div>
    </div>
  );
}
