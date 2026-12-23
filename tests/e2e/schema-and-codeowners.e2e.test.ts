import Ajv from "ajv";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

const workspaceRoot = path.resolve(import.meta.dirname, "../..");
const fixtureRoot = path.join(workspaceRoot, "tests/fixtures/minimal-project");
const cliBinary = path.join(
  workspaceRoot,
  "target/debug",
  process.platform === "win32" ? "arction-cli.exe" : "arction-cli",
);

function buildCli(): string {
  execFileSync("cargo", ["build", "--bin", "arction-cli"], {
    cwd: workspaceRoot,
    stdio: "inherit",
  });
  return cliBinary;
}

function collectYamlFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) {
    return [];
  }
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectYamlFiles(full));
    } else if (entry.isFile() && /\.ya?ml$/i.test(entry.name)) {
      results.push(full);
    }
  }
  return results.sort();
}

function loadValidators(schemasDir: string): Record<string, ReturnType<Ajv["compile"]>> {
  const ajv = new Ajv({ strict: true, allErrors: true });
  const names = [
    "arction.schema.json",
    "teams.schema.json",
    "logical.schema.json",
    "nodes.schema.json",
    "networks.schema.json",
    "power.schema.json",
    "allocations.schema.json",
  ];
  const validators: Record<string, ReturnType<Ajv["compile"]>> = {};
  for (const name of names) {
    const schema = JSON.parse(fs.readFileSync(path.join(schemasDir, name), "utf-8")) as object;
    validators[name] = ajv.compile(schema);
  }
  return validators;
}

function validateProjectWithSchemas(
  projectRoot: string,
  validators: Record<string, ReturnType<Ajv["compile"]>>,
): number {
  const mappings: Array<[string, string[]]> = [
    ["arction.schema.json", [path.join(projectRoot, "arction.yaml")]],
    ["teams.schema.json", [path.join(projectRoot, "teams.yaml")]],
    ["logical.schema.json", collectYamlFiles(path.join(projectRoot, "logical"))],
    ["nodes.schema.json", collectYamlFiles(path.join(projectRoot, "physical/nodes"))],
    ["networks.schema.json", collectYamlFiles(path.join(projectRoot, "physical/networks"))],
    ["power.schema.json", collectYamlFiles(path.join(projectRoot, "physical/power"))],
    ["allocations.schema.json", collectYamlFiles(path.join(projectRoot, "allocations"))],
  ];

  let count = 0;
  for (const [schemaName, files] of mappings) {
    const validate = validators[schemaName];
    for (const file of files) {
      const parsed: unknown = parseYaml(fs.readFileSync(file, "utf-8"));
      const valid = validate(parsed);
      expect(
        valid,
        `${path.relative(projectRoot, file)} failed ${schemaName}: ${JSON.stringify(validate.errors)}`,
      ).toBe(true);
      count += 1;
    }
  }
  return count;
}

describe("arction-cli export-schema & sync-codeowners E2E", () => {
  it("exports valid Draft-07 JSON Schemas that accept valid YAML and reject typed/unit violations", () => {
    const bin = buildCli();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arction-schema-e2e-"));
    try {
      const schemasDir = path.join(tmpDir, "schemas");
      execFileSync(bin, ["export-schema", "--out-dir", schemasDir], {
        cwd: workspaceRoot,
        encoding: "utf-8",
      });

      const validators = loadValidators(schemasDir);

      // Every YAML file in minimal-project passes strict Draft-07 validation
      const validated = validateProjectWithSchemas(fixtureRoot, validators);
      expect(validated).toBe(7);

      // Reject unit-string violations per ADR 0008 and schema constraints
      expect(
        validators["networks.schema.json"]({
          networks: [{ id: "net-bad", name: "Bad", max_bandwidth_mbps: "1 Gbps" }],
        }),
      ).toBe(false);

      expect(
        validators["nodes.schema.json"]({
          nodes: [
            {
              id: "node-bad",
              name: "Bad",
              kind: "ecu",
              power_draw: { normal: { power_w: "45 W" } },
            },
          ],
        }),
      ).toBe(false);

      // Reject PowerDraw specifying both power_w and current_a
      expect(
        validators["nodes.schema.json"]({
          nodes: [
            {
              id: "node-both",
              name: "Both",
              kind: "ecu",
              power_draw: { normal: { power_w: 12.0, current_a: 1.0 } },
            },
          ],
        }),
      ).toBe(false);

      // Reject unknown fields and unsupported schema_version
      expect(validators["arction.schema.json"]({ schema_version: 2 })).toBe(false);
      expect(validators["arction.schema.json"]({ schema_version: 1, unexpected: true })).toBe(
        false,
      );

      // Reject Link missing both to_node and network
      expect(
        validators["networks.schema.json"]({
          links: [{ id: "link-dangling", name: "Dangling", from_node: "node-a" }],
        }),
      ).toBe(false);

      // Reject invalid slug IDs, negative compute demands, overhead_factor < 1.0, empty route path, and whitespace in github_team
      expect(
        validators["logical.schema.json"]({
          functions: [
            { id: "Invalid_Slug!", name: "Bad Slug", compute_demand: { cpu_cores: -1 } },
          ],
        }),
      ).toBe(false);

      expect(
        validators["logical.schema.json"]({
          interfaces: [
            {
              id: "if-bad-overhead",
              name: "Bad Overhead",
              kind: "signal",
              payload_bytes: 64,
              rate_hz: 100,
              overhead_factor: 0.5,
            },
          ],
        }),
      ).toBe(false);

      expect(
        validators["allocations.schema.json"]({
          interface_routes: [{ id: "route-empty", interface: "if-a", path: [] }],
        }),
      ).toBe(false);

      expect(
        validators["teams.schema.json"]({
          teams: [{ id: "team-ws", name: "WS", github_team: "@org/has space" }],
        }),
      ).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("generates and checks .github/CODEOWNERS on an Architecture Project", () => {
    const bin = buildCli();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arction-codeowners-e2e-"));
    try {
      const projectCopy = path.join(tmpDir, "project");
      fs.cpSync(fixtureRoot, projectCopy, { recursive: true });

      execFileSync(bin, ["sync-codeowners", projectCopy], {
        cwd: workspaceRoot,
        encoding: "utf-8",
      });

      const checkOk = spawnSync(bin, ["sync-codeowners", projectCopy, "--check"], {
        cwd: workspaceRoot,
        encoding: "utf-8",
      });
      expect(checkOk.status).toBe(0);

      const codeownersPath = path.join(projectCopy, ".github/CODEOWNERS");
      const original = fs.readFileSync(codeownersPath, "utf-8");
      expect(original).toContain("/logical/adas.yaml @auto-ee-arch/adas");
      expect(original).toContain("/physical/nodes/compute.yaml @auto-ee-arch/platform");

      // Corrupt CODEOWNERS and verify --check fails with a diff
      fs.writeFileSync(codeownersPath, "# stale\n");
      const checkStale = spawnSync(bin, ["sync-codeowners", projectCopy, "--check"], {
        cwd: workspaceRoot,
        encoding: "utf-8",
      });
      expect(checkStale.status).not.toBe(0);
      expect(checkStale.stderr).toContain("+/logical/adas.yaml @auto-ee-arch/adas");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("validates ee-arch-example2 (when available) against check, JSON Schema, and sync-codeowners --check", () => {
    const candidate =
      process.env.ARCTION_EXAMPLE2_DIR ?? path.resolve(workspaceRoot, "../ee-arch-example2");
    if (!fs.existsSync(path.join(candidate, "arction.yaml"))) {
      return;
    }

    const bin = buildCli();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arction-example2-e2e-"));
    try {
      const schemasDir = path.join(tmpDir, "schemas");
      execFileSync(bin, ["export-schema", "--out-dir", schemasDir], {
        cwd: workspaceRoot,
        encoding: "utf-8",
      });

      // Ensure committed schemas in ee-arch-example2 match freshly exported schemas
      for (const file of fs.readdirSync(schemasDir)) {
        const expected = fs.readFileSync(path.join(schemasDir, file), "utf-8");
        const committed = fs.readFileSync(
          path.join(candidate, ".arction/schemas", file),
          "utf-8",
        );
        expect(committed).toBe(expected);
      }

      const validators = loadValidators(schemasDir);
      const validated = validateProjectWithSchemas(candidate, validators);
      expect(validated).toBeGreaterThanOrEqual(20);

      const checkOut = execFileSync(bin, ["check", candidate, "--format", "json"], {
        cwd: workspaceRoot,
        encoding: "utf-8",
      });
      const report = JSON.parse(checkOut) as {
        status: string;
        summary: { errors: number; warnings: number };
        diagnostics: Array<{ code: string; severity: string; entity_id?: string }>;
      };
      expect(report.status).toBe("warning");
      expect(report.summary.errors).toBe(0);
      expect(report.summary.warnings).toBe(2);
      expect(report.diagnostics.map((d) => `${d.code}:${d.entity_id ?? ""}`).sort()).toEqual([
        "compute_partition_budget_warning:part-adas-soc",
        "network_budget_warning:net-canfd-front",
      ]);

      const syncCheck = spawnSync(bin, ["sync-codeowners", candidate, "--check"], {
        cwd: workspaceRoot,
        encoding: "utf-8",
      });
      expect(syncCheck.status).toBe(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
