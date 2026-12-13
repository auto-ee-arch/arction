import { createContext, useContext, useId, useState } from 'react';
import { ChevronUp, Plus, X } from 'lucide-react';
import { type Data, type Draft, type State, initial, resolve, schemaFor, label } from './model';

const ProtectedIDs = createContext<string[]>([]);
interface Props {
  project: State;
  root: Data;
  schema: Data;
  name: string;
  value: any;
  change: (value: any) => void;
  locked?: boolean;
  required?: boolean;
}

function referenceOptions(project: State, schema: Data, name: string) {
  const options = project.rows.flatMap(({ id, data, kind }) => {
    const ids = [id];
    for (const k of ['connectors', 'channels', 'splices', 'inline_connectors', 'wires'])
      for (const row of data[k] ?? []) ids.push(row.id);
    if (kind === 'logical_components')
      for (const k of ['inputs', 'outputs'])
        for (const port of data[k] ?? [])
          ids.push(id + '.' + k.slice(0, k === 'inputs' ? 2 : 3) + '.' + port.name);
    if (kind === 'state_machines') for (const s of data.states ?? []) ids.push(id + '::' + s.name);
    return ids;
  });
  const patterns = (schema.anyOf ?? [schema]).flatMap((s: Data) =>
    s.pattern ? [new RegExp(s.pattern)] : [],
  );
  if (name === 'variants' || name === 'default_variant')
    return [
      'all',
      ...project.rows.filter((r) => ['variants', 'features'].includes(r.kind)).map((r) => r.id),
    ];
  return options.filter((id) => patterns.some((p: RegExp) => p.test(id)));
}

function Field(props: Props) {
  const { project, root, schema, name, value, change, locked, required } = props;
  const uid = useId();
  const protectedID = useContext(ProtectedIDs).includes(value) && name === 'id';
  const [hex, setHex] = useState<string>();
  const s = resolve(root, schema, value);
  const title = label(name);
  const children = { project, root };
  const reset = !required && value != null && !locked && (
    <button type="button" className="erase" title={'Unset ' + title} onClick={() => change(undefined)}>
      <X size={12} />
    </button>
  );
  if (schema.discriminator) {
    const choices = schema.oneOf.map((item: Data) => resolve(root, item));
    return (
      <fieldset>
        <legend>{title}</legend>
        <select
          value={value?.kind ?? ''}
          onChange={(e) => {
            const choice = choices.find((c: Data) => c.properties.kind.const === e.target.value);
            change({ ...initial(root, choice), kind: e.target.value });
          }}
        >
          <option disabled value="">
            Select endpoint
          </option>
          {choices.map((item: Data) => (
            <option key={item.title} value={item.properties.kind.const}>
              {item.title}
            </option>
          ))}
        </select>
        {value && <Field {...props} schema={s} required />}
      </fieldset>
    );
  }
  if (s.type === 'object' || s.type === 'array') {
    if (value == null)
      return (
        <button type="button" className="addField" onClick={() => change(initial(root, s))}>
          <Plus size={14} />
          {title}
        </button>
      );
    return (
      <details className="nested" open={required || undefined}>
        <summary>
          {title} {Array.isArray(value) ? '(' + value.length + ')' : ''}
        </summary>
        {s.type === 'array' ? (
          <>
            {value.map((item: any, i: number) => (
              <div className="item" key={i}>
                <div className="inline">
                  <b>{i + 1}</b>
                  <span className="clip">{item?.name ?? item?.id ?? item?.signal_ref}</span>
                  <button
                    type="button"
                    disabled={!i}
                    title="Move up"
                    onClick={() => {
                      const copy = value.slice();
                      copy.splice(i, 1);
                      copy.splice(i - 1, 0, item);
                      change(copy);
                    }}
                  >
                    <ChevronUp size={14} />
                  </button>
                  <button
                    type="button"
                    title="Remove item"
                    onClick={() => change(value.filter((_: any, j: number) => i !== j))}
                  >
                    <X size={14} />
                  </button>
                </div>
                <Field
                  {...children}
                  name={name}
                  schema={s.items}
                  required
                  value={item}
                  change={(v) => change(value.map((x: any, j: number) => (j === i ? v : x)))}
                />
              </div>
            ))}
            <button
              type="button"
              className="addField"
              onClick={() => change([...value, initial(root, s.items)])}
            >
              <Plus size={13} /> Add item
            </button>
          </>
        ) : s.properties ? (
          <ObjectFields {...children} schema={s} value={value} change={change} />
        ) : (
          <textarea
            defaultValue={JSON.stringify(value, null, 2)}
            onChange={(e) => {
              try {
                const parsed = JSON.parse(e.target.value);
                if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') throw Error();
                e.target.setCustomValidity('');
                change(parsed);
              } catch {
                e.target.setCustomValidity('Enter a JSON object');
              }
            }}
          />
        )}
        {name === 'variants' && Array.isArray(value) && (
          <button type="button" onClick={() => change('')}>
            Use expression
          </button>
        )}
        {reset}
      </details>
    );
  }
  const opts = s.enum ?? (s.type === 'boolean' ? [true, false] : null);
  const numeric = ['integer', 'number'].includes(s.type);
  const ref =
    /(_refs?$|^interface$|^trigger$|^nodes$|^from$|^to$|connector_id|variants?|twisted_with|active_chains)/.test(
      name,
    );
  const ids = ref ? referenceOptions(project, s, name) : [];
  return (
    <div className="field">
      <label htmlFor={uid} title={s.description ?? name}>
        {title}
        {required && <i> *</i>}
      </label>
      {reset}
      {opts ? (
        <select
          id={uid}
          required={required}
          value={String(value ?? '')}
          onChange={(e) => change(opts.find((o: any) => String(o) === e.target.value))}
        >
          <option value="">Default {s.default != null ? '· ' + s.default : ''}</option>
          {opts.map((op: any) => (
            <option key={String(op)}>{String(op)}</option>
          ))}
        </select>
      ) : name === 'description' || name === 'recommended_action' ? (
        <textarea id={uid} value={value ?? ''} onChange={(e) => change(e.target.value)} />
      ) : name === 'can_id' ? (
        <input
          id={uid}
          required
          pattern="(0[xX][0-9a-fA-F]+|[0-9]+)"
          value={hex ?? (value == null ? '' : '0x' + Number(value).toString(16).toUpperCase())}
          onChange={(e) => {
            setHex(e.target.value);
            if (e.target.validity.valid) change(Number(e.target.value));
          }}
        />
      ) : (
        <input
          id={uid}
          list={ids.length ? uid + '-ids' : undefined}
          type={numeric ? 'number' : 'text'}
          step={s.type === 'integer' ? 1 : 'any'}
          min={s.minimum}
          max={s.maximum}
          required={required}
          readOnly={locked || protectedID || s.const != null}
          value={value ?? s.const ?? ''}
          placeholder={String(s.default ?? s.pattern ?? 'Optional')}
          onChange={(e) =>
            change(
              numeric
                ? e.target.value === ''
                  ? undefined
                  : e.target.valueAsNumber
                : typeof value === 'boolean'
                  ? e.target.value === 'true'
                  : e.target.value,
            )
          }
        />
      )}
      {ids.length > 0 && (
        <datalist id={uid + '-ids'}>
          {ids.map((id) => (
            <option key={id} value={id} />
          ))}
        </datalist>
      )}
      {name === 'variants' && schema.anyOf && (
        <button type="button" onClick={() => change(['all'])}>
          Use list
        </button>
      )}
    </div>
  );
}

function ObjectFields({ project, root, schema, value, change, locked }: Omit<Props, 'name'>) {
  const s = resolve(root, schema, value);
  return (
    <>
      {Object.entries<Data>(s.properties).map(([field, item]) => {
        const alias =
          field === 'from' || field === 'to'
            ? ['port', 'state', 'end'].map((t) => field + '_' + t).find((k) => k in value)
            : undefined;
        const k = alias ?? field;
        return (
          <Field
            key={k}
            {...{ project, root }}
            schema={
              field === 'default' && value.type === 'enum'
                ? { type: 'string', enum: value.values }
                : item
            }
            name={field}
            required={s.required?.includes(field)}
            locked={locked && (field === 'id' || field === 'failure_mode_id')}
            value={value[k]}
            change={(v) => {
              const next = { ...value, [k]: v };
              if (v === undefined) delete next[k];
              change(next);
            }}
          />
        );
      })}
    </>
  );
}

export function Fields({
  project,
  draft,
  change,
}: {
  project: State;
  draft: Draft;
  change: (draft: Draft) => void;
}) {
  const { root, schema } = schemaFor(project, draft.kind);
  const original = project.rows.find((r) => r.id === draft.id);
  const ids = original
    ? ['channels', 'connectors', 'wires', 'splices', 'inline_connectors'].flatMap((key) =>
        (original.data[key] ?? []).map((child: Data) => child.id).filter(Boolean),
      )
    : [];
  return (
    <>
      {draft.create && (
        <div className="field">
          <label htmlFor="source">Destination YAML</label>
          <input
            id="source"
            required
            value={draft.file}
            list="sources"
            onChange={(e) => change({ ...draft, file: e.target.value })}
          />
          <datalist id="sources">
            {project.files
              .filter((f) => f.startsWith(project.layers[draft.kind] + '/'))
              .map((f) => (
                <option value={f} key={f} />
              ))}
          </datalist>
        </div>
      )}
      <ProtectedIDs.Provider value={ids}>
        <ObjectFields
          {...{ project, root, schema }}
          locked={!draft.create}
          value={draft.data}
          change={(data) => change({ ...draft, data })}
        />
      </ProtectedIDs.Provider>
    </>
  );
}
