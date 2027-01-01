import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import {
  buildCli,
  example3Dir,
  fixtureRoot,
  createV1Vehicle,
  zonalVehicle,
  startStaticServer,
  workspaceRoot,
} from "./helpers";
import {
  attachPageRequestMonitor,
  ensurePagesBuilt,
  startSubPathStaticServer,
} from "./playwrightHelpers";
import {
  getWorkflowStep,
  loadWorkflowYaml,
  runBashStep,
  runBashStepAsync,
  type ReusableWorkflowInput,
  type WorkflowJob,
  type WorkflowStep,
} from "./workflowHelpers";

interface ReleaseWorkflowDoc {
  jobs?: Record<string, WorkflowJob>;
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

function loadDeployPagesWorkflow(): DeployPagesWorkflowDoc {
  return loadWorkflowYaml<DeployPagesWorkflowDoc>(".github/workflows/deploy-pages.yml");
}

function getBuildStep(workflow: DeployPagesWorkflowDoc, stepId: string): WorkflowStep {
  return getWorkflowStep(workflow, "build", stepId, "deploy-pages.yml");
}

function compareEnv(workflow: DeployPagesWorkflowDoc, input: string) {
  const resolved = runBashStep(getBuildStep(workflow, "resolve-compare").run!, {
    ARCTION_COMPARE: input,
  });
  expect(resolved.status, resolved.stderr).toBe(0);
  return {
    ARCTION_COMPARE: input,
    ARCTION_COMPARE_DISABLED: resolved.outputs.compare_disabled,
    ARCTION_COMPARE_AUTO: resolved.outputs.compare_auto,
  };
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
    expect(inputs.version?.default).toBe("v2.7.0");
    expect(inputs.release_base_url?.type).toBe("string");
    expect(inputs.project_path?.default).toBe(".");
    expect(inputs.compare?.type).toBe("string");
    expect(inputs.compare?.default).toBe("auto");
    expect(inputs.runs_on?.default).toBe("ubuntu-latest");

    const resolveCompareStep = getBuildStep(workflow, "resolve-compare");
    expect(resolveCompareStep.run).toBeDefined();
    const buildEnv = getBuildStep(workflow, "build-site").env;
    expect(buildEnv?.ARCTION_COMPARE_DISABLED).toContain("steps.resolve-compare.outputs.compare_disabled");
    expect(buildEnv?.ARCTION_COMPARE_AUTO).toContain("steps.resolve-compare.outputs.compare_auto");

    const checkoutStep = (workflow.jobs?.build?.steps ?? []).find((s) =>
      (s.uses ?? "").startsWith("actions/checkout@"),
    );
    expect(checkoutStep, "missing checkout step in deploy-pages.yml").toBeDefined();
    expect(String(checkoutStep?.with?.["fetch-depth"] ?? "")).toContain(
      "steps.resolve-compare.outputs.fetch_depth",
    );
    expect(String(checkoutStep?.with?.["fetch-tags"] ?? "")).toContain(
      "steps.resolve-compare.outputs.fetch_tags",
    );

    for (const disabledInput of ["", "   ", "none", " NONE ", "false", "OFF", "0"]) {
      const disabledRes = runBashStep(resolveCompareStep.run!, {
        ARCTION_COMPARE: disabledInput,
      });
      expect(disabledRes.status, disabledRes.stderr).toBe(0);
      expect(disabledRes.outputs.compare_disabled).toBe("true");
      expect(disabledRes.outputs.fetch_depth).toBe("1");
      expect(disabledRes.outputs.fetch_tags).toBe("false");
    }

    for (const enabledInput of ["auto", " AUTO ", "v1.0.0", "v1.0.0..HEAD"]) {
      const enabledRes = runBashStep(resolveCompareStep.run!, {
        ARCTION_COMPARE: enabledInput,
      });
      expect(enabledRes.status, enabledRes.stderr).toBe(0);
      expect(enabledRes.outputs.compare_disabled).toBe("false");
      expect(enabledRes.outputs.fetch_depth).toBe("0");
      expect(enabledRes.outputs.fetch_tags).toBe("true");
    }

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
    expect(resolveStep.run).not.toContain("unsupported target");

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

    const server = await startStaticServer(mirrorRoot);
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
          ...compareEnv(workflow, "auto"),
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

  it("verifies zonal-vehicle caller workflow references deploy-pages.yml with valid permissions, concurrency, and inputs", () => {
    const callerPath = path.join(zonalVehicle, ".github/workflows/deploy-pages.yml");
    expect(
      fs.existsSync(callerPath),
      "missing zonal-vehicle/.github/workflows/deploy-pages.yml",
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
        const { outboundRequests, failedResponses, pageErrors } = attachPageRequestMonitor(
          page,
          server.origin,
        );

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
    "loads zonal-vehicle assembled via deploy-pages.yml under /zonal-vehicle/ sub-path with all four views working and zero external requests",
    async () => {
      const candidate = createV1Vehicle();

      const workflow = loadDeployPagesWorkflow();
      const buildSiteStep = getBuildStep(workflow, "build-site");

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arction-subpath-zonal-"));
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
            ...compareEnv(workflow, "auto"),
          },
          candidate,
        );
        expect(built.status, built.stderr).toBe(0);

        const siteDir = built.outputs.site_dir;
        server = await startSubPathStaticServer(siteDir, "/zonal-vehicle");
        const { requestedUrls, outboundRequests, failedResponses, pageErrors } =
          attachPageRequestMonitor(page, server.origin);

        await page.goto(server.siteUrl, { waitUntil: "networkidle" });
        await page.waitForSelector(
          '[data-testid="communication-topology-view"][data-layout-ready="true"]',
        );

        expect(pageErrors).toEqual([]);
        expect(failedResponses).toEqual([]);
        expect(outboundRequests).toEqual([]);
        expect(requestedUrls.some((u) => u.endsWith("/zonal-vehicle/model.json"))).toBe(true);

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

  function packagePagesUiArchive(tmpDir: string, version = "v2.7.0"): string {
    const distDir = path.join(tmpDir, "release-dist");
    execFileSync(
      "bash",
      [
        path.join(workspaceRoot, "scripts/release/package-pages-ui.sh"),
        "--version",
        version,
        "--dist-dir",
        path.join(workspaceRoot, "apps/pages/dist"),
        "--out-dir",
        distDir,
      ],
      { cwd: workspaceRoot, encoding: "utf-8" },
    );
    return path.join(distDir, `arction-pages-ui-${version}.tar.gz`);
  }

  async function withSubPathPagesSite(
    siteDir: string,
    mountPath: string,
    fn: (
      page: Page,
      monitor: ReturnType<typeof attachPageRequestMonitor>,
    ) => Promise<void>,
  ): Promise<void> {
    let server: Awaited<ReturnType<typeof startSubPathStaticServer>> | null = null;
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    try {
      server = await startSubPathStaticServer(siteDir, mountPath);
      const monitor = attachPageRequestMonitor(page, server.origin);
      await page.goto(server.siteUrl, { waitUntil: "networkidle" });
      await page.waitForSelector(
        '[data-testid="communication-topology-view"][data-layout-ready="true"]',
      );
      await fn(page, monitor);
    } finally {
      await page.close();
      if (server) {
        await server.close();
      }
    }
  }

  it(
    "assembles multi-version comparisons via deploy-pages.yml against fixture Git tags/branches (auto, none, explicit) and renders in Pages under a sub-path",
    async () => {
      const workflow = loadDeployPagesWorkflow();
      const buildSiteStep = getBuildStep(workflow, "build-site");

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arction-deploy-compare-fixture-"));

      const runGit = (cwd: string, args: string[], envExtra?: Record<string, string>) => {
        execFileSync("git", args, {
          cwd,
          encoding: "utf-8",
          env: envExtra ? { ...process.env, ...envExtra } : process.env,
        });
      };

      try {
        const uiArchive = packagePagesUiArchive(tmpDir);

        // Build a fixture Git repo with tags and a branch
        const repoDir = path.join(tmpDir, "fixture-repo");
        fs.cpSync(fixtureRoot, repoDir, { recursive: true });
        runGit(repoDir, ["init", "-b", "main"]);
        runGit(repoDir, ["config", "user.name", "Arction Test"]);
        runGit(repoDir, ["config", "user.email", "test@arction.local"]);
        runGit(repoDir, ["add", "-A"]);
        runGit(repoDir, ["-c", "commit.gpgsign=false", "commit", "-m", "v1.0.0 baseline"], {
          GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
          GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
        });
        runGit(repoDir, ["tag", "-a", "v1.0.0", "-m", "v1.0.0"], {
          GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
        });

        // Create a release branch and a second tag
        runGit(repoDir, ["checkout", "-b", "release-v1.1"]);
        const adasPath = path.join(repoDir, "logical/adas.yaml");
        const origAdas = fs.readFileSync(adasPath, "utf-8");
        fs.writeFileSync(adasPath, origAdas.replace("peak_mbps: 20.0", "peak_mbps: 400.0"));
        runGit(repoDir, ["add", "-A"]);
        runGit(repoDir, ["-c", "commit.gpgsign=false", "commit", "-m", "v1.1.0"], {
          GIT_COMMITTER_DATE: "2026-02-01T00:00:00Z",
          GIT_AUTHOR_DATE: "2026-02-01T00:00:00Z",
        });
        runGit(repoDir, ["tag", "-a", "v1.1.0", "-m", "v1.1.0"], {
          GIT_COMMITTER_DATE: "2026-02-01T00:00:00Z",
        });

        // Back to main for current revision (with a tag on HEAD that auto should skip)
        runGit(repoDir, ["checkout", "main"]);
        fs.writeFileSync(adasPath, origAdas.replace("peak_mbps: 20.0", "peak_mbps: 750.0"));
        runGit(repoDir, ["add", "-A"]);
        runGit(repoDir, ["-c", "commit.gpgsign=false", "commit", "-m", "v1.2.0"], {
          GIT_COMMITTER_DATE: "2026-03-01T00:00:00Z",
          GIT_AUTHOR_DATE: "2026-03-01T00:00:00Z",
        });
        runGit(repoDir, ["tag", "-a", "v1.2.0", "-m", "v1.2.0"], {
          GIT_COMMITTER_DATE: "2026-03-01T00:00:00Z",
        });

        // 1. Default compare=auto selects previous tags (v1.1.0, v1.0.0) newest-first and skips HEAD tag v1.2.0
        const runnerAuto = path.join(tmpDir, "runner-auto");
        fs.mkdirSync(runnerAuto, { recursive: true });
        const autoBuilt = runBashStep(
          buildSiteStep.run!,
          {
            RUNNER_TEMP: runnerAuto,
            ARCTION_CLI: cliBin,
            ARCTION_UI_BUNDLE: uiArchive,
            ARCTION_PROJECT_PATH: ".",
            ...compareEnv(workflow, "auto"),
          },
          repoDir,
        );
        expect(autoBuilt.status, autoBuilt.stderr).toBe(0);
        const autoSite = autoBuilt.outputs.site_dir;
        const autoManifest = JSON.parse(
          fs.readFileSync(path.join(autoSite, "comparisons/index.json"), "utf-8"),
        ) as { pairs: Array<{ base_ref: string; diff_path: string }> };
        expect(autoManifest.pairs.map((p) => p.base_ref)).toEqual(["v1.1.0", "v1.0.0"]);

        // 2. compare=none, compare="", and compare=" NONE " omit comparisons directory and model.comparisons completely
        for (const [label, compareValue] of [
          ["none", "none"],
          ["empty", ""],
          ["trimmed-none", " NONE "],
        ] as const) {
          const runnerDisabled = path.join(tmpDir, `runner-${label}`);
          fs.mkdirSync(runnerDisabled, { recursive: true });
          const disabledBuilt = runBashStep(
            buildSiteStep.run!,
            {
              RUNNER_TEMP: runnerDisabled,
              ARCTION_CLI: cliBin,
              ARCTION_UI_BUNDLE: uiArchive,
              ARCTION_PROJECT_PATH: ".",
              ...compareEnv(workflow, compareValue),
            },
            repoDir,
          );
          expect(disabledBuilt.status, disabledBuilt.stderr).toBe(0);
          expect(disabledBuilt.outputs.compare_count).toBe("0");
          expect(
            fs.existsSync(path.join(disabledBuilt.outputs.site_dir, "comparisons")),
          ).toBe(false);
          const disabledModel = JSON.parse(
            fs.readFileSync(path.join(disabledBuilt.outputs.site_dir, "model.json"), "utf-8"),
          ) as { comparisons?: unknown };
          expect(disabledModel.comparisons).toBeUndefined();
        }

        // 3. Explicit branch + tag list
        const runnerExplicit = path.join(tmpDir, "runner-explicit");
        fs.mkdirSync(runnerExplicit, { recursive: true });
        const explicitBuilt = runBashStep(
          buildSiteStep.run!,
          {
            RUNNER_TEMP: runnerExplicit,
            ARCTION_CLI: cliBin,
            ARCTION_UI_BUNDLE: uiArchive,
            ARCTION_PROJECT_PATH: ".",
            ...compareEnv(workflow, "release-v1.1, v1.0.0"),
          },
          repoDir,
        );
        expect(explicitBuilt.status, explicitBuilt.stderr).toBe(0);
        const explicitSite = explicitBuilt.outputs.site_dir;
        const explicitManifest = JSON.parse(
          fs.readFileSync(path.join(explicitSite, "comparisons/index.json"), "utf-8"),
        ) as { pairs: Array<{ base_ref: string }> };
        expect(explicitManifest.pairs.map((p) => p.base_ref)).toEqual(["release-v1.1", "v1.0.0"]);

        // Serve assembled site under sub-path and verify Version Comparison in Playwright
        await withSubPathPagesSite(
          explicitSite,
          "/fixture-repo",
          async (page, { outboundRequests, failedResponses, pageErrors }) => {
            await page.getByRole("tab", { name: "Version Comparison" }).click();
            const view = page.getByTestId("version-comparison-view");
            await view.waitFor({ state: "visible" });
            await page.getByTestId("comparison-budget-deltas").waitFor({ state: "visible" });
            expect(await view.textContent()).toContain("release-v1.1");
            await view.getByLabel("Comparison pair").selectOption("v1.0.0");
            await page.waitForFunction(() => {
              const el = document.querySelector('[data-testid="comparison-summary"]');
              return !!el && (el.textContent ?? "").includes("v1.0.0");
            });
            expect(failedResponses).toEqual([]);
            expect(outboundRequests).toEqual([]);
            expect(pageErrors).toEqual([]);
          },
        );
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
    60_000,
  );

  it.skipIf(!example3Dir)(
    "assembles multi-version comparisons via deploy-pages.yml against an explicit commit range from ee-arch-example3 (read-only) and renders in Pages",
    async () => {
      const repoDir = example3Dir!;
      const workflow = loadDeployPagesWorkflow();
      const buildSiteStep = getBuildStep(workflow, "build-site");

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arction-deploy-example3-"));

      try {
        const uiArchive = packagePagesUiArchive(tmpDir);

        const runnerTemp = path.join(tmpDir, "runner-example3");
        fs.mkdirSync(runnerTemp, { recursive: true });
        // Compare diagnostics and budget baselines with current TSN, plus v1. Exclude the TSN commit even after HEAD advances.
        const built = runBashStep(
          buildSiteStep.run!,
          {
            RUNNER_TEMP: runnerTemp,
            ARCTION_CLI: cliBin,
            ARCTION_UI_BUNDLE: uiArchive,
            ARCTION_PROJECT_PATH: ".",
            ...compareEnv(workflow, "5ccb288..7c2202c, 50fcaf9"),
          },
          repoDir,
        );
        expect(built.status, built.stderr).toBe(0);

        const siteDir = built.outputs.site_dir;
        const manifest = JSON.parse(
          fs.readFileSync(path.join(siteDir, "comparisons/index.json"), "utf-8"),
        ) as {
          pairs: Array<{
            id: string;
            base_ref: string;
            base_schema_version: number;
            head_schema_version: number;
            diff_path: string;
          }>;
        };
        expect(manifest.pairs.map((p) => p.base_ref)).toEqual(["7c2202c", "5ccb288", "50fcaf9"]);
        const crossSchemaPair = manifest.pairs.find((p) => p.base_ref === "50fcaf9");
        expect(crossSchemaPair?.base_schema_version).toBe(1);
        expect(crossSchemaPair?.head_schema_version).toBe(2);

        // Serve assembled site under sub-path and verify switching pairs in Playwright
        await withSubPathPagesSite(
          siteDir,
          "/ee-arch-example3",
          async (page, { requestedUrls, outboundRequests, failedResponses, pageErrors }) => {
            await page.getByRole("tab", { name: "Version Comparison" }).click();
            const view = page.getByTestId("version-comparison-view");
            await view.waitFor({ state: "visible" });
            await page.getByTestId("comparison-entity-changes").waitFor({ state: "visible" });

            // Pair 0 (7c2202c -> current): TSN additions
            expect(await view.textContent()).toContain("tsn_stream");

            // Pair 1 (5ccb288 -> current): Reprogramming Budget additions/deltas
            await view.getByLabel("Comparison pair").selectOption("5ccb288");
            await page.waitForFunction(() => {
              const el = document.querySelector('[data-testid="comparison-budget-deltas"]');
              return !!el && (el.textContent ?? "").includes("Reprogramming Budget");
            });

            // Pair 2 (50fcaf9 -> current): Cross-schema v1 -> v2
            await view.getByLabel("Comparison pair").selectOption("50fcaf9");
            await page.waitForFunction(() => {
              const el = document.querySelector('[data-testid="comparison-summary"]');
              return !!el && (el.textContent ?? "").includes("Schema v1 → v2");
            });

            expect(requestedUrls.some((u) => u.endsWith(".wasm"))).toBe(false);
            expect(failedResponses).toEqual([]);
            expect(outboundRequests).toEqual([]);
            expect(pageErrors).toEqual([]);
          },
        );
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
    60_000,
  );
});
