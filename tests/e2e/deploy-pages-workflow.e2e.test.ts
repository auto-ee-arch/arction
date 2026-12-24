import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { buildCli, fixtureRoot, workspaceRoot } from "./helpers";

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

interface WorkflowStep {
  id?: string;
  name?: string;
  if?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
}

interface WorkflowJob {
  name?: string;
  "runs-on"?: string;
  needs?: string | string[];
  outputs?: Record<string, string>;
  environment?: { name?: string; url?: string };
  steps?: WorkflowStep[];
}

interface ReleaseWorkflowDoc {
  jobs?: Record<string, WorkflowJob>;
}

interface ReusableWorkflowInput {
  description?: string;
  required?: boolean;
  default?: unknown;
  type?: string;
}

interface DeployPagesWorkflowDoc {
  on?: {
    workflow_call?: {
      inputs?: Record<string, ReusableWorkflowInput>;
      outputs?: Record<string, { description?: string; value?: string }>;
    };
  };
  permissions?: Record<string, string>;
  concurrency?: { group?: string; "cancel-in-progress"?: boolean };
  jobs?: Record<string, WorkflowJob>;
}

const AMBIENT_GITHUB_ENV_VARS = [
  "GITHUB_STEP_SUMMARY",
  "GITHUB_ENV",
  "GITHUB_PATH",
] as const;

function parseGithubOutputs(outputFile: string): Record<string, string> {
  if (!fs.existsSync(outputFile)) {
    return {};
  }
  const outputs: Record<string, string> = {};
  for (const line of fs.readFileSync(outputFile, "utf-8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    const eq = line.indexOf("=");
    if (eq > 0) {
      outputs[line.slice(0, eq)] = line.slice(eq + 1);
    }
  }
  return outputs;
}

function buildIsolatedStepEnv(
  outputFile: string,
  env: Record<string, string>,
): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const key of AMBIENT_GITHUB_ENV_VARS) {
    delete childEnv[key];
  }
  return {
    ...childEnv,
    GITHUB_OUTPUT: outputFile,
    ...env,
  };
}

function runBashStep(
  script: string,
  env: Record<string, string>,
  cwd = workspaceRoot,
): { status: number | null; stdout: string; stderr: string; outputs: Record<string, string> } {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arction-deploy-step-"));
  const outputFile = path.join(tmpDir, "github_output");
  fs.writeFileSync(outputFile, "");
  try {
    const res = spawnSync("bash", ["-euo", "pipefail", "-c", script], {
      cwd,
      env: buildIsolatedStepEnv(outputFile, env),
      encoding: "utf-8",
    });
    return {
      status: res.status,
      stdout: res.stdout,
      stderr: res.stderr,
      outputs: parseGithubOutputs(outputFile),
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function runBashStepAsync(
  script: string,
  env: Record<string, string>,
  cwd = workspaceRoot,
): Promise<{
  status: number | null;
  stdout: string;
  stderr: string;
  outputs: Record<string, string>;
}> {
  return new Promise((resolve, reject) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arction-deploy-step-"));
    const outputFile = path.join(tmpDir, "github_output");
    fs.writeFileSync(outputFile, "");

    const child = spawn("bash", ["-euo", "pipefail", "-c", script], {
      cwd,
      env: buildIsolatedStepEnv(outputFile, env),
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf-8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf-8");
    });
    child.on("error", (err) => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      reject(err);
    });
    child.on("close", (code) => {
      const outputs = parseGithubOutputs(outputFile);
      fs.rmSync(tmpDir, { recursive: true, force: true });
      resolve({ status: code, stdout, stderr, outputs });
    });
  });
}

async function startStaticMirrorServer(
  rootDir: string,
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const reqPath = (req.url ?? "/").split("?")[0];
    const safeRel = path.posix.normalize(reqPath).replace(/^\/+/, "");
    const fullPath = path.join(rootDir, safeRel);
    if (!fullPath.startsWith(rootDir) || !fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
      res.statusCode = 404;
      res.end("Not Found");
      return;
    }
    res.statusCode = 200;
    fs.createReadStream(fullPath).pipe(res);
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

async function startSubPathStaticServer(
  rootDir: string,
  mountSubPath: string,
): Promise<{ origin: string; siteUrl: string; close: () => Promise<void> }> {
  const normalizedPrefix = `/${mountSubPath.replace(/^\/+|\/+$/g, "")}`;
  const resolvedRoot = path.resolve(rootDir);

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = decodeURIComponent(reqUrl.pathname);

    if (pathname === normalizedPrefix) {
      res.writeHead(301, { location: `${normalizedPrefix}/` });
      res.end();
      return;
    }

    if (!pathname.startsWith(`${normalizedPrefix}/`)) {
      res.writeHead(404);
      res.end("Not Found (outside repository sub-path)");
      return;
    }

    const relPath = pathname.slice(normalizedPrefix.length + 1);
    const targetPath = path.resolve(resolvedRoot, relPath || "index.html");
    if (!targetPath.startsWith(resolvedRoot)) {
      res.writeHead(403);
      res.end("Forbidden");
      return;
    }

    const filePath =
      fs.existsSync(targetPath) && fs.statSync(targetPath).isDirectory()
        ? path.join(targetPath, "index.html")
        : targetPath;

    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      res.writeHead(404);
      res.end("Not Found");
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      "content-type": MIME_TYPES[ext] ?? "application/octet-stream",
    });
    fs.createReadStream(filePath).pipe(res);
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${addr.port}`;
  return {
    origin,
    siteUrl: `${origin}${normalizedPrefix}/`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

function loadDeployPagesWorkflow(): DeployPagesWorkflowDoc {
  const workflowPath = path.join(workspaceRoot, ".github/workflows/deploy-pages.yml");
  expect(fs.existsSync(workflowPath), "missing .github/workflows/deploy-pages.yml").toBe(true);
  return parseYaml(fs.readFileSync(workflowPath, "utf-8")) as DeployPagesWorkflowDoc;
}

function getBuildStep(workflow: DeployPagesWorkflowDoc, stepId: string): WorkflowStep {
  const step = workflow.jobs?.build?.steps?.find((s) => s.id === stepId);
  expect(step, `missing build step '${stepId}' in deploy-pages.yml`).toBeDefined();
  return step!;
}

let pagesBuilt = false;

function ensurePagesBuilt(): void {
  if (!pagesBuilt) {
    execFileSync("pnpm", ["--filter", "@arction/pages", "build"], {
      cwd: workspaceRoot,
      stdio: "inherit",
    });
    pagesBuilt = true;
  }
}

describe("arction-pages-ui release packaging and release.yml contract", () => {
  beforeAll(() => {
    ensurePagesBuilt();
  }, 60_000);

  it("wires build-pages-ui into release.yml and packages a checksummed arction-pages-ui archive without stale model.json", () => {
    const releaseWorkflowPath = path.join(workspaceRoot, ".github/workflows/release.yml");
    const workflow = parseYaml(fs.readFileSync(releaseWorkflowPath, "utf-8")) as ReleaseWorkflowDoc;

    const buildPagesJob = workflow.jobs?.["build-pages-ui"];
    expect(buildPagesJob, "missing build-pages-ui job in release.yml").toBeDefined();

    const buildPagesCommands = (buildPagesJob?.steps ?? [])
      .map((s) => s.run ?? "")
      .join("\n");
    expect(buildPagesCommands).toContain("pnpm install --frozen-lockfile");
    expect(buildPagesCommands).toContain("pnpm --filter @arction/pages build");
    expect(buildPagesCommands).toContain("scripts/release/package-pages-ui.sh");

    const publishJob = workflow.jobs?.["publish-release"];
    expect(publishJob?.needs).toContain("build-cli");
    expect(publishJob?.needs).toContain("build-pages-ui");

    const publishCommands = (publishJob?.steps ?? [])
      .map((s) => s.run ?? "")
      .join("\n");
    expect(publishCommands).toContain("arction-pages-ui-${RELEASE_TAG}.tar.gz");
    expect(publishCommands).toContain("arction-pages-ui-${RELEASE_TAG}-SHA256SUMS.txt");

    const packageScript = path.join(workspaceRoot, "scripts/release/package-pages-ui.sh");
    const checksumsScript = path.join(workspaceRoot, "scripts/release/generate-checksums.sh");
    expect(fs.existsSync(packageScript), "missing scripts/release/package-pages-ui.sh").toBe(true);

    // Reject unpinned 'latest'
    const latestRejection = spawnSync(
      "bash",
      [
        packageScript,
        "--version",
        "latest",
        "--dist-dir",
        path.join(workspaceRoot, "apps/pages/dist"),
        "--out-dir",
        os.tmpdir(),
      ],
      { cwd: workspaceRoot, encoding: "utf-8" },
    );
    expect(latestRejection.status).not.toBe(0);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arction-pages-ui-pkg-"));
    try {
      const distDir = path.join(tmpDir, "dist");
      execFileSync(
        "bash",
        [
          packageScript,
          "--version",
          "0.3.0",
          "--dist-dir",
          path.join(workspaceRoot, "apps/pages/dist"),
          "--out-dir",
          distDir,
        ],
        { cwd: workspaceRoot, encoding: "utf-8" },
      );

      execFileSync(
        "bash",
        [
          checksumsScript,
          "--version",
          "v0.3.0",
          "--dir",
          distDir,
          "--prefix",
          "arction-pages-ui",
        ],
        { cwd: workspaceRoot, encoding: "utf-8" },
      );

      const archiveName = "arction-pages-ui-v0.3.0.tar.gz";
      const checksumsFile = "arction-pages-ui-v0.3.0-SHA256SUMS.txt";
      expect(fs.existsSync(path.join(distDir, archiveName))).toBe(true);
      expect(fs.existsSync(path.join(distDir, checksumsFile))).toBe(true);

      const shaCheck = spawnSync("sha256sum", ["-c", checksumsFile], {
        cwd: distDir,
        encoding: "utf-8",
      });
      expect(shaCheck.status, shaCheck.stderr).toBe(0);

      const checksumLines = fs
        .readFileSync(path.join(distDir, checksumsFile), "utf-8")
        .trim()
        .split("\n");
      expect(checksumLines).toHaveLength(1);
      expect(checksumLines[0].trim().split(/\s+/)[1]).toBe(archiveName);

      // Extract and verify contents: index.html, assets/, and license files present; stale dev model.json excluded
      const extractDir = path.join(tmpDir, "extract");
      fs.mkdirSync(extractDir, { recursive: true });
      execFileSync("tar", ["-xzf", path.join(distDir, archiveName), "-C", extractDir]);
      expect(fs.existsSync(path.join(extractDir, "index.html"))).toBe(true);
      expect(fs.existsSync(path.join(extractDir, "assets"))).toBe(true);
      expect(fs.existsSync(path.join(extractDir, "LICENSE"))).toBe(true);
      expect(fs.existsSync(path.join(extractDir, "COMMERCIAL_LICENSE.md"))).toBe(true);
      expect(fs.existsSync(path.join(extractDir, "model.json"))).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("reusable deploy-pages.yml workflow contract", () => {
  let cliBin: string;

  beforeAll(() => {
    cliBin = buildCli();
    ensurePagesBuilt();
  }, 60_000);

  it("declares pinned version, release_base_url, zero Rust/Node toolchain steps, GitHub Pages permissions/actions, and resolves URLs", () => {
    const workflow = loadDeployPagesWorkflow();
    const inputs = workflow.on?.workflow_call?.inputs ?? {};

    expect(inputs.version?.type).toBe("string");
    expect(inputs.version?.default).toBe("v0.3.0");
    expect(inputs.release_base_url?.type).toBe("string");
    expect(inputs.project_path?.default).toBe(".");
    expect(inputs.runs_on?.default).toBe("ubuntu-latest");

    expect(workflow.permissions).toEqual({
      contents: "read",
      pages: "write",
      "id-token": "write",
    });
    // Caller workflows own the `pages` concurrency group to avoid caller/callee group collisions
    expect(workflow.concurrency).toBeUndefined();

    // Zero Rust or Node.js toolchain installation in consumer repositories
    const allUses = Object.values(workflow.jobs ?? {})
      .flatMap((j) => j.steps ?? [])
      .map((s) => s.uses ?? "")
      .join("\n");
    const allRuns = Object.values(workflow.jobs ?? {})
      .flatMap((j) => j.steps ?? [])
      .map((s) => s.run ?? "")
      .join("\n");
    expect(allUses).not.toMatch(/rust-toolchain|setup-node|pnpm\/action-setup/);
    expect(allRuns).not.toMatch(/\b(cargo|rustup|pnpm|npm|node)\b/);

    // Standard GitHub Pages upload + deploy steps wired cleanly
    const buildSteps = workflow.jobs?.build?.steps ?? [];
    expect(buildSteps.some((s) => (s.uses ?? "").startsWith("actions/configure-pages@"))).toBe(
      true,
    );
    expect(
      buildSteps.some((s) => (s.uses ?? "").startsWith("actions/upload-pages-artifact@")),
    ).toBe(true);

    const deployJob = workflow.jobs?.deploy;
    expect(deployJob, "missing deploy job in deploy-pages.yml").toBeDefined();
    expect(deployJob?.needs).toContain("build");
    expect(deployJob?.environment?.name).toBe("github-pages");
    expect(
      (deployJob?.steps ?? []).some((s) => (s.uses ?? "").startsWith("actions/deploy-pages@")),
    ).toBe(true);

    // URL resolution for default GitHub Releases and custom GHES mirror
    const resolveStep = getBuildStep(workflow, "resolve-artifacts");
    expect(resolveStep.run).toBeDefined();

    const defaultLinux = runBashStep(resolveStep.run!, {
      ARCTION_VERSION: "v0.3.0",
      ARCTION_RELEASE_BASE_URL: String(inputs.release_base_url?.default ?? ""),
      ARCTION_TARGET_OS: "linux",
      ARCTION_TARGET_ARCH: "x86_64",
    });
    expect(defaultLinux.status, defaultLinux.stderr).toBe(0);
    expect(defaultLinux.outputs.version).toBe("v0.3.0");
    expect(defaultLinux.outputs.cli_archive_url).toBe(
      "https://github.com/auto-ee-arch/arction/releases/download/v0.3.0/arction-cli-v0.3.0-linux-x86_64.tar.gz",
    );
    expect(defaultLinux.outputs.cli_checksums_url).toBe(
      "https://github.com/auto-ee-arch/arction/releases/download/v0.3.0/arction-cli-v0.3.0-SHA256SUMS.txt",
    );
    expect(defaultLinux.outputs.ui_archive_url).toBe(
      "https://github.com/auto-ee-arch/arction/releases/download/v0.3.0/arction-pages-ui-v0.3.0.tar.gz",
    );
    expect(defaultLinux.outputs.ui_checksums_url).toBe(
      "https://github.com/auto-ee-arch/arction/releases/download/v0.3.0/arction-pages-ui-v0.3.0-SHA256SUMS.txt",
    );

    const ghesMirror = runBashStep(resolveStep.run!, {
      ARCTION_VERSION: "0.3.1",
      ARCTION_RELEASE_BASE_URL: "https://ghes.corp.internal/mirrors/arction/",
      ARCTION_TARGET_OS: "linux",
      ARCTION_TARGET_ARCH: "aarch64",
    });
    expect(ghesMirror.status, ghesMirror.stderr).toBe(0);
    expect(ghesMirror.outputs.version).toBe("v0.3.1");
    expect(ghesMirror.outputs.cli_archive_url).toBe(
      "https://ghes.corp.internal/mirrors/arction/v0.3.1/arction-cli-v0.3.1-linux-aarch64.tar.gz",
    );
    expect(ghesMirror.outputs.ui_archive_url).toBe(
      "https://ghes.corp.internal/mirrors/arction/v0.3.1/arction-pages-ui-v0.3.1.tar.gz",
    );

    // Reject unpinned 'latest' or empty version
    const unpinned = runBashStep(resolveStep.run!, {
      ARCTION_VERSION: "latest",
      ARCTION_RELEASE_BASE_URL: "https://ghes.corp.internal/mirrors/arction",
      ARCTION_TARGET_OS: "linux",
      ARCTION_TARGET_ARCH: "x86_64",
    });
    expect(unpinned.status).not.toBe(0);

    // Reject non-Linux runners (upload-pages-artifact requires Linux/Unix tar environment)
    const windowsRunner = runBashStep(resolveStep.run!, {
      ARCTION_VERSION: "v0.3.0",
      ARCTION_RELEASE_BASE_URL: "https://ghes.corp.internal/mirrors/arction",
      ARCTION_TARGET_OS: "windows",
      ARCTION_TARGET_ARCH: "x86_64",
    });
    expect(windowsRunner.status).not.toBe(0);
  });

  it("downloads and verifies arction-cli and arction-pages-ui from a custom mirror, assembles the static site, and rejects tampered archives", async () => {
    const workflow = loadDeployPagesWorkflow();
    const resolveStep = getBuildStep(workflow, "resolve-artifacts");
    const downloadStep = getBuildStep(workflow, "download-artifacts");
    const buildSiteStep = getBuildStep(workflow, "build-site");

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arction-deploy-mirror-"));
    const mirrorRoot = path.join(tmpDir, "mirror");
    const versionDir = path.join(mirrorRoot, "v0.3.0");
    fs.mkdirSync(versionDir, { recursive: true });

    const hostArch = process.arch === "arm64" ? "aarch64" : "x86_64";
    execFileSync(
      "bash",
      [
        path.join(workspaceRoot, "scripts/release/package-cli.sh"),
        "--version",
        "v0.3.0",
        "--os",
        "linux",
        "--arch",
        hostArch,
        "--binary",
        cliBin,
        "--out-dir",
        versionDir,
      ],
      { cwd: workspaceRoot, encoding: "utf-8" },
    );
    execFileSync(
      "bash",
      [
        path.join(workspaceRoot, "scripts/release/package-pages-ui.sh"),
        "--version",
        "v0.3.0",
        "--dist-dir",
        path.join(workspaceRoot, "apps/pages/dist"),
        "--out-dir",
        versionDir,
      ],
      { cwd: workspaceRoot, encoding: "utf-8" },
    );
    execFileSync(
      "bash",
      [
        path.join(workspaceRoot, "scripts/release/generate-checksums.sh"),
        "--version",
        "v0.3.0",
        "--dir",
        versionDir,
        "--prefix",
        "arction-cli",
      ],
      { cwd: workspaceRoot, encoding: "utf-8" },
    );
    execFileSync(
      "bash",
      [
        path.join(workspaceRoot, "scripts/release/generate-checksums.sh"),
        "--version",
        "v0.3.0",
        "--dir",
        versionDir,
        "--prefix",
        "arction-pages-ui",
      ],
      { cwd: workspaceRoot, encoding: "utf-8" },
    );

    const server = await startStaticMirrorServer(mirrorRoot);
    try {
      const resolved = runBashStep(resolveStep.run!, {
        ARCTION_VERSION: "v0.3.0",
        ARCTION_RELEASE_BASE_URL: server.baseUrl,
      });
      expect(resolved.status, resolved.stderr).toBe(0);

      const runnerTemp = path.join(tmpDir, "runner-temp");
      fs.mkdirSync(runnerTemp, { recursive: true });

      const downloaded = await runBashStepAsync(downloadStep.run!, {
        RUNNER_TEMP: runnerTemp,
        ARCTION_CLI_ASSET_NAME: resolved.outputs.cli_asset_name,
        ARCTION_CLI_CHECKSUMS_NAME: resolved.outputs.cli_checksums_name,
        ARCTION_CLI_ARCHIVE_URL: resolved.outputs.cli_archive_url,
        ARCTION_CLI_CHECKSUMS_URL: resolved.outputs.cli_checksums_url,
        ARCTION_UI_ASSET_NAME: resolved.outputs.ui_asset_name,
        ARCTION_UI_CHECKSUMS_NAME: resolved.outputs.ui_checksums_name,
        ARCTION_UI_ARCHIVE_URL: resolved.outputs.ui_archive_url,
        ARCTION_UI_CHECKSUMS_URL: resolved.outputs.ui_checksums_url,
      });
      expect(downloaded.status, downloaded.stderr).toBe(0);
      expect(fs.existsSync(downloaded.outputs.cli_path)).toBe(true);
      expect(fs.existsSync(downloaded.outputs.ui_bundle_path)).toBe(true);

      // Assemble site for minimal-project using the workflow's build-site step
      const built = runBashStep(
        buildSiteStep.run!,
        {
          RUNNER_TEMP: runnerTemp,
          ARCTION_CLI: downloaded.outputs.cli_path,
          ARCTION_UI_BUNDLE: downloaded.outputs.ui_bundle_path,
          ARCTION_PROJECT_PATH: ".",
        },
        fixtureRoot,
      );
      expect(built.status, built.stderr).toBe(0);
      const siteDir = built.outputs.site_dir;
      expect(fs.existsSync(path.join(siteDir, "index.html"))).toBe(true);
      expect(fs.existsSync(path.join(siteDir, "assets"))).toBe(true);
      expect(fs.existsSync(path.join(siteDir, "model.json"))).toBe(true);
      expect(fs.existsSync(path.join(siteDir, ".nojekyll"))).toBe(true);

      const compiledModel = JSON.parse(
        fs.readFileSync(path.join(siteDir, "model.json"), "utf-8"),
      ) as { project: { id: string } };
      expect(compiledModel.project.id).toBe("minimal-zonal");

      // Tampering with arction-pages-ui archive must fail checksum verification
      const uiArchivePath = path.join(versionDir, resolved.outputs.ui_asset_name);
      const originalUiArchive = fs.readFileSync(uiArchivePath);
      fs.appendFileSync(uiArchivePath, "tampered-ui");
      const runnerTempBadUi = path.join(tmpDir, "runner-temp-bad-ui");
      fs.mkdirSync(runnerTempBadUi, { recursive: true });
      const badUi = await runBashStepAsync(downloadStep.run!, {
        RUNNER_TEMP: runnerTempBadUi,
        ARCTION_CLI_ASSET_NAME: resolved.outputs.cli_asset_name,
        ARCTION_CLI_CHECKSUMS_NAME: resolved.outputs.cli_checksums_name,
        ARCTION_CLI_ARCHIVE_URL: resolved.outputs.cli_archive_url,
        ARCTION_CLI_CHECKSUMS_URL: resolved.outputs.cli_checksums_url,
        ARCTION_UI_ASSET_NAME: resolved.outputs.ui_asset_name,
        ARCTION_UI_CHECKSUMS_NAME: resolved.outputs.ui_checksums_name,
        ARCTION_UI_ARCHIVE_URL: resolved.outputs.ui_archive_url,
        ARCTION_UI_CHECKSUMS_URL: resolved.outputs.ui_checksums_url,
      });
      expect(badUi.status).not.toBe(0);

      // Restore UI archive and tamper with arction-cli archive -> must also fail checksum verification
      fs.writeFileSync(uiArchivePath, originalUiArchive);
      fs.appendFileSync(path.join(versionDir, resolved.outputs.cli_asset_name), "tampered-cli");
      const runnerTempBadCli = path.join(tmpDir, "runner-temp-bad-cli");
      fs.mkdirSync(runnerTempBadCli, { recursive: true });
      const badCli = await runBashStepAsync(downloadStep.run!, {
        RUNNER_TEMP: runnerTempBadCli,
        ARCTION_CLI_ASSET_NAME: resolved.outputs.cli_asset_name,
        ARCTION_CLI_CHECKSUMS_NAME: resolved.outputs.cli_checksums_name,
        ARCTION_CLI_ARCHIVE_URL: resolved.outputs.cli_archive_url,
        ARCTION_CLI_CHECKSUMS_URL: resolved.outputs.cli_checksums_url,
        ARCTION_UI_ASSET_NAME: resolved.outputs.ui_asset_name,
        ARCTION_UI_CHECKSUMS_NAME: resolved.outputs.ui_checksums_name,
        ARCTION_UI_ARCHIVE_URL: resolved.outputs.ui_archive_url,
        ARCTION_UI_CHECKSUMS_URL: resolved.outputs.ui_checksums_url,
      });
      expect(badCli.status).not.toBe(0);
    } finally {
      await server.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("verifies ee-arch-example2 caller workflow references deploy-pages.yml with valid permissions, concurrency, and inputs", (ctx) => {
    const candidate =
      process.env.ARCTION_EXAMPLE2_DIR ?? path.resolve(workspaceRoot, "../ee-arch-example2");
    if (!fs.existsSync(path.join(candidate, "arction.yaml"))) {
      ctx.skip();
      return;
    }

    const callerPath = path.join(candidate, ".github/workflows/deploy-pages.yml");
    expect(
      fs.existsSync(callerPath),
      "missing ee-arch-example2/.github/workflows/deploy-pages.yml",
    ).toBe(true);

    const reusable = loadDeployPagesWorkflow();
    const declaredInputs = new Set(Object.keys(reusable.on?.workflow_call?.inputs ?? {}));

    const caller = parseYaml(fs.readFileSync(callerPath, "utf-8")) as {
      on?: Record<string, unknown>;
      permissions?: Record<string, string>;
      concurrency?: { group?: string; "cancel-in-progress"?: boolean };
      jobs?: Record<string, { uses?: string; with?: Record<string, unknown> }>;
    };

    expect(caller.on).toHaveProperty("push");
    expect(caller.on).toHaveProperty("workflow_dispatch");
    expect(caller.permissions).toEqual({
      contents: "read",
      pages: "write",
      "id-token": "write",
    });
    expect(caller.concurrency?.group).toBe("pages");
    expect(caller.concurrency?.["cancel-in-progress"]).toBe(false);

    const deployCallerJob = Object.values(caller.jobs ?? {}).find(
      (j) =>
        typeof j.uses === "string" &&
        /^auto-ee-arch\/arction\/\.github\/workflows\/deploy-pages\.yml@v\d+\.\d+\.\d+/.test(
          j.uses,
        ),
    );
    expect(deployCallerJob, "caller job must reference pinned deploy-pages.yml").toBeDefined();

    for (const key of Object.keys(deployCallerJob!.with ?? {})) {
      expect(declaredInputs.has(key), `unknown input '${key}' in caller workflow`).toBe(true);
    }
  });
});

describe("Assembled GitHub Pages static site sub-path Playwright E2E", () => {
  let cliBin: string;
  let browser: Browser;

  beforeAll(async () => {
    cliBin = buildCli();
    ensurePagesBuilt();
    browser = await chromium.launch({ headless: true });
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
  });

  it(
    "loads minimal-project assembled from packaged arction-pages-ui archive under /minimal-repo/ sub-path with zero 404s and zero outbound requests",
    async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arction-subpath-min-"));
      let server: Awaited<ReturnType<typeof startSubPathStaticServer>> | null = null;
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });

      try {
        const distDir = path.join(tmpDir, "release-dist");
        execFileSync(
          "bash",
          [
            path.join(workspaceRoot, "scripts/release/package-pages-ui.sh"),
            "--version",
            "v0.3.0",
            "--dist-dir",
            path.join(workspaceRoot, "apps/pages/dist"),
            "--out-dir",
            distDir,
          ],
          { cwd: workspaceRoot, encoding: "utf-8" },
        );

        const uiArchive = path.join(distDir, "arction-pages-ui-v0.3.0.tar.gz");
        const siteDir = path.join(tmpDir, "site");
        execFileSync(
          cliBin,
          ["build-pages", fixtureRoot, "--ui-bundle", uiArchive, "--out", siteDir],
          { cwd: workspaceRoot, encoding: "utf-8" },
        );

        server = await startSubPathStaticServer(siteDir, "/minimal-repo");

        const outboundRequests: string[] = [];
        const failedResponses: string[] = [];
        const pageErrors: string[] = [];

        page.on("request", (req) => {
          const url = req.url();
          if (
            !url.startsWith(server!.origin) &&
            !url.startsWith("data:") &&
            !url.startsWith("blob:")
          ) {
            outboundRequests.push(url);
          }
        });
        page.on("response", (res) => {
          if (res.status() >= 400) {
            failedResponses.push(`${res.status()} ${res.url()}`);
          }
        });
        page.on("pageerror", (err) => pageErrors.push(err.message));

        await page.goto(server.siteUrl, { waitUntil: "networkidle" });
        await page.waitForSelector(
          '[data-testid="communication-topology-view"][data-layout-ready="true"]',
        );

        expect(pageErrors).toEqual([]);
        expect(failedResponses).toEqual([]);
        expect(outboundRequests).toEqual([]);
        expect(await page.getByTestId("rf-node-node-ccu").isVisible()).toBe(true);

        const tablist = page.getByRole("tablist", { name: /architecture views/i });
        await tablist.getByRole("tab", { name: "Logical Interfaces" }).click();
        await page.waitForSelector(
          '[data-testid="logical-interfaces-view"][data-layout-ready="true"]',
        );
        await tablist.getByRole("tab", { name: "Power Topology" }).click();
        await page.waitForSelector(
          '[data-testid="power-topology-view"][data-layout-ready="true"]',
        );
        await tablist.getByRole("tab", { name: "Allocation & Load" }).click();
        await page.waitForSelector(
          '[data-testid="allocation-load-view"][data-layout-ready="true"]',
        );

        expect(failedResponses).toEqual([]);
        expect(outboundRequests).toEqual([]);
      } finally {
        await page.close();
        if (server) {
          await server.close();
        }
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
    60_000,
  );

  it(
    "loads ee-arch-example2 assembled via deploy-pages.yml under /ee-arch-example2/ sub-path with all four views working and zero external requests",
    async (ctx) => {
      const candidate =
        process.env.ARCTION_EXAMPLE2_DIR ?? path.resolve(workspaceRoot, "../ee-arch-example2");
      if (!fs.existsSync(path.join(candidate, "arction.yaml"))) {
        ctx.skip();
        return;
      }

      const workflow = loadDeployPagesWorkflow();
      const buildSiteStep = getBuildStep(workflow, "build-site");

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arction-subpath-ex2-"));
      let server: Awaited<ReturnType<typeof startSubPathStaticServer>> | null = null;
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });

      try {
        const distDir = path.join(tmpDir, "release-dist");
        execFileSync(
          "bash",
          [
            path.join(workspaceRoot, "scripts/release/package-pages-ui.sh"),
            "--version",
            "v0.3.0",
            "--dist-dir",
            path.join(workspaceRoot, "apps/pages/dist"),
            "--out-dir",
            distDir,
          ],
          { cwd: workspaceRoot, encoding: "utf-8" },
        );

        const runnerTemp = path.join(tmpDir, "runner-temp");
        fs.mkdirSync(runnerTemp, { recursive: true });
        const built = runBashStep(
          buildSiteStep.run!,
          {
            RUNNER_TEMP: runnerTemp,
            ARCTION_CLI: cliBin,
            ARCTION_UI_BUNDLE: path.join(distDir, "arction-pages-ui-v0.3.0.tar.gz"),
            ARCTION_PROJECT_PATH: ".",
          },
          candidate,
        );
        expect(built.status, built.stderr).toBe(0);

        const siteDir = built.outputs.site_dir;
        server = await startSubPathStaticServer(siteDir, "/ee-arch-example2");

        const requestedUrls: string[] = [];
        const outboundRequests: string[] = [];
        const failedResponses: string[] = [];
        const pageErrors: string[] = [];

        page.on("request", (req) => {
          const url = req.url();
          requestedUrls.push(url);
          if (
            !url.startsWith(server!.origin) &&
            !url.startsWith("data:") &&
            !url.startsWith("blob:")
          ) {
            outboundRequests.push(url);
          }
        });
        page.on("response", (res) => {
          if (res.status() >= 400) {
            failedResponses.push(`${res.status()} ${res.url()}`);
          }
        });
        page.on("pageerror", (err) => pageErrors.push(err.message));

        await page.goto(server.siteUrl, { waitUntil: "networkidle" });
        await page.waitForSelector(
          '[data-testid="communication-topology-view"][data-layout-ready="true"]',
        );

        expect(pageErrors).toEqual([]);
        expect(failedResponses).toEqual([]);
        expect(outboundRequests).toEqual([]);
        expect(requestedUrls.some((u) => u.endsWith("/ee-arch-example2/model.json"))).toBe(true);

        // 1. Communication Topology
        expect(await page.getByTestId("rf-node-node-ccu").isVisible()).toBe(true);
        const canfdFront = page.getByTestId("rf-node-net-canfd-front");
        expect(await canfdFront.isVisible()).toBe(true);
        expect(await canfdFront.getAttribute("data-status")).toBe("warning");
        expect(await canfdFront.textContent()).toContain("76.3%");

        const tablist = page.getByRole("tablist", { name: /architecture views/i });

        // 2. Logical Interfaces + Traceability Inspector
        await tablist.getByRole("tab", { name: "Logical Interfaces" }).click();
        await page.waitForSelector(
          '[data-testid="logical-interfaces-view"][data-layout-ready="true"]',
        );
        expect(await page.getByTestId("rf-node-fn-camera-capture").isVisible()).toBe(true);
        await page.getByTestId("rf-node-fn-perception").click();
        expect(await page.getByTestId("entity-inspector").isVisible()).toBe(true);
        expect(
          await page.getByTestId("rf-node-fn-camera-capture").getAttribute("data-trace-role"),
        ).toBe("upstream");
        await page
          .getByTestId("entity-inspector")
          .getByRole("button", { name: /close inspector/i })
          .click();

        // 3. Power Topology + PowerMode switching
        await tablist.getByRole("tab", { name: "Power Topology" }).click();
        await page.waitForSelector(
          '[data-testid="power-topology-view"][data-layout-ready="true"]',
        );
        expect(await page.getByTestId("rf-node-rail-48v-primary").isVisible()).toBe(true);
        expect(await page.getByTestId("rf-node-node-ccu").getAttribute("data-redundant")).toBe(
          "true",
        );
        await page.getByTestId("power-topology-view").getByLabel("Power Mode").selectOption("sleep");
        expect(await page.getByTestId("power-topology-view").textContent()).toContain(
          "Quiescent / Dark Current",
        );

        // 4. Allocation & Load
        await tablist.getByRole("tab", { name: "Allocation & Load" }).click();
        await page.waitForSelector(
          '[data-testid="allocation-load-view"][data-layout-ready="true"]',
        );
        expect(await page.getByTestId("rf-node-node-ccu").isVisible()).toBe(true);
        expect(await page.getByTestId("rf-node-part-adas-soc").getAttribute("data-status")).toBe(
          "warning",
        );
        expect(await page.getByTestId("rf-node-fn-perception").isVisible()).toBe(true);

        // Zero errors, 404s, or external network calls across all 4 views
        expect(pageErrors).toEqual([]);
        expect(failedResponses).toEqual([]);
        expect(outboundRequests).toEqual([]);
      } finally {
        await page.close();
        if (server) {
          await server.close();
        }
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
    60_000,
  );
});
