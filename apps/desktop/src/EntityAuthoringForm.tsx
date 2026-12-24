import { useEffect, useMemo, useState, type FormEvent } from "react";
import type {
  ComputePartition,
  CommunicationPort,
  SearchableEntityKind,
  PagesModelBundle,
} from "@arction/ui";
import { Fields, changeValue, fieldsFor, parseValues, rateKeys, type Field, type Values } from "./authoringFields";
import { findEntity } from "./entitySources";
import type { IpcFieldPatch } from "./ipc";

export interface EntityAuthoringFormProps {
  model: PagesModelBundle;
  entityId: string;
  activePowerMode: string;
  busy?: boolean;
  onPatchFields: (entityId: string, patches: IpcFieldPatch[]) => Promise<void>;
  onUpdatePartition: (
    nodeId: string,
    partition: ComputePartition,
  ) => Promise<void>;
  onDeleteEntity: (entityId: string) => Promise<void>;
  onJumpToYaml?: () => void;
}

const deletable = new Set<SearchableEntityKind>(["Interface", "PowerChannel", "Link", "FunctionAllocation"]);
const portFields: Field[] = ["id", "name", "technology", "phy", "max_bandwidth_mbps", "description"]
  .map(key => ({
    key, label: `port.${key}`, path: [key], required: key === "id",
    type: key === "max_bandwidth_mbps" ? "number" : "text",
  }));

function asValues(item: object): Values {
  const values: Values = {};
  function visit(obj: object, prefix: string) {
    for (const [key, value] of Object.entries(obj)) {
      if (value == null || key === "ports" || key === "partitions" || key === "source_span") continue;
      if (Array.isArray(value)) values[prefix + key] = value.join(", ");
      else if (typeof value === "object") visit(value, prefix + key + ".");
      else values[prefix + key] = String(value);
    }
  }
  visit(item, "");
  return values;
}

function parsePorts(ports: Values[]): CommunicationPort[] {
  const ids = new Set<string>();
  return ports.map(port => {
    const parsed = parseValues(portFields, port);
    const id = String(parsed.id);
    if (ids.has(id)) throw new Error(`Duplicate port ID '${id}'.`);
    ids.add(id);
    return { ...parsed, id };
  });
}

function buildPatches(
  kind: SearchableEntityKind, fields: Field[], initial: Values, values: Values,
  parsed: Record<string, unknown>, mode: string,
): IpcFieldPatch[] {
  const patches: IpcFieldPatch[] = [];
  if (kind === "Interface" && values.kind !== initial.kind) {
    const obsolete = values.kind === "signal" ? rateKeys.service : rateKeys.signal;
    for (const key of obsolete) {
      if (initial[key]) patches.push({ path: [key], op: "remove" });
    }
  }
  if (kind === "Node" && values.kind !== "switch" && initial.parent_node) {
    patches.push({ path: ["parent_node"], op: "remove" });
  }
  const group = kind === "Node" ? "power_draw" : "mode_limits";
  const modeFields = fields.filter(f => f.path[0] === group);
  const filled = modeFields.filter(f => parsed[f.key] !== undefined);
  if (group === "power_draw" && filled.length > 1) {
    throw new Error(`Choose either power_w or current_a for ${mode}.`);
  }
  const clearMode = !filled.length && modeFields.some(f => initial[f.key]);
  if (clearMode) patches.push({ path: [group, mode], op: "remove" });
  for (const { key, path } of fields) {
    if (clearMode && path[0] === group) continue;
    if ((initial[key] ?? "") === (values[key] ?? "")) continue;
    const value = parsed[key];
    patches.push(value === undefined ? { path, op: "remove" } : { path, op: "set", value });
  }
  return patches;
}

export function EntityAuthoringForm({
  model, entityId, activePowerMode, busy = false, onPatchFields,
  onUpdatePartition, onDeleteEntity, onJumpToYaml,
}: EntityAuthoringFormProps) {
  const entity = useMemo(() => findEntity(model, entityId), [model, entityId]);
  const initial = useMemo(() => ({
    values: asValues(entity?.item ?? {}),
    ports: entity?.kind === "Node" && "ports" in entity.item ? (entity.item.ports ?? []).map(asValues) : [],
  }), [entity]);
  const [values, setValues] = useState(initial.values);
  const [ports, setPorts] = useState(initial.ports);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [saveSuccess, setSaveSuccess] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);

  function clearMessages() {
    setValidationError(null);
    setSaveSuccess(null);
    setConfirming(false);
  }

  function reset() {
    setValues(initial.values);
    setPorts(initial.ports);
    clearMessages();
  }

  useEffect(() => {
    setValues(initial.values);
    setPorts(initial.ports);
    setValidationError(null);
    setConfirming(false);
  }, [initial, activePowerMode]);

  if (!entity) return null;
  const { kind } = entity;
  const fields = fieldsFor(kind, model, values, activePowerMode);
  const portsChanged = JSON.stringify(ports) !== JSON.stringify(initial.ports);
  const isDirty = portsChanged || fields.some(({ key }) =>
    (values[key] ?? "") !== (initial.values[key] ?? ""));

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    clearMessages();
    try {
      const parsed = parseValues(fields, values);
      if (entity.kind === "ComputePartition") {
        const capacity = Object.fromEntries(fields.filter(f =>
          f.path[0] === "compute_capacity" && parsed[f.key] !== undefined)
          .map(f => [f.path[1], parsed[f.key]]));
        await onUpdatePartition(entity.node.id, {
          id: entityId, name: String(parsed.name),
          description: parsed.description == null ? null : String(parsed.description),
          compute_capacity: Object.keys(capacity).length ? capacity : null,
        });
      } else {
        const patches = buildPatches(kind, fields, initial.values, values, parsed, activePowerMode);
        if (portsChanged) {
          patches.push({ path: ["ports"], op: "set", value: parsePorts(ports) });
        }
        if (!patches.length) return;
        await onPatchFields(entityId, patches);
      }
      setSaveSuccess("Saved minimal YAML diff.");
    } catch (err) {
      setValidationError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <section
      className="arction-authoring-section"
      aria-label="Edit Entity Properties"
    >
      <div className="arction-authoring-section__head">
        <h4>Edit {kind}</h4>
        <div className="arction-authoring-section__quick-actions">
          {onJumpToYaml && (
            <button
              type="button"
              className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
              onClick={onJumpToYaml}
            >
              View in YAML
            </button>
          )}
          {deletable.has(kind) && !confirming && (
            <button
              type="button"
              className="arction-desktop-btn arction-desktop-btn--danger arction-desktop-btn--sm"
              disabled={busy}
              onClick={() => setConfirming(true)}
            >
              Delete
            </button>
          )}
        </div>
      </div>

      {confirming && (
        <div className="arction-authoring-section__quick-actions">
          <button type="button" className="arction-desktop-btn arction-desktop-btn--danger"
            disabled={busy} onClick={() => void onDeleteEntity(entityId)}>Confirm Delete</button>
          <button type="button" className="arction-desktop-btn" disabled={busy}
            onClick={() => setConfirming(false)}>Cancel</button>
        </div>
      )}

      <form
        className="arction-authoring-form"
        data-testid="entity-authoring-form"
        onSubmit={(e) => void handleSubmit(e)}
        noValidate
      >
        <Fields fields={fields} values={values} busy={busy} onChange={(key, value) => {
          setValues(changeValue(values, key, value, model));
          clearMessages();
        }} />
        {kind === "Node" && (
          <fieldset className="arction-ports">
            <legend>Communication ports</legend>
            {ports.map((port, index) => (
              <div key={index} className="arction-port-fields">
                <Fields fields={portFields} busy={busy} values={port} onChange={(key, value) => {
                  setPorts(ports.map((p, i) => i === index ? { ...p, [key]: value } : p));
                  clearMessages();
                }} />
                <button type="button" className="arction-desktop-btn arction-desktop-btn--sm"
                  disabled={busy} onClick={() => {
                    setPorts(ports.filter((_, i) => i !== index));
                    clearMessages();
                  }}>Remove port</button>
              </div>
            ))}
            <button type="button" className="arction-desktop-btn arction-desktop-btn--sm"
              disabled={busy} onClick={() => { setPorts([...ports, {}]); clearMessages(); }}>Add port</button>
          </fieldset>
        )}
        {validationError && (
          <div className="arction-authoring-error" role="alert">
            {validationError}
          </div>
        )}
        {saveSuccess && (
          <div className="arction-authoring-success" role="status">
            {saveSuccess}
          </div>
        )}

        <div className="arction-authoring-form__actions">
          <button
            type="submit"
            className="arction-desktop-btn arction-desktop-btn--sm"
            disabled={busy || !isDirty}
          >
            Save Changes
          </button>
          {isDirty && (
            <button
              type="button"
              className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
              disabled={busy}
              onClick={reset}
            >
              Revert
            </button>
          )}
        </div>
      </form>
    </section>
  );
}
