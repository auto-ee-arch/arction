import { useEffect, useId, useRef, useState, type FormEvent } from "react";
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
  const [baseline, setBaseline] = useState(initialConfig);
  const [efficiency, setEfficiency] = useState(() => String(initialConfig.efficiency));
  const [warningPct, setWarningPct] = useState(() => String(initialConfig.warning_pct));
  const [errorPct, setErrorPct] = useState(() => String(initialConfig.error_pct));
  const [diskChangedNotice, setDiskChangedNotice] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const baselineEffStr = String(baseline.efficiency);
  const baselineWarnStr = String(baseline.warning_pct);
  const baselineErrStr = String(baseline.error_pct);

  const effDirty = efficiency !== baselineEffStr;
  const warnDirty = warningPct !== baselineWarnStr;
  const errDirty = errorPct !== baselineErrStr;
  const isDirty = effDirty || warnDirty || errDirty;

  const latestSig = `${initialConfig.efficiency}|${initialConfig.warning_pct}|${initialConfig.error_pct}`;
  const lastSigRef = useRef(latestSig);
  const isDirtyRef = useRef(isDirty);
  isDirtyRef.current = isDirty;

  useEffect(() => {
    if (lastSigRef.current === latestSig) return;
    lastSigRef.current = latestSig;
    if (!isDirtyRef.current) {
      setBaseline(initialConfig);
      setEfficiency(String(initialConfig.efficiency));
      setWarningPct(String(initialConfig.warning_pct));
      setErrorPct(String(initialConfig.error_pct));
      setDiskChangedNotice(false);
      setError(null);
    } else {
      setDiskChangedNotice(true);
    }
  }, [initialConfig, latestSig]);

  const reloadFromDisk = () => {
    setBaseline(initialConfig);
    setEfficiency(String(initialConfig.efficiency));
    setWarningPct(String(initialConfig.warning_pct));
    setErrorPct(String(initialConfig.error_pct));
    setDiskChangedNotice(false);
    setError(null);
  };

  const closeGuard = useModalCloseGuard({ isDirty, busy, onClose });

  const effId = `${idPrefix}-reprog-eff`;
  const warnId = `${idPrefix}-reprog-warn`;
  const errId = `${idPrefix}-reprog-err`;

  const submitSettings = async (overwriteDisk: boolean) => {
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

    const patch: ReprogrammingBudgetConfigInput = {};
    if (overwriteDisk ? eff !== initialConfig.efficiency || effDirty : effDirty && eff !== baseline.efficiency) {
      patch.efficiency = eff;
    }
    if (overwriteDisk ? warn !== initialConfig.warning_pct || warnDirty : warnDirty && warn !== baseline.warning_pct) {
      patch.warning_pct = warn;
    }
    if (overwriteDisk ? err !== initialConfig.error_pct || errDirty : errDirty && err !== baseline.error_pct) {
      patch.error_pct = err;
    }

    if (Object.keys(patch).length === 0) {
      onClose();
      return;
    }

    try {
      await onSave(patch);
      onClose();
    } catch (caught: unknown) {
      setError(formatDesktopError(caught).message);
    }
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    await submitSettings(false);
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
          {diskChangedNotice && (
            <div
              className="arction-authoring-error arction-authoring-disk-notice"
              role="status"
              data-testid="reprogramming-disk-changed-notice"
            >
              <div>
                Reprogramming budget settings changed on disk while you have unsaved edits.
              </div>
              <div className="arction-authoring-section__quick-actions">
                <button
                  type="button"
                  className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
                  disabled={busy}
                  onClick={reloadFromDisk}
                >
                  Reload from Disk
                </button>
                <button
                  type="button"
                  className="arction-desktop-btn arction-desktop-btn--sm"
                  disabled={busy}
                  onClick={() => void submitSettings(true)}
                >
                  Overwrite Disk
                </button>
              </div>
            </div>
          )}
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
