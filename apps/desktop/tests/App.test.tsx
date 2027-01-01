import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PagesModelBundle } from "@arction/ui";
import { createFixtureBundle } from "../../../packages/ui/tests/fixtureModel";
import { App } from "../src/App";
import type {
  DesktopBackend,
  DesktopProjectSnapshot,
  DesktopReloadEvent,
  GitStatus,
} from "../src/ipc";
import { createMockDesktopBackend } from "./mockBackend";

function createDesktopFixtureBundle(
  overrides: Partial<PagesModelBundle> = {},
): PagesModelBundle {
  const base = createFixtureBundle();
  return {
    ...base,
    project: {
      ...base.project,
      description: "Test fixture for Arction Desktop",
    },
    summary: {
      ...base.summary,
      errors: 0,
      warnings: 1,
    },
    problems: [
      {
        code: "network_budget_warning",
        severity: "warning",
        message: "CAN-FD Front utilization at 76% exceeds warning threshold 70%",
        file: "physical/networks/canfd.yaml",
        line: 3,
        entity_id: "net-canfd-front",
      },
    ],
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

  const backend = createMockDesktopBackend({
    getInitialProjectPath: vi.fn(async () => options.initialPath ?? null),
    pickProjectDirectory: vi.fn(async () => options.pickedPath ?? null),
    openProject: openProjectMock,
    reloadProject: reloadProjectMock,
    listGitRefs: vi.fn(async () => ["HEAD", "main"]),
    getGitStatus: vi.fn(async () => currentSnapshot.git_status),
    onProjectReloaded: vi.fn(async (handler) => {
      listener = handler;
      return () => {
        listener = null;
      };
    }),
    patchEntityFields: vi.fn(async (entityId) => ({
      outcome: {
        entity_id: entityId,
        kind: "logical_function" as const,
        file: "logical/adas.yaml",
        span: { start_line: 1, end_line: 5 },
      },
      snapshot: currentSnapshot,
    })),
    updateComputePartition: vi.fn(async (nodeId) => ({
      outcome: {
        entity_id: nodeId,
        kind: "node" as const,
        file: "physical/nodes/compute.yaml",
        span: { start_line: 1, end_line: 10 },
      },
      snapshot: currentSnapshot,
    })),
    setNodeComputePartitions: vi.fn(async (nodeId) => ({
      outcome: {
        entity_id: nodeId,
        kind: "node" as const,
        file: "physical/nodes/compute.yaml",
        span: { start_line: 1, end_line: 10 },
      },
      snapshot: currentSnapshot,
    })),
    createEntity: vi.fn(async (kind, data) => ({
      outcome: {
        entity_id: String(data.id ?? "new-entity"),
        kind,
        file: "logical/adas.yaml",
        span: { start_line: 1, end_line: 5 },
      },
      snapshot: currentSnapshot,
    })),
    deleteEntity: vi.fn(async (entityId) => ({
      outcome: {
        entity_id: entityId,
        kind: "interface" as const,
        file: "logical/adas.yaml",
      },
      snapshot: currentSnapshot,
    })),
    upsertViewLayout: vi.fn(async (view, nodes) => ({
      layout: { view, nodes },
      snapshot: currentSnapshot,
    })),
    resetViewLayout: vi.fn(async () => ({
      removed: true,
      snapshot: currentSnapshot,
    })),
    readProjectFile: vi.fn(async (relPath) => ({
      rel_path: relPath,
      content: "functions:\n  - id: fn-perception\n    name: Front Perception\n",
    })),
    writeProjectFile: vi.fn(async (relPath, content) => ({
      rel_path: relPath,
      content,
      snapshot: currentSnapshot,
    })),
  });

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
  it("opens a project via native folder picker, renders all four views, Budget dashboard, problems, and Git status with zero outbound network calls", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const snapshot: DesktopProjectSnapshot = {
      project_path: "/workspace/tests/fixtures/zonal-vehicle",
      bundle: createDesktopFixtureBundle(),
      git_status: {
        is_git_repo: true,
        branch: "feat/zonal-power",
        modified_files: 2,
        repo_root: "/workspace/tests/fixtures/zonal-vehicle",
      },
      loaded_at_ms: 1735036800000,
    };

    const { backend, openProjectMock } = createFakeBackend({
      pickedPath: "/workspace/tests/fixtures/zonal-vehicle",
      snapshot,
    });

    render(<App backend={backend} />);

    expect(screen.getByText("Mode: Desktop IDE")).toBeTruthy();
    const openBtn = screen.getByRole("button", { name: /open project folder/i });
    fireEvent.click(openBtn);

    await waitFor(() => {
      expect(openProjectMock).toHaveBeenCalledWith("/workspace/tests/fixtures/zonal-vehicle");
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

    // Budget dashboard and problems panel render
    const dashboard = screen.getByTestId("budget-dashboard");
    expect(within(dashboard).getByTestId("summary-warning-count").textContent).toBe("1");
    expect(within(dashboard).getByTestId("problems-section")).toBeTruthy();
    expect(within(dashboard).getByText("network_budget_warning")).toBeTruthy();

    // Status bar displays Git branch, modified file count, project path, and offline indicator
    const statusBar = screen.getByTestId("desktop-status-bar");
    expect(within(statusBar).getByTestId("status-project-path").textContent).toContain(
      "/workspace/tests/fixtures/zonal-vehicle",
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

  it("live-reloads model, problems, and Git status while preserving active view and selected entity context", async () => {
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

    // Simulate external editor saving logical/adas.yaml with a new error problem & renamed function
    const reloadedBundle = createDesktopFixtureBundle({
      status: "error",
      summary: {
        ...initialBundle.summary,
        errors: 1,
        warnings: 1,
      },
      problems: [
        ...initialBundle.problems,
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

    // Problems and Git status updated automatically
    const dashboard = screen.getByTestId("budget-dashboard");
    expect(within(dashboard).getByTestId("summary-error-count").textContent).toBe("1");
    expect(within(dashboard).getByText("broken_reference")).toBeTruthy();
    expect(
      within(screen.getByTestId("desktop-status-bar")).getByTestId("status-git")
        .textContent,
    ).toContain("1 modified");

    // Simulate a temporary manifest parse error during live reload: Architecture Project stays open + banner appears
    act(() => {
      emitReload({
        kind: "reload_error",
        project_path: "/workspace/demo-arch",
        message: "Failed to parse arction.yaml",
        problems: [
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
    expect(reloadBanner.textContent).toContain("Problems (1): expected mapping in arction.yaml");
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

  it("displays an open-error banner when switching to an invalid folder while a project is already open, and retains failed startup path input", async () => {
    const initialSnapshot: DesktopProjectSnapshot = {
      project_path: "/workspace/valid-arch",
      bundle: createDesktopFixtureBundle(),
      git_status: {
        is_git_repo: true,
        branch: "main",
        modified_files: 0,
        repo_root: "/workspace/valid-arch",
      },
      loaded_at_ms: 1735036800000,
    };

    const { backend, openProjectMock } = createFakeBackend({
      initialPath: "/workspace/valid-arch",
      pickedPath: "/workspace/broken-arch",
      snapshot: initialSnapshot,
    });

    render(<App backend={backend} />);

    await waitFor(() => {
      expect(
        screen.getByRole("heading", { name: "Demo Zonal Vehicle E/E" }),
      ).toBeTruthy();
    });

    openProjectMock.mockRejectedValueOnce({
      code: "project_load_failed",
      message: "Missing arction.yaml manifest",
      problems: [
        {
          code: "manifest_not_found",
          severity: "error",
          message: "arction.yaml not found",
          file: "arction.yaml",
          line: null,
          entity_id: null,
        },
      ],
    });

    fireEvent.change(screen.getByLabelText("Project actions"), { target: { value: "open" } });

    const openBanner = await screen.findByTestId("desktop-open-error-banner");
    expect(openBanner.textContent).toContain("Missing arction.yaml manifest");
    expect(openBanner.textContent).toContain("Problems (1): arction.yaml not found");
    // Previously loaded Architecture Project stays visible
    expect(
      screen.getByRole("heading", { name: "Demo Zonal Vehicle E/E" }),
    ).toBeTruthy();

    fireEvent.click(within(openBanner).getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByTestId("desktop-open-error-banner")).toBeNull();

    cleanup();

    // Failing initial CLI path keeps the path populated in the empty-state input for retry
    const failedBackend = createFakeBackend({
      initialPath: "/tmp/missing-project",
      snapshot: initialSnapshot,
    });
    failedBackend.openProjectMock.mockRejectedValueOnce({
      code: "invalid_project_path",
      message: "Architecture Project directory '/tmp/missing-project' does not exist",
    });

    render(<App backend={failedBackend.backend} />);

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain(
        "/tmp/missing-project",
      );
    });
    const pathInput = screen.getByLabelText(
      "Architecture Project Path",
    ) as HTMLInputElement;
    expect(pathInput.value).toBe("/tmp/missing-project");
  });

  it("ignores stale reload events from other projects and sanitizes removed Domain filters on live reload", async () => {
    const initialBundle = createDesktopFixtureBundle();
    const snapshot: DesktopProjectSnapshot = {
      project_path: "/workspace/project-b",
      bundle: initialBundle,
      git_status: {
        is_git_repo: true,
        branch: "main",
        modified_files: 0,
        repo_root: "/workspace/project-b",
      },
      loaded_at_ms: 1735036800000,
    };

    const { backend, emitReload } = createFakeBackend({
      initialPath: "/workspace/project-b",
      snapshot,
    });

    render(<App backend={backend} />);

    await waitFor(() => {
      expect(
        screen.getByRole("heading", { name: "Demo Zonal Vehicle E/E" }),
      ).toBeTruthy();
    });

    // Stale events belonging to a different project must be ignored
    const otherProjectBundle = createDesktopFixtureBundle({
      project: {
        id: "other-proj",
        name: "Stale Project A",
        description: null,
      },
    });
    act(() => {
      emitReload({
        kind: "reloaded",
        changed_paths: ["logical/stale.yaml"],
        snapshot: {
          project_path: "/workspace/project-a",
          bundle: otherProjectBundle,
          git_status: snapshot.git_status,
          loaded_at_ms: 1735036801000,
        },
      });
      emitReload({
        kind: "reload_error",
        project_path: "/workspace/project-a",
        message: "Stale parse error from project A",
        problems: [],
        git_status: snapshot.git_status,
        changed_paths: ["arction.yaml"],
      });
    });

    expect(
      screen.getByRole("heading", { name: "Demo Zonal Vehicle E/E" }),
    ).toBeTruthy();
    expect(screen.queryByTestId("desktop-reload-error-banner")).toBeNull();

    // Filter by domain-adas, then live-reload a model where domain-adas was removed
    const domainSelect = screen.getByLabelText("Domain Filter") as HTMLSelectElement;
    fireEvent.change(domainSelect, { target: { value: "domain-adas" } });
    expect(domainSelect.value).toBe("domain-adas");

    const renamedDomainBundle = createDesktopFixtureBundle();
    renamedDomainBundle.model.domains = renamedDomainBundle.model.domains.filter(
      (d) => d.id !== "domain-adas",
    );

    act(() => {
      emitReload({
        kind: "reloaded",
        changed_paths: ["teams.yaml"],
        snapshot: {
          project_path: "/workspace/project-b",
          bundle: renamedDomainBundle,
          git_status: snapshot.git_status,
          loaded_at_ms: 1735036802000,
        },
      });
    });

    // Stale filter clears back to "All Domains" so the Explorer does not blank out
    expect(
      (screen.getByLabelText("Domain Filter") as HTMLSelectElement).value,
    ).toBe("");
    const explorer = screen.getByTestId("search-results");
    expect(within(explorer).getByText("Central Compute Unit")).toBeTruthy();
  });
});

it("repairs CODEOWNERS drift offline even outside Git and reports unavailable ownership", async () => {
  const snapshot: DesktopProjectSnapshot = {
    project_path: "/workspace/car",
    bundle: createDesktopFixtureBundle(),
    git_status: { is_git_repo: false, branch: null, modified_files: 0, repo_root: null },
    codeowners: { status: "drift" },
    loaded_at_ms: 1,
  };
  const { backend, emitReload } = createFakeBackend({ snapshot, initialPath: snapshot.project_path });
  backend.syncCodeowners = async () => ({
    project_path: snapshot.project_path,
    git_status: snapshot.git_status,
    codeowners: { status: "current" },
  });
  render(<App backend={backend} />);
  await screen.findByTestId("search-results");
  const bar = within(screen.getByTestId("desktop-status-bar"));
  expect(bar.getByText("CODEOWNERS out of date")).toBeTruthy();
  act(() => emitReload({
    kind: "reload_error",
    project_path: snapshot.project_path,
    git_status: snapshot.git_status,
    message: "Invalid layout override",
    problems: [],
    changed_paths: [".arction/views/logical.layout.yaml"],
  }));
  fireEvent.click(await bar.findByRole("button", { name: "Sync CODEOWNERS" }));
  expect(await bar.findByText("CODEOWNERS current")).toBeTruthy();
  expect(screen.getByRole("heading", { name: "Demo Zonal Vehicle E/E" })).toBeTruthy();
  expect(screen.getByTestId("desktop-reload-error-banner").textContent).toContain("Invalid layout override");
  expect(screen.getByTestId("desktop-reload-error-banner").textContent).not.toContain("Problems");
  act(() => emitReload({
    kind: "reloaded", changed_paths: ["teams.yaml"],
    snapshot: { ...snapshot, codeowners: { status: "unavailable", message: "Missing github_team" } },
  }));
  expect(bar.getByTitle("Missing github_team").textContent).toContain("unavailable");
  expect(bar.queryByRole("button", { name: "Sync CODEOWNERS" })).toBeNull();
});

it("groups project actions and governance creation in the header across diagram views", async () => {
  const snapshot: DesktopProjectSnapshot = {
    project_path: "/workspace/car", bundle: createDesktopFixtureBundle(), loaded_at_ms: 1,
    git_status: { is_git_repo: false, branch: null, modified_files: 0, repo_root: null },
  };
  const { backend, reloadProjectMock } = createFakeBackend({ snapshot, initialPath: snapshot.project_path });
  render(<App backend={backend} />);
  await screen.findByTestId("search-results");
  const header = within(screen.getByRole("region", { name: "Search and Filters" }));
  const files = header.getByLabelText("Project actions");
  expect(files.textContent).toMatch(/New Project….*Open Folder….*Reload/);
  fireEvent.change(files, { target: { value: "reload" } });
  await waitFor(() => expect(reloadProjectMock).toHaveBeenCalled());
  fireEvent.click(screen.getByRole("tab", { name: "Power Topology" }));
  fireEvent.change(header.getByLabelText("Create entity"), { target: { value: "team" } });
  expect(screen.getByRole("dialog", { name: "Create Team" })).toBeTruthy();
});

it("keeps a dirty layout open for explicit discard when its PDU disappears on reload", async () => {
  const bundle = createDesktopFixtureBundle({ schema_version: 2 });
  bundle.model.interfaces.push({
    id: "stream", name: "Video", kind: "signal", consumers: [], source_file: "logical/video.yaml",
    payload_bytes: 1,
  });
  bundle.model.pdus = [{
    id: "pdu-stream", name: "Video PDU", length_kind: "fixed", length_bytes: 2,
    source_file: "communication/video.yaml",
    mappings: [{ interface: "stream", start_bit: 0, byte_order: "little_endian" }],
  }];
  const snapshot: DesktopProjectSnapshot = {
    project_path: "/workspace/car", bundle, loaded_at_ms: 1,
    git_status: { is_git_repo: false, branch: null, modified_files: 0, repo_root: null },
  };
  const { backend, emitReload } = createFakeBackend({ snapshot, initialPath: snapshot.project_path });
  render(<App backend={backend} />);
  const results = await screen.findByTestId("search-results");
  fireEvent.click(within(results).getByText("pdu-stream"));
  fireEvent.click(await screen.findByRole("button", { name: "Bit Layout…" }));
  fireEvent.click(screen.getByLabelText("Byte 1, bit 0 · Free"));
  await act(async () => emitReload({
    kind: "reloaded", changed_paths: ["communication/video.yaml"],
    snapshot: { ...snapshot, bundle: { ...bundle, model: { ...bundle.model, pdus: [] } } },
  }));
  const modal = within(screen.getByRole("dialog", { name: "Bit Layout" }));
  expect(modal.getByRole("alert").textContent).toMatch(/removed or renamed/);
  expect(modal.getByLabelText("Byte 1, bit 0 · stream")).toBeTruthy();
  expect((modal.getByRole("button", { name: "Save Layout" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(modal.getByRole("button", { name: "Cancel" }));
  fireEvent.click(modal.getByRole("button", { name: "Discard Changes" }));
  expect(screen.queryByRole("dialog", { name: "Bit Layout" })).toBeNull();
});

it("refreshes clean inspector fields and requires explicit overwrite for conflicts", async () => {
  const snapshot: DesktopProjectSnapshot = {
    project_path: "/workspace/car", bundle: createDesktopFixtureBundle(), loaded_at_ms: 1,
    git_status: { is_git_repo: false, branch: null, modified_files: 0, repo_root: null },
  };
  const { backend, emitReload } = createFakeBackend({ snapshot, initialPath: snapshot.project_path });
  render(<App backend={backend} />);
  fireEvent.click(within(await screen.findByTestId("search-results")).getByText("node-ccu"));
  const form = within(screen.getByTestId("entity-authoring-form"));
  const reload = async (name: string) => {
    const bundle = structuredClone(snapshot.bundle);
    bundle.model.nodes.find(n => n.id === "node-ccu")!.name = name;
    await act(async () => emitReload({ kind: "reloaded", changed_paths: ["physical/nodes/compute.yaml"],
      snapshot: { ...snapshot, bundle } }));
  };
  await reload("New CCU");
  expect((form.getByLabelText("Name") as HTMLInputElement).value).toBe("New CCU");
  expect(form.queryByTestId("authoring-disk-changed-notice")).toBeNull();
  fireEvent.change(form.getByLabelText("Name"), { target: { value: "Local" } });
  await reload("Another CCU");
  expect((form.getByRole("button", { name: "Save Changes" }) as HTMLButtonElement).disabled).toBe(true);
  expect(form.getByRole("button", { name: "Overwrite Disk" })).toBeTruthy();
});

it("recovers a draft for copying or discard after an external ID change", async () => {
  const snapshot: DesktopProjectSnapshot = {
    project_path: "/workspace/car", bundle: createDesktopFixtureBundle(), loaded_at_ms: 1,
    git_status: { is_git_repo: false, branch: null, modified_files: 0, repo_root: null },
  };
  const { backend, emitReload } = createFakeBackend({ snapshot, initialPath: snapshot.project_path });
  render(<App backend={backend} />);
  fireEvent.click(within(await screen.findByTestId("search-results")).getByText("node-ccu"));
  fireEvent.change(within(screen.getByTestId("entity-authoring-form")).getByLabelText("Name"),
    { target: { value: "Local unsaved name" } });
  const bundle = structuredClone(snapshot.bundle);
  bundle.model.nodes.find(n => n.id === "node-ccu")!.id = "node-replacement";
  await act(async () => emitReload({ kind: "reloaded", changed_paths: ["physical/nodes/compute.yaml"],
    snapshot: { ...snapshot, bundle } }));
  const recovery = screen.getByLabelText("Recovered draft for node-ccu") as HTMLTextAreaElement;
  expect(recovery.value).toContain("Local unsaved name");
  expect(recovery.readOnly).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Discard recovered draft" }));
  expect(recovery.isConnected).toBe(false);
});
