import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const workspaceRoot = path.resolve(import.meta.dirname, "../..");
const fixtureRoot = path.join(workspaceRoot, "tests/fixtures/minimal-project");
const cliBinary = path.join(
  workspaceRoot,
  "target/debug",
  process.platform === "win32" ? "arction-cli.exe" : "arction-cli",
);

function ensureCliBuilt(): string {
  if (!existsSync(cliBinary)) {
    execFileSync("cargo", ["build", "--bin", "arction-cli"], {
      cwd: workspaceRoot,
      stdio: "inherit",
    });
  }
  return cliBinary;
}

describe("arction-cli check E2E", () => {
  it("validates the shared minimal Architecture Project fixture in JSON mode", () => {
    const bin = ensureCliBuilt();
    const stdout = execFileSync(bin, ["check", fixtureRoot, "--format", "json"], {
      cwd: workspaceRoot,
      encoding: "utf-8",
    });

    const report = JSON.parse(stdout) as {
      schema_version: number;
      status: string;
      summary: { errors: number; warnings: number };
      resolved_owners: Record<string, string>;
      diagnostics: unknown[];
    };

    expect(report.schema_version).toBe(1);
    expect(report.status).toBe("ok");
    expect(report.summary.errors).toBe(0);
    expect(report.summary.warnings).toBe(0);
    expect(report.resolved_owners["fn-perception"]).toBe("team-adas");
    expect(report.resolved_owners["node-ccu"]).toBe("team-platform");
    expect(report.diagnostics).toEqual([]);
  });
});
