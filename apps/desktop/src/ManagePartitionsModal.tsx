import { useMemo, useState } from "react";
import type { PagesModelBundle } from "@arction/ui";
import { ModalDiscardConfirm, useModalCloseGuard } from "./modalGuard";
import {
  collectOtherEntityIds,
  nextPartitionDraft,
  parsePartitionDrafts,
  partitionsEqual,
  type PartitionDraft,
} from "./partitionHelpers";

export interface ManagePartitionsModalProps {
  model: PagesModelBundle;
  nodeId: string;
  draftPartitions: PartitionDraft[];
  saveDirectly: boolean;
  busy?: boolean;
  onCommit: (partitions: PartitionDraft[]) => Promise<void>;
  onClose: () => void;
}

export function ManagePartitionsModal({
  model,
  nodeId,
  draftPartitions: initialDrafts,
  saveDirectly,
  busy = false,
  onCommit,
  onClose,
}: ManagePartitionsModalProps) {
  const [drafts, setDrafts] = useState<PartitionDraft[]>(() =>
    initialDrafts.map((p) => ({ ...p })),
  );
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const isBusy = busy || submitting;
  const isDirty = useMemo(
    () => !partitionsEqual(drafts, initialDrafts),
    [drafts, initialDrafts],
  );
  const closeGuard = useModalCloseGuard({
    isDirty,
    busy: isBusy,
    onClose,
  });

  const otherEntityIds = useMemo(
    () => collectOtherEntityIds(model, nodeId),
    [model, nodeId],
  );

  const removedAllocatedWarnings = useMemo(() => {
    const remainingIds = new Set(drafts.map((d) => d.id.trim()).filter(Boolean));
    const node = model.model.nodes.find((n) => n.id === nodeId);
    if (!node) return [];
    const removedIds = new Set(
      node.partitions
        .map((p) => p.id)
        .filter((id) => !remainingIds.has(id)),
    );
    if (removedIds.size === 0) return [];
    return model.model.function_allocations.filter(
      (alloc) =>
        alloc.node === nodeId &&
        alloc.partition != null &&
        removedIds.has(alloc.partition),
    );
  }, [drafts, model, nodeId]);

  const unpartitionedAllocatedWarnings = useMemo(() => {
    if (drafts.length === 0) return [];
    return model.model.function_allocations.filter(
      (alloc) => alloc.node === nodeId && !alloc.partition,
    );
  }, [drafts.length, model, nodeId]);

  const updateField = (
    idx: number,
    key: keyof PartitionDraft,
    value: string,
  ) => {
    setDrafts((prev) =>
      prev.map((row, i) => (i === idx ? { ...row, [key]: value } : row)),
    );
    setError(null);
  };

  const handleAdd = () => {
    setDrafts((prev) => [
      ...prev,
      nextPartitionDraft(nodeId, prev, otherEntityIds),
    ]);
    setError(null);
  };

  const handleRemove = (idx: number) => {
    setDrafts((prev) => prev.filter((_, i) => i !== idx));
    setError(null);
  };

  const handleCommit = async () => {
    if (isBusy) return;
    setError(null);
    try {
      parsePartitionDrafts(drafts, otherEntityIds);
      setSubmitting(true);
      await onCommit(drafts);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="arction-modal-backdrop" role="presentation">
      <div
        className="arction-modal arction-partitions-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Manage Compute Partitions"
      >
        <div className="arction-modal__header">
          <div>
            <h3>Manage Compute Partitions</h3>
            <div className="arction-modal__subtitle arction-mono">
              Node: {nodeId} · {drafts.length} partition(s)
            </div>
          </div>
          <button
            type="button"
            className="arction-inspector__close"
            aria-label="Close partition manager"
            disabled={isBusy}
            onClick={closeGuard.requestClose}
          >
            ×
          </button>
        </div>

        <ModalDiscardConfirm
          open={closeGuard.confirmDiscardOpen}
          busy={isBusy}
          onDiscard={closeGuard.confirmDiscard}
          onKeepEditing={closeGuard.cancelDiscard}
        />

        <div className="arction-table-modal__wrap">
          {drafts.length === 0 ? (
            <p className="arction-muted arction-table-modal__empty">
              No ComputePartitions defined yet. Click + Add Partition below to
              model isolated compute resource pools (e.g., Application SoC,
              Safety MCU, NPU).
            </p>
          ) : (
            <>
              <div className="arction-partitions-table-row arction-table-modal__headers">
                <span title="YAML field: id" data-yaml-key="id">ID *</span>
                <span title="YAML field: name" data-yaml-key="name">Name *</span>
                <span title="YAML field: compute_capacity.cpu_cores" data-yaml-key="cpu_cores">CPU (cores)</span>
                <span title="YAML field: compute_capacity.ram_mb" data-yaml-key="ram_mb">RAM (MB)</span>
                <span title="YAML field: compute_capacity.flash_mb" data-yaml-key="flash_mb">Flash (MB)</span>
                <span title="YAML field: compute_capacity.npu_tops" data-yaml-key="npu_tops">NPU (TOPS)</span>
                <span title="YAML field: description" data-yaml-key="description">Description</span>
                <span aria-hidden="true" />
              </div>
              {drafts.map((part, idx) => (
                <div key={idx} className="arction-partitions-table-row">
                  <input
                    aria-label={`Partition ${idx + 1} ID`}
                    disabled={isBusy}
                    value={part.id}
                    onChange={(e) => updateField(idx, "id", e.target.value)}
                  />
                  <input
                    aria-label={`Partition ${idx + 1} Name`}
                    disabled={isBusy}
                    value={part.name}
                    onChange={(e) => updateField(idx, "name", e.target.value)}
                  />
                  <input
                    type="number"
                    step="any"
                    min="0"
                    aria-label={`Partition ${idx + 1} CPU (cores)`}
                    disabled={isBusy}
                    value={part.cpu_cores}
                    onChange={(e) =>
                      updateField(idx, "cpu_cores", e.target.value)
                    }
                  />
                  <input
                    type="number"
                    step="any"
                    min="0"
                    aria-label={`Partition ${idx + 1} RAM (MB)`}
                    disabled={isBusy}
                    value={part.ram_mb}
                    onChange={(e) => updateField(idx, "ram_mb", e.target.value)}
                  />
                  <input
                    type="number"
                    step="any"
                    min="0"
                    aria-label={`Partition ${idx + 1} Flash (MB)`}
                    disabled={isBusy}
                    value={part.flash_mb}
                    onChange={(e) =>
                      updateField(idx, "flash_mb", e.target.value)
                    }
                  />
                  <input
                    type="number"
                    step="any"
                    min="0"
                    aria-label={`Partition ${idx + 1} NPU (TOPS)`}
                    disabled={isBusy}
                    value={part.npu_tops}
                    onChange={(e) =>
                      updateField(idx, "npu_tops", e.target.value)
                    }
                  />
                  <input
                    aria-label={`Partition ${idx + 1} Description`}
                    disabled={isBusy}
                    value={part.description}
                    onChange={(e) =>
                      updateField(idx, "description", e.target.value)
                    }
                  />
                  <div className="arction-table-modal__actions">
                    <button
                      type="button"
                      className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
                      disabled={isBusy}
                      onClick={() => handleRemove(idx)}
                    >
                      Remove
                    </button>
                  </div>
                </div>
              ))}
            </>
          )}
        </div>

        {removedAllocatedWarnings.length > 0 && (
          <div className="arction-warning-box" role="status">
            Removing partition(s) still referenced by{" "}
            {removedAllocatedWarnings.length} FunctionAllocation(s):{" "}
            <span className="arction-mono">
              {removedAllocatedWarnings.map((a) => a.id).join(", ")}
            </span>
            . Reallocate or remove those allocations to resolve validation
            errors.
          </div>
        )}

        {unpartitionedAllocatedWarnings.length > 0 && (
          <div className="arction-warning-box" role="status">
            Adding ComputePartitions requires assigning a partition to{" "}
            {unpartitionedAllocatedWarnings.length} existing unpartitioned
            FunctionAllocation(s):{" "}
            <span className="arction-mono">
              {unpartitionedAllocatedWarnings.map((a) => a.id).join(", ")}
            </span>
            .
          </div>
        )}

        {error && (
          <div className="arction-authoring-error" role="alert">
            {error}
          </div>
        )}

        <div className="arction-table-modal__footer">
          <button
            type="button"
            className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
            disabled={isBusy}
            onClick={handleAdd}
          >
            + Add Partition
          </button>

          <div className="arction-authoring-section__quick-actions">
            <button
              type="button"
              className="arction-desktop-btn arction-desktop-btn--secondary"
              disabled={isBusy}
              onClick={closeGuard.requestClose}
            >
              Cancel
            </button>
            <button
              type="button"
              className="arction-desktop-btn"
              disabled={isBusy}
              onClick={() => void handleCommit()}
            >
              {submitting
                ? "Saving…"
                : saveDirectly
                  ? "Save Partitions"
                  : "Apply Partitions"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
