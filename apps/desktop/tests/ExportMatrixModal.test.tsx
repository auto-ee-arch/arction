import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PagesModelBundle } from "@arction/ui";
import { ExportMatrixModal } from "../src/ExportMatrixModal";
import { App } from "../src/App";
import type { DesktopProjectSnapshot, MatrixExportFormat } from "../src/ipc";
import { createMockDesktopBackend } from "./mockBackend";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function createV2Snapshot(): DesktopProjectSnapshot {
  const bundle: PagesModelBundle = {
    bundle_version: 1,
    schema_version: 2,
    project: {
      id: "demo-v2",
      name: "Demo v2 Architecture",
      description: null,
    },
    status: "ok",
    summary: {
      errors: 0,
      warnings: 0,
      entities: {
        teams: 1,
        domains: 1,
        functions: 0,
        interfaces: 0,
        nodes: 1,
        networks: 2,
        links: 0,
        power_rails: 0,
        power_channels: 0,
        function_allocations: 0,
        interface_routes: 0,
      },
    },
    power_modes: ["normal"],
    resolved_owners: {},
    model: {
      teams: [{ id: "team-core", name: "Core Team", source_file: "teams.yaml" }],
      domains: [
        {
          id: "domain-core",
          name: "Core",
          default_owner: "team-core",
          source_file: "teams.yaml",
        },
      ],
      functions: [],
      interfaces: [],
      pdus: [],
      frames: [],
      schedule_tables: [],
      socket_connections: [],
      service_bindings: [],
      nodes: [
        {
          id: "node-ccu",
          name: "Central Compute Unit",
          kind: "ecu",
          domain: "domain-core",
          power_draw: {},
          partitions: [],
          source_file: "physical/nodes/ccu.yaml",
        },
      ],
      networks: [
        {
          id: "net-canfd",
          name: "Front CAN-FD",
          technology: "can_fd",
          topology: "bus",
          max_bandwidth_mbps: 5,
          domain: "domain-core",
          source_file: "physical/networks/can.yaml",
        },
        {
          id: "net-eth",
          name: "Ethernet Backbone",
          technology: "ethernet",
          topology: "switched",
          max_bandwidth_mbps: 1000,
          domain: "domain-core",
          source_file: "physical/networks/eth.yaml",
        },
      ],
      links: [],
      power_rails: [],
      power_channels: [],
      function_allocations: [],
      interface_routes: [],
      diagnostic_routes: [],
    },
    budgets: {
      network: { warning_pct: 70, error_pct: 85, networks: {}, links: {}, routes: {} },
      power: {
        power_modes: ["normal"],
        warning_pct: 75,
        error_pct: 90,
        mode_thresholds: {},
        rails: {},
        channels: {},
      },
      compute: { warning_pct: 70, error_pct: 90, nodes: {} },
      reprogramming: { efficiency: 0.5, warning_pct: 80, error_pct: 100, nodes: {} },
    },
    problems: [],
    traceability: {},
    layouts: {},
  };

  return {
    project_path: "/workspace/demo-v2",
    bundle,
    git_status: {
      is_git_repo: true,
      branch: "main",
      modified_files: 0,
      repo_root: "/workspace/demo-v2",
    },
    loaded_at_ms: 1700000000000,
  };
}

describe("Desktop Communication Matrix Export", () => {
  it("exposes Export Matrix… in the Communication Matrix toolbar and exports CSV, XLSX, and HTML via IPC with save-location selection", async () => {
    const snapshot = createV2Snapshot();
    const pickMatrixExportPath = vi.fn(async () => "/exports/vehicle-matrix.xlsx");
    const exportMatrix = vi.fn(async (format: MatrixExportFormat, outputPath: string) => ({
      output_path: outputPath,
      format,
      bytes_written: 4096,
    }));

    const backend = createMockDesktopBackend({
      getInitialProjectPath: vi.fn(async () => snapshot.project_path),
      openProject: vi.fn(async () => snapshot),
      pickMatrixExportPath,
      exportMatrix,
    });

    render(<App backend={backend} />);

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Demo v2 Architecture" })).toBeTruthy();
    });

    // Switch to Communication Matrix view
    fireEvent.click(screen.getByRole("tab", { name: "Communication Matrix" }));

    const exportBtn = screen.getByTestId("matrix-export-btn");
    expect(exportBtn.textContent).toBe("Export Matrix…");
    fireEvent.click(exportBtn);

    const dialog = screen.getByRole("dialog", { name: /export communication matrix/i });

    // Select XLSX format and browse for save location
    fireEvent.change(within(dialog).getByLabelText(/format/i), {
      target: { value: "xlsx" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: /browse/i }));

    await waitFor(() => {
      expect(pickMatrixExportPath).toHaveBeenCalledWith("xlsx", { mode: "file", filename: "communication-matrix.xlsx" });
      expect((within(dialog).getByLabelText(/save path/i) as HTMLInputElement).value).toBe(
        "/exports/vehicle-matrix.xlsx",
      );
    });

    // Optional Network filter
    fireEvent.change(within(dialog).getByLabelText(/network scope/i), {
      target: { value: "net-canfd" },
    });

    // Export invokes IPC with exact format, path, and network
    fireEvent.click(within(dialog).getByRole("button", { name: /^export$/i }));

    await waitFor(() => {
      expect(exportMatrix).toHaveBeenCalledWith(
        "xlsx",
        "/exports/vehicle-matrix.xlsx",
        "net-canfd",
      );
      expect(dialog.textContent).toContain("/exports/vehicle-matrix.xlsx");
    });

    // Changing format updates the extension of the chosen save path automatically
    fireEvent.change(within(dialog).getByLabelText(/format/i), {
      target: { value: "html" },
    });
    expect((within(dialog).getByLabelText(/save path/i) as HTMLInputElement).value).toBe(
      "/exports/vehicle-matrix.html",
    );

    fireEvent.change(within(dialog).getByLabelText(/network scope/i), {
      target: { value: "" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: /^export$/i }));

    await waitFor(() => {
      expect(exportMatrix).toHaveBeenCalledWith("html", "/exports/vehicle-matrix.html", null);
    });
  });

  it("surfaces IPC export errors cleanly in an alert inside the Export Matrix modal", async () => {
    const snapshot = createV2Snapshot();
    const backend = createMockDesktopBackend({
      getInitialProjectPath: vi.fn(async () => snapshot.project_path),
      openProject: vi.fn(async () => snapshot),
      exportMatrix: vi.fn(async () => {
        throw {
          code: "matrix_export_failed",
          message: "Communication Matrix exports cannot be written to YAML files",
        };
      }),
    });

    render(<App backend={backend} />);

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Demo v2 Architecture" })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("tab", { name: "Communication Matrix" }));
    fireEvent.click(screen.getByTestId("matrix-export-btn"));

    const dialog = screen.getByRole("dialog", { name: /export communication matrix/i });
    fireEvent.change(within(dialog).getByLabelText(/save path/i), {
      target: { value: "/workspace/demo-v2/communication/matrix.yaml" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: /^export$/i }));

    await waitFor(() => {
      expect(within(dialog).getByRole("alert").textContent).toContain("YAML");
    });
  });

  it("closes on Escape when idle and cancels silently when the OS save dialog is dismissed", async () => {
    const snapshot = createV2Snapshot();
    const pickMatrixExportPath = vi.fn(async () => null);
    const exportMatrix = vi.fn();

    const backend = createMockDesktopBackend({
      getInitialProjectPath: vi.fn(async () => snapshot.project_path),
      openProject: vi.fn(async () => snapshot),
      pickMatrixExportPath,
      exportMatrix,
    });

    render(<App backend={backend} />);

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Demo v2 Architecture" })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("tab", { name: "Communication Matrix" }));
    fireEvent.click(screen.getByTestId("matrix-export-btn"));

    const dialog = screen.getByRole("dialog", { name: /export communication matrix/i });

    // Clicking Export with empty path opens save dialog; dismissing it (null) should NOT show an error alert
    fireEvent.click(within(dialog).getByRole("button", { name: /^export$/i }));

    await waitFor(() => {
      expect(pickMatrixExportPath).toHaveBeenCalledTimes(1);
    });
    expect(exportMatrix).not.toHaveBeenCalled();
    expect(within(dialog).queryByRole("alert")).toBeNull();

    // Pressing Escape closes the modal cleanly
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: /export communication matrix/i })).toBeNull();
    });
  });
});

it("clears stale paths and requests the correct picker when switching bus scope", async () => {
  const { bundle } = createV2Snapshot();
  bundle.model.frames = [{
    id: "frame-test", name: "Test", network: "net-canfd", source_file: "communication.yaml",
    pdu: "pdu-test", length_bytes: 8, can_id: 1, id_format: "standard",
    fd: true, brs: true, send_type: "event", transmitter: "node-ccu",
  }];
  const pickMatrixExportPath = vi.fn().mockResolvedValueOnce("/exports").mockResolvedValueOnce("/exports/net-canfd.dbc");
  const backend = createMockDesktopBackend({ pickMatrixExportPath });
  render(<ExportMatrixModal model={bundle} backend={backend} onClose={vi.fn()} />);
  const path = screen.getByRole("textbox") as HTMLInputElement;
  const browse = screen.getByRole("button", { name: /browse/i });
  const format = screen.getByLabelText("Format");
  fireEvent.change(format, { target: { value: "dbc" } });
  fireEvent.click(browse);
  await waitFor(() => expect(path.value).toBe("/exports"));
  expect(pickMatrixExportPath).toHaveBeenLastCalledWith("dbc", { mode: "directory" });
  fireEvent.change(screen.getByLabelText("Network Scope"), { target: { value: "net-canfd" } });
  expect(path.value).toBe("");
  fireEvent.click(browse);
  await waitFor(() => expect(path.value).toBe("/exports/net-canfd.dbc"));
  expect(pickMatrixExportPath).toHaveBeenLastCalledWith("dbc", { mode: "file", filename: "net-canfd.dbc" });
  fireEvent.change(format, { target: { value: "ldf" } });
  expect(path.value).toBe("");
  expect(screen.getByLabelText("Output Directory")).toBe(path);
});
