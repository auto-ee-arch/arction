import { useState } from 'react';
import { caption } from './authoring';
import type { Row, State } from './model';
import { ethernet } from './networkViews';
import './overview.css';

type Props = {
  project: State;
  blocked: boolean;
  cancel: () => void;
  apply: (rows: Row[]) => void;
};

function currentStage(row: Row) {
  const stage = row.data.modeling_stage;
  if (stage == null) return 'Logical (implicit)';
  return stage === 'physical' ? 'Physical' : stage === 'logical' ? 'Logical' : 'Invalid';
}

export function NetworkStageEditor({ project, blocked, cancel, apply }: Props) {
  // Keep the preview tied to complete source rows, including fields omitted by variant slicing.
  const [source] = useState(project);
  const stale = project.root !== source.root || project.version !== source.version;
  const networks = source.rows.filter((row) =>
    row.kind === 'networks' && row.data.bus_type === ethernet && !row.id.startsWith('@draft:'),
  );
  const [target, setTarget] = useState('physical');
  const eligible = networks.filter((row) => row.data.modeling_stage !== target);
  const [selected, setSelected] = useState(() => new Set(eligible.map((row) => row.id)));
  const [preview, showPreview] = useState(false);
  const changes = eligible.filter((row) => selected.has(row.id));
  const unresolved = source.rows.filter((row) =>
    row.kind === 'variants' && !Object.hasOwn(source.active, row.id),
  );
  const variants = Object.entries(source.active).map(([id, ids]) => ({
    name: id || 'Full architecture',
    ids: new Set(ids),
  }));
  const disabled = stale || blocked || !changes.length;

  function submit() {
    if (disabled) return;
    if (!preview) return showPreview(true);
    apply(changes.map((row) => ({ ...row, data: { ...row.data, modeling_stage: target } })));
  }

  return (
    <div className="shade">
      <div className="modal assistant networkStages" role="dialog" aria-modal="true"
        aria-labelledby="stageTitle">
        <h2 id="stageTitle">{preview ? 'Review network stage changes' : 'Edit network stages'}</h2>
        <section>
          {!preview && (
            <label>
              Target stage
              <select value={target} onChange={(event) => {
                setTarget(event.target.value);
                setSelected(new Set());
              }}>
                <option value="physical">Physical</option>
                <option value="logical">Logical</option>
              </select>
            </label>
          )}
          <p>
            {target === 'physical'
              ? 'Physical enables reachability checks. Review the results after applying.'
              : 'Logical leaves reachability unassessed and can block release.'}
            {' '}Existing ports, links and network memberships stay intact.
          </p>
          {!networks.length ? (
            <p>Add Ethernet networks with unique IDs to edit their stages.</p>
          ) : (
            <>
              <div className="inline">
                <span aria-live="polite">{changes.length} of {networks.length} networks selected</span>
                {!preview && (
                  <>
                    <button type="button" onClick={() => setSelected(new Set(eligible.map((r) => r.id)))}>
                      Select all
                    </button>
                    <button type="button" onClick={() => setSelected(new Set())}>Clear selection</button>
                  </>
                )}
              </div>
              <table>
                <thead>
                  <tr><th>Network and source</th><th>Stage</th><th>Affected variants</th></tr>
                </thead>
                <tbody>
                  {(preview ? changes : networks).map((row) => (
                    <tr key={row.id}>
                      <td>
                        <label className="inline">
                          {!preview && (
                            <input type="checkbox" checked={selected.has(row.id)}
                              disabled={row.data.modeling_stage === target}
                              onChange={(event) => {
                                const next = new Set(selected);
                                if (event.target.checked) next.add(row.id);
                                else next.delete(row.id);
                                setSelected(next);
                              }} />
                          )}
                          <strong>{caption(row)}</strong>
                        </label>
                        <small>{row.id} · {row.file}</small>
                      </td>
                      <td>
                        {currentStage(row)}
                        {selected.has(row.id) && <strong> → {target === 'physical' ? 'Physical' : 'Logical'}</strong>}
                      </td>
                      <td>
                        {variants.filter((v) => v.ids.has(row.id)).map((v) => v.name).join(', ') ||
                          (variants.length ? 'None in validated variants' : 'Unknown')}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {!!unresolved.length && (
                <p className="warning">Impact unknown for {unresolved.map(caption).join(', ')}.</p>
              )}
              {preview && <p>These changes update the working copy. Undo restores all stages in one step.</p>}
            </>
          )}
        </section>
        {stale && <p role="alert" className="warning">The project changed. Reopen the stage editor.</p>}
        {!stale && blocked && (
          <p role="alert" className="warning">Resolve pending edits or external changes before applying.</p>
        )}
        <footer className="inline">
          <button type="button" onClick={cancel}>Cancel</button>
          <span />
          {preview && <button type="button" onClick={() => showPreview(false)}>Back</button>}
          <button type="button" className="primary" disabled={disabled} onClick={submit}>
            {preview ? 'Apply changes' : 'Preview'}
          </button>
        </footer>
      </div>
    </div>
  );
}
