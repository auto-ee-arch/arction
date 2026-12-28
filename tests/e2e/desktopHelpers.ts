import { createInterface } from "node:readline";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Browser } from "playwright";
import { expect } from "vitest";
import { startStaticServer, workspaceRoot } from "./helpers";
import { attachPageRequestMonitor } from "./playwrightHelpers";

export const desktopDistDir = path.join(workspaceRoot, "apps/desktop/dist");
export const desktopTauriDir = path.join(workspaceRoot, "apps/desktop/src-tauri");
export const tauriConfPath = path.join(desktopTauriDir, "tauri.conf.json");

let ipcBridgeBuilt = false;

export async function ensureIpcBridgeBuilt(): Promise<void> {
  const executable = process.platform === "win32" ? "ipc_bridge.exe" : "ipc_bridge";
  const binary = path.join(desktopTauriDir, "target/debug/examples", executable);
  if (process.env.ARCTION_E2E_IPC_BRIDGE_PREBUILT === "1" && fs.existsSync(binary)) {
    ipcBridgeBuilt = true;
  }
  if (ipcBridgeBuilt) return;
  const build = spawn("cargo", ["build", "--example", "ipc_bridge"], {
    cwd: desktopTauriDir,
    stdio: "inherit",
  });
  const [code, signal] = await once(build, "close");
  if (code !== 0) {
    throw new Error(`Failed to build ipc_bridge (${signal ?? `exit code ${code}`})`);
  }
  ipcBridgeBuilt = true;
}

export interface IpcBridgeOptions {
  tracePrefix?: string;
  expectGitExec?: boolean;
}

export function startIpcBridge(options: IpcBridgeOptions = {}) {
  const { tracePrefix = "arction-net-", expectGitExec = false } = options;
  const executable = process.platform === "win32" ? "ipc_bridge.exe" : "ipc_bridge";
  const binary = path.join(desktopTauriDir, "target/debug/examples", executable);
  const traceDir =
    process.platform === "linux"
      ? fs.mkdtempSync(path.join(os.tmpdir(), tracePrefix))
      : null;
  const trace = traceDir && path.join(traceDir, "syscalls");
  const child = spawn(
    trace ? "strace" : binary,
    trace
      ? ["-f", "-qq", "-e", "trace=%network,execve", "-o", trace, binary]
      : [],
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  const closed = once(child, "close");
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  return {
    async invoke(cmd: string, args: Record<string, unknown> = {}) {
      child.stdin.write(JSON.stringify([cmd, args]) + "\n");
      const line = await lines.next();
      if (line.done) throw new Error("Desktop IPC bridge stopped");
      const result = JSON.parse(line.value);
      if ("Err" in result) throw new Error(result.Err.message);
      return result.Ok;
    },
    async closeAndCheckOffline() {
      child.stdin.end();
      try {
        const [code] = await closed;
        expect.soft(code).toBe(0);
        if (!trace) return;
        const log = fs.readFileSync(trace, "utf8");
        if (expectGitExec) {
          expect.soft(log).toMatch(/execve\("[^"]*\/git",/);
        }
        const networkCalls = log
          .split("\n")
          .filter(
            (line) => !line.includes("execve(") && /\bAF_INET6?\b/.test(line),
          );
        expect.soft(networkCalls).toEqual([]);
      } finally {
        if (traceDir) fs.rmSync(traceDir, { recursive: true, force: true });
      }
    },
  };
}

export async function openOfflineDesktopSession(
  browser: Browser,
  bridge: ReturnType<typeof startIpcBridge>,
  options: { defaultTimeoutMs?: number } = {},
) {
  const conf = JSON.parse(fs.readFileSync(tauriConfPath, "utf-8")) as {
    app?: { security?: { csp?: string } };
  };
  const configuredCsp = conf.app?.security?.csp ?? "";

  const server = await startStaticServer(desktopDistDir, {
    "content-security-policy": configuredCsp,
  });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
  });
  const page = await context.newPage();
  page.setDefaultTimeout(options.defaultTimeoutMs ?? 10000);

  const { outboundRequests, pageErrors } = attachPageRequestMonitor(
    page,
    server.baseUrl,
  );
  const cspViolations: string[] = [];

  page.on("console", (msg) => {
    if (
      msg.type() === "error" &&
      /content security policy/i.test(msg.text())
    ) {
      cspViolations.push(msg.text());
    }
  });

  await page.exposeFunction("__arctionE2eInvoke", bridge.invoke);
  await page.addInitScript(() => {
    const win = window as unknown as Record<string, unknown>;
    win.__TAURI_INTERNALS__ = {
      transformCallback: () => 1,
      unregisterCallback: () => {},
      invoke: async (cmd: string, args?: Record<string, unknown>) => {
        if (cmd.startsWith("plugin:event|")) {
          return 1;
        }
        const invokeBridge = win.__arctionE2eInvoke as (
          cmd: string,
          args?: Record<string, unknown>,
        ) => Promise<unknown>;
        return invokeBridge(cmd, args ?? {});
      },
    };
  });

  await page.goto(server.baseUrl, { waitUntil: "networkidle" });
  await context.setOffline(true);

  return {
    server,
    context,
    page,
    assertCleanOffline() {
      expect(cspViolations).toEqual([]);
      expect(pageErrors).toEqual([]);
      expect(outboundRequests).toEqual([]);
    },
  };
}
