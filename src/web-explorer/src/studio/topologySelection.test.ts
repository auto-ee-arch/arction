import { expect, test } from 'vitest';
import type { Draft } from './model';
import { topologySelection } from './topologySelection';

const rows: Draft[] = [
  { id: '', kind: 'ecus', file: 'topology/ecus.yaml', data: { id: 'ecu:a' } },
  { id: '', kind: 'ecus', file: 'topology/ecus.yaml', data: { id: 'ecu:b' } },
  {
    id: '', kind: 'ethernet_links', file: 'topology/ethernet_links.yaml',
    data: { id: 'link:standby', a: { ecu_ref: 'ecu:a' }, b: { ecu_ref: 'ecu:b' } },
  },
  {
    id: '', kind: 'networks', file: 'topology/networks.yaml',
    data: { id: 'bus:net', nodes: ['ecu:a', 'ecu:b'], standby_link_refs: ['link:standby'] },
  },
];

test('bulk preview defaults to including every row', () => {
  expect(topologySelection(rows, new Set())).toEqual({ included: rows, conflicts: [] });
});

test('selected rows identify excluded host, member and standby dependencies', () => {
  expect(topologySelection(rows, new Set(['ecu:a'])).conflicts).toEqual([
    'link:standby needs excluded object ecu:a.',
    'bus:net needs excluded object ecu:a.',
  ]);
  expect(topologySelection(rows, new Set(['link:standby'])).conflicts).toEqual([
    'bus:net needs excluded object link:standby.',
  ]);
  expect(topologySelection(rows, new Set(['link:standby', 'bus:net'])).conflicts).toEqual([]);
});
