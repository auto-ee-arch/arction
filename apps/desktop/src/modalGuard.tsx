import { useCallback, useEffect, useRef, useState } from "react";

export interface UseModalCloseGuardOptions {
  isDirty: boolean;
  busy: boolean;
  onClose: () => void;
}

export interface ModalCloseGuard {
  confirmDiscardOpen: boolean;
  requestClose: () => void;
  confirmDiscard: () => void;
  cancelDiscard: () => void;
}

export function useModalCloseGuard({
  isDirty,
  busy,
  onClose,
}: UseModalCloseGuardOptions): ModalCloseGuard {
  const [confirmDiscardOpen, setConfirmDiscardOpen] = useState(false);

  const requestClose = useCallback(() => {
    if (busy) return;
    if (isDirty) {
      setConfirmDiscardOpen(true);
    } else {
      onClose();
    }
  }, [busy, isDirty, onClose]);

  useEffect(() => {
    if (!isDirty && confirmDiscardOpen) {
      setConfirmDiscardOpen(false);
    }
  }, [isDirty, confirmDiscardOpen]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || busy) return;
      event.preventDefault();
      if (confirmDiscardOpen) {
        setConfirmDiscardOpen(false);
        return;
      }
      requestClose();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [busy, confirmDiscardOpen, requestClose]);

  const confirmDiscard = useCallback(() => {
    setConfirmDiscardOpen(false);
    onClose();
  }, [onClose]);

  const cancelDiscard = useCallback(() => {
    setConfirmDiscardOpen(false);
  }, []);

  return {
    confirmDiscardOpen,
    requestClose,
    confirmDiscard,
    cancelDiscard,
  };
}

export interface ModalDiscardConfirmProps {
  open: boolean;
  busy?: boolean;
  onDiscard: () => void;
  onKeepEditing: () => void;
}

export function ModalDiscardConfirm({
  open,
  busy = false,
  onDiscard,
  onKeepEditing,
}: ModalDiscardConfirmProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const el = containerRef.current;
    if (!el) return;
    if (typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "nearest" });
    }
    el.focus();
  }, [open]);

  if (!open) return null;
  return (
    <div
      ref={containerRef}
      tabIndex={-1}
      className="arction-warning-box arction-modal-discard-confirm"
      role="alertdialog"
      aria-label="Discard unsaved changes"
      data-testid="modal-discard-confirm"
    >
      <div>You have unsaved edits. Discard them and close?</div>
      <div className="arction-authoring-section__quick-actions">
        <button
          type="button"
          className="arction-desktop-btn arction-desktop-btn--danger arction-desktop-btn--sm"
          disabled={busy}
          onClick={onDiscard}
        >
          Discard Changes
        </button>
        <button
          type="button"
          className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
          disabled={busy}
          onClick={onKeepEditing}
        >
          Keep Editing
        </button>
      </div>
    </div>
  );
}
