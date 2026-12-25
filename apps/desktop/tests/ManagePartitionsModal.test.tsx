import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ComputePartition } from "@arction/ui";
import { createFixtureBundle } from "../../../packages/ui/tests/fixtureModel";
import { App } from "../src/App";
import type {
  DesktopBackend,
  DesktopProjectSnapshot,
  IpcFieldPatch,
} from "../src/ipc";

function createPartitionTestBackend() {
  const bundle = createFixtureBundle();
  // node-front-radar starts with 0 partitions (blank/minimal project case)
  bundle.model.nodes[1].partitions = [];

  let snapshot: DesktopProjectSnapshot = {
    project_path: "/workspace/partitions-test",
    bundle,
    git_status: {
      is_git_repo: true,
      branch: "main",
      modified_files: 0,
      repo_root: "/workspace/partitions-test",
    },
    loaded_at_ms: 1735036800000,
  };

  const patchEntityFields = vi.fn(
    async (entityId: string, patches: IpcFieldPatch[]) => {
      const next = structuredClone(snapshot.bundle);
      const node = next.model.nodes.find((n) => n.id === entityId);
      if (node) {
        for (const p of patches) {
          if (p.path.length === 1 && p.path[0] === "name" && p.op === "set") {
            node.name = String(p.value);
          }
        }
      }
      snapshot = { ...snapshot, bundle: next };
      return {
        outcome: {
          entity_id: entityId,
          kind: "node" as const,
          file: "physical/nodes/compute.yaml",
          span: { start_line: 2, end_line: 20 },
        },
        snapshot,
      };
    },
  );

  const setNodeComputePartitions = vi.fn(
    async (nodeId: string, partitions: ComputePartition[]) => {
      const next = structuredClone(snapshot.bundle);
      const node = next.model.nodes.find((n) => n.id === nodeId);
      if (node) {
        node.partitions = structuredClone(partitions);
      }
      const nodeBudget = next.budgets.compute.nodes[nodeId];
      if (nodeBudget) {
        nodeBudget.partitions = Object.fromEntries(
          partitions.map((p) => [
            p.id,
            {
              id: p.id,
              dimensions: {},
              max_utilization_pct: 0,
              status: "ok" as const,
              functions: [],
            },
          ]),
        );
      }
      snapshot = { ...snapshot, bundle: next };
      return {
        outcome: {
          entity_id: nodeId,
          kind: "node" as const,
          file: "physical/nodes/compute.yaml",
          span: { start_line: 2, end_line: 24 },
        },
        snapshot,
      };
    },
  );

  const backend: DesktopBackend = {
    getInitialProjectPath: vi.fn(async () => "/workspace/partitions-test"),
    pickProjectDirectory: vi.fn(async () => null),
    openProject: vi.fn(async () => snapshot),
    previewInitProject: vi.fn(),
    initProject: vi.fn(),
    reloadProject: vi.fn(async () => snapshot),
    listGitRefs: vi.fn(async () => ["HEAD"]),
    previewImpact: vi.fn(),
    getGitStatus: vi.fn(async () => snapshot.git_status),
    closeProject: vi.fn(async () => {}),
    onProjectReloaded: vi.fn(async () => () => {}),
    patchEntityFields,
    updateComputePartition: vi.fn(),
    setNodeComputePartitions,
    createEntity: vi.fn(),
    deleteEntity: vi.fn(),
    upsertViewLayout: vi.fn(),
    resetViewLayout: vi.fn(),
    readProjectFile: vi.fn(),
    writeProjectFile: vi.fn(),
  };

  return { backend, patchEntityFields, setNodeComputePartitions };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Manage ComputePartitions Modal", () => {
  it("adds, validates, edits, and removes ComputePartitions on a partitionless Node and saves via setNodeComputePartitions", async () => {
    const { backend, setNodeComputePartitions } = createPartitionTestBackend();
    const { container } = render(<App backend={backend} />);

    await screen.findByRole("heading", { name: "Demo Zonal Vehicle E/E" });

    // Select partitionless Node node-front-radar
    const explorer = within(screen.getByTestId("search-results"));
    fireEvent.click(
      explorer.getByText("node-front-radar", { selector: ".arction-mono" }),
    );

    fireEvent.click(screen.getByRole("button", { name: /manage partitions/i }));
    const dialog = screen.getByRole("dialog", {
      name: /manage compute partitions/i,
    });

    // Accidental backdrop click / Escape do not discard edits
    const backdrop = container.querySelector(
      ".arction-modal-backdrop",
    ) as HTMLElement;
    fireEvent.click(backdrop);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(
      screen.getByRole("dialog", { name: /manage compute partitions/i }),
    ).toBeTruthy();

    // Add first partition and fill all fields
    fireEvent.click(
      within(dialog).getByRole("button", { name: /\+ add partition/i }),
    );
    fireEvent.change(within(dialog).getByLabelText("Partition 1 ID"), {
      target: { value: "part-radar-dsp" },
    });
    fireEvent.change(within(dialog).getByLabelText("Partition 1 Name"), {
      target: { value: "Radar DSP" },
    });
    fireEvent.change(within(dialog).getByLabelText("Partition 1 CPU (cores)"), {
      target: { value: "4" },
    });
    fireEvent.change(within(dialog).getByLabelText("Partition 1 RAM (MB)"), {
      target: { value: "2048" },
    });
    fireEvent.change(within(dialog).getByLabelText("Partition 1 Flash (MB)"), {
      target: { value: "512" },
    });
    fireEvent.change(within(dialog).getByLabelText("Partition 1 NPU (TOPS)"), {
      target: { value: "16" },
    });
    fireEvent.change(within(dialog).getByLabelText("Partition 1 Description"), {
      target: { value: "Signal processing island" },
    });

    // Add a second partition with colliding ID from another node -> validation blocks save
    fireEvent.click(
      within(dialog).getByRole("button", { name: /\+ add partition/i }),
    );
    fireEvent.change(within(dialog).getByLabelText("Partition 2 ID"), {
      target: { value: "part-adas-soc" },
    });
    fireEvent.change(within(dialog).getByLabelText("Partition 2 Name"), {
      target: { value: "Duplicate Across Nodes" },
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: /save partitions/i }),
    );
    expect(within(dialog).getByRole("alert").textContent).toMatch(/already exists|duplicate/i);
    expect(setNodeComputePartitions).not.toHaveBeenCalled();

    // Fix ID and add a negative CPU value -> validation blocks save
    fireEvent.change(within(dialog).getByLabelText("Partition 2 ID"), {
      target: { value: "part-radar-mcu" },
    });
    fireEvent.change(within(dialog).getByLabelText("Partition 2 CPU (cores)"), {
      target: { value: "-1" },
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: /save partitions/i }),
    );
    expect(within(dialog).getByRole("alert").textContent).toMatch(/cpu_cores/i);
    expect(setNodeComputePartitions).not.toHaveBeenCalled();

    // Fix CPU and save both partitions
    fireEvent.change(within(dialog).getByLabelText("Partition 2 CPU (cores)"), {
      target: { value: "2" },
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: /save partitions/i }),
    );

    await waitFor(() => {
      expect(setNodeComputePartitions).toHaveBeenCalledWith("node-front-radar", [
        {
          id: "part-radar-dsp",
          name: "Radar DSP",
          compute_capacity: {
            cpu_cores: 4,
            ram_mb: 2048,
            flash_mb: 512,
            npu_tops: 16,
          },
          description: "Signal processing island",
        },
        {
          id: "part-radar-mcu",
          name: "Duplicate Across Nodes",
          compute_capacity: { cpu_cores: 2 },
          description: null,
        },
      ]);
    });

    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: /manage compute partitions/i }),
      ).toBeNull();
    });

    // Newly created partitions immediately appear nested in the Explorer
    expect(within(screen.getByTestId("search-results")).getByText("Radar DSP")).toBeTruthy();
  });

  it("shows allocation warning when removing an allocated partition and stages partitions cleanly when Node form has unsaved edits", async () => {
    const { backend, patchEntityFields, setNodeComputePartitions } =
      createPartitionTestBackend();
    render(<App backend={backend} />);

    await screen.findByRole("heading", { name: "Demo Zonal Vehicle E/E" });

    // Select node-ccu (which has part-adas-soc allocated to fn-perception)
    const explorer = within(screen.getByTestId("search-results"));
    fireEvent.click(
      explorer.getByText("node-ccu", { selector: ".arction-mono" }),
    );

    const form = within(screen.getByTestId("entity-authoring-form"));
    fireEvent.change(form.getByLabelText(/^name$/i), {
      target: { value: "Central Compute Unit V2" },
    });

    fireEvent.click(form.getByRole("button", { name: /manage partitions/i }));
    const dialog = screen.getByRole("dialog", {
      name: /manage compute partitions/i,
    });

    // Remove part-adas-soc -> displays warning about referencing FunctionAllocation(s)
    fireEvent.click(within(dialog).getByRole("button", { name: /^remove$/i }));
    expect(dialog.textContent).toMatch(/alloc-perception|allocation/i);

    // Because Node form has unsaved edits, primary CTA is "Apply Partitions" (does not call IPC yet)
    fireEvent.click(
      within(dialog).getByRole("button", { name: /apply partitions/i }),
    );
    expect(setNodeComputePartitions).not.toHaveBeenCalled();

    // Clicking Save Changes persists both Node field patch and partitions
    fireEvent.click(form.getByRole("button", { name: /save changes/i }));
    await waitFor(() => {
      expect(patchEntityFields).toHaveBeenCalledWith("node-ccu", [
        { path: ["name"], op: "set", value: "Central Compute Unit V2" },
      ]);
      expect(setNodeComputePartitions).toHaveBeenCalledWith("node-ccu", []);
    });
  });
});
