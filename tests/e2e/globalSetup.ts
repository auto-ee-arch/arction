import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";

const workspaceRoot = path.resolve(import.meta.dirname, "../..");
const desktopTauriDir = path.join(workspaceRoot, "apps/desktop/src-tauri");
const cliBinary = path.join(
  workspaceRoot,
  "target/debug",
  process.platform === "win32" ? "arction-cli.exe" : "arction-cli",
);

async function runChecked(
  command: string,
  args: string[],
  cwd: string,
  label: string,
): Promise<void> {
  const child = spawn(command, args, { cwd, stdio: "inherit" });
  const [code, signal] = await once(child, "close");
  if (code !== 0) {
    throw new Error(`E2E globalSetup failed while running ${label} (${signal ?? `exit code ${code}`})`);
  }
}

export default async function globalSetup(): Promise<void> {
  const pagesIndex = path.join(workspaceRoot, "apps/pages/dist/index.html");
  const isCi = process.env.CI === "true";

  // Build shared binaries and static Pages bundle once before any Vitest workers spawn,
  // preventing concurrent vite builds from overwriting apps/pages/dist and eliminating
  // Cargo lock contention across workers on 2-vCPU CI runners.
  if (!isCi || !fs.existsSync(cliBinary)) {
    await runChecked("cargo", ["build", "--bin", "arction-cli"], workspaceRoot, "arction-cli build");
  }
  process.env.ARCTION_E2E_CLI_PREBUILT = "1";

  if (!isCi || !fs.existsSync(pagesIndex)) {
    await runChecked(
      "pnpm",
      ["--filter", "@arction/pages", "build"],
      workspaceRoot,
      "@arction/pages build",
    );
  }
  process.env.ARCTION_E2E_PAGES_PREBUILT = "1";

  const ipcExecutable = process.platform === "win32" ? "ipc_bridge.exe" : "ipc_bridge";
  const ipcBinary = path.join(desktopTauriDir, "target/debug/examples", ipcExecutable);
  if (!isCi || !fs.existsSync(ipcBinary)) {
    await runChecked(
      "cargo",
      ["build", "--example", "ipc_bridge"],
      desktopTauriDir,
      "ipc_bridge build",
    );
  }
  process.env.ARCTION_E2E_IPC_BRIDGE_PREBUILT = "1";
}
