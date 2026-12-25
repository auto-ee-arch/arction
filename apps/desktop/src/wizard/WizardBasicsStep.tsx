import type { Dispatch, SetStateAction } from "react";
import { deriveProjectId, type InitWizardState } from "../initWizardState";
import type { InitTemplate } from "../ipc";

export interface WizardBasicsStepProps {
  state: InitWizardState;
  resolvedTargetDir: string;
  setState: Dispatch<SetStateAction<InitWizardState>>;
  onBrowse: () => void;
  onTemplateChange: (template: InitTemplate) => void;
}

export function WizardBasicsStep({
  state,
  resolvedTargetDir,
  setState,
  onBrowse,
  onTemplateChange,
}: WizardBasicsStepProps) {
  return (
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
                const next = { ...prev, targetDir: val };
                return { ...next, projectId: deriveProjectId(next) };
              });
            }}
          />
        </label>
        <button
          type="button"
          className="arction-desktop-btn arction-desktop-btn--secondary"
          onClick={onBrowse}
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
              const next = { ...prev, subfolder: sub };
              return { ...next, projectId: deriveProjectId(next) };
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
              setState((prev) => {
                const next = { ...prev, projectName };
                return { ...next, projectId: deriveProjectId(next) };
              });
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
              onChange={() => onTemplateChange("minimal")}
            />
            <span>
              <strong>Minimal Starter</strong>
              <small>
                Connected 4-layer baseline (CCU, Front Zone, Direct Ethernet Link, Front CAN-FD Bus, 12V Rail, starter function &amp; allocation) with zero warnings.
              </small>
            </span>
          </label>
          <label className="arction-wizard-template-card">
            <input
              type="radio"
              name="wizard-template"
              value="blank"
              checked={state.template === "blank"}
              onChange={() => onTemplateChange("blank")}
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
  );
}
