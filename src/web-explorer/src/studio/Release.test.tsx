import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Release } from './Design';
import { ReleaseIntegrity } from './ReleaseIntegrity';
import type { Issue } from './model';

const warning: Issue = {
  code: 'DRC-NET-003', id: 'sig:temp', message: 'No producing component',
  severity: 'WARNING', file: 'interfaces/analog.yaml', line: 3, allocations: ['alloc:sample'],
};
const blocker: Issue = {
  code: 'RELEASE-PHYSICAL-NETWORK', message: 'Review the stage', id: 'bus:main',
  severity: 'ERROR', field: 'modeling_stage',
};

function setup(issues: Issue[], release_blockers: Issue[] = []) {
  const close = vi.fn();
  const publish = vi.fn();
  const onIssue = vi.fn();
  const project = { active: { core: [], insight: [] }, issues, release_blockers };
  render(<Release {...{ close, publish, project, onIssue }} />);
  return { close, publish, onIssue, release: screen.getByRole('button', { name: 'Choose folder and release' }) };
}

it('groups identical diagnostics with source, variants and related allocation links', async () => {
  const { close, onIssue, release } = setup([
    { ...warning, variant: 'core' }, { ...warning, variant: 'insight' },
    { ...warning, id: 'sig:other', variant: 'core', line: 8, allocations: [] },
  ]);
  const list = screen.getByRole('list', { name: 'Design findings' });
  expect(within(list).getAllByRole('listitem')).toHaveLength(2);
  expect(screen.getByText('core, insight')).toBeVisible();
  expect(screen.getByText(/analog.yaml:3/)).toBeVisible();
  expect(release).toBeEnabled();
  await userEvent.click(screen.getByRole('button', { name: /I\/O allocation/ }));
  expect(close).toHaveBeenCalledOnce();
  expect(onIssue).toHaveBeenCalledWith(expect.objectContaining({ id: 'alloc:sample', field: 'channel' }));
});

it('excludes unselected failures, including a variant without a compiled graph', async () => {
  const { publish, release } = setup([
    { ...warning, variant: 'core' }, { ...warning, variant: 'insight' },
    { ...warning, variant: 'broken', severity: 'ERROR', message: 'Invalid deployment' },
  ], [{ ...blocker, variant: 'broken' }]);
  expect(release).toBeDisabled();
  await userEvent.click(screen.getByLabelText('broken'));
  expect(screen.queryByText('Invalid deployment')).toBeNull();
  expect(screen.queryByText(blocker.message)).toBeNull();
  await userEvent.click(screen.getByLabelText('insight'));
  expect(screen.queryByText('core, insight')).toBeNull();
  await userEvent.click(release);
  expect(publish).toHaveBeenCalledWith(['core']);
  await userEvent.click(screen.getByLabelText('core'));
  expect(release).toBeDisabled();
});

it('keeps global errors when changing selection', async () => {
  const { release } = setup([{ ...warning, severity: 'ERROR' }]);
  await userEvent.click(screen.getByLabelText('core'));
  expect(screen.getByText('Project-wide')).toBeVisible();
  expect(release).toBeDisabled();
});

it('does not present a clean issue list as release approval', async () => {
  const { release, onIssue } = setup([], [blocker]);
  expect(release).toBeDisabled();
  await userEvent.click(screen.getByRole('button', { name: /Review the stage/ }));
  expect(onIssue).toHaveBeenCalledWith(blocker);
});

it('verifies on demand and clears stale success on retry and transport failure', async () => {
  const verify = vi.fn().mockResolvedValueOnce({ status: 'passed', variants: [] })
    .mockRejectedValueOnce(new Error('Engine unavailable'))
    .mockResolvedValueOnce({ status: 'failed', variants: [
      { name: 'core', status: 'failed', files: [{ path: 'graph.json', status: 'missing' }] },
    ] });
  render(<ReleaseIntegrity path="test-release" verify={verify} />);
  expect(screen.getByRole('status')).toHaveTextContent('Not verified');
  expect(verify).not.toHaveBeenCalled();
  await userEvent.click(screen.getByText('Verify integrity'));
  expect(screen.getByRole('status')).toHaveTextContent('Integrity verified');
  await userEvent.click(screen.getByText('Verify again'));
  expect(screen.getByRole('status')).toHaveTextContent('Verification incomplete');
  expect(screen.getByRole('alert')).toHaveTextContent('Engine unavailable');
  await userEvent.click(screen.getByText('Verify again'));
  expect(screen.getByRole('status')).toHaveTextContent('Integrity check failed');
  expect(screen.getByText('missing')).toBeVisible();
  expect(screen.queryByText('Engine unavailable')).toBeNull();
});
