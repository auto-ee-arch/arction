import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PagesModelBundle } from "@arction/ui";
import { createFixtureBundle } from "../../../packages/ui/tests/fixtureModel";
import { App } from "../src/App";
import { NodeDiagnosticsField } from "../src/NodeDiagnosticsField";
import { encodeNodeDiagnostics } from "../src/diagnosticsHints";
import type { DesktopProjectSnapshot } from "../src/ipc";
import { createMockDesktopBackend } from "./mockBackend";

afterEach(cleanup);

function makeSnapshot(bundle: PagesModelBundle): DesktopProjectSnapshot {
  return {
    project_path: "/tmp/diag-project",
    bundle,
    git_status: {
      is_git_repo: false,
      branch: null,
      modified_files: 0,
      repo_root: null,
    },
    loaded_at_ms: Date.now(),
    codeowners: { status: "current" },
  };
}

function makeBackend(bundle: PagesModelBundle) {
  const snapshot = makeSnapshot(bundle);
  return createMockDesktopBackend({
    getInitialProjectPath: vi.fn(async () => "/tmp/diag-project"),
    openProject: vi.fn(async () => snapshot),
    patchEntityFields: vi.fn(async (entityId) => ({
      outcome: {
        entity_id: entityId,
        kind: "node" as const,
        file: "physical/nodes/adas.yaml",
        span: null,
      },
      snapshot,
    })),
    createEntity: vi.fn(async (kind, data) => ({
      outcome: {
        entity_id: String(data.id),
        kind,
        file: "allocations/diag.yaml",
        span: null,
      },
      snapshot,
    })),
    deleteEntity: vi.fn(async (entityId) => ({
      outcome: {
        entity_id: entityId,
        kind: "diagnostic_route" as const,
        file: "allocations/diag.yaml",
      },
      snapshot,
    })),
  });
}

function createV2DiagnosticsBundle(): PagesModelBundle {
  const base = createFixtureBundle();
  const ccu = base.model.nodes.find((n) => n.id === "node-ccu")!;
  ccu.diagnostics = {
    role: "gateway",
    doip: { logical_address: 0x0100, routing_activation: ["default"] },
    uds: { services: ["0x10", "0x22", "0x3E"], sessions: ["default", "extended"] },
  };
  const tester = {
    id: "node-tester",
    name: "OBD-II DoIP Tester",
    kind: "ecu" as const,
    domain: "domain-platform",
    power_draw: {},
    partitions: [],
    diagnostics: {
      role: "tester" as const,
      doip: { logical_address: 0x0e00, routing_activation: ["default"] },
      uds: { services: ["0x10", "0x22", "0x3E"], sessions: ["default", "extended"] },
    },
    source_file: "physical/nodes/diagnostics.yaml",
    resolved_owner: "team-platform",
  };
  return {
    ...base,
    schema_version: 2,
    model: {
      ...base.model,
      nodes: [...base.model.nodes, tester],
      pdus: [
        {
          id: "pdu-radar",
          name: "Radar PDU",
          domain: "domain-adas",
          length_kind: "fixed",
          length_bytes: 8,
          mappings: [],
          source_file: "communication/adas.yaml",
          resolved_owner: "team-adas",
        },
      ],
      frames: [
        {
          id: "frame-radar-200",
          name: "Radar Objects",
          network: "net-canfd-front",
          pdu: "pdu-radar",
          length_bytes: 8,
          can_id: 0x200,
          id_format: "standard",
          fd: true,
          brs: true,
          send_type: "cyclic",
          cycle_ms: 20,
          transmitter: "node-front-radar",
          source_file: "communication/adas.yaml",
          resolved_owner: "team-platform",
        },
      ],
      diagnostic_routes: [],
    },
    resolved_diagnostic_routes: [],
    derived_diagnostic_can_rows: [],
  };
}

describe("Desktop Diagnostics Authoring", () => {
  it("edits Node.diagnostics with live DoIP logical-address and CAN-ID collision hints and removes cleanly", async () => {
    const bundle = createV2DiagnosticsBundle();
    const backend = makeBackend(bundle);
    render(<App backend={backend} />);

    // Select node-front-radar in Explorer
    await waitFor(() =>
      expect(screen.getByTestId("search-results")).toBeTruthy(),
    );
    fireEvent.click(
      within(screen.getByTestId("search-results")).getByRole("button", {
        name: /Front 77GHz Radar/i,
      }),
    );

    const inspector = await screen.findByTestId("entity-inspector");
    const enableToggle = within(inspector).getByLabelText(
      /Enable Vehicle Diagnostics/i,
    );
    fireEvent.click(enableToggle);

    // 1) Enter duplicate DoIP logical_address 0x0100 (owned by node-ccu) -> live collision hint appears
    const doipAddrInput = within(inspector).getByLabelText(/DoIP Logical Address/i);
    fireEvent.change(doipAddrInput, { target: { value: "0x0100" } });
    expect(within(inspector).getByTestId("diagnostics-live-hints").textContent).toContain(
      "node-ccu",
    );

    // Clear DoIP address and enter CAN-TP physical request ID 0x200 (collides with frame-radar-200)
    fireEvent.change(doipAddrInput, { target: { value: "" } });
    const physInput = within(inspector).getByLabelText(/Physical Request ID/i);
    const respInput = within(inspector).getByLabelText(/Response ID/i);
    fireEvent.change(physInput, { target: { value: "0x200" } });
    fireEvent.change(respInput, { target: { value: "0x718" } });
    expect(within(inspector).getByTestId("diagnostics-live-hints").textContent).toContain(
      "frame-radar-200",
    );

    // Fix to collision-free CAN-TP IDs + UDS capabilities and save
    fireEvent.change(physInput, { target: { value: "0x710" } });
    fireEvent.change(within(inspector).getByLabelText(/Functional Request ID/i), {
      target: { value: "0x7DF" },
    });
    fireEvent.change(within(inspector).getByLabelText(/UDS Services/i), {
      target: { value: "0x10, 0x22, 0x3E" },
    });
    fireEvent.change(within(inspector).getByLabelText(/UDS Sessions/i), {
      target: { value: "default, extended" },
    });
    fireEvent.change(within(inspector).getByLabelText(/UDS Security Levels/i), {
      target: { value: "level_1" },
    });

    const saveBtn = within(inspector).getByRole("button", { name: /^Save Changes$/i });
    expect((saveBtn as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(saveBtn);

    await waitFor(() =>
      expect(backend.patchEntityFields).toHaveBeenCalledWith(
        "node-front-radar",
        [
          {
            path: ["diagnostics"],
            op: "set",
            value: {
              role: "node",
              cantp: {
                physical_request_id: 0x710,
                functional_request_id: 0x7df,
                response_id: 0x718,
              },
              uds: {
                services: ["0x10", "0x22", "0x3E"],
                sessions: ["default", "extended"],
                security_levels: ["level_1"],
              },
            },
          },
        ],
      ),
    );

    // Disable diagnostics on node-ccu -> emits single remove patch
    fireEvent.click(
      within(screen.getByTestId("search-results")).getByRole("button", {
        name: /Central Compute Unit/i,
      }),
    );
    const ccuInspector = await screen.findByTestId("entity-inspector");
    fireEvent.click(
      within(ccuInspector).getByLabelText(/Enable Vehicle Diagnostics/i),
    );
    fireEvent.click(
      within(ccuInspector).getByRole("button", { name: /^Save Changes$/i }),
    );
    await waitFor(() =>
      expect(backend.patchEntityFields).toHaveBeenCalledWith("node-ccu", [
        { path: ["diagnostics"], op: "remove" },
      ]),
    );
  });

  it("creates and deletes a DiagnosticRoute from the Communication Matrix toolbar", async () => {
    const bundle = createV2DiagnosticsBundle();
    const backend = makeBackend(bundle);
    render(<App backend={backend} />);

    await waitFor(() =>
      expect(screen.getByRole("tab", { name: "Communication Matrix" })).toBeTruthy(),
    );
    fireEvent.click(screen.getByRole("tab", { name: "Communication Matrix" }));
    fireEvent.click(screen.getByRole("button", { name: "+ Add DiagnosticRoute" }));

    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("Create DiagnosticRoute");

    fireEvent.change(within(dialog).getByLabelText(/Tester Node/i), {
      target: { value: "node-tester" },
    });
    fireEvent.change(within(dialog).getByLabelText(/Target Node/i), {
      target: { value: "node-ccu" },
    });
    // Add two hops in reverse order, then reorder hop 2 up to verify ordered path builder
    const hopSelect = within(dialog).getByLabelText(/Add path hop/i);
    const addHopBtn = within(dialog).getByRole("button", { name: /\+ Add Hop/i });
    fireEvent.change(hopSelect, { target: { value: "net-canfd-front" } });
    fireEvent.click(addHopBtn);
    fireEvent.change(hopSelect, { target: { value: "net-eth-backbone" } });
    fireEvent.click(addHopBtn);

    const hopList = within(dialog).getByRole("list", { name: /Ordered route hops/i });
    expect(within(hopList).getAllByRole("listitem")).toHaveLength(2);
    fireEvent.click(within(hopList).getByRole("button", { name: /Move hop 2 up/i }));
    fireEvent.click(within(dialog).getByRole("button", { name: /^Create$/i }));

    await waitFor(() =>
      expect(backend.createEntity).toHaveBeenCalledWith(
        "diagnostic_route",
        expect.objectContaining({
          tester: "node-tester",
          target: "node-ccu",
          path: ["net-eth-backbone", "net-canfd-front"],
        }),
      ),
    );
  });

  it("scopes NodeDiagnosticsField DOM IDs uniquely across concurrent instances and renders YAML key badges", () => {
    const encoded = encodeNodeDiagnostics({
      role: "gateway",
      doip: { logical_address: 0x0100, routing_activation: ["default"] },
      cantp: { physical_request_id: 0x710, response_id: 0x718 },
      uds: { services: ["0x10"], sessions: ["default"], security_levels: ["level_1"] },
    });
    const { container } = render(
      <div>
        <NodeDiagnosticsField
          value={encoded}
          hints={{ errors: [], warnings: [] }}
          onChange={vi.fn()}
        />
        <NodeDiagnosticsField
          value={encoded}
          hints={{ errors: [], warnings: [] }}
          onChange={vi.fn()}
        />
      </div>,
    );

    const controls = Array.from(
      container.querySelectorAll<HTMLElement>("input[id], select[id]"),
    );
    expect(controls.length).toBeGreaterThanOrEqual(18);
    const ids = controls.map((el) => el.id);
    expect(new Set(ids).size).toBe(ids.length);

    // YAML key badges are rendered alongside human labels
    const yamlKeys = Array.from(
      container.querySelectorAll(".arction-authoring-field__yaml-key"),
    ).map((el) => el.textContent);
    expect(yamlKeys).toContain("logical_address");
    expect(yamlKeys).toContain("physical_request_id");
    expect(yamlKeys).toContain("response_id");
  });

  it("treats cross-bus CAN-ID overlaps as non-blocking warnings when editing an existing Node with no attached CAN bus", async () => {
    const bundle = createV2DiagnosticsBundle();
    const backend = makeBackend(bundle);
    render(<App backend={backend} />);

    await waitFor(() =>
      expect(screen.getByTestId("search-results")).toBeTruthy(),
    );
    // node-ccu is connected only to Ethernet (not attached to net-canfd-front where frame-radar-200 uses 0x200).
    fireEvent.click(
      within(screen.getByTestId("search-results")).getByRole("button", {
        name: /Central Compute Unit/i,
      }),
    );

    const inspector = await screen.findByTestId("entity-inspector");
    fireEvent.change(within(inspector).getByLabelText(/Physical Request ID/i), {
      target: { value: "0x200" },
    });
    fireEvent.change(within(inspector).getByLabelText(/Response ID/i), {
      target: { value: "0x708" },
    });

    // Fallback hint appears, but Save Changes must remain enabled (non-blocking warning, matching arction-core).
    expect(within(inspector).getByTestId("diagnostics-live-hints").textContent).toContain(
      "frame-radar-200",
    );
    const saveBtn = within(inspector).getByRole("button", { name: /^Save Changes$/i });
    expect((saveBtn as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(saveBtn);

    await waitFor(() =>
      expect(backend.patchEntityFields).toHaveBeenCalledWith(
        "node-ccu",
        expect.arrayContaining([
          expect.objectContaining({
            path: ["diagnostics"],
            op: "set",
          }),
        ]),
      ),
    );
  });

  it("edits Node.diagnostics.reprogramming and manifest reprogramming efficiency/thresholds", async () => {
    const bundle = createV2DiagnosticsBundle();
    bundle.budgets.reprogramming = {
      efficiency: 0.5,
      warning_pct: 80,
      error_pct: 100,
      nodes: {},
    };
    const snapshot = makeSnapshot(bundle);
    const updateReprogrammingBudgetConfig = vi.fn(async () => snapshot);
    const backend = createMockDesktopBackend({
      getInitialProjectPath: vi.fn(async () => "/tmp/diag-project"),
      openProject: vi.fn(async () => snapshot),
      patchEntityFields: vi.fn(async (entityId) => ({
        outcome: {
          entity_id: entityId,
          kind: "node" as const,
          file: "physical/nodes/compute.yaml",
          span: null,
        },
        snapshot,
      })),
      updateReprogrammingBudgetConfig,
    });
    render(<App backend={backend} />);

    await waitFor(() =>
      expect(screen.getByTestId("search-results")).toBeTruthy(),
    );

    // 1. Open Reprogramming Budget Settings modal and update efficiency & thresholds
    const settingsBtn = await screen.findByTestId("reprogramming-settings-btn");
    fireEvent.click(settingsBtn);
    const modal = await screen.findByTestId("reprogramming-settings-modal");
    fireEvent.change(within(modal).getByLabelText(/Transfer Efficiency/i), {
      target: { value: "0.65" },
    });
    fireEvent.change(within(modal).getByLabelText(/Warning Threshold/i), {
      target: { value: "75" },
    });
    fireEvent.change(within(modal).getByLabelText(/Error Threshold/i), {
      target: { value: "95" },
    });
    fireEvent.click(within(modal).getByRole("button", { name: /^Save Settings$/i }));
    await waitFor(() =>
      expect(updateReprogrammingBudgetConfig).toHaveBeenCalledWith({
        efficiency: 0.65,
        warning_pct: 75,
        error_pct: 95,
      }),
    );

    // 2. Edit Node.diagnostics.reprogramming on node-ccu
    fireEvent.click(
      within(screen.getByTestId("search-results")).getByRole("button", {
        name: /Central Compute Unit/i,
      }),
    );
    const inspector = await screen.findByTestId("entity-inspector");
    fireEvent.change(within(inspector).getByLabelText(/Image Size \(MB\)/i), {
      target: { value: "1500" },
    });
    // Missing max_time_min triggers live hint
    expect(within(inspector).getByTestId("diagnostics-live-hints").textContent).toContain(
      "max_time_min",
    );
    fireEvent.change(within(inspector).getByLabelText(/Max Reprogramming Time \(min\)/i), {
      target: { value: "10" },
    });
    fireEvent.click(within(inspector).getByRole("button", { name: /^Save Changes$/i }));
    await waitFor(() =>
      expect(backend.patchEntityFields).toHaveBeenCalledWith("node-ccu", [
        {
          path: ["diagnostics"],
          op: "set",
          value: expect.objectContaining({
            role: "gateway",
            reprogramming: { image_mb: 1500, max_time_min: 10 },
          }),
        },
      ]),
    );
  });

  it("clears reprogramming fields when switching Diagnostic Role to tester (F2)", async () => {
    const bundle = createV2DiagnosticsBundle();
    const ccu = bundle.model.nodes.find((n) => n.id === "node-ccu")!;
    ccu.diagnostics = {
      role: "gateway",
      doip: { logical_address: 0x0100 },
      reprogramming: { image_mb: 512, max_time_min: 8 },
    };
    const snapshot = makeSnapshot(bundle);
    const capturedPatches: Array<{ entityId: string; patches: Array<{ path: string[]; op: string; value?: unknown }> }> = [];
    const patchEntityFields = vi.fn(
      async (entityId: string, patches: Array<{ path: string[]; op: string; value?: unknown }>) => {
        capturedPatches.push({ entityId, patches });
        return {
          outcome: {
            entity_id: entityId,
            kind: "node" as const,
            file: "physical/nodes/compute.yaml",
            span: null,
          },
          snapshot,
        };
      },
    );
    const backend = createMockDesktopBackend({
      getInitialProjectPath: vi.fn(async () => "/tmp/diag-project"),
      openProject: vi.fn(async () => snapshot),
      patchEntityFields,
    });
    render(<App backend={backend} />);

    await waitFor(() => expect(screen.getByTestId("search-results")).toBeTruthy());
    fireEvent.click(
      within(screen.getByTestId("search-results")).getByRole("button", {
        name: /Central Compute Unit/i,
      }),
    );
    const inspector = await screen.findByTestId("entity-inspector");

    // Switch role to tester — must clear hidden reprogramming draft fields without trapping user
    fireEvent.change(within(inspector).getByLabelText(/Diagnostic Role/i), {
      target: { value: "tester" },
    });
    expect(within(inspector).queryByTestId("diagnostics-live-hints")).toBeNull();

    fireEvent.click(within(inspector).getByRole("button", { name: /^Save Changes$/i }));
    await waitFor(() => expect(capturedPatches.length).toBeGreaterThan(0));
    expect(capturedPatches[0].entityId).toBe("node-ccu");
    const diagPatch = capturedPatches[0].patches.find(
      (p) => p.path[0] === "diagnostics",
    );
    const diagValue = diagPatch?.value as Record<string, unknown> | undefined;
    expect(diagValue?.role).toBe("tester");
    expect(diagValue?.reprogramming).toBeUndefined();
  });

  it("validates blank thresholds, allows (0, 0.01) efficiencies, exposes Settings on empty v2, and guards dirty modal close (F3, F9, F13)", async () => {
    const bundle = createV2DiagnosticsBundle();
    // Remove all Node.diagnostics to verify Settings... is still exposed on v2 projects (F9)
    for (const node of bundle.model.nodes) {
      delete node.diagnostics;
    }
    bundle.resolved_diagnostic_routes = [];
    bundle.budgets.reprogramming = {
      efficiency: 0.5,
      warning_pct: 80,
      error_pct: 100,
      nodes: {},
    };
    const snapshot = makeSnapshot(bundle);
    const updateReprogrammingBudgetConfig = vi.fn(async () => snapshot);
    const backend = createMockDesktopBackend({
      getInitialProjectPath: vi.fn(async () => "/tmp/diag-project"),
      openProject: vi.fn(async () => snapshot),
      updateReprogrammingBudgetConfig,
    });
    render(<App backend={backend} />);

    // F9: Settings button visible even when zero Nodes declare diagnostics
    const settingsBtn = await screen.findByTestId("reprogramming-settings-btn");
    fireEvent.click(settingsBtn);

    // F13: role="dialog" is on .arction-modal (not backdrop) and uses <h3>
    const dialog = await screen.findByRole("dialog", { name: /Reprogramming Budget Settings/i });
    expect(dialog.className).toContain("arction-modal");
    expect(dialog.className).not.toContain("arction-modal-backdrop");
    expect(within(dialog).getByRole("heading", { level: 3, name: /Reprogramming Budget Settings/i })).toBeTruthy();

    // F13: Escape closes clean modal immediately
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByTestId("reprogramming-settings-modal")).toBeNull(),
    );

    // Reopen and make dirty -> Escape opens discard confirmation
    fireEvent.click(settingsBtn);
    const modal = await screen.findByTestId("reprogramming-settings-modal");
    fireEvent.change(within(modal).getByLabelText(/Warning Threshold/i), {
      target: { value: "" },
    });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(await screen.findByTestId("modal-discard-confirm")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Keep Editing/i }));
    expect(screen.queryByTestId("modal-discard-confirm")).toBeNull();

    // F3: Blank warning threshold must be rejected (NOT coerced to 0)
    fireEvent.click(within(modal).getByRole("button", { name: /^Save Settings$/i }));
    expect(await within(modal).findByRole("alert")).toBeTruthy();
    expect(updateReprogrammingBudgetConfig).not.toHaveBeenCalled();

    // F3: Valid efficiency in (0, 0.01) such as 0.005 is accepted — and only modified field is submitted (S3/F1)
    fireEvent.change(within(modal).getByLabelText(/Transfer Efficiency/i), {
      target: { value: "0.005" },
    });
    fireEvent.change(within(modal).getByLabelText(/Warning Threshold/i), {
      target: { value: "80" },
    });
    fireEvent.click(within(modal).getByRole("button", { name: /^Save Settings$/i }));
    await waitFor(() =>
      expect(updateReprogrammingBudgetConfig).toHaveBeenCalledWith({
        efficiency: 0.005,
      }),
    );
  });

  it("preserves external reprogramming edits and surfaces reload/overwrite conflict notice (S3/F1)", async () => {
    const { ReprogrammingSettingsModal } = await import("../src/ReprogrammingSettingsModal");
    const onSave = vi.fn(async () => {});
    const onClose = vi.fn();

    const { rerender } = render(
      <ReprogrammingSettingsModal
        initialConfig={{ efficiency: 0.5, warning_pct: 80, error_pct: 100 }}
        busy={false}
        onSave={onSave}
        onClose={onClose}
      />,
    );

    const modal = screen.getByTestId("reprogramming-settings-modal");

    // 1. While clean, external update syncs seamlessly into the form.
    rerender(
      <ReprogrammingSettingsModal
        initialConfig={{ efficiency: 0.5, warning_pct: 84, error_pct: 100 }}
        busy={false}
        onSave={onSave}
        onClose={onClose}
      />,
    );
    expect((within(modal).getByLabelText(/Warning Threshold/i) as HTMLInputElement).value).toBe("84");
    expect(screen.queryByTestId("reprogramming-disk-changed-notice")).toBeNull();

    // 2. Edit efficiency locally, then receive external disk change to warning_pct -> notice shown.
    fireEvent.change(within(modal).getByLabelText(/Transfer Efficiency/i), {
      target: { value: "0.65" },
    });
    rerender(
      <ReprogrammingSettingsModal
        initialConfig={{ efficiency: 0.5, warning_pct: 88, error_pct: 100 }}
        busy={false}
        onSave={onSave}
        onClose={onClose}
      />,
    );
    expect(screen.getByTestId("reprogramming-disk-changed-notice")).toBeTruthy();
    expect((within(modal).getByLabelText(/Transfer Efficiency/i) as HTMLInputElement).value).toBe("0.65");
    expect((within(modal).getByLabelText(/Warning Threshold/i) as HTMLInputElement).value).toBe("84");

    // 3. Normal Save Settings submits ONLY the field the user modified (does not clobber warning_pct=88).
    fireEvent.click(within(modal).getByRole("button", { name: /^Save Settings$/i }));
    await waitFor(() =>
      expect(onSave).toHaveBeenCalledWith({ efficiency: 0.65 }),
    );

    // 4. Reload from Disk resets draft to latest disk values and clears notice.
    onSave.mockClear();
    onClose.mockClear();
    rerender(
      <ReprogrammingSettingsModal
        initialConfig={{ efficiency: 0.5, warning_pct: 90, error_pct: 100 }}
        busy={false}
        onSave={onSave}
        onClose={onClose}
      />,
    );
    fireEvent.click(within(modal).getByRole("button", { name: /Reload from Disk/i }));
    expect(screen.queryByTestId("reprogramming-disk-changed-notice")).toBeNull();
    expect((within(modal).getByLabelText(/Transfer Efficiency/i) as HTMLInputElement).value).toBe("0.5");
    expect((within(modal).getByLabelText(/Warning Threshold/i) as HTMLInputElement).value).toBe("90");

    // 5. Overwrite Disk explicitly submits both user-edited efficiency and form warning_pct over disk change.
    fireEvent.change(within(modal).getByLabelText(/Transfer Efficiency/i), {
      target: { value: "0.7" },
    });
    rerender(
      <ReprogrammingSettingsModal
        initialConfig={{ efficiency: 0.5, warning_pct: 92, error_pct: 100 }}
        busy={false}
        onSave={onSave}
        onClose={onClose}
      />,
    );
    fireEvent.click(within(modal).getByRole("button", { name: /Overwrite Disk/i }));
    await waitFor(() =>
      expect(onSave).toHaveBeenCalledWith({ efficiency: 0.7, warning_pct: 90 }),
    );
  });
});

it("preserves quoted UDS sessions when editing only a DoIP address", async () => {
  const bundle = createV2DiagnosticsBundle();
  const sessions = ['Factory, extended', 'Level "A"'];
  bundle.model.nodes.find((node) => node.id === "node-ccu")!.diagnostics!.uds = { sessions };
  const backend = makeBackend(bundle);
  render(<App backend={backend} />);
  fireEvent.click(within(await screen.findByTestId("search-results")).getByRole("button", {
    name: /Central Compute Unit/i,
  }));
  fireEvent.change(await screen.findByLabelText(/DoIP Logical Address/i), {
    target: { value: "0x0102" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
  await waitFor(() => expect(backend.patchEntityFields).toHaveBeenCalledWith("node-ccu", [
    expect.objectContaining({ value: expect.objectContaining({ uds: { sessions } }) }),
  ]));
});
