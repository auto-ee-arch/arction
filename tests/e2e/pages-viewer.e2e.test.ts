import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildCli, fixtureRoot, workspaceRoot } from "./helpers";

const pagesDistDir = path.join(workspaceRoot, "apps/pages/dist");

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

interface StaticServer {
  baseUrl: string;
  close: () => Promise<void>;
}

async function startStaticServer(rootDir: string): Promise<StaticServer> {
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const relPath = decodeURIComponent(reqUrl.pathname).replace(/^\/+/, "");
    const targetPath = path.resolve(rootDir, relPath || "index.html");

    if (!targetPath.startsWith(path.resolve(rootDir))) {
      res.writeHead(403);
      res.end("Forbidden");
      return;
    }

    const filePath =
      fs.existsSync(targetPath) && fs.statSync(targetPath).isDirectory()
        ? path.join(targetPath, "index.html")
        : targetPath;

    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      res.writeHead(404);
      res.end("Not Found");
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      "content-type": MIME_TYPES[ext] ?? "application/octet-stream",
    });
    fs.createReadStream(filePath).pipe(res);
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

interface CompiledModelSummary {
  project: { id: string; name: string };
  status: string;
  summary: { errors: number; warnings: number };
  model: {
    nodes: Array<{ id: string }>;
    networks: Array<{ id: string }>;
    links: Array<{ id: string }>;
  };
}

function buildPagesSite(
  cliBin: string,
  projectDir: string,
  siteDir: string,
): CompiledModelSummary {
  fs.cpSync(pagesDistDir, siteDir, { recursive: true });
  const modelPath = path.join(siteDir, "model.json");
  execFileSync(cliBin, ["build-pages", projectDir, "--out", modelPath], {
    cwd: workspaceRoot,
    encoding: "utf-8",
  });
  return JSON.parse(fs.readFileSync(modelPath, "utf-8")) as CompiledModelSummary;
}

describe("Pages Static Bundle & Read-Only Shell (Playwright E2E)", () => {
  let cliBin: string;
  let browser: Browser;

  beforeAll(async () => {
    cliBin = buildCli();
    execFileSync("pnpm", ["--filter", "@arction/pages", "build"], {
      cwd: workspaceRoot,
      stdio: "inherit",
    });
    browser = await chromium.launch({ headless: true });
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
  });

  it(
    "renders minimal-project compiled bundle offline with layout overrides and zero outbound requests",
    async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arction-pages-min-"));
      let server: StaticServer | null = null;
      try {
        const projectCopy = path.join(tmpDir, "project");
        const siteDir = path.join(tmpDir, "site");
        fs.cpSync(fixtureRoot, projectCopy, { recursive: true });

        const layoutDir = path.join(projectCopy, ".arction/views");
        fs.mkdirSync(layoutDir, { recursive: true });
        fs.writeFileSync(
          path.join(layoutDir, "communication.layout.yaml"),
          `view: communication
nodes:
  node-ccu:
    x: 510
    y: 160
`,
        );

        const compiled = buildPagesSite(cliBin, projectCopy, siteDir);
        server = await startStaticServer(siteDir);

        const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
        const outboundRequests: string[] = [];
        const pageErrors: string[] = [];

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

        await page.goto(`${server.baseUrl}/`, { waitUntil: "networkidle" });
        await page.waitForSelector('[data-testid="communication-topology-view"][data-layout-ready="true"]');

        expect(pageErrors).toEqual([]);
        expect(outboundRequests).toEqual([]);

        // Strict read-only mode
        expect(await page.locator("main").getAttribute("data-arction-mode")).toBe("readonly");
        expect(await page.getByText("Mode: Read-Only Viewer").isVisible()).toBe(true);
        expect(
          await page.getByRole("button", { name: /save|edit|delete|add|create/i }).count(),
        ).toBe(0);

        // Layout override applied to node-ccu
        const ccu = page.getByTestId("rf-node-node-ccu");
        expect(await ccu.getAttribute("data-layout-source")).toBe("override");
        expect(await ccu.getAttribute("data-x")).toBe("510");
        expect(await ccu.getAttribute("data-y")).toBe("160");

        // Budget dashboard matches compiled model.json
        expect(await page.getByTestId("summary-error-count").textContent()).toBe(
          String(compiled.summary.errors),
        );
        expect(await page.getByTestId("summary-warning-count").textContent()).toBe(
          String(compiled.summary.warnings),
        );

        await page.close();
      } finally {
        if (server) {
          await server.close();
        }
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
    60_000,
  );

  it(
    "renders ee-arch-example2 compiled bundle with Communication Topology, search/filter, Budget dashboard, read-only enforcement, and zero outbound requests",
    async () => {
      const candidate =
        process.env.ARCTION_EXAMPLE2_DIR ?? path.resolve(workspaceRoot, "../ee-arch-example2");
      if (!fs.existsSync(path.join(candidate, "arction.yaml"))) {
        return;
      }

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arction-pages-ex2-"));
      let server: StaticServer | null = null;
      try {
        const projectCopy = path.join(tmpDir, "ee-arch-example2");
        const siteDir = path.join(tmpDir, "site");
        fs.cpSync(candidate, projectCopy, {
          recursive: true,
          filter: (src) => !src.includes(`${path.sep}.git`),
        });

        // Add a .layout.yaml override to verify coordinate overlay end-to-end
        const layoutDir = path.join(projectCopy, ".arction/views");
        fs.mkdirSync(layoutDir, { recursive: true });
        fs.writeFileSync(
          path.join(layoutDir, "communication.layout.yaml"),
          `view: communication
nodes:
  node-ccu:
    x: 640
    y: 180
`,
        );

        const compiled = buildPagesSite(cliBin, projectCopy, siteDir);
        expect(compiled.summary.errors).toBe(0);
        expect(compiled.summary.warnings).toBe(2);

        server = await startStaticServer(siteDir);
        const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });

        const requestedUrls: string[] = [];
        const outboundRequests: string[] = [];
        const pageErrors: string[] = [];

        page.on("request", (req) => {
          const url = req.url();
          requestedUrls.push(url);
          if (
            !url.startsWith(server!.baseUrl) &&
            !url.startsWith("data:") &&
            !url.startsWith("blob:")
          ) {
            outboundRequests.push(url);
          }
        });
        page.on("pageerror", (err) => pageErrors.push(err.message));

        await page.goto(`${server.baseUrl}/`, { waitUntil: "networkidle" });
        await page.waitForSelector('[data-testid="communication-topology-view"][data-layout-ready="true"]');

        // Zero external CDN/font/API requests and zero runtime page errors
        expect(pageErrors).toEqual([]);
        expect(outboundRequests).toEqual([]);
        expect(requestedUrls.some((u) => u.endsWith("/model.json"))).toBe(true);

        // Project title and strict read-only shell enforcement
        expect(
          await page
            .getByRole("heading", {
              name: "Central Compute + Front/Rear Zonal E/E Reference Architecture",
            })
            .isVisible(),
        ).toBe(true);
        expect(await page.locator("main").getAttribute("data-arction-mode")).toBe("readonly");
        expect(
          await page.getByRole("button", { name: /save|edit|delete|add|create/i }).count(),
        ).toBe(0);

        // Communication Topology renders Nodes, Networks, Links, layout override, and bandwidth status
        const ccuNode = page.getByTestId("rf-node-node-ccu");
        expect(await ccuNode.isVisible()).toBe(true);
        expect(await ccuNode.getAttribute("data-layout-source")).toBe("override");
        expect(await ccuNode.getAttribute("data-x")).toBe("640");
        expect(await ccuNode.getAttribute("data-y")).toBe("180");

        const canfdFront = page.getByTestId("rf-node-net-canfd-front");
        expect(await canfdFront.isVisible()).toBe(true);
        expect(await canfdFront.getAttribute("data-status")).toBe("warning");
        expect(await canfdFront.textContent()).toContain("76.3%");

        const ethBackbone = page.getByTestId("rf-node-net-eth-backbone");
        expect(await ethBackbone.getAttribute("data-status")).toBe("ok");

        // All Links rendered as React Flow edges
        expect(await page.locator(".react-flow__edge").count()).toBe(compiled.model.links.length);

        // Read-only drag check: dragging a node must NOT move it relative to the graph
        const ccuWrapper = page.locator('.react-flow__node[data-id="node-ccu"]');
        const transformBefore = await ccuWrapper.evaluate((el) => (el as HTMLElement).style.transform);
        const beforeCcuBox = await ccuNode.boundingBox();
        const beforeCanfdBox = await canfdFront.boundingBox();
        expect(beforeCcuBox).not.toBeNull();
        expect(beforeCanfdBox).not.toBeNull();
        if (beforeCcuBox && beforeCanfdBox) {
          await page.mouse.move(
            beforeCcuBox.x + beforeCcuBox.width / 2,
            beforeCcuBox.y + beforeCcuBox.height / 2,
          );
          await page.mouse.down();
          await page.mouse.move(beforeCcuBox.x + 120, beforeCcuBox.y + 80, { steps: 5 });
          await page.mouse.up();
          const transformAfter = await ccuWrapper.evaluate(
            (el) => (el as HTMLElement).style.transform,
          );
          expect(transformAfter).toBe(transformBefore);
          const afterCcuBox = await ccuNode.boundingBox();
          const afterCanfdBox = await canfdFront.boundingBox();
          expect(afterCcuBox!.x - afterCanfdBox!.x).toBeCloseTo(
            beforeCcuBox.x - beforeCanfdBox.x,
            0,
          );
          expect(afterCcuBox!.y - afterCanfdBox!.y).toBeCloseTo(
            beforeCcuBox.y - beforeCanfdBox.y,
            0,
          );
        }

        // Budget dashboard matches model.json figures & Warning/Error counts
        const dashboard = page.getByTestId("budget-dashboard");
        expect(await dashboard.getByTestId("summary-status").textContent()).toBe("WARNING");
        expect(await dashboard.getByTestId("summary-error-count").textContent()).toBe("0");
        expect(await dashboard.getByTestId("summary-warning-count").textContent()).toBe("2");

        const netSection = dashboard.getByTestId("budget-network-section");
        expect(await netSection.textContent()).toContain("net-canfd-front");
        expect(await netSection.textContent()).toContain("76.3%");

        const computeSection = dashboard.getByTestId("budget-compute-section");
        expect(await computeSection.textContent()).toContain("part-adas-soc");
        expect(await computeSection.textContent()).toContain("76.0%");

        // PowerMode switching to sleep displays quiescent current utilization
        const powerSection = dashboard.getByTestId("budget-power-section");
        await powerSection.getByLabel("Power Mode").selectOption("sleep");
        expect(await powerSection.textContent()).toContain("rail-12v-aux");
        expect(await powerSection.textContent()).toContain("22.5%");
        expect(await powerSection.textContent()).toContain("0.018 A");

        // Global search
        const searchBox = page.getByRole("searchbox", { name: /search/i });
        await searchBox.fill("CAN-FD");
        const results = page.getByTestId("search-results");
        expect(await results.textContent()).toContain("Front Zone CAN-FD Bus");
        expect(await results.textContent()).not.toContain("Automotive Ethernet 10G Backbone");

        // Domain filter -> ADAS narrows both explorer and topology canvas
        await searchBox.fill("");
        await page.getByLabel("Domain Filter").selectOption("domain-adas");
        await page.waitForFunction(
          () => !document.querySelector('[data-testid="rf-node-node-bms-ecu"]'),
        );
        expect(await results.textContent()).toContain("Front 8MP ADAS Camera");
        expect(await results.textContent()).not.toContain("Battery Management System");
        expect(await page.getByTestId("rf-node-node-front-camera").isVisible()).toBe(true);
        expect(await page.getByTestId("rf-node-node-bms-ecu").count()).toBe(0);

        // Team filter -> Powertrain narrows explorer and topology canvas
        await page.getByLabel("Domain Filter").selectOption("");
        await page.getByLabel("Team Filter").selectOption("team-powertrain");
        await page.waitForFunction(
          () => !document.querySelector('[data-testid="rf-node-node-front-camera"]'),
        );
        expect(await page.getByTestId("rf-node-node-bms-ecu").isVisible()).toBe(true);
        expect(await page.getByTestId("rf-node-node-front-camera").count()).toBe(0);

        // Confirm zero outbound requests even after all interactions
        expect(outboundRequests).toEqual([]);

        await page.close();
      } finally {
        if (server) {
          await server.close();
        }
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
    60_000,
  );
});
