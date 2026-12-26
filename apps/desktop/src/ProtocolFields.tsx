import type { CanFd, Ethernet } from "@arction/ui";

type Row = { id: string | number; name?: string; vlan_id?: string | number | null };
type EthernetDraft = { vlans?: Row[]; queues?: Row[] };
type CanDraft = Partial<Record<keyof CanFd, string | number>>;

export function parseProtocol(key: string, raw: string): Ethernet | CanFd {
  if (key === "can_fd") {
    const fd: CanDraft = JSON.parse(raw);
    const arbitration = Number(fd.arbitration_bitrate_kbps);
    const data = Number(fd.data_bitrate_kbps);
    if (!(arbitration > 0 && data >= arbitration && Number.isFinite(data))) {
      throw new Error("Enter positive CAN-FD bitrates with data ≥ arbitration.");
    }
    return {arbitration_bitrate_kbps: arbitration, data_bitrate_kbps: data};
  }
  const eth: EthernetDraft = JSON.parse(raw);
  function rows(values: Row[] = [], queue = false) {
    const seen = new Set<number>();
    return values.map(row => {
      const id = Number(row.id);
      if (row.id === "" || !Number.isInteger(id) || id < (queue ? 0 : 1) ||
          id > (queue ? 7 : 4094) || seen.has(id)) {
        throw new Error(queue ? "Use a unique PCP (0–7)." : "Use a unique VLAN ID (1–4094).");
      }
      seen.add(id);
      const vlan = row.vlan_id;
      const name = row.name?.trim();
      return {id, ...(name ? {name} : {}), ...(vlan == null || vlan === "" ? {} : { vlan_id: Number(vlan) })};
    });
  }
  const vlans = rows(eth.vlans);
  const queues = rows(eth.queues, true);
  if (queues.some(q => q.vlan_id != null && !vlans.some(v => v.id === q.vlan_id))) {
    throw new Error("Select a declared VLAN for the queue.");
  }
  return {vlans, queues};
}

export function ProtocolFields({protocol, value, busy, onChange}: {
  protocol: string; value: string; busy: boolean; onChange: (raw: string) => void;
}) {
  const fd: CanDraft = JSON.parse(value || "{}");
  const eth: EthernetDraft = JSON.parse(value || "{}");
  function bitrate(key: keyof CanFd, label: string) {
    return <label>{label}<input type="number" step="any" value={fd[key] ?? ""}
      onChange={e => {
        const next = {...fd, [key]: e.target.value};
        onChange(Object.values(next).some(Boolean) ? JSON.stringify(next) : "");
      }} /></label>;
  }
  function list(key: "vlans" | "queues", label: string) {
    const rows = eth[key] ?? [];
    const update = (items: Row[]) => {
      const next = {...eth, [key]: items};
      onChange(next.vlans?.length || next.queues?.length ? JSON.stringify(next) : "");
    };
    return <>
      {rows.map((row,i) => {
        const title = label + " " + (i+1);
        const change = (patch: Partial<Row>) => update(rows.map((r,j) => i === j ? {...r,...patch} : r));
        return <div key={i} className="arction-protocol-row">
          <label>{title} {key === "vlans" ? "ID" : "PCP"}<input type="number" value={row.id}
            onChange={e => change({id:e.target.value})} /></label>
          <label>{title} Name<input value={row.name ?? ""} onChange={e => change({name:e.target.value})}/></label>
          {key === "queues" && <label>{title} VLAN<select value={row.vlan_id ?? ""}
            onChange={e => change({vlan_id:e.target.value})}>
            <option value="">Any</option>
            {eth.vlans?.map((v,j) => <option key={j} value={v.id}>{v.id}{v.name && ` · ${v.name}`}</option>)}
          </select></label>}
          <button type="button" aria-label={"Remove " + title} onClick={() => update(rows.filter((_,j) => j !== i))}>×</button>
        </div>;
      })}
      <button type="button" className="arction-desktop-btn arction-desktop-btn--secondary"
        onClick={() => update([...rows,{id:"",name:""}])}>+ {label}</button>
    </>;
  }
  return <fieldset className="arction-protocol" disabled={busy} data-yaml-key={protocol}>
    <legend>Protocol &amp; Timing Constraints · {protocol === "can_fd" ? "CAN-FD" : "Ethernet"}</legend>
    {protocol === "can_fd" ? <>
      {bitrate("arbitration_bitrate_kbps","Arbitration bitrate (kbps)")}
      {bitrate("data_bitrate_kbps","Data bitrate (kbps)")}
    </> : <>{list("vlans","VLAN")} {list("queues","Queue")}</>}
  </fieldset>;
}
