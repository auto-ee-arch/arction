import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EntityKind, PagesModelBundle } from "@arction/ui";
import { createFixtureBundle } from "../../../packages/ui/tests/fixtureModel";
import { App } from "../src/App";
import type {
  DesktopProjectSnapshot,
  InitProjectRequest,
} from "../src/ipc";
import { createMockDesktopBackend } from "./mockBackend";

function createBlankBundle(): PagesModelBundle {
  const base = createFixtureBundle();
  return {
    ...base,
    project: { id: "blank-ev", name: "Blank EV", description: null },
    status: "ok",
    summary: {
      errors: 0,
      warnings: 0,
      entities: {
        teams: 1,
        domains: 1,
        functions: 0,
        interfaces: 0,
        nodes: 0,
        networks: 0,
        links: 0,
        power_rails: 0,
        power_channels: 0,
        function_allocations: 0,
        interface_routes: 0,
      },
    },
    model: {
      teams: [base.model.teams[0]],
      domains: [base.model.domains[0]],
      functions: [],
      interfaces: [],
      nodes: [],
      networks: [],
      links: [],
      power_rails: [],
      power_channels: [],
      function_allocations: [],
      interface_routes: [],
    },
    budgets: {
      network: { warning_pct: 70, error_pct: 85, networks: {}, links: {}, routes: {} },
      power: {
        power_modes: ["sleep", "standby", "normal", "peak"],
        warning_pct: 80,
        error_pct: 95,
        mode_thresholds: {},
        rails: {},
        channels: {},
      },
      compute: { warning_pct: 80, error_pct: 95, nodes: {} },
    },
    problems: [],
    traceability: {},
    layouts: {},
  };
}

function createStatefulGuideBackend(initialBundle: PagesModelBundle, projectPath: string) {
  let snapshot: DesktopProjectSnapshot = {
    project_path: projectPath,
    bundle: structuredClone(initialBundle),
    git_status: {
      is_git_repo: false,
      branch: null,
      modified_files: 0,
      repo_root: null,
    },
    loaded_at_ms: 1735036800000,
  };

  const writeProjectFile = vi.fn();

  const createEntity = vi.fn(async (kind: EntityKind, data: Record<string, unknown>) => {
    const next = structuredClone(snapshot.bundle);
    const id = String(data.id);
    const name = String(data.name ?? id);
    if (kind === "node") {
      next.model.nodes.push({
        id,
        name,
        kind: (data.kind as "ecu") ?? "ecu",
        domain: (data.domain as string) ?? "domain-adas",
        voltage_v: Number(data.voltage_v ?? 12),
        power_draw: {},
        partitions: [],
        source_file: "physical/nodes/nodes.yaml",
      });
    } else if (kind === "network") {
      next.model.networks.push({
        id,
        name,
        technology: String(data.technology ?? "ethernet"),
        max_bandwidth_mbps: Number(data.max_bandwidth_mbps ?? 1000),
        domain: (data.domain as string) ?? "domain-adas",
        source_file: "physical/networks/networks.yaml",
      });
    } else if (kind === "link") {
      next.model.links.push({
        id,
        name,
        from_node: String(data.from_node),
        to_node: data.to_node ? String(data.to_node) : null,
        network: data.network ? String(data.network) : null,
        domain: (data.domain as string) ?? "domain-adas",
        source_file: "physical/networks/networks.yaml",
      });
    } else if (kind === "power_rail") {
      next.model.power_rails.push({
        id,
        name,
        voltage_v: Number(data.voltage_v ?? 12),
        mode_limits: {},
        domain: (data.domain as string) ?? "domain-adas",
        source_file: "physical/power/power_rails.yaml",
      });
    } else if (kind === "power_channel") {
      next.model.power_channels.push({
        id,
        name,
        source: String(data.source),
        targets: Array.isArray(data.targets) ? data.targets.map(String) : [],
        mode_limits: {},
        domain: (data.domain as string) ?? "domain-adas",
        source_file: "physical/power/power_rails.yaml",
      });
    } else if (kind === "logical_function") {
      next.model.functions.push({
        id,
        name,
        domain: (data.domain as string) ?? "domain-adas",
        source_file: "logical/functions.yaml",
      });
    } else if (kind === "interface") {
      next.model.interfaces.push({
        id,
        name,
        kind: "service",
        producer: String(data.producer ?? ""),
        consumers: Array.isArray(data.consumers) ? data.consumers.map(String) : [],
        domain: (data.domain as string) ?? "domain-adas",
        source_file: "logical/functions.yaml",
      });
    } else if (kind === "function_allocation") {
      next.model.function_allocations.push({
        id,
        function: String(data.function),
        node: String(data.node),
        domain: (data.domain as string) ?? "domain-adas",
        source_file: "allocations/function_allocations.yaml",
      });
    }
    snapshot = { ...snapshot, bundle: next };
    return {
      outcome: { entity_id: id, kind, file: "arction.yaml" },
      snapshot,
    };
  });

  const backend = createMockDesktopBackend({
    openProject: vi.fn(async (path: string) => ({
      ...snapshot,
      project_path: path,
    })),
    previewInitProject: vi.fn(async (req: InitProjectRequest) => ({
      target_dir: req.target_dir,
      schema_version: 2,
      planned_files: ["arction.yaml", "teams.yaml"],
      status: "ok" as const,
      problems: [],
      conflicts: [],
      can_create: true,
    })),
    initProject: vi.fn(async (req: InitProjectRequest) => {
      snapshot = { ...snapshot, project_path: req.target_dir };
      return {
        outcome: {
          target_dir: req.target_dir,
          created_files: ["arction.yaml", "teams.yaml"],
          status: "ok" as const,
          problems: [],
        },
        snapshot,
      };
    }),
    reloadProject: vi.fn(async () => snapshot),
    listGitRefs: vi.fn(async () => []),
    getGitStatus: vi.fn(async () => snapshot.git_status),
    createEntity,
    writeProjectFile,
  });

  return { backend, createEntity, writeProjectFile };
}

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe("Live BundleModel-derived Setup Guide", () => {
  it("auto-opens on newly initialized project, switches views and opens modals on step clicks, updates live to 7/7, and persists dismissal only in localStorage", async () => {
    const projectPath = "/tmp/blank-ev-guide";
    const { backend, writeProjectFile } = createStatefulGuideBackend(
      createBlankBundle(),
      projectPath,
    );
    render(<App backend={backend} />);

    // Create a blank project through the 5-step wizard
    fireEvent.click(screen.getAllByRole("button", { name: /new project/i })[0]);
    const wizard = screen.getByRole("dialog", { name: /new architecture project/i });
    fireEvent.change(within(wizard).getByLabelText("Target Directory"), {
      target: { value: projectPath },
    });
    fireEvent.click(within(wizard).getByLabelText(/blank/i));
    fireEvent.click(within(wizard).getByRole("button", { name: /^next$/i }));
    fireEvent.click(within(wizard).getByRole("button", { name: /^next$/i }));
    fireEvent.click(within(wizard).getByRole("button", { name: /^next$/i }));
    fireEvent.click(within(wizard).getByRole("button", { name: /^next$/i }));

    await within(wizard).findByText("arction.yaml");
    fireEvent.click(
      within(wizard).getByRole("button", { name: /create & open project/i }),
    );

    // Setup Guide auto-opens with live progress (Governance only = 1 / 7; Zero Errors requires non-empty model)
    const guide = await screen.findByTestId("setup-guide");
    expect(within(guide).getByTestId("setup-guide-progress").textContent).toContain(
      "1 / 7",
    );

    // Step 2 (Physical Nodes): click -> opens Create Node on Communication Topology
    fireEvent.click(within(guide).getByTestId("setup-step-nodes"));
    expect(
      screen
        .getByRole("tab", { name: "Communication Topology" })
        .getAttribute("aria-selected"),
    ).toBe("true");
    // Toolbar button label is consistent with Setup Guide ("Network")
    expect(screen.getByRole("button", { name: "+ Add Network" })).toBeTruthy();

    const nodeModal = screen.getByRole("dialog", { name: /create node/i });
    fireEvent.change(within(nodeModal).getByLabelText(/^id$/i), {
      target: { value: "node-ecu" },
    });
    fireEvent.change(within(nodeModal).getByLabelText(/^name$/i), {
      target: { value: "Main ECU" },
    });
    fireEvent.click(within(nodeModal).getByRole("button", { name: /^create$/i }));

    // With 1 Node and 0 errors, Governance + Nodes + Zero Errors = 3 / 7
    await waitFor(() => {
      expect(within(guide).getByTestId("setup-guide-progress").textContent).toContain(
        "3 / 7",
      );
    });

    // Step 3 (Communication) with only 1 Node and 0 Bus Networks guides creating a 2nd Node instead of dead-end Link
    fireEvent.click(within(guide).getByTestId("setup-step-communication"));
    const nodeModal2 = screen.getByRole("dialog", { name: /create node/i });
    fireEvent.change(within(nodeModal2).getByLabelText(/^id$/i), {
      target: { value: "node-sensor" },
    });
    fireEvent.change(within(nodeModal2).getByLabelText(/^name$/i), {
      target: { value: "Front Sensor" },
    });
    fireEvent.click(within(nodeModal2).getByRole("button", { name: /^create$/i }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: /create node/i })).toBeNull();
    });

    // Step 3 (Communication) now has 2 Nodes -> opens Create Link and completes Communication milestone
    fireEvent.click(within(guide).getByTestId("setup-step-communication"));
    const linkModal = screen.getByRole("dialog", { name: /create link/i });
    fireEvent.change(within(linkModal).getByLabelText(/^id$/i), {
      target: { value: "link-ecu-sensor" },
    });
    fireEvent.change(within(linkModal).getByLabelText(/to_node/i), {
      target: { value: "node-sensor" },
    });
    fireEvent.click(within(linkModal).getByRole("button", { name: /^create$/i }));

    await waitFor(() => {
      expect(within(guide).getByTestId("setup-guide-progress").textContent).toContain(
        "4 / 7",
      );
    });

    // Step 4 (Power): clicking switches directly to Power Topology & opens Create PowerRail
    fireEvent.click(within(guide).getByTestId("setup-step-power"));
    expect(
      screen
        .getByRole("tab", { name: "Power Topology" })
        .getAttribute("aria-selected"),
    ).toBe("true");
    const railModal = screen.getByRole("dialog", { name: /create powerrail/i });
    fireEvent.change(within(railModal).getByLabelText(/^id$/i), {
      target: { value: "rail-12v" },
    });
    fireEvent.change(within(railModal).getByLabelText(/^name$/i), {
      target: { value: "12V Rail" },
    });
    fireEvent.click(within(railModal).getByRole("button", { name: /^create$/i }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: /create powerrail/i })).toBeNull();
    });

    // Clicking Power step again (rail exists, channel missing) opens Create PowerChannel
    fireEvent.click(within(guide).getByTestId("setup-step-power"));
    const chModal = screen.getByRole("dialog", { name: /create powerchannel/i });
    fireEvent.change(within(chModal).getByLabelText(/^id$/i), {
      target: { value: "ch-main" },
    });
    fireEvent.change(within(chModal).getByLabelText(/^name$/i), {
      target: { value: "Main Feed" },
    });
    fireEvent.click(within(chModal).getByRole("button", { name: /^create$/i }));

    await waitFor(() => {
      expect(within(guide).getByTestId("setup-guide-progress").textContent).toContain(
        "5 / 7",
      );
    });

    // Step 5 (Logical): keeps + LogicalFunction as primary while fewer than 2 LogicalFunctions exist, retaining + Interface quick action
    fireEvent.click(within(guide).getByTestId("setup-step-logical"));
    expect(
      screen
        .getByRole("tab", { name: "Logical Interfaces" })
        .getAttribute("aria-selected"),
    ).toBe("true");
    const fnModal = screen.getByRole("dialog", { name: /create logicalfunction/i });
    fireEvent.change(within(fnModal).getByLabelText(/^id$/i), {
      target: { value: "fn-control" },
    });
    fireEvent.change(within(fnModal).getByLabelText(/^name$/i), {
      target: { value: "Control" },
    });
    fireEvent.click(within(fnModal).getByRole("button", { name: /^create$/i }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: /create logicalfunction/i })).toBeNull();
    });

    // With only 1 LogicalFunction, clicking Milestone 5 still opens Create LogicalFunction
    fireEvent.click(within(guide).getByTestId("setup-step-logical"));
    const fnModal2 = screen.getByRole("dialog", { name: /create logicalfunction/i });
    fireEvent.change(within(fnModal2).getByLabelText(/^id$/i), {
      target: { value: "fn-actuate" },
    });
    fireEvent.change(within(fnModal2).getByLabelText(/^name$/i), {
      target: { value: "Actuate" },
    });
    fireEvent.click(within(fnModal2).getByRole("button", { name: /^create$/i }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: /create logicalfunction/i })).toBeNull();
    });

    // Now with 2 LogicalFunctions, clicking Milestone 5 opens Create Interface
    fireEvent.click(within(guide).getByTestId("setup-step-logical"));
    const ifModal = screen.getByRole("dialog", { name: /create interface/i });
    fireEvent.change(within(ifModal).getByLabelText(/^id$/i), {
      target: { value: "if-status" },
    });
    fireEvent.change(within(ifModal).getByLabelText(/^name$/i), {
      target: { value: "Status" },
    });
    fireEvent.change(within(ifModal).getByLabelText(/^producer$/i), {
      target: { value: "fn-control" },
    });
    fireEvent.change(within(ifModal).getByLabelText(/avg_mbps/i), {
      target: { value: "1" },
    });
    fireEvent.click(within(ifModal).getByRole("button", { name: /^create$/i }));

    await waitFor(() => {
      expect(within(guide).getByTestId("setup-guide-progress").textContent).toContain(
        "6 / 7",
      );
    });

    // Step 6 (Allocations): FunctionAllocation -> reaches 7 / 7 complete
    fireEvent.click(within(guide).getByTestId("setup-step-allocations"));
    expect(
      screen
        .getByRole("tab", { name: "Allocation & Load" })
        .getAttribute("aria-selected"),
    ).toBe("true");
    const allocModal = screen.getByRole("dialog", { name: /create allocation/i });
    fireEvent.change(within(allocModal).getByLabelText(/^id$/i), {
      target: { value: "alloc-control" },
    });
    fireEvent.click(within(allocModal).getByRole("button", { name: /^create$/i }));

    await waitFor(() => {
      expect(within(guide).getByTestId("setup-guide-progress").textContent).toContain(
        "7 / 7",
      );
    });

    // Dismiss persists in localStorage keyed by project_path and never writes project files
    fireEvent.click(within(guide).getByRole("button", { name: /dismiss/i }));
    expect(screen.queryByTestId("setup-guide")).toBeNull();
    expect(writeProjectFile).not.toHaveBeenCalled();

    const storedKeys = Object.keys(window.localStorage);
    expect(storedKeys.some((k) => k.includes(projectPath))).toBe(true);

    // Reopenable via header "Setup Guide" button
    fireEvent.click(screen.getByRole("button", { name: /setup guide/i }));
    expect(screen.getByTestId("setup-guide")).toBeTruthy();

    // Dismiss again, unmount, and reopen same project -> remains dismissed from localStorage
    fireEvent.click(
      within(screen.getByTestId("setup-guide")).getByRole("button", {
        name: /dismiss/i,
      }),
    );
    cleanup();

    const reopened = createStatefulGuideBackend(createBlankBundle(), projectPath);
    reopened.backend.getInitialProjectPath = vi.fn(async () => projectPath);
    render(<App backend={reopened.backend} />);

    await screen.findByRole("heading", { name: "Blank EV" });
    expect(screen.queryByTestId("setup-guide")).toBeNull();

    // Still reopenable from header
    fireEvent.click(screen.getByRole("button", { name: /setup guide/i }));
    expect(screen.getByTestId("setup-guide")).toBeTruthy();
  });

  it("does not auto-open Setup Guide when opening an existing project with validation errors or incomplete layers, while staying reopenable from the header", async () => {
    const projectPath = "/tmp/existing-repo-with-error";
    const existingBundle = createFixtureBundle();
    existingBundle.status = "error";
    existingBundle.summary.errors = 1;
    const { backend } = createStatefulGuideBackend(existingBundle, projectPath);
    backend.getInitialProjectPath = vi.fn(async () => projectPath);

    render(<App backend={backend} />);

    await screen.findByRole("heading", { name: existingBundle.project.name });
    expect(screen.queryByTestId("setup-guide")).toBeNull();

    // Still manually openable via header button
    fireEvent.click(screen.getByRole("button", { name: /setup guide/i }));
    expect(screen.getByTestId("setup-guide")).toBeTruthy();
  });
});

it("collapses Setup Guide to live progress and expands without dismissal", async () => {
  const { backend } = createStatefulGuideBackend(createBlankBundle(), "/tmp/blank");
  backend.getInitialProjectPath = async () => "/tmp/blank";
  render(<App backend={backend} />);
  fireEvent.click(await screen.findByRole("button", { name: "Setup Guide" }));
  fireEvent.click(screen.getByRole("button", { name: "Collapse Setup Guide" }));
  expect(screen.queryByTestId("setup-step-nodes")).toBeNull();
  const bar = screen.getByRole("button", { name: /Setup Guide · 1\/7 complete · Next: Physical Nodes/ });
  expect(bar.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(bar);
  expect(screen.getByTestId("setup-step-nodes")).toBeTruthy();
});

it("keeps + Interface quick action on Logical step with 1 function and reveals Problems in Budget dock when clicking Milestone 7", async () => {
  const bundle = createFixtureBundle();
  bundle.model.functions = [bundle.model.functions[0]];
  const { backend } = createStatefulGuideBackend(bundle, "/tmp/problem-reveal");
  backend.getInitialProjectPath = async () => "/tmp/problem-reveal";
  render(<App backend={backend} />);

  await screen.findByRole("heading", { name: bundle.project.name });
  fireEvent.click(screen.getByRole("button", { name: "Setup Guide" }));
  const guide = screen.getByTestId("setup-guide");

  // With 1 LogicalFunction, + Interface quick action opens Create Interface directly
  fireEvent.click(within(guide).getByRole("button", { name: "+ Interface" }));
  expect(screen.getByRole("dialog", { name: /create interface/i })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /cancel/i }));

  // Select an entity (switches right dock to Inspector) and collapse the Details dock
  const explorer = within(screen.getByTestId("search-results"));
  fireEvent.click(explorer.getByText("node-ccu", { selector: ".arction-mono" }));
  expect(screen.getByTestId("entity-inspector")).toBeTruthy();
  const detailsToggle = screen.getByRole("button", { name: "Details" });
  fireEvent.click(detailsToggle);
  expect(detailsToggle.getAttribute("aria-expanded")).toBe("false");

  // Spy on scrollIntoView on the problems section
  const problemsEl = screen.getByTestId("problems-section");
  const scrollIntoView = vi.fn();
  problemsEl.scrollIntoView = scrollIntoView;

  // Click Milestone 7 (Zero Errors): expands Details dock, switches to Budget, and scrolls to Problems
  fireEvent.click(within(guide).getByTestId("setup-step-validation"));
  await waitFor(() => {
    expect(detailsToggle.getAttribute("aria-expanded")).toBe("true");
  });
  expect(
    screen.getByRole("button", { name: "Budget" }).getAttribute("aria-pressed"),
  ).toBe("true");
  expect(scrollIntoView).toHaveBeenCalled();
});

it("locates an unattached starter bus even with problems suppressed", async () => {
  const bundle = createFixtureBundle();
  bundle.model.links = bundle.model.links.filter(l => l.network !== "net-canfd-front");
  bundle.model.networks[1].name = "Front CAN-FD Bus";
  bundle.summary.errors = bundle.summary.warnings = 0;
  bundle.problems = [];
  const { backend } = createStatefulGuideBackend(bundle, "/tmp/minimal");
  backend.getInitialProjectPath = async () => "/tmp/minimal";
  render(<App backend={backend} />);
  fireEvent.click(await screen.findByRole("button", { name: "Setup Guide" }));
  const guide = within(screen.getByTestId("setup-guide"));
  expect(guide.getByText("Modeling Completeness")).toBeTruthy();
  expect(guide.getByTestId("setup-step-validation").textContent).toContain("Problems (0) · 0 Errors · 0 Warnings");
  expect(guide.getByTestId("setup-step-communication").textContent).not.toContain("✓");
  fireEvent.click(guide.getByRole("button", { name: /unattached.*Front CAN-FD Bus/i }));
  expect(screen.getByTestId("entity-inspector").textContent).toContain("net-canfd-front");
  expect((await screen.findByTestId("rf-node-net-canfd-front")).dataset.traceRole).toBe("selected");
});

it("shows v2 Communication Packing milestone under Modeling Completeness with Interface and Matrix jump links even when unpacked_interface is off", async () => {
  const bundle = createFixtureBundle();
  bundle.schema_version = 2;
  bundle.status = "ok";
  bundle.summary.errors = 0;
  bundle.summary.warnings = 0;
  bundle.problems = [];
  // Make fn-perception reside on node-front-radar so if-objects and if-radar-health are cross-Node,
  // while if-intra-local (fn-planning -> fn-ccu-helper, both on node-ccu) is intra-Node.
  bundle.model.function_allocations[0].node = "node-front-radar";
  bundle.model.functions.push({
    id: "fn-ccu-helper",
    name: "CCU Helper",
    domain: "domain-adas",
    source_file: "logical/adas.yaml",
  });
  bundle.model.function_allocations.push({
    id: "alloc-ccu-helper",
    function: "fn-ccu-helper",
    node: "node-ccu",
    domain: "domain-adas",
    source_file: "allocations/alloc.yaml",
  });
  bundle.model.interfaces.push(
    {
      id: "if-radar-health",
      name: "Radar Health Signal",
      kind: "signal",
      producer: "fn-perception",
      consumers: ["fn-planning"],
      payload_bytes: 4,
      rate_hz: 10,
      domain: "domain-adas",
      source_file: "logical/adas.yaml",
    },
    {
      id: "if-intra-local",
      name: "Intra Local Signal",
      kind: "signal",
      producer: "fn-planning",
      consumers: ["fn-ccu-helper"],
      payload_bytes: 8,
      rate_hz: 10,
      domain: "domain-adas",
      source_file: "logical/adas.yaml",
    },
  );
  // Keep problems empty (simulating rules: { unpacked_interface: off }) while
  // cross-Node interface `if-objects` remains unpacked in the model (if-radar-health is packed).
  bundle.unpacked_interfaces = [
    {
      interface_id: "if-objects",
      name: "Detected Objects",
      reasons: ["unresolved route between allocated Nodes"],
    },
  ];

  const { backend } = createStatefulGuideBackend(bundle, "/tmp/v2-packing-guide");
  backend.getInitialProjectPath = async () => "/tmp/v2-packing-guide";
  render(<App backend={backend} />);

  await screen.findByRole("heading", { name: bundle.project.name });
  fireEvent.click(screen.getByRole("button", { name: "Setup Guide" }));
  const guide = within(screen.getByTestId("setup-guide"));

  // Model Validation (Problems) shows 0 errors / 0 warnings, strictly separate from Communication Packing
  expect(guide.getByTestId("setup-step-validation").textContent).toContain(
    "Problems (0) · 0 Errors · 0 Warnings",
  );
  const packingStep = guide.getByTestId("setup-step-packing");
  expect(packingStep.textContent).toContain("Communication Packing");
  // Denominator is 2 cross-Node Interfaces (if-objects + if-radar-health), proving if-intra-local is excluded
  expect(packingStep.textContent).toContain("1 / 2 packed · 1 unpacked");
  expect(packingStep.textContent).not.toContain("✓");
  // Lists unpacked cross-Node Interface, never intra-Node Interface
  const ifaceJump = guide.getByRole("button", { name: /unpacked.*Detected Objects/i });
  expect(ifaceJump).toBeTruthy();
  expect(ifaceJump.title).toContain("unresolved route");
  expect(guide.queryByRole("button", { name: /Intra Local Signal/i })).toBeNull();

  // Click jump link to Interface -> switches to Logical Interfaces and selects it in Inspector
  fireEvent.click(ifaceJump);
  expect(
    screen.getByRole("tab", { name: "Logical Interfaces" }).getAttribute("aria-selected"),
  ).toBe("true");
  expect(screen.getByTestId("entity-inspector").textContent).toContain("if-objects");

  // Click jump link to Communication Matrix -> switches to Communication Matrix tab
  const matrixJump = guide.getByRole("button", { name: /Communication Matrix/i });
  fireEvent.click(matrixJump);
  expect(
    screen.getByRole("tab", { name: "Communication Matrix" }).getAttribute("aria-selected"),
  ).toBe("true");
});

it("marks Communication Packing complete when all cross-Node Interfaces are packed on v2", async () => {
  const bundle = createFixtureBundle();
  bundle.schema_version = 2;
  bundle.status = "ok";
  bundle.summary.errors = 0;
  bundle.summary.warnings = 0;
  bundle.problems = [];
  bundle.unpacked_interfaces = [];

  const { backend } = createStatefulGuideBackend(bundle, "/tmp/v2-fully-packed");
  backend.getInitialProjectPath = async () => "/tmp/v2-fully-packed";
  render(<App backend={backend} />);

  await screen.findByRole("heading", { name: bundle.project.name });
  fireEvent.click(screen.getByRole("button", { name: "Setup Guide" }));
  const guide = within(screen.getByTestId("setup-guide"));

  const packingStep = guide.getByTestId("setup-step-packing");
  expect(packingStep.textContent).toContain("Communication Packing");
  expect(packingStep.textContent).toContain("✓");
  expect(guide.getByTestId("setup-guide-progress").textContent).toContain("8 / 8");
});
