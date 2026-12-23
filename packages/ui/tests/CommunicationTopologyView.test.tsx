import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  ArctionShell,
  buildCommunicationGraph,
  layoutCommunicationGraph,
} from "../src/index";
import { createFixtureBundle } from "./fixtureModel";

beforeAll(() => {
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
});

afterEach(cleanup);

describe("Communication Topology (React Flow + ELKjs)", () => {
  it("computes deterministic ELKjs auto-layout and overlays .layout.yaml coordinates", async () => {
    const model = createFixtureBundle();
    const graph = buildCommunicationGraph(model, {
      query: "",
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
  });

  it("renders Nodes, Networks, bandwidth status, and Domain filter updates inside ArctionShell", async () => {
    const model = createFixtureBundle();
    render(<ArctionShell mode="readonly" model={model} />);

    await waitFor(() => {
      expect(screen.getByTestId("rf-node-node-ccu")).toBeTruthy();
      expect(screen.getByTestId("rf-node-net-canfd-front")).toBeTruthy();
    });

    const ccuNode = screen.getByTestId("rf-node-node-ccu");
    expect(ccuNode.getAttribute("data-layout-source")).toBe("override");
    expect(ccuNode.getAttribute("data-x")).toBe("520");
    expect(ccuNode.getAttribute("data-y")).toBe("140");

    const canfdNode = screen.getByTestId("rf-node-net-canfd-front");
    expect(canfdNode.getAttribute("data-status")).toBe("warning");
    expect(canfdNode.textContent).toContain("76.4%");

    // Filter by Domain = ADAS -> retains ADAS sensor + context CAN-FD bus, hides unrelated CCU & Ethernet backbone
    fireEvent.change(screen.getByLabelText("Domain Filter"), {
      target: { value: "domain-adas" },
    });

    await waitFor(() => {
      expect(screen.getByTestId("rf-node-node-front-radar")).toBeTruthy();
      expect(screen.getByTestId("rf-node-net-canfd-front")).toBeTruthy();
      expect(screen.queryByTestId("rf-node-net-eth-backbone")).toBeNull();
    });
  });
});
