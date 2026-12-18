/**
 * Studio Architecture Alternatives & Multi-Dimension Trade-Off Workbench (ALT01/ALT02, ADR 0045).
 */

import { useCallback, useEffect, useState } from 'react';
import { GitBranch, Scale, Trash2, CheckCircle2, AlertTriangle, Download } from 'lucide-react';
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
