import type { Dispatch, SetStateAction } from "react";
import type {
  BudgetDimension,
  CompanionFilesDraft,
  InitWizardState,
} from "../initWizardState";

const BUDGET_ROWS: ReadonlyArray<{ key: BudgetDimension; label: string }> = [
  { key: "network", label: "Network" },
  { key: "power", label: "Power" },
  { key: "compute", label: "Compute" },
];

export interface WizardConfigStepProps {
  state: InitWizardState;
  setState: Dispatch<SetStateAction<InitWizardState>>;
}

export function WizardConfigStep({ state, setState }: WizardConfigStepProps) {
  const updateBudget = (
    dim: BudgetDimension,
    bound: "warn" | "err",
    value: string,
  ) => {
    setState((prev) => ({
      ...prev,
      budgets: {
        ...prev.budgets,
        [dim]: { ...prev.budgets[dim], [bound]: value },
      },
    }));
  };

  const toggleCompanion = (key: keyof CompanionFilesDraft, checked: boolean) => {
    setState((prev) => ({
      ...prev,
      companionFiles: { ...prev.companionFiles, [key]: checked },
    }));
  };

  return (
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
        {BUDGET_ROWS.flatMap(({ key, label }) => [
          <label key={`${key}-warn`} className="arction-authoring-field">
            <span className="arction-authoring-field__label">
              {label} Warning (%)
            </span>
            <input
              type="number"
              aria-label={`${label} Warning (%)`}
              value={state.budgets[key].warn}
              onChange={(e) => updateBudget(key, "warn", e.target.value)}
            />
          </label>,
          <label key={`${key}-err`} className="arction-authoring-field">
            <span className="arction-authoring-field__label">
              {label} Error (%)
            </span>
            <input
              type="number"
              aria-label={`${label} Error (%)`}
              value={state.budgets[key].err}
              onChange={(e) => updateBudget(key, "err", e.target.value)}
            />
          </label>,
        ])}
      </div>

      <h4>Companion Files</h4>
      <div className="arction-wizard-checkbox-list">
        <label className="arction-wizard-checkbox">
          <input
            type="checkbox"
            checked={state.companionFiles.schemas}
            onChange={(e) => toggleCompanion("schemas", e.target.checked)}
          />
          <span>
            JSON Schemas (<code>.arction/schemas/</code> +{" "}
            <code>.vscode/settings.json</code>)
          </span>
        </label>
        <label className="arction-wizard-checkbox">
          <input
            type="checkbox"
            checked={state.companionFiles.codeowners}
            onChange={(e) => toggleCompanion("codeowners", e.target.checked)}
          />
          <span>
            <code>.github/CODEOWNERS</code> from Team GitHub handles
          </span>
        </label>
        <label className="arction-wizard-checkbox">
          <input
            type="checkbox"
            checked={state.companionFiles.workflows}
            onChange={(e) => toggleCompanion("workflows", e.target.checked)}
          />
          <span>
            GitHub Workflows (<code>pr-review.yml</code> &amp;{" "}
            <code>deploy-pages.yml</code>)
          </span>
        </label>
        <label className="arction-wizard-checkbox">
          <input
            type="checkbox"
            checked={state.companionFiles.gitignore}
            onChange={(e) => toggleCompanion("gitignore", e.target.checked)}
          />
          <span>
            <code>.gitignore</code> for local Pages build artifacts
          </span>
        </label>
      </div>
    </div>
  );
}
