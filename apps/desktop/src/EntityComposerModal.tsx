import { defaultInterface, isRouteDraftValid, prefillRoute } from "./routePlanner";
import { useMemo, useRef, useState, type FormEvent } from "react";
import {
  busProtocol,
  isEthernetNetwork,
  isFrameBusNetwork,
  isLinBusNetwork,
  resolveActivePowerMode,
  type EntityKind,
  type PagesModelBundle,
} from "@arction/ui";
import { encodeConsumers, encodeEndpoint } from "./SocketEndpoints";
import {
  encodeDdsConfig,
  encodeServiceConsumers,
  encodeServiceEndpoint,
  encodeSomeIpConfig,
} from "./ServiceBindingFields";
import {
  buildEntityPayload,
  changeValue,
  collectRelevantModes,
  Fields,
  fieldsFor,
  modeGroupForKind,
  trackableFieldsFor,
  type Values,
} from "./authoringFields";
import { collectEntityIds } from "./entitySources";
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
  pdu: { prefix: "pdu", kind: "PDU", label: "PDU" },
  frame: { prefix: "frame", kind: "Frame", label: "Frame" },
  schedule_table: { prefix: "schedule", kind: "ScheduleTable", label: "ScheduleTable" },
  socket_connection: { prefix: "sock", kind: "SocketConnection", label: "SocketConnection" },
  service_binding: { prefix: "sb", kind: "ServiceBinding", label: "ServiceBinding" },
  interface: { prefix: "if", kind: "Interface", label: "Interface" },
  link: { prefix: "link", kind: "Link", label: "Link" },
  power_channel: { prefix: "ch", kind: "PowerChannel", label: "PowerChannel" },
  function_allocation: { prefix: "alloc", kind: "FunctionAllocation", label: "Allocation" },
  interface_route: { prefix: "route", kind: "InterfaceRoute", label: "InterfaceRoute" },
  diagnostic_route: { prefix: "droute", kind: "DiagnosticRoute", label: "DiagnosticRoute" },
} as const;

export type EntityDraftKind = keyof typeof creatableEntities;

const wideComposerKinds = new Set<EntityDraftKind>([
  "service_binding",
  "socket_connection",
  "pdu",
  "frame",
  "schedule_table",
]);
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
  const existingIds = collectEntityIds(bundle);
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
    case "schedule_table":
      return {id,name:"",network:m.networks.find(isLinBusNetwork)?.id ?? "",slots:"[]"};
    case "socket_connection": {
      const eth = m.networks.find(isEthernetNetwork);
      const vlan = eth?.ethernet?.vlans[0]?.id;
      const pdu = m.pdus?.[0];
      const providerNode = m.nodes[0]?.id ?? "";
      const consumerNode = m.nodes.find((n) => n.id !== providerNode)?.id ?? providerNode;
      return {
        id,
        name: "",
        protocol: "udp",
        network: eth?.id ?? "",
        vlan_id: vlan != null ? String(vlan) : "",
        pdus: pdu?.id ?? "",
        provider: encodeEndpoint({ node: providerNode, ip: "", l4_port: "dynamic" }),
        consumers: encodeConsumers([{ node: consumerNode, ip: "", l4_port: 5000 }]),
      };
    }
    case "service_binding": {
      const eth = m.networks.find(isEthernetNetwork);
      const vlan = eth?.ethernet?.vlans[0]?.id;
      const boundIfaces = new Set((m.service_bindings ?? []).map((sb) => sb.interface));
      const serviceIface =
        m.interfaces.find((i) => i.kind === "service" && !boundIfaces.has(i.id)) ??
        m.interfaces.find((i) => i.kind === "service");
      const providerNode = m.nodes[0]?.id ?? "";
      const consumerNode = m.nodes.find((n) => n.id !== providerNode)?.id ?? providerNode;
      return {
        id,
        name: "",
        interface: serviceIface?.id ?? "",
        protocol: "someip",
        network: eth?.id ?? "",
        vlan_id: serviceIface?.vlan_id != null ? String(serviceIface.vlan_id) : vlan != null ? String(vlan) : "",
        provider: encodeServiceEndpoint({
          node: providerNode,
          ip: "",
          l4_port: 30510,
          l4_protocol: "udp",
        }),
        consumers: encodeServiceConsumers([
          { node: consumerNode, ip: "", l4_port: "dynamic", l4_protocol: "udp" },
        ]),
        someip: encodeSomeIpConfig(null),
        dds: encodeDdsConfig(null),
      };
    }
    case "frame": {
      const pdu = m.pdus?.find(p => p.length_kind === "fixed");
      const bus = m.networks.find(isFrameBusNetwork);
      const fd = String(busProtocol(bus) === "can_fd");
      return {id, name: "", network: bus?.id ?? "", pdu: pdu?.id ?? "", length_bytes: String(pdu?.length_bytes ?? 8),
        can_id:"", id_format:"standard", fd, brs:fd, send_type:"cyclic", cycle_ms:"10",
        publisher:m.nodes[0]?.id ?? "", transmitter:m.nodes[0]?.id ?? ""};
    }
    case "pdu":
      return {id, name: "", length_kind: "fixed", length_bytes: "8"};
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
      const iface = m.interfaces.find(i => i.id === sourceId) ?? defaultInterface(bundle);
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
        ...prefillRoute(m, iface?.id ?? ""),
        domain: iface?.domain ?? domain,
      };
    }
    case "diagnostic_route": {
      const tester =
        m.nodes.find((n) => n.id === sourceId) ??
        m.nodes.find((n) => n.diagnostics?.role === "tester") ??
        m.nodes[0];
      const diagTarget =
        m.nodes.find((n) => n.id === targetId) ??
        m.nodes.find(
          (n) =>
            n.id !== tester?.id &&
            n.diagnostics != null &&
            n.diagnostics.role !== "tester",
        ) ??
        m.nodes.find((n) => n.id !== tester?.id);
      const targetSuffix = diagTarget
        ? diagTarget.id
            .toLowerCase()
            .replace(/^node-/, "")
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/^-+|-+$/g, "")
        : null;
      return {
        id: nextUniqueEntityId("droute", targetSuffix, existingIds),
        tester: tester?.id ?? "",
        target: diagTarget?.id ?? "",
        path: "",
        domain: "",
        owner: "",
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
    if ((baseline.id ?? "") !== (values.id ?? "")) {
      return true;
    }
    for (const spec of allFields) {
      if (spec.editor === "signal_mode") continue;
      if ((baseline[spec.key] ?? "") !== (values[spec.key] ?? "")) {
        return true;
      }
    }
    return false;
  }, [allFields, values]);

  const closeGuard = useModalCloseGuard({ isDirty, busy, onClose });

  const invalidDraft = fields.some(f => f.error) ||
    (seed.kind === "interface_route" && !isRouteDraftValid(model.model, values));
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || invalidDraft) return;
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
      <div
        className={
          wideComposerKinds.has(seed.kind)
            ? "arction-modal arction-composer-modal arction-composer-modal--wide"
            : "arction-modal arction-composer-modal"
        }
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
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
            busy={busy} model={model} kind={entityMeta.kind} values={values} onChange={(key, value) => {
              let next = changeValue(values, key, value, model, entityMeta.kind);
              if (key === "technology") next.topology = "";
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
            <button type="submit" className="arction-desktop-btn" disabled={busy || invalidDraft}>Create</button>
            <button type="button" className="arction-desktop-btn arction-desktop-btn--secondary"
              disabled={busy} onClick={closeGuard.requestClose}>Cancel</button>
          </div>
        </form>
      </div>
    </div>
  );
}
