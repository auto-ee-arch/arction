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
      execFileSync("bash", ["scripts/release/package-desktop.sh", version, platform, "x86_64",
        path.join(tmp, platform), dist], { cwd: workspaceRoot });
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
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

it("builds offline Windows and Linux bundles and publishes installers alongside CLI and Pages", () => {
  const read = (file: string) => fs.readFileSync(path.join(workspaceRoot, file), "utf8");
  const config = JSON.parse(read("apps/desktop/src-tauri/tauri.conf.json"));
  expect(config.bundle.windows?.webviewInstallMode.type).toBe("offlineInstaller");
  const { jobs } = parse(read(".github/workflows/release.yml"));
  const build = jobs["build-desktop"];
  expect(build.strategy.matrix.include).toEqual([
    expect.objectContaining({ os: "linux", arch: "x86_64", bundles: "appimage,deb" }),
    expect.objectContaining({ os: "windows", arch: "x86_64", bundles: "msi,nsis" }),
  ]);
  const publish = jobs["publish-release"];
  expect(publish.needs).toEqual(expect.arrayContaining(["build-cli", "build-pages-ui", "build-desktop"]));
  const commands = (job: { steps: {run?: string}[] }) => job.steps.map(s => s.run).join("\n");
  expect(commands(build)).toContain("tauri build");
  expect(commands(build)).toContain("scripts/release/package-desktop.sh");
  expect(commands(publish)).toContain("--prefix arction-desktop");
  expect(commands(publish)).toContain("arction-desktop-${RELEASE_TAG}-SHA256SUMS.txt");
  for (const [platform, , ext] of installers) {
    expect(commands(publish)).toContain(`arction-desktop-\${RELEASE_TAG}-${platform}-x86_64.${ext}`);
  }
});
