import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ArctionShell } from "../src/index";
import { createFixtureBundle } from "./fixtureModel";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("ArctionShell", () => {
  it("renders readonly viewer mode with project name", () => {
    render(<ArctionShell mode="readonly" projectName="Vehicle E/E" />);
    expect(screen.getByRole("img", { name: "Arction logo" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Vehicle E/E" })).toBeTruthy();
    expect(screen.getByText("Mode: Read-Only Viewer")).toBeTruthy();
  });

  it("renders desktop mode", () => {
    render(<ArctionShell mode="desktop" />);
    expect(screen.getByRole("img", { name: "Arction logo" })).toBeTruthy();
    expect(screen.getByText("Mode: Desktop IDE")).toBeTruthy();
  });

  it("renders loaded model in strict readonly mode with Budget dashboard matching model.json", () => {
    const model = createFixtureBundle();
    // Add an unbounded healthy link, a watt-limited power mode, and two problems sharing code+entity_id
    model.budgets.network.links["link-unbounded-tap"] = {
      id: "link-unbounded-tap",
      avg_mbps: 1.2,
      peak_mbps: 1.5,
      max_bandwidth_mbps: null,
      avg_utilization_pct: null,
      peak_utilization_pct: null,
      status: "ok",
      interfaces: [],
    };
    model.budgets.power.rails["rail-12v"].modes.normal.max_power_w = 120;
    model.budgets.power.channels["ch-ccu"].modes.normal.max_power_w = 100;
    model.problems.push({
      code: "compute_partition_budget_warning",
      severity: "warning",
      message: "ComputePartition 'part-adas-soc' cpu_cores exceeds warning threshold",
      file: "physical/nodes/compute.yaml",
      line: null,
      entity_id: "part-adas-soc",
    });

    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    render(<ArctionShell mode="readonly" model={model} />);

    // No duplicate React key warnings for same-entity, same-code problems
    expect(consoleErrorSpy).not.toHaveBeenCalled();

    // Project header and strict read-only enforcement (zero edit/save controls)
    expect(screen.getByRole("heading", { name: "Demo Zonal Vehicle E/E" })).toBeTruthy();
    expect(screen.getByText("Mode: Read-Only Viewer")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /save|edit|delete|add|create/i })).toBeNull();

    // Budget dashboard displays Error & Warning counts matching model.json
    const dashboard = screen.getByTestId("budget-dashboard");
    expect(within(dashboard).getByTestId("summary-error-count").textContent).toBe("1");
    expect(within(dashboard).getByTestId("summary-warning-count").textContent).toBe("2");

    // Live network (including healthy unbounded links) and compute figures
    const netSection = within(dashboard).getByTestId("budget-network-section");
    expect(within(netSection).getByText("net-canfd-front")).toBeTruthy();
    expect(within(netSection).getByText(/76\.4%/)).toBeTruthy();
    expect(within(netSection).getByText("link-unbounded-tap")).toBeTruthy();
    expect(within(netSection).getByText(/1\.5 Mbps \/ unbounded/)).toBeTruthy();

    const computeSection = within(dashboard).getByTestId("budget-compute-section");
    expect(within(computeSection).getByText("part-adas-soc")).toBeTruthy();
    expect(within(computeSection).getAllByText(/76\.0%/).length).toBeGreaterThanOrEqual(1);

    // Power section shows both max_power_w and max_current_a on rails and channels
    const powerSection = within(dashboard).getByTestId("budget-power-section");
    expect(within(powerSection).getByText(/60\.00 W \/ 120\.0 W/)).toBeTruthy();
    expect(within(powerSection).getByText(/60\.00 W \/ 100\.0 W/)).toBeTruthy();
    expect(within(powerSection).getByText(/5\.00 A \/ 25\.00 A/)).toBeTruthy();

    // Switch PowerMode to sleep: both rail AND low-utilization (<20%) PowerChannel remain visible
    const modeSelect = within(powerSection).getByLabelText("Power Mode");
    fireEvent.change(modeSelect, { target: { value: "sleep" } });
    expect(within(powerSection).getByText("ch-ccu")).toBeTruthy();
    expect(within(powerSection).getByText(/0\.02 A \/ 0\.08 A \(25\.0%\)/)).toBeTruthy();
    expect(within(powerSection).getByText(/0\.02 A \/ 25\.00 A \(0\.1%\)/)).toBeTruthy();
  });

  it("supports global search (including Allocation entities), Domain/Team filtering, and keyboard-accessible selection", () => {
    const model = createFixtureBundle();
    // Drop inline resolved_owner on one entity to verify fallback to top-level resolved_owners
    model.model.power_rails[0].resolved_owner = null;
    model.resolved_owners["rail-12v"] = "team-platform";

    render(<ArctionShell mode="readonly" model={model} />);

    // Global search finds entities across Logical, Physical, and Allocation layers
    const searchInput = screen.getByRole("searchbox", { name: /search/i });
    fireEvent.change(searchInput, { target: { value: "Radar" } });

    const results = screen.getByTestId("search-results");
    expect(within(results).getByText("Front 77GHz Radar")).toBeTruthy();
    expect(within(results).getByText("Front Radar CAN-FD Tap")).toBeTruthy();
    expect(within(results).queryByText("Ethernet 10G Backbone")).toBeNull();

    // Allocation entities are searchable
    fireEvent.change(searchInput, { target: { value: "alloc-perception" } });
    expect(within(results).getByText("alloc-perception")).toBeTruthy();
    fireEvent.change(searchInput, { target: { value: "route-objects" } });
    expect(within(results).getByText("route-objects")).toBeTruthy();

    // Explorer items are focusable buttons with aria-pressed state
    const routeButton = within(results).getByRole("button", { name: /route-objects/i });
    expect(routeButton.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(routeButton);
    expect(routeButton.getAttribute("aria-pressed")).toBe("true");

    // Clear search and filter by Domain = ADAS
    fireEvent.change(searchInput, { target: { value: "" } });
    const domainFilter = screen.getByLabelText("Domain Filter");
    fireEvent.change(domainFilter, { target: { value: "domain-adas" } });

    const filteredResults = screen.getByTestId("search-results");
    expect(within(filteredResults).getByText("Front Perception")).toBeTruthy();
    expect(within(filteredResults).getByText("Front 77GHz Radar")).toBeTruthy();
    expect(within(filteredResults).getByText("alloc-perception")).toBeTruthy();
    expect(within(filteredResults).queryByText("Central Compute Unit")).toBeNull();

    // Filter by Team = Platform Team while resetting Domain to all (verifies top-level resolved_owners fallback)
    fireEvent.change(domainFilter, { target: { value: "" } });
    const teamFilter = screen.getByLabelText("Team Filter");
    fireEvent.change(teamFilter, { target: { value: "team-platform" } });

    const teamResults = screen.getByTestId("search-results");
    expect(within(teamResults).getByText("Central Compute Unit")).toBeTruthy();
    expect(within(teamResults).getByText("12V Auxiliary Rail")).toBeTruthy();
    expect(within(teamResults).queryByText("Front 77GHz Radar")).toBeNull();
  });

  it("renders a collapsible hierarchical Elements explorer grouped by Layer -> Kind -> Elements with ComputePartitions nested under Nodes", () => {
    const model = createFixtureBundle();
    render(<ArctionShell mode="readonly" model={model} />);

    const results = screen.getByTestId("search-results");
    const logicalLayer = results.querySelector('[data-explorer-layer="logical"]') as HTMLElement;
    const physicalLayer = results.querySelector('[data-explorer-layer="physical"]') as HTMLElement;
    const allocationLayer = results.querySelector('[data-explorer-layer="allocation"]') as HTMLElement;

    expect(logicalLayer).toBeTruthy();
    expect(physicalLayer).toBeTruthy();
    expect(allocationLayer).toBeTruthy();

    // ComputePartition is nested inside its parent Node branch
    const ccuNestedList = within(physicalLayer).getByRole("list", {
      name: /Central Compute Unit nested elements/i,
    });
    expect(within(ccuNestedList).getByText("ADAS SoC")).toBeTruthy();

    // Collapse Physical layer -> hides Nodes and Networks
    const physicalToggle = within(physicalLayer).getByRole("button", { name: /Physical/i });
    expect(physicalToggle.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(physicalToggle);
    expect(physicalToggle.getAttribute("aria-expanded")).toBe("false");
    expect(within(results).queryByText("Central Compute Unit")).toBeNull();

    // Searching auto-expands matching groups even while collapsed, and hides non-matching layers
    const searchInput = screen.getByRole("searchbox", { name: /search/i });
    fireEvent.change(searchInput, { target: { value: "ADAS SoC" } });
    expect(within(results).getByText("ADAS SoC")).toBeTruthy();
    expect(results.querySelector('[data-explorer-layer="logical"]')).toBeNull();
    expect(results.querySelector('[data-explorer-layer="allocation"]')).toBeNull();
  });

  it("merges non-threshold problems into BudgetDashboard badges for PowerRail, PowerChannel, Network, Link, Node, and ComputePartition", () => {
    const model = createFixtureBundle();
    // Set base threshold statuses to "ok" so only problems drive status changes
    model.budgets.network.networks["net-eth-backbone"].status = "ok";
    model.budgets.network.links["link-ccu-eth"].status = "ok";
    model.budgets.power.rails["rail-12v"].status = "ok";
    model.budgets.power.rails["rail-12v"].modes.normal.status = "ok";
    model.budgets.power.rails["rail-12v"].modes.sleep.status = "ok";
    model.budgets.power.channels["ch-ccu"].status = "ok";
    model.budgets.power.channels["ch-ccu"].modes.normal.status = "ok";
    model.budgets.power.channels["ch-ccu"].modes.sleep.status = "ok";
    model.budgets.compute.nodes["node-ccu"].status = "ok";
    model.budgets.compute.nodes["node-ccu"].partitions["part-adas-soc"].status = "ok";

    model.problems = [
      // Non-mode power problems -> must show error in BudgetDashboard across all PowerModes
      {
        code: "power_topology_cycle",
        severity: "error",
        message: "Power topology cycle involving rail-12v",
        entity_id: "rail-12v",
      },
      {
        code: "voltage_domain_mismatch",
        severity: "error",
        message: "Voltage domain mismatch on ch-ccu",
        entity_id: "ch-ccu",
      },
      // Mode-specific power threshold problem in another mode -> must NOT override healthy normal mode
      {
        code: "power_rail_budget_exceeded",
        severity: "error",
        message: "Peak mode exceeded on rail-48v",
        entity_id: "rail-48v",
      },
      // Non-threshold problems on Network, Link, Node, ComputePartition
      {
        code: "missing_owner",
        severity: "error",
        message: "Network missing owner",
        entity_id: "net-eth-backbone",
      },
      {
        code: "duplicate_port_binding",
        severity: "error",
        message: "Duplicate port binding on link-ccu-eth",
        entity_id: "link-ccu-eth",
      },
      {
        code: "unresolved_reference",
        severity: "error",
        message: "Broken parent_node on node-ccu",
        entity_id: "node-ccu",
      },
      {
        code: "duplicate_partition_id",
        severity: "warning",
        message: "Duplicate partition warning",
        entity_id: "part-adas-soc",
      },
    ];
    model.budgets.power.rails["rail-48v"] = {
      id: "rail-48v",
      voltage_v: 48,
      status: "error",
      channels: [],
      modes: {
        normal: {
          power_w: 10,
          current_a: 0.2,
          max_power_w: 500,
          max_current_a: 10,
          power_utilization_pct: 2,
          current_utilization_pct: 2,
          utilization_pct: 2,
          status: "ok",
        },
        sleep: {
          power_w: 1,
          current_a: 0.02,
          max_power_w: 50,
          max_current_a: 1,
          power_utilization_pct: 2,
          current_utilization_pct: 2,
          utilization_pct: 2,
          status: "ok",
        },
      },
    };

    render(<ArctionShell mode="readonly" model={model} />);
    const dashboard = screen.getByTestId("budget-dashboard");

    const rowStatus = (entityId: string) =>
      dashboard.querySelector(`[data-entity-id="${entityId}"]`)?.getAttribute("data-status");

    expect(rowStatus("rail-12v")).toBe("error");
    expect(rowStatus("ch-ccu")).toBe("error");
    // Mode-specific power_rail_budget_exceeded does NOT override healthy normal mode
    expect(rowStatus("rail-48v")).toBe("ok");
    expect(rowStatus("net-eth-backbone")).toBe("error");
    expect(rowStatus("link-ccu-eth")).toBe("error");
    expect(rowStatus("node-ccu")).toBe("error");
    expect(rowStatus("part-adas-soc")).toBe("warning");
  });
});

it("shows LIN and light Gigabit traffic in capacity units without losing small loads", async () => {
  const bundle = createFixtureBundle();
  Object.assign(bundle.budgets.network.networks["net-canfd-front"],
    { peak_mbps: 0.00192, max_bandwidth_mbps: 0.0192, peak_utilization_pct: 10 });
  Object.assign(bundle.budgets.network.networks["net-eth-backbone"],
    { peak_mbps: 0.00192, max_bandwidth_mbps: 1000 });
  Object.assign(bundle.budgets.network.links["link-ccu-eth"],
    { peak_mbps: 3.8163, max_bandwidth_mbps: 5 });
  render(<ArctionShell mode="readonly" model={bundle} />);
  const budget = screen.getByTestId("budget-network-section");
  expect(budget.textContent).toContain("3.82 / 5 Mbps");
  expect(budget.textContent).toContain("1.92 / 19.2 kbps (10.0%)");
  expect(budget.textContent).toContain("1.92 kbps / 1 Gbps");
  expect((await screen.findByTestId("rf-node-net-canfd-front")).textContent).toContain("1.92 / 19.2 kbps");
});

it("prioritizes the active view, preserves manual folds and locates budget rows and problems", async () => {
  render(<ArctionShell model={createFixtureBundle()} mode="readonly" />);
  const dashboard = screen.getByTestId("budget-dashboard");
  const section = (name:string) => within(dashboard).getByTestId("budget-"+name+"-section") as HTMLDetailsElement;
  const first = () => dashboard.querySelector("details");
  expect(first()).toBe(section("network"));
  expect(section("network").open).toBe(true);
  expect(section("power").open).toBe(false);
  const links = within(dashboard).getByText(/Bus Access Links/).closest("details")!;
  expect(links.open).toBe(false);
  fireEvent.click(links.querySelector("summary")!);
  expect(links.querySelector("li")?.dataset.entityId).toBe("link-radar-canfd");
  fireEvent.change(within(dashboard).getByLabelText("Sort budgets"), {target:{value:"id"}});
  expect(links.open).toBe(true);
  expect(links.querySelector("li")?.dataset.entityId).toBe("link-ccu-eth");
  fireEvent.click(screen.getByRole("tab",{name:"Power Topology"}));
  expect(first()).toBe(section("power"));
  expect(section("power").open).toBe(true);
  fireEvent.click(within(dashboard).getByText("ch-ccu"));
  expect(screen.getByTestId("entity-inspector").dataset.entityId).toBe("ch-ccu");
  fireEvent.click(screen.getByRole("button",{name:"Budget"}));
  fireEvent.click(within(screen.getByTestId("problems-section")).getByText("link_budget_exceeded"));
  expect(screen.getByTestId("entity-inspector").dataset.entityId).toBe("link-radar-canfd");
  expect(screen.getByRole("tab",{name:"Communication Topology"}).getAttribute("aria-selected")).toBe("true");
  await screen.findByTestId("rf-node-net-canfd-front");
});

it("clears filters on a guide jump and does not focus later selections", async () => {
  const model = createFixtureBundle();
  const props = {mode:"desktop" as const, model};
  const {rerender} = render(<ArctionShell {...props} />);
  const domain = screen.getByLabelText("Domain Filter") as HTMLSelectElement;
  fireEvent.change(domain,{target:{value:"domain-adas"}});
  const locateRequest = {id:"net-eth-backbone"};
  rerender(<ArctionShell {...props} selectedEntityId={locateRequest.id} locateRequest={locateRequest} />);
  expect(domain.value).toBe("");
  expect(screen.getByRole("button",{name:"Focus"}).getAttribute("aria-pressed")).toBe("true");
  rerender(<ArctionShell {...props} selectedEntityId="fn-perception" locateRequest={locateRequest} />);
  fireEvent.click(screen.getByRole("tab",{name:"Logical Interfaces"}));
  expect(screen.getByRole("button",{name:"Focus"}).getAttribute("aria-pressed")).toBe("false");
});

it("focuses an allocation problem on its function while inspecting the allocation", async () => {
  const model = createFixtureBundle();
  model.problems.push({...model.problems[0],code:"invalid_allocation",entity_id:"alloc-perception"});
  render(<ArctionShell model={model} mode="readonly" />);
  fireEvent.click(within(screen.getByTestId("problems-section")).getByText("invalid_allocation"));
  expect(screen.getByTestId("entity-inspector").dataset.entityId).toBe("alloc-perception");
  const fn = await screen.findByTestId("rf-node-fn-perception");
  expect(fn.getAttribute("data-trace-role")).toBe("selected");
});

it("switches to Logical Interfaces when locating a DataElement problem", () => {
  const model = createFixtureBundle();
  model.schema_version = 2;
  const signal = model.model.interfaces[0];
  signal.kind = "signal";
  signal.data_elements = [{ id: "de-speed", name: "Vehicle Speed", type: "uint", length_bits: 16 }];
  model.problems.push({
    code: "missing_element_mapping",
    severity: "error",
    message: "DataElement 'de-speed' is not mapped to any PDU",
    file: signal.source_file,
    line: 10,
    entity_id: "de-speed",
  });
  render(<ArctionShell model={model} mode="readonly" />);
  fireEvent.click(within(screen.getByTestId("problems-section")).getByText("missing_element_mapping"));
  expect(screen.getByTestId("entity-inspector").dataset.entityId).toBe("de-speed");
  expect(screen.getByRole("tab", { name: "Logical Interfaces" }).getAttribute("aria-selected")).toBe("true");
});

it.each(["Communication Topology", "Power Topology"])(
  "temporarily reveals just the unconnected node selected in Elements on %s before wiring exists",
  async name => {
    const model = createFixtureBundle();
    model.model.links = [];
    model.model.networks = [];
    model.model.power_channels = [];
    render(<ArctionShell mode="desktop" model={model} />);
    fireEvent.click(screen.getByRole("tab", { name }));
    const explorer = screen.getByTestId("search-results");
    const select = (id: string) => fireEvent.click(explorer.querySelector(`[data-entity-id="${id}"] button`)!);
    select("node-front-radar");
    await screen.findByTestId("rf-node-node-front-radar");
    expect(screen.queryByTestId("rf-node-node-ccu")).toBeNull();
    const toggle = screen.getByRole("checkbox", { name: "Show unconnected nodes (2)" }) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    select("node-ccu");
    await screen.findByTestId("rf-node-node-ccu");
    await waitFor(() => expect(screen.queryByTestId("rf-node-node-front-radar")).toBeNull());
    fireEvent.click(toggle);
    await screen.findByTestId("rf-node-node-front-radar");
  },
);

it.each(["Communication Topology", "Power Topology"])(
  "groups unconnected devices to the right without shifting the wired layout in %s",
  async name => {
    const model = createFixtureBundle();
    model.model.power_channels[0].targets.push("node-front-radar");
    for (const id of ["spare-a", "spare-b"]) {
      model.model.nodes.push({ ...model.model.nodes[1], id, name: id });
    }
    render(<ArctionShell mode="readonly" model={model} />);
    fireEvent.click(screen.getByRole("tab", { name }));
    const radar = await screen.findByTestId("rf-node-node-front-radar");
    const position = [radar.dataset.x, radar.dataset.y];
    fireEvent.click(screen.getByRole("checkbox", { name: "Show unconnected nodes (2)" }));
    const a = await screen.findByTestId("rf-node-spare-a");
    const b = screen.getByTestId("rf-node-spare-b");
    const wired = screen.getByTestId("rf-node-node-front-radar");
    expect([wired.dataset.x, wired.dataset.y]).toEqual(position);
    expect(Number(a.dataset.x)).toBeGreaterThan(Number(wired.dataset.x) + 200);
    expect(a.dataset.x).toBe(b.dataset.x);
    expect(Number(b.dataset.y)).toBeGreaterThan(Number(a.dataset.y) + 100);
  },
);

it("does not carry an unconnected node reveal to another topology or keep it after hiding spares", async () => {
  render(<ArctionShell mode="desktop" model={createFixtureBundle()} />);
  const id = "rf-node-node-front-radar";
  fireEvent.click(await screen.findByTestId(id));
  fireEvent.click(screen.getByRole("tab", { name: "Power Topology" }));
  await screen.findByTestId("rf-node-node-ccu");
  expect(screen.queryByTestId(id)).toBeNull();
  const toggle = screen.getByRole("checkbox", { name: "Show unconnected nodes (1)" });
  fireEvent.click(toggle);
  fireEvent.click(await screen.findByTestId(id));
  fireEvent.click(toggle);
  await waitFor(() => expect(screen.queryByTestId(id)).toBeNull());
});

it.each(["communication", "power"] as const)(
  "reveals a newly created unconnected device outside the %s scope without resetting the filter",
  async initialView => {
    const model = createFixtureBundle();
    const props = { mode: "desktop" as const, model, initialView };
    const { rerender } = render(<ArctionShell {...props} selectedEntityId={null} />);
    const domain = screen.getByLabelText("Domain Filter") as HTMLSelectElement;
    fireEvent.change(domain, { target: { value: "domain-platform" } });
    const updated = createFixtureBundle();
    updated.model.nodes.push({ ...updated.model.nodes[1], id: "new-adas", name: "ADAS spare" });
    rerender(<ArctionShell {...props} model={updated} selectedEntityId="new-adas"
      locateRequest={{ id: "new-adas", createdNode: true }} />);
    await screen.findByTestId("rf-node-new-adas");
    expect(domain.value).toBe("domain-platform");
    expect(screen.queryByTestId("rf-node-node-front-radar")).toBeNull();
  },
);

it.each(["communication", "power"] as const)(
  "reserves saved positions before placing other unconnected devices in %s",
  async initialView => {
    const model = createFixtureBundle();
    model.model.nodes = ["a", "b"].map(id => ({ ...model.model.nodes[1], id, name: id }));
    model.model.links = [];
    model.model.networks = [];
    model.model.power_channels = [];
    model.model.power_rails = [];
    model.layouts[initialView] = { view: initialView, nodes: { b: { x: 72, y: 40, width: 300, height: 240 } } };
    render(<ArctionShell mode="desktop" initialView={initialView} model={model} />);
    fireEvent.click(screen.getByRole("checkbox", { name: "Show unconnected nodes (2)" }));
    const saved = await screen.findByTestId("rf-node-b");
    expect([saved.dataset.x, saved.dataset.y]).toEqual(["72", "40"]);
    expect(Number(screen.getByTestId("rf-node-a").dataset.y)).toBeGreaterThan(280);
    expect(saved.closest<HTMLElement>(".react-flow__node")?.style.height).toBe("240px");
  },
);

it("rounds computed traffic in the Inspector and preserves the original route precision", async () => {
  const bundle = createFixtureBundle();
  bundle.budgets.network.routes["if-objects"] = {
    interface_id: "if-objects", kind: "inferred", avg_mbps: 0.00192, peak_mbps: 2.71005,
    traversed_networks: ["net-canfd-front"], traversed_links: [],
  };
  render(<ArctionShell mode="readonly" model={bundle} />);
  await screen.findByTestId("rf-node-net-canfd-front");
  fireEvent.click(within(screen.getByTestId("search-results")).getByText("Detected Objects"));
  expect(screen.getByTestId("entity-inspector").textContent).toContain("avg 1.92 kbps · peak 2.71 Mbps");
  expect(bundle.budgets.network.routes["if-objects"].peak_mbps).toBe(2.71005);
});
