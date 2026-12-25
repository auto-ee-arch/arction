import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as allocationLayout from "../src/allocationLayout";
import {
  ArctionShell,
  applyAllocationHighlights,
  buildAllocationGraph,
  computeTraceabilityChain,
  layoutAllocationGraph,
} from "../src/index";
import { createFixtureBundle } from "./fixtureModel";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function createAllocationFixture() {
  const model = createFixtureBundle();

  // Add all 4 compute dimensions (cpu_cores, ram_mb, flash_mb, npu_tops) to node-ccu & part-adas-soc
  model.budgets.compute.nodes["node-ccu"].dimensions = {
    cpu_cores: { demand: 6, capacity: 8, utilization_pct: 75, status: "warning" },
    ram_mb: { demand: 1536, capacity: 2048, utilization_pct: 75, status: "warning" },
    flash_mb: { demand: 512, capacity: 2048, utilization_pct: 25, status: "ok" },
    npu_tops: { demand: 95, capacity: 100, utilization_pct: 95, status: "error" },
  };
  model.budgets.compute.nodes["node-ccu"].max_utilization_pct = 95;
  model.budgets.compute.nodes["node-ccu"].status = "error";

  model.budgets.compute.nodes["node-ccu"].partitions["part-adas-soc"].dimensions = {
    cpu_cores: { demand: 6, capacity: 8, utilization_pct: 75, status: "warning" },
    ram_mb: { demand: 1536, capacity: 2048, utilization_pct: 75, status: "warning" },
    flash_mb: { demand: 512, capacity: 2048, utilization_pct: 25, status: "ok" },
    npu_tops: { demand: 95, capacity: 100, utilization_pct: 95, status: "error" },
  };
  model.budgets.compute.nodes["node-ccu"].partitions["part-adas-soc"].max_utilization_pct = 95;
  model.budgets.compute.nodes["node-ccu"].partitions["part-adas-soc"].status = "error";

  // Add a single-pool Node (no partitions) with a directly allocated LogicalFunction
  model.model.nodes.push({
    id: "node-zcu-front",
    name: "Front Zone Controller",
    kind: "zone_controller",
    domain: "domain-platform",
    resolved_owner: "team-platform",
    voltage_v: 48,
    power_draw: {},
    compute_capacity: { cpu_cores: 4, ram_mb: 512, flash_mb: 128 },
    partitions: [],
    source_file: "physical/nodes/zones.yaml",
  });
  model.model.functions.push({
    id: "fn-zone-io",
    name: "Front Zone I/O Bridge",
    domain: "domain-platform",
    resolved_owner: "team-platform",
    compute_demand: { cpu_cores: 1, ram_mb: 128, flash_mb: 32 },
    source_file: "logical/platform.yaml",
  });
  model.model.function_allocations.push({
    id: "alloc-zone-io",
    function: "fn-zone-io",
    node: "node-zcu-front",
    domain: "domain-platform",
    resolved_owner: "team-platform",
    source_file: "allocations/platform.yaml",
  });
  model.budgets.compute.nodes["node-zcu-front"] = {
    id: "node-zcu-front",
    dimensions: {
      cpu_cores: { demand: 1, capacity: 4, utilization_pct: 25, status: "ok" },
      ram_mb: { demand: 128, capacity: 512, utilization_pct: 25, status: "ok" },
      flash_mb: { demand: 32, capacity: 128, utilization_pct: 25, status: "ok" },
    },
    max_utilization_pct: 25,
    status: "ok",
    functions: ["fn-zone-io"],
    partitions: {},
  };

  model.traceability = {
    "node-ccu": {
      entity_id: "node-ccu",
      kind: "node",
      layer: "physical",
      upstream: ["ch-ccu"],
      downstream: ["fn-perception", "fn-planning"],
      related: ["fn-perception", "fn-planning"],
    },
    "node-zcu-front": {
      entity_id: "node-zcu-front",
      kind: "node",
      layer: "physical",
      upstream: [],
      downstream: ["fn-zone-io"],
      related: ["fn-zone-io"],
    },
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
      upstream: ["fn-perception"],
      downstream: ["fn-planning"],
      related: ["fn-perception", "fn-planning"],
    },
    "fn-planning": {
      entity_id: "fn-planning",
      kind: "logical_function",
      layer: "logical",
      upstream: ["if-objects", "node-ccu"],
      downstream: [],
      related: ["if-objects", "node-ccu"],
    },
    "fn-zone-io": {
      entity_id: "fn-zone-io",
      kind: "logical_function",
      layer: "logical",
      upstream: ["node-zcu-front"],
      downstream: [],
      related: ["node-zcu-front"],
    },
  };

  model.layouts.allocation = {
    view: "allocation",
    nodes: {
      "node-ccu": { x: 80, y: 60 },
    },
  };

  return model;
}

describe("Allocation & Load View (Nested Node -> ComputePartition -> LogicalFunction Containers)", () => {
  it("nests ComputePartitions and LogicalFunctions inside Node containers with parent-before-child order, layout overrides, and 4D compute bars", async () => {
    const model = createAllocationFixture();

    const graph = buildAllocationGraph(model, { domainId: "", teamId: "" });
    const run1 = await layoutAllocationGraph(graph, model.layouts.allocation);
    const run2 = await layoutAllocationGraph(graph, model.layouts.allocation);

    expect(run1.nodes.map((n) => ({ id: n.id, position: n.position, parentId: n.parentId }))).toEqual(
      run2.nodes.map((n) => ({ id: n.id, position: n.position, parentId: n.parentId })),
    );

    const idxCcu = run1.nodes.findIndex((n) => n.id === "node-ccu");
    const idxPart = run1.nodes.findIndex((n) => n.id === "part-adas-soc");
    const idxPerc = run1.nodes.findIndex((n) => n.id === "fn-perception");
    const idxZcu = run1.nodes.findIndex((n) => n.id === "node-zcu-front");
    const idxZoneIo = run1.nodes.findIndex((n) => n.id === "fn-zone-io");

    // Strict React Flow parent-before-child ordering
    expect(idxCcu).toBeGreaterThanOrEqual(0);
    expect(idxPart).toBeGreaterThan(idxCcu);
    expect(idxPerc).toBeGreaterThan(idxPart);
    expect(idxZoneIo).toBeGreaterThan(idxZcu);

    const ccu = run1.nodes[idxCcu];
    expect(ccu.position).toEqual({ x: 80, y: 60 });
    expect(ccu.data.layoutSource).toBe("override");
    expect(ccu.data.status).toBe("error");
    expect(ccu.data.dimensions.map((d) => d.key)).toEqual([
      "cpu_cores",
      "ram_mb",
      "flash_mb",
      "npu_tops",
    ]);

    const part = run1.nodes[idxPart];
    expect(part.parentId).toBe("node-ccu");
    expect(part.data.status).toBe("error");

    const perc = run1.nodes[idxPerc];
    expect(perc.parentId).toBe("part-adas-soc");

    const zoneIo = run1.nodes[idxZoneIo];
    expect(zoneIo.parentId).toBe("node-zcu-front");
    expect(run1.edges.every((e) => e.markerEnd !== undefined)).toBe(true);

    // Traceability highlighting propagates cleanly across nested containers
    const chain = computeTraceabilityChain(model, "fn-perception");
    const highlighted = applyAllocationHighlights(run1, "", "fn-perception", chain);
    expect(highlighted.nodes.find((n) => n.id === "fn-perception")?.data.traceRole).toBe("selected");
    expect(highlighted.nodes.find((n) => n.id === "part-adas-soc")?.data.traceRole).toBe("upstream");
    expect(highlighted.nodes.find((n) => n.id === "node-ccu")?.data.traceRole).toBe("upstream");
    expect(highlighted.nodes.find((n) => n.id === "fn-planning")?.data.traceRole).toBe("downstream");
    expect(highlighted.nodes.find((n) => n.id === "node-zcu-front")?.data.traceRole).toBe("dimmed");
  });

  it("renders Allocation & Load tab with CPU/RAM/Flash/NPU utilization bars and highlights traceability without re-running ELKjs", async () => {
    const model = createAllocationFixture();
    const layoutSpy = vi.spyOn(allocationLayout, "layoutAllocationGraph");

    render(<ArctionShell mode="readonly" model={model} />);

    fireEvent.click(screen.getByRole("tab", { name: "Allocation & Load" }));

    const allocView = screen.getByTestId("allocation-load-view");
    await waitFor(() => {
      expect(allocView.getAttribute("data-layout-ready")).toBe("true");
      expect(screen.getByTestId("rf-node-node-ccu")).toBeTruthy();
      expect(screen.getByTestId("rf-node-part-adas-soc")).toBeTruthy();
      expect(screen.getByTestId("rf-node-fn-perception")).toBeTruthy();
      expect(screen.getByTestId("rf-node-node-zcu-front")).toBeTruthy();
    });

    const layoutCallsBefore = layoutSpy.mock.calls.length;
    expect(layoutCallsBefore).toBe(1);

    // ComputePartition renders 4 multi-dimensional utilization bars (CPU, RAM, Flash, NPU) with heatmap statuses
    const partCard = screen.getByTestId("rf-node-part-adas-soc");
    expect(partCard.getAttribute("data-parent-id")).toBe("node-ccu");
    expect(partCard.getAttribute("data-status")).toBe("error");
    const bars = within(partCard).getAllByRole("progressbar");
    expect(bars.map((b) => b.getAttribute("data-dimension"))).toEqual([
      "cpu_cores",
      "ram_mb",
      "flash_mb",
      "npu_tops",
    ]);
    expect(bars[0].getAttribute("data-status")).toBe("warning");
    expect(bars[2].getAttribute("data-status")).toBe("ok");
    expect(bars[3].getAttribute("data-status")).toBe("error");

    // Allocated LogicalFunction reports its ComputePartition parent
    expect(screen.getByTestId("rf-node-fn-perception").getAttribute("data-parent-id")).toBe(
      "part-adas-soc",
    );

    // Clicking part-adas-soc in Explorer opens inspector and highlights upstream Node & downstream functions synchronously
    fireEvent.click(screen.getByRole("button", { name: /ADAS SoC/i }));
    const inspector = screen.getByTestId("entity-inspector");
    expect(within(inspector).getByText("ADAS SoC")).toBeTruthy();
    expect(screen.getByTestId("rf-node-part-adas-soc").getAttribute("data-trace-role")).toBe("selected");
    expect(screen.getByTestId("rf-node-node-ccu").getAttribute("data-trace-role")).toBe("upstream");
    expect(screen.getByTestId("rf-node-fn-perception").getAttribute("data-trace-role")).toBe("downstream");
    expect(screen.getByTestId("rf-node-node-zcu-front").getAttribute("data-trace-role")).toBe("dimmed");
    expect(layoutSpy).toHaveBeenCalledTimes(layoutCallsBefore);
  });

  it("renders integrated switch hardware sub-block inside host Node, nests it in Explorer, and toggles cross-function interface edges", async () => {
    const model = createAllocationFixture();
    model.model.nodes.push({
      id: "node-eth-switch",
      name: "Central Ethernet Switch",
      kind: "switch",
      parent_node: "node-ccu",
      domain: "domain-platform",
      resolved_owner: "team-platform",
      power_draw: {},
      partitions: [],
      ports: [
        { id: "p1", name: "P1", technology: "ethernet", phy: "1000BASE-T1", max_bandwidth_mbps: 1000 },
        { id: "p2", name: "P2", technology: "ethernet", phy: "100BASE-TX", max_bandwidth_mbps: 100 },
      ],
      source_file: "physical/nodes/central-compute.yaml",
    });

    const graph = buildAllocationGraph(model, { domainId: "", teamId: "" });
    const laidOut = await layoutAllocationGraph(graph, model.layouts.allocation);

    const idxCcu = laidOut.nodes.findIndex((n) => n.id === "node-ccu");
    const idxSw = laidOut.nodes.findIndex((n) => n.id === "node-eth-switch");
    expect(idxSw).toBeGreaterThan(idxCcu);
    expect(laidOut.nodes[idxSw].parentId).toBe("node-ccu");
    expect(laidOut.nodes[idxSw].type).toBe("integratedSwitchBlock");

    // Default trace-only mode hides non-highlighted edges when nothing is selected
    const traceOnly = applyAllocationHighlights(laidOut, "", null, null, false);
    expect(traceOnly.edges.length).toBe(0);
    const allShown = applyAllocationHighlights(laidOut, "", null, null, true);
    expect(allShown.edges.length).toBe(laidOut.edges.length);

    render(<ArctionShell mode="readonly" model={model} />);
    fireEvent.click(screen.getByRole("tab", { name: "Allocation & Load" }));

    await waitFor(() => {
      expect(screen.getByTestId("rf-node-node-eth-switch")).toBeTruthy();
    });
    const swBlock = screen.getByTestId("rf-node-node-eth-switch");
    expect(swBlock.getAttribute("data-parent-id")).toBe("node-ccu");
    expect(swBlock.textContent).toContain("1000BASE-T1");
    expect(swBlock.textContent).toContain("100BASE-TX");

    // Verify integrated switch is nested under parent node-ccu inside the left Elements Explorer
    const explorer = screen.getByTestId("search-results");
    const ccuExplorerItem = explorer.querySelector('[data-entity-id="node-ccu"]');
    const ccuBranch = ccuExplorerItem?.closest(".arction-tree__node-branch");
    expect(ccuBranch).toBeTruthy();
    expect(ccuBranch?.querySelector('[data-entity-id="node-eth-switch"]')).toBeTruthy();

    // Toggle Interface Edges chip from On Select -> All
    const edgesToggle = screen.getByTestId("allocation-edges-toggle");
    expect(edgesToggle.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(edgesToggle);
    expect(edgesToggle.getAttribute("aria-pressed")).toBe("true");
  });
});
