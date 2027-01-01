import type { LayoutSession } from "./BitLayoutModal";
import { packingDraft } from "./PackingFields";
import { formatBandwidthLimit, supportsV2Packing } from "@arction/ui";
import { isRouteDraftValid } from "./routePlanner";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import type {
  ComputePartition,
  DdsConfig,
  NodeDiagnostics,
  PagesModelBundle,
  SearchableEntityKind,
  ServiceEndpoint,
  SocketEndpoint,
  SomeIpConfig,
} from "@arction/ui";
import { encodeNodeDiagnostics } from "./diagnosticsHints";
import {
  Fields,
  assertExclusivePowerDraw,
  changeValue,
  collectRelevantModes,
  fieldsFor,
  modeGroupForKind,
  parseValues,
  rateKeys,
  signalMode,
  trackableFieldsFor,
  type Field,
  type Values,
} from "./authoringFields";
import { DeleteConfirmationDialog } from "./DeleteConfirmationDialog";
import { collectDeleteImpact } from "./deleteImpact";
import { encodeSlots, parseSlotRows } from "./ScheduleSlots";
import { encodeConsumers, encodeEndpoint } from "./SocketEndpoints";
import {
  encodeDdsConfig,
  encodeServiceConsumers,
  encodeServiceEndpoint,
  encodeSomeIpConfig,
} from "./ServiceBindingFields";
import { findEntity } from "./entitySources";
import type { IpcFieldPatch } from "./ipc";
import { ManagePartitionsModal } from "./ManagePartitionsModal";
import { portOccupancy } from "./linkPorts";
import { ManagePortsModal } from "./ManagePortsModal";
import {
  collectOtherEntityIds,
  parsePartitionDrafts,
  partitionsEqual,
  partitionToDraft,
} from "./partitionHelpers";
import {
  normalizePortValues,
  parsePorts,
  portsEqual,
} from "./portHelpers";
import { PowerModeTable } from "./PowerModeTable";

export interface EntityAuthoringFormProps {
  onDraftChange?: (text: string | null) => void;
  model: PagesModelBundle;
  entityId: string;
  activePowerMode: string;
  busy?: boolean;
  onOpenLayout?: (session: LayoutSession) => void;
  onPatchFields: (entityId: string, patches: IpcFieldPatch[]) => Promise<void>;
  onUpdatePartition: (
    nodeId: string,
    partition: ComputePartition,
  ) => Promise<void>;
  onSetPartitions: (
    nodeId: string,
    partitions: ComputePartition[],
  ) => Promise<void>;
  onDeleteEntity: (entityId: string) => Promise<void>;
  onJumpToYaml?: () => void;
}

const deletable = new Set<SearchableEntityKind>([
  "Team",
  "Domain",
  "LogicalFunction",
  "Interface",
  "PDU",
  "Frame",
  "ScheduleTable",
  "SocketConnection",
  "ServiceBinding",
  "Node",
  "Network",
  "Link",
  "PowerRail",
  "PowerChannel",
  "FunctionAllocation",
  "InterfaceRoute",
  "DiagnosticRoute",
]);

function asValues(item: object, version?: number, kind?: SearchableEntityKind): Values {
  const values: Values = {};
  function visit(obj: object, prefix: string) {
    for (const [key, value] of Object.entries(obj)) {
      if (value == null || key === "ports" || key === "partitions" || key === "source_span") continue;
      if (key === "mappings" || key === "data_elements") values[key] = packingDraft(value);
      else if (key === "slots" && Array.isArray(value)) values[key] = encodeSlots(value);
      else if (kind === "SocketConnection" && key === "provider" && typeof value === "object") {
        values[key] = encodeEndpoint(value as SocketEndpoint);
      } else if (kind === "SocketConnection" && key === "consumers" && Array.isArray(value)) {
        values[key] = encodeConsumers(value as SocketEndpoint[]);
      } else if (kind === "ServiceBinding" && key === "provider" && typeof value === "object") {
        values[key] = encodeServiceEndpoint(value as ServiceEndpoint);
      } else if (kind === "ServiceBinding" && key === "consumers" && Array.isArray(value)) {
        values[key] = encodeServiceConsumers(value as ServiceEndpoint[]);
      } else if (kind === "ServiceBinding" && key === "someip" && typeof value === "object") {
        values[key] = encodeSomeIpConfig(value as SomeIpConfig);
      } else if (kind === "ServiceBinding" && key === "dds" && typeof value === "object") {
        values[key] = encodeDdsConfig(value as DdsConfig);
      } else if (kind === "Node" && key === "diagnostics" && typeof value === "object") {
        values[key] = encodeNodeDiagnostics(value as NodeDiagnostics);
      }
      else if (key === "frer" || key === "redundant_paths" || key === "tsn_stream" || key === "ethernet" || key === "can_fd" || key === "slots") values[key] = JSON.stringify(value);
      else if (Array.isArray(value)) values[prefix + key] = value.join(", ");
      else if (typeof value === "object") visit(value, prefix + key + ".");
      else values[prefix + key] = String(value);
    }
  }
  visit(item, "");
  if (supportsV2Packing(version) && values.kind === "signal" && values.avg_mbps && values.peak_mbps) {
    values.signalMode = "media";
  }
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
  for (const key of ["can_fd", "ethernet"]) {
    if (initial[key] && !fields.some(f => f.key === key) &&
        (values.technology !== initial.technology || values.network !== initial.network)) {
      patches.push({path:[key], op:"remove"});
    }
  }
  if (kind === "Interface" && (values.kind !== initial.kind || signalMode(values) !== signalMode(initial))) {
    for (const key of rateKeys.filter(key => !fields.some(f => f.key === key))) {
      if (initial[key]) patches.push({ path: [key], op: "remove" });
    }
  }
  if (kind === "Interface" && values.kind === "service" && initial.data_elements) {
    patches.push({path: ["data_elements"], op: "remove"});
  }
  if (kind === "Frame" && values.network !== initial.network) {
    for (const key of ["publisher","frame_id","can_id","id_format","fd","brs","cycle_ms","send_type","transmitter"]) {
      if (initial[key] != null && !fields.some(f => f.key === key)) patches.push({path:[key],op:"remove"});
    }
  }
  if (kind === "SocketConnection" && values.protocol !== "tcp" && initial.protocol === "tcp") {
    patches.push({ path: ["tcp"], op: "remove" });
  }
  const protocolSwitchRemoves: IpcFieldPatch[] = [];
  if (kind === "ServiceBinding" && values.protocol !== initial.protocol) {
    if (values.protocol === "dds" && initial.someip) {
      protocolSwitchRemoves.push({ path: ["someip"], op: "remove" });
    }
    if (values.protocol === "someip" && initial.dds) {
      protocolSwitchRemoves.push({ path: ["dds"], op: "remove" });
    }
  }
  if (kind === "PDU" && values.length_kind !== initial.length_kind) {
    const previous = initial.length_kind === "fixed" ? "length_bytes" : "max_length_bytes";
    if (initial[previous]) patches.push({path:[previous], op:"remove"});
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
  for (const { key, path, removePath, editor } of fields) {
    if (editor === "signal_mode") continue;
    if (group && path[0] === group && clearedModes.has(path[1])) continue;
    if ((initial[key] ?? "") === (values[key] ?? "")) continue;
    const value = parsed[key];
    if (value === undefined) {
      fieldRemoves.push({ path: removePath ?? path, op: "remove" });
    } else if (editor === "slots") {
      fieldSets.push({ path, op: "set", value, mapping_rows: parseSlotRows(values[key] ?? "[]") });
    } else {
      fieldSets.push({ path, op: "set", value });
    }
  }
  patches.push(...fieldSets, ...fieldRemoves, ...protocolSwitchRemoves, ...modeRemoves);
  return patches;
}

export function EntityAuthoringForm({
  model, entityId, activePowerMode, onDraftChange, busy = false, onPatchFields, onOpenLayout,
  onUpdatePartition, onSetPartitions, onDeleteEntity, onJumpToYaml,
}: EntityAuthoringFormProps) {
  const entity = useMemo(() => findEntity(model, entityId), [model, entityId]);
  const inherited = entity?.kind === "Link" && model.inherited_link_ids?.includes(entityId);
  const initial = useMemo(() => ({
    values: entity?.kind === "DataElement"
      ? { data_elements: packingDraft([entity.item]) }
      : asValues(
          inherited ? { ...entity.item, network: null } : entity?.item ?? {},
          model.schema_version,
          entity?.kind,
        ),
    ports: entity?.kind === "Node" && "ports" in entity.item
      ? (entity.item.ports ?? []).map((p) => normalizePortValues(asValues(p)))
      : [],
    partitions: entity?.kind === "Node" && "partitions" in entity.item
      ? (entity.item.partitions ?? []).map(partitionToDraft)
      : [],
  }), [entity, inherited, model.schema_version]);
  const initialSignature = useMemo(() => JSON.stringify(initial), [initial]);

  const [draft, setDraft] = useState(initial.values);
  const values = useMemo(() => {
    if (entity?.kind === "PowerChannel") {
      return changeValue(draft, "source", draft.source, model, entity.kind);
    }
    if (entity?.kind === "FunctionAllocation" && !draft.partition) {
      return changeValue(draft, "node", draft.node, model, entity.kind);
    }
    return draft;
  }, [draft, entity, model]);
  const [ports, setPorts] = useState(initial.ports);
  const [partitions, setPartitions] = useState(initial.partitions);
  const [diskChangedNotice, setDiskChangedNotice] = useState(false);
  const [saveSyncSeq, setSaveSyncSeq] = useState(0);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [saveSuccess, setSaveSuccess] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [portsModalOpen, setPortsModalOpen] = useState(false);
  const [partitionsModalOpen, setPartitionsModalOpen] = useState(false);

  const pendingOwnSaveRef = useRef<"none" | "fields_only" | "all">("none");
  const lastInitialSigRef = useRef(initialSignature);
  const isDirtyRef = useRef(false);

  function clearMessages() {
    setValidationError(null);
    setSaveSuccess(null);
    setConfirming(false);
  }

  function resetFromDisk() {
    pendingOwnSaveRef.current = "none";
    setDraft(initial.values);
    setPorts(initial.ports);
    setPartitions(initial.partitions);
    setDiskChangedNotice(false);
    clearMessages();
  }

  const kind = entity?.kind;
  const fields = useMemo(
    () => (kind ? fieldsFor(kind, model, values, false, initial.values) : []),
    [kind, model, values, initial.values],
  );
  const group = kind ? modeGroupForKind(kind) : null;
  const relevantModes = useMemo(
    () => (group ? collectRelevantModes(group, model, activePowerMode, initial.values, values) : []),
    [group, model, activePowerMode, initial.values, values],
  );
  const allTrackableFields = useMemo(
    () => trackableFieldsFor(fields, group, relevantModes),
    [fields, group, relevantModes],
  );

  const fieldsDirty = allTrackableFields.some(({ key, editor }) =>
    editor === "signal_mode" ? signalMode(values) !== signalMode(initial.values) :
    (values[key] ?? "") !== (initial.values[key] ?? ""));
  const portsChanged = !portsEqual(ports, initial.ports);
  const partitionsChanged = !partitionsEqual(partitions, initial.partitions);
  const isDirty = portsChanged || partitionsChanged || fieldsDirty;

  useEffect(() => {
    if (!isDirty && diskChangedNotice) {
      setDiskChangedNotice(false);
    }
  }, [isDirty, diskChangedNotice]);

  useEffect(() => {
    if (
      lastInitialSigRef.current === initialSignature &&
      pendingOwnSaveRef.current === "none"
    ) {
      return;
    }
    lastInitialSigRef.current = initialSignature;
    if (pendingOwnSaveRef.current === "fields_only") {
      pendingOwnSaveRef.current = "none";
      setDraft(initial.values);
      setPorts(initial.ports);
      setDiskChangedNotice(false);
      return;
    }
    if (pendingOwnSaveRef.current === "all" || !isDirtyRef.current) {
      pendingOwnSaveRef.current = "none";
      setDraft(initial.values);
      setPorts(initial.ports);
      setPartitions(initial.partitions);
      setDiskChangedNotice(false);
      setValidationError(null);
      setConfirming(false);
      return;
    }
    // Preserve unsaved draft on external live reload; surface explicit reload/overwrite banner.
    setDiskChangedNotice(true);
  }, [initial, initialSignature, saveSyncSeq]);
  // Compare against the previous disk revision before recording this render.
  useEffect(() => { isDirtyRef.current = isDirty; }, [isDirty]);

  useEffect(() => {
    onDraftChange?.(isDirty ? JSON.stringify({ values, ports, partitions }, null, 2) : null);
  }, [isDirty, values, ports, partitions, onDraftChange]);

  const deleteImpact = useMemo(
    () => (confirming && kind ? collectDeleteImpact(model, entityId, kind) : null),
    [confirming, kind, model, entityId],
  );

  if (!entity || !kind) return null;

  const pdu = kind === "PDU" ? model.model.pdus?.find(p => p.id === entityId) : undefined;
  const invalidDraft = fields.some(f => f.error) ||
    (kind === "InterfaceRoute" && !isRouteDraftValid(model.model, values));
  const submitDraft = async () => {
    if (busy || invalidDraft) return;
    clearMessages();
    let fieldsSaved = false;
    try {
      const parsed = parseValues(allTrackableFields, values);
      if (entity.kind === "DataElement") {
        const {signal} = entity;
        const siblings = signal.data_elements ?? [];
        if (siblings.filter(e => e.id === entityId).length !== 1) {
          throw new Error(`Duplicate DataElement ID. Edit the list on Signal '${signal.id}' to resolve it.`);
        }
        const updated = (parsed.data_elements as object[] | undefined) ?? [];
        const elements = siblings.flatMap(e => e.id === entityId ? updated : [
          Object.fromEntries(Object.entries(e).filter(([, value]) => value != null)),
        ]);
        pendingOwnSaveRef.current = "all";
        await onPatchFields(signal.id, [
          elements.length
            ? { path: ["data_elements"], op: "set", value: elements }
            : { path: ["data_elements"], op: "remove" },
        ]);
      } else if (entity.kind === "ComputePartition") {
        pendingOwnSaveRef.current = "all";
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
        const parsedPartitions =
          kind === "Node" && partitionsChanged
            ? parsePartitionDrafts(
                partitions,
                collectOtherEntityIds(model, entityId),
              )
            : null;
        if (!patches.length && !parsedPartitions) {
          pendingOwnSaveRef.current = "none";
          setDiskChangedNotice(false);
          return;
        }
        if (patches.length && parsedPartitions) {
          pendingOwnSaveRef.current = "fields_only";
          await onPatchFields(entityId, patches);
          fieldsSaved = true;
          await onSetPartitions(entityId, parsedPartitions);
          pendingOwnSaveRef.current = "all";
        } else if (patches.length) {
          pendingOwnSaveRef.current = "all";
          await onPatchFields(entityId, patches);
        } else if (parsedPartitions) {
          pendingOwnSaveRef.current = "all";
          await onSetPartitions(entityId, parsedPartitions);
        }
      }
      setDiskChangedNotice(false);
      setSaveSyncSeq((seq) => seq + 1);
      setSaveSuccess("Saved minimal YAML diff.");
    } catch (err) {
      if (fieldsSaved) {
        if (pendingOwnSaveRef.current === "fields_only") {
          setSaveSyncSeq((seq) => seq + 1);
        }
      } else {
        pendingOwnSaveRef.current = "none";
      }
      setValidationError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!diskChangedNotice) await submitDraft();
  };

  async function persistModalChange(persist: () => Promise<void>) {
    pendingOwnSaveRef.current = "all";
    try {
      await persist();
      setDiskChangedNotice(false);
      setSaveSyncSeq((seq) => seq + 1);
      setSaveSuccess("Saved minimal YAML diff.");
    } catch (err) {
      pendingOwnSaveRef.current = "none";
      throw err;
    }
  }

  const commitModalChange = async (options: {
    saveDirectly: boolean;
    unchanged: boolean;
    persist: () => Promise<void>;
    stage: () => void;
  }) => {
    if (options.saveDirectly) {
      if (options.unchanged) return;
      await persistModalChange(options.persist);
    } else {
      pendingOwnSaveRef.current = "none";
      options.stage();
      clearMessages();
    }
  };

  function layoutSession(pdu: LayoutSession["pdu"]): LayoutSession {
    return {
      pdu,
      onSave: (mappings, sourceRows) => persistModalChange(() => onPatchFields(entityId, [{
        expected_pdu: pdu,
        mapping_rows: sourceRows,
        path: ["mappings"],
        op: "set",
        value: mappings.map(mapping =>
          Object.fromEntries(Object.entries(mapping).filter(([, value]) => value != null))),
      }])),
    };
  }

  return (
    <section
      className="arction-authoring-section"
      aria-label="Edit Entity Properties"
    >
      <div className="arction-authoring-section__head">
        <h4>Edit {kind}</h4>
        <div className="arction-authoring-section__quick-actions">
          {pdu && onOpenLayout && (
            <button type="button" className="arction-desktop-btn arction-desktop-btn--sm"
              disabled={busy || isDirty} title={isDirty ? "Save or reset property changes first" : undefined}
              onClick={() => onOpenLayout(layoutSession(pdu))}>
              Bit Layout…
            </button>
          )}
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

      {confirming && deleteImpact && (
        <DeleteConfirmationDialog
          entityId={entityId}
          impact={deleteImpact}
          busy={busy}
          onConfirm={() => void onDeleteEntity(entityId)}
          onCancel={() => setConfirming(false)}
        />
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
        <Fields fields={fields} values={values} busy={busy} model={model} kind={entity.kind} onChange={(key, value) => {
          pendingOwnSaveRef.current = "none";
          setDraft(changeValue(values, key, value, model, entity.kind));
          clearMessages();
        }} />
        {group && (
          <PowerModeTable
            group={group}
            modes={relevantModes}
            activePowerMode={activePowerMode}
            values={values}
            busy={busy}
            onChangeValues={(updates) => {
              pendingOwnSaveRef.current = "none";
              setDraft((prev) => ({ ...prev, ...updates }));
              clearMessages();
            }}
          />
        )}
        {kind === "Node" && (
          <fieldset className="arction-subitems">
            <legend>ComputePartitions</legend>
            {partitions.length === 0 ? (
              <div className="arction-muted arction-partitions-summary">
                No partitions (single compute pool)
              </div>
            ) : (
              <ul className="arction-partitions-summary-list">
                {partitions.map((part, idx) => (
                  <li key={part.id || idx} className="arction-mono">
                    {part.name || part.id} ({part.id})
                  </li>
                ))}
              </ul>
            )}
            <div className="arction-authoring-section__quick-actions">
              <button
                type="button"
                className="arction-desktop-btn arction-desktop-btn--sm"
                disabled={busy}
                onClick={() => setPartitionsModalOpen(true)}
              >
                Manage Partitions…
              </button>
            </div>
          </fieldset>
        )}
        {kind === "Node" && partitionsModalOpen && (
          <ManagePartitionsModal
            model={model}
            nodeId={entityId}
            draftPartitions={partitions}
            saveDirectly={!fieldsDirty && !portsChanged}
            busy={busy}
            onCommit={(nextPartitions) =>
              commitModalChange({
                saveDirectly: !fieldsDirty && !portsChanged,
                unchanged: partitionsEqual(nextPartitions, initial.partitions),
                persist: async () => {
                  const parsed = parsePartitionDrafts(
                    nextPartitions,
                    collectOtherEntityIds(model, entityId),
                  );
                  await onSetPartitions(entityId, parsed);
                },
                stage: () => setPartitions(nextPartitions),
              })
            }
            onClose={() => setPartitionsModalOpen(false)}
          />
        )}
        {kind === "Node" && (
          <fieldset className="arction-subitems">
            <legend>Communication ports</legend>
            <div className="arction-authoring-section__quick-actions">
              <button
                type="button"
                className="arction-desktop-btn arction-desktop-btn--sm"
                disabled={busy}
                onClick={() => setPortsModalOpen(true)}
              >
                Manage Ports…
              </button>
            </div>
            <ul className="arction-port-summary">
              {ports.map(port => (
                <li key={port.id}>
                  <strong>{port.id}</strong> · {port.phy || "—"} · {port.max_bandwidth_mbps ? formatBandwidthLimit(Number(port.max_bandwidth_mbps)) : "—"}
                  <span className="arction-muted"> [{portOccupancy(model, entityId, port.id)}]</span>
                </li>
              ))}
            </ul>
          </fieldset>
        )}
        {kind === "Node" && portsModalOpen && (
          <ManagePortsModal
            model={model}
            nodeId={entityId}
            draftPorts={ports}
            savedPorts={initial.ports}
            saveDirectly={!fieldsDirty && !partitionsChanged}
            busy={busy}
            onCommit={(nextPorts) =>
              commitModalChange({
                saveDirectly: !fieldsDirty && !partitionsChanged,
                unchanged: portsEqual(nextPorts, initial.ports),
                persist: () =>
                  onPatchFields(entityId, [
                    { path: ["ports"], op: "set", value: parsePorts(nextPorts) },
                  ]),
                stage: () => setPorts(nextPorts),
              })
            }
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
            disabled={busy || diskChangedNotice || !isDirty || invalidDraft}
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
