import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "../src/App";

afterEach(cleanup);

describe("Desktop App", () => {
  it("mounts ArctionShell in desktop mode", () => {
    render(<App />);
    expect(screen.getByRole("heading", { name: "Arction Desktop" })).toBeTruthy();
    expect(screen.getByText("Mode: Desktop IDE")).toBeTruthy();
  });
});
