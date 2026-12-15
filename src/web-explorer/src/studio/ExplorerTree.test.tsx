import { useState } from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ExplorerTree } from './ExplorerTree';
import type { Row } from './model';

const rows: Row[] = [
  { id: '@project', kind: 'project', file: 'arction.yaml', data: {} },
  { id: 'sig:ambient_01', kind: 'signals', file: 'interfaces/pdus_frames/body/sensors.yaml',
    data: { name: 'Ambient', title: 'Brightness input' } },
  { id: 'sig:other', kind: 'signals', file: 'interfaces/pdus_frames/body/sensors.yaml',
    data: { name: 'Other signal' } },
];
const files = ['arction.yaml', 'interfaces/pdus_frames/body/sensors.yaml', 'requirements/empty.yaml'];
const findButton = (name: string) => screen.getByRole('button', { name });

function Harness({ selected = '', onPick = () => {} }: { selected?: string; onPick?: (id: string) => void }) {
  const [query, setQuery] = useState('');
  return <ExplorerTree files={files} rows={rows} dirty={['arction.yaml', files[1]!]} selected={selected}
    query={query} onQueryChange={setQuery} onPick={onPick} />;
}

describe('Explorer tree', () => {
  it('discloses logical domains, real nested folders, files and objects; retains empty files', () => {
    render(<Harness />);
    expect(findButton('Project settings')).toBeVisible();
    const category = findButton('Communication interfaces');
    expect(category).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(category);
    fireEvent.click(findButton('pdus_frames'));
    fireEvent.click(findButton('body'));
    fireEvent.click(findButton('sensors.yaml'));
    expect(findButton('Ambient')).toBeVisible();
    expect(findButton('sensors.yaml')).toHaveAccessibleDescription('Unsaved changes');
    fireEvent.click(findButton('Collapse all'));
    expect(findButton('Communication interfaces')).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('button', {name:'Ambient'})).not.toBeInTheDocument();
    fireEvent.click(findButton('Expand all'));
    expect(findButton('empty.yaml')).toBeVisible();
    expect(screen.getByText('No objects')).toBeVisible();
  });

  it('includes search ancestors across title, ID and file paths without losing prior expansion', () => {
    render(<Harness />);
    fireEvent.click(findButton('Requirements'));
    const search = screen.getByRole('textbox', { name: 'Search' });
    fireEvent.change(search, { target: { value: 'brightness ambient_01' } });
    expect(findButton('Communication interfaces')).toHaveAttribute('aria-expanded', 'true');
    expect(findButton('sensors.yaml')).toBeVisible();
    expect(findButton('Ambient')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Other signal' })).not.toBeInTheDocument();
    fireEvent.change(search, { target: { value: 'interfaces/pdus_frames/body/sensors.yaml' } });
    expect(findButton('Other signal')).toBeVisible();
    fireEvent.click(findButton('Collapse all'));
    expect(findButton('Communication interfaces')).toHaveAttribute('aria-expanded', 'false');
    fireEvent.change(search, { target: { value: 'not present' } });
    expect(screen.getByRole('status')).toHaveTextContent('No matching sources or objects.');
    fireEvent.change(search, { target: { value: '' } });
    expect(findButton('Requirements')).toHaveAttribute('aria-expanded', 'true');
    expect(findButton('Communication interfaces')).toHaveAttribute('aria-expanded', 'false');
  });

  it('reveals a newly selected path but still allows folding it', () => {
    const onPick = vi.fn();
    const { rerender } = render(<Harness selected="sig:ambient_01" onPick={onPick} />);
    const region = screen.getByRole('region', {name:'Project sources'});
    expect(within(region).getByRole('button', {name:'Ambient'})).toHaveAttribute('aria-current', 'true');
    fireEvent.click(findButton('Collapse all'));
    rerender(<Harness selected="sig:ambient_01" onPick={onPick} />);
    expect(findButton('Communication interfaces')).toHaveAttribute('aria-expanded','false');
    rerender(<Harness selected="sig:other" onPick={onPick} />);
    expect(findButton('Other signal')).toHaveAttribute('aria-current','true');
    fireEvent.click(findButton('Other signal'));
    expect(onPick).toHaveBeenLastCalledWith('sig:other');
  });
});
