import { useState } from 'react';
import { GitCompare, X } from 'lucide-react';
import type { Data } from './model';

export interface BaselineCompareModalProps {
  request: (method: string, params?: Data) => Promise<any>;
  onClose: () => void;
}

export function BaselineCompareModal({ request, onClose }: BaselineCompareModalProps) {
  const [baselineA, setBaselineA] = useState('');
  const [baselineB, setBaselineB] = useState('');
  const [variant, setVariant] = useState('');
  const [result, setResult] = useState<{ diff: Data; markdown: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function runCompare() {
    if (!baselineA.trim() || !baselineB.trim()) return;
    setBusy(true);
    setError('');
    try {
      const res = await request('baseline.compare', {
        baseline_a: baselineA.trim(),
        baseline_b: baselineB.trim(),
        variant: variant.trim() || undefined,
      });
      setResult(res);
    } catch (err) {
      setResult(null);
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
        aria-label="Compare Immutable Baselines"
        style={{ width: 'min(840px, 95vw)', maxHeight: '90vh', overflowY: 'auto' }}
      >
        <div className="inline">
          <h2 style={{ margin: 0, display: 'flex', alignItems: 'center', gap: 6 }}>
            <GitCompare size={18} /> Immutable Baseline Comparison
          </h2>
          <span />
          <button type="button" aria-label="Close" onClick={onClose}>
            <X size={15} />
          </button>
        </div>

        <p style={{ fontSize: 12, marginTop: 6 }}>
          Compare two immutable release directories or architecture baselines by stable entity IDs,
          bus loads, WCRT timing, power budgets, and scope-aware Safety SPF without modifying either directory.
        </p>

        <div style={{ display: 'grid', gap: 8, marginTop: 8 }}>
          <label>
            Baseline A (Directory path)
            <input
              aria-label="Baseline A directory"
              value={baselineA}
              onChange={(e) => setBaselineA(e.target.value)}
              placeholder="/path/to/releases/B1"
            />
          </label>
          <label>
            Baseline B (Directory path)
            <input
              aria-label="Baseline B directory"
              value={baselineB}
              onChange={(e) => setBaselineB(e.target.value)}
              placeholder="/path/to/releases/B2"
            />
          </label>
          <label>
            Variant (optional)
            <input
              aria-label="Variant filter"
              value={variant}
              onChange={(e) => setVariant(e.target.value)}
              placeholder="e.g. flagship_ev"
            />
          </label>
        </div>

        {error && <p role="alert" className="warning" style={{ marginTop: 10 }}>{error}</p>}

        {result && (
          <div style={{ marginTop: 12, display: 'grid', gap: 10 }}>
            <div style={{ fontSize: 12 }}>
              <strong>Object Deltas:</strong> +
              {(result.diff?.objects ?? result.diff?.entities)?.added?.length ?? 0} added · ~
              {(result.diff?.objects ?? result.diff?.entities)?.modified?.length ?? 0} modified · -
              {(result.diff?.objects ?? result.diff?.entities)?.removed?.length ?? 0} removed
            </div>
            <pre
              aria-label="Baseline diff markdown report"
              style={{
                maxHeight: 340,
                overflow: 'auto',
                fontSize: 11,
                border: '1px solid #cbd5e1',
                borderRadius: 6,
                padding: 10,
              }}
            >
              {result.markdown}
            </pre>
          </div>
        )}

        <footer className="inline" style={{ marginTop: 14 }}>
          <button type="button" onClick={onClose}>
            Close
          </button>
          <span />
          <button
            type="button"
            className="primary"
            disabled={busy || !baselineA.trim() || !baselineB.trim()}
            onClick={() => void runCompare()}
          >
            {busy ? 'Comparing…' : 'Compare Baselines'}
          </button>
        </footer>
      </div>
    </div>
  );
}
