import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { VariantsPanel, payloadFromValidateAll } from '../components/VariantsPanel';
import type { ValidateAllResult } from '../types/variants14';
import type { State } from './model';
import { VariantsView } from './VariantsView';

const low = { id: 'low', name: 'Low trim', extends: null };
const high = { id: 'high', name: 'High trim', extends: 'low' };
const verification: ValidateAllResult = {
  status: 'error', variant_count: 2, global_errors: [],
  tree: { roots: [{ ...low, depth: 0, children: [{ ...high, depth: 1, children: [] }] }], unresolved: [] },
  features: [{ id: 'hud', type: 'bool', default: false }],
  constraints: [{ id: 'fcon:display', kind: 'custom_expr', when: 'hud', reason: 'Enable the display' }],
  variants: [low, high].map((v, i) => ({
    ...v, lineage: i ? ['high','low'] : ['low'],
    features: [{ id: 'hud', value: !!i, source: i ? 'overridden' : 'default' }],
    constraints: [{ constraint: 'fcon:display', kind: 'custom_expr', variant: v.id,
      status: i ? 'satisfied' : 'violated', values: { hud: !!i }, reason: 'Enable the display',
      message: i ? 'OK' : 'Missing display' }],
    constraint_violations: i ? 0 : 1, trim_issues: [], errors: i ? 0 : 1, warnings: 0,
    status: i ? 'passed' : 'error', key_findings: i ? [] : [
      { id: 'fcon:display', code: 'DRC-VAR-001', severity: 'ERROR', message: 'Missing display' },
    ],
  })),
};
const payload = payloadFromValidateAll(verification);
function mount(schema = '1.4', readOnly = false) {
  const project = { rows: [{ data: { schema_version: schema } }], active: { low: [] }, version: 3 } as unknown as State;
  const onApplied = vi.fn();
  const onIssue = vi.fn();
  const request = vi.fn(async (method: string, params?: any) => {
    switch (method) {
      case 'project.getGraph': return { graph: { variants: payload } };
      case 'variants.validateAll': return verification;
      case 'variants.upsertConstraintPreview':
        return { valid: true, mode: 'create', constraint: params.constraint, results: [], violations: 0 };
      case 'variants.createDerivedPreview': return { valid: true, resolved_features: [], constraint_results: [] };
      case 'variants.compare': return { base: 'low', target: 'high',
        features: [{ id: 'hud', base: false, target: true }], entities: {},
        chains: { base_count: 43, target_count: 44, added: ['fc:hud'], removed: [], modified: [] },
        summary: { added: 1, removed: 0, modified: 0 } };
      default: return { state: { version: 4 } };
    }
  });
  render(<VariantsView project={project} previewVariant="low" readOnly={readOnly}
    onIssue={onIssue} onApplied={onApplied} onSelect={vi.fn()} request={request} catalog={<div>Catalog view</div>} />);
  return { request, onApplied, onIssue };
}

const tab = (name: string) => fireEvent.click(screen.getByRole('tab', { name }));
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const set = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

describe('Variant views (ADR 0043)', () => {
  it('presents the read-only matrix, inheritance and exact constraint reason', () => {
    const select = vi.fn();
    render(<VariantsPanel payload={payload} onSelectVariant={select} />);
    fireEvent.click(within(screen.getByLabelText('Variant inheritance')).getByText('High trim'));
    expect(select).toHaveBeenCalledWith('high');
    expect(payload.summary.violations).toBe(1);
    tab('Constraints (1)');
    expect(screen.getByText('Enable the display')).toBeVisible();
    expect(screen.queryByText('New constraint')).toBeNull();
    tab('Trim consistency (0)');
  });
  it('requires a new preview after changes and submits the reviewed constraint', async () => {
    const { request, onApplied } = mount();
    await screen.findByText('Inheritance');
    tab('Constraints');
    click('New constraint');
    set('ID', 'fcon:camera');
    set('When', 'hud');
    set('Target', 'adas');
    set('Reason', 'Share the camera');
    click('Preview');
    await screen.findByText(/Preview: creates/);
    set('Reason', 'Use ADAS input');
    expect(screen.getByRole('button', { name: 'Apply' })).toBeDisabled();
    click('Preview');
    await screen.findByText(/Preview: creates/);
    click('Apply');
    await waitFor(() => expect(onApplied).toHaveBeenCalled());
    expect(request).toHaveBeenCalledWith('variants.upsertConstraint', {
      constraint: { id: 'fcon:camera', kind: 'requires', when: 'hud', target: 'adas', reason: 'Use ADAS input' },
    });
  });
  it('preserves explicit false overrides, applies once, and keeps the catalog accessible', async () => {
    const { request, onApplied } = mount();
    await screen.findByText('Inheritance');
    click('Derived variant');
    set('Extends', 'high');
    set('ID', 'fleet');
    set('hud', 'false');
    click('Preview');
    await screen.findByText(/Preview: creates/);
    click('Create variant');
    await waitFor(() => expect(onApplied).toHaveBeenCalledTimes(1));
    expect(request).toHaveBeenCalledWith('variants.createDerived', {
      id: 'fleet', name: 'fleet', extends: 'high', overrides: { hud: false },
    });
    tab('Catalog');
    expect(screen.getByText('Catalog view')).toBeVisible();
  });
  it('validates independently, navigates to a finding and compares chain counts', async () => {
    const { request, onIssue } = mount();
    await screen.findByText('Inheritance');
    click('Validate all');
    fireEvent.click(await screen.findByTestId('validate-row-low'));
    click('fcon:display');
    expect(onIssue).toHaveBeenCalledWith(expect.objectContaining({ code: 'DRC-VAR-001', variant: 'low' }));
    tab('Compare');
    click('Compare');
    await screen.findByText(/44 chains/);
    expect(screen.getByText(/43 chains/)).toBeVisible();
    expect(request).toHaveBeenCalledWith('variants.compare', { base: 'low', target: 'high' });
    set('Target', 'low');
    expect(screen.queryByText(/44 chains/)).toBeNull();
  });
  it.each([['1.3', false], ['1.4', true]] as const)('protects legacy schemas and read-only previews (%s)', async (schema, ro) => {
    mount(schema, ro);
    await screen.findByText('Inheritance');
    expect(screen.getByRole('button', { name: 'Derived variant' })).toBeDisabled();
    tab('Constraints');
    expect(screen.getByRole('button', { name: 'New constraint' })).toBeDisabled();
  });
});
