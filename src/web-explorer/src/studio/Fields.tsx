import { createContext, useContext, useId, useMemo, useState } from 'react';
import { ChevronUp, Plus, X } from 'lucide-react';
import { type Data, type Draft, type State, initial, resolve, schemaFor, label } from './model';
import { uniqueId } from './ids';
import { isNativeArchitectureSchema, isSchema14 } from '../lib/schemaVersion';
import { list } from './authoring';

const ReferenceLabels = createContext(new Map<string, string>());
const ProtectedIDs = createContext<string[]>([]);
const Editing = createContext<Data>({});
interface Props {
  project: State;
  root: Data;
  schema: Data;
  name: string;
  value: any;
  change: (value: any) => void;
  owner?: Data;
  locked?: boolean;
  required?: boolean;
}

function referenceLabels(project: State) {
  const labels = new Map<string, string>();
  for (const { id, data, kind } of project.rows) {
    if (id.startsWith('@')) continue;
    const caption = String(data.title || data.name || data.description || id);
    labels.set(id, caption);
    for (const field of ['connectors', 'channels', 'splices', 'inline_connectors', 'wires']) {
      for (const child of list(data[field])) {
        if (typeof child?.id === 'string')
          labels.set(child.id, caption + ' · ' + (child.name || child.id));
      }
    }
    if (kind === 'logical_components') {
      for (const side of ['inputs', 'outputs']) {
        for (const port of list(data[side])) {
          if (typeof port?.name !== 'string') continue;
          const direction = side === 'inputs' ? 'in' : 'out';
          labels.set(id + '.' + direction + '.' + port.name, caption + ' · ' + port.name);
        }
      }
    }
    if (kind === 'state_machines') {
      for (const state of list(data.states)) {
        if (typeof state?.name === 'string')
          labels.set(id + '::' + state.name, caption + ' · ' + state.name);
      }
    }
  }
  return labels;
}

function referenceOptions(project: State, labels: Map<string, string>, schema: Data, name: string) {
  if (name === 'variants' || name === 'default_variant') {
    const choices = project.rows
      .filter((r) => r.kind === 'variants' || (r.kind === 'features' && name === 'variants'))
      .map((r) => r.id)
      .filter((id) => labels.has(id));
    return name === 'variants' ? ['all', ...choices] : choices;
  }
  const patterns: RegExp[] = (schema.anyOf ?? [schema]).flatMap((s: Data) =>
    s.pattern ? [new RegExp(s.pattern)] : [],
  );
  return Array.from(labels.keys()).filter((id) => patterns.some((p) => p.test(id)));
}

function Dictionary({ project, root, schema, name, value, change }: Props) {
  const [key, setKey] = useState('');
  const uid = useId();
  const controllers = name === 'controller_names';
  const members = list(useContext(Editing).nodes);
  const choices = project.rows.filter(
    (r) =>
      (controllers
        ? r.kind === 'ecus' && members.includes(r.id)
        : name === 'features' && r.kind === 'features') && !r.id.startsWith('@draft:'),
  );
  const features = controllers ? [] : choices;
  const feature = (id: string) => features.find((r) => r.id === id)?.data;
  function valueSchema(id: string) {
    const flag = feature(id);
    if (flag?.type === 'bool') return { type: 'boolean' };
    if (flag?.type === 'enum') return { type: 'string', enum: list(flag.values) };
    return (
      schema.additionalProperties ??
      Object.values(schema.patternProperties ?? {})[0] ?? { type: 'string' }
    );
  }
  const entry =
    name === 'values' && /^-?\d+$/.test(key.trim()) && Number.isSafeInteger(Number(key))
      ? String(Number(key))
      : key.trim();
  const exists = Object.hasOwn(value, entry);
  return (
    <>
      {Object.keys(value).map((k) => (
        <div className="item" key={k}>
          <div className="inline">
            <span className="clip">
              {String(choices.find((r) => r.id === k)?.data.name || feature(k)?.description || k)}
            </span>
            <button
              type="button"
              title={'Remove ' + k}
              onClick={() => {
                const next = { ...value };
                delete next[k];
                change(next);
              }}
            >
              <X size={14} />
            </button>
          </div>
          <Field
            project={project}
            root={root}
            schema={valueSchema(k)}
            name="value"
            required
            value={value[k]}
            change={(v) => change({ ...value, [k]: v })}
          />
        </div>
      ))}
      <div className="inline">
        <input
          aria-label="New key"
          list={choices.length ? uid : undefined}
          placeholder={
            controllers
              ? 'Choose an ECU'
              : name === 'features'
                ? 'Choose a feature'
                : name === 'values'
                  ? 'Code'
                  : name === 'operating_modes'
                    ? 'Operating mode'
                    : 'Rule ID'
          }
          value={key}
          onChange={(event) => setKey(event.target.value)}
        />
        {!!choices.length && (
          <datalist id={uid}>
            {choices
              .filter((r) => !Object.hasOwn(value, r.id))
              .map((r) => (
                <option
                  key={r.id}
                  value={r.id}
                  label={String(r.data.name || r.data.description || r.id)}
                />
              ))}
          </datalist>
        )}
        <button
          type="button"
          className="addField"
          disabled={!entry || exists}
          onClick={() => {
            change({
              ...value,
              [entry]: feature(entry)?.default ?? initial(root, valueSchema(entry)),
            });
            setKey('');
          }}
        >
          Add entry
        </button>
      </div>
      {exists && <small>This key already exists.</small>}
    </>
  );
}

// Suggestions follow the selected ECU and include unsaved local edits.
// They remain free-text fields so missing references can be saved and repaired.
function physicalOptions(props: Props, draft: Data): string[] | undefined {
  const { name, owner, project } = props;
  if (!owner) return;
  let result: unknown[];
  if (name === 'port' && 'ecu_ref' in owner) {
    const ecu = project.rows.find((r) => r.kind === 'ecus' && r.id === owner.ecu_ref);
    result = list(ecu?.data.ethernet_ports).map((p) => p?.name);
  } else if (name === 'channel' && 'ecu_ref' in owner && 'channel_type' in owner) {
    const ecu = project.rows.find((r) => r.kind === 'ecus' && r.id === owner.ecu_ref);
    result = list(ecu?.data.hardware_channels)
      .filter((ch) => !owner.channel_type || ch?.channel_type === owner.channel_type)
      .map((ch) => ch?.name);
  } else if (name === 'paths' && ('replication_ref' in owner || Array.isArray(owner))) {
    result = project.rows.filter((r) => r.kind === 'ethernet_links').map((r) => r.id);
  } else if (name === 'ports' && draft.ethernet_ports) {
    result = list(draft.ethernet_ports).map((p) => p?.name);
  } else if (name === 'connector_id' && 'phy' in owner) {
    result = list(draft.connectors).map((c) => c?.id);
  } else if (name === 'pins' && 'phy' in owner) {
    const connector = list(draft.connectors).find((c) => c?.id === owner.connector_id);
    result = list(connector?.pins).map((pin) => pin?.pin);
  } else return;
  return [...new Set(result.filter((id): id is string => typeof id === 'string' && !!id))];
}

function Field(props: Props) {
  const { project, root, schema, name, value, change, locked, required } = props;
  const uid = useId();
  const labels = useContext(ReferenceLabels);
  const draft = useContext(Editing);
  const protectedID = useContext(ProtectedIDs).includes(value) && name === 'id';
  const [hex, setHex] = useState<string>();
  const s = resolve(root, schema, value);
  const title =
    s.title === 'EthernetEndpoint'
      ? 'Endpoint ' + name.toUpperCase()
      : name === 'req_refs'
        ? 'Requirements'
        : label(name.replace(/_refs?$/, ''));
  const children = { project, root };
  const reset = !required && value != null && !locked && (
    <button
      type="button"
      className="erase"
      title={'Unset ' + title}
      onClick={() => change(undefined)}
    >
      <X size={12} />
    </button>
  );
  if (schema.discriminator) {
    const choices = schema.oneOf.map((item: Data) => resolve(root, item));
    return (
      <fieldset data-field={name}>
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
        <button
          type="button"
          data-field={name}
          className="addField"
          onClick={() => change(initial(root, s))}
        >
          <Plus size={14} />
          {title}
        </button>
      );
    if (
      s.type === 'array' ? !Array.isArray(value) : typeof value !== 'object' || Array.isArray(value)
    ) {
      return (
        <div className="field" data-field={name}>
          <label>{title}</label>
          <p className="warning">Unexpected value · {JSON.stringify(value)}</p>
          <button type="button" className="addField" onClick={() => change(initial(root, s))}>
            Replace with {s.type === 'array' ? 'a list' : 'an object'}
          </button>
          {reset}
        </div>
      );
    }
    return (
      <details data-field={name} className="nested" open={required || undefined}>
        <summary>
          {title} {Array.isArray(value) ? '(' + value.length + ')' : ''}
        </summary>
        {s.type === 'array' ? (
          <>
            {value.map((item: any, i: number) => (
              <div className="item" key={i}>
                <div className="inline">
                  <b>{i + 1}</b>
                  <span className="clip">
                    {String(item?.name ?? item?.id ?? item?.signal_ref ?? labels.get(item) ?? '')}
                  </span>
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
                  owner={props.owner}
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
          <Dictionary {...props} schema={s} />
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
  const ids =
    physicalOptions(props, draft) ?? (ref ? referenceOptions(project, labels, schema, name) : []);
  return (
    <div className="field" data-field={name}>
      <label htmlFor={uid} title={s.description ?? name}>
        {title}
        {required && <i> *</i>}
      </label>
      {opts ? (
        <select
          id={uid}
          required={required}
          value={String(value ?? '')}
          onChange={(e) => change(opts.find((o: any) => String(o) === e.target.value))}
        >
          <option value="">Default {s.default != null ? '· ' + s.default : ''}</option>
          {value != null && !opts.includes(value) && (
            <option value={String(value)}>{String(value)} · Invalid</option>
          )}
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
          value={
            hex ??
            (typeof value === 'number' ? '0x' + value.toString(16).toUpperCase() : (value ?? ''))
          }
          onChange={(e) => {
            setHex(e.target.value);
            const raw = e.target.value;
            change(/^(?:0x[0-9a-f]+|[0-9]+)$/i.test(raw) ? Number(raw) : raw);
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
          placeholder={String(
            s.default ?? (ids.length ? 'Choose or enter a reference' : required ? '' : 'Optional'),
          )}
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
      {reset}
      {ids.length > 0 && (
        <datalist id={uid + '-ids'}>
          {ids.map((id) => (
            <option key={id} value={id} label={labels.get(id)} />
          ))}
        </datalist>
      )}
      {ref && labels.has(value) && labels.get(value) !== value && (
        <small>{labels.get(value)}</small>
      )}
      {name === 'variants' && schema.anyOf && (
        <button type="button" onClick={() => change(['all'])}>
          Use list
        </button>
      )}
    </div>
  );
}

function ObjectFields({
  project,
  root,
  schema,
  value,
  change,
  locked,
  advanced,
  hiddenFields = [],
}: Omit<Props, 'name'> & {
  advanced?: 'basic' | 'advanced';
  hiddenFields?: string[];
}) {
  const s = resolve(root, schema, value);
  return (
    <>
      {Object.entries<Data>(s.properties).map(([field, item]) => {
        if (hiddenFields.includes(field)) return null;
        if (
          field === 'design_scope' &&
          (value[field] == null || (typeof value[field] === 'string' && value[field]))
        )
          return null;
        if (advanced && (advanced === 'advanced') !== (field === 'id')) return null;
        const alias =
          field === 'from' || field === 'to'
            ? ['port', 'state', 'end'].map((t) => field + '_' + t).find((k) => k in value)
            : undefined;
        const k = alias ?? field;
        return (
          <Field
            key={k}
            owner={value}
            {...{ project, root }}
            schema={
              field === 'default' && value.type === 'enum'
                ? { type: 'string', enum: list(value.values) }
                : field === 'default' && value.type === 'bool'
                  ? { type: 'boolean' }
                  : item
            }
            name={field}
            required={s.required?.includes(field)}
            locked={locked && (field === 'id' || field === 'failure_mode_id' || field === 'schema_version')}
            value={value[k]}
            change={(v) => {
              const next = { ...value, [k]: v };
              if (v === undefined) delete next[k];
              change(next);
            }}
          />
        );
      })}
      {advanced !== 'advanced' &&
        s.additionalProperties === false &&
        Object.keys(value).map((k) => {
          if (Object.hasOwn(s.properties, k)) return null;
          const alias = /^(from|to)_(port|state|end)$/.exec(k);
          if (alias && s.properties[alias[1]!]) return null;
          return (
            <div className="field" key={k} data-field={k}>
              <p className="warning">Unknown field · {k}</p>
              <code>{JSON.stringify(value[k])}</code>
              <button
                type="button"
                className="addField"
                onClick={() => {
                  const next = { ...value };
                  delete next[k];
                  change(next);
                }}
              >
                Remove {k}
              </button>
            </div>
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
  const nativeSchema = isNativeArchitectureSchema(project.rows[0]?.data.schema_version);
  const newReview = draft.create && isSchema14(project.rows[0]?.data.schema_version)
    && draft.kind === 'fmea_ratings';
  const nestedKeys = nativeSchema
    ? ['channels']
    : ['channels', 'connectors', 'wires', 'splices', 'inline_connectors'];
  const ids = original
    ? nestedKeys.flatMap((key) =>
        list(original.data[key])
          .map((child) => child?.id)
          .filter(Boolean),
      )
    : [];
  const labels = useMemo(() => referenceLabels(project), [project.rows]);
  const reserved = useMemo(() => project.rows.map((r) => r.data.id || r.id), [project.rows]);
  const edit = (data: Data) => {
    const caption = (d: Data) => d.title || d.name || (draft.kind === 'features' && d.description);
    const before = caption(draft.data);
    const after = caption(data);
    const generated = (text: string) => uniqueId(draft.kind, text, new Set(reserved));
    const nextData =
      draft.create &&
      before !== after &&
      (!data.id || (typeof before === 'string' && data.id === generated(before)))
        ? { ...data, id: typeof after === 'string' && after.trim() ? generated(after) : '' }
        : data;
    change({ ...draft, data: nextData });
  };
  // A new 1.4 rating can start unscored. Review commands own all subsequent
  // values and record them in the audit history, including the first scores.
  const hiddenFields = newReview
    ? Object.keys(resolve(root, schema).properties).filter(k => k !== 'failure_mode_id')
    : managedFields(draft.kind);
  const shared = { project, root, schema, value: draft.data, change: edit, hiddenFields };
  return (
    <Editing.Provider value={draft.data}>
      <ReferenceLabels.Provider value={labels}>
        <ProtectedIDs.Provider value={ids}>
          {newReview && <p className="inspectorMixedNote" role="note">{fmeaReviewHint}</p>}
          <ObjectFields
            {...shared}
            advanced={draft.create ? 'basic' : undefined}
            locked={!draft.create && !draft.id.startsWith('@draft:')}
          />
          {draft.create && (
            <details className="nested">
              <summary>Advanced</summary>
              <ObjectFields {...shared} advanced="advanced" />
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
            </details>
          )}
        </ProtectedIDs.Provider>
      </ReferenceLabels.Provider>
    </Editing.Provider>
  );
}

export const fmeaReviewHint =
  'Use Safety → FMEA Actions to record scores, actions and review decisions with their audit history.';

const protectedFields: Record<string, string[]> = {
  requirements: ['suspect_review', 'suspect_reason', 'content_hash'],
  fmea_ratings: ['history'],
  hazardous_events: ['approved_asil', 'approval_status', 'approver', 'approved_at', 'reviewed_inputs_hash', 'audit_log', 'original_text'],
  safety_goals: ['approval_status', 'approver', 'approved_at', 'reviewed_inputs_hash', 'audit_log', 'original_text'],
  safety_mechanisms: ['status', 'evidence_refs', 'template_ref', 'template_version', 'original_text'],
};

/** Lifecycle fields are maintained by domain commands, never by the generic inspector. */
export function managedFields(kind: string): string[] {
  return protectedFields[kind] ?? [];
}
