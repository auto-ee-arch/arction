import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ArctionShell,
  type ComparisonManifest,
  type ComparisonPairSummary,
  type DiffReport,
} from "../src/index";
import { createFixtureBundle } from "./fixtureModel";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const pairV1: ComparisonPairSummary = {
  id: "v1.0.0",
  base_ref: "v1.0.0",
  base_commit: "1111111111111111111111111111111111111111",
  head_ref: "current",
  head_commit: "3333333333333333333333333333333333333333",
  label: "v1.0.0 → current",
  diff_path: "comparisons/v1.0.0/diff.json",
  base_schema_version: 1,
  head_schema_version: 2,
  base_status: "ok",
  head_status: "warning",
  summary: {
    added: 1,
    modified: 1,
    removed: 0,
    budget_changes: 2,
    introduced_warnings: 1,
    introduced_errors: 0,
    resolved_warnings: 0,
    resolved_errors: 0,
    direct_teams: 1,
    impacted_teams: 1,
  },
};

const pairV2: ComparisonPairSummary = {
  id: "v2.0.0",
  base_ref: "v2.0.0",
  base_commit: "2222222222222222222222222222222222222222",
  head_ref: "current",
  head_commit: "3333333333333333333333333333333333333333",
  label: "v2.0.0 → current",
  diff_path: "comparisons/v2.0.0/diff.json",
  base_schema_version: 2,
  head_schema_version: 2,
  base_status: "warning",
  head_status: "error",
  summary: {
    added: 0,
    modified: 1,
    removed: 0,
    budget_changes: 1,
    introduced_warnings: 0,
    introduced_errors: 1,
    resolved_warnings: 0,
    resolved_errors: 0,
    direct_teams: 1,
    impacted_teams: 1,
  },
};

const sampleManifest: ComparisonManifest = {
  manifest_version: 1,
  index_path: "comparisons/index.json",
  pairs: [pairV1, pairV2],
};

const diffV1: DiffReport = {
  base: "v1.0.0",
  head: "current",
  base_status: "ok",
  head_status: "warning",
  summary: pairV1.summary,
  entities: [
    {
      layer: "communication",
      kind: "frame",
      id: "frame-speed",
      name: "Speed Frame",
      change: "added",
      head_file: "communication/comm.yaml",
      head_owner: "team-platform",
      field_changes: [],
    },
    {
      layer: "logical",
      kind: "interface",
      id: "if-radar-objects",
      name: "Radar Object List",
      change: "modified",
      base_file: "logical/adas.yaml",
      head_file: "logical/adas.yaml",
      base_owner: "team-adas",
      head_owner: "team-adas",
      field_changes: [
        { field: "tsn_stream.stream_id", before: null, after: "0x0101" },
      ],
    },
  ],
  budgets: {
    network: [
      {
        kind: "network",
        id: "net-canfd-front",
        before_avg_mbps: 1.5,
        after_avg_mbps: 2.5,
        delta_avg_mbps: 1.0,
        before_peak_mbps: 2.0,
        after_peak_mbps: 3.82,
        delta_peak_mbps: 1.82,
        before_max_bandwidth_mbps: 5.0,
        after_max_bandwidth_mbps: 5.0,
        before_avg_utilization_pct: 30.0,
        after_avg_utilization_pct: 50.0,
        delta_avg_utilization_pct: 20.0,
        before_peak_utilization_pct: 40.0,
        after_peak_utilization_pct: 76.4,
        delta_peak_utilization_pct: 36.4,
        before_status: "ok",
        after_status: "warning",
        state_change: "introduced_warning",
        added_interfaces: ["if-radar-objects"],
        removed_interfaces: [],
      },
    ],
    power: [],
    compute: [],
    reprogramming: [
      {
        node_id: "node-ccu",
        before_image_mb: null,
        after_image_mb: 1200.0,
        before_max_time_min: null,
        after_max_time_min: 10.0,
        before_efficiency: null,
        after_efficiency: 0.5,
        before_bottleneck_id: null,
        after_bottleneck_id: "link-ccu-eth",
        before_bottleneck_mbps: null,
        after_bottleneck_mbps: 100.0,
        before_estimated_time_min: null,
        after_estimated_time_min: 3.2,
        delta_estimated_time_min: 3.2,
        before_utilization_pct: null,
        after_utilization_pct: 32.0,
        delta_utilization_pct: null,
        before_status: null,
        after_status: "ok",
        state_change: "unchanged",
      },
    ],
  },
  direct_changes: [
    {
      team_id: "team-adas",
      team_name: "ADAS Team",
      github_team: "@auto-ee/adas",
      changes: [
        {
          layer: "logical",
          kind: "interface",
          id: "if-radar-objects",
          name: "Radar Object List",
          change: "modified",
        },
      ],
    },
  ],
  impacted_teams: [
    {
      team_id: "team-platform",
      team_name: "Platform Team",
      github_team: "@auto-ee/platform",
      reasons: [
        {
          category: "network_budget",
          affected_entity_id: "net-canfd-front",
          via_entity_id: "if-radar-objects",
          reason: "Network 'net-canfd-front' peak load increased from 40.0% to 76.4%",
        },
      ],
    },
  ],
};

const diffV2: DiffReport = {
  base: "v2.0.0",
  head: "current",
  base_status: "warning",
  head_status: "error",
  summary: pairV2.summary,
  entities: [
    {
      layer: "physical",
      kind: "node",
      id: "node-ccu",
      name: "Central Compute Unit",
      change: "modified",
      base_file: "physical/nodes/compute.yaml",
      head_file: "physical/nodes/compute.yaml",
      base_owner: "team-platform",
      head_owner: "team-platform",
      field_changes: [
        { field: "diagnostics.reprogramming.image_mb", before: 1200, after: 4500 },
      ],
    },
  ],
  budgets: {
    network: [],
    power: [],
    compute: [],
    reprogramming: [
      {
        node_id: "node-ccu",
        before_image_mb: 1200.0,
        after_image_mb: 4500.0,
        before_max_time_min: 10.0,
        after_max_time_min: 10.0,
        before_efficiency: 0.5,
        after_efficiency: 0.5,
        before_bottleneck_id: "link-ccu-eth",
        after_bottleneck_id: "link-ccu-eth",
        before_bottleneck_mbps: 100.0,
        after_bottleneck_mbps: 100.0,
        before_estimated_time_min: 3.2,
        after_estimated_time_min: 12.0,
        delta_estimated_time_min: 8.8,
        before_utilization_pct: 32.0,
        after_utilization_pct: 120.0,
        delta_utilization_pct: 88.0,
        before_status: "ok",
        after_status: "error",
        state_change: "introduced_error",
      },
    ],
  },
  direct_changes: [
    {
      team_id: "team-platform",
      team_name: "Platform Team",
      github_team: "@auto-ee/platform",
      changes: [
        {
          layer: "physical",
          kind: "node",
          id: "node-ccu",
          name: "Central Compute Unit",
          change: "modified",
        },
      ],
    },
  ],
  impacted_teams: [
    {
      team_id: "team-adas",
      team_name: "ADAS Team",
      github_team: "@auto-ee/adas",
      reasons: [
        {
          category: "communication",
          affected_entity_id: "node-front-radar",
          via_entity_id: "node-ccu",
          reason: "Reprogramming Budget for Node 'node-ccu' exceeded limit (120.0%)",
        },
      ],
    },
  ],
};

describe("Version Comparison view in ArctionShell", () => {
  it("shows a graceful single-revision notice in readonly mode when no comparison pairs exist", () => {
    const model = createFixtureBundle();
    render(<ArctionShell mode="readonly" model={model} />);

    const tab = screen.getByRole("tab", { name: "Version Comparison" });
    fireEvent.click(tab);

    const notice = screen.getByTestId("version-comparison-empty");
    expect(notice.textContent).toMatch(/single revision/i);
    expect(notice.textContent).toContain("--compare");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: /save|edit|delete|add|create/i })).toBeNull();
  });

  it("hides the Version Comparison tab in desktop mode", () => {
    const model = createFixtureBundle();
    render(<ArctionShell mode="desktop" model={model} />);

    expect(screen.queryByRole("tab", { name: "Version Comparison" })).toBeNull();
  });

  it("switches between precomputed pairs and renders entity diffs, Budget deltas (including Reprogramming), Direct Changes, and Impacted Teams", async () => {
    const model = createFixtureBundle();
    model.comparisons = sampleManifest;

    const loadComparisonDiff = vi.fn(async (pair: ComparisonPairSummary) => {
      if (pair.id === "v1.0.0") return diffV1;
      if (pair.id === "v2.0.0") return diffV2;
      throw new Error(`unexpected pair ${pair.id}`);
    });

    render(
      <ArctionShell
        mode="readonly"
        model={model}
        loadComparisonDiff={loadComparisonDiff}
      />,
    );

    fireEvent.click(screen.getByRole("tab", { name: "Version Comparison" }));

    const view = await screen.findByTestId("version-comparison-view");
    await waitFor(() => {
      expect(within(view).getByText("Radar Object List")).toBeTruthy();
    });

    expect(loadComparisonDiff).toHaveBeenCalledTimes(1);
    expect(loadComparisonDiff).toHaveBeenCalledWith(pairV1);

    // Cross-schema badge and status transition
    expect(within(view).getByText(/Schema v1 → v2/)).toBeTruthy();
    expect(within(view).getByText(/tsn_stream\.stream_id/)).toBeTruthy();

    const budgetSection = within(view).getByTestId("comparison-budget-deltas");
    expect(within(budgetSection).getByText("net-canfd-front")).toBeTruthy();
    expect(within(budgetSection).getByText(/Reprogramming Budget/i)).toBeTruthy();
    expect(within(budgetSection).getByText(/link-ccu-eth/)).toBeTruthy();

    const directSection = within(view).getByTestId("comparison-direct-changes");
    expect(within(directSection).getByText("ADAS Team")).toBeTruthy();

    const impactedSection = within(view).getByTestId("comparison-impacted-teams");
    expect(within(impactedSection).getByText("Platform Team")).toBeTruthy();
    expect(
      within(impactedSection).getByText(/peak load increased from 40\.0% to 76\.4%/),
    ).toBeTruthy();

    // Strict read-only enforcement
    expect(screen.queryByRole("button", { name: /save|edit|delete|add|create/i })).toBeNull();

    // Switch to v2.0.0 -> current pair
    const pairSelect = within(view).getByLabelText("Comparison pair") as HTMLSelectElement;
    fireEvent.change(pairSelect, { target: { value: "v2.0.0" } });

    await waitFor(() => {
      expect(within(view).getByText(/diagnostics\.reprogramming\.image_mb/)).toBeTruthy();
    });
    expect(loadComparisonDiff).toHaveBeenCalledTimes(2);
    expect(within(view).getByText(/3\.2 → 12/)).toBeTruthy();
    expect(within(view).getByText(/32 → 120/)).toBeTruthy();
    expect(within(view).getByText(/introduced error/i)).toBeTruthy();
    expect(within(view).getByText(/exceeded limit \(120\.0%\)/)).toBeTruthy();

    // Clicking an entity present in the current model opens the Inspector
    fireEvent.click(within(view).getByRole("button", { name: /Inspect Central Compute Unit/i }));
    expect(screen.getByTestId("entity-inspector").dataset.entityId).toBe("node-ccu");

    // Switching back to v1.0.0 uses cache (no third fetch)
    fireEvent.change(pairSelect, { target: { value: "v1.0.0" } });
    await waitFor(() => {
      expect(within(view).getByText("Radar Object List")).toBeTruthy();
    });
    expect(loadComparisonDiff).toHaveBeenCalledTimes(2);
  });

  it("displays an accessible alert when a precomputed diff.json fails to load", async () => {
    const model = createFixtureBundle();
    model.comparisons = sampleManifest;
    const loadComparisonDiff = vi.fn(async () => {
      throw new Error("HTTP 404 Not Found");
    });

    render(
      <ArctionShell
        mode="readonly"
        model={model}
        loadComparisonDiff={loadComparisonDiff}
      />,
    );

    fireEvent.click(screen.getByRole("tab", { name: "Version Comparison" }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("404");
    });
  });

  it("preserves selected pair and cached diff when re-rendered with a structurally identical manifest", async () => {
    const model = createFixtureBundle();
    const loadComparisonDiff = vi.fn(async (pair: ComparisonPairSummary) => {
      if (pair.id === "v1.0.0") return diffV1;
      if (pair.id === "v2.0.0") return diffV2;
      throw new Error(`unexpected pair ${pair.id}`);
    });

    const { rerender } = render(
      <ArctionShell
        mode="readonly"
        model={model}
        comparisonManifest={structuredClone(sampleManifest)}
        loadComparisonDiff={loadComparisonDiff}
      />,
    );

    fireEvent.click(screen.getByRole("tab", { name: "Version Comparison" }));
    const view = await screen.findByTestId("version-comparison-view");
    await waitFor(() => {
      expect(within(view).getByText("Radar Object List")).toBeTruthy();
    });

    const pairSelect = within(view).getByLabelText("Comparison pair") as HTMLSelectElement;
    fireEvent.change(pairSelect, { target: { value: "v2.0.0" } });
    await waitFor(() => {
      expect(within(view).getByText(/diagnostics\.reprogramming\.image_mb/)).toBeTruthy();
    });
    expect(loadComparisonDiff).toHaveBeenCalledTimes(2);

    rerender(
      <ArctionShell
        mode="readonly"
        model={model}
        comparisonManifest={structuredClone(sampleManifest)}
        loadComparisonDiff={loadComparisonDiff}
      />,
    );

    await waitFor(() => {
      expect(
        (within(view).getByLabelText("Comparison pair") as HTMLSelectElement).value,
      ).toBe("v2.0.0");
    });
    expect(within(view).getByText(/diagnostics\.reprogramming\.image_mb/)).toBeTruthy();
    expect(loadComparisonDiff).toHaveBeenCalledTimes(2);
  });
});

it("labels small loads and signed deltas independently of gigabit capacity", async () => {
  const model = createFixtureBundle();
  model.comparisons = sampleManifest;
  const report = structuredClone(diffV1);
  Object.assign(report.budgets.network[0], {
    before_max_bandwidth_mbps: 1000, after_max_bandwidth_mbps: 1000,
    before_avg_mbps: 1, after_avg_mbps: 3, delta_avg_mbps: 2,
    before_peak_mbps: 10.000002, after_peak_mbps: 10, delta_peak_mbps: -0.000002,
  });
  render(<ArctionShell mode="readonly" model={model} loadComparisonDiff={async () => report} />);
  fireEvent.click(screen.getByRole("tab", { name: "Version Comparison" }));
  const budget = await screen.findByTestId("comparison-budget-deltas");
  expect(budget.textContent).toContain("Average: 1 Mbps → 3 Mbps (+2 Mbps)");
  expect(budget.textContent).toContain("Peak: 0.01 Gbps → 0.01 Gbps (-2 bps)");
  expect(budget.textContent).toContain("Limit (Gbps): 1 → 1");
});
