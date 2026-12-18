import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { Catalog } from './Design';
import { RequirementActions } from './RequirementActions';
import type { Row, State } from './model';
import type { ArchitectureReview } from './architectureReview';

const root: Row = { id: 'req:goal', kind: 'requirements', file: 'requirements.yaml', data: { title: 'Goal' } };
const child: Row = { ...root, id: 'req:stop',
  data: { title: 'Stop safely', parent_ref: root.id, suspect_review: true, suspect_reason: 'Goal changed' } };
const features = Array.from({ length: 6 }, (_, index) => ({
  id: 'fn:brake' + index, kind: 'functions', file: 'functions.yaml', data: { name: 'Brake ' + index },
}));
const rows = [{ id: '@project', kind: 'project', file: 'arction.yaml', data: { schema_version: '1.4' } },
  root, child, ...features];
const project = { rows, version: 3 } as State;
const plan = { errors: [], warnings: [], valid: true, changes: ['requirements.yaml'] };
const applied = { state: { version: 4 }, affected_ids: [child.id] };

function mount(row: Row = root) {
  const request = vi.fn();
  const onApplied = vi.fn();
  const author = { request, project, onApplied, guarded: (fn: () => void) => fn() };
  render(<RequirementActions author={author} row={row} drift={1} />);
  return { request, onApplied };
}

function click(name: string) { fireEvent.click(screen.getByRole('button', { name })); }
function change(label: string | RegExp, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

describe('Governed requirement edits', () => {
  it('previews six individually paired children and invalidates a preview after a pairing change', async () => {
    const { request, onApplied } = mount();
    const children = features.map(fn => ({ title: fn.data.name, function_refs: [fn.id] }));
    const preview = { ...plan, children: children.map((item, i) => ({ ...item, id: 'req:r' + i })) };
    request.mockResolvedValueOnce(preview).mockResolvedValueOnce(preview).mockResolvedValueOnce(applied);
    click('Batch add children');
    change(/Child titles/, children.map(c => c.title).join('\n'));
    features.forEach((f, index) => change('Function for child ' + (index + 1), f.id));
    click('Preview');
    await screen.findByText('req:r5 → fn:brake5');
    expect(request).toHaveBeenCalledWith('requirements.batchCreateChildrenPreview', { parent_id: root.id, children });
    change('Function for child 1', '');
    expect(screen.getByRole('button', { name: 'Apply changes' })).toBeDisabled();
    change('Function for child 1', features[0]!.id);
    click('Preview');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Apply changes' })).toBeEnabled());
    click('Apply changes');
    await waitFor(() => expect(onApplied).toHaveBeenCalledWith(applied.state, expect.any(String), root.id));
    expect(request).toHaveBeenLastCalledWith('requirements.batchCreateChildren', { parent_id: root.id, children });
  });

  it('shows cycle diagnostics and allows a corrected edit only after review', async () => {
    const { request } = mount();
    request.mockResolvedValueOnce({ ...plan, valid: false, errors: ['Parent cycle'], suspects: [] })
      .mockResolvedValueOnce({ ...plan, suspects: [child.id] }).mockResolvedValueOnce(applied);
    click('Review requirement changes');
    change(/Parent requirement/, child.id);
    click('Preview');
    expect(await screen.findByRole('alert')).toHaveTextContent('Parent cycle');
    expect(screen.getByRole('button', { name: 'Apply changes' })).toBeDisabled();
    change(/Parent requirement/, '');
    change('Title', 'Updated goal');
    click('Preview');
    await screen.findByText('1 downstream reviews');
    click('Apply changes');
    expect(request).toHaveBeenLastCalledWith('requirements.update', {
      id: root.id, data: { title: 'Updated goal', parent_ref: null, acceptance_criteria: [] },
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('previews external drift without committing on cancel and confirms a single review', async () => {
    const { request, onApplied } = mount(child);
    request.mockResolvedValueOnce({ ...plan, diff: 'Changed upstream hash' }).mockResolvedValueOnce(applied);
    click('Review external changes (1)');
    click('Preview');
    await screen.findByText('Changed upstream hash');
    click('Cancel');
    expect(request).toHaveBeenCalledWith('requirements.markDriftSuspectsPreview', {});
    expect(onApplied).not.toHaveBeenCalled();
    click('Mark reviewed');
    click('Confirm review');
    await waitFor(() => expect(onApplied).toHaveBeenCalledOnce());
    expect(request).toHaveBeenLastCalledWith('requirements.clearSuspect', { ids: [child.id] });
  });

  it('filters orphans and suspects, hides actions for hidden rows and navigates to a broken deployment', () => {
    const pick = vi.fn();
    const reviewData = {
      governance: { requirements: [{ id: root.id, orphan: true }, { id: child.id, suspect_review: true }],
        suspects: [child], orphans: [root], suspect_candidates: [] },
      trace: { requirements: [{ requirement_id: child.id, end_to_end: false,
        gaps: [{ hop: 'deployment', entity_id: features[0]!.id, message: 'No allocation', path: [] }] }],
        direct_link_coverage: { total: 2, covered: 1, missing: [root.id] },
        end_to_end_trace_coverage: { total: 2, covered: 0, missing: [root.id, child.id] } },
    } as unknown as ArchitectureReview;
    render(<Catalog view="Requirements" rows={rows} pick={pick} enter={vi.fn()} scope="" selected={child.id}
      author={{ project, request: vi.fn(), onApplied: vi.fn(), guarded: vi.fn() }} reviewData={reviewData} />);
    change('Filter requirements', 'orphan');
    expect(screen.getByText('Orphan')).toBeVisible();
    expect(screen.queryByText('Mark reviewed')).toBeNull();
    change('Filter requirements', 'suspect');
    expect(screen.getByText('Suspect')).toBeVisible();
    expect(screen.getByText('Goal changed')).toBeVisible();
    change('Filter requirements', 'gaps');
    fireEvent.click(screen.getByText('Deployment missing'));
    expect(pick).toHaveBeenCalledWith(features[0]!.id);
  });
});
