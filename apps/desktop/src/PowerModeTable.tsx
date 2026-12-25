import { useState } from "react";
import type { ModeFieldGroup, Values } from "./authoringFields";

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
    const powerVal = (values[`power_draw.${mode}.power_w`] ?? "").trim();
    const currentVal = (values[`power_draw.${mode}.current_a`] ?? "").trim();
    if (currentVal && !powerVal) return "A";
    if (powerVal && !currentVal) return "W";
    return unitOverrides[mode] ?? "W";
  };

  const handleToggleUnit = (mode: string, nextUnit: DrawUnit) => {
    const prevUnit = resolveDrawUnit(mode);
    setUnitOverrides((prev) => ({ ...prev, [mode]: nextUnit }));
    if (prevUnit === nextUnit) return;

    const powerKey = `power_draw.${mode}.power_w`;
    const currentKey = `power_draw.${mode}.current_a`;
    const existingPower = (values[powerKey] ?? "").trim();
    const existingCurrent = (values[currentKey] ?? "").trim();

    if (nextUnit === "A") {
      const carry = existingCurrent || existingPower;
      onChangeValues({ [currentKey]: carry, [powerKey]: "" });
    } else {
      const carry = existingPower || existingCurrent;
      onChangeValues({ [powerKey]: carry, [currentKey]: "" });
    }
  };

  return (
    <fieldset
      className="arction-power-modes-table"
      data-testid="power-mode-table"
    >
      <legend>
        {group === "power_draw"
          ? "Power Draw by PowerMode"
          : "Mode Limits by PowerMode"}
      </legend>

      {group === "power_draw" ? (
        <div className="arction-power-modes-grid arction-power-modes-grid--draw">
          <div className="arction-power-mode-header">
            <span>Mode</span>
            <span>Draw</span>
            <span>Unit</span>
          </div>
          {modes.map((mode) => {
            const unit = resolveDrawUnit(mode);
            const isActive = mode === activePowerMode;
            const powerKey = `power_draw.${mode}.power_w`;
            const currentKey = `power_draw.${mode}.current_a`;
            const activeKey = unit === "W" ? powerKey : currentKey;
            const otherKey = unit === "W" ? currentKey : powerKey;
            const fieldLabel =
              unit === "W" ? `power_w (${mode})` : `current_a (${mode})`;
            const inputValue = values[activeKey] ?? "";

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
                    className={`arction-unit-toggle__btn${unit === "W" ? " arction-unit-toggle__btn--active" : ""}`}
                    aria-label={`W unit (${mode})`}
                    aria-pressed={unit === "W"}
                    disabled={busy}
                    onClick={() => handleToggleUnit(mode, "W")}
                  >
                    W
                  </button>
                  <button
                    type="button"
                    className={`arction-unit-toggle__btn${unit === "A" ? " arction-unit-toggle__btn--active" : ""}`}
                    aria-label={`A unit (${mode})`}
                    aria-pressed={unit === "A"}
                    disabled={busy}
                    onClick={() => handleToggleUnit(mode, "A")}
                  >
                    A
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="arction-power-modes-grid arction-power-modes-grid--limits">
          <div className="arction-power-mode-header">
            <span>Mode</span>
            <span>Max A</span>
            <span>Max W</span>
          </div>
          {modes.map((mode) => {
            const isActive = mode === activePowerMode;
            const currentKey = `mode_limits.${mode}.max_current_a`;
            const powerKey = `mode_limits.${mode}.max_power_w`;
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
                <div className="arction-wizard-unit-field">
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
                  <span className="arction-wizard-unit-tag" aria-hidden="true">
                    A
                  </span>
                </div>
                <div className="arction-wizard-unit-field">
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
                  <span className="arction-wizard-unit-tag" aria-hidden="true">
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
