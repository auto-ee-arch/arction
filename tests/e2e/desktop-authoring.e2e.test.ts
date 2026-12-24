import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import YAML from "yaml";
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

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf-8",
  });
}

function copyDirRecursive(src: string, dst: string): void {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const dstPath = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, dstPath);
    } else {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

function buildSnapshotFromRepo(cliBin: string, repoDir: string) {
  const outPath = path.join(
    os.tmpdir(),
    `arction-e2e-bundle-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`,
  );
  try {
    execFileSync(cliBin, ["build-pages", repoDir, "--out", outPath], {
      cwd: workspaceRoot,
      encoding: "utf-8",
    });
    const bundle = JSON.parse(fs.readFileSync(outPath, "utf-8")) as Record<
      string,
      unknown
    >;
    const porcelain = runGit(repoDir, ["status", "--porcelain"]).trim();
    const modifiedFiles = porcelain ? porcelain.split(/\r?\n/).length : 0;
    const branch = runGit(repoDir, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
    return {
      project_path: repoDir,
      bundle,
      git_status: {
        is_git_repo: true,
        branch,
        modified_files: modifiedFiles,
        repo_root: repoDir,
      },
      loaded_at_ms: Date.now(),
    };
  } finally {
    fs.rmSync(outPath, { force: true });
  }
}

describe("Arction Desktop bidirectional authoring E2E against a real temporary Git repository", () => {
  let browser: Browser;
  let cliBin: string;

  beforeAll(async () => {
    cliBin = buildCli();
    expect(
      fs.existsSync(path.join(desktopDistDir, "index.html")),
      "apps/desktop/dist must be built before running desktop authoring E2E tests",
    ).toBe(true);
    browser = await chromium.launch({ headless: true });
  });

  afterAll(async () => {
    if (browser) {
      await browser.close();
    }
  });

  it("verifies round-trip form edits, canvas drag layout save/reset, relation creation, CodeMirror 6 YAML editing, zero visual coords in semantic YAML, and clean minimal git diff", async () => {
    const tmpRepo = fs.mkdtempSync(
      path.join(os.tmpdir(), "arction-authoring-git-e2e-"),
    );
    let server: StaticServer | null = null;

    try {
      copyDirRecursive(fixtureRoot, tmpRepo);
      const adasPath = path.join(tmpRepo, "logical/adas.yaml");
      const commentedAdas = [
        "# ADAS logical contracts (must be preserved)",
        "functions:",
        "  # Perception pipeline",
        "  - id: fn-perception",
        "    name: Perception",
        "    domain: domain-adas",
        "  - id: fn-planning",
        "    name: Planning",
        "    domain: domain-adas",
        "interfaces:",
        "  - id: if-object-list",
        "    name: Object List",
        "    kind: service",
        "    domain: domain-adas",
        "    producer: fn-perception",
        "    consumers:",
        "      - fn-planning",
        "    avg_mbps: 10.0",
        "    peak_mbps: 20.0",
        "",
      ].join("\n");
      fs.writeFileSync(adasPath, commentedAdas, "utf-8");

      runGit(tmpRepo, ["init", "-b", "main"]);
      runGit(tmpRepo, ["config", "user.email", "architect@example.com"]);
      runGit(tmpRepo, ["config", "user.name", "E/E Architect"]);
      runGit(tmpRepo, ["add", "."]);
      runGit(tmpRepo, ["commit", "-m", "Baseline architecture"]);

      const conf = JSON.parse(fs.readFileSync(tauriConfPath, "utf-8")) as {
        app?: { security?: { csp?: string } };
      };
      const configuredCsp = conf.app?.security?.csp ?? "";

      server = await startStaticServer(desktopDistDir, {
        "content-security-policy": configuredCsp,
      });
      const context = await browser.newContext({
        viewport: { width: 1440, height: 900 },
      });
      const page = await context.newPage();
      page.setDefaultTimeout(8000);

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
      page.on("pageerror", (err) => pageErrors.push(err.message));
      page.on("console", (msg) => {
        if (
          msg.type() === "error" &&
          /content security policy/i.test(msg.text())
        ) {
          cspViolations.push(msg.text());
        }
      });

      // Bridge desktop IPC invocations in Playwright to real temp Git repo files + real arction-cli
      await page.exposeFunction(
        "__arctionE2eInvoke",
        (cmd: string, args: Record<string, unknown> = {}) => {
          if (cmd === "get_initial_project_path") {
            return tmpRepo;
          }
          if (cmd === "open_project" || cmd === "reload_project") {
            return buildSnapshotFromRepo(cliBin, tmpRepo);
          }
          if (cmd === "get_git_status") {
            return buildSnapshotFromRepo(cliBin, tmpRepo).git_status;
          }
          if (cmd === "close_project") {
            return null;
          }
          if (cmd === "patch_entity_fields") {
            const entityId = String(args.entityId);
            const patches = args.patches as Array<{
              path: string[];
              op: "set" | "remove";
              value?: unknown;
            }>;
            let content = fs.readFileSync(adasPath, "utf-8");
            for (const p of patches) {
              const field = p.path[p.path.length - 1];
              if (["x", "y", "width", "height"].includes(field)) {
                throw new Error(`Forbidden visual field '${field}'`);
              }
              if (p.op === "set" && field === "peak_mbps") {
                content = content.replace(
                  /peak_mbps:\s*[0-9.]+/,
                  `peak_mbps: ${String(p.value)}`,
                );
              }
            }
            fs.writeFileSync(adasPath, content, "utf-8");
            return {
              outcome: {
                entity_id: entityId,
                kind: "interface",
                file: "logical/adas.yaml",
                span: { start_line: 11, end_line: 19 },
              },
              snapshot: buildSnapshotFromRepo(cliBin, tmpRepo),
            };
          }
          if (cmd === "create_entity") {
            const kind = String(args.kind);
            const data = args.data as Record<string, unknown>;
            if (kind === "interface") {
              const current = fs.readFileSync(adasPath, "utf-8");
              const consumers = Array.isArray(data.consumers)
                ? data.consumers.map((c) => `      - ${String(c)}`).join("\n")
                : "";
              const snippet = [
                `  - id: ${String(data.id)}`,
                `    name: ${String(data.name)}`,
                `    kind: ${String(data.kind ?? "service")}`,
                ...(data.domain ? [`    domain: ${String(data.domain)}`] : []),
                ...(data.producer
                  ? [`    producer: ${String(data.producer)}`]
                  : []),
                ...(consumers ? ["    consumers:", consumers] : []),
                ...(data.avg_mbps != null
                  ? [`    avg_mbps: ${String(data.avg_mbps)}`]
                  : []),
                ...(data.peak_mbps != null
                  ? [`    peak_mbps: ${String(data.peak_mbps)}`]
                  : []),
                "",
              ].join("\n");
              fs.writeFileSync(adasPath, `${current}${snippet}`, "utf-8");
            }
            return {
              outcome: {
                entity_id: String(data.id),
                kind,
                file: "logical/adas.yaml",
                span: { start_line: 20, end_line: 28 },
              },
              snapshot: buildSnapshotFromRepo(cliBin, tmpRepo),
            };
          }
          if (cmd === "upsert_view_layout") {
            const view = String(args.view);
            const nodes = args.nodes as Record<
              string,
              { x: number; y: number }
            >;
            const viewsDir = path.join(tmpRepo, ".arction/views");
            fs.mkdirSync(viewsDir, { recursive: true });
            const layoutPath = path.join(viewsDir, `${view}.layout.yaml`);
            const existing = fs.existsSync(layoutPath)
              ? (YAML.parse(fs.readFileSync(layoutPath, "utf-8")) as {
                  view?: string;
                  nodes?: Record<string, { x: number; y: number }>;
                })
              : { view, nodes: {} };
            const merged = {
              view,
              nodes: { ...(existing.nodes ?? {}), ...nodes },
            };
            fs.writeFileSync(layoutPath, YAML.stringify(merged), "utf-8");
            return {
              layout: merged,
              snapshot: buildSnapshotFromRepo(cliBin, tmpRepo),
            };
          }
          if (cmd === "reset_view_layout") {
            const view = String(args.view);
            const layoutPath = path.join(
              tmpRepo,
              ".arction/views",
              `${view}.layout.yaml`,
            );
            const existed = fs.existsSync(layoutPath);
            if (existed) {
              fs.unlinkSync(layoutPath);
            }
            return {
              removed: existed,
              snapshot: buildSnapshotFromRepo(cliBin, tmpRepo),
            };
          }
          if (cmd === "read_project_file") {
            const relPath = String(args.relPath);
            const fullPath = path.join(tmpRepo, relPath);
            return {
              rel_path: relPath,
              content: fs.readFileSync(fullPath, "utf-8"),
            };
          }
          if (cmd === "write_project_file") {
            const relPath = String(args.relPath);
            const content = String(args.content);
            const fullPath = path.join(tmpRepo, relPath);
            fs.writeFileSync(fullPath, content, "utf-8");
            return {
              rel_path: relPath,
              content,
              snapshot: buildSnapshotFromRepo(cliBin, tmpRepo),
            };
          }
          return null;
        },
      );

      await page.addInitScript(() => {
        const win = window as unknown as Record<string, unknown>;
        win.__TAURI_INTERNALS__ = {
          transformCallback: () => 1,
          unregisterCallback: () => {},
          invoke: async (cmd: string, args?: Record<string, unknown>) => {
            if (cmd.startsWith("plugin:event|")) {
              return 1;
            }
            const bridge = win.__arctionE2eInvoke as (
              cmd: string,
              args?: Record<string, unknown>,
            ) => Promise<unknown>;
            return bridge(cmd, args ?? {});
          },
        };
      });

      await page.goto(server.baseUrl, { waitUntil: "networkidle" });
      await page
        .getByRole("heading", { name: "Minimal Zonal E/E Fixture" })
        .waitFor();

      // 1) Round-trip Inspector Form edit on if-object-list -> minimal diff & comments preserved
      await page
        .getByTestId("search-results")
        .getByRole("button", { name: /Object List/i })
        .click();
      const form = page.getByTestId("entity-authoring-form");
      await form.getByLabel("peak_mbps").fill("36.5");
      await form.getByRole("button", { name: "Save Changes" }).click();

      await page.waitForFunction(() => {
        const status = document.querySelector('[data-testid="status-git"]');
        return status?.textContent?.includes("1 modified") ?? false;
      });

      const afterFormYaml = fs.readFileSync(adasPath, "utf-8");
      expect(afterFormYaml).toContain("# ADAS logical contracts (must be preserved)");
      expect(afterFormYaml).toContain("# Perception pipeline");
      expect(afterFormYaml).toContain("peak_mbps: 36.5");
      expect(afterFormYaml).not.toMatch(/^\s*(x|y|width|height):/m);
      expect(runGit(tmpRepo, ["diff", "--name-only"]).trim()).toBe(
        "logical/adas.yaml",
      );

      // 2) Switch to Logical Interfaces, drag fn-perception node -> saves ONLY .arction/views/logical.layout.yaml
      await page.getByRole("tab", { name: "Logical Interfaces" }).click();
      const perceptionNode = page.getByTestId("rf-node-fn-perception");
      await perceptionNode.waitFor();
      await page.locator(".react-flow__edge-path").first().waitFor({
        state: "attached",
      });
      const edgeCountBeforeDrag = await page
        .locator(".react-flow__edge-path")
        .count();
      expect(edgeCountBeforeDrag).toBeGreaterThan(0);

      const box = await perceptionNode.boundingBox();
      expect(box).not.toBeNull();

      await page.mouse.move(box!.x + box!.width / 2, box!.y + 20);
      await page.mouse.down();
      await page.mouse.move(box!.x + box!.width / 2 + 120, box!.y + 90, {
        steps: 8,
      });
      // Edges MUST stay visible even mid-drag!
      expect(
        await page.locator(".react-flow__edge-path").count(),
      ).toBe(edgeCountBeforeDrag);
      await page.mouse.up();

      const logicalLayoutPath = path.join(
        tmpRepo,
        ".arction/views/logical.layout.yaml",
      );
      await page.waitForFunction(() => {
        const el = document.querySelector(
          '[data-testid="rf-node-fn-perception"]',
        );
        return el?.getAttribute("data-layout-source") === "override";
      });
      // Edges MUST remain visible immediately after drag without switching tabs!
      expect(
        await page.locator(".react-flow__edge-path").count(),
      ).toBe(edgeCountBeforeDrag);
      const pathD = await page
        .locator(".react-flow__edge-path")
        .first()
        .getAttribute("d");
      expect(pathD).toBeTruthy();
      expect(fs.existsSync(logicalLayoutPath)).toBe(true);
      const layoutYaml = fs.readFileSync(logicalLayoutPath, "utf-8");
      expect(layoutYaml).toContain("fn-perception:");
      // Semantic YAML files still have ZERO visual coordinates
      expect(fs.readFileSync(adasPath, "utf-8")).not.toMatch(
        /^\s*(x|y|width|height):/m,
      );

      // Reset Auto-Layout removes .arction/views/logical.layout.yaml
      await page.getByTestId("reset-layout-logical").click();
      await page.waitForFunction(() => {
        const btn = document.querySelector(
          '[data-testid="reset-layout-logical"]',
        ) as HTMLButtonElement | null;
        return btn?.disabled === true;
      });
      expect(fs.existsSync(logicalLayoutPath)).toBe(false);

      // 3) Create a new Interface relation directly in the UI
      await page.getByRole("button", { name: "+ Add Interface" }).click();
      const dialog = page.getByRole("dialog", { name: "Create Interface" });
      await dialog.getByLabel("id", { exact: true }).fill("if-trajectory");
      await dialog.getByLabel("name", { exact: true }).fill("Planned Trajectory");
      await dialog.getByLabel("producer", { exact: true }).selectOption("fn-planning");
      await dialog.getByLabel(/consumer/i).fill("fn-perception");
      await dialog.getByLabel("avg_mbps").fill("4");
      await dialog.getByLabel("peak_mbps").fill("8");
      await dialog.getByRole("button", { name: "Create" }).click();

      await page
        .getByTestId("search-results")
        .getByRole("button", { name: /Planned Trajectory/i })
        .waitFor();

      // 4) Open linked CodeMirror 6 YAML pane from inspector -> highlights entity line & allows direct YAML edit
      await page
        .getByTestId("search-results")
        .getByRole("button", { name: /^Perception/i })
        .click();
      await page
        .getByTestId("entity-inspector")
        .getByRole("button", { name: "View in YAML" })
        .click();

      const yamlPane = page.getByTestId("yaml-source-pane");
      await yamlPane.locator(".cm-editor").waitFor();
      await yamlPane.locator(".arction-cm-entity-line").first().waitFor();
      expect(await yamlPane.getByTestId("yaml-active-span").textContent()).toContain(
        "L4",
      );

      // Direct edit inside CodeMirror 6 and Save YAML
      const cmContent = yamlPane.locator(".cm-content");
      await cmContent.click();
      await page.keyboard.press("End");
      await page.keyboard.type(" # edited-in-cm");
      await yamlPane.getByRole("button", { name: "Save YAML" }).click();

      await page.waitForFunction(() => {
        return !document.querySelector('[data-testid="yaml-dirty-indicator"]');
      });

      const finalAdasYaml = fs.readFileSync(adasPath, "utf-8");
      expect(finalAdasYaml).toContain("# edited-in-cm");
      expect(finalAdasYaml).toContain("id: if-trajectory");

      // Validate the mutated real Git repository with arction-cli check
      const checkOut = execFileSync(cliBin, ["check", tmpRepo, "--format", "json"], {
        cwd: workspaceRoot,
        encoding: "utf-8",
      });
      const checkReport = JSON.parse(checkOut) as { status: string };
      expect(checkReport.status).toBe("ok");

      // Clean minimal git diff: only logical/adas.yaml modified, zero visual coordinates anywhere
      expect(runGit(tmpRepo, ["diff", "--name-only"]).trim()).toBe(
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
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
  });
});
