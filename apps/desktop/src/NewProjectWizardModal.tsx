import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  WIZARD_STEPS,
  buildInitProjectRequest,
  createInitialWizardState,
  defaultMinimalNetworks,
  defaultMinimalNodes,
  defaultMinimalPowerRails,
  deriveProjectId,
  resolveTargetDir,
  type InitWizardState,
  type WizardStepId,
} from "./initWizardState";
import {
  formatDesktopError,
  type DesktopBackend,
  type InitProjectPreview,
  type InitProjectRequest,
  type InitTemplate,
} from "./ipc";
import { ModalDiscardConfirm, useModalCloseGuard } from "./modalGuard";
import { WizardBackboneStep } from "./wizard/WizardBackboneStep";
import { WizardBasicsStep } from "./wizard/WizardBasicsStep";
import { WizardConfigStep } from "./wizard/WizardConfigStep";
import { WizardGovernanceStep } from "./wizard/WizardGovernanceStep";
import { WizardReviewStep } from "./wizard/WizardReviewStep";

export interface NewProjectWizardModalProps {
  backend: DesktopBackend;
  onCreateProject: (request: InitProjectRequest) => Promise<void>;
  onClose: () => void;
}

function stepOffset(step: WizardStepId, delta: -1 | 1): WizardStepId {
  const index = WIZARD_STEPS.findIndex((s) => s.id === step);
  const nextIndex = Math.max(0, Math.min(WIZARD_STEPS.length - 1, index + delta));
  return WIZARD_STEPS[nextIndex].id;
}

export function NewProjectWizardModal({
  backend,
  onCreateProject,
  onClose,
}: NewProjectWizardModalProps) {
  const initialStateRef = useRef<string | null>(null);
  const [step, setStep] = useState<WizardStepId>(1);
  const [state, setState] = useState<InitWizardState>(() => {
    const initial = createInitialWizardState();
    initialStateRef.current = JSON.stringify(initial);
    return initial;
  });
  const [preview, setPreview] = useState<InitProjectPreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [browseError, setBrowseError] = useState<string | null>(null);
  const [pendingBlankSwitch, setPendingBlankSwitch] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const previewSeqRef = useRef(0);

  const isDirty = useMemo(
    () => JSON.stringify(state) !== initialStateRef.current,
    [state],
  );
  const closeGuard = useModalCloseGuard({
    isDirty,
    busy: creating,
    onClose,
  });

  const resolvedTargetDir = useMemo(
    () => resolveTargetDir(state.targetDir, state.subfolder),
    [state.targetDir, state.subfolder],
  );

  const requestPayload = useMemo(() => buildInitProjectRequest(state), [state]);

  const runPreview = useCallback(
    async (req: InitProjectRequest) => {
      const seq = ++previewSeqRef.current;
      setPreviewLoading(true);
      setPreviewError(null);
      try {
        const result = await backend.previewInitProject(req);
        if (seq === previewSeqRef.current) {
          setPreview(result);
        }
      } catch (err: unknown) {
        if (seq === previewSeqRef.current) {
          setPreview(null);
          setPreviewError(formatDesktopError(err).message);
        }
      } finally {
        if (seq === previewSeqRef.current) {
          setPreviewLoading(false);
        }
      }
    },
    [backend],
  );

  useEffect(() => {
    if (step !== 1 && pendingBlankSwitch) {
      setPendingBlankSwitch(false);
    }
  }, [step, pendingBlankSwitch]);

  useEffect(() => {
    if (step === 5) {
      setCreateError(null);
      void runPreview(requestPayload);
    }
  }, [step, requestPayload, runPreview]);

  const handleBrowse = async () => {
    setBrowseError(null);
    try {
      const picked = await backend.pickProjectDirectory();
      if (picked) {
        setState((prev) => {
          const next = { ...prev, targetDir: picked };
          return { ...next, projectId: deriveProjectId(next) };
        });
      }
    } catch (err: unknown) {
      setBrowseError(formatDesktopError(err).message);
    }
  };

  const handleTemplateChange = (template: InitTemplate) => {
    if (state.template === template) {
      setPendingBlankSwitch(false);
      return;
    }
    const hasBackboneEntities =
      state.nodes.length > 0 ||
      state.networks.length > 0 ||
      state.powerRails.length > 0;
    if (
      state.template === "minimal" &&
      template === "blank" &&
      state.backboneCustomized &&
      hasBackboneEntities
    ) {
      setPendingBlankSwitch(true);
      return;
    }
    setPendingBlankSwitch(false);
    setState((prev) => {
      if (prev.template === template) return prev;
      const defaultDomain = prev.domains[0]?.id ?? "domain-platform";
      if (prev.backboneCustomized) {
        return { ...prev, template };
      }
      return {
        ...prev,
        template,
        nodes: template === "minimal" ? defaultMinimalNodes(defaultDomain) : [],
        networks: template === "minimal" ? defaultMinimalNetworks(defaultDomain) : [],
        powerRails: template === "minimal" ? defaultMinimalPowerRails(defaultDomain) : [],
      };
    });
  };

  const handleConfirmBlankSwitch = (mode: "clear" | "keep") => {
    setPendingBlankSwitch(false);
    setState((prev) =>
      mode === "clear"
        ? {
            ...prev,
            template: "blank",
            nodes: [],
            networks: [],
            powerRails: [],
            backboneCustomized: false,
          }
        : {
            ...prev,
            template: "blank",
          },
    );
  };

  const handleCreateConfirm = async () => {
    if (creating || previewLoading || !preview?.can_create) return;
    setCreating(true);
    setCreateError(null);
    try {
      await onCreateProject(requestPayload);
      onClose();
    } catch (err: unknown) {
      setCreateError(formatDesktopError(err).message);
    } finally {
      setCreating(false);
    }
  };

  const canAdvanceFromStep1 = state.targetDir.trim().length > 0;
  const activeStepMeta = WIZARD_STEPS[step - 1];

  return (
    <div className="arction-modal-backdrop" role="presentation">
      <div
        className="arction-modal arction-wizard-modal"
        role="dialog"
        aria-modal="true"
        aria-label="New Architecture Project"
      >
        <div className="arction-modal__header">
          <div>
            <h3>New Architecture Project</h3>
            <div className="arction-wizard-step-label">
              Step {step} of {WIZARD_STEPS.length}: {activeStepMeta.title}
            </div>
          </div>
          <button
            type="button"
            className="arction-inspector__close"
            aria-label="Close wizard"
            disabled={creating}
            onClick={closeGuard.requestClose}
          >
            ×
          </button>
        </div>

        <ModalDiscardConfirm
          open={closeGuard.confirmDiscardOpen}
          busy={creating}
          onDiscard={closeGuard.confirmDiscard}
          onKeepEditing={closeGuard.cancelDiscard}
        />

        <ol className="arction-wizard-stepper" aria-label="Wizard steps">
          {WIZARD_STEPS.map((s) => {
            const stepDisabled = creating || (s.id > 1 && !canAdvanceFromStep1);
            return (
              <li key={s.id} className="arction-wizard-stepper__slot">
                <button
                  type="button"
                  className={`arction-wizard-stepper__item${
                    s.id === step
                      ? " arction-wizard-stepper__item--active"
                      : s.id < step
                        ? " arction-wizard-stepper__item--done"
                        : ""
                  }`}
                  aria-current={s.id === step ? "step" : undefined}
                  disabled={stepDisabled}
                  onClick={() => setStep(s.id)}
                >
                  <span className="arction-wizard-stepper__num">{s.id}</span>
                  <span>{s.title}</span>
                </button>
              </li>
            );
          })}
        </ol>

        <div className="arction-wizard-body">
          {step === 1 && (
            <WizardBasicsStep
              state={state}
              resolvedTargetDir={resolvedTargetDir}
              browseError={browseError}
              pendingBlankSwitch={pendingBlankSwitch}
              setState={setState}
              onBrowse={() => void handleBrowse()}
              onClearBrowseError={() => setBrowseError(null)}
              onTemplateChange={handleTemplateChange}
              onConfirmBlankSwitch={handleConfirmBlankSwitch}
              onCancelBlankSwitch={() => setPendingBlankSwitch(false)}
            />
          )}
          {step === 2 && <WizardGovernanceStep state={state} setState={setState} />}
          {step === 3 && <WizardConfigStep state={state} setState={setState} />}
          {step === 4 && <WizardBackboneStep state={state} setState={setState} />}
          {step === 5 && (
            <WizardReviewStep
              state={state}
              resolvedTargetDir={resolvedTargetDir}
              preview={preview}
              previewLoading={previewLoading}
              previewError={previewError}
              creating={creating}
              createError={createError}
              onRefreshPreview={() => void runPreview(requestPayload)}
            />
          )}
        </div>

        <div className="arction-wizard-footer">
          <div className="arction-wizard-footer__nav">
            {step > 1 && (
              <button
                type="button"
                className="arction-desktop-btn arction-desktop-btn--secondary"
                disabled={creating}
                onClick={() => setStep((s) => stepOffset(s, -1))}
              >
                Back
              </button>
            )}
            {step < 5 ? (
              <button
                type="button"
                className="arction-desktop-btn"
                disabled={step === 1 && !canAdvanceFromStep1}
                onClick={() => setStep((s) => stepOffset(s, 1))}
              >
                Next
              </button>
            ) : (
              <button
                type="button"
                className="arction-desktop-btn"
                disabled={creating || previewLoading || !preview?.can_create}
                onClick={() => void handleCreateConfirm()}
              >
                {creating ? "Creating…" : "Create & Open Project"}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
