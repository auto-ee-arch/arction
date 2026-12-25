import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import type {
  ComputePartition,
  SearchableEntityKind,
  PagesModelBundle,
} from "@arction/ui";
import {
  Fields,
  assertExclusivePowerDraw,
  changeValue,
  collectRelevantModes,
  fieldsFor,
  modeGroupForKind,
  parseValues,
  rateKeys,
  trackableFieldsFor,
  type Field,
  type Values,
} from "./authoringFields";
import { findEntity } from "./entitySources";
import type { IpcFieldPatch } from "./ipc";
import { ManagePortsModal } from "./ManagePortsModal";
import {
  normalizePortValues,
  parsePorts,
  portFieldsFor,
  portsEqual,
  updatePortField,
} from "./portHelpers";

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
  const modeRemoves: IpcFieldPatch[] = [];
  if (group) {
    for (const mode of modes) {
      const modeFields = fields.filter((f) => f.path[0] === group && f.path[1] === mode);
      const filled = modeFields.filter((f) => parsed[f.key] !== undefined);
      if (group === "power_draw") {
        assertExclusivePowerDraw(fields, parsed, mode);
      }
      const clearMode = !filled.length && modeFields.some((f) => initial[f.key]);
      if (clearMode) {
        clearedModes.add(mode);
        modeRemoves.push({ path: [group, mode], op: "remove" });
      }
    }
  }
  // Emit `set` before `remove` so replacing the sole key in a nested mapping
  // (e.g., `power_draw.<mode>.power_w` <-> `current_a` or replacing the sole
  // `<mode>` entry under `power_draw`) preserves parent keys, order, and comments.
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
  patches.push(...fieldSets, ...fieldRemoves, ...modeRemoves);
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
  const [saveSyncSeq, setSaveSyncSeq] = useState(0);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [saveSuccess, setSaveSuccess] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [portsModalOpen, setPortsModalOpen] = useState(false);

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
  const allTrackableFields = useMemo(
    () => trackableFieldsFor(fields, group, relevantModes, activePowerMode),
    [fields, group, relevantModes, activePowerMode],
  );

  const fieldsDirty = allTrackableFields.some(({ key }) =>
    (values[key] ?? "") !== (initial.values[key] ?? ""));
  const portsChanged = !portsEqual(ports, initial.ports);
  const isDirty = portsChanged || fieldsDirty;
  isDirtyRef.current = isDirty;

  useEffect(() => {
    if (!isDirty && diskChangedNotice) {
      setDiskChangedNotice(false);
    }
  }, [isDirty, diskChangedNotice]);

  useEffect(() => {
    if (lastInitialSigRef.current === initialSignature && !pendingOwnSaveRef.current) return;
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
  }, [initial, initialSignature, saveSyncSeq]);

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
      setSaveSyncSeq((seq) => seq + 1);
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
                <Fields fields={portFieldsFor(port)} busy={busy} values={port} onChange={(key, value) => {
                  pendingOwnSaveRef.current = false;
                  const savedById = initial.ports.find(
                    (saved) => (saved.id ?? "").trim() !== "" && (saved.id ?? "").trim() === (port.id ?? "").trim(),
                  );
                  setPorts(ports.map((p, i) => i === index ? updatePortField(p, key, value, savedById) : p));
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
            <div className="arction-authoring-section__quick-actions">
              <button
                type="button"
                className="arction-desktop-btn arction-desktop-btn--sm"
                disabled={busy}
                onClick={() => setPortsModalOpen(true)}
              >
                Manage Ports…
              </button>
              <button type="button" className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
                disabled={busy} onClick={() => {
                  pendingOwnSaveRef.current = false;
                  setPorts([...ports, {}]);
                  clearMessages();
                }}>Add port</button>
            </div>
          </fieldset>
        )}
        {kind === "Node" && portsModalOpen && (
          <ManagePortsModal
            nodeId={entityId}
            draftPorts={ports}
            savedPorts={initial.ports}
            saveDirectly={!fieldsDirty}
            busy={busy}
            onCommit={async (nextPorts) => {
              if (!fieldsDirty) {
                if (portsEqual(nextPorts, initial.ports)) return;
                pendingOwnSaveRef.current = true;
                try {
                  await onPatchFields(entityId, [
                    { path: ["ports"], op: "set", value: parsePorts(nextPorts) },
                  ]);
                  setDiskChangedNotice(false);
                  setSaveSyncSeq((seq) => seq + 1);
                  setSaveSuccess("Saved minimal YAML diff.");
                } catch (err) {
                  pendingOwnSaveRef.current = false;
                  throw err;
                }
              } else {
                pendingOwnSaveRef.current = false;
                setPorts(nextPorts);
                clearMessages();
              }
            }}
            onClose={() => setPortsModalOpen(false)}
          />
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
