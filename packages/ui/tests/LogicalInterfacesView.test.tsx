import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ArctionShell,
  applyLogicalHighlights,
  buildLogicalGraph,
  computeTraceabilityChain,
  layoutLogicalGraph,
} from "../src/index";
import { createFixtureBundle } from "./fixtureModel";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function createLogicalFixture() {
  const model = createFixtureBundle();

  // Add a third LogicalFunction in another domain (Cockpit) and a multi-consumer Signal
  model.model.teams.push({
    id: "team-cockpit",
    name: "Cockpit Team",
    github_team: "@org/cockpit",
    source_file: "teams.yaml",
  });
  model.model.domains.push({
    id: "domain-cockpit",
    name: "Cockpit",
    default_owner: "team-cockpit",
    source_file: "teams.yaml",
  });
  model.model.functions.push({
    id: "fn-hmi",
    name: "Cluster HMI",
    domain: "domain-cockpit",
    resolved_owner: "team-cockpit",
    compute_demand: { cpu_cores: 1, ram_mb: 256, flash_mb: 512 },
    source_file: "logical/cockpit.yaml",
  });
  model.model.interfaces.push({
    id: "if-warning-alert",
    name: "ADAS Warning Alert",
    kind: "signal",
    producer: "fn-planning",
    consumers: ["fn-hmi"],
    domain: "domain-adas",
    resolved_owner: "team-adas",
    payload_bytes: 16,
    rate_hz: 50,
    source_file: "logical/adas.yaml",
  });

  // Wire routes so if-objects traverses warning network + error link, while if-warning-alert is intra-node/ok
  model.budgets.network.routes = {
    "if-objects": {
      interface_id: "if-objects",
      avg_mbps: 3.8,
      peak_mbps: 3.82,
      kind: "explicit",
      traversed_networks: ["net-canfd-front"],
      traversed_links: ["link-radar-canfd"],
    },
    "if-warning-alert": {
      interface_id: "if-warning-alert",
      avg_mbps: 0.01,
      peak_mbps: 0.01,
      kind: "intra_node",
      traversed_networks: [],
      traversed_links: [],
    },
  };

  // Mark fn-hmi unallocated diagnostic
  model.diagnostics.push({
    code: "unallocated_function",
    severity: "warning",
    message: "LogicalFunction 'fn-hmi' is not allocated to any Node",
    file: "logical/cockpit.yaml",
    line: null,
    entity_id: "fn-hmi",
  });

  model.traceability = {
    "fn-perception": {
      entity_id: "fn-perception",
      kind: "logical_function",
      layer: "logical",
      upstream: ["node-ccu"],
      downstream: ["if-objects"],
      related: ["if-objects", "node-ccu"],
    },
    "if-objects": {
      entity_id: "if-objects",
      kind: "interface",
      layer: "logical",
      upstream: ["fn-perception", "net-canfd-front", "link-radar-canfd"],
      downstream: ["fn-planning"],
      related: ["fn-perception", "fn-planning"],
    },
    "fn-planning": {
      entity_id: "fn-planning",
      kind: "logical_function",
      layer: "logical",
      upstream: ["if-objects", "node-ccu"],
      downstream: ["if-warning-alert"],
      related: ["if-objects", "if-warning-alert", "node-ccu"],
    },
    "if-warning-alert": {
      entity_id: "if-warning-alert",
      kind: "interface",
      layer: "logical",
      upstream: ["fn-planning"],
      downstream: ["fn-hmi"],
      related: ["fn-planning", "fn-hmi"],
    },
    "fn-hmi": {
      entity_id: "fn-hmi",
      kind: "logical_function",
      layer: "logical",
      upstream: ["if-warning-alert"],
      downstream: [],
      related: ["if-warning-alert"],
    },
  };

  model.layouts.logical = {
    view: "logical",
    nodes: {
      "fn-perception": { x: 180, y: 90 },
    },
  };

  return model;
}

describe("Logical Interfaces View (React Flow + ELKjs)", () => {
  it("builds deterministic ELKjs layout with .layout.yaml overrides, budget heatmaps, and multi-consumer Interface edges", async () => {
    const model = createLogicalFixture();
    // Add a second consumer to if-objects to verify multi-consumer fan-out
    model.model.interfaces[0].consumers = ["fn-planning", "fn-hmi"];

    const graph = buildLogicalGraph(model, { domainId: "", teamId: "" });
    const run1 = await layoutLogicalGraph(graph, model.layouts.logical);
    const run2 = await layoutLogicalGraph(graph, model.layouts.logical);

    expect(run1.nodes.map((n) => ({ id: n.id, position: n.position }))).toEqual(
      run2.nodes.map((n) => ({ id: n.id, position: n.position })),
    );

    // Override applied to fn-perception
    const perception = run1.nodes.find((n) => n.id === "fn-perception");
    expect(perception?.position).toEqual({ x: 180, y: 90 });
    expect(perception?.data.layoutSource).toBe("override");
    // Host partition part-adas-soc is in warning -> reflected on LogicalFunction heatmap
    expect(perception?.data.status).toBe("warning");
    expect(perception?.data.hostLabel).toContain("part-adas-soc");

    // Unallocated function reflects its diagnostic warning, Unallocated host label, and full compute demand including flash_mb
    const hmi = run1.nodes.find((n) => n.id === "fn-hmi");
    expect(hmi?.data.status).toBe("warning");
    expect(hmi?.data.hostLabel).toBe("Unallocated");
    expect(hmi?.data.demandSummary).toContain("512MB Fl");

    // Multi-consumer fan-out creates 2 distinct edges both carrying entityId = "if-objects"
    const objectEdges = run1.edges.filter((e) => e.data?.entityId === "if-objects");
    expect(objectEdges).toHaveLength(2);
    expect(objectEdges.map((e) => e.target).sort()).toEqual(["fn-hmi", "fn-planning"]);
    // Traverses error link link-radar-canfd -> heatmap status is error
    expect(objectEdges[0].data?.status).toBe("error");

    // Intra-node healthy interface stays ok and includes directional arrowhead
    const alertEdge = run1.edges.find((e) => e.data?.entityId === "if-warning-alert");
    expect(alertEdge?.data?.status).toBe("ok");
    expect(String(alertEdge?.label)).toContain("intra-node");
    expect(alertEdge?.markerEnd).toBeDefined();

    // Traceability highlights upstream/downstream across functions & interfaces
    const chain = computeTraceabilityChain(model, "fn-planning");
    const highlighted = applyLogicalHighlights(run1, "", "fn-planning", chain);
    expect(highlighted.nodes.find((n) => n.id === "fn-planning")?.data.traceRole).toBe("selected");
    expect(highlighted.nodes.find((n) => n.id === "fn-perception")?.data.traceRole).toBe("upstream");
    expect(highlighted.nodes.find((n) => n.id === "fn-hmi")?.data.traceRole).toBe("downstream");
    expect(highlighted.edges.find((e) => e.data?.entityId === "if-warning-alert")?.data?.traceRole).toBe(
      "downstream",
    );
  });

  it("renders Logical Interfaces tab in ArctionShell with Domain filter, inspector drawer, and traceability highlighting", async () => {
    const model = createLogicalFixture();
    render(<ArctionShell mode="readonly" model={model} />);

    // Switch to Logical Interfaces view
    fireEvent.click(screen.getByRole("tab", { name: "Logical Interfaces" }));

    await waitFor(() => {
      expect(
        screen
          .getByTestId("logical-interfaces-view")
          .getAttribute("data-layout-ready"),
      ).toBe("true");
      expect(screen.getByTestId("rf-node-fn-perception")).toBeTruthy();
      expect(screen.getByTestId("rf-node-fn-planning")).toBeTruthy();
      expect(screen.getByTestId("rf-node-fn-hmi")).toBeTruthy();
    });

    const perceptionCard = screen.getByTestId("rf-node-fn-perception");
    expect(perceptionCard.getAttribute("data-layout-source")).toBe("override");
    expect(perceptionCard.getAttribute("data-status")).toBe("warning");
    expect(perceptionCard.textContent).toContain("part-adas-soc");

    // Click fn-planning in Explorer -> opens inspector and highlights upstream/downstream
    fireEvent.click(screen.getByRole("button", { name: /Path Planning/i }));
    const inspector = screen.getByTestId("entity-inspector");
    expect(within(inspector).getByText("Path Planning")).toBeTruthy();

    expect(screen.getByTestId("rf-node-fn-planning").getAttribute("data-trace-role")).toBe("selected");
    expect(screen.getByTestId("rf-node-fn-perception").getAttribute("data-trace-role")).toBe("upstream");
    expect(screen.getByTestId("rf-node-fn-hmi").getAttribute("data-trace-role")).toBe("downstream");

    // Filter by Domain = Cockpit -> keeps fn-hmi (direct) and fn-planning (context via if-warning-alert), hides fn-perception
    fireEvent.change(screen.getByLabelText("Domain Filter"), {
      target: { value: "domain-cockpit" },
    });

    await waitFor(() => {
      expect(screen.getByTestId("rf-node-fn-hmi")).toBeTruthy();
      expect(screen.queryByTestId("rf-node-fn-perception")).toBeNull();
    });
  });
});

it("groups functions by domain and shows selected interface edges by default at vehicle scale", async () => {
  const bundle = createLogicalFixture();
  bundle.model.nodes.push(...Array.from({length:33},(_,i) => ({...bundle.model.nodes[1],id:"device-"+i})));
  render(<ArctionShell model={bundle} mode="readonly" initialView="logical" />);
  await screen.findByTestId("rf-node-fn-hmi");
  const edges = screen.getByLabelText("Interface Edges") as HTMLSelectElement;
  expect(edges.value).toBe("selected");
  fireEvent.change(edges,{target:{value:"all"}});
  expect(edges.value).toBe("all");
  fireEvent.click(screen.getByRole("button",{name:"Collapse Cockpit"}));
  await waitFor(() => expect(screen.queryByTestId("rf-node-fn-hmi")).toBeNull());
  expect(screen.getByTestId("rf-node-fn-planning")).toBeTruthy();
  fireEvent.click(screen.getByRole("button",{name:"Expand Cockpit"}));
  await screen.findByTestId("rf-node-fn-hmi");
});
