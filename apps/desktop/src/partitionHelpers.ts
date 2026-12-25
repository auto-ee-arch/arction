import type {
  ComputePartition,
  ComputeResources,
  PagesModelBundle,
} from "@arction/ui";

export interface PartitionDraft {
  id: string;
  name: string;
  cpu_cores: string;
  ram_mb: string;
  flash_mb: string;
  npu_tops: string;
  description: string;
}

export function partitionToDraft(part: ComputePartition): PartitionDraft {
  const cap = part.compute_capacity;
  return {
    id: part.id,
    name: part.name,
    cpu_cores: cap?.cpu_cores != null ? String(cap.cpu_cores) : "",
    ram_mb: cap?.ram_mb != null ? String(cap.ram_mb) : "",
    flash_mb: cap?.flash_mb != null ? String(cap.flash_mb) : "",
    npu_tops: cap?.npu_tops != null ? String(cap.npu_tops) : "",
    description: part.description ?? "",
  };
}

export function partitionsEqual(
  a: PartitionDraft[],
  b: PartitionDraft[],
): boolean {
  if (a.length !== b.length) return false;
  return a.every(
    (item, idx) =>
      item.id.trim() === b[idx].id.trim() &&
      item.name.trim() === b[idx].name.trim() &&
      item.cpu_cores.trim() === b[idx].cpu_cores.trim() &&
      item.ram_mb.trim() === b[idx].ram_mb.trim() &&
      item.flash_mb.trim() === b[idx].flash_mb.trim() &&
      item.npu_tops.trim() === b[idx].npu_tops.trim() &&
      item.description.trim() === b[idx].description.trim(),
  );
}

export function collectOtherEntityIds(
  bundle: PagesModelBundle,
  excludeNodeId: string,
): Set<string> {
  const m = bundle.model;
  const ids = new Set<string>();
  for (const list of [
    m.teams,
    m.domains,
    m.functions,
    m.interfaces,
    m.nodes,
    m.networks,
    m.links,
    m.power_rails,
    m.power_channels,
    m.function_allocations,
    m.interface_routes,
  ]) {
    for (const item of list) {
      ids.add(item.id);
    }
  }
  for (const node of m.nodes) {
    if (node.id === excludeNodeId) continue;
    for (const part of node.partitions) {
      ids.add(part.id);
    }
  }
  return ids;
}

export function nextPartitionDraft(
  nodeId: string,
  existing: PartitionDraft[],
  otherIds: Set<string>,
): PartitionDraft {
  const suffix = nodeId
    .toLowerCase()
    .replace(/^node-/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const base = suffix ? `part-${suffix}` : "part";
  const used = new Set<string>([
    ...otherIds,
    ...existing.map((p) => p.id.trim()),
  ]);
  let index = existing.length + 1;
  while (used.has(`${base}-${index}`)) {
    index += 1;
  }
  return {
    id: `${base}-${index}`,
    name: `Partition ${index}`,
    cpu_cores: "",
    ram_mb: "",
    flash_mb: "",
    npu_tops: "",
    description: "",
  };
}

function parseCapacityField(
  raw: string,
  fieldName: keyof ComputeResources,
  partId: string,
): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(
      `Partition '${partId}' '${fieldName}' must be a valid number >= 0.`,
    );
  }
  return parsed;
}

export function parsePartitionDrafts(
  drafts: PartitionDraft[],
  otherEntityIds: Set<string>,
): ComputePartition[] {
  const seen = new Set<string>();
  const result: ComputePartition[] = [];

  for (let i = 0; i < drafts.length; i += 1) {
    const draft = drafts[i];
    const id = draft.id.trim();
    const name = draft.name.trim();
    if (!id) {
      throw new Error(`Partition #${i + 1}: 'id' is required.`);
    }
    if (!name) {
      throw new Error(`Partition '${id}': 'name' is required.`);
    }
    if (seen.has(id)) {
      throw new Error(`Duplicate partition id '${id}'.`);
    }
    if (otherEntityIds.has(id)) {
      throw new Error(
        `Partition id '${id}' already exists in this Architecture Project.`,
      );
    }
    seen.add(id);

    const capacity: ComputeResources = {};
    const cpu = parseCapacityField(draft.cpu_cores, "cpu_cores", id);
    const ram = parseCapacityField(draft.ram_mb, "ram_mb", id);
    const flash = parseCapacityField(draft.flash_mb, "flash_mb", id);
    const npu = parseCapacityField(draft.npu_tops, "npu_tops", id);
    if (cpu !== undefined) capacity.cpu_cores = cpu;
    if (ram !== undefined) capacity.ram_mb = ram;
    if (flash !== undefined) capacity.flash_mb = flash;
    if (npu !== undefined) capacity.npu_tops = npu;

    const desc = draft.description.trim();
    result.push({
      id,
      name,
      compute_capacity: Object.keys(capacity).length > 0 ? capacity : null,
      description: desc.length > 0 ? desc : null,
    });
  }

  return result;
}
