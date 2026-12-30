import { isEthernetNetwork, vlanLinkSets, type PagesModelBundle } from "@arction/ui";

type Model = PagesModelBundle["model"];
type Draft = Record<string, string>;
type Step = { id: string; to: string; weight: number; network?: string };

export const routeLabels = {
  cross: "Cross-node",
  local: "Intra-node — no physical hops needed",
  unallocated: "Unallocated",
};

export function endpoints(model: Model, id: string) {
  const iface = model.interfaces.find(i => i.id === id);
  const resolve = (fn: string) => {
    const allocation = model.function_allocations.find(a => a.function === fn);
    const node = model.nodes.find(n => n.id === allocation?.node)?.id;
    return { node, label: [fn || "Missing", node ?? "Unallocated", allocation?.partition].filter(Boolean).join(" → ") };
  };
  const producer = resolve(iface?.producer ?? "");
  const consumers = (iface?.consumers ?? []).map(resolve);
  const targets = [...new Set(consumers.flatMap(c => c.node && c.node !== producer.node ? [c.node] : []))];
  const group: keyof typeof routeLabels = !producer.node || !consumers.length || consumers.some(c => !c.node)
    ? "unallocated" : targets.length ? "cross" : "local";
  return { producer, consumers, targets, group };
}

export function defaultInterface(bundle: PagesModelBundle) {
  const m = bundle.model;
  const cross = m.interfaces.filter(i => endpoints(m, i.id).group === "cross");
  return cross.find(i => bundle.problems.some(d => d.entity_id === i.id && d.code === "ambiguous_network_path"))
    ?? cross.find(i => {
      const plan = planRoute(m, {interface: i.id});
      return plan.targets.some(t => !plan.covered.has(t));
    }) ?? cross[0] ?? m.interfaces[0];
}

// As in arction-core, two attachment Links cost one point-to-point hop.
function adjacency(m: Model, allowed?: Set<string>) {
  const graph = new Map<string, Step[]>();
  for (const n of [...m.nodes, ...m.networks]) graph.set(n.id, []);
  for (const link of m.links) {
    if (allowed && !allowed.has(link.id)) continue;
    const from = link.from_node;
    const to = link.to_node || link.network;
    if (!to || !graph.has(from) || !graph.has(to)) continue;
    const step = { id: link.id, weight: link.to_node ? 2 : 1, network: link.network ?? undefined };
    graph.get(from)?.push({ ...step, to });
    graph.get(to)?.push({ ...step, to: from });
  }
  return graph;
}

function shortestPaths(graph: Map<string, Step[]>, start: string, goal: string) {
  // Compute distances from the consumer, then follow strictly decreasing distances.
  const distances = new Map([[goal, 0]]);
  const pending = new Set([goal]);
  while (pending.size) {
    const current = [...pending].reduce((a,b) => distances.get(a)! <= distances.get(b)! ? a : b);
    pending.delete(current);
    if (current === start) break;
    for (const step of graph.get(current) ?? []) {
      const cost = distances.get(current)! + step.weight;
      if (cost < (distances.get(step.to) ?? Infinity)) {
        distances.set(step.to, cost);
        pending.add(step.to);
      }
    }
  }
  const paths: string[][] = [];
  function collect(at: string, path: string[]) {
    if (paths.length >= 32) return; // Bound the switcher on highly redundant graphs.
    if (at === goal) paths.push(path);
    else for (const step of graph.get(at) ?? []) {
      if (distances.get(at) === (distances.get(step.to) ?? Infinity) + step.weight) {
        collect(step.to, [...path, step.id]);
      }
    }
  }
  collect(start, []);
  return {paths, cost: distances.get(start) ?? Infinity};
}

function walk(graph: Map<string, Step[]>, start: string, hops: string[]) {
  let at = start;
  const seen = new Set([at]);
  const used = new Set<string>();
  let previousNetwork: string | undefined;
  for (const id of hops) {
    if (used.has(id)) return null;
    used.add(id);
    if (previousNetwork === id || at === id) {
      previousNetwork = undefined;
      continue;
    }
    const incident = graph.get(at) ?? [];
    const taps = incident.filter(e => e.to === id && e.weight === 1);
    const step = incident.find(e => e.id === id) ?? (taps.length === 1 ? taps[0] : undefined);
    if (!step || seen.has(step.to)) return null;
    at = step.to;
    seen.add(at);
    used.add(step.id);
    previousNetwork = step.network;
  }
  return {at, seen, used};
}

function reachableFrom(graph: Map<string, Step[]>, goal: string, blocked: Set<string>) {
  const reachable = new Set([goal]);
  for (const node of reachable) {
    for (const step of graph.get(node) ?? []) {
      if (!blocked.has(step.to)) reachable.add(step.to);
    }
  }
  return reachable;
}

// Match core's effective Network first, then fall back to point-to-point port technology.
export function ethernetTopology(model: Model): Model {
  const networks = model.networks.filter(isEthernetNetwork);
  const ids = new Set(networks.map(n => n.id));
  const ports = new Map(model.nodes.map(n => [n.id, new Map(n.ports?.map(p => [p.id, p]))]));
  const links = model.links.filter(link => {
    const from = ports.get(link.from_node)?.get(link.from_port ?? "");
    const to = ports.get(link.to_node ?? "")?.get(link.to_port ?? "");
    const network = link.network ?? from?.ethernet?.vlan_network ?? to?.ethernet?.vlan_network;
    return network ? ids.has(network) : !!link.ethernet ||
      [from, to].some(p => p?.ethernet || /ethernet|^eth$/i.test(p?.technology ?? ""));
  });
  return { ...model, networks, links };
}

export function parseRedundantPaths(raw?: string): string[][] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function commonMemberNodes(model: Model, draft: Draft) {
  const { producer, targets } = endpoints(model, draft.interface);
  if (!producer.node) return [];
  const graph = adjacency(ethernetTopology(model));
  const primary = (draft.path ?? "").split(",").map(id => id.trim()).filter(Boolean);
  const copies = parseRedundantPaths(draft.redundant_paths);
  const members = [primary, ...copies].map(hops => {
    const member = walk(graph, producer.node!, hops);
    if (!member) return new Set<string>();
    // A standalone Network hop implicitly includes the consumer attachment.
    if (hops.length === 1 && targets.length === 1 && member.at === hops[0] &&
        graph.get(member.at)?.some(step => step.to === targets[0])) {
      member.seen.add(targets[0]);
    }
    return member.seen;
  });
  const nodes = new Map(model.nodes.map(node => [node.id, node]));
  return [...members[0]].filter(id => nodes.has(id) && members.every(path => path.has(id)))
    .map(id => nodes.get(id)!);
}

export function planRoute(m: Model, draft: Draft, otherMembers: string[][] = []) {
  const info = endpoints(m, draft.interface);
  const { producer, targets, group } = info;
  const graph = adjacency(m);
  const start = producer.node ?? "";
  const taps = (at: string, net: string) => (graph.get(at) ?? []).filter(e => e.to === net && e.weight === 1);
  // A standalone Network hop is shorthand for *all* remote consumers in core.
  const shared = (net: string) => targets.length > 0 && [start, ...targets].every(n => taps(n, net).length === 1);
  const covered = new Set<string>();
  const pinned = new Set<string>();
  const busLinks = (net: string) => [start, ...targets].map(n => taps(n, net)[0].id);
  for (const route of m.interface_routes) {
    if (route.interface !== draft.interface || route.id === draft.id) continue;
    let routeTarget: string | undefined;
    let routeMatched = false;
    if (route.path.length === 1 && shared(route.path[0])) {
      targets.forEach(t => covered.add(t));
      busLinks(route.path[0]).forEach(id => pinned.add(id));
      routeMatched = true;
    } else {
      const routeWalk = walk(graph, start, route.path);
      if (routeWalk && targets.includes(routeWalk.at)) {
        covered.add(routeWalk.at);
        routeWalk.used.forEach(id => pinned.add(id));
        routeTarget = routeWalk.at;
        routeMatched = true;
      }
    }
    if (routeMatched) {
      for (const replica of route.redundant_paths ?? []) {
        if (replica.length === 1 && shared(replica[0])) {
          if (targets.length === 1) busLinks(replica[0]).forEach(id => pinned.add(id));
        } else {
          const replicaWalk = walk(graph, start, replica);
          if (replicaWalk && (routeTarget ? replicaWalk.at === routeTarget : targets.length === 1 && replicaWalk.at === targets[0])) {
            replicaWalk.used.forEach(id => pinned.add(id));
          }
        }
      }
    }
  }

  // Every copy uses the same VLAN, including implicit Network attachments.
  for (const path of otherMembers) {
    const links = path.length === 1 && shared(path[0]) ? busLinks(path[0]) : walk(graph, start, path)?.used;
    links?.forEach(id => pinned.add(id));
  }

  const hops = (draft.path ?? "").split(",").map(s => s.trim()).filter(Boolean);
  const frontier = group === "cross" ? walk(graph, start, hops) : null;
  const available = targets.filter(t => !covered.has(t));
  const declared = m.interfaces.find(i => i.id === draft.interface)?.vlan_id;
  const reachable = reachableFrom(graph, start, new Set());
  const remote = available.filter(t => reachable.has(t));
  const options = vlanLinkSets(m, declared).flatMap(ids => {
    const permits = (id: string) => ids.has(id) || m.networks.some(n => n.id === id);
    if (![...pinned].every(permits)) return [];
    const filtered = adjacency(m, ids);
    const routes = new Map(remote.map(goal => [goal, shortestPaths(filtered, start, goal)]));
    const cost = [...routes.values()].reduce((sum, r) => sum + r.cost, 0);
    return Number.isFinite(cost) ? [{filtered, permits, routes, cost}] : [];
  });
  const best = Math.min(...options.map(o => o.cost));
  const suggested = (goal: string) => {
    const unique = new Map<string, string[]>();
    for (const option of options) {
      if (option.cost !== best) continue;
      for (const path of option.routes.get(goal)?.paths ?? []) {
        if (unique.size < 32) unique.set(JSON.stringify(path), path);
      }
    }
    return [...unique.values()].map(path => {
      const first = graph.get(start)?.find(e => e.id === path[0]);
      return targets.length === 1 && path.length === 2 && first?.weight === 1 && shared(first.to)
        ? [first.to] : path;
    });
  };
  const selected = targets.includes(draft.target) ? draft.target : frontier?.at;
  const target = selected && targets.includes(selected) ? selected :
    (available.length > 1 && available.find(t => suggested(t).length > 1)) || available[0] || targets[0];
  const duplicate = covered.has(target);
  const paths = group === "cross" && !duplicate ? suggested(target) : [];
  const allConsumers = hops.length === 1 && shared(hops[0]) &&
    (targets.length === 1 || (!draft.target && !covered.size));
  const usedLinks = allConsumers ? busLinks(hops[0]) : [...(frontier?.used ?? [])];
  const compatible = options.filter(o => usedLinks.every(o.permits));
  const vlanBlocked = reachable.has(target) && !compatible.length;
  const valid = !!frontier && !vlanBlocked && !duplicate && hops.length > 0 && (frontier.at === target || allConsumers);
  const candidates = new Set<string>();
  if (frontier && !duplicate && !valid && !frontier.seen.has(target)) {
    const {at, seen, used} = frontier;
    for (const {filtered} of compatible) {
      const remaining = reachableFrom(filtered, target, seen);
      for (const step of filtered.get(at) ?? []) {
        if (used.has(step.id) || !remaining.has(step.to)) continue;
        candidates.add(step.id);
        if (step.weight === 1 && !used.has(step.to) && taps(at, step.to).length === 1) candidates.add(step.to);
      }
    }
  }
  return { ...info, target, covered, duplicate, allConsumers, vlanBlocked, valid, paths, candidates };
}

export function isRouteDraftValid(m: Model, draft: Draft): boolean {
  const copies = parseRedundantPaths(draft.redundant_paths);
  if (!copies.length) return planRoute(m, draft).valid;
  const topology = ethernetTopology(m);
  const primaryHops = (draft.path ?? "").split(",").map(s => s.trim()).filter(Boolean);
  const primary = planRoute(topology, draft, copies);
  if (!primary.valid || (primary.allConsumers && primary.targets.length > 1)) return false;
  return copies.every((hops, i) =>
    planRoute(
      topology,
      { ...draft, target: primary.target, path: hops.join(", ") },
      [primaryHops, ...copies.filter((_, j) => i !== j)],
    ).valid,
  );
}

export function prefillRoute(m: Model, id: string, target = "", routeId = "") {
  const plan = planRoute(m, { interface: id, target, id: routeId });
  return { target: plan.target ?? "", path: plan.paths[0]?.join(", ") ?? "" };
}
