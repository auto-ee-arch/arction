/**
 * Studio Architecture Alternatives & Multi-Dimension Trade-Off Workbench (ALT01/ALT02, ADR 0045).
 */

import { useCallback, useEffect, useState } from 'react';
import { GitBranch, Scale, Trash2, CheckCircle2, AlertTriangle, Download, Sparkles } from 'lucide-react';
import type { OptimizationReport } from '../types/v09';
import type { Data, State } from './model';
import './v08Views.css';

interface AlternativeMeta {
  alt_id: string;
  name: string;
  description: string;
  parent_baseline_hash: string;
  created_at: string;
  changed_file_count: number;
  changed_files: string[];
  baseline_drifted: boolean;
}

interface ProvenanceEntry {
  alt_id: string;
  alt_name: string;
  parent_baseline_hash: string;
  adopted_at: string;
  adopted_entity_ids: string[];
}

export function AlternativesView({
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
  const [alternatives, setAlternatives] = useState<AlternativeMeta[]>([]);
  const [provenance, setProvenance] = useState<ProvenanceEntry[]>([]);
  const [newName, setNewName] = useState('');
  const [newDesc, setNewDesc] = useState('');
  const [selectedCompare, setSelectedCompare] = useState<string[]>(['main']);
  const [operatingMode, setOperatingMode] = useState('typical');
  const [comparison, setComparison] = useState<{ report: any; markdown: string } | null>(null);
  const [expandedDim, setExpandedDim] = useState<string | null>(null);
  const [adoptPreview, setAdoptPreview] = useState<any | null>(null);
  const [resolutions, setResolutions] = useState<Record<string, 'main' | 'alternative'>>({});
  const [statusMsg, setStatusMsg] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const [busy, setBusy] = useState(false);

  // ALT03 Pareto Multi-Objective Optimizer state (ADR 0052)
  const [optObjectives, setOptObjectives] = useState<string[]>([
    'min_max_latency_ms',
    'min_known_cost',
    'min_spf_count',
  ]);
  const [enforceAsil, setEnforceAsil] = useState(true);
  const [enforceWcrt, setEnforceWcrt] = useState(true);
  const [maxBusLoad, setMaxBusLoad] = useState('70');
  const [maxKnownCost, setMaxKnownCost] = useState('');
  const [lockedEcus, setLockedEcus] = useState<string[]>([]);
  const [optReport, setOptReport] = useState<OptimizationReport | null>(null);

  const ecuIds = project.rows.filter((r) => r.kind === 'ecus').map((r) => r.id);

  function toggleOptObjective(obj: string) {
    setOptObjectives((prev) =>
      prev.includes(obj) ? prev.filter((x) => x !== obj) : [...prev, obj],
    );
  }

  function toggleLockedEcu(ecuId: string) {
    setLockedEcus((prev) =>
      prev.includes(ecuId) ? prev.filter((x) => x !== ecuId) : [...prev, ecuId],
    );
  }

  async function handleRunOptimizer() {
    if (optObjectives.length === 0) {
      setErrorMsg('Select at least one optimization objective.');
      return;
    }
    setBusy(true);
    setErrorMsg('');
    try {
      const res = (await request('optimizer.run', {
        variant: previewVariant || undefined,
        objectives: optObjectives,
        constraints: {
          enforce_asil: enforceAsil,
          enforce_wcrt_budget: enforceWcrt,
          max_bus_load_pct: Number(maxBusLoad) || 70,
          max_known_cost: maxKnownCost.trim() ? Number(maxKnownCost) : null,
          locked_ecus: lockedEcus,
        },
      })) as OptimizationReport;
      setOptReport(res);
      setStatusMsg(
        res.feasible
          ? `Found ${res.pareto_frontier.length} Validate-verified Pareto proposal(s) via ${res.search_mode} search (${res.evaluated_count}/${res.search_space_size}).`
          : `No feasible solution (${res.conflicting_constraints.length} conflicting hard constraint(s)); source model unchanged.`,
      );
    } catch (e: any) {
      setErrorMsg(e?.message ?? String(e));
    } finally {
      setBusy(false);
    }
  }

  async function handleAdoptPareto(candidateId: string) {
    setBusy(true);
    setErrorMsg('');
    try {
      const res = await request('optimizer.adopt', {
        candidate_id: candidateId,
        variant: previewVariant || undefined,
        objectives: optObjectives,
        constraints: {
          enforce_asil: enforceAsil,
          enforce_wcrt_budget: enforceWcrt,
          max_bus_load_pct: Number(maxBusLoad) || 70,
          max_known_cost: maxKnownCost.trim() ? Number(maxKnownCost) : null,
          locked_ecus: lockedEcus,
        },
      });
      setStatusMsg(
        `Adopted Pareto candidate '${candidateId}' as isolated alternative '${res?.alternative?.alt_id}' with optimization provenance.`,
      );
      await refreshList();
    } catch (e: any) {
      setErrorMsg(e?.message ?? String(e));
    } finally {
      setBusy(false);
    }
  }

  const refreshList = useCallback(async () => {
    try {
      const res = await request('alternative.list', {});
      const list = Array.isArray(res.alternatives) ? res.alternatives : [];
      setAlternatives(list);
      setProvenance(Array.isArray(res.provenance) ? res.provenance : []);
      setSelectedCompare((prev) => {
        const valid = new Set(['main', ...list.map((a: AlternativeMeta) => a.alt_id)]);
        const kept = prev.filter((id) => valid.has(id));
        if (kept.length < 2 && list.length > 0) {
          return ['main', ...list.slice(0, 2).map((a: AlternativeMeta) => a.alt_id)];
        }
        return kept.length ? kept : ['main'];
      });
    } catch (e: any) {
      setErrorMsg(e?.message ?? String(e));
    }
  }, [request]);

  useEffect(() => {
    void refreshList();
  }, [refreshList, project.version]);

  async function handleCreate() {
    if (!newName.trim()) return;
    setBusy(true);
    setErrorMsg('');
    try {
      const created = await request('alternative.create', {
        name: newName.trim(),
        description: newDesc.trim(),
        locked_scope: { variant: previewVariant || null, operating_mode: operatingMode },
      });
      setNewName('');
      setNewDesc('');
      setStatusMsg(`Created isolated alternative '${created.alt_id}' (${created.name}).`);
      await refreshList();
    } catch (e: any) {
      setErrorMsg(e?.message ?? String(e));
    } finally {
      setBusy(false);
    }
  }

  async function handleDelete(altId: string) {
    setBusy(true);
    setErrorMsg('');
    try {
      await request('alternative.delete', { alt_id: altId });
      setStatusMsg(`Deleted alternative '${altId}'.`);
      if (adoptPreview?.alt_id === altId) setAdoptPreview(null);
      await refreshList();
    } catch (e: any) {
      setErrorMsg(e?.message ?? String(e));
    } finally {
      setBusy(false);
    }
  }

  async function handleCompare() {
    if (selectedCompare.length < 2) {
      setErrorMsg('Select at least 2 candidates (e.g., Main + an alternative) to compare.');
      return;
    }
    setBusy(true);
    setErrorMsg('');
    try {
      const res = await request('alternative.compare', {
        candidates: selectedCompare.map((id) => ({ id })),
        variant: previewVariant || undefined,
        operating_mode: operatingMode,
      });
      setComparison(res);
      setStatusMsg(`Compared ${selectedCompare.length} candidates under locked scope (${previewVariant || 'default'} / ${operatingMode}).`);
    } catch (e: any) {
      setErrorMsg(e?.message ?? String(e));
    } finally {
      setBusy(false);
    }
  }

  async function handlePreviewAdopt(altId: string) {
    setBusy(true);
    setErrorMsg('');
    try {
      const prev = await request('alternative.previewAdopt', { alt_id: altId });
      setAdoptPreview(prev);
      const defaults: Record<string, 'main' | 'alternative'> = {};
      for (const c of prev.conflicts ?? []) {
        defaults[c.id] = 'alternative';
      }
      setResolutions(defaults);
    } catch (e: any) {
      setErrorMsg(e?.message ?? String(e));
    } finally {
      setBusy(false);
    }
  }

  async function handleAdopt(confirmed: boolean) {
    if (!adoptPreview) return;
    setBusy(true);
    setErrorMsg('');
    try {
      const res = await request('alternative.adopt', {
        alt_id: adoptPreview.alt_id,
        confirmed,
        resolutions,
      });
      if (res.cancelled) {
        setStatusMsg('Adoption cancelled with zero changes to the main model.');
      } else if (res.adopted) {
        onApplied(res.state, `Adopted ${res.adopted_ids.length} object(s) from '${adoptPreview.alt_id}'`);
        setStatusMsg(
          `Adopted ${res.adopted_ids.length} object(s) from '${adoptPreview.alt_id}' (single-step Undo available).`,
        );
      } else {
        setStatusMsg('No changes selected for adoption.');
      }
      setAdoptPreview(null);
      await refreshList();
    } catch (e: any) {
      setErrorMsg(e?.message ?? String(e));
    } finally {
      setBusy(false);
    }
  }

  function downloadMarkdown() {
    if (!comparison) return;
    const blob = new Blob([comparison.markdown], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'architecture-tradeoff-report.md';
    a.click();
    URL.revokeObjectURL(url);
  }

  function toggleCompare(id: string) {
    setSelectedCompare((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  }

  return (
    <div className="v08-pane" data-testid="alternatives-view">
      <div className="v08-header">
        <h2>
          <GitBranch size={17} />
          Architecture Alternatives &amp; Trade-Off Comparison
        </h2>
        <span className="v08-badge info">Local sandbox · .arction/alternatives/</span>
      </div>

      {errorMsg && <div className="v08-banner err">{errorMsg}</div>}
      {statusMsg && <div className="v08-banner">{statusMsg}</div>}

      {/* Create candidate form */}
      <div className="v08-card">
        <strong>Create Isolated Candidate Alternative (ALT01)</strong>
        <span className="v08-muted">
          Candidates live in local isolated snapshots (works without Git). Editing one candidate never alters siblings or the main model.
        </span>
        <div className="v08-form-row">
          <input
            aria-label="Alternative name"
            placeholder="e.g. Option C: Dedicated MotionCANFD"
            value={newName}
            disabled={readOnly || busy}
            onChange={(e) => setNewName(e.target.value)}
            style={{ minWidth: 240 }}
          />
          <input
            aria-label="Alternative description"
            placeholder="Rationale / notes (optional)"
            value={newDesc}
            disabled={readOnly || busy}
            onChange={(e) => setNewDesc(e.target.value)}
            style={{ minWidth: 220 }}
          />
          <button
            type="button"
            className="primary"
            disabled={readOnly || busy || !newName.trim()}
            onClick={() => void handleCreate()}
          >
            Create alternative
          </button>
        </div>
      </div>

      {/* Candidate list & compare controls */}
      <div className="v08-card">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
          <strong>Candidate Snapshots ({alternatives.length})</strong>
          <div className="v08-form-row">
            <label className="v08-muted">
              Mode:{' '}
              <select value={operatingMode} onChange={(e) => setOperatingMode(e.target.value)}>
                <option value="typical">typical</option>
                <option value="peak">peak</option>
                <option value="sleep">sleep</option>
              </select>
            </label>
            <button
              type="button"
              className="primary"
              disabled={busy || selectedCompare.length < 2}
              onClick={() => void handleCompare()}
            >
              <Scale size={13} style={{ marginRight: 4, verticalAlign: -2 }} />
              Compare Selected ({selectedCompare.length})
            </button>
          </div>
        </div>

        <div className="v08-table-wrap">
          <table className="v08-table">
            <thead>
              <tr>
                <th>Compare</th>
                <th>ID</th>
                <th>Name</th>
                <th>Changed Files</th>
                <th>Baseline Drift</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>
                  <input
                    type="checkbox"
                    checked={selectedCompare.includes('main')}
                    onChange={() => toggleCompare('main')}
                  />
                </td>
                <td><code>main</code></td>
                <td>Primary Architecture Model</td>
                <td>—</td>
                <td><span className="v08-badge ok">Baseline</span></td>
                <td>—</td>
              </tr>
              {alternatives.map((alt) => (
                <tr key={alt.alt_id}>
                  <td>
                    <input
                      type="checkbox"
                      checked={selectedCompare.includes(alt.alt_id)}
                      onChange={() => toggleCompare(alt.alt_id)}
                    />
                  </td>
                  <td><code>{alt.alt_id}</code></td>
                  <td>
                    <div>{alt.name}</div>
                    {alt.description && <div className="v08-muted">{alt.description}</div>}
                  </td>
                  <td>{alt.changed_file_count}</td>
                  <td>
                    {alt.baseline_drifted ? (
                      <span className="v08-badge warn">Baseline drifted</span>
                    ) : (
                      <span className="v08-badge ok">In sync</span>
                    )}
                  </td>
                  <td style={{ display: 'flex', gap: 6 }}>
                    <button
                      type="button"
                      disabled={readOnly || busy}
                      onClick={() => void handlePreviewAdopt(alt.alt_id)}
                    >
                      Preview adopt
                    </button>
                    <button
                      type="button"
                      disabled={readOnly || busy}
                      onClick={() => void handleDelete(alt.alt_id)}
                      title="Delete alternative"
                    >
                      <Trash2 size={12} />
                    </button>
                  </td>
                </tr>
              ))}
              {alternatives.length === 0 && (
                <tr>
                  <td colSpan={6} className="v08-muted">
                    No candidate alternatives yet. Create one above to evaluate A/B/C architecture options.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Three-way adoption preview */}
      {adoptPreview && (
        <div className="v08-card" data-testid="adopt-preview-card">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
            <strong>
              Three-Way Adoption Preview: <code>{adoptPreview.alt_id}</code> ({adoptPreview.alt_name})
            </strong>
            <span className={`v08-badge ${adoptPreview.summary.conflicts > 0 ? 'warn' : 'ok'}`}>
              {adoptPreview.summary.non_conflicting} non-conflicting · {adoptPreview.summary.conflicts} conflict(s)
            </span>
          </div>
          {adoptPreview.baseline_drifted && (
            <div className="v08-banner warn">
              <span>
                <AlertTriangle size={13} style={{ marginRight: 5, verticalAlign: -2 }} />
                Main baseline changed after branching ({adoptPreview.parent_baseline_hash.slice(0, 10)} → {adoptPreview.current_main_hash.slice(0, 10)}). Resolve conflicts explicitly below.
              </span>
            </div>
          )}
          {adoptPreview.conflicts.length > 0 && (
            <div className="v08-table-wrap">
              <table className="v08-table">
                <thead>
                  <tr>
                    <th>Conflicting Entity</th>
                    <th>Main Changes</th>
                    <th>Alternative Changes</th>
                    <th>Resolution</th>
                  </tr>
                </thead>
                <tbody>
                  {adoptPreview.conflicts.map((c: any) => (
                    <tr key={c.id}>
                      <td><code>{c.id}</code> ({c.kind})</td>
                      <td>{(c.main_changes ?? []).map((x: any) => x.field).join(', ') || c.main_action}</td>
                      <td>{(c.alternative_changes ?? []).map((x: any) => x.field).join(', ') || c.alternative_action}</td>
                      <td>
                        <select
                          aria-label={`Resolve ${c.id}`}
                          value={resolutions[c.id] ?? 'alternative'}
                          onChange={(e) =>
                            setResolutions((prev) => ({
                              ...prev,
                              [c.id]: e.target.value as 'main' | 'alternative',
                            }))
                          }
                        >
                          <option value="alternative">Use alternative</option>
                          <option value="main">Keep main</option>
                        </select>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <div className="v08-form-row">
            <button type="button" className="primary" disabled={busy} onClick={() => void handleAdopt(true)}>
              <CheckCircle2 size={13} style={{ marginRight: 4, verticalAlign: -2 }} />
              Adopt Selected Changes
            </button>
            <button type="button" disabled={busy} onClick={() => void handleAdopt(false)}>
              Cancel (zero changes)
            </button>
          </div>
        </div>
      )}

      {/* 8-dimension trade-off comparison matrix (ALT02) */}
      {comparison && (
        <div className="v08-card" data-testid="tradeoff-comparison-matrix">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
            <strong>
              Multi-Dimension Trade-Off Matrix (Locked: {comparison.report.locked_scope.variant ?? 'default'} / {comparison.report.locked_scope.operating_mode})
            </strong>
            <button type="button" onClick={downloadMarkdown}>
              <Download size={12} style={{ marginRight: 4, verticalAlign: -2 }} />
              Export Markdown
            </button>
          </div>

          <div className="v08-table-wrap">
            <table className="v08-table">
              <thead>
                <tr>
                  <th>Candidate</th>
                  <th>Max Bus Load</th>
                  <th>Frames</th>
                  <th>Max WCRT (ms)</th>
                  <th>ASIL B–D SPF</th>
                  <th>Power (W)</th>
                  <th>Comm / IO Ports</th>
                  <th>Cost</th>
                </tr>
              </thead>
              <tbody>
                {comparison.report.candidates.map((cand: any) => {
                  const m = cand.metrics;
                  return (
                    <tr key={cand.id}>
                      <td><code>{cand.id}</code> · {cand.label}</td>
                      <td>{m.max_bus_load_pct}%</td>
                      <td>{m.total_frames}</td>
                      <td>{m.max_wcrt_ms ?? '—'}</td>
                      <td>{m.safety_spf_asil_b_to_d ?? '—'}</td>
                      <td>{m.power_total_w} W</td>
                      <td>{m.ecu_comm_ports_used} / {m.ecu_io_channels_used}</td>
                      <td>
                        {m.cost_status === 'unknown' ? (
                          <span className="v08-badge muted">unknown (excluded from ranking)</span>
                        ) : (
                          m.cost_total
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {comparison.report.excluded_from_ranking?.length > 0 && (
            <div className="v08-banner warn">
              <span>
                {comparison.report.excluded_from_ranking.map((e: any) => `${e.dimension}: ${e.reason}`).join(' · ')}
              </span>
            </div>
          )}

          {comparison.report.comparisons.map((cmp: any) => (
            <div key={cmp.candidate_id} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <strong>Delta: <code>{cmp.baseline_id}</code> → <code>{cmp.candidate_id}</code></strong>
              <div className="v08-subtabs">
                {Object.entries(cmp.dimensions).map(([dimKey, dimVal]: [string, any]) => {
                  const id = `${cmp.candidate_id}:${dimKey}`;
                  return (
                    <button
                      key={dimKey}
                      type="button"
                      className={expandedDim === id ? 'active' : ''}
                      onClick={() => setExpandedDim(expandedDim === id ? null : id)}
                    >
                      {dimKey} ({dimVal.confidence})
                    </button>
                  );
                })}
              </div>
              {expandedDim?.startsWith(`${cmp.candidate_id}:`) && (() => {
                const dimKey = expandedDim.split(':')[1]!;
                const dimVal = cmp.dimensions[dimKey];
                return (
                  <div className="v08-drilldown">
                    {JSON.stringify(
                      {
                        dimension: dimKey,
                        confidence: dimVal.confidence,
                        common_scope: dimVal.common_scope,
                        added_scope: dimVal.added_scope,
                        removed_scope: dimVal.removed_scope,
                        drilldown: dimVal.drilldown,
                      },
                      null,
                      2,
                    )}
                  </div>
                );
              })()}
            </div>
          ))}
        </div>
      )}

      {/* ALT03: Constraint-Separated Multi-Objective Pareto Optimizer */}
      <div className="v08-card" data-testid="pareto-optimizer-panel">
        <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
          <strong>
            <Sparkles size={14} style={{ marginRight: 5, verticalAlign: -2 }} />
            Optimize Architecture — Multi-Objective Pareto Explorer (ALT03)
          </strong>
          <span className="v08-badge info">
            Hard Constraints Separated · Every Proposal Validated
          </span>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 12 }}>
          <div>
            <div className="v08-muted" style={{ fontSize: 12, marginBottom: 4 }}>
              <strong>Hard Constraints</strong>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
              <label>
                <input
                  type="checkbox"
                  checked={enforceAsil}
                  onChange={(e) => setEnforceAsil(e.target.checked)}
                />{' '}
                Enforce ECU ASIL Capability
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={enforceWcrt}
                  onChange={(e) => setEnforceWcrt(e.target.checked)}
                />{' '}
                Enforce Chain WCRT Budgets
              </label>
              <label>
                Max Bus Load (%){' '}
                <input
                  type="number"
                  aria-label="Max bus load percent"
                  value={maxBusLoad}
                  onChange={(e) => setMaxBusLoad(e.target.value)}
                  style={{ width: 72 }}
                />
              </label>
              <label>
                Max Known BOM Cost (optional){' '}
                <input
                  type="number"
                  aria-label="Max known BOM cost"
                  placeholder="no limit"
                  value={maxKnownCost}
                  onChange={(e) => setMaxKnownCost(e.target.value)}
                  style={{ width: 96 }}
                />
              </label>
              {ecuIds.length > 0 && (
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 4 }}>
                  <span className="v08-muted">Lock ECUs:</span>
                  {ecuIds.map((eid) => (
                    <label key={eid} style={{ fontSize: 11 }}>
                      <input
                        type="checkbox"
                        checked={lockedEcus.includes(eid)}
                        onChange={() => toggleLockedEcu(eid)}
                      />{' '}
                      <code>{eid}</code>
                    </label>
                  ))}
                </div>
              )}
            </div>
          </div>

          <div>
            <div className="v08-muted" style={{ fontSize: 12, marginBottom: 4 }}>
              <strong>Pareto Objectives (Minimize)</strong>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
              {(
                [
                  ['min_max_latency_ms', 'Max Functional Chain Latency (ms)'],
                  ['min_known_cost', 'Known Hardware BOM Cost'],
                  ['min_wire_length_m', 'Total Harness / Wire Length (m)'],
                  ['min_weight_g', 'Total Hardware Weight (g)'],
                  ['min_spf_count', 'Safety Single-Point Faults (SPF)'],
                ] as const
              ).map(([key, label]) => (
                <label key={key}>
                  <input
                    type="checkbox"
                    checked={optObjectives.includes(key)}
                    onChange={() => toggleOptObjective(key)}
                  />{' '}
                  {label}
                </label>
              ))}
            </div>
          </div>
        </div>

        <div>
          <button
            type="button"
            className="primary"
            disabled={busy}
            onClick={() => void handleRunOptimizer()}
          >
            Run Pareto Optimizer
          </button>
        </div>

        {optReport && !optReport.feasible && (
          <div className="v08-banner err" data-testid="pareto-infeasible">
            <div>
              <strong>Infeasible — Conflicting Hard Constraints (Original Model Untouched):</strong>
              <ul style={{ margin: '4px 0 0 18px' }}>
                {optReport.conflicting_constraints.map((c, idx) => (
                  <li key={`${c.constraint}-${idx}`}>
                    <code>{c.constraint}</code>: {c.detail}
                  </li>
                ))}
              </ul>
            </div>
          </div>
        )}

        {optReport && optReport.feasible && (
          <div data-testid="pareto-frontier-results" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div className="v08-muted" style={{ fontSize: 12 }}>
              Search mode: <strong>{optReport.search_mode}</strong> ({optReport.evaluated_count}/
              {optReport.search_space_size} evaluated) · Non-dominated verified proposals:{' '}
              <strong>{optReport.pareto_frontier.length}</strong>
            </div>
            <div className="v08-table-wrap">
              <table className="v08-table">
                <thead>
                  <tr>
                    <th>Proposal</th>
                    <th>Validate</th>
                    {optReport.objectives.map((o) => (
                      <th key={o}>{o}</th>
                    ))}
                    <th>Changes / Rationale</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {optReport.pareto_frontier.map((cand) => (
                    <tr key={cand.candidate_id}>
                      <td><code>{cand.candidate_id}</code></td>
                      <td>
                        <span className={`v08-badge ${cand.validation_passed ? 'ok' : 'err'}`}>
                          {cand.validation_passed ? 'PASSED' : 'FAILED'}
                        </span>
                      </td>
                      {optReport.objectives.map((o) => (
                        <td key={o}>{cand.objectives[o] ?? '—'}</td>
                      ))}
                      <td>
                        <div style={{ fontSize: 11 }}>{cand.rationale}</div>
                      </td>
                      <td>
                        <button
                          type="button"
                          disabled={busy || readOnly || !cand.validation_passed}
                          onClick={() => void handleAdoptPareto(cand.candidate_id)}
                        >
                          Adopt as Alternative
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>

      {/* Adoption provenance history */}
      {provenance.length > 0 && (
        <div className="v08-card">
          <strong>Adoption Provenance History (ALT01-AC4)</strong>
          <div className="v08-table-wrap">
            <table className="v08-table">
              <thead>
                <tr>
                  <th>Alternative</th>
                  <th>Parent Baseline Hash</th>
                  <th>Adopted Entities</th>
                  <th>Adopted At</th>
                </tr>
              </thead>
              <tbody>
                {provenance.map((p, idx) => (
                  <tr key={`${p.alt_id}-${idx}`}>
                    <td><code>{p.alt_id}</code> ({p.alt_name})</td>
                    <td><code>{p.parent_baseline_hash.slice(0, 14)}</code></td>
                    <td>{p.adopted_entity_ids.length}</td>
                    <td>{p.adopted_at}</td>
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
