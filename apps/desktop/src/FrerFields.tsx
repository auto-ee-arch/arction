import type { Frer, PagesModelBundle } from "@arction/ui";
import { commonMemberNodes } from "./routePlanner";

export function parseFrer(text: string): Frer {
  const config: Frer = JSON.parse(text);
  const recovery = config.sequence_recovery;
  if (
    !config.replication_node ||
    !config.elimination_node ||
    config.replication_node === config.elimination_node
  )
    throw new Error("Choose distinct replication and elimination nodes.");
  for (const n of [config.max_differential_delay_us, recovery.history_length, recovery.reset_timeout_ms]) {
    if (!Number.isInteger(n) || n < 1 || n > 4294967295)
      throw new Error("FRER limits must be positive 32-bit integers.");
  }
  return config;
}

export function FrerFields({
  model,
  draft,
  busy,
  onChange,
}: {
  model: PagesModelBundle["model"];
  draft: Record<string, string>;
  busy?: boolean;
  onChange: (value: string) => void;
}) {
  if (!draft.redundant_paths && !draft.frer) return null;
  const nodes = commonMemberNodes(model, draft);
  const config: Frer = draft.frer
    ? JSON.parse(draft.frer)
    : {
        replication_node: nodes[0]?.id ?? "",
        elimination_node: nodes.at(-1)?.id ?? "",
        max_differential_delay_us: 2000,
        sequence_recovery: { algorithm: "vector", history_length: 64, reset_timeout_ms: 100 },
      };
  const emit = (patch: Partial<Frer>) => onChange(JSON.stringify({ ...config, ...patch }));
  const recovery = config.sequence_recovery;
  const update = (patch: Partial<Frer["sequence_recovery"]>) =>
    emit({ sequence_recovery: { ...recovery, ...patch } });
  const endpoint = (key: "replication_node" | "elimination_node", label: string) => (
    <label className="arction-authoring-field arction-authoring-field__label">
      {label}
      <select value={config[key]} onChange={(e) => emit({ [key]: e.target.value })}>
        <option value="">Select a shared node…</option>
        {config[key] && !nodes.some((n) => n.id === config[key]) && (
          <option value={config[key]} disabled>
            {config[key]} (outside common path)
          </option>
        )}
        {nodes.map((node) => (
          <option key={node.id} value={node.id}>
            {node.name} ({node.id})
          </option>
        ))}
      </select>
    </label>
  );
  return (
    <fieldset className="arction-subitems arction-frer-fields" disabled={busy} data-yaml-key="frer">
      <legend>IEEE 802.1CB</legend>
      <label className="arction-frer-toggle">
        <input
          type="checkbox"
          checked={!!draft.frer}
          disabled={!draft.frer && nodes.length < 2}
          onChange={(e) => onChange(e.target.checked ? JSON.stringify(config) : "")}
        />{" "}
        Enable FRER recovery
      </label>
      {nodes.length < 2 && <small className="arction-muted">Complete two paths with common endpoints first.</small>}
      {draft.frer && (
        <>
          {endpoint("replication_node", "Replication node")}
          {endpoint("elimination_node", "Elimination node")}
          <label className="arction-authoring-field arction-authoring-field__label">
            Maximum differential delay (µs)
            <input
              type="number"
              min={1}
              value={config.max_differential_delay_us || ""}
              onChange={(e) => emit({ max_differential_delay_us: Number(e.target.value) })}
            />
          </label>
          <label className="arction-authoring-field arction-authoring-field__label">
            Recovery algorithm
            <select
              value={recovery.algorithm}
              onChange={(e) =>
                update(
                  e.target.value === "match"
                    ? { algorithm: "match", history_length: 1 }
                    : { algorithm: "vector" },
                )
              }
            >
              <option value="vector">Vector</option>
              <option value="match">Match</option>
            </select>
          </label>
          <label className="arction-authoring-field arction-authoring-field__label">
            History length
            <input
              type="number"
              min={1}
              disabled={recovery.algorithm === "match"}
              value={recovery.history_length || ""}
              onChange={(e) => update({ history_length: Number(e.target.value) })}
            />
          </label>
          <label className="arction-authoring-field arction-authoring-field__label">
            Reset timeout (ms)
            <input
              type="number"
              min={1}
              value={recovery.reset_timeout_ms || ""}
              onChange={(e) => update({ reset_timeout_ms: Number(e.target.value) })}
            />
          </label>
          <small className="arction-muted">
            Declare shared nodes and links on both sides of the protected segment. The timeout must exceed the
            differential delay.
          </small>
        </>
      )}
    </fieldset>
  );
}
