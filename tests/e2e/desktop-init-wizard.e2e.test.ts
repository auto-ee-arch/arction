import { createInterface } from "node:readline";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  buildCli,
  startStaticServer,
  workspaceRoot,
  type StaticServer,
} from "./helpers";
import { attachPageRequestMonitor } from "./playwrightHelpers";

const desktopDistDir = path.join(workspaceRoot, "apps/desktop/dist");
const tauriConfPath = path.join(
  workspaceRoot,
  "apps/desktop/src-tauri/tauri.conf.json",
);
const desktopTauriDir = path.join(workspaceRoot, "apps/desktop/src-tauri");

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf-8",
  });
}

function startIpcBridge() {
  const executable = process.platform === "win32" ? "ipc_bridge.exe" : "ipc_bridge";
  const binary = path.join(desktopTauriDir, "target/debug/examples", executable);
  const traceDir =
    process.platform === "linux"
      ? fs.mkdtempSync(path.join(os.tmpdir(), "arction-wizard-net-"))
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

async function openOfflineDesktopSession(
  browser: Browser,
  bridge: ReturnType<typeof startIpcBridge>,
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
  page.setDefaultTimeout(10000);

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

describe("Arction Desktop Initialization Wizard, Full Entity Creation, and Live Setup Guide E2E", () => {
  let browser: Browser;
  let cliBin: string;

  beforeAll(async () => {
    cliBin = buildCli();
    const build = spawn("cargo", ["build", "--example", "ipc_bridge"], {
      cwd: desktopTauriDir,
      stdio: "inherit",
    });
    const [code, signal] = await once(build, "close");
    if (code !== 0) {
      throw new Error(
        `Failed to build ipc_bridge (${signal ?? `exit code ${code}`})`,
      );
    }
    expect(
      fs.existsSync(path.join(desktopDistDir, "index.html")),
      "apps/desktop/dist must be built before running desktop wizard E2E tests",
    ).toBe(true);
    browser = await chromium.launch({ headless: true });
  }, 600_000);

  afterAll(async () => {
    if (browser) {
      await browser.close();
    }
  });

  it("creates a minimal project via the 5-step wizard, verifies arction-cli check, rejects existing arction.yaml conflicts, and stays 100% offline", async () => {
    const parentDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "arction-wizard-minimal-"),
    );
    const projectDir = path.join(parentDir, "ev-minimal");
    const bridge = startIpcBridge();
    let server: StaticServer | null = null;

    try {
      const session = await openOfflineDesktopSession(browser, bridge);
      server = session.server;
      const { page, context } = session;

      // Launch wizard from empty state
      await page
        .locator(".arction-desktop-empty")
        .getByRole("button", { name: "New Project…" })
        .click();
      const wizard = page.getByRole("dialog", {
        name: "New Architecture Project",
      });
      await wizard.waitFor();

      // Step 1: Basics & Location
      await wizard.getByLabel("Target Directory").fill(parentDir);
      await wizard.getByLabel("New Subfolder Name (optional)").fill("ev-minimal");
      await wizard.getByLabel("Project Name").fill("EV Minimal Starter");
      expect(await wizard.getByLabel("Project ID").inputValue()).toBe(
        "ev-minimal-starter",
      );
      await wizard.getByRole("button", { name: "Next" }).click();

      // Step 2: Teams & Domains with ADAS preset
      await wizard.getByRole("button", { name: "+ ADAS" }).click();
      await wizard.getByRole("button", { name: "Next" }).click();

      // Step 3: PowerModes, Budgets & Companion Files
      await wizard.getByLabel(/\.gitignore/i).check();
      await wizard.getByRole("button", { name: "Next" }).click();

      // Step 4: Initial Physical Backbone (pre-populated for minimal)
      expect(await wizard.getByLabel("Node 1 ID").inputValue()).toBe("node-ccu");
      expect(await wizard.getByLabel("Network 1 ID").inputValue()).toBe(
        "net-eth-backbone",
      );
      expect(await wizard.getByLabel("PowerRail 1 ID").inputValue()).toBe(
        "rail-12v",
      );
      await wizard.getByRole("button", { name: "Next" }).click();

      // Step 5: Review & Create -> verify hierarchical Planned Files tree & direct stepper jump
      await wizard.getByTestId("wizard-review-step").waitFor();
      const plannedTree = wizard.getByRole("tree", { name: "Planned Files" });
      await plannedTree.getByText(".github/", { exact: true }).waitFor();
      await plannedTree.getByText("CODEOWNERS", { exact: true }).waitFor();
      await plannedTree.getByText(".gitignore", { exact: true }).waitFor();

      // Jump directly to Step 2 via stepper button and straight back to Step 5
      await wizard.getByRole("button", { name: /2\s*Teams & Domains/i }).click();
      await wizard.getByText("Step 2 of 5: Teams & Domains").waitFor();
      await wizard.getByRole("button", { name: /5\s*Review & Create/i }).click();
      await wizard.getByTestId("wizard-review-step").waitFor();

      await wizard.getByRole("button", { name: "Create & Open Project" }).click();
      await wizard.waitFor({ state: "detached" });

      // Project opens immediately & Setup Guide auto-opens at 7 / 7 complete
      await page
        .getByRole("heading", { name: "EV Minimal Starter" })
        .waitFor();
      const guide = page.getByTestId("setup-guide");
      await guide.waitFor();
      expect(
        await guide.getByTestId("setup-guide-progress").textContent(),
      ).toContain("7 / 7");

      // Zero Git write operations (no .git created)
      expect(fs.existsSync(path.join(projectDir, ".git"))).toBe(false);
      expect(fs.existsSync(path.join(projectDir, "arction.yaml"))).toBe(true);
      expect(fs.existsSync(path.join(projectDir, ".vscode/settings.json"))).toBe(
        true,
      );
      expect(fs.existsSync(path.join(projectDir, ".github/CODEOWNERS"))).toBe(
        true,
      );
      expect(fs.existsSync(path.join(projectDir, ".gitignore"))).toBe(true);

      // Passes arction-cli check with zero errors & zero warnings
      const checkOut = JSON.parse(
        execFileSync(cliBin, ["check", projectDir, "--format", "json"], {
          encoding: "utf-8",
        }),
      ) as { status: string; summary: { errors: number; warnings: number } };
      expect(checkOut.status).toBe("ok");
      expect(checkOut.summary.errors).toBe(0);
      expect(checkOut.summary.warnings).toBe(0);

      // Re-running wizard on existing directory detects arction.yaml conflict and blocks overwrite
      const originalManifest = fs.readFileSync(
        path.join(projectDir, "arction.yaml"),
        "utf-8",
      );
      await page.getByRole("button", { name: "New Project…" }).click();
      const conflictWizard = page.getByRole("dialog", {
        name: "New Architecture Project",
      });
      await conflictWizard.getByLabel("Target Directory").fill(projectDir);
      // Jump straight to Step 5 via clickable stepper
      await conflictWizard
        .getByRole("button", { name: /5\s*Review & Create/i })
        .click();
      const alert = conflictWizard.getByRole("alert");
      await alert.waitFor();
      expect(await alert.textContent()).toContain("arction.yaml");
      expect(
        await conflictWizard
          .getByRole("button", { name: "Create & Open Project" })
          .isDisabled(),
      ).toBe(true);
      // Clicking outside the wizard modal does not close it; only the × button exits
      await page.mouse.click(10, 10);
      await conflictWizard.waitFor({ state: "visible" });
      await conflictWizard.getByRole("button", { name: "Close wizard" }).click();
      await conflictWizard.waitFor({ state: "detached" });
      expect(
        fs.readFileSync(path.join(projectDir, "arction.yaml"), "utf-8"),
      ).toBe(originalManifest);

      session.assertCleanOffline();
      await context.close();
    } finally {
      await bridge.closeAndCheckOffline();
      if (server) {
        await server.close();
      }
      fs.rmSync(parentDir, { recursive: true, force: true });
    }
  });

  it("creates a blank project, builds all 4 layers via Setup Guide + entity creation modals passing arction-cli check, and persists dismissal solely in localStorage", async () => {
    const repoDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "arction-wizard-blank-"),
    );
    // Simulate a pre-cloned empty Git repository containing README.md
    runGit(repoDir, ["init", "-b", "main"]);
    runGit(repoDir, ["config", "user.email", "architect@example.com"]);
    runGit(repoDir, ["config", "user.name", "E/E Architect"]);
    fs.writeFileSync(path.join(repoDir, "README.md"), "# Blank Vehicle Arch\n");
    runGit(repoDir, ["add", "README.md"]);
    runGit(repoDir, ["commit", "-m", "Initial README"]);

    const bridge = startIpcBridge();
    let server: StaticServer | null = null;

    try {
      const session = await openOfflineDesktopSession(browser, bridge);
      server = session.server;
      const { page, context } = session;

      // 1) Create blank project through 5-step wizard
      await page
        .locator(".arction-desktop-empty")
        .getByRole("button", { name: "New Project…" })
        .click();
      const wizard = page.getByRole("dialog", {
        name: "New Architecture Project",
      });
      await wizard.getByLabel("Target Directory").fill(repoDir);
      await wizard.getByLabel("Project Name").fill("Blank Vehicle Program");
      await wizard.getByLabel(/blank project/i).check();
      await wizard.getByRole("button", { name: "Next" }).click();
      await wizard.getByRole("button", { name: "Next" }).click();
      await wizard.getByRole("button", { name: "Next" }).click();
      // Step 4 is empty & skippable for blank
      expect(await wizard.getByLabel("Node 1 ID").count()).toBe(0);
      await wizard.getByRole("button", { name: "Next" }).click();
      await wizard.getByText("arction.yaml", { exact: true }).waitFor();
      await wizard.getByRole("button", { name: "Create & Open Project" }).click();
      await wizard.waitFor({ state: "detached" });

      await page
        .getByRole("heading", { name: "Blank Vehicle Program" })
        .waitFor();
      expect(await page.getByTestId("status-git").textContent()).toContain(
        "main",
      );

      // Setup Guide auto-opens with 2 / 7 complete (Governance + Zero Errors)
      const guide = page.getByTestId("setup-guide");
      await guide.waitFor();
      expect(
        await guide.getByTestId("setup-guide-progress").textContent(),
      ).toContain("2 / 7");

      // Helper to fill & submit entity creation modal
      const submitCreate = async (
        modalName: string,
        fields: Array<[string, string, "fill" | "select"]>,
      ) => {
        const dialog = page.getByRole("dialog", { name: modalName });
        await dialog.waitFor();
        for (const [label, value, kind] of fields) {
          const control = dialog.getByLabel(label, { exact: true });
          if (kind === "select") {
            await control.selectOption(value);
          } else {
            await control.fill(value);
          }
        }
        await dialog.getByRole("button", { name: "Create", exact: true }).click();
        await dialog.waitFor({ state: "detached" });
      };

      // Step 1 (Governance): add ADAS Team & ADAS Domain via Setup Guide quick buttons
      await guide.getByRole("button", { name: "+ Team" }).click();
      await submitCreate("Create Team", [
        ["id", "team-adas", "fill"],
        ["name", "ADAS Team", "fill"],
        ["github_team", "@org/adas", "fill"],
      ]);
      await guide.getByRole("button", { name: "+ Domain" }).click();
      await submitCreate("Create Domain", [
        ["id", "domain-adas", "fill"],
        ["name", "ADAS", "fill"],
        ["default_owner", "team-adas", "select"],
      ]);

      // Step 2 (Physical Nodes): click milestone -> switches to Communication & creates two Nodes
      await guide.getByTestId("setup-step-nodes").click();
      await submitCreate("Create Node", [
        ["id", "node-hpc", "fill"],
        ["name", "Central HPC", "fill"],
        ["kind", "central_compute", "select"],
        ["domain", "domain-adas", "select"],
        ["voltage_v", "12", "fill"],
        ["power_w (normal)", "30", "fill"],
        ["cpu_cores", "8", "fill"],
        ["ram_mb", "8192", "fill"],
      ]);
      await page.waitForFunction(() =>
        document
          .querySelector('[data-testid="setup-guide-progress"]')
          ?.textContent?.includes("3 / 7"),
      );

      await page.getByRole("button", { name: "+ Add Node" }).click();
      await submitCreate("Create Node", [
        ["id", "node-radar", "fill"],
        ["name", "Front Radar", "fill"],
        ["kind", "sensor", "select"],
        ["domain", "domain-adas", "select"],
        ["voltage_v", "12", "fill"],
        ["power_w (normal)", "6", "fill"],
        ["cpu_cores", "2", "fill"],
        ["ram_mb", "512", "fill"],
      ]);

      // Step 3 (Communication): Network then Link via Setup Guide
      await guide.getByTestId("setup-step-communication").click();
      await submitCreate("Create Network", [
        ["id", "net-eth", "fill"],
        ["name", "Ethernet Backbone", "fill"],
        ["technology", "ethernet", "select"],
        ["max_bandwidth_mbps", "1000", "fill"],
        ["domain", "domain-adas", "select"],
      ]);
      await guide.getByTestId("setup-step-communication").click();
      await submitCreate("Create Link", [
        ["id", "link-radar-hpc", "fill"],
        ["name", "Radar to HPC", "fill"],
        ["from_node", "node-radar", "select"],
        ["to_node", "node-hpc", "select"],
        ["network", "net-eth", "select"],
        ["max_bandwidth_mbps", "100", "fill"],
        ["domain", "domain-adas", "select"],
      ]);
      await page.waitForFunction(() =>
        document
          .querySelector('[data-testid="setup-guide-progress"]')
          ?.textContent?.includes("4 / 7"),
      );

      // Step 4 (Power): PowerRail then PowerChannel via Setup Guide
      await guide.getByTestId("setup-step-power").click();
      expect(
        await page
          .getByRole("tab", { name: "Power Topology" })
          .getAttribute("aria-selected"),
      ).toBe("true");
      await submitCreate("Create PowerRail", [
        ["id", "rail-12v", "fill"],
        ["name", "12V Primary Rail", "fill"],
        ["voltage_v", "12", "fill"],
        ["max_current_a", "100", "fill"],
        ["domain", "domain-adas", "select"],
      ]);
      await guide.getByTestId("setup-step-power").click();
      const chDialog = page.getByRole("dialog", { name: "Create PowerChannel" });
      await chDialog.waitFor();
      await chDialog.getByLabel("id", { exact: true }).fill("ch-adas");
      await chDialog.getByLabel("name", { exact: true }).fill("ADAS Supply");
      await chDialog.getByLabel("source", { exact: true }).selectOption("rail-12v");
      await chDialog
        .getByLabel("targets", { exact: true })
        .selectOption(["node-hpc", "node-radar"]);
      await chDialog.getByLabel("max_current_a", { exact: true }).fill("20");
      await chDialog.getByLabel("domain", { exact: true }).selectOption("domain-adas");
      await chDialog.getByRole("button", { name: "Create", exact: true }).click();
      await chDialog.waitFor({ state: "detached" });
      await page.waitForFunction(() =>
        document
          .querySelector('[data-testid="setup-guide-progress"]')
          ?.textContent?.includes("5 / 7"),
      );

      // Step 5 (Logical): 2 LogicalFunctions + 1 Interface via Setup Guide
      await guide.getByTestId("setup-step-logical").click();
      expect(
        await page
          .getByRole("tab", { name: "Logical Interfaces" })
          .getAttribute("aria-selected"),
      ).toBe("true");
      await submitCreate("Create LogicalFunction", [
        ["id", "fn-perception", "fill"],
        ["name", "Perception", "fill"],
        ["domain", "domain-adas", "select"],
        ["cpu_cores", "2", "fill"],
        ["ram_mb", "1024", "fill"],
      ]);
      await page.getByRole("button", { name: "+ Add LogicalFunction" }).click();
      await submitCreate("Create LogicalFunction", [
        ["id", "fn-radar-drv", "fill"],
        ["name", "Radar Driver", "fill"],
        ["domain", "domain-adas", "select"],
        ["cpu_cores", "0.5", "fill"],
        ["ram_mb", "128", "fill"],
      ]);
      await guide.getByTestId("setup-step-logical").click();
      await submitCreate("Create Interface", [
        ["id", "if-tracks", "fill"],
        ["name", "Radar Tracks", "fill"],
        ["kind", "service", "select"],
        ["producer", "fn-radar-drv", "select"],
        ["consumers", "fn-perception", "select"],
        ["avg_mbps", "10", "fill"],
        ["peak_mbps", "20", "fill"],
        ["domain", "domain-adas", "select"],
      ]);
      await page.waitForFunction(() =>
        document
          .querySelector('[data-testid="setup-guide-progress"]')
          ?.textContent?.includes("6 / 7"),
      );

      // Step 6 (Allocations): allocate both functions via Setup Guide & toolbar
      await guide.getByTestId("setup-step-allocations").click();
      expect(
        await page
          .getByRole("tab", { name: "Allocation & Load" })
          .getAttribute("aria-selected"),
      ).toBe("true");
      await submitCreate("Create Allocation", [
        ["id", "alloc-perception", "fill"],
        ["LogicalFunction", "fn-perception", "select"],
        ["Target Node", "node-hpc", "select"],
        ["domain", "domain-adas", "select"],
      ]);
      await page.getByRole("button", { name: "+ Add Allocation" }).click();
      await submitCreate("Create Allocation", [
        ["id", "alloc-radar", "fill"],
        ["LogicalFunction", "fn-radar-drv", "select"],
        ["Target Node", "node-radar", "select"],
        ["domain", "domain-adas", "select"],
      ]);

      await page.waitForFunction(() =>
        document
          .querySelector('[data-testid="setup-guide-progress"]')
          ?.textContent?.includes("7 / 7"),
      );

      // Verify arction-cli check passes with zero errors & zero warnings
      const checkOut = JSON.parse(
        execFileSync(cliBin, ["check", repoDir, "--format", "json"], {
          encoding: "utf-8",
        }),
      ) as { status: string; summary: { errors: number; warnings: number } };
      expect(checkOut.status).toBe("ok");
      expect(checkOut.summary.errors).toBe(0);
      expect(checkOut.summary.warnings).toBe(0);

      // Dismiss Setup Guide -> persisted ONLY in localStorage, zero guide files written to repo
      await guide.getByRole("button", { name: "Dismiss" }).click();
      await guide.waitFor({ state: "detached" });

      const dismissedInStorage = await page.evaluate(() => {
        const entries: Array<[string, string | null]> = [];
        for (let i = 0; i < window.localStorage.length; i += 1) {
          const k = window.localStorage.key(i)!;
          entries.push([k, window.localStorage.getItem(k)]);
        }
        return entries;
      });
      expect(
        dismissedInStorage.some(
          ([k, v]) => k.includes("setup-guide") && v === "true",
        ),
      ).toBe(true);

      const repoFiles = runGit(repoDir, ["status", "--porcelain"]);
      expect(repoFiles).not.toMatch(/setup|guide|wizard|onboard/i);

      // Reload page and reopen same project -> Setup Guide stays dismissed, reopenable via header
      await context.setOffline(false);
      await page.reload({ waitUntil: "networkidle" });
      await context.setOffline(true);
      await page.getByLabel("Architecture Project Path").fill(repoDir);
      await page.getByRole("button", { name: "Open Path" }).click();
      await page
        .getByRole("heading", { name: "Blank Vehicle Program" })
        .waitFor();
      expect(await page.getByTestId("setup-guide").count()).toBe(0);

      // Reopen via header "Setup Guide" button
      await page.getByRole("button", { name: "Setup Guide" }).click();
      await page.getByTestId("setup-guide").waitFor();
      expect(
        await page.getByTestId("setup-guide-progress").textContent(),
      ).toContain("7 / 7");

      session.assertCleanOffline();
      await context.close();
    } finally {
      await bridge.closeAndCheckOffline();
      if (server) {
        await server.close();
      }
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });
});
