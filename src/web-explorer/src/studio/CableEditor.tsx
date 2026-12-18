import { useState } from 'react';
import { isNativeArchitectureSchema } from '../lib/schemaVersion';
import { caption, list, records } from './authoring';
import { uniqueId } from './ids';
import { type Draft, type Row, type State, newRow } from './model';
import { ethernet } from './networkViews';

export type Socket = { ecu: string; port: string; bridge: string; join: string[] };
export type CableSeed = { a?: Partial<Socket>; b?: Partial<Socket> };
const socket = (value?: Partial<Socket>): Socket => ({
  ecu: '',
  port: '',
  bridge: '',
  join: [],
  ...value,
});
const ports = (ecu?: Row) => list(ecu?.data.ethernet_ports).filter((p) => p?.name);
const switches = (ecu?: Row) => list(ecu?.data.ethernet_switches).filter((s) => s?.name);
const assigned = (ecu: Row, name: string) =>
  switches(ecu).find((s) => list(s.ports).includes(name));

function used(rows: Row[], ecu: string, port: string) {
  return rows.some(
    (r) =>
      r.kind === 'ethernet_links' &&
      [r.data.a, r.data.b].some((end) => end?.ecu_ref === ecu && end?.port === port),
  );
}

type Cable = {
  a: Socket; b: Socket; speed: number; domain: string; vlan: string; harness: string;
  enterPhysical?: boolean;
};

export function cableChanges(project: State, options: Cable) {
  const { a, b, speed, domain, vlan, harness, enterPhysical } = options;
  if (a.ecu === b.ecu) throw Error('Select two different ECUs.');
  const rows = project.rows;
  const ids = new Set(rows.map((r) => r.data.id || r.id));
  const pending: Draft[] = [];
  const network = rows.find((r) => r.kind === 'networks' && r.id === domain);
  const number = network?.data.vlan_id ?? (domain === '+' ? Number(vlan) : undefined);
  const vlan_ids = number ? [number] : [];
  function end(s: Socket) {
    const row = rows.find((r) => r.kind === 'ecus' && r.id === s.ecu);
    if (!row || row.id.startsWith('@draft:')) throw Error('Choose an ECU with a unique ID.');
    const data = { ...row.data };
    const names = new Set([...ports(row), ...switches(row)].map((item) => item.name));
    const port = s.port || uniqueId('port', 'eth1', names);
    if (used(rows, row.id, port))
      throw Error('This port is occupied. Choose another port or create one.');
    if (!s.port) {
      data.ethernet_ports = [
        ...list(data.ethernet_ports),
        { name: port, phy: speed + 'BASE-T1', speed_mbps: speed, vlan_ids },
      ];
    }
    const group = list(data.ethernet_switches);
    if (s.bridge === '+') {
      const name = uniqueId('switch', 'switch1', names);
      data.ethernet_switches = [...group, { name, ports: [port, ...s.join], vlan_ids }];
    } else if (s.bridge) {
      data.ethernet_switches = group.map((sw) =>
        sw?.name === s.bridge ? { ...sw, ports: [...new Set([...list(sw.ports), port])] } : sw,
      );
    }
    if (!s.port || s.bridge) pending.push({ ...row, data });
    return { ecu_ref: row.id, port };
  }
  const ends = [end(a), end(b)] as const;
  const name = ends.map((e) => caption(rows.find((r) => r.id === e.ecu_ref)!)).join(' ↔ ');
  const nativeSchema = isNativeArchitectureSchema(project.rows[0]?.data.schema_version);
  const link = newRow(project, 'ethernet_links', {
    id: uniqueId('ethernet_links', name, ids),
    name,
    a: ends[0],
    b: ends[1],
    speed_mbps: speed,
    ...(!nativeSchema && harness ? { harness_ref: harness } : {}),
  });
  const nodes = [a.ecu, b.ecu];
  if (network)
    pending.push({
      ...network,
      data: {
        ...network.data,
        nodes: [...new Set([...list(network.data.nodes), ...nodes])],
        ...(enterPhysical ? { modeling_stage: "physical" } : {}),
      },
    });
  else if (!domain && enterPhysical) {
    for (const row of rows) {
      if (
        row.kind === 'networks' &&
        row.data.bus_type === ethernet &&
        row.data.modeling_stage !== 'physical' &&
        list(row.data.nodes).some((node) => nodes.includes(node))
      ) {
        pending.push({ ...row, data: { ...row.data, modeling_stage: 'physical' } });
      }
    }
  }
  if (domain === '+')
    pending.push(
      newRow(project, 'networks', {
        id: uniqueId('networks', 'ethernet_' + vlan, ids),
        name: 'Ethernet ' + vlan,
        bus_type: ethernet,
        bitrate_kbps: speed * 1000,
        vlan_id: number,
        nodes,
        ...(enterPhysical ? { modeling_stage: "physical" } : {}),
      }),
    );
  return [link, ...pending];
}

export function CableEditor({
  project,
  seed,
  cancel,
  apply,
}: {
  project: State;
  seed: CableSeed;
  cancel: () => void;
  apply: (rows: Draft[]) => void;
}) {
  const valid = project.rows.filter((r) => !r.id.startsWith('@draft:'));
  const nativeSchema = isNativeArchitectureSchema(project.rows[0]?.data.schema_version);
  const ecus = records(valid, 'ecus');
  const networks = records(valid, 'networks').filter((r) => r.data.bus_type === ethernet);
  const ecu = (id?: string) => ecus.find((e) => e.id === id);
  const at = (s?: Partial<Socket>) => ports(ecu(s?.ecu)).find((p) => p.name === s?.port);
  const [values, set] = useState<Cable>(() => ({
    a: socket(seed.a),
    b: socket(seed.b),
    speed: at(seed.a)?.speed_mbps ?? at(seed.b)?.speed_mbps ?? 1000,
    domain: '',
    vlan: '10',
    harness: '',
  }));
  const [preview, show] = useState<Draft[]>();
  const [error, fail] = useState('');
  function endpoint(side: 'a' | 'b') {
    const s = values[side];
    const row = ecu(s.ecu);
    const group = row && assigned(row, s.port);
    const spare = ports(row).filter((p) => row && p.name !== s.port && !assigned(row, p.name));
    return (
      <fieldset>
        <legend>Endpoint {side.toUpperCase()}</legend>
        <label>
          ECU
          <select
            required
            value={s.ecu}
            onChange={(e) => set({ ...values, [side]: socket({ ecu: e.target.value }) })}
          >
            <option value="">Select an ECU</option>
            {ecus.map((r) => (
              <option key={r.id} value={r.id}>
                {caption(r)}
              </option>
            ))}
          </select>
        </label>
        <label>
          Port
          <select
            value={s.port}
            onChange={(e) => {
              const next = socket({ ecu: s.ecu, port: e.target.value });
              set({ ...values, [side]: next, speed: at(next)?.speed_mbps ?? values.speed });
            }}
          >
            <option value="">Create new port</option>
            {ports(row).map((p) => {
              const busy = used(valid, s.ecu, p.name);
              return (
                <option key={p.name} value={p.name} disabled={busy}>
                  {String(p.name)} · {String(p.phy)}
                  {busy ? ' · In use' : ''}
                </option>
              );
            })}
          </select>
        </label>
        {group ? (
          <small>Embedded switch · {String(group.name)}</small>
        ) : (
          <label>
            Forwarding
            <select
              value={s.bridge}
              onChange={(e) =>
                set({ ...values, [side]: { ...s, bridge: e.target.value, join: [] } })
              }
            >
              <option value="">Host port only</option>
              {switches(row).map((sw) => (
                <option key={sw.name} value={sw.name}>
                  Join {String(sw.name)}
                </option>
              ))}
              <option value="+">New embedded switch</option>
            </select>
          </label>
        )}
        {s.bridge === '+' &&
          spare.map((p) => (
            <label key={p.name} className="inline">
              <input
                type="checkbox"
                checked={s.join.includes(p.name)}
                onChange={(e) =>
                  set({
                    ...values,
                    [side]: {
                      ...s,
                      join: e.target.checked
                        ? [...s.join, p.name]
                        : s.join.filter((n) => n !== p.name),
                    },
                  })
                }
              />
              Include {String(p.name)}
            </label>
          ))}
      </fieldset>
    );
  }
  function submit() {
    if (preview) return apply(preview);
    try {
      fail('');
      show(cableChanges(project, values));
    } catch (e) {
      fail(String(e));
    }
  }
  return (
    <div className="shade">
      <form
        className="modal assistant ethernet-editor"
        role="dialog"
        aria-modal="true"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <h2>Connect Ethernet</h2>
        <section>
          {preview ? (
            <>
              <p>Review the cable and endpoint changes. Existing port settings are preserved.</p>
              {preview.map((r) => (
                <details key={r.data.id}>
                  <summary>
                    {r.create ? 'Add' : 'Update'} · {caption(r) || r.data.name}
                  </summary>
                  <pre>{JSON.stringify(r.data, null, 2)}</pre>
                </details>
              ))}
            </>
          ) : (
            <>
              <div className="pair">
                {endpoint('a')}
                {endpoint('b')}
              </div>
              <div className="pair">
                <label>
                  Link speed
                  <select
                    value={values.speed}
                    onChange={(e) => set({ ...values, speed: Number(e.target.value) })}
                  >
                    <option value="100">100BASE-T1</option>
                    <option value="1000">1000BASE-T1</option>
                  </select>
                </label>
                {!nativeSchema && (
                  <label>
                    Harness
                    <select
                      value={values.harness}
                      onChange={(e) => set({ ...values, harness: e.target.value })}
                    >
                      <option value="">Assign later</option>
                      {records(valid, 'harnesses').map((r) => (
                        <option value={r.id} key={r.id}>
                          {caption(r)}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                <label>
                  Logical membership
                  <select
                    value={values.domain}
                    onChange={(e) => set({ ...values, domain: e.target.value, enterPhysical: false })}
                  >
                    <option value="">Physical link only</option>
                    <option value="+">Create VLAN</option>
                    {networks.map((r) => (
                      <option value={r.id} key={r.id}>
                        Join {caption(r)}
                      </option>
                    ))}
                  </select>
                </label>
                {values.domain === '+' && (
                  <label>
                    VLAN ID
                    <input
                      required
                      type="number"
                      min={1}
                      max={4094}
                      value={values.vlan}
                      onChange={(e) => set({ ...values, vlan: e.target.value })}
                    />
                  </label>
                )}
              </div>
              {((values.domain &&
                networks.find((row) => row.id === values.domain)?.data.modeling_stage !== 'physical') ||
                (!values.domain &&
                  networks.some(
                    (row) =>
                      row.data.modeling_stage !== 'physical' &&
                      list(row.data.nodes).some((node) => node === values.a.ecu || node === values.b.ecu),
                  ))) && (
                <label>
                  <input
                    type="checkbox"
                    checked={Boolean(values.enterPhysical)}
                    onChange={(e) => set({ ...values, enterPhysical: e.target.checked })}
                  />
                  Move this network to Physical and assess reachability
                </label>
              )}
              <small>Only ports on the same embedded switch forward traffic.</small>
            </>
          )}
          {error && (
            <p role="alert" className="warning">
              {error}
            </p>
          )}
        </section>
        <footer className="inline">
          <button type="button" onClick={cancel}>
            Cancel
          </button>
          <span />
          {preview && (
            <button type="button" onClick={() => show(undefined)}>
              Back
            </button>
          )}
          <button type="submit" className="primary">
            {preview ? 'Apply changes' : 'Preview'}
          </button>
        </footer>
      </form>
    </div>
  );
}
