import type { AsilLevel, DiffStatus } from '../types/graph';

export function getAsilBadgeClasses(asil: AsilLevel | string): string {
  switch (asil) {
    case 'ASIL_D':
      return 'bg-rose-500/20 text-rose-700 dark:text-rose-300 border-rose-500/40';
    case 'ASIL_C':
      return 'bg-orange-500/20 text-orange-700 dark:text-orange-300 border-orange-500/40';
    case 'ASIL_B':
      return 'bg-amber-500/20 text-amber-700 dark:text-amber-300 border-amber-500/40';
    case 'ASIL_A':
      return 'bg-sky-500/20 text-sky-700 dark:text-sky-300 border-sky-500/40';
    default:
      return 'bg-slate-500/15 text-slate-600 dark:text-slate-300 border-slate-500/30';
  }
}

export function getDiffBadgeClasses(status: DiffStatus): string {
  switch (status) {
    case 'added':
      return 'bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 border-emerald-500/50';
    case 'removed':
      return 'bg-rose-500/20 text-rose-700 dark:text-rose-300 border-rose-500/50';
    case 'modified':
      return 'bg-amber-500/20 text-amber-700 dark:text-amber-300 border-amber-500/50';
    default:
      return 'bg-slate-500/10 text-slate-500 border-slate-500/20';
  }
}

export function getDiffNodeBorderClasses(status: DiffStatus | undefined): string {
  switch (status) {
    case 'added':
      return 'ring-2 ring-emerald-500 border-emerald-500';
    case 'removed':
      return 'ring-2 ring-rose-500 border-rose-500 border-dashed opacity-85';
    case 'modified':
      return 'ring-2 ring-amber-500 border-amber-500';
    default:
      return '';
  }
}

export function getHealthBarColor(status: 'ok' | 'warn' | 'error'): string {
  switch (status) {
    case 'error':
      return 'bg-rose-500';
    case 'warn':
      return 'bg-amber-500';
    default:
      return 'bg-emerald-500';
  }
}

export function getHealthTextColor(status: 'ok' | 'warn' | 'error'): string {
  switch (status) {
    case 'error':
      return 'text-rose-500 dark:text-rose-400';
    case 'warn':
      return 'text-amber-600 dark:text-amber-400';
    default:
      return 'text-emerald-600 dark:text-emerald-400';
  }
}

export function formatKindShort(kind: string): string {
  switch (kind) {
    case 'component':
      return 'COMP';
    case 'chain':
      return 'CHAIN';
    case 'ecu':
      return 'ECU';
    case 'bus':
      return 'BUS';
    case 'power_domain':
      return 'PWR';
    case 'fuse_channel':
      return 'FUSE';
    case 'signal':
      return 'SIG';
    case 'frame':
      return 'FRM';
    case 'service':
      return 'SVC';
    case 'requirement':
      return 'REQ';
    case 'software_allocation':
      return 'ALLOC';
    case 'communication_binding':
      return 'BIND';
    case 'signal_routing':
      return 'ROUTE';
    case 'pinout_mapping':
      return 'PIN';
    case 'state_machine':
      return 'SM';
    case 'sequence':
      return 'SEQ';
    case 'timing_constraint':
      return 'TIMING';
    case 'failure_mode':
      return 'FMEA';
    default:
      return kind.toUpperCase().slice(0, 6);
  }
}
