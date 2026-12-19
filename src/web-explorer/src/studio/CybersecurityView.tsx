/**
 * Studio ISO/SAE 21434 Cybersecurity & IDPS Workbench (SEC01, ADR 0044 & ADR 0047).
 * Strictly separated from ISO 26262 functional safety (Safety view / ASIL).
 */

import { useCallback, useEffect, useState } from 'react';
import { Lock, Shield, Unplug, RefreshCw } from 'lucide-react';
import type { CybersecurityReport } from '../types/v08';
import type { OtaAnalysisReport, OtaSimulationResult } from '../types/v09';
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
  const [subTab, setSubTab] = useState<'sec' | 'ota'>('sec');
  const [report, setReport] = useState<CybersecurityReport | null>(null);
  const [otaReport, setOtaReport] = useState<OtaAnalysisReport | null>(null);
  const [simCampaign, setSimCampaign] = useState('');
  const [simPark, setSimPark] = useState(true);
  const [simConsent, setSimConsent] = useState(true);
  const [simDiagActive, setSimDiagActive] = useState(false);
  const [simPowerLossEcu, setSimPowerLossEcu] = useState('');
  const [simResult, setSimResult] = useState<OtaSimulationResult | null>(null);
  const [disconnectedFlows, setDisconnectedFlows] = useState<string[]>([]);
  const [errorMsg, setErrorMsg] = useState('');

  const load = useCallback(async () => {
    setErrorMsg('');
    try {
      const [secRes, otaRes] = await Promise.all([
        request('analysis.cybersecurity', {
          ...(previewVariant ? { variant: previewVariant } : {}),
          ...(disconnectedFlows.length ? { disconnected_upload_flows: disconnectedFlows } : {}),
        }),
        request('ota.report', {
          ...(previewVariant ? { variant: previewVariant } : {}),
        }).catch(() => null),
      ]);
      setReport(secRes);
      if (otaRes) {
        setOtaReport(otaRes);
        setSimCampaign((prev) =>
          prev && otaRes.campaigns?.some((c: any) => c.campaign_id === prev)
            ? prev
            : (otaRes.campaigns?.[0]?.campaign_id ?? ''),
        );
      }
    } catch (e: any) {
      setErrorMsg(e?.message ?? String(e));
    }
  }, [request, previewVariant, disconnectedFlows]);

  useEffect(() => {
    void load();
  }, [load, project.version]);

  async function runOtaSimulation() {
    if (!simCampaign) return;
    setErrorMsg('');
    try {
      const res = (await request('ota.simulate', {
        ...(previewVariant ? { variant: previewVariant } : {}),
        campaign_id: simCampaign,
        park_confirmed: simPark,
        driver_consent: simConsent,
        diag_active: simDiagActive,
        ...(simPowerLossEcu ? { inject_power_loss_ecu: simPowerLossEcu } : {}),
      })) as OtaSimulationResult;
      setSimResult(res);
    } catch (e: any) {
      setErrorMsg(e?.message ?? String(e));
    }
  }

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
          Cybersecurity, IDPS &amp; Offline OTA Orchestration
        </h2>
        <div className="v08-subtabs">
          <button
            type="button"
            className={subTab === 'sec' ? 'active' : ''}
            onClick={() => setSubTab('sec')}
          >
            Cybersecurity &amp; IDPS
          </button>
          <button
            type="button"
            className={subTab === 'ota' ? 'active' : ''}
            onClick={() => setSubTab('ota')}
          >
            <RefreshCw size={13} style={{ marginRight: 4, verticalAlign: -2 }} />
            OTA Orchestration ({otaReport?.campaign_count ?? 0})
          </button>
        </div>
        <span className="v08-badge info">
          ISO/SAE 21434 (CAL1–CAL4) · Strictly Offline Verification
        </span>
      </div>

      {errorMsg && <div className="v08-banner err">{errorMsg}</div>}

      {subTab === 'sec' && report && (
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

      {subTab === 'ota' && (
        <div data-testid="ota-orchestration-panel" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div className="v08-banner ok">
            <span>
              <strong>Strictly Offline Model Verification (SEC02-AC4):</strong> Arction simulates
              OTA flashing order, interlock preconditions, and power-loss rollback offline — zero
              commands are ever sent to real vehicles.
            </span>
          </div>

          {otaReport && otaReport.findings.length > 0 && (
            <div className="v08-card">
              <strong>DRC-SEC-002 Findings ({otaReport.findings.length})</strong>
              {otaReport.findings.map((f, idx) => (
                <div key={idx} className={`v08-banner ${f.severity === 'ERROR' ? 'err' : 'warn'}`}>
                  <span><code>{f.campaign_id}</code>: {f.message}</span>
                  <span className={`v08-badge ${f.severity === 'ERROR' ? 'err' : 'warn'}`}>
                    {f.severity}
                  </span>
                </div>
              ))}
            </div>
          )}

          {otaReport && otaReport.campaigns.map((camp) => (
            <div key={camp.campaign_id} className="v08-card" style={{ gap: 10 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                <strong>
                  <code>{camp.campaign_id}</code> · {camp.name}
                </strong>
                <span className="v08-muted">
                  Master: <code>{camp.master_ecu_ref}</code> · Downloader:{' '}
                  <code>{camp.downloader_ecu_ref}</code> · SM: <code>{camp.state_machine_ref}</code>
                </span>
              </div>

              {camp.dependency_cycles.length > 0 ? (
                <div className="v08-banner err">
                  <strong>Circular Package Dependency Detected:</strong>{' '}
                  {camp.dependency_cycles.map((c) => c.join(' → ')).join(' | ')}
                </div>
              ) : (
                <div className="v08-hop-row">
                  <strong>Flashing Order (DAG):</strong>
                  {camp.flashing_order.map((ecu) => (
                    <span key={ecu} className="v08-hop-pill">{ecu}</span>
                  ))}
                </div>
              )}

              <div className="v08-table-wrap">
                <table className="v08-table">
                  <thead>
                    <tr>
                      <th>Interlock Scenario</th>
                      <th>Park</th>
                      <th>Consent</th>
                      <th>Diag Active</th>
                      <th>Flashing Allowed</th>
                      <th>Check</th>
                    </tr>
                  </thead>
                  <tbody>
                    {camp.interlock_matrix.map((row) => (
                      <tr key={row.scenario}>
                        <td><code>{row.scenario}</code></td>
                        <td>{row.park_confirmed ? 'Yes' : 'No'}</td>
                        <td>{row.driver_consent ? 'Yes' : 'No'}</td>
                        <td>{row.diag_active ? 'Active' : 'Idle'}</td>
                        <td>{row.actual_allowed ? 'Allowed' : 'Blocked'}</td>
                        <td>
                          <span className={`v08-badge ${row.passed ? 'ok' : 'err'}`}>
                            {row.passed ? 'PASS' : 'FAIL'}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="v08-table-wrap">
                <table className="v08-table">
                  <thead>
                    <tr>
                      <th>Target ECU</th>
                      <th>Version</th>
                      <th>Rollback</th>
                      <th>Power-Loss Recovery State</th>
                      <th>Offline Trace</th>
                    </tr>
                  </thead>
                  <tbody>
                    {camp.power_loss_traces.map((pt) => (
                      <tr key={pt.target_ecu_ref}>
                        <td><code>{pt.target_ecu_ref}</code></td>
                        <td>{pt.target_version}</td>
                        <td>{pt.rollback_supported ? 'Supported' : 'No'}</td>
                        <td>
                          <span className={`v08-badge ${pt.traceable ? 'ok' : 'err'}`}>
                            {pt.recovery_state ?? 'MISSING'}
                          </span>
                        </td>
                        <td style={{ fontSize: 11 }}>{pt.state_trace.join(' → ')}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          ))}

          {otaReport && otaReport.campaigns.length > 0 && (
            <div className="v08-card" data-testid="ota-simulator-card">
              <strong>Interactive Offline Interlock &amp; Power-Loss Simulator</strong>
              <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center', fontSize: 12 }}>
                <label>
                  Campaign{' '}
                  <select value={simCampaign} onChange={(e) => setSimCampaign(e.target.value)}>
                    {otaReport.campaigns.map((c) => (
                      <option key={c.campaign_id} value={c.campaign_id}>
                        {c.campaign_id} ({c.name})
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  <input type="checkbox" checked={simPark} onChange={(e) => setSimPark(e.target.checked)} /> Park Confirmed
                </label>
                <label>
                  <input type="checkbox" checked={simConsent} onChange={(e) => setSimConsent(e.target.checked)} /> Driver Consent
                </label>
                <label>
                  <input type="checkbox" checked={simDiagActive} onChange={(e) => setSimDiagActive(e.target.checked)} /> Diagnostic Session Active
                </label>
                <label>
                  Inject Power Loss{' '}
                  <select value={simPowerLossEcu} onChange={(e) => setSimPowerLossEcu(e.target.value)}>
                    <option value="">None (nominal run)</option>
                    {(otaReport.campaigns.find((c) => c.campaign_id === simCampaign)?.packages ?? []).map((p) => (
                      <option key={p.target_ecu_ref} value={p.target_ecu_ref}>
                        During {p.target_ecu_ref}
                      </option>
                    ))}
                  </select>
                </label>
                <button type="button" className="primary" onClick={() => void runOtaSimulation()}>
                  Simulate Offline
                </button>
              </div>

              {simResult && (
                <div
                  className={`v08-banner ${simResult.allowed_to_flash ? 'ok' : 'warn'}`}
                  data-testid="ota-simulation-output"
                  style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 4 }}
                >
                  <div>
                    <strong>Flashing Entry:</strong>{' '}
                    {simResult.allowed_to_flash ? 'ALLOWED' : 'BLOCKED'} ·{' '}
                    <strong>Final State:</strong> <code>{simResult.final_state}</code>
                    {simResult.recovery_state && (
                      <>
                        {' '}· <strong>Recovery State:</strong> <code>{simResult.recovery_state}</code>
                      </>
                    )}
                  </div>
                  <div style={{ fontSize: 11 }}>
                    <strong>Trace:</strong> {simResult.state_trace.join(' → ')}
                  </div>
                  {simResult.blocked_reasons.length > 0 && (
                    <div style={{ fontSize: 11 }}>
                      <strong>Blocked Reasons:</strong> {simResult.blocked_reasons.join(' | ')}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {(!otaReport || otaReport.campaigns.length === 0) && (
            <div className="v08-muted">
              No Schema 1.6 <code>ota_campaigns</code> declared under <code>security/</code>.
            </div>
          )}
        </div>
      )}
    </div>
  );
}
