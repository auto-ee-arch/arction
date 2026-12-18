import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { CategorizedInspector } from './CategorizedInspector';
import { Fields } from './Fields';
import { newRow, type State } from './model';

function inspector(kind: string, version = '1.4') {
  const file = 'model/items.yaml';
  const rating = kind === 'fmea_ratings';
  const requirement = kind === 'requirements' && version === '1.4';
  const properties = rating
    ? {
        failure_mode_id: { type: 'string' },
        severity: { type: 'integer' },
        actions: {
          type: 'array',
          items: { type: 'object', properties: { description: { type: 'string' } } },
        },
        history: { type: 'array', items: { type: 'string' } },
      }
    : {
        description: { type: 'string' },
        ...(requirement && { suspect_review: { type: 'boolean' } }),
        tags: { type: 'array', items: { type: 'string' } },
      };
  const items = {
    type: 'object',
    required: rating ? ['failure_mode_id'] : [],
    additionalProperties: false,
    properties,
  };
  const rows = ['one', 'two'].map(id => ({
    file, kind, id,
    data: rating
      ? { failure_mode_id: id, severity: 3, actions: [{ description: 'Inspect' }], history: ['Initial'] }
      : { description: id, ...(requirement && { suspect_review: true }), tags: ['brake'] },
  }));
  const project: State = {
    root: '/example', version: 5, files: [file], dirty: [file], undo: true, redo: false,
    active: {}, issues: [], layers: { [kind]: 'model' },
    schemas: { model: { properties: { [kind]: { items } } } },
    rows: [
      { kind: 'project', file: 'arction.yaml', id: '@project', data: { schema_version: version } },
      ...rows,
    ],
  };
  return {
    project, rows, readOnly: false, activeTab: 'General' as const,
    onTabChange: vi.fn(), onAutoCommit: vi.fn(), onBatchCommit: vi.fn(), onRevertEntity: vi.fn(),
  };
}

describe('Schema 1.4 review controls in the property inspector', () => {
  it.each(['requirements', 'hazards', 'operational_scenarios'])(
    'requires single selection for %s edits that affect review status',
    kind => {
      const props = inspector(kind);
      const { rerender } = render(<CategorizedInspector {...props} />);
      expect(screen.getByRole('note')).toHaveTextContent(/Select one/);
      const description = screen.getByLabelText('Description');
      expect(description).toHaveAttribute('readonly');
      fireEvent.blur(description, { target: { value: 'Braking' } });
      expect(props.onBatchCommit).not.toHaveBeenCalled();

      rerender(<CategorizedInspector {...props} rows={props.rows.slice(0, 1)} />);
      expect(screen.queryByRole('note')).not.toBeInTheDocument();
      expect(screen.queryByText(/Unknown field/)).not.toBeInTheDocument();
      if (kind === 'requirements') expect(screen.queryByLabelText('Suspect Review')).toBeNull();
      const single = screen.getByLabelText('Description');
      expect(single).not.toHaveAttribute('readonly');
      fireEvent.change(single, { target: { value: 'Braking' } });
      fireEvent.blur(single);
      expect(props.onAutoCommit).toHaveBeenCalledWith(
        expect.objectContaining({ data: { ...props.rows[0]!.data, description: 'Braking' } }), 5,
      );
    },
  );

  it('keeps ratings, nested actions and audit history out of generic editing', () => {
    const props = inspector('fmea_ratings');
    const single = { ...props, rows: props.rows.slice(0, 1) };
    const { rerender } = render(<CategorizedInspector {...single} activeTab="Safety" />);
    expect(screen.getByRole('note')).toHaveTextContent('Safety → FMEA Actions');
    expect(screen.queryByLabelText('Revert object')).toBeNull();
    const severity = screen.getByLabelText('Severity');
    expect(severity).toHaveAttribute('readonly');
    fireEvent.blur(severity, { target: { value: '9' } });
    rerender(<CategorizedInspector {...single} />);
    expect(screen.getByTitle('Remove item')).toBeDisabled();
    expect(screen.queryByText(/History|Unknown field/)).not.toBeInTheDocument();
    expect(props.onAutoCommit).not.toHaveBeenCalled();
    rerender(<CategorizedInspector {...props} activeTab="Safety" />);
    expect(screen.getByLabelText('Severity')).toHaveAttribute('readonly');
  });

  it('allows a new unscored rating to be created by failure mode ID', () => {
    const { project } = inspector('fmea_ratings');
    const change = vi.fn();
    const draft = newRow(project, 'fmea_ratings');
    const { container } = render(<Fields project={project} draft={draft} change={change} />);
    expect(screen.getByRole('note')).toHaveTextContent('Safety → FMEA Actions');
    expect(container.querySelectorAll('[data-field]')).toHaveLength(1);
    fireEvent.change(container.querySelector('[data-field="failure_mode_id"] input')!, {
      target: { value: 'fm:brake' },
    });
    expect(change).toHaveBeenCalledWith({ ...draft, data: { failure_mode_id: 'fm:brake' } });
  });

  it('lets a saved draft recover a missing failure mode ID without unlocking scoring', () => {
    const props = inspector('fmea_ratings');
    const draft = { ...props.rows[0]!, id: '@draft:ratings:0', data: {} };
    const { rerender } = render(<CategorizedInspector {...props} rows={[draft]} activeTab="Safety" />);
    const id = screen.getByLabelText('Failure Mode ID');
    expect(id).not.toHaveAttribute('readonly');
    expect(screen.getByLabelText('Severity')).toHaveAttribute('readonly');
    fireEvent.change(id, { target: { value: 'fm:brake' } });
    fireEvent.blur(id);
    expect(props.onAutoCommit).toHaveBeenCalledWith({ ...draft, data: { failure_mode_id: 'fm:brake' } }, 5);
    rerender(<CategorizedInspector {...props} rows={[draft]} activeTab="Safety" readOnly />);
    expect(screen.getByLabelText('Failure Mode ID')).toHaveAttribute('readonly');
  });

  it('preserves legacy requirement batch updates and direct FMEA scores', () => {
    const legacy = inspector('requirements', '1.3');
    const { rerender } = render(<CategorizedInspector {...legacy} />);
    const description = screen.getByLabelText('Description');
    fireEvent.change(description, { target: { value: 'Braking' } });
    fireEvent.blur(description);
    expect(legacy.onBatchCommit).toHaveBeenCalledOnce();
    const ratings = inspector('fmea_ratings', '1.3');
    rerender(<CategorizedInspector {...ratings} rows={ratings.rows.slice(0, 1)} activeTab="Safety" />);
    expect(screen.getByLabelText('Severity')).not.toHaveAttribute('readonly');
    expect(screen.queryByRole('note')).not.toBeInTheDocument();
  });
});
