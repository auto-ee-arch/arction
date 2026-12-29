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

export function unpackedCrossNodeInterfaces(bundle: PagesModelBundle): UnpackedInterface[] {
  return supportsV2Packing(bundle.schema_version) ? (bundle.unpacked_interfaces ?? []) : [];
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
  onAutoPack?: (interfaceId?: string) => void;
  onDismiss: () => void;
}

export function SetupGuide({
  model,
  busy = false,
  onTriggerStep,
  onLocate,
  onAutoPack,
  onDismiss,
}: SetupGuideProps) {
  const [collapsed, setCollapsed] = useState(false);
  const milestones = computeSetupMilestones(model);
  const unpacked = unpackedCrossNodeInterfaces(model);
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
                {step.id === "packing" && unpacked.length > 0 && (
                  <div className="arction-setup-guide__quick">
                    {onAutoPack && (
                      <button
                        type="button"
                        className="arction-setup-guide__quick-btn arction-setup-guide__quick-btn--accent"
                        data-testid="setup-guide-auto-pack-btn"
                        disabled={busy}
                        onClick={() => onAutoPack()}
                      >
                        Auto-pack…
                      </button>
                    )}
                    {unpacked.map(item => (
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
