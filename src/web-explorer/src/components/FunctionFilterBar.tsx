/**
 * Unified Cross-View Function Scope Filter Bar (UX08, ADR 0048).
 *
 * Deployed across Functions, Interfaces, and Logical Network (plus Deployment/Topology)
 * in Desktop Studio and mirrored read-only in Web Explorer 2.5.0.
 */

import { useMemo, useState } from 'react';
import { Filter, RotateCcw } from 'lucide-react';
import './functionFilterBar.css';

export type FunctionFilterDepth = 'all' | 'direct';

export interface FunctionFilterOption {
  id: string;
  name: string;
  kind: 'function' | 'chain';
}

export interface FunctionFilterBarProps {
  options: FunctionFilterOption[];
  value: string;
  onChange: (entityId: string) => void;
  followSelection: boolean;
  onFollowChange: (follow: boolean) => void;
  depth: FunctionFilterDepth;
  onDepthChange: (depth: FunctionFilterDepth) => void;
  shownNodes: number;
  totalNodes: number;
  shownEdges: number;
  totalEdges: number;
  onReset: () => void;
  loading?: boolean;
  variant?: 'studio' | 'explorer';
  intersectionHint?: string;
}

export function FunctionFilterBar({
  options,
  value,
  onChange,
  followSelection,
  onFollowChange,
  depth,
  onDepthChange,
  shownNodes,
  totalNodes,
  shownEdges,
  totalEdges,
  onReset,
  loading = false,
  variant = 'studio',
  intersectionHint,
}: FunctionFilterBarProps) {
  const [search, setSearch] = useState('');

  const filteredOptions = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return options;
    return options.filter(
      (opt) =>
        opt.id === value ||
        opt.name.toLowerCase().includes(q) ||
        opt.id.toLowerCase().includes(q),
    );
  }, [options, search, value]);

  const functions = useMemo(
    () => filteredOptions.filter((o) => o.kind === 'function'),
    [filteredOptions],
  );
  const chains = useMemo(
    () => filteredOptions.filter((o) => o.kind === 'chain'),
    [filteredOptions],
  );

  return (
    <div
      className={`fn-filter-bar fn-filter-${variant}`}
      role="region"
      aria-label="Function scope filter"
      data-testid="function-filter-bar"
    >
      <div className="fn-filter-group">
        <span className="fn-filter-label">
          <Filter size={13} />
          Function scope
        </span>
        <span className="fn-filter-search-wrap">
          <input
            type="search"
            className="fn-filter-search"
            aria-label="Search functions or chains"
            placeholder="Search fn / chain…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </span>
        <select
          className="fn-filter-select"
          aria-label="Function or chain filter"
          value={value}
          onChange={(e) => onChange(e.target.value)}
        >
          <option value="">All functions ({options.length})</option>
          {functions.length > 0 && (
            <optgroup label={`Functions (${functions.length})`}>
              {functions.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.name} ({opt.id})
                </option>
              ))}
            </optgroup>
          )}
          {chains.length > 0 && (
            <optgroup label={`Functional Chains (${chains.length})`}>
              {chains.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.name} ({opt.id})
                </option>
              ))}
            </optgroup>
          )}
        </select>
      </div>

      <label className="fn-filter-follow" title="Automatically filter when selecting a function or chain">
        <input
          type="checkbox"
          checked={followSelection}
          onChange={(e) => onFollowChange(e.target.checked)}
        />
        Follow selection
      </label>

      <div className="fn-filter-depth" role="group" aria-label="Function scope depth">
        <button
          type="button"
          className={depth === 'all' ? 'active' : ''}
          aria-pressed={depth === 'all'}
          onClick={() => onDepthChange('all')}
        >
          Direct + Indirect
        </button>
        <button
          type="button"
          className={depth === 'direct' ? 'active' : ''}
          aria-pressed={depth === 'direct'}
          onClick={() => onDepthChange('direct')}
        >
          Direct only
        </button>
      </div>

      <span className="fn-filter-count" data-testid="function-filter-counts">
        {loading
          ? 'Filtering…'
          : `Showing ${shownNodes} / ${totalNodes} nodes · ${shownEdges} / ${totalEdges} edges`}
        {intersectionHint ? ` · ${intersectionHint}` : ''}
      </span>

      <button
        type="button"
        className="fn-filter-reset"
        disabled={!value && !search}
        onClick={() => {
          setSearch('');
          onReset();
        }}
      >
        <RotateCcw size={12} />
        Reset
      </button>
    </div>
  );
}
