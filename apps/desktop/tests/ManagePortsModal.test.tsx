import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureBundle } from "../../../packages/ui/tests/fixtureModel";
import { App } from "../src/App";
import type {
  DesktopProjectSnapshot,
  IpcFieldPatch,
} from "../src/ipc";
import { createMockDesktopBackend } from "./mockBackend";

function createPortTestBackend() {
  const bundle = createFixtureBundle();
  bundle.model.nodes[0].ports = [];

  let snapshot: DesktopProjectSnapshot = {
    project_path: "/workspace/ports-test",
    bundle,
    git_status: {
      is_git_repo: true,
      branch: "main",
      modified_files: 0,
      repo_root: "/workspace/ports-test",
    },
    loaded_at_ms: 1735036800000,
  };

  const patchEntityFields = vi.fn(
    async (entityId: string, patches: IpcFieldPatch[]) => {
      const next = structuredClone(snapshot.bundle);
      const node = next.model.nodes.find((n) => n.id === entityId);
      if (node) {
        for (const p of patches) {
          if (p.path.length === 1 && p.path[0] === "ports" && p.op === "set") {
            node.ports = p.value as typeof node.ports;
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

  const backend = createMockDesktopBackend({
    getInitialProjectPath: vi.fn(async () => "/workspace/ports-test"),
    openProject: vi.fn(async () => snapshot),
    reloadProject: vi.fn(async () => snapshot),
    getGitStatus: vi.fn(async () => snapshot.git_status),
    patchEntityFields,
  });

  return { backend, patchEntityFields };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Manage Communication Ports Modal (Batch Add + Table + Duplicate)", () => {
  it("batch-adds Ethernet and CAN-FD ports with auto-incrementing IDs, duplicates rows, ignores accidental backdrop/Escape dismissal, and saves all ports in one click", async () => {
    const { backend, patchEntityFields } = createPortTestBackend();
    const { container } = render(<App backend={backend} />);

    await screen.findByRole("heading", { name: "Demo Zonal Vehicle E/E" });

    // Select node-ccu from Explorer
    const explorer = within(screen.getByTestId("search-results"));
    fireEvent.click(explorer.getByText("node-ccu", { selector: ".arction-mono" }));

    // Open Manage Ports modal
    fireEvent.click(screen.getByRole("button", { name: /manage ports/i }));
    const dialog = screen.getByRole("dialog", {
      name: /manage communication ports/i,
    });

    // Accidental backdrop click and Escape do NOT close the modal
    const backdrop = container.querySelector(
      ".arction-modal-backdrop",
    ) as HTMLElement;
    fireEvent.click(backdrop);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(
      screen.getByRole("dialog", { name: /manage communication ports/i }),
    ).toBeTruthy();

    // 1) Batch-add 4x Ethernet 1000BASE-T1 (defaults: ethernet, 1000BASE-T1, 1000 Mbps, count 4, prefix eth, start 0)
    expect(
      (within(dialog).getByLabelText("Batch Technology") as HTMLSelectElement)
        .value,
    ).toBe("ethernet");
    expect(
      (within(dialog).getByLabelText("Batch PHY") as HTMLSelectElement).value,
    ).toBe("1000BASE-T1");
    expect(
      (
        within(dialog).getByLabelText(
          "Batch Max Bandwidth (Mbps)",
        ) as HTMLInputElement
      ).value,
    ).toBe("1000");

    fireEvent.click(within(dialog).getByRole("button", { name: /\+ batch add/i }));

    expect(within(dialog).getByDisplayValue("eth0")).toBeTruthy();
    expect(within(dialog).getByDisplayValue("eth3")).toBeTruthy();
    // Start index auto-advances to 4
    expect(
      (within(dialog).getByLabelText("Batch Start Index") as HTMLInputElement)
        .value,
    ).toBe("4");

    // 2) Switch Batch PHY to 100BASE-T1 (speed auto-updates to 100) and batch-add 2 more -> eth4, eth5
    fireEvent.change(within(dialog).getByLabelText("Batch PHY"), {
      target: { value: "100BASE-T1" },
    });
    expect(
      (
        within(dialog).getByLabelText(
          "Batch Max Bandwidth (Mbps)",
        ) as HTMLInputElement
      ).value,
    ).toBe("100");
    fireEvent.change(within(dialog).getByLabelText("Batch Count"), {
      target: { value: "2" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: /\+ batch add/i }));

    expect(within(dialog).getByDisplayValue("eth4")).toBeTruthy();
    expect(within(dialog).getByDisplayValue("eth5")).toBeTruthy();

    // 3) Switch Batch Technology to can_fd -> prefix auto-switches to canfd, PHY to CAN-FD-5M (5 Mbps), start 0
    fireEvent.change(within(dialog).getByLabelText("Batch Technology"), {
      target: { value: "can_fd" },
    });
    expect(
      (within(dialog).getByLabelText("Batch ID Prefix") as HTMLInputElement)
        .value,
    ).toBe("canfd");
    expect(
      (within(dialog).getByLabelText("Batch PHY") as HTMLSelectElement).value,
    ).toBe("CAN-FD-5M");
    expect(
      (
        within(dialog).getByLabelText(
          "Batch Max Bandwidth (Mbps)",
        ) as HTMLInputElement
      ).value,
    ).toBe("5");
    fireEvent.change(within(dialog).getByLabelText("Batch Count"), {
      target: { value: "2" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: /\+ batch add/i }));

    expect(within(dialog).getByDisplayValue("canfd0")).toBeTruthy();
    expect(within(dialog).getByDisplayValue("canfd1")).toBeTruthy();

    // 4) Duplicate canfd1 -> creates canfd2 with matching technology/PHY/speed
    const duplicateBtns = within(dialog).getAllByRole("button", {
      name: /^duplicate$/i,
    });
    fireEvent.click(duplicateBtns[duplicateBtns.length - 1]);
    expect(within(dialog).getByDisplayValue("canfd2")).toBeTruthy();

    // 5) Save Ports persists all 9 ports in a single IPC call and closes modal
    fireEvent.click(within(dialog).getByRole("button", { name: /save ports/i }));

    await waitFor(() => {
      expect(patchEntityFields).toHaveBeenCalledWith("node-ccu", [
        {
          path: ["ports"],
          op: "set",
          value: [
            { id: "eth0", name: "ETH0", technology: "ethernet", phy: "1000BASE-T1", max_bandwidth_mbps: 1000 },
            { id: "eth1", name: "ETH1", technology: "ethernet", phy: "1000BASE-T1", max_bandwidth_mbps: 1000 },
            { id: "eth2", name: "ETH2", technology: "ethernet", phy: "1000BASE-T1", max_bandwidth_mbps: 1000 },
            { id: "eth3", name: "ETH3", technology: "ethernet", phy: "1000BASE-T1", max_bandwidth_mbps: 1000 },
            { id: "eth4", name: "ETH4", technology: "ethernet", phy: "100BASE-T1", max_bandwidth_mbps: 100 },
            { id: "eth5", name: "ETH5", technology: "ethernet", phy: "100BASE-T1", max_bandwidth_mbps: 100 },
            { id: "canfd0", name: "CANFD0", technology: "can_fd", phy: "CAN-FD-5M", max_bandwidth_mbps: 5 },
            { id: "canfd1", name: "CANFD1", technology: "can_fd", phy: "CAN-FD-5M", max_bandwidth_mbps: 5 },
            { id: "canfd2", name: "CANFD2", technology: "can_fd", phy: "CAN-FD-5M", max_bandwidth_mbps: 5 },
          ],
        },
      ]);
    });

    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: /manage communication ports/i }),
      ).toBeNull();
    });
  });

  it("restores saved port bandwidth by port ID rather than shifted array index after removing an earlier row", async () => {
    const { backend } = createPortTestBackend();
    const initialSnap = await backend.openProject("/workspace/ports-test");
    initialSnap.bundle.model.nodes[0].ports = [
      {
        id: "eth0",
        name: "ETH0",
        technology: "ethernet",
        phy: "1000BASE-T1",
        max_bandwidth_mbps: 1000,
      },
      {
        id: "can0",
        name: "CAN0",
        technology: "can_fd",
        phy: "CAN-FD-5M",
        max_bandwidth_mbps: 5,
      },
    ];

    render(<App backend={backend} />);
    await screen.findByRole("heading", { name: "Demo Zonal Vehicle E/E" });

    const explorer = within(screen.getByTestId("search-results"));
    fireEvent.click(explorer.getByText("node-ccu", { selector: ".arction-mono" }));
    fireEvent.click(screen.getByRole("button", { name: /manage ports/i }));

    const dialog = screen.getByRole("dialog", {
      name: /manage communication ports/i,
    });

    // Remove the first row (eth0, 1000 Mbps); can0 (5 Mbps) shifts to row index 0
    const removeBtns = within(dialog).getAllByRole("button", { name: /^remove$/i });
    fireEvent.click(removeBtns[0]);

    // Clear PHY on the remaining row (can0): bandwidth must stay 5 (can0's saved value), NOT shift to 1000 (eth0's value)
    fireEvent.change(within(dialog).getByLabelText("Port 1 PHY"), {
      target: { value: "" },
    });
    expect(
      (
        within(dialog).getByLabelText(
          "Port 1 Max Bandwidth (Mbps)",
        ) as HTMLInputElement
      ).value,
    ).toBe("5");
  });
});

it("summarizes occupied and free ports and edits descriptions in Manage Ports", async () => {
  const { backend, patchEntityFields } = createPortTestBackend();
  const { bundle } = await backend.openProject("/workspace/ports-test");
  bundle.model.nodes[0].ports = [
    { id: "p0", phy: "100BASE-T1", max_bandwidth_mbps: 100 },
    { id: "p1" },
  ];
  bundle.model.links[0].from_port = "p0";
  render(<App backend={backend} />);
  const explorer = within(await screen.findByTestId("search-results"));
  fireEvent.click(explorer.getByText("node-ccu", { selector: ".arction-mono" }));
  const ports = within(screen.getByRole("group", { name: "Communication ports" }));
  expect(ports.queryByRole("textbox")).toBeNull();
  const rows = ports.getAllByRole("listitem");
  expect(rows[0].textContent).toMatch(/p0.*100BASE-T1.*100 Mbps.*used by link-ccu-eth/i);
  expect(rows[1].textContent).toMatch(/p1.*free/i);
  fireEvent.click(ports.getByText("Manage Ports…"));
  fireEvent.change(screen.getByLabelText("Port 1 Description"), { target: { value: "Uplink" } });
  fireEvent.click(screen.getByText("Save Ports"));
  await waitFor(() => expect(patchEntityFields).toHaveBeenCalledWith("node-ccu", [
    { path: ["ports"], op: "set", value: [expect.objectContaining({ description: "Uplink" }), { id: "p1" }] },
  ]));
});
