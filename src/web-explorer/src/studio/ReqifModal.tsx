/**
 * Local file-based OMG ReqIF 1.2 import preview & export modal (COL03, ADR 0051).
 */

import { useState } from 'react';
import type { ReqifPreviewReport } from '../types/v09';
import type { Data, State } from './model';
import './v08Views.css';

export function ReqifModal({
  open,
  readOnly,
  request,
  onApplied,
  onClose,
}: {
  open: boolean;
  readOnly: boolean;
  request: (method: string, params: Data) => Promise<any>;
  onApplied: (state: State, message: string) => void;
  onClose: () => void;
}) {
  const [filename, setFilename] = useState('requirements.reqif');
  const [content, setContent] = useState('');
  const [preview, setPreview] = useState<ReqifPreviewReport | null>(null);
  const [exportXml, setExportXml] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');

  if (!open) return null;

  async function handleFileSelect(file: File | null) {
    if (!file) return;
    setFilename(file.name);
    const text = await file.text();
    setContent(text);
    setPreview(null);
    setError('');
  }

  async function handlePreview() {
    if (!content.trim()) {
      setError('Select a local .reqif file or paste ReqIF 1.2 XML first.');
      return;
    }
    setBusy(true);
    setError('');
    setStatus('');
    try {
      const res = (await request('reqif.previewImport', {
        filename,
        content,
      })) as ReqifPreviewReport;
      setPreview(res);
    } catch (e: any) {
      setError(e?.message ?? String(e));
    } finally {
      setBusy(false);
    }
  }

  async function handleApply() {
    if (!content.trim() || readOnly) return;
    setBusy(true);
    setError('');
    try {
      const res = await request('reqif.applyImport', { filename, content });
      if (res?.state) {
        onApplied(
          res.state,
          `ReqIF sync applied (+${res.preview?.added?.length ?? 0}, ~${res.preview?.updated?.length ?? 0}, !${res.preview?.externally_deleted?.length ?? 0} retained)`,
        );
      }
      setStatus('ReqIF 1.2 import applied (single-step Undo available).');
      setPreview(res?.preview ?? null);
    } catch (e: any) {
      setError(e?.message ?? String(e));
    } finally {
      setBusy(false);
    }
  }

  async function handleExport() {
    setBusy(true);
    setError('');
    try {
      const res = await request('reqif.export', {});
      const xml = String(res?.xml ?? '');
      setExportXml(xml);
      setStatus(
        `Exported ${res?.exchange_report?.mapped_entities?.requirements ?? 0} requirement(s) to ReqIF 1.2 XML.`,
      );
      if (xml && typeof URL.createObjectURL === 'function') {
        const blob = new Blob([xml], { type: 'application/xml;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'arction-requirements.reqif';
        a.click();
        URL.revokeObjectURL(url);
      }
    } catch (e: any) {
      setError(e?.message ?? String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="shade">
      <div
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-label="ReqIF 1.2 Local Exchange"
        data-testid="reqif-modal"
        style={{ maxWidth: 880, width: '92vw' }}
      >
        <h2>ReqIF 1.2 Local Requirements Exchange</h2>
        <p className="v08-muted">
          Idempotent matching by <code>external_id</code>. Updates preserve local functional links
          and mark <code>suspect_review</code>. Externally deleted referenced requirements are never
          silently deleted.
        </p>

        {error && <div className="v08-banner err" role="alert">{error}</div>}
        {status && <div className="v08-banner ok" role="status">{status}</div>}

        <section style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <label style={{ fontSize: 12 }}>
              Load local .reqif file{' '}
              <input
                type="file"
                accept=".reqif,.xml"
                aria-label="ReqIF file"
                onChange={(e) => void handleFileSelect(e.target.files?.[0] ?? null)}
              />
            </label>
            <button type="button" disabled={busy} onClick={() => void handlePreview()}>
              Preview ReqIF Import
            </button>
            <button
              type="button"
              className="primary"
              disabled={busy || readOnly || !preview}
              onClick={() => void handleApply()}
            >
              Apply ReqIF Import
            </button>
            <button type="button" disabled={busy} onClick={() => void handleExport()}>
              Export ReqIF 1.2
            </button>
          </div>

          <textarea
            aria-label="ReqIF XML content"
            placeholder="Or paste OMG ReqIF 1.2 XML here…"
            value={content}
            onChange={(e) => {
              setContent(e.target.value);
              setPreview(null);
            }}
            rows={5}
            style={{ fontFamily: 'monospace', fontSize: 11 }}
          />

          {preview && (
            <div className="v08-card" data-testid="reqif-preview-summary">
              <strong>
                Import Preview — {preview.source_name}: +{preview.added.length} added · ~
                {preview.updated.length} updated · ={preview.unchanged_count} unchanged · !
                {preview.externally_deleted.length} externally deleted (retained)
              </strong>

              {preview.externally_deleted.length > 0 && (
                <div className="v08-banner warn" data-testid="reqif-ext-deleted">
                  <div>
                    <strong>Externally deleted requirements retained (never silently deleted):</strong>
                    <ul style={{ margin: '4px 0 0 18px' }}>
                      {preview.externally_deleted.map((d) => (
                        <li key={d.id}>
                          <code>{d.id}</code> ({d.title}) — {d.impacted_references.length} local
                          reference(s) impacted
                        </li>
                      ))}
                    </ul>
                  </div>
                </div>
              )}

              {preview.updated.length > 0 && (
                <div className="v08-table-wrap">
                  <table className="v08-table">
                    <thead>
                      <tr>
                        <th>Requirement</th>
                        <th>Changed Fields</th>
                        <th>Suspect Review</th>
                        <th>Impacted Local Refs</th>
                      </tr>
                    </thead>
                    <tbody>
                      {preview.updated.map((u) => (
                        <tr key={u.id}>
                          <td><code>{u.id}</code> · {u.title}</td>
                          <td>{u.changed_fields.join(', ')}</td>
                          <td>
                            <span className={`v08-badge ${u.suspect_review ? 'warn' : 'ok'}`}>
                              {u.suspect_review ? 'suspect_review=true' : 'unchanged'}
                            </span>
                          </td>
                          <td>{u.impacted_references.map((r) => r.entity_id).join(', ') || '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {preview.added.length > 0 && (
                <div style={{ fontSize: 12 }}>
                  <strong>Added ({preview.added.length}):</strong>{' '}
                  {preview.added.map((a) => `${a.id} (${a.title})`).join(', ')}
                </div>
              )}

              {preview.exchange_report.unsupported_fields.length > 0 && (
                <div className="v08-muted" style={{ fontSize: 12 }}>
                  <strong>Unsupported vendor extensions reported:</strong>{' '}
                  {preview.exchange_report.unsupported_fields
                    .map((f) => `${f.field} (${f.reason})`)
                    .join('; ')}
                </div>
              )}
            </div>
          )}

          {exportXml && (
            <details>
              <summary>Exported ReqIF 1.2 XML ({exportXml.length} bytes)</summary>
              <pre style={{ maxHeight: 200, overflow: 'auto', fontSize: 11 }}>{exportXml}</pre>
            </details>
          )}
        </section>

        <footer className="inline">
          <button type="button" onClick={onClose}>
            Close
          </button>
        </footer>
      </div>
    </div>
  );
}
