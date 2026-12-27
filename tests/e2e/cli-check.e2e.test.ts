import { execFileSync } from "node:child_process";
import { beforeAll, describe, expect, it } from "vitest";
import { buildCli, fixtureRoot, requireExample3Dir, workspaceRoot } from "./helpers";

describe("arction-cli check E2E", () => {
  let bin: string;

  beforeAll(() => {
    bin = buildCli();
  });

  it("reports both ee-arch-example3 budget warnings as non-blocking Problems", (ctx) => {
    const project = requireExample3Dir(ctx);
    const report = JSON.parse(execFileSync(bin, ["check", project, "--format", "json"], {
      encoding: "utf-8",
    }));
    expect(report).toMatchObject({
      status: "warning",
      summary: { errors: 0, warnings: 2 },
      problems: expect.arrayContaining([
        expect.objectContaining({
          code: "network_budget_warning", entity_id: "net-canfd-front", severity: "warning",
        }),
        expect.objectContaining({
          code: "compute_partition_budget_warning", entity_id: "part-adas-soc", severity: "warning",
        }),
      ]),
    });
    expect(report.problems).toHaveLength(2);
    expect(execFileSync(bin, ["check", project], { encoding: "utf-8" }))
      .toContain("Problems (0 errors, 2 warnings)");
  });

  it("validates the shared minimal Architecture Project fixture in JSON mode", () => {
    const stdout = execFileSync(bin, ["check", fixtureRoot, "--format", "json"], {
      cwd: workspaceRoot,
      encoding: "utf-8",
    });

    const report = JSON.parse(stdout) as {
      schema_version: number;
      status: string;
      summary: { errors: number; warnings: number };
      resolved_owners: Record<string, string>;
      problems: unknown[];
    };

    expect(report.schema_version).toBe(1);
    expect(report.status).toBe("ok");
    expect(report.summary.errors).toBe(0);
    expect(report.summary.warnings).toBe(0);
    expect(report.resolved_owners["fn-perception"]).toBe("team-adas");
    expect(report.resolved_owners["node-ccu"]).toBe("team-platform");
    expect(report.problems).toEqual([]);
  });
});
