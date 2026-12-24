import { useMemo, useState, type FormEvent } from "react";
import type { EntityKind, PagesModelBundle } from "@arction/ui";

export type RelationDraftKind =
  | "interface"
  | "link"
  | "power_channel"
  | "function_allocation";

export interface RelationDraftSeed {
  kind: RelationDraftKind;
  sourceId?: string;
  targetId?: string;
  sourcePort?: string;
  targetPort?: string;
}

export interface RelationComposerModalProps {
  model: PagesModelBundle;
  seed: RelationDraftSeed;
  busy?: boolean;
  onCreate: (kind: EntityKind, data: Record<string, unknown>) => Promise<void>;
  onClose: () => void;
}

function slugifyId(prefix: string, a?: string, b?: string): string {
  const clean = (s?: string) =>
    (s ?? "")
      .toLowerCase()
      .replace(/^(fn-|node-|net-|rail-|ch-|part-)/, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");
  const parts = [prefix, clean(a), clean(b)].filter(Boolean);
  return parts.length > 1 ? parts.join("-") : `${prefix}-new`;
}

function defaultDomainId(model: PagesModelBundle): string {
  return model.model.domains[0]?.id ?? "";
}

function resolveInitialAllocationEndpoints(
  model: PagesModelBundle,
  sourceId?: string,
  targetId?: string,
): { fnId: string; nodeId: string; partitionId: string } {
  const fnIds = new Set(model.model.functions.map((f) => f.id));
  const nodeIds = new Set(model.model.nodes.map((n) => n.id));
  const partToNode = new Map<string, string>();
  for (const node of model.model.nodes) {
    for (const part of node.partitions) {
      partToNode.set(part.id, node.id);
    }
  }

  let fnId = "";
  let nodeId = "";
  let partitionId = "";

  for (const id of [sourceId, targetId]) {
    if (!id) continue;
    if (fnIds.has(id) && !fnId) {
      fnId = id;
    } else if (partToNode.has(id) && !partitionId) {
      partitionId = id;
      nodeId = partToNode.get(id) ?? "";
    } else if (nodeIds.has(id) && !nodeId) {
      nodeId = id;
    }
  }

  return {
    fnId: fnId || (model.model.functions[0]?.id ?? ""),
    nodeId: nodeId || (model.model.nodes[0]?.id ?? ""),
    partitionId,
  };
}

export function RelationComposerModal({
  model,
  seed,
  busy = false,
  onCreate,
  onClose,
}: RelationComposerModalProps) {
  const nodeIds = useMemo(
    () => new Set(model.model.nodes.map((n) => n.id)),
    [model],
  );
  const netIds = useMemo(
    () => new Set(model.model.networks.map((n) => n.id)),
    [model],
  );

  const initialAlloc = useMemo(
    () =>
      resolveInitialAllocationEndpoints(model, seed.sourceId, seed.targetId),
    [model, seed.sourceId, seed.targetId],
  );

  const [id, setId] = useState(() => {
    const prefix =
      seed.kind === "interface"
        ? "if"
        : seed.kind === "link"
          ? "link"
          : seed.kind === "power_channel"
            ? "ch"
            : "alloc";
    return slugifyId(prefix, seed.sourceId, seed.targetId);
  });
  const [name, setName] = useState("");
  const [domain, setDomain] = useState(() => defaultDomainId(model));

  // Interface fields
  const [ifaceKind, setIfaceKind] = useState<"signal" | "service">("service");
  const [producer, setProducer] = useState(
    () => seed.sourceId ?? model.model.functions[0]?.id ?? "",
  );
  const [consumer, setConsumer] = useState(
    () => seed.targetId ?? model.model.functions[1]?.id ?? model.model.functions[0]?.id ?? "",
  );
  const [payloadBytes, setPayloadBytes] = useState("");
  const [rateHz, setRateHz] = useState("");
  const [avgMbps, setAvgMbps] = useState("");
  const [peakMbps, setPeakMbps] = useState("");

  // Link fields
  const [fromNode, setFromNode] = useState(() =>
    seed.sourceId && nodeIds.has(seed.sourceId)
      ? seed.sourceId
      : (model.model.nodes[0]?.id ?? ""),
  );
  const [fromPort, setFromPort] = useState(() => seed.sourcePort ?? "");
  const [toNode, setToNode] = useState(() =>
    seed.targetId && nodeIds.has(seed.targetId) ? seed.targetId : "",
  );
  const [toPort, setToPort] = useState(() => seed.targetPort ?? "");
  const [network, setNetwork] = useState(() =>
    seed.targetId && netIds.has(seed.targetId) ? seed.targetId : "",
  );
  const [maxBandwidthMbps, setMaxBandwidthMbps] = useState("");

  // PowerChannel fields
  const [powerSource, setPowerSource] = useState(
    () => seed.sourceId ?? model.model.power_rails[0]?.id ?? "",
  );
  const [powerTarget, setPowerTarget] = useState(
    () => seed.targetId ?? model.model.nodes[0]?.id ?? "",
  );
  const [voltageV, setVoltageV] = useState("");
  const [maxCurrentA, setMaxCurrentA] = useState("");
  const [maxPowerW, setMaxPowerW] = useState("");
  const [efficiency, setEfficiency] = useState("");
  const [shareRatio, setShareRatio] = useState("");

  // Allocation fields
  const [allocFn, setAllocFn] = useState(() => initialAlloc.fnId);
  const [allocNode, setAllocNode] = useState(() => initialAlloc.nodeId);
  const [allocPartition, setAllocPartition] = useState(
    () => initialAlloc.partitionId,
  );

  const [error, setError] = useState<string | null>(null);

  const selectedAllocNode = model.model.nodes.find((n) => n.id === allocNode);

  const title =
    seed.kind === "interface"
      ? "Create Interface"
      : seed.kind === "link"
        ? "Create Link"
        : seed.kind === "power_channel"
          ? "Create PowerChannel"
          : "Create Allocation";

  const parseOptionalPositive = (
    raw: string,
    label: string,
    max?: number,
  ): number | undefined => {
    const t = raw.trim();
    if (!t) return undefined;
    const n = Number(t);
    if (!Number.isFinite(n) || n <= 0) {
      throw new Error(`'${label}' must be a positive number.`);
    }
    if (max !== undefined && n > max) {
      throw new Error(`'${label}' must be <= ${max}.`);
    }
    return n;
  };

  const parseOptionalNonNegative = (
    raw: string,
    label: string,
    integer = false,
  ): number | undefined => {
    const t = raw.trim();
    if (!t) return undefined;
    const n = Number(t);
    if (!Number.isFinite(n) || n < 0) {
      throw new Error(`'${label}' must be >= 0.`);
    }
    if (integer && !Number.isInteger(n)) {
      throw new Error(`'${label}' must be an integer.`);
    }
    return n;
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError(null);

    const trimmedId = id.trim();
    if (!trimmedId) {
      setError("'id' is required.");
      return;
    }

    try {
      if (seed.kind === "interface") {
        const trimmedName = name.trim();
        if (!trimmedName) {
          throw new Error("'name' is required.");
        }
        const consumers = consumer
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        const payload: Record<string, unknown> = {
          id: trimmedId,
          name: trimmedName,
          kind: ifaceKind,
          producer: producer.trim() || null,
          consumers,
          domain: domain || null,
        };
        if (ifaceKind === "signal") {
          const pb = parseOptionalNonNegative(payloadBytes, "payload_bytes", true);
          const rh = parseOptionalNonNegative(rateHz, "rate_hz");
          if (pb !== undefined) payload.payload_bytes = pb;
          if (rh !== undefined) payload.rate_hz = rh;
        } else {
          const avg = parseOptionalNonNegative(avgMbps, "avg_mbps");
          const peak = parseOptionalNonNegative(peakMbps, "peak_mbps");
          if (avg !== undefined) payload.avg_mbps = avg;
          if (peak !== undefined) payload.peak_mbps = peak;
        }
        await onCreate("interface", payload);
      } else if (seed.kind === "link") {
        const trimmedName = name.trim();
        if (!trimmedName) {
          throw new Error("'name' is required.");
        }
        if (!fromNode.trim()) {
          throw new Error("'from_node' is required.");
        }
        if (!toNode.trim() && !network.trim()) {
          throw new Error("Specify at least one of 'to_node' or 'network'.");
        }
        const payload: Record<string, unknown> = {
          id: trimmedId,
          name: trimmedName,
          from_node: fromNode.trim(),
          domain: domain || null,
        };
        if (fromPort.trim()) payload.from_port = fromPort.trim();
        if (toNode.trim()) payload.to_node = toNode.trim();
        if (toPort.trim()) payload.to_port = toPort.trim();
        if (network.trim()) payload.network = network.trim();
        const bw = parseOptionalPositive(maxBandwidthMbps, "max_bandwidth_mbps");
        if (bw !== undefined) payload.max_bandwidth_mbps = bw;
        await onCreate("link", payload);
      } else if (seed.kind === "power_channel") {
        const trimmedName = name.trim();
        if (!trimmedName) {
          throw new Error("'name' is required.");
        }
        if (!powerSource.trim()) {
          throw new Error("'source' is required.");
        }
        const targets = powerTarget
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        if (targets.length === 0) {
          throw new Error("At least one target Node is required.");
        }
        const payload: Record<string, unknown> = {
          id: trimmedId,
          name: trimmedName,
          source: powerSource.trim(),
          targets,
          domain: domain || null,
        };
        const v = parseOptionalPositive(voltageV, "voltage_v");
        const iMax = parseOptionalPositive(maxCurrentA, "max_current_a");
        const pMax = parseOptionalPositive(maxPowerW, "max_power_w");
        const eff = parseOptionalPositive(efficiency, "efficiency", 1);
        const sr = parseOptionalPositive(shareRatio, "share_ratio", 1);
        if (v !== undefined) payload.voltage_v = v;
        if (iMax !== undefined) payload.max_current_a = iMax;
        if (pMax !== undefined) payload.max_power_w = pMax;
        if (eff !== undefined) payload.efficiency = eff;
        if (sr !== undefined) payload.share_ratio = sr;
        await onCreate("power_channel", payload);
      } else {
        if (!allocFn.trim() || !allocNode.trim()) {
          throw new Error("Both LogicalFunction and Target Node are required.");
        }
        const payload: Record<string, unknown> = {
          id: trimmedId,
          function: allocFn.trim(),
          node: allocNode.trim(),
          domain: domain || null,
        };
        if (allocPartition.trim()) {
          payload.partition = allocPartition.trim();
        }
        await onCreate("function_allocation", payload);
      }
      onClose();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="arction-modal-backdrop" role="presentation">
      <div
        className="arction-modal"
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <div className="arction-modal__header">
          <h3>{title}</h3>
          <button
            type="button"
            className="arction-inspector__close"
            aria-label="Close modal"
            onClick={onClose}
          >
            ×
          </button>
        </div>

        <form
          className="arction-authoring-form"
          onSubmit={(e) => void handleSubmit(e)}
          noValidate
        >
          <div className="arction-authoring-field">
            <label
              className="arction-authoring-field__label arction-authoring-field__label--required arction-mono"
              htmlFor="rel-id"
            >
              id
            </label>
            <input
              id="rel-id"
              type="text"
              value={id}
              disabled={busy}
              onChange={(e) => setId(e.target.value)}
            />
          </div>

          {seed.kind !== "function_allocation" && (
            <div className="arction-authoring-field">
              <label
                className="arction-authoring-field__label arction-authoring-field__label--required arction-mono"
                htmlFor="rel-name"
              >
                name
              </label>
              <input
                id="rel-name"
                type="text"
                value={name}
                disabled={busy}
                onChange={(e) => setName(e.target.value)}
              />
            </div>
          )}

          {seed.kind === "interface" && (
            <>
              <div className="arction-authoring-field">
                <label className="arction-authoring-field__label arction-mono" htmlFor="rel-iface-kind">
                  kind
                </label>
                <select
                  id="rel-iface-kind"
                  value={ifaceKind}
                  disabled={busy}
                  onChange={(e) =>
                    setIfaceKind(e.target.value as "signal" | "service")
                  }
                >
                  <option value="service">service</option>
                  <option value="signal">signal</option>
                </select>
              </div>
              <div className="arction-authoring-field">
                <label className="arction-authoring-field__label arction-mono" htmlFor="rel-producer">
                  producer
                </label>
                <select
                  id="rel-producer"
                  value={producer}
                  disabled={busy}
                  onChange={(e) => setProducer(e.target.value)}
                >
                  {model.model.functions.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.name} ({f.id})
                    </option>
                  ))}
                </select>
              </div>
              <div className="arction-authoring-field">
                <label className="arction-authoring-field__label arction-mono" htmlFor="rel-consumer">
                  consumer (comma-separated IDs)
                </label>
                <input
                  id="rel-consumer"
                  type="text"
                  value={consumer}
                  disabled={busy}
                  onChange={(e) => setConsumer(e.target.value)}
                />
              </div>
              {ifaceKind === "signal" ? (
                <>
                  <div className="arction-authoring-field">
                    <label className="arction-authoring-field__label arction-mono" htmlFor="rel-payload-bytes">
                      payload_bytes
                    </label>
                    <input
                      id="rel-payload-bytes"
                      type="number"
                      step="1"
                      value={payloadBytes}
                      disabled={busy}
                      onChange={(e) => setPayloadBytes(e.target.value)}
                    />
                  </div>
                  <div className="arction-authoring-field">
                    <label className="arction-authoring-field__label arction-mono" htmlFor="rel-rate-hz">
                      rate_hz
                    </label>
                    <input
                      id="rel-rate-hz"
                      type="number"
                      step="any"
                      value={rateHz}
                      disabled={busy}
                      onChange={(e) => setRateHz(e.target.value)}
                    />
                  </div>
                </>
              ) : (
                <>
                  <div className="arction-authoring-field">
                    <label className="arction-authoring-field__label arction-mono" htmlFor="rel-avg-mbps">
                      avg_mbps
                    </label>
                    <input
                      id="rel-avg-mbps"
                      type="number"
                      step="any"
                      value={avgMbps}
                      disabled={busy}
                      onChange={(e) => setAvgMbps(e.target.value)}
                    />
                  </div>
                  <div className="arction-authoring-field">
                    <label className="arction-authoring-field__label arction-mono" htmlFor="rel-peak-mbps">
                      peak_mbps
                    </label>
                    <input
                      id="rel-peak-mbps"
                      type="number"
                      step="any"
                      value={peakMbps}
                      disabled={busy}
                      onChange={(e) => setPeakMbps(e.target.value)}
                    />
                  </div>
                </>
              )}
            </>
          )}

          {seed.kind === "link" && (
            <>
              <div className="arction-authoring-field">
                <label
                  className="arction-authoring-field__label arction-authoring-field__label--required arction-mono"
                  htmlFor="rel-from-node"
                >
                  from_node
                </label>
                <select
                  id="rel-from-node"
                  value={fromNode}
                  disabled={busy}
                  onChange={(e) => setFromNode(e.target.value)}
                >
                  {model.model.nodes.map((n) => (
                    <option key={n.id} value={n.id}>
                      {n.name} ({n.id})
                    </option>
                  ))}
                </select>
              </div>
              <div className="arction-authoring-field">
                <label className="arction-authoring-field__label arction-mono" htmlFor="rel-from-port">
                  from_port
                </label>
                <input
                  id="rel-from-port"
                  type="text"
                  value={fromPort}
                  disabled={busy}
                  onChange={(e) => setFromPort(e.target.value)}
                />
              </div>
              <div className="arction-authoring-field">
                <label className="arction-authoring-field__label arction-mono" htmlFor="rel-to-node">
                  to_node
                </label>
                <select
                  id="rel-to-node"
                  value={toNode}
                  disabled={busy}
                  onChange={(e) => setToNode(e.target.value)}
                >
                  <option value="">(none)</option>
                  {model.model.nodes.map((n) => (
                    <option key={n.id} value={n.id}>
                      {n.name} ({n.id})
                    </option>
                  ))}
                </select>
              </div>
              <div className="arction-authoring-field">
                <label className="arction-authoring-field__label arction-mono" htmlFor="rel-to-port">
                  to_port
                </label>
                <input
                  id="rel-to-port"
                  type="text"
                  value={toPort}
                  disabled={busy}
                  onChange={(e) => setToPort(e.target.value)}
                />
              </div>
              <div className="arction-authoring-field">
                <label className="arction-authoring-field__label arction-mono" htmlFor="rel-network">
                  network
                </label>
                <select
                  id="rel-network"
                  value={network}
                  disabled={busy}
                  onChange={(e) => setNetwork(e.target.value)}
                >
                  <option value="">(none — direct P2P)</option>
                  {model.model.networks.map((n) => (
                    <option key={n.id} value={n.id}>
                      {n.name} ({n.id})
                    </option>
                  ))}
                </select>
              </div>
              <div className="arction-authoring-field">
                <label className="arction-authoring-field__label arction-mono" htmlFor="rel-max-bw">
                  max_bandwidth_mbps
                </label>
                <input
                  id="rel-max-bw"
                  type="number"
                  step="any"
                  value={maxBandwidthMbps}
                  disabled={busy}
                  onChange={(e) => setMaxBandwidthMbps(e.target.value)}
                />
              </div>
            </>
          )}

          {seed.kind === "power_channel" && (
            <>
              <div className="arction-authoring-field">
                <label
                  className="arction-authoring-field__label arction-authoring-field__label--required arction-mono"
                  htmlFor="rel-power-source"
                >
                  source
                </label>
                <select
                  id="rel-power-source"
                  value={powerSource}
                  disabled={busy}
                  onChange={(e) => setPowerSource(e.target.value)}
                >
                  {model.model.power_rails.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name} ({r.id})
                    </option>
                  ))}
                  {model.model.nodes.map((n) => (
                    <option key={n.id} value={n.id}>
                      {n.name} ({n.id})
                    </option>
                  ))}
                </select>
              </div>
              <div className="arction-authoring-field">
                <label
                  className="arction-authoring-field__label arction-authoring-field__label--required arction-mono"
                  htmlFor="rel-power-target"
                >
                  target Node (comma-separated IDs)
                </label>
                <input
                  id="rel-power-target"
                  type="text"
                  value={powerTarget}
                  disabled={busy}
                  onChange={(e) => setPowerTarget(e.target.value)}
                />
              </div>
              <div className="arction-authoring-field">
                <label className="arction-authoring-field__label arction-mono" htmlFor="rel-voltage">
                  voltage_v
                </label>
                <input
                  id="rel-voltage"
                  type="number"
                  step="any"
                  value={voltageV}
                  disabled={busy}
                  onChange={(e) => setVoltageV(e.target.value)}
                />
              </div>
              <div className="arction-authoring-field">
                <label className="arction-authoring-field__label arction-mono" htmlFor="rel-max-current">
                  max_current_a
                </label>
                <input
                  id="rel-max-current"
                  type="number"
                  step="any"
                  value={maxCurrentA}
                  disabled={busy}
                  onChange={(e) => setMaxCurrentA(e.target.value)}
                />
              </div>
              <div className="arction-authoring-field">
                <label className="arction-authoring-field__label arction-mono" htmlFor="rel-max-power">
                  max_power_w
                </label>
                <input
                  id="rel-max-power"
                  type="number"
                  step="any"
                  value={maxPowerW}
                  disabled={busy}
                  onChange={(e) => setMaxPowerW(e.target.value)}
                />
              </div>
              <div className="arction-authoring-field">
                <label className="arction-authoring-field__label arction-mono" htmlFor="rel-efficiency">
                  efficiency
                </label>
                <input
                  id="rel-efficiency"
                  type="number"
                  step="any"
                  value={efficiency}
                  disabled={busy}
                  onChange={(e) => setEfficiency(e.target.value)}
                />
              </div>
              <div className="arction-authoring-field">
                <label className="arction-authoring-field__label arction-mono" htmlFor="rel-share-ratio">
                  share_ratio
                </label>
                <input
                  id="rel-share-ratio"
                  type="number"
                  step="any"
                  value={shareRatio}
                  disabled={busy}
                  onChange={(e) => setShareRatio(e.target.value)}
                />
              </div>
            </>
          )}

          {seed.kind === "function_allocation" && (
            <>
              <div className="arction-authoring-field">
                <label
                  className="arction-authoring-field__label arction-authoring-field__label--required arction-mono"
                  htmlFor="rel-alloc-fn"
                >
                  LogicalFunction
                </label>
                <select
                  id="rel-alloc-fn"
                  value={allocFn}
                  disabled={busy}
                  onChange={(e) => setAllocFn(e.target.value)}
                >
                  {model.model.functions.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.name} ({f.id})
                    </option>
                  ))}
                </select>
              </div>
              <div className="arction-authoring-field">
                <label
                  className="arction-authoring-field__label arction-authoring-field__label--required arction-mono"
                  htmlFor="rel-alloc-node"
                >
                  Target Node
                </label>
                <select
                  id="rel-alloc-node"
                  value={allocNode}
                  disabled={busy}
                  onChange={(e) => {
                    setAllocNode(e.target.value);
                    setAllocPartition("");
                  }}
                >
                  {model.model.nodes.map((n) => (
                    <option key={n.id} value={n.id}>
                      {n.name} ({n.id})
                    </option>
                  ))}
                </select>
              </div>
              <div className="arction-authoring-field">
                <label className="arction-authoring-field__label arction-mono" htmlFor="rel-alloc-part">
                  ComputePartition
                </label>
                <select
                  id="rel-alloc-part"
                  value={allocPartition}
                  disabled={busy}
                  onChange={(e) => setAllocPartition(e.target.value)}
                >
                  <option value="">(whole Node)</option>
                  {(selectedAllocNode?.partitions ?? []).map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} ({p.id})
                    </option>
                  ))}
                </select>
              </div>
            </>
          )}

          <div className="arction-authoring-field">
            <label className="arction-authoring-field__label arction-mono" htmlFor="rel-domain">
              domain
            </label>
            <select
              id="rel-domain"
              value={domain}
              disabled={busy}
              onChange={(e) => setDomain(e.target.value)}
            >
              <option value="">(none)</option>
              {model.model.domains.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name} ({d.id})
                </option>
              ))}
            </select>
          </div>

          {error && (
            <div className="arction-authoring-error" role="alert">
              {error}
            </div>
          )}

          <div className="arction-authoring-form__actions">
            <button type="submit" className="arction-desktop-btn" disabled={busy}>
              Create
            </button>
            <button
              type="button"
              className="arction-desktop-btn arction-desktop-btn--secondary"
              disabled={busy}
              onClick={onClose}
            >
              Cancel
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
