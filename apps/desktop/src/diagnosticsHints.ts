import {
  isCanBusNetwork,
  type DiagnosticRole,
  type NodeDiagnostics,
  type PagesModelBundle,
} from "@arction/ui";

export interface DiagnosticsLiveHints {
  errors: string[];
  warnings: string[];
}

export interface NodeDiagnosticsDraft {
  enabled: boolean;
  role: DiagnosticRole;
  doipLogicalAddress: string;
  doipRoutingActivation: string;
  cantpPhysicalRequestId: string;
  cantpFunctionalRequestId: string;
  cantpResponseId: string;
  udsServices: string;
  udsSessions: string;
  udsSecurityLevels: string;
}

const MAX_DOIP_ADDR = 0xffff;
const MAX_CAN_ID = 0x1fffffff;

export function formatHexU16(val: number): string {
  return `0x${val.toString(16).toUpperCase().padStart(4, "0")}`;
}

export function formatHexCan(val: number): string {
  return `0x${val.toString(16).toUpperCase()}`;
}

export function parseDiagnosticInt(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^0[xX][0-9a-fA-F]+$/.test(trimmed)) {
    return Number.parseInt(trimmed.slice(2), 16);
  }
  if (/^\d+$/.test(trimmed)) {
    return Number.parseInt(trimmed, 10);
  }
  return Number.NaN;
}

function splitCsv(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function emptyNodeDiagnosticsDraft(): NodeDiagnosticsDraft {
  return {
    enabled: false,
    role: "node",
    doipLogicalAddress: "",
    doipRoutingActivation: "",
    cantpPhysicalRequestId: "",
    cantpFunctionalRequestId: "",
    cantpResponseId: "",
    udsServices: "",
    udsSessions: "",
    udsSecurityLevels: "",
  };
}

export function encodeNodeDiagnostics(
  diag?: NodeDiagnostics | null,
): string {
  if (!diag) return "";
  const draft: NodeDiagnosticsDraft = {
    enabled: true,
    role: diag.role,
    doipLogicalAddress:
      diag.doip?.logical_address != null
        ? formatHexU16(diag.doip.logical_address)
        : "",
    doipRoutingActivation: (diag.doip?.routing_activation ?? []).join(", "),
    cantpPhysicalRequestId:
      diag.cantp?.physical_request_id != null
        ? formatHexCan(diag.cantp.physical_request_id)
        : "",
    cantpFunctionalRequestId:
      diag.cantp?.functional_request_id != null
        ? formatHexCan(diag.cantp.functional_request_id)
        : "",
    cantpResponseId:
      diag.cantp?.response_id != null
        ? formatHexCan(diag.cantp.response_id)
        : "",
    udsServices: (diag.uds?.services ?? []).join(", "),
    udsSessions: (diag.uds?.sessions ?? []).join(", "),
    udsSecurityLevels: (diag.uds?.security_levels ?? []).join(", "),
  };
  return JSON.stringify(draft);
}

export function decodeNodeDiagnosticsDraft(raw?: string): NodeDiagnosticsDraft {
  if (!raw || !raw.trim()) return emptyNodeDiagnosticsDraft();
  try {
    const parsed = JSON.parse(raw) as Partial<NodeDiagnosticsDraft>;
    return {
      ...emptyNodeDiagnosticsDraft(),
      ...parsed,
      enabled: Boolean(parsed.enabled),
      role: parsed.role ?? "node",
    };
  } catch {
    return emptyNodeDiagnosticsDraft();
  }
}

export function parseNodeDiagnostics(raw: string): NodeDiagnostics | undefined {
  const draft = decodeNodeDiagnosticsDraft(raw);
  if (!draft.enabled) return undefined;

  const result: NodeDiagnostics = { role: draft.role };

  const doipAddr = parseDiagnosticInt(draft.doipLogicalAddress);
  const routingAct = splitCsv(draft.doipRoutingActivation);
  if (doipAddr !== null) {
    if (Number.isNaN(doipAddr) || doipAddr < 0 || doipAddr > MAX_DOIP_ADDR) {
      throw new Error(
        "DoIP logical_address must be a valid 16-bit integer (0x0000..0xFFFF).",
      );
    }
    result.doip = {
      logical_address: doipAddr,
      ...(routingAct.length ? { routing_activation: routingAct } : {}),
    };
  } else if (routingAct.length) {
    throw new Error(
      "DoIP routing_activation requires a DoIP logical_address.",
    );
  }

  const phys = parseDiagnosticInt(draft.cantpPhysicalRequestId);
  const func = parseDiagnosticInt(draft.cantpFunctionalRequestId);
  const resp = parseDiagnosticInt(draft.cantpResponseId);
  if (phys !== null || func !== null || resp !== null) {
    for (const [label, v] of [
      ["physical_request_id", phys],
      ["functional_request_id", func],
      ["response_id", resp],
    ] as const) {
      if (v !== null && (Number.isNaN(v) || v < 0 || v > MAX_CAN_ID)) {
        throw new Error(
          `CAN-TP ${label} must be a valid 29-bit CAN ID (0x0..0x1FFFFFFF).`,
        );
      }
    }
    result.cantp = {
      ...(phys !== null ? { physical_request_id: phys } : {}),
      ...(func !== null ? { functional_request_id: func } : {}),
      ...(resp !== null ? { response_id: resp } : {}),
    };
  }

  const services = splitCsv(draft.udsServices);
  const sessions = splitCsv(draft.udsSessions);
  const securityLevels = splitCsv(draft.udsSecurityLevels);
  if (services.length || sessions.length || securityLevels.length) {
    result.uds = {
      ...(services.length ? { services } : {}),
      ...(sessions.length ? { sessions } : {}),
      ...(securityLevels.length ? { security_levels: securityLevels } : {}),
    };
  }

  return result;
}

export function computeNodeDiagnosticsLiveHints(
  bundle: PagesModelBundle,
  values: Record<string, string>,
  creating: boolean,
): DiagnosticsLiveHints {
  const errors: string[] = [];
  const warnings: string[] = [];
  const draft = decodeNodeDiagnosticsDraft(values.diagnostics);
  if (!draft.enabled) return { errors, warnings };

  const nodeId = creating ? "" : (values.id ?? "");

  if (draft.role === "tester" && values.kind && values.kind !== "ecu") {
    errors.push("Diagnostic Role 'tester' requires Node kind 'ecu'.");
  }

  // DoIP logical_address checks
  const doipAddr = parseDiagnosticInt(draft.doipLogicalAddress);
  const routingAct = splitCsv(draft.doipRoutingActivation);
  if (doipAddr !== null) {
    if (Number.isNaN(doipAddr) || doipAddr < 0 || doipAddr > MAX_DOIP_ADDR) {
      errors.push("DoIP logical_address must be a valid 16-bit hex or decimal integer (0x0000..0xFFFF).");
    } else {
      const dup = bundle.model.nodes.find(
        (n) => n.id !== nodeId && n.diagnostics?.doip?.logical_address === doipAddr,
      );
      if (dup) {
        errors.push(
          `DoIP logical_address ${formatHexU16(doipAddr)} collides with Node '${dup.id}'.`,
        );
      }
    }
  } else if (routingAct.length > 0) {
    errors.push("DoIP routing_activation requires a DoIP logical_address.");
  }

  // CAN-TP ID checks
  const phys = parseDiagnosticInt(draft.cantpPhysicalRequestId);
  const func = parseDiagnosticInt(draft.cantpFunctionalRequestId);
  const resp = parseDiagnosticInt(draft.cantpResponseId);
  const hasAnyCantp = phys !== null || func !== null || resp !== null;
  if (hasAnyCantp) {
    if (draft.role !== "tester" && (phys === null || resp === null)) {
      errors.push("CAN-TP requires both Physical Request ID and Response ID on non-tester Nodes.");
    }
    const entries: Array<{ kind: "physical_request" | "functional_request" | "response"; label: string; id: number | null }> = [
      { kind: "physical_request", label: "Physical Request ID", id: phys },
      { kind: "functional_request", label: "Functional Request ID", id: func },
      { kind: "response", label: "Response ID", id: resp },
    ];
    const localSeen = new Map<number, string>();
    for (const entry of entries) {
      if (entry.id === null) continue;
      if (Number.isNaN(entry.id) || entry.id < 0 || entry.id > MAX_CAN_ID) {
        errors.push(`${entry.label} must be a valid CAN ID (0x0..0x1FFFFFFF).`);
        continue;
      }
      const prev = localSeen.get(entry.id);
      if (prev) {
        errors.push(`${entry.label} (${formatHexCan(entry.id)}) duplicates ${prev} on this Node.`);
      } else {
        localSeen.set(entry.id, entry.label);
      }
    }

    // Determine attached CAN/CAN-FD networks for this node (when editing an existing node).
    const canNetIds = new Set(
      bundle.model.networks.filter(isCanBusNetwork).map((n) => n.id),
    );
    const attachedCanNets = new Set<string>();
    if (nodeId) {
      for (const link of bundle.model.links) {
        if (
          link.network &&
          canNetIds.has(link.network) &&
          (link.from_node === nodeId || link.to_node === nodeId)
        ) {
          attachedCanNets.add(link.network);
        }
      }
    }

    const checkNets = attachedCanNets.size > 0 ? attachedCanNets : canNetIds;
    const isFallbackScope = attachedCanNets.size === 0 && !nodeId;

    for (const entry of entries) {
      if (entry.id === null || Number.isNaN(entry.id) || entry.id < 0 || entry.id > MAX_CAN_ID) {
        continue;
      }
      for (const frame of bundle.model.frames ?? []) {
        if (
          "can_id" in frame &&
          frame.can_id === entry.id &&
          checkNets.has(frame.network)
        ) {
          const msg = `CAN-TP ${entry.label} (${formatHexCan(entry.id)}) collides with Frame '${frame.id}' on Network '${frame.network}'.`;
          if (isFallbackScope) warnings.push(msg);
          else errors.push(msg);
        }
      }
      for (const row of bundle.derived_diagnostic_can_rows ?? []) {
        if (row.node_id === nodeId || row.can_id !== entry.id || !checkNets.has(row.network_id)) {
          continue;
        }
        if (entry.kind === "functional_request" && row.kind === "functional_request") {
          continue;
        }
        const msg = `CAN-TP ${entry.label} (${formatHexCan(entry.id)}) collides with Node '${row.node_id}' on Network '${row.network_id}'.`;
        if (isFallbackScope) warnings.push(msg);
        else errors.push(msg);
      }
    }
  }

  return { errors, warnings };
}

export function computeDiagnosticRouteLiveHints(
  bundle: PagesModelBundle,
  values: Record<string, string>,
  creating: boolean,
): DiagnosticsLiveHints {
  const errors: string[] = [];
  const warnings: string[] = [];
  const tester = values.tester?.trim() ?? "";
  const target = values.target?.trim() ?? "";
  const routeId = creating ? "" : (values.id ?? "");

  if (tester && target && tester === target) {
    errors.push("Tester and target Node must be different.");
  }
  if (tester && target) {
    const dup = (bundle.model.diagnostic_routes ?? []).find(
      (r) => r.id !== routeId && r.tester === tester && r.target === target,
    );
    if (dup) {
      errors.push(
        `DiagnosticRoute '${dup.id}' already defines an explicit path for '${tester}' → '${target}'.`,
      );
    }
  }
  return { errors, warnings };
}
