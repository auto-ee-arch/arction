import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as communicationLayout from "../src/communicationLayout";
import {
  ArctionShell,
  computeTraceabilityChain,
  getEntityTraceRole,
} from "../src/index";
import { createFixtureBundle } from "./fixtureModel";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function createTraceableBundle() {
  const model = createFixtureBundle();
  model.traceability = {
    "rail-12v": {
      entity_id: "rail-12v",
      kind: "power_rail",
      layer: "physical",
      upstream: [],
      downstream: ["ch-ccu"],
      related: ["ch-ccu"],
    },
    "ch-ccu": {
      entity_id: "ch-ccu",
      kind: "power_channel",
      layer: "physical",
      upstream: ["rail-12v"],
      downstream: ["node-ccu"],
      related: ["rail-12v", "node-ccu"],
    },
    "node-ccu": {
      entity_id: "node-ccu",
      kind: "node",
      layer: "physical",
      upstream: ["ch-ccu"],
      downstream: ["fn-perception", "fn-planning"],
      related: ["ch-ccu", "link-ccu-eth", "net-eth-backbone", "fn-perception", "fn-planning"],
    },
    "node-front-radar": {
      entity_id: "node-front-radar",
      kind: "node",
      layer: "physical",
      upstream: [],
      downstream: [],
      related: ["link-radar-canfd", "net-canfd-front"],
    },
    "net-canfd-front": {
      entity_id: "net-canfd-front",
      kind: "network",
      layer: "physical",
      upstream: [],
      downstream: ["if-objects"],
      related: ["link-radar-canfd", "node-front-radar", "if-objects"],
    },
    "link-radar-canfd": {
      entity_id: "link-radar-canfd",
      kind: "link",
      layer: "physical",
      upstream: [],
      downstream: ["if-objects"],
      related: ["node-front-radar", "net-canfd-front", "if-objects"],
    },
    "fn-perception": {
      entity_id: "fn-perception",
      kind: "logical_function",
      layer: "logical",
      upstream: ["node-ccu"],
      downstream: ["if-objects"],
      related: ["alloc-perception", "if-objects", "node-ccu"],
    },
    "if-objects": {
      entity_id: "if-objects",
      kind: "interface",
      layer: "logical",
      upstream: ["fn-perception", "link-radar-canfd", "net-canfd-front"],
      downstream: ["fn-planning"],
      related: ["fn-perception", "fn-planning", "link-radar-canfd", "net-canfd-front"],
    },
    "fn-planning": {
      entity_id: "fn-planning",
      kind: "logical_function",
      layer: "logical",
      upstream: ["if-objects", "node-ccu"],
      downstream: [],
      related: ["alloc-planning", "if-objects", "node-ccu"],
    },
  };
  return model;
}

describe("Traceability Engine, View Switcher, and Read-Only Entity Inspector", () => {
  it("computes transitive upstream/downstream chains including ComputePartitions and terminates on cycles", () => {
    const model = createTraceableBundle();

    const fnChain = computeTraceabilityChain(model, "fn-perception");
    expect(fnChain).not.toBeNull();
    expect(fnChain!.selectedId).toBe("fn-perception");
    // Upstream: part-adas-soc -> node-ccu -> ch-ccu -> rail-12v
    expect(Array.from(fnChain!.upstream).sort()).toEqual([
      "ch-ccu",
      "node-ccu",
      "part-adas-soc",
      "rail-12v",
    ]);
    // Downstream: if-objects -> fn-planning
    expect(Array.from(fnChain!.downstream).sort()).toEqual([
      "fn-planning",
      "if-objects",
    ]);
    expect(getEntityTraceRole("fn-perception", fnChain)).toBe("selected");
    expect(getEntityTraceRole("rail-12v", fnChain)).toBe("upstream");
    expect(getEntityTraceRole("fn-planning", fnChain)).toBe("downstream");
    expect(getEntityTraceRole("node-front-radar", fnChain)).toBe("dimmed");

    // ComputePartition selection traces up to parent Node/Power and down to hosted functions/interfaces
    const partChain = computeTraceabilityChain(model, "part-adas-soc");
    expect(partChain).not.toBeNull();
    expect(partChain!.upstream.has("node-ccu")).toBe(true);
    expect(partChain!.upstream.has("rail-12v")).toBe(true);
    expect(partChain!.downstream.has("fn-perception")).toBe(true);
    expect(partChain!.downstream.has("if-objects")).toBe(true);

    // Cycle resilience: artificial cycle between fn-planning -> fn-perception must terminate
    model.traceability["fn-planning"].downstream.push("fn-perception");
    model.traceability["fn-perception"].upstream.push("fn-planning");
    const cyclicChain = computeTraceabilityChain(model, "fn-perception");
    expect(cyclicChain).not.toBeNull();
    expect(cyclicChain!.upstream.has("fn-planning")).toBe(true);
    expect(cyclicChain!.downstream.has("fn-planning")).toBe(true);
    expect(getEntityTraceRole("fn-planning", cyclicChain)).toBe("both");
  });

  it("switches seamlessly across all four interactive view tabs", () => {
    const model = createTraceableBundle();
    render(<ArctionShell mode="readonly" model={model} />);

    const tablist = screen.getByRole("tablist", { name: /architecture views/i });
    const logicalTab = within(tablist).getByRole("tab", { name: "Logical Interfaces" });
    const commTab = within(tablist).getByRole("tab", { name: "Communication Topology" });
    const powerTab = within(tablist).getByRole("tab", { name: "Power Topology" });
    const allocTab = within(tablist).getByRole("tab", { name: "Allocation & Load" });

    expect(commTab.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByTestId("communication-topology-view")).toBeTruthy();

    fireEvent.click(logicalTab);
    expect(logicalTab.getAttribute("aria-selected")).toBe("true");
    expect(commTab.getAttribute("aria-selected")).toBe("false");

    fireEvent.click(powerTab);
    expect(powerTab.getAttribute("aria-selected")).toBe("true");

    fireEvent.click(allocTab);
    expect(allocTab.getAttribute("aria-selected")).toBe("true");

    fireEvent.click(commTab);
    expect(commTab.getAttribute("aria-selected")).toBe("true");
  });

  it("opens read-only Entity Inspector Drawer and highlights upstream/downstream traceability chain on canvas without re-running ELKjs", async () => {
    const model = createTraceableBundle();
    const layoutSpy = vi.spyOn(communicationLayout, "layoutCommunicationGraph");

    render(<ArctionShell mode="readonly" model={model} />);

    await waitFor(() => {
      expect(screen.getByTestId("rf-node-net-canfd-front")).toBeTruthy();
      expect(screen.getByTestId("rf-node-node-ccu")).toBeTruthy();
    });
    const layoutCallsBefore = layoutSpy.mock.calls.length;

    // Inspector is closed initially
    expect(screen.queryByTestId("entity-inspector")).toBeNull();

    // Select an Interface (if-objects) from Explorer -> highlights its upstream Network (net-canfd-front)
    // and upstream/hosting Node (node-ccu) in Communication Topology
    fireEvent.click(screen.getByRole("button", { name: /Detected Objects/i }));

    const inspector = screen.getByTestId("entity-inspector");
    expect(within(inspector).getByText("Detected Objects")).toBeTruthy();
    expect(within(inspector).getByText("if-objects")).toBeTruthy();
    expect(within(inspector).getByText("logical/adas.yaml")).toBeTruthy();
    // Strict read-only: no edit/save/delete controls inside inspector
    expect(within(inspector).queryByRole("button", { name: /save|edit|delete|add|create/i })).toBeNull();

    // Upstream & downstream chips displayed in inspector
    const upstreamSection = within(inspector).getByTestId("inspector-upstream");
    expect(within(upstreamSection).getByRole("button", { name: /net-canfd-front/i })).toBeTruthy();
    expect(within(upstreamSection).getByRole("button", { name: /fn-perception/i })).toBeTruthy();

    const downstreamSection = within(inspector).getByTestId("inspector-downstream");
    expect(within(downstreamSection).getByRole("button", { name: /fn-planning/i })).toBeTruthy();

    // Communication Topology nodes reflect upstream traceability roles synchronously (no extra ELKjs run)
    expect(screen.getByTestId("rf-node-net-canfd-front").getAttribute("data-trace-role")).toBe("upstream");
    expect(screen.getByTestId("rf-node-node-ccu").getAttribute("data-trace-role")).toBe("upstream");
    expect(screen.queryByTestId("rf-node-net-eth-backbone")).toBeNull();
    expect(layoutSpy).toHaveBeenCalledTimes(layoutCallsBefore);

    // Clicking an upstream chip navigates the inspector to that entity (and shows its problems)
    fireEvent.click(within(upstreamSection).getByRole("button", { name: /net-canfd-front/i }));
    expect(within(inspector).getByText("Front Zone CAN-FD Bus")).toBeTruthy();
    expect(within(inspector).getByText(/exceeds warning threshold/i)).toBeTruthy();
    expect(screen.getByTestId("rf-node-net-canfd-front").getAttribute("data-trace-role")).toBe("selected");

    // Closing the inspector clears selection and resets trace roles to "none"
    fireEvent.click(within(inspector).getByRole("button", { name: /close inspector/i }));
    expect(screen.queryByTestId("entity-inspector")).toBeNull();
    expect(screen.getByTestId("rf-node-net-canfd-front").getAttribute("data-trace-role")).toBe("none");
    expect(layoutSpy).toHaveBeenCalledTimes(layoutCallsBefore);
  });
});

it("traces routed VLAN and queue assignments separately from the bandwidth budget", async () => {
  const bundle = createFixtureBundle();
  bundle.model.networks[0].ethernet = {vlans:[{id:10,name:"ADAS"}], queues:[{id:6,name:"Control",vlan_id:10}]};
  bundle.budgets.network.networks["net-eth-backbone"].interfaces = ["if-objects"];
  Object.assign(bundle.model.interfaces[0], {vlan_id:10, priority:6, max_latency_ms:20});
  render(<ArctionShell model={bundle} mode="readonly" />);
  await screen.findByTestId("rf-node-net-canfd-front");
  fireEvent.click(within(screen.getByTestId("search-results")).getByText("net-eth-backbone"));
  const inspector = within(screen.getByTestId("entity-inspector"));
  expect(inspector.getByText("Bandwidth Budget")).toBeTruthy();
  const protocol = within(inspector.getByRole("region", {name:"Protocol & Timing Constraints"}));
  expect(protocol.getByText(/Queue 6.*Control/)).toBeTruthy();
  fireEvent.click(protocol.getByRole("button", {name:/if-objects.*VLAN 10.*PCP 6/}));
  expect(inspector.getByText(/20 ms/)).toBeTruthy();
});

it("shows which switch ports share each Network VLAN and resolves membership names", async () => {
  const bundle = createFixtureBundle();
  const m = bundle.model;
  m.networks[0].ethernet = {vlans:[{id:10,name:"ADAS"},{id:20,name:"Video"}],queues:[]};
  m.nodes[1].kind = "switch";
  m.nodes[1].ports = [
    {id:"p1",technology:"ethernet",ethernet:{pvid:10,tagged_vlans:[20]}},
    {id:"p2",technology:"ethernet",ethernet:{vlan_network:m.networks[0].id,pvid:10}},
  ];
  m.links[0].to_node = m.nodes[1].id;
  m.links[0].to_port = "p1";
  m.links[0].ethernet = {allowed_vlans:[10,20]};
  render(<ArctionShell model={bundle} mode="readonly" />);
  await screen.findByTestId("rf-node-net-canfd-front");
  const select = (id:string) => fireEvent.click(within(screen.getByTestId("search-results")).getByText(id));
  select("net-eth-backbone");
  const membership = within(screen.getByRole("group",{name:"VLAN 10 · ADAS"}));
  expect(membership.getByText(/node-front-radar.p2.*Untagged/)).toBeTruthy();
  fireEvent.click(membership.getByText(/node-front-radar.p1.*Untagged/));
  expect(screen.getAllByText("Untagged (PVID) · 10 · ADAS")).toHaveLength(2);
  expect(screen.getByText("Tagged · 20 · Video")).toBeTruthy();
  select("link-ccu-eth");
  expect(screen.getByText("Allowed VLANs · 10 · ADAS, 20 · Video")).toBeTruthy();
});

it("labels an inferred VLAN without requiring a declared Interface VID", async () => {
  const bundle = createFixtureBundle();
  bundle.budgets.network.routes["if-objects"] = {
    interface_id: "if-objects", kind: "inferred", vlan_id: 20,
    avg_mbps: 0, peak_mbps: 0, traversed_links: [], traversed_networks: ["net-eth-backbone"],
  };
  render(<ArctionShell model={bundle} mode="readonly" />);
  await screen.findByTestId("rf-node-net-canfd-front");
  fireEvent.click(within(screen.getByTestId("search-results")).getByText("if-objects"));
  expect(within(screen.getByTestId("entity-inspector")).getByText("Inferred VLAN 20")).toBeTruthy();
});

it("traces PDU -> DataElement -> Interface bottom-up without cycles and can exclude power-only carriers", () => {
  const model = createTraceableBundle();
  model.model.nodes.push({
    id: "node-pdu-primary",
    name: "Primary Power Distribution Unit",
    kind: "pdu",
    domain: "domain-platform",
    resolved_owner: "team-platform",
    power_draw: {},
    partitions: [],
    source_file: "physical/nodes/power.yaml",
  });
  model.traceability["node-pdu-primary"] = {
    entity_id: "node-pdu-primary",
    kind: "node",
    layer: "physical",
    upstream: ["rail-12v"],
    downstream: ["ch-ccu"],
    related: ["rail-12v", "ch-ccu"],
  };
  model.traceability["ch-ccu"].upstream = ["node-pdu-primary"];
  model.model.interfaces[0].data_elements = [
    { id: "de-obj-count", name: "Object Count", type: "uint", length_bits: 8 },
  ];
  model.model.pdus = [
    {
      id: "pdu-objects",
      name: "Objects PDU",
      length_kind: "fixed",
      length_bytes: 8,
      mappings: [{ element: "de-obj-count", start_bit: 0, byte_order: "little_endian" }],
      source_file: "communication/adas.yaml",
    },
  ];
  model.traceability["frame-objects"] = {
    entity_id: "frame-objects",
    kind: "frame",
    layer: "communication",
    upstream: ["net-canfd-front"],
    downstream: ["pdu-objects"],
    related: ["net-canfd-front", "pdu-objects"],
  };
  model.traceability["pdu-objects"] = {
    entity_id: "pdu-objects",
    kind: "pdu",
    layer: "communication",
    upstream: ["frame-objects"],
    downstream: ["if-objects"],
    related: ["frame-objects", "if-objects"],
  };
  model.traceability["net-canfd-front"].downstream.push("frame-objects");
  model.traceability["if-objects"].upstream.push("pdu-objects");

  // Bottom-up: net-canfd-front -> frame-objects -> pdu-objects -> de-obj-count -> if-objects -> fn-planning
  const pduChain = computeTraceabilityChain(model, "pdu-objects");
  expect(pduChain).not.toBeNull();
  expect(pduChain!.directUpstream).toEqual(["frame-objects"]);
  expect(Array.from(pduChain!.upstream).sort()).toEqual(["frame-objects", "net-canfd-front"]);
  expect(pduChain!.directDownstream).toEqual(["de-obj-count", "if-objects"]);
  expect(Array.from(pduChain!.downstream).sort()).toEqual([
    "de-obj-count",
    "fn-planning",
    "if-objects",
  ]);

  const elementChain = computeTraceabilityChain(model, "de-obj-count");
  expect(elementChain!.directUpstream).toEqual(["pdu-objects"]);
  expect(Array.from(elementChain!.upstream).sort()).toEqual([
    "frame-objects",
    "net-canfd-front",
    "pdu-objects",
  ]);
  expect(elementChain!.directDownstream).toEqual(["if-objects"]);
  expect(Array.from(elementChain!.downstream).sort()).toEqual(["fn-planning", "if-objects"]);

  // Interface downstream must not cycle back into DataElement or PDU
  const ifaceChain = computeTraceabilityChain(model, "if-objects");
  expect(Array.from(ifaceChain!.downstream).sort()).toEqual(["fn-planning"]);
  expect(ifaceChain!.upstream.has("node-pdu-primary")).toBe(true);

  // Communication-scoped traceability excludes power-only upstream carriers (ch-ccu, node-pdu-primary, rail-12v)
  const commChain = computeTraceabilityChain(model, "if-objects", { excludePower: true });
  expect(commChain!.upstream.has("node-ccu")).toBe(true);
  expect(commChain!.upstream.has("net-canfd-front")).toBe(true);
  expect(commChain!.upstream.has("ch-ccu")).toBe(false);
  expect(commChain!.upstream.has("node-pdu-primary")).toBe(false);
  expect(commChain!.upstream.has("rail-12v")).toBe(false);
});

it("separates direct (1-hop) from transitive traceability entries in Entity Inspector", async () => {
  const model = createTraceableBundle();
  render(<ArctionShell mode="readonly" model={model} />);
  await screen.findByTestId("rf-node-net-canfd-front");

  // Select fn-perception:
  // Direct upstream: part-adas-soc | Transitive upstream: node-ccu, ch-ccu, rail-12v
  // Direct downstream: if-objects | Transitive downstream: fn-planning
  fireEvent.click(within(screen.getByTestId("search-results")).getByText("fn-perception"));

  const inspector = screen.getByTestId("entity-inspector");
  const upDirect = within(inspector).getByTestId("inspector-upstream-direct");
  const upTransitive = within(inspector).getByTestId("inspector-upstream-transitive");
  expect(within(upTransitive).getByRole("button", { name: /node-ccu/i })).toBeTruthy();
  expect(within(upDirect).getByRole("button", { name: /part-adas-soc/i })).toBeTruthy();
  expect(within(upDirect).queryByRole("button", { name: /rail-12v/i })).toBeNull();
  expect(within(upDirect).queryByRole("button", { name: /ch-ccu/i })).toBeNull();
  expect(upTransitive.hasAttribute("open")).toBe(false);
  expect(within(upTransitive).getByText(/Transitive \(3\)/i)).toBeTruthy();
  expect(within(upTransitive).getByRole("button", { name: /rail-12v/i })).toBeTruthy();
  expect(within(upTransitive).getByRole("button", { name: /ch-ccu/i })).toBeTruthy();

  const downDirect = within(inspector).getByTestId("inspector-downstream-direct");
  const downTransitive = within(inspector).getByTestId("inspector-downstream-transitive");
  expect(within(downDirect).getByRole("button", { name: /if-objects/i })).toBeTruthy();
  expect(within(downDirect).queryByRole("button", { name: /fn-planning/i })).toBeNull();
  expect(downTransitive.hasAttribute("open")).toBe(false);
  expect(within(downTransitive).getByText(/Transitive \(1\)/i)).toBeTruthy();
  expect(within(downTransitive).getByRole("button", { name: /fn-planning/i })).toBeTruthy();

  // Select rail-12v (0 upstream) -> no upstream transitive section rendered
  fireEvent.click(within(upTransitive).getByRole("button", { name: /rail-12v/i }));
  expect(within(inspector).queryByTestId("inspector-upstream-transitive")).toBeNull();
});

it("displays ServiceBinding name on traceability chips in Entity Inspector", async () => {
  const model = createTraceableBundle();
  model.schema_version = 2;
  model.model.service_bindings = [
    {
      id: "sb-display-someip",
      name: "Display Composition SOME/IP",
      interface: "if-objects",
      protocol: "someip",
      network: "net-eth-backbone",
      vlan_id: 20,
      provider: { node: "node-ccu", ip: "10.20.0.10", l4_port: 30510, l4_protocol: "udp" },
      consumers: [{ node: "node-front-radar", ip: "10.20.0.20", l4_port: "dynamic", l4_protocol: "udp" }],
      someip: { service_id: 0x1001, instance_id: 1, major_version: 1, minor_version: 0, transport: "udp" },
      source_file: "communication/services.yaml",
      source_span: { start_line: 1, end_line: 10 },
      resolved_owner: "team-adas",
    },
  ];
  model.traceability["net-eth-backbone"] = {
    entity_id: "net-eth-backbone",
    kind: "network",
    layer: "physical",
    upstream: [],
    downstream: ["sb-display-someip"],
    related: ["sb-display-someip"],
  };
  model.traceability["sb-display-someip"] = {
    entity_id: "sb-display-someip",
    kind: "service_binding",
    layer: "physical",
    upstream: ["net-eth-backbone"],
    downstream: ["if-objects"],
    related: ["node-ccu", "node-front-radar"],
  };

  render(<ArctionShell mode="readonly" model={model} />);
  await screen.findByTestId("rf-node-net-canfd-front");
  fireEvent.click(within(screen.getByTestId("search-results")).getByText("net-eth-backbone"));

  const inspector = screen.getByTestId("entity-inspector");
  const downDirect = within(inspector).getByTestId("inspector-downstream-direct");
  expect(within(downDirect).getByText("Display Composition SOME/IP")).toBeTruthy();
});

it("replaces legacy node shortcuts with the direct partition dependency", () => {
  const bundle = createTraceableBundle();
  const fn = computeTraceabilityChain(bundle, "fn-perception")!;
  expect(fn.directUpstream).toEqual(["part-adas-soc"]);
  expect(fn.upstream.has("node-ccu")).toBe(true);
  expect(computeTraceabilityChain(bundle, "node-ccu")!.directDownstream).toEqual(["part-adas-soc"]);
});
