import type { Pdu } from "@arction/ui";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { createFixtureBundle } from "../../../packages/ui/tests/fixtureModel";
import { BitLayoutModal } from "../src/BitLayoutModal";

afterEach(cleanup);

function layout(length = 4, otherMappings: Pdu["mappings"] = [], mappings?: Pdu["mappings"],
  onSave: (items: Pdu["mappings"]) => Promise<void> = async () => {}) {
  const model = createFixtureBundle();
  model.schema_version = 2;
  model.model.interfaces = [{
    id: "status", name: "Status", kind: "signal", source_file: "logical/status.yaml", consumers: [],
    data_elements: [
      { id: "speed", name: "Speed", type: "uint", length_bits: 16 },
      { id: "gear", name: "Gear", type: "uint", length_bits: 4 },
    ],
  }];
  model.model.interfaces.push({ id: "stream", name: "Video", kind: "signal", source_file: "logical/status.yaml", consumers: [] });
  model.model.pdus = [{ id: "other", name: "Other", source_file: "communication/status.yaml",
    length_kind: "fixed", length_bytes: 4, mappings: otherMappings }];
  return <BitLayoutModal model={model} pdu={{
    id: "frame", name: "Status", source_file: "communication/status.yaml", length_kind: "fixed", length_bytes: length,
    e2e: { reserved_bits: 4 }, secoc: { reserved_bits: 4 },
    mappings: mappings ?? [{ element: "speed", start_bit: 0, byte_order: "little_endian" }],
  }} onSave={onSave} onClose={() => {}} />;
}

it("moves a mapping and previews its byte order within the same contiguous range", () => {
  render(layout());
  fireEvent.click(screen.getByRole("button", { name: /Speed/ }));
  fireEvent.click(screen.getByLabelText("Byte 1, bit 0 · speed"));
  expect(screen.getByLabelText("Byte 0, bit 7 · Free")).toBeTruthy();
  expect(screen.getByLabelText("Byte 1, bit 0 · speed").textContent).toBe("0");
  fireEvent.change(screen.getByLabelText("Byte order"), { target: { value: "big_endian" } });
  expect(screen.getByLabelText("Byte 1, bit 0 · speed").textContent).toBe("8");
  expect(screen.getByLabelText("Byte 2, bit 7 · speed").textContent).toBe("7");
});

it("places an unmapped element and returns it to the list on removal", () => {
  render(layout());
  fireEvent.click(screen.getByRole("button", { name: /Gear/ }));
  fireEvent.click(screen.getByLabelText("Byte 2, bit 3 · Free"));
  expect(screen.getByLabelText("Byte 2, bit 6 · gear")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Remove mapping" }));
  expect(screen.getByLabelText("Byte 2, bit 3 · Free")).toBeTruthy();
  expect(screen.getByRole("button", { name: /Gear.*Unmapped/ })).toBeTruthy();
});

it("guards dirty layouts on Escape and Cancel and keeps edits until discard", () => {
  render(layout());
  fireEvent.click(screen.getByLabelText("Byte 1, bit 0 · speed"));
  fireEvent.keyDown(window, { key: "Escape" });
  fireEvent.click(screen.getByRole("button", { name: "Keep Editing" }));
  expect(screen.getByLabelText("Byte 0, bit 0 · Free")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.getByRole("button", { name: "Discard Changes" })).toBeTruthy();
});

it("prevents a stale draft from saving after a PDU change on disk", () => {
  const view = render(layout());
  fireEvent.click(screen.getByLabelText("Byte 1, bit 0 · speed"));
  view.rerender(layout(5));
  expect((screen.getByRole("button", { name: "Save Layout" }) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByRole("alert").textContent).toContain("changed on disk");
});

it("only a valid element mapping on another PDU takes that DataElement off the list", () => {
  render(layout(4, [{ interface: "gear", start_bit: 0, byte_order: "little_endian" }]));
  expect(screen.getByRole("button", { name: /Gear.*Unmapped/ })).toBeTruthy();
});

it("allows repair of a wrong-kind reference and reuses an opaque Signal from another PDU", () => {
  render(layout(4,
    [{ interface: "stream", start_bit: 0, byte_order: "little_endian" }],
    [{ interface: "gear", start_bit: 1, byte_order: "big_endian" }],
  ));
  expect(screen.getByLabelText("Byte 0, bit 1 · Free")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Remove mapping" }));
  fireEvent.click(screen.getByRole("button", { name: /Video.*Whole Signal/ }));
  fireEvent.click(screen.getByLabelText("Byte 0, bit 0 · Free"));
  expect(screen.getByLabelText("Byte 2, bit 7 · stream")).toBeTruthy();
});

it("jumps to both protection regions even when they share the last byte of a long PDU", () => {
  render(layout(65));
  fireEvent.click(screen.getByRole("button", { name: /E2E · 4 bits/ }));
  expect(screen.getByLabelText("Byte 64, bit 3 · E2E")).toBeTruthy();
  expect(screen.getByLabelText("Byte 64, bit 4 · SecOC")).toBeTruthy();
});

it("keeps unchanged YAML rows in place when replacing one target with another", () => {
  let saved: Pdu["mappings"] = [];
  render(layout(4, [], [
    { element: "gear", start_bit: 0, byte_order: "little_endian" },
    { element: "speed", start_bit: 4, byte_order: "little_endian" },
  ], async items => { saved = items; }));
  fireEvent.click(screen.getByRole("button", { name: "Remove mapping" }));
  fireEvent.click(screen.getByRole("button", { name: /Video.*Whole Signal/ }));
  fireEvent.click(screen.getByLabelText("Byte 0, bit 0 · Free"));
  fireEvent.click(screen.getByRole("button", { name: "Save Layout" }));
  expect(saved[1]).toEqual({ element: "speed", start_bit: 4, byte_order: "little_endian" });
});

it("marks a mapping entirely past the grid and clears the warning after moving it back", () => {
  render(layout(4, [], [{ element: "speed", start_bit: 32, byte_order: "little_endian" }]));
  const speed = screen.getByRole("button", { name: /Speed/ });
  expect(speed.getAttribute("aria-invalid")).toBe("true");
  expect(screen.getByText(/Beyond grid.*speed/)).toBeTruthy();
  fireEvent.click(screen.getByLabelText("Byte 0, bit 0 · Free"));
  expect(speed.getAttribute("aria-invalid")).toBe("false");
  expect(screen.queryByText(/Beyond grid/)).toBeNull();
});

it("selects the surviving occurrence after removing a duplicate and retains sibling order", () => {
  let saved: Pdu["mappings"] = [];
  const gear = { element: "gear", start_bit: 16, byte_order: "little_endian" } as const;
  const speed = { element: "speed", start_bit: 32, byte_order: "big_endian" } as const;
  render(layout(8, [], [{ ...speed, start_bit: 0 }, gear, speed], async items => { saved = items; }));
  fireEvent.click(screen.getByRole("button", { name: "Remove mapping" }));
  expect(screen.getByRole("button", { name: /Speed/ }).getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(screen.getByLabelText("Byte 3, bit 0 · Free"));
  fireEvent.click(screen.getByRole("button", { name: "Save Layout" }));
  expect(saved).toEqual([gear, { ...speed, start_bit: 24 }]);
});
