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
  strategy?: {
    "fail-fast"?: boolean;
    matrix?: {
      os?: string[];
      [key: string]: unknown;
    };
  };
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
  env?: Record<string, string>;
  concurrency?: {
    group?: string;
    "cancel-in-progress"?: boolean | string;
  };
  jobs?: Record<string, WorkflowJob>;
}

const ciWorkflowPath = path.join(workspaceRoot, ".github/workflows/ci.yml");

function readJsonFile<T>(relativePath: string): T {
  return JSON.parse(fs.readFileSync(path.join(workspaceRoot, relativePath), "utf-8")) as T;
}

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

function assertRustSetupOrder(
  job: WorkflowJob,
  options: { requireClippy?: boolean } = {},
): number {
  const checkoutIdx = findStepIndex(job, (s) => (s.uses ?? "").startsWith("actions/checkout@"));
  const toolchainIdx = findStepIndex(
    job,
    (s) =>
      (s.uses ?? "").startsWith("dtolnay/rust-toolchain@") &&
      (!options.requireClippy || String(s.with?.components ?? "").includes("clippy")),
  );
  const cacheIdx = findStepIndex(job, (s) => (s.uses ?? "").startsWith("Swatinem/rust-cache@"));

  expect(checkoutIdx).toBeGreaterThanOrEqual(0);
  expect(toolchainIdx).toBeGreaterThan(checkoutIdx);
  expect(cacheIdx).toBeGreaterThan(toolchainIdx);
  return cacheIdx;
}

function assertPnpmSetupOrder(job: WorkflowJob): number {
  const checkoutIdx = findStepIndex(job, (s) => (s.uses ?? "").startsWith("actions/checkout@"));
  const pnpmSetupIdx = findStepIndex(job, (s) => (s.uses ?? "").startsWith("pnpm/action-setup@"));
  const nodeSetupIdx = findStepIndex(
    job,
    (s) => (s.uses ?? "").startsWith("actions/setup-node@") && s.with?.cache === "pnpm",
  );
  const installIdx = findStepIndex(job, (s) =>
    (s.run ?? "").includes("pnpm install --frozen-lockfile"),
  );

  expect(checkoutIdx).toBeGreaterThanOrEqual(0);
  expect(pnpmSetupIdx).toBeGreaterThan(checkoutIdx);
  // Avoid conflicting version input when package.json declares packageManager
  expect(job.steps?.[pnpmSetupIdx]?.with?.version).toBeUndefined();
  // pnpm/action-setup must precede actions/setup-node with cache: pnpm
  expect(nodeSetupIdx).toBeGreaterThan(pnpmSetupIdx);
  expect(installIdx).toBeGreaterThan(nodeSetupIdx);
  return installIdx;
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
    const rustCacheIdx = assertRustSetupOrder(rustJob, { requireClippy: true });

    const commands = getRunCommands(rustJob).join("\n");
    expect(commands).toContain("cargo check --workspace --all-targets");
    expect(commands).toContain("cargo clippy --workspace --all-targets -- -D warnings");
    expect(commands).toContain("cargo test --workspace");

    const checkIdx = findStepIndex(rustJob, (s) =>
      (s.run ?? "").includes("cargo check --workspace --all-targets"),
    );
    expect(checkIdx).toBeGreaterThan(rustCacheIdx);
  });

  it("defines a Frontend CI job with pnpm store caching, frozen lockfile install, and typecheck/lint/test/build steps", () => {
    const workflow = loadCiWorkflow();
    const frontendJob = getJob(workflow, "frontend");
    const rootPkg = readJsonFile<{ packageManager?: string; scripts?: Record<string, string> }>(
      "package.json",
    );

    expect(rootPkg.packageManager).toMatch(/^pnpm@/);
    expect(frontendJob["runs-on"]).toMatch(/^ubuntu-/);

    const installIdx = assertPnpmSetupOrder(frontendJob);

    for (const scriptName of ["typecheck", "lint", "test", "build"]) {
      expect(
        rootPkg.scripts?.[scriptName],
        `missing root package.json script '${scriptName}'`,
      ).toBeTruthy();
      const stepIdx = findStepIndex(frontendJob, (s) =>
        (s.run ?? "").includes(`pnpm ${scriptName}`),
      );
      expect(stepIdx, `missing 'pnpm ${scriptName}' step in frontend job`).toBeGreaterThan(
        installIdx,
      );
    }
  });

  it("defines an E2E CI job building arction-cli and apps/pages, typechecking tests, installing Playwright Chromium, and running pnpm test:e2e", () => {
    const workflow = loadCiWorkflow();
    const e2eJob = getJob(workflow, "e2e");
    const rootPkg = readJsonFile<{ scripts?: Record<string, string> }>("package.json");
    const pagesPkg = readJsonFile<{ name?: string }>("apps/pages/package.json");

    expect(pagesPkg.name).toBe("@arction/pages");
    expect(rootPkg.scripts?.["test:e2e"]).toBeTruthy();
    expect(e2eJob["runs-on"]).toMatch(/^ubuntu-/);

    const rustCacheIdx = assertRustSetupOrder(e2eJob);
    const rustCacheStep = e2eJob.steps?.[rustCacheIdx];
    const cachedWorkspaces = String(rustCacheStep?.with?.workspaces ?? "");
    expect(cachedWorkspaces).toContain(". -> target");
    expect(cachedWorkspaces).toContain("apps/desktop/src-tauri -> target");
    const installIdx = assertPnpmSetupOrder(e2eJob);

    const buildCliIdx = findStepIndex(e2eJob, (s) =>
      (s.run ?? "").includes("cargo build --bin arction-cli"),
    );
    const typecheckTestsIdx = findStepIndex(e2eJob, (s) =>
      (s.run ?? "").includes("pnpm exec tsc -p tests/tsconfig.json"),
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

    expect(buildCliIdx).toBeGreaterThan(rustCacheIdx);
    expect(typecheckTestsIdx).toBeGreaterThan(installIdx);
    expect(buildPagesIdx).toBeGreaterThan(installIdx);
    expect(playwrightInstallIdx).toBeGreaterThan(installIdx);
    expect(runE2eIdx).toBeGreaterThan(buildCliIdx);
    expect(runE2eIdx).toBeGreaterThan(typecheckTestsIdx);
    expect(runE2eIdx).toBeGreaterThan(buildPagesIdx);
    expect(runE2eIdx).toBeGreaterThan(playwrightInstallIdx);

    // Ensure pnpm test:e2e discovers all suites under tests/e2e/
    const vitestConfig = fs.readFileSync(path.join(workspaceRoot, "tests/vitest.config.ts"), "utf-8");
    expect(vitestConfig).toContain("tests/e2e/**/*.e2e.test.ts");
  });

  it("defines an independent Desktop CI job verifying Tauri v2 compilation, Clippy, and IPC tests on Linux and Windows", () => {
    const workflow = loadCiWorkflow();
    const desktopJob = getJob(workflow, "desktop");

    expect(desktopJob.needs).toBeUndefined();
    const matrixOs = desktopJob.strategy?.matrix?.os ?? [];
    expect(matrixOs.some((os) => os.startsWith("ubuntu-"))).toBe(true);
    expect(matrixOs.some((os) => os.startsWith("windows-"))).toBe(true);
    expect(desktopJob["runs-on"]).toContain("matrix.os");

    const rustCacheIdx = assertRustSetupOrder(desktopJob, { requireClippy: true });
    const installIdx = assertPnpmSetupOrder(desktopJob);

    const linuxDepsIdx = findStepIndex(
      desktopJob,
      (s) =>
        (s.run ?? "").includes("libwebkit2gtk-4.1-dev") &&
        (s.run ?? "").includes("libgtk-3-dev"),
    );
    const buildDesktopUiIdx = findStepIndex(
      desktopJob,
      (s) =>
        (s.run ?? "").includes("pnpm --filter @arction/desktop build") ||
        (s.run ?? "").includes("pnpm build"),
    );
    const checkIdx = findStepIndex(desktopJob, (s) =>
      (s.run ?? "").includes(
        "cargo check --manifest-path apps/desktop/src-tauri/Cargo.toml --all-targets",
      ),
    );
    const clippyIdx = findStepIndex(desktopJob, (s) =>
      (s.run ?? "").includes(
        "cargo clippy --manifest-path apps/desktop/src-tauri/Cargo.toml --all-targets -- -D warnings",
      ),
    );
    const testIdx = findStepIndex(desktopJob, (s) =>
      (s.run ?? "").includes(
        "cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml",
      ),
    );

    expect(linuxDepsIdx).toBeGreaterThanOrEqual(0);
    expect(buildDesktopUiIdx).toBeGreaterThan(installIdx);
    expect(checkIdx).toBeGreaterThan(rustCacheIdx);
    expect(checkIdx).toBeGreaterThan(buildDesktopUiIdx);
    expect(clippyIdx).toBeGreaterThan(buildDesktopUiIdx);
    expect(testIdx).toBeGreaterThan(buildDesktopUiIdx);
  });

  it("keeps Rust, Frontend, E2E, and Desktop jobs independent and maintains full verification command parity with AGENTS.md", () => {
    const workflow = loadCiWorkflow();

    // Clear, independent job boundaries
    for (const jobId of ["rust", "frontend", "e2e", "desktop"]) {
      const job = getJob(workflow, jobId);
      expect(job.needs, `job '${jobId}' should remain independent without cross-job needs`).toBeUndefined();
    }

    const allCiCommands = Object.values(workflow.jobs ?? {})
      .flatMap((job) => getRunCommands(job))
      .join("\n");

    const requiredVerificationCommands = [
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
      "cargo check --manifest-path apps/desktop/src-tauri/Cargo.toml --all-targets",
      "cargo clippy --manifest-path apps/desktop/src-tauri/Cargo.toml --all-targets -- -D warnings",
      "cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml",
    ];

    for (const cmd of requiredVerificationCommands) {
      expect(allCiCommands, `expected ci.yml to run verification command '${cmd}'`).toContain(cmd);
    }

    const agentsMdPath =
      process.env.ARCTION_AGENTS_MD ?? path.resolve(workspaceRoot, "../AGENTS.md");
    if (fs.existsSync(agentsMdPath)) {
      const agentsMd = fs.readFileSync(agentsMdPath, "utf-8");
      for (const cmd of requiredVerificationCommands) {
        expect(agentsMd, `expected AGENTS.md to document '${cmd}'`).toContain(cmd);
      }
    }
  });
});
