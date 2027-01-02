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

    // Accidental backdrop click does NOT close the modal
    const backdrop = container.querySelector(
      ".arction-modal-backdrop",
    ) as HTMLElement;
    fireEvent.click(backdrop);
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

it("shares network VLANs across bound and spare switch ports without copying definitions", async () => {
  const { backend, patchEntityFields } = createPortTestBackend();
  const { bundle } = await backend.openProject("/workspace/ports-test");
  const m = bundle.model;
  m.nodes[1].kind = "switch";
  m.nodes[1].ports = ["p1","p2"].map(id => ({ id, technology: "ethernet" }));
  m.networks[0].ethernet = {vlans: [{id:10,name:"ADAS"}, {id:20,name:"Video"}], queues: []};
  m.links = [{...m.links[0], to_node:m.nodes[1].id, to_port:"p1"}];
  render(<App backend={backend} />);
  const explorer = within(await screen.findByTestId("search-results"));
  fireEvent.click(explorer.getByText(m.nodes[1].id, { selector: ".arction-mono" }));
  const manage = () => fireEvent.click(screen.getByText("Manage Ports…"));
  manage();
  const select = (label:string, value:string) => fireEvent.change(screen.getByLabelText(label),{target:{value}});
  expect(screen.queryByText("+ VLAN")).toBeNull();
  select("p1 Untagged VLAN (PVID)", "10");
  expect((screen.getByLabelText("p1 Tagged 10 · ADAS") as HTMLInputElement).disabled).toBe(true);
  fireEvent.click(screen.getByLabelText("p1 Tagged 20 · Video"));
  select("p2 VLAN Network", "net-eth-backbone");
  select("p2 Untagged VLAN (PVID)", "10");
  fireEvent.click(screen.getAllByText("+ Queue")[1]);
  select("Queue 1 PCP", "6");
  select("Queue 1 VLAN", "20");
  fireEvent.click(screen.getByText("Save Ports"));
  await waitFor(() => expect(patchEntityFields).toHaveBeenCalledWith(m.nodes[1].id, [
    {path:["ports"], op:"set", value:[
      {id:"p1",technology:"ethernet",ethernet:{pvid:10,tagged_vlans:[20]}},
      {id:"p2",technology:"ethernet",ethernet:{vlan_network:"net-eth-backbone",pvid:10,queues:[{id:6,vlan_id:20}]}},
    ]},
  ]));
  await waitFor(() => expect(screen.queryByText("Save Ports")).toBeNull());
  manage();
  expect((screen.getByLabelText("p2 Untagged VLAN (PVID)") as HTMLSelectElement).value).toBe("10");
  expect((screen.getByLabelText("p1 Tagged 20 · Video") as HTMLInputElement).checked).toBe(true);
});

it("can repair a spare port after wiring it to a different VLAN catalog", async () => {
  const { backend, patchEntityFields } = createPortTestBackend();
  const { bundle } = await backend.openProject("/workspace/ports-test");
  const m = bundle.model;
  m.nodes[0].ports = [{id:"p1",technology:"ethernet",ethernet:{
    vlan_network:"old-network",pvid:30,tagged_vlans:[40],queues:[{id:6,vlan_id:30}],
  }}];
  m.links[0].from_port = "p1";
  m.networks[0].ethernet = {vlans:[{id:10,name:"ADAS"}],queues:[]};
  render(<App backend={backend} />);
  fireEvent.click(within(await screen.findByTestId("search-results")).getByText("node-ccu"));
  fireEvent.click(screen.getByText("Manage Ports…"));
  fireEvent.click(screen.getByRole("button",{name:"Use linked Network net-eth-backbone"}));
  fireEvent.change(screen.getByLabelText("p1 Untagged VLAN (PVID)"), {target:{value:"10"}});
  fireEvent.click(screen.getByText("Save Ports"));
  await waitFor(() => expect(patchEntityFields).toHaveBeenCalledWith("node-ccu", [
    {path:["ports"], op:"set", value:[
      {id:"p1",technology:"ethernet",ethernet:{pvid:10,queues:[{id:6}]}},
    ]},
  ]));
});

it("keeps deleted VLAN references visible and removable after catalog changes", async () => {
  const { backend, patchEntityFields } = createPortTestBackend();
  const { bundle } = await backend.openProject("/workspace/ports-test");
  const m = bundle.model;
  m.nodes[0].ports = [{id:"p1",technology:"ethernet",ethernet:{pvid:10,tagged_vlans:[20,30]}}];
  m.links[0].from_port = "p1";
  m.networks[0].ethernet = {vlans:[{id:20,name:"Video"}],queues:[]};
  render(<App backend={backend} />);
  fireEvent.click(within(await screen.findByTestId("search-results")).getByText("node-ccu"));
  fireEvent.click(screen.getByText("Manage Ports…"));
  expect(screen.getByText("Missing VLANs · 10, 30")).toBeTruthy();
  fireEvent.click(screen.getByRole("button",{name:"Remove missing VLAN references"}));
  fireEvent.click(screen.getByText("Save Ports"));
  await waitFor(() => expect(patchEntityFields).toHaveBeenCalledWith("node-ccu", [
    {path:["ports"], op:"set", value:[{id:"p1",technology:"ethernet",ethernet:{tagged_vlans:[20]}}]},
  ]));
});

it("keeps the catalog editable on an inherited Link and rejects a conflicting port change", async () => {
  const { backend, patchEntityFields } = createPortTestBackend();
  const { bundle } = await backend.openProject("/workspace/ports-test");
  const m = bundle.model;
  m.networks[0].ethernet = { vlans: [{ id: 10 }], queues: [] };
  m.networks.push({ ...m.networks[0], id: "aux", name: "Auxiliary" });
  m.nodes[0].ports = [{ id: "p1", technology: "ethernet", ethernet: { vlan_network: "net-eth-backbone" } }];
  m.nodes[1].ports = [{ id: "rx", technology: "ethernet", ethernet: { vlan_network: "net-eth-backbone" } }];
  Object.assign(m.links[0], { from_port: "p1", to_node: m.nodes[1].id, to_port: "rx" });
  bundle.inherited_link_ids = [m.links[0].id];
  render(<App backend={backend} />);
  fireEvent.click(within(await screen.findByTestId("search-results")).getByText("node-ccu"));
  fireEvent.click(screen.getByText("Manage Ports…"));
  const catalog = screen.getByLabelText("p1 VLAN Network");
  fireEvent.change(catalog, { target: { value: "aux" } });
  fireEvent.click(screen.getByText("Save Ports"));
  expect(screen.getByRole("alert").textContent).toMatch(/link-ccu-eth.*node-ccu.p1.*aux.*node-front-radar.rx.*net-eth-backbone/);
  expect(patchEntityFields).not.toHaveBeenCalled();
  fireEvent.change(catalog, { target: { value: "" } });
  fireEvent.change(screen.getByLabelText("p1 Untagged VLAN (PVID)"), { target: { value: "10" } });
  fireEvent.click(screen.getByText("Save Ports"));
  await waitFor(() => expect(patchEntityFields).toHaveBeenCalledWith("node-ccu", [
    { path: ["ports"], op: "set", value: [{ id: "p1", technology: "ethernet", ethernet: { pvid: 10 } }] },
  ]));
});

async function openEmptyPorts() {
  const { backend, patchEntityFields } = createPortTestBackend();
  (await backend.openProject("/workspace/ports-test")).bundle.schema_version = 2;
  render(<App backend={backend} />);
  await screen.findByRole("heading", { name: "Demo Zonal Vehicle E/E" });
  fireEvent.click(within(screen.getByTestId("search-results")).getByText("node-ccu", { selector: ".arction-mono" }));
  fireEvent.click(screen.getByRole("button", { name: /manage ports/i }));
  return { modal: within(screen.getByRole("dialog", { name: /manage communication ports/i })), patchEntityFields };
}

it("rejects exhausted port numbers without adding a partial batch or duplicate", async () => {
  const { modal } = await openEmptyPorts();
  const add = (count: number) => {
    fireEvent.change(modal.getByLabelText("Batch Count"), { target: { value: String(count) } });
    fireEvent.change(modal.getByLabelText("Batch Start Index"), { target: { value: "9007199254740991" } });
    fireEvent.click(modal.getByRole("button", { name: /batch add/i }));
  };
  add(2);
  expect(modal.getByRole("alert").textContent).toMatch(/index/i);
  expect(modal.queryByDisplayValue("eth9007199254740991")).toBeNull();
  add(1);
  add(1);
  expect(modal.getByRole("alert").textContent).toMatch(/index/i);
  fireEvent.click(modal.getByRole("button", { name: /^duplicate$/i }));
  expect(modal.getByRole("alert").textContent).toMatch(/index/i);
  expect(modal.getAllByRole("button", { name: /^duplicate$/i })).toHaveLength(1);
});

it("keeps invalid TSN drafts editable until all gates and reservations are valid", async () => {
  const { modal, patchEntityFields } = await openEmptyPorts();
  const edit = (name: string, value: string) =>
    fireEvent.change(modal.getByLabelText("eth0 " + name), { target: { value } });
  const click = (name: string) => fireEvent.click(modal.getByRole("button", { name }));
  const reject = (message: RegExp) => {
    click("Save Ports");
    expect(patchEntityFields).not.toHaveBeenCalled();
    expect(modal.getByRole("alert").textContent).toMatch(message);
  };
  click("+ Add Single Port");
  fireEvent.click(modal.getByLabelText("Qbv gates"));
  for (const value of ["", "0", "1.5", "4294967296"]) {
    edit("Qbv cycle (µs)", value);
    reject(/cycle/i);
  }
  edit("Qbv cycle (µs)", "1000");
  click("Remove Gate 1");
  reject(/gate/i);
  click("+ Gate");
  edit("Gate 1 queue", "8");
  reject(/queue/i);
  edit("Gate 1 queue", "3");
  edit("Gate 1 open (µs)", "1000");
  reject(/gate/i);
  edit("Gate 1 open (µs)", "0");
  click("+ Gate");
  reject(/overlap/i);
  click("Remove Gate 2");
  click("+ Qav reservation");
  click("+ Qav reservation");
  reject(/queue/i);
  edit("CBS 2 queue", "2");
  edit("CBS 1 idle slope (%)", "75");
  edit("CBS 2 idle slope (%)", "30");
  reject(/100/);
  edit("CBS 2 idle slope (%)", "25");
  click("Save Ports");
  await waitFor(() => expect(patchEntityFields).toHaveBeenCalledTimes(1));
});
