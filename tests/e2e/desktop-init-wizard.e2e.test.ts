import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser, type Locator, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  desktopDistDir,
  ensureIpcBridgeBuilt,
  openOfflineDesktopSession,
  startIpcBridge,
} from "./desktopHelpers";
import { buildCli, type StaticServer } from "./helpers";

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf-8",
  });
}

async function expectV2Preview(wizard: Locator) {
  expect(await wizard.getByTestId("wizard-review-step").textContent()).toContain("schema_version: 2");
  const tree = wizard.getByRole("tree", { name: "Planned Files" });
  await tree.getByTitle("communication/communication.yaml", { exact: true }).waitFor();
  await tree.getByTitle(".arction/schemas/communication.schema.json", { exact: true }).waitFor();
}

async function verifyNewProject(page: Page, cli: string, dir: string) {
  expect(fs.readFileSync(path.join(dir, "arction.yaml"), "utf8")).toContain("schema_version: 2");
  expect(fs.existsSync(path.join(dir, "communication/communication.yaml"))).toBe(true);
  execFileSync(cli, ["export-schema", "--out-dir", path.join(dir, ".arction/schemas"), "--check"]);
  execFileSync(cli, ["sync-codeowners", dir, "--check"]);
  const packing = page.getByTestId("setup-step-packing");
  expect(await packing.textContent()).toContain("Communication Packing");
  await packing.click();
  expect(await page.getByRole("tab", { name: "Communication Matrix" }).getAttribute("aria-selected")).toBe("true");
  await page.getByTestId("setup-step-validation").click();
  await page.getByTestId("problems-section").waitFor({ state: "visible" });
}

describe("Arction Desktop Initialization Wizard, Full Entity Creation, and Live Setup Guide E2E", () => {
  let browser: Browser;
  let cliBin: string;

  beforeAll(async () => {
    cliBin = buildCli();
    await ensureIpcBridgeBuilt();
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

      // Step 2: Teams & Domains with ADAS preset (default @org/ placeholder shows soft warning)
      await wizard.getByRole("status").filter({ hasText: /@org\// }).waitFor();
      await wizard.getByRole("button", { name: "+ ADAS" }).click();
      await wizard.getByRole("button", { name: "Next" }).click();

      // Step 3: PowerModes, Budgets (including collapsible Per-PowerMode Thresholds) & Companion Files
      await wizard.getByRole("button", { name: /Per-PowerMode Thresholds/i }).click();
      await wizard.getByLabel("sleep Warning (%)").fill("55");
      await wizard.getByLabel("sleep Error (%)").fill("75");
      await wizard.getByLabel(/\.gitignore/i).check();
      await wizard.getByRole("button", { name: "Next" }).click();

      // Step 4: Initial Physical Backbone (pre-populated for minimal with Domain column)
      expect(await wizard.getByLabel("Node 1 ID").inputValue()).toBe("node-ccu");
      expect(await wizard.getByLabel("Node 2 Domain").inputValue()).toBe("domain-platform");
      expect(await wizard.getByLabel("Network 1 ID").inputValue()).toBe(
        "net-canfd-front",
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
      await expectV2Preview(wizard);

      // Jump directly to Step 2 via stepper button and straight back to Step 5
      await wizard.getByRole("button", { name: /2\s*Teams & Domains/i }).click();
      await wizard.getByText("Step 2 of 5: Teams & Domains").waitFor();
      await wizard.getByRole("button", { name: /5\s*Review & Create/i }).click();
      await wizard.getByTestId("wizard-review-step").waitFor();

      await wizard.getByRole("button", { name: "Create & Open Project" }).click();
      await wizard.waitFor({ state: "detached" });

      // Project opens immediately & Setup Guide auto-opens with an unattached starter bus
      await page
        .getByRole("heading", { name: "EV Minimal Starter" })
        .waitFor();
      const guide = page.getByTestId("setup-guide");
      await guide.waitFor();
      expect(
        await guide.getByTestId("setup-guide-progress").textContent(),
      ).toContain("7 / 8");
      await verifyNewProject(page, cliBin, projectDir);
      await guide.getByRole("button", {name:/Unattached.*Front CAN-FD Bus/}).click();
      expect(await page.getByTestId("entity-inspector").getAttribute("data-entity-id")).toBe("net-canfd-front");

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

      // Passes arction-cli check with one unattached bus warning, 2 functions, 2 allocations, and an idle Ethernet link
      const checkOut = JSON.parse(
        execFileSync(cliBin, ["check", projectDir, "--format", "json"], {
          encoding: "utf-8",
        }),
      ) as {
        status: string;
        summary: {
          errors: number;
          warnings: number;
          entities: { functions: number; function_allocations: number };
        };
        budgets: {
          network: {
            links: Record<string, { peak_mbps: number; peak_utilization_pct: number | null }>;
          };
        };
      };
      expect(checkOut.status).toBe("warning");
      expect(checkOut.summary.errors).toBe(0);
      expect(checkOut.summary.warnings).toBe(1);
      expect(checkOut.summary.entities.functions).toBe(2);
      expect(checkOut.summary.entities.function_allocations).toBe(2);
      expect(checkOut.budgets.network.links["link-ccu-zone-front"].peak_mbps).toBe(0);
      expect(
        checkOut.budgets.network.links["link-ccu-zone-front"].peak_utilization_pct ?? 0,
      ).toBe(0);
      expect(fs.readFileSync(path.join(projectDir, "arction.yaml"), "utf-8")).toContain(
        "sleep:",
      );

      // Re-running wizard on existing directory detects arction.yaml conflict and blocks overwrite
      const originalManifest = fs.readFileSync(
        path.join(projectDir, "arction.yaml"),
        "utf-8",
      );
      await page.getByLabel("Project actions").selectOption("new");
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
      // Clicking outside the wizard modal does not close it; closing a dirty wizard prompts before discarding
      await page.mouse.click(10, 10);
      await conflictWizard.waitFor({ state: "visible" });
      await conflictWizard.getByRole("button", { name: "Close wizard" }).click();
      const discardPrompt = conflictWizard.getByTestId("modal-discard-confirm");
      await discardPrompt.waitFor();
      await discardPrompt.getByRole("button", { name: "Discard Changes" }).click();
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
      await expectV2Preview(wizard);
      await wizard.getByRole("button", { name: "Create & Open Project" }).click();
      await wizard.waitFor({ state: "detached" });

      await page
        .getByRole("heading", { name: "Blank Vehicle Program" })
        .waitFor();
      expect(await page.getByTestId("status-git").textContent()).toContain(
        "main",
      );

      // Setup Guide auto-opens with 1 / 8 complete (Governance only; Zero Errors requires non-empty model)
      const guide = page.getByTestId("setup-guide");
      await guide.waitFor();
      expect(
        await guide.getByTestId("setup-guide-progress").textContent(),
      ).toContain("1 / 8");
      await verifyNewProject(page, cliBin, repoDir);
      const blank = JSON.parse(execFileSync(cliBin, ["check", repoDir, "--format", "json"], { encoding: "utf8" }));
      expect(blank.summary).toMatchObject({ errors: 0, warnings: 0 });

      await guide.getByRole("button", { name: "Collapse Setup Guide" }).click();
      const compact = guide.getByRole("button", { name: /1\/8 complete · Next: Physical Nodes/ });
      expect((await compact.boundingBox())!.height).toBeLessThan(40);
      await compact.click();

      // Helper to fill & submit entity creation modal (matches human-readable or YAML key labels)
      const submitCreate = async (
        modalName: string,
        fields: Array<[string | RegExp, string, "fill" | "select"]>,
      ) => {
        const dialog = page.getByRole("dialog", { name: modalName });
        await dialog.waitFor();
        for (const [label, value, kind] of fields) {
          const control =
            typeof label === "string"
              ? dialog.getByLabel(label, { exact: true })
              : dialog.getByLabel(label);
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
      expect(
        await page.getByRole("dialog", { name: "Create Team" }).getByLabel("ID", { exact: true }).inputValue(),
      ).toBe("team-1");
      await submitCreate("Create Team", [
        ["ID", "team-adas", "fill"],
        ["Name", "ADAS Team", "fill"],
        [/github_team/i, "@org/adas", "fill"],
      ]);
      await guide.getByRole("button", { name: "+ Domain" }).click();
      await submitCreate("Create Domain", [
        ["ID", "domain-adas", "fill"],
        ["Name", "ADAS", "fill"],
        [/default_owner/i, "team-adas", "select"],
      ]);

      // Step 2 (Physical Nodes): click milestone -> switches to Communication & creates Node 1 (checks dynamic Owner inheritance)
      await guide.getByTestId("setup-step-nodes").click();
      const firstNodeDialog = page.getByRole("dialog", { name: "Create Node" });
      expect(await firstNodeDialog.getByLabel("ID", { exact: true }).inputValue()).toBe("node-1");
      await firstNodeDialog.getByLabel("Domain", { exact: true }).selectOption("domain-adas");
      expect(
        await firstNodeDialog
          .getByLabel("Owner", { exact: true })
          .locator("option")
          .first()
          .textContent(),
      ).toBe("(inherit: domain-adas → team-adas)");
      await submitCreate("Create Node", [
        ["ID", "node-hpc", "fill"],
        ["Name", "Central HPC", "fill"],
        ["Kind", "ecu", "select"],
        ["Domain", "domain-adas", "select"],
        [/voltage_v/i, "12", "fill"],
        ["power_w (normal)", "30", "fill"],
        [/cpu_cores/i, "8", "fill"],
        [/ram_mb/i, "8192", "fill"],
      ]);
      await page.waitForFunction(() =>
        document
          .querySelector('[data-testid="setup-guide-progress"]')
          ?.textContent?.includes("3 / 8"),
      );

      await page.getByTestId("rf-node-node-hpc").waitFor();
      expect(await page.getByRole("checkbox", { name: "Show unconnected nodes (1)" }).isChecked()).toBe(false);

      // Step 3 (Communication) with only 1 Node and 0 Bus Networks guides creating a 2nd Node before Create Link
      await guide.getByTestId("setup-step-communication").click();
      await submitCreate("Create Node", [
        ["ID", "node-radar", "fill"],
        ["Name", "Front Radar", "fill"],
        ["Kind", "sensor", "select"],
        ["Domain", "domain-adas", "select"],
        [/voltage_v/i, "12", "fill"],
        ["power_w (normal)", "6", "fill"],
        [/cpu_cores/i, "2", "fill"],
        [/ram_mb/i, "512", "fill"],
      ]);

      await page.getByTestId("rf-node-node-radar").waitFor();
      expect(await page.getByTestId("rf-node-node-hpc").count()).toBe(0);

      // Step 3 (Communication): Bus Network (CAN-FD) + direct Ethernet Link via Setup Guide
      await guide.getByRole("button", { name: "+ Network" }).click();
      await submitCreate("Create Network", [
        ["ID", "net-canfd-front", "fill"],
        ["Name", "Front CAN-FD Bus", "fill"],
        ["Technology", "can_fd", "select"],
        ["Arbitration bitrate (kbps)", "500", "fill"],
        ["Data bitrate (kbps)", "2000", "fill"],
        [/max_bandwidth_mbps/i, "5", "fill"],
        ["Domain", "domain-adas", "select"],
      ]);
      await guide.getByTestId("setup-step-communication").click();
      await submitCreate("Create Link", [
        ["ID", "link-radar-hpc", "fill"],
        ["Name", "Radar to HPC", "fill"],
        [/from_node/i, "node-radar", "select"],
        [/to_node/i, "node-hpc", "select"],
        [/max_bandwidth_mbps/i, "100", "fill"],
        ["Domain", "domain-adas", "select"],
      ]);
      await guide.getByRole("button", { name: /Unattached.*Front CAN-FD Bus/ }).waitFor();
      await guide.getByTestId("setup-step-communication").click();
      await submitCreate("Create Link", [
        ["ID", "link-hpc-can", "fill"],
        [/from_node/i, "node-hpc", "select"],
        ["Network", "net-canfd-front", "select"],
        ["Domain", "domain-adas", "select"],
      ]);
      await page.waitForFunction(() =>
        document
          .querySelector('[data-testid="setup-guide-progress"]')
          ?.textContent?.includes("4 / 8"),
      );

      // Step 4 (Power): PowerRail then PowerChannel via Setup Guide
      await guide.getByTestId("setup-step-power").click();
      expect(
        await page
          .getByRole("tab", { name: "Power Topology" })
          .getAttribute("aria-selected"),
      ).toBe("true");
      await submitCreate("Create PowerRail", [
        ["ID", "rail-12v", "fill"],
        ["Name", "12V Primary Rail", "fill"],
        [/voltage_v/i, "12", "fill"],
        [/Max Current \(A\)/i, "100", "fill"],
        ["Domain", "domain-adas", "select"],
      ]);
      await guide.getByTestId("setup-step-power").click();
      const chDialog = page.getByRole("dialog", { name: "Create PowerChannel" });
      await chDialog.waitFor();
      await chDialog.getByLabel("ID", { exact: true }).fill("ch-adas");
      await chDialog.getByLabel("Name", { exact: true }).fill("ADAS Supply");
      await chDialog.getByLabel("Source", { exact: true }).selectOption("rail-12v");
      await chDialog.getByRole("checkbox", { name: /node-hpc/ }).check();
      await chDialog.getByLabel("Search Targets").fill("radar");
      await chDialog.getByRole("checkbox", { name: /node-radar/ }).check();
      await chDialog.getByLabel(/Max Current \(A\)/i).fill("20");
      await chDialog.getByLabel("Domain", { exact: true }).selectOption("domain-adas");
      await chDialog.getByRole("button", { name: "Create", exact: true }).click();
      await chDialog.waitFor({ state: "detached" });
      await page.waitForFunction(() =>
        document
          .querySelector('[data-testid="setup-guide-progress"]')
          ?.textContent?.includes("5 / 8"),
      );

      // Step 5 (Logical): 2 LogicalFunctions (Step 5 keeps + LogicalFunction primary while < 2 exist) + 1 Interface
      await guide.getByTestId("setup-step-logical").click();
      expect(
        await page
          .getByRole("tab", { name: "Logical Interfaces" })
          .getAttribute("aria-selected"),
      ).toBe("true");
      await submitCreate("Create LogicalFunction", [
        ["ID", "fn-perception", "fill"],
        ["Name", "Perception", "fill"],
        ["Domain", "domain-adas", "select"],
        [/cpu_cores/i, "2", "fill"],
        [/ram_mb/i, "1024", "fill"],
      ]);
      // Clicking Milestone 5 with 1 LogicalFunction still opens Create LogicalFunction
      await guide.getByTestId("setup-step-logical").click();
      await submitCreate("Create LogicalFunction", [
        ["ID", "fn-radar-drv", "fill"],
        ["Name", "Radar Driver", "fill"],
        ["Domain", "domain-adas", "select"],
        [/cpu_cores/i, "0.5", "fill"],
        [/ram_mb/i, "128", "fill"],
      ]);
      // Now with 2 LogicalFunctions, clicking Milestone 5 opens Create Interface
      await guide.getByTestId("setup-step-logical").click();
      const consumers = page.getByRole("dialog").getByRole("group", { name: "Consumers" });
      await consumers.getByRole("checkbox", { name: /fn-radar-drv/ }).uncheck();
      await consumers.getByRole("checkbox", { name: /fn-perception/ }).check();
      await submitCreate("Create Interface", [
        ["ID", "if-tracks", "fill"],
        ["Name", "Radar Tracks", "fill"],
        ["Kind", "service", "select"],
        ["Producer", "fn-radar-drv", "select"],
        [/avg_mbps/i, "10", "fill"],
        [/peak_mbps/i, "20", "fill"],
        ["Domain", "domain-adas", "select"],
      ]);
      await page.waitForFunction(() =>
        document
          .querySelector('[data-testid="setup-guide-progress"]')
          ?.textContent?.includes("6 / 8"),
      );

      // Step 6 (Allocations): keep both functions local to the HPC via Setup Guide & toolbar
      await guide.getByTestId("setup-step-allocations").click();
      expect(
        await page
          .getByRole("tab", { name: "Allocation & Load" })
          .getAttribute("aria-selected"),
      ).toBe("true");
      await submitCreate("Create Allocation", [
        ["ID", "alloc-perception", "fill"],
        [/LogicalFunction/i, "fn-perception", "select"],
        [/Target Node/i, "node-hpc", "select"],
        ["Domain", "domain-adas", "select"],
      ]);
      await page.getByRole("button", { name: "+ Add Allocation" }).click();
      expect(await page.getByRole("dialog").getByLabel(/LogicalFunction/i).inputValue()).toBe("fn-radar-drv");
      await submitCreate("Create Allocation", [
        ["ID", "alloc-radar", "fill"],
        [/Target Node/i, "node-hpc", "select"],
        ["Domain", "domain-adas", "select"],
      ]);

      await page.waitForFunction(() =>
        document
          .querySelector('[data-testid="setup-guide-progress"]')
          ?.textContent?.includes("8 / 8"),
      );

      // Step 8 (Zero Errors): collapse Details dock, click Milestone 8 -> reopens Details dock & reveals Problems in Budget
      const detailsBtn = page.getByRole("button", { name: "Details", exact: true });
      await detailsBtn.click();
      expect(await detailsBtn.getAttribute("aria-expanded")).toBe("false");
      await guide.getByTestId("setup-step-validation").click();
      await page.getByTestId("problems-section").waitFor({ state: "visible" });
      expect(await detailsBtn.getAttribute("aria-expanded")).toBe("true");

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
      ).toContain("8 / 8");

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
