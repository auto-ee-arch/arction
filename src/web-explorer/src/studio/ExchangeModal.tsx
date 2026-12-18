import { useEffect, useState } from 'react';
import { ArrowDownToLine, ArrowUpFromLine, Table, X } from 'lucide-react';
import type { Data, State } from './model';

export interface ExchangeModalProps {
  readOnly?: boolean;
  request: (method: string, params?: Data) => Promise<any>;
  onApplied: (state: State) => void;
  onClose: () => void;
}

type ExchangeTab = 'import' | 'export' | 'matrix';

export function ExchangeModal({
  readOnly = false,
  request,
  onApplied,
  onClose,
}: ExchangeModalProps) {
  const [tab, setTab] = useState<ExchangeTab>('import');
  const [matrix, setMatrix] = useState<Record<string, Data> | null>(null);
  const [fmt, setFmt] = useState<'dbc' | 'ldf' | 'arxml'>('ldf');
  const [busId, setBusId] = useState('bus:imported_bus');
  const [bitrateKbps, setBitrateKbps] = useState('500');
  const [strategy, setStrategy] = useState<'skip' | 'update' | 'create'>('skip');
  const [content, setContent] = useState('');
  const [filename, setFilename] = useState('import.ldf');
  const [preview, setPreview] = useState<Data | null>(null);

  const [exportFmt, setExportFmt] = useState<'dbc' | 'ldf' | 'arxml'>('dbc');
  const [exportVer, setExportVer] = useState('2.1');
  const [exportResult, setExportResult] = useState<Data | null>(null);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    void request('exchange.matrix', {})
      .then((res) => setMatrix(res?.formats ?? null))
      .catch(() => setMatrix(null));
  }, [request]);

  async function previewImport() {
    setBusy(true);
    setError('');
    try {
      const res = await request('exchange.previewImport', {
        format: fmt,
        content,
        filename,
        bus_id: fmt === 'arxml' ? undefined : busId.trim(),
        bitrate_kbps: fmt === 'dbc' ? Number(bitrateKbps) || 500 : undefined,
        conflict_strategy: strategy,
      });
      setPreview(res);
    } catch (err) {
      setPreview(null);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function applyImport() {
    setBusy(true);
    setError('');
    try {
      const res = await request('exchange.applyImport', {
        format: fmt,
        content,
        filename,
        bus_id: fmt === 'arxml' ? undefined : busId.trim(),
        bitrate_kbps: fmt === 'dbc' ? Number(bitrateKbps) || 500 : undefined,
        conflict_strategy: strategy,
      });
      if (res?.state) {
        onApplied(res.state);
        onClose();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function runExport() {
    setBusy(true);
    setError('');
    try {
      const res = await request('exchange.export', {
        format: exportFmt,
        export_version: exportFmt === 'dbc' ? undefined : exportVer,
      });
      setExportResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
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
        aria-label="Loss-Aware Format Exchange"
        style={{ width: 'min(840px, 95vw)', maxHeight: '90vh', overflowY: 'auto' }}
      >
        <div className="inline">
          <h2 style={{ margin: 0 }}>Format Exchange (DBC / LDF / ARXML)</h2>
          <span />
          <button type="button" aria-label="Close" onClick={onClose}>
            <X size={15} />
          </button>
        </div>

        <div className="inline" style={{ marginTop: 10 }}>
          <button
            type="button"
            className={tab === 'import' ? 'primary' : ''}
            onClick={() => {
              setTab('import');
              setError('');
            }}
          >
            <ArrowDownToLine size={14} /> Import Preview
          </button>
          <button
            type="button"
            className={tab === 'export' ? 'primary' : ''}
            onClick={() => {
              setTab('export');
              setError('');
            }}
          >
            <ArrowUpFromLine size={14} /> Export
          </button>
          <button
            type="button"
            className={tab === 'matrix' ? 'primary' : ''}
            onClick={() => {
              setTab('matrix');
              setError('');
            }}
          >
            <Table size={14} /> Support Matrix
          </button>
        </div>

        {error && <p role="alert" className="warning" style={{ marginTop: 10 }}>{error}</p>}

        {tab === 'matrix' && (
          <div style={{ marginTop: 12, display: 'grid', gap: 10 }}>
            {!matrix ? (
              <p>Loading format support matrix…</p>
            ) : (
              Object.entries(matrix).map(([key, spec]) => (
                <div
                  key={key}
                  style={{ border: '1px solid #cbd5e1', borderRadius: 6, padding: 10, fontSize: 12 }}
                >
                  <strong>
                    {spec.name} ({key.toUpperCase()}) · Versions: {(spec.versions ?? []).join(', ')}
                  </strong>
                  <div style={{ marginTop: 6 }}>
                    <b>Supported fields:</b> {(spec.supported_fields ?? []).join('; ')}
                  </div>
                  <div style={{ marginTop: 4 }}>
                    <b>Explicitly reported unsupported constructs (never silently dropped):</b>{' '}
                    {(spec.unsupported_fields ?? []).join('; ')}
                  </div>
                </div>
              ))
            )}
          </div>
        )}

        {tab === 'import' && (
          <div style={{ marginTop: 12, display: 'grid', gap: 10 }}>
            <div className="inline" style={{ flexWrap: 'wrap', gap: 8 }}>
              <label>
                Format
                <select
                  aria-label="Import Format"
                  value={fmt}
                  onChange={(e) => {
                    const next = e.target.value as typeof fmt;
                    setFmt(next);
                    setFilename(`import.${next}`);
                    setPreview(null);
                  }}
                >
                  <option value="dbc">Vector DBC (CAN / CAN-FD)</option>
                  <option value="ldf">LIN Description File (LDF 2.1 / 2.2)</option>
                  <option value="arxml">AUTOSAR ARXML (r20-11..r26-11)</option>
                </select>
              </label>
              {fmt !== 'arxml' && (
                <label>
                  Target Bus ID
                  <input value={busId} onChange={(e) => setBusId(e.target.value)} />
                </label>
              )}
              {fmt === 'dbc' && (
                <label>
                  Bitrate (kbps)
                  <input
                    type="number"
                    value={bitrateKbps}
                    onChange={(e) => setBitrateKbps(e.target.value)}
                  />
                </label>
              )}
              <label>
                Conflict Policy
                <select
                  aria-label="Conflict Policy"
                  value={strategy}
                  onChange={(e) => setStrategy(e.target.value as typeof strategy)}
                >
                  <option value="skip">Skip existing IDs</option>
                  <option value="update">Update existing IDs</option>
                  <option value="create">Create suffixed copy</option>
                </select>
              </label>
            </div>

            <label>
              Paste {fmt.toUpperCase()} content or load file:
              <input
                type="file"
                accept=".dbc,.ldf,.arxml,.xml"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (!file) return;
                  setFilename(file.name);
                  void file.text().then((txt) => {
                    setContent(txt);
                    setPreview(null);
                  });
                }}
              />
            </label>
            <textarea
              aria-label="Import file content"
              rows={6}
              value={content}
              onChange={(e) => {
                setContent(e.target.value);
                setPreview(null);
              }}
              placeholder={`Paste ${fmt.toUpperCase()} contents here…`}
              style={{ fontFamily: 'monospace', fontSize: 11, width: '100%' }}
            />

            {preview && (
              <div
                style={{
                  border: '1px solid #94a3b8',
                  borderRadius: 6,
                  padding: 10,
                  fontSize: 12,
                  display: 'grid',
                  gap: 8,
                }}
              >
                <div>
                  <strong>
                    Preview ({preview.format?.toUpperCase()} {preview.version}):
                  </strong>{' '}
                  +{preview.summary?.add_count ?? 0} added · ~{preview.summary?.update_count ?? 0}{' '}
                  updated · {preview.summary?.skip_count ?? 0} skipped ·{' '}
                  {preview.summary?.unsupported_count ?? 0} unsupported ·{' '}
                  {preview.summary?.lossy_count ?? 0} lossy
                </div>
                {Array.isArray(preview.exchange_report?.unsupported_fields) &&
                  preview.exchange_report.unsupported_fields.length > 0 && (
                    <div>
                      <strong>Unsupported fields (explicitly disclosed, never silently dropped):</strong>
                      <table style={{ width: '100%', fontSize: 11, marginTop: 4 }}>
                        <thead>
                          <tr>
                            <th>Source</th>
                            <th>Field</th>
                            <th>Reason</th>
                          </tr>
                        </thead>
                        <tbody>
                          {preview.exchange_report.unsupported_fields.map((u: Data, idx: number) => (
                            <tr key={idx}>
                              <td><code>{u.source_path}</code></td>
                              <td><code>{u.field}</code></td>
                              <td>{u.reason}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                {Array.isArray(preview.exchange_report?.lossy_conversions) &&
                  preview.exchange_report.lossy_conversions.length > 0 && (
                    <div>
                      <strong>Lossy conversions ({preview.exchange_report.lossy_conversions.length}):</strong>
                      <ul style={{ margin: '4px 0', paddingLeft: 18 }}>
                        {preview.exchange_report.lossy_conversions.map((l: Data, idx: number) => (
                          <li key={idx}>
                            <code>{l.source_path}</code> ({l.field}): {l.reason}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
              </div>
            )}

            <footer className="inline">
              <button type="button" onClick={onClose}>
                Cancel
              </button>
              <span />
              <button
                type="button"
                disabled={busy || !content.trim()}
                onClick={() => void previewImport()}
              >
                Preview Import
              </button>
              <button
                type="button"
                className="primary"
                disabled={busy || readOnly || !preview || !(preview.batch_rows?.length > 0)}
                onClick={() => void applyImport()}
              >
                Apply Import (1 undo step)
              </button>
            </footer>
          </div>
        )}

        {tab === 'export' && (
          <div style={{ marginTop: 12, display: 'grid', gap: 10 }}>
            <div className="inline" style={{ flexWrap: 'wrap', gap: 8 }}>
              <label>
                Export Format
                <select
                  aria-label="Export Format"
                  value={exportFmt}
                  onChange={(e) => {
                    const next = e.target.value as typeof exportFmt;
                    setExportFmt(next);
                    setExportVer(next === 'ldf' ? '2.1' : 'r22-11');
                    setExportResult(null);
                  }}
                >
                  <option value="dbc">Vector DBC</option>
                  <option value="ldf">LIN Description File (LDF)</option>
                  <option value="arxml">AUTOSAR ARXML</option>
                </select>
              </label>
              {exportFmt === 'ldf' && (
                <label>
                  LIN Version
                  <select value={exportVer} onChange={(e) => setExportVer(e.target.value)}>
                    <option value="2.1">2.1</option>
                    <option value="2.2">2.2</option>
                  </select>
                </label>
              )}
              {exportFmt === 'arxml' && (
                <label>
                  AUTOSAR Version
                  <select value={exportVer} onChange={(e) => setExportVer(e.target.value)}>
                    {['r20-11', 'r21-11', 'r22-11', 'r23-11', 'r24-11', 'r25-11', 'r26-11'].map((v) => (
                      <option key={v} value={v}>
                        {v}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <button
                type="button"
                className="primary"
                disabled={busy}
                onClick={() => void runExport()}
              >
                {busy ? 'Exporting…' : 'Generate Export & Loss Report'}
              </button>
            </div>

            {exportResult && (
              <div style={{ display: 'grid', gap: 8, fontSize: 12 }}>
                <div>
                  <strong>
                    Exported {exportResult.files?.length ?? 0} file(s) ({exportResult.format?.toUpperCase()}{' '}
                    {exportResult.version})
                  </strong>{' '}
                  · Unsupported: {exportResult.exchange_report?.unsupported_fields?.length ?? 0} ·
                  Lossy: {exportResult.exchange_report?.lossy_conversions?.length ?? 0}
                </div>
                {(exportResult.files ?? []).map((f: Data) => (
                  <details key={f.filename}>
                    <summary>
                      <code>{f.filename}</code> ({String(f.content ?? '').length} chars)
                    </summary>
                    <pre style={{ maxHeight: 200, overflow: 'auto', fontSize: 10 }}>
                      {f.content}
                    </pre>
                  </details>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
