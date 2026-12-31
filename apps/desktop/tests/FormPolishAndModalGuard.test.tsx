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
import { EntityAuthoringForm } from "../src/EntityAuthoringForm";
import { EntityComposerModal } from "../src/EntityComposerModal";
import { ManagePartitionsModal } from "../src/ManagePartitionsModal";
import { ManagePortsModal } from "../src/ManagePortsModal";
import { NewProjectWizardModal } from "../src/NewProjectWizardModal";
import { createMockDesktopBackend } from "./mockBackend";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Form consistency: human-readable unit labels, Owner inheritance, auto-IDs, and unified modal close protection", () => {
  it("displays human-readable labels with unit suffixes while keeping YAML field keys accessible", () => {
    const model = createFixtureBundle();
    render(
      <EntityAuthoringForm
        model={model}
        entityId="node-ccu"
        activePowerMode="normal"
        onPatchFields={vi.fn()}
        onUpdatePartition={vi.fn()}
        onSetPartitions={vi.fn()}
        onDeleteEntity={vi.fn()}
      />,
    );

    const form = screen.getByTestId("entity-authoring-form");
    // Human-readable unit-suffixed labels
    expect(within(form).getByLabelText(/Voltage \(V\)/)).toBeTruthy();
    expect(within(form).getByLabelText(/CPU \(cores\)/)).toBeTruthy();
    expect(within(form).getByLabelText(/RAM \(MB\)/)).toBeTruthy();
    expect(within(form).getByLabelText(/Flash \(MB\)/)).toBeTruthy();
    expect(within(form).getByLabelText(/NPU \(TOPS\)/)).toBeTruthy();
    // YAML field keys remain accessible for reference
    expect(within(form).getByText("voltage_v")).toBeTruthy();
    expect(within(form).getByText("cpu_cores")).toBeTruthy();
    expect(within(form).getByText("ram_mb")).toBeTruthy();
    expect(within(form).getByLabelText(/voltage_v/)).toBeTruthy();
  });

  it("dynamically displays the resolved Owner inheritance target when switching Domain in modals and Inspector forms", () => {
    const model = createFixtureBundle();
    model.model.domains.push({
      id: "domain-unowned",
      name: "Unowned Sandbox",
      default_owner: null,
      source_file: "teams.yaml",
    });

    // 1) In EntityComposerModal
    render(
      <EntityComposerModal
        model={model}
        seed={{ kind: "node" }}
        onCreate={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    const dialog = screen.getByRole("dialog", { name: "Create Node" });
    const domainSelect = within(dialog).getByLabelText(/^Domain$/i) as HTMLSelectElement;
    const ownerSelect = within(dialog).getByLabelText(/^Owner$/i) as HTMLSelectElement;

    // Default first domain is domain-adas -> team-adas
    expect(domainSelect.value).toBe("domain-adas");
    expect(ownerSelect.options[0].textContent).toBe(
      "(inherit: domain-adas → team-adas)",
    );

    // Switching to domain-platform updates Owner inheritance dynamically
    fireEvent.change(domainSelect, { target: { value: "domain-platform" } });
    expect(ownerSelect.options[0].textContent).toBe(
      "(inherit: domain-platform → team-platform)",
    );

    // Switching to a Domain without default_owner falls back to (none)
    fireEvent.change(domainSelect, { target: { value: "domain-unowned" } });
    expect(ownerSelect.options[0].textContent).toBe("(none)");

    cleanup();

    // 2) In EntityAuthoringForm (Inspector)
    render(
      <EntityAuthoringForm
        model={model}
        entityId="node-ccu"
        activePowerMode="normal"
        onPatchFields={vi.fn()}
        onUpdatePartition={vi.fn()}
        onSetPartitions={vi.fn()}
        onDeleteEntity={vi.fn()}
      />,
    );
    const inspectorForm = screen.getByTestId("entity-authoring-form");
    const inspectorOwner = within(inspectorForm).getByLabelText(
      /^Owner$/i,
    ) as HTMLSelectElement;
    expect(inspectorOwner.options[0].textContent).toBe(
      "(inherit: domain-platform → team-platform)",
    );
  });

  it("generates collision-free auto-incremented default IDs in entity creation modals instead of repeating *-new", () => {
    const model = createFixtureBundle();
    model.model.nodes.push({
      id: "node-1",
      name: "Existing Node 1",
      kind: "ecu",
      domain: "domain-adas",
      power_draw: {},
      partitions: [],
      source_file: "physical/nodes/nodes.yaml",
    });

    // Next Node skips existing node-1 -> node-2
    render(
      <EntityComposerModal
        model={model}
        seed={{ kind: "node" }}
        onCreate={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect((screen.getByLabelText(/^ID$/i) as HTMLInputElement).value).toBe("node-2");
    cleanup();

    // Creating a Link with colliding seeded ID increments suffix -> link-ccu-eth-2
    model.model.links.push({
      id: "link-ccu-front-radar",
      name: "Existing Link",
      from_node: "node-ccu",
      to_node: "node-front-radar",
      source_file: "physical/networks/networks.yaml",
    });
    render(
      <EntityComposerModal
        model={model}
        seed={{ kind: "link", sourceId: "node-ccu", targetId: "node-front-radar" }}
        onCreate={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect((screen.getByLabelText(/^ID$/i) as HTMLInputElement).value).toBe(
      "link-ccu-front-radar-2",
    );
    cleanup();

    // LogicalFunction starts at fn-1 (never fn-new)
    render(
      <EntityComposerModal
        model={model}
        seed={{ kind: "logical_function" }}
        onCreate={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect((screen.getByLabelText(/^ID$/i) as HTMLInputElement).value).toBe("fn-1");
  });

  it("protects unsaved drafts across EntityComposerModal, NewProjectWizardModal, and ManagePortsModal with unified Escape/close confirmation", async () => {
    const model = createFixtureBundle();

    // 1) EntityComposerModal: clean closes immediately on Escape; dirty prompts for confirmation
    const onCloseComposerClean = vi.fn();
    render(
      <EntityComposerModal
        model={model}
        seed={{ kind: "node" }}
        onCreate={vi.fn()}
        onClose={onCloseComposerClean}
      />,
    );
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onCloseComposerClean).toHaveBeenCalledTimes(1);
    cleanup();

    const onCloseComposerDirty = vi.fn();
    render(
      <EntityComposerModal
        model={model}
        seed={{ kind: "node" }}
        onCreate={vi.fn()}
        onClose={onCloseComposerDirty}
      />,
    );
    fireEvent.change(screen.getByLabelText(/^Name$/i), {
      target: { value: "Unsaved Node" },
    });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onCloseComposerDirty).not.toHaveBeenCalled();
    const composerConfirm = screen.getByTestId("modal-discard-confirm");
    fireEvent.click(
      within(composerConfirm).getByRole("button", { name: /keep editing/i }),
    );
    expect(screen.queryByTestId("modal-discard-confirm")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /close modal/i }));
    fireEvent.click(
      within(screen.getByTestId("modal-discard-confirm")).getByRole("button", {
        name: /discard changes/i,
      }),
    );
    expect(onCloseComposerDirty).toHaveBeenCalledTimes(1);
    cleanup();

    // 2) NewProjectWizardModal: clean closes immediately on Escape; dirty prompts on Escape / ×
    const backend = createMockDesktopBackend();
    const onCloseWizardClean = vi.fn();
    render(
      <NewProjectWizardModal
        backend={backend}
        onCreateProject={vi.fn()}
        onClose={onCloseWizardClean}
      />,
    );
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onCloseWizardClean).toHaveBeenCalledTimes(1);
    cleanup();

    const onCloseWizardDirty = vi.fn();
    render(
      <NewProjectWizardModal
        backend={backend}
        onCreateProject={vi.fn()}
        onClose={onCloseWizardDirty}
      />,
    );
    fireEvent.change(screen.getByLabelText("Target Directory"), {
      target: { value: "/tmp/unsaved-wizard" },
    });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onCloseWizardDirty).not.toHaveBeenCalled();
    expect(screen.getByTestId("modal-discard-confirm")).toBeTruthy();
    fireEvent.click(
      within(screen.getByTestId("modal-discard-confirm")).getByRole("button", {
        name: /discard changes/i,
      }),
    );
    expect(onCloseWizardDirty).toHaveBeenCalledTimes(1);
    cleanup();

    // 3) ManagePortsModal: clean closes immediately on Escape; dirty prompts on Escape / ×
    const onClosePortsClean = vi.fn();
    render(
      <ManagePortsModal
        nodeId="node-ccu"
        draftPorts={[]}
        savedPorts={[]}
        saveDirectly={true}
        onCommit={vi.fn()}
        onClose={onClosePortsClean}
      />,
    );
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClosePortsClean).toHaveBeenCalledTimes(1);
    cleanup();

    const onClosePortsDirty = vi.fn();
    render(
      <ManagePortsModal
        nodeId="node-ccu"
        draftPorts={[]}
        savedPorts={[]}
        saveDirectly={true}
        onCommit={vi.fn()}
        onClose={onClosePortsDirty}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /\+ add single port/i }));
    fireEvent.click(screen.getByRole("button", { name: /close port manager/i }));
    expect(onClosePortsDirty).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(screen.getByTestId("modal-discard-confirm")).toBeTruthy();
    });
    fireEvent.click(
      within(screen.getByTestId("modal-discard-confirm")).getByRole("button", {
        name: /discard changes/i,
      }),
    );
    expect(onClosePortsDirty).toHaveBeenCalledTimes(1);
    cleanup();

    // 4) ManagePartitionsModal: clean closes immediately on Escape; dirty prompts on Escape / ×
    const onClosePartsClean = vi.fn();
    render(
      <ManagePartitionsModal
        model={model}
        nodeId="node-front-radar"
        draftPartitions={[]}
        saveDirectly={true}
        onCommit={vi.fn()}
        onClose={onClosePartsClean}
      />,
    );
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClosePartsClean).toHaveBeenCalledTimes(1);
    cleanup();

    const onClosePartsDirty = vi.fn();
    render(
      <ManagePartitionsModal
        model={model}
        nodeId="node-front-radar"
        draftPartitions={[]}
        saveDirectly={true}
        onCommit={vi.fn()}
        onClose={onClosePartsDirty}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /\+ add partition/i }));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClosePartsDirty).not.toHaveBeenCalled();
    fireEvent.click(
      within(screen.getByTestId("modal-discard-confirm")).getByRole("button", {
        name: /discard changes/i,
      }),
    );
    expect(onClosePartsDirty).toHaveBeenCalledTimes(1);
    cleanup();

    // 5) Reverting Link max_bandwidth_mbps back to empty returns EntityComposerModal to clean
    const onCloseLinkReverted = vi.fn();
    render(
      <EntityComposerModal
        model={model}
        seed={{ kind: "link" }}
        onCreate={vi.fn()}
        onClose={onCloseLinkReverted}
      />,
    );
    const bwInput = screen.getByLabelText(/max_bandwidth_mbps/i);
    fireEvent.change(bwInput, { target: { value: "500" } });
    fireEvent.change(bwInput, { target: { value: "" } });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onCloseLinkReverted).toHaveBeenCalledTimes(1);
  });

  it("keeps EntityComposerModal discard confirmation outside the scrollable form and scrolls/focuses it into view", () => {
    const model = createFixtureBundle();
    const scrollIntoViewMock = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: scrollIntoViewMock,
    });

    render(
      <EntityComposerModal
        model={model}
        seed={{ kind: "node" }}
        onCreate={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    const dialog = screen.getByRole("dialog", { name: "Create Node" });
    expect(dialog.classList.contains("arction-composer-modal")).toBe(true);

    fireEvent.change(within(dialog).getByLabelText(/^Name$/i), {
      target: { value: "Long Form Node" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: /^cancel$/i }));

    const confirm = within(dialog).getByTestId("modal-discard-confirm");
    const form = dialog.querySelector("form");
    expect(form).not.toBeNull();
    expect(form!.contains(confirm)).toBe(false);
    expect(scrollIntoViewMock).toHaveBeenCalled();
  });

  it("ignores hidden Interface fields when determining EntityComposerModal dirty state", () => {
    const model = createFixtureBundle();
    const onClose = vi.fn();
    render(
      <EntityComposerModal
        model={model}
        seed={{ kind: "interface" }}
        onCreate={vi.fn()}
        onClose={onClose}
      />,
    );
    const dialog = screen.getByRole("dialog", { name: "Create Interface" });
    const kindSelect = within(dialog).getByLabelText(/^Kind$/i);
    fireEvent.change(kindSelect, { target: { value: "signal" } });
    fireEvent.change(within(dialog).getByLabelText(/Payload \(bytes\)/i), {
      target: { value: "64" },
    });
    // Switching back to service hides payload_bytes; all active fields match initial snapshot
    fireEvent.change(kindSelect, { target: { value: "service" } });

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("modal-discard-confirm")).toBeNull();
  });

  it("treats NewProjectWizardModal as clean after reverting edits back to initial values (ignoring internal customization flags)", () => {
    const backend = createMockDesktopBackend();
    const onClose = vi.fn();
    render(
      <NewProjectWizardModal
        backend={backend}
        onCreateProject={vi.fn()}
        onClose={onClose}
      />,
    );
    const dialog = screen.getByRole("dialog", { name: "New Architecture Project" });

    // Enter target directory to navigate to Step 2 and Step 4
    fireEvent.change(within(dialog).getByLabelText("Target Directory"), {
      target: { value: "/tmp/temp-edit" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: /2\s*teams & domains/i }));
    fireEvent.change(within(dialog).getByLabelText("Team 1 Name"), {
      target: { value: "Temporary Name" },
    });
    fireEvent.change(within(dialog).getByLabelText("Team 1 Name"), {
      target: { value: "E/E Architecture Team" },
    });

    fireEvent.click(within(dialog).getByRole("button", { name: /4\s*initial physical backbone/i }));
    fireEvent.change(within(dialog).getByLabelText("Node 1 Name"), {
      target: { value: "Temporary CCU" },
    });
    fireEvent.change(within(dialog).getByLabelText("Node 1 Name"), {
      target: { value: "Central Compute Unit" },
    });

    fireEvent.click(within(dialog).getByRole("button", { name: /1\s*basics & location/i }));
    fireEvent.change(within(dialog).getByLabelText("Target Directory"), {
      target: { value: "" },
    });

    // All visible wizard fields now match the initial state
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("modal-discard-confirm")).toBeNull();
  });

  it("exposes YAML field keys on PowerModeTable and sub-table modals, formats per-mode validation errors cleanly, and labels Link.network as Network", () => {
    const model = createFixtureBundle();

    // 1) Node PowerModeTable shows power_draw / power_w / current_a YAML keys and formats negative error cleanly
    render(
      <EntityAuthoringForm
        model={model}
        entityId="node-ccu"
        activePowerMode="normal"
        onPatchFields={vi.fn()}
        onUpdatePartition={vi.fn()}
        onSetPartitions={vi.fn()}
        onDeleteEntity={vi.fn()}
      />,
    );
    const nodeForm = screen.getByTestId("entity-authoring-form");
    const powerTable = within(nodeForm).getByTestId("power-mode-table");
    expect(within(powerTable).getByText("power_draw")).toBeTruthy();
    expect(within(powerTable).getByText("power_w / current_a")).toBeTruthy();

    fireEvent.change(within(powerTable).getByLabelText("power_w (normal)"), {
      target: { value: "-5" },
    });
    fireEvent.click(within(nodeForm).getByRole("button", { name: /save changes/i }));
    const alert = within(nodeForm).getByRole("alert");
    expect(alert.textContent).toBe("'Power (W) [normal]' (power_w) must be >= 0.");
    cleanup();

    // 2) PowerRail PowerModeTable shows mode_limits / max_current_a / max_power_w YAML keys
    render(
      <EntityAuthoringForm
        model={model}
        entityId="rail-12v"
        activePowerMode="normal"
        onPatchFields={vi.fn()}
        onUpdatePartition={vi.fn()}
        onSetPartitions={vi.fn()}
        onDeleteEntity={vi.fn()}
      />,
    );
    const railTable = within(
      screen.getByTestId("entity-authoring-form"),
    ).getByTestId("power-mode-table");
    expect(within(railTable).getByText("mode_limits")).toBeTruthy();
    expect(within(railTable).getByText("max_current_a")).toBeTruthy();
    expect(within(railTable).getByText("max_power_w")).toBeTruthy();
    cleanup();

    // 3) Link form labels network field as "Network" (not narrowed to "Bus Network")
    render(
      <EntityComposerModal
        model={model}
        seed={{ kind: "link" }}
        onCreate={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    const linkDialog = screen.getByRole("dialog", { name: "Create Link" });
    expect(within(linkDialog).getByLabelText(/^Network$/i)).toBeTruthy();
    expect(within(linkDialog).queryByText("Bus Network")).toBeNull();
    cleanup();

    // 4) ManagePortsModal and ManagePartitionsModal table headers expose YAML field keys
    render(
      <ManagePortsModal
        nodeId="node-ccu"
        draftPorts={[
          {
            id: "eth0",
            name: "ETH 0",
            technology: "ethernet",
            phy: "1000BASE-T1",
            max_bandwidth_mbps: "1000",
            description: "",
          },
        ]}
        savedPorts={[]}
        saveDirectly={true}
        onCommit={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    const portsDialog = screen.getByRole("dialog", {
      name: "Manage Communication Ports",
    });
    expect(
      portsDialog.querySelector('[data-yaml-key="max_bandwidth_mbps"]'),
    ).not.toBeNull();
    cleanup();

    render(
      <ManagePartitionsModal
        model={model}
        nodeId="node-front-radar"
        draftPartitions={[
          {
            id: "part-1",
            name: "MCU",
            cpu_cores: "2",
            ram_mb: "512",
            flash_mb: "2048",
            npu_tops: "",
            description: "",
          },
        ]}
        saveDirectly={true}
        onCommit={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    const partsDialog = screen.getByRole("dialog", {
      name: "Manage Compute Partitions",
    });
    expect(
      partsDialog.querySelector('[data-yaml-key="cpu_cores"]'),
    ).not.toBeNull();
    expect(
      partsDialog.querySelector('[data-yaml-key="npu_tops"]'),
    ).not.toBeNull();
  });
});

it("authors structured protocol declarations without changing bandwidth", async () => {
  const bundle = createFixtureBundle();
  const onPatchFields = vi.fn();
  const props = {model: bundle, activePowerMode: "normal", onPatchFields, onUpdatePartition: vi.fn(),
    onSetPartitions: vi.fn(), onDeleteEntity: vi.fn()};
  const change = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label,{exact:false}), {target:{value}});
  const save = () => fireEvent.click(screen.getByRole("button", {name:/save changes/i}));
  const {unmount} = render(<EntityAuthoringForm {...props} entityId="net-eth-backbone" />);
  fireEvent.click(screen.getByText("+ VLAN"));
  change("VLAN 1 ID", "10");
  change("VLAN 1 Name", "ADAS");
  fireEvent.click(screen.getByText("+ Queue"));
  change("Queue 1 PCP", "6");
  change("Queue 1 VLAN", "10");
  save();
  await screen.findByText("Saved minimal YAML diff.");
  expect(onPatchFields).toHaveBeenCalledWith("net-eth-backbone", [{path:["ethernet"], op:"set",
    value:{vlans:[{id:10,name:"ADAS"}], queues:[{id:6,vlan_id:10}]}}]);
  unmount();
  const can = render(<EntityAuthoringForm {...props} entityId="net-canfd-front" />);
  change("Arbitration bitrate (kbps)", "500");
  change("Data bitrate (kbps)", "2000");
  save();
  await screen.findByText("Saved minimal YAML diff.");
  expect(onPatchFields).toHaveBeenCalledWith("net-canfd-front", [{path:["can_fd"], op:"set",
    value:{arbitration_bitrate_kbps:500, data_bitrate_kbps:2000}}]);
  can.unmount();
  render(<EntityAuthoringForm {...props} entityId="if-objects" />);
  change("Maximum latency (ms)", "20");
  change("VLAN ID", "10");
  change("Priority (PCP)", "6");
  save();
  await screen.findByText("Saved minimal YAML diff.");
  expect(onPatchFields).toHaveBeenCalledWith("if-objects", expect.arrayContaining([
    {path:["max_latency_ms"],op:"set",value:20}, {path:["vlan_id"],op:"set",value:10}, {path:["priority"],op:"set",value:6}
  ]));
});

it("keeps an explicit topology when changing technology in the Inspector", async () => {
  const model = createFixtureBundle();
  model.model.networks[1].topology = "point_to_point";
  const onPatchFields = vi.fn();
  render(<EntityAuthoringForm model={model} entityId="net-canfd-front" activePowerMode="normal"
    onPatchFields={onPatchFields} onUpdatePartition={vi.fn()} onSetPartitions={vi.fn()} onDeleteEntity={vi.fn()} />);
  fireEvent.change(screen.getByLabelText(/^Technology$/), {target:{value:"can"}});
  fireEvent.click(screen.getByRole("button", {name:/save changes/i}));
  await screen.findByText("Saved minimal YAML diff.");
  expect(onPatchFields).toHaveBeenCalledWith("net-canfd-front", [{path:["technology"],op:"set",value:"can"}]);
});

it("prefers an uncovered ambiguous consumer and saves only the chosen bus destination", () => {
  const model = createFixtureBundle();
  const m = model.model;
  const nodes = ["node-front-radar", "camera", "recorder"];
  m.interfaces[0].consumers = nodes.map(node => "fn-" + node);
  m.links = [m.links[0]];
  m.interface_routes[0].path = ["link-ccu-eth", "tap-node-front-radar"];
  for (const id of nodes) {
    if (!m.nodes.some(n => n.id === id)) m.nodes.push({...m.nodes[1],id});
    m.functions.push({...m.functions[0],id:"fn-" + id});
    m.function_allocations.push({...m.function_allocations[0], id:"alloc-"+id, node:id, partition:null, function:"fn-"+id});
    m.links.push({...m.links[0],id:"tap-"+id, from_node:id});
  }
  m.links.push({...m.links[0],id:"direct",to_node:"recorder"});
  const onCreate = vi.fn();
  const show = () => render(<EntityComposerModal model={model} seed={{kind:"interface_route"}} onCreate={onCreate} onClose={vi.fn()}/>);
  const form = show();
  const target = screen.getByLabelText(/Target consumer Node/) as HTMLSelectElement;
  expect(target.value).toBe("recorder");
  expect(screen.getByLabelText(/Equal shortest paths/)).toBeTruthy();
  expect(target.options[0].disabled).toBe(true);
  fireEvent.change(target,{target:{value:"camera"}});
  fireEvent.click(screen.getByRole("button",{name:"Create"}));
  expect(onCreate).toHaveBeenCalledWith("interface_route", expect.objectContaining({path:["link-ccu-eth","tap-camera"]}));
  form.unmount();
  m.interface_routes[0].path = ["net-eth-backbone"];
  show();
  expect((screen.getByRole("button",{name:"Create"}) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByText(/already routed/i)).toBeTruthy();
});

it("restricts a Link using the selected Network VLANs without creating a second catalog", async () => {
  const model = createFixtureBundle();
  model.model.networks[0].ethernet = {vlans:[{id:10,name:"ADAS"},{id:20,name:"Video"}],queues:[]};
  const onPatchFields = vi.fn();
  render(<EntityAuthoringForm model={model} entityId="link-ccu-eth" activePowerMode="normal"
    onPatchFields={onPatchFields} onUpdatePartition={vi.fn()} onSetPartitions={vi.fn()} onDeleteEntity={vi.fn()} />);
  expect(screen.queryByText("+ VLAN")).toBeNull();
  fireEvent.click(screen.getByLabelText("Restrict allowed VLANs"));
  fireEvent.click(screen.getByLabelText("Allow 10 · ADAS"));
  fireEvent.click(screen.getByRole("button", {name:/save changes/i}));
  await screen.findByText("Saved minimal YAML diff.");
  expect(onPatchFields).toHaveBeenCalledWith("link-ccu-eth", [
    {path:["ethernet"],op:"set",value:{allowed_vlans:[10]}},
  ]);
});

it("reports missing, out-of-range and duplicate VIDs in the Network catalog separately", () => {
  const model = createFixtureBundle();
  model.model.networks[0].ethernet = {vlans:[{id:10,name:"ADAS"}], queues:[]};
  const onPatchFields = vi.fn();
  render(<EntityAuthoringForm model={model} entityId="net-eth-backbone" activePowerMode="normal"
    onPatchFields={onPatchFields} onUpdatePartition={vi.fn()} onSetPartitions={vi.fn()} onDeleteEntity={vi.fn()} />);
  fireEvent.click(screen.getByText("+ VLAN"));
  for (const [value,message] of [["","Enter a VLAN ID"],["4095","1–4094"],["10","VLAN 10 is already defined on this Network"]]) {
    fireEvent.change(screen.getByLabelText("VLAN 2 ID"),{target:{value}});
    fireEvent.click(screen.getByRole("button",{name:/save changes/i}));
    expect(screen.getByRole("alert").textContent).toContain(message);
  }
  expect(onPatchFields).not.toHaveBeenCalled();
});

it("enforces CAN-FD DLC and BRS constraints and supports Frame/ScheduleTable owner overrides (S4, F9)", async () => {
  const { buildEntityPayload, fieldsFor } = await import("../src/authoringFields");
  const model = createFixtureBundle();
  model.schema_version = 2;
  model.model.networks.push({
    id: "net-lin-door",
    name: "Door LIN",
    technology: "lin",
    topology: "bus",
    max_bandwidth_mbps: 0.0192,
    domain: "domain-adas",
    source_file: "physical/networks.yaml",
  });
  model.model.pdus = [
    {
      id: "pdu-radar",
      name: "Radar PDU",
      length_kind: "fixed",
      length_bytes: 8,
      mappings: [],
      source_file: "communication/can.yaml",
    },
  ];

  const baseCanValues = {
    id: "frame-test",
    name: "Test Frame",
    network: "net-canfd-front",
    pdu: "pdu-radar",
    length_bytes: "8",
    can_id: "256",
    id_format: "standard",
    fd: "true",
    brs: "true",
    send_type: "cyclic",
    cycle_ms: "20",
    transmitter: "node-front-radar",
    owner: "team-adas",
  };

  // 1. Valid CAN-FD length (12) + owner override succeeds
  const validFd = { ...baseCanValues, length_bytes: "12" };
  const validFields = fieldsFor("Frame", model, validFd, true);
  expect(validFields.some((f) => f.error)).toBe(false);
  expect(buildEntityPayload(validFields, validFd)).toMatchObject({
    length_bytes: 12,
    fd: true,
    brs: true,
    owner: "team-adas",
  });

  // 2. CAN-FD length 9 is invalid DLC -> inline error AND buildEntityPayload rejects
  const badFdLen = { ...baseCanValues, length_bytes: "9" };
  const badFdFields = fieldsFor("Frame", model, badFdLen, true);
  expect(badFdFields.find((f) => f.key === "length_bytes")?.error).toMatch(/DLC/i);
  expect(() => buildEntityPayload(badFdFields, badFdLen)).toThrow(/DLC/i);

  // 3. Classic CAN (fd: false) length 12 -> inline error AND rejects
  const badClassicLen = { ...baseCanValues, fd: "false", brs: "false", length_bytes: "12" };
  const badClassicFields = fieldsFor("Frame", model, badClassicLen, true);
  expect(badClassicFields.find((f) => f.key === "length_bytes")?.error).toMatch(/Classic CAN|1–8/i);
  expect(() => buildEntityPayload(badClassicFields, badClassicLen)).toThrow(/Classic CAN|<= 8/i);

  // 4. Classic CAN (fd: false) with brs: true -> brs choices restricted to ["false"], inline error, rejects
  const badBrs = { ...baseCanValues, fd: "false", brs: "true", length_bytes: "8" };
  const badBrsFields = fieldsFor("Frame", model, badBrs, true);
  const brsField = badBrsFields.find((f) => f.key === "brs");
  expect(brsField?.options?.map((o) => o.value)).toEqual(["false"]);
  expect(brsField?.error).toMatch(/BRS/i);
  expect(() => buildEntityPayload(badBrsFields, badBrs)).toThrow(/BRS|valid/i);

  // 5. ScheduleTable form exposes Owner override field and serializes owner (F9)
  const schedFields = fieldsFor(
    "ScheduleTable",
    model,
    {
      id: "sched-door",
      name: "Door Schedule",
      network: "net-lin-door",
      slots: JSON.stringify([{ frame: "frame-lin", delay_ms: 10 }]),
      owner: "team-adas",
    },
    true,
  );
  expect(schedFields.find((f) => f.key === "owner")).toBeTruthy();
  expect(
    buildEntityPayload(schedFields, {
      id: "sched-door",
      name: "Door Schedule",
      network: "net-lin-door",
      slots: JSON.stringify([{ frame: "frame-lin", delay_ms: 10 }]),
      owner: "team-adas",
    }),
  ).toMatchObject({ owner: "team-adas" });
});
