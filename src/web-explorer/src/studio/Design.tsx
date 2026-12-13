import { useState } from 'react';
import { ArrowRight, CornerDownRight, Plus } from 'lucide-react';
import {
  ancestors,
  assistants,
  caption,
  records,
  requirementTree,
  type Assistant,
} from './authoring';
import type { Row, View, State, Data } from './model';
import type { Launch } from './Wizard';

type Props = {
  rows: Row[];
  view: View;
  selected: string;
  scope: string;
  enter: (id: string) => void;
  launch?: (wizard: Launch) => void;
  pick: (id: string) => void;
};

export function DesignBar({ rows, view, scope, selected, launch, enter }: Props) {
  const item = rows.find((r) => r.id === selected && !r.id.startsWith('@draft:'));
  const fn = item?.kind === 'functions' ? item.id : scope;
  const req = item?.kind === 'requirements' ? item.id : '';
  const stage = view as Assistant;
  if (!(stage in assistants)) return null;
  const action = (key: Assistant, title = String(assistants[key]), seed?: Data) =>
    launch && (
      <button onClick={() => launch({ stage: key, seed })}>
        <Plus size={14} />
        {title}
      </button>
    );
  return (
    <div className="designBar destination inline">
      {view === 'Functions' && (
        <div className="crumbs">
          <button onClick={() => enter('')}>All functions</button>
          {ancestors(rows, scope).map((r) => (
            <button key={r.id} onClick={() => enter(r.id)}>
              {' '}
              / {caption(r)}
            </button>
          ))}
        </div>
      )}
      {action(stage, undefined, view === 'Functions' ? { parent: scope, requirement: req } : {})}
      {view === 'Requirements' && req && (
        <>
          {action('Requirements', 'Add child', { parent: req })}
          {action('Functions', 'Create or link function', { requirement: req })}
        </>
      )}
      {view === 'Functions' && (
        <>
          {fn && action('Functions', 'Add subfunction', { parent: fn })}
          {action('Implementation', undefined, {
            fn,
            names: fn ? caption(rows.find((r) => r.id === fn)!) : '',
          })}
        </>
      )}
      {view === 'Variants' && action('Feature')}
    </div>
  );
}

export function Catalog({ view, rows, selected, pick }: Props) {
  const requirements = view === 'Requirements';
  const tree = requirements
    ? requirementTree(rows)
    : [...records(rows, 'variants'), ...records(rows, 'features')].map((row) => ({
        row,
        depth: 0,
      }));
  return (
    <div className="catalog">
      <h2>{requirements ? 'Requirement hierarchy' : 'Vehicle configurations'}</h2>
      <p>
        {requirements
          ? 'Start with the vehicle goal. Select a requirement to add a child or link a function.'
          : 'Select a variant to edit its features. Use Variant preview to inspect the compiled design.'}
      </p>
      {!tree.length && (
        <div className="onboard">
          <CornerDownRight size={24} />
          {requirements ? 'Add your first requirement above.' : 'Create a variant above.'}
        </div>
      )}
      {tree.map(({ row, depth }) => {
        const links = rows.filter(
          (r) =>
            r.kind === 'functions' &&
            Array.isArray(r.data.req_refs) &&
            r.data.req_refs.includes(row.id),
        );
        return (
          <button
            key={row.id}
            className={selected === row.id ? 'active' : ''}
            style={{ paddingLeft: 12 + Math.min(depth, 12) * 16 }}
            title={row.id}
            onClick={() => pick(row.id)}
          >
            {depth > 0 && <CornerDownRight size={14} />}
            <span className="clip">
              <small>
                {requirements
                  ? String(row.data.kind || 'Requirement')
                  : row.kind === 'features'
                    ? 'Feature'
                    : 'Variant'}
              </small>
              <strong>
                {row.kind === 'features' ? String(row.data.description || row.id) : caption(row)}
              </strong>
            </span>
            {requirements && <small>{links.length} linked</small>}
            <ArrowRight size={14} />
          </button>
        );
      })}
    </div>
  );
}

export function Release({
  project,
  close,
  publish,
}: {
  project: State;
  close: () => void;
  publish: (variants: string[]) => void;
}) {
  const keys = Object.keys(project.active);
  const [chosen, choose] = useState(keys);
  const errors = project.issues.filter((i) => i.severity === 'ERROR');
  const plugins = project.issues.some((i) => i.code === 'PLUGIN');
  return (
    <div className="shade">
      <div role="dialog" aria-modal="true" className="modal assistant">
        <h2>Release architecture</h2>
        <section>
          {errors.length ? (
            <p className="warning">Resolve {errors.length} errors in Issues before release.</p>
          ) : (
            <p>
              Studio will recheck all variants and create a new folder with checksummed bundles.
            </p>
          )}
          {plugins && (
            <p className="warning">
              External rules are configured. Release this project with the trusted CLI.
            </p>
          )}
          {keys.map((key) => (
            <label className="inline" key={key}>
              <input
                type="checkbox"
                checked={chosen.includes(key)}
                onChange={(e) =>
                  choose(e.target.checked ? [...chosen, key] : chosen.filter((k) => k !== key))
                }
              />
              {key || 'Full architecture'}
            </label>
          ))}
          {project.issues.map((f, i) => (
            <p key={i}>
              {f.severity} · {f.message}
            </p>
          ))}
        </section>
        <footer className="inline">
          <button onClick={close}>Cancel</button>
          <span />
          <button
            className="primary"
            disabled={plugins || !!errors.length || !chosen.length}
            onClick={() => publish(chosen)}
          >
            Choose folder and release
          </button>
        </footer>
      </div>
    </div>
  );
}
