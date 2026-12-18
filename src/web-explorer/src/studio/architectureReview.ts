import { useEffect, useMemo, useState } from 'react';
import { focusFromResult, focusHighlightIds } from '../components/FunctionFocus';
import type {
  EndToEndTraceReport, RelatedObjectsResult, RequirementGovernanceReport,
} from '../types/architecture14';
import type { State, View } from './model';

export type ArchitectureReview = {
  governance?: RequirementGovernanceReport;
  trace?: EndToEndTraceReport;
  error?: string;
};

// A pending revision still has the previous validation graph. Never attach it to new rows.
function useAnalysis<T>(project: State | undefined, method: string, variant: string, id?: string) {
  const { root, version, validation_status } = project ?? {};
  const key = JSON.stringify([root, version, method, variant, id]);
  const [report, setReport] = useState<{ key: string; value?: T; error?: string }>();
  useEffect(() => {
    if (!method || !root || validation_status === 'pending') return;
    let live = true;
    window.studio.request(method, { version, variant, ...(id && { entity_id: id }) })
      .then((value: T) => { if (live) setReport({ key, value }); })
      .catch((err) => { if (live) setReport({ key, error: String(err) }); });
    return () => { live = false; };
  }, [key, method, root, version, validation_status, variant, id]);
  return report?.key === key ? report : undefined;
}

export function useArchitectureReview(project: State | undefined, view: View, variant: string) {
  const governance = useAnalysis<RequirementGovernanceReport>(project,
    view === 'Requirements' ? 'analysis.requirementGovernance' : '', variant);
  const trace = useAnalysis<EndToEndTraceReport>(project,
    ['Requirements', 'Traceability'].includes(view) ? 'analysis.traceCoverage' : '', variant);
  return { governance: governance?.value, trace: trace?.value, error: governance?.error ?? trace?.error };
}

export function useRelatedObjects(project: State | undefined, variant: string, id: string) {
  const report = useAnalysis<RelatedObjectsResult>(project, id ? 'analysis.relatedObjects' : '', variant, id);
  const model = useMemo(() => report?.value ? focusFromResult(report.value) : null, [report]);
  const highlight = useMemo(() => model ? focusHighlightIds(model) : [], [model]);
  return { model, highlight, error: report?.error, loading: !!id && !report };
}

export function destinationFor(kind: string): View | undefined {
  switch (kind) {
    case 'requirements': return 'Requirements';
    case 'functions': return 'Functions';
    case 'ecus':
    case 'ethernet_links': return 'Topology';
    case 'power_domains': return 'Power';
    case 'logical_components':
    case 'software_allocations': return 'Deployment';
    case 'functional_chains': return 'Interfaces';
    case 'networks':
    case 'signals':
    case 'frames':
    case 'services':
    case 'signal_routings':
    case 'communication_bindings': return 'Network';
    case 'safety_goals':
    case 'safety_mechanisms':
    case 'fmea_ratings': return 'Safety';
    default: return undefined;
  }
}
