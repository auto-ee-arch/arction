import { useState } from 'react';
import { useEthernetSetup } from './EthernetSetup';
import { assistants, buildChanges, caption, list, records, type Assistant } from './authoring';
import { label, type State, type Row, type Draft, type Data } from './model';
import { topologySelection } from './topologySelection';

export type Launch = { stage: Assistant; seed?: Data };
type Props = {
  project: State;
  launch: Launch;
  cancel: () => void;
  apply: (rows: Draft[]) => void;
};

const types = ['Vehicle', 'System', 'Subsystem', 'Software', 'Hardware'];
const safety = ['QM', 'ASIL_A', 'ASIL_B', 'ASIL_C', 'ASIL_D'];

export function Wizard({ project, launch: { stage, seed }, cancel, apply }: Props) {
  const group = (kind: string) =>
    records(project.rows, kind).filter((r) => !r.id.startsWith('@draft:'));
  const components = group('logical_components');
  const requirements = group('requirements');
  const functions = group('functions');
  const buses = group('networks').filter((r) => ['CAN', 'CAN_FD', 'LIN'].includes(r.data.bus_type));
  const free = components.filter(
    (r) => !group('software_allocations').some((a) => a.data.component_ref === r.id),
  );
  const [values, set] = useState<Data>(() => {
    const parent = requirements.find((r) => r.id === seed?.parent);
    const upstream =
      functions.find((r) => r.id === seed?.parent) ??
      requirements.find((r) => r.id === seed?.requirement);
    const kind = types[types.indexOf(parent?.data.kind) + 1] ?? 'Subsystem';
    const used = new Set(group('frames').map((r) => r.data.can_id));
    let address = 1;
    while (used.has(address)) address++;
    return {
      names: '',
      kind,
      asil: parent?.data.asil ?? upstream?.data.asil ?? 'QM',
      description: '',
      unit: '',
      name: '',
      architecture: 'zonal',
      central: 1,
      zones: 2,
      network: 'CAN_FD',
      budget: 100,
      datatype: 'uint16',
      min: '',
      max: '',
      address,
      period: 10,
      assignments: {},
      features: {},
      enabled: [],
      bus: buses[0]?.id,
      ...seed,
    };
  });
  const [preview, show] = useState<Draft[]>();
  const [excluded, setExcluded] = useState<Set<string>>(new Set());
  const selection = stage === 'Topology'
    ? topologySelection(preview ?? [], excluded)
    : { included: preview ?? [], conflicts: [] };
  const applyBlocked = Boolean(preview && (!selection.included.length || selection.conflicts.length));
  const [error, fail] = useState('');
  const [waiting, wait] = useState(false);
  const withCentral = ['zonal', 'domain'].includes(values.architecture);
  const ethernet = useEthernetSetup(
    stage === 'Topology' && values.network === 'AUTOMOTIVE_ETHERNET',
    Number(values.zones),
    withCentral ? Number(values.central) : 0,
  );
  const change = (key: string, value: any) =>
    set({
      ...values,
      [key]: value,
      ...(key === 'bus' ? { source: '', target: '' } : {}),
      ...(key === 'requirement' ? { existing: '' } : {}),
    });
  const bus = buses.find((b) => b.id === values.bus);
  const nodes = group('ecus').filter((r) => list(bus?.data.nodes).includes(r.id));
  function options(rows: Row[]) {
    return rows.map((r) => (
      <option key={r.id} value={r.id}>
        {caption(r)}
      </option>
    ));
  }
  function select(
    key: string,
    title: string,
    rows: Row[],
    placeholder = 'Choose…',
    required = false,
  ) {
    return (
      <label>
        {title}
        <select
          value={values[key] ?? ''}
          required={required}
          onChange={(e) => change(key, e.target.value)}
        >
          <option value="">{placeholder}</option>
          {options(rows)}
        </select>
      </label>
    );
  }
  function choice(key: string, title: string, items: string[]) {
    return (
      <label>
        {title}
        <select value={values[key]} onChange={(e) => change(key, e.target.value)}>
          {items.map((item) => (
            <option key={item} value={item}>
              {item.replaceAll('_', ' ')}
            </option>
          ))}
        </select>
      </label>
    );
  }
  function input(key: string, title: string, type = 'text', required = false) {
    return (
      <label>
        {title}
        <input
          type={type}
          required={required}
          step={type === 'number' ? 'any' : undefined}
          value={values[key]}
          onChange={(e) => change(key, e.target.value)}
        />
      </label>
    );
  }
  const inputNames = (
    <label>
      Names · one per line
      <textarea
        rows={3}
        required
        value={values.names}
        onChange={(e) => change('names', e.target.value)}
      />
    </label>
  );
  const common = (
    <>
      {inputNames}
      <label>
        Description
        <textarea
          value={values.description}
          onChange={(e) => change('description', e.target.value)}
        />
      </label>
      {choice('asil', 'Safety level', safety)}
    </>
  );
  async function generate() {
    fail('');
    wait(true);
    try {
      const topology =
        stage === 'Topology'
          ? await window.studio.request('topology.preview', {
              version: project.version,
              architecture: values.architecture,
              zones: Number(values.zones),
              central: withCentral ? Number(values.central) : 1,
              network: values.network,
              ...ethernet.options,
              req_refs: values.requirement ? [values.requirement] : [],
            })
          : undefined;
      setExcluded(new Set());
      show(buildChanges(project, stage, { ...values, topology }));
    } catch (e) {
      fail(e instanceof Error ? e.message : String(e));
    } finally {
      wait(false);
    }
  }
  const req = select('requirement', 'Requirement', requirements, 'Link later');
  return (
    <div className="shade">
      <form
        className="modal assistant"
        role="dialog"
        aria-modal="true"
        aria-label={assistants[stage]}
        onSubmit={(e) => {
          e.preventDefault();
          if (!waiting && !applyBlocked) preview ? apply(selection.included) : void generate();
        }}
      >
        <h2>{assistants[stage]}</h2>
        <section>
          {preview ? (
            <>
              <p>Review {preview.length} changes. Apply them together and undo in one step.</p>
              {stage === 'Topology' && (
                <p>{selection.included.length} of {preview.length} changes selected.</p>
              )}
              {ethernet.summary && <p>{ethernet.summary}</p>}
              {selection.conflicts.length > 0 && (
                <ul role="alert" className="warning">
                  {selection.conflicts.map((conflict, index) => <li key={index}>{conflict}</li>)}
                </ul>
              )}
              {preview.map((r) => (
                <div key={r.data.id}>
                  {stage === 'Topology' && (
                    <label>
                      <input
                        type="checkbox"
                        checked={!excluded.has(String(r.data.id))}
                        onChange={(event) => {
                          const include = event.target.checked;
                          setExcluded((previous) => {
                            const next = new Set(previous);
                            if (include) next.delete(String(r.data.id));
                            else next.add(String(r.data.id));
                            return next;
                          });
                        }}
                      />
                      Include {caption(r) || r.data.id}
                    </label>
                  )}
                  <details>
                  <summary>
                    {r.create ? 'Add' : 'Update'} · {label(r.kind)} · {caption(r) || r.data.id}
                  </summary>
                  <small>{r.file}</small>
                  <pre>{JSON.stringify(r.data, null, 2)}</pre>
                  </details>
                </div>
              ))}
            </>
          ) : (
            <>
              {stage === 'Requirements' && (
                <>
                  <div className="pair">
                    {select('parent', 'Parent requirement', requirements, 'Top level')}
                    <label>
                      Type · choose or enter your own
                      <input
                        list="requirement-types"
                        required
                        value={values.kind}
                        onChange={(e) => change('kind', e.target.value)}
                      />
                      <datalist id="requirement-types">
                        {[
                          ...new Set([
                            ...types,
                            ...requirements.map((r) => r.data.kind).filter(Boolean),
                          ]),
                        ].map((t) => (
                          <option key={t} value={String(t)} />
                        ))}
                      </datalist>
                    </label>
                  </div>
                  {common}
                </>
              )}
              {stage === 'Functions' && (
                <>
                  {req}
                  {values.requirement &&
                    !!functions.length &&
                    select('existing', 'Implementation link', functions, 'Create new functions')}
                  {(!values.existing || !values.requirement) && (
                    <>
                      {select('parent', 'Parent function', functions, 'Top level')}
                      {common}
                    </>
                  )}
                </>
              )}
              {stage === 'Implementation' && (
                <>
                  {select('fn', 'Function', functions, 'Choose a function', true)}
                  {select('existing', 'Component', components, 'Create components')}
                  {!values.existing && inputNames}
                </>
              )}
              {stage === 'Interfaces' && (
                <>
                  <p>
                    Connect an output and an input. Studio creates both ports, a signal and a
                    functional chain.
                  </p>
                  <div className="pair">
                    {select('source', 'Producer', components, 'Choose a component', true)}
                    {select('target', 'Consumer', components, 'Choose a component', true)}
                    {input('name', 'Data name', 'text', true)}
                    {choice('datatype', 'Data type', [
                      'uint8',
                      'uint16',
                      'uint32',
                      'int16',
                      'int32',
                      'float32',
                      'bool',
                    ])}
                    {input('unit', 'Unit')}
                    {input('budget', 'Latency budget (ms)', 'number', true)}
                    {input('min', 'Minimum', 'number')}
                    {input('max', 'Maximum', 'number')}
                  </div>
                  {req}
                </>
              )}
              {stage === 'Topology' && (
                <>
                  <p>
                    Generate new controllers and their physical connections. Existing ECUs stay in
                    place.
                  </p>
                  <div className="pair">
                    {choice('architecture', 'Architecture', [
                      'distributed',
                      'domain',
                      'zonal',
                      'centralized',
                    ])}
                    {choice('network', 'Backbone network', ['CAN', 'CAN_FD', 'LIN', 'AUTOMOTIVE_ETHERNET'])}
                    {input('zones', 'Controllers', 'number', true)}
                    {withCentral && input('central', 'Central computers', 'number', true)}
                  </div>
                  {ethernet.fields}
                  {req}
                </>
              )}
              {stage === 'Deployment' && (
                <>
                  <p>
                    {!free.length
                      ? 'No unassigned components. Add an implementation in Functions first.'
                      : !group('ecus').length
                        ? 'Create ECUs in Topology first.'
                        : 'Choose a destination for each unassigned component.'}
                  </p>
                  {free.map((row) => (
                    <label key={row.id}>
                      {caption(row)}
                      <select
                        value={values.assignments[row.id] ?? ''}
                        onChange={(e) =>
                          change('assignments', { ...values.assignments, [row.id]: e.target.value })
                        }
                      >
                        <option value="">Decide later</option>
                        {options(group('ecus'))}
                      </select>
                    </label>
                  ))}
                </>
              )}
              {stage === 'Network' && (
                <>
                  <p>Pack a signal in a new eight-byte frame and connect two bus members.</p>
                  <div className="pair">
                    {select('signal', 'Signal', group('signals'), 'Choose a signal', true)}
                    {select('bus', 'Bus', buses, 'Choose a CAN or LIN bus', true)}
                    {select('source', 'Sender', nodes, 'Choose an ECU', true)}
                    {select('target', 'Receiver', nodes, 'Choose an ECU', true)}
                    {input('address', 'Frame ID (decimal)', 'number', true)}
                    {input('period', 'Cycle time (ms)', 'number', true)}
                  </div>
                </>
              )}
              {stage === 'Variants' && (
                <>
                  {input('name', 'Variant name', 'text', true)}
                  {group('features').map((r) => (
                    <label key={r.id}>
                      {String(r.data.description || r.id)}
                      <select
                        value={String(values.features[r.id] ?? r.data.default)}
                        onChange={(e) =>
                          change('features', {
                            ...values.features,
                            [r.id]:
                              r.data.type === 'bool' ? e.target.value === 'true' : e.target.value,
                          })
                        }
                      >
                        {(r.data.type === 'bool' ? ['true', 'false'] : list(r.data.values)).map(
                          (v) => (
                            <option key={String(v)}>{String(v)}</option>
                          ),
                        )}
                      </select>
                    </label>
                  ))}
                </>
              )}
              {stage === 'Feature' && (
                <>
                  {input('name', 'Feature name', 'text', true)}
                  <p>Enable in these variants</p>
                  {group('variants').map((r) => (
                    <label className="inline" key={r.id}>
                      <input
                        type="checkbox"
                        checked={values.enabled.includes(r.id)}
                        onChange={(e) =>
                          change(
                            'enabled',
                            e.target.checked
                              ? [...values.enabled, r.id]
                              : values.enabled.filter((v: string) => v !== r.id),
                          )
                        }
                      />
                      {caption(r)}
                    </label>
                  ))}
                  {select(
                    'applies',
                    'Replace applicability of',
                    project.rows.filter((r) =>
                      [
                        'functions',
                        'requirements',
                        'logical_components',
                        'signals',
                        'ecus',
                        'networks',
                        'ethernet_links',
                        'software_allocations',
                      ].includes(r.kind),
                    ),
                    'Keep existing applicability',
                  )}
                </>
              )}
            </>
          )}
        </section>
        {error && (
          <p className="warning" role="alert">
            {error}
          </p>
        )}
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
          <button className="primary" type="submit" disabled={waiting || ethernet.invalid || applyBlocked}>
            {preview ? 'Apply changes' : 'Preview'}
          </button>
        </footer>
      </form>
    </div>
  );
}
