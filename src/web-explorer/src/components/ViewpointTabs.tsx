import {
  Activity,
  Cpu,
  Gauge,
  GitBranch,
  Lock,
  SlidersHorizontal,
  Stethoscope,
  LayoutDashboard,
  Network,
  ShieldAlert,
  Zap,
} from 'lucide-react';
import type { SnapshotCounts, ViewpointId } from '../types/graph';

interface ViewpointTabsProps {
  activeViewpoint: ViewpointId;
  onSelectViewpoint: (vp: ViewpointId) => void;
  counts?: SnapshotCounts;
  isSchema12?: boolean;
  projectSchemaVersion?: string;
  blockerCount?: number;
  variantCount?: number;
}

interface TabDef {
  id: ViewpointId;
  label: string;
  icon: typeof Activity;
  badge?: string;
}

export function ViewpointTabs({
  activeViewpoint,
  onSelectViewpoint,
  counts,
  isSchema12 = false,
  projectSchemaVersion,
  blockerCount,
  variantCount,
}: ViewpointTabsProps) {
  const tabs: TabDef[] = [
    {
      id: 'overview',
      label: 'Overview',
      icon: LayoutDashboard,
      badge:
        blockerCount !== undefined
          ? blockerCount === 0
            ? 'Ready'
            : `${blockerCount} blocker${blockerCount === 1 ? '' : 's'}`
          : isSchema12
            ? (projectSchemaVersion ?? '1.2')
            : undefined,
    },
    {
      id: 'functional',
      label: 'Functional',
      icon: Activity,
      badge: counts ? `${counts.components} comp · ${counts.chains} chains` : undefined,
    },
    {
      id: 'network',
      label: 'Network & Signal Matrix',
      icon: Network,
      badge: counts ? `${counts.frames} frm · ${counts.services} svc` : undefined,
    },
    {
      id: 'physical',
      label: isSchema12 ? 'Physical & Hardware I/O' : 'Physical & Connectors',
      icon: Cpu,
      badge: counts ? `${counts.ecus} ECU` : undefined,
    },
    {
      id: 'power',
      label: isSchema12 ? 'Power Architecture' : 'Power & eFuse',
      icon: Zap,
      badge: counts ? `${counts.fuse_channels} ch` : undefined,
    },
    {
      id: 'behavior',
      label: 'Behavior & Timing',
      icon: GitBranch,
      badge:
        counts && (counts.state_machines ?? 0) + (counts.sequences ?? 0) > 0
          ? `${counts.state_machines ?? 0} SM · ${counts.sequences ?? 0} seq`
          : undefined,
    },
    {
      id: 'safety',
      label: 'Safety (FMEA/FTA)',
      icon: ShieldAlert,
      badge:
        counts && counts.fmea_rows !== undefined
          ? `${counts.fmea_rows} FM · ${counts.single_point_faults ?? 0} SPF`
          : undefined,
    },
  ];
  if (variantCount !== undefined) {
    tabs.push({ id: 'variants', label: 'Variants', icon: SlidersHorizontal, badge: String(variantCount) });
  }
  tabs.push(
    { id: 'qos', label: 'QoS & SOA', icon: Gauge },
    { id: 'diagnostics', label: 'Diagnostics', icon: Stethoscope },
    { id: 'cybersecurity', label: 'Cybersecurity', icon: Lock },
  );

  return (
    <nav
      aria-label="Architecture Viewpoints"
      className="shrink-0 overflow-x-auto border-b border-slate-200 bg-slate-50 px-4 dark:border-slate-800 dark:bg-slate-900/60"
    >
      <div role="tablist" aria-label="Architecture Viewpoints" className="flex flex-wrap items-center gap-1">
      {tabs.map((tab) => {
        const Icon = tab.icon;
        const isActive = activeViewpoint === tab.id;
        return (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={isActive}
            onClick={() => onSelectViewpoint(tab.id)}
            className={`group flex shrink-0 items-center gap-2 border-b-2 px-3 py-2.5 text-xs font-medium transition ${
              isActive
                ? 'border-cyan-500 text-cyan-600 dark:border-cyan-400 dark:text-cyan-300'
                : 'border-transparent text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200'
            }`}
          >
            <Icon className="h-3.5 w-3.5" />
            <span>{tab.label}</span>
            {tab.badge && (
              <span
                className={`rounded-full px-1.5 py-0.5 font-mono text-[10px] ${
                  isActive
                    ? 'bg-cyan-500/15 text-cyan-700 dark:text-cyan-300'
                    : 'bg-slate-200/80 text-slate-600 dark:bg-slate-800 dark:text-slate-400'
                }`}
              >
                {tab.badge}
              </span>
            )}
          </button>
        );
      })}
      </div>
    </nav>
  );
}
