import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ArctionShell } from "../src/index";
import type { PagesModelBundle } from "../src/types";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function createDiagnosticReprogrammingBundle(): PagesModelBundle {
  return {
    bundle_version: 1,
    schema_version: 2,
    project: { id: "diag-overlay-demo", name: "Diagnostic Overlay Demo" },
    status: "warning",
    summary: {
      errors: 0,
      warnings: 1,
      entities: {
        teams: 2,
        domains: 2,
        functions: 0,
        interfaces: 0,
        nodes: 6,
        networks: 2,
        links: 7,
        power_rails: 0,
        power_channels: 0,
        function_allocations: 0,
        interface_routes: 0,
      },
    },
    power_modes: ["normal"],
    resolved_owners: {
      "node-tester": "team-diag",
      "node-sw": "team-platform",
      "node-ccu": "team-platform",
      "node-zcu": "team-platform",
      "node-inverter": "team-platform",
      "node-unrelated": "team-platform",
      "net-eth": "team-platform",
      "net-canfd": "team-platform",
      "droute-inverter": "team-platform",
    },
    model: {
      teams: [
        { id: "team-platform", name: "Platform", source_file: "teams.yaml" },
        { id: "team-diag", name: "Diagnostics", source_file: "teams.yaml" },
      ],
      domains: [
        {
          id: "domain-platform",
          name: "Platform",
          default_owner: "team-platform",
          source_file: "teams.yaml",
        },
        {
          id: "domain-diag",
          name: "Diagnostics",
          default_owner: "team-diag",
          source_file: "teams.yaml",
        },
      ],
      functions: [],
      interfaces: [],
      nodes: [
        {
          id: "node-tester",
          name: "OBD-II Tester",
          kind: "ecu",
          domain: "domain-diag",
          power_draw: {},
          partitions: [],
          ports: [{ id: "eth0", technology: "ethernet", max_bandwidth_mbps: 100 }],
          diagnostics: {
            role: "tester",
            doip: { logical_address: 0x0e00, routing_activation: ["default"] },
          },
          source_file: "physical/nodes/nodes.yaml",
        },
        {
          id: "node-sw",
          name: "Central Switch",
          kind: "switch",
          domain: "domain-platform",
          power_draw: {},
          partitions: [],
          ports: [
            { id: "p0", technology: "ethernet", max_bandwidth_mbps: 100 },
            { id: "p1", technology: "ethernet", max_bandwidth_mbps: 10000 },
            { id: "p2", technology: "ethernet", max_bandwidth_mbps: 2500 },
            { id: "p3", technology: "ethernet", max_bandwidth_mbps: 1000 },
          ],
          source_file: "physical/nodes/nodes.yaml",
        },
        {
          id: "node-ccu",
          name: "Central Compute Unit",
          kind: "ecu",
          domain: "domain-platform",
          power_draw: {},
          partitions: [],
          ports: [{ id: "eth0", technology: "ethernet", max_bandwidth_mbps: 10000 }],
          diagnostics: {
            role: "gateway",
            doip: { logical_address: 0x0100, routing_activation: ["default"] },
            reprogramming: { image_mb: 1500, max_time_min: 10 },
          },
          source_file: "physical/nodes/nodes.yaml",
        },
        {
          id: "node-zcu",
          name: "Front ZCU",
          kind: "ecu",
          domain: "domain-platform",
          power_draw: {},
          partitions: [],
          ports: [
            { id: "eth0", technology: "ethernet", max_bandwidth_mbps: 2500 },
            { id: "can0", technology: "can_fd", max_bandwidth_mbps: 5 },
          ],
          diagnostics: {
            role: "edge",
            doip: { logical_address: 0x0200, routing_activation: ["default"] },
          },
          source_file: "physical/nodes/nodes.yaml",
        },
        {
          id: "node-inverter",
          name: "Traction Inverter",
          kind: "ecu",
          domain: "domain-platform",
          power_draw: {},
          partitions: [],
          ports: [{ id: "can0", technology: "can_fd", max_bandwidth_mbps: 5 }],
          diagnostics: {
            role: "node",
            cantp: {
              physical_request_id: 0x720,
              functional_request_id: 0x7df,
              response_id: 0x728,
            },
            reprogramming: { image_mb: 33.75, max_time_min: 2 },
          },
          source_file: "physical/nodes/nodes.yaml",
        },
        {
          id: "node-unrelated",
          name: "Unrelated Sensor",
          kind: "sensor",
          domain: "domain-platform",
          power_draw: {},
          partitions: [],
          ports: [{ id: "eth0", technology: "ethernet", max_bandwidth_mbps: 1000 }],
          source_file: "physical/nodes/nodes.yaml",
        },
      ],
      networks: [
        {
          id: "net-eth",
          name: "Ethernet Backbone",
          technology: "ethernet",
          topology: "switched",
          max_bandwidth_mbps: 10000,
          domain: "domain-platform",
          source_file: "physical/networks/networks.yaml",
        },
        {
          id: "net-canfd",
          name: "Front CAN-FD Bus",
          technology: "can_fd",
          topology: "bus",
          max_bandwidth_mbps: 5,
          domain: "domain-platform",
          source_file: "physical/networks/networks.yaml",
        },
      ],
      links: [
        {
          id: "link-tester-sw",
          name: "Tester Link",
          from_node: "node-tester",
          from_port: "eth0",
          to_node: "node-sw",
          to_port: "p0",
          network: "net-eth",
          max_bandwidth_mbps: 100,
          source_file: "physical/networks/networks.yaml",
        },
        {
          id: "link-ccu-sw",
          name: "CCU Link",
          from_node: "node-ccu",
          from_port: "eth0",
          to_node: "node-sw",
          to_port: "p1",
          network: "net-eth",
          max_bandwidth_mbps: 10000,
          source_file: "physical/networks/networks.yaml",
        },
        {
          id: "link-zcu-sw",
          name: "ZCU Link",
          from_node: "node-zcu",
          from_port: "eth0",
          to_node: "node-sw",
          to_port: "p2",
          network: "net-eth",
          max_bandwidth_mbps: 2500,
          source_file: "physical/networks/networks.yaml",
        },
        {
          id: "link-unrelated-sw",
          name: "Unrelated Link",
          from_node: "node-unrelated",
          from_port: "eth0",
          to_node: "node-sw",
          to_port: "p3",
          network: "net-eth",
          max_bandwidth_mbps: 1000,
          source_file: "physical/networks/networks.yaml",
        },
        {
          id: "link-zcu-can",
          name: "ZCU CAN Tap",
          from_node: "node-zcu",
          from_port: "can0",
          network: "net-canfd",
          source_file: "physical/networks/networks.yaml",
        },
        {
          id: "link-inv-can",
          name: "Inverter CAN Tap",
          from_node: "node-inverter",
          from_port: "can0",
          network: "net-canfd",
          source_file: "physical/networks/networks.yaml",
        },
      ],
      power_rails: [],
      power_channels: [],
      function_allocations: [],
      interface_routes: [],
      diagnostic_routes: [
        {
          id: "droute-inverter",
          tester: "node-tester",
          target: "node-inverter",
          path: ["link-tester-sw", "link-zcu-sw", "link-zcu-can", "link-inv-can"],
          source_file: "allocations/diagnostics.yaml",
        },
      ],
    },
    budgets: {
      network: { warning_pct: 70, error_pct: 85, networks: {}, links: {}, routes: {} },
      power: {
        power_modes: ["normal"],
        warning_pct: 80,
        error_pct: 95,
        mode_thresholds: {},
        rails: {},
        channels: {},
      },
      compute: { warning_pct: 80, error_pct: 95, nodes: {} },
      reprogramming: {
        efficiency: 0.5,
        warning_pct: 80,
        error_pct: 100,
        nodes: {
          "node-ccu": {
            node_id: "node-ccu",
            tester_id: "node-tester",
            image_mb: 1500,
            max_time_min: 10,
            efficiency: 0.5,
            bottleneck_kind: "link",
            bottleneck_id: "link-tester-sw",
            bottleneck_mbps: 100,
            estimated_time_min: 4,
            margin_min: 6,
            utilization_pct: 40,
            status: "ok",
          },
          "node-inverter": {
            node_id: "node-inverter",
            tester_id: "node-tester",
            route_id: "droute-inverter",
            image_mb: 33.75,
            max_time_min: 2,
            efficiency: 0.5,
            bottleneck_kind: "network",
            bottleneck_id: "net-canfd",
            bottleneck_mbps: 5,
            estimated_time_min: 1.8,
            margin_min: 0.2,
            utilization_pct: 90,
            status: "warning",
          },
        },
      },
    },
    problems: [
      {
        code: "reprogramming_budget_warning",
        severity: "warning",
        message: "Node 'node-inverter' Reprogramming Budget utilization 90.0% (1.80 min / 2.00 min) exceeds warning threshold 80.0%",
        file: "physical/nodes/nodes.yaml",
        line: 55,
        entity_id: "node-inverter",
      },
    ],
    resolved_diagnostic_routes: [
      {
        tester: "node-tester",
        target: "node-ccu",
        kind: "inferred",
        traversed_nodes: ["node-tester", "node-sw", "node-ccu"],
        traversed_networks: ["net-eth"],
        traversed_links: ["link-tester-sw", "link-ccu-sw"],
      },
      {
        tester: "node-tester",
        target: "node-zcu",
        kind: "inferred",
        traversed_nodes: ["node-tester", "node-sw", "node-zcu"],
        traversed_networks: ["net-eth"],
        traversed_links: ["link-tester-sw", "link-zcu-sw"],
      },
      {
        tester: "node-tester",
        target: "node-inverter",
        kind: "explicit",
        route_id: "droute-inverter",
        traversed_nodes: ["node-tester", "node-sw", "node-zcu", "node-inverter"],
        traversed_networks: ["net-eth", "net-canfd"],
        traversed_links: ["link-tester-sw", "link-zcu-sw", "link-zcu-can", "link-inv-can"],
        translation_nodes: ["node-zcu"],
      },
    ],
    traceability: {},
    layouts: {},
  };
}

describe("Reprogramming Budget Dashboard, Inspector, and Diagnostic Paths Overlay", () => {
  it("renders Reprogramming Budget section separately from Problems and aligns Inspector status", async () => {
    const model = createDiagnosticReprogrammingBundle();
    render(<ArctionShell mode="readonly" model={model} />);

    await waitFor(() => {
      expect(screen.getByTestId("rf-node-node-inverter")).toBeTruthy();
    });

    // Problems section and Reprogramming Budget section are distinct
    const problemsSection = screen.getByTestId("problems-section");
    expect(problemsSection.textContent).toContain("reprogramming_budget_warning");

    const reprogSection = screen.getByTestId("budget-reprogramming-section");
    expect(reprogSection.textContent).toContain("Reprogramming Budget");
    expect(reprogSection.textContent).toContain("0.5");

    const invRow = reprogSection.querySelector('[data-entity-id="node-inverter"]')!;
    expect(invRow).toBeTruthy();
    expect(invRow.getAttribute("data-status")).toBe("warning");
    expect(invRow.textContent).toContain("1.80");
    expect(invRow.textContent).toContain("2.00");
    expect(invRow.textContent).toContain("90.0%");
    expect(invRow.textContent).toContain("net-canfd");

    const ccuRow = reprogSection.querySelector('[data-entity-id="node-ccu"]')!;
    expect(ccuRow.getAttribute("data-status")).toBe("ok");
    expect(ccuRow.textContent).toContain("4.00");
    expect(ccuRow.textContent).toContain("link-tester-sw");

    // Clicking the Reprogramming Budget row opens the Inspector with matching status & details
    fireEvent.click(within(invRow as HTMLElement).getByRole("button"));
    const inspector = await screen.findByTestId("entity-inspector");
    expect(inspector.textContent).toContain("node-inverter");
    expect(inspector.textContent).toContain("Reprogramming Budget");
    expect(inspector.textContent).toContain("1.80");
    expect(inspector.textContent).toContain("net-canfd");
  });

  it("toggles Diagnostic Paths overlay on Communication Topology and integrates focus click-to-trace", async () => {
    const model = createDiagnosticReprogrammingBundle();
    render(<ArctionShell mode="readonly" model={model} />);

    await waitFor(() => {
      expect(screen.getByTestId("rf-node-node-inverter")).toBeTruthy();
      expect(screen.getByTestId("rf-node-node-unrelated")).toBeTruthy();
    });

    const toggleBtn = screen.getByTestId("toggle-diagnostic-paths-overlay");
    expect(toggleBtn.getAttribute("aria-pressed")).toBe("false");

    // Turn Diagnostic Paths overlay ON
    fireEvent.click(toggleBtn);
    expect(toggleBtn.getAttribute("aria-pressed")).toBe("true");

    // Diagnostic nodes & bus are highlighted while unrelated sensor is dimmed
    expect(screen.getByTestId("rf-node-node-tester").getAttribute("data-highlighted")).toBe("true");
    expect(screen.getByTestId("rf-node-node-tester").getAttribute("data-diag-role")).toBe("tester");
    expect(screen.getByTestId("rf-node-node-zcu").getAttribute("data-highlighted")).toBe("true");
    expect(screen.getByTestId("rf-node-node-zcu").getAttribute("data-diag-role")).toBe("edge");
    expect(screen.getByTestId("rf-node-node-ccu").getAttribute("data-highlighted")).toBe("true");
    expect(screen.getByTestId("rf-node-node-inverter").getAttribute("data-highlighted")).toBe("true");
    expect(screen.getByTestId("rf-node-node-inverter").getAttribute("data-status")).toBe("warning");
    expect(screen.getByTestId("rf-node-net-canfd").getAttribute("data-highlighted")).toBe("true");
    expect(screen.getByTestId("rf-node-node-unrelated").getAttribute("data-trace-role")).toBe("dimmed");

    // Focus/click-to-trace: selecting target node-inverter focuses ONLY its Tester -> ZCU -> CAN-FD -> Inverter path
    fireEvent.click(screen.getByTestId("rf-node-node-inverter"));
    expect(screen.getByTestId("rf-node-node-tester").getAttribute("data-highlighted")).toBe("true");
    expect(screen.getByTestId("rf-node-node-zcu").getAttribute("data-highlighted")).toBe("true");
    expect(screen.getByTestId("rf-node-net-canfd").getAttribute("data-highlighted")).toBe("true");
    expect(screen.getByTestId("rf-node-node-inverter").getAttribute("data-highlighted")).toBe("true");
    expect(screen.getByTestId("rf-node-node-ccu").getAttribute("data-trace-role")).toBe("dimmed");
    expect(screen.getByTestId("rf-node-node-unrelated").getAttribute("data-trace-role")).toBe("dimmed");

    // F16: Translation hop badge uses clear " · translate" wording with tooltip instead of " · xlat"
    const zcuCard = screen.getByTestId("rf-node-node-zcu");
    expect(zcuCard.textContent).toContain("edge · translate");
    expect(zcuCard.textContent).not.toContain("xlat");
    expect(zcuCard.querySelector('[title="Protocol translation hop"]')).toBeTruthy();
  });

  it("preserves Diagnostic Paths overlay across Budget Dashboard locate jumps and syncs Ethernet toggle (F4)", async () => {
    const model = createDiagnosticReprogrammingBundle();
    render(<ArctionShell mode="readonly" model={model} />);

    await waitFor(() => {
      expect(screen.getByTestId("rf-node-node-inverter")).toBeTruthy();
    });

    const toggleBtn = screen.getByTestId("toggle-diagnostic-paths-overlay");
    fireEvent.click(toggleBtn);
    expect(toggleBtn.getAttribute("aria-pressed")).toBe("true");

    // Clicking a Reprogramming Budget row triggers locateOnCanvas (remounting the canvas section);
    // Diagnostic Paths overlay MUST stay active and trace the located target.
    const reprogSection = screen.getByTestId("budget-reprogramming-section");
    const invRow = reprogSection.querySelector('[data-entity-id="node-inverter"]')!;
    fireEvent.click(within(invRow as HTMLElement).getByRole("button"));

    await waitFor(() => {
      const afterToggle = screen.getByTestId("toggle-diagnostic-paths-overlay");
      expect(afterToggle.getAttribute("aria-pressed")).toBe("true");
      expect(screen.getByTestId("diagnostic-paths-status").textContent).toContain(
        "Trace: node-inverter",
      );
    });

    // Selecting an Ethernet Network chip turns off Diagnostic Paths so toggle states never contradict
    const commView = screen.getByTestId("communication-topology-view");
    const ethChip = within(commView).getByRole("button", { name: /Ethernet Backbone/i });
    fireEvent.click(ethChip);

    await waitFor(() => {
      expect(
        screen.getByTestId("toggle-diagnostic-paths-overlay").getAttribute("aria-pressed"),
      ).toBe("false");
      expect(screen.queryByTestId("diagnostic-paths-status")).toBeNull();
    });

    // Clicking Diagnostic Paths again turns it cleanly back ON and clears Ethernet selection
    fireEvent.click(screen.getByTestId("toggle-diagnostic-paths-overlay"));
    await waitFor(() => {
      expect(
        screen.getByTestId("toggle-diagnostic-paths-overlay").getAttribute("aria-pressed"),
      ).toBe("true");
      expect(screen.getByTestId("diagnostic-paths-status")).toBeTruthy();
    });
  });

  it("keeps unrouted diagnostic target Nodes highlighted and focusable alongside routed targets (F5)", async () => {
    const model = createDiagnosticReprogrammingBundle();
    model.model.nodes.push({
      id: "node-unrouted",
      name: "Unrouted Rear Radar",
      kind: "ecu",
      domain: "domain-platform",
      power_draw: {},
      partitions: [],
      ports: [{ id: "can0", technology: "can_fd", max_bandwidth_mbps: 5 }],
      diagnostics: {
        role: "node",
        reprogramming: { image_mb: 12, max_time_min: 1.5 },
      },
      source_file: "physical/nodes/nodes.yaml",
    });
    model.model.links.push({
      id: "link-unrouted-eth",
      name: "Isolated Link",
      from_node: "node-unrouted",
      from_port: "can0",
      to_node: "node-unrelated",
      to_port: "eth0",
      source_file: "physical/networks/networks.yaml",
    });
    model.resolved_owners["node-unrouted"] = "team-platform";
    model.resolved_diagnostic_routes!.push({
      tester: "node-tester",
      target: "node-unrouted",
      kind: "unrouted",
      traversed_nodes: [],
      traversed_networks: [],
      traversed_links: [],
    });
    model.budgets.reprogramming!.nodes["node-unrouted"] = {
      node_id: "node-unrouted",
      tester_id: "node-tester",
      image_mb: 12,
      max_time_min: 1.5,
      efficiency: 0.5,
      status: "error",
    };

    render(<ArctionShell mode="readonly" model={model} />);
    await waitFor(() => {
      expect(screen.getByTestId("rf-node-node-unrouted")).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId("toggle-diagnostic-paths-overlay"));

    // Both routed and unrouted diagnostic targets stay highlighted (not dimmed) when overlay is ON
    expect(screen.getByTestId("rf-node-node-inverter").getAttribute("data-highlighted")).toBe("true");
    expect(screen.getByTestId("rf-node-node-unrouted").getAttribute("data-highlighted")).toBe("true");
    expect(screen.getByTestId("rf-node-node-unrouted").getAttribute("data-trace-role")).not.toBe("dimmed");
    expect(screen.getByTestId("rf-node-node-unrouted").getAttribute("data-status")).toBe("error");

    // Clicking the unrouted target focuses it and dims unrelated routed paths
    fireEvent.click(screen.getByTestId("rf-node-node-unrouted"));
    expect(screen.getByTestId("rf-node-node-unrouted").getAttribute("data-highlighted")).toBe("true");
    expect(screen.getByTestId("rf-node-node-unrouted").getAttribute("data-trace-role")).toBe("related");
    expect(screen.getByTestId("rf-node-node-ccu").getAttribute("data-trace-role")).toBe("dimmed");
    expect(screen.getByTestId("rf-node-node-inverter").getAttribute("data-trace-role")).toBe("dimmed");
    expect(screen.getByTestId("diagnostic-paths-status").textContent).toContain("Trace: node-unrouted");
  });

  it("shows Reprogramming Budget section on v2 projects with renderReprogrammingAction even before Node.diagnostics exists (F9)", async () => {
    const model = createDiagnosticReprogrammingBundle();
    for (const node of model.model.nodes) {
      delete node.diagnostics;
    }
    model.resolved_diagnostic_routes = [];
    model.model.diagnostic_routes = [];
    model.budgets.reprogramming = {
      efficiency: 0.5,
      warning_pct: 80,
      error_pct: 100,
      nodes: {},
    };
    model.problems = [];
    model.status = "ok";
    model.summary.warnings = 0;

    render(
      <ArctionShell
        mode="desktop"
        model={model}
        renderReprogrammingAction={() => (
          <button type="button" data-testid="reprogramming-settings-btn">
            Settings…
          </button>
        )}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("budget-reprogramming-section")).toBeTruthy();
    });
    expect(screen.getByTestId("reprogramming-settings-btn")).toBeTruthy();
  });

  it("folds reprogramming status on integrated/switched switch Nodes and shows reprogramming problems in DiagnosticsMatrixTab (F12)", async () => {
    const model = createDiagnosticReprogrammingBundle();
    // Attach reprogramming warning to switch node-sw (integrated inside node-ccu or standalone switch)
    const swNode = model.model.nodes.find((n) => n.id === "node-sw")!;
    swNode.parent_node = "node-ccu";
    swNode.diagnostics = {
      role: "gateway",
      reprogramming: { image_mb: 100, max_time_min: 1.0 },
    };
    model.budgets.reprogramming!.nodes["node-sw"] = {
      node_id: "node-sw",
      tester_id: "node-tester",
      image_mb: 100,
      max_time_min: 1.0,
      efficiency: 0.5,
      bottleneck_kind: "link",
      bottleneck_id: "link-tester-sw",
      bottleneck_mbps: 100,
      estimated_time_min: 0.85,
      margin_min: 0.15,
      utilization_pct: 85,
      status: "warning",
    };
    model.problems.push({
      code: "reprogramming_route_unavailable",
      severity: "warning",
      message: "Node 'node-ccu' has no Tester",
      file: "physical/nodes/nodes.yaml",
      line: 20,
      entity_id: "node-ccu",
    });

    render(<ArctionShell mode="readonly" model={model} />);

    await waitFor(() => {
      expect(screen.getByTestId("rf-node-node-sw")).toBeTruthy();
    });
    // Integrated switch reflects reprogramming warning status
    expect(screen.getByTestId("rf-node-node-sw").getAttribute("data-status")).toBe("warning");

    // Switch to Communication Matrix -> Diagnostics tab and verify reprogramming problem pills appear
    fireEvent.click(screen.getByRole("tab", { name: /Communication Matrix/i }));
    fireEvent.click(await screen.findByRole("tab", { name: /^Diagnostics/i }));
    const diagTable = await screen.findByRole("table", { name: "Diagnostic Nodes" });
    expect(diagTable.textContent).toContain("reprogramming_budget_warning");
    expect(diagTable.textContent).toContain("reprogramming_route_unavailable");
  });
});

it("separates node budget thresholds while retaining other node problems", () => {
  const model = createDiagnosticReprogrammingBundle();
  const id = "node-inverter";
  model.budgets.compute.nodes[id] = {
    id, dimensions: {}, max_utilization_pct: 10, status: "ok", functions: [], partitions: {},
  };
  const { rerender } = render(<ArctionShell mode="readonly" initialView="matrix" model={model} />);
  const status = (section: string) => screen.getByTestId(`budget-${section}-section`)
    .querySelector('[data-entity-id="node-inverter"]')!.getAttribute("data-status");
  expect(status("compute")).toBe("ok");
  const next = structuredClone(model);
  next.problems.push({ code: "compute_node_budget_exceeded", entity_id: id, severity: "error", message: "Over capacity" });
  next.budgets.compute.nodes[id].status = "error";
  rerender(<ArctionShell mode="readonly" initialView="matrix" model={next} />);
  expect(status("reprogramming")).toBe("warning");
  rerender(<ArctionShell mode="readonly" initialView="matrix" model={{ ...next, problems: [
    ...next.problems, { code: "broken_reference", entity_id: id, severity: "error", message: "Missing reference" },
  ] }} />);
  expect(status("reprogramming")).toBe("error");
});
