import { useEffect, useState, type ReactNode } from 'react';
import { ArrowRight, Check, Clock3, FileCode2, FolderOpen, Plus, X } from 'lucide-react';
import { useEthernetSetup } from './EthernetSetup';
import type { Data } from './model';
import './welcome.css';

const steps = ['Project details', 'Design scope', 'Configuration', 'Review'];
const scopes = [
  ['vehicle', 'Complete vehicle'],
  ['domain', 'Vehicle domain'],
  ['system', 'Vehicle system'],
  ['feature', 'Single feature'],
  ['custom', 'Custom scope'],
] as const;
const layouts = [
  ['', 'Decide later'],
  ['distributed', 'Distributed'],
  ['domain', 'Domain-based'],
  ['zonal', 'Zonal'],
  ['centralized', 'Centralized'],
] as const;

type Props = {
  busy: boolean;
  error: string;
  logo: ReactNode;
  open: (target: boolean | number | Data) => void;
};

export function Welcome({ busy, error, open, logo }: Props) {
  const [step, setStep] = useState(-1);
  const [recent, setRecent] = useState<string[]>([]);
  const [locationError, setLocationError] = useState('');
  const [name, setName] = useState('');
  const [parent, setParent] = useState('');
  const [description, setDescription] = useState('');
  const [author, setAuthor] = useState('');
  const [version, setVersion] = useState('0.1.0');
  const [scope, setScope] = useState('vehicle');
  const [custom, setCustom] = useState('');
  const [variants, setVariants] = useState('Default');
  const [layout, setLayout] = useState('');
  const [zones, setZones] = useState(4);
  const [central, setCentral] = useState(1);
  const [network, setNetwork] = useState('CAN_FD');
  const withCentral = ['zonal', 'domain'].includes(layout);
  const ethernet = useEthernetSetup(
    !!layout && network === 'AUTOMOTIVE_ETHERNET',
    zones,
    withCentral ? central : 0,
  );
  const trims = variants.split(',').map((s) => s.trim());
  const invalidTrims =
    trims.includes('') || new Set(trims.map((s) => s.toLowerCase())).size !== trims.length;
  const designScope = scope === 'custom' ? custom.trim() : scope;
  const last = step === steps.length - 1;
  const title = name.trim();
  const invalidTitle =
    /[<>:"/\\|?*\x00-\x1f]|\.$/.test(title) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(title);
  const folder =
    parent +
    (parent.endsWith('/') || parent.endsWith('\\') ? '' : parent.includes('\\') ? '\\' : '/') +
    title;

  useEffect(() => {
    window.studio
      .request('project.recent', {})
      .then((rows) => setRecent(rows ?? []))
      .catch(() => {});
  }, []);

  async function chooseParent() {
    try {
      setLocationError('');
      const selected = await window.studio.request('project.location', {});
      if (selected) setParent(selected);
    } catch (e) {
      setLocationError(String(e));
    }
  }

  return (
    <main className="studio welcome start">
      {step < 0 ? (
        <article className="start-home">
          <section>
            {logo}
            <div className="eyebrow">ELECTRICAL / ELECTRONIC ARCHITECTURE</div>
            <h1>Start designing</h1>
            <p>Create a design from your requirements or continue work on a local project.</p>
            <button disabled={busy} className="primary" onClick={() => setStep(0)}>
              <Plus />
              New Architecture
              <ArrowRight />
            </button>
            <button disabled={busy} onClick={() => open(true)}>
              <FolderOpen />
              Open project folder
            </button>
            <button disabled={busy} onClick={() => open(false)}>
              <FileCode2 />
              Select arction.yaml
            </button>
            <small>Offline workspace · Local files only</small>
          </section>
          {!!recent.length && (
            <section className="start-recent">
              <h2 className="inline">
                <Clock3 size={17} />
                Recent projects
              </h2>
              {recent.map((path, index) => (
                <button key={path} disabled={busy} title={path} onClick={() => open(index)}>
                  <b className="clip">{path.split(/[\\/]/).pop()}</b>
                  <span className="clip">{path}</span>
                </button>
              ))}
            </section>
          )}
        </article>
      ) : (
        <article className="start-wizard">
          <div className="start-steps">
            {logo}
            <div className="eyebrow">NEW ARCHITECTURE</div>
            <ol>
              {steps.map((text, index) => (
                <li key={text} aria-current={index === step ? 'step' : undefined}>
                  <span>{index < step ? <Check size={15} /> : index + 1}</span>
                  {text}
                </li>
              ))}
            </ol>
          </div>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (busy) return;
              if (!last) return setStep(step + 1);
              open({
                parent,
                name: title,
                description,
                author,
                project_version: version,
                scope: designScope,
                variants: trims,
                architecture: layout || null,
                zones,
                central,
                network: layout ? network : 'CAN_FD',
                ...ethernet.options,
              });
            }}
          >
            <div className="inline">
              <h1>{steps[step]}</h1>
              <span />
              <button type="button" aria-label="Cancel" disabled={busy} onClick={() => setStep(-1)}>
                <X />
              </button>
            </div>
            {step === 0 && (
              <>
                <p>Studio creates a folder for this project in the location you choose.</p>
                <label>
                  Project name
                  <input
                    autoFocus
                    required
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                  />
                </label>
                {invalidTitle && (
                  <div role="alert">Use a valid folder name without path separators.</div>
                )}
                <label>
                  Location
                  <button type="button" onClick={chooseParent} aria-label="Choose location">
                    <FolderOpen />
                    <span className="clip">{parent || 'Choose parent folder'}</span>
                  </button>
                </label>
                <label>
                  Description
                  <textarea
                    rows={2}
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                  />
                </label>
                <div className="start-grid">
                  <label>
                    Author
                    <input value={author} onChange={(e) => setAuthor(e.target.value)} />
                  </label>
                  <label>
                    Version
                    <input value={version} onChange={(e) => setVersion(e.target.value)} />
                  </label>
                </div>
              </>
            )}
            {step === 1 && (
              <>
                <p>What are you designing?</p>
                <fieldset aria-label="Design scope">
                  {scopes.map(([value, text]) => (
                    <label className="start-choice" key={value}>
                      <input
                        type="radio"
                        name="scope"
                        checked={scope === value}
                        onChange={() => setScope(value)}
                      />
                      {text}
                    </label>
                  ))}
                </fieldset>
                {scope === 'custom' && (
                  <label>
                    Scope name
                    <input required value={custom} onChange={(e) => setCustom(e.target.value)} />
                  </label>
                )}
              </>
            )}
            {step === 2 && (
              <>
                <p>Start with requirements. You can generate the physical topology now or later.</p>
                <label>
                  Vehicle variants
                  <input value={variants} required onChange={(e) => setVariants(e.target.value)} />
                </label>
                <div className="start-help">
                  Separate names with commas. The first variant is the default.
                </div>
                {invalidTrims && <div role="alert">Give each variant a unique name.</div>}
                <label>
                  Architecture
                  <select value={layout} onChange={(e) => setLayout(e.target.value)}>
                    {layouts.map(([value, text]) => (
                      <option value={value} key={value}>
                        {text}
                      </option>
                    ))}
                  </select>
                </label>
                {layout && (
                  <>
                    <div className="start-grid">
                      <label>
                        {layout === 'centralized' ? 'Central computers' : 'Controllers'}
                        <input
                          type="number"
                          min={1}
                          max={64}
                          required
                          value={zones || ''}
                          onChange={(e) => setZones(Number(e.target.value))}
                        />
                      </label>
                      {withCentral && (
                        <label>
                          Central computers
                          <input
                            type="number"
                            min={1}
                            max={16}
                            required
                            value={central || ''}
                            onChange={(e) => setCentral(Number(e.target.value))}
                          />
                        </label>
                      )}
                    </div>
                    <label>
                      Network
                      <select value={network} onChange={(e) => setNetwork(e.target.value)}>
                        <option>CAN</option>
                        <option value="CAN_FD">CAN FD</option>
                        <option>LIN</option>
                        <option value="AUTOMOTIVE_ETHERNET">Ethernet</option>
                      </select>
                    </label>
                    {ethernet.fields}
                  </>
                )}
              </>
            )}
            {last && (
              <>
                <p>Check your settings before creating the project.</p>
                <dl>
                  <dt>Project</dt>
                  <dd>{title}</dd>
                  <dt>Folder</dt>
                  <dd>{folder}</dd>
                  <dt>Scope</dt>
                  <dd>
                    {scope === 'custom' ? designScope : scopes.find(([v]) => v === scope)?.[1]}
                  </dd>
                  <dt>Variants</dt>
                  <dd>{trims.join(', ')}</dd>
                  <dt>Topology</dt>
                  <dd>
                    {layout
                      ? layouts.find(([v]) => v === layout)?.[1] +
                        ' · ' +
                        (zones + (withCentral ? central : 0) + ethernet.extra) +
                        ' ECUs · ' +
                        network.replaceAll('_', ' ')
                      : 'No ECUs or networks'}
                  </dd>
                  {ethernet.summary && (
                    <>
                      <dt>Ethernet</dt>
                      <dd>{ethernet.summary}</dd>
                    </>
                  )}
                </dl>
                <div className="start-help">
                  Studio opens Architecture Overview next. You can save the project at any stage.
                </div>
              </>
            )}
            <footer className="inline">
              <button type="button" disabled={busy} onClick={() => setStep(step - 1)}>
                {step ? 'Back' : 'Cancel'}
              </button>
              <span />
              <button
                className="primary"
                type="submit"
                disabled={
                  busy ||
                  (step === 0 && (!parent || !title || invalidTitle)) ||
                  (step === 1 && !designScope) ||
                  (step === 2 && (invalidTrims || ethernet.invalid))
                }
              >
                {last ? 'Create' : 'Next'}
                <ArrowRight />
              </button>
            </footer>
          </form>
        </article>
      )}
      {(error || locationError) && (
        <div className="notice" role="alert">
          {locationError || error}
        </div>
      )}
      {busy && <div className="loading">Opening project…</div>}
    </main>
  );
}
