import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ArctionShell } from "../src/index";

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
});
