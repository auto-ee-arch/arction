import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { ArctionShell } from "../src/index";
import { createFixtureBundle } from "./fixtureModel";

afterEach(cleanup);

const source = {
  source_file: "communication/body.yaml",
  source_span: { start_line: 20, end_line: 30 },
  resolved_owner: "team-platform",
};

function vehicle() {
  const bundle = createFixtureBundle();
  bundle.schema_version = 2;
  const m = bundle.model;
  m.interfaces = [
    {
      id: "travel",
      name: "Travel",
      kind: "signal",
      producer: "fn-perception",
      consumers: ["fn-planning"],
      source_file: "logical/body.yaml",
      data_elements: [
        {
          id: "target",
          name: "Target travel",
          type: "uint",
          length_bits: 10,
          factor: 0.1,
          min: 0,
          max: 100,
          unit: "%",
        },
      ],
    },
  ];
  m.pdus = [
    {
      ...source,
      id: "data",
      name: "Request",
      length_kind: "fixed",
      length_bytes: 2,
      mappings: [{ element: "target", start_bit: 3, byte_order: "little_endian" }],
    },
  ];
  m.frames = [
    {
      ...source,
      id: "tx",
      name: "Travel request",
      network: "net-canfd-front",
      pdu: "data",
      length_bytes: 2,
      can_id: 257,
      id_format: "standard",
      fd: true,
      brs: true,
      transmitter: "node-ccu",
      cycle_ms: 20,
      send_type: "cyclic",
    },
  ];
  return bundle;
}

it("browses CAN-FD bit layout and receiver, filters by bus ownership and opens the source in the read-only Inspector", () => {
  render(<ArctionShell mode="readonly" model={vehicle()} />);
  fireEvent.click(screen.getByRole("tab", { name: "Communication Matrix" }));
  expect(screen.getByRole("tab", { name: "CAN/CAN-FD" }).getAttribute("aria-selected")).toBe("true");
  const row = screen.getByRole("row", { name: /0x101/ });
  for (const text of [
    "Target travel",
    "3",
    "10",
    "little_endian",
    "0.1",
    "100",
    "fn-planning",
    "node-ccu",
    "20 ms",
    "cyclic",
    "BRS",
  ]) {
    expect(row.textContent).toContain(text);
  }
  fireEvent.click(row);
  expect(screen.getByTestId("entity-inspector").textContent).toContain("communication/body.yaml:20");
  for (const [label, value] of [
    ["Domain Filter", "domain-adas"],
    ["Team Filter", "team-adas"],
  ]) {
    const filter = screen.getByLabelText(label);
    fireEvent.change(filter, { target: { value } });
    expect(screen.queryByRole("row", { name: /0x101/ })).toBeNull();
    fireEvent.change(filter, { target: { value: "" } });
  }
  expect(
    within(screen.getByTestId("entity-inspector")).queryByRole("button", { name: /save|edit|delete/i }),
  ).toBeNull();
});

it("filters LIN frames and ordered slots together and selects their ScheduleTable without edit controls", () => {
  const bundle = vehicle();
  const m = bundle.model;
  for (const id of ["rear", "front"]) {
    m.networks.push({ ...source, id, name: id, technology: "lin", domain: "domain-platform" });
    m.frames?.push({
      ...source,
      id: "rx-" + id,
      name: "Request " + id,
      network: id,
      pdu: "data",
      length_bytes: 2,
      frame_id: 16,
      publisher: "node-ccu",
    });
  }
  m.schedule_tables = [
    {
      ...source,
      id: "cycle",
      name: "Rear loop",
      network: "rear",
      slots: [{ frame: "rx-rear", delay_ms: 20 }],
    },
  ];
  render(<ArctionShell mode="readonly" model={bundle} initialView="matrix" />);
  fireEvent.click(screen.getByRole("tab", { name: "LIN" }));
  const filter = screen.getByLabelText("Matrix Network");
  fireEvent.change(filter, { target: { value: "front" } });
  expect(screen.queryByRole("row", { name: /Rear loop/ })).toBeNull();
  fireEvent.change(filter, { target: { value: "rear" } });
  expect(screen.queryByRole("row", { name: /Request front/ })).toBeNull();
  expect(screen.getByRole("row", { name: /Request rear/ }).textContent).toContain("node-ccu");
  fireEvent.click(screen.getByRole("row", { name: /Rear loop.*20 ms/ }));
  expect(screen.getByTestId("entity-inspector").textContent).toContain("ScheduleTable");
  expect(screen.queryByRole("button", { name: /add |delete|save /i })).toBeNull();
  fireEvent.click(screen.getByRole("tab", { name: "CAN/CAN-FD" }));
  expect(screen.getByRole("row", { name: /0x101/ })).toBeTruthy();
});

it("shows the gateway on this bus separately from end-to-end consumers", () => {
  const bundle = vehicle();
  bundle.model.links.push({
    ...source, id: "tap", name: "Gateway tap", from_node: "node-bridge", network: "net-canfd-front",
  });
  bundle.budgets.network.routes.travel = {
    interface_id: "travel", avg_mbps: 0.001, peak_mbps: 0.001, kind: "inferred",
    traversed_networks: ["net-canfd-front", "rear"], traversed_links: ["tap", "rear-tap"],
  };
  render(<ArctionShell mode="readonly" model={bundle} initialView="matrix" />);
  const row = screen.getByRole("row", { name: /0x101/ });
  expect(within(row).getByRole("cell", { name: "node-bridge" })).toBeTruthy();
  expect(row.textContent).toContain("fn-planning");
});
