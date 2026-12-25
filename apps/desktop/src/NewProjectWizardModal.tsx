import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { NodeKind } from "@arction/ui";
import { BUS_NETWORK_TECHNOLOGY_OPTIONS } from "./authoringFields";
import {
  buildInitProjectRequest,
  buildPlannedFileTree,
  createInitialWizardState,
  defaultMinimalNetworks,
  defaultMinimalNodes,
  defaultMinimalPowerRails,
  NODE_KIND_OPTIONS,
  resolveTargetDir,
  slugifyProjectId,
  VEHICLE_DOMAIN_PRESETS,
  type InitWizardState,
  type PlannedFileTreeNode,
} from "./initWizardState";
import {
  formatDesktopError,
  type DesktopBackend,
  type InitProjectPreview,
  type InitProjectRequest,
  type InitTemplate,
} from "./ipc";

const STEPS = [
  { id: 1, title: "Basics & Location" },
  { id: 2, title: "Teams & Domains" },
  { id: 3, title: "PowerModes, Budgets & Companion Files" },
  { id: 4, title: "Initial Physical Backbone (Optional)" },
  { id: 5, title: "Review & Create" },
] as const;

export interface NewProjectWizardModalProps {
  backend: DesktopBackend;
  onCreateProject: (request: InitProjectRequest) => Promise<void>;
  onClose: () => void;
}

function PlannedFileTreeList({
  nodes,
  root = false,
}: {
  nodes: PlannedFileTreeNode[];
  root?: boolean;
}) {
  return (
    <ul
      className={
        root
          ? "arction-wizard-tree arction-mono"
          : "arction-wizard-tree__children"
      }
      role={root ? "tree" : "group"}
      aria-label={root ? "Planned Files" : undefined}
    >
      {nodes.map((node) => (
        <li
          key={node.path}
          role="treeitem"
          aria-expanded={node.kind === "dir" ? true : undefined}
          data-path={node.path}
          className={`arction-wizard-tree__node arction-wizard-tree__node--${node.kind}`}
        >
          <span className="arction-wizard-tree__label" title={node.path}>
            {node.kind === "dir" ? `${node.name}/` : node.name}
          </span>
          {node.kind === "dir" && node.children.length > 0 && (
            <PlannedFileTreeList nodes={node.children} />
          )}
        </li>
      ))}
    </ul>
  );
}

export function NewProjectWizardModal({
  backend,
  onCreateProject,
  onClose,
}: NewProjectWizardModalProps) {
  const [step, setStep] = useState<number>(1);
  const [state, setState] = useState<InitWizardState>(createInitialWizardState);
  const [preview, setPreview] = useState<InitProjectPreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const previewSeqRef = useRef(0);

  const resolvedTargetDir = useMemo(
    () => resolveTargetDir(state.targetDir, state.subfolder),
    [state.targetDir, state.subfolder],
  );

  const requestPayload = useMemo(() => buildInitProjectRequest(state), [state]);

  const runPreview = useCallback(
    async (req: InitProjectRequest) => {
      const seq = ++previewSeqRef.current;
      setPreviewLoading(true);
      setPreviewError(null);
      try {
        const result = await backend.previewInitProject(req);
        if (seq === previewSeqRef.current) {
          setPreview(result);
        }
      } catch (err: unknown) {
        if (seq === previewSeqRef.current) {
          setPreview(null);
          setPreviewError(formatDesktopError(err).message);
        }
      } finally {
        if (seq === previewSeqRef.current) {
          setPreviewLoading(false);
        }
      }
    },
    [backend],
  );

  useEffect(() => {
    if (step === 5) {
      setCreateError(null);
      void runPreview(requestPayload);
    }
  }, [step, requestPayload, runPreview]);

  const handleBrowse = async () => {
    try {
      const picked = await backend.pickProjectDirectory();
      if (picked) {
        setState((prev) => {
          const derived =
            !prev.projectIdManuallyEdited && !prev.projectName.trim()
              ? slugifyProjectId(
                  prev.subfolder.trim() || picked.split(/[/\\]/).filter(Boolean).pop() || "",
                )
              : prev.projectId;
          return { ...prev, targetDir: picked, projectId: derived };
        });
      }
    } catch (err: unknown) {
      setCreateError(formatDesktopError(err).message);
    }
  };

  const handleTemplateChange = (template: InitTemplate) => {
    setState((prev) => {
      if (prev.template === template) return prev;
      const defaultDomain = prev.domains[0]?.id ?? "domain-platform";
      if (prev.backboneCustomized) {
        return { ...prev, template };
      }
      return {
        ...prev,
        template,
        nodes: template === "minimal" ? defaultMinimalNodes(defaultDomain) : [],
        networks: template === "minimal" ? defaultMinimalNetworks(defaultDomain) : [],
        powerRails: template === "minimal" ? defaultMinimalPowerRails(defaultDomain) : [],
      };
    });
  };

  const handleCreateConfirm = async () => {
    if (creating || previewLoading || !preview?.can_create) return;
    setCreating(true);
    setCreateError(null);
    try {
      await onCreateProject(requestPayload);
      onClose();
    } catch (err: unknown) {
      setCreateError(formatDesktopError(err).message);
    } finally {
      setCreating(false);
    }
  };

  const canAdvanceFromStep1 = resolvedTargetDir.trim().length > 0;

  return (
    <div className="arction-modal-backdrop" role="presentation">
      <div
        className="arction-modal arction-wizard-modal"
        role="dialog"
        aria-modal="true"
        aria-label="New Architecture Project"
      >
        <div className="arction-modal__header">
          <div>
            <h3>New Architecture Project</h3>
            <div className="arction-wizard-step-label">
              Step {step} of {STEPS.length}: {STEPS[step - 1].title}
            </div>
          </div>
          <button
            type="button"
            className="arction-inspector__close"
            aria-label="Close wizard"
            disabled={creating}
            onClick={onClose}
          >
            ×
          </button>
        </div>

        <ol className="arction-wizard-stepper" aria-label="Wizard steps">
          {STEPS.map((s) => {
            const stepDisabled = creating || (s.id > 1 && !canAdvanceFromStep1);
            return (
              <li key={s.id} className="arction-wizard-stepper__slot">
                <button
                  type="button"
                  className={`arction-wizard-stepper__item${
                    s.id === step
                      ? " arction-wizard-stepper__item--active"
                      : s.id < step
                        ? " arction-wizard-stepper__item--done"
                        : ""
                  }`}
                  aria-current={s.id === step ? "step" : undefined}
                  disabled={stepDisabled}
                  onClick={() => setStep(s.id)}
                >
                  <span className="arction-wizard-stepper__num">{s.id}</span>
                  <span>{s.title}</span>
                </button>
              </li>
            );
          })}
        </ol>

        <div className="arction-wizard-body">
          {step === 1 && (
            <div className="arction-wizard-section">
              <div className="arction-wizard-row-inline">
                <label className="arction-authoring-field arction-wizard-grow">
                  <span className="arction-authoring-field__label arction-authoring-field__label--required">
                    Target Directory
                  </span>
                  <input
                    type="text"
                    aria-label="Target Directory"
                    placeholder="/path/to/new-or-empty-directory"
                    value={state.targetDir}
                    onChange={(e) => {
                      const val = e.target.value;
                      setState((prev) => {
                        const derived =
                          !prev.projectIdManuallyEdited &&
                          !prev.projectName.trim() &&
                          !prev.subfolder.trim()
                            ? slugifyProjectId(
                                val.split(/[/\\]/).filter(Boolean).pop() ?? "",
                              )
                            : prev.projectId;
                        return { ...prev, targetDir: val, projectId: derived };
                      });
                    }}
                  />
                </label>
                <button
                  type="button"
                  className="arction-desktop-btn arction-desktop-btn--secondary"
                  onClick={() => void handleBrowse()}
                >
                  Browse…
                </button>
              </div>

              <label className="arction-authoring-field">
                <span className="arction-authoring-field__label">
                  New Subfolder Name (optional)
                </span>
                <input
                  type="text"
                  aria-label="New Subfolder Name (optional)"
                  placeholder="my-vehicle-ee"
                  value={state.subfolder}
                  onChange={(e) => {
                    const sub = e.target.value;
                    setState((prev) => {
                      const derived =
                        !prev.projectIdManuallyEdited && !prev.projectName.trim()
                          ? slugifyProjectId(sub)
                          : prev.projectId;
                      return { ...prev, subfolder: sub, projectId: derived };
                    });
                  }}
                />
              </label>

              {resolvedTargetDir && (
                <div className="arction-wizard-resolved-path arction-mono">
                  Target path: {resolvedTargetDir}
                </div>
              )}

              <div className="arction-wizard-grid-2">
                <label className="arction-authoring-field">
                  <span className="arction-authoring-field__label">Project Name</span>
                  <input
                    type="text"
                    aria-label="Project Name"
                    placeholder="Next-Gen Vehicle E/E"
                    value={state.projectName}
                    onChange={(e) => {
                      const projectName = e.target.value;
                      setState((prev) => ({
                        ...prev,
                        projectName,
                        projectId: prev.projectIdManuallyEdited
                          ? prev.projectId
                          : slugifyProjectId(projectName),
                      }));
                    }}
                  />
                </label>

                <label className="arction-authoring-field">
                  <span className="arction-authoring-field__label">Project ID</span>
                  <input
                    type="text"
                    aria-label="Project ID"
                    placeholder="next-gen-vehicle-ee"
                    value={state.projectId}
                    onChange={(e) =>
                      setState((prev) => ({
                        ...prev,
                        projectId: e.target.value,
                        projectIdManuallyEdited: e.target.value.trim().length > 0,
                      }))
                    }
                  />
                </label>
              </div>

              <label className="arction-authoring-field">
                <span className="arction-authoring-field__label">
                  Description (optional)
                </span>
                <input
                  type="text"
                  aria-label="Description (optional)"
                  placeholder="Vehicle E/E architecture baseline"
                  value={state.description}
                  onChange={(e) =>
                    setState((prev) => ({ ...prev, description: e.target.value }))
                  }
                />
              </label>

              <fieldset className="arction-wizard-fieldset">
                <legend>Starter Template</legend>
                <div className="arction-wizard-template-grid">
                  <label className="arction-wizard-template-card">
                    <input
                      type="radio"
                      name="wizard-template"
                      value="minimal"
                      checked={state.template === "minimal"}
                      onChange={() => handleTemplateChange("minimal")}
                    />
                    <span>
                      <strong>Minimal Starter</strong>
                      <small>
                        Connected 4-layer baseline (CCU, Front Zone, Ethernet, 12V Rail, starter function & allocation) with zero warnings.
                      </small>
                    </span>
                  </label>
                  <label className="arction-wizard-template-card">
                    <input
                      type="radio"
                      name="wizard-template"
                      value="blank"
                      checked={state.template === "blank"}
                      onChange={() => handleTemplateChange("blank")}
                    />
                    <span>
                      <strong>Blank Project</strong>
                      <small>
                        Clean valid project structure with your Teams, Domains, PowerModes, and Budgets—ready to build from scratch via the Setup Guide.
                      </small>
                    </span>
                  </label>
                </div>
              </fieldset>
            </div>
          )}

          {step === 2 && (
            <div className="arction-wizard-section">
              <div className="arction-wizard-subheading">
                <h4>Teams</h4>
                <button
                  type="button"
                  className="arction-desktop-btn arction-desktop-btn--sm"
                  onClick={() =>
                    setState((prev) => ({
                      ...prev,
                      teams: [
                        ...prev.teams,
                        {
                          id: `team-${prev.teams.length + 1}`,
                          name: `Team ${prev.teams.length + 1}`,
                          github_team: "",
                        },
                      ],
                    }))
                  }
                >
                  + Add Team
                </button>
              </div>
              {state.teams.length > 0 && (
                <div className="arction-wizard-item-row arction-wizard-col-headers">
                  <span>ID</span>
                  <span>Name</span>
                  <span>GitHub Team (optional)</span>
                  <span aria-hidden="true" />
                </div>
              )}
              {state.teams.map((team, idx) => (
                <div key={idx} className="arction-wizard-item-row">
                  <input
                    aria-label={`Team ${idx + 1} ID`}
                    placeholder="team-adas"
                    value={team.id}
                    onChange={(e) =>
                      setState((prev) => ({
                        ...prev,
                        teams: prev.teams.map((t, i) =>
                          i === idx ? { ...t, id: e.target.value } : t,
                        ),
                      }))
                    }
                  />
                  <input
                    aria-label={`Team ${idx + 1} Name`}
                    placeholder="ADAS Team"
                    value={team.name}
                    onChange={(e) =>
                      setState((prev) => ({
                        ...prev,
                        teams: prev.teams.map((t, i) =>
                          i === idx ? { ...t, name: e.target.value } : t,
                        ),
                      }))
                    }
                  />
                  <input
                    aria-label={`Team ${idx + 1} GitHub Team`}
                    placeholder="@org/team (optional)"
                    value={team.github_team}
                    onChange={(e) =>
                      setState((prev) => ({
                        ...prev,
                        teams: prev.teams.map((t, i) =>
                          i === idx ? { ...t, github_team: e.target.value } : t,
                        ),
                      }))
                    }
                  />
                  <button
                    type="button"
                    className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
                    onClick={() =>
                      setState((prev) => ({
                        ...prev,
                        teams: prev.teams.filter((_, i) => i !== idx),
                      }))
                    }
                  >
                    Remove
                  </button>
                </div>
              ))}

              <div className="arction-wizard-subheading">
                <h4>Domains</h4>
                <button
                  type="button"
                  className="arction-desktop-btn arction-desktop-btn--sm"
                  onClick={() =>
                    setState((prev) => ({
                      ...prev,
                      domains: [
                        ...prev.domains,
                        {
                          id: `domain-${prev.domains.length + 1}`,
                          name: `Domain ${prev.domains.length + 1}`,
                          default_owner: prev.teams[0]?.id ?? "",
                        },
                      ],
                    }))
                  }
                >
                  + Add Domain
                </button>
              </div>

              <div className="arction-wizard-presets" aria-label="Vehicle domain presets">
                <span className="arction-muted">Quick-add presets:</span>
                {VEHICLE_DOMAIN_PRESETS.map((preset) => {
                  const exists = state.domains.some((d) => d.id === preset.id);
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
                      disabled={exists}
                      onClick={() =>
                        setState((prev) => ({
                          ...prev,
                          domains: [
                            ...prev.domains,
                            {
                              id: preset.id,
                              name: preset.name,
                              default_owner: prev.teams[0]?.id ?? "",
                            },
                          ],
                        }))
                      }
                    >
                      + {preset.label}
                    </button>
                  );
                })}
              </div>

              {state.domains.length > 0 && (
                <div className="arction-wizard-item-row arction-wizard-col-headers">
                  <span>ID</span>
                  <span>Name</span>
                  <span>Default Owner</span>
                  <span aria-hidden="true" />
                </div>
              )}
              {state.domains.map((domain, idx) => (
                <div key={idx} className="arction-wizard-item-row">
                  <input
                    aria-label={`Domain ${idx + 1} ID`}
                    placeholder="domain-adas"
                    value={domain.id}
                    onChange={(e) =>
                      setState((prev) => ({
                        ...prev,
                        domains: prev.domains.map((d, i) =>
                          i === idx ? { ...d, id: e.target.value } : d,
                        ),
                      }))
                    }
                  />
                  <input
                    aria-label={`Domain ${idx + 1} Name`}
                    placeholder="ADAS"
                    value={domain.name}
                    onChange={(e) =>
                      setState((prev) => ({
                        ...prev,
                        domains: prev.domains.map((d, i) =>
                          i === idx ? { ...d, name: e.target.value } : d,
                        ),
                      }))
                    }
                  />
                  <select
                    aria-label={`Domain ${idx + 1} Default Owner`}
                    value={domain.default_owner}
                    onChange={(e) =>
                      setState((prev) => ({
                        ...prev,
                        domains: prev.domains.map((d, i) =>
                          i === idx ? { ...d, default_owner: e.target.value } : d,
                        ),
                      }))
                    }
                  >
                    <option value="">(none)</option>
                    {state.teams.map((t, tIdx) => (
                      <option key={`${t.id}-${tIdx}`} value={t.id}>
                        {t.name || t.id} ({t.id})
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
                    onClick={() =>
                      setState((prev) => ({
                        ...prev,
                        domains: prev.domains.filter((_, i) => i !== idx),
                      }))
                    }
                  >
                    Remove
                  </button>
                </div>
              ))}
            </div>
          )}

          {step === 3 && (
            <div className="arction-wizard-section">
              <div className="arction-wizard-subheading">
                <h4>PowerModes</h4>
                <button
                  type="button"
                  className="arction-desktop-btn arction-desktop-btn--sm"
                  onClick={() =>
                    setState((prev) => ({
                      ...prev,
                      powerModes: [...prev.powerModes, `mode_${prev.powerModes.length + 1}`],
                    }))
                  }
                >
                  + Add PowerMode
                </button>
              </div>
              <div className="arction-wizard-modes-grid">
                {state.powerModes.map((mode, idx) => (
                  <div key={idx} className="arction-wizard-mode-chip">
                    <input
                      aria-label={`PowerMode ${idx + 1}`}
                      value={mode}
                      onChange={(e) =>
                        setState((prev) => ({
                          ...prev,
                          powerModes: prev.powerModes.map((m, i) =>
                            i === idx ? e.target.value : m,
                          ),
                        }))
                      }
                    />
                    <button
                      type="button"
                      className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
                      aria-label={`Remove PowerMode ${mode || idx + 1}`}
                      disabled={state.powerModes.length <= 1}
                      onClick={() =>
                        setState((prev) => ({
                          ...prev,
                          powerModes: prev.powerModes.filter((_, i) => i !== idx),
                        }))
                      }
                    >
                      ×
                    </button>
                  </div>
                ))}
              </div>

              <h4>Budget Thresholds (%)</h4>
              <div className="arction-wizard-grid-2">
                <label className="arction-authoring-field">
                  <span className="arction-authoring-field__label">Network Warning (%)</span>
                  <input
                    type="number"
                    aria-label="Network Warning (%)"
                    value={state.networkWarnPct}
                    onChange={(e) =>
                      setState((prev) => ({ ...prev, networkWarnPct: e.target.value }))
                    }
                  />
                </label>
                <label className="arction-authoring-field">
                  <span className="arction-authoring-field__label">Network Error (%)</span>
                  <input
                    type="number"
                    aria-label="Network Error (%)"
                    value={state.networkErrPct}
                    onChange={(e) =>
                      setState((prev) => ({ ...prev, networkErrPct: e.target.value }))
                    }
                  />
                </label>
                <label className="arction-authoring-field">
                  <span className="arction-authoring-field__label">Power Warning (%)</span>
                  <input
                    type="number"
                    aria-label="Power Warning (%)"
                    value={state.powerWarnPct}
                    onChange={(e) =>
                      setState((prev) => ({ ...prev, powerWarnPct: e.target.value }))
                    }
                  />
                </label>
                <label className="arction-authoring-field">
                  <span className="arction-authoring-field__label">Power Error (%)</span>
                  <input
                    type="number"
                    aria-label="Power Error (%)"
                    value={state.powerErrPct}
                    onChange={(e) =>
                      setState((prev) => ({ ...prev, powerErrPct: e.target.value }))
                    }
                  />
                </label>
                <label className="arction-authoring-field">
                  <span className="arction-authoring-field__label">Compute Warning (%)</span>
                  <input
                    type="number"
                    aria-label="Compute Warning (%)"
                    value={state.computeWarnPct}
                    onChange={(e) =>
                      setState((prev) => ({ ...prev, computeWarnPct: e.target.value }))
                    }
                  />
                </label>
                <label className="arction-authoring-field">
                  <span className="arction-authoring-field__label">Compute Error (%)</span>
                  <input
                    type="number"
                    aria-label="Compute Error (%)"
                    value={state.computeErrPct}
                    onChange={(e) =>
                      setState((prev) => ({ ...prev, computeErrPct: e.target.value }))
                    }
                  />
                </label>
              </div>

              <h4>Companion Files</h4>
              <div className="arction-wizard-checkbox-list">
                <label className="arction-wizard-checkbox">
                  <input
                    type="checkbox"
                    checked={state.companionSchemas}
                    onChange={(e) =>
                      setState((prev) => ({ ...prev, companionSchemas: e.target.checked }))
                    }
                  />
                  <span>JSON Schemas (<code>.arction/schemas/</code> + <code>.vscode/settings.json</code>)</span>
                </label>
                <label className="arction-wizard-checkbox">
                  <input
                    type="checkbox"
                    checked={state.companionCodeowners}
                    onChange={(e) =>
                      setState((prev) => ({
                        ...prev,
                        companionCodeowners: e.target.checked,
                      }))
                    }
                  />
                  <span><code>.github/CODEOWNERS</code> from Team GitHub handles</span>
                </label>
                <label className="arction-wizard-checkbox">
                  <input
                    type="checkbox"
                    checked={state.companionWorkflows}
                    onChange={(e) =>
                      setState((prev) => ({
                        ...prev,
                        companionWorkflows: e.target.checked,
                      }))
                    }
                  />
                  <span>GitHub Workflows (<code>pr-review.yml</code> &amp; <code>deploy-pages.yml</code>)</span>
                </label>
                <label className="arction-wizard-checkbox">
                  <input
                    type="checkbox"
                    checked={state.companionGitignore}
                    onChange={(e) =>
                      setState((prev) => ({
                        ...prev,
                        companionGitignore: e.target.checked,
                      }))
                    }
                  />
                  <span><code>.gitignore</code> for local Pages build artifacts</span>
                </label>
              </div>
            </div>
          )}

          {step === 4 && (
            <div className="arction-wizard-section">
              <p className="arction-muted">
                {state.template === "blank"
                  ? "Optional — skip this step to start with an empty physical layer, or add initial top-level Nodes, Networks, or PowerRails below. Relations and LogicalFunctions are authored on the interactive canvas."
                  : "Review or customize the starter physical backbone (top-level Nodes, Networks, and PowerRails). Starter Links, PowerChannels, and LogicalFunctions are wired automatically when creating a Minimal project."}
              </p>

              <div className="arction-wizard-subheading">
                <h4>Nodes</h4>
                <button
                  type="button"
                  className="arction-desktop-btn arction-desktop-btn--sm"
                  onClick={() =>
                    setState((prev) => ({
                      ...prev,
                      backboneCustomized: true,
                      nodes: [
                        ...prev.nodes,
                        {
                          id: `node-${prev.nodes.length + 1}`,
                          name: `Node ${prev.nodes.length + 1}`,
                          kind: "ecu",
                          domain: prev.domains[0]?.id ?? "",
                          voltage_v: "12",
                          cpu_cores: "2",
                          ram_mb: "512",
                          flash_mb: "2048",
                          power_scale: 0.4,
                        },
                      ],
                    }))
                  }
                >
                  + Add Node
                </button>
              </div>
              {state.nodes.length > 0 && (
                <div className="arction-wizard-item-row arction-wizard-item-row--wide arction-wizard-col-headers">
                  <span>ID</span>
                  <span>Name</span>
                  <span>Kind</span>
                  <span>Voltage (V)</span>
                  <span aria-hidden="true" />
                </div>
              )}
              {state.nodes.map((node, idx) => (
                <div key={idx} className="arction-wizard-item-row arction-wizard-item-row--wide">
                  <input
                    aria-label={`Node ${idx + 1} ID`}
                    placeholder="node-ccu"
                    value={node.id}
                    onChange={(e) =>
                      setState((prev) => ({
                        ...prev,
                        backboneCustomized: true,
                        nodes: prev.nodes.map((n, i) =>
                          i === idx ? { ...n, id: e.target.value } : n,
                        ),
                      }))
                    }
                  />
                  <input
                    aria-label={`Node ${idx + 1} Name`}
                    placeholder="Central Compute Unit"
                    value={node.name}
                    onChange={(e) =>
                      setState((prev) => ({
                        ...prev,
                        backboneCustomized: true,
                        nodes: prev.nodes.map((n, i) =>
                          i === idx ? { ...n, name: e.target.value } : n,
                        ),
                      }))
                    }
                  />
                  <select
                    aria-label={`Node ${idx + 1} Kind`}
                    value={node.kind}
                    onChange={(e) =>
                      setState((prev) => ({
                        ...prev,
                        backboneCustomized: true,
                        nodes: prev.nodes.map((n, i) =>
                          i === idx ? { ...n, kind: e.target.value as NodeKind } : n,
                        ),
                      }))
                    }
                  >
                    {NODE_KIND_OPTIONS.map((k) => (
                      <option key={k} value={k}>
                        {k}
                      </option>
                    ))}
                  </select>
                  <div className="arction-wizard-unit-field">
                    <input
                      type="number"
                      aria-label={`Node ${idx + 1} Voltage (V)`}
                      placeholder="12"
                      value={node.voltage_v}
                      onChange={(e) =>
                        setState((prev) => ({
                          ...prev,
                          backboneCustomized: true,
                          nodes: prev.nodes.map((n, i) =>
                            i === idx ? { ...n, voltage_v: e.target.value } : n,
                          ),
                        }))
                      }
                    />
                    <span className="arction-wizard-unit-tag" aria-hidden="true">V</span>
                  </div>
                  <button
                    type="button"
                    className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
                    onClick={() =>
                      setState((prev) => ({
                        ...prev,
                        backboneCustomized: true,
                        nodes: prev.nodes.filter((_, i) => i !== idx),
                      }))
                    }
                  >
                    Remove
                  </button>
                </div>
              ))}

              <div className="arction-wizard-subheading">
                <h4>Networks (Bus)</h4>
                <button
                  type="button"
                  className="arction-desktop-btn arction-desktop-btn--sm"
                  onClick={() =>
                    setState((prev) => ({
                      ...prev,
                      backboneCustomized: true,
                      networks: [
                        ...prev.networks,
                        {
                          id: `net-bus-${prev.networks.length + 1}`,
                          name: `Bus Network ${prev.networks.length + 1}`,
                          technology: "can_fd",
                          max_bandwidth_mbps: "5",
                          domain: prev.domains[0]?.id ?? "",
                        },
                      ],
                    }))
                  }
                >
                  + Add Network
                </button>
              </div>
              <p className="arction-muted">
                Only shared bus networks (CAN-FD, CAN, LIN, FlexRay) need a Network; Ethernet connects directly between Node/Switch ports via Links.
              </p>
              {state.networks.length > 0 && (
                <div className="arction-wizard-item-row arction-wizard-item-row--wide arction-wizard-col-headers">
                  <span>ID</span>
                  <span>Name</span>
                  <span>Technology</span>
                  <span>Max Bandwidth (Mbps)</span>
                  <span aria-hidden="true" />
                </div>
              )}
              {state.networks.map((net, idx) => (
                <div key={idx} className="arction-wizard-item-row arction-wizard-item-row--wide">
                  <input
                    aria-label={`Network ${idx + 1} ID`}
                    placeholder="net-canfd-front"
                    value={net.id}
                    onChange={(e) =>
                      setState((prev) => ({
                        ...prev,
                        backboneCustomized: true,
                        networks: prev.networks.map((n, i) =>
                          i === idx ? { ...n, id: e.target.value } : n,
                        ),
                      }))
                    }
                  />
                  <input
                    aria-label={`Network ${idx + 1} Name`}
                    placeholder="Front CAN-FD Bus"
                    value={net.name}
                    onChange={(e) =>
                      setState((prev) => ({
                        ...prev,
                        backboneCustomized: true,
                        networks: prev.networks.map((n, i) =>
                          i === idx ? { ...n, name: e.target.value } : n,
                        ),
                      }))
                    }
                  />
                  <select
                    aria-label={`Network ${idx + 1} Technology`}
                    value={net.technology}
                    onChange={(e) =>
                      setState((prev) => ({
                        ...prev,
                        backboneCustomized: true,
                        networks: prev.networks.map((n, i) =>
                          i === idx ? { ...n, technology: e.target.value } : n,
                        ),
                      }))
                    }
                  >
                    {BUS_NETWORK_TECHNOLOGY_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                  <div className="arction-wizard-unit-field">
                    <input
                      type="number"
                      aria-label={`Network ${idx + 1} Max Bandwidth (Mbps)`}
                      placeholder="5"
                      value={net.max_bandwidth_mbps}
                      onChange={(e) =>
                        setState((prev) => ({
                          ...prev,
                          backboneCustomized: true,
                          networks: prev.networks.map((n, i) =>
                            i === idx
                              ? { ...n, max_bandwidth_mbps: e.target.value }
                              : n,
                          ),
                        }))
                      }
                    />
                    <span className="arction-wizard-unit-tag" aria-hidden="true">Mbps</span>
                  </div>
                  <button
                    type="button"
                    className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
                    onClick={() =>
                      setState((prev) => ({
                        ...prev,
                        backboneCustomized: true,
                        networks: prev.networks.filter((_, i) => i !== idx),
                      }))
                    }
                  >
                    Remove
                  </button>
                </div>
              ))}

              <div className="arction-wizard-subheading">
                <h4>PowerRails</h4>
                <button
                  type="button"
                  className="arction-desktop-btn arction-desktop-btn--sm"
                  onClick={() =>
                    setState((prev) => ({
                      ...prev,
                      backboneCustomized: true,
                      powerRails: [
                        ...prev.powerRails,
                        {
                          id: `rail-${prev.powerRails.length + 1}`,
                          name: `PowerRail ${prev.powerRails.length + 1}`,
                          voltage_v: "12",
                          max_current_a: "100",
                          max_power_w: "1200",
                          domain: prev.domains[0]?.id ?? "",
                        },
                      ],
                    }))
                  }
                >
                  + Add PowerRail
                </button>
              </div>
              {state.powerRails.length > 0 && (
                <div className="arction-wizard-item-row arction-wizard-item-row--wide arction-wizard-col-headers">
                  <span>ID</span>
                  <span>Name</span>
                  <span>Voltage (V)</span>
                  <span>Max Current (A)</span>
                  <span aria-hidden="true" />
                </div>
              )}
              {state.powerRails.map((rail, idx) => (
                <div key={idx} className="arction-wizard-item-row arction-wizard-item-row--wide">
                  <input
                    aria-label={`PowerRail ${idx + 1} ID`}
                    placeholder="rail-12v"
                    value={rail.id}
                    onChange={(e) =>
                      setState((prev) => ({
                        ...prev,
                        backboneCustomized: true,
                        powerRails: prev.powerRails.map((r, i) =>
                          i === idx ? { ...r, id: e.target.value } : r,
                        ),
                      }))
                    }
                  />
                  <input
                    aria-label={`PowerRail ${idx + 1} Name`}
                    placeholder="12V Primary Rail"
                    value={rail.name}
                    onChange={(e) =>
                      setState((prev) => ({
                        ...prev,
                        backboneCustomized: true,
                        powerRails: prev.powerRails.map((r, i) =>
                          i === idx ? { ...r, name: e.target.value } : r,
                        ),
                      }))
                    }
                  />
                  <div className="arction-wizard-unit-field">
                    <input
                      type="number"
                      aria-label={`PowerRail ${idx + 1} Voltage (V)`}
                      placeholder="12"
                      value={rail.voltage_v}
                      onChange={(e) =>
                        setState((prev) => ({
                          ...prev,
                          backboneCustomized: true,
                          powerRails: prev.powerRails.map((r, i) =>
                            i === idx ? { ...r, voltage_v: e.target.value } : r,
                          ),
                        }))
                      }
                    />
                    <span className="arction-wizard-unit-tag" aria-hidden="true">V</span>
                  </div>
                  <div className="arction-wizard-unit-field">
                    <input
                      type="number"
                      aria-label={`PowerRail ${idx + 1} Max Current (A)`}
                      placeholder="100"
                      value={rail.max_current_a}
                      onChange={(e) =>
                        setState((prev) => ({
                          ...prev,
                          backboneCustomized: true,
                          powerRails: prev.powerRails.map((r, i) =>
                            i === idx ? { ...r, max_current_a: e.target.value } : r,
                          ),
                        }))
                      }
                    />
                    <span className="arction-wizard-unit-tag" aria-hidden="true">A</span>
                  </div>
                  <button
                    type="button"
                    className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
                    onClick={() =>
                      setState((prev) => ({
                        ...prev,
                        backboneCustomized: true,
                        powerRails: prev.powerRails.filter((_, i) => i !== idx),
                      }))
                    }
                  >
                    Remove
                  </button>
                </div>
              ))}
            </div>
          )}

          {step === 5 && (
            <div className="arction-wizard-section" data-testid="wizard-review-step">
              <div className="arction-wizard-review-summary">
                <div>
                  <strong>Target Directory:</strong>{" "}
                  <span className="arction-mono">{resolvedTargetDir}</span>
                </div>
                <div>
                  <strong>Template:</strong> {state.template}
                </div>
                <div>
                  <strong>Project:</strong>{" "}
                  {state.projectName.trim() || "(derived)"}{" "}
                  {state.projectId.trim() && (
                    <span className="arction-mono">({state.projectId.trim()})</span>
                  )}
                </div>
              </div>

              {previewLoading && <p className="arction-muted">Validating planned project…</p>}
              {previewError && (
                <div className="arction-authoring-error" role="alert">
                  {previewError}
                </div>
              )}

              {preview && (
                <>
                  <div className="arction-wizard-status-row">
                    <span>
                      Validation status:{" "}
                      <strong
                        className={`arction-wizard-status arction-wizard-status--${preview.status}`}
                      >
                        {preview.status}
                      </strong>
                    </span>
                    <button
                      type="button"
                      className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
                      disabled={previewLoading || creating}
                      onClick={() => void runPreview(requestPayload)}
                    >
                      Refresh Preview
                    </button>
                  </div>

                  {preview.conflicts.length > 0 && (
                    <div className="arction-authoring-error" role="alert">
                      <strong>
                        Path conflicts ({preview.conflicts.length}) — existing files will not be overwritten:
                      </strong>
                      <ul className="arction-wizard-list">
                        {preview.conflicts.map((conflict) => (
                          <li key={conflict.path}>
                            <code>{conflict.path}</code>: {conflict.reason}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {preview.diagnostics.length > 0 && (
                    <div
                      className={
                        preview.status === "error"
                          ? "arction-authoring-error"
                          : "arction-wizard-warning-box"
                      }
                      role={preview.status === "error" ? "alert" : "status"}
                    >
                      <strong>Diagnostics ({preview.diagnostics.length}):</strong>
                      <ul className="arction-wizard-list">
                        {preview.diagnostics.map((d, idx) => (
                          <li key={`${d.code}-${idx}`}>
                            <code>{d.code}</code> ({d.severity}): {d.message}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  <div>
                    <h4>Planned Files ({preview.planned_files.length})</h4>
                    <PlannedFileTreeList
                      nodes={buildPlannedFileTree(preview.planned_files)}
                      root
                    />
                  </div>
                </>
              )}

              {createError && (
                <div className="arction-authoring-error" role="alert">
                  {createError}
                </div>
              )}
            </div>
          )}
        </div>

        <div className="arction-wizard-footer">
          <div className="arction-wizard-footer__nav">
            {step > 1 && (
              <button
                type="button"
                className="arction-desktop-btn arction-desktop-btn--secondary"
                disabled={creating}
                onClick={() => setStep((s) => Math.max(1, s - 1))}
              >
                Back
              </button>
            )}
            {step < 5 ? (
              <button
                type="button"
                className="arction-desktop-btn"
                disabled={step === 1 && !canAdvanceFromStep1}
                onClick={() => setStep((s) => Math.min(5, s + 1))}
              >
                Next
              </button>
            ) : (
              <button
                type="button"
                className="arction-desktop-btn"
                disabled={creating || previewLoading || !preview?.can_create}
                onClick={() => void handleCreateConfirm()}
              >
                {creating ? "Creating…" : "Create & Open Project"}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
