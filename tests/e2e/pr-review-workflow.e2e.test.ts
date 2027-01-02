import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import {
  AMBIENT_GITHUB_ENV_VARS,
  buildCli,
  fixtureRoot,
  createV1Vehicle,
  startStaticServer,
  workspaceRoot,
  writePackingProject,
  writeProjectFile,
} from "./helpers";
import {
  getWorkflowStep,
  loadWorkflowYaml,
  runBashStep,
  runBashStepAsync,
  type ReusableWorkflowInput,
  type WorkflowStep,
} from "./workflowHelpers";

interface PrReviewWorkflowDoc {
  on?: {
    workflow_call?: {
      inputs?: Record<string, ReusableWorkflowInput>;
    };
  };
  permissions?: Record<string, string>;
  jobs?: {
    review?: {
      steps?: WorkflowStep[];
    };
  };
}

function loadPrReviewWorkflow(): PrReviewWorkflowDoc {
  return loadWorkflowYaml<PrReviewWorkflowDoc>(".github/workflows/pr-review.yml");
}

function getReviewStep(workflow: PrReviewWorkflowDoc, stepId: string): WorkflowStep {
  return getWorkflowStep(workflow, "review", stepId, "pr-review.yml");
}

function runGit(repoDir: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd: repoDir,
    encoding: "utf-8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Arction Test",
      GIT_AUTHOR_EMAIL: "test@arction.invalid",
      GIT_COMMITTER_NAME: "Arction Test",
      GIT_COMMITTER_EMAIL: "test@arction.invalid",
    },
  }).trim();
}

function adasYamlWithNpu(npuTops: number): string {
  return `functions:
  - id: fn-perception
    name: Perception
    domain: domain-adas
    compute_demand:
      npu_tops: ${npuTops.toFixed(1)}
  - id: fn-planning
    name: Planning
    domain: domain-adas
interfaces:
  - id: if-object-list
    name: Object List
    kind: service
    domain: domain-adas
    producer: fn-perception
    consumers:
      - fn-planning
    avg_mbps: 10.0
    peak_mbps: 20.0
`;
}

function gateEnvFromOutputs(outputs: Record<string, string>): Record<string, string> {
  return {
    ARCTION_CHECK_EXIT_CODE: outputs.check_exit_code,
    ARCTION_CODEOWNERS_STATUS: outputs.codeowners_status,
    ARCTION_DIFF_EXIT_CODE: outputs.diff_exit_code,
    ARCTION_HAS_FAILURE: outputs.has_failure,
  };
}

function publishEnvFromOutputs(
  outputs: Record<string, string>,
  overrides: Record<string, string> = {},
): Record<string, string> {
  return {
    ARCTION_PROJECT_PATH: ".",
    ARCTION_AUTO_REQUEST_REVIEWERS: "false",
    ARCTION_CHECK_EXIT_CODE: outputs.check_exit_code,
    ARCTION_CODEOWNERS_STATUS: outputs.codeowners_status,
    ARCTION_DIFF_EXIT_CODE: outputs.diff_exit_code,
    ARCTION_HAS_FAILURE: outputs.has_failure,
    ARCTION_CHECK_JSON_PATH: outputs.check_json_path,
    ARCTION_CHECK_STDERR_PATH: outputs.check_stderr_path,
    ARCTION_CODEOWNERS_STDERR_PATH: outputs.codeowners_stderr_path,
    ARCTION_DIFF_JSON_PATH: outputs.diff_json_path,
    ARCTION_DIFF_MD_PATH: outputs.diff_md_path,
    ARCTION_DIFF_STDERR_PATH: outputs.diff_stderr_path,
    ...overrides,
  };
}

function commitFixtureBaseline(repoDir: string): string {
  runGit(repoDir, ["init", "-b", "main"]);
  runGit(repoDir, ["add", "."]);
  runGit(repoDir, ["commit", "-m", "base architecture"]);
  return runGit(repoDir, ["rev-parse", "HEAD"]);
}

function initFixtureGitRepo(bin: string): { repoDir: string; baseSha: string; cleanup: () => void } {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arction-pr-git-"));
  const repoDir = path.join(tmpDir, "arch-repo");
  fs.cpSync(fixtureRoot, repoDir, { recursive: true });

  // Give node-ccu / part-soc explicit compute capacity so feature branches can trigger warning or error budgets
  fs.writeFileSync(
    path.join(repoDir, "physical/nodes/compute.yaml"),
    `nodes:
  - id: node-ccu
    name: Central Compute Unit
    kind: ecu
    domain: domain-platform
    voltage_v: 12.0
    partitions:
      - id: part-soc
        name: Application SoC
        compute_capacity:
          npu_tops: 100.0
`,
  );

  // Sync CODEOWNERS so base branch starts cleanly up to date
  execFileSync(bin, ["sync-codeowners", repoDir], { encoding: "utf-8" });

  const baseSha = commitFixtureBaseline(repoDir);

  return {
    repoDir,
    baseSha,
    cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }),
  };
}

function commitFixtureBranch(
  repoDir: string,
  branchName: string,
  mutate: (dir: string) => void,
): string {
  runGit(repoDir, ["checkout", "-B", branchName, "main"]);
  mutate(repoDir);
  runGit(repoDir, ["add", "."]);
  runGit(repoDir, ["commit", "-m", `branch ${branchName}`]);
  return runGit(repoDir, ["rev-parse", "HEAD"]);
}

interface FakeComment {
  id: number;
  body: string;
}

interface ReviewerRequestCall {
  owner: string;
  repo: string;
  pull_number: number;
  reviewers?: string[];
  team_reviewers?: string[];
}

function createFakeGithubApi(options?: {
  failRequestReviewers?: boolean;
  forbidComments?: boolean;
}) {
  const comments: FakeComment[] = [];
  let nextCommentId = 100;
  let createCalls = 0;
  let updateCalls = 0;
  const reviewerRequests: ReviewerRequestCall[] = [];
  const warnings: string[] = [];
  const infos: string[] = [];

  const listComments = async () => ({ data: comments.map((c) => ({ ...c })) });

  const github = {
    paginate: async (fn: () => Promise<{ data: FakeComment[] }>) => {
      const res = await fn();
      return res.data;
    },
    rest: {
      issues: {
        listComments,
        createComment: async (params: { body: string }) => {
          createCalls += 1;
          if (options?.forbidComments) {
            const err = new Error("Resource not accessible by integration") as Error & {
              status?: number;
            };
            err.status = 403;
            throw err;
          }
          const created = { id: nextCommentId++, body: params.body };
          comments.push(created);
          return { data: created };
        },
        updateComment: async (params: { comment_id: number; body: string }) => {
          updateCalls += 1;
          if (options?.forbidComments) {
            const err = new Error("Resource not accessible by integration") as Error & {
              status?: number;
            };
            err.status = 403;
            throw err;
          }
          const existing = comments.find((c) => c.id === params.comment_id);
          if (!existing) {
            throw new Error(`Comment ${params.comment_id} not found`);
          }
          existing.body = params.body;
          return { data: existing };
        },
      },
      pulls: {
        requestReviewers: async (params: ReviewerRequestCall) => {
          reviewerRequests.push(params);
          if (options?.failRequestReviewers) {
            const err = new Error("Reviews may only be requested from collaborators") as Error & {
              status?: number;
            };
            err.status = 422;
            throw err;
          }
          return { data: {} };
        },
      },
    },
  };

  const outputs: Record<string, string> = {};
  const core = {
    setOutput: (key: string, value: string) => { outputs[key] = value; },
    info: (msg: string) => infos.push(msg),
    warning: (msg: string) => warnings.push(msg),
    setFailed: (msg: string) => {
      throw new Error(`core.setFailed: ${msg}`);
    },
  };

  return {
    github,
    core,
    outputs,
    comments,
    get createCalls() {
      return createCalls;
    },
    get updateCalls() {
      return updateCalls;
    },
    reviewerRequests,
    warnings,
    infos,
  };
}

async function runGithubScriptStep(
  script: string,
  env: Record<string, string>,
  github: ReturnType<typeof createFakeGithubApi>["github"],
  core: ReturnType<typeof createFakeGithubApi>["core"],
  context: Record<string, unknown>,
): Promise<void> {
  const savedEnv: Record<string, string | undefined> = {};
  for (const key of AMBIENT_GITHUB_ENV_VARS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  for (const [k, v] of Object.entries(env)) {
    if (!(k in savedEnv)) {
      savedEnv[k] = process.env[k];
    }
    process.env[k] = v;
  }
  try {
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
      ...args: string[]
    ) => (...values: unknown[]) => Promise<unknown>;
    const fn = new AsyncFunction("github", "context", "core", "require", script);
    await fn(github, context, core, require);
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = v;
      }
    }
  }
}

interface WorkflowMatrixEntry {
  os: string;
  arch: string;
  runner: string;
  target: string;
  archive_ext: string;
  binary_name: string;
}

interface ReleaseWorkflowDoc {
  on?: Record<string, unknown>;
  jobs?: {
    "build-cli"?: {
      outputs?: Record<string, string>;
      strategy?: {
        matrix?: {
          include?: WorkflowMatrixEntry[];
        };
      };
    };
    "publish-release"?: {
      needs?: string | string[];
      steps?: Array<{ id?: string; name?: string; if?: string; run?: string; uses?: string }>;
    };
  };
}

describe("arction-cli release packaging and workflow contract", () => {
  let bin: string;

  beforeAll(() => {
    bin = buildCli();
  });

  it("defines release.yml for Linux x86_64/aarch64 and Windows x86_64 and packages checksummed archives", () => {
    const releaseWorkflowPath = path.join(workspaceRoot, ".github/workflows/release.yml");
    expect(fs.existsSync(releaseWorkflowPath)).toBe(true);

    const workflow = parseYaml(fs.readFileSync(releaseWorkflowPath, "utf-8")) as ReleaseWorkflowDoc;
    expect(workflow.on).toHaveProperty("push");
    expect(workflow.on).toHaveProperty("workflow_dispatch");

    const matrix = workflow.jobs?.["build-cli"]?.strategy?.matrix?.include ?? [];
    const targets = matrix.map((m) => `${m.os}/${m.arch}:${m.archive_ext}`).sort();
    expect(targets).toEqual([
      "linux/aarch64:tar.gz",
      "linux/x86_64:tar.gz",
      "windows/x86_64:zip",
    ]);

    expect(workflow.jobs?.["build-cli"]?.outputs?.version).toContain("steps.version.outputs.version");
    expect(workflow.jobs?.["publish-release"]?.needs).toContain("build-cli");

    const publishStep = workflow.jobs?.["publish-release"]?.steps?.find(
      (s) => s.name === "Publish GitHub Release",
    );
    expect(publishStep?.if).toContain("github.event_name == 'push'");
    expect(publishStep?.if).toContain("startsWith(github.ref, 'refs/tags/v')");

    const packageScript = path.join(workspaceRoot, "scripts/release/package-cli.sh");
    const checksumsScript = path.join(workspaceRoot, "scripts/release/generate-checksums.sh");
    expect(fs.existsSync(packageScript)).toBe(true);
    expect(fs.existsSync(checksumsScript)).toBe(true);

    // Reject unpinned 'LATEST' case-insensitively
    const latestRejection = spawnSync(
      "bash",
      [packageScript, "--version", "LATEST", "--os", "linux", "--arch", "x86_64", "--binary", bin, "--out-dir", os.tmpdir()],
      { cwd: workspaceRoot, encoding: "utf-8" },
    );
    expect(latestRejection.status).not.toBe(0);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arction-release-pkg-"));
    try {
      const distDir = path.join(tmpDir, "dist");
      const fakeWinBin = path.join(tmpDir, "arction-cli.exe");
      fs.writeFileSync(fakeWinBin, "windows-cli-stub");

      // Package Linux x86_64 (using real compiled binary), Linux aarch64, and Windows x86_64
      execFileSync(
        "bash",
        [
          packageScript,
          "--version",
          "0.1.0",
          "--os",
          "linux",
          "--arch",
          "x86_64",
          "--binary",
          bin,
          "--out-dir",
          distDir,
        ],
        { cwd: workspaceRoot, encoding: "utf-8" },
      );

      execFileSync(
        "bash",
        [
          packageScript,
          "--version",
          "v0.1.0",
          "--os",
          "linux",
          "--arch",
          "aarch64",
          "--binary",
          bin,
          "--out-dir",
          distDir,
        ],
        { cwd: workspaceRoot, encoding: "utf-8" },
      );

      execFileSync(
        "bash",
        [
          packageScript,
          "--version",
          "v0.1.0",
          "--os",
          "windows",
          "--arch",
          "x86_64",
          "--binary",
          fakeWinBin,
          "--out-dir",
          distDir,
        ],
        { cwd: workspaceRoot, encoding: "utf-8" },
      );

      execFileSync(
        "bash",
        [checksumsScript, "--version", "v0.1.0", "--dir", distDir],
        { cwd: workspaceRoot, encoding: "utf-8" },
      );

      const linuxX64Archive = "arction-cli-v0.1.0-linux-x86_64.tar.gz";
      const linuxArm64Archive = "arction-cli-v0.1.0-linux-aarch64.tar.gz";
      const windowsX64Archive = "arction-cli-v0.1.0-windows-x86_64.zip";
      const checksumsFile = "arction-cli-v0.1.0-SHA256SUMS.txt";

      for (const file of [linuxX64Archive, linuxArm64Archive, windowsX64Archive, checksumsFile]) {
        expect(fs.existsSync(path.join(distDir, file)), `missing ${file}`).toBe(true);
      }
      // No unused per-archive .sha256 sidecars left behind
      expect(fs.readdirSync(distDir).filter((f) => f.endsWith(".sha256"))).toEqual([]);

      // Checksums verify cleanly via sha256sum -c
      const shaCheck = spawnSync("sha256sum", ["-c", checksumsFile], {
        cwd: distDir,
        encoding: "utf-8",
      });
      expect(shaCheck.status, shaCheck.stderr).toBe(0);

      const checksumLines = fs
        .readFileSync(path.join(distDir, checksumsFile), "utf-8")
        .trim()
        .split("\n");
      expect(checksumLines).toHaveLength(3);
      expect(checksumLines.map((line) => line.trim().split(/\s+/)[1])).toEqual([
        linuxArm64Archive,
        linuxX64Archive,
        windowsX64Archive,
      ]);

      // Extracted Linux x86_64 archive contains a runnable arction-cli binary
      const extractDir = path.join(tmpDir, "extract-linux");
      fs.mkdirSync(extractDir, { recursive: true });
      execFileSync("tar", ["-xzf", path.join(distDir, linuxX64Archive), "-C", extractDir]);
      const extractedBin = path.join(extractDir, "arction-cli");
      expect(fs.existsSync(extractedBin)).toBe(true);
      const helpOut = execFileSync(extractedBin, ["--help"], { encoding: "utf-8" });
      expect(helpOut).toContain("arction-cli");

      // Extracted Windows zip archive contains arction-cli.exe
      const extractWinDir = path.join(tmpDir, "extract-win");
      fs.mkdirSync(extractWinDir, { recursive: true });
      execFileSync("unzip", ["-q", path.join(distDir, windowsX64Archive), "-d", extractWinDir]);
      expect(fs.existsSync(path.join(extractWinDir, "arction-cli.exe"))).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("prefers powershell.exe with cygpath-converted paths over a failing python3 stub when zip is absent", () => {
    const packageScript = path.join(workspaceRoot, "scripts/release/package-cli.sh");
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arction-win-zip-fallback-"));
    try {
      const fakeBinDir = path.join(tmpDir, "fake-bin");
      const distDir = path.join(tmpDir, "o'brien-dist");
      const psLog = path.join(tmpDir, "ps.log");
      fs.mkdirSync(fakeBinDir, { recursive: true });

      // Expose core POSIX utilities needed by package-cli.sh, intentionally omitting `zip`
      for (const tool of ["bash", "tr", "mkdir", "mktemp", "cp", "rm", "dirname", "chmod"]) {
        const resolved = execFileSync("which", [tool], { encoding: "utf-8" }).trim();
        fs.symlinkSync(resolved, path.join(fakeBinDir, tool));
      }

      // Simulate Windows Store python3 App Execution Alias stub that exits non-zero
      fs.writeFileSync(
        path.join(fakeBinDir, "python3"),
        "#!/usr/bin/env bash\necho 'Python was not found' >&2\nexit 49\n",
        { mode: 0o755 },
      );

      // Simulate cygpath -w returning Windows-formatted paths
      fs.writeFileSync(
        path.join(fakeBinDir, "cygpath"),
        '#!/usr/bin/env bash\nshift\nprintf "C:\\\\msys%s" "$1"\n',
        { mode: 0o755 },
      );

      // Simulate powershell.exe capturing the Compress-Archive command and env vars
      fs.writeFileSync(
        path.join(fakeBinDir, "powershell.exe"),
        `#!/usr/bin/env bash
{
  printf 'CMD=%s\\n' "$*"
  printf 'STAGE=%s\\n' "\${ARCTION_PS_STAGE:-}"
  printf 'ARCHIVE=%s\\n' "\${ARCTION_PS_ARCHIVE:-}"
} > "${psLog}"
`,
        { mode: 0o755 },
      );

      const fakeWinBin = path.join(tmpDir, "arction-cli.exe");
      fs.writeFileSync(fakeWinBin, "win-stub");

      const res = spawnSync(
        "bash",
        [
          packageScript,
          "--version",
          "v0.1.0",
          "--os",
          "windows",
          "--arch",
          "x86_64",
          "--binary",
          fakeWinBin,
          "--out-dir",
          distDir,
        ],
        {
          cwd: workspaceRoot,
          env: { PATH: fakeBinDir, TMPDIR: tmpDir },
          encoding: "utf-8",
        },
      );

      expect(res.status, res.stderr).toBe(0);
      expect(fs.existsSync(psLog)).toBe(true);
      const psLogText = fs.readFileSync(psLog, "utf-8");
      const cmdLine = psLogText.split("\n").find((l) => l.startsWith("CMD=")) ?? "";
      expect(cmdLine).toContain("Compress-Archive");
      expect(cmdLine).toContain("-LiteralPath");
      expect(cmdLine).toContain("$env:ARCTION_PS_STAGE");
      expect(cmdLine).toContain("$env:ARCTION_PS_ARCHIVE");
      expect(cmdLine).not.toContain("o'brien-dist");
      expect(psLogText).toContain("ARCHIVE=C:\\msys");
      expect(psLogText).toContain("o'brien-dist");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("reusable pr-review.yml workflow contract", () => {
  let bin: string;

  beforeAll(() => {
    bin = buildCli();
  });

  it("declares pinned version, release_base_url, check_codeowners, and auto_request_reviewers inputs and resolves artifact URLs", () => {
    const workflow = loadPrReviewWorkflow();
    const inputs = workflow.on?.workflow_call?.inputs ?? {};

    expect(inputs.version?.type).toBe("string");
    expect(inputs.release_base_url?.type).toBe("string");
    expect(inputs.project_path?.default).toBe(".");
    expect(inputs.check_codeowners?.default).toBe(true);
    expect(inputs.auto_request_reviewers?.default).toBe(false);
    expect(workflow.permissions?.["pull-requests"]).toBe("write");

    const resolveStep = getReviewStep(workflow, "resolve-artifact");
    expect(resolveStep.run).toBeDefined();

    // Default GitHub release base URL across supported targets
    const linuxX64 = runBashStep(resolveStep.run!, {
      ARCTION_VERSION: "v0.1.0",
      ARCTION_RELEASE_BASE_URL: String(inputs.release_base_url?.default ?? ""),
      ARCTION_TARGET_OS: "linux",
      ARCTION_TARGET_ARCH: "x86_64",
    });
    expect(linuxX64.status, linuxX64.stderr).toBe(0);
    expect(linuxX64.outputs.version).toBe("v0.1.0");
    expect(linuxX64.outputs.asset_name).toBe("arction-cli-v0.1.0-linux-x86_64.tar.gz");
    expect(linuxX64.outputs.archive_url).toBe(
      "https://github.com/auto-ee-arch/arction/releases/download/v0.1.0/arction-cli-v0.1.0-linux-x86_64.tar.gz",
    );
    expect(linuxX64.outputs.checksums_url).toBe(
      "https://github.com/auto-ee-arch/arction/releases/download/v0.1.0/arction-cli-v0.1.0-SHA256SUMS.txt",
    );

    const linuxArm64 = runBashStep(resolveStep.run!, {
      ARCTION_VERSION: "v0.1.0",
      ARCTION_RELEASE_BASE_URL: String(inputs.release_base_url?.default ?? ""),
      ARCTION_TARGET_OS: "linux",
      ARCTION_TARGET_ARCH: "aarch64",
    });
    expect(linuxArm64.status, linuxArm64.stderr).toBe(0);
    expect(linuxArm64.outputs.asset_name).toBe("arction-cli-v0.1.0-linux-aarch64.tar.gz");

    const winX64 = runBashStep(resolveStep.run!, {
      ARCTION_VERSION: "v0.1.0",
      ARCTION_RELEASE_BASE_URL: String(inputs.release_base_url?.default ?? ""),
      ARCTION_TARGET_OS: "windows",
      ARCTION_TARGET_ARCH: "x86_64",
    });
    expect(winX64.status, winX64.stderr).toBe(0);
    expect(winX64.outputs.asset_name).toBe("arction-cli-v0.1.0-windows-x86_64.zip");

    // Custom GHES/air-gapped mirror URL with trailing slash and bare SemVer tag normalization
    const customMirror = runBashStep(resolveStep.run!, {
      ARCTION_VERSION: "0.2.3",
      ARCTION_RELEASE_BASE_URL: "https://ghes.corp.internal/mirrors/arction/",
      ARCTION_TARGET_OS: "linux",
      ARCTION_TARGET_ARCH: "x86_64",
    });
    expect(customMirror.status, customMirror.stderr).toBe(0);
    expect(customMirror.outputs.version).toBe("v0.2.3");
    expect(customMirror.outputs.archive_url).toBe(
      "https://ghes.corp.internal/mirrors/arction/v0.2.3/arction-cli-v0.2.3-linux-x86_64.tar.gz",
    );
    expect(customMirror.outputs.checksums_url).toBe(
      "https://ghes.corp.internal/mirrors/arction/v0.2.3/arction-cli-v0.2.3-SHA256SUMS.txt",
    );

    // Reject unpinned 'latest' or empty version
    const unpinned = runBashStep(resolveStep.run!, {
      ARCTION_VERSION: "latest",
      ARCTION_RELEASE_BASE_URL: "https://ghes.corp.internal/mirrors/arction",
      ARCTION_TARGET_OS: "linux",
      ARCTION_TARGET_ARCH: "x86_64",
    });
    expect(unpinned.status).not.toBe(0);
  });

  it("downloads, verifies SHA-256 checksums, extracts arction-cli from a custom mirror, and rejects tampered archives", async () => {
    const workflow = loadPrReviewWorkflow();
    const resolveStep = getReviewStep(workflow, "resolve-artifact");
    const installStep = getReviewStep(workflow, "install-cli");
    expect(installStep.run).toBeDefined();
    expect(installStep.run).toContain("cygpath -w");

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arction-mirror-e2e-"));
    const mirrorRoot = path.join(tmpDir, "mirror");
    const versionDir = path.join(mirrorRoot, "v0.1.0");
    fs.mkdirSync(versionDir, { recursive: true });

    const packageScript = path.join(workspaceRoot, "scripts/release/package-cli.sh");
    const checksumsScript = path.join(workspaceRoot, "scripts/release/generate-checksums.sh");

    const hostArch = process.arch === "arm64" ? "aarch64" : "x86_64";
    execFileSync(
      "bash",
      [
        packageScript,
        "--version",
        "v0.1.0",
        "--os",
        "linux",
        "--arch",
        hostArch,
        "--binary",
        bin,
        "--out-dir",
        versionDir,
      ],
      { cwd: workspaceRoot, encoding: "utf-8" },
    );
    execFileSync("bash", [checksumsScript, "--version", "v0.1.0", "--dir", versionDir], {
      cwd: workspaceRoot,
      encoding: "utf-8",
    });

    const server = await startStaticServer(mirrorRoot);
    try {
      const resolved = runBashStep(resolveStep.run!, {
        ARCTION_VERSION: "v0.1.0",
        ARCTION_RELEASE_BASE_URL: server.baseUrl,
      });
      expect(resolved.status, resolved.stderr).toBe(0);

      const runnerTemp = path.join(tmpDir, "runner-temp");
      fs.mkdirSync(runnerTemp, { recursive: true });

      const installed = await runBashStepAsync(installStep.run!, {
        RUNNER_TEMP: runnerTemp,
        ARCTION_ASSET_NAME: resolved.outputs.asset_name,
        ARCTION_CHECKSUMS_NAME: resolved.outputs.checksums_name,
        ARCTION_ARCHIVE_URL: resolved.outputs.archive_url,
        ARCTION_CHECKSUMS_URL: resolved.outputs.checksums_url,
        ARCTION_OS: resolved.outputs.os,
      });
      expect(installed.status, installed.stderr).toBe(0);
      expect(fs.existsSync(installed.outputs.cli_path)).toBe(true);

      const cliHelp = execFileSync(installed.outputs.cli_path, ["--help"], { encoding: "utf-8" });
      expect(cliHelp).toContain("arction-cli");

      // Tamper with archive bytes and verify checksum enforcement rejects it
      const archiveFile = path.join(versionDir, resolved.outputs.asset_name);
      fs.appendFileSync(archiveFile, "tampered-bytes");

      const runnerTempBad = path.join(tmpDir, "runner-temp-bad");
      fs.mkdirSync(runnerTempBad, { recursive: true });
      const badInstall = await runBashStepAsync(installStep.run!, {
        RUNNER_TEMP: runnerTempBad,
        ARCTION_ASSET_NAME: resolved.outputs.asset_name,
        ARCTION_CHECKSUMS_NAME: resolved.outputs.checksums_name,
        ARCTION_ARCHIVE_URL: resolved.outputs.archive_url,
        ARCTION_CHECKSUMS_URL: resolved.outputs.checksums_url,
        ARCTION_OS: resolved.outputs.os,
      });
      expect(badInstall.status).not.toBe(0);
    } finally {
      await server.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("runs check, configurable sync-codeowners --check, and diff against fixture Git branches and gates on Errors while passing Warnings", () => {
    const workflow = loadPrReviewWorkflow();
    const analysisStep = getReviewStep(workflow, "run-analysis");
    const gateStep = getReviewStep(workflow, "gate-status");
    expect(analysisStep.run).toBeDefined();
    expect(analysisStep.run).not.toContain("grep -Fq");
    expect(gateStep.run).toBeDefined();

    const fixture = initFixtureGitRepo(bin);
    try {
      // 1. Warning-only PR branch (85% NPU on part-soc > 80% warning, < 95% error)
      const warnSha = commitFixtureBranch(fixture.repoDir, "feat/warning-npu", (dir) => {
        fs.writeFileSync(path.join(dir, "logical/adas.yaml"), adasYamlWithNpu(85.0));
      });

      const warnOutDir = fs.mkdtempSync(path.join(os.tmpdir(), "arction-warn-out-"));
      try {
        const warnAnalysis = runBashStep(
          analysisStep.run!,
          {
            ARCTION_CLI: bin,
            ARCTION_PROJECT_PATH: ".",
            ARCTION_CHECK_CODEOWNERS: "true",
            ARCTION_BASE_REF: fixture.baseSha,
            ARCTION_HEAD_REF: warnSha,
            ARCTION_OUT_DIR: warnOutDir,
          },
          fixture.repoDir,
        );
        expect(warnAnalysis.status, warnAnalysis.stderr).toBe(0);
        expect(warnAnalysis.outputs.check_exit_code).toBe("0");
        expect(warnAnalysis.outputs.codeowners_status).toBe("ok");
        expect(warnAnalysis.outputs.diff_exit_code).toBe("0");
        expect(warnAnalysis.outputs.has_failure).toBe("false");
        expect(fs.existsSync(warnAnalysis.outputs.check_json_path)).toBe(true);
        expect(fs.existsSync(warnAnalysis.outputs.diff_json_path)).toBe(true);
        expect(fs.existsSync(warnAnalysis.outputs.diff_md_path)).toBe(true);

        const warnCheckReport = JSON.parse(
          fs.readFileSync(warnAnalysis.outputs.check_json_path, "utf-8"),
        ) as { status: string; summary: { errors: number; warnings: number } };
        expect(warnCheckReport.status).toBe("warning");
        expect(warnCheckReport.summary.errors).toBe(0);
        expect(warnCheckReport.summary.warnings).toBe(1);

        const warnGate = runBashStep(gateStep.run!, gateEnvFromOutputs(warnAnalysis.outputs));
        expect(warnGate.status, warnGate.stderr).toBe(0);
      } finally {
        fs.rmSync(warnOutDir, { recursive: true, force: true });
      }

      // 2. Error PR branch (110% NPU on part-soc > 95% error) -> analysis completes, gate fails!
      const errSha = commitFixtureBranch(fixture.repoDir, "feat/error-npu", (dir) => {
        fs.writeFileSync(path.join(dir, "logical/adas.yaml"), adasYamlWithNpu(110.0));
      });

      const errOutDir = fs.mkdtempSync(path.join(os.tmpdir(), "arction-err-out-"));
      try {
        const errAnalysis = runBashStep(
          analysisStep.run!,
          {
            ARCTION_CLI: bin,
            ARCTION_PROJECT_PATH: ".",
            ARCTION_CHECK_CODEOWNERS: "true",
            ARCTION_BASE_REF: fixture.baseSha,
            ARCTION_HEAD_REF: errSha,
            ARCTION_OUT_DIR: errOutDir,
          },
          fixture.repoDir,
        );
        expect(errAnalysis.status, errAnalysis.stderr).toBe(0);
        expect(errAnalysis.outputs.check_exit_code).not.toBe("0");
        expect(errAnalysis.outputs.diff_exit_code).toBe("0");
        expect(errAnalysis.outputs.has_failure).toBe("true");

        const errGate = runBashStep(gateStep.run!, gateEnvFromOutputs(errAnalysis.outputs));
        expect(errGate.status).not.toBe(0);
        expect(errGate.stdout).toContain("Validation Problems");
      } finally {
        fs.rmSync(errOutDir, { recursive: true, force: true });
      }

      // 3. Stale CODEOWNERS branch -> fails with out_of_date when check_codeowners=true, passes when check_codeowners=false
      const staleSha = commitFixtureBranch(fixture.repoDir, "feat/stale-codeowners", (dir) => {
        fs.writeFileSync(path.join(dir, ".github/CODEOWNERS"), "# stale\n");
      });

      const staleOutDir = fs.mkdtempSync(path.join(os.tmpdir(), "arction-stale-out-"));
      try {
        const enforced = runBashStep(
          analysisStep.run!,
          {
            ARCTION_CLI: bin,
            ARCTION_PROJECT_PATH: ".",
            ARCTION_CHECK_CODEOWNERS: "true",
            ARCTION_BASE_REF: fixture.baseSha,
            ARCTION_HEAD_REF: staleSha,
            ARCTION_OUT_DIR: staleOutDir,
          },
          fixture.repoDir,
        );
        expect(enforced.status, enforced.stderr).toBe(0);
        expect(enforced.outputs.codeowners_status).toBe("out_of_date");
        expect(enforced.outputs.has_failure).toBe("true");
        const enforcedGate = runBashStep(gateStep.run!, gateEnvFromOutputs(enforced.outputs));
        expect(enforcedGate.status).not.toBe(0);
        expect(enforcedGate.stdout).toContain("CODEOWNERS is out of date");

        const skipped = runBashStep(
          analysisStep.run!,
          {
            ARCTION_CLI: bin,
            ARCTION_PROJECT_PATH: ".",
            ARCTION_CHECK_CODEOWNERS: "false",
            ARCTION_BASE_REF: fixture.baseSha,
            ARCTION_HEAD_REF: staleSha,
            ARCTION_OUT_DIR: staleOutDir,
          },
          fixture.repoDir,
        );
        expect(skipped.status, skipped.stderr).toBe(0);
        expect(skipped.outputs.codeowners_status).toBe("skipped");
        expect(skipped.outputs.has_failure).toBe("false");
        expect(runBashStep(gateStep.run!, gateEnvFromOutputs(skipped.outputs)).status).toBe(0);
      } finally {
        fs.rmSync(staleOutDir, { recursive: true, force: true });
      }

      // 4. Non-drift sync-codeowners execution error (e.g. malformed manifest) -> codeowners_status=error (NOT out_of_date)
      const brokenSha = commitFixtureBranch(fixture.repoDir, "feat/broken-manifest", (dir) => {
        fs.writeFileSync(path.join(dir, "arction.yaml"), "schema_version: [\n");
      });
      const brokenOutDir = fs.mkdtempSync(path.join(os.tmpdir(), "arction-broken-out-"));
      try {
        const broken = runBashStep(
          analysisStep.run!,
          {
            ARCTION_CLI: bin,
            ARCTION_PROJECT_PATH: ".",
            ARCTION_CHECK_CODEOWNERS: "true",
            ARCTION_BASE_REF: fixture.baseSha,
            ARCTION_HEAD_REF: brokenSha,
            ARCTION_OUT_DIR: brokenOutDir,
          },
          fixture.repoDir,
        );
        expect(broken.status, broken.stderr).toBe(0);
        expect(broken.outputs.codeowners_status).toBe("error");
        expect(broken.outputs.has_failure).toBe("true");
        const brokenGate = runBashStep(gateStep.run!, gateEnvFromOutputs(broken.outputs));
        expect(brokenGate.status).not.toBe(0);
        expect(brokenGate.stdout).toContain("sync-codeowners --check failed");
        expect(brokenGate.stdout).not.toContain("CODEOWNERS is out of date");
      } finally {
        fs.rmSync(brokenOutDir, { recursive: true, force: true });
      }

      // 5. CLI usage error (clap exit code 2) -> codeowners_status=error (NOT out_of_date)
      const usageErrOutDir = fs.mkdtempSync(path.join(os.tmpdir(), "arction-usage-err-out-"));
      try {
        const fakeCliPath = path.join(usageErrOutDir, "fake-arction-cli");
        fs.writeFileSync(
          fakeCliPath,
          `#!/usr/bin/env bash
if [[ "$1" == "sync-codeowners" ]]; then
  echo "error: unexpected argument" >&2
  exit 2
fi
exec "${bin}" "$@"
`,
          { mode: 0o755 },
        );
        const usageErr = runBashStep(
          analysisStep.run!,
          {
            ARCTION_CLI: fakeCliPath,
            ARCTION_PROJECT_PATH: ".",
            ARCTION_CHECK_CODEOWNERS: "true",
            ARCTION_BASE_REF: fixture.baseSha,
            ARCTION_HEAD_REF: staleSha,
            ARCTION_OUT_DIR: usageErrOutDir,
          },
          fixture.repoDir,
        );
        expect(usageErr.status, usageErr.stderr).toBe(0);
        expect(usageErr.outputs.codeowners_status).toBe("error");
        expect(usageErr.outputs.has_failure).toBe("true");
        const usageErrGate = runBashStep(gateStep.run!, gateEnvFromOutputs(usageErr.outputs));
        expect(usageErrGate.status).not.toBe(0);
        expect(usageErrGate.stdout).toContain("sync-codeowners --check failed");
        expect(usageErrGate.stdout).not.toContain("CODEOWNERS is out of date");
      } finally {
        fs.rmSync(usageErrOutDir, { recursive: true, force: true });
      }

      // 6. Leading-dash project_path is passed after `--` so clap does not parse it as a flag
      const dashTmp = fs.mkdtempSync(path.join(os.tmpdir(), "arction-dash-proj-"));
      try {
        const dashProject = path.join(dashTmp, "-dash-project");
        fs.cpSync(fixtureRoot, dashProject, { recursive: true });
        execFileSync(bin, ["sync-codeowners", "--", dashProject], { encoding: "utf-8" });
        const dashOutDir = path.join(dashTmp, "out");
        fs.mkdirSync(dashOutDir, { recursive: true });
        const dashAnalysis = runBashStep(
          analysisStep.run!,
          {
            ARCTION_CLI: bin,
            ARCTION_PROJECT_PATH: "-dash-project",
            ARCTION_CHECK_CODEOWNERS: "true",
            ARCTION_BASE_REF: "",
            ARCTION_HEAD_REF: "HEAD",
            ARCTION_OUT_DIR: dashOutDir,
          },
          dashTmp,
        );
        expect(dashAnalysis.status, dashAnalysis.stderr).toBe(0);
        expect(dashAnalysis.outputs.check_exit_code).toBe("0");
        expect(dashAnalysis.outputs.codeowners_status).toBe("ok");
      } finally {
        fs.rmSync(dashTmp, { recursive: true, force: true });
      }
    } finally {
      fixture.cleanup();
    }
  });

  it("renders a sticky structured PR comment, updates it in place, and optionally requests reviewers via GitHub API", async () => {
    const workflow = loadPrReviewWorkflow();
    const steps = workflow.jobs?.review?.steps ?? [];
    const analysisStep = getReviewStep(workflow, "run-analysis");
    const commentStep = getReviewStep(workflow, "publish-comment");
    const gateStep = getReviewStep(workflow, "gate-status");

    // publish-comment must run BEFORE gate-status so error problems are still commented on the PR
    expect(steps.indexOf(commentStep)).toBeLessThan(steps.indexOf(gateStep));
    expect(commentStep.uses).toMatch(/^actions\/github-script@/);
    const script = String(commentStep.with?.script ?? "");
    expect(script.length).toBeGreaterThan(0);

    const fixture = initFixtureGitRepo(bin);
    const fakeApi = createFakeGithubApi();
    const prContext = {
      repo: { owner: "auto-ee-arch", repo: "zonal-vehicle" },
      payload: {
        pull_request: {
          number: 42,
          user: { login: "pr-author" },
        },
      },
    };

    try {
      // 1. First push on PR: warning-only change, auto_request_reviewers=false
      const warnSha = commitFixtureBranch(fixture.repoDir, "feat/warning-comment", (dir) => {
        fs.writeFileSync(path.join(dir, "logical/adas.yaml"), adasYamlWithNpu(85.0));
      });

      const warnOutDir = fs.mkdtempSync(path.join(os.tmpdir(), "arction-comment-warn-"));
      const summaryFile = path.join(warnOutDir, "step-summary.md");
      fs.writeFileSync(summaryFile, "");
      try {
        const warnAnalysis = runBashStep(
          analysisStep.run!,
          {
            ARCTION_CLI: bin,
            ARCTION_PROJECT_PATH: ".",
            ARCTION_CHECK_CODEOWNERS: "true",
            ARCTION_BASE_REF: fixture.baseSha,
            ARCTION_HEAD_REF: warnSha,
            ARCTION_OUT_DIR: warnOutDir,
          },
          fixture.repoDir,
        );
        expect(warnAnalysis.status, warnAnalysis.stderr).toBe(0);

        await runGithubScriptStep(
          script,
          publishEnvFromOutputs(warnAnalysis.outputs, {
            GITHUB_STEP_SUMMARY: summaryFile,
            ARCTION_AUTO_REQUEST_REVIEWERS: "false",
          }),
          fakeApi.github,
          fakeApi.core,
          prContext,
        );

        expect(fakeApi.createCalls).toBe(1);
        expect(fakeApi.updateCalls).toBe(0);
        expect(fakeApi.comments).toHaveLength(1);
        expect(fakeApi.reviewerRequests).toHaveLength(0);

        const body = fakeApi.comments[0].body;
        expect(body).toContain("<!-- arction-pr-review:. -->");
        expect(body).toContain("Passed with Warnings");
        expect(body).toContain("### Validation Problems");
        expect(body).toContain("compute_partition_budget_warning");
        expect(body).toContain("### Direct Changes");
        expect(body).toContain("@auto-ee-arch/adas");
        expect(body).toContain("### Indirectly Impacted Teams");
        expect(body).toContain("@auto-ee-arch/platform");
        expect(body).toContain("### Semantic Entity Diff");
        expect(body).toContain("fn-perception");
        expect(body).toContain("### Budget Deltas");
        expect(body).toContain("part-soc");
        expect(body).toContain("**New Warning**");
        expect(fs.readFileSync(summaryFile, "utf-8")).toContain("Arction Architecture Review");
      } finally {
        fs.rmSync(warnOutDir, { recursive: true, force: true });
      }

      // 2. Second push on SAME PR: error + stale CODEOWNERS + auto_request_reviewers=true
      const errSha = commitFixtureBranch(fixture.repoDir, "feat/error-comment", (dir) => {
        fs.writeFileSync(path.join(dir, "logical/adas.yaml"), adasYamlWithNpu(110.0));
        fs.writeFileSync(path.join(dir, ".github/CODEOWNERS"), "# stale\n");
      });

      const errOutDir = fs.mkdtempSync(path.join(os.tmpdir(), "arction-comment-err-"));
      try {
        const errAnalysis = runBashStep(
          analysisStep.run!,
          {
            ARCTION_CLI: bin,
            ARCTION_PROJECT_PATH: ".",
            ARCTION_CHECK_CODEOWNERS: "true",
            ARCTION_BASE_REF: fixture.baseSha,
            ARCTION_HEAD_REF: errSha,
            ARCTION_OUT_DIR: errOutDir,
          },
          fixture.repoDir,
        );
        expect(errAnalysis.status, errAnalysis.stderr).toBe(0);

        await runGithubScriptStep(
          script,
          publishEnvFromOutputs(errAnalysis.outputs, {
            ARCTION_AUTO_REQUEST_REVIEWERS: "true",
          }),
          fakeApi.github,
          fakeApi.core,
          prContext,
        );

        // Updated existing sticky comment in place (still only 1 comment!)
        expect(fakeApi.createCalls).toBe(1);
        expect(fakeApi.updateCalls).toBe(1);
        expect(fakeApi.comments).toHaveLength(1);

        const updatedBody = fakeApi.comments[0].body;
        expect(updatedBody).toContain("<!-- arction-pr-review:. -->");
        expect(updatedBody).toContain("Failed");
        expect(updatedBody).toContain("compute_partition_budget_exceeded");
        expect(updatedBody).toContain("CODEOWNERS");
        expect(updatedBody).toContain("+/logical/adas.yaml @auto-ee-arch/adas");
        expect(updatedBody).toContain("**New Error**");
        expect(updatedBody).toContain("### Reviewer Requests");

        // Requested impacted team slug via GitHub API (excluding direct-only owners)
        expect(fakeApi.reviewerRequests).toEqual([
          {
            owner: "auto-ee-arch",
            repo: "zonal-vehicle",
            pull_number: 42,
            team_reviewers: ["platform"],
          },
        ]);
      } finally {
        fs.rmSync(errOutDir, { recursive: true, force: true });
      }
    } finally {
      fixture.cleanup();
    }
  });

  it("keeps the full long impact report available when the sticky comment is shortened", async () => {
    const step = getReviewStep(loadPrReviewWorkflow(), "publish-comment");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "arction-review-large-"));
    try {
      const diff = path.join(dir, "diff.md");
      const summary = path.join(dir, "summary.md");
      const report = path.join(dir, "diff.json");
      fs.writeFileSync(report, JSON.stringify({
        direct_changes: [{ github_team: "@auto-ee-arch/platform" }],
        impacted_teams: [{ github_team: "@auto-ee-arch/platform" }],
      }));
      fs.writeFileSync(diff, "- **Platform (platform, @auto-ee-arch/platform)**\n" + "- changed entity\n".repeat(4000) + "### Final impacted team\n");
      const api = createFakeGithubApi();
      await runGithubScriptStep(
        String(step.with?.script),
        { GITHUB_STEP_SUMMARY: summary, ARCTION_DIFF_MD_PATH: diff, ARCTION_DIFF_JSON_PATH: report },
        api.github,
        api.core,
        {
          repo: { owner: "auto-ee-arch", repo: "zonal-vehicle" },
          payload: { pull_request: { number: 42 } },
        },
      );
      expect(fs.readFileSync(summary, "utf8").endsWith("### Final impacted team\n")).toBe(true);
      expect(api.comments[0].body.length).toBeLessThan(65536);
      expect(api.comments[0].body).toContain("workflow run summary");
      expect(api.comments[0].body).toContain("- changed entity");
      expect(api.comments[0].body.split("@auto-ee-arch/platform")).toHaveLength(2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps team mentions on creation and update despite oversized validation problems", async () => {
    const step = getReviewStep(loadPrReviewWorkflow(), "publish-comment");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "arction-review-mentions-"));
    try {
      const check = path.join(dir, "check.json");
      const summary = path.join(dir, "summary.md");
      const diff = path.join(dir, "diff.json");
      fs.writeFileSync(check, JSON.stringify({
        summary: { errors: 1, warnings: 0 }, status: "error",
        problems: [{ severity: "error", code: "invalid", message: "x".repeat(70000) + "final problem" }],
      }));
      const api = createFakeGithubApi();
      for (const team of ["platform", "power"]) {
        fs.writeFileSync(diff, JSON.stringify({
          direct_changes: [{ github_team: "@auto-ee-arch/adas" }],
          impacted_teams: [{ github_team: "auto-ee-arch/adas" }, { github_team: "@auto-ee-arch/" + team }],
        }));
        await runGithubScriptStep(String(step.with?.script), {
          ARCTION_CHECK_JSON_PATH: check, ARCTION_DIFF_JSON_PATH: diff,
          ARCTION_AUTO_REQUEST_REVIEWERS: "false", GITHUB_STEP_SUMMARY: summary,
          GITHUB_SERVER_URL: "https://github.com", GITHUB_REPOSITORY: "auto-ee-arch/zonal-vehicle", GITHUB_RUN_ID: "32",
        }, api.github, api.core, {
          repo: { owner: "auto-ee-arch", repo: "zonal-vehicle" },
          payload: { pull_request: { number: 42 } },
        });
        expect(api.comments).toHaveLength(1);
        const body = api.comments[0].body;
        expect(body.length).toBeLessThan(65536);
        expect(body.split("@auto-ee-arch/adas")).toHaveLength(2);
        expect(body).toContain("@auto-ee-arch/" + team);
        expect(body).toContain("/actions/runs/32");
        expect(api.reviewerRequests).toEqual([]);
        expect(fs.readFileSync(summary, "utf8")).toContain("final problem");
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("publishes an artifact for a long impact report beyond the summary byte limit", async () => {
    const workflow = loadPrReviewWorkflow();
    const step = getReviewStep(workflow, "publish-comment");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "arction-review-overflow-"));
    try {
      const diff = path.join(dir, "diff.md");
      const summary = path.join(dir, "summary.md");
      const content = "架构".repeat(180000) + "### Final impacted team";
      fs.writeFileSync(diff, content);
      const api = createFakeGithubApi();
      await runGithubScriptStep(
        String(step.with?.script),
        { RUNNER_TEMP: dir, GITHUB_STEP_SUMMARY: summary, ARCTION_DIFF_MD_PATH: diff },
        api.github,
        api.core,
        { repo: { owner: "auto-ee-arch", repo: "zonal-vehicle" }, payload: {} },
      );
      expect(fs.readFileSync(summary, "utf8")).toContain("report artifact");
      expect(fs.readFileSync(api.outputs.overflow_report, "utf8").includes(content)).toBe(true);
      const upload = getReviewStep(workflow, "upload-review-report");
      expect(upload.with?.path).toContain("steps.publish-comment.outputs.overflow_report");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("filters email and cross-org handles, excludes PR author, and handles API errors, fork 403s, and non-drift CODEOWNERS errors gracefully", async () => {
    const workflow = loadPrReviewWorkflow();
    const commentStep = getReviewStep(workflow, "publish-comment");
    const script = String(commentStep.with?.script ?? "");

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arction-reviewer-edge-"));
    try {
      const checkJson = path.join(tmpDir, "check.json");
      const diffJson = path.join(tmpDir, "diff.json");
      const diffMd = path.join(tmpDir, "diff.md");
      const codeownersStderr = path.join(tmpDir, "codeowners.stderr");
      fs.writeFileSync(
        checkJson,
        JSON.stringify({
          schema_version: 1,
          project_root: ".",
          status: "ok",
          summary: { errors: 0, warnings: 0 },
          problems: [],
        }),
      );
      fs.writeFileSync(
        diffJson,
        JSON.stringify({
          base: "main",
          head: "HEAD",
          base_status: "ok",
          head_status: "ok",
          direct_changes: [],
          impacted_teams: [
            { team_id: "t-org", team_name: "Org Team", github_team: "@auto-ee-arch/power", reasons: [] },
            { team_id: "t-cross", team_name: "External Org", github_team: "@other-org/power", reasons: [] },
            { team_id: "t-email", team_name: "Email Team", github_team: "power@corp.com", reasons: [] },
            { team_id: "t-user", team_name: "Alice", github_team: "@alice", reasons: [] },
            { team_id: "t-author", team_name: "Author", github_team: "@pr-author", reasons: [] },
          ],
        }),
      );
      fs.writeFileSync(
        diffMd,
        "## Arction Architecture Impact Report\n\n### Indirectly Impacted Teams\n\n- **Org Team (`t-org`, @auto-ee-arch/power)**\n- **Alice (`t-user`, @alice)**\n",
      );
      fs.writeFileSync(codeownersStderr, "ERROR: failed to load arction.yaml: invalid syntax\n");

      const ambientSummaryFile = path.join(tmpDir, "ambient-runner-summary.md");
      fs.writeFileSync(ambientSummaryFile, "");
      const prevAmbientSummary = process.env.GITHUB_STEP_SUMMARY;
      process.env.GITHUB_STEP_SUMMARY = ambientSummaryFile;

      const fakeApi = createFakeGithubApi({ failRequestReviewers: true });
      try {
        await runGithubScriptStep(
          script,
          {
            ARCTION_PROJECT_PATH: ".",
            ARCTION_AUTO_REQUEST_REVIEWERS: "true",
            ARCTION_CHECK_EXIT_CODE: "0",
            ARCTION_CODEOWNERS_STATUS: "error",
            ARCTION_DIFF_EXIT_CODE: "0",
            ARCTION_HAS_FAILURE: "true",
            ARCTION_CHECK_JSON_PATH: checkJson,
            ARCTION_CODEOWNERS_STDERR_PATH: codeownersStderr,
            ARCTION_DIFF_JSON_PATH: diffJson,
            ARCTION_DIFF_MD_PATH: diffMd,
          },
          fakeApi.github,
          fakeApi.core,
          {
            repo: { owner: "auto-ee-arch", repo: "zonal-vehicle" },
            payload: { pull_request: { number: 7, user: { login: "PR-Author" } } },
          },
        );
      } finally {
        if (prevAmbientSummary === undefined) {
          delete process.env.GITHUB_STEP_SUMMARY;
        } else {
          process.env.GITHUB_STEP_SUMMARY = prevAmbientSummary;
        }
      }

      // Must NOT leak simulated failure reports into an ambient GitHub Actions runner Job Summary
      expect(fs.readFileSync(ambientSummaryFile, "utf-8")).toBe("");

      // PR author, email handles, and cross-org teams excluded; valid same-org team & user requested
      expect(fakeApi.reviewerRequests).toEqual([
        {
          owner: "auto-ee-arch",
          repo: "zonal-vehicle",
          pull_number: 7,
          reviewers: ["alice"],
          team_reviewers: ["power"],
        },
      ]);
      // Cross-org skip + 422 API error logged as warnings and comment still posted cleanly
      expect(fakeApi.warnings.some((w) => w.includes("cross-organization"))).toBe(true);
      expect(fakeApi.warnings.some((w) => w.includes("Failed to request PR reviewers"))).toBe(true);
      expect(fakeApi.comments).toHaveLength(1);
      expect(fakeApi.comments[0].body).toContain("could not be completed");
      expect(fakeApi.comments[0].body).toContain("power@corp.com (email)");
      expect(fakeApi.comments[0].body).toContain("@other-org/power (cross-org)");
      // Non-drift CODEOWNERS execution error rendered distinctly from drift
      expect(fakeApi.comments[0].body).toContain("#### CODEOWNERS Check Error");
      expect(fakeApi.comments[0].body).not.toContain("#### CODEOWNERS Drift");
      expect(fakeApi.comments[0].body).toContain("```text\nERROR: failed to load arction.yaml");

      // Fork PR with read-only token (403 on createComment) degrades to warning + Job Summary without throwing
      const summaryFile = path.join(tmpDir, "fork-summary.md");
      fs.writeFileSync(summaryFile, "");
      const forkApi = createFakeGithubApi({ forbidComments: true });
      await runGithubScriptStep(
        script,
        {
          GITHUB_STEP_SUMMARY: summaryFile,
          ARCTION_PROJECT_PATH: ".",
          ARCTION_AUTO_REQUEST_REVIEWERS: "false",
          ARCTION_CHECK_EXIT_CODE: "0",
          ARCTION_CODEOWNERS_STATUS: "ok",
          ARCTION_DIFF_EXIT_CODE: "0",
          ARCTION_HAS_FAILURE: "false",
          ARCTION_CHECK_JSON_PATH: checkJson,
          ARCTION_DIFF_JSON_PATH: diffJson,
          ARCTION_DIFF_MD_PATH: diffMd,
        },
        forkApi.github,
        forkApi.core,
        {
          repo: { owner: "auto-ee-arch", repo: "zonal-vehicle" },
          payload: { pull_request: { number: 8, user: { login: "fork-contributor" } } },
        },
      );
      expect(forkApi.comments).toHaveLength(0);
      expect(forkApi.warnings.some((w) => w.includes("fork PR"))).toBe(true);
      expect(fs.readFileSync(summaryFile, "utf-8")).toContain("Arction Architecture Review");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("passes PowerShell Expand-Archive paths via env vars and -LiteralPath in pr-review.yml install-cli", async () => {
    const workflow = loadPrReviewWorkflow();
    const installStep = getReviewStep(workflow, "install-cli");
    expect(installStep.run).toBeDefined();

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arction-ps-quote-"));
    const mirrorRoot = path.join(tmpDir, "mirror");
    const versionDir = path.join(mirrorRoot, "v0.4.0");
    fs.mkdirSync(versionDir, { recursive: true });
    const fakeWinArchive = path.join(versionDir, "arction-cli-v0.4.0-windows-x86_64.zip");
    fs.writeFileSync(fakeWinArchive, "fake-zip");
    execFileSync(
      "bash",
      [
        path.join(workspaceRoot, "scripts/release/generate-checksums.sh"),
        "--version",
        "v0.4.0",
        "--dir",
        versionDir,
      ],
      { cwd: workspaceRoot },
    );

    const server = await startStaticServer(mirrorRoot);
    try {
      const fakeBinDir = path.join(tmpDir, "fake-bin");
      fs.mkdirSync(fakeBinDir, { recursive: true });
      for (const tool of ["bash", "curl", "awk", "sha256sum", "mkdir", "rm", "mktemp"]) {
        const resolved = execFileSync("which", [tool], { encoding: "utf-8" }).trim();
        fs.symlinkSync(resolved, path.join(fakeBinDir, tool));
      }

      const runnerTemp = path.join(tmpDir, "runner's-[temp]");
      fs.mkdirSync(runnerTemp, { recursive: true });
      const psLog = path.join(tmpDir, "expand-ps.log");
      fs.writeFileSync(
        path.join(fakeBinDir, "cygpath"),
        '#!/usr/bin/env bash\nshift\nprintf "C:\\\\win%s" "$1"\n',
        { mode: 0o755 },
      );
      fs.writeFileSync(
        path.join(fakeBinDir, "powershell.exe"),
        `#!/usr/bin/env bash
{
  printf 'CMD=%s\\n' "$*"
  printf 'ARCHIVE=%s\\n' "\${ARCTION_PS_ARCHIVE:-}"
  printf 'EXTRACT=%s\\n' "\${ARCTION_PS_EXTRACT:-}"
} > "${psLog}"
mkdir -p "${runnerTemp}/arction-cli-bin"
: > "${runnerTemp}/arction-cli-bin/arction-cli.exe"
`,
        { mode: 0o755 },
      );

      const res = await runBashStepAsync(installStep.run!, {
        PATH: fakeBinDir,
        RUNNER_TEMP: runnerTemp,
        ARCTION_ASSET_NAME: "arction-cli-v0.4.0-windows-x86_64.zip",
        ARCTION_CHECKSUMS_NAME: "arction-cli-v0.4.0-SHA256SUMS.txt",
        ARCTION_ARCHIVE_URL: `${server.baseUrl}/v0.4.0/arction-cli-v0.4.0-windows-x86_64.zip`,
        ARCTION_CHECKSUMS_URL: `${server.baseUrl}/v0.4.0/arction-cli-v0.4.0-SHA256SUMS.txt`,
        ARCTION_OS: "windows",
      });
      expect(res.status, res.stderr).toBe(0);
      const psLogText = fs.readFileSync(psLog, "utf-8");
      const cmdLine = psLogText.split("\n").find((l) => l.startsWith("CMD=")) ?? "";
      expect(cmdLine).toContain("Expand-Archive");
      expect(cmdLine).toContain("-LiteralPath");
      expect(cmdLine).toContain("$env:ARCTION_PS_ARCHIVE");
      expect(cmdLine).toContain("$env:ARCTION_PS_EXTRACT");
      expect(cmdLine).not.toContain("runner's-[temp]");
      expect(psLogText).toContain("ARCHIVE=C:\\win");
      expect(psLogText).toContain("EXTRACT=C:\\win");
      expect(psLogText).toContain("runner's-[temp]");
    } finally {
      await server.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("verifies the zonal vehicle PR caller inputs and warning-only PR gating", () => {
    const candidate = createV1Vehicle();
    commitFixtureBaseline(candidate);

    const callerPath = path.join(candidate, ".github/workflows/pr-review.yml");
    expect(fs.existsSync(callerPath), "missing fixture .github/workflows/pr-review.yml").toBe(
      true,
    );

    const reusable = loadPrReviewWorkflow();
    const declaredInputs = new Set(Object.keys(reusable.on?.workflow_call?.inputs ?? {}));

    const caller = parseYaml(fs.readFileSync(callerPath, "utf-8")) as {
      on?: Record<string, unknown>;
      permissions?: Record<string, string>;
      jobs?: Record<string, { uses?: string; with?: Record<string, unknown> }>;
    };

    expect(caller.on).toHaveProperty("pull_request");
    expect(caller.permissions?.contents).toBe("read");
    expect(caller.permissions?.["pull-requests"]).toBe("write");

    const jobs = Object.values(caller.jobs ?? {});
    const reviewCallerJob = jobs.find((j) =>
      typeof j.uses === "string" &&
      /^auto-ee-arch\/arction\/\.github\/workflows\/pr-review\.yml@v\d+\.\d+\.\d+/.test(j.uses),
    );
    expect(reviewCallerJob, "caller job must reference pinned pr-review.yml").toBeDefined();

    for (const key of Object.keys(reviewCallerJob!.with ?? {})) {
      expect(declaredInputs.has(key), `unknown input '${key}' in caller workflow`).toBe(true);
    }

    // Run the actual workflow steps with two intentional warnings.
    const analysisStep = getReviewStep(reusable, "run-analysis");
    const gateStep = getReviewStep(reusable, "gate-status");
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "arction-zonal-review-"));
    try {
      const analysis = runBashStep(
        analysisStep.run!,
        {
          ARCTION_CLI: bin,
          ARCTION_PROJECT_PATH: ".",
          ARCTION_CHECK_CODEOWNERS: "true",
          ARCTION_BASE_REF: "HEAD",
          ARCTION_HEAD_REF: "HEAD",
          ARCTION_OUT_DIR: outDir,
        },
        candidate,
      );
      expect(analysis.status, analysis.stderr).toBe(0);
      expect(analysis.outputs.check_exit_code).toBe("0");
      expect(analysis.outputs.codeowners_status).toBe("ok");
      expect(analysis.outputs.diff_exit_code).toBe("0");

      const gate = runBashStep(gateStep.run!, gateEnvFromOutputs(analysis.outputs));
      expect(gate.status, gate.stderr).toBe(0);
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  });

  function setupV1AndV2PackingRepo() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arction-pr-v2-"));
    const repoDir = path.join(tmpDir, "repo");
    const outDir = path.join(tmpDir, "out");
    fs.mkdirSync(repoDir, { recursive: true });

    writePackingProject(repoDir, {
      projectId: "pr-v2-demo",
      projectName: "PR v2 Demo",
      schemaVersion: 1,
    });
    execFileSync(bin, ["sync-codeowners", repoDir], { encoding: "utf-8" });
    const v1Sha = commitFixtureBaseline(repoDir);

    const v2Sha = commitFixtureBranch(repoDir, "feat/v2-packing", (dir) => {
      writePackingProject(dir, {
        projectId: "pr-v2-demo",
        projectName: "PR v2 Demo",
        schemaVersion: 2,
      });
      execFileSync(bin, ["sync-codeowners", dir], { encoding: "utf-8" });
    });

    const reusable = loadPrReviewWorkflow();
    return {
      tmpDir,
      repoDir,
      outDir,
      v1Sha,
      v2Sha,
      analysisStep: getReviewStep(reusable, "run-analysis"),
      publishStep: getReviewStep(reusable, "publish-comment"),
      gateStep: getReviewStep(reusable, "gate-status"),
    };
  }

  it("passes PR gate and reports added communication entities on a v1->v2 upgrade", async () => {
    const ctx = setupV1AndV2PackingRepo();
    try {
      const analysis = runBashStep(
        ctx.analysisStep.run!,
        {
          ARCTION_CLI: bin,
          ARCTION_PROJECT_PATH: ".",
          ARCTION_CHECK_CODEOWNERS: "true",
          ARCTION_BASE_REF: ctx.v1Sha,
          ARCTION_HEAD_REF: "HEAD",
          ARCTION_OUT_DIR: path.join(ctx.outDir, "v1-to-v2"),
        },
        ctx.repoDir,
      );
      expect(analysis.status, analysis.stderr).toBe(0);
      expect(analysis.outputs.check_exit_code).toBe("0");
      expect(analysis.outputs.diff_exit_code).toBe("0");

      const gate = runBashStep(ctx.gateStep.run!, gateEnvFromOutputs(analysis.outputs));
      expect(gate.status, gate.stderr).toBe(0);

      const fakeApi = createFakeGithubApi();
      await runGithubScriptStep(
        ctx.publishStep.with!.script as string,
        publishEnvFromOutputs(analysis.outputs),
        fakeApi.github,
        fakeApi.core,
        {
          repo: { owner: "auto-ee", repo: "vehicle-arch" },
          payload: { pull_request: { number: 76, user: { login: "architect" } } },
        },
      );
      expect(fakeApi.comments).toHaveLength(1);
      expect(fakeApi.comments[0].body).toContain("`pdu-speed`");
      expect(fakeApi.comments[0].body).toContain("`frame-speed`");
      expect(fakeApi.comments[0].body).toContain("`sb-body`");
    } finally {
      fs.rmSync(ctx.tmpDir, { recursive: true, force: true });
    }
  });

  it("publishes SignalMapping bit offset and Frame ID impact reasons identically to arction-cli diff", async () => {
    const ctx = setupV1AndV2PackingRepo();
    try {
      runGit(ctx.repoDir, ["checkout", "-B", "feat/v2-comm-edit", ctx.v2Sha]);
      writeProjectFile(
        ctx.repoDir,
        "communication/comm.yaml",
        fs
          .readFileSync(path.join(ctx.repoDir, "communication/comm.yaml"), "utf-8")
          .replace("start_bit: 0", "start_bit: 8")
          .replace("can_id: 0x100", "can_id: 0x120"),
      );
      runGit(ctx.repoDir, ["add", "."]);
      runGit(ctx.repoDir, ["commit", "-m", "edit comm bit offset and frame id"]);

      const analysis = runBashStep(
        ctx.analysisStep.run!,
        {
          ARCTION_CLI: bin,
          ARCTION_PROJECT_PATH: ".",
          ARCTION_CHECK_CODEOWNERS: "true",
          ARCTION_BASE_REF: ctx.v2Sha,
          ARCTION_HEAD_REF: "HEAD",
          ARCTION_OUT_DIR: path.join(ctx.outDir, "v2-edit"),
        },
        ctx.repoDir,
      );
      expect(analysis.status, analysis.stderr).toBe(0);
      expect(analysis.outputs.check_exit_code).toBe("0");

      const expectedCliMd = execFileSync(
        bin,
        ["diff", "--repo", ctx.repoDir, "--base", ctx.v2Sha, "--head", "HEAD", "--format", "markdown"],
        { encoding: "utf-8" },
      )
        .replace(/^##\s+Arction Architecture Impact Report\s*\r?\n+/, "")
        .trim();

      const fakeApi = createFakeGithubApi();
      await runGithubScriptStep(
        ctx.publishStep.with!.script as string,
        publishEnvFromOutputs(analysis.outputs, {
          ARCTION_AUTO_REQUEST_REVIEWERS: "true",
        }),
        fakeApi.github,
        fakeApi.core,
        {
          repo: { owner: "auto-ee", repo: "vehicle-arch" },
          payload: { pull_request: { number: 77, user: { login: "architect" } } },
        },
      );
      expect(fakeApi.comments).toHaveLength(1);
      const commentBody = fakeApi.comments[0].body;
      expect(commentBody).toContain(expectedCliMd);
      expect(commentBody).toContain("SignalMapping bit offset changed");
      expect(commentBody).toContain("Frame ID changed");
      expect(fakeApi.reviewerRequests).toEqual([
        {
          owner: "auto-ee",
          repo: "vehicle-arch",
          pull_number: 77,
          team_reviewers: ["body"],
        },
      ]);
    } finally {
      fs.rmSync(ctx.tmpDir, { recursive: true, force: true });
    }
  });

  it("publishes ServiceBinding SOME/IP ID impact reasons and requests consumer team review", async () => {
    const ctx = setupV1AndV2PackingRepo();
    try {
      runGit(ctx.repoDir, ["checkout", "-B", "feat/v2-service-edit", ctx.v2Sha]);
      writeProjectFile(
        ctx.repoDir,
        "communication/comm.yaml",
        fs
          .readFileSync(path.join(ctx.repoDir, "communication/comm.yaml"), "utf-8")
          .replace("service_id: 0x1001", "service_id: 0x1002"),
      );
      runGit(ctx.repoDir, ["add", "."]);
      runGit(ctx.repoDir, ["commit", "-m", "edit service_id"]);

      const analysis = runBashStep(
        ctx.analysisStep.run!,
        {
          ARCTION_CLI: bin,
          ARCTION_PROJECT_PATH: ".",
          ARCTION_CHECK_CODEOWNERS: "true",
          ARCTION_BASE_REF: ctx.v2Sha,
          ARCTION_HEAD_REF: "HEAD",
          ARCTION_OUT_DIR: path.join(ctx.outDir, "v2-svc-edit"),
        },
        ctx.repoDir,
      );
      expect(analysis.status, analysis.stderr).toBe(0);

      const svcApi = createFakeGithubApi();
      await runGithubScriptStep(
        ctx.publishStep.with!.script as string,
        publishEnvFromOutputs(analysis.outputs, {
          ARCTION_AUTO_REQUEST_REVIEWERS: "true",
        }),
        svcApi.github,
        svcApi.core,
        {
          repo: { owner: "auto-ee", repo: "vehicle-arch" },
          payload: { pull_request: { number: 79, user: { login: "architect" } } },
        },
      );
      expect(svcApi.comments[0].body).toContain("ServiceBinding 'sb-body' whose ID changed");
      expect(svcApi.reviewerRequests).toEqual([
        {
          owner: "auto-ee",
          repo: "vehicle-arch",
          pull_number: 79,
          team_reviewers: ["platform"],
        },
      ]);
    } finally {
      fs.rmSync(ctx.tmpDir, { recursive: true, force: true });
    }
  });

  it("blocks PR gate with unpacked_interface error when a cross-Node Service lacks a ServiceBinding", async () => {
    const ctx = setupV1AndV2PackingRepo();
    try {
      runGit(ctx.repoDir, ["checkout", "-B", "feat/v2-unpacked", ctx.v2Sha]);
      writeProjectFile(
        ctx.repoDir,
        "communication/comm.yaml",
        fs
          .readFileSync(path.join(ctx.repoDir, "communication/comm.yaml"), "utf-8")
          .split("service_bindings:")[0],
      );
      runGit(ctx.repoDir, ["add", "."]);
      runGit(ctx.repoDir, ["commit", "-m", "remove service binding"]);

      const analysis = runBashStep(
        ctx.analysisStep.run!,
        {
          ARCTION_CLI: bin,
          ARCTION_PROJECT_PATH: ".",
          ARCTION_CHECK_CODEOWNERS: "true",
          ARCTION_BASE_REF: ctx.v2Sha,
          ARCTION_HEAD_REF: "HEAD",
          ARCTION_OUT_DIR: path.join(ctx.outDir, "v2-unpacked"),
        },
        ctx.repoDir,
      );
      expect(analysis.outputs.check_exit_code).not.toBe("0");
      expect(analysis.outputs.has_failure).toBe("true");
      const gate = runBashStep(ctx.gateStep.run!, gateEnvFromOutputs(analysis.outputs));
      expect(gate.status).not.toBe(0);

      const unpackedApi = createFakeGithubApi();
      await runGithubScriptStep(
        ctx.publishStep.with!.script as string,
        publishEnvFromOutputs(analysis.outputs),
        unpackedApi.github,
        unpackedApi.core,
        {
          repo: { owner: "auto-ee", repo: "vehicle-arch" },
          payload: { pull_request: { number: 78, user: { login: "architect" } } },
        },
      );
      expect(unpackedApi.comments[0].body).toContain("`unpacked_interface`");
      expect(unpackedApi.comments[0].body).toContain("`if-body-svc`");
    } finally {
      fs.rmSync(ctx.tmpDir, { recursive: true, force: true });
    }
  });

  it("renders Reprogramming Budget deltas and status transitions in pr-review.yml sticky comments", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arction-pr-reprog-"));
    const repoDir = path.join(tmpDir, "repo");
    const outDir = path.join(tmpDir, "out");
    fs.mkdirSync(repoDir, { recursive: true });
    try {
      writeProjectFile(
        repoDir,
        "arction.yaml",
        `schema_version: 2\nproject:\n  id: reprog-pr\n  name: Reprogramming PR Demo\nbudgets:\n  reprogramming:\n    efficiency: 0.5\n    warning_pct: 80.0\n    error_pct: 100.0\n`,
      );
      writeProjectFile(
        repoDir,
        "teams.yaml",
        `teams:\n  - {id: team-platform, name: Platform, github_team: "@auto-ee/platform"}\n  - {id: team-powertrain, name: Powertrain, github_team: "@auto-ee/powertrain"}\ndomains:\n  - {id: domain-platform, name: Platform, default_owner: team-platform}\n  - {id: domain-powertrain, name: Powertrain, default_owner: team-powertrain}\n`,
      );
      writeProjectFile(repoDir, "logical/empty.yaml", "functions: []\ninterfaces: []\n");
      writeProjectFile(repoDir, "communication/comm.yaml", "pdus: []\n");
      writeProjectFile(
        repoDir,
        "physical/nodes/nodes.yaml",
        `nodes:
  - id: node-tester
    name: Tester
    kind: ecu
    domain: domain-platform
    diagnostics:
      role: tester
      doip: {logical_address: 0x0E00}
  - id: node-inverter
    name: Traction Inverter
    kind: ecu
    domain: domain-powertrain
    diagnostics:
      role: node
      cantp: {physical_request_id: 0x720, response_id: 0x728}
      reprogramming:
        image_mb: 15.0
        max_time_min: 2.0
`,
      );
      writeProjectFile(
        repoDir,
        "physical/networks/nets.yaml",
        `networks:
  - id: net-canfd
    name: CAN-FD Bus
    technology: can_fd
    can_fd: {arbitration_bitrate_kbps: 500, data_bitrate_kbps: 5000}
    topology: bus
    max_bandwidth_mbps: 5.0
    domain: domain-platform
links:
  - {id: link-tester-can, name: Tester CAN Tap, from_node: node-tester, network: net-canfd, domain: domain-platform}
  - {id: link-inv-can, name: Inverter CAN Tap, from_node: node-inverter, network: net-canfd, domain: domain-powertrain}
`,
      );
      writeProjectFile(repoDir, "allocations/diag.yaml", "diagnostic_routes: []\n");
      execFileSync(bin, ["sync-codeowners", repoDir], { encoding: "utf-8" });
      const baseSha = commitFixtureBaseline(repoDir);

      // Push image_mb from 15.0 (0.8 min, 40% ok) to 33.75 (1.8 min, 90% warning)
      commitFixtureBranch(repoDir, "feat/reprog-warning", (dir) => {
        writeProjectFile(
          dir,
          "physical/nodes/nodes.yaml",
          fs
            .readFileSync(path.join(dir, "physical/nodes/nodes.yaml"), "utf-8")
            .replace("image_mb: 15.0", "image_mb: 33.75"),
        );
      });

      const reusable = loadPrReviewWorkflow();
      const analysisStep = getReviewStep(reusable, "run-analysis");
      const publishStep = getReviewStep(reusable, "publish-comment");
      const gateStep = getReviewStep(reusable, "gate-status");

      const analysis = runBashStep(
        analysisStep.run!,
        {
          ARCTION_CLI: bin,
          ARCTION_PROJECT_PATH: ".",
          ARCTION_CHECK_CODEOWNERS: "true",
          ARCTION_BASE_REF: baseSha,
          ARCTION_HEAD_REF: "HEAD",
          ARCTION_OUT_DIR: outDir,
        },
        repoDir,
      );
      expect(analysis.status, analysis.stderr).toBe(0);
      expect(analysis.outputs.check_exit_code).toBe("0");
      expect(analysis.outputs.diff_exit_code).toBe("0");

      const gate = runBashStep(gateStep.run!, gateEnvFromOutputs(analysis.outputs));
      expect(gate.status, gate.stderr).toBe(0);

      const api = createFakeGithubApi();
      await runGithubScriptStep(
        publishStep.with!.script as string,
        publishEnvFromOutputs(analysis.outputs),
        api.github,
        api.core,
        {
          repo: { owner: "auto-ee", repo: "vehicle-arch" },
          payload: { pull_request: { number: 88, user: { login: "architect" } } },
        },
      );
      expect(api.comments).toHaveLength(1);
      const body = api.comments[0].body;
      expect(body).toContain("#### Reprogramming Budgets");
      expect(body).toContain("| Efficiency |");
      expect(body).toContain("`node-inverter`");
      expect(body).toContain("0.80 → 1.80 (+1.00)");
      expect(body).toContain("**New Warning**");
      expect(body).toContain("`reprogramming_budget_warning`");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
