import type { PortEthernet } from "@arction/ui";

type Shape = NonNullable<PortEthernet["tsn"]>;
type Props = {
  id: string;
  ethernet: Pick<PortEthernet, "tsn" | "gptp_role">;
  onChange: (patch: Pick<PortEthernet, "tsn" | "gptp_role">) => void;
};

export function TsnPortFields({ id, ethernet, onChange }: Props) {
  const { qbv, cbs = [] } = ethernet.tsn ?? {};
  function update(patch: Shape) {
    const next = { ...ethernet.tsn, ...patch };
    if (!next.cbs?.length) delete next.cbs;
    onChange({ tsn: next.qbv || next.cbs ? next : undefined });
  }
  function numeric(label: string, value: number, change: (n: number) => void, max = 4294967295, step = 1) {
    return (
      <label>
        {label}
        <input
          type="number"
          aria-label={id + " " + label}
          min={0}
          max={max}
          step={step}
          required
          value={value ?? ""}
          onChange={(e) => change(e.target.valueAsNumber)}
        />
      </label>
    );
  }
  return (
    <fieldset className="arction-subitems">
      <legend>Time-Sensitive Networking</legend>
      <label>
        gPTP role
        <select
          aria-label={id + " gPTP role"}
          value={ethernet.gptp_role ?? ""}
          onChange={(e) =>
            onChange({ gptp_role: (e.target.value || undefined) as PortEthernet["gptp_role"] })
          }
        >
          <option value="">None</option>
          {["master", "slave", "passive"].map((role) => (
            <option key={role}>{role}</option>
          ))}
        </select>
      </label>
      <label className="arction-tsn-toggle">
        <input
          type="checkbox"
          checked={!!qbv}
          onChange={(e) =>
            update({
              qbv: e.target.checked
                ? { cycle_us: 1000, gates: [{ queue: 0, open_us: 0, close_us: 1000 }] }
                : undefined,
            })
          }
        />{" "}
        Qbv gates
      </label>
      {qbv && (
        <>
          {numeric("Qbv cycle (µs)", qbv.cycle_us, (cycle_us) => update({ qbv: { ...qbv, cycle_us } }))}
          {qbv.gates.map((gate, i) => {
            const label = "Gate " + (i + 1);
            const change = (patch: Partial<typeof gate>) =>
              update({ qbv: { ...qbv, gates: qbv.gates.map((g, j) => (i === j ? { ...g, ...patch } : g)) } });
            return (
              <div key={i} className="arction-protocol-row">
                {numeric(label + " queue", gate.queue, (queue) => change({ queue }), 7)}
                {numeric(label + " open (µs)", gate.open_us, (open_us) => change({ open_us }))}
                {numeric(label + " close (µs)", gate.close_us, (close_us) => change({ close_us }))}
                <button
                  type="button"
                  aria-label={"Remove " + label}
                  onClick={() => update({ qbv: { ...qbv, gates: qbv.gates.filter((_, j) => j !== i) } })}
                >
                  ×
                </button>
              </div>
            );
          })}
          <button
            type="button"
            className="arction-desktop-btn arction-desktop-btn--secondary"
            onClick={() =>
              update({
                qbv: { ...qbv, gates: [...qbv.gates, { queue: 0, open_us: 0, close_us: qbv.cycle_us }] },
              })
            }
          >
            + Gate
          </button>
        </>
      )}
      {cbs.map((entry, i) => {
        const label = "CBS " + (i + 1);
        const change = (patch: Partial<typeof entry>) =>
          update({ cbs: cbs.map((c, j) => (i === j ? { ...c, ...patch } : c)) });
        return (
          <div key={i} className="arction-protocol-row">
            {numeric(label + " queue", entry.queue, (queue) => change({ queue }), 7)}
            {numeric(
              label + " idle slope (%)",
              entry.idle_slope_pct,
              (idle_slope_pct) => change({ idle_slope_pct }),
              100,
              0.01,
            )}
            <button
              type="button"
              aria-label={"Remove " + label}
              onClick={() => update({ cbs: cbs.filter((_, j) => j !== i) })}
            >
              ×
            </button>
          </div>
        );
      })}
      <button
        type="button"
        className="arction-desktop-btn arction-desktop-btn--secondary"
        onClick={() => update({ cbs: [...cbs, { queue: 0, idle_slope_pct: 0 }] })}
      >
        + Qav reservation
      </button>
    </fieldset>
  );
}
