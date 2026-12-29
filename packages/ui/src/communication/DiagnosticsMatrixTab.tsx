import { formatCanHex, formatHexId } from "./serviceFormat";
import type {
  DerivedDiagnosticCanRow,
  DiagnosticCanIdKind,
  DiagnosticRoute,
  NodeEntity,
  PagesModelBundle,
  Problem,
  ResolvedDiagnosticRoute,
} from "../types";

const DIAG_CAN_KIND_LABELS: Record<DiagnosticCanIdKind, string> = {
  physical_request: "Physical Request",
  functional_request: "Functional Request",
  response: "Response",
};

const DIAGNOSTIC_NODE_PROBLEM_CODES = new Set<string>([
  "requires_schema_v2",
  "invalid_diagnostics_config",
  "duplicate_doip_logical_address",
  "diagnostic_can_id_collision",
  "ambiguous_diagnostic_route",
  "diagnostic_target_unreachable",
  "invalid_diagnostic_translation_hop",
  "reprogramming_budget_warning",
  "reprogramming_budget_exceeded",
  "reprogramming_capacity_unknown",
  "reprogramming_route_unavailable",
]);

export function diagnosticRouteMatchesNetwork(
  route: DiagnosticRoute,
  netId: string,
  resolvedRoutes: ResolvedDiagnosticRoute[],
  links: PagesModelBundle["model"]["links"],
): boolean {
  if (!netId) return true;
  if (route.path.includes(netId)) return true;
  if (
    resolvedRoutes.some(
      (r) => r.route_id === route.id && r.traversed_networks.includes(netId),
    )
  ) {
    return true;
  }
  const linksById = new Map(links.map((l) => [l.id, l]));
  return route.path.some((hop) => linksById.get(hop)?.network === netId);
}

export function diagnosticNodeMatchesNetwork(
  node: NodeEntity,
  netId: string,
  routes: ResolvedDiagnosticRoute[],
  explicitRoutes: DiagnosticRoute[],
  canRows: DerivedDiagnosticCanRow[],
  links: PagesModelBundle["model"]["links"],
): boolean {
  if (!netId) return true;
  if (canRows.some((r) => r.node_id === node.id && r.network_id === netId)) return true;
  if (
    routes.some(
      (r) =>
        (r.target === node.id || r.tester === node.id) &&
        r.traversed_networks.includes(netId),
    )
  ) {
    return true;
  }
  if (
    explicitRoutes.some(
      (dr) =>
        (dr.target === node.id || dr.tester === node.id) &&
        diagnosticRouteMatchesNetwork(dr, netId, routes, links),
    )
  ) {
    return true;
  }
  return links.some(
    (l) => l.network === netId && (l.from_node === node.id || l.to_node === node.id),
  );
}

function ProblemPills({ problems }: { problems: Problem[] }) {
  if (!problems.length) {
    return <span className="arction-matrix-pill arction-matrix-pill--ok">OK</span>;
  }
  return (
    <div className="arction-matrix-problems">
      {problems.map((p, i) => (
        <span
          key={`${p.code}:${i}`}
          title={p.message}
          className={`arction-matrix-pill arction-matrix-pill--${p.severity === "error" ? "err" : "warn"}`}
        >
          {p.code}
        </span>
      ))}
    </div>
  );
}

export interface DiagnosticsMatrixTabProps {
  bundle: PagesModelBundle;
  visibleIds: Set<string>;
  activeNetwork: string;
  selected: string | null;
  problemsByEntity: Map<string, Problem[]>;
  onSelect: (id: string) => void;
}

export function DiagnosticsMatrixTab({
  bundle,
  visibleIds,
  activeNetwork,
  selected,
  problemsByEntity,
  onSelect,
}: DiagnosticsMatrixTabProps) {
  const model = bundle.model;
  const resolvedDiagRoutes = bundle.resolved_diagnostic_routes ?? [];
  const derivedDiagCanRows = bundle.derived_diagnostic_can_rows ?? [];
  const explicitDiagRoutes = model.diagnostic_routes ?? [];
  const nodesById = new Map(model.nodes.map((n) => [n.id, n]));

  const matchingExplicitRoutes = explicitDiagRoutes.filter(
    (dr) =>
      visibleIds.has(dr.id) &&
      diagnosticRouteMatchesNetwork(dr, activeNetwork, resolvedDiagRoutes, model.links),
  );
  const matchingExplicitRouteTargets = new Set(matchingExplicitRoutes.map((dr) => dr.target));

  const diagnosticNodes = model.nodes.filter(
    (n) =>
      n.diagnostics &&
      (visibleIds.has(n.id) || matchingExplicitRouteTargets.has(n.id)) &&
      diagnosticNodeMatchesNetwork(
        n,
        activeNetwork,
        resolvedDiagRoutes,
        explicitDiagRoutes,
        derivedDiagCanRows,
        model.links,
      ),
  );
  const renderedNodeIds = new Set(diagnosticNodes.map((n) => n.id));

  // Explicit DiagnosticRoutes whose target is not rendered in diagnosticNodes (e.g., dangling or non-diagnostic target)
  const unattachedExplicitRoutes = matchingExplicitRoutes.filter(
    (dr) => !renderedNodeIds.has(dr.target),
  );

  const visibleDiagCanRows = derivedDiagCanRows.filter(
    (r) =>
      (visibleIds.has(r.node_id) || matchingExplicitRouteTargets.has(r.node_id)) &&
      (!activeNetwork || r.network_id === activeNetwork),
  );

  function collectNodeProblems(node: NodeEntity, attachedRouteIds: Set<string>): Problem[] {
    const collected: Problem[] = [];
    const seen = new Set<Problem>();
    const add = (p: Problem) => {
      if (!seen.has(p)) {
        seen.add(p);
        collected.push(p);
      }
    };

    for (const p of problemsByEntity.get(node.id) ?? []) {
      if (DIAGNOSTIC_NODE_PROBLEM_CODES.has(p.code)) {
        add(p);
      }
    }
    for (const rid of attachedRouteIds) {
      for (const p of problemsByEntity.get(rid) ?? []) {
        add(p);
      }
    }
    const targetNeedle = `to target Node '${node.id}'`;
    for (const p of bundle.problems) {
      if (
        p.code === "invalid_diagnostic_translation_hop" &&
        p.message.includes(targetNeedle)
      ) {
        add(p);
      }
    }
    return collected;
  }

  function diagnosticNodeRow(node: NodeEntity) {
    const diag = node.diagnostics!;
    const nodeRoutes = resolvedDiagRoutes.filter((r) => r.target === node.id);
    const testerTargets = resolvedDiagRoutes.filter((r) => r.tester === node.id);
    const representedRouteIds = new Set(
      nodeRoutes.map((r) => r.route_id).filter((id): id is string => Boolean(id)),
    );
    const extraExplicitRoutes = explicitDiagRoutes.filter(
      (dr) =>
        dr.target === node.id &&
        !representedRouteIds.has(dr.id) &&
        (visibleIds.has(dr.id) || visibleIds.has(node.id)) &&
        diagnosticRouteMatchesNetwork(dr, activeNetwork, resolvedDiagRoutes, model.links),
    );

    const attachedRouteIds = new Set<string>(representedRouteIds);
    for (const dr of extraExplicitRoutes) attachedRouteIds.add(dr.id);
    const diagProblems = collectNodeProblems(node, attachedRouteIds);

    const cantpParts = diag.cantp
      ? [
          diag.cantp.physical_request_id != null
            ? `Phys ${formatCanHex(diag.cantp.physical_request_id)}`
            : null,
          diag.cantp.functional_request_id != null
            ? `Func ${formatCanHex(diag.cantp.functional_request_id)}`
            : null,
          diag.cantp.response_id != null
            ? `Resp ${formatCanHex(diag.cantp.response_id)}`
            : null,
        ].filter((v): v is string => v != null)
      : [];
    const udsSummary = [
      diag.uds?.services?.length ? `Services: ${diag.uds.services.join(", ")}` : null,
      diag.uds?.sessions?.length ? `Sessions: ${diag.uds.sessions.join(", ")}` : null,
      diag.uds?.security_levels?.length
        ? `Security: ${diag.uds.security_levels.join(", ")}`
        : null,
    ].filter((v): v is string => v != null);

    return (
      <tr
        key={node.id}
        aria-selected={selected === node.id}
        onClick={() => onSelect(node.id)}
      >
        <td>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onSelect(node.id);
            }}
          >
            {node.name}
          </button>
          <small>{node.id}</small>
        </td>
        <td>
          <span className="arction-matrix-pill">{diag.role}</span>
        </td>
        <td>
          {diag.doip ? (
            <>
              <span className="arction-mono">{formatHexId(diag.doip.logical_address)}</span>
              {diag.doip.routing_activation?.length ? (
                <small>{diag.doip.routing_activation.join(", ")}</small>
              ) : null}
            </>
          ) : (
            "—"
          )}
        </td>
        <td>
          {cantpParts.length ? (
            <span className="arction-mono">{cantpParts.join(" · ")}</span>
          ) : (
            "—"
          )}
        </td>
        <td>
          {udsSummary.length ? (
            udsSummary.map((line, idx) => <div key={idx}>{line}</div>)
          ) : (
            "—"
          )}
        </td>
        <td>
          {diag.role === "tester" ? (
            <span>Initiator ({testerTargets.length} targets)</span>
          ) : nodeRoutes.length || extraExplicitRoutes.length ? (
            <>
              {nodeRoutes.map((r, idx) => (
                <div key={`${r.tester}:${r.target}:${idx}`}>
                  <span>
                    {r.traversed_nodes.length
                      ? r.traversed_nodes.join(" → ")
                      : `${r.tester} → ${r.target}`}
                  </span>{" "}
                  <span className="arction-matrix-pill">{r.kind}</span>
                  {r.route_id && (
                    <>
                      {" "}
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onSelect(r.route_id!);
                        }}
                      >
                        {r.route_id}
                      </button>
                    </>
                  )}
                  {(r.translation_nodes?.length ?? 0) > 0 && (
                    <small>translation: {r.translation_nodes!.join(", ")}</small>
                  )}
                </div>
              ))}
              {extraExplicitRoutes.map((dr) => (
                <div key={`extra:${dr.id}`}>
                  <span>{`${dr.tester} → ${dr.target}`}</span>{" "}
                  <span className="arction-matrix-pill">unrouted</span>{" "}
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onSelect(dr.id);
                    }}
                  >
                    {dr.id}
                  </button>
                </div>
              ))}
            </>
          ) : (
            "—"
          )}
        </td>
        <td>
          <ProblemPills problems={diagProblems} />
        </td>
      </tr>
    );
  }

  return (
    <>
      <table aria-label="Diagnostic Nodes">
        <thead>
          <tr>
            {[
              "Node",
              "Diagnostic Role",
              "DoIP Address / Activation",
              "CAN-TP IDs",
              "UDS Capabilities",
              "Resolved Tester → Target Paths",
              "Status",
            ].map((h) => (
              <th key={h}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {diagnosticNodes.map((n) => diagnosticNodeRow(n))}
          {unattachedExplicitRoutes.map((dr) => (
            <tr
              key={`route:${dr.id}`}
              aria-selected={selected === dr.id}
              onClick={() => onSelect(dr.id)}
            >
              <td>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onSelect(dr.id);
                  }}
                >
                  {dr.id}
                </button>
                <small>{dr.target}</small>
              </td>
              <td>
                <span className="arction-matrix-pill">route</span>
              </td>
              <td>—</td>
              <td>—</td>
              <td>—</td>
              <td>
                <span>{`${dr.tester} → ${dr.target}`}</span>{" "}
                <span className="arction-matrix-pill">unrouted</span>
              </td>
              <td>
                <ProblemPills problems={problemsByEntity.get(dr.id) ?? []} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {!diagnosticNodes.length && !unattachedExplicitRoutes.length && (
        <p>No matching diagnostic Nodes.</p>
      )}
      <table aria-label="Derived UDS CAN-TP Rows">
        <thead>
          <tr>
            {["CAN ID", "Kind", "Network", "Target Node", "Status"].map((h) => (
              <th key={h}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {visibleDiagCanRows.map((r, i) => {
            const targetNode = nodesById.get(r.node_id);
            const hexId = formatCanHex(r.can_id);
            const rowProblems = (problemsByEntity.get(r.node_id) ?? []).filter(
              (p) =>
                p.code === "diagnostic_can_id_collision" &&
                ((p.message.includes(`(${hexId})`) &&
                  p.message.includes(`Network '${r.network_id}'`)) ||
                  p.message.endsWith(`CAN ID ${hexId}`)),
            );
            return (
              <tr
                key={`${r.network_id}:${r.node_id}:${r.kind}:${r.can_id}:${i}`}
                aria-selected={selected === r.node_id}
                onClick={() => onSelect(r.node_id)}
              >
                <td>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onSelect(r.node_id);
                    }}
                  >
                    {hexId}
                  </button>
                </td>
                <td>{DIAG_CAN_KIND_LABELS[r.kind]}</td>
                <td>{r.network_id}</td>
                <td>
                  {targetNode?.name ?? r.node_id}
                  <small>{r.node_id}</small>
                </td>
                <td>
                  <ProblemPills problems={rowProblems} />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {!visibleDiagCanRows.length && <p>No derived UDS CAN-TP rows.</p>}
    </>
  );
}
