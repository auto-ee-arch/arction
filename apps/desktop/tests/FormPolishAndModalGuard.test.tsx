import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureBundle } from "../../../packages/ui/tests/fixtureModel";
import { EntityAuthoringForm } from "../src/EntityAuthoringForm";
import { EntityComposerModal } from "../src/EntityComposerModal";
import { ManagePartitionsModal } from "../src/ManagePartitionsModal";
import { ManagePortsModal } from "../src/ManagePortsModal";
import { NewProjectWizardModal } from "../src/NewProjectWizardModal";
import { createMockDesktopBackend } from "./mockBackend";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Form consistency: human-readable unit labels, Owner inheritance, auto-IDs, and unified modal close protection", () => {
  it("displays human-readable labels with unit suffixes while keeping YAML field keys accessible", () => {
    const model = createFixtureBundle();
    render(
      <EntityAuthoringForm
        model={model}
        entityId="node-ccu"
        activePowerMode="normal"
        onPatchFields={vi.fn()}
        onUpdatePartition={vi.fn()}
        onSetPartitions={vi.fn()}
        onDeleteEntity={vi.fn()}
      />,
    );

    const form = screen.getByTestId("entity-authoring-form");
    // Human-readable unit-suffixed labels
    expect(within(form).getByLabelText(/Voltage \(V\)/)).toBeTruthy();
    expect(within(form).getByLabelText(/CPU \(cores\)/)).toBeTruthy();
    expect(within(form).getByLabelText(/RAM \(MB\)/)).toBeTruthy();
    expect(within(form).getByLabelText(/Flash \(MB\)/)).toBeTruthy();
    expect(within(form).getByLabelText(/NPU \(TOPS\)/)).toBeTruthy();
    // YAML field keys remain accessible for reference
    expect(within(form).getByText("voltage_v")).toBeTruthy();
    expect(within(form).getByText("cpu_cores")).toBeTruthy();
    expect(within(form).getByText("ram_mb")).toBeTruthy();
    expect(within(form).getByLabelText(/voltage_v/)).toBeTruthy();
  });

  it("dynamically displays the resolved Owner inheritance target when switching Domain in modals and Inspector forms", () => {
    const model = createFixtureBundle();
    model.model.domains.push({
      id: "domain-unowned",
      name: "Unowned Sandbox",
      default_owner: null,
      source_file: "teams.yaml",
    });

    // 1) In EntityComposerModal
    render(
      <EntityComposerModal
        model={model}
        seed={{ kind: "node" }}
        onCreate={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    const dialog = screen.getByRole("dialog", { name: "Create Node" });
    const domainSelect = within(dialog).getByLabelText(/^Domain$/i) as HTMLSelectElement;
    const ownerSelect = within(dialog).getByLabelText(/^Owner$/i) as HTMLSelectElement;

    // Default first domain is domain-adas -> team-adas
    expect(domainSelect.value).toBe("domain-adas");
    expect(ownerSelect.options[0].textContent).toBe(
      "(inherit: domain-adas → team-adas)",
    );

    // Switching to domain-platform updates Owner inheritance dynamically
    fireEvent.change(domainSelect, { target: { value: "domain-platform" } });
    expect(ownerSelect.options[0].textContent).toBe(
      "(inherit: domain-platform → team-platform)",
    );

    // Switching to a Domain without default_owner falls back to (none)
    fireEvent.change(domainSelect, { target: { value: "domain-unowned" } });
    expect(ownerSelect.options[0].textContent).toBe("(none)");

    cleanup();

    // 2) In EntityAuthoringForm (Inspector)
    render(
      <EntityAuthoringForm
        model={model}
        entityId="node-ccu"
        activePowerMode="normal"
        onPatchFields={vi.fn()}
        onUpdatePartition={vi.fn()}
        onSetPartitions={vi.fn()}
        onDeleteEntity={vi.fn()}
      />,
    );
    const inspectorForm = screen.getByTestId("entity-authoring-form");
    const inspectorOwner = within(inspectorForm).getByLabelText(
      /^Owner$/i,
    ) as HTMLSelectElement;
    expect(inspectorOwner.options[0].textContent).toBe(
      "(inherit: domain-platform → team-platform)",
    );
  });

  it("generates collision-free auto-incremented default IDs in entity creation modals instead of repeating *-new", () => {
    const model = createFixtureBundle();
    model.model.nodes.push({
      id: "node-1",
      name: "Existing Node 1",
      kind: "ecu",
      domain: "domain-adas",
      power_draw: {},
      partitions: [],
      source_file: "physical/nodes/nodes.yaml",
    });

    // Next Node skips existing node-1 -> node-2
    render(
      <EntityComposerModal
        model={model}
        seed={{ kind: "node" }}
        onCreate={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect((screen.getByLabelText(/^ID$/i) as HTMLInputElement).value).toBe("node-2");
    cleanup();

    // Creating a Link with colliding seeded ID increments suffix -> link-ccu-eth-2
    model.model.links.push({
      id: "link-ccu-front-radar",
      name: "Existing Link",
      from_node: "node-ccu",
      to_node: "node-front-radar",
      source_file: "physical/networks/networks.yaml",
    });
    render(
      <EntityComposerModal
        model={model}
        seed={{ kind: "link", sourceId: "node-ccu", targetId: "node-front-radar" }}
        onCreate={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect((screen.getByLabelText(/^ID$/i) as HTMLInputElement).value).toBe(
      "link-ccu-front-radar-2",
    );
    cleanup();

    // LogicalFunction starts at fn-1 (never fn-new)
    render(
      <EntityComposerModal
        model={model}
        seed={{ kind: "logical_function" }}
        onCreate={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect((screen.getByLabelText(/^ID$/i) as HTMLInputElement).value).toBe("fn-1");
  });

  it("protects unsaved drafts across EntityComposerModal, NewProjectWizardModal, and ManagePortsModal with unified Escape/close confirmation", async () => {
    const model = createFixtureBundle();

    // 1) EntityComposerModal: clean closes immediately on Escape; dirty prompts for confirmation
    const onCloseComposerClean = vi.fn();
    render(
      <EntityComposerModal
        model={model}
        seed={{ kind: "node" }}
        onCreate={vi.fn()}
        onClose={onCloseComposerClean}
      />,
    );
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onCloseComposerClean).toHaveBeenCalledTimes(1);
    cleanup();

    const onCloseComposerDirty = vi.fn();
    render(
      <EntityComposerModal
        model={model}
        seed={{ kind: "node" }}
        onCreate={vi.fn()}
        onClose={onCloseComposerDirty}
      />,
    );
    fireEvent.change(screen.getByLabelText(/^Name$/i), {
      target: { value: "Unsaved Node" },
    });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onCloseComposerDirty).not.toHaveBeenCalled();
    const composerConfirm = screen.getByTestId("modal-discard-confirm");
    fireEvent.click(
      within(composerConfirm).getByRole("button", { name: /keep editing/i }),
    );
    expect(screen.queryByTestId("modal-discard-confirm")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /close modal/i }));
    fireEvent.click(
      within(screen.getByTestId("modal-discard-confirm")).getByRole("button", {
        name: /discard changes/i,
      }),
    );
    expect(onCloseComposerDirty).toHaveBeenCalledTimes(1);
    cleanup();

    // 2) NewProjectWizardModal: clean closes immediately on Escape; dirty prompts on Escape / ×
    const backend = createMockDesktopBackend();
    const onCloseWizardClean = vi.fn();
    render(
      <NewProjectWizardModal
        backend={backend}
        onCreateProject={vi.fn()}
        onClose={onCloseWizardClean}
      />,
    );
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onCloseWizardClean).toHaveBeenCalledTimes(1);
    cleanup();

    const onCloseWizardDirty = vi.fn();
    render(
      <NewProjectWizardModal
        backend={backend}
        onCreateProject={vi.fn()}
        onClose={onCloseWizardDirty}
      />,
    );
    fireEvent.change(screen.getByLabelText("Target Directory"), {
      target: { value: "/tmp/unsaved-wizard" },
    });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onCloseWizardDirty).not.toHaveBeenCalled();
    expect(screen.getByTestId("modal-discard-confirm")).toBeTruthy();
    fireEvent.click(
      within(screen.getByTestId("modal-discard-confirm")).getByRole("button", {
        name: /discard changes/i,
      }),
    );
    expect(onCloseWizardDirty).toHaveBeenCalledTimes(1);
    cleanup();

    // 3) ManagePortsModal: clean closes immediately on Escape; dirty prompts on Escape / ×
    const onClosePortsClean = vi.fn();
    render(
      <ManagePortsModal
        nodeId="node-ccu"
        draftPorts={[]}
        savedPorts={[]}
        saveDirectly={true}
        onCommit={vi.fn()}
        onClose={onClosePortsClean}
      />,
    );
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClosePortsClean).toHaveBeenCalledTimes(1);
    cleanup();

    const onClosePortsDirty = vi.fn();
    render(
      <ManagePortsModal
        nodeId="node-ccu"
        draftPorts={[]}
        savedPorts={[]}
        saveDirectly={true}
        onCommit={vi.fn()}
        onClose={onClosePortsDirty}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /\+ add single port/i }));
    fireEvent.click(screen.getByRole("button", { name: /close port manager/i }));
    expect(onClosePortsDirty).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(screen.getByTestId("modal-discard-confirm")).toBeTruthy();
    });
    fireEvent.click(
      within(screen.getByTestId("modal-discard-confirm")).getByRole("button", {
        name: /discard changes/i,
      }),
    );
    expect(onClosePortsDirty).toHaveBeenCalledTimes(1);
    cleanup();

    // 4) ManagePartitionsModal: clean closes immediately on Escape; dirty prompts on Escape / ×
    const onClosePartsClean = vi.fn();
    render(
      <ManagePartitionsModal
        model={model}
        nodeId="node-front-radar"
        draftPartitions={[]}
        saveDirectly={true}
        onCommit={vi.fn()}
        onClose={onClosePartsClean}
      />,
    );
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClosePartsClean).toHaveBeenCalledTimes(1);
    cleanup();

    const onClosePartsDirty = vi.fn();
    render(
      <ManagePartitionsModal
        model={model}
        nodeId="node-front-radar"
        draftPartitions={[]}
        saveDirectly={true}
        onCommit={vi.fn()}
        onClose={onClosePartsDirty}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /\+ add partition/i }));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClosePartsDirty).not.toHaveBeenCalled();
    fireEvent.click(
      within(screen.getByTestId("modal-discard-confirm")).getByRole("button", {
        name: /discard changes/i,
      }),
    );
    expect(onClosePartsDirty).toHaveBeenCalledTimes(1);
    cleanup();

    // 5) Reverting Link max_bandwidth_mbps back to empty returns EntityComposerModal to clean
    const onCloseLinkReverted = vi.fn();
    render(
      <EntityComposerModal
        model={model}
        seed={{ kind: "link" }}
        onCreate={vi.fn()}
        onClose={onCloseLinkReverted}
      />,
    );
    const bwInput = screen.getByLabelText(/max_bandwidth_mbps/i);
    fireEvent.change(bwInput, { target: { value: "500" } });
    fireEvent.change(bwInput, { target: { value: "" } });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onCloseLinkReverted).toHaveBeenCalledTimes(1);
  });
});
