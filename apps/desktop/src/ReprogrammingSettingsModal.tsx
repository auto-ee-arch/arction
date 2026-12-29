import { useId, useState, type FormEvent } from "react";
import { FieldHeader } from "./authoringFields";
import { formatDesktopError, type ReprogrammingBudgetConfigInput } from "./ipc";

interface Props {
  initialEfficiency: number;
  initialWarningPct: number;
  initialErrorPct: number;
  busy: boolean;
  onSave: (config: ReprogrammingBudgetConfigInput) => Promise<void>;
  onClose: () => void;
}

export function ReprogrammingSettingsModal({
  initialEfficiency,
  initialWarningPct,
  initialErrorPct,
  busy,
  onSave,
  onClose,
}: Props) {
  const idPrefix = useId();
  const [efficiency, setEfficiency] = useState(String(initialEfficiency));
  const [warningPct, setWarningPct] = useState(String(initialWarningPct));
  const [errorPct, setErrorPct] = useState(String(initialErrorPct));
  const [error, setError] = useState<string | null>(null);

  const effId = `${idPrefix}-reprog-eff`;
  const warnId = `${idPrefix}-reprog-warn`;
  const errId = `${idPrefix}-reprog-err`;

  const parseNum = (raw: string): number => Number(raw.trim());

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError(null);
    const eff = parseNum(efficiency);
    const warn = parseNum(warningPct);
    const err = parseNum(errorPct);

    if (!Number.isFinite(eff) || eff <= 0 || eff > 1) {
      setError("Transfer efficiency must be a number in (0, 1] (default 0.5).");
      return;
    }
    if (!Number.isFinite(warn) || warn < 0 || !Number.isFinite(err) || err < 0 || warn > err) {
      setError("Thresholds must be finite numbers with 0 <= warning_pct <= error_pct.");
      return;
    }

    try {
      await onSave({
        efficiency: eff,
        warning_pct: warn,
        error_pct: err,
      });
      onClose();
    } catch (caught: unknown) {
      setError(formatDesktopError(caught).message);
    }
  };

  return (
    <div
      className="arction-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Reprogramming Budget Settings"
      data-testid="reprogramming-settings-modal"
    >
      <div className="arction-modal">
        <div className="arction-modal__header">
          <h2>Reprogramming Budget Settings</h2>
          <button
            type="button"
            className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
            disabled={busy}
            onClick={onClose}
          >
            Close
          </button>
        </div>
        <form onSubmit={(e) => void handleSubmit(e)}>
          <div className="arction-modal__body">
            <p className="arction-muted">
              Writes <code>budgets.reprogramming</code> in <code>arction.yaml</code> while preserving comments and other sections.
            </p>
            <div className="arction-authoring-form">
              <div className="arction-authoring-field" data-yaml-key="efficiency">
                <FieldHeader
                  label="Transfer Efficiency"
                  yamlKey="efficiency"
                  yamlPath="budgets.reprogramming.efficiency"
                  required
                  htmlFor={effId}
                />
                <input
                  id={effId}
                  type="number"
                  step="any"
                  min="0.01"
                  max="1"
                  value={efficiency}
                  disabled={busy}
                  onChange={(e) => setEfficiency(e.currentTarget.value)}
                />
              </div>
              <div className="arction-authoring-field" data-yaml-key="warning_pct">
                <FieldHeader
                  label="Warning Threshold (%)"
                  yamlKey="warning_pct"
                  yamlPath="budgets.reprogramming.warning_pct"
                  required
                  htmlFor={warnId}
                />
                <input
                  id={warnId}
                  type="number"
                  step="any"
                  min="0"
                  value={warningPct}
                  disabled={busy}
                  onChange={(e) => setWarningPct(e.currentTarget.value)}
                />
              </div>
              <div className="arction-authoring-field" data-yaml-key="error_pct">
                <FieldHeader
                  label="Error Threshold (%)"
                  yamlKey="error_pct"
                  yamlPath="budgets.reprogramming.error_pct"
                  required
                  htmlFor={errId}
                />
                <input
                  id={errId}
                  type="number"
                  step="any"
                  min="0"
                  value={errorPct}
                  disabled={busy}
                  onChange={(e) => setErrorPct(e.currentTarget.value)}
                />
              </div>
            </div>
            {error && (
              <div role="alert" className="arction-desktop-error-box">
                {error}
              </div>
            )}
          </div>
          <div className="arction-modal__footer">
            <button
              type="button"
              className="arction-desktop-btn arction-desktop-btn--secondary"
              disabled={busy}
              onClick={onClose}
            >
              Cancel
            </button>
            <button type="submit" className="arction-desktop-btn" disabled={busy}>
              Save Settings
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
