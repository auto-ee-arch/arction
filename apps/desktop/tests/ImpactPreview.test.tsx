import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ImpactPreview } from "../src/ImpactPreview";
import type { DesktopBackend, DiffReport } from "../src/ipc";

beforeAll(() => {
  if (typeof HTMLDialogElement !== "undefined" && !HTMLDialogElement.prototype.showModal) {
    HTMLDialogElement.prototype.showModal = function showModal() {
      this.setAttribute("open", "");
    };
  }
});

afterEach(() => {
  cleanup();
});

function createSampleReport(overrides: Partial<DiffReport> = {}): DiffReport {
  return {
    base: "HEAD",
    full_ref: "refs/heads/feat/radar",
    head: ".",
    base_status: "ok",
    head_status: "warning",
    summary: {
      added: 0,
      modified: 1,
      removed: 0,
      budget_changes: 3,
      introduced_errors: 0,
      introduced_warnings: 1,
      resolved_errors: 0,
      resolved_warnings: 0,
    },
    entities: [
      {
        layer: "logical",
        kind: "logical_function",
        id: "fn-perception",
        name: "Perception",
        change: "modified",
        base_owner: "team-adas",
        head_owner: "team-adas",
        base_file: "logical/adas.yaml",
        head_file: "logical/adas.yaml",
        field_changes: [{ field: "compute_demand.cpu_cores", before: 2, after: 5 }],
      },
    ],
    budgets: {
      network: [
        {
          kind: "network",
          id: "net-eth-backbone",
          state_change: "introduced_warning",
          before_status: "ok",
          after_status: "warning",
          before_avg_mbps: 12.1,
          after_avg_mbps: 12.3,
          delta_avg_mbps: 0.1999999999999993,
          before_peak_mbps: null,
          after_peak_mbps: null,
          before_max_bandwidth_mbps: null,
          after_max_bandwidth_mbps: null,
          before_avg_utilization_pct: null,
          after_avg_utilization_pct: null,
          before_peak_utilization_pct: 33.333333333333336,
          after_peak_utilization_pct: 66.66666666666667,
          delta_peak_utilization_pct: 33.333333333333336,
        },
      ],
      power: [
        {
          kind: "power_channel",
          id: "ch-main",
          mode: "sleep",
          state_change: "unchanged",
          before_status: "ok",
          after_status: "ok",
          before_power_w: null,
          after_power_w: null,
          before_current_a: 0.1234,
          after_current_a: 0.4568,
          delta_current_a: 0.33340000000000003,
          before_max_power_w: null,
          after_max_power_w: null,
          before_max_current_a: null,
          after_max_current_a: null,
          before_utilization_pct: null,
          after_utilization_pct: null,
        },
      ],
      compute: [
        {
          kind: "compute_partition",
          node_id: "node-ccu",
          partition_id: "part-soc",
          dimension: "cpu_cores",
          state_change: "unchanged",
          before_status: "ok",
          after_status: "ok",
          before_demand: 2,
          after_demand: 5,
          delta_demand: 3,
          before_capacity: null,
          after_capacity: null,
          before_utilization_pct: null,
          after_utilization_pct: null,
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
            kind: "logical_function",
            id: "fn-perception",
            name: "Perception",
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
            category: "compute_node",
            affected_entity_id: "node-ccu",
            via_entity_id: "fn-perception",
            reason: "Node 'node-ccu' hosts modified LogicalFunction 'fn-perception'",
          },
        ],
      },
    ],
    ...overrides,
  };
}

function createFakeImpactBackend() {
  const listGitRefs = vi.fn(async () => ["HEAD", "main", "origin/main"]);
  const previewImpact = vi.fn(async (base: string) =>
    createSampleReport({
      base,
      full_ref: base === "origin/main" ? "refs/remotes/origin/main" : `refs/heads/${base}`,
    }),
  );
  const backend = {
    listGitRefs,
    previewImpact,
  } as unknown as DesktopBackend;
  return { backend, listGitRefs, previewImpact };
}

describe("ImpactPreview", () => {
  it("loads local/remote Git branches into a selector, formats budget deltas cleanly, and reloads on refreshRevision", async () => {
    const { backend, listGitRefs, previewImpact } = createFakeImpactBackend();
    const { rerender } = render(
      <ImpactPreview backend={backend} refreshRevision={1} onClose={vi.fn()} />,
    );

    const dialog = screen.getByRole("dialog", { name: "Local Impact Preview" });
    expect(dialog.classList.contains("arction-impact-preview")).toBe(true);

    await waitFor(() => expect(previewImpact).toHaveBeenCalledWith("HEAD"));
    await waitFor(() => expect(listGitRefs).toHaveBeenCalledTimes(1));

    const branchSelect = screen.getByLabelText("Choose Git branch") as HTMLSelectElement;
    await waitFor(() =>
      expect(Array.from(branchSelect.options).map((o) => o.value)).toEqual([
        "HEAD",
        "main",
        "origin/main",
      ]),
    );
    expect(branchSelect.value).toBe("HEAD");

    // Budget numbers and deltas are formatted without IEEE-754 float noise
    expect(screen.getByText("Average (Mbps) 12.1 → 12.3 (+0.2)")).toBeTruthy();
    expect(screen.getByText("Peak (%) 33.3 → 66.7 (+33.3pp)")).toBeTruthy();
    expect(screen.getByText("Current (A) 0.123 → 0.457 (+0.333)")).toBeTruthy();
    expect(screen.getByText("Demand 2 → 5 (+3)")).toBeTruthy();

    // Selecting a branch from the dropdown switches base ref and compares immediately
    fireEvent.change(branchSelect, { target: { value: "origin/main" } });
    await waitFor(() => expect(previewImpact).toHaveBeenCalledWith("origin/main"));
    expect((screen.getByLabelText("Git base ref") as HTMLInputElement).value).toBe("origin/main");

    // Typing an arbitrary custom ref (not in the branch list) still works via form submit
    const input = screen.getByLabelText("Git base ref");
    fireEvent.change(input, { target: { value: "HEAD~1" } });
    fireEvent.submit(input.closest("form")!);
    await waitFor(() => expect(previewImpact).toHaveBeenCalledWith("HEAD~1"));

    // Incrementing numeric refreshRevision triggers a fresh comparison and ref list refresh
    rerender(<ImpactPreview backend={backend} refreshRevision={2} onClose={vi.fn()} />);
    await waitFor(() => expect(previewImpact).toHaveBeenCalledTimes(4));
    expect(listGitRefs).toHaveBeenCalledTimes(2);
  });
});
