/**
 * Studio Comm & QoS Workbench: PDUs & NM (NET05), SOA Instances (NET08), Ethernet QoS/TSN (NET09).
 */

import { useCallback, useEffect, useState } from 'react';
import { Activity, ArrowRightLeft, Layers, Network } from 'lucide-react';
import type { EthernetQosReport, PduNmReport, SoaInstancesReport } from '../types/v08';
import type { Data, State } from './model';
import './v08Views.css';

type SubTab = 'pdu_nm' | 'soa' | 'eth_qos';

export function CommAdvancedView({
  project,
  previewVariant,
  readOnly,
  request,
  onApplied,
}: {
  project: State;
  previewVariant: string;
  readOnly: boolean;
  request: (method: string, params: Data) => Promise<any>;
  onApplied: (state: State, message: string, focus?: string) => void;
}) {
  const [tab, setTab] = useState<SubTab>('eth_qos');
  const [pduReport, setPduReport] = useState<PduNmReport | null>(null);
  const [soaReport, setSoaReport] = useState<SoaInstancesReport | null>(null);
  const [qosReport, setQosReport] = useState<EthernetQosReport | null>(null);
  const [selectedMode, setSelectedMode] = useState('run');
  const [showOtaOverlay, setShowOtaOverlay] = useState(true);
  const [migrateSvci, setMigrateSvci] = useState('');
  const [migrateEcu, setMigrateEcu] = useState('');
  const [migratePreview, setMigratePreview] = useState<any | null>(null);
  const [statusMsg, setStatusMsg] = useState('');
  const [errorMsg, setErrorMsg] = useState('');

  const loadAll = useCallback(async () => {
    setErrorMsg('');
    try {
      const params = previewVariant ? { variant: previewVariant } : {};
      const [pdu, soa, qos] = await Promise.all([
        request('analysis.pduNm', params),
        request('analysis.soaInstances', params),
        request('analysis.ethernetQos', params),
      ]);
      setPduReport(pdu);
      setSoaReport(soa);
      setQosReport(qos);
      if (pdu?.modes?.length && !pdu.modes.includes(selectedMode)) {
        setSelectedMode(pdu.modes[0]);
      }
    } catch (e: any) {
      setErrorMsg(e?.message ?? String(e));
    }
  }, [request, previewVariant, selectedMode]);

  useEffect(() => {
    void loadAll();
  }, [loadAll, project.version]);

  const ecus = project.rows.filter((r) => r.kind === 'ecus');

  async function previewMigration() {
    if (!migrateSvci || !migrateEcu) return;
    setErrorMsg('');
    try {
      const prev = await request('soa.previewMigrateProvider', {
        service_instance_id: migrateSvci,
        new_provider_ecu_ref: migrateEcu,
      });
      setMigratePreview(prev);
    } catch (e: any) {
      setErrorMsg(e?.message ?? String(e));
    }
  }

  async function applyMigration() {
    if (!migrateSvci || !migrateEcu) return;
    setErrorMsg('');
    try {
      const res = await request('soa.applyMigrateProvider', {
        service_instance_id: migrateSvci,
        new_provider_ecu_ref: migrateEcu,
      });
      onApplied(res.state, `Migrated '${migrateSvci}' to '${migrateEcu}'`);
      setMigratePreview(null);
      setStatusMsg(
        `Migrated '${migrateSvci}' to '${migrateEcu}' while preserving logical interface '${res.preview.preserved_service_id}'.`,
      );
      await loadAll();
    } catch (e: any) {
      setErrorMsg(e?.message ?? String(e));
    }
  }

  return (
    <div className="v08-pane" data-testid="comm-advanced-view">
      <div className="v08-header">
        <h2>
          <Network size={17} />
          Communication Behavior, SOA Instances &amp; Ethernet QoS
        </h2>
        <div className="v08-subtabs" role="tablist">
          <button type="button" className={tab === 'eth_qos' ? 'active' : ''} onClick={() => setTab('eth_qos')}>
            Ethernet QoS &amp; TSN ({qosReport?.summary.flow_count ?? 0})
          </button>
          <button type="button" className={tab === 'pdu_nm' ? 'active' : ''} onClick={() => setTab('pdu_nm')}>
            PDUs &amp; NM ({pduReport?.modes.length ?? 0} modes)
          </button>
          <button type="button" className={tab === 'soa' ? 'active' : ''} onClick={() => setTab('soa')}>
            SOA Instances ({soaReport?.summary.instance_count ?? 0})
          </button>
        </div>
      </div>

      {errorMsg && <div className="v08-banner err">{errorMsg}</div>}
      {statusMsg && <div className="v08-banner">{statusMsg}</div>}

      {/* TAB 1: Ethernet QoS / VLAN / TSN (NET09) */}
      {tab === 'eth_qos' && qosReport && (
        <>
          <div className="v08-grid">
            <div className="v08-card">
              <span className="v08-muted">Ethernet Flows (OTA)</span>
              <span className="v08-kpi">
                {qosReport.summary.flow_count} ({qosReport.summary.ota_flow_count} OTA)
              </span>
            </div>
            <div className="v08-card">
              <span className="v08-muted">Cross-VLAN Breakpoints</span>
              <span className="v08-kpi">{qosReport.summary.vlan_breakpoint_count}</span>
            </div>
            <div className="v08-card">
              <span className="v08-muted">Time-Sync / TSN Not Assessed</span>
              <span className="v08-kpi">{qosReport.summary.unassessed_count}</span>
            </div>
            <div className="v08-card">
              <span className="v08-muted">Failover Scenarios</span>
              <span className="v08-kpi">{qosReport.summary.link_failure_scenario_count}</span>
            </div>
          </div>

          <div className="v08-card">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
              <strong>Per-Port &amp; Per-Queue Utilization (Baseline vs. OTA Burst, NET09-AC2)</strong>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
                <input
                  type="checkbox"
                  checked={showOtaOverlay}
                  onChange={(e) => setShowOtaOverlay(e.target.checked)}
                />
                Include OTA Burst Overlay
              </label>
            </div>
            <div className="v08-table-wrap">
              <table className="v08-table">
                <thead>
                  <tr>
                    <th>ECU · Port</th>
                    <th>PCP / Shaper</th>
                    <th>Budget / Speed</th>
                    <th>Baseline</th>
                    <th>With OTA Burst</th>
                    <th>Utilization</th>
                  </tr>
                </thead>
                <tbody>
                  {qosReport.queue_loads.map((q) => {
                    const activePct = showOtaOverlay ? q.with_ota_util_pct : q.baseline_util_pct;
                    const over = showOtaOverlay ? q.over_budget_with_ota : q.over_budget_baseline;
                    return (
                      <tr key={`${q.ecu_id}.${q.port_name}.pcp${q.pcp}`}>
                        <td><code>{q.ecu_id}.{q.port_name}</code></td>
                        <td>PCP {q.pcp} · {q.shaper}</td>
                        <td>{q.budget_mbps} Mbps</td>
                        <td>{q.baseline_mbps} Mbps ({q.baseline_util_pct}%)</td>
                        <td>{q.with_ota_mbps} Mbps ({q.with_ota_util_pct}%)</td>
                        <td>
                          <span className="v08-bar-track">
                            <span
                              className={`v08-bar-fill ${over ? 'over' : ''}`}
                              style={{ width: `${Math.min(activePct, 100)}%` }}
                            />
                          </span>
                          <span className={`v08-badge ${over ? 'err' : 'ok'}`}>{activePct}%</span>
                        </td>
                      </tr>
                    );
                  })}
                  {qosReport.queue_loads.length === 0 && (
                    <tr>
                      <td colSpan={6} className="v08-muted">No Ethernet QoS flows modeled in this project.</td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {qosReport.vlan_breakpoints.length > 0 && (
            <div className="v08-card">
              <strong>Cross-VLAN Routing Breakpoints (DRC-NET-011 / NET09-AC1)</strong>
              {qosReport.vlan_breakpoints.map((bp, i) => (
                <div key={i} className="v08-banner err">
                  <span><code>{bp.flow_id}</code>: {bp.reason}</span>
                  <span className="v08-badge err">VLAN {bp.vlan_id} → {bp.dest_vlan_id}</span>
                </div>
              ))}
            </div>
          )}

          {qosReport.unassessed_checks.length > 0 && (
            <div className="v08-card">
              <strong>Time-Sync &amp; TSN Schedule Assessment (NET09-AC3)</strong>
              {qosReport.unassessed_checks.map((u) => (
                <div key={u.flow_id} className="v08-banner warn">
                  <span><code>{u.flow_id}</code> ({u.flow_name}): {u.reason}</span>
                  <span className="v08-badge warn">not_assessed</span>
                </div>
              ))}
            </div>
          )}

          {/* Split Reachability vs Recovery Latency (NET09-AC4) */}
          <div className="v08-card">
            <strong>Link-Failure Report: Reachability vs. Recovery Latency (NET09-AC4)</strong>
            <div className="v08-table-wrap">
              <table className="v08-table">
                <thead>
                  <tr>
                    <th>Ethernet Bus</th>
                    <th>Failed Link</th>
                    <th>Reachability</th>
                    <th>Disconnected / Affected</th>
                    <th>Recovery Latency</th>
                    <th>Recovery Status</th>
                  </tr>
                </thead>
                <tbody>
                  {qosReport.link_failures.map((lf) => (
                    <tr key={`${lf.bus_id}:${lf.failed_link}`}>
                      <td><code>{lf.bus_id}</code></td>
                      <td><code>{lf.failed_link}</code></td>
                      <td>
                        <span className={`v08-badge ${lf.reachability.reachable ? 'ok' : 'err'}`}>
                          {lf.reachability.reachable ? 'Reachable' : 'Disconnected'}
                        </span>
                      </td>
                      <td>
                        {[...lf.reachability.disconnected_members, ...lf.reachability.affected_flows].join(', ') || 'None'}
                      </td>
                      <td>
                        {lf.recovery_latency.recovery_ms !== null
                          ? `${lf.recovery_latency.recovery_ms} ms`
                          : '—'}
                      </td>
                      <td>
                        <span className={`v08-badge ${lf.recovery_latency.recovery_status === 'unassessed' ? 'muted' : 'info'}`}>
                          {lf.recovery_latency.recovery_status}
                        </span>
                      </td>
                    </tr>
                  ))}
                  {qosReport.link_failures.length === 0 && (
                    <tr>
                      <td colSpan={6} className="v08-muted">No physical Ethernet link failure scenarios configured.</td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}

      {/* TAB 2: PDUs & Network Management (NET05) */}
      {tab === 'pdu_nm' && pduReport && (
        <>
          <div className="v08-card">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
              <strong><Layers size={14} style={{ marginRight: 5, verticalAlign: -2 }} />Per-Mode PDU Bus Load &amp; Event Bursts (NET05)</strong>
              <div className="v08-subtabs">
                {pduReport.modes.map((m) => (
                  <button
                    key={m}
                    type="button"
                    className={selectedMode === m ? 'active' : ''}
                    onClick={() => setSelectedMode(m)}
                  >
                    {m}
                  </button>
                ))}
              </div>
            </div>
            <div className="v08-table-wrap">
              <table className="v08-table">
                <thead>
                  <tr>
                    <th>Bus</th>
                    <th>Mode</th>
                    <th>Nominal Load</th>
                    <th>Worst-Case (Burst)</th>
                    <th>Active PDUs</th>
                  </tr>
                </thead>
                <tbody>
                  {(pduReport.by_mode[selectedMode] ?? []).map((bus) => (
                    <tr key={bus.bus_id}>
                      <td><code>{bus.bus_id}</code> ({bus.bus_name})</td>
                      <td><code>{bus.mode}</code></td>
                      <td>{bus.nominal_load_pct}%</td>
                      <td><strong>{bus.worst_case_load_pct}%</strong></td>
                      <td>{bus.active_pdu_count}</td>
                    </tr>
                  ))}
                  {(pduReport.by_mode[selectedMode] ?? []).length === 0 && (
                    <tr>
                      <td colSpan={5} className="v08-muted">No PDU-backed buses in mode '{selectedMode}'.</td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {pduReport.timeout_violations.length > 0 && (
            <div className="v08-card">
              <strong>RX Timeout Violations (DRC-NET-009 / NET05-AC3)</strong>
              {pduReport.timeout_violations.map((tv) => (
                <div key={`${tv.pdu_id}:${tv.mode}`} className="v08-banner warn">
                  <span>
                    <code>{tv.pdu_id}</code> ({tv.mode}): rx_timeout_ms={tv.rx_timeout_ms}ms &lt; arrival upper bound {tv.arrival_upper_bound_ms}ms
                  </span>
                </div>
              ))}
            </div>
          )}

          {pduReport.sleep_violations.length > 0 && (
            <div className="v08-card">
              <strong>Sleep-Mode Active Frame Leaks (DRC-NET-009 / NET05-AC4)</strong>
              {pduReport.sleep_violations.map((sv) => (
                <div key={`${sv.pdu_id}:${sv.frame_id}`} className="v08-banner err">
                  <span>{sv.reason}</span>
                </div>
              ))}
            </div>
          )}
        </>
      )}

      {/* TAB 3: SOA Instances & Provider Migration (NET08) */}
      {tab === 'soa' && soaReport && (
        <>
          <div className="v08-card">
            <strong><Activity size={14} style={{ marginRight: 5, verticalAlign: -2 }} />Deployed SOA Service Instances ({soaReport.summary.instance_count})</strong>
            <div className="v08-table-wrap">
              <table className="v08-table">
                <thead>
                  <tr>
                    <th>Instance</th>
                    <th>Logical Interface</th>
                    <th>Instance ID · Version</th>
                    <th>Provider ECU · Endpoint</th>
                    <th>Consumers &amp; Eventgroups</th>
                  </tr>
                </thead>
                <tbody>
                  {soaReport.instances.map((inst) => (
                    <tr key={inst.id}>
                      <td><code>{inst.id}</code></td>
                      <td><code>{inst.service_ref}</code></td>
                      <td>#{inst.instance_id} · v{inst.major_version}.{inst.minor_version}</td>
                      <td>
                        <code>{inst.provider_ecu_ref}</code> ·{' '}
                        {inst.provider_endpoint
                          ? `${inst.provider_endpoint.protocol} ${inst.provider_endpoint.ip_address}:${inst.provider_endpoint.port} (VLAN ${inst.provider_endpoint.vlan_id})`
                          : inst.provider_endpoint_ref}
                      </td>
                      <td>
                        {inst.consumers.map((c) => `${c.consumer_ecu_ref} [EG: ${c.subscribed_eventgroup_ids.join(',') || '—'}]`).join('; ') || '—'}
                      </td>
                    </tr>
                  ))}
                  {soaReport.instances.length === 0 && (
                    <tr>
                      <td colSpan={5} className="v08-muted">No Schema 1.5 ServiceInstances defined.</td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {soaReport.issues.length > 0 && (
            <div className="v08-card">
              <strong>SOA Deployment Diagnostics (DRC-NET-010 / NET08-AC2)</strong>
              {soaReport.issues.map((issue, idx) => (
                <div key={idx} className={`v08-banner ${issue.severity === 'WARNING' ? 'warn' : 'err'}`}>
                  <span><code>{issue.entity_id}</code>: {issue.message}</span>
                  <span className="v08-badge err">{issue.issue_type}</span>
                </div>
              ))}
            </div>
          )}

          {/* Provider Migration Wizard (NET08-AC3) */}
          {soaReport.instances.length > 0 && !readOnly && (
            <div className="v08-card">
              <strong>
                <ArrowRightLeft size={14} style={{ marginRight: 5, verticalAlign: -2 }} />
                Migrate SOA Provider ECU (Preserves Logical <code>svc:*</code> ID, NET08-AC3)
              </strong>
              <div className="v08-form-row">
                <select aria-label="Service instance" value={migrateSvci} onChange={(e) => setMigrateSvci(e.target.value)}>
                  <option value="">Select instance…</option>
                  {soaReport.instances.map((i) => (
                    <option key={i.id} value={i.id}>{i.id} ({i.service_ref} on {i.provider_ecu_ref})</option>
                  ))}
                </select>
                <select aria-label="Target provider ECU" value={migrateEcu} onChange={(e) => setMigrateEcu(e.target.value)}>
                  <option value="">Target provider ECU…</option>
                  {ecus.map((e) => (
                    <option key={e.id} value={e.id}>{e.data.name || e.id} ({e.id})</option>
                  ))}
                </select>
                <button type="button" onClick={() => void previewMigration()} disabled={!migrateSvci || !migrateEcu}>
                  Preview Migration
                </button>
              </div>
              {migratePreview && (
                <div className="v08-drilldown">
                  <div>Preserved Logical Service Interface: {migratePreview.preserved_service_id}</div>
                  <div>Endpoints requiring update ({migratePreview.endpoints_to_update.length}):</div>
                  {migratePreview.endpoints_to_update.map((ep: any) => (
                    <div key={ep.endpoint_id}>
                      • {ep.endpoint_id} ({ep.role}): {ep.before.ecu_ref} ({ep.before.ip_address}:{ep.before.port}) → {ep.after.ecu_ref} ({ep.after.ip_address}:{ep.after.port})
                    </div>
                  ))}
                  <div className="v08-form-row" style={{ marginTop: 8 }}>
                    <button type="button" className="primary" onClick={() => void applyMigration()}>
                      Apply Provider Migration
                    </button>
                    <button type="button" onClick={() => setMigratePreview(null)}>Cancel</button>
                  </div>
                </div>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
