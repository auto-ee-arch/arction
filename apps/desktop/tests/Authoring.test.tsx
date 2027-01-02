import { undo } from "@codemirror/commands";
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
import { EditorView } from "@codemirror/view";
import type { PagesModelBundle } from "@arction/ui";
import { createFixtureBundle } from "../../../packages/ui/tests/fixtureModel";
import { YamlSourcePane } from "../src/YamlSourcePane";
import { App } from "../src/App";
import type {
  DesktopProjectSnapshot,
  IpcFieldPatch,
} from "../src/ipc";
import { createMockDesktopBackend } from "./mockBackend";

function createAuthoringFixtureBundle(): PagesModelBundle {
  const base = createFixtureBundle();
  base.model.functions[0].source_span = { start_line: 3, end_line: 5 };
  base.model.interfaces[0].kind = "signal";
  base.model.interfaces[0].payload_bytes = 64;
  base.model.interfaces[0].rate_hz = 20;
  base.model.interfaces[0].source_span = { start_line: 11, end_line: 19 };
  base.model.nodes[0].source_span = { start_line: 2, end_line: 20 };
  base.model.links[0].source_span = { start_line: 10, end_line: 17 };
  base.model.power_channels[0].source_span = { start_line: 10, end_line: 18 };
  return base;
}

function createAuthoringBackend(initialBundle: PagesModelBundle) {
  let currentSnapshot: DesktopProjectSnapshot = {
    project_path: "/workspace/authoring-arch",
    bundle: structuredClone(initialBundle),
    git_status: {
      is_git_repo: true,
      branch: "main",
      modified_files: 0,
      repo_root: "/workspace/authoring-arch",
    },
    loaded_at_ms: 1735036800000,
  };

  const patchEntityFields = vi.fn(
    async (entityId: string, patches: IpcFieldPatch[]) => {
      const next = structuredClone(currentSnapshot.bundle);
      const iface = next.model.interfaces.find((i) => i.id === entityId);
      if (iface) {
        for (const p of patches) {
          if (p.path.length === 1 && p.path[0] === "name" && p.op === "set") {
            iface.name = String(p.value);
          }
          if (
            p.path.length === 1 &&
            p.path[0] === "payload_bytes" &&
            p.op === "set"
          ) {
            iface.payload_bytes = Number(p.value);
          }
          if (p.path.length === 1 && p.path[0] === "rate_hz" && p.op === "set") {
            iface.rate_hz = Number(p.value);
          }
        }
      }
      const fn = next.model.functions.find((f) => f.id === entityId);
      if (fn) {
        for (const p of patches) {
          if (p.path.length === 1 && p.path[0] === "name" && p.op === "set") {
            fn.name = String(p.value);
          }
          if (
            p.path[0] === "compute_demand" &&
            p.path[1] === "cpu_cores" &&
            p.op === "set"
          ) {
            fn.compute_demand = {
              ...(fn.compute_demand ?? {}),
              cpu_cores: Number(p.value),
            };
          }
        }
      }
      currentSnapshot = {
        ...currentSnapshot,
        bundle: next,
        git_status: { ...currentSnapshot.git_status, modified_files: 1 },
      };
      return {
        outcome: {
          entity_id: entityId,
          kind: "interface" as const,
          file: "logical/adas.yaml",
          span: { start_line: 15, end_line: 24 },
        },
        snapshot: currentSnapshot,
      };
    },
  );

  const createEntity = vi.fn(
    async (
      kind:
        | "link"
        | "power_channel"
        | "interface"
        | "function_allocation"
        | "node"
        | "network"
        | "power_rail"
        | "logical_function"
        | "interface_route"
        | "team"
        | "domain",
      data: Record<string, unknown>,
    ) => {
      const next = structuredClone(currentSnapshot.bundle);
      if (kind === "interface") {
        next.model.interfaces.push({
          id: String(data.id),
          name: String(data.name),
          kind: (data.kind as "signal" | "service") ?? "service",
          producer: String(data.producer ?? ""),
          consumers: Array.isArray(data.consumers)
            ? data.consumers.map(String)
            : [],
          avg_mbps:
            typeof data.avg_mbps === "number" ? data.avg_mbps : undefined,
          peak_mbps:
            typeof data.peak_mbps === "number" ? data.peak_mbps : undefined,
          domain: typeof data.domain === "string" ? data.domain : undefined,
          source_file: "logical/adas.yaml",
          source_span: { start_line: 26, end_line: 35 },
        });
      } else if (kind === "link") {
        next.model.links.push({
          id: String(data.id),
          name: String(data.name),
          from_node: String(data.from_node),
          to_node: typeof data.to_node === "string" ? data.to_node : null,
          network: typeof data.network === "string" ? data.network : null,
          max_bandwidth_mbps:
            typeof data.max_bandwidth_mbps === "number"
              ? data.max_bandwidth_mbps
              : null,
          domain: typeof data.domain === "string" ? data.domain : undefined,
          source_file: "physical/networks/eth.yaml",
          source_span: { start_line: 20, end_line: 27 },
        });
        next.budgets.network.links[String(data.id)] = {
          id: String(data.id),
          avg_mbps: 10,
          peak_mbps: 82,
          max_bandwidth_mbps:
            typeof data.max_bandwidth_mbps === "number"
              ? data.max_bandwidth_mbps
              : 100,
          avg_utilization_pct: 10,
          peak_utilization_pct: 82,
          status: "warning",
          interfaces: [],
        };
      } else if (kind === "power_channel") {
        next.model.power_channels.push({
          id: String(data.id),
          name: String(data.name),
          source: String(data.source),
          targets: Array.isArray(data.targets) ? data.targets.map(String) : [],
          max_current_a:
            typeof data.max_current_a === "number" ? data.max_current_a : null,
          mode_limits: {},
          domain: typeof data.domain === "string" ? data.domain : undefined,
          source_file: "physical/power/rails.yaml",
          source_span: { start_line: 20, end_line: 27 },
        });
      } else if (kind === "function_allocation") {
        next.model.function_allocations.push({
          id: String(data.id),
          function: String(data.function),
          node: String(data.node),
          partition:
            typeof data.partition === "string" ? data.partition : null,
          domain: typeof data.domain === "string" ? data.domain : undefined,
          source_file: "allocations/compute.yaml",
          source_span: { start_line: 15, end_line: 20 },
        });
      } else if (kind === "interface_route") {
        next.model.interface_routes.push({
          id: String(data.id),
          interface: String(data.interface),
          path: Array.isArray(data.path) ? data.path.map(String) : [],
          domain: typeof data.domain === "string" ? data.domain : undefined,
          source_file: "allocations/compute.yaml",
          source_span: { start_line: 21, end_line: 27 },
        });
      }
      currentSnapshot = {
        ...currentSnapshot,
        bundle: next,
        git_status: {
          ...currentSnapshot.git_status,
          modified_files: currentSnapshot.git_status.modified_files + 1,
        },
      };
      return {
        outcome: {
          entity_id: String(data.id),
          kind,
          file: "logical/adas.yaml",
          span: { start_line: 26, end_line: 35 },
        },
        snapshot: currentSnapshot,
      };
    },
  );

  const deleteEntity = vi.fn(async (entityId: string) => {
    const next = structuredClone(currentSnapshot.bundle);
    next.model.teams = next.model.teams.filter((t) => t.id !== entityId);
    next.model.domains = next.model.domains.filter((d) => d.id !== entityId);
    next.model.functions = next.model.functions.filter((f) => f.id !== entityId);
    next.model.interfaces = next.model.interfaces.filter(
      (i) => i.id !== entityId,
    );
    next.model.nodes = next.model.nodes.filter((n) => n.id !== entityId);
    next.model.networks = next.model.networks.filter((n) => n.id !== entityId);
    next.model.links = next.model.links.filter((l) => l.id !== entityId);
    next.model.power_rails = next.model.power_rails.filter(
      (r) => r.id !== entityId,
    );
    next.model.power_channels = next.model.power_channels.filter(
      (c) => c.id !== entityId,
    );
    next.model.function_allocations = next.model.function_allocations.filter(
      (a) => a.id !== entityId,
    );
    next.model.interface_routes = next.model.interface_routes.filter(
      (r) => r.id !== entityId,
    );
    currentSnapshot = {
      ...currentSnapshot,
      bundle: next,
    };
    return {
      outcome: {
        entity_id: entityId,
        kind: "interface" as const,
        file: "logical/adas.yaml",
      },
      snapshot: currentSnapshot,
    };
  });

  const updateComputePartition = vi.fn(async (nodeId, partition) => {
    const next = structuredClone(currentSnapshot.bundle);
    const node = next.model.nodes.find((n) => n.id === nodeId);
    if (node) {
      const idx = node.partitions.findIndex((p) => p.id === partition.id);
      if (idx >= 0) {
        node.partitions[idx] = partition;
      }
    }
    currentSnapshot = { ...currentSnapshot, bundle: next };
    return {
      outcome: {
        entity_id: nodeId,
        kind: "node" as const,
        file: "physical/nodes/compute.yaml",
        span: { start_line: 2, end_line: 20 },
      },
      snapshot: currentSnapshot,
    };
  });

  const upsertViewLayout = vi.fn(async (view, nodes) => {
    const next = structuredClone(currentSnapshot.bundle);
    next.layouts[view] = {
      view,
      nodes: { ...(next.layouts[view]?.nodes ?? {}), ...nodes },
    };
    currentSnapshot = { ...currentSnapshot, bundle: next };
    return { layout: next.layouts[view], snapshot: currentSnapshot };
  });

  const resetViewLayout = vi.fn(async (view) => {
    const next = structuredClone(currentSnapshot.bundle);
    delete next.layouts[view];
    currentSnapshot = { ...currentSnapshot, bundle: next };
    return { removed: true, snapshot: currentSnapshot };
  });

  const files = new Map<string, string>([
    [
      "arction.yaml",
      "schema_version: 1\nproject:\n  id: demo-zonal\n  name: Demo Zonal Vehicle E/E\n",
    ],
    [
      "logical/adas.yaml",
      [
        "# ADAS logical contracts",
        "functions:",
        "  - id: fn-perception",
        "    name: Front Perception",
        "    domain: domain-adas",
        "  - id: fn-planning",
        "    name: Path Planning",
        "    domain: domain-adas",
        "",
        "interfaces:",
        "  - id: if-objects",
        "    name: Detected Objects",
        "    kind: signal",
        "    domain: domain-adas",
        "    producer: fn-perception",
        "    consumers:",
        "      - fn-planning",
        "    payload_bytes: 64",
        "    rate_hz: 20",
        "",
      ].join("\n"),
    ],
    [
      "physical/nodes/compute.yaml",
      "nodes:\n  - id: node-ccu\n    name: Central Compute Unit\n    kind: ecu\n",
    ],
  ]);

  const readProjectFile = vi.fn(async (relPath: string) => ({
    rel_path: relPath,
    content: files.get(relPath) ?? `# ${relPath}\n`,
  }));

  const writeProjectFile = vi.fn(async (relPath: string, content: string) => {
    files.set(relPath, content);
    const next = structuredClone(currentSnapshot.bundle);
    const nameMatch = content.match(/name:\s*(.+)/);
    if (relPath === "logical/adas.yaml" && nameMatch) {
      next.model.functions[0].name = nameMatch[1].trim();
    }
    currentSnapshot = {
      ...currentSnapshot,
      bundle: next,
      git_status: {
        ...currentSnapshot.git_status,
        modified_files: currentSnapshot.git_status.modified_files + 1,
      },
    };
    return {
      rel_path: relPath,
      content,
      snapshot: currentSnapshot,
    };
  });

  const setNodeComputePartitions = vi.fn();

  const backend = createMockDesktopBackend({
    getInitialProjectPath: vi.fn(async () => "/workspace/authoring-arch"),
    openProject: vi.fn(async () => currentSnapshot),
    reloadProject: vi.fn(async () => currentSnapshot),
    listGitRefs: vi.fn(async () => ["HEAD", "main"]),
    getGitStatus: vi.fn(async () => currentSnapshot.git_status),
    patchEntityFields,
    updateComputePartition,
    setNodeComputePartitions,
    createEntity,
    deleteEntity,
    upsertViewLayout,
    resetViewLayout,
    readProjectFile,
    writeProjectFile,
  });

  return {
    backend,
    patchEntityFields,
    updateComputePartition,
    setNodeComputePartitions,
    createEntity,
    deleteEntity,
    upsertViewLayout,
    resetViewLayout,
    readProjectFile,
    writeProjectFile,
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Desktop Bidirectional Authoring: Inspector Forms & Relations", () => {
  it("opens an editable structured inspector form with typed unit-suffixed fields, validates inputs, and sends minimal field patches via IPC", async () => {
    const { backend, patchEntityFields } = createAuthoringBackend(
      createAuthoringFixtureBundle(),
    );
    render(<App backend={backend} />);

    await waitFor(() => {
      expect(
        screen.getByRole("heading", { name: "Demo Zonal Vehicle E/E" }),
      ).toBeTruthy();
    });

    // Select Interface if-objects from Explorer
    const explorer = screen.getByTestId("search-results");
    fireEvent.click(
      within(explorer).getByRole("button", { name: /Detected Objects/i }),
    );

    const inspector = screen.getByTestId("entity-inspector");
    const form = within(inspector).getByTestId("entity-authoring-form");

    // Validation rejects negative unit-suffixed value without calling IPC
    const rateInput = within(form).getByLabelText(/rate_hz/i) as HTMLInputElement;
    fireEvent.change(rateInput, { target: { value: "-5" } });
    fireEvent.click(within(form).getByRole("button", { name: /save changes/i }));

    expect(within(form).getByRole("alert").textContent).toMatch(/rate_hz/i);
    expect(patchEntityFields).not.toHaveBeenCalled();

    // Valid edit sends ONLY changed typed unit-suffixed fields via patchEntityFields
    fireEvent.change(rateInput, { target: { value: "50" } });
    const payloadInput = within(form).getByLabelText(
      /payload_bytes/i,
    ) as HTMLInputElement;
    fireEvent.change(payloadInput, { target: { value: "128" } });
    fireEvent.click(within(form).getByRole("button", { name: /save changes/i }));

    await waitFor(() => {
      expect(patchEntityFields).toHaveBeenCalledWith("if-objects", [
        { path: ["payload_bytes"], op: "set", value: 128 },
        { path: ["rate_hz"], op: "set", value: 50 },
      ]);
    });
  });

  it("rebinds partitions to the draft node and removes obsolete Interface rates", async () => {
    const bundle = createAuthoringFixtureBundle();
    bundle.model.nodes[1].partitions = [{ id: "part-radar", name: "Radar DSP" }];
    const { backend, patchEntityFields } = createAuthoringBackend(bundle);
    render(<App backend={backend} />);
    const explorer = within(await screen.findByTestId("search-results"));
    fireEvent.click(explorer.getByRole("button", { name: /alloc-perception/ }));
    const form = () => within(screen.getByTestId("entity-authoring-form"));
    const change = (label: string | RegExp, value: string) =>
      fireEvent.change(
        form().getByLabelText(typeof label === "string" ? new RegExp(`\\b${label}\\b`, "i") : label),
        { target: { value } },
      );
    const save = () => fireEvent.click(form().getByText("Save Changes"));
    change("node", "node-front-radar");
    expect((form().getByLabelText(/\bpartition\b/i) as HTMLSelectElement).value).toBe("part-radar");
    expect(form().queryByText(/ADAS SoC/)).toBeNull();
    save();
    await screen.findByText("Saved minimal YAML diff.");
    expect(patchEntityFields).toHaveBeenCalledWith("alloc-perception", [
      { path: ["node"], op: "set", value: "node-front-radar" },
      { path: ["partition"], op: "set", value: "part-radar" },
    ]);

    fireEvent.click(explorer.getByRole("button", { name: /Detected Objects/ }));
    change("kind", "service");
    change("avg_mbps", "3");
    save();
    await screen.findByText("Saved minimal YAML diff.");
    expect(patchEntityFields).toHaveBeenCalledWith("if-objects", expect.arrayContaining([
      { path: ["kind"], op: "set", value: "service" },
      { path: ["payload_bytes"], op: "remove" },
      { path: ["rate_hz"], op: "remove" },
      { path: ["avg_mbps"], op: "set", value: 3 },
    ]));
  });

  it("validates dependent inputs and edits governance, hardware and mode-specific fields", async () => {
    const { backend, patchEntityFields } = createAuthoringBackend(createAuthoringFixtureBundle());
    render(<App backend={backend} />);
    const explorer = within(await screen.findByTestId("search-results"));
    const open = (id: string) => {
      fireEvent.click(explorer.getByText(id, { selector: ".arction-mono" }));
      return within(screen.getByTestId("entity-authoring-form"));
    };
    const change = (label: string | RegExp, value: string) =>
      fireEvent.change(
        within(screen.getByTestId("entity-authoring-form")).getByLabelText(
          typeof label === "string" ? (label.includes("(") ? label : new RegExp(`\\b${label}\\b`, "i")) : label,
        ),
        { target: { value } },
      );
    const save = () => fireEvent.click(screen.getByText("Save Changes"));
    open("node-ccu");
    expect(screen.getByRole("button", { name: /^delete$/i })).toBeTruthy();
    // Node power_draw uses a W/A toggle so power_w and current_a cannot both be edited simultaneously
    expect(within(screen.getByTestId("entity-authoring-form")).queryByLabelText("current_a (normal)")).toBeNull();
    open("link-ccu-eth");
    change("network", "");
    save();
    expect(screen.getByRole("alert").textContent).toContain("to_node");
    expect(patchEntityFields).not.toHaveBeenCalled();

    for (const [id, label, value, path, expected] of [
      ["team-adas", "email", "adas@example.org", ["email"], "adas@example.org"],
      ["domain-adas", "default_owner", "team-platform", ["default_owner"], "team-platform"],
      ["rail-12v", "max_current_a (normal)", "3", ["mode_limits", "normal", "max_current_a"], 3],
      ["ch-ccu", "max_power_w (normal)", "22", ["mode_limits", "normal", "max_power_w"], 22],
    ] as const) {
      open(id);
      change(label, value);
      save();
      await screen.findByText("Saved minimal YAML diff.");
      expect(patchEntityFields).toHaveBeenLastCalledWith(id, [{ path, op: "set", value: expected }]);
    }
    const form = open("node-front-radar");
    change("kind", "switch");
    change("parent_node", "node-ccu");
    fireEvent.click(form.getByText("Manage Ports…"));
    fireEvent.click(screen.getByText("+ Add Single Port"));
    const portTech = form.getByLabelText("Port 1 Technology") as HTMLSelectElement;
    expect(portTech.tagName).toBe("SELECT");
    expect(Array.from(portTech.options).map((o) => o.textContent)).toEqual([
      "(none)",
      "Ethernet",
      "CAN-FD",
      "CAN",
      "LIN",
      "FlexRay",
      "GMSL SerDes",
      "LVDS",
    ]);
    change("Port 1 ID", "eth0");
    change("Port 1 Technology", "ethernet");
    const portPhy = form.getByLabelText("Port 1 PHY") as HTMLSelectElement;
    expect(portPhy.tagName).toBe("SELECT");
    expect(Array.from(portPhy.options).map((o) => o.value)).toEqual(
      expect.arrayContaining(["100BASE-T1", "1000BASE-T1", "2.5GBASE-T1", "10GBASE-T1"]),
    );
    change("Port 1 PHY", "1000BASE-T1");
    expect(
      (form.getByLabelText("Port 1 Max Bandwidth (Mbps)") as HTMLInputElement).value,
    ).toBe("1000");
    change("Port 1 PHY", "100BASE-T1");
    expect(
      (form.getByLabelText("Port 1 Max Bandwidth (Mbps)") as HTMLInputElement).value,
    ).toBe("100");
    change("Port 1 Description", "Radar uplink");
    fireEvent.click(screen.getByText("Apply Ports"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    save();
    await screen.findByText("Saved minimal YAML diff.");
    expect(patchEntityFields).toHaveBeenLastCalledWith("node-front-radar", [
      { path: ["kind"], op: "set", value: "switch" },
      { path: ["parent_node"], op: "set", value: "node-ccu" },
      {
        path: ["ports"],
        op: "set",
        value: [
          {
            id: "eth0",
            name: "ETH0",
            description: "Radar uplink",
            technology: "ethernet",
            phy: "100BASE-T1",
            max_bandwidth_mbps: 100,
          },
        ],
      },
    ]);
  });

  it("keeps the newest source span when a previous revision finishes loading late", async () => {
    const model = createAuthoringFixtureBundle();
    const reads: Array<(content: string) => void> = [];
    const props = {
      selectedEntityId: "fn-perception", expanded: true, onToggleExpanded: vi.fn(),
      onReadFile: () => new Promise<string>(resolve => reads.push(resolve)),
      onSaveFile: async () => {},
    };
    const { rerender, container } = render(<YamlSourcePane {...props} model={model} modelRevision={1} />);
    const next = structuredClone(model);
    next.model.functions[0].source_span = { start_line: 4, end_line: 4 };
    rerender(<YamlSourcePane {...props} model={next} modelRevision={2} />);
    await act(async () => reads[1]("# header\nfunctions:\n  # offset\n  - id: fn-perception\n"));
    await act(async () => reads[0]("# header\nfunctions:\n  - id: old\n"));
    expect(container.querySelector(".arction-cm-entity-line")?.textContent).toContain("fn-perception");
    expect(screen.getByTestId("yaml-active-span").textContent).toContain("L4");
  });

  it("creates and deletes Links, PowerChannels, Interfaces, and Allocations directly in the UI with live Budget updates", async () => {
    const bundle = createAuthoringFixtureBundle();
    bundle.model.functions.find(fn => fn.id === "fn-planning")!.domain = "domain-platform";
    const { backend, createEntity, deleteEntity } = createAuthoringBackend(bundle);
    render(<App backend={backend} />);

    await waitFor(() => {
      expect(
        screen.getByRole("heading", { name: "Demo Zonal Vehicle E/E" }),
      ).toBeTruthy();
    });

    // 1) Communication Topology: create a Link -> name defaults to id, tracks id until edited, Budget updates immediately
    fireEvent.click(screen.getByRole("button", { name: /\+ add link/i }));
    const linkDialog = screen.getByRole("dialog", { name: /create link/i });
    const linkIdInput = within(linkDialog).getByLabelText(/^id$/i) as HTMLInputElement;
    const linkNameInput = within(linkDialog).getByLabelText(/^name$/i) as HTMLInputElement;
    expect(linkNameInput.value).toBe(linkIdInput.value);
    fireEvent.change(linkIdInput, {
      target: { value: "link-radar-eth" },
    });
    expect(linkNameInput.value).toBe("link-radar-eth");
    fireEvent.change(linkNameInput, {
      target: { value: "Radar Direct Ethernet" },
    });
    expect(linkNameInput.value).toBe("Radar Direct Ethernet");
    fireEvent.change(within(linkDialog).getByLabelText(/from_node/i), {
      target: { value: "node-front-radar" },
    });
    fireEvent.change(within(linkDialog).getByLabelText(/to_node/i), {
      target: { value: "node-ccu" },
    });
    fireEvent.change(within(linkDialog).getByLabelText(/max_bandwidth_mbps/i), {
      target: { value: "100" },
    });
    fireEvent.click(within(linkDialog).getByRole("button", { name: /create/i }));

    await waitFor(() => {
      expect(createEntity).toHaveBeenCalledWith(
        "link",
        expect.objectContaining({
          id: "link-radar-eth",
          from_node: "node-front-radar",
          to_node: "node-ccu",
          max_bandwidth_mbps: 100,
        }),
      );
    });

    // Live Budget dashboard immediately shows the newly created warning link
    const dashboard = screen.getByTestId("budget-dashboard");
    await waitFor(() => {
      expect(within(dashboard).getByText("link-radar-eth")).toBeTruthy();
    });

    // 2) Logical Interfaces: create an Interface, then delete it from the inspector
    fireEvent.click(screen.getByRole("tab", { name: "Logical Interfaces" }));
    fireEvent.click(screen.getByRole("button", { name: /\+ add interface/i }));
    const ifaceDialog = screen.getByRole("dialog", {
      name: /create interface/i,
    });
    fireEvent.change(within(ifaceDialog).getByLabelText(/^id$/i), {
      target: { value: "if-control-cmd" },
    });
    fireEvent.change(within(ifaceDialog).getByLabelText(/^name$/i), {
      target: { value: "Control Command" },
    });
    fireEvent.change(within(ifaceDialog).getByLabelText(/producer/i), {
      target: { value: "fn-planning" },
    });
    fireEvent.click(within(ifaceDialog).getByRole("checkbox", { name: /fn-planning/ }));
    fireEvent.click(within(ifaceDialog).getByRole("checkbox", { name: /fn-perception/ }));
    fireEvent.change(within(ifaceDialog).getByLabelText(/peak_mbps/i), {
      target: { value: "12.5" },
    });
    fireEvent.click(
      within(ifaceDialog).getByRole("button", { name: /create/i }),
    );

    await waitFor(() => {
      expect(createEntity).toHaveBeenCalledWith(
        "interface",
        expect.objectContaining({
          id: "if-control-cmd",
          producer: "fn-planning",
          consumers: ["fn-perception"],
          peak_mbps: 12.5,
        }),
      );
    });

    // Delete the newly created Interface from the inspector
    const inspector = await screen.findByTestId("entity-inspector");
    fireEvent.click(within(inspector).getByRole("button", { name: /delete/i }));
    expect(deleteEntity).not.toHaveBeenCalled();
    fireEvent.click(within(inspector).getByRole("button", { name: /confirm delete/i }));
    await waitFor(() => {
      expect(deleteEntity).toHaveBeenCalledWith("if-control-cmd");
    });

    // 3) Power Topology: create a PowerChannel
    fireEvent.click(screen.getByRole("tab", { name: "Power Topology" }));
    fireEvent.click(
      screen.getByRole("button", { name: /\+ add powerchannel/i }),
    );
    const powerDialog = screen.getByRole("dialog", {
      name: /create powerchannel/i,
    });
    fireEvent.change(within(powerDialog).getByLabelText(/^id$/i), {
      target: { value: "ch-radar-aux" },
    });
    fireEvent.change(within(powerDialog).getByLabelText(/^name$/i), {
      target: { value: "Radar Aux Supply" },
    });
    fireEvent.change(within(powerDialog).getByLabelText(/source/i), {
      target: { value: "rail-12v" },
    });
    fireEvent.click(within(powerDialog).getByRole("checkbox", { name: /node-ccu/ }));
    fireEvent.click(within(powerDialog).getByRole("checkbox", { name: /node-front-radar/ }));
    fireEvent.change(within(powerDialog).getByLabelText(/Max Current \(A\)/i), {
      target: { value: "5" },
    });
    fireEvent.click(
      within(powerDialog).getByRole("button", { name: /create/i }),
    );

    await waitFor(() => {
      expect(createEntity).toHaveBeenCalledWith(
        "power_channel",
        expect.objectContaining({
          id: "ch-radar-aux",
          source: "rail-12v",
          targets: ["node-front-radar"],
          max_current_a: 5,
        }),
      );
    });

    // 4) Allocation & Load: create a FunctionAllocation (LogicalFunction -> Node/ComputePartition)
    fireEvent.click(screen.getByRole("tab", { name: "Allocation & Load" }));
    fireEvent.click(
      screen.getByRole("button", { name: /\+ add allocation/i }),
    );
    const allocDialog = screen.getByRole("dialog", {
      name: /create allocation/i,
    });
    fireEvent.change(within(allocDialog).getByLabelText(/^id$/i), {
      target: { value: "alloc-backup" },
    });
    fireEvent.change(within(allocDialog).getByLabelText(/logicalfunction/i), {
      target: { value: "fn-planning" },
    });
    fireEvent.change(within(allocDialog).getByLabelText(/target node/i), {
      target: { value: "node-ccu" },
    });
    fireEvent.change(within(allocDialog).getByLabelText(/computepartition/i), {
      target: { value: "part-adas-soc" },
    });
    fireEvent.click(
      within(allocDialog).getByRole("button", { name: /create/i }),
    );

    await waitFor(() => {
      expect(createEntity).toHaveBeenCalledWith(
        "function_allocation",
        expect.objectContaining({
          id: "alloc-backup",
          domain: "domain-platform",
          function: "fn-planning",
          node: "node-ccu",
          partition: "part-adas-soc",
        }),
      );
    });
  });

  it("edits a ComputePartition via updateComputePartition and resets decoupled view layout without touching semantic YAML", async () => {
    const bundle = createAuthoringFixtureBundle();
    bundle.layouts.communication = {
      view: "communication",
      nodes: {
        "node-ccu": { x: 240, y: 180 },
      },
    };
    const {
      backend,
      updateComputePartition,
      patchEntityFields,
      resetViewLayout,
    } = createAuthoringBackend(bundle);
    render(<App backend={backend} />);

    await waitFor(() => {
      expect(
        screen.getByRole("heading", { name: "Demo Zonal Vehicle E/E" }),
      ).toBeTruthy();
    });

    // Reset Auto-Layout button is enabled because communication has layout overrides
    const resetBtn = screen.getByTestId(
      "reset-layout-communication",
    ) as HTMLButtonElement;
    expect(resetBtn.disabled).toBe(false);

    fireEvent.click(resetBtn);
    await waitFor(() => {
      expect(resetViewLayout).toHaveBeenCalledWith("communication");
    });
    expect(patchEntityFields).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(
        (screen.getByTestId("reset-layout-communication") as HTMLButtonElement)
          .disabled,
      ).toBe(true);
    });

    // Edit nested ComputePartition part-adas-soc
    const explorer = screen.getByTestId("search-results");
    fireEvent.click(
      within(explorer).getByRole("button", { name: /ADAS SoC/i }),
    );
    const form = screen.getByTestId("entity-authoring-form");
    fireEvent.change(within(form).getByLabelText(/cpu_cores/i), {
      target: { value: "16" },
    });
    fireEvent.click(
      within(form).getByRole("button", { name: /save changes/i }),
    );

    await waitFor(() => {
      expect(updateComputePartition).toHaveBeenCalledWith(
        "node-ccu",
        expect.objectContaining({
          id: "part-adas-soc",
          compute_capacity: expect.objectContaining({ cpu_cores: 16 }),
        }),
      );
    });
  });

  it("opens collapsible CodeMirror 6 YAML pane synced to selected entity source file and line, saves direct YAML edits, and avoids reload loops", async () => {
    const { backend, readProjectFile, writeProjectFile } =
      createAuthoringBackend(createAuthoringFixtureBundle());
    render(<App backend={backend} />);

    await waitFor(() => {
      expect(
        screen.getByRole("heading", { name: "Demo Zonal Vehicle E/E" }),
      ).toBeTruthy();
    });

    // YAML pane is collapsed by default
    expect(screen.queryByTestId("yaml-editor-surface")).toBeNull();

    // Select Interface if-objects and click "View in YAML"
    const explorer = screen.getByTestId("search-results");
    fireEvent.click(
      within(explorer).getByRole("button", { name: /Detected Objects/i }),
    );
    const inspector = screen.getByTestId("entity-inspector");
    fireEvent.click(
      within(inspector).getByRole("button", { name: /view in yaml/i }),
    );

    // CodeMirror 6 YAML pane opens on logical/adas.yaml highlighting lines 11-19
    const pane = await screen.findByTestId("yaml-source-pane");
    expect(within(pane).getByTestId("yaml-editor-surface")).toBeTruthy();
    await waitFor(() => {
      expect(readProjectFile).toHaveBeenCalledWith("logical/adas.yaml");
      expect(within(pane).getByTestId("yaml-active-span").textContent).toContain(
        "L11–L19",
      );
    });

    // CodeMirror rendered the YAML content and highlighted the active entity lines
    expect(pane.querySelector(".cm-editor")).toBeTruthy();
    await waitFor(() => {
      expect(pane.querySelectorAll(".arction-cm-entity-line").length).toBeGreaterThan(0);
    });

    // Directly edit YAML inside CodeMirror 6 and click Save YAML
    const cmContent = pane.querySelector(".cm-content") as HTMLElement;
    expect(cmContent.textContent).toContain("id: if-objects");
    const cmView = EditorView.findFromDOM(cmContent);
    expect(cmView).not.toBeNull();
    const docText = cmView!.state.doc.toString();
    const updatedText = docText.replace(
      "name: Front Perception",
      "name: Front Perception Edited In YAML",
    );
    act(() => cmView!.dispatch({
      changes: { from: 0, to: docText.length, insert: updatedText },
    }));

    await waitFor(() => {
      expect(within(pane).getByTestId("yaml-dirty-indicator")).toBeTruthy();
    });
    const saveYamlBtn = within(pane).getByRole("button", {
      name: /save yaml/i,
    }) as HTMLButtonElement;
    expect(saveYamlBtn.disabled).toBe(false);
    fireEvent.click(saveYamlBtn);

    await waitFor(() => {
      expect(writeProjectFile).toHaveBeenCalledTimes(1);
      expect(writeProjectFile).toHaveBeenCalledWith(
        "logical/adas.yaml",
        updatedText,
        docText, false,
      );
    });
    // Canvas/Explorer immediately reflects the saved YAML edit
    expect(
      within(explorer).getByText("Front Perception Edited In YAML"),
    ).toBeTruthy();
    expect(within(pane).queryByTestId("yaml-dirty-indicator")).toBeNull();

    // Collapse and re-expand via the YAML pane toggle button
    const paneToggle = within(pane).getByRole("button", {
      name: /yaml source/i,
    });
    fireEvent.click(paneToggle);
    expect(screen.queryByTestId("yaml-editor-surface")).toBeNull();
    fireEvent.click(paneToggle);
    await screen.findByTestId("yaml-editor-surface");

    // Ensure no additional writes happened after save/toggle (zero reload loops)
    expect(writeProjectFile).toHaveBeenCalledTimes(1);
  });

  it("preserves unsaved EntityAuthoringForm drafts across external live reloads and PowerMode switches with explicit reload/overwrite choices, and normalizes cleared optional port fields", async () => {
    const bundle = createAuthoringFixtureBundle();
    bundle.model.nodes[0].ports = [{ id: "eth0", technology: "ethernet" }];
    let reloadHandler: ((event: import("../src/ipc").DesktopReloadEvent) => void) | null = null;
    const { backend, patchEntityFields } = createAuthoringBackend(bundle);
    backend.onProjectReloaded = vi.fn(async (handler) => {
      reloadHandler = handler;
      return () => {
        reloadHandler = null;
      };
    });

    render(<App backend={backend} />);
    await screen.findByRole("heading", { name: "Demo Zonal Vehicle E/E" });

    // Select node-ccu
    const explorer = within(screen.getByTestId("search-results"));
    fireEvent.click(explorer.getByText("node-ccu", { selector: ".arction-mono" }));
    const form = () => within(screen.getByTestId("entity-authoring-form"));
    const saveBtn = () => form().getByRole("button", { name: /save changes/i }) as HTMLButtonElement;

    // 1) Clearing an optional CommunicationPort field back to empty must NOT leave isDirty stuck at true
    expect(saveBtn().disabled).toBe(true);
    fireEvent.click(form().getByText("Manage Ports…"));
    const phyInput = form().getByLabelText("Port 1 PHY") as HTMLSelectElement;
    fireEvent.change(phyInput, { target: { value: "1000BASE-T1" } });
    expect(phyInput.value).toBe("1000BASE-T1");
    fireEvent.change(phyInput, { target: { value: "" } });
    fireEvent.click(screen.getByText("Save Ports"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(saveBtn().disabled).toBe(true);

    // 2) Unsaved edits survive PowerMode switches (e.g. normal -> sleep -> normal)
    const nameInput = form().getByLabelText(/^name$/i) as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: "CCU Draft Name" } });
    const normalPowerInput = form().getByLabelText("power_w (normal)") as HTMLInputElement;
    fireEvent.change(normalPowerInput, { target: { value: "72" } });

    // Switch PowerMode via Power Topology tab -> Power Mode selector
    fireEvent.click(screen.getByRole("tab", { name: "Power Topology" }));
    const powerModeSelect = screen.getByLabelText("Power Mode", {
      selector: ".arction-subbar select",
    });
    fireEvent.change(powerModeSelect, { target: { value: "sleep" } });

    expect((form().getByLabelText(/^name$/i) as HTMLInputElement).value).toBe("CCU Draft Name");
    expect(saveBtn().disabled).toBe(false);
    fireEvent.change(powerModeSelect, { target: { value: "normal" } });
    expect((form().getByLabelText("power_w (normal)") as HTMLInputElement).value).toBe("72");

    // 3) External live reload modifying node-ccu does NOT wipe draft; shows disk-changed banner with Reload / Overwrite
    const externalBundle = structuredClone(bundle);
    externalBundle.model.nodes[0].name = "CCU From External Editor";
    act(() => {
      reloadHandler?.({
        kind: "reloaded",
        snapshot: {
          project_path: "/workspace/authoring-arch",
          bundle: externalBundle,
          git_status: {
            is_git_repo: true,
            branch: "main",
            modified_files: 1,
            repo_root: "/workspace/authoring-arch",
          },
          loaded_at_ms: 1735036899000,
        },
        changed_paths: ["physical/nodes/compute.yaml"],
      });
    });

    // Draft is preserved and disk-changed notice is shown
    expect((form().getByLabelText(/^name$/i) as HTMLInputElement).value).toBe("CCU Draft Name");
    const notice = form().getByTestId("authoring-disk-changed-notice");
    expect(notice.textContent).toMatch(/changed on disk/i);

    // Explicit Overwrite Disk submits the draft (including the normal power_w edit)
    fireEvent.click(within(notice).getByRole("button", { name: /overwrite disk/i }));
    await waitFor(() => {
      expect(patchEntityFields).toHaveBeenCalledWith(
        "node-ccu",
        expect.arrayContaining([
          { path: ["name"], op: "set", value: "CCU Draft Name" },
          { path: ["power_draw", "normal", "power_w"], op: "set", value: 72 },
        ]),
      );
    });
    expect(form().queryByTestId("authoring-disk-changed-notice")).toBeNull();

    // Another external edit while dirty -> clicking Reload from Disk adopts disk values
    fireEvent.change(form().getByLabelText(/^name$/i), {
      target: { value: "Another Unsaved Draft" },
    });
    const externalBundle2 = structuredClone(bundle);
    externalBundle2.model.nodes[0].name = "CCU Reloaded V2";
    act(() => {
      reloadHandler?.({
        kind: "reloaded",
        snapshot: {
          project_path: "/workspace/authoring-arch",
          bundle: externalBundle2,
          git_status: {
            is_git_repo: true,
            branch: "main",
            modified_files: 1,
            repo_root: "/workspace/authoring-arch",
          },
          loaded_at_ms: 1735036999000,
        },
        changed_paths: ["physical/nodes/compute.yaml"],
      });
    });

    const notice2 = form().getByTestId("authoring-disk-changed-notice");
    fireEvent.click(within(notice2).getByRole("button", { name: /reload from disk/i }));
    expect((form().getByLabelText(/^name$/i) as HTMLInputElement).value).toBe("CCU Reloaded V2");
    expect(form().queryByTestId("authoring-disk-changed-notice")).toBeNull();
  });

  it("resets dirty state and clears pending-save flag after saving a normalized-equivalent value, and clears disk-changed notice when edits revert to disk values", async () => {
    const bundle = createAuthoringFixtureBundle();
    let reloadHandler: ((event: import("../src/ipc").DesktopReloadEvent) => void) | null = null;
    const { backend, patchEntityFields } = createAuthoringBackend(bundle);
    backend.onProjectReloaded = vi.fn(async (handler) => {
      reloadHandler = handler;
      return () => {
        reloadHandler = null;
      };
    });

    render(<App backend={backend} />);
    await screen.findByRole("heading", { name: "Demo Zonal Vehicle E/E" });

    const explorer = within(screen.getByTestId("search-results"));
    fireEvent.click(explorer.getByText("node-ccu", { selector: ".arction-mono" }));
    const form = () => within(screen.getByTestId("entity-authoring-form"));
    const saveBtn = () => form().getByRole("button", { name: /save changes/i }) as HTMLButtonElement;

    // 1) Save a value ("60.0") that normalizes to the same numeric disk value (60)
    const powerInput = () => form().getByLabelText("power_w (normal)") as HTMLInputElement;
    expect(powerInput().value).toBe("60");
    fireEvent.change(powerInput(), { target: { value: "60.0" } });
    expect(saveBtn().disabled).toBe(false);

    fireEvent.click(saveBtn());
    await waitFor(() => {
      expect(patchEntityFields).toHaveBeenCalledWith("node-ccu", [
        { path: ["power_draw", "normal", "power_w"], op: "set", value: 60 },
      ]);
    });

    // Normalized value must sync back to canonical "60" and clear isDirty
    await waitFor(() => {
      expect(powerInput().value).toBe("60");
      expect(saveBtn().disabled).toBe(true);
    });

    // 2) Subsequent draft + external live reload must still surface the disk-changed notice (pendingOwnSaveRef did not leak)
    // Also test clearing diskChangedNotice when user manually edits back to match disk value
    const nameInput = () => form().getByLabelText(/^name$/i) as HTMLInputElement;
    fireEvent.change(nameInput(), { target: { value: "Local Draft" } });
    const externalBundle = structuredClone(bundle);
    externalBundle.model.nodes[0].name = "External Disk Name";
    act(() => {
      reloadHandler?.({
        kind: "reloaded",
        snapshot: {
          project_path: "/workspace/authoring-arch",
          bundle: externalBundle,
          git_status: {
            is_git_repo: true,
            branch: "main",
            modified_files: 1,
            repo_root: "/workspace/authoring-arch",
          },
          loaded_at_ms: 1735037000000,
        },
        changed_paths: ["physical/nodes/compute.yaml"],
      });
    });

    expect(form().getByTestId("authoring-disk-changed-notice")).toBeTruthy();
    expect(nameInput().value).toBe("Local Draft");

    // Manually matching the new disk value makes the form clean and auto-clears the banner
    fireEvent.change(nameInput(), { target: { value: "External Disk Name" } });
    await waitFor(() => {
      expect(saveBtn().disabled).toBe(true);
      expect(form().queryByTestId("authoring-disk-changed-notice")).toBeNull();
    });
  });

  it("emits set before remove when switching power_w to current_a on a Node", async () => {
    const bundle = createAuthoringFixtureBundle();
    const { backend, patchEntityFields } = createAuthoringBackend(bundle);
    render(<App backend={backend} />);
    await screen.findByRole("heading", { name: "Demo Zonal Vehicle E/E" });

    const explorer = within(screen.getByTestId("search-results"));
    fireEvent.click(explorer.getByText("node-ccu", { selector: ".arction-mono" }));
    const form = within(screen.getByTestId("entity-authoring-form"));

    // Toggle normal row from W to A and set current_a = 5
    fireEvent.click(form.getByRole("button", { name: "A unit (normal)" }));
    fireEvent.change(form.getByLabelText("current_a (normal)"), { target: { value: "5" } });
    fireEvent.click(form.getByRole("button", { name: /save changes/i }));

    await waitFor(() => {
      expect(patchEntityFields).toHaveBeenCalledWith("node-ccu", [
        { path: ["power_draw", "normal", "current_a"], op: "set", value: 5 },
        { path: ["power_draw", "normal", "power_w"], op: "remove" },
      ]);
    });
  });

  it("emits set before mode removal when replacing the sole PowerMode entry in a single save", async () => {
    const bundle = createAuthoringFixtureBundle();
    // Keep only a single PowerMode entry ("normal") on node-ccu
    bundle.model.nodes[0].power_draw = { normal: { power_w: 60 } };
    const { backend, patchEntityFields } = createAuthoringBackend(bundle);
    render(<App backend={backend} />);
    await screen.findByRole("heading", { name: "Demo Zonal Vehicle E/E" });

    const explorer = within(screen.getByTestId("search-results"));
    fireEvent.click(explorer.getByText("node-ccu", { selector: ".arction-mono" }));
    const form = () => within(screen.getByTestId("entity-authoring-form"));

    // Clear the sole existing mode ("normal") and enter sleep current directly in the inline table
    fireEvent.change(form().getByLabelText("power_w (normal)"), { target: { value: "" } });
    fireEvent.click(form().getByRole("button", { name: "A unit (sleep)" }));
    fireEvent.change(form().getByLabelText("current_a (sleep)"), { target: { value: "0.5" } });

    fireEvent.click(form().getByRole("button", { name: /save changes/i }));

    await waitFor(() => {
      expect(patchEntityFields).toHaveBeenCalledWith("node-ccu", [
        { path: ["power_draw", "sleep", "current_a"], op: "set", value: 0.5 },
        { path: ["power_draw", "normal"], op: "remove" },
      ]);
    });
  });

  it("accepts cold-standby share_ratio: 0 and preserves dangling select references so unrelated edits still save", async () => {
    const bundle = createAuthoringFixtureBundle();
    // Inject dangling references on an Interface (producer) and PowerChannel (source + targets)
    bundle.model.interfaces[0].producer = "fn-deleted-producer";
    bundle.model.power_channels[0].targets = ["node-ccu", "node-deleted-target"];
    const { backend, patchEntityFields } = createAuthoringBackend(bundle);
    render(<App backend={backend} />);
    await screen.findByRole("heading", { name: "Demo Zonal Vehicle E/E" });

    const explorer = within(screen.getByTestId("search-results"));

    // 1) PowerChannel accepts share_ratio: 0 (cold standby) and preserves dangling target in select
    fireEvent.click(explorer.getByText("ch-ccu", { selector: ".arction-mono" }));
    const chForm = within(screen.getByTestId("entity-authoring-form"));
    expect((chForm.getByRole("checkbox", { name: /node-deleted-target/ }) as HTMLInputElement).checked).toBe(true);

    fireEvent.change(chForm.getByLabelText(/share_ratio/i), { target: { value: "0" } });
    fireEvent.click(chForm.getByRole("button", { name: /save changes/i }));
    await waitFor(() => {
      expect(patchEntityFields).toHaveBeenCalledWith("ch-ccu", [
        { path: ["share_ratio"], op: "set", value: 0 },
      ]);
    });

    // Negative share_ratio is still rejected
    fireEvent.change(chForm.getByLabelText(/share_ratio/i), { target: { value: "-0.1" } });
    fireEvent.click(chForm.getByRole("button", { name: /save changes/i }));
    expect(chForm.getByRole("alert").textContent).toMatch(/share_ratio/i);

    // 2) Interface with dangling producer preserves it in the dropdown and allows saving an unrelated name edit
    fireEvent.click(explorer.getByText("if-objects", { selector: ".arction-mono" }));
    const ifForm = within(screen.getByTestId("entity-authoring-form"));
    const producerSelect = ifForm.getByLabelText(/^producer$/i) as HTMLSelectElement;
    expect(producerSelect.value).toBe("fn-deleted-producer");
    expect(Array.from(producerSelect.options).some((o) => o.value === "fn-deleted-producer")).toBe(true);

    fireEvent.change(ifForm.getByLabelText(/^name$/i), {
      target: { value: "Detected Objects Updated" },
    });
    fireEvent.click(ifForm.getByRole("button", { name: /save changes/i }));
    await waitFor(() => {
      expect(patchEntityFields).toHaveBeenCalledWith("if-objects", [
        { path: ["name"], op: "set", value: "Detected Objects Updated" },
      ]);
    });
  });

  it("uses actual discovered snapshot.layout_files paths in YamlSourcePane instead of hardcoding .layout.yaml", async () => {
    const bundle = createAuthoringFixtureBundle();
    bundle.layouts = {
      power: { view: "power", nodes: { "rail-12v": { x: 10, y: 20 } } },
      logical: { view: "logical", nodes: { "fn-perception": { x: 30, y: 40 } } },
    };
    const { backend, readProjectFile, writeProjectFile } = createAuthoringBackend(bundle);
    backend.openProject = vi.fn(async () => ({
      project_path: "/workspace/authoring-arch",
      bundle: structuredClone(bundle),
      git_status: {
        is_git_repo: true,
        branch: "main",
        modified_files: 0,
        repo_root: "/workspace/authoring-arch",
      },
      loaded_at_ms: 1735036800000,
      layout_files: {
        power: ".arction/views/power.layout.yml",
        logical: ".arction/views/custom-logical.layout.yaml",
      },
    }));

    render(<App backend={backend} />);
    await screen.findByRole("heading", { name: "Demo Zonal Vehicle E/E" });

    const pane = screen.getByTestId("yaml-source-pane");
    fireEvent.click(within(pane).getByRole("button", { name: /yaml source/i }));
    const fileSelect = within(pane).getByLabelText("YAML File") as HTMLSelectElement;
    const optionValues = Array.from(fileSelect.options).map((o) => o.value);

    expect(optionValues).toContain(".arction/views/power.layout.yml");
    expect(optionValues).toContain(".arction/views/custom-logical.layout.yaml");
    expect(optionValues).not.toContain(".arction/views/power.layout.yaml");
    expect(optionValues).not.toContain(".arction/views/logical.layout.yaml");

    fireEvent.change(fileSelect, {
      target: { value: ".arction/views/custom-logical.layout.yaml" },
    });
    await waitFor(() => {
      expect(readProjectFile).toHaveBeenCalledWith(
        ".arction/views/custom-logical.layout.yaml",
      );
    });

    // Editing and saving writes back to the exact discovered custom-stemmed path
    const cmContent = pane.querySelector(".cm-content") as HTMLElement;
    const cmView = EditorView.findFromDOM(cmContent)!;
    const nextDoc = "view: logical\nnodes:\n  fn-perception:\n    x: 99\n    y: 40\n";
    act(() =>
      cmView.dispatch({
        changes: { from: 0, to: cmView.state.doc.length, insert: nextDoc },
      }),
    );
    fireEvent.click(within(pane).getByRole("button", { name: /save yaml/i }));
    await waitFor(() => {
      expect(writeProjectFile).toHaveBeenCalledWith(
        ".arction/views/custom-logical.layout.yaml",
        nextDoc,
        "# .arction/views/custom-logical.layout.yaml\n", false,
      );
    });
  });

  it("creates top-level entities (Node, Network, PowerRail, LogicalFunction, Team, Domain) from view toolbars with properly nested payloads", async () => {
    const { backend, createEntity } = createAuthoringBackend(
      createAuthoringFixtureBundle(),
    );
    render(<App backend={backend} />);

    await screen.findByRole("heading", { name: "Demo Zonal Vehicle E/E" });

    // 1) Communication view: create a Node with nested compute_capacity and power_draw
    fireEvent.click(screen.getByRole("button", { name: /\+ add node/i }));
    const nodeDialog = screen.getByRole("dialog", { name: /create node/i });
    fireEvent.change(within(nodeDialog).getByLabelText(/^id$/i), {
      target: { value: "node-zone-rear" },
    });
    fireEvent.change(within(nodeDialog).getByLabelText(/^name$/i), {
      target: { value: "Rear Zone Controller" },
    });
    fireEvent.change(within(nodeDialog).getByLabelText(/^kind$/i), {
      target: { value: "ecu" },
    });
    fireEvent.change(within(nodeDialog).getByLabelText(/voltage_v/i), {
      target: { value: "12" },
    });
    fireEvent.change(within(nodeDialog).getByLabelText(/^power_w \(normal\)$/i), {
      target: { value: "18.5" },
    });
    fireEvent.change(within(nodeDialog).getByLabelText(/cpu_cores/i), {
      target: { value: "4" },
    });
    fireEvent.click(within(nodeDialog).getByRole("button", { name: /^create$/i }));

    await waitFor(() => {
      expect(createEntity).toHaveBeenCalledWith(
        "node",
        expect.objectContaining({
          id: "node-zone-rear",
          name: "Rear Zone Controller",
          kind: "ecu",
          voltage_v: 12,
          power_draw: { normal: { power_w: 18.5 } },
          compute_capacity: { cpu_cores: 4 },
        }),
      );
    });

    // 2) Communication view: create a Bus Network
    fireEvent.click(screen.getByRole("button", { name: /\+ add network/i }));
    const netDialog = screen.getByRole("dialog", { name: /create network/i });
    fireEvent.change(within(netDialog).getByLabelText(/^id$/i), {
      target: { value: "net-canfd-rear" },
    });
    fireEvent.change(within(netDialog).getByLabelText(/^name$/i), {
      target: { value: "Rear CAN-FD Bus" },
    });
    const techSelect = within(netDialog).getByLabelText(
      /^technology$/i,
    ) as HTMLSelectElement;
    expect(techSelect.tagName).toBe("SELECT");
    expect(Array.from(techSelect.options).map((o) => o.textContent)).toEqual([
      "(none)",
      "CAN-FD",
      "CAN",
      "LIN",
      "FlexRay",
      "Ethernet",
    ]);
    const topologySelect = within(netDialog).getByLabelText(
      /^topology$/i,
    ) as HTMLSelectElement;
    expect(Array.from(topologySelect.options).map((o) => o.value)).toEqual([
      "",
      "bus",
    ]);
    expect(techSelect.value).toBe("can_fd");
    fireEvent.change(techSelect, {
      target: { value: "can_fd" },
    });
    fireEvent.change(within(netDialog).getByLabelText(/max_bandwidth_mbps/i), {
      target: { value: "5" },
    });
    fireEvent.click(within(netDialog).getByRole("button", { name: /^create$/i }));

    await waitFor(() => {
      expect(createEntity).toHaveBeenCalledWith(
        "network",
        expect.objectContaining({
          id: "net-canfd-rear",
          name: "Rear CAN-FD Bus",
          technology: "can_fd",
          max_bandwidth_mbps: 5,
        }),
      );
    });

    // 3) Power view: create a PowerRail with nested mode_limits
    fireEvent.click(screen.getByRole("tab", { name: "Power Topology" }));
    fireEvent.click(screen.getByRole("button", { name: /\+ add powerrail/i }));
    const railDialog = screen.getByRole("dialog", { name: /create powerrail/i });
    fireEvent.change(within(railDialog).getByLabelText(/^id$/i), {
      target: { value: "rail-48v" },
    });
    fireEvent.change(within(railDialog).getByLabelText(/^name$/i), {
      target: { value: "48V Secondary Rail" },
    });
    fireEvent.change(within(railDialog).getByLabelText(/voltage_v/i), {
      target: { value: "48" },
    });
    fireEvent.change(within(railDialog).getByLabelText(/Max Current \(A\)/i), {
      target: { value: "60" },
    });
    fireEvent.change(within(railDialog).getByLabelText(/^max_current_a \(normal\)$/i), {
      target: { value: "45" },
    });
    fireEvent.click(within(railDialog).getByRole("button", { name: /^create$/i }));

    await waitFor(() => {
      expect(createEntity).toHaveBeenCalledWith(
        "power_rail",
        expect.objectContaining({
          id: "rail-48v",
          name: "48V Secondary Rail",
          voltage_v: 48,
          max_current_a: 60,
          mode_limits: { normal: { max_current_a: 45 } },
        }),
      );
    });

    // 4) Logical view: create a LogicalFunction with nested compute_demand
    fireEvent.click(screen.getByRole("tab", { name: "Logical Interfaces" }));
    fireEvent.click(screen.getByRole("button", { name: /\+ add logicalfunction/i }));
    const fnDialog = screen.getByRole("dialog", { name: /create logicalfunction/i });
    fireEvent.change(within(fnDialog).getByLabelText(/^id$/i), {
      target: { value: "fn-body-lighting" },
    });
    fireEvent.change(within(fnDialog).getByLabelText(/^name$/i), {
      target: { value: "Exterior Lighting Control" },
    });
    fireEvent.change(within(fnDialog).getByLabelText(/cpu_cores/i), {
      target: { value: "1.5" },
    });
    fireEvent.click(within(fnDialog).getByRole("button", { name: /^create$/i }));

    await waitFor(() => {
      expect(createEntity).toHaveBeenCalledWith(
        "logical_function",
        expect.objectContaining({
          id: "fn-body-lighting",
          name: "Exterior Lighting Control",
          compute_demand: { cpu_cores: 1.5 },
        }),
      );
    });

    // 5) Unified Create menu: create a Team and a Domain
    const govSelect = screen.getByLabelText("Create entity");
    fireEvent.change(govSelect, { target: { value: "team" } });
    const teamDialog = screen.getByRole("dialog", { name: /create team/i });
    fireEvent.change(within(teamDialog).getByLabelText(/^id$/i), {
      target: { value: "team-body" },
    });
    fireEvent.change(within(teamDialog).getByLabelText(/^name$/i), {
      target: { value: "Body Electronics Team" },
    });
    fireEvent.change(within(teamDialog).getByLabelText(/github_team/i), {
      target: { value: "@org/body-ee" },
    });
    fireEvent.click(within(teamDialog).getByRole("button", { name: /^create$/i }));

    await waitFor(() => {
      expect(createEntity).toHaveBeenCalledWith(
        "team",
        expect.objectContaining({
          id: "team-body",
          name: "Body Electronics Team",
          github_team: "@org/body-ee",
        }),
      );
    });

    fireEvent.change(screen.getByLabelText("Create entity"), {
      target: { value: "domain" },
    });
    const domainDialog = screen.getByRole("dialog", { name: /create domain/i });
    fireEvent.change(within(domainDialog).getByLabelText(/^id$/i), {
      target: { value: "domain-body" },
    });
    fireEvent.change(within(domainDialog).getByLabelText(/^name$/i), {
      target: { value: "Body" },
    });
    fireEvent.change(within(domainDialog).getByLabelText(/default_owner/i), {
      target: { value: "team-adas" },
    });
    fireEvent.click(within(domainDialog).getByRole("button", { name: /^create$/i }));

    await waitFor(() => {
      expect(createEntity).toHaveBeenCalledWith(
        "domain",
        expect.objectContaining({
          id: "domain-body",
          name: "Body",
          default_owner: "team-adas",
        }),
      );
    });
  });

  it("prefills cross-node camera routes, blocks intra-node and repairs dangling paths", async () => {
    const bundle = createAuthoringFixtureBundle();
    const m = bundle.model;
    m.functions.push({ ...m.functions[0], id: "fn-camera", name: "Camera" });
    m.function_allocations.push({ ...m.function_allocations[0], id: "alloc-cam", function: "fn-camera", node: "node-front-radar", partition: null });
    m.interfaces.push({ ...m.interfaces[0], id: "if-video", name: "Video", consumers: ["fn-camera"] });
    m.links[1].network = "net-eth-backbone";
    m.interfaces.push({ ...m.interfaces[1], id: "if-legacy", name: "Legacy video", consumers: ["fn-camera"] });
    m.interface_routes = [];
    bundle.model.interface_routes.push({
      id: "route-legacy",
      interface: "if-legacy",
      path: ["link-dangling-custom"],
      domain: "domain-adas",
      source_file: "allocations/compute.yaml",
    });
    const { backend, createEntity, patchEntityFields, deleteEntity } =
      createAuthoringBackend(bundle);
    render(<App backend={backend} />);

    await screen.findByRole("heading", { name: "Demo Zonal Vehicle E/E" });

    // 1) Allocation & Load toolbar exposes "+ Add InterfaceRoute"
    fireEvent.click(screen.getByRole("tab", { name: "Allocation & Load" }));
    fireEvent.click(
      screen.getByRole("button", { name: /\+ add interfaceroute/i }),
    );
    const routeDialog = screen.getByRole("dialog", {
      name: /create interfaceroute/i,
    });

    fireEvent.change(within(routeDialog).getByLabelText(/^id$/i), {
      target: { value: "route-objects-explicit" },
    });
    const formDialog = within(routeDialog);
    const iface = formDialog.getByLabelText(/^interface$/i) as HTMLSelectElement;
    expect(iface.value).toBe("if-video");
    expect(formDialog.getByText(/Producer.*fn-perception.*node-ccu.*part-adas-soc/)).toBeTruthy();
    expect(formDialog.getByText(/Consumer.*fn-camera.*node-front-radar/)).toBeTruthy();
    expect(formDialog.getByRole("list").textContent).toContain("net-eth-backbone");
    const save = formDialog.getByRole("button", {name: "Create"}) as HTMLButtonElement;
    fireEvent.change(iface, {target: {value: "if-objects"}});
    expect(formDialog.getByText(/zero external hops/i)).toBeTruthy();
    expect(save.disabled).toBe(true);
    fireEvent.change(iface, {target: {value: "if-video"}});
    fireEvent.click(formDialog.getByLabelText("Remove hop 1"));
    expect(save.disabled).toBe(true);
    const hopSelect = within(routeDialog).getByLabelText(
      /add path hop/i,
    ) as HTMLSelectElement;
    const addHopBtn = within(routeDialog).getByRole("button", {
      name: /\+ add hop/i,
    }) as HTMLButtonElement;
    fireEvent.change(hopSelect, { target: { value: "link-ccu-eth" } });
    fireEvent.click(addHopBtn);
    // Selector resets after adding a hop to prevent accidental duplicate hops
    expect(hopSelect.value).toBe("");
    expect(addHopBtn.disabled).toBe(true);
    expect(save.disabled).toBe(true);
    expect(Array.from(hopSelect.options).map(o => o.value)).toEqual(["", "link-radar-canfd"]);
    fireEvent.change(hopSelect, { target: { value: "link-radar-canfd" } });
    fireEvent.click(addHopBtn);

    expect(save.disabled).toBe(false);
    fireEvent.click(
      within(routeDialog).getByRole("button", { name: /move hop 2 up/i }),
    );
    expect(save.disabled).toBe(true);
    fireEvent.click(
      within(routeDialog).getByRole("button", { name: /move hop 1 down/i }),
    );

    fireEvent.click(
      within(routeDialog).getByRole("button", { name: /^create$/i }),
    );

    await waitFor(() => {
      expect(createEntity).toHaveBeenCalledWith(
        "interface_route",
        expect.objectContaining({
          id: "route-objects-explicit",
          interface: "if-video",
          path: ["link-ccu-eth", "link-radar-canfd"],
          domain: "domain-adas",
        }),
      );
    });

    // 2) Inspect route-legacy with custom/dangling hop ID: replace it with a single shared bus, then delete it
    const explorer = within(screen.getByTestId("search-results"));
    fireEvent.click(
      explorer.getByText("route-legacy", { selector: ".arction-mono" }),
    );
    const form = within(screen.getByTestId("entity-authoring-form"));
    expect(form.getByText(/link-dangling-custom/)).toBeTruthy();

    fireEvent.click(form.getByLabelText("Remove hop 1"));
    fireEvent.change(form.getByLabelText(/add path hop/i), {
      target: { value: "net-eth-backbone" },
    });
    fireEvent.click(form.getByRole("button", { name: /\+ add hop/i }));
    fireEvent.click(form.getByRole("button", { name: /save changes/i }));

    await screen.findByText("Saved minimal YAML diff.");
    expect(patchEntityFields).toHaveBeenCalledWith("route-legacy", [
      {
        path: ["path"],
        op: "set",
        value: ["net-eth-backbone"],
      },
    ]);

    const inspector = screen.getByTestId("entity-inspector");
    fireEvent.click(within(inspector).getByRole("button", { name: /^delete$/i }));
    fireEvent.click(
      within(inspector).getByRole("button", { name: /confirm delete/i }),
    );
    await waitFor(() => {
      expect(deleteEntity).toHaveBeenCalledWith("route-legacy");
    });
  });

  it("supports deleting all 6 top-level entity kinds with downstream reference impact warnings before confirmation", async () => {
    const { backend, deleteEntity } = createAuthoringBackend(
      createAuthoringFixtureBundle(),
    );
    render(<App backend={backend} />);

    await screen.findByRole("heading", { name: "Demo Zonal Vehicle E/E" });

    const selectEntity = (id: string) => {
      const explorer = within(screen.getByTestId("search-results"));
      fireEvent.click(explorer.getByText(id, { selector: ".arction-mono" }));
      return screen.getByTestId("entity-inspector");
    };

    // 1) Node deletion shows Links, PowerChannels, FunctionAllocations, and nested ComputePartitions; Cancel aborts
    let inspector = selectEntity("node-ccu");
    fireEvent.click(within(inspector).getByRole("button", { name: /^delete$/i }));
    const nodeConfirm = within(inspector).getByTestId("delete-confirmation");
    expect(nodeConfirm.textContent).toMatch(/Links?/i);
    expect(nodeConfirm.textContent).toMatch(/PowerChannels?/i);
    expect(nodeConfirm.textContent).toMatch(/Allocations?/i);
    expect(nodeConfirm.textContent).toMatch(/part-adas-soc/);

    fireEvent.click(within(nodeConfirm).getByRole("button", { name: /cancel/i }));
    expect(deleteEntity).not.toHaveBeenCalled();

    fireEvent.click(within(inspector).getByRole("button", { name: /^delete$/i }));
    fireEvent.click(
      within(inspector).getByRole("button", { name: /confirm delete/i }),
    );
    await waitFor(() => {
      expect(deleteEntity).toHaveBeenCalledWith("node-ccu");
    });

    // 2) Network deletion shows referencing Links / InterfaceRoutes
    inspector = selectEntity("net-eth-backbone");
    fireEvent.click(within(inspector).getByRole("button", { name: /^delete$/i }));
    const netConfirm = within(inspector).getByTestId("delete-confirmation");
    expect(netConfirm.textContent).toMatch(/Links?/i);
    fireEvent.click(
      within(netConfirm).getByRole("button", { name: /confirm delete/i }),
    );
    await waitFor(() => {
      expect(deleteEntity).toHaveBeenCalledWith("net-eth-backbone");
    });

    // 3) PowerRail deletion shows referencing PowerChannels
    inspector = selectEntity("rail-12v");
    fireEvent.click(within(inspector).getByRole("button", { name: /^delete$/i }));
    const railConfirm = within(inspector).getByTestId("delete-confirmation");
    expect(railConfirm.textContent).toMatch(/PowerChannels?/i);
    fireEvent.click(
      within(railConfirm).getByRole("button", { name: /confirm delete/i }),
    );
    await waitFor(() => {
      expect(deleteEntity).toHaveBeenCalledWith("rail-12v");
    });

    // 4) LogicalFunction deletion shows referencing Interfaces and Allocations
    inspector = selectEntity("fn-perception");
    fireEvent.click(within(inspector).getByRole("button", { name: /^delete$/i }));
    const fnConfirm = within(inspector).getByTestId("delete-confirmation");
    expect(fnConfirm.textContent).toMatch(/Interfaces?/i);
    expect(fnConfirm.textContent).toMatch(/Allocations?/i);
    fireEvent.click(
      within(fnConfirm).getByRole("button", { name: /confirm delete/i }),
    );
    await waitFor(() => {
      expect(deleteEntity).toHaveBeenCalledWith("fn-perception");
    });

    // 5) Team deletion shows referencing Domain(s)
    inspector = selectEntity("team-adas");
    fireEvent.click(within(inspector).getByRole("button", { name: /^delete$/i }));
    const teamConfirm = within(inspector).getByTestId("delete-confirmation");
    expect(teamConfirm.textContent).toMatch(/Domains?/i);
    fireEvent.click(
      within(teamConfirm).getByRole("button", { name: /confirm delete/i }),
    );
    await waitFor(() => {
      expect(deleteEntity).toHaveBeenCalledWith("team-adas");
    });

    // 6) Domain deletion shows referencing entities
    inspector = selectEntity("domain-adas");
    fireEvent.click(within(inspector).getByRole("button", { name: /^delete$/i }));
    const domainConfirm = within(inspector).getByTestId("delete-confirmation");
    expect(domainConfirm.textContent).toMatch(/affects \d+ referencing/i);
    fireEvent.click(
      within(domainConfirm).getByRole("button", { name: /confirm delete/i }),
    );
    await waitFor(() => {
      expect(deleteEntity).toHaveBeenCalledWith("domain-adas");
    });
  });

  it("renders inline per-PowerMode tables on Node, PowerRail, and PowerChannel forms & creation modals, highlights active canvas mode, prevents W/A conflicts by construction, and saves multiple modes in one submit", async () => {
    const bundle = createAuthoringFixtureBundle();
    bundle.power_modes = ["sleep", "standby", "normal", "peak"];
    bundle.budgets.power.power_modes = ["sleep", "standby", "normal", "peak"];
    bundle.model.nodes[0].power_draw = { normal: { power_w: 60 } };

    const { backend, patchEntityFields, createEntity } =
      createAuthoringBackend(bundle);
    render(<App backend={backend} />);

    await screen.findByRole("heading", { name: "Demo Zonal Vehicle E/E" });

    // Switch active canvas PowerMode to "sleep"
    fireEvent.click(screen.getByRole("tab", { name: "Power Topology" }));
    const powerModeSelect = screen.getByLabelText("Power Mode", {
      selector: ".arction-subbar select",
    });
    fireEvent.change(powerModeSelect, { target: { value: "sleep" } });

    // 1) Node Inspector: shows all 4 modes at once, highlights "sleep", W/A toggle prevents conflict
    const explorer = within(screen.getByTestId("search-results"));
    fireEvent.click(explorer.getByText("node-ccu", { selector: ".arction-mono" }));
    const nodeForm = within(screen.getByTestId("entity-authoring-form"));
    const nodeTable = nodeForm.getByTestId("power-mode-table");

    for (const mode of ["sleep", "standby", "normal", "peak"]) {
      const row = nodeTable.querySelector(
        `[data-power-mode="${mode}"]`,
      ) as HTMLElement | null;
      expect(row).not.toBeNull();
      expect(row?.getAttribute("data-active-mode")).toBe(
        mode === "sleep" ? "true" : "false",
      );
    }

    // sleep: toggle to A and enter 0.02
    fireEvent.click(within(nodeTable).getByRole("button", { name: "A unit (sleep)" }));
    fireEvent.change(within(nodeTable).getByLabelText("current_a (sleep)"), {
      target: { value: "0.02" },
    });
    // standby: enter 8.5 W
    fireEvent.change(within(nodeTable).getByLabelText("power_w (standby)"), {
      target: { value: "8.5" },
    });
    // normal: toggle W -> A (no dual power_w/current_a input possible) and set 5 A
    fireEvent.click(within(nodeTable).getByRole("button", { name: "A unit (normal)" }));
    expect(within(nodeTable).queryByLabelText("power_w (normal)")).toBeNull();
    fireEvent.change(within(nodeTable).getByLabelText("current_a (normal)"), {
      target: { value: "5" },
    });
    // peak: enter 95 W
    fireEvent.change(within(nodeTable).getByLabelText("power_w (peak)"), {
      target: { value: "95" },
    });

    fireEvent.click(nodeForm.getByRole("button", { name: /save changes/i }));
    await screen.findByText("Saved minimal YAML diff.");

    expect(patchEntityFields).toHaveBeenLastCalledWith("node-ccu", [
      { path: ["power_draw", "sleep", "current_a"], op: "set", value: 0.02 },
      { path: ["power_draw", "standby", "power_w"], op: "set", value: 8.5 },
      { path: ["power_draw", "normal", "current_a"], op: "set", value: 5 },
      { path: ["power_draw", "peak", "power_w"], op: "set", value: 95 },
      { path: ["power_draw", "normal", "power_w"], op: "remove" },
    ]);

    // 2) PowerRail Inspector: edit sleep & peak mode_limits in one save
    fireEvent.click(explorer.getByText("rail-12v", { selector: ".arction-mono" }));
    const railForm = within(screen.getByTestId("entity-authoring-form"));
    const railTable = railForm.getByTestId("power-mode-table");
    expect(
      railTable.querySelector('[data-power-mode="sleep"]')?.getAttribute("data-active-mode"),
    ).toBe("true");
    fireEvent.change(within(railTable).getByLabelText("max_current_a (sleep)"), {
      target: { value: "0.5" },
    });
    fireEvent.change(within(railTable).getByLabelText("max_power_w (peak)"), {
      target: { value: "1500" },
    });
    fireEvent.click(railForm.getByRole("button", { name: /save changes/i }));
    await screen.findByText("Saved minimal YAML diff.");

    expect(patchEntityFields).toHaveBeenLastCalledWith("rail-12v", [
      { path: ["mode_limits", "sleep", "max_current_a"], op: "set", value: 0.5 },
      { path: ["mode_limits", "peak", "max_power_w"], op: "set", value: 1500 },
    ]);

    // 3) Create PowerChannel modal includes inline per-PowerMode table covering all declared modes
    fireEvent.click(screen.getByRole("button", { name: /\+ add powerchannel/i }));
    const chDialog = screen.getByRole("dialog", { name: /create powerchannel/i });
    const chTable = within(chDialog).getByTestId("power-mode-table");
    expect(
      chTable.querySelector('[data-power-mode="sleep"]')?.getAttribute("data-active-mode"),
    ).toBe("true");
    fireEvent.change(within(chDialog).getByLabelText(/^id$/i), {
      target: { value: "ch-multimode" },
    });
    fireEvent.change(within(chDialog).getByLabelText(/^name$/i), {
      target: { value: "Multi-Mode Feed" },
    });
    fireEvent.change(within(chTable).getByLabelText("max_current_a (sleep)"), {
      target: { value: "0.2" },
    });
    fireEvent.change(within(chTable).getByLabelText("max_power_w (peak)"), {
      target: { value: "300" },
    });
    fireEvent.click(within(chDialog).getByRole("button", { name: /^create$/i }));

    await waitFor(() => {
      expect(createEntity).toHaveBeenCalledWith(
        "power_channel",
        expect.objectContaining({
          id: "ch-multimode",
          mode_limits: {
            sleep: { max_current_a: 0.2 },
            peak: { max_power_w: 300 },
          },
        }),
      );
    });
  });

  it("surfaces pre-existing dual power_w+current_a conflicts, resolves them on unit click, and clears magnitude when toggling W/A without conflict", async () => {
    const bundle = createAuthoringFixtureBundle();
    bundle.power_modes = ["sleep", "normal", "peak"];
    bundle.budgets.power.power_modes = ["sleep", "normal", "peak"];
    bundle.model.nodes[0].power_draw = {
      normal: { power_w: 60, current_a: 5 },
      peak: { power_w: 95 },
    };

    const { backend, patchEntityFields } = createAuthoringBackend(bundle);
    render(<App backend={backend} />);
    await screen.findByRole("heading", { name: "Demo Zonal Vehicle E/E" });

    const explorer = within(screen.getByTestId("search-results"));
    fireEvent.click(explorer.getByText("node-ccu", { selector: ".arction-mono" }));
    const form = within(screen.getByTestId("entity-authoring-form"));
    const table = form.getByTestId("power-mode-table");

    // Pre-existing dual power_w + current_a conflict on "normal" is visibly flagged
    const normalRow = table.querySelector(
      '[data-power-mode="normal"]',
    ) as HTMLElement;
    expect(within(normalRow).getByRole("alert").textContent).toMatch(/60.*5|conflict/i);

    // Clicking W resolves the conflict by keeping power_w (60) and clearing current_a
    fireEvent.click(within(normalRow).getByRole("button", { name: "W unit (normal)" }));
    expect(within(normalRow).queryByRole("alert")).toBeNull();
    expect(
      (within(normalRow).getByLabelText("power_w (normal)") as HTMLInputElement).value,
    ).toBe("60");

    // Non-conflict toggle on "peak" (95 W -> A) clears the input instead of carrying 95 A
    const peakRow = table.querySelector(
      '[data-power-mode="peak"]',
    ) as HTMLElement;
    fireEvent.click(within(peakRow).getByRole("button", { name: "A unit (peak)" }));
    expect(
      (within(peakRow).getByLabelText("current_a (peak)") as HTMLInputElement).value,
    ).toBe("");
    fireEvent.change(within(peakRow).getByLabelText("current_a (peak)"), {
      target: { value: "8" },
    });

    fireEvent.click(form.getByRole("button", { name: /save changes/i }));
    await screen.findByText("Saved minimal YAML diff.");

    expect(patchEntityFields).toHaveBeenLastCalledWith("node-ccu", [
      { path: ["power_draw", "peak", "current_a"], op: "set", value: 8 },
      { path: ["power_draw", "normal", "current_a"], op: "remove" },
      { path: ["power_draw", "peak", "power_w"], op: "remove" },
    ]);
  });

  it("supports inline per-PowerMode tables on Node creation modal, PowerRail creation modal, and PowerChannel Inspector", async () => {
    const bundle = createAuthoringFixtureBundle();
    bundle.power_modes = ["sleep", "normal", "peak"];
    bundle.budgets.power.power_modes = ["sleep", "normal", "peak"];

    const { backend, createEntity, patchEntityFields } =
      createAuthoringBackend(bundle);
    render(<App backend={backend} />);
    await screen.findByRole("heading", { name: "Demo Zonal Vehicle E/E" });

    // 1) Node creation modal with W/A toggle across modes
    fireEvent.click(screen.getByRole("tab", { name: "Communication Topology" }));
    fireEvent.click(screen.getByRole("button", { name: /\+ add node/i }));
    const nodeDialog = screen.getByRole("dialog", { name: /create node/i });
    const nodeTable = within(nodeDialog).getByTestId("power-mode-table");
    fireEvent.change(within(nodeDialog).getByLabelText(/^id$/i), {
      target: { value: "node-zone-rear" },
    });
    fireEvent.change(within(nodeDialog).getByLabelText(/^name$/i), {
      target: { value: "Rear Zone Controller" },
    });
    fireEvent.click(within(nodeTable).getByRole("button", { name: "A unit (sleep)" }));
    fireEvent.change(within(nodeTable).getByLabelText("current_a (sleep)"), {
      target: { value: "0.015" },
    });
    fireEvent.change(within(nodeTable).getByLabelText("power_w (normal)"), {
      target: { value: "18" },
    });
    fireEvent.click(within(nodeDialog).getByRole("button", { name: /^create$/i }));
    await waitFor(() => {
      expect(createEntity).toHaveBeenCalledWith(
        "node",
        expect.objectContaining({
          id: "node-zone-rear",
          power_draw: {
            sleep: { current_a: 0.015 },
            normal: { power_w: 18 },
          },
        }),
      );
    });

    // 2) PowerRail creation modal with multi-mode mode_limits
    fireEvent.click(screen.getByRole("tab", { name: "Power Topology" }));
    fireEvent.click(screen.getByRole("button", { name: /\+ add powerrail/i }));
    const railDialog = screen.getByRole("dialog", { name: /create powerrail/i });
    const railTable = within(railDialog).getByTestId("power-mode-table");
    fireEvent.change(within(railDialog).getByLabelText(/^id$/i), {
      target: { value: "rail-48v" },
    });
    fireEvent.change(within(railDialog).getByLabelText(/^name$/i), {
      target: { value: "48V Rail" },
    });
    fireEvent.change(within(railTable).getByLabelText("max_current_a (sleep)"), {
      target: { value: "0.1" },
    });
    fireEvent.change(within(railTable).getByLabelText("max_power_w (peak)"), {
      target: { value: "4000" },
    });
    fireEvent.click(within(railDialog).getByRole("button", { name: /^create$/i }));
    await waitFor(() => {
      expect(createEntity).toHaveBeenCalledWith(
        "power_rail",
        expect.objectContaining({
          id: "rail-48v",
          mode_limits: {
            sleep: { max_current_a: 0.1 },
            peak: { max_power_w: 4000 },
          },
        }),
      );
      expect(screen.queryByRole("dialog", { name: /create powerrail/i })).toBeNull();
    });

    // 3) PowerChannel Inspector multi-mode mode_limits save
    const explorer = within(screen.getByTestId("search-results"));
    fireEvent.click(explorer.getByText("ch-ccu", { selector: ".arction-mono" }));
    const chForm = within(await screen.findByTestId("entity-authoring-form"));
    const chTable = chForm.getByTestId("power-mode-table");
    fireEvent.change(within(chTable).getByLabelText("max_current_a (sleep)"), {
      target: { value: "0.25" },
    });
    fireEvent.change(within(chTable).getByLabelText("max_power_w (peak)"), {
      target: { value: "350" },
    });
    fireEvent.click(chForm.getByRole("button", { name: /save changes/i }));
    await screen.findByText("Saved minimal YAML diff.");
    expect(patchEntityFields).toHaveBeenLastCalledWith("ch-ccu", [
      { path: ["mode_limits", "sleep", "max_current_a"], op: "set", value: 0.25 },
      { path: ["mode_limits", "peak", "max_power_w"], op: "set", value: 350 },
    ]);
  });

  it("tracks surviving source row indices when removing the first of two duplicate LIN slots", async () => {
    const bundle = createAuthoringFixtureBundle();
    bundle.schema_version = 2;
    bundle.model.networks.push({
      id: "net-lin",
      name: "Tailgate LIN",
      technology: "lin",
      topology: "bus",
      domain: "domain-platform",
      source_file: "physical/networks.yaml",
    });
    bundle.model.frames = [
      {
        id: "frame-lin-1",
        name: "Latch Request",
        network: "net-lin",
        pdu: "pdu-1",
        length_bytes: 2,
        frame_id: 16,
        publisher: "node-ccu",
        source_file: "communication/lin.yaml",
      },
    ];
    bundle.model.schedule_tables = [
      {
        id: "sched-lin",
        name: "Latch Schedule",
        network: "net-lin",
        slots: [
          { frame: "frame-lin-1", delay_ms: 10 },
          { frame: "frame-lin-1", delay_ms: 10 },
        ],
        source_file: "communication/lin.yaml",
      },
    ];
    const { backend, patchEntityFields } = createAuthoringBackend(bundle);
    render(<App backend={backend} />);
    await screen.findByRole("heading", { name: "Demo Zonal Vehicle E/E" });

    fireEvent.click(screen.getByRole("tab", { name: "Communication Matrix" }));
    fireEvent.click(screen.getByRole("tab", { name: "LIN" }));
    fireEvent.click(screen.getAllByRole("row", { name: /Latch Schedule/ })[0]);

    const form = within(await screen.findByTestId("entity-authoring-form"));
    fireEvent.click(form.getByRole("button", { name: "Remove slot 1" }));
    fireEvent.click(form.getByRole("button", { name: /save changes/i }));

    await waitFor(() => {
      expect(patchEntityFields).toHaveBeenCalledWith("sched-lin", [
        {
          path: ["slots"],
          op: "set",
          value: [{ frame: "frame-lin-1", delay_ms: 10 }],
          mapping_rows: [1],
        },
      ]);
    });
  });

  it("excludes point-to-point CAN and LIN networks from Frame and ScheduleTable authoring forms", async () => {
    const bundle = createAuthoringFixtureBundle();
    bundle.schema_version = 2;
    bundle.model.networks.push(
      {
        id: "net-lin-bus",
        name: "Tailgate LIN Bus",
        technology: "lin",
        topology: "bus",
        domain: "domain-platform",
        source_file: "physical/networks.yaml",
      },
      {
        id: "net-lin-p2p",
        name: "Point-to-Point LIN",
        technology: "lin",
        topology: "point_to_point",
        domain: "domain-platform",
        source_file: "physical/networks.yaml",
      },
    );
    const { backend } = createAuthoringBackend(bundle);
    render(<App backend={backend} />);
    await screen.findByRole("heading", { name: "Demo Zonal Vehicle E/E" });

    // Open Create Frame modal
    fireEvent.change(screen.getByLabelText("Create entity"), { target: { value: "frame" } });
    const frameDialog = await screen.findByRole("dialog", { name: /create frame/i });
    const frameNetSelect = within(frameDialog).getByLabelText(/^network/i);
    expect(within(frameNetSelect).queryByRole("option", { name: /net-lin-bus/ })).toBeTruthy();
    expect(within(frameNetSelect).queryByRole("option", { name: /net-lin-p2p/ })).toBeNull();
    fireEvent.click(within(frameDialog).getByRole("button", { name: /cancel/i }));

    // Open Create ScheduleTable modal
    fireEvent.change(screen.getByLabelText("Create entity"), {
      target: { value: "schedule_table" },
    });
    const schedDialog = await screen.findByRole("dialog", { name: /create scheduletable/i });
    const schedNetSelect = within(schedDialog).getByLabelText(/^network/i);
    expect(within(schedNetSelect).queryByRole("option", { name: /net-lin-bus/ })).toBeTruthy();
    expect(within(schedNetSelect).queryByRole("option", { name: /net-lin-p2p/ })).toBeNull();
  });

  it("edits ethernet.vlans[].subnet and authors SocketConnections with live IP/subnet/port conflict hints", async () => {
    const bundle = createAuthoringFixtureBundle();
    bundle.schema_version = 2;
    const eth = bundle.model.networks.find((n) => n.id === "net-eth-backbone")!;
    eth.ethernet = {
      vlans: [{ id: 10, name: "ADAS", subnet: "10.10.0.0/24" }],
      queues: [],
    };
    bundle.model.pdus = [
      {
        id: "pdu-cam",
        name: "Camera Video",
        length_kind: "variable",
        max_length_bytes: 2097152,
        mappings: [],
        source_file: "communication/adas.yaml",
      },
    ];
    bundle.model.socket_connections = [
      {
        id: "sock-existing",
        name: "Existing TCP",
        protocol: "tcp",
        network: "net-eth-backbone",
        vlan_id: 10,
        pdus: ["pdu-cam"],
        provider: { node: "node-ccu", ip: "10.10.0.10", l4_port: 30500 },
        consumers: [{ node: "node-front-radar", ip: "10.10.0.20", l4_port: "dynamic" }],
        tcp: { role: "server", connection: "persistent" },
        source_file: "communication/sockets.yaml",
      },
    ];
    const { backend, createEntity, patchEntityFields, deleteEntity } =
      createAuthoringBackend(bundle);
    render(<App backend={backend} />);
    await screen.findByRole("heading", { name: "Demo Zonal Vehicle E/E" });

    // 1. Edit VLAN subnet on Ethernet Network
    fireEvent.click(
      within(screen.getByTestId("search-results")).getByText("net-eth-backbone", {
        selector: ".arction-mono",
      }),
    );
    const netForm = within(await screen.findByTestId("entity-authoring-form"));
    const subnetInput = netForm.getByLabelText("VLAN 1 Subnet (CIDR)");
    expect((subnetInput as HTMLInputElement).value).toBe("10.10.0.0/24");
    fireEvent.change(subnetInput, { target: { value: "10.10.1.0/24" } });
    fireEvent.click(netForm.getByRole("button", { name: /save changes/i }));
    await waitFor(() => {
      expect(patchEntityFields).toHaveBeenCalledWith("net-eth-backbone", [
        {
          path: ["ethernet"],
          op: "set",
          value: {
            vlans: [{ id: 10, name: "ADAS", subnet: "10.10.1.0/24" }],
            queues: [],
          },
        },
      ]);
    });

    // 2. Create SocketConnection with live subnet, IP conflict, and provider port conflict hints
    fireEvent.click(screen.getByRole("tab", { name: "Communication Matrix" }));
    fireEvent.click(screen.getByRole("button", { name: "+ Add SocketConnection" }));
    const dialog = within(await screen.findByRole("dialog", { name: /create socketconnection/i }));
    fireEvent.change(dialog.getByLabelText(/^name/i), { target: { value: "Camera UDP" } });
    fireEvent.change(dialog.getByLabelText("Provider Node"), { target: { value: "node-ccu" } });
    fireEvent.change(dialog.getByLabelText("Provider IP"), { target: { value: "10.99.0.10" } });
    const alerts = dialog.getAllByRole("alert").map((el) => el.textContent ?? "").join("\n");
    expect(alerts).toContain("outside VLAN 10 subnet");
    expect(alerts).toContain("already uses IP 10.10.0.10");

    // Fix provider IP to 10.10.0.10 with dynamic port, set UDP multicast consumer 239.10.0.1:5000
    fireEvent.change(dialog.getByLabelText("Provider IP"), { target: { value: "10.10.0.10" } });
    fireEvent.change(dialog.getByLabelText("Consumer 1 Node"), { target: { value: "node-front-radar" } });
    fireEvent.change(dialog.getByLabelText("Consumer 1 IP"), { target: { value: "239.10.0.1" } });
    fireEvent.change(dialog.getByLabelText("Consumer 1 Port"), { target: { value: "5000" } });
    expect(dialog.queryByRole("alert")).toBeNull();

    fireEvent.click(dialog.getByRole("button", { name: /^create$/i }));
    await waitFor(() => {
      expect(createEntity).toHaveBeenCalledWith(
        "socket_connection",
        expect.objectContaining({
          name: "Camera UDP",
          protocol: "udp",
          network: "net-eth-backbone",
          vlan_id: 10,
          pdus: ["pdu-cam"],
          provider: { node: "node-ccu", ip: "10.10.0.10", l4_port: "dynamic" },
          consumers: [{ node: "node-front-radar", ip: "239.10.0.1", l4_port: 5000 }],
        }),
      );
    });

    // 3. Edit and delete existing SocketConnection from Matrix Socket tab
    fireEvent.click(screen.getByRole("tab", { name: "Socket (UDP/TCP)" }));
    fireEvent.click(screen.getByRole("row", { name: /Existing TCP/ }));
    await screen.findByTestId("entity-authoring-form");
    const sockInspector = within(screen.getByTestId("entity-inspector"));
    fireEvent.click(sockInspector.getByRole("button", { name: /^delete$/i }));
    fireEvent.click(sockInspector.getByRole("button", { name: /confirm delete/i }));
    await waitFor(() => {
      expect(deleteEntity).toHaveBeenCalledWith("sock-existing");
    });
  });

  it("handles empty Interface consumers cleanly, detects live hints against network-omitted sockets, and resets stale vlan_id on network switch", async () => {
    const bundle = createAuthoringFixtureBundle();
    bundle.schema_version = 2;
    bundle.model.interfaces.push({
      id: "if-empty-consumers",
      name: "Unconsumed Signal",
      kind: "signal",
      producer: "fn-perception",
      consumers: [],
      domain: "domain-adas",
      payload_bytes: 8,
      rate_hz: 10,
      source_file: "logical/adas.yaml",
    });
    const eth = bundle.model.networks.find((n) => n.id === "net-eth-backbone")!;
    eth.ethernet = {
      vlans: [{ id: 10, name: "ADAS", subnet: "10.10.0.0/24" }],
      queues: [],
    };
    bundle.model.networks.push({
      id: "net-eth-aux",
      name: "Aux Ethernet",
      technology: "ethernet",
      topology: "switched",
      max_bandwidth_mbps: 1000,
      domain: "domain-platform",
      ethernet: {
        vlans: [{ id: 30, name: "Aux", subnet: "10.30.0.0/24" }],
        queues: [],
      },
      source_file: "physical/networks/eth.yaml",
    });
    bundle.model.pdus = [
      {
        id: "pdu-cam",
        name: "Camera Video",
        length_kind: "variable",
        max_length_bytes: 2097152,
        mappings: [],
        source_file: "communication/adas.yaml",
      },
    ];
    // Existing socket intentionally omits `network` (resolves via unique VLAN 10)
    bundle.model.socket_connections = [
      {
        id: "sock-no-net",
        name: "Implicit Net TCP",
        protocol: "tcp",
        vlan_id: 10,
        pdus: ["pdu-cam"],
        provider: { node: "node-ccu", ip: "10.10.0.10", l4_port: 30500 },
        consumers: [{ node: "node-front-radar", ip: "10.10.0.20", l4_port: "dynamic" }],
        source_file: "communication/sockets.yaml",
      },
    ];

    const { backend, patchEntityFields } = createAuthoringBackend(bundle);
    render(<App backend={backend} />);
    await screen.findByRole("heading", { name: "Demo Zonal Vehicle E/E" });

    // 1. Editing an Interface with consumers: [] must not inject "[]" as a consumer ID
    fireEvent.click(
      within(screen.getByTestId("search-results")).getByText("if-empty-consumers", {
        selector: ".arction-mono",
      }),
    );
    const ifaceForm = within(await screen.findByTestId("entity-authoring-form"));
    expect(ifaceForm.getByPlaceholderText(/0 selected/i)).toBeTruthy();
    fireEvent.click(ifaceForm.getByLabelText(/Path Planning/i));
    fireEvent.click(ifaceForm.getByRole("button", { name: /save changes/i }));
    await waitFor(() => {
      expect(patchEntityFields).toHaveBeenCalledWith("if-empty-consumers", [
        { path: ["consumers"], op: "set", value: ["fn-planning"] },
      ]);
    });

    // 2. Live IP conflict hint catches conflict with existing socket that omitted `network`
    fireEvent.click(screen.getByRole("tab", { name: "Communication Matrix" }));
    fireEvent.click(screen.getByRole("button", { name: "+ Add SocketConnection" }));
    const dialog = within(await screen.findByRole("dialog", { name: /create socketconnection/i }));
    fireEvent.change(dialog.getByLabelText("Provider Node"), { target: { value: "node-ccu" } });
    fireEvent.change(dialog.getByLabelText("Provider IP"), { target: { value: "10.10.0.99" } });
    const alerts = dialog.getAllByRole("alert").map((el) => el.textContent ?? "").join("\n");
    expect(alerts).toContain("already uses IP 10.10.0.10");

    // 3. Switching Ethernet Network clears incompatible VLAN 10 instead of leaving stale vlan_id
    const netSelect = dialog.getByLabelText(/^Ethernet Network/i) as HTMLSelectElement;
    const vlanSelect = dialog.getByLabelText(/^VLAN/i) as HTMLSelectElement;
    expect(vlanSelect.value).toBe("10");
    fireEvent.change(netSelect, { target: { value: "net-eth-aux" } });
    expect((dialog.getByLabelText(/^VLAN/i) as HTMLSelectElement).value).toBe("");
  });

  it("gates VLAN subnet input on schema_version 2, infers Interface VLAN in live socket hints, and removes empty tcp block on protocol switch", async () => {
    // 1. schema_version: 1 hides VLAN Subnet (CIDR) input on Ethernet Network forms
    const v1Bundle = createAuthoringFixtureBundle();
    v1Bundle.schema_version = 1;
    const v1Eth = v1Bundle.model.networks.find((n) => n.id === "net-eth-backbone")!;
    v1Eth.ethernet = { vlans: [{ id: 10, name: "ADAS" }], queues: [] };
    const { backend: v1Backend } = createAuthoringBackend(v1Bundle);
    const v1Render = render(<App backend={v1Backend} />);
    await screen.findByRole("heading", { name: "Demo Zonal Vehicle E/E" });
    fireEvent.click(
      within(screen.getByTestId("search-results")).getByText("net-eth-backbone", {
        selector: ".arction-mono",
      }),
    );
    const v1NetForm = within(await screen.findByTestId("entity-authoring-form"));
    expect(v1NetForm.queryByLabelText(/VLAN 1 Subnet/i)).toBeNull();
    v1Render.unmount();

    // 2. schema_version: 2 live hints infer unique Interface vlan_id when socket omits vlan_id,
    //    and switching protocol from tcp (with empty tcp: {}) to udp removes ["tcp"]
    const v2Bundle = createAuthoringFixtureBundle();
    v2Bundle.schema_version = 2;
    const v2Eth = v2Bundle.model.networks.find((n) => n.id === "net-eth-backbone")!;
    v2Eth.ethernet = {
      vlans: [{ id: 10, name: "ADAS", subnet: "10.10.0.0/24" }],
      queues: [],
    };
    v2Bundle.model.interfaces.push({
      id: "if-vlan10-sig",
      name: "VLAN 10 Signal",
      kind: "signal",
      producer: "fn-perception",
      consumers: ["fn-planning"],
      domain: "domain-adas",
      vlan_id: 10,
      payload_bytes: 16,
      rate_hz: 10,
      source_file: "logical/adas.yaml",
    });
    v2Bundle.model.pdus = [
      {
        id: "pdu-vlan10",
        name: "Camera PDU",
        length_kind: "fixed",
        length_bytes: 16,
        mappings: [{ interface: "if-vlan10-sig", start_bit: 0, byte_order: "little_endian" }],
        source_file: "communication/adas.yaml",
      },
    ];
    v2Bundle.model.socket_connections = [
      {
        id: "sock-empty-tcp",
        name: "Empty TCP Options",
        protocol: "tcp",
        network: "net-eth-backbone",
        pdus: ["pdu-vlan10"],
        provider: { node: "node-ccu", ip: "10.10.0.10", l4_port: 30500 },
        consumers: [{ node: "node-front-radar", ip: "10.10.0.20", l4_port: "dynamic" }],
        tcp: {},
        source_file: "communication/sockets.yaml",
      },
    ];
    const { backend: v2Backend, patchEntityFields } = createAuthoringBackend(v2Bundle);
    render(<App backend={v2Backend} />);
    await screen.findByRole("heading", { name: "Demo Zonal Vehicle E/E" });

    // Live hint check: omit vlan_id on new socket carrying pdu-vlan10 -> still detects VLAN 10 subnet & IP conflict
    fireEvent.click(screen.getByRole("tab", { name: "Communication Matrix" }));
    fireEvent.click(screen.getByRole("button", { name: "+ Add SocketConnection" }));
    const dialog = within(await screen.findByRole("dialog", { name: /create socketconnection/i }));
    fireEvent.change(dialog.getByLabelText(/^VLAN/i), { target: { value: "" } });
    fireEvent.change(dialog.getByLabelText("Provider Node"), { target: { value: "node-ccu" } });
    fireEvent.change(dialog.getByLabelText("Provider IP"), { target: { value: "10.99.0.10" } });
    const alerts = dialog.getAllByRole("alert").map((el) => el.textContent ?? "").join("\n");
    expect(alerts).toContain("outside VLAN 10 subnet");
    expect(alerts).toContain("already uses IP 10.10.0.10");
    fireEvent.click(dialog.getByRole("button", { name: /^cancel$/i }));

    // Edit sock-empty-tcp: switch protocol from tcp (with tcp: {}) to udp -> must emit remove ["tcp"]
    fireEvent.click(screen.getByRole("tab", { name: "Socket (UDP/TCP)" }));
    fireEvent.click(screen.getByRole("row", { name: /Empty TCP Options/ }));
    const sockForm = within(await screen.findByTestId("entity-authoring-form"));
    fireEvent.change(sockForm.getByLabelText(/^protocol/i), { target: { value: "udp" } });
    fireEvent.change(sockForm.getByLabelText("Consumer 1 Port"), { target: { value: "5000" } });
    fireEvent.click(sockForm.getByRole("button", { name: /save changes/i }));
    await waitFor(() => {
      expect(patchEntityFields).toHaveBeenCalledWith(
        "sock-empty-tcp",
        expect.arrayContaining([
          { path: ["protocol"], op: "set", value: "udp" },
          { path: ["tcp"], op: "remove" },
        ]),
      );
    });
  });

  it("supports SOME/IP and DDS ServiceBinding CRUD with live ID/version/QoS/endpoint conflict hints and protocol switching", async () => {
    const bundle = createAuthoringFixtureBundle();
    bundle.schema_version = 2;
    const eth = bundle.model.networks.find((n) => n.id === "net-eth-backbone")!;
    eth.ethernet = {
      vlans: [
        { id: 10, name: "ADAS", subnet: "10.10.0.0/24" },
        { id: 20, name: "Cockpit", subnet: "10.20.0.0/24" },
      ],
      queues: [],
    };
    bundle.model.interfaces.push(
      {
        id: "if-svc-display",
        name: "Display Video Service",
        kind: "service",
        producer: "fn-perception",
        consumers: ["fn-planning"],
        domain: "domain-adas",
        vlan_id: 20,
        avg_mbps: 100,
        peak_mbps: 200,
        source_file: "logical/adas.yaml",
      },
      {
        id: "if-svc-body",
        name: "Body State Service",
        kind: "service",
        producer: "fn-planning",
        consumers: ["fn-perception"],
        domain: "domain-adas",
        vlan_id: 10,
        avg_mbps: 2.5,
        peak_mbps: 5.0,
        source_file: "logical/adas.yaml",
      },
    );
    bundle.model.service_bindings = [
      {
        id: "sb-existing-someip",
        name: "Existing SOME/IP",
        interface: "if-svc-display",
        protocol: "someip",
        network: "net-eth-backbone",
        vlan_id: 20,
        provider: { node: "node-ccu", ip: "10.20.0.10", l4_port: 30510, l4_protocol: "udp" },
        consumers: [{ node: "node-front-radar", ip: "10.20.0.20", l4_port: "dynamic", l4_protocol: "udp", major_version: 1 }],
        someip: {
          service_id: 0x1001,
          instance_id: 1,
          major_version: 1,
          minor_version: 0,
          transport: "udp",
        },
        source_file: "communication/services.yaml",
      },
    ];
    const { backend, createEntity, patchEntityFields, deleteEntity } = createAuthoringBackend(bundle);
    render(<App backend={backend} />);
    await screen.findByRole("heading", { name: "Demo Zonal Vehicle E/E" });

    // 1. Open "+ Add ServiceBinding" in Matrix view and check live SOME/IP & endpoint hints
    fireEvent.click(screen.getByRole("tab", { name: "Communication Matrix" }));
    fireEvent.click(screen.getByRole("button", { name: "+ Add ServiceBinding" }));
    const dialog = within(await screen.findByRole("dialog", { name: /create servicebinding/i }));

    // Trigger duplicate Service/Instance ID (0x1001 / 1), consumer major_version mismatch, and subnet conflict
    fireEvent.change(dialog.getByLabelText("Provider IP"), { target: { value: "10.99.0.10" } });
    fireEvent.change(dialog.getByLabelText("Consumer 1 Major Ver"), { target: { value: "2" } });
    const someipAlerts = dialog.getAllByRole("alert").map((el) => el.textContent ?? "").join("\n");
    expect(someipAlerts).toContain("outside VLAN 10 subnet");
    expect(someipAlerts).toContain("already used by 'sb-existing-someip'");
    expect(someipAlerts).toContain("major_version (2) does not match provider major_version (1)");

    for (const value of ["", "0xGG", "9007199254740992", "65536", "4097", "0x1001"]) {
      fireEvent.change(dialog.getByLabelText("Service ID"), { target: { value } });
      expect(!!dialog.queryByText(/already used by 'sb-existing-someip'/)).toBe(["4097", "0x1001"].includes(value));
    }

    // 2. Switch to DDS protocol, verify live RxO QoS mismatch hint, fix it, and create DDS ServiceBinding
    fireEvent.change(dialog.getByLabelText(/^Middleware Protocol/i), { target: { value: "dds" } });
    fireEvent.change(dialog.getByLabelText(/^Name/i), { target: { value: "Body State DDS" } });
    fireEvent.change(dialog.getByLabelText("Provider Node"), { target: { value: "node-ccu" } });
    fireEvent.change(dialog.getByLabelText("Provider IP"), { target: { value: "10.10.0.10" } });
    fireEvent.change(dialog.getByLabelText("Provider Port"), { target: { value: "7400" } });
    fireEvent.change(dialog.getByLabelText("Consumer 1 Node"), { target: { value: "node-front-radar" } });
    fireEvent.change(dialog.getByLabelText("Consumer 1 IP"), { target: { value: "10.10.0.20" } });
    fireEvent.click(dialog.getByRole("button", { name: /\+ add dds topic/i }));
    fireEvent.change(dialog.getByLabelText("Topic 1 Name"), { target: { value: "Vehicle/BodyState" } });
    fireEvent.change(dialog.getByLabelText("Topic 1 Type"), { target: { value: "BodyStateMsg" } });
    fireEvent.change(dialog.getByLabelText("Topic 1 Writer Reliability"), { target: { value: "best_effort" } });
    fireEvent.click(dialog.getByRole("button", { name: /\+ add reader qos/i }));
    fireEvent.change(dialog.getByLabelText("Topic 1 Reader 1 Node"), { target: { value: "node-front-radar" } });
    fireEvent.change(dialog.getByLabelText("Topic 1 Reader 1 Reliability"), { target: { value: "reliable" } });

    const ddsAlerts = dialog.getAllByRole("alert").map((el) => el.textContent ?? "").join("\n");
    expect(ddsAlerts).toContain("RxO mismatch: writer offers best_effort");

    // Fix writer reliability to reliable and submit
    fireEvent.change(dialog.getByLabelText("Topic 1 Writer Reliability"), { target: { value: "reliable" } });
    fireEvent.click(dialog.getByRole("button", { name: /^create$/i }));

    await waitFor(() => {
      expect(createEntity).toHaveBeenCalledWith(
        "service_binding",
        expect.objectContaining({
          name: "Body State DDS",
          interface: "if-svc-body",
          protocol: "dds",
          dds: expect.objectContaining({
            domain_id: 0,
            topics: [
              expect.objectContaining({
                name: "Vehicle/BodyState",
                type_name: "BodyStateMsg",
                qos: expect.objectContaining({ reliability: "reliable" }),
              }),
            ],
          }),
        }),
      );
    });

    // 3. Edit existing SOME/IP binding: switch protocol to DDS -> emits remove ["someip"] and set ["dds"], then delete
    fireEvent.click(screen.getByRole("tab", { name: "SOME/IP" }));
    fireEvent.click(screen.getByRole("row", { name: /Existing SOME\/IP/ }));
    const editForm = within(await screen.findByTestId("entity-authoring-form"));
    fireEvent.change(editForm.getByLabelText(/^Middleware Protocol/i), { target: { value: "dds" } });
    fireEvent.click(editForm.getByRole("button", { name: /\+ add dds topic/i }));
    fireEvent.change(editForm.getByLabelText("Topic 1 Name"), { target: { value: "Display/Frame" } });
    fireEvent.change(editForm.getByLabelText("Topic 1 Type"), { target: { value: "FrameMsg" } });
    fireEvent.click(editForm.getByRole("button", { name: /save changes/i }));

    await waitFor(() => {
      expect(patchEntityFields).toHaveBeenCalledWith(
        "sb-existing-someip",
        expect.arrayContaining([
          { path: ["protocol"], op: "set", value: "dds" },
          { path: ["someip"], op: "remove" },
          expect.objectContaining({ path: ["dds"], op: "set" }),
          {
            path: ["consumers"],
            op: "set",
            value: [{ node: "node-front-radar", ip: "10.20.0.20", l4_port: "dynamic", l4_protocol: "udp" }],
          },
        ]),
      );
    });
    const emittedPatches = patchEntityFields.mock.calls[0][1] as Array<{ op: string; path: string[] }>;
    const firstRemoveIdx = emittedPatches.findIndex((p) => p.op === "remove");
    const lastSetIdx = emittedPatches.reduce((acc, p, idx) => (p.op === "set" ? idx : acc), -1);
    expect(firstRemoveIdx).toBeGreaterThan(lastSetIdx);
    await screen.findByText("Saved minimal YAML diff.");

    const inspector = screen.getByTestId("entity-inspector");
    fireEvent.click(within(inspector).getByRole("button", { name: /^delete$/i }));
    fireEvent.click(within(inspector).getByRole("button", { name: /confirm delete/i }));
    await waitFor(() => {
      expect(deleteEntity).toHaveBeenCalledWith("sb-existing-someip");
    });
  });

  it("preserves omitted DDS history/depth for minimal-diff write-back and exposes Reader QoS history/depth/latency_budget controls", async () => {
    const bundle = createAuthoringFixtureBundle();
    bundle.schema_version = 2;
    const eth = bundle.model.networks.find((n) => n.id === "net-eth-backbone")!;
    eth.ethernet = { vlans: [{ id: 10, name: "ADAS", subnet: "10.10.0.0/24" }], queues: [] };
    bundle.model.interfaces.push({
      id: "if-svc-body",
      name: "Body State Service",
      kind: "service",
      producer: "fn-planning",
      consumers: ["fn-perception"],
      domain: "domain-adas",
      vlan_id: 10,
      avg_mbps: 2.5,
      peak_mbps: 5.0,
      source_file: "logical/adas.yaml",
    });
    bundle.model.service_bindings = [
      {
        id: "sb-body-dds",
        name: "Body State DDS",
        interface: "if-svc-body",
        protocol: "dds",
        network: "net-eth-backbone",
        vlan_id: 10,
        provider: { node: "node-ccu", ip: "10.10.0.10", l4_port: 7400, l4_protocol: "udp" },
        consumers: [{ node: "node-front-radar", ip: "10.10.0.20", l4_port: "dynamic", l4_protocol: "udp" }],
        dds: {
          domain_id: 0,
          topics: [
            {
              name: "Vehicle/BodyState",
              type_name: "BodyStateMsg",
              qos: { reliability: "reliable", durability: "transient_local", deadline_ms: 100 },
              readers: [
                { node: "node-front-radar", qos: { reliability: "reliable", durability: "transient_local", deadline_ms: 100 } },
              ],
            },
          ],
        },
        source_file: "communication/services.yaml",
      },
    ];
    const { backend, patchEntityFields } = createAuthoringBackend(bundle);
    render(<App backend={backend} />);
    await screen.findByRole("heading", { name: "Demo Zonal Vehicle E/E" });

    fireEvent.click(screen.getByRole("tab", { name: "Communication Matrix" }));
    fireEvent.click(screen.getByRole("tab", { name: "DDS" }));
    fireEvent.click(screen.getByRole("row", { name: /Body State DDS/ }));

    const editForm = within(await screen.findByTestId("entity-authoring-form"));
    // Reader QoS exposes History, Depth, and Latency Budget controls
    expect(editForm.getByLabelText("Topic 1 Reader 1 History")).toBeTruthy();
    expect(editForm.getByLabelText("Topic 1 Reader 1 Depth")).toBeTruthy();
    expect(editForm.getByLabelText("Topic 1 Reader 1 Latency Budget (ms)")).toBeTruthy();

    // Editing only DDS Domain ID must NOT inject history/depth into existing writer or reader QoS
    fireEvent.change(editForm.getByLabelText("DDS Domain ID"), { target: { value: "5" } });
    fireEvent.click(editForm.getByRole("button", { name: /save changes/i }));

    await waitFor(() => {
      expect(patchEntityFields).toHaveBeenCalledWith(
        "sb-body-dds",
        [
          {
            path: ["dds"],
            op: "set",
            value: {
              domain_id: 5,
              topics: [
                {
                  name: "Vehicle/BodyState",
                  type_name: "BodyStateMsg",
                  qos: { reliability: "reliable", durability: "transient_local", deadline_ms: 100 },
                  readers: [
                    { node: "node-front-radar", qos: { reliability: "reliable", durability: "transient_local", deadline_ms: 100 } },
                  ],
                },
              ],
            },
          },
        ],
      );
    });
  });

  it("authors SOME/IP fields, method.kind, SD timing, validates multicast/peak<avg/eventgroup constraints, and resolves inherited Socket VLAN conflicts", async () => {
    const bundle = createAuthoringFixtureBundle();
    bundle.schema_version = 2;
    const eth = bundle.model.networks.find((n) => n.id === "net-eth-backbone")!;
    eth.ethernet = { vlans: [{ id: 10, name: "ADAS", subnet: "10.10.0.0/24" }], queues: [] };
    bundle.model.interfaces[0].vlan_id = 10;
    bundle.model.pdus = [
      {
        id: "pdu-obj",
        name: "Objects PDU",
        length_kind: "fixed",
        length_bytes: 16,
        mappings: [{ interface: "if-objects", start_bit: 0, byte_order: "little_endian" }],
        source_file: "communication/pdus.yaml",
      },
    ];
    // Existing SocketConnection omits explicit `vlan_id` and inherits VLAN 10 from `if-objects` via `pdu-obj`
    bundle.model.socket_connections = [
      {
        id: "sock-inherited",
        name: "Inherited VLAN Socket",
        protocol: "udp",
        network: "net-eth-backbone",
        pdus: ["pdu-obj"],
        provider: { node: "node-ccu", ip: "10.10.0.50", l4_port: 5000 },
        consumers: [{ node: "node-front-radar", ip: "10.10.0.60", l4_port: "dynamic" }],
        source_file: "communication/sockets.yaml",
      },
    ];
    bundle.model.interfaces.push({
      id: "if-svc-display",
      name: "Display Video Service",
      kind: "service",
      producer: "fn-perception",
      consumers: ["fn-planning"],
      domain: "domain-adas",
      vlan_id: 10,
      avg_mbps: 10,
      peak_mbps: 20,
      source_file: "logical/adas.yaml",
    });

    const { backend, createEntity } = createAuthoringBackend(bundle);
    render(<App backend={backend} />);
    await screen.findByRole("heading", { name: "Demo Zonal Vehicle E/E" });

    fireEvent.click(screen.getByRole("tab", { name: "Communication Matrix" }));
    fireEvent.click(screen.getByRole("button", { name: "+ Add ServiceBinding" }));
    const dialog = within(await screen.findByRole("dialog", { name: /create servicebinding/i }));

    fireEvent.change(dialog.getByLabelText(/^Name/i), { target: { value: "Display SOME/IP Full" } });
    fireEvent.change(dialog.getByLabelText("Provider Node"), { target: { value: "node-ccu" } });
    // Conflicts with sock-inherited (which uses 10.10.0.50 on inherited VLAN 10)
    fireEvent.change(dialog.getByLabelText("Provider IP"), { target: { value: "10.10.0.99" } });
    fireEvent.change(dialog.getByLabelText("Provider Port"), { target: { value: "30510" } });
    fireEvent.change(dialog.getByLabelText("Consumer 1 Node"), { target: { value: "node-front-radar" } });
    fireEvent.change(dialog.getByLabelText("Consumer 1 IP"), { target: { value: "10.10.0.60" } });

    // Author SD timing, Method kind, Field, and trigger live validation errors
    fireEvent.change(dialog.getByLabelText("SD Multicast IP"), { target: { value: "10.10.0.1" } });
    fireEvent.change(dialog.getByLabelText("SD Initial Delay (ms)"), { target: { value: "100" } });
    fireEvent.change(dialog.getByLabelText("SD Cyclic Offer (ms)"), { target: { value: "1000" } });

    fireEvent.click(dialog.getByRole("button", { name: /\+ add method/i }));
    fireEvent.change(dialog.getByLabelText("Method 1 Name"), { target: { value: "SetLayout" } });
    fireEvent.change(dialog.getByLabelText("Method 1 Kind"), { target: { value: "fire_and_forget" } });
    fireEvent.change(dialog.getByLabelText("Method 1 Avg Mbps"), { target: { value: "15" } });
    fireEvent.change(dialog.getByLabelText("Method 1 Peak Mbps"), { target: { value: "10" } });

    fireEvent.click(dialog.getByRole("button", { name: /\+ add field/i }));
    fireEvent.change(dialog.getByLabelText("Field 1 Name"), { target: { value: "Brightness" } });
    fireEvent.change(dialog.getByLabelText("Field 1 Getter ID"), { target: { value: "0x0002" } });
    fireEvent.change(dialog.getByLabelText("Field 1 Setter ID"), { target: { value: "0x0003" } });
    fireEvent.change(dialog.getByLabelText("Field 1 Notifier ID"), { target: { value: "0x8002" } });
    fireEvent.change(dialog.getByLabelText("Field 1 Avg Mbps"), { target: { value: "5" } });
    fireEvent.change(dialog.getByLabelText("Field 1 Peak Mbps"), { target: { value: "10" } });

    fireEvent.click(dialog.getByRole("button", { name: /\+ add eventgroup/i }));
    fireEvent.change(dialog.getByLabelText("Group 1 Name"), { target: { value: "BrightnessGroup" } });
    fireEvent.change(dialog.getByLabelText("Group 1 Events"), { target: { value: "0x8002, 0x8002" } });
    fireEvent.change(dialog.getByLabelText("Group 1 Port"), { target: { value: "30511" } });

    const alerts = dialog.getAllByRole("alert").map((el) => el.textContent ?? "").join("\n");
    expect(alerts).toContain("already uses IP 10.10.0.50 in this VLAN (sock-inherited)");
    expect(alerts).toContain("SD multicast_ip");
    expect(alerts).toContain("peak_mbps (10) is less than avg_mbps (15)");
    expect(alerts).toContain("multicast_port requires multicast_ip");
    expect(alerts).toContain("lists event 0x8002 more than once");

    // Fix all errors and submit
    fireEvent.change(dialog.getByLabelText("Provider IP"), { target: { value: "10.10.0.50" } });
    fireEvent.change(dialog.getByLabelText("SD Multicast IP"), { target: { value: "224.244.224.245" } });
    fireEvent.change(dialog.getByLabelText("Method 1 Avg Mbps"), { target: { value: "5" } });
    fireEvent.change(dialog.getByLabelText("Method 1 Peak Mbps"), { target: { value: "10" } });
    fireEvent.change(dialog.getByLabelText("Group 1 Events"), { target: { value: "0x8002" } });
    fireEvent.change(dialog.getByLabelText("Group 1 Multicast IP"), { target: { value: "239.10.0.1" } });

    for (const [value, message] of [
      ["", "is required"], ["0xGG", "non-negative integer"],
      ["9007199254740992", "0..65535"], ["65536", "0..65535"],
    ]) {
      fireEvent.change(dialog.getByLabelText("Service ID"), { target: { value } });
      fireEvent.click(dialog.getByRole("button", { name: /^create$/i }));
      expect(dialog.getByRole("alert").textContent).toContain(message);
      expect(createEntity).not.toHaveBeenCalled();
    }
    fireEvent.change(dialog.getByLabelText("Service ID"), { target: { value: "4097" } });
    fireEvent.click(dialog.getByRole("button", { name: /^create$/i }));

    await waitFor(() => {
      expect(createEntity).toHaveBeenCalledWith(
        "service_binding",
        expect.objectContaining({
          name: "Display SOME/IP Full",
          protocol: "someip",
          someip: expect.objectContaining({
            sd: expect.objectContaining({
              multicast_ip: "224.244.224.245",
              initial_delay_ms: 100,
              cyclic_offer_ms: 1000,
            }),
            methods: [
              expect.objectContaining({
                id: 1,
                name: "SetLayout",
                kind: "fire_and_forget",
                avg_mbps: 5,
                peak_mbps: 10,
              }),
            ],
            fields: [
              expect.objectContaining({
                name: "Brightness",
                getter_id: 2,
                setter_id: 3,
                notifier_id: 0x8002,
                avg_mbps: 5,
                peak_mbps: 10,
              }),
            ],
            eventgroups: [
              expect.objectContaining({
                id: 1,
                name: "BrightnessGroup",
                events: [0x8002],
                multicast_ip: "239.10.0.1",
                multicast_port: 30511,
              }),
            ],
          }),
        }),
      );
    });
  });
});

it("checks provider addresses against a socket on the inferred route VLAN", async () => {
  const bundle = createAuthoringFixtureBundle();
  bundle.schema_version = 2;
  const eth = bundle.model.networks.find(n => n.id === "net-eth-backbone")!;
  eth.ethernet = { vlans: [{ id: 10, subnet: "10.10.0.0/24" }], queues: [] };
  const signal = bundle.model.interfaces[0];
  delete signal.vlan_id;
  bundle.budgets.network.routes[signal.id] = {
    interface_id: signal.id, kind: "inferred", vlan_id: 10, avg_mbps: 1, peak_mbps: 1,
    traversed_networks: [eth.id], traversed_links: [],
  };
  bundle.model.pdus = [{
    id: "pdu-inferred", name: "Objects", length_kind: "fixed", length_bytes: 16,
    mappings: [{interface: signal.id, start_bit: 0, byte_order: "little_endian"}],
    source_file: "communication/pdus.yaml",
  }];
  bundle.model.socket_connections = [{
    id: "sock-inferred", name: "Objects", network: eth.id, protocol: "udp", pdus: ["pdu-inferred"],
    provider: {node: "node-ccu", ip: "10.10.0.50", l4_port: "dynamic"},
    consumers: [{node: "node-front-radar", ip: "10.10.0.60", l4_port: 5000}],
    source_file: "communication/sockets.yaml",
  }];
  const { backend } = createAuthoringBackend(bundle);
  render(<App backend={backend} />);
  await screen.findByRole("heading", { name: "Demo Zonal Vehicle E/E" });
  fireEvent.click(screen.getByRole("tab", { name: "Communication Matrix" }));
  fireEvent.click(screen.getByRole("button", { name: "+ Add SocketConnection" }));
  const dialog = within(await screen.findByRole("dialog", { name: /create socketconnection/i }));
  fireEvent.change(dialog.getByLabelText("Provider Node"), {target: {value: "node-ccu"}});
  fireEvent.change(dialog.getByLabelText("Provider IP"), {target: {value: "10.10.0.99"}});
  expect(dialog.queryAllByRole("alert").map(a => a.textContent).join()).toContain("already uses IP 10.10.0.50");
});

it("warns before deleting a Team owning a Frame and ScheduleTable", async () => {
  const bundle = createAuthoringFixtureBundle();
  bundle.schema_version = 2;
  const bus = { network: "net-lin", owner: "team-adas", source_file: "communication/lin.yaml" };
  bundle.model.frames = [{ ...bus, id: "frame-door", name: "Door", frame_id: 4, length_bytes: 2,
    publisher: "node-ccu", pdu: "pdu-door" }];
  bundle.model.schedule_tables = [{ ...bus, id: "table-door", name: "Polling",
    slots: [{frame: "frame-door", delay_ms: 10}] }];
  render(<App backend={createAuthoringBackend(bundle).backend} />);
  await screen.findByRole("heading", { name: "Demo Zonal Vehicle E/E" });
  fireEvent.click(within(screen.getByTestId("search-results")).getByText("team-adas", {selector: ".arction-mono"}));
  fireEvent.click(within(screen.getByTestId("entity-inspector")).getByRole("button", {name: /^delete$/i}));
  const confirmation = screen.getByTestId("delete-confirmation").textContent;
  expect(confirmation).toContain("frame-door");
  expect(confirmation).toContain("table-door");
});

it("isolates YAML undo history between files and disk revisions", async () => {
  const model = createAuthoringFixtureBundle();
  let revision = 1;
  const props = {
    model, expanded: true, onToggleExpanded: vi.fn(),
    onReadFile: async (path: string) => path + revision,
    onSaveFile: async () => {},
  };
  const pane = (id: string) => <YamlSourcePane {...props} selectedEntityId={id} modelRevision={revision} />;
  const { rerender, container } = render(pane("fn-perception"));
  const doc = () => EditorView.findFromDOM(container.querySelector(".cm-content")!)!;
  await waitFor(() => expect(doc().state.doc.toString()).toContain("logical/"));
  rerender(pane("node-ccu"));
  await waitFor(() => expect(doc().state.doc.toString()).toContain("physical/"));
  act(() => { undo(doc()); });
  expect(doc().state.doc.toString()).toContain("physical/");
  revision++;
  rerender(pane("node-ccu"));
  await waitFor(() => expect(doc().state.doc.toString()).toMatch(/yaml2$/));
  act(() => { undo(doc()); });
  expect(doc().state.doc.toString()).toMatch(/yaml2$/);
});

it("preserves CRLF through YAML edit, undo, collapse and save", async () => {
  const content = "# Header\r\nfunctions: []\r\n";
  const props = {
    model: createAuthoringFixtureBundle(), selectedEntityId: "fn-perception", modelRevision: 1,
    onToggleExpanded: vi.fn(), onReadFile: async () => content, onSaveFile: vi.fn<(path: string, content: string) => Promise<void>>().mockResolvedValue(undefined),
  };
  const { container, rerender } = render(<YamlSourcePane {...props} expanded />);
  const editor = () => EditorView.findFromDOM(container.querySelector(".cm-content")!)!;
  await waitFor(() => expect(editor().state.doc.toString()).toContain("Header"));
  const edit = () => act(() => editor().dispatch({ changes: { from: 0, insert: "# Draft\n" } }));
  edit();
  act(() => { undo(editor()); });
  expect(screen.queryByTestId("yaml-dirty-indicator")).toBeNull();
  edit();
  rerender(<YamlSourcePane {...props} expanded={false} />);
  rerender(<YamlSourcePane {...props} expanded />);
  fireEvent.click(screen.getByRole("button", { name: "Save YAML" }));
  await waitFor(() => expect(props.onSaveFile.mock.calls[0]?.[1]).toBe("# Draft\r\n" + content));
});

it("guards YAML saves and preserves the draft until explicit overwrite or reload", async () => {
  let disk = "# Original\n";
  const onSaveFile = vi.fn().mockRejectedValueOnce({ code: "file_conflict", message: "Disk changed" })
    .mockResolvedValue(undefined);
  const props = {
    model: createAuthoringFixtureBundle(), selectedEntityId: "fn-perception", expanded: true,
    onToggleExpanded: vi.fn(), onReadFile: vi.fn(async () => disk), onSaveFile,
  };
  const pane = (modelRevision: number) => <YamlSourcePane {...props} modelRevision={modelRevision} />;
  const { container, rerender } = render(pane(1));
  const editor = () => EditorView.findFromDOM(container.querySelector(".cm-content")!)!;
  await waitFor(() => expect(editor().state.doc.toString()).toBe(disk));
  const edit = () => act(() => editor().dispatch({ changes: { from: 0, insert: "# Draft\n" } }));
  edit();
  rerender(pane(2));
  await waitFor(() => expect(props.onReadFile).toHaveBeenCalledTimes(2));
  const save = screen.getByRole("button", { name: "Save YAML" }) as HTMLButtonElement;
  expect(save.disabled).toBe(false);
  disk = "# External\n";
  fireEvent.click(save);
  const overwrite = await screen.findByRole("button", { name: "Overwrite Disk" });
  expect(save.disabled).toBe(true);
  fireEvent.keyDown(editor().contentDOM, { key: "s", ctrlKey: true });
  expect(onSaveFile).toHaveBeenCalledTimes(1);
  expect(onSaveFile).toHaveBeenCalledWith("logical/adas.yaml", "# Draft\n# Original\n", "# Original\n", false);
  fireEvent.click(overwrite);
  await waitFor(() => expect(screen.queryByTestId("yaml-dirty-indicator")).toBeNull());
  expect(onSaveFile).toHaveBeenLastCalledWith("logical/adas.yaml", "# Draft\n# Original\n", "# Original\n", true);
  edit();
  rerender(pane(3));
  fireEvent.click(await screen.findByRole("button", { name: "Reload from Disk" }));
  await waitFor(() => expect(editor().state.doc.toString()).toBe(disk));
});
