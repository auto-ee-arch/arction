import type { Dispatch, SetStateAction } from "react";
import {
  VEHICLE_DOMAIN_PRESETS,
  removeDomainInState,
  removeTeamInState,
  renameDomainInState,
  renameTeamInState,
  type InitWizardState,
} from "../initWizardState";
import { validateGovernanceStep } from "./wizardValidation";

export interface WizardGovernanceStepProps {
  state: InitWizardState;
  setState: Dispatch<SetStateAction<InitWizardState>>;
}

export function WizardGovernanceStep({
  state,
  setState,
}: WizardGovernanceStepProps) {
  const validation = validateGovernanceStep(state);
  const showPlaceholderWarning =
    state.companionFiles.codeowners && validation.placeholderOrgTeams.length > 0;

  return (
    <div className="arction-wizard-section">
      <div className="arction-wizard-subheading">
        <h4>Teams</h4>
        <button
          type="button"
          className="arction-desktop-btn arction-desktop-btn--sm"
          onClick={() =>
            setState((prev) => ({
              ...prev,
              teamsCustomized: true,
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
            aria-invalid={validation.invalidTeamIds.has(idx) || undefined}
            className={
              validation.invalidTeamIds.has(idx)
                ? "arction-wizard-input--invalid"
                : undefined
            }
            placeholder="team-adas"
            value={team.id}
            onChange={(e) =>
              setState((prev) => renameTeamInState(prev, idx, e.target.value))
            }
          />
          <input
            aria-label={`Team ${idx + 1} Name`}
            placeholder="ADAS Team"
            value={team.name}
            onChange={(e) =>
              setState((prev) => ({
                ...prev,
                teamsCustomized: true,
                teams: prev.teams.map((t, i) =>
                  i === idx ? { ...t, name: e.target.value } : t,
                ),
              }))
            }
          />
          <input
            aria-label={`Team ${idx + 1} GitHub Team`}
            aria-invalid={validation.invalidTeamHandles.has(idx) || undefined}
            className={
              validation.invalidTeamHandles.has(idx)
                ? "arction-wizard-input--invalid"
                : undefined
            }
            placeholder="@org/team (optional)"
            value={team.github_team}
            onChange={(e) =>
              setState((prev) => ({
                ...prev,
                teamsCustomized: true,
                teams: prev.teams.map((t, i) =>
                  i === idx ? { ...t, github_team: e.target.value } : t,
                ),
              }))
            }
          />
          <button
            type="button"
            className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
            onClick={() => setState((prev) => removeTeamInState(prev, idx))}
          >
            Remove
          </button>
        </div>
      ))}

      {showPlaceholderWarning && (
        <div className="arction-wizard-warning-box" role="status">
          <code>.github/CODEOWNERS</code> generation is enabled with placeholder{" "}
          <code>@org/...</code> handle(s):{" "}
          <span className="arction-mono">
            {validation.placeholderOrgTeams.join(", ")}
          </span>
          . Replace with your real GitHub organization/team handles (or disable
          CODEOWNERS in Step 3) before pushing to GitHub.
        </div>
      )}

      <div className="arction-wizard-subheading">
        <h4>Domains</h4>
        <button
          type="button"
          className="arction-desktop-btn arction-desktop-btn--sm"
          onClick={() =>
            setState((prev) => ({
              ...prev,
              domainsCustomized: true,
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
                  domainsCustomized: true,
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
            aria-invalid={validation.invalidDomainIds.has(idx) || undefined}
            className={
              validation.invalidDomainIds.has(idx)
                ? "arction-wizard-input--invalid"
                : undefined
            }
            placeholder="domain-adas"
            value={domain.id}
            onChange={(e) =>
              setState((prev) => renameDomainInState(prev, idx, e.target.value))
            }
          />
          <input
            aria-label={`Domain ${idx + 1} Name`}
            placeholder="ADAS"
            value={domain.name}
            onChange={(e) =>
              setState((prev) => ({
                ...prev,
                domainsCustomized: true,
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
                domainsCustomized: true,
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
            onClick={() => setState((prev) => removeDomainInState(prev, idx))}
          >
            Remove
          </button>
        </div>
      ))}

      {validation.errors.length > 0 && (
        <div className="arction-authoring-error" role="alert">
          <ul className="arction-wizard-list">
            {validation.errors.map((err, i) => (
              <li key={i}>{err}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
