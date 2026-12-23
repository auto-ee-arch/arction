import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { ArctionShell } from "../src/index";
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

describe("ArctionShell", () => {
  it("renders readonly viewer mode with project name", () => {
    render(<ArctionShell mode="readonly" projectName="Vehicle E/E" />);
    expect(screen.getByRole("heading", { name: "Vehicle E/E" })).toBeTruthy();
    expect(screen.getByText("Mode: Read-Only Viewer")).toBeTruthy();
  });

  it("renders desktop mode", () => {
    render(<ArctionShell mode="desktop" />);
    expect(screen.getByText("Mode: Desktop IDE")).toBeTruthy();
  });

  it("renders loaded model in strict readonly mode with Budget dashboard matching model.json", () => {
    const model = createFixtureBundle();
    render(<ArctionShell mode="readonly" model={model} />);

    // Project header and strict read-only enforcement (zero edit/save controls)
    expect(screen.getByRole("heading", { name: "Demo Zonal Vehicle E/E" })).toBeTruthy();
    expect(screen.getByText("Mode: Read-Only Viewer")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /save|edit|delete|add|create/i })).toBeNull();

    // Budget dashboard displays Error & Warning counts matching model.json
    const dashboard = screen.getByTestId("budget-dashboard");
    expect(within(dashboard).getByTestId("summary-error-count").textContent).toBe("1");
    expect(within(dashboard).getByTestId("summary-warning-count").textContent).toBe("2");

    // Live network, compute, and multi-mode power utilization figures
    const netSection = within(dashboard).getByTestId("budget-network-section");
    expect(within(netSection).getByText("net-canfd-front")).toBeTruthy();
    expect(within(netSection).getByText(/76\.4%/)).toBeTruthy();

    const computeSection = within(dashboard).getByTestId("budget-compute-section");
    expect(within(computeSection).getByText("part-adas-soc")).toBeTruthy();
    expect(within(computeSection).getAllByText(/76\.0%/).length).toBeGreaterThanOrEqual(1);

    // Switch PowerMode to sleep and check quiescent current utilization
    const powerSection = within(dashboard).getByTestId("budget-power-section");
    const modeSelect = within(powerSection).getByLabelText("Power Mode");
    fireEvent.change(modeSelect, { target: { value: "sleep" } });
    expect(within(powerSection).getByText(/25\.0%/)).toBeTruthy();
    expect(within(powerSection).getByText(/0\.020 A/)).toBeTruthy();
  });

  it("supports global search and Domain/Team filtering", () => {
    const model = createFixtureBundle();
    render(<ArctionShell mode="readonly" model={model} />);

    // Global search finds entities across layers
    const searchInput = screen.getByRole("searchbox", { name: /search/i });
    fireEvent.change(searchInput, { target: { value: "Radar" } });

    const results = screen.getByTestId("search-results");
    expect(within(results).getByText("Front 77GHz Radar")).toBeTruthy();
    expect(within(results).getByText("Front Radar CAN-FD Tap")).toBeTruthy();
    expect(within(results).queryByText("Ethernet 10G Backbone")).toBeNull();

    // Clear search and filter by Domain = ADAS
    fireEvent.change(searchInput, { target: { value: "" } });
    const domainFilter = screen.getByLabelText("Domain Filter");
    fireEvent.change(domainFilter, { target: { value: "domain-adas" } });

    const filteredResults = screen.getByTestId("search-results");
    expect(within(filteredResults).getByText("Front Perception")).toBeTruthy();
    expect(within(filteredResults).getByText("Front 77GHz Radar")).toBeTruthy();
    expect(within(filteredResults).queryByText("Central Compute Unit")).toBeNull();

    // Filter by Team = Platform Team while resetting Domain to all
    fireEvent.change(domainFilter, { target: { value: "" } });
    const teamFilter = screen.getByLabelText("Team Filter");
    fireEvent.change(teamFilter, { target: { value: "team-platform" } });

    const teamResults = screen.getByTestId("search-results");
    expect(within(teamResults).getByText("Central Compute Unit")).toBeTruthy();
    expect(within(teamResults).getByText("12V Auxiliary Rail")).toBeTruthy();
    expect(within(teamResults).queryByText("Front 77GHz Radar")).toBeNull();
  });
});
