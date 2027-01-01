import { formatCalculated, type Frame } from "@arction/ui";

type Slot = { frame: string; delay_ms: string | number; source?: number | null };

export function encodeSlots(slots: Array<{ frame: string; delay_ms: string | number }>) {
  return JSON.stringify(slots.map((slot, source) => ({ ...slot, source })));
}

export function parseSlotRows(value: string): (number | null)[] {
  const slots: Slot[] = JSON.parse(value || "[]");
  return slots.map((slot) => (typeof slot.source === "number" ? slot.source : null));
}

export function parseSlots(value: string) {
  const slots: Slot[] = JSON.parse(value);
  if (!slots.length) throw new Error("Add at least one LIN slot.");
  return slots.map(({ frame, delay_ms }, i) => {
    const delay = Number(delay_ms);
    if (!frame || !Number.isFinite(delay) || delay <= 0) {
      throw new Error(`Choose a Frame and a positive delay for slot ${i + 1}.`);
    }
    return { frame, delay_ms: delay };
  });
}

export function ScheduleSlots({
  value,
  frames,
  busy,
  onChange,
}: {
  value: string;
  frames: Frame[];
  busy: boolean;
  onChange: (value: string) => void;
}) {
  const slots: Slot[] = JSON.parse(value || "[]");
  const save = (next: Slot[]) => onChange(JSON.stringify(next));
  const update = (index: number, patch: Partial<Slot>) =>
    save(slots.map((slot, i) => (index === i ? { ...slot, ...patch } : slot)));
  const cycle = slots.reduce((sum, s) => sum + Number(s.delay_ms), 0);
  return (
    <fieldset className="arction-subitems arction-slots" disabled={busy}>
      <legend>Slots · {formatCalculated(cycle)} ms cycle</legend>
      {slots.map((slot, i) => (
        <div key={i}>
          <label>
            {i + 1}. Slot frame
            <select value={slot.frame} onChange={(e) => update(i, { frame: e.target.value })}>
              {!frames.some((f) => f.id === slot.frame) && (
                <option value={slot.frame}>{slot.frame} (unavailable)</option>
              )}
              {frames.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.name} ({f.id})
                </option>
              ))}
            </select>
          </label>
          <label>
            Delay (ms)
            <input
              type="number"
              step="any"
              value={slot.delay_ms}
              onChange={(e) => update(i, { delay_ms: e.target.value })}
            />
          </label>
          <button
            type="button"
            className="arction-desktop-btn arction-desktop-btn--sm"
            aria-label={`Remove slot ${i + 1}`}
            onClick={() => save(slots.filter((_, index) => index !== i))}
          >
            ×
          </button>
        </div>
      ))}
      {frames.length ? (
        <button
          type="button"
          className="arction-desktop-btn arction-desktop-btn--sm"
          onClick={() => save([...slots, { frame: frames[0].id, delay_ms: 10, source: null }])}
        >
          Add slot
        </button>
      ) : (
        <p>Choose a LIN Network with at least one Frame.</p>
      )}
    </fieldset>
  );
}
