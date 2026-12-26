import { useState, type Dispatch, type SetStateAction } from "react";
import {
  removePowerModeInState,
  renamePowerModeInState,
  type BudgetDimension,
  type CompanionFilesDraft,
  type InitWizardState,
} from "../initWizardState";
import {
  BUDGET_DIMENSIONS,
  DEFAULT_BUDGET_THRESHOLDS,
  validateConfigStep,
} from "./wizardValidation";

export interface WizardConfigStepProps {
  state: InitWizardState;
  setState: Dispatch<SetStateAction<InitWizardState>>;
}

export function WizardConfigStep({ state, setState }: WizardConfigStepProps) {
  const [modeThresholdsOpen, setModeThresholdsOpen] = useState(
    () => Object.keys(state.powerModeBudgets).length > 0,
  );
  const validation = validateConfigStep(state);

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

  const updatePowerModeBudget = (
    mode: string,
    bound: "warn" | "err",
    value: string,
  ) => {
    setState((prev) => {
      const current = prev.powerModeBudgets[mode] ?? { warn: "", err: "" };
      const nextDraft = { ...current, [bound]: value };
      const nextModes = { ...prev.powerModeBudgets };
      if (!nextDraft.warn.trim() && !nextDraft.err.trim()) {
        delete nextModes[mode];
      } else {
        nextModes[mode] = nextDraft;
      }
      return {
        ...prev,
        powerModeBudgets: nextModes,
      };
    });
  };

  const toggleCompanion = (key: keyof CompanionFilesDraft, checked: boolean) => {
    setState((prev) => ({
      ...prev,
      companionFiles: { ...prev.companionFiles, [key]: checked },
    }));
  };

  const declaredModes = state.powerModes
    .map((m) => m.trim())
    .filter((m, i, arr) => m.length > 0 && arr.indexOf(m) === i);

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
              aria-invalid={validation.invalidPowerModes.has(idx) || undefined}
              className={
                validation.invalidPowerModes.has(idx)
                  ? "arction-wizard-input--invalid"
                  : undefined
              }
              value={mode}
              onChange={(e) =>
                setState((prev) => renamePowerModeInState(prev, idx, e.target.value))
              }
            />
            <button
              type="button"
              className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
              aria-label={`Remove PowerMode ${mode || idx + 1}`}
              disabled={state.powerModes.length <= 1}
              onClick={() => setState((prev) => removePowerModeInState(prev, idx))}
            >
              ×
            </button>
          </div>
        ))}
      </div>

      <h4>Budget Thresholds (%)</h4>
      <div className="arction-wizard-grid-2">
        {BUDGET_DIMENSIONS.flatMap(({ key, label }) => {
          const invalid = validation.invalidBudgets.has(key);
          return [
            <label key={`${key}-warn`} className="arction-authoring-field">
              <span className="arction-authoring-field__label">
                {label} Warning (%)
              </span>
              <input
                type="number"
                aria-label={`${label} Warning (%)`}
                aria-invalid={invalid || undefined}
                className={invalid ? "arction-wizard-input--invalid" : undefined}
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
                aria-invalid={invalid || undefined}
                className={invalid ? "arction-wizard-input--invalid" : undefined}
                value={state.budgets[key].err}
                onChange={(e) => updateBudget(key, "err", e.target.value)}
              />
            </label>,
          ];
        })}
      </div>

      <div className="arction-wizard-collapsible">
        <button
          type="button"
          className="arction-wizard-collapsible__toggle"
          aria-expanded={modeThresholdsOpen}
          onClick={() => setModeThresholdsOpen((prev) => !prev)}
        >
          <span>{modeThresholdsOpen ? "▾" : "▸"} Per-PowerMode Thresholds (Optional)</span>
          <span className="arction-muted">
            <code>budgets.power.modes</code>
          </span>
        </button>
        {modeThresholdsOpen && (
          <div className="arction-wizard-collapsible__body">
            <p className="arction-muted">
              Override Power Warning/Error thresholds for specific PowerModes
              (e.g., tighter <code>sleep</code> dark-current limits). Leave blank
              to inherit global Power thresholds.
            </p>
            <div className="arction-wizard-mode-thresholds">
              <div className="arction-wizard-mode-threshold-row arction-wizard-col-headers">
                <span>PowerMode</span>
                <span>Warning (%)</span>
                <span>Error (%)</span>
              </div>
              {declaredModes.map((mode) => {
                const draft = state.powerModeBudgets[mode] ?? { warn: "", err: "" };
                const invalid = validation.invalidPowerModeBudgets.has(mode);
                return (
                  <div key={mode} className="arction-wizard-mode-threshold-row">
                    <span className="arction-mono">{mode}</span>
                    <input
                      type="number"
                      aria-label={`${mode} Warning (%)`}
                      aria-invalid={invalid || undefined}
                      className={invalid ? "arction-wizard-input--invalid" : undefined}
                      placeholder={
                        state.budgets.power.warn ||
                        String(DEFAULT_BUDGET_THRESHOLDS.power[0])
                      }
                      value={draft.warn}
                      onChange={(e) =>
                        updatePowerModeBudget(mode, "warn", e.target.value)
                      }
                    />
                    <input
                      type="number"
                      aria-label={`${mode} Error (%)`}
                      aria-invalid={invalid || undefined}
                      className={invalid ? "arction-wizard-input--invalid" : undefined}
                      placeholder={
                        state.budgets.power.err ||
                        String(DEFAULT_BUDGET_THRESHOLDS.power[1])
                      }
                      value={draft.err}
                      onChange={(e) =>
                        updatePowerModeBudget(mode, "err", e.target.value)
                      }
                    />
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {validation.errors.length > 0 && (
        <div className="arction-authoring-error" role="alert">
          <ul className="arction-wizard-list">
            {validation.errors.map((err, i) => (
              <li key={i}>{err}</li>
            ))}
          </ul>
        </div>
      )}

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
