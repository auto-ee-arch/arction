import {
  resolvePortId,
  type ArctionViewId,
  type CanvasConnectRequest,
  type PagesModelBundle,
} from "@arction/ui";
import type {
  EntityDraftKind,
  EntityDraftSeed,
  RelationDraftKind,
} from "./EntityComposerModal";

export const relationByView: Record<
  Exclude<ArctionViewId, "matrix" | "comparison">,
  { label: string; kind: RelationDraftKind }
> = {
  logical: { label: "+ Add Interface", kind: "interface" },
  communication: { label: "+ Add Link", kind: "link" },
  power: { label: "+ Add PowerChannel", kind: "power_channel" },
  allocation: { label: "+ Add Allocation", kind: "function_allocation" },
};

export const createActionsByView: Record<
  ArctionViewId,
  Array<{ label: string; kind: EntityDraftKind }>
> = {
  matrix: [
    { label: "+ Add Frame", kind: "frame" },
    { label: "+ Add ScheduleTable", kind: "schedule_table" },
    { label: "+ Add SocketConnection", kind: "socket_connection" },
    { label: "+ Add ServiceBinding", kind: "service_binding" },
    { label: "+ Add DiagnosticRoute", kind: "diagnostic_route" },
  ],
  logical: [
    { label: "+ Add LogicalFunction", kind: "logical_function" },
    { label: "+ Add Interface", kind: "interface" },
  ],
  communication: [
    { label: "+ Add Node", kind: "node" },
    { label: "+ Add Network", kind: "network" },
    { label: "+ Add PDU", kind: "pdu" },
    { label: "+ Add Link", kind: "link" },
  ],
  power: [
    { label: "+ Add PowerRail", kind: "power_rail" },
    { label: "+ Add PowerChannel", kind: "power_channel" },
  ],
  allocation: [
    { label: "+ Add Allocation", kind: "function_allocation" },
    { label: "+ Add InterfaceRoute", kind: "interface_route" },
  ],
  comparison: [],
};

export function resolveCanvasConnectDraft(
  model: PagesModelBundle,
  req: CanvasConnectRequest,
): EntityDraftSeed | null {
  if (req.view === "matrix" || req.view === "comparison") return null;
  const { kind } = relationByView[req.view];
  let { sourceId, targetId, sourceHandle, targetHandle } = req;

  if (kind === "link" && model.model.networks.some((net) => net.id === sourceId)) {
    [sourceId, targetId] = [targetId, sourceId];
    [sourceHandle, targetHandle] = [targetHandle, sourceHandle];
  }

  const nodeExists = (id: string) =>
    model.model.nodes.some((node) => node.id === id);

  if (kind === "link" && !nodeExists(sourceId)) {
    return null;
  }
  if (
    kind === "power_channel" &&
    (!nodeExists(targetId) ||
      !(
        nodeExists(sourceId) ||
        model.model.power_rails.some((r) => r.id === sourceId)
      ))
  ) {
    return null;
  }
  if (
    kind === "function_allocation" &&
    !model.model.nodes.some(
      (node) =>
        node.id === targetId ||
        node.partitions.some((part) => part.id === targetId),
    )
  ) {
    return null;
  }

  return {
    kind,
    sourceId,
    targetId,
    sourcePort: resolvePortId(model, sourceId, sourceHandle),
    targetPort: resolvePortId(model, targetId, targetHandle),
  };
}
