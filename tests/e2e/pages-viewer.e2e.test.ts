import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser, type Page } from "playwright";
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
    functions: Array<{ id: string }>;
    interfaces: Array<{ id: string; consumers: string[] }>;
    nodes: Array<{ id: string }>;
    networks: Array<{ id: string }>;
    links: Array<{ id: string }>;
    power_rails: Array<{ id: string }>;
    power_channels: Array<{ id: string }>;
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

interface ServedSiteContext {
  page: Page;
  compiled: CompiledModelSummary;
  requestedUrls: string[];
  outboundRequests: string[];
  pageErrors: string[];
}

async function withServedPagesSite(
  options: {
    browser: Browser;
    cliBin: string;
    tmpPrefix: string;
    sourceProjectDir: string;
    layoutYaml: string;
  },
  run: (ctx: ServedSiteContext) => Promise<void>,
): Promise<void> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), options.tmpPrefix));
  let server: StaticServer | null = null;
  let page: Page | null = null;

  try {
    const projectCopy = path.join(tmpDir, "project");
    const siteDir = path.join(tmpDir, "site");
    fs.cpSync(options.sourceProjectDir, projectCopy, {
      recursive: true,
      filter: (src) => !src.includes(`${path.sep}.git`),
    });

    const layoutDir = path.join(projectCopy, ".arction/views");
    fs.mkdirSync(layoutDir, { recursive: true });
    fs.writeFileSync(path.join(layoutDir, "communication.layout.yaml"), options.layoutYaml);

    const compiled = buildPagesSite(options.cliBin, projectCopy, siteDir);
    server = await startStaticServer(siteDir);

    page = await options.browser.newPage({ viewport: { width: 1440, height: 900 } });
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
    await page.waitForSelector(
      '[data-testid="communication-topology-view"][data-layout-ready="true"]',
    );

    await run({ page, compiled, requestedUrls, outboundRequests, pageErrors });
  } finally {
    if (page) {
      await page.close();
    }
    if (server) {
      await server.close();
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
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
      await withServedPagesSite(
        {
          browser,
          cliBin,
          tmpPrefix: "arction-pages-min-",
          sourceProjectDir: fixtureRoot,
          layoutYaml: `view: communication
nodes:
  node-ccu:
    x: 510
    y: 160
`,
        },
        async ({ page, compiled, outboundRequests, pageErrors }) => {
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
        },
      );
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

      await withServedPagesSite(
        {
          browser,
          cliBin,
          tmpPrefix: "arction-pages-ex2-",
          sourceProjectDir: candidate,
          layoutYaml: `view: communication
nodes:
  node-ccu:
    x: 640
    y: 180
`,
        },
        async ({ page, compiled, requestedUrls, outboundRequests, pageErrors }) => {
          expect(compiled.summary.errors).toBe(0);
          expect(compiled.summary.warnings).toBe(2);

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
          expect(await canfdFront.getAttribute("data-network-topology")).toBe("bus");
          expect(await canfdFront.textContent()).toContain("76.3%");

          // Integrated switch is nested inside node-ccu with multi-rate ports (including spare ports)
          expect(await ccuNode.getAttribute("data-integrated-host")).toBe("true");
          const ethSwitch = page.getByTestId("rf-node-node-eth-switch");
          expect(await ethSwitch.isVisible()).toBe(true);
          expect(await ethSwitch.getAttribute("data-node-kind")).toBe("switch");
          expect(await ethSwitch.getAttribute("data-parent-id")).toBe("node-ccu");
          expect(await ethSwitch.textContent()).toContain("2.5GBASE-T1");
          expect(await ethSwitch.textContent()).toContain("1000BASE-T1");
          expect(await ethSwitch.textContent()).toContain("100BASE-T1");
          expect(await ethSwitch.textContent()).toContain("100BASE-TX");

          // Verify side port handles align directly to the vertical center of their port chips (<= 2.5px)
          const portAlignment = await page.evaluate(() => {
            const chips = Array.from(
              document.querySelectorAll(
                '[data-testid="communication-topology-view"] .arction-port-chip',
              ),
            );
            const misaligned: Array<{ portId: string; delta: number }> = [];
            let checked = 0;
            for (const chip of chips) {
              const handle = chip.querySelector(".react-flow__handle") as HTMLElement | null;
              if (!handle) continue;
              checked += 1;
              const chipRect = chip.getBoundingClientRect();
              const handleRect = handle.getBoundingClientRect();
              const chipCy = chipRect.top + chipRect.height / 2;
              const handleCy = handleRect.top + handleRect.height / 2;
              const delta = Math.abs(chipCy - handleCy);
              if (delta > 2.5) {
                misaligned.push({
                  portId: chip.getAttribute("data-port-id") ?? "unknown",
                  delta,
                });
              }
            }
            return { checked, misaligned };
          });
          expect(portAlignment.checked).toBeGreaterThanOrEqual(8);
          expect(portAlignment.misaligned).toEqual([]);

          // All Links rendered as React Flow edges
          expect(await page.locator(".react-flow__edge").count()).toBe(compiled.model.links.length);

          // Verify Communication Topology edges do not slice through unrelated cards (non-ancestor/non-endpoint)
          const commCrossings = await page.evaluate(() => {
            const view = document.querySelector('[data-testid="communication-topology-view"]');
            if (!view) return ["missing-view"];
            const cards = Array.from(
              view.querySelectorAll('[data-node-id]'),
            )
              .filter((el) => el.getAttribute("data-integrated-host") !== "true")
              .map((el) => ({
                id: el.getAttribute("data-node-id") ?? "",
                parentId: el.getAttribute("data-parent-id") ?? "",
                rect: el.getBoundingClientRect(),
              }));
            const edges = Array.from(view.querySelectorAll(".react-flow__edge"));
            const hits: string[] = [];
            for (const edge of edges) {
              const path = edge.querySelector(".react-flow__edge-path") as SVGPathElement | null;
              if (!path) continue;
              const len = path.getTotalLength();
              if (!Number.isFinite(len) || len < 10) continue;
              const ctm = path.getScreenCTM();
              if (!ctm) continue;
              const toScreen = (pt: DOMPoint) => ({
                x: pt.x * ctm.a + pt.y * ctm.c + ctm.e,
                y: pt.x * ctm.b + pt.y * ctm.d + ctm.f,
              });
              const sScr = toScreen(path.getPointAtLength(0));
              const eScr = toScreen(path.getPointAtLength(len));
              const endpointCards = new Set(
                cards
                  .filter(
                    (c) =>
                      (sScr.x >= c.rect.left - 10 &&
                        sScr.x <= c.rect.right + 10 &&
                        sScr.y >= c.rect.top - 10 &&
                        sScr.y <= c.rect.bottom + 10) ||
                      (eScr.x >= c.rect.left - 10 &&
                        eScr.x <= c.rect.right + 10 &&
                        eScr.y >= c.rect.top - 10 &&
                        eScr.y <= c.rect.bottom + 10),
                  )
                  .map((c) => c.id),
              );
              const samples = 24;
              for (let i = 2; i < samples - 1; i += 1) {
                const pt = toScreen(path.getPointAtLength((len * i) / samples));
                for (const card of cards) {
                  if (endpointCards.has(card.id)) continue;
                  if (
                    pt.x > card.rect.left + 4 &&
                    pt.x < card.rect.right - 4 &&
                    pt.y > card.rect.top + 4 &&
                    pt.y < card.rect.bottom - 4
                  ) {
                    hits.push(`${edge.getAttribute("data-id") ?? "?"}->${card.id}`);
                    break;
                  }
                }
              }
            }
            return [...new Set(hits)];
          });
          expect(commCrossings).toEqual([]);

          // Multi-select Network filter in Communication Topology retains attached direct P2P links
          const netFilterBar = page.getByTestId("network-filter-bar");
          await netFilterBar.locator('[data-network-filter-id="net-canfd-front"]').click();
          await page.waitForFunction(
            () => !document.querySelector('[data-testid="rf-node-node-eth-switch"]'),
          );
          expect(await page.getByTestId("rf-node-net-canfd-front").isVisible()).toBe(true);
          expect(await page.getByTestId("rf-node-node-zcu-front").isVisible()).toBe(true);
          expect(await page.getByTestId("rf-node-node-front-camera").isVisible()).toBe(true);
          expect(await page.getByTestId("rf-node-node-eth-switch").count()).toBe(0);
          expect(await page.getByTestId("rf-node-net-canfd-rear").count()).toBe(0);
          await netFilterBar.getByRole("button", { name: /^All/i }).click();
          await page.waitForSelector('[data-testid="rf-node-node-eth-switch"]');

          // Read-only drag check: dragging a node must NOT move it relative to the graph
          const ccuWrapper = page.locator('.react-flow__node[data-id="node-ccu"]');
          const transformBefore = await ccuWrapper.evaluate(
            (el) => (el as HTMLElement).style.transform,
          );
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

          // PowerMode switching to sleep displays quiescent current AND keeps all PowerChannels visible
          const powerSection = dashboard.getByTestId("budget-power-section");
          await powerSection.getByLabel("Power Mode").selectOption("sleep");
          expect(await powerSection.textContent()).toContain("rail-12v-aux");
          expect(await powerSection.textContent()).toContain("22.5%");
          expect(await powerSection.textContent()).toContain("0.018 A");
          expect(await powerSection.locator(".arction-budget-row--sub").count()).toBe(
            compiled.model.power_channels.length,
          );

          // Global search (including Link highlighting)
          const searchBox = page.getByRole("searchbox", { name: /search/i });
          await searchBox.fill("CAN-FD");
          const results = page.getByTestId("search-results");
          expect(await results.textContent()).toContain("Front Zone CAN-FD Bus");
          expect(await results.textContent()).not.toContain("Automotive Ethernet 10G Backbone");
          expect(await page.locator(".react-flow__edge.arction-rf-edge--highlighted").count()).toBeGreaterThan(0);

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
        },
      );
    },
    60_000,
  );

  it(
    "verifies all four interactive views, PowerMode switching, N-1 redundancy, nested Allocation bars, inspector drawer, traceability chains, and strict read-only zero-network behavior on ee-arch-example2",
    async () => {
      const candidate =
        process.env.ARCTION_EXAMPLE2_DIR ?? path.resolve(workspaceRoot, "../ee-arch-example2");
      if (!fs.existsSync(path.join(candidate, "arction.yaml"))) {
        return;
      }

      await withServedPagesSite(
        {
          browser,
          cliBin,
          tmpPrefix: "arction-pages-4views-",
          sourceProjectDir: candidate,
          layoutYaml: `view: communication
nodes:
  node-ccu:
    x: 640
    y: 180
`,
        },
        async ({ page, compiled, outboundRequests, pageErrors }) => {
          const tablist = page.getByRole("tablist", { name: /architecture views/i });

          // 1. Switch to Logical Interfaces view
          await tablist.getByRole("tab", { name: "Logical Interfaces" }).click();
          await page.waitForSelector(
            '[data-testid="logical-interfaces-view"][data-layout-ready="true"]',
          );

          expect(await page.getByTestId("rf-node-fn-camera-capture").isVisible()).toBe(true);
          expect(await page.getByTestId("rf-node-fn-perception").getAttribute("data-status")).toBe(
            "warning",
          );
          expect(await page.getByTestId("rf-node-fn-cluster-hmi").getAttribute("data-status")).toBe(
            "ok",
          );
          const expectedLogicalEdges = compiled.model.interfaces.reduce(
            (acc, iface) => acc + iface.consumers.length,
            0,
          );
          await page.waitForFunction(
            (expected) => document.querySelectorAll(".react-flow__edge").length === expected,
            expectedLogicalEdges,
          );
          expect(await page.locator(".react-flow__edge").count()).toBe(expectedLogicalEdges);

          // Directed arrowheads exist on Logical Interfaces edges and hovering shows edge tooltip
          const logicalMarkerCount = await page.evaluate(() => {
            const paths = Array.from(document.querySelectorAll(".react-flow__edge-path"));
            return paths.filter((p) => p.getAttribute("marker-end")).length;
          });
          expect(logicalMarkerCount).toBe(expectedLogicalEdges);

          // Verify Logical Interfaces orthogonal edges do not slice through unrelated function cards
          const logicalCrossings = await page.evaluate(() => {
            const cards = Array.from(
              document.querySelectorAll('[data-testid="logical-interfaces-view"] .arction-rf-node'),
            ).map((el) => ({
              id: el.getAttribute("data-node-id") ?? "",
              rect: el.getBoundingClientRect(),
            }));
            const edges = Array.from(
              document.querySelectorAll('[data-testid="logical-interfaces-view"] .react-flow__edge'),
            );
            const hits: string[] = [];
            for (const edge of edges) {
              const path = edge.querySelector(".react-flow__edge-path") as SVGPathElement | null;
              if (!path) continue;
              const len = path.getTotalLength();
              if (!Number.isFinite(len) || len < 10) continue;
              const startPt = path.getPointAtLength(0);
              const endPt = path.getPointAtLength(len);
              const ctm = path.getScreenCTM();
              if (!ctm) continue;
              const toScreen = (pt: DOMPoint) => ({
                x: pt.x * ctm.a + pt.y * ctm.c + ctm.e,
                y: pt.x * ctm.b + pt.y * ctm.d + ctm.f,
              });
              const sScr = toScreen(startPt);
              const eScr = toScreen(endPt);
              const endpointCards = new Set(
                cards
                  .filter(
                    (c) =>
                      (sScr.x >= c.rect.left - 8 &&
                        sScr.x <= c.rect.right + 8 &&
                        sScr.y >= c.rect.top - 8 &&
                        sScr.y <= c.rect.bottom + 8) ||
                      (eScr.x >= c.rect.left - 8 &&
                        eScr.x <= c.rect.right + 8 &&
                        eScr.y >= c.rect.top - 8 &&
                        eScr.y <= c.rect.bottom + 8),
                  )
                  .map((c) => c.id),
              );
              const samples = 24;
              for (let i = 2; i < samples - 1; i += 1) {
                const pt = toScreen(path.getPointAtLength((len * i) / samples));
                for (const card of cards) {
                  if (endpointCards.has(card.id)) continue;
                  if (
                    pt.x > card.rect.left + 4 &&
                    pt.x < card.rect.right - 4 &&
                    pt.y > card.rect.top + 4 &&
                    pt.y < card.rect.bottom - 4
                  ) {
                    hits.push(`${edge.getAttribute("data-id") ?? "?"}->${card.id}`);
                    break;
                  }
                }
              }
            }
            return [...new Set(hits)];
          });
          expect(logicalCrossings).toEqual([]);

          const edgeMidpoint = await page.evaluate(() => {
            const path = document.querySelector(
              '[data-testid="logical-interfaces-view"] .react-flow__edge-interaction',
            ) as SVGPathElement | null;
            if (!path) return null;
            const len = path.getTotalLength();
            const pt = path.getPointAtLength(len / 2);
            const ctm = path.getScreenCTM();
            if (!ctm) return null;
            return {
              x: pt.x * ctm.a + pt.y * ctm.c + ctm.e,
              y: pt.x * ctm.b + pt.y * ctm.d + ctm.f,
            };
          });
          expect(edgeMidpoint).not.toBeNull();
          await page.mouse.move(edgeMidpoint!.x, edgeMidpoint!.y);
          expect(await page.getByTestId("edge-tooltip").isVisible()).toBe(true);
          await page.mouse.move(10, 10);

          // Click fn-perception directly on the Logical Interfaces canvas -> opens read-only inspector & highlights upstream/downstream chain
          await page.getByTestId("rf-node-fn-perception").click();
          const inspector = page.getByTestId("entity-inspector");
          expect(await inspector.isVisible()).toBe(true);
          expect(await inspector.textContent()).toContain("fn-perception");
          expect(
            await inspector.getByRole("button", { name: /save|edit|delete|add|create/i }).count(),
          ).toBe(0);
          expect(
            await page.getByTestId("rf-node-fn-perception").getAttribute("data-trace-role"),
          ).toBe("selected");
          expect(
            await page.getByTestId("rf-node-fn-camera-capture").getAttribute("data-trace-role"),
          ).toBe("upstream");
          expect(
            await page.getByTestId("rf-node-fn-sensor-fusion").getAttribute("data-trace-role"),
          ).toBe("downstream");

          // Close inspector clears traceability highlight
          await inspector.getByRole("button", { name: /close inspector/i }).click();
          expect(await inspector.count()).toBe(0);
          expect(
            await page.getByTestId("rf-node-fn-perception").getAttribute("data-trace-role"),
          ).toBe("none");

          // 2. Switch to Power Topology view
          await tablist.getByRole("tab", { name: "Power Topology" }).click();
          await page.waitForSelector(
            '[data-testid="power-topology-view"][data-layout-ready="true"]',
          );
          const powerView = page.getByTestId("power-topology-view");

          // Cascading PowerRail -> PowerChannel -> Node hierarchy & N-1 redundancy indicators
          expect(await page.getByTestId("rf-node-rail-48v-primary").isVisible()).toBe(true);
          expect(await page.getByTestId("rf-node-ch-48v-primary-pdu").isVisible()).toBe(true);
          expect(await page.getByTestId("rf-node-node-pdu-primary").isVisible()).toBe(true);
          expect(await page.getByTestId("rf-node-ch-zcu-front-adas-12v").isVisible()).toBe(true);
          expect(await page.getByTestId("rf-node-node-front-camera").isVisible()).toBe(true);

          expect(await page.getByTestId("rf-node-node-ccu").getAttribute("data-redundant")).toBe(
            "true",
          );
          expect(await page.getByTestId("rf-node-node-zcu-front").getAttribute("data-redundant")).toBe(
            "true",
          );
          expect(await page.getByTestId("rf-node-node-zcu-front").textContent()).toContain("N-1");
          expect(
            await page.getByTestId("rf-node-node-front-camera").getAttribute("data-redundant"),
          ).toBe("false");

          // Verify Power Topology handles align tightly to every card border (<= 2.5px) and edges have directional arrows
          const powerGeometry = await page.evaluate(() => {
            const cards = Array.from(
              document.querySelectorAll('[data-testid="power-topology-view"] .arction-rf-node'),
            );
            const misaligned: Array<{ id: string; side: string; delta: number }> = [];
            for (const card of cards) {
              const id = card.getAttribute("data-node-id") ?? "unknown";
              const cardRect = card.getBoundingClientRect();
              const topHandle = card.querySelector(".react-flow__handle-top");
              const bottomHandle = card.querySelector(".react-flow__handle-bottom");
              if (topHandle) {
                const h = topHandle.getBoundingClientRect();
                const centerY = h.top + h.height / 2;
                const delta = Math.abs(centerY - cardRect.top);
                if (delta > 2.5) misaligned.push({ id, side: "top", delta });
              }
              if (bottomHandle) {
                const h = bottomHandle.getBoundingClientRect();
                const centerY = h.top + h.height / 2;
                const delta = Math.abs(centerY - cardRect.bottom);
                if (delta > 2.5) misaligned.push({ id, side: "bottom", delta });
              }
            }
            const arrowCount = Array.from(
              document.querySelectorAll('[data-testid="power-topology-view"] .react-flow__edge-path'),
            ).filter((p) => p.getAttribute("marker-end")).length;

            // Verify Power Topology orthogonal edges do not slice through unrelated cards
            const cardBoxes = cards.map((el) => ({
              id: el.getAttribute("data-node-id") ?? "",
              rect: el.getBoundingClientRect(),
            }));
            const edges = Array.from(
              document.querySelectorAll('[data-testid="power-topology-view"] .react-flow__edge'),
            );
            const crossings: string[] = [];
            for (const edge of edges) {
              const path = edge.querySelector(".react-flow__edge-path") as SVGPathElement | null;
              if (!path) continue;
              const len = path.getTotalLength();
              if (!Number.isFinite(len) || len < 10) continue;
              const ctm = path.getScreenCTM();
              if (!ctm) continue;
              const toScreen = (pt: DOMPoint) => ({
                x: pt.x * ctm.a + pt.y * ctm.c + ctm.e,
                y: pt.x * ctm.b + pt.y * ctm.d + ctm.f,
              });
              const sScr = toScreen(path.getPointAtLength(0));
              const eScr = toScreen(path.getPointAtLength(len));
              const endpointCards = new Set(
                cardBoxes
                  .filter(
                    (c) =>
                      (sScr.x >= c.rect.left - 8 &&
                        sScr.x <= c.rect.right + 8 &&
                        sScr.y >= c.rect.top - 8 &&
                        sScr.y <= c.rect.bottom + 8) ||
                      (eScr.x >= c.rect.left - 8 &&
                        eScr.x <= c.rect.right + 8 &&
                        eScr.y >= c.rect.top - 8 &&
                        eScr.y <= c.rect.bottom + 8),
                  )
                  .map((c) => c.id),
              );
              const samples = 24;
              for (let i = 2; i < samples - 1; i += 1) {
                const pt = toScreen(path.getPointAtLength((len * i) / samples));
                for (const card of cardBoxes) {
                  if (endpointCards.has(card.id)) continue;
                  if (
                    pt.x > card.rect.left + 4 &&
                    pt.x < card.rect.right - 4 &&
                    pt.y > card.rect.top + 4 &&
                    pt.y < card.rect.bottom - 4
                  ) {
                    crossings.push(`${edge.getAttribute("data-id") ?? "?"}->${card.id}`);
                    break;
                  }
                }
              }
            }
            return {
              cardCount: cards.length,
              misaligned,
              arrowCount,
              crossings: [...new Set(crossings)],
            };
          });
          expect(powerGeometry.cardCount).toBeGreaterThanOrEqual(30);
          expect(powerGeometry.misaligned).toEqual([]);
          expect(powerGeometry.arrowCount).toBeGreaterThan(0);
          expect(powerGeometry.crossings).toEqual([]);

          // Switch PowerMode to sleep (dark current) and then peak
          const powerModeSelect = powerView.getByLabel("Power Mode");
          await powerModeSelect.selectOption("sleep");
          expect(await powerView.textContent()).toContain("Quiescent / Dark Current");
          expect(await page.getByTestId("rf-node-rail-48v-primary").textContent()).toContain(
            "0.021 A",
          );
          expect(await page.getByTestId("rf-node-rail-12v-aux").textContent()).toContain("0.018 A");

          await powerModeSelect.selectOption("peak");
          expect(await page.getByTestId("rf-node-rail-48v-primary").textContent()).toContain(
            "432.89 W",
          );

          // Select node-zcu-front from Explorer -> upstream dual 48V rails & PDUs, downstream 12V sensors, dimmed rail-12v-aux
          await page.locator('[data-testid="search-results"] [data-entity-id="node-zcu-front"] button').click();
          expect(await inspector.isVisible()).toBe(true);
          expect(await inspector.textContent()).toContain("N-1 Redundant");
          expect(
            await page.getByTestId("rf-node-node-zcu-front").getAttribute("data-trace-role"),
          ).toBe("selected");
          expect(
            await page.getByTestId("rf-node-rail-48v-primary").getAttribute("data-trace-role"),
          ).toBe("upstream");
          expect(
            await page.getByTestId("rf-node-rail-48v-backup").getAttribute("data-trace-role"),
          ).toBe("upstream");
          expect(
            await page.getByTestId("rf-node-node-front-camera").getAttribute("data-trace-role"),
          ).toBe("downstream");
          expect(
            await page.getByTestId("rf-node-rail-12v-aux").getAttribute("data-trace-role"),
          ).toBe("dimmed");
          await inspector.getByRole("button", { name: /close inspector/i }).click();

          // 3. Switch to Allocation & Load view
          await tablist.getByRole("tab", { name: "Allocation & Load" }).click();
          await page.waitForSelector(
            '[data-testid="allocation-load-view"][data-layout-ready="true"]',
          );

          const ccuContainer = page.getByTestId("rf-node-node-ccu");
          const adasPart = page.getByTestId("rf-node-part-adas-soc");
          const perceptionCard = page.getByTestId("rf-node-fn-perception");
          const allocSwitchBlock = page.getByTestId("rf-node-node-eth-switch");

          expect(await ccuContainer.getAttribute("data-status")).toBe("warning");
          expect(await adasPart.getAttribute("data-parent-id")).toBe("node-ccu");
          expect(await adasPart.getAttribute("data-status")).toBe("warning");
          expect(await perceptionCard.getAttribute("data-parent-id")).toBe("part-adas-soc");
          expect(await allocSwitchBlock.isVisible()).toBe(true);
          expect(await allocSwitchBlock.getAttribute("data-parent-id")).toBe("node-ccu");

          // Allocation cross-function interface edges default to trace-on-select (0 clutter at rest) and toggle on demand
          const allocEdgesToggle = page.getByTestId("allocation-edges-toggle");
          expect(await allocEdgesToggle.getAttribute("aria-pressed")).toBe("false");
          expect(await page.locator('[data-testid="allocation-load-view"] .react-flow__edge').count()).toBe(0);
          await allocEdgesToggle.click();
          expect(await allocEdgesToggle.getAttribute("aria-pressed")).toBe("true");
          expect(await page.locator('[data-testid="allocation-load-view"] .react-flow__edge').count()).toBeGreaterThan(0);

          // Verify Allocation & Load cross-function orthogonal edges do not slice through unrelated cards/containers
          const allocEdgeCrossings = await page.evaluate(() => {
            const elements = Array.from(
              document.querySelectorAll(
                '[data-testid="allocation-load-view"] [data-node-id]',
              ),
            ).map((el) => ({
              id: el.getAttribute("data-node-id") ?? "",
              parentId: el.getAttribute("data-parent-id") ?? "",
              role: el.getAttribute("data-node-role") ?? "",
              rect: el.getBoundingClientRect(),
            }));
            const byId = new Map(elements.map((e) => [e.id, e]));
            const ancestorsOf = (id: string): Set<string> => {
              const out = new Set<string>([id]);
              let curr = byId.get(id)?.parentId ?? "";
              while (curr) {
                out.add(curr);
                curr = byId.get(curr)?.parentId ?? "";
              }
              return out;
            };
            const fnCards = elements.filter((e) => e.role === "logical_function");
            const edges = Array.from(
              document.querySelectorAll('[data-testid="allocation-load-view"] .react-flow__edge'),
            );
            const hits: string[] = [];
            for (const edge of edges) {
              const path = edge.querySelector(".react-flow__edge-path") as SVGPathElement | null;
              if (!path) continue;
              const len = path.getTotalLength();
              if (!Number.isFinite(len) || len < 10) continue;
              const ctm = path.getScreenCTM();
              if (!ctm) continue;
              const toScreen = (pt: DOMPoint) => ({
                x: pt.x * ctm.a + pt.y * ctm.c + ctm.e,
                y: pt.x * ctm.b + pt.y * ctm.d + ctm.f,
              });
              const sScr = toScreen(path.getPointAtLength(0));
              const eScr = toScreen(path.getPointAtLength(len));
              const excluded = new Set<string>();
              for (const fn of fnCards) {
                const nearStart =
                  sScr.x >= fn.rect.left - 10 &&
                  sScr.x <= fn.rect.right + 10 &&
                  sScr.y >= fn.rect.top - 10 &&
                  sScr.y <= fn.rect.bottom + 10;
                const nearEnd =
                  eScr.x >= fn.rect.left - 10 &&
                  eScr.x <= fn.rect.right + 10 &&
                  eScr.y >= fn.rect.top - 10 &&
                  eScr.y <= fn.rect.bottom + 10;
                if (nearStart || nearEnd) {
                  for (const anc of ancestorsOf(fn.id)) {
                    excluded.add(anc);
                  }
                }
              }
              const samples = 28;
              for (let i = 2; i < samples - 1; i += 1) {
                const pt = toScreen(path.getPointAtLength((len * i) / samples));
                for (const box of elements) {
                  if (excluded.has(box.id)) continue;
                  if (
                    pt.x > box.rect.left + 4 &&
                    pt.x < box.rect.right - 4 &&
                    pt.y > box.rect.top + 4 &&
                    pt.y < box.rect.bottom - 4
                  ) {
                    hits.push(`${edge.getAttribute("data-id") ?? "?"}->${box.id}`);
                    break;
                  }
                }
              }
            }
            return [...new Set(hits)];
          });
          expect(allocEdgeCrossings).toEqual([]);

          await allocEdgesToggle.click();
          expect(await page.locator('[data-testid="allocation-load-view"] .react-flow__edge').count()).toBe(0);

          // Multi-dimensional compute utilization bars (CPU, RAM, Flash, NPU) on part-adas-soc
          const adasBars = adasPart.getByRole("progressbar");
          expect(await adasBars.count()).toBe(4);
          expect(await adasPart.locator('[data-dimension="npu_tops"]').getAttribute("data-status")).toBe(
            "warning",
          );
          expect(await adasPart.locator('[data-dimension="cpu_cores"]').getAttribute("data-status")).toBe(
            "ok",
          );
          expect(await adasPart.textContent()).toContain("76.0%");

          // Verify Allocation & Load has zero text overflow and zero container/header/sibling overlaps
          const allocGeometry = await page.evaluate(() => {
            const fnCards = Array.from(
              document.querySelectorAll('[data-testid="allocation-load-view"] .arction-rf-node--alloc-fn'),
            );
            const overflows: Array<{ id: string; sw: number; cw: number; sh: number; ch: number }> = [];
            for (const card of fnCards) {
              const body = (card.querySelector(".arction-alloc-fn-body") ?? card) as HTMLElement;
              if (body.scrollWidth > body.clientWidth + 1 || body.scrollHeight > body.clientHeight + 1) {
                overflows.push({
                  id: card.getAttribute("data-node-id") ?? "unknown",
                  sw: body.scrollWidth,
                  cw: body.clientWidth,
                  sh: body.scrollHeight,
                  ch: body.clientHeight,
                });
              }
            }

            const overlaps: string[] = [];
            const containers = Array.from(
              document.querySelectorAll('[data-testid="allocation-load-view"] .arction-alloc-container'),
            );
            for (const container of containers) {
              const parentId = container.getAttribute("data-node-id");
              if (!parentId) continue;
              const parentRect = container.getBoundingClientRect();
              const header = container.querySelector(".arction-alloc-container__header");
              const headerRect = header?.getBoundingClientRect();
              const directChildren = Array.from(
                document.querySelectorAll(
                  `[data-testid="allocation-load-view"] [data-parent-id="${parentId}"]`,
                ),
              );
              for (const child of directChildren) {
                const childId = child.getAttribute("data-node-id") ?? "unknown";
                const childRect = child.getBoundingClientRect();
                if (headerRect && childRect.top < headerRect.bottom - 1) {
                  overlaps.push(`header-overlap:${parentId}->${childId}`);
                }
                if (childRect.bottom > parentRect.bottom + 1.5) {
                  overlaps.push(`bottom-overflow:${parentId}->${childId}`);
                }
              }
              for (let i = 0; i < directChildren.length; i += 1) {
                for (let j = i + 1; j < directChildren.length; j += 1) {
                  const a = directChildren[i].getBoundingClientRect();
                  const b = directChildren[j].getBoundingClientRect();
                  const intersects =
                    a.left < b.right - 1 &&
                    a.right > b.left + 1 &&
                    a.top < b.bottom - 1 &&
                    a.bottom > b.top + 1;
                  if (intersects) {
                    overlaps.push(
                      `sibling-overlap:${directChildren[i].getAttribute("data-node-id")}<->${directChildren[j].getAttribute("data-node-id")}`,
                    );
                  }
                }
              }
            }
            return { fnCount: fnCards.length, overflows, overlaps };
          });
          expect(allocGeometry.fnCount).toBeGreaterThanOrEqual(17);
          expect(allocGeometry.overflows).toEqual([]);
          expect(allocGeometry.overlaps).toEqual([]);

          // Verify Hierarchical Elements explorer layers, nested integrated switch, & collapse/search behavior
          const explorer = page.getByTestId("search-results");
          expect(await explorer.locator('[data-explorer-layer="logical"]').count()).toBe(1);
          expect(await explorer.locator('[data-explorer-layer="physical"]').count()).toBe(1);
          expect(await explorer.locator('[data-explorer-layer="allocation"]').count()).toBe(1);
          const nestedSwitchInCcu = await explorer
            .locator('.arction-tree__node-branch:has([data-entity-id="node-ccu"]) [data-entity-id="node-eth-switch"]')
            .count();
          expect(nestedSwitchInCcu).toBe(1);

          // Select part-adas-soc from Explorer -> inspector shows compute_partition_budget_warning & highlights node-ccu upstream / fn-perception downstream
          await page.locator('[data-testid="search-results"] [data-entity-id="part-adas-soc"] button').click();
          expect(await inspector.isVisible()).toBe(true);
          expect(await inspector.textContent()).toContain("compute_partition_budget_warning");
          expect(await adasPart.getAttribute("data-trace-role")).toBe("selected");
          expect(await ccuContainer.getAttribute("data-trace-role")).toBe("upstream");
          expect(await perceptionCard.getAttribute("data-trace-role")).toBe("downstream");
          expect(
            await page.getByTestId("rf-node-node-bms-ecu").getAttribute("data-trace-role"),
          ).toBe("dimmed");

          // 4. Switch back to Communication Topology & verify strict read-only + zero outbound requests
          await tablist.getByRole("tab", { name: "Communication Topology" }).click();
          await page.waitForSelector(
            '[data-testid="communication-topology-view"][data-layout-ready="true"]',
          );
          expect(
            await page.getByRole("button", { name: /save|edit|delete|add|create/i }).count(),
          ).toBe(0);
          expect(pageErrors).toEqual([]);
          expect(outboundRequests).toEqual([]);
        },
      );
    },
    60_000,
  );
});
