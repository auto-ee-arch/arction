import { useState } from 'react';

const localTypes = ['CAN', 'CAN_FD', 'LIN'] as const;

// Both project creation and batch generation submit the same topology parameters.
export function useEthernetSetup(enabled: boolean, controllers: number, central: number) {
  const [layout, setLayout] = useState('');
  const [speed, setSpeed] = useState(100);
  const [vlan, setVlan] = useState('1');
  const [ports, setPorts] = useState('');
  const [custom, setCustom] = useState('');
  const [local, setLocal] = useState({ CAN: '0', CAN_FD: '0', LIN: '0' });
  const [additional, setAdditional] = useState({ CAN: '0', CAN_FD: '0', LIN: '0' });
  if (!enabled) return { options: {}, fields: null, summary: '', extra: 0, invalid: false };

  const count = controllers + central;
  const mode = layout || (count === 2 ? 'direct' : 'star');
  const minimum = mode === 'star' || mode === 'dual_star' ? count - 1 : 2;
  const edges = custom.split(/[,\n]/).map((edge) => edge.trim()).filter(Boolean);
  const customEdges = edges.map((edge) => edge.split('-').map(Number));
  const invalidCustom = !customEdges.length || customEdges.some((pair, i) =>
    !/^\d+\s*-\s*\d+$/.test(edges[i] ?? "") || pair[0] === pair[1] ||
    pair.some((value) => value < 1 || value > count),
  );
  const invalid = mode === 'custom' ? invalidCustom :
    mode === 'direct' ? count !== 2 : count < (mode === 'cascade' ? 4 : 3);
  const buses = localTypes.flatMap((type) =>
    Array.from({ length: Math.min(Number(local[type]), 8) }, () => type),
  );
  const extra = controllers * buses.length;
  const additionalBuses = localTypes.flatMap((type) =>
    Array.from({ length: Math.min(Number(additional[type]), 8) }, () => type),
  );
  const options = {
    ethernet_layout: mode,
    speed_mbps: speed,
    vlan: Number(vlan),
    switch_ports: mode === 'direct' || !ports ? null : Number(ports),
    local_buses: buses,
    ...(additionalBuses.length ? { additional_buses: additionalBuses } : {}),
    ...(mode === 'custom' ? { custom_edges: customEdges } : {}),
  };
  const labels = localTypes
    .filter((type) => Number(local[type]) > 0)
    .map((type) => local[type] + ' × ' + type.replace('_', ' '));
  const summary = [
    mode === 'direct'
      ? 'Direct link'
      : mode === 'star'
        ? 'Star · 1 embedded switch'
        : mode === 'ring' ? 'Ring · protected closing link'
        : mode === 'dual_star' ? 'Dual star · 2 embedded switches'
        : mode === 'custom' ? customEdges.length + ' custom Ethernet links'
        : 'Cascade · ' + (count - 2) + ' embedded switches',
    mode === 'direct' ? '' : (ports || minimum) + ' ports per switch',
    speed + ' Mbit/s',
    'VLAN ' + vlan,
    labels.length ? labels.join(', ') + ' per controller' : '',
  ]
    .filter(Boolean)
    .join(' · ');
  const fields = (
    <>
      <div className="pair start-grid">
        <label>
          Ethernet layout
          <select
            value={mode}
            onChange={(e) => {
              setLayout(e.target.value);
              setPorts('');
            }}
          >
            <option value="direct">Direct link</option>
            <option value="star">Star · embedded switch</option>
            <option value="cascade">Cascaded switches</option>
            <option value="ring">Ring · protected closing link</option>
            <option value="dual_star">Dual star · interconnected switches</option>
            <option value="custom">Custom links</option>
          </select>
        </label>
        <label>
          Link speed (Mbit/s)
          <select value={speed} onChange={(e) => setSpeed(Number(e.target.value))}>
            <option>100</option>
            <option>1000</option>
          </select>
        </label>
        <label>
          VLAN
          <input
            type="number"
            min={1}
            max={4094}
            required
            value={vlan}
            onChange={(e) => setVlan(e.target.value)}
          />
        </label>
        {mode !== 'direct' && (
          <label>
            Switch ports
            <input
              type="number"
              min={minimum}
              max={128}
              placeholder={'Automatic (' + minimum + ')'}
              value={ports}
              onChange={(e) => setPorts(e.target.value)}
            />
          </label>
        )}
      </div>
      {mode === 'custom' && (
        <label>
          Custom Ethernet links (1-based controller numbers)
          <textarea
            value={custom}
            placeholder="1-2, 1-3, 2-4"
            onChange={(e) => setCustom(e.target.value)}
          />
          <small>Central computers come first, followed by the other controllers.</small>
        </label>
      )}
      {invalid ? (
        <div role="alert" className="warning">
          {mode === 'direct'
            ? 'A direct link needs exactly two ECUs.'
            : mode === 'star'
              ? 'A star needs at least three ECUs.'
              : mode === 'cascade' ? 'A cascade needs at least four ECUs.'
                : mode === 'custom' ? 'Enter valid controller pairs such as 1-2.'
                  : 'This template needs at least three ECUs.'}
        </div>
      ) : (
        <div className="start-help">
          {mode === 'star'
            ? 'The first ECU hosts the switch. Specify extra ports for future connections.'
            : mode === 'cascade'
              ? 'Each intermediate ECU hosts a switch along the chain.'
              : mode === 'ring' ? 'The closing link is declared standby in normal operation.'
              : mode === 'dual_star' ? 'Two ECU switches share a backbone link; other ECUs attach to both.'
              : mode === 'custom' ? 'Review custom links before applying the topology.'
                : 'One cable joins the two ECUs.'}
        </div>
      )}
      <fieldset>
        <legend>Regional networks per controller</legend>
        <div
          className="pair start-grid"
          style={{ gridTemplateColumns: 'repeat(3, minmax(0, 1fr))' }}
        >
          {localTypes.map((type) => (
            <label key={type}>
              Local {type.replace('_', ' ')}
              <input
                type="number"
                min={0}
                max={8}
                required
                value={local[type]}
                onChange={(e) => setLocal({ ...local, [type]: e.target.value })}
              />
            </label>
          ))}
        </div>
        <div className="start-help">Each local bus includes one editable sensor ECU.</div>
      </fieldset>
      <fieldset>
        <legend>Additional networks shared across controllers</legend>
        <div className="pair start-grid" style={{ gridTemplateColumns: 'repeat(3, minmax(0, 1fr))' }}>
          {localTypes.map((type) => (
            <label key={type}>
              Additional {type.replace('_', ' ')}
              <input
                type="number"
                min={0}
                max={8}
                required
                value={additional[type]}
                onChange={(e) => setAdditional({ ...additional, [type]: e.target.value })}
              />
            </label>
          ))}
        </div>
        <small>Shared networks join backbone controllers without adding peripheral ECUs.</small>
      </fieldset>
    </>
  );
  return { options, fields, summary, extra, invalid };
}
