import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  buildCli,
  fixtureRoot,
  startStaticServer,
  workspaceRoot,
  type StaticServer,
} from "./helpers";

const desktopDistDir = path.join(workspaceRoot, "apps/desktop/dist");
const tauriConfPath = path.join(
  workspaceRoot,
  "apps/desktop/src-tauri/tauri.conf.json",
);
const tauriCapPath = path.join(
  workspaceRoot,
  "apps/desktop/src-tauri/capabilities/default.json",
);

const ALLOWED_LOCAL_IPC_ORIGINS = new Set([
  "http://ipc.localhost",
  "https://ipc.localhost",
]);

function parseCspDirectives(csp: string): Map<string, string[]> {
  const directives = new Map<string, string[]>();
  for (const part of csp.split(";")) {
    const tokens = part.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) {
      continue;
    }
    const [name, ...values] = tokens;
    directives.set(name.toLowerCase(), values);
  }
  return directives;
}

describe("Arction Desktop offline-first and zero-telemetry contract", () => {
  let browser: Browser;
  let cliBin: string;

  beforeAll(async () => {
    cliBin = buildCli();
    expect(
      fs.existsSync(path.join(desktopDistDir, "index.html")),
      "apps/desktop/dist must be built before running desktop E2E tests",
    ).toBe(true);
    browser = await chromium.launch({ headless: true });
  });

  afterAll(async () => {
    if (browser) {
      await browser.close();
    }
  });

  it("enforces strict offline CSP with Tauri v2 IPC origins and minimal offline capabilities", () => {
    const conf = JSON.parse(fs.readFileSync(tauriConfPath, "utf-8")) as {
      app?: { security?: { csp?: string } };
    };
    const csp = conf.app?.security?.csp ?? "";
    const directives = parseCspDirectives(csp);

    expect(directives.get("default-src")).toContain("'self'");
    const connectSrc = directives.get("connect-src") ?? [];
    expect(connectSrc).toContain("'self'");
    expect(connectSrc).toContain("ipc:");
    expect(connectSrc).toContain("http://ipc.localhost");

    // Ensure zero external HTTP/HTTPS/WebSocket origins appear anywhere in CSP
    for (const [directive, values] of directives.entries()) {
      for (const value of values) {
        if (/^(https?|wss?):\/\//i.test(value)) {
          expect(
            directive === "connect-src" &&
              ALLOWED_LOCAL_IPC_ORIGINS.has(value.toLowerCase()),
            `Unexpected remote origin '${value}' in CSP directive '${directive}'`,
          ).toBe(true);
        }
      }
    }

    const caps = JSON.parse(fs.readFileSync(tauriCapPath, "utf-8")) as {
      permissions?: string[];
    };
    const perms = caps.permissions ?? [];
    expect(perms).toContain("core:default");
    expect(perms).toContain("dialog:allow-open");
    for (const perm of perms) {
      expect(perm).not.toMatch(/^(http|updater|telemetry|analytics|shell):/i);
    }

    // Verify no remote http/https asset links appear in built desktop index.html
    const builtHtml = fs.readFileSync(
      path.join(desktopDistDir, "index.html"),
      "utf-8",
    );
    expect(builtHtml).not.toMatch(/https?:\/\//i);
  });

  it("renders built apps/desktop offline under the configured CSP with zero outbound network requests, all four views, Git status, and live reload", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arction-desktop-e2e-"));
    const modelJsonPath = path.join(tmpDir, "model.json");
    let server: StaticServer | null = null;

    try {
      const conf = JSON.parse(fs.readFileSync(tauriConfPath, "utf-8")) as {
        app?: { security?: { csp?: string } };
      };
      const configuredCsp = conf.app?.security?.csp ?? "";

      execFileSync(
        cliBin,
        ["build-pages", fixtureRoot, "--out", modelJsonPath],
        { cwd: workspaceRoot, encoding: "utf-8" },
      );
      const compiledBundle = JSON.parse(
        fs.readFileSync(modelJsonPath, "utf-8"),
      ) as Record<string, unknown>;

      server = await startStaticServer(desktopDistDir, {
        "content-security-policy": configuredCsp,
      });
      const context = await browser.newContext();
      const page = await context.newPage();

      const outboundRequests: string[] = [];
      const pageErrors: string[] = [];
      const cspViolations: string[] = [];
      page.on("request", (req) => {
        const url = req.url();
        if (
          !url.startsWith(server!.baseUrl) &&
          !url.startsWith("data:") &&
          !url.startsWith("blob:")
        ) {
          outboundRequests.push(url);
        }
      });
      page.on("pageerror", (err) => {
        pageErrors.push(err.message);
      });
      page.on("console", (msg) => {
        if (
          msg.type() === "error" &&
          /content security policy/i.test(msg.text())
        ) {
          cspViolations.push(msg.text());
        }
      });

      // Inject Tauri v2 IPC mock bridge into the WebView before app scripts execute
      await page.addInitScript(
        ({ bundle }) => {
          type CallbackEntry = { fn: (payload: unknown) => void };
          let nextCallbackId = 1;
          const callbacks = new Map<number, CallbackEntry>();
          const eventListeners = new Map<string, number[]>();

          const initialSnapshot = {
            project_path: "/workspace/minimal-project",
            bundle,
            git_status: {
              is_git_repo: true,
              branch: "main",
              modified_files: 1,
              repo_root: "/workspace/minimal-project",
            },
            loaded_at_ms: 1735036800000,
          };

          const win = window as unknown as Record<string, unknown>;
          win.__TAURI_INTERNALS__ = {
            transformCallback: (fn: (payload: unknown) => void) => {
              const id = nextCallbackId++;
              callbacks.set(id, { fn });
              return id;
            },
            unregisterCallback: (id: number) => {
              callbacks.delete(id);
            },
            invoke: async (cmd: string, args?: Record<string, unknown>) => {
              if (cmd === "get_initial_project_path") {
                return "/workspace/minimal-project";
              }
              if (cmd === "open_project" || cmd === "reload_project") {
                return initialSnapshot;
              }
              if (cmd === "get_git_status") {
                return initialSnapshot.git_status;
              }
              if (cmd === "close_project") {
                return null;
              }
              if (cmd === "plugin:event|listen") {
                const eventName = String(args?.event ?? "");
                const handlerId = Number(args?.handler ?? 0);
                const list = eventListeners.get(eventName) ?? [];
                list.push(handlerId);
                eventListeners.set(eventName, list);
                return handlerId;
              }
              if (cmd === "plugin:event|unlisten") {
                return null;
              }
              return null;
            },
          };

          win.__EMIT_DESKTOP_RELOAD__ = (payload: unknown) => {
            const ids = eventListeners.get("arction://project-reloaded") ?? [];
            for (const id of ids) {
              callbacks.get(id)?.fn({
                event: "arction://project-reloaded",
                id,
                payload,
              });
            }
          };
        },
        { bundle: compiledBundle },
      );

      await page.goto(server.baseUrl, { waitUntil: "networkidle" });

      await page.getByRole("heading", { name: "Minimal Zonal E/E Fixture" }).waitFor();
      expect(await page.getByTestId("status-git").textContent()).toContain("main");
      expect(await page.getByTestId("status-git").textContent()).toContain("1 modified");
      expect(await page.getByTestId("status-offline").textContent()).toContain("Offline");

      // Switch across all four views
      for (const tabName of [
        "Logical Interfaces",
        "Communication Topology",
        "Power Topology",
        "Allocation & Load",
      ]) {
        const tab = page.getByRole("tab", { name: tabName });
        await tab.click();
        expect(await tab.getAttribute("aria-selected")).toBe("true");
      }

      // Trigger a live reload event in the real browser and verify updated Git count & status
      await page.evaluate((bundle) => {
        const win = window as unknown as {
          __EMIT_DESKTOP_RELOAD__: (payload: unknown) => void;
        };
        win.__EMIT_DESKTOP_RELOAD__({
          kind: "reloaded",
          changed_paths: ["logical/adas.yaml"],
          snapshot: {
            project_path: "/workspace/minimal-project",
            bundle,
            git_status: {
              is_git_repo: true,
              branch: "main",
              modified_files: 3,
              repo_root: "/workspace/minimal-project",
            },
            loaded_at_ms: 1735036810000,
          },
        });
      }, compiledBundle);

      await page.waitForFunction(() => {
        const el = document.querySelector('[data-testid="status-git"]');
        return el?.textContent?.includes("3 modified") ?? false;
      });
      expect(await page.getByTestId("status-live-reload").textContent()).toContain(
        "logical/adas.yaml",
      );

      expect(cspViolations).toEqual([]);
      expect(pageErrors).toEqual([]);
      expect(outboundRequests).toEqual([]);
      await context.close();
    } finally {
      if (server) {
        await server.close();
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
