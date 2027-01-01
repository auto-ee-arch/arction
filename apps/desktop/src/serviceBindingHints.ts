import {
  isMulticastIp,
  parseIp,
  type DdsDurability,
  type DdsReliability,
  type PagesModelBundle,
} from "@arction/ui";
import {
  checkEndpointAddressing,
  collectAddressingIndex,
  resolveVlanNetwork,
  type AddressingLiveHints,
} from "./addressingHints";
import {
  fmtHex,
  parseConsumersDraft,
  parseDdsDraft,
  parseEndpointDraft,
  parseSomeIpDraft,
  tryParseUint,
} from "./serviceBindingCodec";

const RELIABILITY_RANK: Record<DdsReliability, number> = {
  best_effort: 0,
  reliable: 1,
};

const DURABILITY_RANK: Record<DdsDurability, number> = {
  volatile: 0,
  transient_local: 1,
  transient: 2,
  persistent: 3,
};

export function computeServiceBindingLiveHints(
  bundle: PagesModelBundle,
  values: Record<string, string>,
  creating: boolean,
): AddressingLiveHints {
  const errors: string[] = [];
  const notes: string[] = [];
  const protocol = values.protocol === "dds" ? "dds" : "someip";
  const ifaceId = values.interface?.trim() ?? "";
  const iface = bundle.model.interfaces.find((i) => i.id === ifaceId);

  if (iface && iface.kind !== "service") {
    errors.push(`Interface '${iface.id}' is a Signal; ServiceBindings only apply to Service Interfaces.`);
  }
  const existingOnIface = (bundle.model.service_bindings ?? []).find(
    (sb) => sb.interface === ifaceId && (creating || sb.id !== values.id),
  );
  if (existingOnIface) {
    errors.push(
      `Interface '${ifaceId}' is already bound by '${existingOnIface.id}' (at most one SOME/IP or DDS binding per Service).`,
    );
  }

  const explicitVlan = values.vlan_id?.trim() ? Number(values.vlan_id) : undefined;
  const vlanId = explicitVlan ?? iface?.vlan_id ?? bundle.budgets.network.routes[ifaceId]?.vlan_id;
  const networkId = values.network?.trim() || undefined;
  const net = resolveVlanNetwork(bundle, networkId, vlanId);
  const subnet =
    vlanId != null ? net?.ethernet?.vlans.find((v) => v.id === vlanId)?.subnet ?? undefined : undefined;
  const resolvedNetId = net?.id ?? networkId;

  const index = collectAddressingIndex(bundle, creating ? undefined : values.id);
  const ctx = {
    index,
    draftNodeIps: new Map<string, string>(),
    resolvedNetId,
    vlanId,
    subnet,
    errors,
    notes,
  };

  const provider = parseEndpointDraft(values.provider ?? "");
  const consumers = parseConsumersDraft(values.consumers ?? "[]");
  checkEndpointAddressing(
    ctx,
    provider,
    "Provider",
    true,
    false,
    "Provider must declare a fixed L4 port instead of 'dynamic'.",
  );
  consumers.forEach((c, i) => checkEndpointAddressing(ctx, c, `Consumer ${i + 1}`, false, true));

  const parentAvg =
    iface?.bandwidth_mbps ?? (iface?.avg_mbps != null ? iface.avg_mbps : iface?.peak_mbps != null ? 0 : undefined);
  const parentPeak = iface?.bandwidth_mbps ?? iface?.peak_mbps ?? iface?.avg_mbps;
  const checkBwSum = (rows: Array<{ label: string; avg_mbps: string; peak_mbps: string }>) => {
    let anyAvg = false;
    let anyPeak = false;
    let sumAvg = 0;
    let sumPeak = 0;
    for (const r of rows) {
      const avgVal = r.avg_mbps.trim() ? Number(r.avg_mbps) : undefined;
      const peakVal = r.peak_mbps.trim() ? Number(r.peak_mbps) : undefined;
      if (avgVal != null && Number.isFinite(avgVal)) {
        anyAvg = true;
        sumAvg += avgVal;
      }
      if (peakVal != null && Number.isFinite(peakVal)) {
        anyPeak = true;
        sumPeak += peakVal;
      }
      if (avgVal != null && peakVal != null && Number.isFinite(avgVal) && Number.isFinite(peakVal) && peakVal < avgVal) {
        errors.push(`${r.label}: peak_mbps (${peakVal}) is less than avg_mbps (${avgVal}).`);
      }
    }
    if (anyAvg && parentAvg != null && Math.abs(sumAvg - parentAvg) > 1e-6 * Math.max(1, parentAvg)) {
      errors.push(`Member avg_mbps sum (${sumAvg}) does not match parent Interface (${parentAvg} Mbps).`);
    }
    if (anyPeak && parentPeak != null && Math.abs(sumPeak - parentPeak) > 1e-6 * Math.max(1, parentPeak)) {
      errors.push(`Member peak_mbps sum (${sumPeak}) does not match parent Interface (${parentPeak} Mbps).`);
    }
  };

  if (protocol === "someip") {
    const s = parseSomeIpDraft(values.someip ?? "");
    const sid = tryParseUint(s.service_id);
    const iid = tryParseUint(s.instance_id);
    const major = tryParseUint(s.major_version);
    if (sid != null && iid != null) {
      const dup = (bundle.model.service_bindings ?? []).find(
        (sb) =>
          sb.protocol === "someip" &&
          sb.someip?.service_id === sid &&
          sb.someip?.instance_id === iid &&
          (creating || sb.id !== values.id),
      );
      if (dup) {
        errors.push(`SOME/IP (${fmtHex(sid)}, instance ${iid}) is already used by '${dup.id}'.`);
      }
    }
    if (major != null) {
      const provMajor = tryParseUint(provider.major_version);
      if (provMajor != null && provMajor !== major) {
        errors.push(`Provider major_version (${provMajor}) does not match SOME/IP major_version (${major}).`);
      }
      consumers.forEach((c, i) => {
        const cm = tryParseUint(c.major_version);
        if (cm != null && cm !== major) {
          errors.push(`Consumer ${i + 1} major_version (${cm}) does not match provider major_version (${major}).`);
        }
      });
    }
    if (s.transport !== "both") {
      if (provider.l4_protocol !== s.transport) {
        errors.push(`Provider protocol '${provider.l4_protocol}' conflicts with SOME/IP transport '${s.transport}'.`);
      }
      consumers.forEach((c, i) => {
        if (c.l4_protocol !== s.transport) {
          errors.push(`Consumer ${i + 1} protocol '${c.l4_protocol}' conflicts with SOME/IP transport '${s.transport}'.`);
        }
      });
    }
    const validEventIds = new Set<number>();
    for (const m of s.methods) {
      const id = tryParseUint(m.id);
      if (id != null && id >= 0x8000) {
        errors.push(`Method '${m.name || m.id}' ID must be < 0x8000.`);
      }
    }
    for (const ev of s.events) {
      const id = tryParseUint(ev.id);
      if (id != null) {
        if (id < 0x8000) errors.push(`Event '${ev.name || ev.id}' ID must be >= 0x8000.`);
        else validEventIds.add(id);
      }
    }
    for (const f of s.fields) {
      const g = tryParseUint(f.getter_id);
      const st = tryParseUint(f.setter_id);
      const n = tryParseUint(f.notifier_id);
      if (g != null && g >= 0x8000) errors.push(`Field '${f.name}' getter_id must be < 0x8000.`);
      if (st != null && st >= 0x8000) errors.push(`Field '${f.name}' setter_id must be < 0x8000.`);
      if (n != null) {
        if (n < 0x8000) errors.push(`Field '${f.name}' notifier_id must be >= 0x8000.`);
        else validEventIds.add(n);
      }
    }
    if (s.sd_multicast_ip.trim()) {
      const sdIp = s.sd_multicast_ip.trim();
      if (!parseIp(sdIp) || !isMulticastIp(sdIp)) {
        errors.push(`SD multicast_ip '${sdIp}' must be an IPv4 multicast address (224.0.0.0/4).`);
      }
    }
    for (const eg of s.eventgroups) {
      const seenEgEvents = new Set<number>();
      for (const tok of eg.events.split(",").map((t) => t.trim()).filter(Boolean)) {
        const id = tryParseUint(tok);
        if (id != null) {
          if (id < 0x8000) {
            errors.push(`Eventgroup '${eg.name || eg.id}' event ${fmtHex(id)} must be >= 0x8000.`);
          } else if (seenEgEvents.has(id)) {
            errors.push(`Eventgroup '${eg.name || eg.id}' lists event ${fmtHex(id)} more than once.`);
          } else {
            seenEgEvents.add(id);
            if (!validEventIds.has(id)) {
              errors.push(`Eventgroup '${eg.name || eg.id}' references unknown event ${fmtHex(id)}.`);
            }
          }
        }
      }
      const mcastIp = eg.multicast_ip.trim();
      if (mcastIp) {
        if (!parseIp(mcastIp) || !isMulticastIp(mcastIp)) {
          errors.push(`Eventgroup '${eg.name || eg.id}' multicast_ip '${mcastIp}' must be an IPv4 multicast address (224.0.0.0/4).`);
        }
      } else if (eg.multicast_port.trim()) {
        errors.push(`Eventgroup '${eg.name || eg.id}' multicast_port requires multicast_ip.`);
      }
    }
    checkBwSum([
      ...s.methods.map((m, i) => ({ label: `Method '${m.name || i + 1}'`, avg_mbps: m.avg_mbps, peak_mbps: m.peak_mbps })),
      ...s.events.map((ev, i) => ({ label: `Event '${ev.name || i + 1}'`, avg_mbps: ev.avg_mbps, peak_mbps: ev.peak_mbps })),
      ...s.fields.map((f, i) => ({ label: `Field '${f.name || i + 1}'`, avg_mbps: f.avg_mbps, peak_mbps: f.peak_mbps })),
    ]);
  } else {
    const d = parseDdsDraft(values.dds ?? "");
    const consumerNodes = new Set(consumers.map((c) => c.node).filter(Boolean));
    for (const topic of d.topics) {
      const wRel = RELIABILITY_RANK[topic.qos.reliability];
      const wDur = DURABILITY_RANK[topic.qos.durability];
      const wDead = topic.qos.deadline_ms.trim() ? Number(topic.qos.deadline_ms) : null;
      for (const r of topic.readers) {
        if (r.node && !consumerNodes.has(r.node)) {
          errors.push(`Topic '${topic.name}' reader Node '${r.node}' is not in consumer endpoints.`);
        }
        if (wRel < RELIABILITY_RANK[r.qos.reliability]) {
          errors.push(
            `Topic '${topic.name}' RxO mismatch: writer offers ${topic.qos.reliability}, reader '${r.node || "?"}' requests ${r.qos.reliability}.`,
          );
        }
        if (wDur < DURABILITY_RANK[r.qos.durability]) {
          errors.push(
            `Topic '${topic.name}' RxO mismatch: writer offers ${topic.qos.durability}, reader '${r.node || "?"}' requests ${r.qos.durability}.`,
          );
        }
        const rDead = r.qos.deadline_ms.trim() ? Number(r.qos.deadline_ms) : null;
        if (rDead != null && Number.isFinite(rDead) && (wDead == null || wDead > rDead)) {
          errors.push(
            `Topic '${topic.name}' RxO deadline mismatch: writer deadline (${wDead ?? "infinite"} ms) cannot satisfy reader '${r.node || "?"}' (${rDead} ms).`,
          );
        }
      }
    }
    checkBwSum(d.topics.map((t, i) => ({ label: `Topic '${t.name || i + 1}'`, avg_mbps: t.avg_mbps, peak_mbps: t.peak_mbps })));
  }

  return { errors, notes };
}
