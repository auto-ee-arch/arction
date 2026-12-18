import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { CategorizedInspector, INSPECTOR_TABS, type InspectorTab } from './CategorizedInspector';
import { CommandPalette } from './CommandPalette';
import { validateFieldInput } from './fieldValidation';
import { DEFAULT_SHORTCUTS, detectShortcutConflicts } from './shortcuts';
import type { Row, State } from './model';

function makeProject(rows: Row[]): State {
  return {
    root: '/tmp/demo',
    version: 1,
    analyzed_revision: 1,
    validation_status: 'fresh',
    read_only: false,
    files: ['arction.yaml', 'topology/ecus.yaml', 'topology/buses.yaml', 'deployment/io.yaml'],
    dirty: ['topology/ecus.yaml'],
    undo: true,
    redo: false,
    issues: [],
    active: { default: rows.map((r) => r.id) },
    layers: {
      ecus: 'topology',
      networks: 'topology',
      io_allocations: 'deployment',
      signals: 'interfaces',
    },
    schemas: {
      project: { type: 'object', properties: { schema_version: { type: 'string' } } },
      topology: {
        type: 'object',
        properties: {
          ecus: {
            items: {
              type: 'object',
              required: ['id', 'name'],
              properties: {
                id: { type: 'string' },
                name: { type: 'string' },
                ecu_type: { type: 'string', enum: ['CENTRAL_COMPUTE', 'DOMAIN', 'ZONAL', 'ACTUATOR'] },
                asil_capability: { type: 'string', enum: ['QM', 'ASIL_A', 'ASIL_B', 'ASIL_C', 'ASIL_D'] },
                os_platform: { type: 'string', enum: ['AUTOSAR_CP', 'AUTOSAR_AP', 'LINUX'] },
                ip_address: { type: 'string' },
                description: { type: 'string' },
              },
            },
          },
          networks: {
            items: {
              type: 'object',
              required: ['id', 'name', 'bitrate_kbps'],
              properties: {
                id: { type: 'string' },
                name: { type: 'string' },
                bus_type: { type: 'string', enum: ['CAN', 'CAN_FD', 'LIN', 'AUTOMOTIVE_ETHERNET'] },
                bitrate_kbps: { type: 'integer', minimum: 1 },
              },
            },
          },
        },
      },
      deployment: {
        type: 'object',
        properties: {
          io_allocations: {
            items: {
              type: 'object',
              required: ['id', 'channel'],
              properties: {
                id: { type: 'string' },
                channel: { type: 'string' },
              },
            },
          },
        },
      },
    },
    rows: [
      { id: '@project', kind: 'project', file: 'arction.yaml', data: { project_name: 'Demo', schema_version: '1.2' } },
      ...rows,
    ],
  };
}

describe('Phase C: CategorizedInspector, Auto-Apply, Multi-Select, and Field Validation', () => {
  it('UX03-AC1 & UX04-AC1: renders 8 tabs, auto-commits on blur with no Apply button, preserves active tab', async () => {
    const ecu1: Row = {
      id: 'ecu:adas',
      kind: 'ecus',
      file: 'topology/ecus.yaml',
      data: { id: 'ecu:adas', name: 'ADAS', ecu_type: 'DOMAIN', asil_capability: 'ASIL_D', ip_address: '10.0.1.1' },
    };
    const ecu2: Row = {
      id: 'ecu:esc',
      kind: 'ecus',
      file: 'topology/ecus.yaml',
      data: { id: 'ecu:esc', name: 'ESC', ecu_type: 'ACTUATOR', asil_capability: 'ASIL_D', ip_address: '10.0.1.2' },
    };
    const project = makeProject([ecu1, ecu2]);
    const onAutoCommit = vi.fn().mockResolvedValue(undefined);
    const onBatchCommit = vi.fn().mockResolvedValue(undefined);

    function Harness() {
      const [tab, setTab] = useState<InspectorTab>('General');
      const [sel, setSel] = useState<Row>(ecu1);
      return (
        <>
          <button type="button" onClick={() => setSel(ecu2)}>SwitchECU</button>
          <CategorizedInspector
            project={project}
            rows={[sel]}
            readOnly={false}
            activeTab={tab}
            onTabChange={setTab}
            onAutoCommit={onAutoCommit}
            onBatchCommit={onBatchCommit}
          />
        </>
      );
    }

    render(<Harness />);
    // No explicit Apply button exists (UX04)
    expect(screen.queryByRole('button', { name: /^apply$/i })).toBeNull();
    // All 8 top-level domain tabs exist
    for (const tab of INSPECTOR_TABS) {
      expect(screen.getByRole('tab', { name: new RegExp('^' + tab) })).toBeTruthy();
    }

    // Reach Network tab in 1 click (UX03-AC1) and auto-commit IP change on blur
    fireEvent.click(screen.getByRole('tab', { name: /^Network/ }));
    const ipInput = screen.getByLabelText('IP Address') as HTMLInputElement;
    expect(ipInput.value).toBe('10.0.1.1');
    fireEvent.change(ipInput, { target: { value: '10.0.1.99' } });
    fireEvent.blur(ipInput);
    expect(onAutoCommit).toHaveBeenCalledTimes(1);
    expect(onAutoCommit.mock.calls[0]![0].data.ip_address).toBe('10.0.1.99');

    // Switch ECU: active Network tab is preserved (UX03-AC3)
    fireEvent.click(screen.getByText('SwitchECU'));
    expect((screen.getByLabelText('IP Address') as HTMLInputElement).value).toBe('10.0.1.2');
  });

  it('UX03-AC2: multi-selection displays Mixed values and writes ONLY modified field', () => {
    const ecu1: Row = {
      id: 'ecu:adas',
      kind: 'ecus',
      file: 'topology/ecus.yaml',
      data: { id: 'ecu:adas', name: 'ADAS', ecu_type: 'DOMAIN', asil_capability: 'ASIL_D', os_platform: 'AUTOSAR_AP' },
    };
    const ecu2: Row = {
      id: 'ecu:bcm',
      kind: 'ecus',
      file: 'topology/ecus.yaml',
      data: { id: 'ecu:bcm', name: 'BCM', ecu_type: 'ZONAL', asil_capability: 'ASIL_B', os_platform: 'AUTOSAR_CP' },
    };
    const project = makeProject([ecu1, ecu2]);
    const onBatchCommit = vi.fn().mockResolvedValue(undefined);

    render(
      <CategorizedInspector
        project={project}
        rows={[ecu1, ecu2]}
        readOnly={false}
        activeTab="Safety"
        onTabChange={() => {}}
        onAutoCommit={vi.fn()}
        onBatchCommit={onBatchCommit}
      />,
    );

    const asilSelect = screen.getByLabelText('ASIL Capability') as HTMLSelectElement;
    expect(asilSelect.value).toBe('__MIXED__');

    fireEvent.change(asilSelect, { target: { value: 'ASIL_D' } });
    expect(onBatchCommit).toHaveBeenCalledTimes(1);
    const updatedRows: Row[] = onBatchCommit.mock.calls[0]![0];
    expect(updatedRows[0]!.data.asil_capability).toBe('ASIL_D');
    expect(updatedRows[1]!.data.asil_capability).toBe('ASIL_D');
    // Untouched differing fields (name, ecu_type, os_platform) MUST remain untouched!
    expect(updatedRows[0]!.data.os_platform).toBe('AUTOSAR_AP');
    expect(updatedRows[1]!.data.os_platform).toBe('AUTOSAR_CP');
    expect(updatedRows[0]!.data.ecu_type).toBe('DOMAIN');
    expect(updatedRows[1]!.data.ecu_type).toBe('ZONAL');
  });

  it('UX04-AC2 & UX07-AC2/AC3: blocks 19.2 kbps LIN pre-submit without rounding and previews channel normalization', () => {
    const linBus: Row = {
      id: 'bus:lin_1',
      kind: 'networks',
      file: 'topology/buses.yaml',
      data: { id: 'bus:lin_1', name: 'ComfortLIN', bus_type: 'LIN', bitrate_kbps: 19 },
    };
    const project = makeProject([linBus]);
    const onAutoCommit = vi.fn().mockResolvedValue(undefined);

    render(
      <CategorizedInspector
        project={project}
        rows={[linBus]}
        readOnly={false}
        activeTab="Network"
        onTabChange={() => {}}
        onAutoCommit={onAutoCommit}
        onBatchCommit={vi.fn()}
      />,
    );

    const bitrate = screen.getByLabelText(/Bitrate Kbps/i) as HTMLInputElement;
    fireEvent.change(bitrate, { target: { value: '19.2' } });
    fireEvent.blur(bitrate);
    // Must NOT commit or silently round 19.2 -> 19!
    expect(onAutoCommit).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toContain('19.2 kbps');
    expect(bitrate.value).toBe('19.2');

    // Escape reverts invalid draft back to last valid value
    fireEvent.keyDown(bitrate, { key: 'Escape' });
    expect(bitrate.value).toBe('19');

    // UX07-AC3: invalid channel name produces instant normalization preview
    const chCheck = validateFieldInput('channel', 'AI_Temp 01', { type: 'string' }, { isChannelName: true });
    expect(chCheck.valid).toBe(false);
    expect(chCheck.normalizedPreview).toBe('ai_temp_01');
  });

  it('UX05-AC2: 30 rapid selection switches produce zero cross-writes', () => {
    const ecus: Row[] = Array.from({ length: 30 }, (_, i) => ({
      id: `ecu:n_${i}`,
      kind: 'ecus',
      file: 'topology/ecus.yaml',
      data: { id: `ecu:n_${i}`, name: `ECU_${i}` },
    }));
    const project = makeProject(ecus);
    const onAutoCommit = vi.fn().mockResolvedValue(undefined);

    const { rerender } = render(
      <CategorizedInspector
        project={project}
        rows={[ecus[0]!]}
        readOnly={false}
        activeTab="General"
        onTabChange={() => {}}
        onAutoCommit={onAutoCommit}
        onBatchCommit={vi.fn()}
      />,
    );

    for (let i = 0; i < 30; i += 1) {
      rerender(
        <CategorizedInspector
          project={project}
          rows={[ecus[i]!]}
          readOnly={false}
          activeTab="General"
          onTabChange={() => {}}
          onAutoCommit={onAutoCommit}
          onBatchCommit={vi.fn()}
        />,
      );
      expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe(`ECU_${i}`);
    }
    expect(onAutoCommit).not.toHaveBeenCalled();
  });

  it('UX06-AC1 & UX06-AC3: CommandPalette jumps by Chinese/English description and flags shortcut conflicts', () => {
    const rows: Row[] = [
      {
        id: 'ecu:esc',
        kind: 'ecus',
        file: 'topology/ecus.yaml',
        data: { id: 'ecu:esc', name: 'ESC', description: '电子稳定控制制动执行器 Brake Controller' },
      },
    ];
    const onJump = vi.fn();
    render(
      <CommandPalette
        mode="jump"
        rows={rows}
        commands={[]}
        shortcuts={DEFAULT_SHORTCUTS}
        onUpdateShortcuts={() => {}}
        onJump={onJump}
        onClose={() => {}}
      />,
    );

    const search = screen.getByLabelText(/Search objects/i);
    fireEvent.change(search, { target: { value: '制动执行器' } });
    fireEvent.click(screen.getByText('ESC'));
    expect(onJump).toHaveBeenCalledWith('ecu:esc');

    // Shortcut conflict detection
    const conflicting = DEFAULT_SHORTCUTS.map((s) =>
      s.id === 'quickJump' ? { ...s, keys: 'Ctrl+K' } : s,
    );
    const conflicts = detectShortcutConflicts(conflicting);
    expect(conflicts.length).toBe(1);
    expect(conflicts[0]!.keys).toBe('Ctrl+K');
  });
});
