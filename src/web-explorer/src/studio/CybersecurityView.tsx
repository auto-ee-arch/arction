/**
 * Studio ISO/SAE 21434 Cybersecurity & IDPS Workbench (SEC01, ADR 0044 & ADR 0047).
 * Strictly separated from ISO 26262 functional safety (Safety view / ASIL).
 */

import { useCallback, useEffect, useState } from 'react';
import { Lock, Shield, Unplug } from 'lucide-react';
import type { CybersecurityReport } from '../types/v08';
import type { Data, State } from './model';
import './v08Views.css';

export function CybersecurityView({
  project,
  previewVariant,
  request,
}: {
  project: State;
  previewVariant: string;
  request: (method: string, params: Data) => Promise<any>;
}) {
  const [report, setReport] = useState<CybersecurityReport | null>(null);
  const [disconnectedFlows, setDisconnectedFlows] = useState<string[]>([]);
  const [errorMsg, setErrorMsg] = useState('');

  const load = useCallback(async () => {
    setErrorMsg('');
    try {
      const res = await request('analysis.cybersecurity', {
        ...(previewVariant ? { variant: previewVariant } : {}),
        ...(disconnectedFlows.length ? { disconnected_upload_flows: disconnectedFlows } : {}),
      });
      setReport(res);
    } catch (e: any) {
      setErrorMsg(e?.message ?? String(e));
    }
  }, [request, previewVariant, disconnectedFlows]);

  useEffect(() => {
    void load();
  }, [load, project.version]);

  function toggleDisconnect(flowId: string) {
    setDisconnectedFlows((prev) =>
      prev.includes(flowId) ? prev.filter((id) => id !== flowId) : [...prev, flowId],
    );
  }

  return (
    <div className="v08-pane" data-testid="cybersecurity-view">
      <div className="v08-header">
        <h2>
          <Lock size={17} />
          Cybersecurity &amp; IDPS Traceability
        </h2>
        <span className="v08-badge info">
          ISO/SAE 21434 (CAL1–CAL4) · Isolated from ISO 26262 Safety (ASIL)
        </span>
      </div>

      {errorMsg && <div className="v08-banner err">{errorMsg}</div>}

      {report && (
        <>
          <div className="v08-grid">
            <div className="v08-card">
              <span className="v08-muted">Security Zones / Boundaries</span>
              <span className="v08-kpi">
                {report.summary.zone_count} / {report.summary.boundary_count}
              </span>
            </div>
            <div className="v08-card">
              <span className="v08-muted">Access Rules / Data Flows</span>
              <span className="v08-kpi">
                {report.summary.rule_count} / {report.summary.flow_count}
              </span>
            </div>
            <div className="v08-card">
              <span className="v08-muted">Assets / Threats / Goals</span>
              <span className="v08-kpi">
                {report.summary.asset_count} / {report.summary.threat_count} / {report.summary.goal_count}
              </span>
            </div>
            <div className="v08-card">
              <span className="v08-muted">IDPS Pipelines / DRC-SEC-001</span>
              <span className="v08-kpi">
                {report.summary.idps_count} / {report.summary.issue_count}
              </span>
            </div>
          </div>

          {report.issues.length > 0 && (
            <div className="v08-card">
              <strong>Offline Cybersecurity Findings (DRC-SEC-001)</strong>
              {report.issues.map((issue, idx) => (
                <div key={idx} className="v08-banner err">
                  <span><code>{issue.entity_id}</code>: {issue.message}</span>
                  <span className="v08-badge err">{issue.issue_type}</span>
                </div>
              ))}
            </div>
          )}

          {/* IDPS Traceability & Upload Disconnect Simulation (SEC01-AC1, AC3) */}
          <div className="v08-card">
            <strong>
              <Shield size={14} style={{ marginRight: 5, verticalAlign: -2 }} />
              IDPS Event Source → Correlator → Upload Traceability (SEC01)
            </strong>
            {report.idps_pipelines.map((pipe) => (
              <div key={pipe.id} className="v08-card" style={{ gap: 8 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                  <strong><code>{pipe.id}</code> · {pipe.name}</strong>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    <span className={`v08-badge ${pipe.all_sensors_traced_end_to_end ? 'ok' : 'err'}`}>
                      {pipe.all_sensors_traced_end_to_end ? 'All sources traced' : 'Trace broken'}
                    </span>
                    {pipe.upload_flow_refs.map((uf) => {
                      const severed = disconnectedFlows.includes(uf);
                      return (
                        <button
                          key={uf}
                          type="button"
                          onClick={() => toggleDisconnect(uf)}
                          style={{ fontSize: 11, padding: '2px 8px', cursor: 'pointer' }}
                        >
                          <Unplug size={11} style={{ marginRight: 4, verticalAlign: -1 }} />
                          {severed ? `Restore ${uf}` : `Simulate Disconnect ${uf}`}
                        </button>
                      );
                    })}
                  </div>
                </div>
                <div className="v08-table-wrap">
                  <table className="v08-table">
                    <thead>
                      <tr>
                        <th>Sensor Source</th>
                        <th>Event Flow(s)</th>
                        <th>Correlator</th>
                        <th>Upload Flow(s)</th>
                        <th>Upload Endpoint</th>
                        <th>End-to-End</th>
                      </tr>
                    </thead>
                    <tbody>
                      {pipe.sensor_traces.map((st) => (
                        <tr key={st.sensor_ecu_ref}>
                          <td><code>{st.sensor_ecu_ref}</code></td>
                          <td>{st.event_flow_refs.join(', ') || 'MISSING'}</td>
                          <td><code>{st.correlator_ecu_ref ?? 'MISSING'}</code></td>
                          <td>{st.upload_flow_refs.join(', ') || 'DISCONNECTED'}</td>
                          <td><code>{st.upload_ecu_ref ?? 'MISSING'}</code></td>
                          <td>
                            <span className={`v08-badge ${st.reaches_upload ? 'ok' : 'err'}`}>
                              {st.reaches_upload ? 'Traced' : 'Broken'}
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <div className="v08-muted">
                  <strong>Upload Disconnect Impact (SEC01-AC3):</strong>{' '}
                  Impacted objects ({pipe.upload_disconnect_impact.impacted_objects.length}):{' '}
                  {pipe.upload_disconnect_impact.impacted_objects.join(', ')}
                </div>
              </div>
            ))}
            {report.idps_pipelines.length === 0 && (
              <div className="v08-muted">No IDPS pipelines defined under <code>security/</code>.</div>
            )}
          </div>

          {/* Zones, Rules, Assets & Flows */}
          <div className="v08-card">
            <strong>Security Zones &amp; Cross-Zone Access Rules</strong>
            <div className="v08-table-wrap">
              <table className="v08-table">
                <thead>
                  <tr>
                    <th>Rule</th>
                    <th>Source Zone → Target Zone</th>
                    <th>Protocol / Port</th>
                    <th>Action</th>
                    <th>Priority</th>
                  </tr>
                </thead>
                <tbody>
                  {report.access_rules.map((r) => (
                    <tr key={r.id}>
                      <td><code>{r.id}</code> ({r.name})</td>
                      <td><code>{r.source_zone_ref}</code> → <code>{r.target_zone_ref}</code></td>
                      <td>{r.protocol}{r.port_or_can_id ? `:${r.port_or_can_id}` : ''}</td>
                      <td>
                        <span className={`v08-badge ${r.action === 'allow' ? 'ok' : 'err'}`}>{r.action}</span>
                      </td>
                      <td>{r.priority}</td>
                    </tr>
                  ))}
                  {report.access_rules.length === 0 && (
                    <tr>
                      <td colSpan={5} className="v08-muted">No security access rules defined.</td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>

          <div className="v08-card">
            <strong>Security Data Flows &amp; Cryptographic Authentication (E2E ≠ Auth, SEC01-AC4)</strong>
            <div className="v08-table-wrap">
              <table className="v08-table">
                <thead>
                  <tr>
                    <th>Flow</th>
                    <th>Source → Target</th>
                    <th>Cross-Zone</th>
                    <th>Governing Rules</th>
                    <th>Crypto Auth</th>
                  </tr>
                </thead>
                <tbody>
                  {report.data_flows.map((f) => (
                    <tr key={f.id}>
                      <td><code>{f.id}</code></td>
                      <td><code>{f.source_ref}</code> → <code>{f.target_ref}</code></td>
                      <td>{f.cross_zone ? 'Yes' : 'Intra-zone'}</td>
                      <td>{f.matched_rule_refs.join(', ') || (f.cross_zone ? 'UNPOLICIED' : '—')}</td>
                      <td>
                        {f.e2e_only ? (
                          <span className="v08-badge err">E2E only (NOT authentication)</span>
                        ) : f.crypto_authenticated ? (
                          <span className="v08-badge ok">Authenticated</span>
                        ) : (
                          <span className="v08-badge warn">Unauthenticated</span>
                        )}
                      </td>
                    </tr>
                  ))}
                  {report.data_flows.length === 0 && (
                    <tr>
                      <td colSpan={5} className="v08-muted">No security data flows defined.</td>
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
