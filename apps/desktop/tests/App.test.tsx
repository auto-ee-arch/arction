import type { PagesModelBundle } from "@arction/ui";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import type {
  DesktopBackend,
  DesktopProjectSnapshot,
  DesktopReloadEvent,
  GitStatus,
} from "../src/ipc";

function createDesktopFixtureBundle(
  overrides: Partial<PagesModelBundle> = {},
): PagesModelBundle {
  return {
    bundle_version: 1,
    schema_version: 1,
    project: {
      id: "demo-zonal",
      name: "Demo Zonal Vehicle E/E",
      description: "Desktop fixture Architecture Project",
    },
    status: "warning",
    summary: {
      errors: 0,
      warnings: 1,
      entities: {
        teams: 2,
        domains: 2,
        functions: 2,
        interfaces: 1,
        nodes: 2,
        networks: 1,
        links: 2,
        power_rails: 1,
        power_channels: 1,
        function_allocations: 2,
        interface_routes: 0,
      },
    },
    power_modes: ["sleep", "normal", "peak"],
    resolved_owners: {
      "fn-perception": "team-adas",
      "fn-planning": "team-adas",
      "if-objects": "team-adas",
      "node-ccu": "team-platform",
      "node-front-radar": "team-adas",
      "net-canfd-front": "team-platform",
      "link-ccu-canfd": "team-platform",
      "link-radar-canfd": "team-adas",
      "rail-12v": "team-platform",
      "ch-ccu": "team-platform",
      "alloc-perception": "team-adas",
      "alloc-planning": "team-adas",
    },
    model: {
      teams: [
        {
          id: "team-adas",
          name: "ADAS Team",
          github_team: "@org/adas",
          source_file: "teams.yaml",
        },
        {
          id: "team-platform",
          name: "Platform Team",
          github_team: "@org/platform",
          source_file: "teams.yaml",
        },
      ],
      domains: [
        {
          id: "domain-adas",
          name: "ADAS",
          default_owner: "team-adas",
          source_file: "teams.yaml",
        },
        {
          id: "domain-platform",
          name: "Platform",
          default_owner: "team-platform",
          source_file: "teams.yaml",
        },
      ],
      functions: [
        {
          id: "fn-perception",
          name: "Front Perception",
          domain: "domain-adas",
          resolved_owner: "team-adas",
          compute_demand: { cpu_cores: 4, ram_mb: 1024 },
          source_file: "logical/adas.yaml",
        },
        {
          id: "fn-planning",
          name: "Path Planning",
          domain: "domain-adas",
          resolved_owner: "team-adas",
          compute_demand: { cpu_cores: 2, ram_mb: 512 },
          source_file: "logical/adas.yaml",
        },
      ],
      interfaces: [
        {
          id: "if-objects",
          name: "Detected Objects",
          kind: "service",
          producer: "fn-perception",
          consumers: ["fn-planning"],
          domain: "domain-adas",
          resolved_owner: "team-adas",
          avg_mbps: 3.5,
          peak_mbps: 3.8,
          source_file: "logical/adas.yaml",
        },
      ],
      nodes: [
        {
          id: "node-ccu",
          name: "Central Compute Unit",
          kind: "central_compute",
          domain: "domain-platform",
          resolved_owner: "team-platform",
          voltage_v: 12,
          power_draw: {
            sleep: { current_a: 0.02 },
            normal: { power_w: 60 },
            peak: { power_w: 90 },
          },
          compute_capacity: { cpu_cores: 8, ram_mb: 4096 },
          partitions: [],
          source_file: "physical/nodes/compute.yaml",
        },
        {
          id: "node-front-radar",
          name: "Front 77GHz Radar",
          kind: "sensor",
          domain: "domain-adas",
          resolved_owner: "team-adas",
          voltage_v: 12,
          power_draw: {
            sleep: { current_a: 0.005 },
            normal: { power_w: 12 },
            peak: { power_w: 18 },
          },
          partitions: [],
          source_file: "physical/nodes/sensors.yaml",
        },
      ],
      networks: [
        {
          id: "net-canfd-front",
          name: "Front CAN-FD Bus",
          technology: "CAN-FD",
          topology: "bus",
          max_bandwidth_mbps: 5,
          domain: "domain-platform",
          resolved_owner: "team-platform",
          source_file: "physical/networks/buses.yaml",
        },
      ],
      links: [
        {
          id: "link-ccu-canfd",
          name: "CCU CAN-FD Tap",
          from_node: "node-ccu",
          network: "net-canfd-front",
          max_bandwidth_mbps: 5,
          domain: "domain-platform",
          resolved_owner: "team-platform",
          source_file: "physical/networks/buses.yaml",
        },
        {
          id: "link-radar-canfd",
          name: "Radar CAN-FD Tap",
          from_node: "node-front-radar",
          network: "net-canfd-front",
          max_bandwidth_mbps: 5,
          domain: "domain-adas",
          resolved_owner: "team-adas",
          source_file: "physical/networks/buses.yaml",
        },
      ],
      power_rails: [
        {
          id: "rail-12v",
          name: "12V Primary Rail",
          voltage_v: 12,
          max_current_a: 25,
          mode_limits: {},
          domain: "domain-platform",
          resolved_owner: "team-platform",
          source_file: "physical/power/power.yaml",
        },
      ],
      power_channels: [
        {
          id: "ch-ccu",
          name: "CCU Power Feed",
          source: "rail-12v",
          targets: ["node-ccu"],
          voltage_v: 12,
          max_current_a: 15,
          mode_limits: {},
          domain: "domain-platform",
          resolved_owner: "team-platform",
          source_file: "physical/power/power.yaml",
        },
      ],
      function_allocations: [
        {
          id: "alloc-perception",
          function: "fn-perception",
          node: "node-front-radar",
          domain: "domain-adas",
          resolved_owner: "team-adas",
          source_file: "allocations/compute.yaml",
        },
        {
          id: "alloc-planning",
          function: "fn-planning",
          node: "node-ccu",
          domain: "domain-adas",
          resolved_owner: "team-adas",
          source_file: "allocations/compute.yaml",
        },
      ],
      interface_routes: [],
    },
    budgets: {
      network: {
        warning_pct: 70,
        error_pct: 90,
        networks: {
          "net-canfd-front": {
            id: "net-canfd-front",
            avg_mbps: 3.5,
            peak_mbps: 3.8,
            max_bandwidth_mbps: 5,
            avg_utilization_pct: 70,
            peak_utilization_pct: 76,
            status: "warning",
            interfaces: ["if-objects"],
          },
        },
        links: {},
        routes: {
          "if-objects": {
            interface_id: "if-objects",
            avg_mbps: 3.5,
            peak_mbps: 3.8,
            kind: "inferred",
            traversed_networks: ["net-canfd-front"],
            traversed_links: ["link-radar-canfd", "link-ccu-canfd"],
          },
        },
      },
      power: {
        power_modes: ["sleep", "normal", "peak"],
        warning_pct: 75,
        error_pct: 90,
        mode_thresholds: {},
        rails: {
          "rail-12v": {
            id: "rail-12v",
            voltage_v: 12,
            status: "ok",
            channels: ["ch-ccu"],
            modes: {
              sleep: {
                power_w: 0.24,
                current_a: 0.02,
                max_power_w: null,
                max_current_a: 25,
                power_utilization_pct: null,
                current_utilization_pct: 0.08,
                utilization_pct: 0.08,
                status: "ok",
              },
              normal: {
                power_w: 60,
                current_a: 5,
                max_power_w: null,
                max_current_a: 25,
                power_utilization_pct: null,
                current_utilization_pct: 20,
                utilization_pct: 20,
                status: "ok",
              },
              peak: {
                power_w: 90,
                current_a: 7.5,
                max_power_w: null,
                max_current_a: 25,
                power_utilization_pct: null,
                current_utilization_pct: 30,
                utilization_pct: 30,
                status: "ok",
              },
            },
          },
        },
        channels: {},
      },
      compute: {
        warning_pct: 75,
        error_pct: 95,
        nodes: {
          "node-ccu": {
            id: "node-ccu",
            dimensions: {
              cpu_cores: {
                demand: 2,
                capacity: 8,
                utilization_pct: 25,
                status: "ok",
              },
            },
            max_utilization_pct: 25,
            status: "ok",
            functions: ["fn-planning"],
            partitions: {},
          },
        },
      },
    },
    diagnostics: [
      {
        code: "network_budget_warning",
        severity: "warning",
        message: "Network 'net-canfd-front' peak utilization 76.0% exceeds 70% warning threshold",
        file: "physical/networks/buses.yaml",
        line: 4,
        entity_id: "net-canfd-front",
      },
    ],
    traceability: {
      "fn-perception": {
        entity_id: "fn-perception",
        kind: "logical_function",
        layer: "logical",
        upstream: [],
        downstream: ["if-objects", "fn-planning"],
        related: ["node-front-radar", "alloc-perception"],
      },
      "if-objects": {
        entity_id: "if-objects",
        kind: "interface",
        layer: "logical",
        upstream: ["fn-perception"],
        downstream: ["fn-planning"],
        related: ["net-canfd-front"],
      },
    },
    layouts: {},
    ...overrides,
  };
}

function createFakeBackend(options: {
  initialPath?: string | null;
  pickedPath?: string | null;
  snapshot: DesktopProjectSnapshot;
}): {
  backend: DesktopBackend;
  emitReload: (event: DesktopReloadEvent) => void;
  openProjectMock: ReturnType<typeof vi.fn>;
  reloadProjectMock: ReturnType<typeof vi.fn>;
} {
  let listener: ((event: DesktopReloadEvent) => void) | null = null;
  let currentSnapshot = options.snapshot;

  const openProjectMock = vi.fn(async (path: string) => {
    currentSnapshot = { ...currentSnapshot, project_path: path };
    return currentSnapshot;
  });

  const reloadProjectMock = vi.fn(async () => currentSnapshot);

  const backend: DesktopBackend = {
    getInitialProjectPath: vi.fn(async () => options.initialPath ?? null),
    pickProjectDirectory: vi.fn(async () => options.pickedPath ?? null),
    openProject: openProjectMock,
    reloadProject: reloadProjectMock,
    getGitStatus: vi.fn(async () => currentSnapshot.git_status),
    closeProject: vi.fn(async () => {}),
    onProjectReloaded: vi.fn(async (handler) => {
      listener = handler;
      return () => {
        listener = null;
      };
    }),
  };

  return {
    backend,
    emitReload: (event) => {
      if (event.kind === "reloaded") {
        currentSnapshot = event.snapshot;
      }
      listener?.(event);
    },
    openProjectMock,
    reloadProjectMock,
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Arction Desktop App", () => {
  it("opens a project via native folder picker, renders all four views, Budget dashboard, diagnostics, and Git status with zero outbound network calls", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const snapshot: DesktopProjectSnapshot = {
      project_path: "/workspace/ee-arch-example2",
      bundle: createDesktopFixtureBundle(),
      git_status: {
        is_git_repo: true,
        branch: "feat/zonal-power",
        modified_files: 2,
        repo_root: "/workspace/ee-arch-example2",
      },
      loaded_at_ms: 1735036800000,
    };

    const { backend, openProjectMock } = createFakeBackend({
      pickedPath: "/workspace/ee-arch-example2",
      snapshot,
    });

    render(<App backend={backend} />);

    expect(screen.getByText("Mode: Desktop IDE")).toBeTruthy();
    const openBtn = screen.getByRole("button", { name: /open project folder/i });
    fireEvent.click(openBtn);

    await waitFor(() => {
      expect(openProjectMock).toHaveBeenCalledWith("/workspace/ee-arch-example2");
    });

    expect(
      screen.getByRole("heading", { name: "Demo Zonal Vehicle E/E" }),
    ).toBeTruthy();

    // All four views are available and switchable
    for (const viewLabel of [
      "Logical Interfaces",
      "Communication Topology",
      "Power Topology",
      "Allocation & Load",
    ]) {
      const tab = screen.getByRole("tab", { name: viewLabel });
      fireEvent.click(tab);
      expect(tab.getAttribute("aria-selected")).toBe("true");
    }

    // Budget dashboard and diagnostics panel render
    const dashboard = screen.getByTestId("budget-dashboard");
    expect(within(dashboard).getByTestId("summary-warning-count").textContent).toBe("1");
    expect(within(dashboard).getByTestId("diagnostics-section")).toBeTruthy();
    expect(within(dashboard).getByText("network_budget_warning")).toBeTruthy();

    // Status bar displays Git branch, modified file count, project path, and offline indicator
    const statusBar = screen.getByTestId("desktop-status-bar");
    expect(within(statusBar).getByTestId("status-project-path").textContent).toContain(
      "/workspace/ee-arch-example2",
    );
    expect(within(statusBar).getByTestId("status-git").textContent).toContain(
      "feat/zonal-power",
    );
    expect(within(statusBar).getByTestId("status-git").textContent).toContain(
      "2 modified",
    );
    expect(within(statusBar).getByTestId("status-offline").textContent).toContain(
      "Offline",
    );

    // Zero outbound network calls
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("auto-opens a project passed via initial path argument and degrades gracefully for non-Git folders", async () => {
    const nonGitStatus: GitStatus = {
      is_git_repo: false,
      branch: null,
      modified_files: 0,
      repo_root: null,
    };
    const snapshot: DesktopProjectSnapshot = {
      project_path: "/tmp/offline-non-git-arch",
      bundle: createDesktopFixtureBundle(),
      git_status: nonGitStatus,
      loaded_at_ms: 1735036800000,
    };

    const { backend, openProjectMock } = createFakeBackend({
      initialPath: "/tmp/offline-non-git-arch",
      snapshot,
    });

    render(<App backend={backend} />);

    await waitFor(() => {
      expect(openProjectMock).toHaveBeenCalledWith("/tmp/offline-non-git-arch");
    });

    const statusBar = screen.getByTestId("desktop-status-bar");
    expect(within(statusBar).getByTestId("status-git").textContent).toContain(
      "Not a Git repository",
    );
  });

  it("live-reloads model, diagnostics, and Git status while preserving active view and selected entity context", async () => {
    const initialBundle = createDesktopFixtureBundle();
    const snapshot: DesktopProjectSnapshot = {
      project_path: "/workspace/demo-arch",
      bundle: initialBundle,
      git_status: {
        is_git_repo: true,
        branch: "main",
        modified_files: 0,
        repo_root: "/workspace/demo-arch",
      },
      loaded_at_ms: 1735036800000,
    };

    const { backend, emitReload } = createFakeBackend({
      initialPath: "/workspace/demo-arch",
      snapshot,
    });

    render(<App backend={backend} />);

    await waitFor(() => {
      expect(
        screen.getByRole("heading", { name: "Demo Zonal Vehicle E/E" }),
      ).toBeTruthy();
    });

    // Switch to Logical Interfaces tab and select fn-perception to open inspector + traceability
    const logicalTab = screen.getByRole("tab", { name: "Logical Interfaces" });
    fireEvent.click(logicalTab);
    expect(logicalTab.getAttribute("aria-selected")).toBe("true");

    const explorer = screen.getByTestId("search-results");
    const perceptionBtn = within(explorer).getByRole("button", {
      name: /Front Perception/i,
    });
    fireEvent.click(perceptionBtn);
    expect(perceptionBtn.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTestId("entity-inspector")).toBeTruthy();

    // Simulate external editor saving logical/adas.yaml with a new error diagnostic & renamed function
    const reloadedBundle = createDesktopFixtureBundle({
      status: "error",
      summary: {
        ...initialBundle.summary,
        errors: 1,
        warnings: 1,
      },
      diagnostics: [
        ...initialBundle.diagnostics,
        {
          code: "broken_reference",
          severity: "error",
          message: "Interface 'if-objects' references missing consumer 'fn-ghost'",
          file: "logical/adas.yaml",
          line: 12,
          entity_id: "if-objects",
        },
      ],
    });
    reloadedBundle.model.functions[0] = {
      ...reloadedBundle.model.functions[0],
      name: "Front Perception v2",
    };

    act(() => {
      emitReload({
        kind: "reloaded",
        changed_paths: ["logical/adas.yaml"],
        snapshot: {
          project_path: "/workspace/demo-arch",
          bundle: reloadedBundle,
          git_status: {
            is_git_repo: true,
            branch: "main",
            modified_files: 1,
            repo_root: "/workspace/demo-arch",
          },
          loaded_at_ms: 1735036805000,
        },
      });
    });

    // Active view AND selected entity context are preserved across reload
    expect(
      screen
        .getByRole("tab", { name: "Logical Interfaces" })
        .getAttribute("aria-selected"),
    ).toBe("true");
    const inspector = screen.getByTestId("entity-inspector");
    expect(within(inspector).getByText("Front Perception v2")).toBeTruthy();

    // Diagnostics and Git status updated automatically
    const dashboard = screen.getByTestId("budget-dashboard");
    expect(within(dashboard).getByTestId("summary-error-count").textContent).toBe("1");
    expect(within(dashboard).getByText("broken_reference")).toBeTruthy();
    expect(
      within(screen.getByTestId("desktop-status-bar")).getByTestId("status-git")
        .textContent,
    ).toContain("1 modified");

    // Simulate a temporary manifest parse error during live reload: workspace stays open + banner appears
    act(() => {
      emitReload({
        kind: "reload_error",
        project_path: "/workspace/demo-arch",
        message: "Failed to parse arction.yaml",
        diagnostics: [
          {
            code: "yaml_parse_error",
            severity: "error",
            message: "expected mapping in arction.yaml",
            file: "arction.yaml",
            line: 1,
            entity_id: null,
          },
        ],
        git_status: {
          is_git_repo: true,
          branch: "main",
          modified_files: 2,
          repo_root: "/workspace/demo-arch",
        },
        changed_paths: ["arction.yaml"],
      });
    });

    const reloadBanner = screen.getByTestId("desktop-reload-error-banner");
    expect(reloadBanner.textContent).toContain("Failed to parse arction.yaml");
    expect(screen.getByTestId("entity-inspector")).toBeTruthy();

    // Simulate external editor deleting the selected entity: selection clears cleanly without crashing
    const prunedBundle = createDesktopFixtureBundle();
    prunedBundle.model.functions = prunedBundle.model.functions.filter(
      (fn) => fn.id !== "fn-perception",
    );
    act(() => {
      emitReload({
        kind: "reloaded",
        changed_paths: ["logical/adas.yaml"],
        snapshot: {
          project_path: "/workspace/demo-arch",
          bundle: prunedBundle,
          git_status: {
            is_git_repo: true,
            branch: "main",
            modified_files: 1,
            repo_root: "/workspace/demo-arch",
          },
          loaded_at_ms: 1735036810000,
        },
      });
    });

    expect(screen.queryByTestId("desktop-reload-error-banner")).toBeNull();
    expect(screen.queryByTestId("entity-inspector")).toBeNull();
  });
});
