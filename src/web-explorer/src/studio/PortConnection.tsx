import { useEffect, useRef, useState } from 'react';
import { ArrowRight } from 'lucide-react';
import type { ConnectPortsParams, ConnectPortsReport } from '../types/architecture14';
import { caption, list } from './authoring';
import type { Part } from './diagram';
import type { Data, Row, State } from './model';

export type Wiring = {
  project: State;
  request: (method: string, params: Data) => Promise<ConnectPortsReport>;
  onApplied: (state: State, message: string, focusId?: string) => void;
  guarded: (action: () => void) => void;
  chainId?: string;
};
export type PortPair = {
  from: Part;
  to: Part;
  fromDirection: 'in' | 'out';
  toDirection: 'in' | 'out';
};

type Props = {
  pair: PortPair;
  wiring: Wiring;
  selected?: string;
  cancel: () => void;
};

const types = ['bool', 'uint8', 'uint16', 'uint32', 'uint64', 'int8', 'int16', 'int32', 'int64', 'float32', 'float64'];

function initialChain(chains: Row[], pair: PortPair, chainId?: string, selected?: string) {
  // A repeated drag should offer to reuse the existing step, even after reopening.
  return chains.find((r) => r.id === chainId)?.id ??
    chains.find((r) => list(r.data.steps).some(
      (s) => s?.from === pair.from.id && s?.to === pair.to.id,
    ))?.id ??
    chains.find((r) => r.id === selected)?.id ?? 'new';
}

function Results({ report }: { report: ConnectPortsReport }) {
  const { from, to, chain, interface: contract } = report;
  return (
    <>
      {report.warnings.map((w) => <p key={w} className="warning">{w}</p>)}
      <table aria-label="Connection plan">
        <thead><tr><th>Object</th><th>Action</th><th>Reference</th></tr></thead>
        <tbody>
          {contract && (
            <tr>
              <td>{contract.kind}</td><td>{contract.action}</td>
              <td>{contract.name} · {contract.id}
                {contract.matched_by === 'name' && ' (matched by name)'}
              </td>
            </tr>
          )}
          {[from, to].map((port) => port && (
            <tr key={port.direction}>
              <td>{port.direction === 'out' ? 'Output' : 'Input'}</td>
              <td>{port.action}</td><td>{port.port_ref}</td>
            </tr>
          ))}
          {chain && (
            <tr>
              <td>Functional chain</td><td>{chain.action}</td>
              <td>{chain.name} · {chain.id} · {chain.step_action} step</td>
            </tr>
          )}
        </tbody>
      </table>
      {report.changes?.length ? (
        <p>Apply {report.changes.length} object changes in one undo step.</p>
      ) : <p>No changes needed. All objects are already in place.</p>}
      {report.diff && (
        <details><summary>YAML changes</summary><pre>{report.diff}</pre></details>
      )}
    </>
  );
}

export function PortConnection({ pair, wiring, selected, cancel }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const { project, onApplied, request } = wiring;
  // Freeze the drag endpoints and session revision for validation, preview and apply.
  const [source] = useState(project);
  const stale = project.root !== source.root || project.version !== source.version;
  const interfaces = source.rows.filter((r) =>
    ['signals', 'services'].includes(r.kind) && !r.id.startsWith('@'));
  const chains = source.rows.filter((r) => r.kind === 'functional_chains' && !r.id.startsWith('@'));
  const [chain, setChain] = useState(() => initialChain(chains, pair, wiring.chainId, selected));
  const [chainName, setChainName] = useState('');
  const [budget, setBudget] = useState('');
  const [contract, setContract] = useState('signal');
  const [name, setName] = useState('');
  const [datatype, setDatatype] = useState('uint16');
  const [bits, setBits] = useState('');
  const [endpoints] = useState(() => ({
    from_component: pair.from.owner.id,
    to_component: pair.to.owner.id,
    from_direction: pair.fromDirection,
    to_direction: pair.toDirection,
    ...(pair.from.kind !== 'logical_components' && { from_port: pair.from.id }),
    ...(pair.to.kind !== 'logical_components' && { to_port: pair.to.id }),
  }));
  const infer = !!(endpoints.from_port || endpoints.to_port);
  const validate = infer || pair.fromDirection !== 'out' || pair.toDirection !== 'in' ||
    endpoints.from_component === endpoints.to_component;
  const [checking, setChecking] = useState(validate);
  const [validation, setValidation] = useState<ConnectPortsReport>();
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);
  const [preview, setPreview] = useState<ConnectPortsReport>();
  const blocked = checking || (validate && !validation?.valid) || stale || project.read_only;

  useEffect(() => {
    const modal = dialog.current!;
    if (modal.showModal) modal.showModal();
    else modal.open = true;
    return () => modal.close?.();
  }, []);
  useEffect(() => {
    if (!validate) return;
    let live = true;
    request('functional.validateConnection', endpoints)
      .then((report) => {
        if (!live) return;
        setValidation(report);
        setErrors(report.errors);
      })
      .catch((e) => { if (live) setErrors([String(e)]); })
      .finally(() => { if (live) setChecking(false); });
    return () => { live = false; };
    // Parent renders supply a new request function even when the revision hasn't changed.
  }, [endpoints, validate]);

  const params: ConnectPortsParams = { ...endpoints };
  if (!infer) {
    if (contract === 'signal') {
      params.interface = { kind: 'signal', name, datatype, ...(bits && { bit_length: Number(bits) }) };
    } else if (contract === 'service') {
      params.interface = { kind: 'service', name };
    } else params.interface = contract;
  }
  if (chain === 'new') {
    params.chain = { name: chainName, ...(budget && { e2e_latency_budget_ms: Number(budget) }) };
  } else if (chain) params.chain = { id: chain };

  async function submit() {
    if (blocked || busy || (preview && !preview.changes?.length)) return;
    setBusy(true);
    setErrors([]);
    try {
      const result = await request(
        preview ? 'functional.connectPortsApply' : 'functional.connectPortsPreview', params,
      );
      if (!result.valid) setErrors(result.errors);
      else if (!preview) setPreview(result);
      else if (result.state) {
        const focus = result.chain?.id ?? result.interface?.id;
        onApplied({ ...source, ...result.state }, 'Connected ports · ' + focus, focus);
        cancel();
      }
    } catch (e) {
      setErrors([e instanceof Error ? e.message : String(e)]);
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog role="dialog" className="modal portConnection" aria-labelledby="port-title" ref={dialog}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) cancel();
      }}
      onKeyDown={(event) => event.stopPropagation()}>
      <h2 id="port-title">{preview ? 'Review connection' : 'Connect ports'}</h2>
      <section>
        <div className="portEndpoints">
          <code>{pair.from.id}</code><ArrowRight size={16} /><code>{pair.to.id}</code>
        </div>
        {checking && <p role="status">Checking port compatibility…</p>}
        {stale && <p className="warning" role="alert">The project changed. Start the connection again.</p>}
        {errors.map((error) => <p role="alert" key={error} className="warning">{error}</p>)}
        {preview ? <Results report={preview} /> : !blocked && (
          <fieldset disabled={busy}>
            {infer ? (
              <p>Use the port interface <strong>{validation?.interface?.id}</strong>.</p>
            ) : (
              <>
                <label>Interface
                  <select value={contract} onChange={(e) => setContract(e.target.value)}>
                    <option value="signal">Signal by name · create or reuse</option>
                    <option value="service">Service by name · create or reuse</option>
                    {interfaces.map((r) => (
                      <option key={r.id} value={r.id}>{caption(r)} · {r.id}</option>
                    ))}
                  </select>
                </label>
                {['signal', 'service'].includes(contract) && (
                  <label>Interface name
                    <input value={name} onChange={(e) => setName(e.target.value)} />
                  </label>
                )}
                {contract === 'signal' && (
                  <>
                    <label>Data type
                      <select value={datatype} onChange={(e) => setDatatype(e.target.value)}>
                        {types.map((type) => <option key={type}>{type}</option>)}
                      </select>
                    </label>
                    <label>Bit length
                      <input type="number" min="1" max="64" placeholder="Use data type width"
                        value={bits} onChange={(e) => setBits(e.target.value)} />
                    </label>
                  </>
                )}
              </>
            )}
            <label className="span">Functional chain
              <select value={chain} onChange={(e) => setChain(e.target.value)}>
                <option value="new">Chain by name · create or reuse</option>
                {chains.map((r) => (
                  <option value={r.id} key={r.id}>{caption(r)} · {r.id}</option>
                ))}
                <option value="">Ports only · no chain step</option>
              </select>
            </label>
            {chain === 'new' && (
              <>
                <label>Chain name
                  <input value={chainName} onChange={(e) => setChainName(e.target.value)} />
                </label>
                <label>Latency budget (ms)
                  <input type="number" min="0" step="any" placeholder="Required for a new chain"
                    value={budget} onChange={(e) => setBudget(e.target.value)} />
                </label>
              </>
            )}
            <p>Matching ports and names will be reused. Review the plan before applying.</p>
          </fieldset>
        )}
      </section>
      <footer className="inline">
        <button type="button" onClick={cancel} disabled={busy}>Cancel</button>
        <span />
        {preview && <button type="button" onClick={() => {
          setPreview(undefined);
          setErrors([]);
        }} disabled={busy}>Back</button>}
        <button type="button" className="primary" onClick={() => void submit()}
          disabled={blocked || busy || (!!preview && !preview.changes?.length)}>
          {preview ? 'Apply connection' : 'Preview'}
        </button>
      </footer>
    </dialog>
  );
}
