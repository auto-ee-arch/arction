import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildCli,
  example3Dir,
  zonalVehicle,
  stageReleaseFixture,
  workspaceRoot,
} from "./helpers";
import {
  loadWorkflowYaml,
  runBashStep,
  type WorkflowDoc,
} from "./workflowHelpers";

interface WorkflowStepTarget {
  workflowPath: string;
  jobId: string;
  stepId: string;
}

const VERSION_RESOLVE_TARGETS: readonly WorkflowStepTarget[] = [
  {
    workflowPath: ".github/workflows/pr-review.yml",
    jobId: "review",
    stepId: "resolve-artifact",
  },
  {
    workflowPath: ".github/workflows/deploy-pages.yml",
    jobId: "build",
    stepId: "resolve-artifacts",
  },
];

interface ReusableWorkflowDoc extends WorkflowDoc {
  on?: {
    push?: {
      branches?: string[];
      tags?: string[];
    };
    workflow_dispatch?: unknown;
    workflow_call?: {
      inputs?: Record<string, { default?: unknown; description?: string }>;
    };
  };
}

function loadWorkflow(filePath: string): ReusableWorkflowDoc {
  return loadWorkflowYaml<ReusableWorkflowDoc>(filePath);
}

function runCommonNormalize(rawVersion: string): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync(
    "bash",
    [
      "-euo",
      "pipefail",
      "-c",
      'source scripts/release/common.sh && normalize_release_version "$RAW_VERSION"',
    ],
    {
      cwd: workspaceRoot,
      env: { ...process.env, RAW_VERSION: rawVersion },
      encoding: "utf-8",
    },
  );
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

function runWorkflowResolveVersion(
  target: WorkflowStepTarget,
  rawVersion: string,
): { status: number | null; version?: string; stderr: string } {
  const workflow = loadWorkflow(target.workflowPath);
  const step = workflow.jobs?.[target.jobId]?.steps?.find((s) => s.id === target.stepId);
  expect(step?.run, `missing step '${target.stepId}' in ${target.workflowPath}`).toBeDefined();

  const res = runBashStep(step!.run!, {
    ARCTION_VERSION: rawVersion,
    ARCTION_RELEASE_BASE_URL: "https://github.com/auto-ee-arch/arction/releases/download",
    ARCTION_TARGET_OS: "linux",
    ARCTION_TARGET_ARCH: "x86_64",
  });
  return { status: res.status, version: res.outputs.version, stderr: res.stderr };
}

describe("release.yml least-privilege permissions and injection-safe shell steps", () => {
  it("enforces contents: read at top level, contents: write only on publish-release, and passes all expressions to run steps via env", () => {
    const workflow = loadWorkflow(".github/workflows/release.yml");

    expect(workflow.permissions).toEqual({ contents: "read" });

    const jobs = workflow.jobs ?? {};
    expect(Object.keys(jobs)).toEqual(
      expect.arrayContaining(["build-cli", "build-pages-ui", "build-desktop", "publish-release"]),
    );

    for (const [jobId, job] of Object.entries(jobs)) {
      if (jobId === "publish-release") {
        expect(job.permissions).toEqual({ contents: "write" });
      } else if (job.permissions !== undefined) {
        expect(job.permissions, `job '${jobId}' must not grant write permissions`).toEqual({
          contents: "read",
        });
      }

      for (const step of job.steps ?? []) {
        if (!step.run) continue;
        expect(
          step.run,
          `step '${step.name ?? step.id ?? "<unnamed>"}' in job '${jobId}' must pass workflow expressions via env: instead of interpolating \${{ ... }} directly in bash`,
        ).not.toMatch(/\$\{\{/);
      }
    }

    const desktopBuildStep = jobs["build-desktop"]?.steps?.find((s) =>
      s.run?.includes("tauri build"),
    );
    expect(desktopBuildStep?.run).toBeDefined();
    const runScript = desktopBuildStep!.run!;
    const licenseCheckIdx = runScript.indexOf("require_desktop_license_bundle");
    const tauriBuildIdx = runScript.indexOf("tauri build");
    expect(licenseCheckIdx, "build-desktop must validate license bundle before tauri build").toBeGreaterThanOrEqual(0);
    expect(licenseCheckIdx).toBeLessThan(tauriBuildIdx);
  });

  it("triggers artifact builds on main branch pushes without publishing a GitHub Release and resolves versions identically across build jobs", () => {
    const workflow = loadWorkflow(".github/workflows/release.yml");

    expect(workflow.on?.push?.branches).toContain("main");
    expect(workflow.on?.push?.tags).toContain("v*");

    const publishStep = workflow.jobs?.["publish-release"]?.steps?.find(
      (s) => s.name === "Publish GitHub Release",
    );
    expect(publishStep?.if).toBe("github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v')");

    const scenarios: Array<{
      label: string;
      env: Record<string, string>;
      expectedVersion: string;
    }> = [
      {
        label: "main branch push",
        env: {
          INPUT_VERSION: "",
          RELEASE_REF_NAME: "main",
          RELEASE_REF_TYPE: "branch",
          RELEASE_SHA: "abcdef1234567890abcdef1234567890abcdef12",
        },
        expectedVersion: "main-abcdef1",
      },
      {
        label: "release tag push",
        env: {
          INPUT_VERSION: "",
          RELEASE_REF_NAME: "v1.2.3",
          RELEASE_REF_TYPE: "tag",
          RELEASE_SHA: "abcdef1234567890abcdef1234567890abcdef12",
        },
        expectedVersion: "v1.2.3",
      },
      {
        label: "manual workflow_dispatch on main",
        env: {
          INPUT_VERSION: "1.4.0",
          RELEASE_REF_NAME: "main",
          RELEASE_REF_TYPE: "branch",
          RELEASE_SHA: "abcdef1234567890abcdef1234567890abcdef12",
        },
        expectedVersion: "v1.4.0",
      },
    ];

    for (const jobId of ["build-cli", "build-pages-ui", "build-desktop"]) {
      const step = workflow.jobs?.[jobId]?.steps?.find((s) => s.id === "version");
      expect(step?.run, `missing 'version' step in ${jobId}`).toBeDefined();

      for (const scenario of scenarios) {
        const res = runBashStep(step!.run!, scenario.env);
        expect(res.status, `${jobId} failed for ${scenario.label}: ${res.stderr}`).toBe(0);
        expect(res.outputs.version, `${jobId} mismatch for ${scenario.label}`).toBe(
          scenario.expectedVersion,
        );
      }

      const badSha = runBashStep(step!.run!, {
        INPUT_VERSION: "",
        RELEASE_REF_NAME: "main",
        RELEASE_REF_TYPE: "branch",
        RELEASE_SHA: "",
      });
      expect(badSha.status, `${jobId} should reject branch push with empty SHA`).not.toBe(0);
    }
  });
});

describe("release version allowlist and normalization parity", () => {
  const validCases: Array<[string, string]> = [
    ["v0.4.0", "v0.4.0"],
    ["0.4.0", "v0.4.0"],
    ["  v0.4.0  ", "v0.4.0"],
    ["v0.4.0\r", "v0.4.0"],
    ["1.2", "v1.2"],
    ["v1.2", "v1.2"],
    ["1.2.3-rc.1", "v1.2.3-rc.1"],
    ["1.2.3+build.7", "v1.2.3+build.7"],
    ["1.2-rc.1", "v1.2-rc.1"],
    ["vnext", "vnext"],
  ];

  const rejectedCases: string[] = [
    "",
    "   ",
    "latest",
    "LATEST",
    " Latest ",
    "v0.4.0;id",
    "$(id)",
    "`id`",
    "v0.4.0|cat",
    "v0.4.0&whoami",
    "v0.4.0'quoted'",
    'v0.4.0"quoted"',
    "v0.4.0\nINJECTED=1",
    "v0.4.0\rINJECTED=1",
    "v0.4.0 extra",
    "v0.4.0é",
    "../v0.4.0",
    "v0.4.0/sub",
    "-v0.4.0",
    "v0..4.0",
  ];

  it("normalizes valid release tags identically across common.sh, pr-review.yml, and deploy-pages.yml", () => {
    for (const [raw, expected] of validCases) {
      const common = runCommonNormalize(raw);
      expect(common.status, `common.sh failed for '${raw}': ${common.stderr}`).toBe(0);
      expect(common.stdout).toBe(expected);

      for (const target of VERSION_RESOLVE_TARGETS) {
        const res = runWorkflowResolveVersion(target, raw);
        expect(res.status, `${target.workflowPath} failed for '${raw}': ${res.stderr}`).toBe(0);
        expect(res.version).toBe(expected);
      }
    }
  });

  it("rejects empty, unpinned latest, non-ASCII, path-traversal, whitespace, and shell metacharacter tags across all three entrypoints", () => {
    for (const badTag of rejectedCases) {
      const common = runCommonNormalize(badTag);
      expect(common.status, `common.sh should reject '${badTag}'`).not.toBe(0);

      for (const target of VERSION_RESOLVE_TARGETS) {
        const res = runWorkflowResolveVersion(target, badTag);
        expect(res.status, `${target.workflowPath} should reject '${badTag}'`).not.toBe(0);
      }
    }
  });
});

describe("license packaging and desktop bundle configuration", () => {
  it("bundles LICENSE, COMMERCIAL_LICENSE.md, and macOS icon.icns in desktop tauri.conf.json", () => {
    const tauriDir = path.join(workspaceRoot, "apps/desktop/src-tauri");
    const conf = JSON.parse(
      fs.readFileSync(path.join(tauriDir, "tauri.conf.json"), "utf-8"),
    ) as {
      bundle?: {
        licenseFile?: string;
        resources?: Record<string, string> | string[];
        icon?: string[];
      };
    };

    const bundle = conf.bundle ?? {};
    expect(bundle.licenseFile).toBeTruthy();
    const resolvedLicenseFile = path.resolve(tauriDir, bundle.licenseFile!);
    expect(fs.existsSync(resolvedLicenseFile), `missing licenseFile at ${resolvedLicenseFile}`).toBe(true);
    expect(path.basename(resolvedLicenseFile)).toBe("LICENSE");

    expect(bundle.resources && !Array.isArray(bundle.resources)).toBe(true);
    const resourceMap = bundle.resources as Record<string, string>;
    const entries = Object.entries(resourceMap);
    for (const doc of ["LICENSE", "COMMERCIAL_LICENSE.md"]) {
      const match = entries.find(([, dst]) => dst === doc);
      expect(match, `bundle.resources must map ${doc}`).toBeDefined();
      const resolvedSrc = path.resolve(tauriDir, match![0]);
      expect(fs.existsSync(resolvedSrc), `missing bundled resource source ${resolvedSrc}`).toBe(true);
      expect(fs.statSync(resolvedSrc).size).toBeGreaterThan(0);
    }

    expect(bundle.icon).toContain("../icons/icon.icns");
    const icnsPath = path.resolve(tauriDir, "../icons/icon.icns");
    expect(fs.existsSync(icnsPath), `missing macOS icon at ${icnsPath}`).toBe(true);
    const icnsBytes = fs.readFileSync(icnsPath);
    expect(icnsBytes.subarray(0, 4).toString("ascii")).toBe("icns");
    expect(icnsBytes.length).toBeGreaterThan(1024);
  });

  it("embeds LICENSE and COMMERCIAL_LICENSE.md into CLI tar.gz/zip and Pages UI tar.gz archives", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arction-license-artifacts-"));
    try {
      const distDir = path.join(tmpDir, "dist");
      const fakeLinuxBin = path.join(tmpDir, "arction-cli");
      const fakeWinBin = path.join(tmpDir, "arction-cli.exe");
      const fakePagesDist = path.join(tmpDir, "pages-dist");
      fs.writeFileSync(fakeLinuxBin, "#!/usr/bin/env bash\necho ok\n", { mode: 0o755 });
      fs.writeFileSync(fakeWinBin, "stub");
      fs.mkdirSync(fakePagesDist, { recursive: true });
      fs.writeFileSync(path.join(fakePagesDist, "index.html"), "<!doctype html><html></html>");

      const packInvocations: string[][] = [
        [
          "scripts/release/package-cli.sh",
          "--version", "v0.4.0",
          "--os", "linux",
          "--arch", "x86_64",
          "--binary", fakeLinuxBin,
          "--out-dir", distDir,
        ],
        [
          "scripts/release/package-cli.sh",
          "--version", "v0.4.0",
          "--os", "windows",
          "--arch", "x86_64",
          "--binary", fakeWinBin,
          "--out-dir", distDir,
        ],
        [
          "scripts/release/package-pages-ui.sh",
          "--version", "v0.4.0",
          "--dist-dir", fakePagesDist,
          "--out-dir", distDir,
        ],
      ];
      for (const args of packInvocations) {
        execFileSync("bash", args, { cwd: workspaceRoot });
      }

      const expectedDocs = ["LICENSE", "COMMERCIAL_LICENSE.md"].map((doc) => ({
        doc,
        content: fs.readFileSync(path.join(workspaceRoot, doc), "utf-8"),
      }));

      const archives: Array<{ name: string; format: "tar" | "zip" }> = [
        { name: "arction-cli-v0.4.0-linux-x86_64.tar.gz", format: "tar" },
        { name: "arction-cli-v0.4.0-windows-x86_64.zip", format: "zip" },
        { name: "arction-pages-ui-v0.4.0.tar.gz", format: "tar" },
      ];
      for (const [idx, archive] of archives.entries()) {
        const extractDir = path.join(tmpDir, `extract-${idx}`);
        fs.mkdirSync(extractDir, { recursive: true });
        const archivePath = path.join(distDir, archive.name);
        if (archive.format === "tar") {
          execFileSync("tar", ["-xzf", archivePath, "-C", extractDir]);
        } else {
          execFileSync("unzip", ["-q", archivePath, "-d", extractDir]);
        }
        for (const { doc, content } of expectedDocs) {
          expect(fs.readFileSync(path.join(extractDir, doc), "utf-8")).toBe(content);
        }
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("fails fast in package-cli.sh, package-pages-ui.sh, and package-desktop.sh when LICENSE or COMMERCIAL_LICENSE.md is missing", () => {
    for (const missingFile of ["LICENSE", "COMMERCIAL_LICENSE.md"]) {
      const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "arction-missing-license-"));
      try {
        stageReleaseFixture(tmpRepo, { omitFiles: [missingFile] });

        const fakeBin = path.join(tmpRepo, "arction-cli");
        fs.writeFileSync(fakeBin, "#!/usr/bin/env bash\necho ok\n", { mode: 0o755 });
        const fakePages = path.join(tmpRepo, "pages-dist");
        fs.mkdirSync(fakePages, { recursive: true });
        fs.writeFileSync(path.join(fakePages, "index.html"), "<html></html>");
        const fakeBundle = path.join(tmpRepo, "bundle");
        fs.mkdirSync(path.join(fakeBundle, "appimage"), { recursive: true });
        fs.mkdirSync(path.join(fakeBundle, "deb"), { recursive: true });
        fs.writeFileSync(path.join(fakeBundle, "appimage", "Arction.AppImage"), "appimage");
        fs.writeFileSync(path.join(fakeBundle, "deb", "Arction.deb"), "deb");
        const outDir = path.join(tmpRepo, "dist");

        const checks: Array<{ label: string; args: string[] }> = [
          {
            label: "package-cli.sh",
            args: [
              "scripts/release/package-cli.sh",
              "--version", "v0.4.0",
              "--os", "linux",
              "--arch", "x86_64",
              "--binary", fakeBin,
              "--out-dir", outDir,
            ],
          },
          {
            label: "package-pages-ui.sh",
            args: [
              "scripts/release/package-pages-ui.sh",
              "--version", "v0.4.0",
              "--dist-dir", fakePages,
              "--out-dir", outDir,
            ],
          },
          {
            label: "package-desktop.sh",
            args: [
              "scripts/release/package-desktop.sh",
              "--version", "v0.4.0",
              "--os", "linux",
              "--arch", "x86_64",
              "--bundle-dir", fakeBundle,
              "--out-dir", outDir,
            ],
          },
        ];

        for (const check of checks) {
          const res = spawnSync("bash", check.args, { cwd: tmpRepo, encoding: "utf-8" });
          expect(res.status, `${check.label} must fail when ${missingFile} is missing`).not.toBe(0);
          expect(res.stderr).toContain(missingFile);
        }
      } finally {
        fs.rmSync(tmpRepo, { recursive: true, force: true });
      }
    }
  });

  it("validates desktop tauri.conf.json structurally in package-desktop.sh (accepting array resources, rejecting stripped configs)", () => {
    const runDesktopPackage = (
      mutateConf: (confPath: string) => void,
    ): { status: number | null; stderr: string } => {
      const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "arction-desktop-conf-"));
      try {
        stageReleaseFixture(tmpRepo);
        mutateConf(path.join(tmpRepo, "apps/desktop/src-tauri/tauri.conf.json"));
        const fakeBundle = path.join(tmpRepo, "bundle");
        fs.mkdirSync(path.join(fakeBundle, "appimage"), { recursive: true });
        fs.mkdirSync(path.join(fakeBundle, "deb"), { recursive: true });
        fs.writeFileSync(path.join(fakeBundle, "appimage", "Arction.AppImage"), "appimage");
        fs.writeFileSync(path.join(fakeBundle, "deb", "Arction.deb"), "deb");
        const res = spawnSync(
          "bash",
          [
            "scripts/release/package-desktop.sh",
            "--version", "v0.4.0",
            "--os", "linux",
            "--arch", "x86_64",
            "--bundle-dir", fakeBundle,
            "--out-dir", path.join(tmpRepo, "dist"),
          ],
          { cwd: tmpRepo, encoding: "utf-8" },
        );
        return { status: res.status, stderr: res.stderr };
      } finally {
        fs.rmSync(tmpRepo, { recursive: true, force: true });
      }
    };

    // Missing tauri.conf.json fails fast
    const missingConf = runDesktopPackage((confPath) => fs.rmSync(confPath));
    expect(missingConf.status).not.toBe(0);
    expect(missingConf.stderr).toContain("tauri.conf.json");

    // Stripping COMMERCIAL_LICENSE.md from bundle.resources fails even if mentioned in an unrelated field
    const strippedResources = runDesktopPackage((confPath) => {
      const conf = JSON.parse(fs.readFileSync(confPath, "utf-8")) as {
        productName: string;
        bundle: Record<string, unknown>;
      };
      conf.productName = "LICENSE COMMERCIAL_LICENSE.md";
      conf.bundle.resources = { "../../../LICENSE": "LICENSE" };
      fs.writeFileSync(confPath, JSON.stringify(conf, null, 2));
    });
    expect(strippedResources.status).not.toBe(0);
    expect(strippedResources.stderr).toContain("COMMERCIAL_LICENSE.md");

    // Missing bundle.licenseFile fails fast
    const missingLicenseFile = runDesktopPackage((confPath) => {
      const conf = JSON.parse(fs.readFileSync(confPath, "utf-8")) as {
        bundle: Record<string, unknown>;
      };
      delete conf.bundle.licenseFile;
      fs.writeFileSync(confPath, JSON.stringify(conf, null, 2));
    });
    expect(missingLicenseFile.status).not.toBe(0);
    expect(missingLicenseFile.stderr).toContain("licenseFile");

    // Valid Tauri array-form bundle.resources passes
    const arrayResources = runDesktopPackage((confPath) => {
      const conf = JSON.parse(fs.readFileSync(confPath, "utf-8")) as {
        bundle: Record<string, unknown>;
      };
      conf.bundle.resources = ["../../../LICENSE", "../../../COMMERCIAL_LICENSE.md"];
      fs.writeFileSync(confPath, JSON.stringify(conf, null, 2));
    });
    expect(arrayResources.status, arrayResources.stderr).toBe(0);
  });
});

describe("cross-workflow pinned version alignment and README hygiene", () => {
  const getCanonicalReleaseVersion = (): string => {
    const deployPages = loadWorkflow(".github/workflows/deploy-pages.yml");
    return String(deployPages.on?.workflow_call?.inputs?.version?.default ?? "");
  };

  const assertAllWorkflowRefsMatch = (
    content: string,
    canonicalVersion: string,
    sourceLabel: string,
  ) => {
    const matches = Array.from(
      content.matchAll(/auto-ee-arch\/arction\/\.github\/workflows\/(pr-review|deploy-pages)\.yml@(v[^\s`")]+)/g),
    );
    expect(matches.length, `expected workflow refs in ${sourceLabel}`).toBeGreaterThanOrEqual(2);
    for (const match of matches) {
      expect(match[2], `stale workflow ref '${match[0]}' in ${sourceLabel}`).toBe(canonicalVersion);
    }
  };

  it("aligns default and documented pinned release versions across reusable workflows and README", () => {
    const prReview = loadWorkflow(".github/workflows/pr-review.yml");
    const canonicalVersion = getCanonicalReleaseVersion();
    expect(canonicalVersion).toBe("v2.7.0");
    expect(canonicalVersion).toMatch(/^v[0-9]+\.[0-9]+\.[0-9]+$/);
    expect(prReview.on?.workflow_call?.inputs?.version?.default).toBe(canonicalVersion);

    const readme = fs.readFileSync(path.join(workspaceRoot, "README.md"), "utf-8");
    assertAllWorkflowRefsMatch(readme, canonicalVersion, "arction/README.md");
    expect(readme).toContain(`arction-pages-ui-${canonicalVersion}.tar.gz`);
  });

  it("aligns Rust, frontend and Tauri versions with the reusable workflow release", () => {
    const version = getCanonicalReleaseVersion().slice(1);
    for (const manifest of ["Cargo.toml", "apps/desktop/src-tauri/Cargo.toml"]) {
      const metadata = execFileSync("cargo", [
        "metadata", "--no-deps", "--format-version", "1", "--manifest-path", manifest,
      ], { cwd: workspaceRoot, encoding: "utf8" });
      for (const pkg of JSON.parse(metadata).packages) {
        expect(pkg.version, pkg.name).toBe(version);
      }
    }
    for (const file of [
      "package.json",
      "packages/ui/package.json",
      "apps/pages/package.json",
      "apps/desktop/package.json",
      "apps/desktop/src-tauri/tauri.conf.json",
    ]) {
      const config = JSON.parse(fs.readFileSync(path.join(workspaceRoot, file), "utf8"));
      expect(config.version, file).toBe(version);
    }
  });

  it("aligns fixture workflow refs and JSON Schemas with canonical release version", () => {
    const canonicalVersion = getCanonicalReleaseVersion();

    const examplePr = loadWorkflow(path.join(zonalVehicle, ".github/workflows/pr-review.yml"));
    const examplePages = loadWorkflow(path.join(zonalVehicle, ".github/workflows/deploy-pages.yml"));

    expect(examplePr.jobs?.["arction-review"]?.uses).toBe(
      `auto-ee-arch/arction/.github/workflows/pr-review.yml@${canonicalVersion}`,
    );
    expect(examplePr.jobs?.["arction-review"]?.with?.version).toBe(canonicalVersion);

    expect(examplePages.jobs?.["arction-pages"]?.uses).toBe(
      `auto-ee-arch/arction/.github/workflows/deploy-pages.yml@${canonicalVersion}`,
    );
    expect(examplePages.jobs?.["arction-pages"]?.with?.version).toBe(canonicalVersion);

    const exampleReadme = fs.readFileSync(path.join(zonalVehicle, "README.md"), "utf-8");
    assertAllWorkflowRefsMatch(exampleReadme, canonicalVersion, "zonal-vehicle/README.md");

    const bin = buildCli();
    const schemaCheck = spawnSync(
      bin,
      ["export-schema", "--out-dir", path.join(zonalVehicle, ".arction/schemas"), "--check"],
      { cwd: workspaceRoot, encoding: "utf-8" },
    );
    expect(schemaCheck.status, schemaCheck.stderr).toBe(0);
  });

  it.skipIf(!example3Dir)("keeps example3 schemas aligned with the CLI", () => {
    const schemas = path.join(example3Dir!, ".arction/schemas");
    const result = spawnSync(buildCli(), ["export-schema", "--check", "--out-dir", schemas], {
      cwd: workspaceRoot,
      encoding: "utf-8",
    });
    expect(result.status, result.stderr).toBe(0);
  });

  it("validates missing flag values before shift 2 across all release scripts", () => {
    const invocations: Array<[string, string[]]> = [
      ["package-cli.sh --version", ["scripts/release/package-cli.sh", "--version"]],
      ["package-cli.sh --out-dir", ["scripts/release/package-cli.sh", "--version", "v0.4.0", "--out-dir"]],
      ["package-desktop.sh --bundle-dir", ["scripts/release/package-desktop.sh", "--bundle-dir"]],
      ["package-pages-ui.sh --dist-dir", ["scripts/release/package-pages-ui.sh", "--dist-dir"]],
      ["generate-checksums.sh --dir", ["scripts/release/generate-checksums.sh", "--dir"]],
      ["generate-checksums.sh --prefix", ["scripts/release/generate-checksums.sh", "--prefix"]],
    ];

    for (const [label, args] of invocations) {
      const res = spawnSync("bash", args, { cwd: workspaceRoot, encoding: "utf-8" });
      expect(res.status, `${label} should exit 2 with usage`).toBe(2);
      expect(res.stderr, `${label} should report missing value`).toMatch(/missing value/i);
      expect(res.stderr, `${label} should print usage`).toContain("Usage:");
    }
  });

  it("passes Windows paths to PowerShell Compress-Archive via env vars and -LiteralPath in package-cli.sh", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arction-ps-cli-"));
    try {
      const fakeBinDir = path.join(tmpDir, "fake-bin");
      fs.mkdirSync(fakeBinDir, { recursive: true });
      for (const tool of ["bash", "dirname", "tr", "mkdir", "mktemp", "cp", "rm"]) {
        const resolved = execFileSync("which", [tool], { encoding: "utf-8" }).trim();
        fs.symlinkSync(resolved, path.join(fakeBinDir, tool));
      }

      const psLog = path.join(tmpDir, "compress-ps.log");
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
  printf 'STAGE=%s\\n' "\${ARCTION_PS_STAGE:-}"
  printf 'ARCHIVE=%s\\n' "\${ARCTION_PS_ARCHIVE:-}"
} > "${psLog}"
`,
        { mode: 0o755 },
      );

      const fakeExe = path.join(tmpDir, "arction-cli.exe");
      fs.writeFileSync(fakeExe, "stub-exe");
      const outDir = path.join(tmpDir, "out's-[dir]");
      const res = spawnSync(
        "bash",
        [
          "scripts/release/package-cli.sh",
          "--version", "v0.4.0",
          "--os", "windows",
          "--arch", "x86_64",
          "--binary", fakeExe,
          "--out-dir", outDir,
        ],
        {
          cwd: workspaceRoot,
          env: { ...process.env, PATH: fakeBinDir },
          encoding: "utf-8",
        },
      );
      expect(res.status, res.stderr).toBe(0);
      const log = fs.readFileSync(psLog, "utf-8");
      const cmdLine = log.split("\n").find((l) => l.startsWith("CMD=")) ?? "";
      expect(cmdLine).toContain("Compress-Archive");
      expect(cmdLine).toContain("-LiteralPath");
      expect(cmdLine).toContain("$env:ARCTION_PS_STAGE");
      expect(cmdLine).toContain("$env:ARCTION_PS_ARCHIVE");
      expect(cmdLine).not.toContain("out's-[dir]");
      expect(log).toContain("ARCHIVE=C:\\win");
      expect(log).toContain("out's-[dir]");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("avoids GLOSSARY _Avoid_ term 'pins' for CommunicationPort and checks the documented Docker verification commands", () => {
    const readme = fs.readFileSync(path.join(workspaceRoot, "README.md"), "utf-8");
    expect(readme).not.toMatch(/\bpins\b/i);

    const dockerBlockMatch = readme.match(
      /```bash\s*\ndocker compose build dev\n([\s\S]*?)```/,
    );
    expect(dockerBlockMatch, "missing Docker verification snippet in README.md").toBeTruthy();
    const dockerSnippet = dockerBlockMatch![1];
    for (const requiredCmd of [
      "cargo test --workspace",
      "cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml",
      "pnpm install",
      "pnpm typecheck",
      "pnpm lint",
      "pnpm test",
      "pnpm build",
      "pnpm test:e2e",
    ]) {
      expect(
        dockerSnippet,
        `README Docker snippet must include '${requiredCmd}'`,
      ).toContain(requiredCmd);
    }
  });
});
