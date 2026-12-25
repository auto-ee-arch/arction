import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { parse } from "yaml";
import { workspaceRoot } from "./helpers";

const installers = [
  ["linux", "appimage", "AppImage"],
  ["linux", "deb", "deb"],
  ["windows", "msi", "msi"],
  ["windows", "nsis", "exe"],
];
const { jobs } = parse(fs.readFileSync(path.join(workspaceRoot, ".github/workflows/release.yml"), "utf8"));
const version = "v1.2.3";
const prefix = `arction-desktop-${version}`;

it("stages both native bundles per platform and verifies all four checksums", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "arction-installers-"));
  const dist = path.join(tmp, "dist");
  try {
    for (const [platform, target, ext] of installers) {
      const dir = path.join(tmp, platform, target);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `Arction Desktop_1.2.3.${ext}`), target);
    }
    for (const platform of ["linux", "windows"]) {
      execFileSync("bash", [
        "scripts/release/package-desktop.sh",
        "--version", version,
        "--os", platform,
        "--arch", "x86_64",
        "--bundle-dir", path.join(tmp, platform),
        "--out-dir", dist,
      ], { cwd: workspaceRoot });
    }
    execFileSync("bash", ["scripts/release/generate-checksums.sh", "--dir", dist,
      "--version", version, "--prefix", "arction-desktop"], { cwd: workspaceRoot });
    const checked = execFileSync("sha256sum", ["-c", `${prefix}-SHA256SUMS.txt`],
      { cwd: dist, encoding: "utf8" });
    for (const [platform, target, ext] of installers) {
      const asset = `${prefix}-${platform}-x86_64.${ext}`;
      expect(fs.readFileSync(path.join(dist, asset), "utf8")).toBe(target);
      expect(checked).toContain(`${asset}: OK`);
    }
    // Capture the real publish step at the GitHub CLI boundary.
    const publish = jobs["publish-release"].steps.find((s: { run?: string }) => s.run?.includes("gh release create"));
    const uploaded = execFileSync("bash", ["-c", `
      gh() {
        if [[ "$2" == view ]]; then return 1; fi
        printf '%s\\n' "$@"
      }
      ${publish.run}
    `], { cwd: tmp, encoding: "utf8", env: { ...process.env, RELEASE_TAG: version } });
    expect(uploaded.split("\n").filter(arg => arg.startsWith("dist/arction-desktop-")).sort())
      .toEqual(fs.readdirSync(dist).map(name => `dist/${name}`).sort());
    fs.unlinkSync(path.join(dist, `${prefix}-windows-x86_64.msi`));
    expect(() => execFileSync("bash", ["scripts/release/generate-checksums.sh", "--dir", dist,
      "--version", version, "--prefix", "arction-desktop"],
    { cwd: workspaceRoot, stdio: "pipe" })).toThrow(/msi/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

it("builds offline Windows and Linux bundles and publishes installers alongside CLI and Pages", () => {
  const read = (file: string) => fs.readFileSync(path.join(workspaceRoot, file), "utf8");
  const config = JSON.parse(read("apps/desktop/src-tauri/tauri.conf.json"));
  expect(config.bundle.windows?.webviewInstallMode.type).toBe("offlineInstaller");
  const build = jobs["build-desktop"];
  expect(build.strategy.matrix.include).toEqual([
    expect.objectContaining({ os: "linux", arch: "x86_64", runner: "ubuntu-24.04" }),
    expect.objectContaining({ os: "windows", arch: "x86_64", runner: "windows-latest" }),
  ]);
  const publish = jobs["publish-release"];
  expect(publish.needs).toEqual(expect.arrayContaining(["build-cli", "build-pages-ui", "build-desktop"]));
  const commands = (job: { steps: {run?: string}[] }) => job.steps.map(s => s.run).join("\n");
  expect(commands(build)).toContain("tauri build");
  expect(commands(build)).toContain("scripts/release/package-desktop.sh");
  expect(commands(publish)).toContain("--prefix arction-desktop");
  expect(commands(publish)).toContain("arction-desktop-${RELEASE_TAG}-SHA256SUMS.txt");
});

it("keeps the release tag on assets while supplying Tauri a compatible version", () => {
  const build = jobs["build-desktop"];
  const step = build.steps.find((s: { run?: string }) => s.run?.includes("tauri build"));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "arction-tag-"));
  try {
    fs.cpSync(path.join(workspaceRoot, "scripts/release"), path.join(tmp, "scripts/release"), { recursive: true });
    for (const doc of ["LICENSE", "COMMERCIAL_LICENSE.md"]) {
      fs.copyFileSync(path.join(workspaceRoot, doc), path.join(tmp, doc));
    }
    fs.mkdirSync(path.join(tmp, "apps/desktop/src-tauri"), { recursive: true });
    fs.copyFileSync(
      path.join(workspaceRoot, "apps/desktop/src-tauri/tauri.conf.json"),
      path.join(tmp, "apps/desktop/src-tauri/tauri.conf.json"),
    );
    for (const row of build.strategy.matrix.include) {
      expect(step.env?.TARGET_OS).toBe("${{ matrix.os }}");
      expect(step.env?.TARGET_ARCH).toBe("${{ matrix.arch }}");
      const desktop = path.join(tmp, "apps/desktop");
      for (const [platform, target, ext] of installers) {
        if (row.os !== platform) continue;
        const dir = path.join(desktop, "src-tauri/target/release/bundle", target);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, `Desktop.${ext}`), target);
      }
      for (const [tag, expected] of [
        ["v1.2", "1.2.0"], ["1.2", "1.2.0"], ["v1.2.3", "1.2.3"], ["v1.2.3-rc.1", "1.2.3"], ["vnext", undefined],
      ]) {
        const expectedAssetTag = tag === "1.2" ? "v1.2" : tag;
        // Only the native Tauri build is substituted. Run the workflow's actual version and staging logic.
        execFileSync("bash", ["-c", 'pnpm() { test "$1 $2 $3 $4 $5" = "exec tauri build --bundles $EXPECTED"; }\n' + step.run], {
          cwd: tmp,
          env: {
            ...process.env,
            RELEASE_VERSION: tag,
            TARGET_OS: row.os,
            TARGET_ARCH: row.arch,
            EXPECTED: row.os === "linux" ? "appimage,deb" : "msi,nsis",
          },
        });
        const config = JSON.parse(fs.readFileSync(path.join(desktop, "release.conf.json"), "utf8"));
        expect(config.version).toBe(expected);
        const assets = fs.readdirSync(path.join(tmp, "dist"));
        for (const [platform, , ext] of installers) {
          if (row.os === platform) expect(assets).toContain(`arction-desktop-${expectedAssetTag}-${platform}-x86_64.${ext}`);
        }
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

it("enforces LF line endings for shell scripts and handles CRLF desktop installer rows safely", () => {
  const gitattributes = fs.readFileSync(path.join(workspaceRoot, ".gitattributes"), "utf8");
  expect(gitattributes).toMatch(/^\*\.sh\s+text\s+eol=lf$/m);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "arction-crlf-"));
  try {
    const scriptsDir = path.join(tmp, "scripts/release");
    fs.cpSync(path.join(workspaceRoot, "scripts/release"), scriptsDir, { recursive: true });
    for (const doc of ["LICENSE", "COMMERCIAL_LICENSE.md"]) {
      fs.copyFileSync(path.join(workspaceRoot, doc), path.join(tmp, doc));
    }
    fs.mkdirSync(path.join(tmp, "apps/desktop/src-tauri"), { recursive: true });
    fs.copyFileSync(
      path.join(workspaceRoot, "apps/desktop/src-tauri/tauri.conf.json"),
      path.join(tmp, "apps/desktop/src-tauri/tauri.conf.json"),
    );
    // Simulate a Windows runner emitting CRLF from desktop_installers()
    const commonPath = path.join(scriptsDir, "common.sh");
    const commonSource = fs.readFileSync(commonPath, "utf8");
    const crlfCommon = commonSource.replace(
      /desktop_installers\(\)\s*\{[\s\S]*?\n\}/,
      `desktop_installers() {\n  printf 'linux x86_64 appimage AppImage\\r\\nlinux x86_64 deb deb\\r\\nwindows x86_64 msi msi\\r\\nwindows x86_64 nsis exe\\r\\n'\n}`,
    );
    fs.writeFileSync(commonPath, crlfCommon);

    const dist = path.join(tmp, "dist");
    for (const [platform, target, ext] of installers) {
      const dir = path.join(tmp, platform, target);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `Arction Desktop_1.2.3.${ext}`), target);
    }
    for (const platform of ["linux", "windows"]) {
      execFileSync("bash", [
        "scripts/release/package-desktop.sh",
        "--version", version,
        "--os", platform,
        "--arch", "x86_64",
        "--bundle-dir", path.join(tmp, platform),
        "--out-dir", dist,
      ], { cwd: tmp });
    }
    execFileSync("bash", [
      "scripts/release/generate-checksums.sh",
      "--dir", dist,
      "--version", version,
      "--prefix", "arction-desktop",
    ], { cwd: tmp });

    for (const [platform, , ext] of installers) {
      const asset = `${prefix}-${platform}-x86_64.${ext}`;
      expect(fs.existsSync(path.join(dist, asset))).toBe(true);
    }
    expect(fs.readdirSync(dist).some(name => name.includes("\r"))).toBe(false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
