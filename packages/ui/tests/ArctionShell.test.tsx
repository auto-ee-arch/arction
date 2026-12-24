import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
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
    // Add an unbounded healthy link, a watt-limited power mode, and two diagnostics sharing code+entity_id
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
    model.diagnostics.push({
      code: "compute_partition_budget_warning",
      severity: "warning",
      message: "ComputePartition 'part-adas-soc' cpu_cores exceeds warning threshold",
      file: "physical/nodes/compute.yaml",
      line: null,
      entity_id: "part-adas-soc",
    });

    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    render(<ArctionShell mode="readonly" model={model} />);

    // No duplicate React key warnings for same-entity, same-code diagnostics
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
    expect(within(netSection).getByText(/1\.50 \/ unbounded/)).toBeTruthy();

    const computeSection = within(dashboard).getByTestId("budget-compute-section");
    expect(within(computeSection).getByText("part-adas-soc")).toBeTruthy();
    expect(within(computeSection).getAllByText(/76\.0%/).length).toBeGreaterThanOrEqual(1);

    // Power section shows both max_power_w and max_current_a on rails and channels
    const powerSection = within(dashboard).getByTestId("budget-power-section");
    expect(within(powerSection).getByText(/60\.00 W \/ 120\.0 W/)).toBeTruthy();
    expect(within(powerSection).getByText(/60\.00 W \/ 100\.0 W/)).toBeTruthy();
    expect(within(powerSection).getByText(/5\.000 A \/ 25\.000 A/)).toBeTruthy();

    // Switch PowerMode to sleep: both rail AND low-utilization (<20%) PowerChannel remain visible
    const modeSelect = within(powerSection).getByLabelText("Power Mode");
    fireEvent.change(modeSelect, { target: { value: "sleep" } });
    expect(within(powerSection).getByText("ch-ccu")).toBeTruthy();
    expect(within(powerSection).getByText(/0\.020 A \/ 0\.080 A \(25\.0%\)/)).toBeTruthy();
    expect(within(powerSection).getByText(/0\.020 A \/ 25\.000 A \(0\.1%\)/)).toBeTruthy();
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
});
