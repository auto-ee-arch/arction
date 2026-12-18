const namespaces: Record<string, string> = {
  requirements: 'req',
  functions: 'fn',
  logical_components: 'comp',
  functional_chains: 'fc',
  signals: 'sig',
  frames: 'frm',
  services: 'svc',
  ecus: 'ecu',
  networks: 'bus',
  ethernet_links: 'link',
  power_domains: 'pwr',
  software_allocations: 'alloc',
  io_allocations: 'alloc',
  communication_bindings: 'bind',
  signal_routings: 'route',
  pinout_mappings: 'pinout',
  state_machines: 'sm',
  sequences: 'seq',
  timing_constraints: 'tc',
  harnesses: 'hrn',
  dids: 'diag',
  dtcs: 'diag',
  item_definitions: 'item',
  operational_scenarios: 'scen',
  hazards: 'haz',
  hazardous_events: 'he',
  safety_goals: 'sg',
  fsrs: 'fsr',
  tsrs: 'tsr',
  verification_evidences: 'evid',
  asil_assignments: 'asg',
  asil_decompositions: 'adec',
  safety_mechanisms: 'smech',
  common_cause_groups: 'ccf',
  dfa_reviews: 'dfa',
  fmeda_entries: 'fmeda',
  fault_scenarios: 'fsc',
  fault_runs: 'frun',
  constraints: 'fcon',
};

/** Reserve a schema-compatible identifier for the duration of a preview. */
export function uniqueId(kind: string, name: string, used: Set<string>) {
  const prefix = namespaces[kind];
  let stem =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_|_$/g, '') || 'item';
  if (/^[0-9]/.test(stem) || ['true', 'false', 'all', 'in'].includes(stem)) stem = 'item_' + stem;
  const base = prefix ? prefix + ':' + stem : stem;
  let id = base;
  for (let n = 2; used.has(id); n++) id = base + '_' + n;
  used.add(id);
  return id;
}
