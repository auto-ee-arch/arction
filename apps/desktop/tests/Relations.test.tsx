import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createFixtureBundle } from "../../../packages/ui/tests/fixtureModel";
import { EntityComposerModal, type EntityDraftSeed } from "../src/EntityComposerModal";
import { EntityAuthoringForm } from "../src/EntityAuthoringForm";

afterEach(cleanup);

function form(model: ReturnType<typeof createFixtureBundle>, draft: EntityDraftSeed | string) {
  const save = vi.fn().mockResolvedValue(undefined);
  render(typeof draft === "string"
    ? <EntityAuthoringForm model={model} entityId={draft} activePowerMode="normal"
        onPatchFields={save} onDeleteEntity={vi.fn()} onSetPartitions={vi.fn()} onUpdatePartition={vi.fn()} />
    : <EntityComposerModal model={model} seed={draft} onCreate={save} onClose={vi.fn()} />);
  return save;
}

const field = (label: string) => screen.getByLabelText(label) as HTMLInputElement | HTMLSelectElement;
const change = (label: string, value: string) => fireEvent.change(field(label), { target: { value } });

it("shows endpoint occupancy and follows the slower port until a manual Link override", () => {
  const model = createFixtureBundle();
  model.model.nodes[0].ports = [{ id: "p0", max_bandwidth_mbps: 1000 }];
  model.model.nodes[1].ports = [{ id: "p0", max_bandwidth_mbps: 100 }, { id: "p1", max_bandwidth_mbps: 500 }];
  Object.assign(model.model.links[0], { from_port: "p0", to_node: "node-front-radar", to_port: "p1" });
  form(model, { kind: "link", sourceId: "node-ccu", targetId: "node-front-radar", sourcePort: "p0", targetPort: "p0" });
  expect(field("from_port").textContent).toContain("p0 [used by link-ccu-eth]");
  expect(field("to_port").textContent).toContain("p0 [free]");
  expect(field("max_bandwidth_mbps").value).toBe("100");
  change("to_port", "p1");
  expect(field("max_bandwidth_mbps").value).toBe("500");
  change("max_bandwidth_mbps", "40");
  change("to_port", "p0");
  expect(field("max_bandwidth_mbps").value).toBe("40");
  cleanup();
  form(model, "link-ccu-eth");
  expect(field("to_port").textContent).toContain("p1 [used by link-ccu-eth]");
  change("to_port", "p0");
  expect(field("max_bandwidth_mbps").value).toBe("100");
});

it("defaults to an unallocated function and requires a partition only on partitioned Nodes", () => {
  const model = createFixtureBundle();
  model.model.function_allocations.pop();
  form(model, { kind: "function_allocation" });
  expect(field("LogicalFunction").value).toBe("fn-planning");
  expect(field("ComputePartition").value).toBe("part-adas-soc");
  expect(field("ComputePartition").required).toBe(true);
  change("Target Node", "node-front-radar");
  expect(field("ComputePartition").required).toBe(false);
  expect(field("ComputePartition").value).toBe("");
  change("Target Node", "node-ccu");
  expect(field("ComputePartition").value).toBe("part-adas-soc");
});

it("filters targets without losing selections and removes a new power source from its targets", () => {
  const save = form(createFixtureBundle(), "ch-ccu");
  const targets = within(screen.getByRole("group", { name: "targets" }));
  change("Search targets", "RADAR");
  expect(targets.queryByRole("checkbox", { name: /node-ccu/ })).toBeNull();
  fireEvent.click(targets.getByRole("checkbox", { name: /node-front-radar/ }));
  change("Search targets", "");
  expect((targets.getByRole("checkbox", { name: /node-ccu/ }) as HTMLInputElement).checked).toBe(true);
  change("source", "node-ccu");
  expect(targets.queryByRole("checkbox", { name: /node-ccu/ })).toBeNull();
  expect(screen.getByText(/cross-voltage/i)).toBeTruthy();
  expect(screen.getByText(/cold standby/i)).toBeTruthy();
  fireEvent.click(screen.getByText("Save Changes"));
  expect(save).toHaveBeenCalledWith("ch-ccu", expect.arrayContaining([
    { path: ["targets"], op: "set", value: ["node-front-radar"] },
  ]));
});

it("switches Signal modes, validating overhead and removing incompatible saved rates", () => {
  const model = createFixtureBundle();
  const iface = model.model.interfaces[0];
  delete iface.avg_mbps;
  delete iface.peak_mbps;
  Object.assign(iface, { kind: "signal", payload_bytes: 32, rate_hz: 40 });
  const save = form(model, iface.id);
  change("overhead_factor", "0.9");
  fireEvent.click(screen.getByText("Save Changes"));
  expect(screen.getByRole("alert").textContent).toContain(">= 1.0");
  expect(save).not.toHaveBeenCalled();
  fireEvent.click(screen.getByLabelText("Explicit Bandwidth"));
  expect(screen.queryByLabelText("payload_bytes")).toBeNull();
  change("bandwidth_mbps", "4");
  fireEvent.click(screen.getByText("Save Changes"));
  expect(save).toHaveBeenCalledWith(iface.id, expect.arrayContaining([
    { path: ["payload_bytes"], op: "remove" },
    { path: ["rate_hz"], op: "remove" },
    { path: ["bandwidth_mbps"], op: "set", value: 4 },
  ]));
});

it("lets Service authors clear YAML bandwidth and rejects peak below average", () => {
  const model = createFixtureBundle();
  const iface = model.model.interfaces[0];
  delete iface.avg_mbps;
  delete iface.peak_mbps;
  iface.bandwidth_mbps = 7;
  const save = form(model, iface.id);
  expect(field("bandwidth_mbps").value).toBe("7");
  change("avg_mbps", "5");
  fireEvent.click(screen.getByText("Save Changes"));
  expect(screen.getByRole("alert").textContent).toContain("bandwidth_mbps");
  change("bandwidth_mbps", "");
  change("peak_mbps", "4");
  fireEvent.click(screen.getByText("Save Changes"));
  expect(screen.getByRole("alert").textContent).toMatch(/peak_mbps.*avg_mbps/);
  expect(save).not.toHaveBeenCalled();
  change("peak_mbps", "5");
  fireEvent.click(screen.getByText("Save Changes"));
  expect(save).toHaveBeenCalledWith(iface.id, expect.arrayContaining([
    { path: ["bandwidth_mbps"], op: "remove" },
    { path: ["peak_mbps"], op: "set", value: 5 },
  ]));
});

it("saves the displayed default for an existing allocation missing a partition", () => {
  const model = createFixtureBundle();
  model.model.function_allocations[0].partition = null;
  const save = form(model, "alloc-perception");
  expect(field("partition").value).toBe("part-adas-soc");
  fireEvent.click(screen.getByText("Save Changes"));
  expect(save).toHaveBeenCalledWith("alloc-perception", [
    { path: ["partition"], op: "set", value: "part-adas-soc" },
  ]);
});

it("keeps explicit Signal mode while replacing saved bandwidth", () => {
  const model = createFixtureBundle();
  const iface = model.model.interfaces[0];
  delete iface.avg_mbps;
  delete iface.peak_mbps;
  Object.assign(iface, { kind: "signal", bandwidth_mbps: 5 });
  const save = form(model, iface.id);
  change("bandwidth_mbps", "");
  change("bandwidth_mbps", "8");
  fireEvent.click(screen.getByText("Save Changes"));
  expect(save).toHaveBeenCalledWith(iface.id, [{ path: ["bandwidth_mbps"], op: "set", value: 8 }]);
});

it("preserves a saved Link cap below both port speeds when reconnecting", () => {
  const model = createFixtureBundle();
  model.model.nodes[0].ports = [{ id: "p0", max_bandwidth_mbps: 1000 }];
  model.model.nodes[1].ports = [{ id: "p0", max_bandwidth_mbps: 100 }, { id: "p1", max_bandwidth_mbps: 500 }];
  Object.assign(model.model.links[0], {
    from_port: "p0", to_node: "node-front-radar", to_port: "p0", max_bandwidth_mbps: 40,
  });
  form(model, "link-ccu-eth");
  change("to_port", "p1");
  expect(field("max_bandwidth_mbps").value).toBe("40");
  change("max_bandwidth_mbps", "");
  change("to_port", "p0");
  expect(field("max_bandwidth_mbps").value).toBe("100");
});
