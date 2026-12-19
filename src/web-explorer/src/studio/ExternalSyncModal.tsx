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

export type AutoMergedEntry = {
  path: string;
  entity_id: string;
  kind: string;
  action: string;
  fields_from_local: string[];
  fields_from_disk: string[];
};

export type FieldConflictEntry = {
  conflict_key: string;
  path: string;
  entity_id: string;
  kind: string;
  field_path: string;
  base_value: unknown;
  local_value: unknown;
  remote_value: unknown;
};

export type ReferenceConflictEntry = {
  conflict_key: string;
  deleted_entity_id: string;
  deleted_by: string;
  renamed_to?: string | null;
  referencing_entity_id: string;
  referencing_file: string;
  reference_path: string;
  message: string;
};

export type ExternalReview = {
  revision: number;
  has_conflicts?: boolean;
  affected_views?: string[];
  auto_merged?: AutoMergedEntry[];
  field_conflicts?: FieldConflictEntry[];
  reference_conflicts?: ReferenceConflictEntry[];
  file_conflicts?: string[];
  files: ExternalFile[];
};

export type Resolution = 'studio' | 'disk' | { text: string };
export type FieldResolution = 'local' | 'disk' | { value: unknown };
export type ReferenceResolution = 'restore_entity' | 'repoint' | 'keep_deletion';

export type ExternalMergePayload = {
  resolutions: Record<string, Resolution>;
  field_resolutions?: Record<string, FieldResolution>;
  reference_resolutions?: Record<string, ReferenceResolution>;
};

function fmtVal(val: unknown): string {
  if (val === undefined) return '(absent)';
  if (val === null) return 'null';
  if (typeof val === 'string') return val;
  return JSON.stringify(val, null, 2);
}

export function ExternalChanges({
  review,
  close,
  merge,
  busy,
  error,
}: {
  review: ExternalReview;
  close: () => void;
  merge: (payload: ExternalMergePayload) => void;
  busy: boolean;
  error: string;
}) {
  const [results, setResults] = useState<Record<string, Resolution>>({});
  const [fieldRes, setFieldRes] = useState<Record<string, FieldResolution>>({});
  const [customDraft, setCustomDraft] = useState<Record<string, string>>({});
  const [refRes, setRefRes] = useState<Record<string, ReferenceResolution>>({});

  const fieldConflicts = review.field_conflicts ?? [];
  const refConflicts = review.reference_conflicts ?? [];
  const fileConflicts = review.file_conflicts ?? [];
  const autoMerged = review.auto_merged ?? [];
  const affectedViews = review.affected_views ?? [];

  const usesSemantic =
    fieldConflicts.length > 0 || refConflicts.length > 0 || autoMerged.length > 0 || affectedViews.length > 0;

  const missingFieldRes = fieldConflicts.some((fc) => !(fc.conflict_key in fieldRes));
  const missingRefRes = refConflicts.some((rc) => !(rc.conflict_key in refRes));
  const legacyFileConflicts = usesSemantic
    ? fileConflicts
    : review.files.filter((f) => f.conflict).map((f) => f.path);
  const missingFileRes = legacyFileConflicts.some((path) => !results[path]);
  const canApply = !busy && !missingFieldRes && !missingRefRes && !missingFileRes;

  function applyMerge() {
    if (fieldConflicts.length > 0 || refConflicts.length > 0) {
      merge({
        resolutions: results,
        field_resolutions: fieldRes,
        reference_resolutions: refRes,
      });
    } else {
      merge({ resolutions: results });
    }
  }

  return (
    <div className="shade">
      <div
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-label="External project changes"
        data-testid="external-sync-modal"
        style={{ maxWidth: 920, width: '92vw' }}
      >
        <h2>Object-Level Three-Way Merge (External Git / Disk Changes)</h2>
        {error && <p role="alert">{error}</p>}
        <p>
          Disjoint object and field edits merge automatically. Resolve any same-field or
          delete/rename reference conflicts below. Cancelling leaves both disk and Studio unchanged.
        </p>

        {affectedViews.length > 0 && (
          <div
            data-testid="merge-affected-views"
            style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', marginBottom: 10 }}
          >
            <strong style={{ fontSize: 12 }}>Affected Studio views:</strong>
            {affectedViews.map((v) => (
              <span key={v} className="v08-badge info">
                {v}
              </span>
            ))}
          </div>
        )}

        <section style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {autoMerged.length > 0 && (
            <div className="v08-card" data-testid="merge-auto-merged">
              <strong>Auto-Merged Objects ({autoMerged.length})</strong>
              <div className="v08-table-wrap">
                <table className="v08-table">
                  <thead>
                    <tr>
                      <th>Entity</th>
                      <th>Kind</th>
                      <th>Action</th>
                      <th>Local Fields</th>
                      <th>Disk Fields</th>
                    </tr>
                  </thead>
                  <tbody>
                    {autoMerged.map((m, idx) => (
                      <tr key={`${m.path}:${m.entity_id}:${idx}`}>
                        <td><code>{m.entity_id}</code></td>
                        <td>{m.kind}</td>
                        <td><span className="v08-badge ok">{m.action}</span></td>
                        <td>{m.fields_from_local.join(', ') || '—'}</td>
                        <td>{m.fields_from_disk.join(', ') || '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {fieldConflicts.length > 0 && (
            <div className="v08-card" data-testid="merge-field-conflicts">
              <strong>Field-Level Conflicts Requiring Resolution ({fieldConflicts.length})</strong>
              {fieldConflicts.map((fc) => {
                const chosen = fieldRes[fc.conflict_key];
                const mode =
                  chosen === 'local'
                    ? 'local'
                    : chosen === 'disk'
                      ? 'disk'
                      : chosen && typeof chosen === 'object'
                        ? 'custom'
                        : '';
                return (
                  <div
                    key={fc.conflict_key}
                    className="v08-card"
                    style={{ borderColor: '#f59e0b', gap: 8 }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
                      <span>
                        <code>{fc.entity_id}</code> · <strong>{fc.field_path}</strong>{' '}
                        <span className="v08-muted">({fc.path})</span>
                      </span>
                      <span className="v08-badge warn">Conflict</span>
                    </div>
                    <div
                      style={{
                        display: 'grid',
                        gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
                        gap: 8,
                      }}
                    >
                      <div>
                        <div className="v08-muted" style={{ fontSize: 11 }}>Base</div>
                        <pre style={{ margin: 0, fontSize: 11, whiteSpace: 'pre-wrap' }}>
                          {fmtVal(fc.base_value)}
                        </pre>
                      </div>
                      <div>
                        <div className="v08-muted" style={{ fontSize: 11 }}>Local (Studio)</div>
                        <pre style={{ margin: 0, fontSize: 11, whiteSpace: 'pre-wrap' }}>
                          {fmtVal(fc.local_value)}
                        </pre>
                      </div>
                      <div>
                        <div className="v08-muted" style={{ fontSize: 11 }}>Disk (Git)</div>
                        <pre style={{ margin: 0, fontSize: 11, whiteSpace: 'pre-wrap' }}>
                          {fmtVal(fc.remote_value)}
                        </pre>
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                      <label style={{ fontSize: 12 }}>
                        Resolution{' '}
                        <select
                          aria-label={`Resolve ${fc.entity_id}.${fc.field_path}`}
                          value={mode}
                          onChange={(e) => {
                            const v = e.target.value;
                            const next = { ...fieldRes };
                            if (v === 'local' || v === 'disk') {
                              next[fc.conflict_key] = v;
                            } else if (v === 'custom') {
                              const initial =
                                customDraft[fc.conflict_key] ?? fmtVal(fc.local_value);
                              setCustomDraft({ ...customDraft, [fc.conflict_key]: initial });
                              next[fc.conflict_key] = { value: initial };
                            } else {
                              delete next[fc.conflict_key];
                            }
                            setFieldRes(next);
                          }}
                        >
                          <option value="">Choose resolution…</option>
                          <option value="local">Keep Local (Studio)</option>
                          <option value="disk">Keep Disk (Git)</option>
                          <option value="custom">Custom Value</option>
                        </select>
                      </label>
                      {mode === 'custom' && (
                        <input
                          type="text"
                          aria-label={`Custom value for ${fc.entity_id}.${fc.field_path}`}
                          value={customDraft[fc.conflict_key] ?? ''}
                          onChange={(e) => {
                            const raw = e.target.value;
                            setCustomDraft({ ...customDraft, [fc.conflict_key]: raw });
                            let parsed: unknown = raw;
                            try {
                              parsed = JSON.parse(raw);
                            } catch {
                              parsed = raw;
                            }
                            setFieldRes({ ...fieldRes, [fc.conflict_key]: { value: parsed } });
                          }}
                          style={{ flex: 1, minWidth: 160 }}
                        />
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {refConflicts.length > 0 && (
            <div className="v08-card" data-testid="merge-reference-conflicts">
              <strong>Delete / Rename Reference Conflicts ({refConflicts.length})</strong>
              {refConflicts.map((rc) => (
                <div key={rc.conflict_key} className="v08-banner err" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 6 }}>
                  <div>
                    <strong><code>{rc.deleted_entity_id}</code></strong> deleted/renamed on{' '}
                    <code>{rc.deleted_by}</code> — referenced by{' '}
                    <code>{rc.referencing_entity_id}</code> ({rc.referencing_file}: {rc.reference_path})
                  </div>
                  <label style={{ fontSize: 12 }}>
                    Reference resolution{' '}
                    <select
                      aria-label={`Resolve reference ${rc.deleted_entity_id}`}
                      value={refRes[rc.conflict_key] ?? ''}
                      onChange={(e) => {
                        const v = e.target.value as ReferenceResolution | '';
                        const next = { ...refRes };
                        if (v) next[rc.conflict_key] = v;
                        else delete next[rc.conflict_key];
                        setRefRes(next);
                      }}
                    >
                      <option value="">Choose resolution…</option>
                      <option value="restore_entity">Restore deleted entity</option>
                      {rc.renamed_to && (
                        <option value="repoint">Repoint references to {rc.renamed_to}</option>
                      )}
                      <option value="keep_deletion">Keep deletion (resolve manually later)</option>
                    </select>
                  </label>
                </div>
              ))}
            </div>
          )}

          <details open={!usesSemantic || legacyFileConflicts.length > 0 || undefined}>
            <summary>File Snapshots ({review.files.length})</summary>
            {review.files.map((file) => {
              const needsFileRes = legacyFileConflicts.includes(file.path);
              return (
                <details key={file.path} open={needsFileRes || undefined}>
                  <summary>
                    {file.path} · {needsFileRes ? 'File Conflict' : file.conflict ? 'Object Conflicts Above' : 'Ready to reload'}
                  </summary>
                  {(['base', 'studio', 'disk', 'merged'] as const).map((side) => (
                    <details key={side} open={needsFileRes && side !== 'merged' ? true : undefined}>
                      <summary>{side}</summary>
                      <pre>{file[side] ?? '(file absent)'}</pre>
                    </details>
                  ))}
                  {needsFileRes && (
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
              );
            })}
          </details>
        </section>

        <footer className="inline">
          <button disabled={busy} onClick={close}>
            Later
          </button>
          <button disabled={!canApply} onClick={applyMerge}>
            Reload and keep edits
          </button>
        </footer>
      </div>
    </div>
  );
}
