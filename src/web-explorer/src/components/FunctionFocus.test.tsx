import { act, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import {
  FocusActions, FocusBar, RelatedObjectsPanel, focusFromIndex, focusFromResult,
  focusHighlightIds, useFocusMode,
} from './FunctionFocus';
import { TraceabilityMatrix } from './TraceabilityMatrix';
import type { ArchitectureViewsPayload, RelatedObjectsResult } from '../types/architecture14';
import type { GraphPayload } from '../types/graph';

function list(...ids: string[]) { return { ids, count: ids.length, truncated: false }; }
const record = {
  direct: list('comp:brake'), indirect: list('ecu:brake'), shared: list('ecu:brake'),
  missing: { items: [{ id: 'comp:brake', relation: 'binding', message: 'No brake binding' }],
    count: 1, truncated: false },
  cross_variant: { ...list('ecu:hud'), variants: { 'ecu:hud': ['high'] } },
};
function views(entry: Partial<typeof record> = {}) {
  return { related_objects: { list_cap: 10, cross_variant: 'included',
    functions: { 'fn:aeb': { ...record, ...entry } }, chains: {} } } satisfies Pick<ArchitectureViewsPayload, 'related_objects'>;
}
const lookup = (id: string) => id === 'ecu:brake' ? { name: 'ESC', kind: 'ecu' } : undefined;

describe('Cross-view focus', () => {
  it('distinguishes missing, shared and out-of-variant objects in an exported graph', () => {
    const model = focusFromIndex(views(), 'fn:aeb', lookup)!;
    expect(focusHighlightIds(model)).toEqual(['fn:aeb', 'comp:brake', 'ecu:brake']);
    const navigate = vi.fn();
    render(<RelatedObjectsPanel model={model} onNavigate={navigate} canNavigate={id => id !== 'ecu:hud'} />);
    expect(screen.getByText('No brake binding')).toBeVisible();
    expect(screen.getByText('high').closest('button')).toBeDisabled();
    const esc = within(screen.getByLabelText('Indirect')).getByText('ESC');
    expect(esc.closest('button')).toHaveTextContent('Shared');
    fireEvent.click(esc);
    expect(navigate).toHaveBeenCalledWith('ecu:brake');
    fireEvent.change(screen.getByLabelText('Filter related objects'), { target: { value: 'esc' } });
    expect(screen.queryByText('No brake binding')).toBeNull();
    expect(screen.getAllByText('ESC')).toHaveLength(2);
  });

  it('retains the first captured filters across refocus and releases them on exit', () => {
    const { result } = renderHook(() => useFocusMode<{ filter: string }>());
    const original = { filter: 'braking' };
    act(() => result.current.enter(() => original));
    act(() => result.current.enter(() => ({ filter: 'replacement' })));
    expect(result.current.focused).toBe(true);
    act(() => { expect(result.current.exit()).toBe(original); });
    expect(result.current.focused).toBe(false);
    act(() => { expect(result.current.exit()).toBeUndefined(); });
  });

  it('keeps unavailable data distinct from no matches and shows exact truncated counts', () => {
    expect(focusFromIndex(undefined, 'fn:aeb', lookup)).toBeNull();
    const model = focusFromIndex(views({ cross_variant: undefined,
      direct: { ...list('comp:brake'), truncated: true, count: 12 } }), 'fn:aeb', lookup)!;
    expect(model.crossVariantAvailable).toBe(false);
    expect(model.counts.direct).toBe(12);
    render(<RelatedObjectsPanel model={model} onNavigate={vi.fn()} />);
    expect(screen.getByText(/11 more not listed/)).toBeVisible();
    expect(screen.getByText(/Cross-variant comparisons are unavailable/)).toBeVisible();
  });

  it('supports chain actions and a graph error without guessing active relations', () => {
    const model = focusFromResult({ entity_id: 'fc:adas', name: 'ADAS', kind: 'functional_chain',
      active: false, variant: 'low', graph_errors: 1, direct: [], indirect: [], shared: [],
      missing_relations: [], cross_variant: [], summary: {
        direct: 0, indirect: 0, shared: 0, cross_variant: 0, missing_relations: 0,
      },
    } satisfies RelatedObjectsResult);
    expect(model.notes).toHaveLength(2);
    const onShow = vi.fn(), onFocus = vi.fn(), onExit = vi.fn();
    render(<>
      <FocusActions kind="chain" entityId={model.entityId} onShow={onShow} onFocus={onFocus} />
      <FocusBar model={model} entityId={model.entityId} panelOpen={false} onTogglePanel={vi.fn()} onExit={onExit} />
    </>);
    fireEvent.click(screen.getByText('Show related objects'));
    fireEvent.click(screen.getByText('Focus on selected chain'));
    fireEvent.click(screen.getByText('Exit focus'));
    expect(onShow).toHaveBeenCalledWith('fc:adas');
    expect(onFocus).toHaveBeenCalledWith('fc:adas');
    expect(onExit).toHaveBeenCalledOnce();
  });
});

it('keeps incomplete traces visible after export truncation and navigates to a retained hop', () => {
  const jump = vi.fn();
  const close = vi.fn();
  const payload = {
    traceability: { requirements_matrix: ['req:a', 'req:b', 'req:c'].map(req_id => ({
      req_id, title: req_id + ' title', asil: 'QM', status: 'draft', elements: ['fn:aeb'], artifacts: [], fmea_rows: [],
    })) },
    architecture_views: {
      requirement_governance: { requirements: { 'req:b': { orphan: true, suspect_review: true } } },
      traceability: {
        requirements: { 'req:a': { end_to_end: false }, 'req:b': { end_to_end: false }, 'req:c': { end_to_end: true } },
        gaps: [{ hop: 'deployment', requirement_id: 'req:a', entity_id: 'comp:aeb', message: 'No ECU', path: [] }],
        gap_count: 2, gaps_truncated: true,
      },
    },
  } as unknown as GraphPayload;
  render(<TraceabilityMatrix payload={payload} onJumpToEntity={jump} onClose={close} />);
  fireEvent.click(screen.getByLabelText('End-to-end breakpoints only'));
  expect(screen.queryByText('End-to-end trace complete')).toBeNull();
  expect(screen.getByText(/Incomplete trace/)).toBeVisible();
  expect(screen.getByText('SUSPECT')).toBeVisible();
  fireEvent.click(screen.getByLabelText('Orphans only'));
  expect(screen.queryByText('req:a')).toBeNull();
  fireEvent.click(screen.getByLabelText('Orphans only'));
  fireEvent.click(screen.getByText('Deployment missing'));
  expect(jump).toHaveBeenCalledWith('comp:aeb');
  expect(close).toHaveBeenCalledOnce();
});
