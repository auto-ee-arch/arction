import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as communicationLayout from "../src/communicationLayout";
import {
  ArctionShell,
  applyCommunicationHighlights,
  buildCommunicationGraph,
  communicationPathHighlight,
  computeTraceabilityChain,
  layoutCommunicationGraph,
} from "../src/index";
import { tsnOverlay } from "../src/communication/tsnOverlay";
import { createFixtureBundle } from "./fixtureModel";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Communication Topology (React Flow + ELKjs)", () => {
  it("computes deterministic ELKjs auto-layout, overlays .layout.yaml coordinates, and highlights matching Links", async () => {
    const model = createFixtureBundle();
    model.model.links[0].to_node = "node-front-radar";
    const graph = buildCommunicationGraph(model, {
      domainId: "",
      teamId: "",
    });

    const run1 = await layoutCommunicationGraph(graph, model.layouts.communication);
    const run2 = await layoutCommunicationGraph(graph, model.layouts.communication);

    expect(run1.nodes.map((n) => ({ id: n.id, position: n.position }))).toEqual(
      run2.nodes.map((n) => ({ id: n.id, position: n.position })),
    );

    // node-ccu position comes from .arction/views/communication.layout.yaml override
    const ccu = run1.nodes.find((n) => n.id === "node-ccu");
    expect(ccu).toBeDefined();
    expect(ccu?.position).toEqual({ x: 520, y: 140 });
    expect(ccu?.data.layoutSource).toBe("override");

    // Non-overridden entities get finite deterministic ELKjs auto-layout coordinates
    const canfd = run1.nodes.find((n) => n.id === "net-canfd-front");
    expect(canfd).toBeDefined();
    expect(canfd?.data.layoutSource).toBe("auto");
    expect(Number.isFinite(canfd?.position.x)).toBe(true);
    expect(Number.isFinite(canfd?.position.y)).toBe(true);
    expect(canfd?.data.status).toBe("warning");
    expect(canfd?.data.peakUtilizationPct).toBe(76.4);

    // Links connect from_node -> network/to_node with bandwidth utilization status
    const radarLink = run1.edges.find((e) => e.id === "link-radar-canfd");
    expect(radarLink).toBeDefined();
    expect(radarLink?.source).toBe("node-front-radar");
    expect(radarLink?.target).toBe("net-canfd-front");
    expect(radarLink?.data?.status).toBe("error");
    expect(radarLink?.data?.isHighlighted).toBe(false);

    // Synchronous highlighting highlights matching or selected Link edges without re-running layout
    const highlightedBySelection = applyCommunicationHighlights(run1, "", "link-radar-canfd");
    const highlightedEdge = highlightedBySelection.edges.find((e) => e.id === "link-radar-canfd");
    expect(highlightedEdge?.data?.isHighlighted).toBe(true);
    expect(highlightedEdge?.className).toBe("arction-rf-edge--highlighted");

    const highlightedBySearch = applyCommunicationHighlights(run1, "Backbone Trunk", null);
    const backboneEdge = highlightedBySearch.edges.find((e) => e.id === "link-ccu-eth");
    expect(backboneEdge?.data?.isHighlighted).toBe(true);
  });

  it("renders Nodes, Networks, zero-capacity labels, and updates highlights without re-running ELKjs", async () => {
    const model = createFixtureBundle();
    // Simulate a zero-capacity Network (max_bandwidth_mbps: 0) with traffic -> error & "n/a" (not "unbounded")
    model.budgets.network.networks["net-eth-backbone"] = {
      ...model.budgets.network.networks["net-eth-backbone"],
      peak_mbps: 5,
      max_bandwidth_mbps: 0,
      peak_utilization_pct: null,
      status: "error",
    };

    const layoutSpy = vi.spyOn(communicationLayout, "layoutCommunicationGraph");
    render(<ArctionShell mode="readonly" model={model} />);

    await waitFor(() => {
      expect(screen.getByTestId("rf-node-node-ccu")).toBeTruthy();
      expect(screen.getByTestId("rf-node-net-canfd-front")).toBeTruthy();
    });

    const initialLayoutCalls = layoutSpy.mock.calls.length;
    expect(initialLayoutCalls).toBe(1);

    const ccuNode = screen.getByTestId("rf-node-node-ccu");
    expect(ccuNode.getAttribute("data-layout-source")).toBe("override");
    expect(ccuNode.getAttribute("data-x")).toBe("520");
    expect(ccuNode.getAttribute("data-y")).toBe("140");

    const canfdNode = screen.getByTestId("rf-node-net-canfd-front");
    expect(canfdNode.getAttribute("data-status")).toBe("warning");
    expect(canfdNode.textContent).toContain("76.4%");

    // Zero-capacity network must NOT be mislabeled "unbounded"
    expect(screen.queryByTestId("rf-node-net-eth-backbone")).toBeNull();
    const ethNode = screen.getByTestId("budget-network-section")
      .querySelector('[data-entity-id="net-eth-backbone"]')!;
    expect(ethNode.getAttribute("data-status")).toBe("error");
    expect(ethNode.textContent).toContain("5000 / 0 kbps");
    expect(ethNode.textContent).toContain("n/a");
    expect(ethNode.textContent).not.toContain("unbounded");
    fireEvent.click(screen.getByTestId("network-filter-bar").querySelector('[data-network-filter-id="net-eth-backbone"]')!);
    expect(ccuNode.dataset.highlighted).toBe("true");
    expect(layoutSpy).toHaveBeenCalledTimes(initialLayoutCalls);
    fireEvent.click(screen.getByRole("button", { name: /^All \(/ }));

    // Search keystrokes update highlight synchronously WITHOUT triggering another ELK layout pass
    fireEvent.change(screen.getByRole("searchbox", { name: /search/i }), {
      target: { value: "CAN-FD" },
    });
    expect(screen.getByTestId("rf-node-net-canfd-front").getAttribute("data-highlighted")).toBe(
      "true",
    );
    expect(layoutSpy).toHaveBeenCalledTimes(initialLayoutCalls);

    // Clicking an Explorer item highlights it without triggering another ELK layout pass
    fireEvent.change(screen.getByRole("searchbox", { name: /search/i }), {
      target: { value: "" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Central Compute Unit/i }));
    expect(screen.getByTestId("rf-node-node-ccu").getAttribute("data-highlighted")).toBe("true");
    expect(layoutSpy).toHaveBeenCalledTimes(initialLayoutCalls);

    // Filter by Domain = ADAS -> retains ADAS sensor + context CAN-FD bus, hides unrelated CCU & Ethernet backbone
    fireEvent.change(screen.getByLabelText("Domain Filter"), {
      target: { value: "domain-adas" },
    });

    await waitFor(() => {
      expect(screen.getByTestId("rf-node-node-front-radar")).toBeTruthy();
      expect(screen.getByTestId("rf-node-net-canfd-front")).toBeTruthy();
      expect(screen.queryByTestId("rf-node-net-eth-backbone")).toBeNull();
    });
    expect(layoutSpy.mock.calls.length).toBeGreaterThan(initialLayoutCalls);
  });

  it("switches from a filtered bus with direct P2P links to a standalone Ethernet switch", async () => {
    const model = createFixtureBundle();
    // Upgrade model with an explicit Ethernet switch Node, switched Ethernet P2P links, a CAN-FD bus, and a direct P2P camera link
    model.model.nodes.push(
      {
        id: "node-eth-switch",
        name: "Central Ethernet Switch",
        kind: "switch",
        domain: "domain-platform",
        resolved_owner: "team-platform",
        power_draw: {},
        partitions: [],
        source_file: "physical/nodes/zones.yaml",
      },
      {
        id: "node-zcu-front",
        name: "Front Zone Controller",
        kind: "ecu",
        domain: "domain-platform",
        resolved_owner: "team-platform",
        power_draw: {},
        partitions: [],
        source_file: "physical/nodes/zones.yaml",
      },
      {
        id: "node-front-camera",
        name: "Front Camera",
        kind: "sensor",
        domain: "domain-adas",
        resolved_owner: "team-adas",
        power_draw: {},
        partitions: [],
        source_file: "physical/nodes/sensors.yaml",
      },
    );

    model.model.networks[0].topology = "switched";
    model.model.networks[1].topology = "bus";
    model.model.links = [
      {
        id: "link-ccu-sw",
        name: "CCU to Switch",
        from_node: "node-ccu",
        to_node: "node-eth-switch",
        network: "net-eth-backbone",
        max_bandwidth_mbps: 10000,
        domain: "domain-platform",
        resolved_owner: "team-platform",
        source_file: "physical/networks/backbone.yaml",
      },
      {
        id: "link-zcu-sw",
        name: "Front ZCU to Switch",
        from_node: "node-zcu-front",
        to_node: "node-eth-switch",
        network: "net-eth-backbone",
        max_bandwidth_mbps: 2500,
        domain: "domain-platform",
        resolved_owner: "team-platform",
        source_file: "physical/networks/backbone.yaml",
      },
      {
        id: "link-zcu-canfd",
        name: "Front ZCU CAN-FD Tap",
        from_node: "node-zcu-front",
        network: "net-canfd-front",
        domain: "domain-platform",
        resolved_owner: "team-platform",
        source_file: "physical/networks/can.yaml",
      },
      {
        id: "link-radar-canfd",
        name: "Front Radar CAN-FD Tap",
        from_node: "node-front-radar",
        network: "net-canfd-front",
        domain: "domain-adas",
        resolved_owner: "team-adas",
        source_file: "physical/networks/can.yaml",
      },
      {
        id: "link-camera-zcu",
        name: "Front Camera Direct P2P",
        from_node: "node-front-camera",
        to_node: "node-zcu-front",
        max_bandwidth_mbps: 1000,
        domain: "domain-adas",
        resolved_owner: "team-adas",
        source_file: "physical/networks/backbone.yaml",
      },
    ];

    // The physical switch stands alone. Its Ethernet Network is a logical grouping.
    const fullGraph = buildCommunicationGraph(model, { domainId: "", teamId: "" });
    const ethNet = fullGraph.nodes.find((n) => n.id === "net-eth-backbone");
    const switchNode = fullGraph.nodes.find((n) => n.id === "node-eth-switch");
    const canBus = fullGraph.nodes.find((n) => n.id === "net-canfd-front");

    expect(ethNet).toBeUndefined();
    expect(switchNode?.type).toBe("switchNode");
    expect(switchNode?.parentId).toBeUndefined();
    expect(switchNode?.data.connectedPortCount).toBe(2);
    expect(canBus?.type).toBe("busNetworkNode");
    expect(canBus?.data.networkTopology).toBe("bus");

    expect(fullGraph.edges.find((e) => e.id === "link-ccu-sw")?.data?.linkKind).toBe(
      "switched_p2p",
    );
    expect(fullGraph.edges.find((e) => e.id === "link-radar-canfd")?.data?.linkKind).toBe(
      "bus_tap",
    );
    expect(fullGraph.edges.find((e) => e.id === "link-camera-zcu")?.data?.linkKind).toBe(
      "direct_p2p",
    );
    // Undirected communication edges do not attach directional arrowheads
    expect(fullGraph.edges.every((e) => e.markerEnd === undefined)).toBe(true);

    // Multi-select Network filter: selecting only CAN-FD hides Ethernet backbone & switch,
    // while retaining direct P2P camera link because node-zcu-front belongs to net-canfd-front
    const canOnly = buildCommunicationGraph(
      model,
      { domainId: "", teamId: "" },
      ["net-canfd-front"],
    );
    expect(canOnly.nodes.map((n) => n.id)).toContain("net-canfd-front");
    expect(canOnly.nodes.map((n) => n.id)).toContain("node-zcu-front");
    expect(canOnly.nodes.map((n) => n.id)).toContain("node-front-radar");
    expect(canOnly.nodes.map((n) => n.id)).toContain("node-front-camera");
    expect(canOnly.nodes.map((n) => n.id)).not.toContain("net-eth-backbone");
    expect(canOnly.nodes.map((n) => n.id)).not.toContain("node-eth-switch");
    expect(canOnly.nodes.map((n) => n.id)).not.toContain("node-ccu");
    expect(canOnly.edges.map((e) => e.id)).toContain("link-camera-zcu");

    // Interactive Network filter chips in UI
    render(<ArctionShell mode="readonly" model={model} />);
    await waitFor(() => {
      expect(screen.getByTestId("rf-node-node-eth-switch")).toBeTruthy();
      expect(screen.getByTestId("rf-node-net-canfd-front")).toBeTruthy();
    });

    const filterBar = screen.getByTestId("network-filter-bar");
    const canChip = filterBar.querySelector('[data-network-filter-id="net-canfd-front"]') as HTMLButtonElement;
    fireEvent.click(canChip);

    await waitFor(() => {
      expect(screen.getByTestId("rf-node-net-canfd-front")).toBeTruthy();
      expect(screen.getByTestId("rf-node-node-front-camera")).toBeTruthy();
      expect(screen.queryByTestId("rf-node-net-eth-backbone")).toBeNull();
      expect(screen.queryByTestId("rf-node-node-eth-switch")).toBeNull();
    });

    // Highlighting Ethernet clears the bus filter and restores the physical switch.
    const ethChip = filterBar.querySelector('[data-network-filter-id="net-eth-backbone"]') as HTMLButtonElement;
    fireEvent.click(ethChip);
    await waitFor(() => {
      expect(screen.queryByTestId("rf-node-net-eth-backbone")).toBeNull();
      expect(screen.getByTestId("rf-node-node-eth-switch")).toBeTruthy();
    });
  });

  it("nests an integrated switch (parent_node) inside its host Node with multi-rate ports, spare ports, and horizontal bus rail taps", async () => {
    const model = createFixtureBundle();
    model.model.nodes[0].ports = [
      {
        id: "eth0",
        name: "ETH0",
        technology: "ethernet",
        phy: "10GBASE-KR",
        max_bandwidth_mbps: 10000,
      },
    ];
    model.model.nodes.push(
      {
        id: "node-eth-switch",
        name: "Integrated TSN Switch",
        kind: "switch",
        parent_node: "node-ccu",
        domain: "domain-platform",
        resolved_owner: "team-platform",
        power_draw: {},
        partitions: [],
        ports: [
          { id: "p0", name: "HOST", technology: "ethernet", phy: "10GBASE-KR", max_bandwidth_mbps: 10000 },
          { id: "p1", name: "P1", technology: "ethernet", phy: "1000BASE-T1", max_bandwidth_mbps: 1000 },
          { id: "p2", name: "P2", technology: "ethernet", phy: "100BASE-T1", max_bandwidth_mbps: 100 },
          { id: "p3", name: "P3", technology: "ethernet", phy: "100BASE-TX", max_bandwidth_mbps: 100 },
        ],
        source_file: "physical/nodes/central-compute.yaml",
      },
      {
        id: "node-zcu-front",
        name: "Front Zone Controller",
        kind: "ecu",
        domain: "domain-platform",
        resolved_owner: "team-platform",
        power_draw: {},
        partitions: [],
        ports: [
          { id: "eth0", name: "ETH0", technology: "ethernet", phy: "1000BASE-T1", max_bandwidth_mbps: 1000 },
          { id: "can0", name: "CAN0", technology: "can_fd", max_bandwidth_mbps: 5 },
        ],
        source_file: "physical/nodes/zones.yaml",
      },
    );
    model.model.networks[0].topology = "switched";
    model.model.networks[1].topology = "bus";
    model.model.links = [
      {
        id: "link-ccu-sw",
        name: "CCU Internal Uplink",
        from_node: "node-ccu",
        from_port: "eth0",
        to_node: "node-eth-switch",
        to_port: "p0",
        network: "net-eth-backbone",
        max_bandwidth_mbps: 10000,
        domain: "domain-platform",
        resolved_owner: "team-platform",
        source_file: "physical/networks/backbone.yaml",
      },
      {
        id: "link-zcu-sw",
        name: "ZCU to Switch",
        from_node: "node-zcu-front",
        from_port: "eth0",
        to_node: "node-eth-switch",
        to_port: "p1",
        network: "net-eth-backbone",
        max_bandwidth_mbps: 1000,
        domain: "domain-platform",
        resolved_owner: "team-platform",
        source_file: "physical/networks/backbone.yaml",
      },
      {
        id: "link-zcu-can",
        name: "ZCU CAN Tap",
        from_node: "node-zcu-front",
        from_port: "can0",
        network: "net-canfd-front",
        domain: "domain-platform",
        resolved_owner: "team-platform",
        source_file: "physical/networks/can.yaml",
      },
      {
        id: "link-radar-can",
        name: "Radar CAN Tap",
        from_node: "node-front-radar",
        network: "net-canfd-front",
        domain: "domain-adas",
        resolved_owner: "team-adas",
        source_file: "physical/networks/can.yaml",
      },
    ];

    const graph = buildCommunicationGraph(model, { domainId: "", teamId: "" });
    const laidOut = await layoutCommunicationGraph(graph, null);

    const ccuNode = laidOut.nodes.find((n) => n.id === "node-ccu");
    const swNode = laidOut.nodes.find((n) => n.id === "node-eth-switch");
    const busNode = laidOut.nodes.find((n) => n.id === "net-canfd-front");
    const radarNode = laidOut.nodes.find((n) => n.id === "node-front-radar");

    expect(ccuNode?.type).toBe("integratedHostContainer");
    expect(swNode?.type).toBe("switchNode");
    expect(swNode?.parentId).toBe("node-ccu");
    expect(swNode?.data.ports?.map((p) => p.phy)).toEqual([
      "10GBASE-KR",
      "1000BASE-T1",
      "100BASE-T1",
      "100BASE-TX",
    ]);
    expect(swNode?.data.ports?.find((p) => p.id === "p3")?.isSpare).toBe(true);

    // Link-inferred fallback port synthesized for node-front-radar which omitted `ports`
    expect(radarNode?.data.ports?.length).toBe(1);
    expect(radarNode?.data.ports?.[0].label).toBe("CAN0");

    // Horizontal bus rail creates dedicated top/bottom tap anchors for each bus link
    expect(busNode?.data.busTapAnchors?.length).toBe(2);
    expect(typeof ccuNode?.data.hostPortTop).toBe("number");
    expect(laidOut.edges.every((e) => (e.data?.routePoints?.length ?? 0) >= 2)).toBe(true);

    render(<ArctionShell mode="readonly" model={model} />);
    await waitFor(() => {
      expect(screen.getByTestId("rf-node-node-eth-switch")).toBeTruthy();
    });
    const swEl = screen.getByTestId("rf-node-node-eth-switch");
    expect(swEl.getAttribute("data-parent-id")).toBe("node-ccu");
    expect(swEl.textContent).toContain("1000BASE-T1");
    expect(swEl.textContent).toContain("100BASE-T1");
    expect(swEl.textContent).toContain("100BASE-TX");

    // Verify hosted switched network budget warning propagates to the integrated switch card status
    model.budgets.network.networks["net-eth-backbone"].status = "warning";
    const warnGraph = buildCommunicationGraph(model, { domainId: "", teamId: "" });
    const warnSw = warnGraph.nodes.find((n) => n.id === "node-eth-switch");
    expect(warnSw?.data.hostedNetworkStatus).toBe("warning");
    expect(warnSw?.data.status).toBe("warning");
  });

  it("renders labeled PortChip badges for IntegratedHostContainer externalSidePorts without mutating graphInput in place", async () => {
    const model = createFixtureBundle();
    model.model.nodes[0].ports = [
      {
        id: "eth0",
        name: "HOST-ETH",
        technology: "ethernet",
        phy: "10GBASE-KR",
        max_bandwidth_mbps: 10000,
      },
      {
        id: "cam0",
        name: "CAM0",
        technology: "ethernet",
        phy: "1000BASE-T1",
        max_bandwidth_mbps: 1000,
      },
      {
        id: "diag0",
        name: "DIAG0",
        technology: "ethernet",
        phy: "100BASE-TX",
        max_bandwidth_mbps: 100,
      },
    ];
    model.model.nodes.push(
      {
        id: "node-eth-switch",
        name: "Integrated TSN Switch",
        kind: "switch",
        parent_node: "node-ccu",
        domain: "domain-platform",
        resolved_owner: "team-platform",
        power_draw: {},
        partitions: [],
        ports: [
          { id: "p0", name: "HOST", technology: "ethernet", phy: "10GBASE-KR", max_bandwidth_mbps: 10000 },
          { id: "p1", name: "P1", technology: "ethernet", phy: "1000BASE-T1", max_bandwidth_mbps: 1000 },
        ],
        source_file: "physical/nodes/central-compute.yaml",
      },
      {
        id: "node-ext-cam",
        name: "Direct Camera",
        kind: "sensor",
        domain: "domain-adas",
        resolved_owner: "team-adas",
        power_draw: {},
        partitions: [],
        ports: [
          { id: "eth0", name: "ETH0", technology: "ethernet", phy: "1000BASE-T1", max_bandwidth_mbps: 1000 },
        ],
        source_file: "physical/nodes/sensors.yaml",
      },
    );
    model.model.networks[0].topology = "switched";
    model.model.links = [
      {
        id: "link-ccu-sw",
        name: "CCU Internal Uplink",
        from_node: "node-ccu",
        from_port: "eth0",
        to_node: "node-eth-switch",
        to_port: "p0",
        network: "net-eth-backbone",
        max_bandwidth_mbps: 10000,
        domain: "domain-platform",
        resolved_owner: "team-platform",
        source_file: "physical/networks/backbone.yaml",
      },
      {
        id: "link-ccu-cam",
        name: "Direct Camera Link",
        from_node: "node-ccu",
        from_port: "cam0",
        to_node: "node-ext-cam",
        to_port: "eth0",
        max_bandwidth_mbps: 1000,
        domain: "domain-adas",
        resolved_owner: "team-adas",
        source_file: "physical/networks/backbone.yaml",
      },
    ];

    const graph = buildCommunicationGraph(model, { domainId: "", teamId: "" });
    const ccuInput = graph.nodes.find((n) => n.id === "node-ccu")!;
    const snapshotBefore = structuredClone(ccuInput.data.externalSidePorts);

    await layoutCommunicationGraph(graph, null);
    // graphInput externalSidePorts must NOT be mutated in place
    expect(ccuInput.data.externalSidePorts).toEqual(snapshotBefore);

    render(<ArctionShell mode="readonly" model={model} />);
    await waitFor(() => {
      expect(screen.getByTestId("rf-node-node-ccu")).toBeTruthy();
    });
    const ccuEl = screen.getByTestId("rf-node-node-ccu");
    const camChip = ccuEl.querySelector('.arction-port-chip[data-port-id="cam0"]');
    const diagChip = ccuEl.querySelector('.arction-port-chip[data-port-id="diag0"]');
    expect(camChip).not.toBeNull();
    expect(camChip?.textContent).toContain("CAM0");
    expect(camChip?.textContent).toContain("1000BASE-T1");
    expect(diagChip).not.toBeNull();
    expect(diagChip?.textContent).toContain("DIAG0");
    expect(diagChip?.textContent).toContain("100BASE-TX");
    expect(diagChip?.getAttribute("data-port-spare")).toBe("true");
  });

  it("lays out disconnected P2P components in separate non-overlapping columns instead of collapsing onto column 1", async () => {
    const model = createFixtureBundle();
    model.model.nodes = [
      {
        id: "node-hub",
        name: "Primary Switch",
        kind: "switch",
        domain: "domain-platform",
        resolved_owner: "team-platform",
        power_draw: {},
        partitions: [],
        source_file: "physical/nodes/nodes.yaml",
      },
      {
        id: "node-left",
        name: "Left ECU",
        kind: "ecu",
        domain: "domain-platform",
        resolved_owner: "team-platform",
        power_draw: {},
        partitions: [],
        source_file: "physical/nodes/nodes.yaml",
      },
      {
        id: "node-right",
        name: "Right ECU",
        kind: "ecu",
        domain: "domain-platform",
        resolved_owner: "team-platform",
        power_draw: {},
        partitions: [],
        source_file: "physical/nodes/nodes.yaml",
      },
      {
        id: "node-iso-a",
        name: "Isolated Camera",
        kind: "sensor",
        domain: "domain-adas",
        resolved_owner: "team-adas",
        power_draw: {},
        partitions: [],
        source_file: "physical/nodes/nodes.yaml",
      },
      {
        id: "node-iso-b",
        name: "Isolated Logger",
        kind: "ecu",
        domain: "domain-adas",
        resolved_owner: "team-adas",
        power_draw: {},
        partitions: [],
        source_file: "physical/nodes/nodes.yaml",
      },
    ];
    model.model.networks = [];
    model.model.links = [
      {
        id: "link-hub-left",
        name: "Hub to Left",
        from_node: "node-hub",
        to_node: "node-left",
        max_bandwidth_mbps: 1000,
        domain: "domain-platform",
        resolved_owner: "team-platform",
        source_file: "physical/networks/p2p.yaml",
      },
      {
        id: "link-hub-right",
        name: "Hub to Right",
        from_node: "node-hub",
        to_node: "node-right",
        max_bandwidth_mbps: 1000,
        domain: "domain-platform",
        resolved_owner: "team-platform",
        source_file: "physical/networks/p2p.yaml",
      },
      {
        id: "link-iso-ab",
        name: "Isolated P2P Link",
        from_node: "node-iso-a",
        to_node: "node-iso-b",
        max_bandwidth_mbps: 1000,
        domain: "domain-adas",
        resolved_owner: "team-adas",
        source_file: "physical/networks/p2p.yaml",
      },
    ];

    const graph = buildCommunicationGraph(model, { domainId: "", teamId: "" });
    const laidOut = await layoutCommunicationGraph(graph, null);

    const byId = new Map(laidOut.nodes.map((n) => [n.id, n]));
    const rightColX = byId.get("node-right")!.position.x;
    const isoA = byId.get("node-iso-a")!;
    const isoB = byId.get("node-iso-b")!;

    // Disconnected P2P component must NOT collapse onto column 1 (node-right's column)
    expect(isoA.position.x).not.toBe(rightColX);
    expect(isoB.position.x).not.toBe(rightColX);
    // Connected peers in the disconnected component sit in distinct columns so their P2P link crosses cleanly
    expect(Math.abs(isoA.position.x - isoB.position.x)).toBeGreaterThan(200);

    // No top-level node boxes overlap
    const rects = laidOut.nodes.map((n) => ({
      id: n.id,
      x1: n.position.x,
      y1: n.position.y,
      x2: n.position.x + (n.width ?? n.data.estimatedWidth),
      y2: n.position.y + (n.height ?? n.data.estimatedHeight),
    }));
    for (let i = 0; i < rects.length; i += 1) {
      for (let j = i + 1; j < rects.length; j += 1) {
        const a = rects[i];
        const b = rects[j];
        const overlaps = a.x1 < b.x2 && a.x2 > b.x1 && a.y1 < b.y2 && a.y2 > b.y1;
        expect(overlaps, `${a.id} overlaps ${b.id}`).toBe(false);
      }
    }
  });
});

function vehicle() {
  const bundle = createFixtureBundle();
  bundle.layouts = {};
  const m = bundle.model;
  m.nodes = Array.from({length:35}, (_,i) => ({...m.nodes[1], id:"hw-"+i, name:"Device "+i}));
  m.networks = Array.from({length:10}, (_,i) => ({...m.networks[1], id:"bus-"+i, name:"Chassis "+i}));
  m.links = m.nodes.slice(1).map((node,i) => ({
    ...m.links[1],id:"tap-"+i, from_node:node.id, network:"bus-"+(i%10)
  }));
  m.networks.forEach((net,i) => m.links.push({...m.links[1],id:"bridge-"+i, from_node:"hw-0", network:net.id}));
  return bundle;
}

it("lays out 35 devices on 10 bridged buses as non-overlapping rows and columns", async () => {
  const layout = await layoutCommunicationGraph(buildCommunicationGraph(vehicle(), {domainId:"",teamId:""}));
  const buses = layout.nodes.filter(n => n.id.startsWith("bus-"));
  expect(buses).toHaveLength(10);
  expect(new Set(buses.map(b => b.position.x)).size).toBeGreaterThan(1);
  expect(new Set(buses.map(b => b.position.y)).size).toBeGreaterThan(1);
  for (const [i,a] of layout.nodes.entries()) for (const b of layout.nodes.slice(i+1)) {
    expect(a.position.x + a.data.estimatedWidth <= b.position.x ||
      b.position.x + b.data.estimatedWidth <= a.position.x ||
      a.position.y + a.data.estimatedHeight <= b.position.y ||
      b.position.y + b.data.estimatedHeight <= a.position.y, a.id + " overlaps " + b.id).toBe(true);
  }
});

it("drills into a collapsed branch and restores the vehicle overview with MiniMap", async () => {
  render(<ArctionShell model={vehicle()} mode="readonly" />);
  const bus = await screen.findByTestId("rf-node-bus-0");
  expect(bus.textContent).toContain("5 nodes");
  expect(screen.queryByTestId("rf-node-hw-1")).toBeNull();
  expect(document.querySelector(".react-flow__minimap")).toBeTruthy();
  fireEvent.click(screen.getByRole("button",{name:"Expand Chassis 0"}));
  await screen.findByTestId("rf-node-hw-1");
  expect(screen.queryByTestId("rf-node-hw-2")).toBeNull();
  fireEvent.click(screen.getByRole("button",{name:"Collapse Chassis 0"}));
  await waitFor(() => expect(screen.queryByTestId("rf-node-hw-1")).toBeNull());
  fireEvent.click(screen.getByTestId("rf-node-bus-0"));
  fireEvent.click(screen.getByRole("button",{name:"Focus"}));
  expect(screen.getByRole("button",{name:"Focus"}).getAttribute("aria-pressed")).toBe("true");
  await screen.findByTestId("rf-node-hw-1");
  fireEvent.click(screen.getByRole("button",{name:"Back to Overview"}));
  await waitFor(() => expect(screen.queryByTestId("rf-node-hw-1")).toBeNull());
});

it("keeps LIN precision on compact canvas labels", () => {
  const bundle = createFixtureBundle();
  bundle.budgets.network.links["link-radar-canfd"].max_bandwidth_mbps = 0.0192;
  bundle.model.links[1].max_bandwidth_mbps = 0.0192;
  const graph = buildCommunicationGraph(bundle, {domainId:"",teamId:""});
  expect(graph.edges.find(e => e.id === "link-radar-canfd")?.label).toContain("19.2 kbps");
});

it("never creates a canvas endpoint for an Ethernet catalog or a one-ended Ethernet attachment", () => {
  const bundle = createFixtureBundle();
  bundle.model.networks.push({...bundle.model.networks[0], id:"empty-eth", topology:"point_to_point"});
  const graph = buildCommunicationGraph(bundle, {domainId:"",teamId:""});
  expect(graph.nodes.filter(n => n.data.role === "network").map(n => n.id)).toEqual(["net-canfd-front"]);
  expect(graph.edges.map(e => e.id)).toEqual(["link-radar-canfd"]);
  expect(graph.nodes.find(n => n.id === "node-ccu")?.data.ports?.length).toBe(1);
});

function switchedVehicle() {
  const bundle = createFixtureBundle();
  const m = bundle.model;
  m.networks[0].ethernet = {vlans:[{id:10,name:"ADAS"},{id:20,name:"Video"}], queues:[]};
  m.networks.push({...m.networks[0], id:"other-eth", name:"Other backbone"});
  m.nodes[0].ports = [{id:"host",technology:"ethernet",ethernet:{pvid:10,tagged_vlans:[20]}}];
  m.nodes.push({...m.nodes[1], id:"sw", name:"Cabin switch", kind:"switch", ports:[
    {id:"p0",technology:"ethernet",ethernet:{pvid:10,tagged_vlans:[20]}},
    {id:"p1",technology:"ethernet",ethernet:{pvid:10}},
    {id:"p2",technology:"ethernet",ethernet:{vlan_network:"net-eth-backbone",pvid:20}},
    {id:"p3",technology:"ethernet",ethernet:{vlan_network:"other-eth",pvid:10}},
  ]});
  Object.assign(m.links[0], {from_port:"host", to_node:"sw", to_port:"p0"});
  m.links.push({...m.links[0], id:"radar", from_node:"node-front-radar", from_port:null, to_port:"p1"});
  return bundle;
}

it("highlights Ethernet members from the toolbar without hiding other wiring or moving the switch", async () => {
  render(<ArctionShell model={switchedVehicle()} mode="readonly" />);
  const sw = await screen.findByTestId("rf-node-sw");
  const chip = screen.getByTestId("network-filter-bar").querySelector('[data-network-filter-id="net-eth-backbone"]')!;
  const port = (id:string) => sw.querySelector('[data-port-id="'+id+'"]') as HTMLElement;
  fireEvent.click(chip);
  expect(screen.getByTestId("entity-inspector").dataset.entityId).toBe("net-eth-backbone");
  expect(screen.getByTestId("rf-node-net-canfd-front").dataset.traceRole).toBe("dimmed");
  expect(screen.getByTestId("rf-node-sw")).toBe(sw);
  expect(sw.dataset.highlighted).toBe("true");
  expect(port("p0").dataset.highlighted).toBe("true");
  expect(port("p2").dataset.highlighted).toBe("true");
  expect(port("p3").dataset.highlighted).toBe("false");
  fireEvent.click(screen.getByRole("button",{name:/^All \(/}));
  expect(sw.dataset.highlighted).toBe("false");
  expect(port("p0").dataset.highlighted).toBeUndefined();
});

it("scopes VLAN highlighting to the selected Network, including trunks and provisioned spare ports", async () => {
  render(<ArctionShell model={switchedVehicle()} mode="readonly" />);
  const sw = await screen.findByTestId("rf-node-sw");
  const radar = screen.getByTestId("rf-node-node-front-radar");
  const port = (id:string) => (sw.querySelector('[data-port-id="'+id+'"]') as HTMLElement).dataset.highlighted;
  const select = (vid:string) => fireEvent.change(screen.getByLabelText("VLAN"),{target:{value:vid}});
  fireEvent.click(screen.getByTestId("search-results").querySelector('[data-entity-id="net-eth-backbone"] button')!);
  expect(screen.getByRole("option",{name:"20 · Video"})).toBeTruthy();
  select("20");
  expect([port("p0"),port("p1"),port("p2"),port("p3")]).toEqual(["true","false","true","false"]);
  expect(radar.dataset.traceRole).toBe("dimmed");
  expect(screen.getByText("2 devices · 3 ports · 1 Link")).toBeTruthy();
  select("10");
  expect([port("p0"),port("p1"),port("p2"),port("p3")]).toEqual(["true","true","false","false"]);
  expect(radar.dataset.highlighted).toBe("true");
  fireEvent.click(screen.getByTestId("network-filter-bar").querySelector('[data-network-filter-id="other-eth"]')!);
  expect((screen.getByLabelText("VLAN") as HTMLSelectElement).value).toBe("");
  select("10");
  expect([port("p0"),port("p1"),port("p2"),port("p3")]).toEqual(["false","false","false","true"]);
  fireEvent.click(screen.getByRole("button",{name:"Back to Overview"}));
  expect(screen.queryByLabelText("VLAN")).toBeNull();
  expect(radar.dataset.traceRole).toBe("none");
});

it("keeps a device with a provisioned Ethernet port visible when its CAN branch is folded", async () => {
  const bundle = vehicle();
  bundle.model.networks.push(switchedVehicle().model.networks[0]);
  bundle.model.nodes[1].ports = [
    { id: "spare", technology: "ethernet", ethernet: { vlan_network: "net-eth-backbone", pvid: 20 } },
  ];
  render(<ArctionShell model={bundle} mode="readonly" />);
  await screen.findByTestId("rf-node-bus-0");
  fireEvent.click(screen.getByTestId("network-filter-bar").querySelector('[data-network-filter-id="net-eth-backbone"]')!);
  fireEvent.change(screen.getByLabelText("VLAN"), { target: { value: "20" } });
  expect(screen.getByText("1 device · 1 port · 0 Links")).toBeTruthy();
  expect(screen.getByTestId("rf-node-hw-1").dataset.highlighted).toBe("true");
  expect(screen.queryByTestId("rf-node-hw-11")).toBeNull();
});

it("keeps configured members on blocked Links and disables Focus for an unused VID", async () => {
  const bundle = switchedVehicle();
  bundle.model.networks[0].ethernet!.vlans.push({ id: 30, name: "Unused" });
  bundle.model.links[0].ethernet = { allowed_vlans: [] };
  bundle.model.links.find(link => link.id === "radar")!.ethernet = { allowed_vlans: [20] };
  render(<ArctionShell model={bundle} mode="readonly" />);
  await screen.findByTestId("rf-node-sw");
  fireEvent.click(screen.getByTestId("network-filter-bar").querySelector('[data-network-filter-id="net-eth-backbone"]')!);
  const vlan = screen.getByLabelText("VLAN");
  fireEvent.change(vlan, { target: { value: "10" } });
  expect(screen.getByText("2 devices · 3 ports · 0 Links")).toBeTruthy();
  expect(screen.getByTestId("rf-node-node-front-radar").dataset.traceRole).toBe("dimmed");
  fireEvent.change(vlan, { target: { value: "30" } });
  expect(screen.getByText("0 devices · 0 ports · 0 Links")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Focus" }).hasAttribute("disabled")).toBe(true);
});

it("does not borrow a reserved port on another Network for a Link with no port binding", async () => {
  const bundle = switchedVehicle();
  bundle.model.nodes[1].ports = [
    { id: "reserved", technology: "ethernet", ethernet: { vlan_network: "other-eth", pvid: 10 } },
  ];
  render(<ArctionShell model={bundle} mode="readonly" />);
  const radar = await screen.findByTestId("rf-node-node-front-radar");
  fireEvent.click(screen.getByTestId("network-filter-bar").querySelector('[data-network-filter-id="net-eth-backbone"]')!);
  fireEvent.change(screen.getByLabelText("VLAN"), { target: { value: "10" } });
  const reserved = radar.querySelector('[data-port-id="reserved"]')!;
  expect(reserved.getAttribute("data-highlighted")).toBe("false");
  expect(reserved.getAttribute("data-port-spare")).toBe("true");
  expect(radar.querySelectorAll('.arction-port-chip[data-highlighted="true"]')).toHaveLength(1);
});

it("highlights both member ports but excludes a Link with mismatched VLAN tagging", async () => {
  const bundle = switchedVehicle();
  bundle.model.nodes[0].ports![0].ethernet = { pvid: 20 };
  render(<ArctionShell model={bundle} mode="readonly" />);
  await screen.findByTestId("rf-node-sw");
  fireEvent.click(screen.getByTestId("network-filter-bar").querySelector('[data-network-filter-id="net-eth-backbone"]')!);
  fireEvent.change(screen.getByLabelText("VLAN"), { target: { value: "20" } });
  expect(screen.getByText("2 devices · 3 ports · 0 Links")).toBeTruthy();
});

it("shows only linked PDUs by default and lets the viewer reveal the others", async () => {
  const model = createFixtureBundle();
  model.model.nodes.push(
    ...["main", "backup"].map(id => ({
      ...model.model.nodes[1], id, name: id + " PDU", kind: "pdu" as const,
    })),
  );
  model.model.links.push({ ...model.model.links[1], id: "tap-main", from_node: "main" });
  render(<ArctionShell mode="readonly" model={model} />);
  await screen.findByTestId("rf-node-main");
  expect(screen.queryByTestId("rf-node-backup")).toBeNull();
  const toggle = screen.getByRole("checkbox", { name: "Show unconnected nodes (1)" });
  fireEvent.click(toggle);
  await screen.findByTestId("rf-node-backup");
  fireEvent.click(toggle);
  await waitFor(() => expect(screen.queryByTestId("rf-node-backup")).toBeNull());
});

it("can reveal a spare node while filtering to the bus it will join", async () => {
  const bundle = switchedVehicle();
  bundle.model.nodes.push({ ...bundle.model.nodes[1], id: "spare", name: "Spare ECU" });
  render(<ArctionShell model={bundle} mode="desktop" />);
  await screen.findByTestId("rf-node-sw");
  fireEvent.click(screen.getByTestId("network-filter-bar").querySelector('[data-network-filter-id="net-canfd-front"]')!);
  await waitFor(() => expect(screen.queryByTestId("rf-node-sw")).toBeNull());
  fireEvent.click(screen.getByRole("checkbox", { name: "Show unconnected nodes (1)" }));
  await screen.findByTestId("rf-node-spare");
  expect(screen.getByTestId("rf-node-net-canfd-front")).toBeTruthy();
  expect(screen.queryByTestId("rf-node-sw")).toBeNull();
});

it("temporarily reveals an unwired VLAN member when inspecting its Ethernet network", async () => {
  const bundle = switchedVehicle();
  bundle.model.nodes.push({
    ...bundle.model.nodes[1], id: "standby", name: "Standby ECU",
    ports: [{ id: "nic", technology: "ethernet", ethernet: { vlan_network: "other-eth", pvid: 10 } }],
  });
  render(<ArctionShell model={bundle} mode="readonly" />);
  await screen.findByTestId("rf-node-sw");
  expect(screen.queryByTestId("rf-node-standby")).toBeNull();
  fireEvent.click(screen.getByTestId("network-filter-bar").querySelector('[data-network-filter-id="other-eth"]')!);
  const standby = await screen.findByTestId("rf-node-standby");
  expect(standby.dataset.highlighted).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: /^All \(/ }));
  await waitFor(() => expect(screen.queryByTestId("rf-node-standby")).toBeNull());
});

function multiSegmentCommVehicle() {
  const bundle = createFixtureBundle();
  bundle.schema_version = 2;
  bundle.model.networks = [
    {
      id: "net-eth-backbone",
      name: "Ethernet Backbone",
      technology: "automotive_ethernet_10g",
      topology: "switched",
      ethernet: { vlans: [{ id: 10, name: "ADAS", subnet: "10.10.0.0/24" }], queues: [] },
      max_bandwidth_mbps: 10000,
      domain: "domain-platform",
      resolved_owner: "team-platform",
      source_file: "physical/networks/backbone.yaml",
    },
    {
      id: "net-canfd-front",
      name: "Front Zone CAN-FD Bus",
      technology: "can_fd",
      topology: "bus",
      max_bandwidth_mbps: 5,
      domain: "domain-platform",
      resolved_owner: "team-platform",
      source_file: "physical/networks/can.yaml",
    },
    {
      id: "net-lin-latch",
      name: "Tailgate LIN",
      technology: "lin",
      topology: "bus",
      max_bandwidth_mbps: 0.0192,
      domain: "domain-body",
      resolved_owner: "team-body",
      source_file: "physical/networks/lin.yaml",
    },
  ];
  bundle.model.nodes = [
    {
      id: "node-ccu",
      name: "Central Compute Unit",
      kind: "ecu",
      domain: "domain-platform",
      resolved_owner: "team-platform",
      power_draw: {},
      partitions: [],
      ports: [{ id: "eth0", technology: "ethernet", ethernet: { pvid: 10 } }],
      source_file: "physical/nodes/ccu.yaml",
    },
    {
      id: "node-eth-switch",
      name: "Central Ethernet Switch",
      kind: "switch",
      domain: "domain-platform",
      resolved_owner: "team-platform",
      power_draw: {},
      partitions: [],
      ports: [
        { id: "p0", technology: "ethernet", ethernet: { pvid: 10 } },
        { id: "p1", technology: "ethernet", ethernet: { pvid: 10 } },
        { id: "p2", technology: "ethernet", ethernet: { pvid: 10 } },
      ],
      source_file: "physical/nodes/switch.yaml",
    },
    {
      id: "node-zcu-front",
      name: "Front ZCU",
      kind: "ecu",
      domain: "domain-platform",
      resolved_owner: "team-platform",
      power_draw: {},
      partitions: [],
      ports: [
        { id: "eth0", technology: "ethernet", ethernet: { pvid: 10 } },
        { id: "can0", technology: "can_fd" },
      ],
      source_file: "physical/nodes/zcu.yaml",
    },
    {
      id: "node-front-radar",
      name: "Front Radar",
      kind: "sensor",
      domain: "domain-adas",
      resolved_owner: "team-adas",
      power_draw: {},
      partitions: [],
      source_file: "physical/nodes/sensors.yaml",
    },
    {
      id: "node-front-lighting",
      name: "Front Lighting",
      kind: "actuator",
      domain: "domain-body",
      resolved_owner: "team-body",
      power_draw: {},
      partitions: [],
      source_file: "physical/nodes/actuators.yaml",
    },
    {
      id: "node-ivi-display",
      name: "Cockpit Display",
      kind: "ecu",
      domain: "domain-cockpit",
      resolved_owner: "team-cockpit",
      power_draw: {},
      partitions: [],
      source_file: "physical/nodes/cockpit.yaml",
    },
    {
      id: "node-rear-body",
      name: "Rear Body Module",
      kind: "ecu",
      domain: "domain-body",
      resolved_owner: "team-body",
      power_draw: {},
      partitions: [],
      source_file: "physical/nodes/body.yaml",
    },
    {
      id: "node-latch",
      name: "Tailgate Latch",
      kind: "actuator",
      domain: "domain-body",
      resolved_owner: "team-body",
      power_draw: {},
      partitions: [],
      source_file: "physical/nodes/body.yaml",
    },
    {
      id: "node-pdu-primary",
      name: "Primary Power PDU",
      kind: "pdu",
      domain: "domain-platform",
      resolved_owner: "team-platform",
      power_draw: {},
      partitions: [],
      source_file: "physical/nodes/power.yaml",
    },
  ];
  bundle.model.links = [
    {
      id: "link-ccu-eth",
      name: "CCU Eth",
      from_node: "node-ccu",
      from_port: "eth0",
      to_node: "node-eth-switch",
      to_port: "p0",
      network: "net-eth-backbone",
      max_bandwidth_mbps: 10000,
      source_file: "physical/networks/backbone.yaml",
    },
    {
      id: "link-zcu-eth",
      name: "ZCU Eth",
      from_node: "node-zcu-front",
      from_port: "eth0",
      to_node: "node-eth-switch",
      to_port: "p1",
      network: "net-eth-backbone",
      max_bandwidth_mbps: 2500,
      source_file: "physical/networks/backbone.yaml",
    },
    {
      id: "link-ivi-eth",
      name: "IVI Eth",
      from_node: "node-ivi-display",
      to_node: "node-eth-switch",
      to_port: "p2",
      network: "net-eth-backbone",
      max_bandwidth_mbps: 1000,
      source_file: "physical/networks/backbone.yaml",
    },
    {
      id: "link-extra-zcu-ccu",
      name: "Unrelated Direct Link",
      from_node: "node-zcu-front",
      to_node: "node-ccu",
      max_bandwidth_mbps: 1000,
      source_file: "physical/networks/backbone.yaml",
    },
    {
      id: "link-radar-canfd",
      name: "Radar CAN-FD",
      from_node: "node-front-radar",
      network: "net-canfd-front",
      source_file: "physical/networks/can.yaml",
    },
    {
      id: "link-zcu-canfd",
      name: "ZCU CAN-FD",
      from_node: "node-zcu-front",
      from_port: "can0",
      network: "net-canfd-front",
      source_file: "physical/networks/can.yaml",
    },
    {
      id: "link-lighting-canfd",
      name: "Lighting CAN-FD",
      from_node: "node-front-lighting",
      network: "net-canfd-front",
      source_file: "physical/networks/can.yaml",
    },
    {
      id: "link-pdu-canfd",
      name: "PDU Diag CAN-FD",
      from_node: "node-pdu-primary",
      network: "net-canfd-front",
      source_file: "physical/networks/can.yaml",
    },
    {
      id: "link-lin-master",
      name: "LIN Master",
      from_node: "node-rear-body",
      network: "net-lin-latch",
      source_file: "physical/networks/lin.yaml",
    },
    {
      id: "link-lin-latch",
      name: "LIN Latch",
      from_node: "node-latch",
      network: "net-lin-latch",
      source_file: "physical/networks/lin.yaml",
    },
  ];
  bundle.model.power_channels = [
    {
      id: "ch-pdu-feed",
      name: "48V Feed",
      source: "node-pdu-primary",
      targets: ["node-ccu", "node-zcu-front", "node-front-radar"],
      mode_limits: {},
      source_file: "physical/power/power.yaml",
    },
  ];
  bundle.model.functions = [
    {
      id: "fn-radar",
      name: "Radar Acq",
      domain: "domain-adas",
      resolved_owner: "team-adas",
      source_file: "logical/adas.yaml",
    },
    {
      id: "fn-perception",
      name: "Perception",
      domain: "domain-adas",
      resolved_owner: "team-adas",
      source_file: "logical/adas.yaml",
    },
    {
      id: "fn-rear-ctrl",
      name: "Rear Ctrl",
      domain: "domain-body",
      resolved_owner: "team-body",
      source_file: "logical/body.yaml",
    },
    {
      id: "fn-latch-drive",
      name: "Latch Drive",
      domain: "domain-body",
      resolved_owner: "team-body",
      source_file: "logical/body.yaml",
    },
  ];
  bundle.model.function_allocations = [
    { id: "alloc-radar", function: "fn-radar", node: "node-front-radar", source_file: "alloc.yaml" },
    { id: "alloc-perc", function: "fn-perception", node: "node-ccu", source_file: "alloc.yaml" },
    { id: "alloc-rear", function: "fn-rear-ctrl", node: "node-rear-body", source_file: "alloc.yaml" },
    { id: "alloc-latch", function: "fn-latch-drive", node: "node-latch", source_file: "alloc.yaml" },
  ];
  bundle.model.interfaces = [
    {
      id: "if-front-radar-tracks",
      name: "Front Radar Tracks",
      kind: "signal",
      producer: "fn-radar",
      consumers: ["fn-perception"],
      domain: "domain-adas",
      resolved_owner: "team-adas",
      source_file: "logical/adas.yaml",
    },
    {
      id: "if-latch-request",
      name: "Latch Request",
      kind: "signal",
      producer: "fn-rear-ctrl",
      consumers: ["fn-latch-drive"],
      domain: "domain-body",
      resolved_owner: "team-body",
      data_elements: [{ id: "de-latch-target", name: "Target", type: "uint", length_bits: 8 }],
      source_file: "logical/body.yaml",
    },
  ];
  bundle.model.pdus = [
    {
      id: "pdu-front-radar",
      name: "Front Radar PDU",
      length_kind: "fixed",
      length_bytes: 64,
      mappings: [{ interface: "if-front-radar-tracks", start_bit: 0, byte_order: "little_endian" }],
      source_file: "communication/adas.yaml",
    },
    {
      id: "pdu-latch-request",
      name: "Latch Request PDU",
      length_kind: "fixed",
      length_bytes: 2,
      mappings: [{ element: "de-latch-target", start_bit: 0, byte_order: "little_endian" }],
      source_file: "communication/latch.yaml",
    },
  ];
  bundle.model.frames = [
    {
      id: "frame-front-radar",
      name: "Front Radar Frame",
      network: "net-canfd-front",
      pdu: "pdu-front-radar",
      length_bytes: 64,
      can_id: 0x100,
      id_format: "standard",
      fd: true,
      brs: true,
      send_type: "cyclic",
      cycle_ms: 4,
      transmitter: "node-front-radar",
      source_file: "communication/can.yaml",
    },
    {
      id: "frame-lin-request",
      name: "Latch LIN Frame",
      network: "net-lin-latch",
      pdu: "pdu-latch-request",
      length_bytes: 2,
      frame_id: 16,
      publisher: "node-rear-body",
      source_file: "communication/latch.yaml",
    },
  ];
  bundle.model.schedule_tables = [
    {
      id: "schedule-latch",
      name: "Latch Schedule",
      network: "net-lin-latch",
      slots: [{ frame: "frame-lin-request", delay_ms: 10 }],
      source_file: "communication/latch.yaml",
    },
  ];
  bundle.model.socket_connections = [
    {
      id: "sock-front-telemetry",
      name: "Front Telemetry UDP",
      protocol: "udp",
      network: "net-eth-backbone",
      vlan_id: 10,
      pdus: ["pdu-front-radar"],
      provider: { node: "node-zcu-front", ip: "10.10.0.20", l4_port: "dynamic" },
      consumers: [{ node: "node-ccu", ip: "10.10.0.10", l4_port: 5010 }],
      source_file: "communication/sockets.yaml",
    },
  ];
  bundle.budgets.network.routes = {
    "if-front-radar-tracks": {
      interface_id: "if-front-radar-tracks",
      kind: "inferred",
      avg_mbps: 1,
      peak_mbps: 1,
      traversed_networks: ["net-canfd-front", "net-eth-backbone"],
      traversed_links: ["link-radar-canfd", "link-zcu-canfd", "link-zcu-eth", "link-ccu-eth"],
    },
    "if-latch-request": {
      interface_id: "if-latch-request",
      kind: "inferred",
      avg_mbps: 0.005,
      peak_mbps: 0.005,
      traversed_networks: ["net-lin-latch"],
      traversed_links: ["link-lin-master", "link-lin-latch"],
    },
  };
  bundle.traceability = {
    "node-pdu-primary": {
      entity_id: "node-pdu-primary",
      kind: "node",
      layer: "physical",
      upstream: [],
      downstream: ["ch-pdu-feed"],
      related: ["ch-pdu-feed", "link-pdu-canfd"],
    },
    "ch-pdu-feed": {
      entity_id: "ch-pdu-feed",
      kind: "power_channel",
      layer: "physical",
      upstream: ["node-pdu-primary"],
      downstream: ["node-ccu", "node-zcu-front", "node-front-radar"],
      related: ["node-pdu-primary", "node-ccu", "node-zcu-front", "node-front-radar"],
    },
    "node-ccu": {
      entity_id: "node-ccu",
      kind: "node",
      layer: "physical",
      upstream: ["ch-pdu-feed"],
      downstream: ["fn-perception"],
      related: ["ch-pdu-feed", "link-ccu-eth", "link-extra-zcu-ccu"],
    },
    "node-zcu-front": {
      entity_id: "node-zcu-front",
      kind: "node",
      layer: "physical",
      upstream: ["ch-pdu-feed"],
      downstream: [],
      related: ["ch-pdu-feed", "link-zcu-canfd", "link-zcu-eth", "link-extra-zcu-ccu"],
    },
    "node-front-radar": {
      entity_id: "node-front-radar",
      kind: "node",
      layer: "physical",
      upstream: ["ch-pdu-feed"],
      downstream: ["fn-radar"],
      related: ["ch-pdu-feed", "link-radar-canfd", "frame-front-radar"],
    },
    "net-canfd-front": {
      entity_id: "net-canfd-front",
      kind: "network",
      layer: "physical",
      upstream: [],
      downstream: ["frame-front-radar", "if-front-radar-tracks"],
      related: ["link-radar-canfd", "link-zcu-canfd", "link-lighting-canfd", "link-pdu-canfd"],
    },
    "net-eth-backbone": {
      entity_id: "net-eth-backbone",
      kind: "network",
      layer: "physical",
      upstream: [],
      downstream: ["sock-front-telemetry", "if-front-radar-tracks"],
      related: ["link-ccu-eth", "link-zcu-eth", "link-ivi-eth"],
    },
    "net-lin-latch": {
      entity_id: "net-lin-latch",
      kind: "network",
      layer: "physical",
      upstream: [],
      downstream: ["schedule-latch", "frame-lin-request", "if-latch-request"],
      related: ["link-lin-master", "link-lin-latch"],
    },
    "link-radar-canfd": {
      entity_id: "link-radar-canfd",
      kind: "link",
      layer: "physical",
      upstream: [],
      downstream: ["if-front-radar-tracks"],
      related: ["node-front-radar", "net-canfd-front"],
    },
    "link-zcu-canfd": {
      entity_id: "link-zcu-canfd",
      kind: "link",
      layer: "physical",
      upstream: [],
      downstream: ["if-front-radar-tracks"],
      related: ["node-zcu-front", "net-canfd-front"],
    },
    "link-zcu-eth": {
      entity_id: "link-zcu-eth",
      kind: "link",
      layer: "physical",
      upstream: [],
      downstream: ["if-front-radar-tracks"],
      related: ["node-zcu-front", "node-eth-switch", "net-eth-backbone"],
    },
    "link-ccu-eth": {
      entity_id: "link-ccu-eth",
      kind: "link",
      layer: "physical",
      upstream: [],
      downstream: ["if-front-radar-tracks"],
      related: ["node-ccu", "node-eth-switch", "net-eth-backbone"],
    },
    "link-extra-zcu-ccu": {
      entity_id: "link-extra-zcu-ccu",
      kind: "link",
      layer: "physical",
      upstream: [],
      downstream: [],
      related: ["node-zcu-front", "node-ccu"],
    },
    "frame-front-radar": {
      entity_id: "frame-front-radar",
      kind: "frame",
      layer: "communication",
      upstream: ["net-canfd-front"],
      downstream: ["pdu-front-radar"],
      related: ["net-canfd-front", "pdu-front-radar", "node-front-radar"],
    },
    "frame-lin-request": {
      entity_id: "frame-lin-request",
      kind: "frame",
      layer: "communication",
      upstream: ["net-lin-latch", "schedule-latch"],
      downstream: ["pdu-latch-request"],
      related: ["net-lin-latch", "schedule-latch", "pdu-latch-request", "node-rear-body"],
    },
    "schedule-latch": {
      entity_id: "schedule-latch",
      kind: "schedule_table",
      layer: "communication",
      upstream: ["net-lin-latch"],
      downstream: ["frame-lin-request"],
      related: ["net-lin-latch", "frame-lin-request"],
    },
    "sock-front-telemetry": {
      entity_id: "sock-front-telemetry",
      kind: "socket_connection",
      layer: "communication",
      upstream: ["net-eth-backbone"],
      downstream: ["pdu-front-radar"],
      related: ["net-eth-backbone", "pdu-front-radar", "node-zcu-front", "node-ccu"],
    },
    "pdu-front-radar": {
      entity_id: "pdu-front-radar",
      kind: "pdu",
      layer: "communication",
      upstream: ["frame-front-radar", "sock-front-telemetry"],
      downstream: ["if-front-radar-tracks"],
      related: ["frame-front-radar", "sock-front-telemetry", "if-front-radar-tracks"],
    },
    "pdu-latch-request": {
      entity_id: "pdu-latch-request",
      kind: "pdu",
      layer: "communication",
      upstream: ["frame-lin-request"],
      downstream: ["if-latch-request"],
      related: ["frame-lin-request", "if-latch-request"],
    },
    "fn-radar": {
      entity_id: "fn-radar",
      kind: "logical_function",
      layer: "logical",
      upstream: ["node-front-radar"],
      downstream: ["if-front-radar-tracks"],
      related: ["node-front-radar", "if-front-radar-tracks"],
    },
    "fn-perception": {
      entity_id: "fn-perception",
      kind: "logical_function",
      layer: "logical",
      upstream: ["node-ccu", "if-front-radar-tracks"],
      downstream: [],
      related: ["node-ccu", "if-front-radar-tracks"],
    },
    "if-front-radar-tracks": {
      entity_id: "if-front-radar-tracks",
      kind: "interface",
      layer: "logical",
      upstream: [
        "fn-radar",
        "pdu-front-radar",
        "net-canfd-front",
        "net-eth-backbone",
        "link-radar-canfd",
        "link-zcu-canfd",
        "link-zcu-eth",
        "link-ccu-eth",
      ],
      downstream: ["fn-perception"],
      related: ["fn-radar", "fn-perception", "pdu-front-radar"],
    },
    "if-latch-request": {
      entity_id: "if-latch-request",
      kind: "interface",
      layer: "logical",
      upstream: ["pdu-latch-request", "net-lin-latch", "link-lin-master", "link-lin-latch"],
      downstream: ["fn-latch-drive"],
      related: ["pdu-latch-request", "fn-latch-drive"],
    },
  };
  return bundle;
}

it("applies dedicated communication-path highlighting for Frame, ScheduleTable, SocketConnection, and PDU while dimming unrelated links and power-only nodes", async () => {
  const bundle = multiSegmentCommVehicle();
  const graph = buildCommunicationGraph(bundle, { domainId: "", teamId: "" });
  const laidOut = await layoutCommunicationGraph(graph, null);

  // 1. Frame: highlights owning CAN-FD bus, actual traversed CAN-FD taps, and sender/receiver Nodes only
  const framePath = communicationPathHighlight(bundle, "frame-front-radar");
  expect(framePath).toBeDefined();
  const frameGraph = applyCommunicationHighlights(laidOut, "", "frame-front-radar", null, framePath ? { kind: "path", highlight: framePath } : undefined);
  expect(frameGraph.edges.filter(e => e.data?.isHighlighted).map(e => e.id).sort()).toEqual([
    "link-radar-canfd",
    "link-zcu-canfd",
  ]);
  expect(frameGraph.nodes.filter(n => n.data.isHighlighted).map(n => n.id).sort()).toEqual([
    "net-canfd-front",
    "node-front-radar",
    "node-zcu-front",
  ]);
  expect(frameGraph.edges.find(e => e.id === "link-lighting-canfd")?.data?.traceRole).toBe("dimmed");
  expect(frameGraph.edges.find(e => e.id === "link-extra-zcu-ccu")?.data?.traceRole).toBe("dimmed");
  expect(frameGraph.nodes.find(n => n.id === "node-pdu-primary")?.data.traceRole).toBe("dimmed");

  // 2. ScheduleTable: highlights owning LIN bus, scheduled frame taps, and LIN endpoints only
  const schedPath = communicationPathHighlight(bundle, "schedule-latch");
  const schedGraph = applyCommunicationHighlights(laidOut, "", "schedule-latch", null, schedPath ? { kind: "path", highlight: schedPath } : undefined);
  expect(schedGraph.edges.filter(e => e.data?.isHighlighted).map(e => e.id).sort()).toEqual([
    "link-lin-latch",
    "link-lin-master",
  ]);
  expect(schedGraph.nodes.filter(n => n.data.isHighlighted).map(n => n.id).sort()).toEqual([
    "net-lin-latch",
    "node-latch",
    "node-rear-body",
  ]);

  // 3. SocketConnection: highlights traversed Ethernet links, switch, and provider/consumer Nodes;
  //    unrelated direct link between highlighted provider & consumer stays dimmed!
  const sockPath = communicationPathHighlight(bundle, "sock-front-telemetry");
  const sockGraph = applyCommunicationHighlights(laidOut, "", "sock-front-telemetry", null, sockPath ? { kind: "path", highlight: sockPath } : undefined);
  expect(sockGraph.edges.filter(e => e.data?.isHighlighted).map(e => e.id).sort()).toEqual([
    "link-ccu-eth",
    "link-zcu-eth",
  ]);
  expect(sockGraph.edges.find(e => e.id === "link-extra-zcu-ccu")?.data?.traceRole).toBe("dimmed");
  expect(sockGraph.nodes.filter(n => n.data.isHighlighted).map(n => n.id).sort()).toEqual([
    "node-ccu",
    "node-eth-switch",
    "node-zcu-front",
  ]);
  expect(sockGraph.nodes.find(n => n.id === "net-canfd-front")?.data.traceRole).toBe("dimmed");
  expect(sockGraph.nodes.find(n => n.id === "node-pdu-primary")?.data.traceRole).toBe("dimmed");

  // 4. PDU (gateway across Frame + SocketConnection): highlights union of both carrying segments only
  const pduPath = communicationPathHighlight(bundle, "pdu-front-radar");
  const pduGraph = applyCommunicationHighlights(laidOut, "", "pdu-front-radar", null, pduPath ? { kind: "path", highlight: pduPath } : undefined);
  expect(pduGraph.edges.filter(e => e.data?.isHighlighted).map(e => e.id).sort()).toEqual([
    "link-ccu-eth",
    "link-radar-canfd",
    "link-zcu-canfd",
    "link-zcu-eth",
  ]);
  expect(pduGraph.nodes.filter(n => n.data.isHighlighted).map(n => n.id).sort()).toEqual([
    "net-canfd-front",
    "node-ccu",
    "node-eth-switch",
    "node-front-radar",
    "node-zcu-front",
  ]);
  expect(pduGraph.edges.find(e => e.id === "link-extra-zcu-ccu")?.data?.traceRole).toBe("dimmed");
  expect(pduGraph.nodes.find(n => n.id === "net-lin-latch")?.data.traceRole).toBe("dimmed");
  expect(pduGraph.nodes.find(n => n.id === "node-pdu-primary")?.data.traceRole).toBe("dimmed");

  // 5. Tightened edge trace for Interface selection: unrelated link between highlighted Nodes stays dimmed,
  //    and power-only upstream Node (node-pdu-primary) stays dimmed
  const commChain = computeTraceabilityChain(bundle, "if-front-radar-tracks", { excludePower: true });
  const ifaceGraph = applyCommunicationHighlights(laidOut, "", "if-front-radar-tracks", commChain);
  expect(ifaceGraph.edges.find(e => e.id === "link-extra-zcu-ccu")?.data?.traceRole).toBe("dimmed");
  expect(ifaceGraph.edges.find(e => e.id === "link-zcu-eth")?.data?.traceRole).toBe("upstream");
  expect(ifaceGraph.nodes.find(n => n.id === "node-pdu-primary")?.data.traceRole).toBe("dimmed");

  // 6. Interactive ArctionShell wiring: clicking Frame / ScheduleTable / SocketConnection / PDU / Interface in Explorer
  render(<ArctionShell mode="readonly" model={bundle} />);
  await screen.findByTestId("rf-node-net-canfd-front");
  const selectEntity = (id: string) =>
    fireEvent.click(within(screen.getByTestId("search-results")).getByText(id));

  selectEntity("frame-front-radar");
  expect(screen.getByTestId("rf-node-net-canfd-front").dataset.traceRole).toBe("related");
  expect(screen.getByTestId("rf-node-node-front-radar").dataset.traceRole).toBe("related");
  expect(screen.getByTestId("rf-node-node-zcu-front").dataset.traceRole).toBe("related");
  expect(screen.getByTestId("rf-node-node-front-lighting").dataset.traceRole).toBe("dimmed");
  expect(screen.getByTestId("rf-node-net-lin-latch").dataset.traceRole).toBe("dimmed");
  expect(screen.getByTestId("rf-node-node-ccu").dataset.traceRole).toBe("dimmed");
  expect(screen.getByTestId("rf-node-node-pdu-primary").dataset.traceRole).toBe("dimmed");

  selectEntity("schedule-latch");
  expect(screen.getByTestId("rf-node-net-lin-latch").dataset.traceRole).toBe("related");
  expect(screen.getByTestId("rf-node-node-rear-body").dataset.traceRole).toBe("related");
  expect(screen.getByTestId("rf-node-node-latch").dataset.traceRole).toBe("related");
  expect(screen.getByTestId("rf-node-net-canfd-front").dataset.traceRole).toBe("dimmed");
  expect(screen.getByTestId("rf-node-node-pdu-primary").dataset.traceRole).toBe("dimmed");

  selectEntity("sock-front-telemetry");
  expect(screen.getByTestId("rf-node-node-zcu-front").dataset.traceRole).toBe("related");
  expect(screen.getByTestId("rf-node-node-eth-switch").dataset.traceRole).toBe("related");
  expect(screen.getByTestId("rf-node-node-ccu").dataset.traceRole).toBe("related");
  expect(screen.getByTestId("rf-node-net-canfd-front").dataset.traceRole).toBe("dimmed");
  expect(screen.getByTestId("rf-node-node-ivi-display").dataset.traceRole).toBe("dimmed");
  expect(screen.getByTestId("rf-node-node-pdu-primary").dataset.traceRole).toBe("dimmed");

  selectEntity("pdu-front-radar");
  expect(screen.getByTestId("rf-node-net-canfd-front").dataset.traceRole).toBe("related");
  expect(screen.getByTestId("rf-node-node-front-radar").dataset.traceRole).toBe("related");
  expect(screen.getByTestId("rf-node-node-zcu-front").dataset.traceRole).toBe("related");
  expect(screen.getByTestId("rf-node-node-eth-switch").dataset.traceRole).toBe("related");
  expect(screen.getByTestId("rf-node-node-ccu").dataset.traceRole).toBe("related");
  expect(screen.getByTestId("rf-node-net-lin-latch").dataset.traceRole).toBe("dimmed");
  expect(screen.getByTestId("rf-node-node-pdu-primary").dataset.traceRole).toBe("dimmed");

  selectEntity("if-front-radar-tracks");
  expect(screen.getByTestId("rf-node-node-pdu-primary").dataset.traceRole).toBe("dimmed");
  expect(screen.getByTestId("rf-node-net-canfd-front").dataset.traceRole).toBe("upstream");
});

it("keeps non-Ethernet bus segments and unattached p2p links dimmed when highlighting a SocketConnection", () => {
  const bundle = multiSegmentCommVehicle();
  // Route carries both CAN-FD links and Ethernet links, plus an extra CAN-FD link connecting node-ccu to net-canfd-front
  // so segmentLinksBetween would otherwise find a CAN-FD path between node-zcu-front and node-ccu!
  bundle.model.links.push({
    id: "link-ccu-canfd",
    name: "CCU CAN-FD Tap",
    from_node: "node-ccu",
    network: "net-canfd-front",
    max_bandwidth_mbps: 5,
    domain: "domain-adas",
    source_file: "physical/networks.yaml",
    source_span: { start_line: 35, end_line: 38 },
  });
  bundle.budgets.network.routes["if-front-radar-tracks"].traversed_links.push("link-ccu-canfd");

  const sockPath = communicationPathHighlight(bundle, "sock-front-telemetry");
  expect(sockPath).toBeTruthy();
  expect(Array.from(sockPath!.links).sort()).toEqual(["link-ccu-eth", "link-zcu-eth"]);
  expect(sockPath!.nodes.has("net-canfd-front")).toBe(false);

  // Fallback (unrouted) case: SocketConnection declares network: net-eth-backbone;
  // an unrelated direct p2p link with no network (link-extra-zcu-ccu) MUST NOT be highlighted.
  delete bundle.budgets.network.routes["if-front-radar-tracks"];
  const fallbackPath = communicationPathHighlight(bundle, "sock-front-telemetry");
  expect(fallbackPath).toBeTruthy();
  expect(fallbackPath!.links.has("link-extra-zcu-ccu")).toBe(false);
  expect(Array.from(fallbackPath!.links).sort()).toEqual(["link-ccu-eth", "link-zcu-eth"]);
});


it("projects ServiceBinding communication path onto its Ethernet links and endpoint nodes only", () => {
  const bundle = multiSegmentCommVehicle();
  bundle.model.interfaces.push({
    id: "if-body-state-svc",
    name: "Body State Service",
    kind: "service",
    domain: "domain-adas",
    producer: "fn-radar",
    consumers: ["fn-fusion"],
    vlan_id: 10,
    avg_mbps: 2.5,
    peak_mbps: 5.0,
    source_file: "logical/body.yaml",
    source_span: { start_line: 1, end_line: 8 },
  });
  bundle.budgets.network.routes["if-body-state-svc"] = {
    interface_id: "if-body-state-svc",
    avg_mbps: 2.5,
    peak_mbps: 5.0,
    kind: "inferred",
    vlan_id: 10,
    traversed_networks: ["net-eth-backbone"],
    traversed_links: ["link-zcu-eth", "link-ccu-eth"],
  };
  bundle.model.service_bindings = [
    {
      id: "sb-body-dds",
      name: "Body State DDS",
      interface: "if-body-state-svc",
      protocol: "dds",
      network: "net-eth-backbone",
      vlan_id: 10,
      provider: { node: "node-zcu-front", ip: "10.10.0.20", l4_port: 7400, l4_protocol: "udp" },
      consumers: [{ node: "node-ccu", ip: "10.10.0.10", l4_port: "dynamic", l4_protocol: "udp" }],
      dds: {
        domain_id: 0,
        topics: [{ name: "Vehicle/BodyState", type_name: "BodyStateMsg", qos: { reliability: "reliable", durability: "volatile" } }],
      },
      source_file: "communication/services.yaml",
      source_span: { start_line: 1, end_line: 12 },
    },
  ];

  const path = communicationPathHighlight(bundle, "sb-body-dds");
  expect(path).toBeTruthy();
  expect(Array.from(path!.links).sort()).toEqual(["link-ccu-eth", "link-zcu-eth"]);
  expect(path!.nodes.has("node-zcu-front")).toBe(true);
  expect(path!.nodes.has("node-ccu")).toBe(true);
  expect(path!.nodes.has("node-eth-switch")).toBe(true);
  expect(path!.nodes.has("net-canfd-front")).toBe(false);
  expect(path!.nodes.has("node-pdu-primary")).toBe(false);
});

it("marks Core-rejected FRER replicas as Unresolved without styling their links or counting shared points", async () => {
  const bundle = createFixtureBundle();
  bundle.schema_version = 2;
  const m = bundle.model;
  m.networks = [
    {
      ...m.networks[0],
      id: "net-a",
      name: "Backbone",
      technology: "ethernet",
      topology: "switched",
      ethernet: { gptp: { domain: 1, grandmaster_node: "node-a" }, vlans: [], queues: [] },
    },
  ];
  m.nodes = [
    { ...m.nodes[1], id: "node-a", name: "Sender", kind: "ecu", partitions: [] },
    { ...m.nodes[1], id: "node-s", name: "Switch", kind: "switch", partitions: [] },
    { ...m.nodes[1], id: "node-b", name: "Receiver", kind: "ecu", partitions: [] },
  ];
  const baseLink = m.links[0];
  m.links = [
    { ...baseLink, id: "link-a", name: "A to Switch", from_node: "node-a", to_node: "node-s", network: "net-a" },
    { ...baseLink, id: "link-b", name: "Switch to B", from_node: "node-s", to_node: "node-b", network: "net-a" },
    { ...baseLink, id: "link-c", name: "Direct A to B", from_node: "node-a", to_node: "node-b", network: "net-a" },
  ];
  m.interfaces[0].id = "if-a";
  m.interfaces[0].tsn_stream = { stream_id: "video", traffic_class: 6 };
  m.interface_routes = [
    {
      id: "route-a",
      interface: "if-a",
      path: ["link-c"],
      redundant_paths: [["link-a"]],
      shared_points: ["node-a", "node-b"],
      domain: "domain-adas",
      source_file: "allocations/a.yaml",
    },
  ];
  // Core resolved only primary member 0 (`link-c`) and rejected broken replica member 1 (`link-a`).
  bundle.budgets.network.routes = {
    "if-a": {
      interface_id: "if-a",
      avg_mbps: 1,
      peak_mbps: 1,
      kind: "explicit",
      traversed_networks: ["net-a"],
      traversed_links: ["link-c"],
      tsn_paths: [{ route_id: "route-a", member_index: 0, links: ["link-c"] }],
    },
  };

  const graph = buildCommunicationGraph(bundle, { domainId: "", teamId: "" });
  const overlay = tsnOverlay(bundle, undefined, () => {});
  expect(overlay).toBeDefined();
  const decorated = overlay!.decorate(graph);
  const primaryEdge = decorated.edges.find((e) => e.id === "link-c");
  const rejectedReplicaEdge = decorated.edges.find((e) => e.id === "link-a");
  expect(primaryEdge?.style?.stroke).toBe("#29d3bd");
  expect(rejectedReplicaEdge?.style?.stroke).not.toBe("#df82fa");
  expect(rejectedReplicaEdge?.style?.strokeDasharray).toBeUndefined();
  expect(decorated.nodes.find((n) => n.id === "node-a")?.data.tsnBadge).not.toContain("Shared");

  render(<ArctionShell mode="readonly" model={bundle} />);
  await screen.findByTestId("rf-node-node-a");
  fireEvent.click(screen.getByRole("button", { name: "TSN" }));
  const legend = screen.getByTestId("tsn-legend");
  expect(legend.textContent).toContain("Path 1");
  expect(legend.textContent).toContain("Path 2");
  expect(legend.textContent).toContain("Unresolved");
  expect(legend.textContent).not.toContain("Shared ·");
  expect(screen.getByTestId("rf-node-node-a").textContent).not.toContain("Shared");
});

it("keeps an independent Ethernet hop on the resolved socket path", () => {
  const bundle = multiSegmentCommVehicle();
  const link = bundle.model.links.find(l => l.id === "link-zcu-eth")!;
  delete link.network;
  delete link.from_port;
  delete link.to_port;
  link.ethernet = { allowed_vlans: [10] };
  const path = communicationPathHighlight(bundle, "sock-front-telemetry");
  expect([...path!.links].sort()).toEqual(["link-ccu-eth", "link-zcu-eth"]);
});

it("never guesses a socket path for unresolved or ambiguous routes", () => {
  const bundle = multiSegmentCommVehicle();
  const route = bundle.budgets.network.routes["if-front-radar-tracks"];
  route.kind = "unrouted";
  route.traversed_links = [];
  route.traversed_networks = [];
  const path = () => communicationPathHighlight(bundle, "sock-front-telemetry")!;
  expect(path().links.size).toBe(0);
  delete bundle.budgets.network.routes["if-front-radar-tracks"];
  const link = bundle.model.links.find(l => l.id === "link-zcu-eth")!;
  bundle.model.links.push({ ...link, id: "parallel" });
  expect(path().links.size).toBe(0);
});

it("recognizes eth shorthand on a resolved hop without a network", () => {
  const bundle = multiSegmentCommVehicle();
  const link = bundle.model.links.find(l => l.id === "link-zcu-eth")!;
  delete link.network;
  delete link.to_port;
  bundle.model.nodes.find(n => n.id === link.from_node)!.ports = [
    { id: "eth0", technology: "eth" },
  ];
  expect(communicationPathHighlight(bundle, "sock-front-telemetry")!.links.has(link.id)).toBe(true);
});

it("dims redundant links to a separate socket consumer", () => {
  const bundle = multiSegmentCommVehicle();
  const route = bundle.budgets.network.routes["if-front-radar-tracks"];
  const trunk = bundle.model.links.find(l => l.id === "link-zcu-eth")!;
  for (const id of ["branch", "backup"]) {
    bundle.model.links.push({ ...trunk, id, from_node: "node-zcu-front", to_node: "node-ivi-display" });
    route.traversed_links.push(id);
  }
  const path = communicationPathHighlight(bundle, "sock-front-telemetry")!;
  expect([...path.links].sort()).toEqual(["link-ccu-eth", "link-zcu-eth"]);
  expect(path.nodes.has("node-ivi-display")).toBe(false);
});
