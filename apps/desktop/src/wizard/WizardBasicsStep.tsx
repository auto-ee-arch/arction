import { useState, type Dispatch, type SetStateAction } from "react";
import {
  applyTemplateSelection,
  deriveProjectId,
  shouldConfirmBlankTemplateSwitch,
  type InitWizardState,
} from "../initWizardState";
import type { InitTemplate } from "../ipc";
import { isValidSlugId } from "./wizardValidation";

export interface WizardBasicsStepProps {
  state: InitWizardState;
  resolvedTargetDir: string;
  browseError: string | null;
  setState: Dispatch<SetStateAction<InitWizardState>>;
  onBrowse: () => void;
  onClearBrowseError: () => void;
}

export function WizardBasicsStep({
  state,
  resolvedTargetDir,
  browseError,
  setState,
  onBrowse,
  onClearBrowseError,
}: WizardBasicsStepProps) {
  const [pendingBlankSwitch, setPendingBlankSwitch] = useState(false);
  const trimmedProjectId = state.projectId.trim();
  const projectIdInvalid =
    trimmedProjectId.length > 0 && !isValidSlugId(trimmedProjectId);

  const handleTemplateChange = (template: InitTemplate) => {
    if (state.template === template) {
      setPendingBlankSwitch(false);
      return;
    }
    if (shouldConfirmBlankTemplateSwitch(state, template)) {
      setPendingBlankSwitch(true);
      return;
    }
    setPendingBlankSwitch(false);
    setState((prev) => applyTemplateSelection(prev, template));
  };

  const handleConfirmBlankSwitch = (mode: "clear" | "keep") => {
    setPendingBlankSwitch(false);
    setState((prev) => applyTemplateSelection(prev, "blank", mode));
  };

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
              onClearBrowseError();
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

      {browseError && (
        <div className="arction-authoring-error" role="alert">
          {browseError}
        </div>
      )}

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
            aria-invalid={projectIdInvalid || undefined}
            className={projectIdInvalid ? "arction-wizard-input--invalid" : undefined}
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

      {projectIdInvalid && (
        <div className="arction-authoring-error" role="alert">
          Project ID &apos;{trimmedProjectId}&apos; must be a valid slug (lowercase letters, digits, &apos;-&apos;, &apos;_&apos;).
        </div>
      )}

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
                Connected 4-layer baseline (CCU, Front Zone, Direct Ethernet Link with live cross-node routing, Front CAN-FD Bus, 12V Rail, starter LogicalFunctions &amp; Allocations) with zero warnings.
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
        {pendingBlankSwitch && (
          <div
            className="arction-wizard-warning-box arction-wizard-confirm-box"
            role="status"
            data-testid="wizard-template-switch-confirm"
          >
            <div>
              You customized the physical backbone in Step 4. Switch to Blank by
              clearing those entities or keeping them?
            </div>
            <div className="arction-authoring-section__quick-actions">
              <button
                type="button"
                className="arction-desktop-btn arction-desktop-btn--danger arction-desktop-btn--sm"
                onClick={() => handleConfirmBlankSwitch("clear")}
              >
                Clear to Blank
              </button>
              <button
                type="button"
                className="arction-desktop-btn arction-desktop-btn--sm"
                onClick={() => handleConfirmBlankSwitch("keep")}
              >
                Keep Physical Backbone
              </button>
              <button
                type="button"
                className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
                onClick={() => setPendingBlankSwitch(false)}
              >
                Cancel
              </button>
            </div>
          </div>
        )}
      </fieldset>
    </div>
  );
}
