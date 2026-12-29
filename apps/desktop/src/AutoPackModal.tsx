import {
  ENTITY_KIND_LABELS,
  statusBadgeClass,
  type PagesModelBundle,
} from "@arction/ui";
import { useEffect, useState } from "react";
import {
  formatDesktopError,
  type DesktopBackend,
  type PackOptions,
  type PackPlan,
} from "./ipc";

export interface AutoPackModalProps {
  model: PagesModelBundle;
  backend: DesktopBackend;
  initialInterfaceId?: string;
  busy?: boolean;
  onApply: (options: PackOptions, expectedRevision: string) => Promise<void>;
  onClose: () => void;
}

export function AutoPackModal({
  model,
  backend,
  initialInterfaceId,
  busy = false,
  onApply,
  onClose,
}: AutoPackModalProps) {
  const [options, setOptions] = useState<PackOptions>(() =>
    initialInterfaceId ? { interface_ids: [initialInterfaceId] } : {},
  );
  const scopeSingle = Boolean(options.interface_ids);
  const [targetFileInput, setTargetFileInput] = useState("");
  const [plan, setPlan] = useState<PackPlan | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [applying, setApplying] = useState(false);

  const refresh = (single: boolean) => {
    const target = targetFileInput.trim();
    setPlan(null);
    setOptions({
      ...(single && initialInterfaceId ? { interface_ids: [initialInterfaceId] } : {}),
      ...(target ? { target_file: target } : {}),
    });
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !applying) {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [applying, onClose]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    void backend
      .previewAutoPack(options)
      .then((nextPlan) => {
        if (!active) return;
        setPlan(nextPlan);
        setTargetFileInput(nextPlan.target_file);
      })
      .catch((err: unknown) => {
        if (!active) return;
        setPlan(null);
        setError(formatDesktopError(err).message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [backend, options]);

  const targetInterface = initialInterfaceId
    ? model.model.interfaces.find((iface) => iface.id === initialInterfaceId)
    : undefined;

  const existingCommFiles = Array.from(
    new Set(
      [
        ...(model.model.pdus ?? []),
        ...(model.model.frames ?? []),
        ...(model.model.schedule_tables ?? []),
        ...(model.model.socket_connections ?? []),
        ...(model.model.service_bindings ?? []),
      ]
        .map((entity) => entity.source_file)
        .filter((file): file is string => Boolean(file)),
    ),
  ).sort();

  const handleConfirm = async () => {
    if (!plan || !canApply) return;
    setApplying(true);
    setError(null);
    try {
      await onApply(options, plan.plan_revision);
      onClose();
    } catch (err: unknown) {
      setPlan(null);
      setError(formatDesktopError(err).message);
    } finally {
      setApplying(false);
    }
  };

  const canApply =
    !loading &&
    !busy &&
    !applying &&
    plan?.target_file === targetFileInput.trim() &&
    !plan.has_conflicts &&
    (plan?.entities.length ?? 0) > 0;

  return (
    <div
      className="arction-modal-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget && !applying) {
          onClose();
        }
      }}
    >
      <div
        className="arction-modal arction-modal--wide arction-autopack-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Auto-pack Assistant"
        data-testid="auto-pack-modal"
      >
        <div className="arction-modal__header">
          <div>
            <h2>Auto-pack Assistant</h2>
            <p className="arction-muted">
              Generates a deterministic draft (next free IDs in ascending period order; not a bus
              optimizer). Files are written atomically with comment-preserving YAML updates only
              after confirmation.
            </p>
          </div>
          <button
            type="button"
            className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
            disabled={applying}
            onClick={onClose}
          >
            Close
          </button>
        </div>

        <div className="arction-modal__body arction-autopack-body">
          <div className="arction-autopack-controls">
            {initialInterfaceId && (
              <div className="arction-autopack-scope" role="group" aria-label="Auto-pack scope">
                <label>
                  <input
                    type="radio"
                    name="autopack-scope"
                    checked={scopeSingle}
                    disabled={loading || applying}
                    onChange={() => refresh(true)}
                  />
                  <span>
                    Selected Interface:{" "}
                    <strong>{targetInterface?.name ?? initialInterfaceId}</strong>{" "}
                    <code className="arction-mono">({initialInterfaceId})</code>
                  </span>
                </label>
                <label>
                  <input
                    type="radio"
                    name="autopack-scope"
                    checked={!scopeSingle}
                    disabled={loading || applying}
                    onChange={() => refresh(false)}
                  />
                  <span>All unpacked cross-Node Interfaces</span>
                </label>
              </div>
            )}

            <form
              className="arction-autopack-target-row"
              onSubmit={(event) => {
                event.preventDefault();
                refresh(scopeSingle);
              }}
            >
              <label htmlFor="autopack-target-file">Target communication file</label>
              <input
                id="autopack-target-file"
                list="autopack-comm-files"
                value={targetFileInput}
                disabled={loading || applying}
                placeholder="communication/auto-pack.yaml"
                onChange={(event) => setTargetFileInput(event.target.value)}
              />
              <datalist id="autopack-comm-files">
                <option value="communication/auto-pack.yaml" />
                {existingCommFiles.map((file) => (
                  <option key={file} value={file} />
                ))}
              </datalist>
              <button
                type="submit"
                className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
                disabled={loading || applying}
              >
                Refresh Preview
              </button>
            </form>
          </div>

          {error && (
            <div role="alert" className="arction-desktop-error-box">
              {error}
            </div>
          )}

          {loading ? (
            <p className="arction-muted">Computing deterministic Packing draft…</p>
          ) : plan ? (
            <>
              <div
                className="arction-autopack-summary"
                data-testid="auto-pack-validation-summary"
              >
                <span className={statusBadgeClass(plan.preview_status)}>
                  Preview: {plan.preview_status.toUpperCase()}
                </span>
                <span>
                  <strong>{plan.entities.length}</strong>{" "}
                  {plan.entities.length === 1 ? "entity" : "entities"} to create
                </span>
                <span>
                  <strong>{plan.remaining_unpacked.length}</strong> remaining unpacked after apply
                </span>
                <span
                  className={
                    plan.has_conflicts
                      ? statusBadgeClass("error")
                      : statusBadgeClass("ok")
                  }
                >
                  {plan.has_conflicts
                    ? `${plan.conflict_messages.length} conflict(s)`
                    : "No conflicts"}
                </span>
              </div>

              {plan.has_conflicts && (
                <div
                  className="arction-autopack-conflicts"
                  role="alert"
                  data-testid="auto-pack-conflicts"
                >
                  <strong>Conflicts / Skipped Interfaces</strong>
                  <ul>
                    {plan.conflict_messages.map((msg, idx) => (
                      <li key={idx}>{msg}</li>
                    ))}
                  </ul>
                </div>
              )}

              {plan.entities.length === 0 ? (
                <p className="arction-muted" data-testid="auto-pack-empty">
                  {plan.has_conflicts || plan.skipped.length > 0
                    ? "No communication entities could be drafted for the selected Interface(s)."
                    : "All targeted cross-Node Interfaces are already Packed."}
                </p>
              ) : (
                <div className="arction-autopack-table-wrap">
                  <table
                    className="arction-autopack-table"
                    aria-label="Planned Auto-pack entities"
                  >
                    <thead>
                      <tr>
                        <th>Kind</th>
                        <th>ID</th>
                        <th>Interface</th>
                        <th>Draft Details</th>
                        <th>Target File</th>
                      </tr>
                    </thead>
                    <tbody>
                      {plan.entities.map((entity) => (
                        <tr key={`${entity.kind}:${entity.id}`}>
                          <td>{ENTITY_KIND_LABELS[entity.kind] ?? entity.kind}</td>
                          <td className="arction-mono">{entity.id}</td>
                          <td className="arction-mono">{entity.interface_id}</td>
                          <td>{entity.summary}</td>
                          <td className="arction-mono">{entity.target_file}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {plan.draft_yaml && (
                <details className="arction-autopack-yaml">
                  <summary>
                    Draft YAML Patch ({plan.file_patches[0]?.file ?? plan.target_file}
                    {plan.file_patches[0]?.existed ? " · comment-preserving append" : " · new file"}
                    )
                  </summary>
                  <pre className="arction-mono">{plan.draft_yaml}</pre>
                </details>
              )}
            </>
          ) : null}
        </div>

        <div className="arction-modal__footer">
          <button
            type="button"
            className="arction-desktop-btn arction-desktop-btn--secondary"
            disabled={applying}
            onClick={onClose}
          >
            Cancel
          </button>
          <button
            type="button"
            className="arction-desktop-btn"
            disabled={!canApply}
            data-testid="auto-pack-confirm-btn"
            onClick={() => void handleConfirm()}
          >
            {applying ? "Applying…" : "Apply Auto-pack"}
          </button>
        </div>
      </div>
    </div>
  );
}
