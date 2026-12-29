import { useState } from "react";
import {
  supportsV2Packing,
  type ArctionViewId,
  type PagesModelBundle,
  type UnpackedInterface,
} from "@arction/ui";
import type { EntityDraftKind } from "./EntityComposerModal";

const STORAGE_PREFIX = "arction:setup-guide:dismissed:";
const INITIALIZED_PREFIX = "arction:setup-guide:initialized:";

export function isSetupGuideDismissed(projectPath: string): boolean {
  try {
    return window.localStorage.getItem(`${STORAGE_PREFIX}${projectPath}`) === "true";
  } catch {
    return false;
  }
}

export function setSetupGuideDismissed(projectPath: string, dismissed: boolean): void {
  try {
    const key = `${STORAGE_PREFIX}${projectPath}`;
    if (dismissed) {
      window.localStorage.setItem(key, "true");
    } else {
      window.localStorage.removeItem(key);
    }
  } catch {
    // Ignore storage unavailability in restricted environments.
  }
}

export function markProjectInitialized(projectPath: string): void {
  try {
    window.localStorage.setItem(`${INITIALIZED_PREFIX}${projectPath}`, "true");
    window.localStorage.removeItem(`${STORAGE_PREFIX}${projectPath}`);
  } catch {
    // Ignore storage unavailability in restricted environments.
  }
}

export function shouldAutoOpenSetupGuide(
  projectPath: string,
  bundle: PagesModelBundle,
): boolean {
  try {
    const wasInitialized =
      window.localStorage.getItem(`${INITIALIZED_PREFIX}${projectPath}`) === "true";
    return (
      wasInitialized &&
      !isSetupGuideDismissed(projectPath) &&
      !isSetupComplete(bundle)
    );
  } catch {
    return false;
  }
}

export interface SetupMilestone {
  id:
    | "governance"
    | "nodes"
    | "communication"
    | "power"
    | "logical"
    | "allocations"
    | "packing"
    | "validation";
  stepNumber: number;
  title: string;
  summary: string;
  done: boolean;
  targetView?: ArctionViewId;
  primaryKind?: EntityDraftKind;
  quickActions?: ReadonlyArray<{ label: string; kind: EntityDraftKind }>;
}

function unattachedNetworks({ model }: PagesModelBundle) {
  const attached = new Set(model.links.map(link => link.network));
  return model.networks.filter(net => !attached.has(net.id));
}

function crossNodeInterfaces({ model }: PagesModelBundle) {
  const fnToNode = new Map<string, string>();
  for (const alloc of model.function_allocations) {
    if (!fnToNode.has(alloc.function)) {
      fnToNode.set(alloc.function, alloc.node);
    }
  }
  return model.interfaces.filter(iface => {
    const pNode = iface.producer ? fnToNode.get(iface.producer) : undefined;
    if (!pNode) return false;
    return iface.consumers.some(c => {
      const cNode = fnToNode.get(c);
      return cNode !== undefined && cNode !== pNode;
    });
  });
}

function isBusTechnology(tech?: string | null): boolean {
  const lower = (tech ?? "").trim().toLowerCase();
  return lower === "can" || lower === "can_fd" || lower === "canfd" || lower === "can-fd" || lower === "lin";
}

function isEthTechnology(tech?: string | null): boolean {
  const lower = (tech ?? "").trim().toLowerCase();
  return lower.includes("ethernet") || lower === "eth";
}

export function unpackedCrossNodeInterfaces(bundle: PagesModelBundle): UnpackedInterface[] {
  if (!supportsV2Packing(bundle.schema_version)) {
    return [];
  }
  if (bundle.unpacked_interfaces !== undefined) {
    return bundle.unpacked_interfaces;
  }

  const m = bundle.model;
  const pdus = m.pdus ?? [];
  const frames = m.frames ?? [];
  const sockets = m.socket_connections ?? [];
  const bindings = m.service_bindings ?? [];

  const mappedElements = new Set<string>();
  const pdusByInterface = new Map<string, Set<string>>();
  const elementToInterface = new Map<string, string>();
  for (const iface of m.interfaces) {
    for (const de of iface.data_elements ?? []) {
      elementToInterface.set(de.id, iface.id);
    }
  }
  for (const pdu of pdus) {
    for (const mapping of pdu.mappings) {
      if (mapping.element) {
        mappedElements.add(mapping.element);
        const ownerIface = elementToInterface.get(mapping.element);
        if (ownerIface) {
          let set = pdusByInterface.get(ownerIface);
          if (!set) {
            set = new Set();
            pdusByInterface.set(ownerIface, set);
          }
          set.add(pdu.id);
        }
      } else if (mapping.interface) {
        let set = pdusByInterface.get(mapping.interface);
        if (!set) {
          set = new Set();
          pdusByInterface.set(mapping.interface, set);
        }
        set.add(pdu.id);
      }
    }
  }

  const framedSegments = new Set(frames.map(f => `${f.pdu}:${f.network}`));
  const boundServices = new Set(bindings.map(sb => sb.interface));
  const busNetworks = new Set(
    m.networks
      .filter(n => (n.topology ?? "bus") === "bus" && isBusTechnology(n.technology))
      .map(n => n.id),
  );
  const ethNetworks = new Set(
    m.networks.filter(n => isEthTechnology(n.technology)).map(n => n.id),
  );
  const ethLinks = new Set(
    m.links
      .filter(l => (l.network ? ethNetworks.has(l.network) : Boolean(l.ethernet)))
      .map(l => l.id),
  );
  const socketsByPdu = new Map<string, typeof sockets>();
  for (const sc of sockets) {
    for (const pduId of sc.pdus) {
      const list = socketsByPdu.get(pduId) ?? [];
      list.push(sc);
      socketsByPdu.set(pduId, list);
    }
  }

  const result: UnpackedInterface[] = [];
  for (const iface of crossNodeInterfaces(bundle)) {
    const reasons: string[] = [];
    if (iface.kind === "service") {
      if (!boundServices.has(iface.id)) {
        reasons.push("missing ServiceBinding");
      }
    } else {
      const elements = iface.data_elements ?? [];
      const ifacePdus = pdusByInterface.get(iface.id) ?? new Set<string>();
      if (elements.length > 0) {
        const unmapped = elements.filter(de => !mappedElements.has(de.id)).map(de => de.id);
        if (unmapped.length > 0) {
          reasons.push(`unmapped DataElement(s): ${unmapped.join(", ")}`);
        }
      } else if (ifacePdus.size === 0) {
        reasons.push("not mapped to any PDU");
      }
      const route = bundle.budgets.network.routes[iface.id];
      if (route && route.kind !== "unrouted" && ifacePdus.size > 0) {
        const hasEthSegment = route.traversed_links.some(id => ethLinks.has(id));
        for (const pduId of ifacePdus) {
          for (const netId of route.traversed_networks) {
            if (busNetworks.has(netId) && !framedSegments.has(`${pduId}:${netId}`)) {
              reasons.push(`PDU '${pduId}' is missing a Frame on bus Network '${netId}'`);
            }
          }
          if (hasEthSegment) {
            const pduSockets = (socketsByPdu.get(pduId) ?? []).filter(
              sc => !sc.network || route.traversed_networks.includes(sc.network),
            );
            if (pduSockets.length === 0) {
              reasons.push(`PDU '${pduId}' is missing a SocketConnection on Ethernet segment`);
            }
          }
        }
      }
    }
    if (reasons.length > 0) {
      result.push({ interface_id: iface.id, name: iface.name, reasons });
    }
  }
  return result;
}

export function computeSetupMilestones(bundle: PagesModelBundle): SetupMilestone[] {
  const m = bundle.model;
  const hasModelEntities =
    m.nodes.length > 0 ||
    m.networks.length > 0 ||
    m.links.length > 0 ||
    m.power_rails.length > 0 ||
    m.power_channels.length > 0 ||
    m.functions.length > 0 ||
    m.interfaces.length > 0 ||
    m.function_allocations.length > 0 ||
    m.interface_routes.length > 0;
  const zeroErrors =
    hasModelEntities && bundle.summary.errors === 0 && bundle.status !== "error";
  const needsNodeOrNetworkForLink =
    m.nodes.length === 0 || (m.nodes.length < 2 && m.networks.length === 0);
  const v2 = supportsV2Packing(bundle.schema_version);
  const crossNodeCount = crossNodeInterfaces(bundle).length;
  const unpacked = unpackedCrossNodeInterfaces(bundle);

  const milestones: SetupMilestone[] = [
    {
      id: "governance",
      stepNumber: 1,
      title: "Governance",
      summary: `${m.teams.length} Teams · ${m.domains.length} Domains`,
      done: m.teams.length > 0 && m.domains.length > 0,
      primaryKind: m.teams.length === 0 ? "team" : "domain",
      quickActions: [
        { label: "+ Team", kind: "team" },
        { label: "+ Domain", kind: "domain" },
      ],
    },
    {
      id: "nodes",
      stepNumber: 2,
      title: "Physical Nodes",
      summary: `${m.nodes.length} Nodes`,
      done: m.nodes.length > 0,
      targetView: "communication",
      primaryKind: "node",
    },
    {
      id: "communication",
      stepNumber: 3,
      title: "Communication",
      summary: needsNodeOrNetworkForLink
        ? m.nodes.length === 0
          ? `${m.links.length} Links · Add Nodes first`
          : `${m.links.length} Links · Add 2nd Node or Network`
        : `${m.links.length} Links · ${m.networks.length} Networks`,
      done: m.links.length > 0 && !unattachedNetworks(bundle).length,
      targetView: "communication",
      primaryKind: needsNodeOrNetworkForLink ? "node" : "link",
      quickActions: needsNodeOrNetworkForLink
        ? [
            { label: "+ Node", kind: "node" },
            { label: "+ Network", kind: "network" },
          ]
        : [
            { label: "+ Link", kind: "link" },
            { label: "+ Network", kind: "network" },
          ],
    },
    {
      id: "power",
      stepNumber: 4,
      title: "Power",
      summary: `${m.power_rails.length} Rails · ${m.power_channels.length} Channels`,
      done: m.power_rails.length > 0 && m.power_channels.length > 0,
      targetView: "power",
      primaryKind: m.power_rails.length === 0 ? "power_rail" : "power_channel",
      quickActions: [
        { label: "+ Rail", kind: "power_rail" },
        { label: "+ Channel", kind: "power_channel" },
      ],
    },
    {
      id: "logical",
      stepNumber: 5,
      title: "Logical",
      summary: `${m.functions.length} Functions · ${m.interfaces.length} Interfaces`,
      done: m.functions.length > 0 && m.interfaces.length > 0,
      targetView: "logical",
      primaryKind: m.functions.length < 2 ? "logical_function" : "interface",
      quickActions: [
        { label: "+ LogicalFunction", kind: "logical_function" },
        { label: "+ Interface", kind: "interface" },
      ],
    },
    {
      id: "allocations",
      stepNumber: 6,
      title: "Allocations",
      summary: `${m.function_allocations.length} Allocations`,
      done: m.function_allocations.length > 0,
      targetView: "allocation",
      primaryKind: "function_allocation",
    },
  ];

  if (v2) {
    const packedCount = Math.max(0, crossNodeCount - unpacked.length);
    milestones.push({
      id: "packing",
      stepNumber: 7,
      title: "Communication Packing",
      summary:
        m.interfaces.length === 0 || m.function_allocations.length === 0
          ? "Add Interfaces & Allocations first"
          : unpacked.length === 0
            ? crossNodeCount > 0
              ? `${crossNodeCount} / ${crossNodeCount} packed`
              : "0 cross-Node Interfaces"
            : `${packedCount} / ${Math.max(crossNodeCount, unpacked.length)} packed · ${unpacked.length} unpacked`,
      done: m.interfaces.length > 0 && m.function_allocations.length > 0 && unpacked.length === 0,
      targetView: "matrix",
    });
  }

  milestones.push({
    id: "validation",
    stepNumber: v2 ? 8 : 7,
    title: "Model Validation",
    summary: `Problems (${bundle.problems.length}) · ${bundle.summary.errors} Errors · ${bundle.summary.warnings} Warnings`,
    done: zeroErrors,
  });

  return milestones;
}

export function isSetupComplete(bundle: PagesModelBundle): boolean {
  return computeSetupMilestones(bundle).every((m) => m.done);
}

export interface SetupGuideProps {
  model: PagesModelBundle;
  busy?: boolean;
  onTriggerStep: (
    view: ArctionViewId | undefined,
    kind: EntityDraftKind | undefined,
  ) => void;
  onLocate: (id: string, view?: ArctionViewId) => void;
  onDismiss: () => void;
}

export function SetupGuide({
  model,
  busy = false,
  onTriggerStep,
  onLocate,
  onDismiss,
}: SetupGuideProps) {
  const [collapsed, setCollapsed] = useState(false);
  const milestones = computeSetupMilestones(model);
  const next = milestones.find(m => !m.done);
  const completedCount = milestones.filter((m) => m.done).length;
  const counts = <>
    Problems ({model.problems.length}) ·{" "}
    <span className={model.summary.errors ? "arction-badge--error" : ""}>{model.summary.errors} Errors</span>
    {" · "}
    <span className={model.summary.warnings ? "arction-badge--warning" : ""}>{model.summary.warnings} Warnings</span>
  </>;

  return (
    <section
      className="arction-setup-guide"
      aria-label="Setup Guide"
      data-testid="setup-guide"
    >
      {collapsed ? (
        <button type="button" className="arction-setup-guide__compact" aria-expanded={false}
          onClick={() => setCollapsed(false)}>
          Setup Guide · {completedCount}/{milestones.length} complete{next && ` · Next: ${next.title}`}
          <span>Model Validation · {counts}</span>
          <progress value={completedCount} max={milestones.length} aria-hidden="true" />
          <span aria-hidden="true">▾</span>
        </button>
      ) : (
        <>
          <div className="arction-setup-guide__header">
            <div className="arction-setup-guide__title">
              <strong>Setup Guide</strong>
              <span
                className="arction-setup-guide__progress"
                data-testid="setup-guide-progress"
              >
                {completedCount} / {milestones.length} complete
              </span>
              <span className="arction-muted">
                Modeling Completeness
              </span>
            </div>
            <button type="button" className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
              aria-label="Collapse Setup Guide" aria-expanded onClick={() => setCollapsed(true)}>
              Collapse
            </button>
            <button
              type="button"
              className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
              onClick={onDismiss}
            >
              Dismiss
            </button>
          </div>

          <ol className="arction-setup-guide__steps">
            {milestones.map((step) => (
              <li
                key={step.id}
                className={`arction-setup-guide__item${
                  step.done ? " arction-setup-guide__item--done" : ""
                }`}
              >
                <button
                  type="button"
                  className="arction-setup-guide__step-btn"
                  data-testid={`setup-step-${step.id}`}
                  disabled={busy}
                  onClick={() => onTriggerStep(step.targetView, step.primaryKind)}
                >
                  <span className="arction-setup-guide__badge" aria-hidden="true">
                    {step.done ? "✓" : step.stepNumber}
                  </span>
                  <span className="arction-setup-guide__copy">
                    <span className="arction-setup-guide__name">{step.title}</span>
                    <span className="arction-setup-guide__summary">{step.id === "validation" ? counts : step.summary}</span>
                  </span>
                </button>
                {step.id === "communication" && unattachedNetworks(model).map(net => (
                  <button type="button" className="arction-setup-guide__quick-btn" key={net.id}
                    disabled={busy} onClick={() => onLocate(net.id, "communication")}>
                    Unattached · {net.name} ↗
                  </button>
                ))}
                {step.id === "packing" && unpackedCrossNodeInterfaces(model).length > 0 && (
                  <div className="arction-setup-guide__quick">
                    {unpackedCrossNodeInterfaces(model).map(item => (
                      <button
                        type="button"
                        className="arction-setup-guide__quick-btn"
                        key={item.interface_id}
                        title={item.reasons.join("; ")}
                        disabled={busy}
                        onClick={() => onLocate(item.interface_id, "logical")}
                      >
                        Unpacked · {item.name} ↗
                      </button>
                    ))}
                    <button
                      type="button"
                      className="arction-setup-guide__quick-btn"
                      disabled={busy}
                      onClick={() => onTriggerStep("matrix", undefined)}
                    >
                      Communication Matrix ↗
                    </button>
                  </div>
                )}
                {step.quickActions && (
                  <div className="arction-setup-guide__quick">
                    {step.quickActions.map((qa) => (
                      <button
                        key={qa.kind}
                        type="button"
                        className="arction-setup-guide__quick-btn"
                        disabled={busy}
                        onClick={() => onTriggerStep(step.targetView, qa.kind)}
                      >
                        {qa.label}
                      </button>
                    ))}
                  </div>
                )}
              </li>
            ))}
          </ol>
        </>
      )}
    </section>
  );
}
