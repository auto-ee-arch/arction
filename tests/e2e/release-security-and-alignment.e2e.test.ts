import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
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
  permissions?: Record<string, string>;
  steps?: WorkflowStep[];
}

interface WorkflowDoc {
  permissions?: Record<string, string>;
  jobs?: Record<string, WorkflowJob>;
}

interface ReusableWorkflowDoc extends WorkflowDoc {
  on?: {
    workflow_call?: {
      inputs?: Record<string, { default?: unknown; description?: string }>;
    };
  };
}

function loadWorkflow(relativePath: string): ReusableWorkflowDoc {
  const workflowPath = path.join(workspaceRoot, relativePath);
  return parseYaml(fs.readFileSync(workflowPath, "utf-8")) as ReusableWorkflowDoc;
}

function parseGithubOutputs(outputFile: string): Record<string, string> {
  if (!fs.existsSync(outputFile)) return {};
  const outputs: Record<string, string> = {};
  for (const line of fs.readFileSync(outputFile, "utf-8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    const eq = line.indexOf("=");
    if (eq > 0) outputs[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return outputs;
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
  workflowPath: string,
  jobId: string,
  stepId: string,
  rawVersion: string,
): { status: number | null; version?: string; stderr: string } {
  const workflow = loadWorkflow(workflowPath);
  const step = workflow.jobs?.[jobId]?.steps?.find((s) => s.id === stepId);
  expect(step?.run, `missing step '${stepId}' in ${workflowPath}`).toBeDefined();

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arction-ver-parity-"));
  const outputFile = path.join(tmpDir, "github_output");
  fs.writeFileSync(outputFile, "");
  try {
    const res = spawnSync("bash", ["-euo", "pipefail", "-c", step!.run!], {
      cwd: workspaceRoot,
      env: {
        ...process.env,
        GITHUB_OUTPUT: outputFile,
        ARCTION_VERSION: rawVersion,
        ARCTION_RELEASE_BASE_URL: "https://github.com/auto-ee-arch/arction/releases/download",
        ARCTION_TARGET_OS: "linux",
        ARCTION_TARGET_ARCH: "x86_64",
      },
      encoding: "utf-8",
    });
    const outputs = parseGithubOutputs(outputFile);
    return { status: res.status, version: outputs.version, stderr: res.stderr };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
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
  });
});

describe("release version allowlist and normalization parity", () => {
  const validCases: Array<[string, string]> = [
    ["v0.4.0", "v0.4.0"],
    ["0.4.0", "v0.4.0"],
    ["  v0.4.0  ", "v0.4.0"],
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
    "v0.4.0 extra",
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

      const prReview = runWorkflowResolveVersion(
        ".github/workflows/pr-review.yml",
        "review",
        "resolve-artifact",
        raw,
      );
      expect(prReview.status, `pr-review.yml failed for '${raw}': ${prReview.stderr}`).toBe(0);
      expect(prReview.version).toBe(expected);

      const deployPages = runWorkflowResolveVersion(
        ".github/workflows/deploy-pages.yml",
        "build",
        "resolve-artifacts",
        raw,
      );
      expect(deployPages.status, `deploy-pages.yml failed for '${raw}': ${deployPages.stderr}`).toBe(0);
      expect(deployPages.version).toBe(expected);
    }
  });

  it("rejects empty, unpinned latest, path-traversal, whitespace, and shell metacharacter tags across all three entrypoints", () => {
    for (const badTag of rejectedCases) {
      const common = runCommonNormalize(badTag);
      expect(common.status, `common.sh should reject '${badTag}'`).not.toBe(0);

      const prReview = runWorkflowResolveVersion(
        ".github/workflows/pr-review.yml",
        "review",
        "resolve-artifact",
        badTag,
      );
      expect(prReview.status, `pr-review.yml should reject '${badTag}'`).not.toBe(0);

      const deployPages = runWorkflowResolveVersion(
        ".github/workflows/deploy-pages.yml",
        "build",
        "resolve-artifacts",
        badTag,
      );
      expect(deployPages.status, `deploy-pages.yml should reject '${badTag}'`).not.toBe(0);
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
    const licenseEntry = entries.find(([, dst]) => dst === "LICENSE");
    const commercialEntry = entries.find(([, dst]) => dst === "COMMERCIAL_LICENSE.md");
    expect(licenseEntry, "bundle.resources must map LICENSE").toBeDefined();
    expect(commercialEntry, "bundle.resources must map COMMERCIAL_LICENSE.md").toBeDefined();

    for (const [src] of [licenseEntry!, commercialEntry!]) {
      const resolvedSrc = path.resolve(tauriDir, src);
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

      execFileSync(
        "bash",
        [
          "scripts/release/package-cli.sh",
          "--version",
          "v0.4.0",
          "--os",
          "linux",
          "--arch",
          "x86_64",
          "--binary",
          fakeLinuxBin,
          "--out-dir",
          distDir,
        ],
        { cwd: workspaceRoot },
      );
      execFileSync(
        "bash",
        [
          "scripts/release/package-cli.sh",
          "--version",
          "v0.4.0",
          "--os",
          "windows",
          "--arch",
          "x86_64",
          "--binary",
          fakeWinBin,
          "--out-dir",
          distDir,
        ],
        { cwd: workspaceRoot },
      );
      execFileSync(
        "bash",
        [
          "scripts/release/package-pages-ui.sh",
          "--version",
          "v0.4.0",
          "--dist-dir",
          fakePagesDist,
          "--out-dir",
          distDir,
        ],
        { cwd: workspaceRoot },
      );

      const expectedLicense = fs.readFileSync(path.join(workspaceRoot, "LICENSE"), "utf-8");
      const expectedCommercial = fs.readFileSync(
        path.join(workspaceRoot, "COMMERCIAL_LICENSE.md"),
        "utf-8",
      );

      const linuxExtract = path.join(tmpDir, "extract-cli-linux");
      fs.mkdirSync(linuxExtract, { recursive: true });
      execFileSync("tar", [
        "-xzf",
        path.join(distDir, "arction-cli-v0.4.0-linux-x86_64.tar.gz"),
        "-C",
        linuxExtract,
      ]);
      expect(fs.readFileSync(path.join(linuxExtract, "LICENSE"), "utf-8")).toBe(expectedLicense);
      expect(fs.readFileSync(path.join(linuxExtract, "COMMERCIAL_LICENSE.md"), "utf-8")).toBe(
        expectedCommercial,
      );

      const winExtract = path.join(tmpDir, "extract-cli-win");
      fs.mkdirSync(winExtract, { recursive: true });
      execFileSync("unzip", [
        "-q",
        path.join(distDir, "arction-cli-v0.4.0-windows-x86_64.zip"),
        "-d",
        winExtract,
      ]);
      expect(fs.readFileSync(path.join(winExtract, "LICENSE"), "utf-8")).toBe(expectedLicense);
      expect(fs.readFileSync(path.join(winExtract, "COMMERCIAL_LICENSE.md"), "utf-8")).toBe(
        expectedCommercial,
      );

      const pagesExtract = path.join(tmpDir, "extract-pages");
      fs.mkdirSync(pagesExtract, { recursive: true });
      execFileSync("tar", [
        "-xzf",
        path.join(distDir, "arction-pages-ui-v0.4.0.tar.gz"),
        "-C",
        pagesExtract,
      ]);
      expect(fs.readFileSync(path.join(pagesExtract, "LICENSE"), "utf-8")).toBe(expectedLicense);
      expect(fs.readFileSync(path.join(pagesExtract, "COMMERCIAL_LICENSE.md"), "utf-8")).toBe(
        expectedCommercial,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("fails fast in package-cli.sh, package-pages-ui.sh, and package-desktop.sh when LICENSE or COMMERCIAL_LICENSE.md is missing", () => {
    for (const missingFile of ["LICENSE", "COMMERCIAL_LICENSE.md"]) {
      const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "arction-missing-license-"));
      try {
        fs.cpSync(
          path.join(workspaceRoot, "scripts/release"),
          path.join(tmpRepo, "scripts/release"),
          { recursive: true },
        );
        fs.mkdirSync(path.join(tmpRepo, "apps/desktop/src-tauri"), { recursive: true });
        fs.copyFileSync(
          path.join(workspaceRoot, "apps/desktop/src-tauri/tauri.conf.json"),
          path.join(tmpRepo, "apps/desktop/src-tauri/tauri.conf.json"),
        );

        for (const doc of ["LICENSE", "COMMERCIAL_LICENSE.md"]) {
          if (doc !== missingFile) {
            fs.copyFileSync(path.join(workspaceRoot, doc), path.join(tmpRepo, doc));
          }
        }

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

        const cliRes = spawnSync(
          "bash",
          [
            "scripts/release/package-cli.sh",
            "--version",
            "v0.4.0",
            "--os",
            "linux",
            "--arch",
            "x86_64",
            "--binary",
            fakeBin,
            "--out-dir",
            outDir,
          ],
          { cwd: tmpRepo, encoding: "utf-8" },
        );
        expect(cliRes.status, `package-cli.sh must fail when ${missingFile} is missing`).not.toBe(0);
        expect(cliRes.stderr).toContain(missingFile);

        const pagesRes = spawnSync(
          "bash",
          [
            "scripts/release/package-pages-ui.sh",
            "--version",
            "v0.4.0",
            "--dist-dir",
            fakePages,
            "--out-dir",
            outDir,
          ],
          { cwd: tmpRepo, encoding: "utf-8" },
        );
        expect(pagesRes.status, `package-pages-ui.sh must fail when ${missingFile} is missing`).not.toBe(0);
        expect(pagesRes.stderr).toContain(missingFile);

        const desktopRes = spawnSync(
          "bash",
          [
            "scripts/release/package-desktop.sh",
            "--version",
            "v0.4.0",
            "--os",
            "linux",
            "--arch",
            "x86_64",
            "--bundle-dir",
            fakeBundle,
            "--out-dir",
            outDir,
          ],
          { cwd: tmpRepo, encoding: "utf-8" },
        );
        expect(desktopRes.status, `package-desktop.sh must fail when ${missingFile} is missing`).not.toBe(0);
        expect(desktopRes.stderr).toContain(missingFile);
      } finally {
        fs.rmSync(tmpRepo, { recursive: true, force: true });
      }
    }
  });
});

describe("cross-workflow pinned version alignment and README hygiene", () => {
  const alignedVersion = "v0.4.0";

  it("aligns default and documented pinned release versions across reusable workflows, README, and sibling ee-arch-example2 when present", () => {
    const prReview = loadWorkflow(".github/workflows/pr-review.yml");
    const deployPages = loadWorkflow(".github/workflows/deploy-pages.yml");

    const prDefault = prReview.on?.workflow_call?.inputs?.version?.default;
    const pagesDefault = deployPages.on?.workflow_call?.inputs?.version?.default;
    expect(prDefault).toBe(alignedVersion);
    expect(pagesDefault).toBe(alignedVersion);

    const readme = fs.readFileSync(path.join(workspaceRoot, "README.md"), "utf-8");
    expect(readme).toContain(`auto-ee-arch/arction/.github/workflows/pr-review.yml@${alignedVersion}`);
    expect(readme).toContain(`auto-ee-arch/arction/.github/workflows/deploy-pages.yml@${alignedVersion}`);
    expect(readme).toContain(`arction-pages-ui-${alignedVersion}.tar.gz`);
    expect(readme).not.toMatch(/pr-review\.yml@v0\.[123]\.0/);
    expect(readme).not.toMatch(/deploy-pages\.yml@v0\.[123]\.0/);

    const exampleRepo =
      process.env.ARCTION_EXAMPLE_REPO ?? path.resolve(workspaceRoot, "../ee-arch-example2");
    if (fs.existsSync(exampleRepo)) {
      const examplePr = fs.readFileSync(
        path.join(exampleRepo, ".github/workflows/pr-review.yml"),
        "utf-8",
      );
      const examplePages = fs.readFileSync(
        path.join(exampleRepo, ".github/workflows/deploy-pages.yml"),
        "utf-8",
      );
      expect(examplePr).toContain(`pr-review.yml@${alignedVersion}`);
      expect(examplePr).toContain(`version: ${alignedVersion}`);
      expect(examplePages).toContain(`deploy-pages.yml@${alignedVersion}`);
      expect(examplePages).toContain(`version: ${alignedVersion}`);
    }
  });

  it("avoids GLOSSARY _Avoid_ term 'pins' for CommunicationPort and aligns README Docker verification snippet with AGENTS.md", () => {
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
