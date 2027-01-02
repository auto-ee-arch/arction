import { TsnPortFields } from "./TsnPortFields";
import { portCatalog } from "./linkPorts";
import {
  isMulticastIp,
  parseCidr,
  supportsV2Packing,
  type CanFd,
  type Ethernet,
  type PagesModelBundle,
  type LinkEthernet,
  type PortEthernet,
} from "@arction/ui";

type Row = { id: string | number; name?: string; subnet?: string | null; vlan_id?: string | number | null };
type EthernetDraft = Pick<Ethernet,"gptp"> & Omit<PortEthernet & LinkEthernet, "queues"> & { vlans?: Row[]; queues?: Row[] };
type Scope = "network" | "port" | "link";
type CanDraft = Partial<Record<keyof CanFd, string | number>>;

function validateShaping({ qbv, cbs = [] }: NonNullable<PortEthernet["tsn"]>) {
  const validQueue = (q: number) => Number.isInteger(q) && q >= 0 && q <= 7;
  if (qbv) {
    if (!Number.isInteger(qbv.cycle_us) || qbv.cycle_us < 1 || qbv.cycle_us > 4294967295) {
      throw new Error("Enter a whole Qbv cycle between 1 and 4294967295 µs.");
    }
    if (!qbv.gates.length) throw new Error("Add at least one Qbv gate or disable Qbv.");
    let end = 0;
    for (const gate of [...qbv.gates].sort((a, b) => a.open_us - b.open_us)) {
      if (!validQueue(gate.queue)) throw new Error("Choose a gate queue from 0 to 7.");
      if (!Number.isInteger(gate.open_us) || !Number.isInteger(gate.close_us) ||
          gate.open_us < 0 || gate.open_us >= gate.close_us || gate.close_us > qbv.cycle_us) {
        throw new Error("Gate times must be whole µs with 0 ≤ open < close ≤ cycle.");
      }
      if (gate.open_us < end) throw new Error("Qbv gate windows must not overlap.");
      end = gate.close_us;
    }
  }
  const queues = new Set<number>();
  let total = 0;
  for (const { queue, idle_slope_pct: slope } of cbs) {
    if (!validQueue(queue) || queues.has(queue)) throw new Error("Use unique CBS queues from 0 to 7.");
    queues.add(queue);
    total += slope;
    if (!Number.isFinite(slope) || slope < 0 || slope > 100 || total - 100 > 1600 * Number.EPSILON) {
      throw new Error("Enter CBS idle slopes from 0 to 100% totaling at most 100%.");
    }
  }
}

export function parseProtocol(key: string, raw: string, scope: Scope = "network"): Ethernet | LinkEthernet | PortEthernet | CanFd {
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
      if (row.id === "") throw new Error(queue ? "Enter a PCP." : "Enter a VLAN ID.");
      if (!Number.isInteger(id) || id < (queue ? 0 : 1) || id > (queue ? 7 : 4094)) {
        throw new Error(queue ? "PCP must be 0–7." : "VLAN ID must be 1–4094.");
      }
      if (seen.has(id)) {
        throw new Error(queue ? `PCP ${id} is already assigned here.` :
          `VLAN ${id} is already defined on this Network. Select it in Manage Ports to add members.`);
      }
      seen.add(id);
      const vlan = row.vlan_id;
      const name = row.name?.trim();
      const subnet = !queue ? row.subnet?.trim() : undefined;
      if (subnet) {
        const parsed = parseCidr(subnet);
        if (!parsed) {
          throw new Error(`VLAN ${id} subnet '${subnet}' must be a valid CIDR (e.g. 10.10.0.0/24).`);
        }
        if (isMulticastIp(parsed.ip.normalized)) {
          throw new Error(`VLAN ${id} subnet '${subnet}' cannot be a multicast range.`);
        }
      }
      return {
        id,
        ...(name ? { name } : {}),
        ...(subnet ? { subnet } : {}),
        ...(vlan == null || vlan === "" ? {} : { vlan_id: Number(vlan) }),
      };
    });
  }
  const vlans = rows(eth.vlans);
  const queues = rows(eth.queues, true);
  if (scope === "link") {
    return {
      ...(eth.allowed_vlans && {allowed_vlans: eth.allowed_vlans}),
      ...(queues.length && {queues}),
    };
  }
  if (scope === "port") {
    if (eth.tsn) validateShaping(eth.tsn);
    const {vlan_network, pvid, tagged_vlans} = eth;
    return {
      ...(eth.tsn && {tsn:eth.tsn}),
      ...(eth.gptp_role && {gptp_role:eth.gptp_role}),
      ...(vlan_network && {vlan_network}),
      ...(pvid != null && {pvid}),
      ...(tagged_vlans?.length && {tagged_vlans}),
      ...(queues.length && {queues}),
    };
  }
  if (queues.some(q => q.vlan_id != null && !vlans.some(v => v.id === q.vlan_id))) {
    throw new Error("Select a declared VLAN for the queue.");
  }
  if (eth.gptp && !eth.gptp.grandmaster_node) throw new Error("Select the grandmaster Node.");
  return {vlans, queues, ...(eth.gptp && {gptp:eth.gptp})};
}

export function ProtocolFields({protocol, value, busy, onChange, model, nodeId, portId, networkId, scope = "network"}: {
  model?: PagesModelBundle;
  nodeId?: string;
  networkId?: string;
  portId?: string;
  scope?: Scope;
  protocol: string; value: string; busy: boolean; onChange: (raw: string) => void;
}) {
  const fd: CanDraft = JSON.parse(value || "{}");
  const eth: EthernetDraft = JSON.parse(value || "{}");
  const networks = model?.model.networks.filter(n => /ethernet|^eth$/i.test(n.technology ?? "")) ?? [];
  const { bound, peer } = scope === "port" && nodeId && portId && model
    ? portCatalog(model, nodeId, portId) : {};
  const network = networks.find(n => n.id === (networkId ?? bound ?? eth.vlan_network ?? peer));
  const options = scope === "network" ? eth.vlans : network?.ethernet?.vlans;
  function updateEthernet(next: EthernetDraft) {
    onChange(next.vlans?.length || next.queues?.length || next.pvid || next.tagged_vlans?.length ||
      next.tsn || next.gptp_role || next.gptp || next.allowed_vlans || next.vlan_network ? JSON.stringify(next) : "");
  }

  function missingReferences() {
    if (scope === "network") return null;
    const declared = new Set(options?.map(v => Number(v.id)));
    const references = [
      ...(eth.pvid != null ? [eth.pvid] : []),
      ...(eth.tagged_vlans ?? []),
      ...(eth.allowed_vlans ?? []),
      ...(eth.queues ?? []).flatMap(q => q.vlan_id == null || q.vlan_id === "" ? [] : [Number(q.vlan_id)]),
    ];
    const missing = new Set(references.filter(vid => !declared.has(vid)));
    if (!missing.size) return null;
    const remove = () => updateEthernet({
      ...eth,
      pvid: eth.pvid != null && missing.has(eth.pvid) ? undefined : eth.pvid,
      tagged_vlans: eth.tagged_vlans?.filter(vid => !missing.has(vid)),
      allowed_vlans: eth.allowed_vlans?.filter(vid => !missing.has(vid)),
      queues: eth.queues?.map(q => missing.has(Number(q.vlan_id)) ? {...q, vlan_id:undefined} : q),
    });
    return <div role="alert">
      <span>Missing VLANs · {[...missing].join(", ")}</span>
      <button type="button" className="arction-desktop-btn arction-desktop-btn--secondary" onClick={remove}>
        Remove missing VLAN references
      </button>
    </div>;
  }

  function linkPermissions() {
    const allowed = eth.allowed_vlans;
    if (!options?.length && !allowed) return <small>Select a Network with VLANs to restrict this Link.</small>;
    return <div className="arction-vlan-list">
      <label>
        <input type="checkbox" checked={allowed !== undefined}
          onChange={e => updateEthernet({...eth, allowed_vlans:e.target.checked ? [] : undefined})} />
        Restrict allowed VLANs
      </label>
      {allowed && options?.map(v => {
        const vid = Number(v.id);
        return <label key={vid}>
          <input type="checkbox" checked={allowed.includes(vid)}
            onChange={e => updateEthernet({...eth, allowed_vlans:e.target.checked
              ? [...allowed, vid] : allowed.filter(t => t !== vid)})} />
          Allow {vid}{v.name && ` · ${v.name}`}
        </label>;
      })}
      {allowed?.length === 0 && <small>No VLANs allowed</small>}
    </div>;
  }

  function membership() {
    const changeCatalog = (vlan_network?: string) => updateEthernet({
      vlan_network,
      tsn:eth.tsn, gptp_role:eth.gptp_role,
      queues: eth.queues?.map(q => ({...q, vlan_id:undefined})),
    });
    const tagged = eth.tagged_vlans ?? [];
    const selectPvid = (raw: string) => {
      const pvid = raw ? Number(raw) : undefined;
      updateEthernet({...eth, pvid, tagged_vlans: tagged.filter(v => v !== pvid)});
    };
    return <>
      {bound ? <>
        <p>VLAN Network · {network?.name ?? bound}</p>
        {eth.vlan_network && eth.vlan_network !== bound && <div role="alert">
          This port references {eth.vlan_network}. Switching to the linked Network clears the old
          VLAN memberships and queue VLAN references.
          <button type="button" className="arction-desktop-btn arction-desktop-btn--secondary"
            onClick={() => changeCatalog()}>Use linked Network {bound}</button>
        </div>}
      </> :
        <label>VLAN Network
          <select aria-label={portId + " VLAN Network"} value={eth.vlan_network ?? ""}
            onChange={e => changeCatalog(e.target.value)}>
            <option value="">{peer ? "(inherit: " + peer + ")" : "Select a Network"}</option>
            {networks.map(n => <option key={n.id} value={n.id}>{n.name} · {n.id}</option>)}
          </select>
        </label>}
      {!options?.length ? <small>Define VLANs on an Ethernet Network first.</small> : <>
        <label>Untagged VLAN (PVID)
          <select aria-label={portId + " Untagged VLAN (PVID)"} value={eth.pvid ?? ""}
            onChange={e => selectPvid(e.target.value)}>
            <option value="">None</option>
            {options.map(v => <option key={v.id} value={v.id}>{v.id}{v.name && ` · ${v.name}`}</option>)}
          </select>
        </label>
        <div className="arction-vlan-list">
          <strong>{tagged.length ? "Trunk" : eth.pvid ? "Access" : "Unconfigured"} · Tagged VLANs</strong>
          {options.map(v => {
            const vid = Number(v.id);
            const title = v.name ? vid + " · " + v.name : String(vid);
            return <label key={vid}>
              <input aria-label={portId + " Tagged " + title} type="checkbox" checked={tagged.includes(vid)}
                disabled={eth.pvid === vid}
                onChange={e => updateEthernet({...eth, tagged_vlans:e.target.checked
                  ? [...tagged, vid] : tagged.filter(t => t !== vid)})} />
              {title}
            </label>;
          })}
        </div>
      </>}
    </>;
  }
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
      updateEthernet(next);
    };
    return <>
      {rows.map((row,i) => {
        const title = label + " " + (i+1);
        const change = (patch: Partial<Row>) => update(rows.map((r,j) => i === j ? {...r,...patch} : r));
        return <div key={i} className="arction-protocol-row">
          <label>{title} {key === "vlans" ? "ID" : "PCP"}<input type="number" value={row.id}
            onChange={e => change({id:e.target.value})} /></label>
          <label>{title} Name<input value={row.name ?? ""} onChange={e => change({name:e.target.value})}/></label>
          {key === "vlans" && (supportsV2Packing(model?.schema_version) || Boolean(row.subnet)) && (
            <label>{title} Subnet (CIDR)<input placeholder="10.10.0.0/24" value={row.subnet ?? ""}
              onChange={e => change({subnet:e.target.value})} /></label>
          )}
          {key === "queues" && <label>{title} VLAN<select value={row.vlan_id ?? ""}
            onChange={e => change({vlan_id:e.target.value})}>
            <option value="">Any</option>
            {options?.map((v,j) => <option key={j} value={v.id}>{v.id}{v.name && ` · ${v.name}`}</option>)}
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
    </> : <>
      {scope === "port" ? membership() : scope === "link" ? linkPermissions() : list("vlans","VLAN")}
      {scope === "network" && supportsV2Packing(model?.schema_version) && <>
        <label>Grandmaster Node
          <select value={eth.gptp?.grandmaster_node ?? ""} onChange={e => updateEthernet({...eth,
            gptp:e.target.value ? {domain:eth.gptp?.domain ?? 0, grandmaster_node:e.target.value} : undefined})}>
            <option value="">No gPTP Domain</option>
            {model?.model.nodes.map(n => <option key={n.id} value={n.id}>{n.name} · {n.id}</option>)}
          </select>
        </label>
        {eth.gptp && <label>gPTP Domain
          <input type="number" min={0} max={255} required value={eth.gptp.domain}
            onChange={e => updateEthernet({...eth, gptp:{...eth.gptp!,domain:Number(e.target.value)}})} />
        </label>}
      </>}
      {scope === "port" && supportsV2Packing(model?.schema_version) &&
        <TsnPortFields id={portId ?? ""} ethernet={eth} onChange={patch => updateEthernet({...eth,...patch})} />}
      {missingReferences()}
      {list("queues","Queue")}
    </>}
  </fieldset>;
}
