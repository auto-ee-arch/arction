import { useId, useState, type FormEvent } from "react";
import { FieldHeader } from "./authoringFields";
import { formatDesktopError, type ReprogrammingBudgetConfigInput } from "./ipc";
import { ModalDiscardConfirm, useModalCloseGuard } from "./modalGuard";

interface Props {
  initialConfig: Required<ReprogrammingBudgetConfigInput>;
  busy: boolean;
  onSave: (config: ReprogrammingBudgetConfigInput) => Promise<void>;
  onClose: () => void;
}

function parseRequiredNum(raw: string): number {
  const trimmed = raw.trim();
  return trimmed.length === 0 ? Number.NaN : Number(trimmed);
}

export function ReprogrammingSettingsModal({
  initialConfig,
  busy,
  onSave,
  onClose,
}: Props) {
  const idPrefix = useId();
  const initialEffStr = String(initialConfig.efficiency);
  const initialWarnStr = String(initialConfig.warning_pct);
  const initialErrStr = String(initialConfig.error_pct);

  const [efficiency, setEfficiency] = useState(initialEffStr);
  const [warningPct, setWarningPct] = useState(initialWarnStr);
  const [errorPct, setErrorPct] = useState(initialErrStr);
  const [error, setError] = useState<string | null>(null);

  const isDirty =
    efficiency !== initialEffStr ||
    warningPct !== initialWarnStr ||
    errorPct !== initialErrStr;

  const closeGuard = useModalCloseGuard({ isDirty, busy, onClose });

  const effId = `${idPrefix}-reprog-eff`;
  const warnId = `${idPrefix}-reprog-warn`;
  const errId = `${idPrefix}-reprog-err`;

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError(null);
    const eff = parseRequiredNum(efficiency);
    const warn = parseRequiredNum(warningPct);
    const err = parseRequiredNum(errorPct);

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
    <div className="arction-modal-backdrop" role="presentation">
      <div
        className="arction-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Reprogramming Budget Settings"
        data-testid="reprogramming-settings-modal"
      >
        <div className="arction-modal__header">
          <h3>Reprogramming Budget Settings</h3>
          <button
            type="button"
            className="arction-inspector__close"
            aria-label="Close reprogramming settings"
            disabled={busy}
            onClick={closeGuard.requestClose}
          >
            ×
          </button>
        </div>

        <ModalDiscardConfirm
          open={closeGuard.confirmDiscardOpen}
          busy={busy}
          onDiscard={closeGuard.confirmDiscard}
          onKeepEditing={closeGuard.cancelDiscard}
        />

        <form className="arction-authoring-form" noValidate onSubmit={(e) => void handleSubmit(e)}>
          <p className="arction-muted">
            Writes <code>budgets.reprogramming</code> in <code>arction.yaml</code> while preserving comments and other sections.
          </p>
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
              min="0"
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
          {error && (
            <div role="alert" className="arction-authoring-error">
              {error}
            </div>
          )}
          <div className="arction-authoring-form__actions">
            <button
              type="button"
              className="arction-desktop-btn arction-desktop-btn--secondary"
              disabled={busy}
              onClick={closeGuard.requestClose}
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
