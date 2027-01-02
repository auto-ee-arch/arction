import {
  formatCanHex,
  formatHexId,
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
  reprogrammingImageMb: string;
  reprogrammingMaxTimeMin: string;
}

const MAX_DOIP_ADDR = 0xffff;
const MAX_CAN_ID = 0x1fffffff;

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

function formatCsv(values: string[] = []): string {
  return values.map((value) =>
    !value || value.trim() !== value || /[,"\r\n]/.test(value)
      ? '"' + value.replaceAll('"', '""') + '"'
      : value,
  ).join(", ");
}

function splitCsv(raw: string, errors: string[]): string[] {
  const values: string[] = [];
  const field = /\s*(?:"((?:[^"]|"")*)"\s*|([^",]*))(?:,|$)/y;
  while (field.lastIndex < raw.length) {
    const match = field.exec(raw);
    if (!match) {
      errors.push('Quote comma-separated entries containing commas and double embedded quotes.');
      break;
    }
    if (match[1] !== undefined) values.push(match[1].replaceAll('""', '"'));
    else if (match[2].trim()) values.push(match[2].trim());
  }
  return values;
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
    reprogrammingImageMb: "",
    reprogrammingMaxTimeMin: "",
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
        ? formatHexId(diag.doip.logical_address)
        : "",
    doipRoutingActivation: formatCsv(diag.doip?.routing_activation),
    cantpPhysicalRequestId:
      diag.cantp?.physical_request_id != null
        ? formatCanHex(diag.cantp.physical_request_id)
        : "",
    cantpFunctionalRequestId:
      diag.cantp?.functional_request_id != null
        ? formatCanHex(diag.cantp.functional_request_id)
        : "",
    cantpResponseId:
      diag.cantp?.response_id != null
        ? formatCanHex(diag.cantp.response_id)
        : "",
    udsServices: formatCsv(diag.uds?.services),
    udsSessions: formatCsv(diag.uds?.sessions),
    udsSecurityLevels: formatCsv(diag.uds?.security_levels),
    reprogrammingImageMb:
      diag.reprogramming?.image_mb != null ? String(diag.reprogramming.image_mb) : "",
    reprogrammingMaxTimeMin:
      diag.reprogramming?.max_time_min != null ? String(diag.reprogramming.max_time_min) : "",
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

interface ParsedCanTpEntry {
  kind: "physical_request" | "functional_request" | "response";
  label: string;
  yamlKey: string;
  id: number | null;
}

interface ParsedDiagnosticsDraft {
  value?: NodeDiagnostics;
  doipAddr: number | null;
  cantpEntries: ParsedCanTpEntry[];
  errors: string[];
}

function parseAndValidateDiagnosticsDraft(
  draft: NodeDiagnosticsDraft,
): ParsedDiagnosticsDraft {
  const errors: string[] = [];
  if (!draft.enabled) {
    return { value: undefined, doipAddr: null, cantpEntries: [], errors };
  }

  const result: NodeDiagnostics = { role: draft.role };

  const doipAddr = parseDiagnosticInt(draft.doipLogicalAddress);
  const routingAct = splitCsv(draft.doipRoutingActivation, errors);
  if (doipAddr !== null) {
    if (Number.isNaN(doipAddr) || doipAddr < 0 || doipAddr > MAX_DOIP_ADDR) {
      errors.push(
        "DoIP logical_address must be a valid 16-bit integer (0x0000..0xFFFF).",
      );
    } else {
      result.doip = {
        logical_address: doipAddr,
        ...(routingAct.length ? { routing_activation: routingAct } : {}),
      };
    }
  } else if (routingAct.length > 0) {
    errors.push("DoIP routing_activation requires a DoIP logical_address.");
  }

  const phys = parseDiagnosticInt(draft.cantpPhysicalRequestId);
  const func = parseDiagnosticInt(draft.cantpFunctionalRequestId);
  const resp = parseDiagnosticInt(draft.cantpResponseId);
  const cantpEntries: ParsedCanTpEntry[] = [
    { kind: "physical_request", label: "Physical Request ID", yamlKey: "physical_request_id", id: phys },
    { kind: "functional_request", label: "Functional Request ID", yamlKey: "functional_request_id", id: func },
    { kind: "response", label: "Response ID", yamlKey: "response_id", id: resp },
  ];

  const hasAnyCantp = phys !== null || func !== null || resp !== null;
  if (hasAnyCantp) {
    if (draft.role !== "tester" && (phys === null || resp === null)) {
      errors.push(
        "CAN-TP requires both Physical Request ID and Response ID on non-tester Nodes.",
      );
    }
    const localSeen = new Map<number, string>();
    let anyInvalidCanId = false;
    for (const entry of cantpEntries) {
      if (entry.id === null) continue;
      if (Number.isNaN(entry.id) || entry.id < 0 || entry.id > MAX_CAN_ID) {
        anyInvalidCanId = true;
        errors.push(
          `CAN-TP ${entry.yamlKey} must be a valid 29-bit CAN ID (0x0..0x1FFFFFFF).`,
        );
        continue;
      }
      const prev = localSeen.get(entry.id);
      if (prev) {
        errors.push(
          `${entry.label} (${formatCanHex(entry.id)}) duplicates ${prev} on this Node.`,
        );
      } else {
        localSeen.set(entry.id, entry.label);
      }
    }
    if (!anyInvalidCanId) {
      result.cantp = {
        ...(phys !== null ? { physical_request_id: phys } : {}),
        ...(func !== null ? { functional_request_id: func } : {}),
        ...(resp !== null ? { response_id: resp } : {}),
      };
    }
  }

  const services = splitCsv(draft.udsServices, errors);
  const sessions = splitCsv(draft.udsSessions, errors);
  const securityLevels = splitCsv(draft.udsSecurityLevels, errors);
  if (services.length || sessions.length || securityLevels.length) {
    result.uds = {
      ...(services.length ? { services } : {}),
      ...(sessions.length ? { sessions } : {}),
      ...(securityLevels.length ? { security_levels: securityLevels } : {}),
    };
  }

  const rawImage = draft.reprogrammingImageMb.trim();
  const rawMaxTime = draft.reprogrammingMaxTimeMin.trim();
  if (rawImage || rawMaxTime) {
    if (draft.role === "tester") {
      errors.push("Diagnostic Role 'tester' cannot declare diagnostics.reprogramming.");
    } else if (!rawImage || !rawMaxTime) {
      errors.push(
        "Reprogramming requires both image_mb and max_time_min (positive numbers).",
      );
    } else {
      const imageMb = Number(rawImage);
      const maxTimeMin = Number(rawMaxTime);
      if (!Number.isFinite(imageMb) || imageMb <= 0) {
        errors.push("Reprogramming image_mb must be a finite positive number.");
      }
      if (!Number.isFinite(maxTimeMin) || maxTimeMin <= 0) {
        errors.push("Reprogramming max_time_min must be a finite positive number.");
      }
      if (
        Number.isFinite(imageMb) &&
        imageMb > 0 &&
        Number.isFinite(maxTimeMin) &&
        maxTimeMin > 0
      ) {
        result.reprogramming = { image_mb: imageMb, max_time_min: maxTimeMin };
      }
    }
  }

  return {
    value: result,
    doipAddr:
      doipAddr !== null && !Number.isNaN(doipAddr) && doipAddr >= 0 && doipAddr <= MAX_DOIP_ADDR
        ? doipAddr
        : null,
    cantpEntries,
    errors,
  };
}

export function parseNodeDiagnostics(raw: string): NodeDiagnostics | undefined {
  const draft = decodeNodeDiagnosticsDraft(raw);
  if (!draft.enabled) return undefined;
  const parsed = parseAndValidateDiagnosticsDraft(draft);
  if (parsed.errors.length > 0) {
    throw new Error(parsed.errors[0]);
  }
  return parsed.value;
}

export function computeNodeDiagnosticsLiveHints(
  bundle: PagesModelBundle,
  values: Record<string, string>,
  creating: boolean,
): DiagnosticsLiveHints {
  const warnings: string[] = [];
  const draft = decodeNodeDiagnosticsDraft(values.diagnostics);
  if (!draft.enabled) return { errors: [], warnings };

  const nodeId = creating ? "" : (values.id ?? "");
  const parsed = parseAndValidateDiagnosticsDraft(draft);
  const errors = [...parsed.errors];

  if (draft.role === "tester" && values.kind && values.kind !== "ecu") {
    errors.push("Diagnostic Role 'tester' requires Node kind 'ecu'.");
  }

  if (parsed.doipAddr !== null) {
    const dup = bundle.model.nodes.find(
      (n) => n.id !== nodeId && n.diagnostics?.doip?.logical_address === parsed.doipAddr,
    );
    if (dup) {
      errors.push(
        `DoIP logical_address ${formatHexId(parsed.doipAddr)} collides with Node '${dup.id}'.`,
      );
    }
  }

  const validCantpEntries = parsed.cantpEntries.filter(
    (entry): entry is ParsedCanTpEntry & { id: number } =>
      entry.id !== null && !Number.isNaN(entry.id) && entry.id >= 0 && entry.id <= MAX_CAN_ID,
  );
  if (validCantpEntries.length > 0) {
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
    const isFallbackScope = attachedCanNets.size === 0;

    for (const entry of validCantpEntries) {
      for (const frame of bundle.model.frames ?? []) {
        if (
          "can_id" in frame &&
          frame.can_id === entry.id &&
          checkNets.has(frame.network)
        ) {
          const msg = `CAN-TP ${entry.label} (${formatCanHex(entry.id)}) collides with Frame '${frame.id}' on Network '${frame.network}'.`;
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
        const msg = `CAN-TP ${entry.label} (${formatCanHex(entry.id)}) collides with Node '${row.node_id}' on Network '${row.network_id}'.`;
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
