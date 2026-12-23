import { execFileSync } from "node:child_process";
import path from "node:path";

export const workspaceRoot = path.resolve(import.meta.dirname, "../..");
export const fixtureRoot = path.join(workspaceRoot, "tests/fixtures/minimal-project");
export const cliBinary = path.join(
  workspaceRoot,
  "target/debug",
  process.platform === "win32" ? "arction-cli.exe" : "arction-cli",
);

let built = false;

export function buildCli(): string {
  if (!built) {
    execFileSync("cargo", ["build", "--bin", "arction-cli"], {
      cwd: workspaceRoot,
      stdio: "inherit",
    });
    built = true;
  }
  return cliBinary;
}
