import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PagesModelBundle } from "@arction/ui";
import { App } from "../src/App";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const sampleBundle: PagesModelBundle = {
  bundle_version: 1,
  schema_version: 1,
  project: {
    id: "pages-demo",
    name: "Static Pages Demo E/E",
    description: null,
  },
  status: "ok",
  summary: {
    errors: 0,
    warnings: 0,
    entities: {
      teams: 1,
      domains: 1,
      functions: 0,
      interfaces: 0,
      nodes: 1,
      networks: 1,
      links: 1,
      power_rails: 0,
      power_channels: 0,
      function_allocations: 0,
      interface_routes: 0,
    },
  },
  power_modes: ["sleep", "normal"],
  resolved_owners: {
    "node-a": "team-core",
    "net-eth": "team-core",
    "link-a": "team-core",
  },
  model: {
    teams: [{ id: "team-core", name: "Core Team", source_file: "teams.yaml" }],
    domains: [
      {
        id: "domain-core",
        name: "Core",
        default_owner: "team-core",
        source_file: "teams.yaml",
      },
    ],
    functions: [],
    interfaces: [],
    nodes: [
      {
        id: "node-a",
        name: "Node A",
        kind: "ecu",
        domain: "domain-core",
        resolved_owner: "team-core",
        power_draw: {},
        partitions: [],
        source_file: "physical/nodes/a.yaml",
      },
    ],
    networks: [
      {
        id: "net-eth",
        name: "Ethernet",
        technology: "ethernet",
        max_bandwidth_mbps: 1000,
        domain: "domain-core",
        resolved_owner: "team-core",
        source_file: "physical/networks/eth.yaml",
      },
    ],
    links: [
      {
        id: "link-a",
        name: "Link A",
        from_node: "node-a",
        network: "net-eth",
        max_bandwidth_mbps: 1000,
        domain: "domain-core",
        resolved_owner: "team-core",
        source_file: "physical/networks/eth.yaml",
      },
    ],
    power_rails: [],
    power_channels: [],
    function_allocations: [],
    interface_routes: [],
  },
  budgets: {
    network: {
      warning_pct: 70,
      error_pct: 85,
      networks: {
        "net-eth": {
          id: "net-eth",
          avg_mbps: 0,
          peak_mbps: 0,
          max_bandwidth_mbps: 1000,
          avg_utilization_pct: 0,
          peak_utilization_pct: 0,
          status: "ok",
          interfaces: [],
        },
      },
      links: {},
      routes: {},
    },
    power: {
      power_modes: ["sleep", "normal"],
      warning_pct: 75,
      error_pct: 90,
      mode_thresholds: {},
      rails: {},
      channels: {},
    },
    compute: {
      warning_pct: 70,
      error_pct: 90,
      nodes: {},
    },
  },
  problems: [],
  traceability: {},
  layouts: {},
};

describe("Pages App", () => {
  it("fetches relative ./model.json and renders ArctionShell in strict readonly mode", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify(sampleBundle), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    render(<App />);

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Static Pages Demo E/E" })).toBeTruthy();
    });

    expect(fetchSpy).toHaveBeenCalledWith("./model.json", expect.any(Object));
    expect(screen.getByText("Mode: Read-Only Viewer")).toBeTruthy();
    expect(screen.getByTestId("budget-dashboard")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Problems (0)" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /save|edit|delete|create/i })).toBeNull();
  });

  it("displays an accessible alert when ./model.json cannot be loaded", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("Not Found", { status: 404, statusText: "Not Found" }),
    );

    render(<App />);

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("404");
    });
    expect(screen.getByText("Mode: Read-Only Viewer")).toBeTruthy();
  });

  it("resolves bundled matrix export download links relative to modelUrl", async () => {
    const withExports: PagesModelBundle = {
      ...sampleBundle,
      matrix_exports: {
        csv: "exports/communication-matrix.csv",
        xlsx: "exports/communication-matrix.xlsx",
        html: "exports/communication-matrix.html",
      },
    };
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify(withExports), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    render(<App modelUrl="/subpath/model.json" />);

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Static Pages Demo E/E" })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("tab", { name: "Communication Matrix" }));

    await waitFor(() => {
      const downloads = screen.getByTestId("matrix-export-downloads");
      expect(
        downloads.querySelector('a[download="communication-matrix.csv"]')?.getAttribute("href"),
      ).toBe("/subpath/exports/communication-matrix.csv");
      expect(
        downloads.querySelector('a[download="communication-matrix.xlsx"]')?.getAttribute("href"),
      ).toBe("/subpath/exports/communication-matrix.xlsx");
      expect(
        downloads.querySelector('a[download="communication-matrix.html"]')?.getAttribute("href"),
      ).toBe("/subpath/exports/communication-matrix.html");
    });
  });

  it("strips query string and hash fragments containing slashes before resolving matrix export base directory", async () => {
    const withExports: PagesModelBundle = {
      ...sampleBundle,
      matrix_exports: {
        csv: "exports/communication-matrix.csv",
        xlsx: "exports/communication-matrix.xlsx",
        html: "exports/communication-matrix.html",
      },
    };
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify(withExports), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    render(<App modelUrl="/repo/model.json?ref=feat/branch#top/section" />);

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Static Pages Demo E/E" })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("tab", { name: "Communication Matrix" }));

    await waitFor(() => {
      const downloads = screen.getByTestId("matrix-export-downloads");
      expect(
        downloads.querySelector('a[download="communication-matrix.csv"]')?.getAttribute("href"),
      ).toBe("/repo/exports/communication-matrix.csv");
      expect(
        downloads.querySelector('a[download="communication-matrix.xlsx"]')?.getAttribute("href"),
      ).toBe("/repo/exports/communication-matrix.xlsx");
      expect(
        downloads.querySelector('a[download="communication-matrix.html"]')?.getAttribute("href"),
      ).toBe("/repo/exports/communication-matrix.html");
    });
  });

  it("shows single-revision notice with zero extra fetches when model.json has no comparisons", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify(sampleBundle), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Static Pages Demo E/E" })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("tab", { name: "Version Comparison" }));
    expect(screen.getByTestId("version-comparison-empty").textContent).toMatch(/single revision/i);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledWith("./model.json", expect.any(Object));
  });

  it("loads comparisons/index.json and precomputed diff.json relative to modelUrl under a repository sub-path", async () => {
    const manifest = {
      manifest_version: 1,
      index_path: "comparisons/index.json",
      pairs: [
        {
          id: "v1.0.0",
          base_ref: "v1.0.0",
          head_ref: "current",
          label: "v1.0.0 → current",
          diff_path: "comparisons/v1.0.0/diff.json",
          base_schema_version: 1,
          head_schema_version: 2,
          base_status: "ok" as const,
          head_status: "warning" as const,
          summary: {
            added: 1,
            modified: 0,
            removed: 0,
            budget_changes: 0,
            introduced_warnings: 0,
            introduced_errors: 0,
            resolved_warnings: 0,
            resolved_errors: 0,
            direct_teams: 1,
            impacted_teams: 0,
          },
        },
      ],
    };
    const withComparisons: PagesModelBundle = {
      ...sampleBundle,
      comparisons: manifest,
    };
    const diffPayload = {
      base: "v1.0.0",
      head: "current",
      base_status: "ok",
      head_status: "warning",
      summary: manifest.pairs[0].summary,
      entities: [
        {
          layer: "physical",
          kind: "node",
          id: "node-a",
          name: "Node A",
          change: "added",
          head_file: "physical/nodes/a.yaml",
          head_owner: "team-core",
          field_changes: [],
        },
      ],
      budgets: { network: [], power: [], compute: [], reprogramming: [] },
      direct_changes: [
        {
          team_id: "team-core",
          team_name: "Core Team",
          changes: [
            {
              layer: "physical",
              kind: "node",
              id: "node-a",
              name: "Node A",
              change: "added",
            },
          ],
        },
      ],
      impacted_teams: [],
    };

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "/repo/model.json?ref=feat/x#sec/1") {
        return new Response(JSON.stringify(withComparisons), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url === "/repo/comparisons/index.json") {
        return new Response(JSON.stringify(manifest), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url === "/repo/comparisons/v1.0.0/diff.json") {
        return new Response(JSON.stringify(diffPayload), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("Not Found", { status: 404, statusText: "Not Found" });
    });

    render(<App modelUrl="/repo/model.json?ref=feat/x#sec/1" />);
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Static Pages Demo E/E" })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("tab", { name: "Version Comparison" }));
    await waitFor(() => {
      const view = screen.getByTestId("version-comparison-view");
      expect(view.textContent).toContain("Node A");
      expect(view.textContent).toContain("Core Team");
    });

    const fetchedUrls = fetchSpy.mock.calls.map(([u]) => String(u));
    expect(fetchedUrls).toContain("/repo/comparisons/index.json");
    expect(fetchedUrls).toContain("/repo/comparisons/v1.0.0/diff.json");
  });

  it("keeps the user's selected comparison pair and avoids re-fetching diff.json when deferred comparisons/index.json resolves with identical content", async () => {
    const summaryBase = {
      added: 1,
      modified: 0,
      removed: 0,
      budget_changes: 0,
      introduced_warnings: 0,
      introduced_errors: 0,
      resolved_warnings: 0,
      resolved_errors: 0,
      direct_teams: 1,
      impacted_teams: 0,
    };
    const manifest = {
      manifest_version: 1,
      index_path: "comparisons/index.json",
      pairs: [
        {
          id: "v1.0.0",
          base_ref: "v1.0.0",
          base_commit: "1111111",
          head_ref: "current",
          head_commit: "3333333",
          label: "v1.0.0 → current",
          diff_path: "comparisons/v1.0.0/diff.json",
          base_schema_version: 1,
          head_schema_version: 2,
          base_status: "ok" as const,
          head_status: "ok" as const,
          summary: summaryBase,
        },
        {
          id: "v2.0.0",
          base_ref: "v2.0.0",
          base_commit: "2222222",
          head_ref: "current",
          head_commit: "3333333",
          label: "v2.0.0 → current",
          diff_path: "comparisons/v2.0.0/diff.json",
          base_schema_version: 2,
          head_schema_version: 2,
          base_status: "ok" as const,
          head_status: "ok" as const,
          summary: summaryBase,
        },
      ],
    };
    const withComparisons: PagesModelBundle = {
      ...sampleBundle,
      comparisons: manifest,
    };
    const makeDiff = (base: string, entityName: string) => ({
      base,
      head: "current",
      base_status: "ok",
      head_status: "ok",
      summary: summaryBase,
      entities: [
        {
          layer: "physical",
          kind: "node",
          id: "node-a",
          name: entityName,
          change: "added",
          head_file: "physical/nodes/a.yaml",
          head_owner: "team-core",
          field_changes: [],
        },
      ],
      budgets: { network: [], power: [], compute: [], reprogramming: [] },
      direct_changes: [],
      impacted_teams: [],
    });

    let resolveIndexFetch!: (response: Response) => void;
    const indexPromise = new Promise<Response>((resolve) => {
      resolveIndexFetch = resolve;
    });

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url === "./model.json") {
        return Promise.resolve(
          new Response(JSON.stringify(withComparisons), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      }
      if (url === "./comparisons/index.json") {
        return indexPromise;
      }
      if (url === "./comparisons/v1.0.0/diff.json") {
        return Promise.resolve(
          new Response(JSON.stringify(makeDiff("v1.0.0", "Node From V1")), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      }
      if (url === "./comparisons/v2.0.0/diff.json") {
        return Promise.resolve(
          new Response(JSON.stringify(makeDiff("v2.0.0", "Node From V2")), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      }
      return Promise.resolve(new Response("Not Found", { status: 404 }));
    });

    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Static Pages Demo E/E" })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("tab", { name: "Version Comparison" }));
    await waitFor(() => {
      expect(screen.getByTestId("version-comparison-view").textContent).toContain("Node From V1");
    });

    const pairSelect = screen.getByLabelText("Comparison pair") as HTMLSelectElement;
    fireEvent.change(pairSelect, { target: { value: "v2.0.0" } });
    await waitFor(() => {
      expect(screen.getByTestId("version-comparison-view").textContent).toContain("Node From V2");
    });

    // Resolve deferred comparisons/index.json with equivalent content
    resolveIndexFetch(
      new Response(JSON.stringify(structuredClone(manifest)), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    await new Promise((r) => setTimeout(r, 25));

    expect((screen.getByLabelText("Comparison pair") as HTMLSelectElement).value).toBe("v2.0.0");
    expect(screen.getByTestId("version-comparison-view").textContent).toContain("Node From V2");
    const v2Fetches = fetchSpy.mock.calls.filter(
      ([u]) => String(u) === "./comparisons/v2.0.0/diff.json",
    );
    const v1Fetches = fetchSpy.mock.calls.filter(
      ([u]) => String(u) === "./comparisons/v1.0.0/diff.json",
    );
    expect(v2Fetches).toHaveLength(1);
    expect(v1Fetches).toHaveLength(1);
  });

  it("rejects malformed diff.json missing nested budget arrays and shows an accessible alert instead of crashing", async () => {
    const manifest = {
      manifest_version: 1,
      index_path: "comparisons/index.json",
      pairs: [
        {
          id: "v1.0.0",
          base_ref: "v1.0.0",
          head_ref: "current",
          label: "v1.0.0 → current",
          diff_path: "comparisons/v1.0.0/diff.json",
          base_schema_version: 1,
          head_schema_version: 2,
          base_status: "ok" as const,
          head_status: "warning" as const,
          summary: {
            added: 0,
            modified: 0,
            removed: 0,
            budget_changes: 1,
            introduced_warnings: 1,
            introduced_errors: 0,
            resolved_warnings: 0,
            resolved_errors: 0,
            direct_teams: 0,
            impacted_teams: 0,
          },
        },
      ],
    };
    const withComparisons: PagesModelBundle = {
      ...sampleBundle,
      comparisons: manifest,
    };

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "./model.json") {
        return new Response(JSON.stringify(withComparisons), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url === "./comparisons/index.json") {
        return new Response(JSON.stringify(manifest), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url === "./comparisons/v1.0.0/diff.json") {
        return new Response(
          JSON.stringify({
            base: "v1.0.0",
            head: "current",
            summary: { budget_changes: 1 },
            entities: [],
            budgets: {},
            direct_changes: [],
            impacted_teams: [],
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      }
      return new Response("Not Found", { status: 404 });
    });

    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Static Pages Demo E/E" })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("tab", { name: "Version Comparison" }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("Invalid Arction diff report format");
    });
  });

  it("ignores an unsafe comparisons.index_path and retains the embedded comparison manifest cleanly", async () => {
    const manifest = {
      manifest_version: 1,
      index_path: "../evil.json",
      pairs: [
        {
          id: "v1.0.0",
          base_ref: "v1.0.0",
          head_ref: "current",
          label: "v1.0.0 → current",
          diff_path: "comparisons/v1.0.0/diff.json",
          base_schema_version: 1,
          head_schema_version: 2,
          base_status: "ok" as const,
          head_status: "ok" as const,
          summary: {
            added: 0,
            modified: 0,
            removed: 0,
            budget_changes: 0,
            introduced_warnings: 0,
            introduced_errors: 0,
            resolved_warnings: 0,
            resolved_errors: 0,
            direct_teams: 0,
            impacted_teams: 0,
          },
        },
      ],
    };
    const withComparisons: PagesModelBundle = {
      ...sampleBundle,
      comparisons: manifest,
    };
    const diffPayload = {
      base: "v1.0.0",
      head: "current",
      base_status: "ok",
      head_status: "ok",
      summary: manifest.pairs[0].summary,
      entities: [],
      budgets: { network: [], power: [], compute: [], reprogramming: [] },
      direct_changes: [],
      impacted_teams: [],
    };

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url === "./model.json") {
        return new Response(JSON.stringify(withComparisons), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url === "./comparisons/v1.0.0/diff.json") {
        return new Response(JSON.stringify(diffPayload), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("Not Found", { status: 404 });
    });

    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Static Pages Demo E/E" })).toBeTruthy();
    });

    // Wait a tick for the post-model index_path handling to settle
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(fetchSpy.mock.calls.some(([u]) => String(u).includes("evil.json"))).toBe(false);

    fireEvent.click(screen.getByRole("tab", { name: "Version Comparison" }));
    await waitFor(() => {
      expect(screen.getByTestId("version-comparison-view").textContent).toContain("v1.0.0");
    });
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
