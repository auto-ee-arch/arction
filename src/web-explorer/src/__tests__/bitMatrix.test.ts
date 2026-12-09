import fs from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { buildFrameBitGrid, FrameBitMatrix } from '../components/FrameBitMatrix';
import type { FrameLayout, GraphPayload } from '../types/graph';

function loadFlagship(): GraphPayload {
  const fullPath = path.resolve(
    __dirname,
    '../../public/data/auto_headlight_poc/main/flagship_ev.json',
  );
  return JSON.parse(fs.readFileSync(fullPath, 'utf-8')) as GraphPayload;
}

function buildCanFd64Fixture(): FrameLayout {
  // 64-byte CAN-FD frame fixture combining E2E CRC/CNT, Intel multi-byte, and Motorola sawtooth signals.
  // Motorola sawtooth 12-bit signal starting at bit 19 (Byte 2, bit 3):
  //   Byte 2: bits 3, 2, 1, 0 -> bitIndex 19, 18, 17, 16
  //   Byte 3: bits 7..0       -> bitIndex 31, 30, 29, 28, 27, 26, 25, 24
  const motorolaBits = [19, 18, 17, 16, 31, 30, 29, 28, 27, 26, 25, 24];
  // Intel 16-bit signal starting at bit 504 (Byte 63, bit 0) -> wait: 16-bit spanning Byte 62..63:
  //   start_bit 496 (Byte 62, bit 0) -> bitIndex 496..511
  const intelBits = Array.from({ length: 16 }, (_, i) => 496 + i);

  return {
    id: 'frm:eth_can_gw.adas_fd_64_fixture',
    name: 'AdasFd64Fixture',
    description: '64-byte CAN-FD test fixture',
    bus_type: 'CAN_FD',
    can_id: 0x3f0,
    can_id_hex: '0x3F0',
    is_extended: false,
    is_fd: true,
    dlc: 64,
    send_type: 'CYCLIC',
    cycle_time_ms: 10,
    min_debounce_ms: null,
    effective_period_ms: 10,
    asil: 'ASIL_C',
    req_refs: ['REQ-FD-64-001'],
    e2e_protection: {
      profile: 'PROFILE_05',
      data_id: 900,
      crc_signal_ref: 'sig:test.fd64_crc',
      counter_signal_ref: 'sig:test.fd64_cnt',
    },
    bindings: [],
    bit_layout: {
      dlc: 64,
      total_bits: 512,
      signals: [
        {
          signal_ref: 'sig:test.fd64_crc',
          name: 'Fd64_CRC',
          datatype: 'uint8',
          bit_length: 8,
          start_bit: 7,
          byte_order: 'motorola',
          occupied_bits: [7, 6, 5, 4, 3, 2, 1, 0],
          byte_cells: [7, 6, 5, 4, 3, 2, 1, 0].map((b) => ({ byte: 0, bit: b })),
          is_e2e_crc: true,
          is_e2e_counter: false,
          asil: 'ASIL_C',
          e2e_profile: 'PROFILE_05',
          scale: 1,
          offset: 0,
          min: 0,
          max: 255,
          unit: '',
          values: {},
        },
        {
          signal_ref: 'sig:test.fd64_cnt',
          name: 'Fd64_CNT',
          datatype: 'uint8',
          bit_length: 4,
          start_bit: 15,
          byte_order: 'motorola',
          occupied_bits: [15, 14, 13, 12],
          byte_cells: [7, 6, 5, 4].map((b) => ({ byte: 1, bit: b })),
          is_e2e_crc: false,
          is_e2e_counter: true,
          asil: 'ASIL_C',
          e2e_profile: 'PROFILE_05',
          scale: 1,
          offset: 0,
          min: 0,
          max: 15,
          unit: '',
          values: {},
        },
        {
          signal_ref: 'sig:test.fd64_moto_sawtooth',
          name: 'Fd64_MotoSawtooth',
          datatype: 'uint16',
          bit_length: 12,
          start_bit: 19,
          byte_order: 'motorola',
          occupied_bits: motorolaBits,
          byte_cells: motorolaBits.map((bitIdx) => ({
            byte: Math.floor(bitIdx / 8),
            bit: bitIdx % 8,
          })),
          is_e2e_crc: false,
          is_e2e_counter: false,
          asil: 'ASIL_C',
          e2e_profile: 'NONE',
          scale: 1,
          offset: 0,
          min: 0,
          max: 4095,
          unit: 'mm',
          values: {},
        },
        {
          signal_ref: 'sig:test.fd64_intel_tail',
          name: 'Fd64_IntelTail',
          datatype: 'uint16',
          bit_length: 16,
          start_bit: 496,
          byte_order: 'intel',
          occupied_bits: intelBits,
          byte_cells: intelBits.map((bitIdx) => ({
            byte: Math.floor(bitIdx / 8),
            bit: bitIdx % 8,
          })),
          is_e2e_crc: false,
          is_e2e_counter: false,
          asil: 'QM',
          e2e_profile: 'NONE',
          scale: 0.1,
          offset: 0,
          min: 0,
          max: 6553.5,
          unit: 'deg',
          values: {},
        },
      ],
    },
  };
}

describe('FrameBitMatrix & buildFrameBitGrid', () => {
  const payload = loadFlagship();
  const lightingCmd = payload.viewpoints.network.frames.find(
    (f) => f.id === 'frm:front_can.lighting_cmd_01',
  );
  const sensorCluster = payload.viewpoints.network.frames.find(
    (f) => f.id === 'frm:front_can.sensor_cluster_01',
  );

  it('builds accurate Bit 7..Bit 0 grid for frm:front_can.lighting_cmd_01 (Motorola + E2E + multi-byte MatrixZoneMask)', () => {
    expect(lightingCmd).toBeDefined();
    const grid = buildFrameBitGrid(lightingCmd!);

    expect(grid.dlc).toBe(8);
    expect(grid.totalBits).toBe(64);
    expect(grid.rows).toHaveLength(8);
    expect(grid.overlaps).toEqual([]);

    // Columns are always Bit 7 .. Bit 0
    expect(grid.rows[0]!.cells.map((c) => c.bit)).toEqual([7, 6, 5, 4, 3, 2, 1, 0]);

    // Byte 0: E2E CRC (bits 7..0)
    expect(grid.rows[0]!.cells.every((c) => c.signal?.is_e2e_crc)).toBe(true);
    expect(
      grid.rows[0]!.cells.every((c) => c.signal?.signal_ref === 'sig:body.lighting_cmd_01_crc'),
    ).toBe(true);

    // Byte 1: bits 7..4 E2E Counter, bits 3..0 HeadlightBeamCmd
    for (let i = 0; i < 4; i++) {
      expect(grid.rows[1]!.cells[i]!.signal?.is_e2e_counter).toBe(true);
      expect(grid.rows[1]!.cells[i]!.signal?.signal_ref).toBe('sig:body.lighting_cmd_01_cnt');
    }
    for (let i = 4; i < 8; i++) {
      expect(grid.rows[1]!.cells[i]!.signal?.signal_ref).toBe('sig:body.headlight_beam_cmd');
    }

    // Bytes 2 & 3: 16-bit MatrixZoneMask
    for (const byteIdx of [2, 3]) {
      expect(
        grid.rows[byteIdx]!.cells.every(
          (c) => c.signal?.signal_ref === 'sig:body.matrix_zone_mask',
        ),
      ).toBe(true);
    }

    // Bytes 4..7 empty
    for (const byteIdx of [4, 5, 6, 7]) {
      expect(grid.rows[byteIdx]!.cells.every((c) => c.signal === null)).toBe(true);
    }
  });

  it('places Vector sawtooth Motorola and Intel signals accurately in frm:front_can.sensor_cluster_01', () => {
    expect(sensorCluster).toBeDefined();
    const grid = buildFrameBitGrid(sensorCluster!);

    expect(grid.dlc).toBe(16);
    expect(grid.totalBits).toBe(128);
    expect(grid.rows).toHaveLength(16);
    expect(grid.overlaps).toEqual([]);

    // Sawtooth Motorola AmbientLightLux (start_bit=11, len=12):
    // Byte 1 bits 3..0 (cells index 4..7) AND Byte 2 bits 7..0 (cells index 0..7)
    for (let i = 4; i < 8; i++) {
      expect(grid.rows[1]!.cells[i]!.signal?.signal_ref).toBe('sig:body.ambient_light_lux');
    }
    for (let i = 0; i < 8; i++) {
      expect(grid.rows[2]!.cells[i]!.signal?.signal_ref).toBe('sig:body.ambient_light_lux');
    }

    // Intel AmbientLightValid (start_bit=24, len=1): Byte 3 bit 0 (cell index 7)
    const byte3Bit0 = grid.rows[3]!.cells[7]!;
    expect(byte3Bit0.bit).toBe(0);
    expect(byte3Bit0.bitIndex).toBe(24);
    expect(byte3Bit0.signal?.signal_ref).toBe('sig:body.ambient_light_valid');
    expect(byte3Bit0.signal?.byte_order).toBe('intel');
  });

  it('builds a 64-byte CAN-FD grid (512 bits) with Intel and sawtooth Motorola signals and detects overlaps', () => {
    const fd64 = buildCanFd64Fixture();
    const grid = buildFrameBitGrid(fd64);

    expect(grid.dlc).toBe(64);
    expect(grid.totalBits).toBe(512);
    expect(grid.rows).toHaveLength(64);
    expect(grid.overlaps).toEqual([]);

    // Sawtooth Motorola spans Byte 2 (bits 3..0) -> Byte 3 (bits 7..0)
    expect(grid.rows[2]!.cells[3]!.signal).toBeNull();
    for (let i = 4; i < 8; i++) {
      expect(grid.rows[2]!.cells[i]!.signal?.signal_ref).toBe('sig:test.fd64_moto_sawtooth');
    }
    for (let i = 0; i < 8; i++) {
      expect(grid.rows[3]!.cells[i]!.signal?.signal_ref).toBe('sig:test.fd64_moto_sawtooth');
    }

    // Intel 16-bit signal occupies Bytes 62 and 63 completely
    expect(
      grid.rows[62]!.cells.every((c) => c.signal?.signal_ref === 'sig:test.fd64_intel_tail'),
    ).toBe(true);
    expect(
      grid.rows[63]!.cells.every((c) => c.signal?.signal_ref === 'sig:test.fd64_intel_tail'),
    ).toBe(true);

    // Overlap detection check
    const overlappingFrame = structuredClone(fd64);
    overlappingFrame.bit_layout.signals[3]!.occupied_bits.push(7);
    const overlapGrid = buildFrameBitGrid(overlappingFrame);
    expect(overlapGrid.overlaps).toEqual([7]);
  });

  it('renders <FrameBitMatrix /> with Bit 7..0 headers, E2E CRC/CNT badges, multi-byte spans, and 64-byte CAN-FD fixture', () => {
    const fd64 = buildCanFd64Fixture();
    const onSelectEntity = vi.fn();

    render(
      createElement(FrameBitMatrix, {
        frames: [lightingCmd!, sensorCluster!, fd64],
        selectedBusId: null,
        onSelectEntity,
      }),
    );

    // Default selected frame is LightingCmd_01
    expect(screen.getByText(/DLC 8B \(64b\)/)).toBeInTheDocument();

    // Verify Bit 7 .. Bit 0 column headers in order
    const tables = screen.getAllByRole('table');
    const bitTable = tables[0]!;
    const headers = within(bitTable).getAllByRole('columnheader').map((th) => th.textContent);
    expect(headers).toEqual([
      'Byte',
      'Bit 7',
      'Bit 6',
      'Bit 5',
      'Bit 4',
      'Bit 3',
      'Bit 2',
      'Bit 1',
      'Bit 0',
    ]);

    // E2E CRC and CNT cell badges rendered (8 CRC cells + 4 CNT cells)
    expect(within(bitTable).getAllByText('CRC')).toHaveLength(8);
    expect(within(bitTable).getAllByText('CNT')).toHaveLength(4);
    expect(screen.getByText('E2E CRC')).toBeInTheDocument();
    expect(screen.getByText('E2E Counter')).toBeInTheDocument();

    // Multi-byte MatrixZoneMask occupies 16 cells across B2 and B3
    expect(within(bitTable).getAllByText('MatrixZoneMask')).toHaveLength(16);

    // Switch to SensorCluster_01 (16-byte frame with Intel + sawtooth Motorola)
    fireEvent.click(screen.getByRole('button', { name: /SensorCluster_01/i }));
    expect(screen.getByText(/DLC 16B \(128b\)/)).toBeInTheDocument();
    expect(within(screen.getAllByRole('table')[0]!).getAllByText('AmbientLightLux')).toHaveLength(
      12,
    );
    expect(within(screen.getAllByRole('table')[0]!).getAllByText('AmbientLightValid')).toHaveLength(
      1,
    );

    // Switch to 64-byte CAN-FD fixture
    fireEvent.click(screen.getByRole('button', { name: /AdasFd64Fixture/i }));
    expect(screen.getByText(/DLC 64B \(512b\)/)).toBeInTheDocument();

    const fdTable = screen.getAllByRole('table')[0]!;
    expect(within(fdTable).getByText('B0')).toBeInTheDocument();
    expect(within(fdTable).getByText('B63')).toBeInTheDocument();
    expect(within(fdTable).getAllByText('Fd64_MotoSawtooth')).toHaveLength(12);
    expect(within(fdTable).getAllByText('Fd64_IntelTail')).toHaveLength(16);

    // Clicking a signal cell invokes onSelectEntity with the signal_ref
    fireEvent.click(within(fdTable).getAllByText('Fd64_IntelTail')[0]!);
    expect(onSelectEntity).toHaveBeenCalledWith('sig:test.fd64_intel_tail');
  });
});
