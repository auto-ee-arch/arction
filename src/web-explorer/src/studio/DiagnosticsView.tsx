/**
 * Studio Offline UDS Diagnostics Workbench (NET10, ADR 0047).
 */

import { useCallback, useEffect, useState } from 'react';
import { Stethoscope } from 'lucide-react';
import type { DiagnosticsReport } from '../types/v08';
import type { Data, State } from './model';
import './v08Views.css';

export function DiagnosticsView({
  project,
  previewVariant,
  request,
}: {
  project: State;
  previewVariant: string;
  request: (method: string, params: Data) => Promise<any>;
}) {
  const [report, setReport] = useState<DiagnosticsReport | null>(null);
  const [errorMsg, setErrorMsg] = useState('');

  const load = useCallback(async () => {
    setErrorMsg('');
    try {
      const res = await request('analysis.diagnostics', previewVariant ? { variant: previewVariant } : {});
      setReport(res);
    } catch (e: any) {
      setErrorMsg(e?.message ?? String(e));
    }
  }, [request, previewVariant]);

  useEffect(() => {
    void load();
  }, [load, project.version]);

  return (
    <div className="v08-pane" data-testid="diagnostics-view">
      <div className="v08-header">
        <h2>
          <Stethoscope size={17} />
          UDS Diagnostics Matrix &amp; Request/Response Paths
        </h2>
        <span className="v08-badge info">Offline Modeling &amp; Validation Only (No Vehicle Requests)</span>
      </div>

      {errorMsg && <div className="v08-banner err">{errorMsg}</div>}

      {report && (
        <>
          <div className="v08-grid">
            <div className="v08-card">
              <span className="v08-muted">UDS Services</span>
              <span className="v08-kpi">{report.summary.service_count}</span>
            </div>
            <div className="v08-card">
              <span className="v08-muted">Local / Remote Paths</span>
              <span className="v08-kpi">
                {report.summary.local_path_count} / {report.summary.remote_path_count}
              </span>
            </div>
            <div className="v08-card">
              <span className="v08-muted">Dual-Access Target ECUs</span>
              <span className="v08-kpi">{report.summary.dual_access_targets.length}</span>
            </div>
            <div className="v08-card">
              <span className="v08-muted">DRC-DIAG-001 Issues</span>
              <span className="v08-kpi">{report.summary.issue_count}</span>
            </div>
          </div>

          {report.issues.length > 0 && (
            <div className="v08-card">
              <strong>Offline Diagnostic Findings (DRC-DIAG-001 / NET10-AC2)</strong>
              {report.issues.map((issue, idx) => (
                <div key={idx} className="v08-banner err">
                  <span><code>{issue.entity_id}</code>: {issue.message}</span>
                  <span className="v08-badge err">{issue.issue_type}</span>
                </div>
              ))}
            </div>
          )}

          {/* Request & Response Path Cards */}
          <div className="v08-card">
            <strong>Diagnostic Routing Paths (Request vs. Return Hops, NET10-AC1)</strong>
            {report.paths.map((p) => (
              <div key={p.id} className="v08-card" style={{ gap: 8 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
                  <strong>
                    <code>{p.id}</code> · {p.name} ({p.transport})
                  </strong>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <span className="v08-badge info">{p.access_kind}</span>
                    <span className="v08-badge muted">TX {p.tx_address} / RX {p.rx_address ?? 'MISSING'}</span>
                    <span className="v08-badge muted">
                      Sessions: {p.allowed_sessions.join(', ')} · SecLvl {p.authorized_security_level}
                    </span>
                  </div>
                </div>
                <div className="v08-hop-row">
                  <strong>Request →</strong>
                  {p.request_hops.map((h, i) => (
                    <span key={i} className="v08-hop-pill">
                      {h.from_ecu} → {h.to_ecu} ({h.bus_ref ?? 'UNCONNECTED'})
                    </span>
                  ))}
                </div>
                <div className="v08-hop-row">
                  <strong>Response ←</strong>
                  {p.response_hops.map((h, i) => (
                    <span key={i} className="v08-hop-pill">
                      {h.from_ecu} → {h.to_ecu} ({h.bus_ref ?? 'MISSING RETURN'})
                    </span>
                  ))}
                </div>
              </div>
            ))}
            {report.paths.length === 0 && (
              <div className="v08-muted">No UDS DiagnosticPaths defined in this project.</div>
            )}
          </div>

          {/* UDS Service Matrix */}
          <div className="v08-card">
            <strong>UDS Service Matrix</strong>
            <div className="v08-table-wrap">
              <table className="v08-table">
                <thead>
                  <tr>
                    <th>ID</th>
                    <th>SID</th>
                    <th>Service</th>
                    <th>Required Sessions</th>
                    <th>Required Sec Level</th>
                    <th>P2 / P2* (ms)</th>
                  </tr>
                </thead>
                <tbody>
                  {report.services.map((s) => (
                    <tr key={s.id}>
                      <td><code>{s.id}</code></td>
                      <td><code>{s.sid}</code></td>
                      <td>{s.name}</td>
                      <td>{s.required_sessions.join(', ')}</td>
                      <td>{s.required_security_level}</td>
                      <td>{s.timeout_p2_ms} / {s.timeout_p2_star_ms}</td>
                    </tr>
                  ))}
                  {report.services.length === 0 && (
                    <tr>
                      <td colSpan={6} className="v08-muted">No UDS DiagnosticServices defined.</td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
