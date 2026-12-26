import { useMemo, useRef, useState, type FormEvent } from "react";
import {
  resolveActivePowerMode,
  type EntityKind,
  type PagesModelBundle,
} from "@arction/ui";
import {
  buildEntityPayload,
  changeValue,
  collectRelevantModes,
  Fields,
  fieldsFor,
  modeGroupForKind,
  signalMode,
  trackableFieldsFor,
  type Values,
} from "./authoringFields";
import { allEntityLists } from "./entitySources";
import { withLinkBandwidth } from "./linkPorts";
import { ModalDiscardConfirm, useModalCloseGuard } from "./modalGuard";
import { defaultPartitionId } from "./partitionHelpers";
import { PowerModeTable } from "./PowerModeTable";

const creatableEntities = {
  team: { prefix: "team", kind: "Team", label: "Team" },
  domain: { prefix: "domain", kind: "Domain", label: "Domain" },
  node: { prefix: "node", kind: "Node", label: "Node" },
  network: { prefix: "net", kind: "Network", label: "Network" },
  power_rail: { prefix: "rail", kind: "PowerRail", label: "PowerRail" },
  logical_function: { prefix: "fn", kind: "LogicalFunction", label: "LogicalFunction" },
  interface: { prefix: "if", kind: "Interface", label: "Interface" },
  link: { prefix: "link", kind: "Link", label: "Link" },
  power_channel: { prefix: "ch", kind: "PowerChannel", label: "PowerChannel" },
  function_allocation: { prefix: "alloc", kind: "FunctionAllocation", label: "Allocation" },
  interface_route: { prefix: "route", kind: "InterfaceRoute", label: "InterfaceRoute" },
} as const;

export type EntityDraftKind = keyof typeof creatableEntities;
export type RelationDraftKind =
  | "interface"
  | "link"
  | "power_channel"
  | "function_allocation";

export interface EntityDraftSeed {
  kind: EntityDraftKind;
  sourceId?: string;
  targetId?: string;
  sourcePort?: string;
  targetPort?: string;
}

export interface EntityComposerModalProps {
  model: PagesModelBundle;
  seed: EntityDraftSeed;
  activePowerMode?: string;
  busy?: boolean;
  onCreate: (kind: EntityKind, data: Record<string, unknown>) => Promise<void>;
  onClose: () => void;
}

function collectAllEntityIds(bundle: PagesModelBundle): Set<string> {
  const ids = new Set<string>();
  for (const { items } of allEntityLists(bundle)) {
    for (const item of items) {
      ids.add(item.id);
    }
  }
  for (const node of bundle.model.nodes) {
    for (const part of node.partitions) {
      ids.add(part.id);
    }
  }
  return ids;
}

export function nextUniqueEntityId(
  prefix: string,
  suffix: string | null,
  existingIds: ReadonlySet<string>,
): string {
  const cleanSuffix = suffix?.trim() ?? "";
  if (cleanSuffix) {
    const base = `${prefix}-${cleanSuffix}`;
    if (!existingIds.has(base)) return base;
    let n = 2;
    while (existingIds.has(`${base}-${n}`)) {
      n += 1;
    }
    return `${base}-${n}`;
  }
  let n = 1;
  while (existingIds.has(`${prefix}-${n}`)) {
    n += 1;
  }
  return `${prefix}-${n}`;
}

function initialValues(bundle: PagesModelBundle, seed: EntityDraftSeed): Values {
  const m = bundle.model;
  const existingIds = collectAllEntityIds(bundle);
  const { kind, sourceId, targetId } = seed;
  const suffix = [sourceId, targetId]
    .filter(Boolean)
    .map((id) =>
      id!
        .toLowerCase()
        .replace(/^(fn-|node-|net-|rail-|ch-|part-)/, "")
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, ""),
    )
    .filter(Boolean)
    .join("-");
  const id = nextUniqueEntityId(
    creatableEntities[kind].prefix,
    suffix || null,
    existingIds,
  );
  const domain = m.domains[0]?.id ?? "";
  const team = m.teams[0]?.id ?? "";
  const selectedFunction = m.functions.find(item => item.id === sourceId);
  const fn = selectedFunction ?? m.functions[0];
  const target = m.nodes.find(n => n.id === targetId);
  switch (kind) {
    case "team":
      return { id, name: "", github_team: "" };
    case "domain":
      return { id, name: "", default_owner: team };
    case "node":
      return { id, name: "", kind: "ecu", domain, voltage_v: "12" };
    case "network":
      return { id, name: "", technology: "can_fd", domain };
    case "power_rail":
      return { id, name: "", voltage_v: "12", domain };
    case "logical_function":
      return { id, name: "", domain };
    case "link":
      return withLinkBandwidth(bundle, {
        id, name: id, domain, from_node: sourceId ?? m.nodes[0]?.id ?? "",
        from_port: seed.sourcePort ?? "", to_node: target?.id ?? "", to_port: seed.targetPort ?? "",
        network: m.networks.find(n => n.id === targetId)?.id ?? "",
      });
    case "interface":
      return { id, domain: fn?.domain ?? domain, kind: "service", producer: fn?.id ?? "",
        consumers: targetId ?? m.functions[1]?.id ?? "" };
    case "power_channel": {
      const source = sourceId ?? m.power_rails[0]?.id ?? m.nodes[0]?.id ?? "";
      const targets = targetId !== source ? targetId ?? m.nodes.find(n => n.id !== source)?.id : "";
      return { id, domain, source, targets: targets ?? "" };
    }
    case "function_allocation": {
      const host = m.nodes.find(n => n.partitions.some(p => p.id === targetId));
      const allocated = new Set(m.function_allocations.map(a => a.function));
      const candidate = selectedFunction ?? m.functions.find(f => !allocated.has(f.id)) ?? fn;
      const node = host ?? target ?? m.nodes[0];
      return { id, domain: candidate?.domain ?? domain, function: candidate?.id ?? "",
        node: node?.id ?? "", partition: host ? targetId! : defaultPartitionId(node) };
    }
    case "interface_route": {
      const ambiguousIds = new Set(
        bundle.diagnostics
          .filter((d) => d.code === "ambiguous_network_path" && d.entity_id)
          .map((d) => d.entity_id!),
      );
      const routedIds = new Set(m.interface_routes.map((r) => r.interface));
      const iface =
        m.interfaces.find((i) => i.id === sourceId) ??
        m.interfaces.find((i) => ambiguousIds.has(i.id)) ??
        m.interfaces.find((i) => !routedIds.has(i.id)) ??
        m.interfaces[0];
      const ifaceSuffix = iface
        ? iface.id
            .toLowerCase()
            .replace(/^if-/, "")
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/^-+|-+$/g, "")
        : null;
      return {
        id: nextUniqueEntityId("route", ifaceSuffix, existingIds),
        interface: iface?.id ?? "",
        path: "",
        domain: iface?.domain ?? domain,
      };
    }
  }
}

export function EntityComposerModal({
  model,
  seed,
  activePowerMode,
  busy = false,
  onCreate,
  onClose,
}: EntityComposerModalProps) {
  const initialSnapshotRef = useRef<Values | null>(null);
  if (initialSnapshotRef.current === null) {
    initialSnapshotRef.current = initialValues(model, seed);
  }
  const [values, setValues] = useState<Values>(() => ({
    ...initialSnapshotRef.current!,
  }));
  const [nameManuallyEdited, setNameManuallyEdited] = useState(
    () => seed.kind !== "link",
  );
  const [error, setError] = useState<string | null>(null);
  const entityMeta = creatableEntities[seed.kind];
  const mode = resolveActivePowerMode(model, activePowerMode);
  const fields = fieldsFor(entityMeta.kind, model, values, true);
  const group = modeGroupForKind(entityMeta.kind);
  const relevantModes = useMemo(
    () =>
      group ? collectRelevantModes(group, model, mode, {}, values) : [],
    [group, model, mode, values],
  );
  const allFields = useMemo(
    () => trackableFieldsFor(fields, group, relevantModes),
    [fields, group, relevantModes],
  );
  const title = `Create ${entityMeta.label}`;

  const isDirty = useMemo(() => {
    const baseline = initialSnapshotRef.current!;
    if (
      seed.kind === "interface" &&
      values.kind === "signal" &&
      baseline.kind === "signal" &&
      signalMode(values) !== signalMode(baseline)
    ) {
      return true;
    }
    const keys = new Set([...Object.keys(baseline), ...Object.keys(values)]);
    for (const key of keys) {
      if (key === "bandwidthMode" || key === "signalMode") continue;
      if ((baseline[key] ?? "") !== (values[key] ?? "")) {
        return true;
      }
    }
    return false;
  }, [seed.kind, values]);

  const closeGuard = useModalCloseGuard({ isDirty, busy, onClose });

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    try {
      const id = values.id.trim();
      if (!id) throw new Error("'ID' is required.");
      await onCreate(seed.kind, { id, ...buildEntityPayload(allFields, values) });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <div className="arction-modal-backdrop" role="presentation">
      <div className="arction-modal" role="dialog" aria-modal="true" aria-label={title}>
        <div className="arction-modal__header">
          <h3>{title}</h3>
          <button type="button" className="arction-inspector__close" aria-label="Close modal"
            disabled={busy} onClick={closeGuard.requestClose}>×</button>
        </div>
        <ModalDiscardConfirm
          open={closeGuard.confirmDiscardOpen}
          busy={busy}
          onDiscard={closeGuard.confirmDiscard}
          onKeepEditing={closeGuard.cancelDiscard}
        />
        <form className="arction-authoring-form" onSubmit={submit} noValidate>
          <Fields fields={[{ key: "id", label: "ID", yamlKey: "id", path: ["id"], type: "text", required: true }, ...fields]}
            busy={busy} model={model} values={values} onChange={(key, value) => {
              let next = changeValue(values, key, value, model);
              if (seed.kind === "link") {
                if (key === "id" && !nameManuallyEdited) {
                  next = { ...next, name: value };
                } else if (key === "name") {
                  setNameManuallyEdited(value !== next.id);
                }
              }
              setValues(next);
              setError(null);
            }} />
          {group && (
            <PowerModeTable
              group={group}
              modes={relevantModes}
              activePowerMode={mode}
              values={values}
              busy={busy}
              onChangeValues={(updates) => {
                setValues((prev) => ({ ...prev, ...updates }));
                setError(null);
              }}
            />
          )}
          {error && <div className="arction-authoring-error" role="alert">{error}</div>}
          <div className="arction-authoring-form__actions">
            <button type="submit" className="arction-desktop-btn" disabled={busy}>Create</button>
            <button type="button" className="arction-desktop-btn arction-desktop-btn--secondary"
              disabled={busy} onClick={closeGuard.requestClose}>Cancel</button>
          </div>
        </form>
      </div>
    </div>
  );
}
