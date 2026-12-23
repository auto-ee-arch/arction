import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { workspaceRoot } from "./helpers";

interface WorkflowStep {
  id?: string;
  name?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
}

interface WorkflowJob {
  name?: string;
  "runs-on"?: string;
  needs?: string | string[];
  permissions?: Record<string, string>;
  "timeout-minutes"?: number;
  steps?: WorkflowStep[];
}

interface CiWorkflowDoc {
  name?: string;
  on?: {
    push?: {
      branches?: string[];
    };
    pull_request?: Record<string, unknown> | null;
  };
  permissions?: Record<string, string>;
  concurrency?: {
    group?: string;
    "cancel-in-progress"?: boolean | string;
  };
  jobs?: Record<string, WorkflowJob>;
}

const ciWorkflowPath = path.join(workspaceRoot, ".github/workflows/ci.yml");

function loadCiWorkflow(): CiWorkflowDoc {
  expect(fs.existsSync(ciWorkflowPath), "missing .github/workflows/ci.yml").toBe(true);
  const raw = fs.readFileSync(ciWorkflowPath, "utf-8");
  const parsed = parseYaml(raw) as CiWorkflowDoc;
  expect(parsed, "ci.yml must parse to a YAML object").toBeTruthy();
  return parsed;
}

function getJob(workflow: CiWorkflowDoc, jobId: string): WorkflowJob {
  const job = workflow.jobs?.[jobId];
  expect(job, `missing job '${jobId}' in .github/workflows/ci.yml`).toBeDefined();
  return job!;
}

function getRunCommands(job: WorkflowJob): string[] {
  return (job.steps ?? [])
    .map((step) => step.run ?? "")
    .filter((cmd) => cmd.trim().length > 0);
}

function findStepIndex(job: WorkflowJob, predicate: (step: WorkflowStep) => boolean): number {
  return (job.steps ?? []).findIndex(predicate);
}

describe("arction repository CI workflow (ci.yml) contract", () => {
  it("triggers on pull_request and push to main with PR concurrency cancellation and minimal contents: read permissions", () => {
    const workflow = loadCiWorkflow();

    expect(workflow.on).toBeDefined();
    expect(workflow.on).toHaveProperty("pull_request");
    expect(workflow.on?.push?.branches).toContain("main");

    expect(workflow.concurrency?.group).toBeTruthy();
    expect(workflow.concurrency?.group).toContain("github.event.pull_request.number");
    const cancelInProgress = workflow.concurrency?.["cancel-in-progress"];
    expect(cancelInProgress).toBeDefined();
    if (typeof cancelInProgress === "string") {
      expect(cancelInProgress).toContain("pull_request");
    } else {
      expect(cancelInProgress).toBe(true);
    }

    expect(workflow.permissions).toEqual({ contents: "read" });
    for (const [jobId, job] of Object.entries(workflow.jobs ?? {})) {
      if (job.permissions !== undefined) {
        expect(job.permissions, `job '${jobId}' must not escalate permissions`).toEqual({
          contents: "read",
        });
      }
    }
  });

  it("defines a Rust CI job with Cargo caching running check, clippy, and workspace tests", () => {
    const workflow = loadCiWorkflow();
    const rustJob = getJob(workflow, "rust");

    expect(rustJob["runs-on"]).toMatch(/^ubuntu-/);

    const checkoutIdx = findStepIndex(rustJob, (s) => (s.uses ?? "").startsWith("actions/checkout@"));
    const toolchainIdx = findStepIndex(
      rustJob,
      (s) =>
        (s.uses ?? "").startsWith("dtolnay/rust-toolchain@") &&
        String(s.with?.components ?? "").includes("clippy"),
    );
    const cacheIdx = findStepIndex(rustJob, (s) => (s.uses ?? "").startsWith("Swatinem/rust-cache@"));

    expect(checkoutIdx).toBeGreaterThanOrEqual(0);
    expect(toolchainIdx).toBeGreaterThan(checkoutIdx);
    expect(cacheIdx).toBeGreaterThan(toolchainIdx);

    const commands = getRunCommands(rustJob).join("\n");
    expect(commands).toContain("cargo check --workspace --all-targets");
    expect(commands).toContain("cargo clippy --workspace --all-targets -- -D warnings");
    expect(commands).toContain("cargo test --workspace");

    const checkIdx = findStepIndex(rustJob, (s) =>
      (s.run ?? "").includes("cargo check --workspace --all-targets"),
    );
    expect(checkIdx).toBeGreaterThan(cacheIdx);
  });

  it("defines a Frontend CI job with pnpm store caching, frozen lockfile install, and typecheck/lint/test/build steps", () => {
    const workflow = loadCiWorkflow();
    const frontendJob = getJob(workflow, "frontend");
    const rootPkg = JSON.parse(
      fs.readFileSync(path.join(workspaceRoot, "package.json"), "utf-8"),
    ) as { packageManager?: string; scripts?: Record<string, string> };

    expect(rootPkg.packageManager).toMatch(/^pnpm@/);
    expect(frontendJob["runs-on"]).toMatch(/^ubuntu-/);

    const checkoutIdx = findStepIndex(frontendJob, (s) =>
      (s.uses ?? "").startsWith("actions/checkout@"),
    );
    const pnpmSetupIdx = findStepIndex(frontendJob, (s) =>
      (s.uses ?? "").startsWith("pnpm/action-setup@"),
    );
    const nodeSetupIdx = findStepIndex(
      frontendJob,
      (s) => (s.uses ?? "").startsWith("actions/setup-node@") && s.with?.cache === "pnpm",
    );
    const installIdx = findStepIndex(frontendJob, (s) =>
      (s.run ?? "").includes("pnpm install --frozen-lockfile"),
    );

    expect(checkoutIdx).toBeGreaterThanOrEqual(0);
    expect(pnpmSetupIdx).toBeGreaterThan(checkoutIdx);
    // pnpm/action-setup must precede actions/setup-node with cache: pnpm
    expect(nodeSetupIdx).toBeGreaterThan(pnpmSetupIdx);
    expect(installIdx).toBeGreaterThan(nodeSetupIdx);

    const requiredScripts = ["typecheck", "lint", "test", "build"];
    for (const scriptName of requiredScripts) {
      expect(rootPkg.scripts?.[scriptName], `missing root package.json script '${scriptName}'`).toBeTruthy();
      const stepIdx = findStepIndex(frontendJob, (s) =>
        (s.run ?? "").includes(`pnpm ${scriptName}`),
      );
      expect(stepIdx, `missing 'pnpm ${scriptName}' step in frontend job`).toBeGreaterThan(
        installIdx,
      );
    }
  });

  it("defines an E2E CI job building arction-cli and apps/pages, installing Playwright Chromium, running pnpm test:e2e, and preserving AGENTS.md command parity", () => {
    const workflow = loadCiWorkflow();
    const e2eJob = getJob(workflow, "e2e");
    const rootPkg = JSON.parse(
      fs.readFileSync(path.join(workspaceRoot, "package.json"), "utf-8"),
    ) as { scripts?: Record<string, string> };
    const pagesPkg = JSON.parse(
      fs.readFileSync(path.join(workspaceRoot, "apps/pages/package.json"), "utf-8"),
    ) as { name?: string };

    expect(pagesPkg.name).toBe("@arction/pages");
    expect(rootPkg.scripts?.["test:e2e"]).toBeTruthy();
    expect(e2eJob["runs-on"]).toMatch(/^ubuntu-/);

    // Clear, independent job boundaries (Rust, Frontend, E2E) ready for Milestone 3 desktop jobs
    expect(Object.keys(workflow.jobs ?? {})).toEqual(
      expect.arrayContaining(["rust", "frontend", "e2e"]),
    );

    const checkoutIdx = findStepIndex(e2eJob, (s) => (s.uses ?? "").startsWith("actions/checkout@"));
    const rustToolchainIdx = findStepIndex(e2eJob, (s) =>
      (s.uses ?? "").startsWith("dtolnay/rust-toolchain@"),
    );
    const rustCacheIdx = findStepIndex(e2eJob, (s) =>
      (s.uses ?? "").startsWith("Swatinem/rust-cache@"),
    );
    const pnpmSetupIdx = findStepIndex(e2eJob, (s) =>
      (s.uses ?? "").startsWith("pnpm/action-setup@"),
    );
    const nodeSetupIdx = findStepIndex(
      e2eJob,
      (s) => (s.uses ?? "").startsWith("actions/setup-node@") && s.with?.cache === "pnpm",
    );
    const installIdx = findStepIndex(e2eJob, (s) =>
      (s.run ?? "").includes("pnpm install --frozen-lockfile"),
    );
    const buildCliIdx = findStepIndex(e2eJob, (s) =>
      (s.run ?? "").includes("cargo build --bin arction-cli"),
    );
    const buildPagesIdx = findStepIndex(
      e2eJob,
      (s) =>
        (s.run ?? "").includes("pnpm --filter @arction/pages build") ||
        (s.run ?? "").includes("pnpm build"),
    );
    const playwrightInstallIdx = findStepIndex(
      e2eJob,
      (s) =>
        (s.run ?? "").includes("playwright install") &&
        (s.run ?? "").includes("--with-deps") &&
        (s.run ?? "").includes("chromium"),
    );
    const runE2eIdx = findStepIndex(e2eJob, (s) => (s.run ?? "").includes("pnpm test:e2e"));

    expect(checkoutIdx).toBeGreaterThanOrEqual(0);
    expect(rustToolchainIdx).toBeGreaterThan(checkoutIdx);
    expect(rustCacheIdx).toBeGreaterThan(rustToolchainIdx);
    expect(pnpmSetupIdx).toBeGreaterThan(checkoutIdx);
    expect(nodeSetupIdx).toBeGreaterThan(pnpmSetupIdx);
    expect(installIdx).toBeGreaterThan(nodeSetupIdx);
    expect(buildCliIdx).toBeGreaterThan(rustCacheIdx);
    expect(buildPagesIdx).toBeGreaterThan(installIdx);
    expect(playwrightInstallIdx).toBeGreaterThan(installIdx);
    expect(runE2eIdx).toBeGreaterThan(buildCliIdx);
    expect(runE2eIdx).toBeGreaterThan(buildPagesIdx);
    expect(runE2eIdx).toBeGreaterThan(playwrightInstallIdx);

    // Verify all expected E2E test suites are present under tests/e2e/
    const e2eFiles = fs.readdirSync(path.join(workspaceRoot, "tests/e2e"));
    expect(e2eFiles).toEqual(
      expect.arrayContaining([
        "cli-check.e2e.test.ts",
        "schema-and-codeowners.e2e.test.ts",
        "pr-review-workflow.e2e.test.ts",
        "pages-viewer.e2e.test.ts",
        "ci-workflow.e2e.test.ts",
      ]),
    );

    // Verify full command parity with root AGENTS.md verification table when present in multi-repo workspace
    const allCiCommands = Object.values(workflow.jobs ?? {})
      .flatMap((job) => getRunCommands(job))
      .join("\n");

    const agentsMdPath = path.resolve(workspaceRoot, "../AGENTS.md");
    if (fs.existsSync(agentsMdPath)) {
      const agentsMd = fs.readFileSync(agentsMdPath, "utf-8");
      const tableCommands = [
        "cargo check --workspace --all-targets",
        "cargo clippy --workspace --all-targets -- -D warnings",
        "cargo test --workspace",
        "pnpm typecheck",
        "pnpm lint",
        "pnpm test",
        "pnpm build",
        "cargo build --bin arction-cli",
        "pnpm exec tsc -p tests/tsconfig.json",
        "pnpm test:e2e",
      ];
      for (const cmd of tableCommands) {
        expect(agentsMd, `expected AGENTS.md to document '${cmd}'`).toContain(cmd);
        expect(allCiCommands, `expected ci.yml to run AGENTS.md command '${cmd}'`).toContain(cmd);
      }
    }
  });
});
