import { useState } from "react";
import {
  modeLimitKey,
  powerDrawKey,
  type ModeFieldGroup,
  type Values,
} from "./authoringFields";

export interface PowerModeTableProps {
  group: ModeFieldGroup;
  modes: string[];
  activePowerMode: string;
  values: Values;
  busy?: boolean;
  onChangeValues: (updates: Record<string, string>) => void;
}

type DrawUnit = "W" | "A";

export function PowerModeTable({
  group,
  modes,
  activePowerMode,
  values,
  busy = false,
  onChangeValues,
}: PowerModeTableProps) {
  const [unitOverrides, setUnitOverrides] = useState<Record<string, DrawUnit>>(
    {},
  );

  if (modes.length === 0) return null;

  const resolveDrawUnit = (mode: string): DrawUnit => {
    const powerVal = (values[powerDrawKey(mode, "power_w")] ?? "").trim();
    const currentVal = (values[powerDrawKey(mode, "current_a")] ?? "").trim();
    if (currentVal && !powerVal) return "A";
    if (powerVal && !currentVal) return "W";
    return unitOverrides[mode] ?? "W";
  };

  const handleToggleUnit = (mode: string, nextUnit: DrawUnit) => {
    const prevUnit = resolveDrawUnit(mode);
    const powerKey = powerDrawKey(mode, "power_w");
    const currentKey = powerDrawKey(mode, "current_a");
    const existingPower = (values[powerKey] ?? "").trim();
    const existingCurrent = (values[currentKey] ?? "").trim();
    const hasConflict = Boolean(existingPower && existingCurrent);

    setUnitOverrides((prev) => ({ ...prev, [mode]: nextUnit }));
    if (prevUnit === nextUnit && !hasConflict) return;

    if (hasConflict) {
      if (nextUnit === "A") {
        onChangeValues({ [currentKey]: existingCurrent, [powerKey]: "" });
      } else {
        onChangeValues({ [powerKey]: existingPower, [currentKey]: "" });
      }
      return;
    }

    onChangeValues({ [powerKey]: "", [currentKey]: "" });
  };

  return (
    <fieldset
      className="arction-power-modes-table"
      data-testid="power-mode-table"
      data-yaml-key={group}
    >
      <legend title={`YAML field: ${group}`}>
        {group === "power_draw"
          ? "Power Draw by PowerMode"
          : "Mode Limits by PowerMode"}{" "}
        <code className="arction-authoring-field__yaml-key">{group}</code>
      </legend>

      {group === "power_draw" ? (
        <div className="arction-power-modes-grid arction-power-modes-grid--draw">
          <div className="arction-power-mode-header">
            <span>Mode</span>
            <span title="YAML fields: power_w / current_a">
              Draw{" "}
              <code className="arction-authoring-field__yaml-key">
                power_w / current_a
              </code>
            </span>
            <span>Unit</span>
          </div>
          {modes.map((mode) => {
            const unit = resolveDrawUnit(mode);
            const isActive = mode === activePowerMode;
            const powerKey = powerDrawKey(mode, "power_w");
            const currentKey = powerDrawKey(mode, "current_a");
            const powerVal = (values[powerKey] ?? "").trim();
            const currentVal = (values[currentKey] ?? "").trim();
            const hasConflict = Boolean(powerVal && currentVal);
            const activeKey = unit === "W" ? powerKey : currentKey;
            const otherKey = unit === "W" ? currentKey : powerKey;
            const fieldLabel =
              unit === "W" ? `power_w (${mode})` : `current_a (${mode})`;
            const inputValue = values[activeKey] ?? "";

            return (
              <div
                key={mode}
                className={`arction-power-mode-row${isActive ? " arction-power-mode-row--active" : ""}${hasConflict ? " arction-power-mode-row--conflict" : ""}`}
                data-power-mode={mode}
                data-active-mode={isActive ? "true" : "false"}
              >
                <span className="arction-power-mode-name arction-mono">
                  <span>{mode}</span>
                  {isActive && (
                    <span className="arction-power-mode-badge">active</span>
                  )}
                </span>
                <input
                  type="number"
                  step="any"
                  min="0"
                  aria-label={fieldLabel}
                  disabled={busy}
                  placeholder={unit === "W" ? "W" : "A"}
                  value={inputValue}
                  onChange={(e) =>
                    onChangeValues({
                      [activeKey]: e.target.value,
                      [otherKey]: "",
                    })
                  }
                />
                <div
                  className="arction-unit-toggle"
                  role="group"
                  aria-label={`Draw unit for ${mode}`}
                >
                  <button
                    type="button"
                    className={`arction-unit-toggle__btn${unit === "W" && !hasConflict ? " arction-unit-toggle__btn--active" : ""}`}
                    aria-label={`W unit (${mode})`}
                    aria-pressed={unit === "W" && !hasConflict}
                    disabled={busy}
                    onClick={() => handleToggleUnit(mode, "W")}
                  >
                    W
                  </button>
                  <button
                    type="button"
                    className={`arction-unit-toggle__btn${unit === "A" && !hasConflict ? " arction-unit-toggle__btn--active" : ""}`}
                    aria-label={`A unit (${mode})`}
                    aria-pressed={unit === "A" && !hasConflict}
                    disabled={busy}
                    onClick={() => handleToggleUnit(mode, "A")}
                  >
                    A
                  </button>
                </div>
                {hasConflict && (
                  <div className="arction-power-mode-conflict" role="alert">
                    Conflict: both power_w ({powerVal} W) and current_a (
                    {currentVal} A) are set. Choose W or A to resolve.
                  </div>
                )}
              </div>
            );
          })}
        </div>
      ) : (
        <div className="arction-power-modes-grid arction-power-modes-grid--limits">
          <div className="arction-power-mode-header">
            <span>Mode</span>
            <span title="YAML field: max_current_a" data-yaml-key="max_current_a">
              Max Current (A){" "}
              <code className="arction-authoring-field__yaml-key">
                max_current_a
              </code>
            </span>
            <span title="YAML field: max_power_w" data-yaml-key="max_power_w">
              Max Power (W){" "}
              <code className="arction-authoring-field__yaml-key">
                max_power_w
              </code>
            </span>
          </div>
          {modes.map((mode) => {
            const isActive = mode === activePowerMode;
            const currentKey = modeLimitKey(mode, "max_current_a");
            const powerKey = modeLimitKey(mode, "max_power_w");
            return (
              <div
                key={mode}
                className={`arction-power-mode-row${isActive ? " arction-power-mode-row--active" : ""}`}
                data-power-mode={mode}
                data-active-mode={isActive ? "true" : "false"}
              >
                <span className="arction-power-mode-name arction-mono">
                  <span>{mode}</span>
                  {isActive && (
                    <span className="arction-power-mode-badge">active</span>
                  )}
                </span>
                <div className="arction-unit-field">
                  <input
                    type="number"
                    step="any"
                    min="0"
                    aria-label={`max_current_a (${mode})`}
                    disabled={busy}
                    value={values[currentKey] ?? ""}
                    onChange={(e) =>
                      onChangeValues({ [currentKey]: e.target.value })
                    }
                  />
                  <span className="arction-unit-field__tag" aria-hidden="true">
                    A
                  </span>
                </div>
                <div className="arction-unit-field">
                  <input
                    type="number"
                    step="any"
                    min="0"
                    aria-label={`max_power_w (${mode})`}
                    disabled={busy}
                    value={values[powerKey] ?? ""}
                    onChange={(e) =>
                      onChangeValues({ [powerKey]: e.target.value })
                    }
                  />
                  <span className="arction-unit-field__tag" aria-hidden="true">
                    W
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </fieldset>
  );
}
