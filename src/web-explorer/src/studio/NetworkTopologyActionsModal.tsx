import { useMemo, useState } from 'react';
import { ArrowRightLeft, Network, PlusCircle, X } from 'lucide-react';
import type { Data, Row, State } from './model';
import { caption, records } from './authoring';

type ActionMode = 'create' | 'attach' | 'migrate';

export interface NetworkTopologyActionsModalProps {
  project: State;
  initialMode?: ActionMode;
  initialSelectedEcuIds?: string[];
  request: (method: string, params?: Data) => Promise<any>;
  onApplied: (state: State, focusId?: string) => void;
  onClose: () => void;
}

export function NetworkTopologyActionsModal({
  project,
  initialMode = 'create',
  initialSelectedEcuIds = [],
  request,
  onApplied,
  onClose,
}: NetworkTopologyActionsModalProps) {
  const ecus = useMemo(() => records(project.rows, 'ecus'), [project.rows]);
  const buses = useMemo(() => records(project.rows, 'networks'), [project.rows]);

  const [mode, setMode] = useState<ActionMode>(initialMode);
  const [selectedEcus, setSelectedEcus] = useState<string[]>(() =>
    initialSelectedEcuIds.filter((id) => ecus.some((e) => e.id === id)),
  );
  const [busName, setBusName] = useState('NewBus');
  const [busType, setBusType] = useState<'CAN' | 'CAN_FD' | 'LIN' | 'AUTOMOTIVE_ETHERNET'>('CAN_FD');
  const [bitrateBps, setBitrateBps] = useState('500000');
  const [dataBitrateBps, setDataBitrateBps] = useState('2000000');
  const [targetBusId, setTargetBusId] = useState(buses[0]?.id ?? '');
  const [sourceBusId, setSourceBusId] = useState(buses[0]?.id ?? '');
  const [destBusId, setDestBusId] = useState(buses[1]?.id ?? buses[0]?.id ?? '');
  const [preview, setPreview] = useState<Data | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const toggleEcu = (id: string) => {
    setSelectedEcus((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
    setPreview(null);
    setError('');
  };

  async function runAction(apply: boolean) {
    setBusy(true);
    setError('');
    try {
      if (mode === 'create') {
        const bps = Number(bitrateBps);
        const params: Data = {
          ecu_ids: selectedEcus,
          name: busName.trim() || 'NewBus',
          bus_type: busType,
          bitrate_bps: Number.isFinite(bps) && bps > 0 ? bps : 500000,
          apply,
        };
        if (busType === 'CAN_FD') {
          const dbps = Number(dataBitrateBps);
          if (Number.isFinite(dbps) && dbps > 0) params.data_bitrate_bps = dbps;
        }
        const res = await request('network.createFromSelection', params);
        if (apply && res?.state) {
          onApplied(res.state, res.bus_id);
          onClose();
        } else {
          setPreview(res);
        }
      } else if (mode === 'attach') {
        const res = await request('network.attachNodes', {
          bus_id: targetBusId,
          ecu_ids: selectedEcus,
          apply,
        });
        if (apply && res?.state) {
          onApplied(res.state, targetBusId);
          onClose();
        } else {
          setPreview(res);
        }
      } else {
        const res = await request('network.migrateNodes', {
          source_bus_id: sourceBusId,
          target_bus_id: destBusId,
          ecu_ids: selectedEcus,
          apply,
        });
        if (apply && res?.state) {
          onApplied(res.state, destBusId);
          onClose();
        } else {
          setPreview(res);
        }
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
        aria-label="Network Topology Operations"
        style={{ width: 'min(760px, 94vw)' }}
      >
        <div className="inline">
          <h2 style={{ margin: 0 }}>Network &amp; ECU Topology Operations</h2>
          <span />
          <button type="button" aria-label="Close" onClick={onClose}>
            <X size={15} />
          </button>
        </div>

        <div className="inline" style={{ marginTop: 10 }}>
          <button
            type="button"
            className={mode === 'create' ? 'primary' : ''}
            onClick={() => {
              setMode('create');
              setPreview(null);
              setError('');
            }}
          >
            <PlusCircle size={14} /> Create from ECUs
          </button>
          <button
            type="button"
            className={mode === 'attach' ? 'primary' : ''}
            onClick={() => {
              setMode('attach');
              setPreview(null);
              setError('');
            }}
          >
            <Network size={14} /> Attach Existing ECUs
          </button>
          <button
            type="button"
            className={mode === 'migrate' ? 'primary' : ''}
            onClick={() => {
              setMode('migrate');
              setPreview(null);
              setError('');
            }}
          >
            <ArrowRightLeft size={14} /> Migrate Between Buses
          </button>
        </div>

        <div style={{ marginTop: 12, display: 'grid', gap: 10 }}>
          {mode === 'create' && (
            <div className="inline" style={{ flexWrap: 'wrap', gap: 8 }}>
              <label>
                Bus Name
                <input
                  value={busName}
                  onChange={(e) => setBusName(e.target.value)}
                  placeholder="BodyCAN"
                />
              </label>
              <label>
                Protocol
                <select
                  value={busType}
                  onChange={(e) => {
                    const next = e.target.value as typeof busType;
                    setBusType(next);
                    if (next === 'LIN') setBitrateBps('19200');
                    else if (next === 'CAN' || next === 'CAN_FD') setBitrateBps('500000');
                    else setBitrateBps('100000000');
                  }}
                >
                  <option value="CAN">CAN</option>
                  <option value="CAN_FD">CAN FD</option>
                  <option value="LIN">LIN</option>
                  <option value="AUTOMOTIVE_ETHERNET">Automotive Ethernet</option>
                </select>
              </label>
              <label>
                Bitrate (bit/s)
                <input
                  type="number"
                  value={bitrateBps}
                  onChange={(e) => setBitrateBps(e.target.value)}
                />
              </label>
              {busType === 'CAN_FD' && (
                <label>
                  Data Bitrate (bit/s)
                  <input
                    type="number"
                    value={dataBitrateBps}
                    onChange={(e) => setDataBitrateBps(e.target.value)}
                  />
                </label>
              )}
            </div>
          )}

          {mode === 'attach' && (
            <label>
              Target Network Bus
              <select
                aria-label="Target Network Bus"
                value={targetBusId}
                onChange={(e) => {
                  setTargetBusId(e.target.value);
                  setPreview(null);
                }}
              >
                {buses.map((b: Row) => (
                  <option key={b.id} value={b.id}>
                    {caption(b)} ({b.data.bus_type})
                  </option>
                ))}
              </select>
            </label>
          )}

          {mode === 'migrate' && (
            <div className="inline" style={{ flexWrap: 'wrap', gap: 8 }}>
              <label>
                Source Bus
                <select
                  aria-label="Source Bus"
                  value={sourceBusId}
                  onChange={(e) => {
                    setSourceBusId(e.target.value);
                    setPreview(null);
                  }}
                >
                  {buses.map((b: Row) => (
                    <option key={b.id} value={b.id}>
                      {caption(b)} ({b.data.bus_type})
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Target Bus
                <select
                  aria-label="Destination Bus"
                  value={destBusId}
                  onChange={(e) => {
                    setDestBusId(e.target.value);
                    setPreview(null);
                  }}
                >
                  {buses.map((b: Row) => (
                    <option key={b.id} value={b.id}>
                      {caption(b)} ({b.data.bus_type})
                    </option>
                  ))}
                </select>
              </label>
            </div>
          )}

          <div>
            <strong>Select existing ECUs ({selectedEcus.length} selected · never duplicates ECUs):</strong>
            <div
              style={{
                maxHeight: 170,
                overflowY: 'auto',
                border: '1px solid #cbd5e1',
                borderRadius: 6,
                padding: 8,
                marginTop: 4,
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fill, minmax(210px, 1fr))',
                gap: 6,
              }}
            >
              {ecus.map((ecu) => (
                <label key={ecu.id} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, textAlign: 'left' }}>
                  <input
                    type="checkbox"
                    style={{ width: 'auto', flexShrink: 0, margin: 0 }}
                    checked={selectedEcus.includes(ecu.id)}
                    onChange={() => toggleEcu(ecu.id)}
                  />
                  <span>
                    {caption(ecu)} <small>({ecu.id})</small>
                  </span>
                </label>
              ))}
            </div>
          </div>

          {error && <p role="alert" className="warning">{error}</p>}

          {preview && (
            <div
              style={{
                border: '1px solid #94a3b8',
                borderRadius: 6,
                padding: 10,
                fontSize: 12,
                background: 'rgba(15, 23, 42, 0.04)',
              }}
            >
              <strong>Preview impact (no changes committed yet):</strong>
              {preview.bus_id && <div>Target bus: <code>{preview.bus_id}</code></div>}
              {Array.isArray(preview.rebound_bindings) && (
                <div>
                  Rebound communication bindings: {preview.rebound_bindings.length}
                  {preview.rebound_bindings.length > 0 && ` (${preview.rebound_bindings.join(', ')})`}
                </div>
              )}
              {Array.isArray(preview.released_interfaces) && preview.released_interfaces.length > 0 && (
                <div>
                  Released bus interfaces: {preview.released_interfaces.join(', ')}
                </div>
              )}
              {Array.isArray(preview.warnings) && preview.warnings.length > 0 && (
                <ul>
                  {preview.warnings.map((w: string, idx: number) => (
                    <li key={idx}>{w}</li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>

        <footer className="inline" style={{ marginTop: 14 }}>
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <span />
          <button
            type="button"
            disabled={busy || selectedEcus.length === 0}
            onClick={() => void runAction(false)}
          >
            Preview impact
          </button>
          <button
            type="button"
            className="primary"
            disabled={busy || selectedEcus.length === 0}
            onClick={() => void runAction(true)}
          >
            {busy ? 'Applying…' : 'Apply (1 undo step)'}
          </button>
        </footer>
      </div>
    </div>
  );
}
