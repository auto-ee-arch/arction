import { useEffect, useMemo, useState, type FormEvent } from "react";
import type {
  ComputePartition,
  ComputeResources,
  PagesModelBundle,
} from "@arction/ui";
import type { IpcFieldPatch } from "./ipc";

export interface EntityAuthoringFormProps {
  model: PagesModelBundle;
  entityId: string;
  activePowerMode: string;
  busy?: boolean;
  onPatchFields: (entityId: string, patches: IpcFieldPatch[]) => Promise<void>;
  onUpdatePartition: (
    nodeId: string,
    partition: ComputePartition,
  ) => Promise<void>;
  onDeleteEntity: (entityId: string) => Promise<void>;
  onJumpToYaml?: (sourceFile: string, startLine?: number) => void;
}

type FieldControlType = "text" | "number" | "integer" | "select" | "list";

interface FormFieldSpec {
  key: string;
  label: string;
  path: string[];
  type: FieldControlType;
  required?: boolean;
  min?: number;
  max?: number;
  positive?: boolean;
  options?: Array<{ value: string; label: string }>;
  placeholder?: string;
}

interface ResolvedFormDescriptor {
  entityKind: string;
  sourceFile: string;
  startLine?: number;
  deletable: boolean;
  partitionParentNodeId?: string;
  originalPartition?: ComputePartition;
  fields: FormFieldSpec[];
  initialValues: Record<string, string>;
}

const NODE_KIND_OPTIONS = [
  "central_compute",
  "zone_controller",
  "ecu",
  "gateway",
  "switch",
  "sensor",
  "actuator",
  "pdu",
].map((v) => ({ value: v, label: v }));

const TOPOLOGY_OPTIONS = [
  { value: "", label: "(auto from technology)" },
  { value: "bus", label: "bus" },
  { value: "switched", label: "switched" },
  { value: "point_to_point", label: "point_to_point" },
];

const INTERFACE_KIND_OPTIONS = [
  { value: "signal", label: "signal" },
  { value: "service", label: "service" },
];

function numToStr(value: number | null | undefined): string {
  return value == null ? "" : String(value);
}

function strToStr(value: string | null | undefined): string {
  return value ?? "";
}

function computeFields(
  prefix: "compute_demand" | "compute_capacity",
  values?: ComputeResources | null,
): { fields: FormFieldSpec[]; initial: Record<string, string> } {
  const fields: FormFieldSpec[] = [
    {
      key: `${prefix}.cpu_cores`,
      label: "cpu_cores",
      path: [prefix, "cpu_cores"],
      type: "number",
      min: 0,
      placeholder: "e.g. 4",
    },
    {
      key: `${prefix}.ram_mb`,
      label: "ram_mb",
      path: [prefix, "ram_mb"],
      type: "number",
      min: 0,
      placeholder: "e.g. 2048",
    },
    {
      key: `${prefix}.flash_mb`,
      label: "flash_mb",
      path: [prefix, "flash_mb"],
      type: "number",
      min: 0,
      placeholder: "e.g. 1024",
    },
    {
      key: `${prefix}.npu_tops`,
      label: "npu_tops",
      path: [prefix, "npu_tops"],
      type: "number",
      min: 0,
      placeholder: "e.g. 32",
    },
  ];
  const initial: Record<string, string> = {
    [`${prefix}.cpu_cores`]: numToStr(values?.cpu_cores),
    [`${prefix}.ram_mb`]: numToStr(values?.ram_mb),
    [`${prefix}.flash_mb`]: numToStr(values?.flash_mb),
    [`${prefix}.npu_tops`]: numToStr(values?.npu_tops),
  };
  return { fields, initial };
}

function buildFormDescriptor(
  model: PagesModelBundle,
  entityId: string,
  activePowerMode: string,
  overrideInterfaceKind?: "signal" | "service",
): ResolvedFormDescriptor | null {
  const domainOptions = [
    { value: "", label: "(none)" },
    ...model.model.domains.map((d) => ({ value: d.id, label: `${d.name} (${d.id})` })),
  ];
  const teamOptions = [
    { value: "", label: "(inherit from Domain)" },
    ...model.model.teams.map((t) => ({ value: t.id, label: `${t.name} (${t.id})` })),
  ];
  const fnOptions = [
    { value: "", label: "(none)" },
    ...model.model.functions.map((f) => ({ value: f.id, label: `${f.name} (${f.id})` })),
  ];
  const nodeOptions = [
    { value: "", label: "(none)" },
    ...model.model.nodes.map((n) => ({ value: n.id, label: `${n.name} (${n.id})` })),
  ];
  const netOptions = [
    { value: "", label: "(none)" },
    ...model.model.networks.map((n) => ({ value: n.id, label: `${n.name} (${n.id})` })),
  ];
  const powerSourceOptions = [
    ...model.model.power_rails.map((r) => ({ value: r.id, label: `${r.name} (${r.id})` })),
    ...model.model.nodes.map((n) => ({ value: n.id, label: `${n.name} (${n.id})` })),
  ];

  const fn = model.model.functions.find((item) => item.id === entityId);
  if (fn) {
    const compute = computeFields("compute_demand", fn.compute_demand);
    return {
      entityKind: "LogicalFunction",
      sourceFile: fn.source_file,
      startLine: fn.source_span?.start_line,
      deletable: true,
      fields: [
        { key: "name", label: "name", path: ["name"], type: "text", required: true },
        { key: "domain", label: "domain", path: ["domain"], type: "select", options: domainOptions },
        { key: "owner", label: "owner", path: ["owner"], type: "select", options: teamOptions },
        ...compute.fields,
        { key: "description", label: "description", path: ["description"], type: "text" },
      ],
      initialValues: {
        name: fn.name,
        domain: strToStr(fn.domain),
        owner: strToStr(fn.owner),
        ...compute.initial,
        description: strToStr(fn.description),
      },
    };
  }

  const iface = model.model.interfaces.find((item) => item.id === entityId);
  if (iface) {
    const effectiveKind = overrideInterfaceKind ?? iface.kind;
    const rateFields: FormFieldSpec[] =
      effectiveKind === "signal"
        ? [
            {
              key: "payload_bytes",
              label: "payload_bytes",
              path: ["payload_bytes"],
              type: "integer",
              min: 0,
            },
            {
              key: "rate_hz",
              label: "rate_hz",
              path: ["rate_hz"],
              type: "number",
              min: 0,
            },
            {
              key: "overhead_factor",
              label: "overhead_factor",
              path: ["overhead_factor"],
              type: "number",
              positive: true,
            },
            {
              key: "bandwidth_mbps",
              label: "bandwidth_mbps",
              path: ["bandwidth_mbps"],
              type: "number",
              min: 0,
            },
          ]
        : [
            {
              key: "avg_mbps",
              label: "avg_mbps",
              path: ["avg_mbps"],
              type: "number",
              min: 0,
            },
            {
              key: "peak_mbps",
              label: "peak_mbps",
              path: ["peak_mbps"],
              type: "number",
              min: 0,
            },
          ];

    return {
      entityKind: "Interface",
      sourceFile: iface.source_file,
      startLine: iface.source_span?.start_line,
      deletable: true,
      fields: [
        { key: "name", label: "name", path: ["name"], type: "text", required: true },
        {
          key: "kind",
          label: "kind",
          path: ["kind"],
          type: "select",
          required: true,
          options: INTERFACE_KIND_OPTIONS,
        },
        { key: "domain", label: "domain", path: ["domain"], type: "select", options: domainOptions },
        { key: "owner", label: "owner", path: ["owner"], type: "select", options: teamOptions },
        { key: "producer", label: "producer", path: ["producer"], type: "select", options: fnOptions },
        {
          key: "consumers",
          label: "consumers (comma-separated IDs)",
          path: ["consumers"],
          type: "list",
          placeholder: "fn-a, fn-b",
        },
        ...rateFields,
        { key: "description", label: "description", path: ["description"], type: "text" },
      ],
      initialValues: {
        name: iface.name,
        kind: iface.kind,
        domain: strToStr(iface.domain),
        owner: strToStr(iface.owner),
        producer: strToStr(iface.producer),
        consumers: iface.consumers.join(", "),
        payload_bytes: numToStr(iface.payload_bytes),
        rate_hz: numToStr(iface.rate_hz),
        overhead_factor: numToStr(iface.overhead_factor),
        bandwidth_mbps: numToStr(iface.bandwidth_mbps),
        avg_mbps: numToStr(iface.avg_mbps),
        peak_mbps: numToStr(iface.peak_mbps),
        description: strToStr(iface.description),
      },
    };
  }

  for (const node of model.model.nodes) {
    if (node.id === entityId) {
      const compute = computeFields("compute_capacity", node.compute_capacity);
      const draw = node.power_draw[activePowerMode];
      return {
        entityKind: "Node",
        sourceFile: node.source_file,
        startLine: node.source_span?.start_line,
        deletable: true,
        fields: [
          { key: "name", label: "name", path: ["name"], type: "text", required: true },
          {
            key: "kind",
            label: "kind",
            path: ["kind"],
            type: "select",
            required: true,
            options: NODE_KIND_OPTIONS,
          },
          { key: "domain", label: "domain", path: ["domain"], type: "select", options: domainOptions },
          { key: "owner", label: "owner", path: ["owner"], type: "select", options: teamOptions },
          {
            key: "voltage_v",
            label: "voltage_v",
            path: ["voltage_v"],
            type: "number",
            positive: true,
          },
          {
            key: `power_draw.${activePowerMode}.power_w`,
            label: `power_w (${activePowerMode})`,
            path: ["power_draw", activePowerMode, "power_w"],
            type: "number",
            min: 0,
          },
          {
            key: `power_draw.${activePowerMode}.current_a`,
            label: `current_a (${activePowerMode})`,
            path: ["power_draw", activePowerMode, "current_a"],
            type: "number",
            min: 0,
          },
          ...compute.fields,
          { key: "description", label: "description", path: ["description"], type: "text" },
        ],
        initialValues: {
          name: node.name,
          kind: node.kind,
          domain: strToStr(node.domain),
          owner: strToStr(node.owner),
          voltage_v: numToStr(node.voltage_v),
          [`power_draw.${activePowerMode}.power_w`]: numToStr(draw?.power_w),
          [`power_draw.${activePowerMode}.current_a`]: numToStr(draw?.current_a),
          ...compute.initial,
          description: strToStr(node.description),
        },
      };
    }

    const part = node.partitions.find((p) => p.id === entityId);
    if (part) {
      const compute = computeFields("compute_capacity", part.compute_capacity);
      return {
        entityKind: "ComputePartition",
        sourceFile: node.source_file,
        startLine: node.source_span?.start_line,
        deletable: false,
        partitionParentNodeId: node.id,
        originalPartition: part,
        fields: [
          { key: "name", label: "name", path: ["name"], type: "text", required: true },
          ...compute.fields,
          { key: "description", label: "description", path: ["description"], type: "text" },
        ],
        initialValues: {
          name: part.name,
          ...compute.initial,
          description: strToStr(part.description),
        },
      };
    }
  }

  const net = model.model.networks.find((item) => item.id === entityId);
  if (net) {
    return {
      entityKind: "Network",
      sourceFile: net.source_file,
      startLine: net.source_span?.start_line,
      deletable: true,
      fields: [
        { key: "name", label: "name", path: ["name"], type: "text", required: true },
        { key: "technology", label: "technology", path: ["technology"], type: "text" },
        { key: "topology", label: "topology", path: ["topology"], type: "select", options: TOPOLOGY_OPTIONS },
        {
          key: "max_bandwidth_mbps",
          label: "max_bandwidth_mbps",
          path: ["max_bandwidth_mbps"],
          type: "number",
          positive: true,
        },
        { key: "domain", label: "domain", path: ["domain"], type: "select", options: domainOptions },
        { key: "owner", label: "owner", path: ["owner"], type: "select", options: teamOptions },
        { key: "description", label: "description", path: ["description"], type: "text" },
      ],
      initialValues: {
        name: net.name,
        technology: strToStr(net.technology),
        topology: strToStr(net.topology),
        max_bandwidth_mbps: numToStr(net.max_bandwidth_mbps),
        domain: strToStr(net.domain),
        owner: strToStr(net.owner),
        description: strToStr(net.description),
      },
    };
  }

  const link = model.model.links.find((item) => item.id === entityId);
  if (link) {
    return {
      entityKind: "Link",
      sourceFile: link.source_file,
      startLine: link.source_span?.start_line,
      deletable: true,
      fields: [
        { key: "name", label: "name", path: ["name"], type: "text", required: true },
        {
          key: "from_node",
          label: "from_node",
          path: ["from_node"],
          type: "select",
          required: true,
          options: nodeOptions.filter((o) => o.value !== ""),
        },
        { key: "from_port", label: "from_port", path: ["from_port"], type: "text" },
        { key: "to_node", label: "to_node", path: ["to_node"], type: "select", options: nodeOptions },
        { key: "to_port", label: "to_port", path: ["to_port"], type: "text" },
        { key: "network", label: "network", path: ["network"], type: "select", options: netOptions },
        {
          key: "max_bandwidth_mbps",
          label: "max_bandwidth_mbps",
          path: ["max_bandwidth_mbps"],
          type: "number",
          positive: true,
        },
        { key: "domain", label: "domain", path: ["domain"], type: "select", options: domainOptions },
        { key: "owner", label: "owner", path: ["owner"], type: "select", options: teamOptions },
        { key: "description", label: "description", path: ["description"], type: "text" },
      ],
      initialValues: {
        name: link.name,
        from_node: link.from_node,
        from_port: strToStr(link.from_port),
        to_node: strToStr(link.to_node),
        to_port: strToStr(link.to_port),
        network: strToStr(link.network),
        max_bandwidth_mbps: numToStr(link.max_bandwidth_mbps),
        domain: strToStr(link.domain),
        owner: strToStr(link.owner),
        description: strToStr(link.description),
      },
    };
  }

  const rail = model.model.power_rails.find((item) => item.id === entityId);
  if (rail) {
    return {
      entityKind: "PowerRail",
      sourceFile: rail.source_file,
      startLine: rail.source_span?.start_line,
      deletable: true,
      fields: [
        { key: "name", label: "name", path: ["name"], type: "text", required: true },
        {
          key: "voltage_v",
          label: "voltage_v",
          path: ["voltage_v"],
          type: "number",
          required: true,
          positive: true,
        },
        {
          key: "max_current_a",
          label: "max_current_a",
          path: ["max_current_a"],
          type: "number",
          positive: true,
        },
        {
          key: "max_power_w",
          label: "max_power_w",
          path: ["max_power_w"],
          type: "number",
          positive: true,
        },
        { key: "domain", label: "domain", path: ["domain"], type: "select", options: domainOptions },
        { key: "owner", label: "owner", path: ["owner"], type: "select", options: teamOptions },
        { key: "description", label: "description", path: ["description"], type: "text" },
      ],
      initialValues: {
        name: rail.name,
        voltage_v: numToStr(rail.voltage_v),
        max_current_a: numToStr(rail.max_current_a),
        max_power_w: numToStr(rail.max_power_w),
        domain: strToStr(rail.domain),
        owner: strToStr(rail.owner),
        description: strToStr(rail.description),
      },
    };
  }

  const ch = model.model.power_channels.find((item) => item.id === entityId);
  if (ch) {
    return {
      entityKind: "PowerChannel",
      sourceFile: ch.source_file,
      startLine: ch.source_span?.start_line,
      deletable: true,
      fields: [
        { key: "name", label: "name", path: ["name"], type: "text", required: true },
        {
          key: "source",
          label: "source",
          path: ["source"],
          type: "select",
          required: true,
          options: powerSourceOptions,
        },
        {
          key: "targets",
          label: "targets (comma-separated IDs)",
          path: ["targets"],
          type: "list",
          required: true,
        },
        {
          key: "voltage_v",
          label: "voltage_v",
          path: ["voltage_v"],
          type: "number",
          positive: true,
        },
        {
          key: "max_current_a",
          label: "max_current_a",
          path: ["max_current_a"],
          type: "number",
          positive: true,
        },
        {
          key: "max_power_w",
          label: "max_power_w",
          path: ["max_power_w"],
          type: "number",
          positive: true,
        },
        {
          key: "efficiency",
          label: "efficiency (0..1)",
          path: ["efficiency"],
          type: "number",
          positive: true,
          max: 1,
        },
        {
          key: "share_ratio",
          label: "share_ratio (0..1)",
          path: ["share_ratio"],
          type: "number",
          positive: true,
          max: 1,
        },
        { key: "domain", label: "domain", path: ["domain"], type: "select", options: domainOptions },
        { key: "owner", label: "owner", path: ["owner"], type: "select", options: teamOptions },
        { key: "description", label: "description", path: ["description"], type: "text" },
      ],
      initialValues: {
        name: ch.name,
        source: ch.source,
        targets: ch.targets.join(", "),
        voltage_v: numToStr(ch.voltage_v),
        max_current_a: numToStr(ch.max_current_a),
        max_power_w: numToStr(ch.max_power_w),
        efficiency: numToStr(ch.efficiency),
        share_ratio: numToStr(ch.share_ratio),
        domain: strToStr(ch.domain),
        owner: strToStr(ch.owner),
        description: strToStr(ch.description),
      },
    };
  }

  const alloc = model.model.function_allocations.find((item) => item.id === entityId);
  if (alloc) {
    const selectedNode = model.model.nodes.find((n) => n.id === alloc.node);
    const partOptions = [
      { value: "", label: "(whole Node)" },
      ...(selectedNode?.partitions.map((p) => ({
        value: p.id,
        label: `${p.name} (${p.id})`,
      })) ?? []),
    ];
    return {
      entityKind: "FunctionAllocation",
      sourceFile: alloc.source_file,
      startLine: alloc.source_span?.start_line,
      deletable: true,
      fields: [
        {
          key: "function",
          label: "function",
          path: ["function"],
          type: "select",
          required: true,
          options: fnOptions.filter((o) => o.value !== ""),
        },
        {
          key: "node",
          label: "node",
          path: ["node"],
          type: "select",
          required: true,
          options: nodeOptions.filter((o) => o.value !== ""),
        },
        {
          key: "partition",
          label: "partition",
          path: ["partition"],
          type: "select",
          options: partOptions,
        },
        { key: "domain", label: "domain", path: ["domain"], type: "select", options: domainOptions },
        { key: "owner", label: "owner", path: ["owner"], type: "select", options: teamOptions },
      ],
      initialValues: {
        function: alloc.function,
        node: alloc.node,
        partition: strToStr(alloc.partition),
        domain: strToStr(alloc.domain),
        owner: strToStr(alloc.owner),
      },
    };
  }

  const route = model.model.interface_routes.find((item) => item.id === entityId);
  if (route) {
    const ifaceOptions = model.model.interfaces.map((i) => ({
      value: i.id,
      label: `${i.name} (${i.id})`,
    }));
    return {
      entityKind: "InterfaceRoute",
      sourceFile: route.source_file,
      startLine: route.source_span?.start_line,
      deletable: true,
      fields: [
        {
          key: "interface",
          label: "interface",
          path: ["interface"],
          type: "select",
          required: true,
          options: ifaceOptions,
        },
        {
          key: "path",
          label: "path (comma-separated Network/Link IDs)",
          path: ["path"],
          type: "list",
          required: true,
        },
        { key: "domain", label: "domain", path: ["domain"], type: "select", options: domainOptions },
        { key: "owner", label: "owner", path: ["owner"], type: "select", options: teamOptions },
      ],
      initialValues: {
        interface: route.interface,
        path: route.path.join(", "),
        domain: strToStr(route.domain),
        owner: strToStr(route.owner),
      },
    };
  }

  return null;
}

function parseFieldValue(
  field: FormFieldSpec,
  raw: string,
): { ok: true; value: unknown | undefined } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    if (field.required) {
      return { ok: false, error: `'${field.label}' is required.` };
    }
    return { ok: true, value: undefined };
  }

  if (field.type === "list") {
    const parts = trimmed
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length === 0 && field.required) {
      return { ok: false, error: `'${field.label}' requires at least one item.` };
    }
    return { ok: true, value: parts };
  }

  if (field.type === "number" || field.type === "integer") {
    const num = Number(trimmed);
    if (!Number.isFinite(num)) {
      return { ok: false, error: `'${field.label}' must be a valid number.` };
    }
    if (field.type === "integer" && !Number.isInteger(num)) {
      return { ok: false, error: `'${field.label}' must be an integer.` };
    }
    if (field.positive && num <= 0) {
      return { ok: false, error: `'${field.label}' must be greater than 0.` };
    }
    if (field.min !== undefined && num < field.min) {
      return { ok: false, error: `'${field.label}' must be >= ${field.min}.` };
    }
    if (field.max !== undefined && num > field.max) {
      return { ok: false, error: `'${field.label}' must be <= ${field.max}.` };
    }
    return { ok: true, value: num };
  }

  return { ok: true, value: trimmed };
}

export function EntityAuthoringForm({
  model,
  entityId,
  activePowerMode,
  busy = false,
  onPatchFields,
  onUpdatePartition,
  onDeleteEntity,
  onJumpToYaml,
}: EntityAuthoringFormProps) {
  const baseDescriptor = useMemo(
    () => buildFormDescriptor(model, entityId, activePowerMode),
    [model, entityId, activePowerMode],
  );

  const [values, setValues] = useState<Record<string, string>>(
    () => baseDescriptor?.initialValues ?? {},
  );
  const [validationError, setValidationError] = useState<string | null>(null);
  const [saveSuccess, setSaveSuccess] = useState<string | null>(null);

  useEffect(() => {
    setValues(baseDescriptor?.initialValues ?? {});
    setValidationError(null);
    setSaveSuccess(null);
  }, [baseDescriptor]);

  const activeInterfaceKind =
    baseDescriptor?.entityKind === "Interface" &&
    (values.kind === "signal" || values.kind === "service")
      ? values.kind
      : undefined;

  const descriptor = useMemo(
    () =>
      buildFormDescriptor(model, entityId, activePowerMode, activeInterfaceKind),
    [model, entityId, activePowerMode, activeInterfaceKind],
  );

  if (!descriptor) {
    return null;
  }

  const isDirty = descriptor.fields.some(
    (f) => (values[f.key] ?? "") !== (descriptor.initialValues[f.key] ?? ""),
  );

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setValidationError(null);
    setSaveSuccess(null);

    const parsedValues = new Map<string, unknown | undefined>();
    for (const field of descriptor.fields) {
      const parsed = parseFieldValue(field, values[field.key] ?? "");
      if (!parsed.ok) {
        setValidationError(parsed.error);
        return;
      }
      parsedValues.set(field.key, parsed.value);
    }

    if (descriptor.partitionParentNodeId && descriptor.originalPartition) {
      const nextCapacity: ComputeResources = {};
      const cpu = parsedValues.get("compute_capacity.cpu_cores") as
        | number
        | undefined;
      const ram = parsedValues.get("compute_capacity.ram_mb") as
        | number
        | undefined;
      const flash = parsedValues.get("compute_capacity.flash_mb") as
        | number
        | undefined;
      const npu = parsedValues.get("compute_capacity.npu_tops") as
        | number
        | undefined;
      if (cpu !== undefined) nextCapacity.cpu_cores = cpu;
      if (ram !== undefined) nextCapacity.ram_mb = ram;
      if (flash !== undefined) nextCapacity.flash_mb = flash;
      if (npu !== undefined) nextCapacity.npu_tops = npu;

      const updatedPartition: ComputePartition = {
        ...descriptor.originalPartition,
        name: String(parsedValues.get("name") ?? descriptor.originalPartition.name),
        compute_capacity:
          Object.keys(nextCapacity).length > 0 ? nextCapacity : null,
        description: (parsedValues.get("description") as string | undefined) ?? null,
      };
      try {
        await onUpdatePartition(descriptor.partitionParentNodeId, updatedPartition);
        setSaveSuccess("Saved minimal YAML diff.");
      } catch (err: unknown) {
        setValidationError(err instanceof Error ? err.message : String(err));
      }
      return;
    }

    const patches: IpcFieldPatch[] = [];
    for (const field of descriptor.fields) {
      const prevRaw = descriptor.initialValues[field.key] ?? "";
      const nextRaw = values[field.key] ?? "";
      if (prevRaw === nextRaw) {
        continue;
      }
      const nextVal = parsedValues.get(field.key);
      if (nextVal === undefined) {
        patches.push({ path: field.path, op: "remove" });
      } else {
        patches.push({ path: field.path, op: "set", value: nextVal });
      }
    }

    if (patches.length === 0) {
      return;
    }

    try {
      await onPatchFields(entityId, patches);
      setSaveSuccess("Saved minimal YAML diff.");
    } catch (err: unknown) {
      setValidationError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <section
      className="arction-authoring-section"
      aria-label="Edit Entity Properties"
    >
      <div className="arction-authoring-section__head">
        <h4>Edit {descriptor.entityKind}</h4>
        <div className="arction-authoring-section__quick-actions">
          {onJumpToYaml && (
            <button
              type="button"
              className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
              onClick={() =>
                onJumpToYaml(descriptor.sourceFile, descriptor.startLine)
              }
            >
              View in YAML
            </button>
          )}
          {descriptor.deletable && (
            <button
              type="button"
              className="arction-desktop-btn arction-desktop-btn--danger arction-desktop-btn--sm"
              disabled={busy}
              onClick={() => void onDeleteEntity(entityId)}
            >
              Delete
            </button>
          )}
        </div>
      </div>

      <form
        className="arction-authoring-form"
        data-testid="entity-authoring-form"
        onSubmit={(e) => void handleSubmit(e)}
        noValidate
      >
        {descriptor.fields.map((field) => {
          const inputId = `arction-edit-${entityId}-${field.key}`;
          return (
            <div key={field.key} className="arction-authoring-field">
              <label
                htmlFor={inputId}
                className={`arction-authoring-field__label arction-mono${
                  field.required ? " arction-authoring-field__label--required" : ""
                }`}
              >
                {field.label}
              </label>
              {field.type === "select" ? (
                <select
                  id={inputId}
                  value={values[field.key] ?? ""}
                  disabled={busy}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    setValues((prev) => ({ ...prev, [field.key]: nextVal }));
                    setValidationError(null);
                    setSaveSuccess(null);
                  }}
                >
                  {(field.options ?? []).map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  id={inputId}
                  type={
                    field.type === "number" || field.type === "integer"
                      ? "number"
                      : "text"
                  }
                  step={field.type === "integer" ? "1" : "any"}
                  value={values[field.key] ?? ""}
                  placeholder={field.placeholder}
                  disabled={busy}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    setValues((prev) => ({ ...prev, [field.key]: nextVal }));
                    setValidationError(null);
                    setSaveSuccess(null);
                  }}
                />
              )}
            </div>
          );
        })}

        {validationError && (
          <div className="arction-authoring-error" role="alert">
            {validationError}
          </div>
        )}
        {saveSuccess && (
          <div className="arction-authoring-success" role="status">
            {saveSuccess}
          </div>
        )}

        <div className="arction-authoring-form__actions">
          <button
            type="submit"
            className="arction-desktop-btn arction-desktop-btn--sm"
            disabled={busy || !isDirty}
          >
            Save Changes
          </button>
          {isDirty && (
            <button
              type="button"
              className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
              disabled={busy}
              onClick={() => {
                setValues(descriptor.initialValues);
                setValidationError(null);
              }}
            >
              Revert
            </button>
          )}
        </div>
      </form>
    </section>
  );
}
