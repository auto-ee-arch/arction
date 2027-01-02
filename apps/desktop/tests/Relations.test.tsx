import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createFixtureBundle } from "../../../packages/ui/tests/fixtureModel";
import { EntityComposerModal, type EntityDraftSeed } from "../src/EntityComposerModal";
import { EntityAuthoringForm } from "../src/EntityAuthoringForm";

afterEach(cleanup);

function form(model: ReturnType<typeof createFixtureBundle>, draft: EntityDraftSeed | string) {
  const save = vi.fn().mockResolvedValue(undefined);
  render(typeof draft === "string"
    ? <EntityAuthoringForm model={model} entityId={draft} activePowerMode="normal"
        onPatchFields={save} onDeleteEntity={vi.fn()} onSetPartitions={vi.fn()} onUpdatePartition={vi.fn()} />
    : <EntityComposerModal model={model} seed={draft} onCreate={save} onClose={vi.fn()} />);
  return save;
}

const field = (label: string | RegExp) =>
  screen.getByLabelText(typeof label === "string" ? new RegExp(`\\b${label}\\b`, "i") : label) as
    | HTMLInputElement
    | HTMLSelectElement;
const change = (label: string | RegExp, value: string) =>
  fireEvent.change(field(label), { target: { value } });

async function saveChanges() {
  fireEvent.click(screen.getByText("Save Changes"));
  await screen.findByText("Saved minimal YAML diff.");
}

it("shows endpoint occupancy and follows the slower port until a manual Link override", () => {
  const model = createFixtureBundle();
  model.model.nodes[0].ports = [{ id: "p0", max_bandwidth_mbps: 1000 }];
  model.model.nodes[1].ports = [{ id: "p0", max_bandwidth_mbps: 100 }, { id: "p1", max_bandwidth_mbps: 500 }];
  Object.assign(model.model.links[0], { from_port: "p0", to_node: "node-front-radar", to_port: "p1" });
  form(model, { kind: "link", sourceId: "node-ccu", targetId: "node-front-radar", sourcePort: "p0", targetPort: "p0" });
  expect(field("from_port").textContent).toContain("p0 [used by link-ccu-eth]");
  expect(field("to_port").textContent).toContain("p0 [free]");
  expect(field("max_bandwidth_mbps").value).toBe("100");
  change("to_port", "p1");
  expect(field("max_bandwidth_mbps").value).toBe("500");
  change("max_bandwidth_mbps", "40");
  change("to_port", "p0");
  expect(field("max_bandwidth_mbps").value).toBe("40");
  cleanup();
  form(model, "link-ccu-eth");
  expect(field("to_port").textContent).toContain("p1 [used by link-ccu-eth]");
  change("to_port", "p0");
  expect(field("max_bandwidth_mbps").value).toBe("100");
});

it("defaults to an unallocated function and requires a partition only on partitioned Nodes", () => {
  const model = createFixtureBundle();
  model.model.function_allocations.pop();
  form(model, { kind: "function_allocation" });
  expect(field("LogicalFunction").value).toBe("fn-planning");
  expect(field("ComputePartition").value).toBe("part-adas-soc");
  expect(field("ComputePartition").required).toBe(true);
  change("Target Node", "node-front-radar");
  expect(field("ComputePartition").required).toBe(false);
  expect(field("ComputePartition").value).toBe("");
  change("Target Node", "node-ccu");
  expect(field("ComputePartition").value).toBe("part-adas-soc");
});

it("filters targets without losing selections and removes a new power source from its targets", async () => {
  const save = form(createFixtureBundle(), "ch-ccu");
  const targets = within(screen.getByRole("group", { name: /^targets$/i }));
  change(/^search targets$/i, "RADAR");
  expect(targets.queryByRole("checkbox", { name: /node-ccu/ })).toBeNull();
  fireEvent.click(targets.getByRole("checkbox", { name: /node-front-radar/ }));
  change(/^search targets$/i, "");
  expect((targets.getByRole("checkbox", { name: /node-ccu/ }) as HTMLInputElement).checked).toBe(true);
  change("source", "node-ccu");
  expect(targets.queryByRole("checkbox", { name: /node-ccu/ })).toBeNull();
  expect(screen.getByText(/cross-voltage/i)).toBeTruthy();
  expect(screen.getByText(/cold standby/i)).toBeTruthy();
  await saveChanges();
  expect(save).toHaveBeenCalledWith("ch-ccu", expect.arrayContaining([
    { path: ["targets"], op: "set", value: ["node-front-radar"] },
  ]));
});

it("switches Signal modes, validating overhead and removing incompatible saved rates", async () => {
  const model = createFixtureBundle();
  const iface = model.model.interfaces[0];
  delete iface.avg_mbps;
  delete iface.peak_mbps;
  Object.assign(iface, { kind: "signal", payload_bytes: 32, rate_hz: 40 });
  const save = form(model, iface.id);
  change("overhead_factor", "0.9");
  fireEvent.click(screen.getByText("Save Changes"));
  expect(screen.getByRole("alert").textContent).toContain(">= 1.0");
  expect(save).not.toHaveBeenCalled();
  fireEvent.click(screen.getByLabelText("Explicit Bandwidth"));
  expect(screen.queryByLabelText(/payload_bytes/i)).toBeNull();
  change("bandwidth_mbps", "4");
  await saveChanges();
  expect(save).toHaveBeenCalledWith(iface.id, expect.arrayContaining([
    { path: ["payload_bytes"], op: "remove" },
    { path: ["rate_hz"], op: "remove" },
    { path: ["bandwidth_mbps"], op: "set", value: 4 },
  ]));
});

it("lets Service authors clear YAML bandwidth and rejects peak below average", async () => {
  const model = createFixtureBundle();
  const iface = model.model.interfaces[0];
  delete iface.avg_mbps;
  delete iface.peak_mbps;
  iface.bandwidth_mbps = 7;
  const save = form(model, iface.id);
  expect(field("bandwidth_mbps").value).toBe("7");
  change("avg_mbps", "5");
  fireEvent.click(screen.getByText("Save Changes"));
  expect(screen.getByRole("alert").textContent).toContain("bandwidth_mbps");
  change("bandwidth_mbps", "");
  change("peak_mbps", "4");
  fireEvent.click(screen.getByText("Save Changes"));
  expect(screen.getByRole("alert").textContent).toMatch(/peak_mbps.*avg_mbps/);
  expect(save).not.toHaveBeenCalled();
  change("peak_mbps", "5");
  await saveChanges();
  expect(save).toHaveBeenCalledWith(iface.id, expect.arrayContaining([
    { path: ["bandwidth_mbps"], op: "remove" },
    { path: ["peak_mbps"], op: "set", value: 5 },
  ]));
});

it("saves the displayed default for an existing allocation missing a partition", async () => {
  const model = createFixtureBundle();
  model.model.function_allocations[0].partition = null;
  const save = form(model, "alloc-perception");
  expect(field("partition").value).toBe("part-adas-soc");
  await saveChanges();
  expect(save).toHaveBeenCalledWith("alloc-perception", [
    { path: ["partition"], op: "set", value: "part-adas-soc" },
  ]);
});

it("keeps explicit Signal mode while replacing saved bandwidth", async () => {
  const model = createFixtureBundle();
  const iface = model.model.interfaces[0];
  delete iface.avg_mbps;
  delete iface.peak_mbps;
  Object.assign(iface, { kind: "signal", bandwidth_mbps: 5 });
  const save = form(model, iface.id);
  change("bandwidth_mbps", "");
  change("bandwidth_mbps", "8");
  await saveChanges();
  expect(save).toHaveBeenCalledWith(iface.id, [{ path: ["bandwidth_mbps"], op: "set", value: 8 }]);
});

it("preserves a saved Link cap below both port speeds when reconnecting", () => {
  const model = createFixtureBundle();
  model.model.nodes[0].ports = [{ id: "p0", max_bandwidth_mbps: 1000 }];
  model.model.nodes[1].ports = [{ id: "p0", max_bandwidth_mbps: 100 }, { id: "p1", max_bandwidth_mbps: 500 }];
  Object.assign(model.model.links[0], {
    from_port: "p0", to_node: "node-front-radar", to_port: "p0", max_bandwidth_mbps: 40,
  });
  form(model, "link-ccu-eth");
  change("to_port", "p1");
  expect(field("max_bandwidth_mbps").value).toBe("40");
  change("max_bandwidth_mbps", "");
  change("to_port", "p0");
  expect(field("max_bandwidth_mbps").value).toBe("100");
});

it("creates a Link with the zero bandwidth of the slower port", () => {
  const model = createFixtureBundle();
  model.model.nodes[0].ports = [{ id: "p0", max_bandwidth_mbps: 100 }];
  model.model.nodes[1].ports = [{ id: "p1", max_bandwidth_mbps: 0 }];
  const save = form(model, {
    kind: "link", sourceId: "node-ccu", targetId: "node-front-radar",
    sourcePort: "p0", targetPort: "p1",
  });
  expect(field("max_bandwidth_mbps").value).toBe("0");
  fireEvent.click(screen.getByText("Create"));
  expect(save).toHaveBeenCalledWith("link", expect.objectContaining({ max_bandwidth_mbps: 0 }));
});

it("keeps a saved Link limit when the old endpoint speed is unknown until explicitly cleared", async () => {
  const model = createFixtureBundle();
  model.model.nodes[0].ports = [{ id: "p0", max_bandwidth_mbps: 1000 }];
  model.model.nodes[1].ports = [
    { id: "legacy" }, { id: "p1", max_bandwidth_mbps: 100 }, { id: "p2", max_bandwidth_mbps: 500 },
  ];
  Object.assign(model.model.links[0], {
    from_port: "p0", to_node: "node-front-radar", to_port: "legacy", max_bandwidth_mbps: 40,
  });
  const save = form(model, "link-ccu-eth");
  change("to_port", "p1");
  expect(field("max_bandwidth_mbps").value).toBe("40");
  await saveChanges();
  expect(save).toHaveBeenCalledWith("link-ccu-eth", [{ path: ["to_port"], op: "set", value: "p1" }]);
  change("max_bandwidth_mbps", "");
  change("to_port", "p2");
  expect(field("max_bandwidth_mbps").value).toBe("500");
});

it("repairs a saved PowerChannel self-reference by checking a valid target", async () => {
  const model = createFixtureBundle();
  Object.assign(model.model.power_channels[0], { source: "node-ccu", targets: ["node-ccu"] });
  const save = form(model, "ch-ccu");
  const targets = within(screen.getByRole("group", { name: /^targets$/i }));
  expect(targets.queryByRole("checkbox", { name: /node-ccu/ })).toBeNull();
  fireEvent.click(targets.getByRole("checkbox", { name: /node-front-radar/ }));
  await saveChanges();
  expect(save).toHaveBeenCalledWith("ch-ccu", [
    { path: ["targets"], op: "set", value: ["node-front-radar"] },
  ]);
});

it("keeps a dragged partition ahead of the default when creating an allocation", () => {
  const model = createFixtureBundle();
  model.model.function_allocations.pop();
  model.model.nodes[0].partitions.push({ id: "part-safe", name: "Safety" });
  const save = form(model, { kind: "function_allocation", sourceId: "fn-planning", targetId: "part-safe" });
  fireEvent.click(screen.getByText("Create"));
  expect(save).toHaveBeenCalledWith("function_allocation", expect.objectContaining({
    function: "fn-planning", node: "node-ccu", partition: "part-safe",
  }));
});

function portCatalogs() {
  const bundle = createFixtureBundle();
  const m = bundle.model;
  m.networks[0].ethernet = { vlans: [{ id: 10, name: "ADAS" }], queues: [] };
  m.networks.push({ ...m.networks[0], id: "aux", name: "Auxiliary" });
  m.nodes[0].ports = [
    { id: "tx", technology: "ethernet", ethernet: { vlan_network: "net-eth-backbone" } },
    { id: "spare", technology: "ethernet" },
  ];
  m.nodes[1].ports = [
    { id: "rx", technology: "ethernet" },
    { id: "other", technology: "ethernet", ethernet: { vlan_network: "aux" } },
  ];
  return bundle;
}

const cable = { kind: "link", sourceId: "node-ccu", sourcePort: "tx",
  targetId: "node-front-radar", targetPort: "rx" } as const;

it("inherits a port catalog live without pinning the Network in a new Link", async () => {
  const save = form(portCatalogs(), cable);
  const selected = () => (field("network") as HTMLSelectElement).selectedOptions[0].textContent;
  expect(selected()).toMatch(/inherit.*net-eth-backbone/i);
  change("from_port", "spare");
  expect(selected()).toBe("(none)");
  change("from_port", "tx");
  fireEvent.click(screen.getByLabelText("Restrict allowed VLANs"));
  fireEvent.click(screen.getByLabelText("Allow 10 · ADAS"));
  fireEvent.click(screen.getByText("Create"));
  expect(save).toHaveBeenCalledWith("link", expect.objectContaining({ ethernet: { allowed_vlans: [10] } }));
  expect(save.mock.calls[0][1]).not.toHaveProperty("network");
});

it("blocks a conflicting Link before creation and names both endpoints until resolved", () => {
  const save = form(portCatalogs(), { ...cable, targetPort: "other" });
  const create = screen.getByRole("button", { name: "Create" }) as HTMLButtonElement;
  const message = screen.getByRole("alert").textContent;
  for (const token of ["node-ccu.tx", "net-eth-backbone", "node-front-radar.other", "aux"]) {
    expect(message).toContain(token);
  }
  expect(create.disabled).toBe(true);
  fireEvent.submit(create.form!);
  expect(save).not.toHaveBeenCalled();
  change("to_port", "rx");
  expect(screen.queryByRole("alert")).toBeNull();
  expect(create.disabled).toBe(false);
  change("network", "aux");
  expect(screen.getByRole("alert").textContent).toMatch(/net-eth-backbone.*aux/);
  expect(create.disabled).toBe(true);
});

it("recomputes an inherited Network when editing a Link without writing a stale override", async () => {
  const bundle = portCatalogs();
  const link = bundle.model.links[0];
  Object.assign(link, { from_port: "tx", to_node: cable.targetId, to_port: "rx" });
  bundle.inherited_link_ids = [link.id];
  const save = form(bundle, link.id);
  const selected = () => (field("network") as HTMLSelectElement).selectedOptions[0].textContent;
  expect(selected()).toMatch(/inherit.*net-eth-backbone/i);
  change("to_port", "other");
  expect(screen.getByRole("alert").textContent).toContain("node-front-radar.other");
  expect((screen.getByText("Save Changes") as HTMLButtonElement).disabled).toBe(true);
  change("from_port", "spare");
  expect(selected()).toMatch(/inherit.*aux/i);
  await saveChanges();
  expect(save).toHaveBeenCalledWith(link.id, [
    { path: ["from_port"], op: "set", value: "spare" },
    { path: ["to_port"], op: "set", value: "other" },
  ]);
});

it("prefills only VLAN-compatible routes and blocks disjoint hops", () => {
  const bundle = createFixtureBundle();
  const m = bundle.model;
  m.function_allocations[1].node = "node-front-radar";
  m.interface_routes = [];
  m.networks[0].ethernet = { vlans: [{id: 10}, {id: 20}], queues: [] };
  m.nodes[0].ports = [{id: "tx", ethernet: {pvid: 20}}];
  m.nodes[1].ports = [{id: "rx", ethernet: {tagged_vlans: [20]}}];
  m.nodes.push({...m.nodes[1], id: "sw", kind: "switch", ports: []});
  const base = m.links[0];
  m.links = [
    {...base, id: "direct", from_port: "tx", to_node: "node-front-radar", to_port: "rx"},
    {...base, id: "uplink", to_node: "sw", ethernet: {allowed_vlans: [20]}},
    {...base, id: "access", from_node: "sw", to_node: "node-front-radar", ethernet: {allowed_vlans: [20]}},
  ];
  form(bundle, {kind: "interface_route"});
  const hops = screen.getByRole("list", {name: "Ordered route hops"});
  expect(hops.textContent).toContain("uplink");
  expect(hops.textContent).toContain("access");
  expect(hops.textContent).not.toContain("direct");
  cleanup();
  const saved = createFixtureBundle().model.interface_routes[0];
  m.interface_routes = [{...saved, path: ["direct"]}];
  form(bundle, saved.id);
  expect(screen.getByText(/no VLAN-compatible path/i)).toBeTruthy();
  expect((screen.getByText("Save Changes") as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", {name: "Remove hop 1"}));
  expect(field("Add path hop").textContent).toContain("uplink");
  expect(field("Add path hop").textContent).not.toContain("direct");
  cleanup();
  m.interface_routes = [];
  m.links[2].ethernet = {allowed_vlans: [10]};
  form(bundle, {kind: "interface_route"});
  expect(screen.getByText(/no VLAN-compatible path/i)).toBeTruthy();
  expect(field("Add path hop").disabled).toBe(true);
  expect((screen.getByRole("button", {name: "Create"}) as HTMLButtonElement).disabled).toBe(true);
});

it("keeps the v1 payload mode selected when converting a Service with rates", () => {
  const model = createFixtureBundle();
  const iface = model.model.interfaces[0];
  Object.assign(iface, {kind:"service", avg_mbps:2, peak_mbps:3});
  form(model, iface.id);
  change("kind","signal");
  expect((screen.getByLabelText("Payload × Rate") as HTMLInputElement).checked).toBe(true);
  expect(screen.queryByLabelText("Average & Peak")).toBeNull();
});

function speedFixture() {
  const model = createFixtureBundle();
  model.schema_version = 2;
  const signal = model.model.interfaces[0];
  Object.assign(signal, {kind:"signal", data_elements:[
    {id:"speed", name:"Speed", type:"uint", length_bits:16},
  ]});
  return {model, signal};
}

it("protects duplicate DataElements from ambiguous edits and deletions", async () => {
  const {model,signal} = speedFixture();
  signal.data_elements!.push({id:"speed", name:"Second", type:"uint", length_bits:8});
  const save = form(model,"speed");
  for (const edit of [() => change("DataElement name","First"), () => fireEvent.click(screen.getByText("Remove DataElement"))]) {
    edit();
    fireEvent.click(screen.getByText("Save Changes"));
    expect(save).not.toHaveBeenCalled();
    expect((await screen.findByRole("alert")).textContent).toContain(signal.id);
  }
});

it("requires explicit removal of DataElements before switching a Signal to Service", async () => {
  const {model,signal} = speedFixture();
  const save = form(model,signal.id);
  change("kind","service");
  fireEvent.click(screen.getByText("Save Changes"));
  expect(save).not.toHaveBeenCalled();
  expect((await screen.findByRole("alert")).textContent).toContain("DataElements");
  change("kind","signal");
  fireEvent.click(screen.getByText("Remove DataElement"));
  change("kind","service");
  await saveChanges();
  expect(save).toHaveBeenCalledWith(signal.id, expect.arrayContaining([
    {path:["data_elements"], op:"remove"},
    {path:["kind"], op:"set", value:"service"},
  ]));
});

it("removes the data_elements key when deleting the last DataElement from either form and avoids writing []", async () => {
  // 1. Deleting the sole DataElement from the DataElement inspector form emits op: "remove"
  const { model: singleModel, signal: singleSignal } = speedFixture();
  const saveSingle = form(singleModel, "speed");
  fireEvent.click(screen.getByText("Remove DataElement"));
  await saveChanges();
  expect(saveSingle).toHaveBeenCalledWith(singleSignal.id, [
    { path: ["data_elements"], op: "remove" },
  ]);
  cleanup();

  // 2. Deleting the sole DataElement from the Signal Interface form emits op: "remove"
  const { model: ifaceModel, signal: ifaceSignal } = speedFixture();
  const saveIface = form(ifaceModel, ifaceSignal.id);
  fireEvent.click(screen.getByText("Remove DataElement"));
  await saveChanges();
  expect(saveIface).toHaveBeenCalledWith(ifaceSignal.id, [
    { path: ["data_elements"], op: "remove" },
  ]);
  cleanup();

  // 3. Adding then removing a DataElement on a Signal without data_elements leaves the form clean
  const cleanModel = createFixtureBundle();
  cleanModel.schema_version = 2;
  const cleanSignal = cleanModel.model.interfaces[0];
  cleanSignal.kind = "signal";
  delete cleanSignal.data_elements;
  form(cleanModel, cleanSignal.id);
  fireEvent.click(screen.getByRole("button", { name: "Add DataElement" }));
  expect((screen.getByText("Save Changes") as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(screen.getByText("Remove DataElement"));
  expect((screen.getByText("Save Changes") as HTMLButtonElement).disabled).toBe(true);
});

it("rejects inverted v2 Signal media bandwidth and inverted DataElement min/max ranges before saving", async () => {
  // 1. v2 Signal Average & Peak rejects peak_mbps < avg_mbps
  const mediaModel = createFixtureBundle();
  mediaModel.schema_version = 2;
  const mediaSignal = mediaModel.model.interfaces[0];
  Object.assign(mediaSignal, { kind: "signal", avg_mbps: 320, peak_mbps: 450 });
  const saveMedia = form(mediaModel, mediaSignal.id);
  change("peak_mbps", "200");
  fireEvent.click(screen.getByText("Save Changes"));
  expect(saveMedia).not.toHaveBeenCalled();
  expect((await screen.findByRole("alert")).textContent).toContain("peak_mbps");
  cleanup();

  // 2. DataElement rejects min > max
  const { model, signal } = speedFixture();
  const saveElement = form(model, signal.id);
  change("Min", "100");
  change("Max", "10");
  fireEvent.click(screen.getByText("Save Changes"));
  expect(saveElement).not.toHaveBeenCalled();
  expect((await screen.findByRole("alert")).textContent).toContain("min");
});

it("warns about FRER and gPTP references before deleting Nodes, Networks, and Links without double-counting", () => {
  const bundle = createFixtureBundle();
  bundle.schema_version = 2;
  const m = bundle.model;
  m.networks[0].ethernet = {
    gptp: { domain: 1, grandmaster_node: "node-ccu" },
    vlans: [],
    queues: [],
  };
  m.nodes.push({
    ...m.nodes[1],
    id: "node-mid",
    name: "Mid Switch",
    kind: "switch",
    partitions: [],
  });
  const baseLink = m.links[0];
  m.links.push(
    {
      ...baseLink,
      id: "link-replica",
      name: "Replica Link",
      from_node: "node-ccu",
      to_node: "node-front-radar",
      network: null,
    },
    {
      ...baseLink,
      id: "link-shared-only",
      name: "Shared Point Link",
      from_node: "node-mid",
      to_node: "node-front-radar",
      network: null,
    },
  );
  m.interface_routes = [
    {
      id: "route-tsn",
      interface: m.interfaces[0].id,
      path: ["link-ccu-eth"],
      redundant_paths: [["link-replica"], ["net-eth-backbone"]],
      shared_points: ["node-ccu", "node-mid", "link-replica", "link-shared-only"],
      frer: {
        replication_node: "node-ccu",
        elimination_node: "node-front-radar",
        max_differential_delay_us: 2000,
        sequence_recovery: { algorithm: "vector", history_length: 4, reset_timeout_ms: 100 },
      },
      domain: "domain-adas",
      source_file: "allocations/tsn.yaml",
    },
  ];

  const openConfirm = (entityId: string) => {
    cleanup();
    form(bundle, entityId);
    fireEvent.click(screen.getByRole("button", { name: /^delete$/i }));
    return screen.getByTestId("delete-confirmation").textContent ?? "";
  };

  // Link referenced in redundant_paths and shared_points appears once for route-tsn
  const replicaLinkText = openConfirm("link-replica");
  expect(replicaLinkText).toContain("affects 1 referencing entity");
  expect(replicaLinkText).toContain("1 InterfaceRoute (route-tsn)");

  // Link referenced only in shared_points
  const sharedLinkText = openConfirm("link-shared-only");
  expect(sharedLinkText).toContain("affects 1 referencing entity");
  expect(sharedLinkText).toContain("1 InterfaceRoute (route-tsn)");

  // Network referenced only in redundant_paths (not primary path)
  const netText = openConfirm("net-eth-backbone");
  expect(netText).toContain("1 InterfaceRoute (route-tsn)");

  // Node referenced as grandmaster_node, replication_node, and shared_points (deduplicated)
  const gmNodeText = openConfirm("node-ccu");
  expect(gmNodeText).toContain("1 Network (net-eth-backbone)");
  expect(gmNodeText).toContain("1 InterfaceRoute (route-tsn)");

  // Node referenced as elimination_node only (not in shared_points)
  const elimNodeText = openConfirm("node-front-radar");
  expect(elimNodeText).toContain("1 InterfaceRoute (route-tsn)");

  // Node referenced in shared_points only
  const midNodeText = openConfirm("node-mid");
  expect(midNodeText).toContain("1 InterfaceRoute (route-tsn)");
});

it("enforces other consumers' FRER replica VLANs (including implicit Network taps) and blocks saving conflicting replicas", () => {
  const bundle = createFixtureBundle();
  bundle.schema_version = 2;
  const m = bundle.model;
  m.networks[0].ethernet = { vlans: [{ id: 10 }, { id: 20 }], queues: [] };
  m.nodes.push({
    ...m.nodes[1],
    id: "node-c",
    name: "Consumer C",
    kind: "ecu",
    partitions: [],
  });
  m.functions.push({
    id: "fn-consumer-c",
    name: "Consumer C Fn",
    domain: "domain-adas",
    source_file: "logical/adas.yaml",
  });
  m.interfaces[0].producer = "fn-perception";
  m.interfaces[0].consumers = ["fn-planning", "fn-consumer-c"];
  m.interfaces[0].tsn_stream = { stream_id: "cam", traffic_class: 6 };
  m.function_allocations = [
    { id: "alloc-a", function: "fn-perception", node: "node-ccu", domain: "domain-adas", source_file: "allocations/a.yaml" },
    { id: "alloc-b", function: "fn-planning", node: "node-front-radar", domain: "domain-adas", source_file: "allocations/a.yaml" },
    { id: "alloc-c", function: "fn-consumer-c", node: "node-c", domain: "domain-adas", source_file: "allocations/a.yaml" },
  ];
  const base = m.links[0];
  m.links = [
    { ...base, id: "link-b-primary", name: "B Primary", from_node: "node-ccu", to_node: "node-front-radar", network: "net-eth-backbone", ethernet: { allowed_vlans: [10, 20] } },
    { ...base, id: "link-b-replica", name: "B Replica", from_node: "node-ccu", to_node: "node-front-radar", network: "net-eth-backbone", ethernet: { allowed_vlans: [10] } },
    { ...base, id: "link-c-primary", name: "C Primary", from_node: "node-ccu", to_node: "node-c", network: "net-eth-backbone", ethernet: { allowed_vlans: [10, 20] } },
    { ...base, id: "link-c-replica-20", name: "C Replica 20", from_node: "node-ccu", to_node: "node-c", network: "net-eth-backbone", ethernet: { allowed_vlans: [20] } },
    { ...base, id: "link-c-replica-10", name: "C Replica 10", from_node: "node-ccu", to_node: "node-c", network: "net-eth-backbone", ethernet: { allowed_vlans: [10] } },
  ];
  m.interface_routes = [
    {
      id: "route-b",
      interface: m.interfaces[0].id,
      path: ["link-b-primary"],
      redundant_paths: [["link-b-replica"]],
      domain: "domain-adas",
      source_file: "allocations/a.yaml",
    },
  ];

  // 1. Create form: Consumer C replica must honor Consumer B's replica (VLAN 10 only)
  const createSave = form(bundle, { kind: "interface_route", sourceId: m.interfaces[0].id });
  fireEvent.click(screen.getByRole("button", { name: "Add Redundant Path" }));
  const replicaGroup = screen.getByRole("group", { name: "Redundant Path 2" });
  const replicaSelect = within(replicaGroup).getByLabelText("Add path hop") as HTMLSelectElement;
  expect(replicaSelect.textContent).toContain("link-c-replica-10");
  expect(replicaSelect.textContent).not.toContain("link-c-replica-20");
  // Empty replica blocks Create
  const createBtn = screen.getByRole("button", { name: "Create" }) as HTMLButtonElement;
  expect(createBtn.disabled).toBe(true);
  fireEvent.submit(createBtn.form!);
  expect(createSave).not.toHaveBeenCalled();

  // Choosing the compatible VLAN 10 replica enables Create
  fireEvent.change(replicaSelect, { target: { value: "link-c-replica-10" } });
  fireEvent.click(within(replicaGroup).getByRole("button", { name: "+ Add Hop" }));
  expect(createBtn.disabled).toBe(false);

  // 2. Edit form: saved route-c with VLAN-20 replica is blocked from saving
  cleanup();
  m.interface_routes.push({
    id: "route-c",
    interface: m.interfaces[0].id,
    path: ["link-c-primary"],
    redundant_paths: [["link-c-replica-20"]],
    domain: "domain-adas",
    source_file: "allocations/a.yaml",
  });
  const editSave = form(bundle, "route-c");
  const editReplica = screen.getByRole("group", { name: "Redundant Path 2" });
  expect(within(editReplica).getByRole("alert").textContent).toContain("same VLAN");
  // Make the form dirty via shared_points; Save Changes must stay disabled
  fireEvent.click(screen.getByRole("checkbox", { name: /node-ccu/ }));
  const saveBtn = screen.getByRole("button", { name: "Save Changes" }) as HTMLButtonElement;
  expect(saveBtn.disabled).toBe(true);
  fireEvent.submit(saveBtn.form!);
  expect(editSave).not.toHaveBeenCalled();

  // 3. Implicit Network access link in Consumer B's replica restricts Consumer C to empty VLAN intersection
  cleanup();
  m.links = [
    { ...base, id: "link-b-primary", name: "B Primary", from_node: "node-ccu", to_node: "node-front-radar", network: "net-eth-backbone", ethernet: { allowed_vlans: [10, 20] } },
    { ...base, id: "tap-a", name: "Tap A", from_node: "node-ccu", to_node: null, network: "net-eth-backbone", ethernet: { allowed_vlans: [10] } },
    { ...base, id: "tap-b", name: "Tap B", from_node: "node-front-radar", to_node: null, network: "net-eth-backbone", ethernet: { allowed_vlans: [10, 20] } },
    { ...base, id: "link-c-only-20", name: "C Only 20", from_node: "node-ccu", to_node: "node-c", network: "net-eth-backbone", ethernet: { allowed_vlans: [20] } },
  ];
  m.interface_routes = [
    {
      id: "route-b",
      interface: m.interfaces[0].id,
      path: ["link-b-primary"],
      redundant_paths: [["net-eth-backbone", "tap-b"]],
      domain: "domain-adas",
      source_file: "allocations/a.yaml",
    },
  ];
  form(bundle, { kind: "interface_route", sourceId: m.interfaces[0].id });
  expect(screen.getByText(/no VLAN-compatible path/i)).toBeTruthy();
  expect((screen.getByRole("button", { name: "Create" }) as HTMLButtonElement).disabled).toBe(true);
});

it("counts a Node once for two spare VLAN ports before Network deletion", () => {
  const bundle = createFixtureBundle();
  bundle.model.nodes[0].ports = ["spare1", "spare2"].map(id => ({
    id, technology: "ethernet", ethernet: { vlan_network: "net-eth-backbone" },
  }));
  const remove = vi.fn().mockResolvedValue(undefined);
  render(<EntityAuthoringForm model={bundle} entityId="net-eth-backbone" activePowerMode="normal"
    onPatchFields={vi.fn()} onDeleteEntity={remove} onSetPartitions={vi.fn()} onUpdatePartition={vi.fn()} />);
  const open = () => {
    fireEvent.click(screen.getByRole("button", { name: /^delete$/i }));
    return screen.getByTestId("delete-confirmation");
  };
  const confirmation = open();
  expect(confirmation.textContent).toContain("1 Node (node-ccu)");
  expect(confirmation.textContent).toContain("link-ccu-eth");
  fireEvent.click(within(confirmation).getByRole("button", { name: /cancel/i }));
  expect(remove).not.toHaveBeenCalled();
  fireEvent.click(within(open()).getByRole("button", { name: /confirm delete/i }));
  expect(remove).toHaveBeenCalledWith("net-eth-backbone");
});
