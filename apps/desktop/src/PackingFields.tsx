import type { PagesModelBundle } from "@arction/ui";

type Row = Record<string, string>;
type List = "data_elements" | "mappings";

// Keep partially entered numbers as strings until the user submits the form.
export function packingDraft(items: object[]) {
  return JSON.stringify(items.map(item => Object.fromEntries(
    Object.entries(item).filter(([, value]) => value != null)
      .map(([key, value]) => [key, key === "enum" ? JSON.stringify(value) : String(value)]),
  )));
}

function rowsOf(value: string): Row[] {
  return JSON.parse(value || "[]");
}

function integer(raw: string, label: string, minimum: number) {
  const number = Number(raw);
  if (!raw?.trim() || !Number.isSafeInteger(number) || number < minimum) {
    throw new Error(`${label} must be an integer ≥ ${minimum}.`);
  }
  return number;
}

export function parsePacking(list: List, value: string) {
  return rowsOf(value).map(row => {
    if (list === "mappings") {
      const target = row.element || row.interface;
      if (!target) throw new Error("Choose a DataElement or opaque Signal.");
      return {
        [row.element ? "element" : "interface"]: target,
        start_bit: integer(row.start_bit, "Start bit", 0),
        byte_order: row.byte_order,
      };
    }
    if (!row.id?.trim() || !row.name?.trim() || !row.type?.trim()) {
      throw new Error("DataElement ID, name and type are required.");
    }
    const result: Record<string, unknown> = {
      id: row.id.trim(), name: row.name.trim(), type: row.type.trim(),
      length_bits: integer(row.length_bits, "Length", 1),
    };
    if (row.unit?.trim()) result.unit = row.unit.trim();
    for (const key of ["factor", "offset", "min", "max"]) {
      if (!row[key]?.trim()) continue;
      const number = Number(row[key]);
      if (!Number.isFinite(number)) throw new Error(`${key} must be a finite number.`);
      result[key] = number;
    }
    if (row.enum?.trim()) {
      try {
        const labels = JSON.parse(row.enum);
        if (!labels || typeof labels !== "object" || Array.isArray(labels) ||
            Object.values(labels).some(x => typeof x !== "string")) throw new Error();
        result.enum = labels;
      } catch {
        throw new Error('Use a JSON object for enum, e.g. {"0":"Off","1":"On"}.');
      }
    }
    return result;
  });
}

export function PackingFields({list, value, model, busy, onChange, single}: {
  list: List;
  value: string;
  model: PagesModelBundle;
  busy: boolean;
  onChange: (value: string) => void;
  single?: boolean;
}) {
  const rows = rowsOf(value);
  const elements = list === "data_elements";
  const label = elements ? "DataElement" : "SignalMapping";
  const targets = model.model.interfaces.filter(s => s.kind === "signal").flatMap(s =>
    s.data_elements?.length
      ? s.data_elements.map(e => ({id: e.id, label: `${s.name} / ${e.name}`, key: "element"}))
      : [{id: s.id, label: `${s.name} (whole Signal)`, key: "interface"}],
  );
  function add() {
    const next = elements ? {type: "uint", length_bits: "8"} : {start_bit: "0", byte_order: "little_endian"};
    onChange(JSON.stringify([...rows, next]));
  }
  return (
    <fieldset className="arction-subitems arction-packing" disabled={busy}>
      <legend>{single ? label : label + "s"}</legend>
      {rows.map((row, i) => {
        function update(changes: Row) {
          onChange(JSON.stringify(rows.map((item, index) => index === i ? {...item, ...changes} : item)));
        }
        const input = (key: string, title: string, numeric = false) => (
          <label className="arction-authoring-field" key={key}>{title}
            <input type={numeric ? "number" : "text"} step={numeric ? "any" : undefined}
              value={row[key] ?? ""} onChange={event => update({[key]:event.target.value})} />
          </label>
        );
        const target = row.element || row.interface || "";
        return <div key={i} className="arction-packing-row">
          {elements ? <>
            {input("id", "DataElement ID")}
            {input("name", "DataElement name")}
            {input("type", "Type")}
            {input("length_bits", "Length (bits)", true)}
            {input("unit", "Unit")}
            {["factor", "offset", "min", "max"].map(key => input(key, key, true))}
            {input("enum", "Enum (JSON object)")}
          </> : <>
            <label className="arction-authoring-field">Mapping target
              <select value={target} onChange={event => {
                const item = targets.find(t => t.id === event.target.value);
                update({element: "", interface: "", ...(item && {[item.key]:item.id})});
              }}>
                <option value="">Choose a Signal or DataElement</option>
                {target && !targets.some(t => t.id === target) && <option value={target}>{target} (missing)</option>}
                {targets.map(t => <option key={t.id} value={t.id}>{t.label} · {t.id}</option>)}
              </select>
            </label>
            {input("start_bit", "Start bit", true)}
            <label className="arction-authoring-field">Byte order
              <select value={row.byte_order} onChange={event => update({byte_order:event.target.value})}>
                <option value="little_endian">Little endian</option>
                <option value="big_endian">Big endian</option>
              </select>
            </label>
          </>}
          <button type="button" className="arction-desktop-btn arction-desktop-btn--danger arction-desktop-btn--sm"
            onClick={() => onChange(JSON.stringify(rows.filter((_, index) => i !== index)))}>
            Remove {label}
          </button>
        </div>;
      })}
      {single && !rows.length && <span>Save to delete this DataElement.</span>}
      {!single && <button type="button" className="arction-desktop-btn arction-desktop-btn--sm" onClick={add}>
        Add {label}
      </button>}
    </fieldset>
  );
}
