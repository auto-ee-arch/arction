import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as communicationLayout from "../src/communicationLayout";
import {
  ArctionShell,
  applyCommunicationHighlights,
  buildCommunicationGraph,
  layoutCommunicationGraph,
} from "../src/index";
import { createFixtureBundle } from "./fixtureModel";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Communication Topology (React Flow + ELKjs)", () => {
  it("computes deterministic ELKjs auto-layout, overlays .layout.yaml coordinates, and highlights matching Links", async () => {
    const model = createFixtureBundle();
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
    const ethNode = screen.getByTestId("rf-node-net-eth-backbone");
    expect(ethNode.getAttribute("data-status")).toBe("error");
    expect(ethNode.textContent).toContain("5000 / 0 kbps");
    expect(ethNode.textContent).toContain("n/a");
    expect(ethNode.textContent).not.toContain("unbounded");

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

  it("distinguishes switched Ethernet with switch Nodes from shared bus networks and filters by multiple Networks including attached direct P2P links", async () => {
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

    // Pure graph checks: topology roles, switch container nesting, and link kinds
    const fullGraph = buildCommunicationGraph(model, { domainId: "", teamId: "" });
    const ethNet = fullGraph.nodes.find((n) => n.id === "net-eth-backbone");
    const switchNode = fullGraph.nodes.find((n) => n.id === "node-eth-switch");
    const canBus = fullGraph.nodes.find((n) => n.id === "net-canfd-front");

    expect(ethNet?.type).toBe("switchedNetworkContainer");
    expect(ethNet?.data.networkTopology).toBe("switched");
    expect(switchNode?.type).toBe("switchNode");
    expect(switchNode?.parentId).toBe("net-eth-backbone");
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

    // Multi-select second network restores Ethernet backbone + switch
    const ethChip = filterBar.querySelector('[data-network-filter-id="net-eth-backbone"]') as HTMLButtonElement;
    fireEvent.click(ethChip);
    await waitFor(() => {
      expect(screen.getByTestId("rf-node-net-eth-backbone")).toBeTruthy();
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
