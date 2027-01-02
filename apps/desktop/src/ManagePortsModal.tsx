import type { PagesModelBundle } from "@arction/ui";
import { useMemo, useState } from "react";
import { linkNetwork } from "./linkPorts";
import { Fields, protocolFields } from "./authoringFields";
import type { Values } from "./authoringFields";
import {
  PORT_TECHNOLOGY_OPTIONS,
  defaultBandwidthForPhy,
  defaultPhyForTechnology,
  defaultPortPrefixForTechnology,
  phyStandardsForTechnology,
  portPhyOptions,
  portTechnologyOptions,
} from "./communicationCatalog";
import { ModalDiscardConfirm, useModalCloseGuard } from "./modalGuard";
import {
  duplicatePort,
  generateBatchPorts,
  nextPortNumber,
  parsePorts,
  portsEqual,
  updatePortField,
} from "./portHelpers";

export interface ManagePortsModalProps {
  model?: PagesModelBundle;
  nodeId: string;
  draftPorts: Values[];
  savedPorts: Values[];
  saveDirectly: boolean;
  busy?: boolean;
  onCommit: (ports: Values[]) => Promise<void>;
  onClose: () => void;
}

interface BatchFormState {
  technology: string;
  phy: string;
  maxBandwidthMbps: string;
  count: string;
  prefix: string;
  prefixCustomized: boolean;
  startIndex: string;
}

function createInitialBatchForm(existingPorts: Values[]): BatchFormState {
  const technology = "ethernet";
  const phy = defaultPhyForTechnology(technology);
  const bw = defaultBandwidthForPhy(phy);
  const prefix = defaultPortPrefixForTechnology(technology);
  return {
    technology,
    phy,
    maxBandwidthMbps: bw !== undefined ? String(bw) : "",
    count: "4",
    prefix,
    prefixCustomized: false,
    startIndex: String(nextPortNumber(existingPorts, prefix)),
  };
}

export function ManagePortsModal({
  model, nodeId,
  draftPorts: initialDraftPorts,
  savedPorts,
  saveDirectly,
  busy = false,
  onCommit,
  onClose,
}: ManagePortsModalProps) {
  const [draftPorts, setDraftPorts] = useState<Values[]>(() =>
    initialDraftPorts.map((p) => ({ ...p })),
  );
  const [batchForm, setBatchForm] = useState<BatchFormState>(() =>
    createInitialBatchForm(initialDraftPorts),
  );
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const isBusy = busy || submitting;
  const isDirty = useMemo(
    () => !portsEqual(draftPorts, initialDraftPorts),
    [draftPorts, initialDraftPorts],
  );
  const closeGuard = useModalCloseGuard({
    isDirty,
    busy: isBusy,
    onClose,
  });
  const batchPhyOptions = phyStandardsForTechnology(batchForm.technology);

  const savedPortById = useMemo(() => {
    const map = new Map<string, Values>();
    for (const saved of savedPorts) {
      const id = (saved.id ?? "").trim();
      if (id) map.set(id, saved);
    }
    return map;
  }, [savedPorts]);

  const effectivePrefix = (form: BatchFormState) =>
    form.prefix.trim() || defaultPortPrefixForTechnology(form.technology);

  const commitPortList = (nextPorts: Values[], nextForm = batchForm) => {
    setDraftPorts(nextPorts);
    setBatchForm({
      ...nextForm,
      startIndex: String(nextPortNumber(nextPorts, effectivePrefix(nextForm))),
    });
    setError(null);
  };

  const handleBatchTechChange = (nextTech: string) => {
    const nextPhy = defaultPhyForTechnology(nextTech);
    const nextBw = defaultBandwidthForPhy(nextPhy);
    const nextPrefix = batchForm.prefixCustomized
      ? batchForm.prefix
      : defaultPortPrefixForTechnology(nextTech);
    setBatchForm({
      ...batchForm,
      technology: nextTech,
      phy: nextPhy,
      maxBandwidthMbps: nextBw !== undefined ? String(nextBw) : "",
      prefix: nextPrefix,
      startIndex: String(nextPortNumber(draftPorts, nextPrefix)),
    });
    setError(null);
  };

  const handleBatchPhyChange = (nextPhy: string) => {
    const nextBw = defaultBandwidthForPhy(nextPhy);
    setBatchForm((prev) => ({
      ...prev,
      phy: nextPhy,
      maxBandwidthMbps: nextBw !== undefined ? String(nextBw) : prev.maxBandwidthMbps,
    }));
    setError(null);
  };

  const handleBatchAdd = (countOverride?: number) => {
    const parsedCount = countOverride ?? Number(batchForm.count);
    if (!Number.isSafeInteger(parsedCount) || parsedCount < 1 || parsedCount > 64) {
      setError("Batch count must be an integer between 1 and 64.");
      return;
    }
    const parsedStart =
      countOverride !== undefined
        ? nextPortNumber(draftPorts, effectivePrefix(batchForm))
        : Number(batchForm.startIndex);
    if (!Number.isSafeInteger(parsedStart) || parsedStart < 0) {
      setError("Start index must be a non-negative integer.");
      return;
    }
    const added = generateBatchPorts(draftPorts, {
      count: parsedCount,
      prefix: batchForm.prefix,
      startIndex: parsedStart,
      technology: batchForm.technology,
      phy: batchForm.phy,
      maxBandwidthMbps: batchForm.maxBandwidthMbps,
    });
    if (!added) return setError("Port index exceeds the safe integer range. Choose a lower start index.");
    commitPortList([...draftPorts, ...added]);
  };

  const handleDuplicate = (index: number) => {
    const cloned = duplicatePort(draftPorts, draftPorts[index]);
    if (!cloned) return setError("Port index exceeds the safe integer range. Choose another prefix.");
    commitPortList([
      ...draftPorts.slice(0, index + 1),
      cloned,
      ...draftPorts.slice(index + 1),
    ]);
  };

  const updateRowField = (idx: number, key: string, value: string) => {
    setDraftPorts((prev) =>
      prev.map((p, i) =>
        i === idx
          ? updatePortField(p, key, value, savedPortById.get((p.id ?? "").trim()))
          : p,
      ),
    );
    setError(null);
  };

  const handleRemove = (index: number) => {
    setDraftPorts((prev) => prev.filter((_, i) => i !== index));
    setError(null);
  };

  const handleCommit = async () => {
    if (isBusy) return;
    setError(null);
    try {
      const ports = parsePorts(draftPorts);
      if (model) {
        const nodes = model.model.nodes.map(n => n.id === nodeId ? { ...n, ports } : n);
        const draft = { ...model, model: { ...model.model, nodes } };
        for (const link of model.model.links) {
          if (link.from_node !== nodeId && link.to_node !== nodeId) continue;
          const network = model.inherited_link_ids?.includes(link.id) ? undefined : link.network;
          const { error } = linkNetwork(draft, { ...link, network });
          if (error) throw new Error(link.id + " · " + error);
        }
      }
      setSubmitting(true);
      await onCommit(draftPorts);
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
        className="arction-modal arction-ports-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Manage Communication Ports"
      >
        <div className="arction-modal__header">
          <div>
            <h3>Manage Communication Ports</h3>
            <div className="arction-modal__subtitle arction-mono">
              Node: {nodeId} · {draftPorts.length} port(s)
            </div>
          </div>
          <button
            type="button"
            className="arction-inspector__close"
            aria-label="Close port manager"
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

        <section className="arction-ports-batch" aria-label="Batch Add Ports">
          <div className="arction-ports-batch__title">Batch Add Ports</div>
          <div className="arction-ports-batch__grid">
            <label className="arction-authoring-field">
              <span className="arction-authoring-field__label">Technology</span>
              <select
                aria-label="Batch Technology"
                disabled={isBusy}
                value={batchForm.technology}
                onChange={(e) => handleBatchTechChange(e.target.value)}
              >
                {PORT_TECHNOLOGY_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </label>

            <label className="arction-authoring-field">
              <span className="arction-authoring-field__label">PHY</span>
              <select
                aria-label="Batch PHY"
                disabled={isBusy}
                value={batchForm.phy}
                onChange={(e) => handleBatchPhyChange(e.target.value)}
              >
                <option value="">(none)</option>
                {batchPhyOptions.map((std) => (
                  <option key={std.value} value={std.value}>
                    {std.label}
                  </option>
                ))}
              </select>
            </label>

            <label className="arction-authoring-field">
              <span className="arction-authoring-field__label">Max BW (Mbps)</span>
              <div className="arction-unit-field">
                <input
                  type="number"
                  step="any"
                  aria-label="Batch Max Bandwidth (Mbps)"
                  disabled={isBusy}
                  value={batchForm.maxBandwidthMbps}
                  onChange={(e) => {
                    setBatchForm((prev) => ({
                      ...prev,
                      maxBandwidthMbps: e.target.value,
                    }));
                    setError(null);
                  }}
                />
                <span className="arction-unit-field__tag" aria-hidden="true">
                  Mbps
                </span>
              </div>
            </label>

            <label className="arction-authoring-field">
              <span className="arction-authoring-field__label">Count</span>
              <input
                type="number"
                min={1}
                max={64}
                aria-label="Batch Count"
                disabled={isBusy}
                value={batchForm.count}
                onChange={(e) => {
                  setBatchForm((prev) => ({ ...prev, count: e.target.value }));
                  setError(null);
                }}
              />
            </label>

            <label className="arction-authoring-field">
              <span className="arction-authoring-field__label">ID Prefix</span>
              <input
                type="text"
                aria-label="Batch ID Prefix"
                disabled={isBusy}
                value={batchForm.prefix}
                onChange={(e) => {
                  const val = e.target.value;
                  setBatchForm((prev) => ({
                    ...prev,
                    prefix: val,
                    prefixCustomized: val.trim().length > 0,
                    startIndex: String(nextPortNumber(draftPorts, val)),
                  }));
                  setError(null);
                }}
              />
            </label>

            <label className="arction-authoring-field">
              <span className="arction-authoring-field__label">Start #</span>
              <input
                type="number"
                min={0}
                aria-label="Batch Start Index"
                disabled={isBusy}
                value={batchForm.startIndex}
                onChange={(e) => {
                  setBatchForm((prev) => ({ ...prev, startIndex: e.target.value }));
                  setError(null);
                }}
              />
            </label>

            <button
              type="button"
              className="arction-desktop-btn arction-ports-batch__btn"
              disabled={isBusy}
              onClick={() => handleBatchAdd()}
            >
              + Batch Add
            </button>
          </div>
        </section>

        <div className="arction-table-modal__wrap">
          {draftPorts.length === 0 ? (
            <p className="arction-muted arction-table-modal__empty">
              No communication ports yet. Use Batch Add above or click + Add Single Port below.
            </p>
          ) : (
            <>
              <div className="arction-ports-table-row arction-table-modal__headers">
                <span title="YAML field: id" data-yaml-key="id">ID</span>
                <span title="YAML field: name" data-yaml-key="name">Name</span>
                <span title="YAML field: technology" data-yaml-key="technology">Technology</span>
                <span title="YAML field: phy" data-yaml-key="phy">PHY</span>
                <span title="YAML field: max_bandwidth_mbps" data-yaml-key="max_bandwidth_mbps">Max BW (Mbps)</span>
                <span title="YAML field: description" data-yaml-key="description">Description</span>
                <span aria-hidden="true" />
              </div>
              {draftPorts.map((port, idx) => {
                const techOptions = portTechnologyOptions(port.technology);
                const phyOptions = portPhyOptions(port.technology, port.phy);
                return (
                  <div key={idx} className="arction-ports-table-row">
                    <input
                      aria-label={`Port ${idx + 1} ID`}
                      disabled={isBusy}
                      value={port.id ?? ""}
                      onChange={(e) => updateRowField(idx, "id", e.target.value)}
                    />
                    <input
                      aria-label={`Port ${idx + 1} Name`}
                      disabled={isBusy}
                      value={port.name ?? ""}
                      onChange={(e) => updateRowField(idx, "name", e.target.value)}
                    />
                    <select
                      aria-label={`Port ${idx + 1} Technology`}
                      disabled={isBusy}
                      value={port.technology ?? ""}
                      onChange={(e) => updateRowField(idx, "technology", e.target.value)}
                    >
                      {techOptions.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                    <select
                      aria-label={`Port ${idx + 1} PHY`}
                      disabled={isBusy}
                      value={port.phy ?? ""}
                      onChange={(e) => updateRowField(idx, "phy", e.target.value)}
                    >
                      {phyOptions.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                    <div className="arction-unit-field">
                      <input
                        type="number"
                        step="any"
                        aria-label={`Port ${idx + 1} Max Bandwidth (Mbps)`}
                        disabled={isBusy}
                        value={port.max_bandwidth_mbps ?? ""}
                        onChange={(e) =>
                          updateRowField(idx, "max_bandwidth_mbps", e.target.value)
                        }
                      />
                      <span className="arction-unit-field__tag" aria-hidden="true">
                        Mbps
                      </span>
                    </div>
                    <input
                      aria-label={`Port ${idx + 1} Description`}
                      disabled={isBusy}
                      value={port.description ?? ""}
                      onChange={(e) => updateRowField(idx, "description", e.target.value)}
                    />
                    <div className="arction-table-modal__actions">
                      <button
                        type="button"
                        className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
                        disabled={isBusy}
                        onClick={() => handleDuplicate(idx)}
                      >
                        Duplicate
                      </button>
                      <button
                        type="button"
                        className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
                        disabled={isBusy}
                        onClick={() => handleRemove(idx)}
                      >
                        Remove
                      </button>
                    </div>
                    <Fields model={model} nodeId={nodeId} fields={protocolFields(port.technology, "port")} values={port} busy={isBusy}
                      onChange={(key,value) => updateRowField(idx,key,value)} />
                  </div>
                );
              })}
            </>
          )}
        </div>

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
            onClick={() => handleBatchAdd(1)}
          >
            + Add Single Port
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
                ? "Save Ports"
                : "Apply Ports"}
          </button>
        </div>
      </div>
    </div>
  );
}
