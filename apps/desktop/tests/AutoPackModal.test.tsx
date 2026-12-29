import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PagesModelBundle } from "@arction/ui";
import { createFixtureBundle } from "../../../packages/ui/tests/fixtureModel";
import { AutoPackModal } from "../src/AutoPackModal";
import { App } from "../src/App";
import type {
  DesktopProjectSnapshot,
  PackPlan,
} from "../src/ipc";
import { createMockDesktopBackend } from "./mockBackend";

function createV2UnpackedBundle(): PagesModelBundle {
  const base = createFixtureBundle();
  return {
    ...base,
    schema_version: 2,
    status: "error",
    summary: {
      ...base.summary,
      errors: 1,
      warnings: 1,
    },
    problems: [
      {
        code: "unpacked_interface",
        severity: "error",
        message: "Interface 'if-radar-objects' is not fully packed: not mapped to any PDU",
        file: "logical/adas.yaml",
        line: 10,
        entity_id: "if-radar-objects",
      },
      {
        code: "network_budget_warning",
        severity: "warning",
        message: "CAN-FD Front utilization at 76%",
        file: "physical/networks/canfd.yaml",
        line: 3,
        entity_id: "net-canfd-front",
      },
    ],
    unpacked_interfaces: [
      {
        interface_id: "if-radar-objects",
        name: "Radar Object List",
        reasons: ["not mapped to any PDU"],
      },
    ],
    model: {
      ...base.model,
      functions: [
        ...base.model.functions,
        {
          id: "fn-radar",
          name: "Front Radar",
          domain: "domain-adas",
          resolved_owner: "team-adas",
          source_file: "logical/adas.yaml",
        },
      ],
      interfaces: [
        {
          id: "if-radar-objects",
          name: "Radar Object List",
          kind: "signal",
          producer: "fn-radar",
          consumers: ["fn-perception"],
          domain: "domain-adas",
          resolved_owner: "team-adas",
          payload_bytes: 32,
          rate_hz: 50,
          source_file: "logical/adas.yaml",
        },
      ],
      function_allocations: [
        ...base.model.function_allocations,
        {
          id: "alloc-radar",
          function: "fn-radar",
          node: "node-front-radar",
          domain: "domain-adas",
          resolved_owner: "team-adas",
          source_file: "allocations/adas.yaml",
        },
      ],
      pdus: [],
      frames: [],
      schedule_tables: [],
      socket_connections: [],
      service_bindings: [],
    },
  };
}

function createV2PackedBundle(base: PagesModelBundle): PagesModelBundle {
  return {
    ...base,
    status: "warning",
    summary: {
      ...base.summary,
      errors: 0,
      warnings: 1,
    },
    problems: [
      {
        code: "network_budget_warning",
        severity: "warning",
        message: "CAN-FD Front utilization at 76%",
        file: "physical/networks/canfd.yaml",
        line: 3,
        entity_id: "net-canfd-front",
      },
    ],
    unpacked_interfaces: [],
    model: {
      ...base.model,
      pdus: [
        {
          id: "pdu-radar-objects",
          name: "Radar Object List",
          length_kind: "fixed",
          length_bytes: 32,
          mappings: [
            {
              interface: "if-radar-objects",
              start_bit: 0,
              byte_order: "little_endian",
            },
          ],
          source_file: "communication/auto-pack.yaml",
        },
      ],
      frames: [
        {
          id: "frame-radar-objects",
          name: "Radar Object List",
          network: "net-canfd-front",
          pdu: "pdu-radar-objects",
          length_bytes: 32,
          can_id: 0x101,
          id_format: "standard",
          fd: true,
          brs: true,
          send_type: "cyclic",
          cycle_ms: 20,
          transmitter: "node-radar",
          source_file: "communication/auto-pack.yaml",
        },
      ],
    },
  };
}

function createDraftPlan(overrides: Partial<PackPlan> = {}): PackPlan {
  return {
    plan_revision: "fixture-revision",
    target_file: "communication/auto-pack.yaml",
    ordered_interface_ids: ["if-radar-objects"],
    entities: [
      {
        kind: "pdu",
        id: "pdu-radar-objects",
        name: "Radar Object List",
        target_file: "communication/auto-pack.yaml",
        interface_id: "if-radar-objects",
        summary: "fixed 32 B (opaque Signal)",
      },
      {
        kind: "frame",
        id: "frame-radar-objects",
        name: "Radar Object List",
        target_file: "communication/auto-pack.yaml",
        interface_id: "if-radar-objects",
        summary: "CAN-FD on net-canfd-front (CAN ID 0x101, 32 B, tx node-radar)",
      },
    ],
    skipped: [],
    draft_yaml:
      "pdus:\n  - id: pdu-radar-objects\nframes:\n  - id: frame-radar-objects\n",
    file_patches: [
      {
        file: "communication/auto-pack.yaml",
        existed: false,
        content:
          "pdus:\n  - id: pdu-radar-objects\nframes:\n  - id: frame-radar-objects\n",
        patch_yaml:
          "pdus:\n  - id: pdu-radar-objects\nframes:\n  - id: frame-radar-objects\n",
      },
    ],
    preview_status: "warning",
    preview_problems: [],
    remaining_unpacked: [],
    has_conflicts: false,
    conflict_messages: [],
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
});

describe("Desktop Auto-pack assistant triggers and preview modal", () => {
  it("opens from Communication Matrix toolbar, previews planned entities, and applies live updates", async () => {
    const initialBundle = createV2UnpackedBundle();
    const packedBundle = createV2PackedBundle(initialBundle);
    const snapshot: DesktopProjectSnapshot = {
      project_path: "/tmp/v2-pack-project",
      bundle: initialBundle,
      git_status: { is_git_repo: false, branch: null, modified_files: 0, repo_root: null },
      loaded_at_ms: 1735036800000,
    };

    const previewAutoPack = vi.fn(async () => createDraftPlan());
    const applyAutoPack = vi.fn(async () => ({
      outcome: {
        written_files: ["communication/auto-pack.yaml"],
        created_entities: createDraftPlan().entities,
        status: "warning" as const,
        problems: packedBundle.problems,
        remaining_unpacked: [],
      },
      snapshot: { ...snapshot, bundle: packedBundle },
    }));

    const backend = createMockDesktopBackend({
      getInitialProjectPath: vi.fn(async () => "/tmp/v2-pack-project"),
      openProject: vi.fn(async () => snapshot),
      previewAutoPack,
      applyAutoPack,
    });

    render(<App backend={backend} />);
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: "Communication Matrix" })).toBeTruthy();
    });

    // Open Setup Guide to watch Modeling Completeness turn green after apply
    fireEvent.click(screen.getByRole("button", { name: "Setup Guide" }));
    expect(screen.getByTestId("setup-step-packing").textContent).toContain("1 unpacked");

    // Switch to Communication Matrix and click Auto-pack…
    fireEvent.click(screen.getByRole("tab", { name: "Communication Matrix" }));
    const matrixTrigger = screen.getByTestId("matrix-auto-pack-btn");
    fireEvent.click(matrixTrigger);

    const dialog = await screen.findByRole("dialog", { name: "Auto-pack Assistant" });
    await waitFor(() => {
      expect(within(dialog).getByText("pdu-radar-objects")).toBeTruthy();
      expect(within(dialog).getByText("frame-radar-objects")).toBeTruthy();
    });
    expect(previewAutoPack).toHaveBeenCalledTimes(1);
    expect(applyAutoPack).not.toHaveBeenCalled();

    // Confirm Apply Auto-pack
    fireEvent.click(within(dialog).getByRole("button", { name: /Apply Auto-pack/i }));

    await waitFor(() => {
      expect(applyAutoPack).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole("dialog", { name: "Auto-pack Assistant" })).toBeNull();
    });

    // Verify live updates: unpacked_interface Problem cleared, Setup Guide milestone done, Matrix populated
    expect(screen.getByTestId("summary-error-count").textContent).toBe("0");
    expect(screen.getByTestId("setup-step-packing").textContent).toContain("packed");
    expect(screen.getByTestId("setup-step-packing").textContent).not.toContain("1 unpacked");
    expect(screen.getByText("0x101")).toBeTruthy();
  });

  it("opens from Setup Guide Communication Packing milestone and unpacked-Interface Problems", async () => {
    const initialBundle = createV2UnpackedBundle();
    const snapshot: DesktopProjectSnapshot = {
      project_path: "/tmp/v2-pack-triggers",
      bundle: initialBundle,
      git_status: { is_git_repo: false, branch: null, modified_files: 0, repo_root: null },
      loaded_at_ms: 1735036800000,
    };

    const previewAutoPack = vi.fn(async () => createDraftPlan());
    const backend = createMockDesktopBackend({
      getInitialProjectPath: vi.fn(async () => "/tmp/v2-pack-triggers"),
      openProject: vi.fn(async () => snapshot),
      previewAutoPack,
    });

    render(<App backend={backend} />);
    await waitFor(() => {
      expect(screen.getByTestId("problems-section")).toBeTruthy();
    });

    // 1. Trigger from unpacked_interface Problem (must NOT appear on network_budget_warning)
    const problemTrigger = screen.getByTestId("problem-auto-pack-if-radar-objects");
    expect(screen.queryByTestId("problem-auto-pack-net-canfd-front")).toBeNull();

    fireEvent.click(problemTrigger);
    const dialog1 = await screen.findByRole("dialog", { name: "Auto-pack Assistant" });
    await waitFor(() => {
      expect(previewAutoPack).toHaveBeenCalledWith(
        expect.objectContaining({ interface_ids: ["if-radar-objects"] }),
      );
    });
    fireEvent.click(within(dialog1).getByRole("button", { name: "Cancel" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Auto-pack Assistant" })).toBeNull();
    });

    // 2. Trigger from Setup Guide Communication Packing milestone
    fireEvent.click(screen.getByRole("button", { name: "Setup Guide" }));
    fireEvent.click(screen.getByTestId("setup-guide-auto-pack-btn"));
    const dialog2 = await screen.findByRole("dialog", { name: "Auto-pack Assistant" });
    await waitFor(() => {
      expect(within(dialog2).getByText("pdu-radar-objects")).toBeTruthy();
    });
  });

  it("surfaces conflicts before writing and hides Auto-pack on schema v1 projects", async () => {
    const v1Bundle = createFixtureBundle(); // schema_version: 1
    const v1Snapshot: DesktopProjectSnapshot = {
      project_path: "/tmp/v1-project",
      bundle: v1Bundle,
      git_status: { is_git_repo: false, branch: null, modified_files: 0, repo_root: null },
      loaded_at_ms: 1735036800000,
    };
    const v1Backend = createMockDesktopBackend({
      getInitialProjectPath: vi.fn(async () => "/tmp/v1-project"),
      openProject: vi.fn(async () => v1Snapshot),
    });

    render(<App backend={v1Backend} />);
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: "Communication Matrix" })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("tab", { name: "Communication Matrix" }));
    expect(screen.queryByTestId("matrix-auto-pack-btn")).toBeNull();
    cleanup();

    // Now verify conflict display on a v2 project
    const v2Bundle = createV2UnpackedBundle();
    const v2Snapshot: DesktopProjectSnapshot = {
      project_path: "/tmp/v2-conflict",
      bundle: v2Bundle,
      git_status: { is_git_repo: false, branch: null, modified_files: 0, repo_root: null },
      loaded_at_ms: 1735036800000,
    };
    const conflictPlan = createDraftPlan({
      entities: [],
      has_conflicts: true,
      conflict_messages: ["Interface 'if-radar-objects' has no resolved route; carrier generation skipped"],
      skipped: [
        {
          interface_id: "if-radar-objects",
          name: "Radar Object List",
          reason: "Interface 'if-radar-objects' has no resolved route; carrier generation skipped",
        },
      ],
      remaining_unpacked: [
        {
          interface_id: "if-radar-objects",
          name: "Radar Object List",
          reasons: ["not mapped to any PDU"],
        },
      ],
    });
    const v2Backend = createMockDesktopBackend({
      getInitialProjectPath: vi.fn(async () => "/tmp/v2-conflict"),
      openProject: vi.fn(async () => v2Snapshot),
      previewAutoPack: vi.fn(async () => conflictPlan),
    });

    render(<App backend={v2Backend} />);
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: "Communication Matrix" })).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("tab", { name: "Communication Matrix" }));
    fireEvent.click(screen.getByTestId("matrix-auto-pack-btn"));

    const dialog = await screen.findByRole("dialog", { name: "Auto-pack Assistant" });
    await waitFor(() => {
      expect(within(dialog).getByText(/has no resolved route/i)).toBeTruthy();
    });
    expect(
      (within(dialog).getByRole("button", { name: /Apply Auto-pack/i }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });
});

it("requires a fresh preview for a changed target and confirms that revision only", async () => {
  const onApply = vi.fn(async () => {});
  const previewAutoPack = vi.fn(async (options?: { target_file?: string }) => {
    const plan = createDraftPlan();
    const file = options?.target_file ?? plan.target_file;
    return {
      ...plan,
      target_file: file,
      entities: plan.entities.map((entity) => ({ ...entity, target_file: file })),
      file_patches: plan.file_patches.map((patch) => ({ ...patch, file })),
      plan_revision: options?.target_file ? "new-version" : "original",
    };
  });
  render(
    <AutoPackModal
      model={createV2UnpackedBundle()}
      backend={createMockDesktopBackend({ previewAutoPack })}
      onApply={onApply}
      onClose={() => {}}
    />,
  );
  const input = await screen.findByDisplayValue("communication/auto-pack.yaml");
  const apply = screen.getByRole("button", { name: "Apply Auto-pack" }) as HTMLButtonElement;
  fireEvent.change(input, { target: { value: "communication/custom.yaml" } });
  expect(apply.disabled).toBe(true);
  const refresh = screen.getByRole("button", { name: "Refresh Preview" });
  fireEvent.click(refresh);
  await waitFor(() => expect(apply.disabled).toBe(false));
  fireEvent.click(refresh);
  await waitFor(() => expect(previewAutoPack).toHaveBeenCalledTimes(3));
  await waitFor(() => expect(apply.disabled).toBe(false));
  fireEvent.click(apply);
  await waitFor(() => {
    expect(onApply).toHaveBeenCalledWith({ target_file: "communication/custom.yaml" }, "new-version");
  });
});

it("blocks confirmation of a nonempty draft with a budget conflict", async () => {
  const plan = createDraftPlan({
    preview_status: "error",
    has_conflicts: true,
    conflict_messages: ["[network_budget_exceeded] Front CAN-FD exceeds 85%"],
  });
  const backend = createMockDesktopBackend({ previewAutoPack: async () => plan });
  render(
    <AutoPackModal
      model={createV2UnpackedBundle()}
      backend={backend}
      onApply={vi.fn()}
      onClose={() => {}}
    />,
  );
  await screen.findByText(/Front CAN-FD exceeds/);
  expect((screen.getByTestId("auto-pack-confirm-btn") as HTMLButtonElement).disabled).toBe(true);
});

it("does not describe an incomplete target as packed when no carrier can be added", async () => {
  const plan = createDraftPlan({
    preview_status: "error",
    has_conflicts: true,
    entities: [],
    file_patches: [],
    draft_yaml: "",
    conflict_messages: ["Interface 'if-radar-objects' remains unpacked"],
    remaining_unpacked: createV2UnpackedBundle().unpacked_interfaces ?? [],
  });
  const backend = createMockDesktopBackend({ previewAutoPack: async () => plan });
  render(
    <AutoPackModal
      model={createV2UnpackedBundle()}
      backend={backend}
      onApply={vi.fn()}
      onClose={() => {}}
    />,
  );
  const empty = await screen.findByTestId("auto-pack-empty");
  expect(empty.textContent).toContain("No communication entities could be drafted");
});
