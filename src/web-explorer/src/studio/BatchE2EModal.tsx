import { useMemo, useState } from 'react';
import { ShieldCheck, X } from 'lucide-react';
import type { Data, State } from './model';
import { caption, records } from './authoring';

export interface BatchE2EModalProps {
  project: State;
  initialFrameIds?: string[];
  request: (method: string, params?: Data) => Promise<any>;
  onApplied: (state: State) => void;
  onClose: () => void;
}

export function BatchE2EModal({
  project,
  initialFrameIds = [],
  request,
  onApplied,
  onClose,
}: BatchE2EModalProps) {
  const frames = useMemo(() => records(project.rows, 'frames'), [project.rows]);
  const [selectedFrames, setSelectedFrames] = useState<string[]>(() =>
    initialFrameIds.length > 0
      ? initialFrameIds.filter((id) => frames.some((f) => f.id === id))
      : frames.slice(0, 1).map((f) => f.id),
  );
  const [profile, setProfile] = useState<'PROFILE_01' | 'PROFILE_04' | 'PROFILE_05' | 'PROFILE_11'>('PROFILE_01');
  const [scope, setScope] = useState<'bus' | 'global' | 'frame_group'>('bus');
  const [startDataId, setStartDataId] = useState('1');
  const [receiverPolicy, setReceiverPolicy] = useState<'strict' | 'monitor' | 'pass_through'>('strict');
  const [forwardingMode, setForwardingMode] = useState<'terminate' | 'pass_through'>('terminate');
  const [includeGatewayTargets, setIncludeGatewayTargets] = useState(true);
  const [preview, setPreview] = useState<Data | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const buildParams = (): Data => ({
    frame_ids: selectedFrames,
    profile,
    data_id_scope: scope,
    data_id_start: Math.max(0, Number(startDataId) || 1),
    receiver_policy: receiverPolicy,
    forwarding_mode: forwardingMode,
    include_gateway_targets: includeGatewayTargets,
  });

  async function runPreview() {
    setBusy(true);
    setError('');
    try {
      const res = await request('e2e.previewBatch', buildParams());
      setPreview(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function runApply() {
    setBusy(true);
    setError('');
    try {
      const res = await request('e2e.applyBatch', buildParams());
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

  return (
    <div className="shade">
      <div
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-label="Batch E2E Protection Wizard"
        style={{ width: 'min(780px, 95vw)' }}
      >
        <div className="inline">
          <h2 style={{ margin: 0, display: 'flex', alignItems: 'center', gap: 6 }}>
            <ShieldCheck size={18} /> Batch E2E Protection Wizard
          </h2>
          <span />
          <button type="button" aria-label="Close" onClick={onClose}>
            <X size={15} />
          </button>
        </div>

        <div style={{ marginTop: 10, display: 'grid', gap: 10 }}>
          <div className="inline" style={{ flexWrap: 'wrap', gap: 8 }}>
            <label>
              E2E Profile
              <select
                aria-label="E2E Profile"
                value={profile}
                onChange={(e) => {
                  setProfile(e.target.value as typeof profile);
                  setPreview(null);
                }}
              >
                <option value="PROFILE_01">PROFILE_01 (CRC 8b@0, Counter 4b@8, Payload@16)</option>
                <option value="PROFILE_04">PROFILE_04 (CRC 32b, Counter 16b)</option>
                <option value="PROFILE_05">PROFILE_05 (CRC 16b, Counter 8b)</option>
                <option value="PROFILE_11">PROFILE_11 (CRC 8b, Counter 4b)</option>
              </select>
            </label>
            <label>
              Data ID Scope
              <select
                aria-label="Data ID Scope"
                value={scope}
                onChange={(e) => {
                  setScope(e.target.value as typeof scope);
                  setPreview(null);
                }}
              >
                <option value="bus">Per Bus (bus)</option>
                <option value="global">Global (global)</option>
                <option value="frame_group">Frame / PDU Group (frame_group)</option>
              </select>
            </label>
            <label>
              Start Data ID
              <input
                type="number"
                min={0}
                value={startDataId}
                onChange={(e) => {
                  setStartDataId(e.target.value);
                  setPreview(null);
                }}
              />
            </label>
            <label>
              Receiver Policy
              <select
                value={receiverPolicy}
                onChange={(e) => setReceiverPolicy(e.target.value as typeof receiverPolicy)}
              >
                <option value="strict">Strict (reject invalid CRC/Counter)</option>
                <option value="monitor">Monitor (log &amp; continue)</option>
                <option value="pass_through">Pass-through</option>
              </select>
            </label>
            <label>
              Gateway Forwarding
              <select
                value={forwardingMode}
                onChange={(e) => setForwardingMode(e.target.value as typeof forwardingMode)}
              >
                <option value="terminate">Terminate &amp; re-protect on target bus</option>
                <option value="pass_through">Pass-through</option>
              </select>
            </label>
          </div>

          <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 }}>
            <input
              type="checkbox"
              style={{ width: 'auto', flexShrink: 0, margin: 0 }}
              checked={includeGatewayTargets}
              onChange={(e) => {
                setIncludeGatewayTargets(e.target.checked);
                setPreview(null);
              }}
            />
            Automatically discover and include gateway-forwarded target frames
          </label>

          <div>
            <strong>Target Frames ({selectedFrames.length} selected):</strong>
            <div
              style={{
                maxHeight: 150,
                overflowY: 'auto',
                border: '1px solid #334155',
                borderRadius: 6,
                padding: 8,
                marginTop: 4,
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fill, minmax(210px, 1fr))',
                gap: 6,
              }}
            >
              {frames.map((frm) => (
                <label
                  key={frm.id}
                  style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, textAlign: 'left' }}
                >
                  <input
                    type="checkbox"
                    style={{ width: 'auto', flexShrink: 0, margin: 0 }}
                    checked={selectedFrames.includes(frm.id)}
                    onChange={() => {
                      setSelectedFrames((prev) =>
                        prev.includes(frm.id) ? prev.filter((id) => id !== frm.id) : [...prev, frm.id],
                      );
                      setPreview(null);
                    }}
                  />
                  <span>
                    {caption(frm)} <small>({frm.data.dlc}B)</small>
                  </span>
                </label>
              ))}
            </div>
          </div>

          {error && <p role="alert" className="warning">{error}</p>}

          {preview && (() => {
            const items: Data[] = Array.isArray(preview.frames)
              ? preview.frames
              : Array.isArray(preview.frame_plans)
                ? preview.frame_plans
                : Array.isArray(preview.items)
                  ? preview.items
                  : [];
            const collisions: string[] = Array.isArray(preview.conflicts)
              ? preview.conflicts
              : Array.isArray(preview.collisions)
                ? preview.collisions
                : [];
            return (
              <div
                style={{
                  border: '1px solid #94a3b8',
                  borderRadius: 6,
                  padding: 10,
                  fontSize: 12,
                  maxHeight: 220,
                  overflowY: 'auto',
                }}
              >
                <strong>
                  Batch E2E Preview ({preview.profile} · {items.length} frame(s)):
                </strong>
                {collisions.length > 0 && (
                  <p role="alert" className="warning">
                    Data ID collisions detected: {collisions.join('; ')}
                  </p>
                )}
                {items.length > 0 && (
                  <table style={{ width: '100%', marginTop: 6, fontSize: 11 }}>
                    <thead>
                      <tr>
                        <th>Frame</th>
                        <th>Data ID</th>
                        <th>CRC Signal</th>
                        <th>Counter Signal</th>
                        <th>Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {items.map((item: Data) => (
                        <tr key={item.frame_id}>
                          <td><code>{item.frame_id}</code></td>
                          <td>{item.data_id}</td>
                          <td><code>{item.crc_signal_ref}</code></td>
                          <td><code>{item.counter_signal_ref}</code></td>
                          <td>
                            {(item.reused_crc && item.reused_counter && !item.changed) ||
                            item.idempotent_noop ||
                            item.reused
                              ? 'Idempotent reuse'
                              : 'Create / update'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            );
          })()}
        </div>

        <footer className="inline" style={{ marginTop: 14 }}>
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <span />
          <button
            type="button"
            disabled={busy || selectedFrames.length === 0}
            onClick={() => void runPreview()}
          >
            Preview E2E Layout
          </button>
          <button
            type="button"
            className="primary"
            disabled={
              busy ||
              selectedFrames.length === 0 ||
              Boolean(
                (preview?.conflicts && preview.conflicts.length > 0) ||
                (preview?.collisions && preview.collisions.length > 0),
              )
            }
            onClick={() => void runApply()}
          >
            {busy ? 'Applying…' : 'Apply Batch E2E'}
          </button>
        </footer>
      </div>
    </div>
  );
}
