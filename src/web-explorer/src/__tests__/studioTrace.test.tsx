import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { Traceability } from '../studio/Traceability';
import type { Data, Row } from '../studio/model';

const row = (id: string, kind: string, data: Data): Row => ({
  id,
  kind,
  file: 'draft.yaml',
  data: { id, ...data },
});

const rows = [
  row('req:lights', 'requirements', { title: 'Lighting' }),
  row('req:auto', 'requirements', { title: 'Automatic lights', parent_ref: 'req:lights' }),
  row('fn:control', 'functions', { name: 'Control', req_refs: ['req:auto'] }),
  row('fn:read', 'functions', {
    name: 'Read',
    parent_ref: 'fn:control',
    component_refs: ['comp:read'],
  }),
  row('comp:read', 'logical_components', {
    name: 'Sensor',
    outputs: [{ interface_ref: 'sig:lux' }],
  }),
  row('sig:lux', 'signals', { name: 'Illuminance' }),
  row('comp:decide', 'logical_components', {
    name: 'Decide',
    inputs: [{ interface_ref: 'sig:lux' }],
  }),
  row('alloc:controller', 'software_allocations', {
    component_ref: 'comp:decide',
    ecu_ref: 'ecu:front',
  }),
  row('ecu:front', 'ecus', { name: 'Front ECU' }),
];

describe('Studio draft traceability', () => {
  it('navigates through requirements, functions, ports and deployment in both directions', () => {
    const pick = vi.fn();
    render(<Traceability {...{ rows, pick }} selected="fn:read" />);
    const upstream = within(screen.getByRole('region', { name: 'Upstream' }));
    const downstream = within(screen.getByRole('region', { name: 'Downstream impact' }));
    expect(upstream.getByText('Lighting')).toBeInTheDocument();
    expect(upstream.getByText('Automatic lights')).toBeInTheDocument();
    fireEvent.click(downstream.getByText('Front ECU'));
    expect(pick).toHaveBeenCalledWith('ecu:front');
    fireEvent.click(screen.getByLabelText('Direct links only'));
    expect(downstream.queryByText('Front ECU')).toBeNull();
    expect(downstream.getByText('Sensor')).toBeInTheDocument();
    expect(upstream.getByText('Control')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Trace from'), { target: { value: 'sig:lux' } });
    expect(pick).toHaveBeenCalledWith('sig:lux');
  });

  it('traces an applied edit immediately and handles malformed or ambiguous drafts', () => {
    const pick = vi.fn();
    const props = { selected: 'fn:read', pick };
    const { rerender } = render(<Traceability rows={rows} {...props} />);
    const drafts = [
      ...rows,
      row('@draft:1', 'logical_components', { id: 'comp:read', outputs: [null] }),
      row('@draft:2', 'functions', { id: null, component_refs: {}, name: {} }),
      row('fn:other', 'functions', { name: 'Missing links', parent_ref: 'fn:missing' }),
    ];
    rerender(<Traceability rows={drafts} {...props} />);
    expect(screen.getByRole('status')).toHaveTextContent('comp:read');
    expect(screen.queryByRole('button', { name: /Front ECU/ })).toBeNull();
    rerender(<Traceability rows={drafts} pick={pick} selected="fn:other" />);
    expect(screen.getByRole('status')).toHaveTextContent('fn:missing');
  });

  it('terminates on cycles and omits the starting object from its own impact', () => {
    const cyclic = [
      row('fn:a', 'functions', { parent_ref: 'fn:b' }),
      row('fn:b', 'functions', { parent_ref: 'fn:a' }),
    ];
    render(<Traceability selected="fn:a" rows={cyclic} pick={vi.fn()} />);
    expect(screen.queryByRole('button', { name: /fn:a/ })).toBeNull();
    expect(screen.getAllByRole('button', { name: /fn:b/ })).toHaveLength(2);
  });

  it('follows feature references but never matches a quoted feature value', () => {
    const features = [
      row('auto', 'features', {}),
      row('premium', 'features', {}),
      row('trim', 'variants', { features: { auto: 'premium' } }),
      row('fn:a', 'functions', { variants: 'auto == "premium"' }),
    ];
    render(<Traceability selected="fn:a" rows={features} pick={vi.fn()} />);
    const upstream = within(screen.getByRole('region', { name: 'Upstream' }));
    expect(upstream.getByText('auto')).toBeInTheDocument();
    expect(upstream.queryByText('premium')).toBeNull();
  });

  it('explains how to start a new design', () => {
    render(<Traceability selected="@project" rows={[]} pick={vi.fn()} />);
    expect(screen.getByText(/Add a requirement/)).toBeInTheDocument();
  });
});
