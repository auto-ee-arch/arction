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
    expect(ethNode.textContent).toContain("5.00 / 0.0 Mbps");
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
});
