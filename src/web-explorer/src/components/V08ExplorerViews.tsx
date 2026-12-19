/**
 * Read-only Web Explorer 2.5.0 views for Schema 1.5 QoS/SOA/PDU-NM, Diagnostics, and Cybersecurity.
 * Maintains strict view parity with Desktop Studio (ADR 0026).
 */

import { useState } from 'react';
import { Lock, Network, Stethoscope } from 'lucide-react';
import type { V08ViewsPayload } from '../types/v08';
import type { V09ViewsPayload } from '../types/v09';
import '../studio/v08Views.css';

export function ExplorerQosView({ data }: { data?: V08ViewsPayload }) {
  const [showOta, setShowOta] = useState(true);
  const [sub, setSub] = useState<'qos' | 'pdu' | 'soa'>('qos');
  const qos = data?.ethernet_qos;
  const pdu = data?.pdu_nm;
  const soa = data?.soa_instances;
  const [mode, setMode] = useState(pdu?.modes[0] ?? 'run');

  return (
    <div className="v08-pane" data-testid="explorer-qos-view">
      <div className="v08-header">
        <h2><Network size={17} /> Ethernet QoS, SOA Instances &amp; PDU/NM (Read-Only)</h2>
        <div className="v08-subtabs">
          <button type="button" className={sub === 'qos' ? 'active' : ''} onClick={() => setSub('qos')}>
            Ethernet QoS ({qos?.summary.flow_count ?? 0})
          </button>
          <button type="button" className={sub === 'pdu' ? 'active' : ''} onClick={() => setSub('pdu')}>
            PDUs &amp; NM ({pdu?.modes.length ?? 0})
          </button>
          <button type="button" className={sub === 'soa' ? 'active' : ''} onClick={() => setSub('soa')}>
            SOA Instances ({soa?.summary.instance_count ?? 0})
          </button>
        </div>
      </div>

      {sub === 'qos' && qos && (
        <>
          <div className="v08-card">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <strong>Per-Queue Bandwidth Utilization</strong>
              <label style={{ fontSize: 12 }}>
                <input type="checkbox" checked={showOta} onChange={(e) => setShowOta(e.target.checked)} /> Include OTA Burst
              </label>
            </div>
            <div className="v08-table-wrap">
              <table className="v08-table">
                <thead>
                  <tr>
                    <th>ECU · Port</th>
                    <th>PCP</th>
                    <th>Baseline</th>
                    <th>With OTA</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {qos.queue_loads.map((q) => {
                    const pct = showOta ? q.with_ota_util_pct : q.baseline_util_pct;
                    const over = showOta ? q.over_budget_with_ota : q.over_budget_baseline;
                    return (
                      <tr key={`${q.ecu_id}.${q.port_name}.${q.pcp}`}>
                        <td><code>{q.ecu_id}.{q.port_name}</code></td>
                        <td>PCP {q.pcp} ({q.shaper})</td>
                        <td>{q.baseline_mbps} Mbps</td>
                        <td>{q.with_ota_mbps} Mbps</td>
                        <td><span className={`v08-badge ${over ? 'err' : 'ok'}`}>{pct}%</span></td>
                      </tr>
                    );
                  })}
                  {qos.queue_loads.length === 0 && (
                    <tr><td colSpan={5} className="v08-muted">No Ethernet QoS flows in snapshot.</td></tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>

          <div className="v08-card">
            <strong>Link-Failure Report: Reachability vs. Recovery Latency</strong>
            <div className="v08-table-wrap">
              <table className="v08-table">
                <thead>
                  <tr>
                    <th>Bus</th>
                    <th>Failed Link</th>
                    <th>Reachability</th>
                    <th>Recovery Latency</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {qos.link_failures.map((lf) => (
                    <tr key={`${lf.bus_id}:${lf.failed_link}`}>
                      <td><code>{lf.bus_id}</code></td>
                      <td><code>{lf.failed_link}</code></td>
                      <td><span className={`v08-badge ${lf.reachability.reachable ? 'ok' : 'err'}`}>{lf.reachability.reachable ? 'Reachable' : 'Disconnected'}</span></td>
                      <td>{lf.recovery_latency.recovery_ms !== null ? `${lf.recovery_latency.recovery_ms} ms` : '—'}</td>
                      <td><span className="v08-badge info">{lf.recovery_latency.recovery_status}</span></td>
                    </tr>
                  ))}
                  {qos.link_failures.length === 0 && (
                    <tr><td colSpan={5} className="v08-muted">No Ethernet link failure scenarios in snapshot.</td></tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}

      {sub === 'pdu' && pdu && (
        <div className="v08-card">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <strong>Per-Mode PDU Bus Load</strong>
            <div className="v08-subtabs">
              {pdu.modes.map((m) => (
                <button key={m} type="button" className={mode === m ? 'active' : ''} onClick={() => setMode(m)}>{m}</button>
              ))}
            </div>
          </div>
          <div className="v08-table-wrap">
            <table className="v08-table">
              <thead>
                <tr><th>Bus</th><th>Nominal</th><th>Worst-Case Burst</th><th>Active PDUs</th></tr>
              </thead>
              <tbody>
                {(pdu.by_mode[mode] ?? []).map((b) => (
                  <tr key={b.bus_id}>
                    <td><code>{b.bus_id}</code></td>
                    <td>{b.nominal_load_pct}%</td>
                    <td>{b.worst_case_load_pct}%</td>
                    <td>{b.active_pdu_count}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {sub === 'soa' && soa && (
        <div className="v08-card">
          <strong>SOA Service Instances ({soa.summary.instance_count})</strong>
          <div className="v08-table-wrap">
            <table className="v08-table">
              <thead>
                <tr><th>Instance</th><th>Service</th><th>Version</th><th>Provider</th><th>Endpoint</th></tr>
              </thead>
              <tbody>
                {soa.instances.map((i) => (
                  <tr key={i.id}>
                    <td><code>{i.id}</code></td>
                    <td><code>{i.service_ref}</code></td>
                    <td>v{i.major_version}.{i.minor_version}</td>
                    <td><code>{i.provider_ecu_ref}</code></td>
                    <td>{i.provider_endpoint ? `${i.provider_endpoint.ip_address}:${i.provider_endpoint.port}` : i.provider_endpoint_ref}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}

export function ExplorerDiagnosticsView({ data }: { data?: V08ViewsPayload }) {
  const diag = data?.diagnostics;
  return (
    <div className="v08-pane" data-testid="explorer-diagnostics-view">
      <div className="v08-header">
        <h2><Stethoscope size={17} /> Offline UDS Diagnostics Matrix (Read-Only)</h2>
        <span className="v08-badge info">Offline Modeling &amp; Validation Only</span>
      </div>
      {diag ? (
        <div className="v08-card">
          <strong>Diagnostic Paths ({diag.paths.length})</strong>
          {diag.paths.map((p) => (
            <div key={p.id} className="v08-card">
              <div>
                <strong><code>{p.id}</code> · {p.name}</strong> ({p.access_kind} · {p.transport} · TX {p.tx_address} / RX {p.rx_address ?? 'MISSING'})
              </div>
              <div className="v08-hop-row">
                <strong>Req →</strong>
                {p.request_hops.map((h, i) => (
                  <span key={i} className="v08-hop-pill">{h.from_ecu} → {h.to_ecu} ({h.bus_ref ?? 'NONE'})</span>
                ))}
              </div>
              <div className="v08-hop-row">
                <strong>Resp ←</strong>
                {p.response_hops.map((h, i) => (
                  <span key={i} className="v08-hop-pill">{h.from_ecu} → {h.to_ecu} ({h.bus_ref ?? 'MISSING'})</span>
                ))}
              </div>
            </div>
          ))}
          {diag.paths.length === 0 && <div className="v08-muted">No UDS diagnostic paths in snapshot.</div>}
        </div>
      ) : (
        <div className="v08-muted">No Schema 1.5 diagnostics payload in this snapshot.</div>
      )}
    </div>
  );
}

export function ExplorerCybersecurityView({
  data,
  v09Data,
}: {
  data?: V08ViewsPayload;
  v09Data?: V09ViewsPayload;
}) {
  const sec = data?.cybersecurity;
  const ota = v09Data?.ota;
  return (
    <div className="v08-pane" data-testid="explorer-cybersecurity-view">
      <div className="v08-header">
        <h2><Lock size={17} /> ISO/SAE 21434 Cybersecurity, IDPS &amp; OTA (Read-Only)</h2>
        <span className="v08-badge info">CAL1–CAL4 · Offline Model Verification</span>
      </div>
      {sec ? (
        <>
          <div className="v08-card">
            <strong>IDPS Traceability Pipelines ({sec.idps_pipelines.length})</strong>
            {sec.idps_pipelines.map((pipe) => (
              <div key={pipe.id} className="v08-card">
                <div><strong><code>{pipe.id}</code> · {pipe.name}</strong></div>
                {pipe.sensor_traces.map((st) => (
                  <div key={st.sensor_ecu_ref} className="v08-hop-row">
                    <span className="v08-hop-pill">{st.sensor_ecu_ref}</span> →
                    <span className="v08-hop-pill">{st.correlator_ecu_ref ?? 'MISSING'}</span> →
                    <span className="v08-hop-pill">{st.upload_ecu_ref ?? 'MISSING'}</span>
                    <span className={`v08-badge ${st.reaches_upload ? 'ok' : 'err'}`}>
                      {st.reaches_upload ? 'Traced' : 'Broken'}
                    </span>
                  </div>
                ))}
              </div>
            ))}
            {sec.idps_pipelines.length === 0 && <div className="v08-muted">No IDPS pipelines in snapshot.</div>}
          </div>
          {sec.issues.length > 0 && (
            <div className="v08-card">
              <strong>DRC-SEC-001 Findings ({sec.issues.length})</strong>
              {sec.issues.map((i, idx) => (
                <div key={idx} className="v08-banner err">
                  <span><code>{i.entity_id}</code>: {i.message}</span>
                  <span className="v08-badge err">{i.issue_type}</span>
                </div>
              ))}
            </div>
          )}
        </>
      ) : (
        <div className="v08-muted">No Schema 1.5 cybersecurity payload in this snapshot.</div>
      )}

      {ota && ota.campaigns.length > 0 && (
        <div className="v08-card" data-testid="explorer-ota-section">
          <strong>Offline OTA Orchestration &amp; Interlocks ({ota.campaign_count})</strong>
          {ota.campaigns.map((camp) => (
            <div key={camp.campaign_id} className="v08-card">
              <div>
                <strong><code>{camp.campaign_id}</code> · {camp.name}</strong> (Master{' '}
                <code>{camp.master_ecu_ref}</code> · Downloader <code>{camp.downloader_ecu_ref}</code>)
              </div>
              {camp.dependency_cycles.length > 0 ? (
                <div className="v08-banner err">
                  Circular Dependency: {camp.dependency_cycles.map((c) => c.join(' → ')).join(' | ')}
                </div>
              ) : (
                <div className="v08-hop-row">
                  <strong>Flashing Order:</strong>
                  {camp.flashing_order.map((e) => (
                    <span key={e} className="v08-hop-pill">{e}</span>
                  ))}
                </div>
              )}
              <div className="v08-table-wrap">
                <table className="v08-table">
                  <thead>
                    <tr>
                      <th>Target ECU</th>
                      <th>Version</th>
                      <th>Recovery State</th>
                      <th>Power-Loss Trace</th>
                    </tr>
                  </thead>
                  <tbody>
                    {camp.power_loss_traces.map((pt) => (
                      <tr key={pt.target_ecu_ref}>
                        <td><code>{pt.target_ecu_ref}</code></td>
                        <td>{pt.target_version}</td>
                        <td><span className={`v08-badge ${pt.traceable ? 'ok' : 'err'}`}>{pt.recovery_state ?? 'MISSING'}</span></td>
                        <td>{pt.state_trace.join(' → ')}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
