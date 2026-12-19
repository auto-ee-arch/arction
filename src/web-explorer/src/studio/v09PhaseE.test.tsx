/**
 * Arction v0.9 Phase E frontend tests:
 * - Schema 1.6 & Web Explorer 2.6.0 constants & predicates (ADR 0049)
 * - ExternalChanges object-level 3-way merge adjudicator (COL01, ADR 0050)
 * - ReqifModal local ReqIF 1.2 preview/apply/export (COL03, ADR 0051)
 * - ResourceReports BOM cost summary (HW03, ADR 0052)
 * - AlternativesView Pareto Multi-Objective Optimizer (ALT03, ADR 0052)
 * - CybersecurityView OTA Orchestration + offline simulator + Web Explorer 2.6.0 parity (SEC02, ADR 0053)
 * - Release modal GitHub PR Review Summary export (COL02-GH, ADR 0049)
 */

import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ExplorerCybersecurityView } from '../components/V08ExplorerViews';
import {
  isFutureSchemaVersion,
  isNativeArchitectureSchema,
  isSchema16,
  MAX_SUPPORTED_SCHEMA_VERSION,
  WEB_EXPLORER_VERSION,
} from '../lib/schemaVersion';
import type { BomAnalysisReport, OtaAnalysisReport, ReqifPreviewReport } from '../types/v09';
import { AlternativesView } from './AlternativesView';
import { CybersecurityView } from './CybersecurityView';
import { Release } from './Design';
import { ExternalChanges, type ExternalReview } from './ExternalSyncModal';
import type { State } from './model';
import { ReqifModal } from './ReqifModal';
import { ResourceReports } from './ResourceReports';

const baseProject: State = {
  root: '/tmp/v09',
  version: 2,
  rows: [
    {
      id: '@project',
      kind: 'project',
      file: 'arction.yaml',
      data: { project_name: 'Arction v0.9 Vehicle', schema_version: '1.6' },
    },
    { id: 'ecu:gw', kind: 'ecus', file: 'topology/hw.yaml', data: { id: 'ecu:gw', name: 'Gateway' } },
    { id: 'ecu:adas', kind: 'ecus', file: 'topology/hw.yaml', data: { id: 'ecu:adas', name: 'ADAS' } },
  ],
  files: ['arction.yaml', 'topology/hw.yaml'],
  dirty: [],
  undo: false,
  redo: false,
  issues: [],
  layers: {},
  schemas: {},
  active: { default: ['ecu:gw', 'ecu:adas'] },
};

describe('Arction v0.9 Phase E: Schema 1.6 Studio & Web Explorer 2.6.0 UI', () => {
  it('exposes Schema 1.6 & Web Explorer 2.6.0 constants and version predicates', () => {
    expect(MAX_SUPPORTED_SCHEMA_VERSION).toBe('1.6');
    expect(WEB_EXPLORER_VERSION).toBe('2.6.0');
    expect(isNativeArchitectureSchema('1.6')).toBe(true);
    expect(isSchema16('1.5')).toBe(false);
    expect(isSchema16('1.6')).toBe(true);
    expect(isFutureSchemaVersion('1.6')).toBe(false);
    expect(isFutureSchemaVersion('1.7')).toBe(true);
  });

  it('ExternalChanges renders object-level 3-way merge, resolves field & ref conflicts, and cancels cleanly', () => {
    const merge = vi.fn();
    const close = vi.fn();
    const review: ExternalReview = {
      revision: 42,
      has_conflicts: true,
      affected_views: ['Physical Topology', 'Logical Network'],
      auto_merged: [
        {
          path: 'topology/hw.yaml',
          entity_id: 'ecu:gw',
          kind: 'ecus',
          action: 'merged',
          fields_from_local: ['ram_kb'],
          fields_from_disk: ['cpu_cores'],
        },
      ],
      field_conflicts: [
        {
          conflict_key: 'topology/hw.yaml::ecus::ecu:gw::name',
          path: 'topology/hw.yaml',
          entity_id: 'ecu:gw',
          kind: 'ecus',
          field_path: 'name',
          base_value: 'Gateway',
          local_value: 'Central Gateway A',
          remote_value: 'Central Gateway B',
        },
      ],
      reference_conflicts: [
        {
          conflict_key: 'ref::ecu:adas::alloc:1',
          deleted_entity_id: 'ecu:adas',
          deleted_by: 'disk',
          referencing_entity_id: 'alloc:1',
          referencing_file: 'deployment/alloc.yaml',
          reference_path: 'ecu_ref',
          message: 'ecu:adas was deleted on disk while referenced locally.',
        },
      ],
      files: [
        {
          path: 'topology/hw.yaml',
          base: 'ecus: []\n',
          studio: 'ecus: []\n',
          disk: 'ecus: []\n',
          merged: null,
          conflict: true,
        },
      ],
    };

    render(<ExternalChanges review={review} close={close} merge={merge} busy={false} error="" />);

    expect(screen.getByText(/Physical Topology/)).toBeTruthy();
    expect(screen.getByTestId('merge-auto-merged')).toBeTruthy();
    expect(screen.getByTestId('merge-field-conflicts')).toBeTruthy();
    expect(screen.getByTestId('merge-reference-conflicts')).toBeTruthy();

    const applyBtn = screen.getByRole('button', { name: 'Reload and keep edits' }) as HTMLButtonElement;
    expect(applyBtn.disabled).toBe(true);

    fireEvent.change(screen.getByLabelText('Resolve ecu:gw.name'), { target: { value: 'local' } });
    fireEvent.change(screen.getByLabelText('Resolve reference ecu:adas'), {
      target: { value: 'restore_entity' },
    });
    expect(applyBtn.disabled).toBe(false);

    fireEvent.click(applyBtn);
    expect(merge).toHaveBeenCalledTimes(1);
    const payload = merge.mock.calls[0]?.[0];
    expect(payload.field_resolutions['topology/hw.yaml::ecus::ecu:gw::name']).toBe('local');
    expect(payload.reference_resolutions['ref::ecu:adas::alloc:1']).toBe('restore_entity');

    fireEvent.click(screen.getByRole('button', { name: 'Later' }));
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('ReqifModal previews local ReqIF 1.2 XML, flags external_deleted retention, applies and exports', async () => {
    const onApplied = vi.fn();
    const previewReport: ReqifPreviewReport = {
      source_name: 'requirements.reqif',
      added: [
        {
          id: 'req:new_1',
          external_id: 'EXT-10',
          title: 'New Brake Req',
          file: 'requirements/reqs.yaml',
          parent_ref: null,
        },
      ],
      updated: [
        {
          id: 'req:existing',
          external_id: 'EXT-1',
          title: 'Existing Safety Req',
          file: 'requirements/reqs.yaml',
          changed_fields: ['title'],
          suspect_review: true,
          impacted_references: [
            { entity_id: 'fn:aeb', kind: 'functions', file: 'functional/fn.yaml', path: 'requirement_refs' },
          ],
        },
      ],
      unchanged_count: 2,
      externally_deleted: [
        {
          id: 'req:legacy_ref',
          external_id: 'EXT-99',
          title: 'Legacy Referenced Req',
          file: 'requirements/reqs.yaml',
          retained: true,
          impacted_references: [
            { entity_id: 'fn:aeb', kind: 'functions', file: 'functional/fn.yaml', path: 'requirement_refs' },
          ],
        },
      ],
      exchange_report: {
        format: 'reqif',
        version: '1.2',
        direction: 'import',
        mapped_entities: { requirements: 2 },
        unsupported_fields: [
          { source_path: 'SPEC-OBJECT/EXT-10', field: 'CUSTOM-RTF-TAG', reason: 'Unmapped attribute' },
        ],
        warnings: ['Retained req:legacy_ref with external_deleted=true'],
      },
    };

    const request = vi.fn(async (method: string) => {
      if (method === 'reqif.previewImport') return previewReport;
      if (method === 'reqif.applyImport') {
        return { state: { ...baseProject, version: 3 }, applied: { added: 1, updated: 1 } };
      }
      if (method === 'reqif.export') {
        return {
          xml: '<?xml version="1.0"?><REQ-IF/>',
          exchange_report: {
            format: 'reqif',
            version: '1.2',
            direction: 'export',
            mapped_entities: { requirements: 3 },
            unsupported_fields: [],
            warnings: [],
          },
        };
      }
      return {};
    });

    render(
      <ReqifModal
        open={true}
        readOnly={false}
        request={request}
        onApplied={onApplied}
        onClose={() => {}}
      />,
    );

    const textarea = screen.getByLabelText('ReqIF XML content');
    fireEvent.change(textarea, { target: { value: '<REQ-IF/>' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview ReqIF Import' }));

    await waitFor(() => {
      expect(screen.getByTestId('reqif-preview-summary')).toBeTruthy();
      expect(screen.getByTestId('reqif-ext-deleted')).toBeTruthy();
      expect(screen.getByText(/req:legacy_ref/)).toBeTruthy();
      expect(screen.getByText(/Suspect Review/i)).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Apply ReqIF Import' }));
    await waitFor(() => {
      expect(onApplied).toHaveBeenCalledTimes(1);
    });

    fireEvent.click(screen.getByRole('button', { name: 'Export ReqIF 1.2' }));
    await waitFor(() => {
      expect(screen.getByText(/Exported 3 requirement\(s\) to ReqIF 1\.2 XML/)).toBeTruthy();
    });
  });

  it('ResourceReports renders HW03 BOM cost summary separating known subtotal from unknown prices and deduplicating shared items', () => {
    const bom: BomAnalysisReport = {
      known_subtotal_by_currency: { USD: 145.5 },
      unknown_items: [
        {
          bom_id: 'bom:transceiver_tbd',
          name: '1000BASE-T1 PHY (TBD)',
          part_number: 'PHY-T1-TBD',
          category: 'transceiver',
          quantity: 2,
          currency: 'USD',
          referencing_entities: ['bus:eth1'],
          reason: 'unit_cost missing',
        },
      ],
      has_unknown_costs: true,
      unknown_weight_items: [],
      total_weight_g: 820,
      entity_weight_g: 320,
      bom_weight_g: 500,
      total_wire_length_m: 12.5,
      line_items: [
        {
          bom_id: 'bom:gw_soc',
          name: 'Gateway SoC',
          part_number: 'GW-SOC-1',
          part_version: 'A1',
          category: 'ecu',
          estimate_source: 'supplier_quote',
          shared_unit: true,
          currency: 'USD',
          unit_cost: 120,
          weight_g: 500,
          raw_reference_count: 2,
          counted_quantity: 1,
          deduplicated: true,
          line_cost: 120,
          line_weight_g: 500,
          referencing_entities: ['ecu:gw', 'bus:eth1'],
        },
      ],
      networks: [
        {
          bus_id: 'bus:eth1',
          bus_name: 'EthBackbone',
          bus_type: 'AUTOMOTIVE_ETHERNET',
          endpoints: ['ecu:gw', 'ecu:adas'],
          endpoint_count: 2,
          wire_length_m: 12.5,
          wire_cross_section_mm2: 0.35,
          bom_items: [
            {
              bom_id: 'bom:transceiver_tbd',
              part_number: 'PHY-T1-TBD',
              category: 'transceiver',
              quantity: 2,
              shared_unit: false,
              unit_cost: null,
              currency: 'USD',
              line_cost: null,
              owners: ['bus:eth1'],
            },
          ],
          known_subtotal_by_currency: {},
          unknown_items: ['bom:transceiver_tbd'],
        },
      ],
      unreferenced_catalog_items: [],
    };

    render(
      <ResourceReports
        variant="default"
        section="power"
        existingIds={[]}
        report={{
          power: {
            status: 'passed',
            findings: [],
            modes: {},
          },
          hardware_io: {
            status: 'passed',
            findings: [],
            unallocated_ports: [],
            channels: [],
          },
          bom,
        }}
      />,
    );

    expect(screen.getByTestId('bom-cost-panel')).toBeTruthy();
    expect(screen.getByText(/145\.50 USD/)).toBeTruthy();
    expect(screen.getByText(/never treated as 0/i)).toBeTruthy();
    expect(screen.getByText(/bom:transceiver_tbd \(PHY-T1-TBD, qty 2\)/)).toBeTruthy();
    expect(screen.getByText(/Shared Deduplicated:/i)).toBeTruthy();
    expect(screen.getAllByText(/bus:eth1/).length).toBeGreaterThan(0);
  });

  it('AlternativesView runs ALT03 Pareto Multi-Objective Optimizer and adopts a validated solution', async () => {
    const request = vi.fn(async (method: string) => {
      if (method === 'alternatives.list') return { alternatives: [] };
      if (method === 'optimizer.run') {
        return {
          feasible: true,
          search_mode: 'exact',
          search_space_size: 16,
          evaluated_count: 16,
          objectives: ['min_known_cost', 'min_max_latency_ms'],
          constraints: { max_bus_load_pct: 70 },
          baseline_objectives: { min_known_cost: 220, min_max_latency_ms: 18 },
          pareto_frontier: [
            {
              candidate_id: 'cand-1',
              assignments: { 'sw:a': 'ecu:gw', 'sw:b': 'ecu:adas' },
              changes: [{ component_ref: 'sw:a', from_ecu: 'ecu:adas', to_ecu: 'ecu:gw' }],
              objectives: { min_known_cost: 180.0, min_max_latency_ms: 14.2 },
              unknown_cost_item_count: 0,
              reused_existing_links: true,
              validation_passed: true,
              rationale: 'Lower BOM cost with zero validation errors.',
            },
          ],
          conflicting_constraints: [],
        };
      }
      if (method === 'optimizer.adopt') {
        return {
          alternative: { alt_id: 'opt_cand_1', name: 'Pareto cand-1' },
          provenance_path: '.arction/alternatives/opt_cand_1/optimization_provenance.json',
        };
      }
      return {};
    });

    render(
      <AlternativesView
        project={baseProject}
        previewVariant="default"
        readOnly={false}
        request={request}
        onApplied={() => {}}
      />,
    );

    expect(screen.getByTestId('pareto-optimizer-panel')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Run Pareto Optimizer' }));

    await waitFor(() => {
      expect(screen.getByTestId('pareto-frontier-results')).toBeTruthy();
      expect(screen.getByText('cand-1')).toBeTruthy();
      expect(screen.getByText('PASSED')).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Adopt as Alternative' }));
    await waitFor(() => {
      expect(screen.getByText(/Adopted Pareto candidate 'cand-1'/i)).toBeTruthy();
    });
  });

  it('CybersecurityView renders SEC02 OTA Orchestration, runs offline simulator, and matches Web Explorer 2.6.0 read-only view', async () => {
    const otaPayload: OtaAnalysisReport = {
      offline_only: true,
      campaign_count: 1,
      error_count: 0,
      warning_count: 0,
      findings: [],
      campaigns: [
        {
          campaign_id: 'ota:release_2026',
          name: 'Q4 Powertrain & ADAS OTA',
          master_ecu_ref: 'ecu:gw',
          downloader_ecu_ref: 'ecu:gw',
          state_machine_ref: 'sm:ota_flow',
          sequence_ref: 'seq:ota_update',
          diagnostic_interlock_path_refs: ['dpath:local_bms'],
          flashing_order: ['ecu:gw', 'ecu:adas'],
          dependency_cycles: [],
          interlock_matrix: [
            {
              scenario: 'nominal_parked_consented',
              park_confirmed: true,
              driver_consent: true,
              diag_active: false,
              expected_allowed: true,
              actual_allowed: true,
              passed: true,
              reasons: [],
            },
          ],
          power_loss_traces: [
            {
              target_ecu_ref: 'ecu:adas',
              target_version: '2.1.0',
              rollback_supported: true,
              recovery_state: 'RollbackComplete',
              traceable: true,
              state_trace: ['Flashing', 'PowerLoss', 'RebootRecovery', 'RollbackComplete'],
            },
          ],
          packages: [
            {
              target_ecu_ref: 'ecu:adas',
              target_version: '2.1.0',
              depends_on_ecu_refs: ['ecu:gw'],
              rollback_supported: true,
              power_loss_recovery_state: 'RollbackComplete',
              signature_control_ref: 'sctrl:sig',
            },
          ],
          findings: [],
          offline_only: true,
        },
      ],
    };

    const request = vi.fn(async (method: string) => {
      if (method === 'analysis.cybersecurity') {
        return {
          zones: [],
          boundaries: [],
          access_rules: [],
          data_flows: [],
          idps_pipelines: [],
          issues: [],
          summary: {
            zone_count: 0,
            boundary_count: 0,
            rule_count: 0,
            flow_count: 0,
            idps_count: 0,
            issue_count: 0,
          },
        };
      }
      if (method === 'ota.report') return otaPayload;
      if (method === 'ota.simulate') {
        return {
          campaign_id: 'ota:release_2026',
          offline_only: true,
          inputs: {
            park_confirmed: true,
            driver_consent: true,
            diag_active: false,
            inject_power_loss_ecu: 'ecu:adas',
          },
          allowed_to_flash: true,
          blocked_reasons: [],
          flashing_order: ['ecu:gw', 'ecu:adas'],
          dependency_cycles: [],
          state_trace: ['Idle', 'PreCheck', 'Flashing', 'PowerLoss', 'RollbackComplete'],
          recovery_state: 'RollbackComplete',
          final_state: 'RollbackComplete',
        };
      }
      return {};
    });

    render(
      <CybersecurityView
        project={baseProject}
        previewVariant="default"
        request={request}
      />,
    );

    const otaTab = await screen.findByRole('button', { name: /OTA Orchestration/i });
    fireEvent.click(otaTab);

    await waitFor(() => {
      expect(screen.getByTestId('ota-orchestration-panel')).toBeTruthy();
      expect(screen.getAllByText(/Q4 Powertrain & ADAS OTA/).length).toBeGreaterThan(0);
      expect(screen.getByText(/Strictly Offline Model Verification/i)).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Simulate Offline' }));
    await waitFor(() => {
      expect(screen.getByTestId('ota-simulation-output')).toBeTruthy();
      expect(screen.getAllByText(/RollbackComplete/).length).toBeGreaterThan(0);
    });

    // Verify Web Explorer 2.6.0 read-only parity renders the same OTA campaign
    render(
      <ExplorerCybersecurityView
        data={{}}
        v09Data={{ ota: otaPayload }}
      />,
    );
    expect(screen.getByTestId('explorer-ota-section')).toBeTruthy();
  });

  it('Release modal exports GitHub PR Review Summary markdown via pr.summary RPC', async () => {
    const onExportPrSummary = vi.fn(async () => ({
      markdown: '# Arction PR Architecture Review Summary\n\n- Added: 1',
    }));
    render(
      <Release
        project={baseProject}
        onIssue={() => {}}
        close={() => {}}
        publish={() => {}}
        onExportPrSummary={onExportPrSummary}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Export GitHub PR Summary' }));
    await waitFor(() => {
      expect(onExportPrSummary).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('pr-summary-preview')).toBeTruthy();
      expect(screen.getByText(/Arction PR Architecture Review Summary/)).toBeTruthy();
    });
  });
});
