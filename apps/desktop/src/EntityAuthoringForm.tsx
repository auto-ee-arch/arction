import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import type {
  ComputePartition,
  CommunicationPort,
  SearchableEntityKind,
  PagesModelBundle,
} from "@arction/ui";
import {
  Fields,
  changeValue,
  fieldsFor,
  parseValues,
  perModeFields,
  rateKeys,
  type Field,
  type Values,
} from "./authoringFields";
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

function normalizePortValues(port: Values): Values {
  const normalized: Values = {};
  for (const { key } of portFields) {
    const val = (port[key] ?? "").trim();
    if (val !== "") {
      normalized[key] = val;
    }
  }
  return normalized;
}

function portsEqual(a: Values[], b: Values[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const na = normalizePortValues(a[i]);
    const nb = normalizePortValues(b[i]);
    for (const { key } of portFields) {
      if ((na[key] ?? "") !== (nb[key] ?? "")) return false;
    }
  }
  return true;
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

function modeGroupForKind(kind: SearchableEntityKind): "power_draw" | "mode_limits" | null {
  if (kind === "Node") return "power_draw";
  if (kind === "PowerRail" || kind === "PowerChannel") return "mode_limits";
  return null;
}

function collectRelevantModes(
  group: "power_draw" | "mode_limits",
  model: PagesModelBundle,
  activePowerMode: string,
  initial: Values,
  values: Values,
): string[] {
  const modes = new Set<string>([
    ...model.budgets.power.power_modes,
    ...model.power_modes,
    activePowerMode,
  ]);
  const prefix = `${group}.`;
  for (const source of [initial, values]) {
    for (const key of Object.keys(source)) {
      if (!key.startsWith(prefix)) continue;
      const rest = key.slice(prefix.length);
      const dot = rest.indexOf(".");
      if (dot > 0) modes.add(rest.slice(0, dot));
    }
  }
  return Array.from(modes).filter(Boolean);
}

function buildPatches(
  kind: SearchableEntityKind,
  fields: Field[],
  initial: Values,
  values: Values,
  parsed: Record<string, unknown>,
  modes: string[],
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
  const group = modeGroupForKind(kind);
  const clearedModes = new Set<string>();
  if (group) {
    for (const mode of modes) {
      const modeFields = fields.filter((f) => f.path[0] === group && f.path[1] === mode);
      const filled = modeFields.filter((f) => parsed[f.key] !== undefined);
      if (group === "power_draw" && filled.length > 1) {
        throw new Error(`Choose either power_w or current_a for ${mode}.`);
      }
      const clearMode = !filled.length && modeFields.some((f) => initial[f.key]);
      if (clearMode) {
        clearedModes.add(mode);
        patches.push({ path: [group, mode], op: "remove" });
      }
    }
  }
  // Emit `set` before `remove` so replacing the sole key in a nested mapping
  // (e.g., `power_draw.<mode>.power_w` <-> `current_a`) preserves parent keys, order, and comments.
  const fieldSets: IpcFieldPatch[] = [];
  const fieldRemoves: IpcFieldPatch[] = [];
  for (const { key, path } of fields) {
    if (group && path[0] === group && clearedModes.has(path[1])) continue;
    if ((initial[key] ?? "") === (values[key] ?? "")) continue;
    const value = parsed[key];
    if (value === undefined) {
      fieldRemoves.push({ path, op: "remove" });
    } else {
      fieldSets.push({ path, op: "set", value });
    }
  }
  patches.push(...fieldSets, ...fieldRemoves);
  return patches;
}

export function EntityAuthoringForm({
  model, entityId, activePowerMode, busy = false, onPatchFields,
  onUpdatePartition, onDeleteEntity, onJumpToYaml,
}: EntityAuthoringFormProps) {
  const entity = useMemo(() => findEntity(model, entityId), [model, entityId]);
  const initial = useMemo(() => ({
    values: asValues(entity?.item ?? {}),
    ports: entity?.kind === "Node" && "ports" in entity.item
      ? (entity.item.ports ?? []).map((p) => normalizePortValues(asValues(p)))
      : [],
  }), [entity]);
  const initialSignature = useMemo(() => JSON.stringify(initial), [initial]);

  const [values, setValues] = useState(initial.values);
  const [ports, setPorts] = useState(initial.ports);
  const [diskChangedNotice, setDiskChangedNotice] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [saveSuccess, setSaveSuccess] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);

  const pendingOwnSaveRef = useRef(false);
  const lastInitialSigRef = useRef(initialSignature);
  const isDirtyRef = useRef(false);

  function clearMessages() {
    setValidationError(null);
    setSaveSuccess(null);
    setConfirming(false);
  }

  function resetFromDisk() {
    pendingOwnSaveRef.current = false;
    setValues(initial.values);
    setPorts(initial.ports);
    setDiskChangedNotice(false);
    clearMessages();
  }

  const kind = entity?.kind;
  const fields = useMemo(
    () => (kind ? fieldsFor(kind, model, values, activePowerMode, false, initial.values) : []),
    [kind, model, values, activePowerMode, initial.values],
  );
  const group = kind ? modeGroupForKind(kind) : null;
  const relevantModes = useMemo(
    () => (group ? collectRelevantModes(group, model, activePowerMode, initial.values, values) : []),
    [group, model, activePowerMode, initial.values, values],
  );
  const allTrackableFields = useMemo(() => {
    if (!group) return fields;
    const seen = new Set(fields.map((f) => f.key));
    const extra: Field[] = [];
    for (const mode of relevantModes) {
      if (mode === activePowerMode) continue;
      for (const mf of perModeFields(group, mode)) {
        if (!seen.has(mf.key)) {
          seen.add(mf.key);
          extra.push(mf);
        }
      }
    }
    return [...fields, ...extra];
  }, [fields, group, relevantModes, activePowerMode]);

  const portsChanged = !portsEqual(ports, initial.ports);
  const isDirty = portsChanged || allTrackableFields.some(({ key }) =>
    (values[key] ?? "") !== (initial.values[key] ?? ""));
  isDirtyRef.current = isDirty;

  useEffect(() => {
    if (lastInitialSigRef.current === initialSignature) return;
    lastInitialSigRef.current = initialSignature;
    if (pendingOwnSaveRef.current || !isDirtyRef.current) {
      pendingOwnSaveRef.current = false;
      setValues(initial.values);
      setPorts(initial.ports);
      setDiskChangedNotice(false);
      setValidationError(null);
      setConfirming(false);
      return;
    }
    // Preserve unsaved draft on external live reload; surface explicit reload/overwrite banner.
    setDiskChangedNotice(true);
  }, [initial, initialSignature]);

  if (!entity || !kind) return null;

  const submitDraft = async () => {
    if (busy) return;
    clearMessages();
    try {
      const parsed = parseValues(allTrackableFields, values);
      pendingOwnSaveRef.current = true;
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
        const patches = buildPatches(
          kind,
          allTrackableFields,
          initial.values,
          values,
          parsed,
          relevantModes,
        );
        if (portsChanged) {
          patches.push({ path: ["ports"], op: "set", value: parsePorts(ports) });
        }
        if (!patches.length) {
          pendingOwnSaveRef.current = false;
          setDiskChangedNotice(false);
          return;
        }
        await onPatchFields(entityId, patches);
      }
      setDiskChangedNotice(false);
      setSaveSuccess("Saved minimal YAML diff.");
    } catch (err) {
      pendingOwnSaveRef.current = false;
      setValidationError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    await submitDraft();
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
        {diskChangedNotice && (
          <div
            className="arction-authoring-error arction-authoring-disk-notice"
            role="status"
            data-testid="authoring-disk-changed-notice"
          >
            <div>
              {entityId} changed on disk while you have unsaved edits.
            </div>
            <div className="arction-authoring-section__quick-actions">
              <button
                type="button"
                className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
                disabled={busy}
                onClick={resetFromDisk}
              >
                Reload from Disk
              </button>
              <button
                type="button"
                className="arction-desktop-btn arction-desktop-btn--sm"
                disabled={busy}
                onClick={() => void submitDraft()}
              >
                Overwrite Disk
              </button>
            </div>
          </div>
        )}
        <Fields fields={fields} values={values} busy={busy} onChange={(key, value) => {
          pendingOwnSaveRef.current = false;
          setValues(changeValue(values, key, value, model));
          clearMessages();
        }} />
        {kind === "Node" && (
          <fieldset className="arction-ports">
            <legend>Communication ports</legend>
            {ports.map((port, index) => (
              <div key={index} className="arction-port-fields">
                <Fields fields={portFields} busy={busy} values={port} onChange={(key, value) => {
                  pendingOwnSaveRef.current = false;
                  setPorts(ports.map((p, i) => i === index ? { ...p, [key]: value } : p));
                  clearMessages();
                }} />
                <button type="button" className="arction-desktop-btn arction-desktop-btn--sm"
                  disabled={busy} onClick={() => {
                    pendingOwnSaveRef.current = false;
                    setPorts(ports.filter((_, i) => i !== index));
                    clearMessages();
                  }}>Remove port</button>
              </div>
            ))}
            <button type="button" className="arction-desktop-btn arction-desktop-btn--sm"
              disabled={busy} onClick={() => {
                pendingOwnSaveRef.current = false;
                setPorts([...ports, {}]);
                clearMessages();
              }}>Add port</button>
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
              onClick={resetFromDisk}
            >
              Revert
            </button>
          )}
        </div>
      </form>
    </section>
  );
}
