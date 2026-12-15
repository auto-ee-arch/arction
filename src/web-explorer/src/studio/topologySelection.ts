import type { Draft } from './model';

export function topologySelection(
  rows: Draft[],
  excluded: ReadonlySet<string>,
): { included: Draft[]; conflicts: string[] } {
  const included = rows.filter((row) => !excluded.has(String(row.data.id)));
  const conflicts: string[] = [];
  for (const row of included) {
    const data = row.data;
    const refs = [
      ...(Array.isArray(data.nodes) ? data.nodes : []),
      ...Object.keys(data.controller_names ?? {}),
      data.a?.ecu_ref,
      data.b?.ecu_ref,
      data.harness_ref,
      ...(Array.isArray(data.req_refs) ? data.req_refs : []),
      ...(Array.isArray(data.standby_link_refs) ? data.standby_link_refs : []),
      ...((Array.isArray(data.frer_streams) ? data.frer_streams : []).flatMap((stream) => [
        stream.source_ref,
        stream.replication_ref,
        stream.elimination_ref,
        stream.destination_ref,
        ...(Array.isArray(stream.paths) ? stream.paths.flat() : []),
      ])),
    ];
    for (const ref of new Set(refs)) {
      if (typeof ref === 'string' && excluded.has(ref)) {
        conflicts.push(`${String(data.name ?? data.id)} needs excluded object ${ref}.`);
      }
    }
  }
  return { included, conflicts };
}
