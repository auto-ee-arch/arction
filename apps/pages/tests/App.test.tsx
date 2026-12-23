import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "../src/App";

afterEach(cleanup);

describe("Pages App", () => {
  it("mounts ArctionShell in readonly mode", () => {
    render(<App />);
    expect(screen.getByRole("heading", { name: "Arction Pages Viewer" })).toBeTruthy();
    expect(screen.getByText("Mode: Read-Only Viewer")).toBeTruthy();
  });
});
