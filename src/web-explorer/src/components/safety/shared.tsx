import { Fragment, useMemo, useState, type ReactNode } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { getAsilBadgeClasses } from '../../lib/badgeStyles';

export const PAGE_SIZE = 50;

export type Tone = 'ok' | 'warn' | 'bad' | 'info' | 'muted';

const TONE_CLASSES: Record<Tone, string> = {
  ok: 'border-emerald-500/40 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
  warn: 'border-amber-500/40 bg-amber-500/15 text-amber-700 dark:text-amber-300',
  bad: 'border-rose-500/40 bg-rose-500/15 text-rose-700 dark:text-rose-300',
  info: 'border-cyan-500/40 bg-cyan-500/10 text-cyan-700 dark:text-cyan-300',
  muted: 'border-slate-400/40 bg-slate-500/10 text-slate-600 dark:text-slate-300',
};

/** Map common lifecycle / verdict values to a badge tone. */
export function toneOf(value: string | null | undefined): Tone {
  switch (value) {
    case 'approved':
    case 'verified':
    case 'valid':
    case 'pass':
    case 'computed':
    case 'closed':
    case 'independent':
    case 'confirmed':
      return 'ok';
    case 'pending_review':
    case 'pending_confirmation':
    case 'pending_verification':
    case 'implemented':
    case 'open':
    case 'undetermined':
    case 'pending':
    case 'draft':
    case 'WARNING':
      return 'warn';
    case 'invalidated':
    case 'blocked':
    case 'fail':
    case 'expired':
    case 'revoked':
    case 'reopened':
    case 'shared':
    case 'invalid':
    case 'rejected':
    case 'ERROR':
      return 'bad';
    case 'planned':
    case 'INFO':
      return 'info';
    default:
      return 'muted';
  }
}

export function Badge({
  children,
  tone,
  title,
}: {
  children: ReactNode;
  tone?: Tone;
  title?: string;
}) {
  return (
    <span
      title={title}
      className={`inline-block whitespace-nowrap rounded border px-1.5 py-0.5 text-[10px] font-semibold ${TONE_CLASSES[tone ?? 'muted']}`}
    >
      {children}
    </span>
  );
}

export function StatusBadge({ value, title }: { value: string | null | undefined; title?: string }) {
  if (!value) return <span className="text-slate-400">—</span>;
  return (
    <Badge tone={toneOf(value)} title={title}>
      {value.replace(/_/g, ' ')}
    </Badge>
  );
}

export function AsilBadge({ value }: { value: string | null | undefined }) {
  if (!value) return <span className="text-slate-400">—</span>;
  if (value === 'undetermined') {
    return <Badge tone="warn">undetermined</Badge>;
  }
  return (
    <span
      className={`inline-block whitespace-nowrap rounded border px-1.5 py-0.5 text-[10px] font-semibold ${getAsilBadgeClasses(value)}`}
    >
      {value}
    </span>
  );
}

export function Kpi({
  label,
  value,
  hint,
  tone,
}: {
  label: string;
  value: ReactNode;
  hint?: ReactNode;
  tone?: Tone;
}) {
  const color =
    tone === 'bad'
      ? 'text-rose-500'
      : tone === 'warn'
        ? 'text-amber-500'
        : tone === 'ok'
          ? 'text-emerald-500'
          : '';
  return (
    <div className="rounded-lg border border-slate-200 bg-white p-3 dark:border-slate-800 dark:bg-slate-900">
      <div className="text-[11px] text-slate-500 dark:text-slate-400">{label}</div>
      <div className={`mt-1 font-mono text-xl font-bold ${color}`}>{value}</div>
      {hint !== undefined && (
        <div className="mt-0.5 text-[10px] text-slate-500 dark:text-slate-400">{hint}</div>
      )}
    </div>
  );
}

export function KpiRow({ children, label }: { children: ReactNode; label: string }) {
  return (
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5" aria-label={label}>
      {children}
    </div>
  );
}

export function Section({
  title,
  actions,
  children,
  label,
}: {
  title: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  label?: string;
}) {
  return (
    <section
      aria-label={label}
      className="rounded-lg border border-slate-200 bg-white p-4 text-xs dark:border-slate-800 dark:bg-slate-900"
    >
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">{title}</h2>
        {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
      </div>
      {children}
    </section>
  );
}

export function Note({ children, tone = 'warn' }: { children: ReactNode; tone?: Tone }) {
  return (
    <p className={`rounded border px-2 py-1 text-xs ${TONE_CLASSES[tone]}`}>{children}</p>
  );
}

/** Explicit "list capped" disclosure for scale-guarded payload collections. */
export function TruncationNote({
  shown,
  total,
  what,
}: {
  shown: number;
  total?: number | null;
  what: string;
}) {
  return (
    <Note tone="info">
      Showing first {shown}
      {total ? ` of ${total}` : ''} {what}. The export limits long lists. Open the source project for the
      full list.
    </Note>
  );
}

export function IdLink({ id, onJump }: { id: string | null | undefined; onJump?: (id: string) => void }) {
  if (!id) return <span className="text-slate-400">—</span>;
  if (!onJump) return <span className="font-mono">{id}</span>;
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        onJump(id);
      }}
      className="font-mono text-cyan-700 hover:underline dark:text-cyan-400"
      title={`Go to ${id}`}
    >
      {id}
    </button>
  );
}

export function IdList({
  ids,
  onJump,
  max = 4,
  total,
}: {
  ids: string[];
  onJump?: (id: string) => void;
  max?: number;
  total?: number;
}) {
  if (!ids.length) return <span className="text-slate-400">—</span>;
  const rest = (total ?? ids.length) - Math.min(ids.length, max);
  return (
    <span className="inline-flex flex-wrap gap-x-2 gap-y-0.5">
      {ids.slice(0, max).map((id) => (
        <IdLink key={id} id={id} onJump={onJump} />
      ))}
      {rest > 0 && <span className="text-slate-400">+{rest}</span>}
    </span>
  );
}

export function fmtNum(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || Number.isNaN(value)) return '—';
  return Number.isInteger(value) ? String(value) : value.toFixed(digits);
}

export const inputClass =
  'rounded border border-slate-300 bg-slate-50 px-2 py-1 text-xs dark:border-slate-700 dark:bg-slate-800';

export function SearchBox({
  value,
  onChange,
  label,
  placeholder,
}: {
  value: string;
  onChange: (value: string) => void;
  label: string;
  placeholder?: string;
}) {
  return (
    <input
      type="search"
      aria-label={label}
      placeholder={placeholder ?? 'Search…'}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className={inputClass}
    />
  );
}

export function SelectFilter({
  value,
  onChange,
  label,
  options,
  allLabel = 'All',
}: {
  value: string;
  onChange: (value: string) => void;
  label: string;
  options: string[];
  allLabel?: string;
}) {
  return (
    <select aria-label={label} value={value} onChange={(e) => onChange(e.target.value)} className={inputClass}>
      <option value="ALL">{allLabel}</option>
      {options.map((o) => (
        <option key={o} value={o}>
          {o.replace(/_/g, ' ')}
        </option>
      ))}
    </select>
  );
}

/** Client-side pagination for long read-only tables. */
export function usePaged<T>(rows: T[], resetKey: string) {
  const [state, setState] = useState({ page: 1, key: resetKey });
  const page = state.key === resetKey ? state.page : 1;
  const totalPages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pageRows = useMemo(
    () => rows.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE),
    [rows, safePage],
  );
  return {
    pageRows,
    page: safePage,
    totalPages,
    setPage: (p: number) => setState({ page: p, key: resetKey }),
  };
}

export function Pager({
  page,
  totalPages,
  count,
  setPage,
}: {
  page: number;
  totalPages: number;
  count: number;
  setPage: (p: number) => void;
}) {
  if (totalPages <= 1) {
    return <div className="mt-2 text-[11px] text-slate-500 dark:text-slate-400">{count} rows</div>;
  }
  return (
    <div className="mt-2 flex items-center justify-between border-t border-slate-200 pt-2 dark:border-slate-800">
      <span className="text-slate-500 dark:text-slate-400">
        Page {page} of {totalPages} ({count} rows)
      </span>
      <div className="flex items-center gap-2">
        <button
          type="button"
          disabled={page <= 1}
          onClick={() => setPage(page - 1)}
          className="rounded border border-slate-300 px-2 py-0.5 disabled:opacity-40 dark:border-slate-700"
        >
          Prev
        </button>
        <button
          type="button"
          disabled={page >= totalPages}
          onClick={() => setPage(page + 1)}
          className="rounded border border-slate-300 px-2 py-0.5 disabled:opacity-40 dark:border-slate-700"
        >
          Next
        </button>
      </div>
    </div>
  );
}

export function Table({
  head,
  children,
  label,
}: {
  head: ReactNode[];
  children: ReactNode;
  label?: string;
}) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-xs" aria-label={label}>
        <thead className="border-b border-slate-200 text-[11px] text-slate-500 dark:border-slate-800 dark:text-slate-400">
          <tr>
            {head.map((h, i) => (
              <th key={i} className="py-1.5 pr-3 font-medium">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100 dark:divide-slate-800/60">{children}</tbody>
      </table>
    </div>
  );
}

export function rowClass(selected: boolean): string {
  return `cursor-pointer align-top transition ${
    selected ? 'bg-cyan-500/10' : 'hover:bg-slate-100/70 dark:hover:bg-slate-800/50'
  }`;
}

export const td = 'py-1.5 pr-3';

export function EmptyRow({ cols, children }: { cols: number; children: ReactNode }) {
  return (
    <tr>
      <td colSpan={cols} className="py-4 text-center text-slate-500">
        {children}
      </td>
    </tr>
  );
}

export function DetailCard({ children, title }: { children: ReactNode; title: ReactNode }) {
  return (
    <div className="mt-3 rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs dark:border-slate-800 dark:bg-slate-950">
      <div className="mb-1 font-mono font-semibold">{title}</div>
      {children}
    </div>
  );
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex gap-2 py-0.5">
      <span className="w-36 shrink-0 text-slate-500 dark:text-slate-400">{label}</span>
      <span className="min-w-0 break-words">{children}</span>
    </div>
  );
}

export function includesText(q: string, ...values: (string | null | undefined)[]): boolean {
  const needle = q.trim().toLowerCase();
  if (!needle) return true;
  return values.some((v) => (v ?? '').toLowerCase().includes(needle));
}

export const actionClass =
  'rounded border border-cyan-600/50 bg-cyan-500/10 px-2.5 py-1 text-xs font-medium text-cyan-800 hover:bg-cyan-500/20 disabled:opacity-40 dark:text-cyan-200';

export function Messages({ errors = [], warnings = [] }: { errors?: string[]; warnings?: string[] }) {
  return (
    <>
      {errors.map((e, i) => <div key={i} role="alert"><Note tone="bad">{e}</Note></div>)}
      {warnings.map((w, i) => <Note key={i}>{w}</Note>)}
    </>
  );
}

/** Search and expand rows in place to keep details close to the selected record. */
export function Records<T>({
  title, rows, identify, head, cells, detail, actions, empty, search, total,
}: {
  title: string;
  rows: T[];
  identify: (row: T) => string;
  head: string[];
  cells: (row: T) => ReactNode[];
  detail?: (row: T) => ReactNode;
  actions?: ReactNode;
  empty?: string;
  search?: (row: T) => string;
  total?: number;
}) {
  const [selected, setSelected] = useState('');
  const [query, setQuery] = useState('');
  const filtered = query
    ? rows.filter((row) => includesText(query, identify(row), search?.(row)))
    : rows;
  const paged = usePaged(filtered, query);
  return (
    <Section title={title} actions={<>
      {actions}
      {search && <SearchBox label={`Search ${title}`} value={query} onChange={setQuery} />}
    </>}>
      {total != null && total > rows.length && (
        <TruncationNote what={title.toLowerCase()} shown={rows.length} total={total} />
      )}
      <Table head={head} label={title}>
        {paged.pageRows.map((row) => {
          const id = identify(row);
          const expanded = !!detail && selected === id;
          const toggle = () => setSelected(expanded ? '' : id);
          return (
            <Fragment key={id}>
              <tr className={detail ? rowClass(expanded) : 'align-top'} onClick={detail && toggle}>
                {cells(row).map((cell, i) => (
                  <td key={i} className={td}>
                    {detail && i === 0 ? (
                      <button type="button" className="flex items-start gap-1 text-left font-semibold text-cyan-700 dark:text-cyan-300"
                        aria-expanded={expanded} onClick={(event) => { event.stopPropagation(); toggle(); }}>
                        {expanded ? <ChevronDown size={14} className="shrink-0" aria-hidden /> : <ChevronRight size={14} className="shrink-0" aria-hidden />}
                        {cell}
                      </button>
                    ) : cell}
                  </td>
                ))}
              </tr>
              {expanded && <tr><td className="bg-slate-500/5 p-3" colSpan={head.length}>
                <div className="space-y-2">{detail(row)}</div>
              </td></tr>}
            </Fragment>
          );
        })}
        {!filtered.length && <EmptyRow cols={head.length}>{query ? 'No matching records.' : empty ?? 'No records in this scope.'}</EmptyRow>}
      </Table>
      <Pager {...paged} count={filtered.length} />
    </Section>
  );
}

export function Choice({ label, value, options, onChange, blank }: {
  label: string;
  value: string;
  options: string[];
  onChange: (value: string) => void;
  blank?: string;
}) {
  return (
    <label className="flex items-center gap-2">
      {label}
      <select className={inputClass} value={value} onChange={e => onChange(e.target.value)}>
        {blank && <option value="">{blank}</option>}
        {options.map(o => <option key={o} value={o}>{o.replaceAll('_', ' ')}</option>)}
      </select>
    </label>
  );
}

export function TextInput({ label, value, onChange, placeholder, type = 'text', min, max }: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  type?: string;
  min?: number;
  max?: number;
}) {
  return (
    <label className="flex flex-wrap items-center gap-2">
      {label}
      <input className={inputClass} type={type} min={min} max={max} value={value}
        placeholder={placeholder} onChange={e => onChange(e.target.value)} />
    </label>
  );
}

export const ASILS = ['QM', 'ASIL_A', 'ASIL_B', 'ASIL_C', 'ASIL_D'];

export function splitIds(input: string): string[] {
  return [...new Set(input.split(/[\s,]+/).filter(Boolean))];
}
