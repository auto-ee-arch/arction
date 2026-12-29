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
    fireEvent.click(within(dialog).getByLabelText(/net-eth-backbone/i));
    fireEvent.click(within(dialog).getByRole("button", { name: /^Create$/i }));

    await waitFor(() =>
      expect(backend.createEntity).toHaveBeenCalledWith(
        "diagnostic_route",
        expect.objectContaining({
          tester: "node-tester",
          target: "node-ccu",
          path: ["net-eth-backbone"],
        }),
      ),
    );
  });
});
