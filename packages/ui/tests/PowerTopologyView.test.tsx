import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ArctionShell,
  applyPowerHighlights,
  buildPowerGraph,
  computeTraceabilityChain,
  layoutPowerGraph,
} from "../src/index";
import * as powerLayout from "../src/powerLayout";
import { createFixtureBundle } from "./fixtureModel";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function createCascadingPowerFixture() {
  const model = createFixtureBundle();

  // Add 48V rail -> PDU -> cascading 12V DC-DC primary feed to node-ccu (making node-ccu dual-fed N-1!)
  // plus a cascading channel from node-ccu (or PDU) to node-front-radar (single-fed)
  model.model.nodes.push({
    id: "node-pdu-primary",
    name: "Primary 48V PDU",
    kind: "pdu",
    domain: "domain-platform",
    resolved_owner: "team-platform",
    voltage_v: 48,
    power_draw: {
      sleep: { power_w: 0.2 },
      normal: { power_w: 6 },
      peak: { power_w: 10 },
    },
    partitions: [],
    source_file: "physical/nodes/pdu.yaml",
  });

  model.model.power_rails.push({
    id: "rail-48v",
    name: "48V Primary Rail",
    voltage_v: 48,
    max_current_a: 100,
    mode_limits: { sleep: { max_current_a: 0.1 } },
    domain: "domain-platform",
    resolved_owner: "team-platform",
    source_file: "physical/power/rails.yaml",
  });

  model.model.power_channels.push(
    {
      id: "ch-48v-pdu",
      name: "48V PDU Main Feed",
      source: "rail-48v",
      targets: ["node-pdu-primary"],
      voltage_v: 48,
      max_current_a: 80,
      mode_limits: {},
      domain: "domain-platform",
      resolved_owner: "team-platform",
      source_file: "physical/power/rails.yaml",
    },
    {
      id: "ch-pdu-ccu-primary",
      name: "CCU 12V Primary DC-DC Feed",
      source: "node-pdu-primary",
      targets: ["node-ccu"],
      voltage_v: 12,
      efficiency: 0.94,
      max_current_a: 25,
      mode_limits: {},
      domain: "domain-platform",
      resolved_owner: "team-platform",
      source_file: "physical/power/rails.yaml",
    },
    {
      id: "ch-pdu-radar",
      name: "Radar 12V eFuse Feed",
      source: "node-pdu-primary",
      targets: ["node-front-radar"],
      voltage_v: 12,
      efficiency: 0.92,
      max_current_a: 5,
      mode_limits: {},
      domain: "domain-adas",
      resolved_owner: "team-adas",
      source_file: "physical/power/rails.yaml",
    },
  );

  // Give rail-48v sleep warning and peak ok so mode switching visibly updates heatmap status
  // Include real power_rail_budget_warning problem matching arction-cli build-pages output
  // to ensure sleep-only warnings do not pollute normal/peak status badges.
  model.problems.push({
    code: "power_rail_budget_warning",
    severity: "warning",
    message: "PowerRail 'rail-48v' sleep current utilization 85.0% exceeds warning threshold",
    file: "physical/power/rails.yaml",
    entity_id: "rail-48v",
  });
  model.budgets.power.rails["rail-48v"] = {
    id: "rail-48v",
    voltage_v: 48,
    status: "warning",
    channels: ["ch-48v-pdu"],
    modes: {
      sleep: {
        power_w: 4.1,
        current_a: 0.085,
        max_power_w: null,
        max_current_a: 0.1,
        power_utilization_pct: null,
        current_utilization_pct: 85,
        utilization_pct: 85,
        status: "warning",
      },
      normal: {
        power_w: 78,
        current_a: 1.625,
        max_power_w: null,
        max_current_a: 100,
        power_utilization_pct: null,
        current_utilization_pct: 1.6,
        utilization_pct: 1.6,
        status: "ok",
      },
      peak: {
        power_w: 123,
        current_a: 2.563,
        max_power_w: null,
        max_current_a: 100,
        power_utilization_pct: null,
        current_utilization_pct: 2.6,
        utilization_pct: 2.6,
        status: "ok",
      },
    },
  };

  model.budgets.power.channels["ch-48v-pdu"] = {
    id: "ch-48v-pdu",
    source: "rail-48v",
    targets: ["node-pdu-primary"],
    voltage_v: 48,
    efficiency: 1,
    share_ratio: null,
    status: "ok",
    modes: {
      sleep: {
        power_w: 4.1,
        current_a: 0.085,
        max_power_w: null,
        max_current_a: 80,
        power_utilization_pct: null,
        current_utilization_pct: 0.1,
        utilization_pct: 0.1,
        status: "ok",
      },
      normal: {
        power_w: 78,
        current_a: 1.625,
        max_power_w: null,
        max_current_a: 80,
        power_utilization_pct: null,
        current_utilization_pct: 2,
        utilization_pct: 2,
        status: "ok",
      },
      peak: {
        power_w: 123,
        current_a: 2.563,
        max_power_w: null,
        max_current_a: 80,
        power_utilization_pct: null,
        current_utilization_pct: 3.2,
        utilization_pct: 3.2,
        status: "ok",
      },
    },
  };

  model.budgets.power.channels["ch-pdu-ccu-primary"] = {
    id: "ch-pdu-ccu-primary",
    source: "node-pdu-primary",
    targets: ["node-ccu"],
    voltage_v: 12,
    efficiency: 0.94,
    share_ratio: null,
    status: "ok",
    modes: {
      sleep: {
        power_w: 0.24,
        input_power_w: 0.255,
        current_a: 0.02,
        max_power_w: null,
        max_current_a: 25,
        power_utilization_pct: null,
        current_utilization_pct: 0.08,
        utilization_pct: 0.08,
        status: "ok",
      },
      normal: {
        power_w: 60,
        input_power_w: 63.83,
        current_a: 5,
        max_power_w: null,
        max_current_a: 25,
        power_utilization_pct: null,
        current_utilization_pct: 20,
        utilization_pct: 20,
        status: "ok",
      },
      peak: {
        power_w: 95,
        input_power_w: 101.06,
        current_a: 7.917,
        max_power_w: null,
        max_current_a: 25,
        power_utilization_pct: null,
        current_utilization_pct: 31.7,
        utilization_pct: 31.7,
        status: "ok",
      },
    },
  };

  model.budgets.power.channels["ch-pdu-radar"] = {
    id: "ch-pdu-radar",
    source: "node-pdu-primary",
    targets: ["node-front-radar"],
    voltage_v: 12,
    efficiency: 0.92,
    share_ratio: null,
    status: "ok",
    modes: {
      sleep: {
        power_w: 0.012,
        current_a: 0.001,
        max_power_w: null,
        max_current_a: 5,
        power_utilization_pct: null,
        current_utilization_pct: 0.02,
        utilization_pct: 0.02,
        status: "ok",
      },
      normal: {
        power_w: 7.5,
        current_a: 0.625,
        max_power_w: null,
        max_current_a: 5,
        power_utilization_pct: null,
        current_utilization_pct: 12.5,
        utilization_pct: 12.5,
        status: "ok",
      },
      peak: {
        power_w: 11,
        current_a: 0.917,
        max_power_w: null,
        max_current_a: 5,
        power_utilization_pct: null,
        current_utilization_pct: 18.3,
        utilization_pct: 18.3,
        status: "ok",
      },
    },
  };

  model.traceability = {
    "rail-48v": {
      entity_id: "rail-48v",
      kind: "power_rail",
      layer: "physical",
      upstream: [],
      downstream: ["ch-48v-pdu"],
      related: ["ch-48v-pdu"],
    },
    "ch-48v-pdu": {
      entity_id: "ch-48v-pdu",
      kind: "power_channel",
      layer: "physical",
      upstream: ["rail-48v"],
      downstream: ["node-pdu-primary"],
      related: ["rail-48v", "node-pdu-primary"],
    },
    "node-pdu-primary": {
      entity_id: "node-pdu-primary",
      kind: "node",
      layer: "physical",
      upstream: ["ch-48v-pdu"],
      downstream: ["ch-pdu-ccu-primary", "ch-pdu-radar"],
      related: ["ch-48v-pdu", "ch-pdu-ccu-primary", "ch-pdu-radar"],
    },
    "ch-pdu-ccu-primary": {
      entity_id: "ch-pdu-ccu-primary",
      kind: "power_channel",
      layer: "physical",
      upstream: ["node-pdu-primary"],
      downstream: ["node-ccu"],
      related: ["node-pdu-primary", "node-ccu"],
    },
    "ch-pdu-radar": {
      entity_id: "ch-pdu-radar",
      kind: "power_channel",
      layer: "physical",
      upstream: ["node-pdu-primary"],
      downstream: ["node-front-radar"],
      related: ["node-pdu-primary", "node-front-radar"],
    },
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
      upstream: ["ch-pdu-ccu-primary", "ch-ccu"],
      downstream: ["fn-perception", "fn-planning"],
      related: ["ch-pdu-ccu-primary", "ch-ccu"],
    },
    "node-front-radar": {
      entity_id: "node-front-radar",
      kind: "node",
      layer: "physical",
      upstream: ["ch-pdu-radar"],
      downstream: [],
      related: ["ch-pdu-radar"],
    },
  };

  model.layouts.power = {
    view: "power",
    nodes: {
      "rail-48v": { x: 100, y: 40 },
    },
  };

  return model;
}

describe("Power Topology View (Cascading Hierarchy, PowerMode Switcher, N-1 Redundancy)", () => {
  it("builds deterministic cascading PowerRail -> PowerChannel -> Node hierarchy with N-1 redundancy flags and PowerMode loads", async () => {
    const model = createCascadingPowerFixture();

    const graph = buildPowerGraph(model, { domainId: "", teamId: "" }, "normal");
    const run1 = await layoutPowerGraph(graph, model.layouts.power);
    const run2 = await layoutPowerGraph(graph, model.layouts.power);

    expect(run1.nodes.map((n) => ({ id: n.id, position: n.position }))).toEqual(
      run2.nodes.map((n) => ({ id: n.id, position: n.position })),
    );

    // Override applied to rail-48v
    const rail48 = run1.nodes.find((n) => n.id === "rail-48v");
    expect(rail48?.position).toEqual({ x: 100, y: 40 });
    expect(rail48?.data.layoutSource).toBe("override");
    expect(rail48?.data.status).toBe("ok");

    // Dual-fed N-1 redundant node-ccu (supplied by ch-pdu-ccu-primary and ch-ccu)
    const ccu = run1.nodes.find((n) => n.id === "node-ccu");
    expect(ccu?.data.isRedundant).toBe(true);
    expect(ccu?.data.redundancyLabel).toContain("N-1");
    expect(ccu?.data.powerChannelCount).toBe(2);

    // Feeding channels for dual-fed node-ccu are marked redundant N-1 100%
    const chPrimary = run1.nodes.find((n) => n.id === "ch-pdu-ccu-primary");
    expect(chPrimary?.data.isRedundant).toBe(true);
    expect(chPrimary?.data.redundancyLabel).toContain("N-1");
    expect(chPrimary?.data.efficiencyPct).toBe(94);

    // Single-fed node-front-radar is NOT redundant
    const radar = run1.nodes.find((n) => n.id === "node-front-radar");
    expect(radar?.data.isRedundant).toBe(false);

    // Cascading edges: rail-48v -> ch-48v-pdu -> node-pdu-primary -> ch-pdu-ccu-primary -> node-ccu
    expect(run1.edges.some((e) => e.source === "rail-48v" && e.target === "ch-48v-pdu")).toBe(true);
    expect(run1.edges.some((e) => e.source === "ch-48v-pdu" && e.target === "node-pdu-primary")).toBe(true);
    expect(run1.edges.some((e) => e.source === "node-pdu-primary" && e.target === "ch-pdu-ccu-primary")).toBe(true);
    const ccuFeedEdge = run1.edges.find((e) => e.source === "ch-pdu-ccu-primary" && e.target === "node-ccu");
    expect(ccuFeedEdge?.data?.isRedundant).toBe(true);
    expect(ccuFeedEdge?.markerEnd).toBeDefined();

    // Updating mode to sleep updates rail-48v to warning & dark current synchronously
    const chain = computeTraceabilityChain(model, "node-ccu");
    const sleepView = applyPowerHighlights(run1, model, "sleep", "", "node-ccu", chain);
    const rail48Sleep = sleepView.nodes.find((n) => n.id === "rail-48v");
    expect(rail48Sleep?.data.status).toBe("warning");
    expect(rail48Sleep?.data.metricText).toContain("0.085 A");
    expect(rail48Sleep?.data.traceRole).toBe("upstream");
    expect(sleepView.nodes.find((n) => n.id === "node-front-radar")?.data.traceRole).toBe("dimmed");
  });

  it("switches PowerMode in Power Topology without re-running ELKjs, syncs with BudgetDashboard, and highlights N-1 feeds & traceability", async () => {
    const model = createCascadingPowerFixture();
    const layoutSpy = vi.spyOn(powerLayout, "layoutPowerGraph");

    render(<ArctionShell mode="readonly" model={model} />);

    fireEvent.click(screen.getByRole("tab", { name: "Power Topology" }));

    const powerView = screen.getByTestId("power-topology-view");
    await waitFor(() => {
      expect(powerView.getAttribute("data-layout-ready")).toBe("true");
      expect(screen.getByTestId("rf-node-rail-48v")).toBeTruthy();
      expect(screen.getByTestId("rf-node-node-ccu")).toBeTruthy();
    });

    const layoutCallsBefore = layoutSpy.mock.calls.length;
    expect(layoutCallsBefore).toBe(1);

    // Dual-fed N-1 badge visible on node-ccu and its channels
    const ccuCard = screen.getByTestId("rf-node-node-ccu");
    expect(ccuCard.getAttribute("data-redundant")).toBe("true");
    expect(ccuCard.textContent).toContain("N-1");

    // Initially normal mode: rail-48v is ok and shows 78.00 W (sleep-only problem must not pollute normal)
    const rail48Card = screen.getByTestId("rf-node-rail-48v");
    expect(rail48Card.getAttribute("data-status")).toBe("ok");
    expect(rail48Card.textContent).toContain("78.00 W");

    // Clicking rail-48v in normal mode must also show ok in EntityInspectorDrawer
    fireEvent.click(rail48Card);
    const inspectorBadge = () =>
      screen
        .getByTestId("entity-inspector")
        .querySelector(".arction-inspector__badges .arction-badge")?.textContent;
    expect(inspectorBadge()).toBe("ok");

    // Switch PowerMode to sleep inside Power Topology toolbar -> updates loads/status synchronously & syncs dashboard
    const modeSelect = within(powerView).getByLabelText("Power Mode");
    fireEvent.change(modeSelect, { target: { value: "sleep" } });

    expect(screen.getByTestId("rf-node-rail-48v").getAttribute("data-status")).toBe("warning");
    expect(screen.getByTestId("rf-node-rail-48v").textContent).toContain("0.085 A");
    expect(inspectorBadge()).toBe("warning");
    expect(layoutSpy).toHaveBeenCalledTimes(layoutCallsBefore);

    // BudgetDashboard Power Mode selector is synced to sleep
    const dashboardPower = within(screen.getByTestId("budget-dashboard")).getByTestId(
      "budget-power-section",
    );
    expect(
      (within(dashboardPower).getByLabelText("Power Mode") as HTMLSelectElement).value,
    ).toBe("sleep");

    // Select node-pdu-primary -> highlights rail-48v upstream, ch-pdu-ccu-primary & node-ccu downstream, dims rail-12v
    fireEvent.click(
      within(screen.getByTestId("search-results")).getByRole("button", {
        name: /Primary 48V PDU/i,
      }),
    );
    expect(screen.getByTestId("entity-inspector")).toBeTruthy();
    expect(screen.getByTestId("rf-node-node-pdu-primary").getAttribute("data-trace-role")).toBe("selected");
    expect(screen.getByTestId("rf-node-rail-48v").getAttribute("data-trace-role")).toBe("upstream");
    expect(screen.getByTestId("rf-node-ch-pdu-ccu-primary").getAttribute("data-trace-role")).toBe("downstream");
    expect(screen.getByTestId("rf-node-node-ccu").getAttribute("data-trace-role")).toBe("downstream");
    expect(screen.getByTestId("rf-node-rail-12v").getAttribute("data-trace-role")).toBe("dimmed");
    expect(layoutSpy).toHaveBeenCalledTimes(layoutCallsBefore);
  });
});

it("folds a rail while retaining loads supplied by another feed", async () => {
  render(<ArctionShell model={createCascadingPowerFixture()} mode="readonly" initialView="power" />);
  const rail = await screen.findByTestId("rf-node-rail-48v");
  fireEvent.click(within(rail).getByRole("button",{name:/Collapse/}));
  await waitFor(() => expect(screen.queryByTestId("rf-node-ch-48v-pdu")).toBeNull());
  expect(screen.queryByTestId("rf-node-node-pdu-primary")).toBeNull();
  expect(screen.getByTestId("rf-node-node-ccu")).toBeTruthy();
  fireEvent.click(within(screen.getByTestId("rf-node-rail-48v")).getByRole("button",{name:/Expand/}));
  await screen.findByTestId("rf-node-ch-48v-pdu");
});

it.each(["desktop", "readonly"] as const)("reveals an integrated switch without its own feed on demand in %s", async mode => {
  const model = createCascadingPowerFixture();
  model.model.nodes.push({
    ...model.model.nodes[1], id: "sw", name: "Integrated switch", kind: "switch", parent_node: "node-ccu",
  });
  render(<ArctionShell mode={mode} model={model} />);
  fireEvent.click(screen.getByRole("tab", { name: "Power Topology" }));
  await screen.findByTestId("rf-node-node-pdu-primary");
  expect(screen.queryByTestId("rf-node-sw")).toBeNull();
  const toggle = screen.getByRole("checkbox", { name: "Show unconnected nodes (1)" });
  fireEvent.click(toggle);
  await screen.findByTestId("rf-node-sw");
  fireEvent.click(toggle);
  await waitFor(() => expect(screen.queryByTestId("rf-node-sw")).toBeNull());
});
