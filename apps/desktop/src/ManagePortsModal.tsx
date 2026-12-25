import { useState } from "react";
import {
  PORT_TECHNOLOGY_OPTIONS,
  defaultBandwidthForPhy,
  phyStandardsForTechnology,
  type Values,
} from "./authoringFields";
import {
  defaultPhyForTechnology,
  defaultPortPrefixForTechnology,
  duplicatePort,
  generateBatchPorts,
  nextPortNumber,
  parsePorts,
  updatePortField,
} from "./portHelpers";

export interface ManagePortsModalProps {
  nodeId: string;
  initialPorts: Values[];
  baselinePorts: Values[];
  saveDirectly: boolean;
  busy?: boolean;
  onCommit: (ports: Values[]) => Promise<void>;
  onClose: () => void;
}

export function ManagePortsModal({
  nodeId,
  initialPorts,
  baselinePorts,
  saveDirectly,
  busy = false,
  onCommit,
  onClose,
}: ManagePortsModalProps) {
  const [draftPorts, setDraftPorts] = useState<Values[]>(() =>
    initialPorts.map((p) => ({ ...p })),
  );
  const [batchTech, setBatchTech] = useState<string>("ethernet");
  const [batchPhy, setBatchPhy] = useState<string>(() =>
    defaultPhyForTechnology("ethernet"),
  );
  const [batchBw, setBatchBw] = useState<string>(() => {
    const bw = defaultBandwidthForPhy(defaultPhyForTechnology("ethernet"));
    return bw !== undefined ? String(bw) : "";
  });
  const [batchCount, setBatchCount] = useState<string>("4");
  const [batchPrefix, setBatchPrefix] = useState<string>(() =>
    defaultPortPrefixForTechnology("ethernet"),
  );
  const [prefixCustomized, setPrefixCustomized] = useState(false);
  const [batchStart, setBatchStart] = useState<string>(() =>
    String(nextPortNumber(initialPorts, defaultPortPrefixForTechnology("ethernet"))),
  );
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const isBusy = busy || submitting;
  const batchPhyOptions = phyStandardsForTechnology(batchTech);

  const handleBatchTechChange = (nextTech: string) => {
    setBatchTech(nextTech);
    const nextPhy = defaultPhyForTechnology(nextTech);
    setBatchPhy(nextPhy);
    const nextBw = defaultBandwidthForPhy(nextPhy);
    setBatchBw(nextBw !== undefined ? String(nextBw) : "");
    const nextPrefix = prefixCustomized
      ? batchPrefix
      : defaultPortPrefixForTechnology(nextTech);
    if (!prefixCustomized) {
      setBatchPrefix(nextPrefix);
    }
    setBatchStart(String(nextPortNumber(draftPorts, nextPrefix)));
    setError(null);
  };

  const handleBatchPhyChange = (nextPhy: string) => {
    setBatchPhy(nextPhy);
    const nextBw = defaultBandwidthForPhy(nextPhy);
    if (nextBw !== undefined) {
      setBatchBw(String(nextBw));
    }
    setError(null);
  };

  const handleBatchAdd = () => {
    const parsedCount = Number(batchCount);
    if (!Number.isSafeInteger(parsedCount) || parsedCount < 1 || parsedCount > 64) {
      setError("Batch count must be an integer between 1 and 64.");
      return;
    }
    const parsedStart = Number(batchStart);
    if (!Number.isSafeInteger(parsedStart) || parsedStart < 0) {
      setError("Start index must be a non-negative integer.");
      return;
    }
    const added = generateBatchPorts(draftPorts, {
      count: parsedCount,
      prefix: batchPrefix,
      startIndex: parsedStart,
      technology: batchTech,
      phy: batchPhy,
      maxBandwidthMbps: batchBw,
    });
    const nextPorts = [...draftPorts, ...added];
    setDraftPorts(nextPorts);
    const effectivePrefix =
      batchPrefix.trim() || defaultPortPrefixForTechnology(batchTech);
    setBatchStart(String(nextPortNumber(nextPorts, effectivePrefix)));
    setError(null);
  };

  const handleDuplicate = (index: number) => {
    const cloned = duplicatePort(draftPorts, draftPorts[index]);
    const nextPorts = [
      ...draftPorts.slice(0, index + 1),
      cloned,
      ...draftPorts.slice(index + 1),
    ];
    setDraftPorts(nextPorts);
    const effectivePrefix =
      batchPrefix.trim() || defaultPortPrefixForTechnology(batchTech);
    setBatchStart(String(nextPortNumber(nextPorts, effectivePrefix)));
    setError(null);
  };

  const handleRemove = (index: number) => {
    const nextPorts = draftPorts.filter((_, i) => i !== index);
    setDraftPorts(nextPorts);
    setError(null);
  };

  const handleCommit = async () => {
    if (isBusy) return;
    setError(null);
    try {
      // Validate ports upfront before committing
      parsePorts(draftPorts);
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
            <div className="arction-wizard-step-label arction-mono">
              Node: {nodeId} · {draftPorts.length} port(s)
            </div>
          </div>
          <button
            type="button"
            className="arction-inspector__close"
            aria-label="Close port manager"
            disabled={isBusy}
            onClick={onClose}
          >
            ×
          </button>
        </div>

        <section className="arction-ports-batch" aria-label="Batch Add Ports">
          <div className="arction-ports-batch__title">Batch Add Ports</div>
          <div className="arction-ports-batch__grid">
            <label className="arction-authoring-field">
              <span className="arction-authoring-field__label">Technology</span>
              <select
                aria-label="Batch Technology"
                disabled={isBusy}
                value={batchTech}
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
                value={batchPhy}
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
              <div className="arction-wizard-unit-field">
                <input
                  type="number"
                  step="any"
                  aria-label="Batch Max Bandwidth (Mbps)"
                  disabled={isBusy}
                  value={batchBw}
                  onChange={(e) => {
                    setBatchBw(e.target.value);
                    setError(null);
                  }}
                />
                <span className="arction-wizard-unit-tag" aria-hidden="true">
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
                value={batchCount}
                onChange={(e) => {
                  setBatchCount(e.target.value);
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
                value={batchPrefix}
                onChange={(e) => {
                  const val = e.target.value;
                  setBatchPrefix(val);
                  setPrefixCustomized(val.trim().length > 0);
                  setBatchStart(String(nextPortNumber(draftPorts, val)));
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
                value={batchStart}
                onChange={(e) => {
                  setBatchStart(e.target.value);
                  setError(null);
                }}
              />
            </label>

            <button
              type="button"
              className="arction-desktop-btn arction-ports-batch__btn"
              disabled={isBusy}
              onClick={handleBatchAdd}
            >
              + Batch Add
            </button>
          </div>
        </section>

        <div className="arction-ports-table-wrap">
          {draftPorts.length === 0 ? (
            <p className="arction-muted arction-ports-empty">
              No communication ports yet. Use Batch Add above or click + Add Single Port below.
            </p>
          ) : (
            <>
              <div className="arction-ports-table-row arction-wizard-col-headers">
                <span>ID</span>
                <span>Name</span>
                <span>Technology</span>
                <span>PHY</span>
                <span>Max BW (Mbps)</span>
                <span aria-hidden="true" />
              </div>
              {draftPorts.map((port, idx) => {
                const tech = (port.technology ?? "").trim();
                const phyStandards = phyStandardsForTechnology(tech);
                const currentPhy = (port.phy ?? "").trim();
                return (
                  <div key={idx} className="arction-ports-table-row">
                    <input
                      aria-label={`Port ${idx + 1} ID`}
                      disabled={isBusy}
                      value={port.id ?? ""}
                      onChange={(e) => {
                        setDraftPorts((prev) =>
                          prev.map((p, i) =>
                            i === idx
                              ? updatePortField(p, "id", e.target.value, baselinePorts[i])
                              : p,
                          ),
                        );
                        setError(null);
                      }}
                    />
                    <input
                      aria-label={`Port ${idx + 1} Name`}
                      disabled={isBusy}
                      value={port.name ?? ""}
                      onChange={(e) => {
                        setDraftPorts((prev) =>
                          prev.map((p, i) =>
                            i === idx
                              ? updatePortField(p, "name", e.target.value, baselinePorts[i])
                              : p,
                          ),
                        );
                        setError(null);
                      }}
                    />
                    <select
                      aria-label={`Port ${idx + 1} Technology`}
                      disabled={isBusy}
                      value={port.technology ?? ""}
                      onChange={(e) => {
                        setDraftPorts((prev) =>
                          prev.map((p, i) =>
                            i === idx
                              ? updatePortField(
                                  p,
                                  "technology",
                                  e.target.value,
                                  baselinePorts[i],
                                )
                              : p,
                          ),
                        );
                        setError(null);
                      }}
                    >
                      <option value="">(none)</option>
                      {PORT_TECHNOLOGY_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                      {tech &&
                        !PORT_TECHNOLOGY_OPTIONS.some((o) => o.value === tech) && (
                          <option value={tech}>{tech}</option>
                        )}
                    </select>
                    <select
                      aria-label={`Port ${idx + 1} PHY`}
                      disabled={isBusy}
                      value={port.phy ?? ""}
                      onChange={(e) => {
                        setDraftPorts((prev) =>
                          prev.map((p, i) =>
                            i === idx
                              ? updatePortField(p, "phy", e.target.value, baselinePorts[i])
                              : p,
                          ),
                        );
                        setError(null);
                      }}
                    >
                      <option value="">(none)</option>
                      {phyStandards.map((std) => (
                        <option key={std.value} value={std.value}>
                          {std.label}
                        </option>
                      ))}
                      {currentPhy &&
                        !phyStandards.some((s) => s.value === currentPhy) && (
                          <option value={currentPhy}>{currentPhy}</option>
                        )}
                    </select>
                    <div className="arction-wizard-unit-field">
                      <input
                        type="number"
                        step="any"
                        aria-label={`Port ${idx + 1} Max Bandwidth (Mbps)`}
                        disabled={isBusy}
                        value={port.max_bandwidth_mbps ?? ""}
                        onChange={(e) => {
                          setDraftPorts((prev) =>
                            prev.map((p, i) =>
                              i === idx
                                ? updatePortField(
                                    p,
                                    "max_bandwidth_mbps",
                                    e.target.value,
                                    baselinePorts[i],
                                  )
                                : p,
                            ),
                          );
                          setError(null);
                        }}
                      />
                      <span className="arction-wizard-unit-tag" aria-hidden="true">
                        Mbps
                      </span>
                    </div>
                    <div className="arction-ports-table-actions">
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

        <div className="arction-ports-modal__footer">
          <button
            type="button"
            className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
            disabled={isBusy}
            onClick={() => {
              const added = generateBatchPorts(draftPorts, {
                count: 1,
                prefix: batchPrefix,
                startIndex: nextPortNumber(
                  draftPorts,
                  batchPrefix.trim() || defaultPortPrefixForTechnology(batchTech),
                ),
                technology: batchTech,
                phy: batchPhy,
                maxBandwidthMbps: batchBw,
              });
              const nextPorts = [...draftPorts, ...added];
              setDraftPorts(nextPorts);
              const effectivePrefix =
                batchPrefix.trim() || defaultPortPrefixForTechnology(batchTech);
              setBatchStart(String(nextPortNumber(nextPorts, effectivePrefix)));
              setError(null);
            }}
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
