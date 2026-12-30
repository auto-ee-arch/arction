import type { PagesModelBundle } from "../types";
import type { CommunicationGraphInput, DisplayPort } from "./types";

function memberStyle(index: number) {
  return {
    stroke: ["#29d3bd", "#df82fa", "#6aaaff"][index % 3],
    strokeDasharray: index ? `${6 + index * 2} 4` : "none",
    strokeWidth: 3.5,
  };
}

export function tsnOverlay(
  { model, budgets }: PagesModelBundle,
  selectedId: string | undefined,
  onSelect: (id: string) => void,
) {
  const domains = model.networks.flatMap((n) =>
    n.ethernet?.gptp ? [{ ...n.ethernet.gptp, network: n.name }] : [],
  );
  const ports = new Map<string, Map<string, string>>();
  for (const node of model.nodes) {
    const labels = new Map<string, string>();
    for (const port of node.ports ?? []) {
      const eth = port.ethernet;
      const label = [eth?.gptp_role, eth?.tsn?.qbv && "Qbv", eth?.tsn?.cbs?.length && "Qav"]
        .filter(Boolean)
        .join(" · ");
      if (label) labels.set(port.id, label);
    }
    if (labels.size) ports.set(node.id, labels);
  }

  const links = new Map(model.links.map((l) => [l.id, l]));
  const styles = new Map<string, ReturnType<typeof memberStyle>>();
  const shared = new Set<string>();
  const choices = (model.interface_routes ?? [])
    .filter((r) => r.redundant_paths?.length)
    .sort((a, b) => a.id.localeCompare(b.id));
  const selected = choices.find((r) => r.id === selectedId) ?? choices[0];
  const frer = selected?.frer;
  const recovery = frer?.sequence_recovery;
  const routes = choices
    .filter((route) => route === selected)
    .map((route) => {
      const stream = model.interfaces.find((i) => i.id === route.interface)?.tsn_stream;
      const seen = new Set<string>();
      const common = new Set<string>();
      const resolved = budgets.network.routes[route.interface]?.tsn_paths?.filter(
        (p) => p.route_id === route.id,
      );
      const members = [route.path, ...route.redundant_paths!].map((declared, index) => {
        const matches = resolved?.filter((p) => p.member_index === index) ?? [];
        return { path: matches.length === 1 ? matches[0].links : undefined, declared };
      });
      members.forEach(({ path }, index) => {
        if (!path) return;
        const points = new Set<string>();
        for (const hop of path) {
          const link = links.get(hop);
          if (!link) continue;
          points.add(link.id);
          points.add(link.from_node);
          if (link.to_node) points.add(link.to_node);
          styles.set(link.id, memberStyle(index));
        }
        for (const point of points) {
          if (seen.has(point)) {
            common.add(point);
            shared.add(point);
          }
          seen.add(point);
        }
      });
      return (
        <span key={route.id}>
          <strong>FRER · {stream?.stream_id ?? route.interface}</strong>{" "}
          {members.map(({ path, declared }, i) =>
            path ? (
              <span
                key={i}
                title={path.join(" → ")}
                style={{
                  borderBottom: `3px ${i ? "dashed" : "solid"} ${memberStyle(i).stroke}`,
                  marginRight: 6,
                }}
              >
                Path {i + 1}
              </span>
            ) : (
              <span
                key={i}
                title={`Unresolved: ${declared.join(" → ")}`}
                style={{ marginRight: 6 }}
              >
                Path {i + 1} · Unresolved
              </span>
            ),
          )}
          {common.size > 0 && (
            <>
              Shared ·{" "}
              {[...common]
                .map((id) => (route.shared_points?.includes(id) ? id : `⚠ ${id} (undeclared)`))
                .join(", ")}
            </>
          )}
        </span>
      );
    });
  if (!domains.length && !ports.size && !routes.length) return undefined;
  const legend = (
    <div className="arction-tsn-legend" data-testid="tsn-legend">
      {domains.map((d) => (
        <span key={d.network}>
          gPTP {d.domain} · {d.network} · GM {d.grandmaster_node}
        </span>
      ))}
      {choices.length > 1 && (
        <label>
          FRER route
          <select value={selected.id} onChange={(event) => onSelect(event.target.value)}>
            {choices.map((r) => (
              <option key={r.id} value={r.id}>
                {r.id} · {r.interface}
              </option>
            ))}
          </select>
        </label>
      )}
      {frer && recovery && (
        <span className="arction-frer-settings">
          <strong>802.1CB · {frer.replication_node} → {frer.elimination_node}</strong>
          <span>Δ ≤ {frer.max_differential_delay_us} µs</span>
          <span>{recovery.algorithm === "vector" ? "Vector" : "Match"}</span>
          <span>History {recovery.history_length}</span>
          <span>Reset {recovery.reset_timeout_ms} ms</span>
        </span>
      )}
      {routes}
    </div>
  );

  function decorate(graph: CommunicationGraphInput): CommunicationGraphInput {
    return {
      nodes: graph.nodes.map((node) => {
        const data = node.data;
        const gm = domains.filter((d) => d.grandmaster_node === node.id);
        const labels = ports.get(node.id);
        const badge = [
          gm.length && `GM · ${gm.map((d) => d.domain).join(", ")}`,
          frer?.replication_node === node.id && "Replicate",
          frer?.elimination_node === node.id && "Eliminate",
          shared.has(node.id) && "Shared",
        ]
          .filter(Boolean)
          .join(" · ");
        if (!badge && !labels) return node;
        const mark = (p: DisplayPort) => (labels?.has(p.id) ? { ...p, tsnLabel: labels.get(p.id) } : p);
        return {
          ...node,
          data: {
            ...data,
            tsnBadge: badge,
            ports: data.ports?.map(mark),
            hostPorts: data.hostPorts?.map(mark),
            externalSidePorts: data.externalSidePorts?.map(mark),
            busPorts: data.busPorts?.map(mark),
          },
        };
      }),
      edges: graph.edges.map((edge) => {
        const style = styles.get(edge.id);
        if (!style) return edge;
        return {
          ...edge,
          style: {
            ...edge.style,
            ...style,
            ...(shared.has(edge.id) && { stroke: "#ffb84d", strokeDasharray: "3 3" }),
          },
        };
      }),
    };
  }
  return { legend, decorate };
}
