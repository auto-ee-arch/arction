import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  buildCli,
  fixtureRoot,
  createV1Vehicle,
  zonalVehicle,
  startStaticServer,
  workspaceRoot,
  type StaticServer,
} from "./helpers";
import {
  attachPageRequestMonitor,
  ensurePagesBuilt,
  findSvgEdgeCardCrossings,
} from "./playwrightHelpers";

const pagesDistDir = path.join(workspaceRoot, "apps/pages/dist");

interface CompiledModelSummary {
  project: { id: string; name: string };
  status: string;
  summary: { errors: number; warnings: number };
  model: {
    functions: Array<{ id: string }>;
    interfaces: Array<{ id: string; consumers: string[] }>;
    interface_routes: Array<{ id: string; frer?: { replication_node: string; elimination_node: string } }>;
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
    prepare?: (project: string) => void;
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

    options.prepare?.(projectCopy);
    const layoutDir = path.join(projectCopy, ".arction/views");
    fs.mkdirSync(layoutDir, { recursive: true });
    fs.writeFileSync(path.join(layoutDir, "communication.layout.yaml"), options.layoutYaml);

    const compiled = buildPagesSite(options.cliBin, projectCopy, siteDir);
    server = await startStaticServer(siteDir);

    page = await options.browser.newPage({ viewport: { width: 1440, height: 900 } });
    const { requestedUrls, outboundRequests, failedResponses, pageErrors } =
      attachPageRequestMonitor(page, server.baseUrl);

    await page.goto(`${server.baseUrl}/`, { waitUntil: "networkidle" });
    try {
      await page.waitForSelector(
        '[data-testid="communication-topology-view"][data-layout-ready="true"]',
      );
    } catch (err) {
      const detail = [
        failedResponses.length ? `failedResponses=${JSON.stringify(failedResponses)}` : null,
        pageErrors.length ? `pageErrors=${JSON.stringify(pageErrors)}` : null,
      ]
        .filter(Boolean)
        .join("; ");
      throw detail
        ? new Error(`${err instanceof Error ? err.message : String(err)} (${detail})`)
        : err;
    }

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
    ensurePagesBuilt();
    browser = await chromium.launch({ headless: true });
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
  });

  it("toggles the read-only TSN overlay with gPTP, shaping and distinct FRER members", async () => {
    await withServedPagesSite({
      browser, cliBin, sourceProjectDir: path.join(workspaceRoot, "tests/fixtures/tsn"),
      tmpPrefix: "arction-tsn-", layoutYaml: "view: communication\nnodes: {}\n",
    }, async ({page, outboundRequests, pageErrors}) => {
      page.setDefaultTimeout(4000);
      const toggle = page.getByRole("button", {name: "TSN", exact: true});
      expect(await toggle.count()).toBe(1);
      expect(await toggle.getAttribute("aria-pressed")).toBe("false");
      await toggle.click();
      const sender = page.getByTestId("rf-node-node-a");
      for (const text of ["GM · 1", "master", "Qbv", "Qav"]) expect(await sender.textContent()).toContain(text);
      expect(await page.getByTestId("rf-node-node-b").textContent()).toContain("slave");
      const legend = page.getByTestId("tsn-legend");
      for (const text of ["gPTP", "FRER", "video", "node-a", "node-b"]) expect(await legend.textContent()).toContain(text);
      const dash = (id:string) => page.locator(`.react-flow__edge[data-id="${id}"] .react-flow__edge-path`)
        .evaluate(el => getComputedStyle(el).strokeDasharray);
      expect(await dash("link-a")).not.toBe(await dash("link-c"));
      await toggle.click();
      expect(await legend.count()).toBe(0);
      expect(await sender.textContent()).not.toContain("Qbv");
      expect(await page.getByTestId("entity-authoring-form").count()).toBe(0);
      expect(outboundRequests).toEqual([]);
      expect(pageErrors).toEqual([]);
    });
  });
  it("shows implicit attachment Links and shared endpoints on the TSN overlay", async () => {
    await withServedPagesSite({
      browser, cliBin, sourceProjectDir: path.join(workspaceRoot, "tests/fixtures/tsn"),
      tmpPrefix: "arction-tsn-bus-", layoutYaml: "view: communication\nnodes: {}\n",
      prepare(project) {
        const network = path.join(project, "physical/networks/a.yaml");
        fs.writeFileSync(network, fs.readFileSync(network, "utf8")
          .replace(/to_node: node-s, to_port: [xy]/g, "network: net-a"));
        const nodes = path.join(project, "physical/nodes/a.yaml");
        fs.writeFileSync(nodes, fs.readFileSync(nodes, "utf8")
          .replace(/ {2}- id: node-s[\s\S]*? {2}- id: node-b/, "  - id: node-b"));
        const routes = path.join(project, "allocations/a.yaml");
        fs.writeFileSync(routes, fs.readFileSync(routes, "utf8").replace("[link-a, link-b]", "[net-a, link-b]"));
      },
    }, async ({page,compiled}) => {
      expect(compiled.summary.errors).toBe(0);
      await page.getByRole("button", {name: "TSN", exact: true}).click();
      const legend = page.getByTestId("tsn-legend");
      expect(await legend.getByText(/FRER/).locator("..").textContent()).toContain("node-a");
      expect(await legend.textContent()).toContain("node-b");
      expect(await legend.getByText("Path 1").getAttribute("title")).toBe("link-a → link-b");
    });
  });
  it("isolates TSN routes with opposite primary and replica Link styles", async () => {
    await withServedPagesSite({
      browser, cliBin, sourceProjectDir: path.join(workspaceRoot, "tests/fixtures/tsn"),
      tmpPrefix: "arction-tsn-multi-", layoutYaml: "view: communication\nnodes: {}\n",
      prepare(project) {
        const logical = path.join(project, "logical/a.yaml");
        const data = fs.readFileSync(logical, "utf8");
        fs.appendFileSync(logical, data.slice(data.indexOf("  - id: if-a"))
          .replace("if-a", "if-b").replace("Video", "Preview").replace("video", "preview"));
        const routes = path.join(project, "allocations/a.yaml");
        const text = fs.readFileSync(routes, "utf8");
        const first = text.slice(text.indexOf("  - id: route-a"));
        const second = first.replace("route-a", "route-b").replace("if-a", "if-b")
          .replace("[link-a, link-b]", "[link-c]").replace("[[link-c]]", "[[link-a, link-b]]");
        const configured = first.replace("    shared_points:", [
          "    frer:",
          "      replication_node: node-a",
          "      elimination_node: node-b",
          "      max_differential_delay_us: 2000",
          "      sequence_recovery: {algorithm: vector, history_length: 64, reset_timeout_ms: 100}",
          "    shared_points:",
        ].join("\n"));
        fs.writeFileSync(routes, text.replace(first, second + configured));
      },
    }, async ({page,compiled}) => {
      expect(compiled.summary.errors).toBe(0);
      await page.getByRole("button", {name: "TSN", exact: true}).click();
      const selector = page.getByLabel("FRER route");
      expect(await selector.count()).toBe(1);
      expect(await selector.inputValue()).toBe("route-a");
      const sender = page.getByTestId("rf-node-node-a");
      const receiver = page.getByTestId("rf-node-node-b");
      expect(await sender.textContent()).toContain("Replicate");
      expect(await receiver.textContent()).toContain("Eliminate");
      const recovery = page.getByTestId("tsn-legend");
      for (const label of ["node-a → node-b", "Δ ≤ 2000 µs", "Vector", "History 64", "Reset 100 ms"]) {
        expect(await recovery.textContent()).toContain(label);
      }
      const dash = (id: string) => page.locator(`.react-flow__edge[data-id="${id}"] .react-flow__edge-path`)
        .evaluate(el => getComputedStyle(el).strokeDasharray);
      expect(await dash("link-a")).toBe("none");
      expect(await dash("link-c")).not.toBe("none");
      await selector.selectOption("route-b");
      expect(await sender.textContent()).not.toContain("Replicate");
      expect(await receiver.textContent()).not.toContain("Eliminate");
      expect(await recovery.textContent()).not.toContain("Reset 100 ms");
      expect(await dash("link-c")).toBe("none");
      expect(await dash("link-a")).not.toBe("none");
      expect(await page.getByTestId("tsn-legend").textContent()).toContain("FRER · preview");
    });
  });
  it("marks a Core-rejected FRER replica as Unresolved and matches Problems", async () => {
    await withServedPagesSite({
      browser, cliBin, sourceProjectDir: path.join(workspaceRoot, "tests/fixtures/tsn"),
      tmpPrefix: "arction-tsn-unresolved-", layoutYaml: "view: communication\nnodes: {}\n",
      prepare(project) {
        const routes = path.join(project, "allocations/a.yaml");
        fs.writeFileSync(
          routes,
          fs.readFileSync(routes, "utf8")
            .replace("[link-a, link-b] # primary", "[link-c]")
            .replace("[[link-c]]", "[[link-a]]"),
        );
      },
    }, async ({ page, compiled, pageErrors }) => {
      expect(compiled.summary.errors).toBeGreaterThan(0);
      expect(await page.getByTestId("problems-section").textContent()).toContain("invalid_redundant_path");
      await page.getByRole("button", { name: "TSN", exact: true }).click();
      const legend = page.getByTestId("tsn-legend");
      expect(await legend.textContent()).toContain("Path 1");
      expect(await legend.textContent()).toContain("Path 2 · Unresolved");
      expect(await legend.textContent()).not.toContain("Shared ·");
      expect(await page.getByTestId("rf-node-node-a").textContent()).not.toContain("Shared");
      const edgeStyle = (id: string) =>
        page.locator(`.react-flow__edge[data-id="${id}"] .react-flow__edge-path`).evaluate((el) => {
          const style = getComputedStyle(el);
          return { stroke: style.stroke, dash: style.strokeDasharray };
        });
      const primary = await edgeStyle("link-c");
      const rejected = await edgeStyle("link-a");
      expect(primary.stroke).toBe("rgb(41, 211, 189)");
      expect(rejected.stroke).not.toBe("rgb(223, 130, 250)");
      expect(rejected.dash).toBe("none");
      expect(pageErrors).toEqual([]);
    });
  });
  const example3 = process.env.ARCTION_EXAMPLE3_DIR;
  it("exposes read-only static CSV, XLSX, HTML, DBC and LDF matrix download links that resolve offline with zero external requests", async () => {
    const goldenFixture = path.join(workspaceRoot, "crates/arction-cli/tests/golden/matrix-fixture");
    await withServedPagesSite(
      {
        browser,
        cliBin,
        sourceProjectDir: goldenFixture,
        tmpPrefix: "arction-pages-matrix-dl-",
        layoutYaml: "view: communication\nnodes: {}\n",
      },
      async ({ page, outboundRequests, pageErrors }) => {
        await page.getByRole("tab", { name: "Communication Matrix" }).click();
        const downloads = page.getByTestId("matrix-export-downloads");
        await downloads.waitFor();

        // Strict read-only mode preserved
        expect(
          await page.getByRole("button", { name: /save|edit|delete|add|create/i }).count(),
        ).toBe(0);

        const csvHref = await downloads.getByRole("link", { name: "CSV" }).getAttribute("href");
        const xlsxHref = await downloads.getByRole("link", { name: "XLSX" }).getAttribute("href");
        const htmlHref = await downloads.getByRole("link", { name: "HTML" }).getAttribute("href");
        expect(csvHref).toBe("./exports/communication-matrix.csv");
        expect(xlsxHref).toBe("./exports/communication-matrix.xlsx");
        expect(htmlHref).toBe("./exports/communication-matrix.html");

        for (const [filename, fragment] of [
          ["net-canfd.dbc", "BO_ 256 frame_radar"],
          ["net-lin.ldf", "frame_latch delay 20 ms;"],
        ]) {
          const link = downloads.getByRole("link", { name: filename });
          expect(await link.count()).toBe(1);
          expect(await link.getAttribute("href")).toBe(`./exports/${filename}`);
          const [download] = await Promise.all([page.waitForEvent("download"), link.click()]);
          expect(download.suggestedFilename()).toBe(filename);
          expect(fs.readFileSync(await download.path(), "utf8")).toContain(fragment);
        }

        const baseUrl = new URL(page.url());
        const csvResp = await page.request.get(new URL(csvHref!, baseUrl).toString());
        expect(csvResp.status()).toBe(200);
        const csvBody = await csvResp.text();
        expect(csvBody.startsWith("protocol,network,vlan,entity_id,")).toBe(true);
        expect(csvBody).toContain("0x100");
        expect(csvBody).toContain("sched-latch");
        expect(csvBody).toContain("sock-ctrl-tcp");
        expect(csvBody).toContain("REPROGRAMMING_BUDGET");
        expect(csvBody.split("\n")[0].toLowerCase()).not.toContain("segment");

        const xlsxResp = await page.request.get(new URL(xlsxHref!, baseUrl).toString());
        expect(xlsxResp.status()).toBe(200);
        const xlsxBuf = await xlsxResp.body();
        expect(xlsxBuf.subarray(0, 4).toString("binary")).toBe("PK\x03\x04");

        const htmlUrl = new URL(htmlHref!, baseUrl).toString();
        const htmlResp = await page.request.get(htmlUrl);
        expect(htmlResp.status()).toBe(200);
        const htmlBody = await htmlResp.text();
        expect(htmlBody.startsWith("<!DOCTYPE html>")).toBe(true);
        expect(htmlBody.toLowerCase()).not.toContain("http://");
        expect(htmlBody.toLowerCase()).not.toContain("https://");

        // Opening the standalone exported HTML in a browser page makes zero external requests
        const htmlPage = await browser.newPage();
        try {
          const monitor = attachPageRequestMonitor(htmlPage, baseUrl.origin);
          await htmlPage.goto(htmlUrl, { waitUntil: "networkidle" });
          expect(await htmlPage.locator("h1").textContent()).toContain("Communication Matrix");
          expect(monitor.outboundRequests).toEqual([]);
          expect(monitor.pageErrors).toEqual([]);
        } finally {
          await htmlPage.close();
        }

        expect(outboundRequests).toEqual([]);
        expect(pageErrors).toEqual([]);
      },
    );
  });

  it.each(example3 ? ["builtin", "external"] : ["builtin"])(
    "exposes bundled CSV, XLSX, HTML, DBC and LDF matrix downloads for ee-arch-example3 (%s) with zero external requests", async (source) => {
    await withServedPagesSite(
      {
        browser,
        cliBin,
        sourceProjectDir: source === "external" ? example3! : zonalVehicle,
        prepare: (project) => {
          if (source === "builtin") {
            fs.cpSync(path.join(workspaceRoot, "tests/fixtures/auto-pack-overrides"), project, { recursive: true });
          }
        },
        tmpPrefix: "arction-pages-ex3-matrix-",
        layoutYaml: "view: communication\nnodes: {}\n",
      },
      async ({ page, outboundRequests, pageErrors }) => {
        await page.getByRole("tab", { name: "Communication Matrix" }).click();
        const downloads = page.getByTestId("matrix-export-downloads");
        await downloads.waitFor();

        const baseUrl = new URL(page.url());
        for (const [label, expectedHref] of [
          ["CSV", "./exports/communication-matrix.csv"],
          ["XLSX", "./exports/communication-matrix.xlsx"],
          ["HTML", "./exports/communication-matrix.html"],
          ["net-canfd-front.dbc", "./exports/net-canfd-front.dbc"],
          ["net-canfd-rear.dbc", "./exports/net-canfd-rear.dbc"],
          ["net-lin-latch.ldf", "./exports/net-lin-latch.ldf"],
        ]) {
          const link = downloads.getByRole("link", { name: label });
          expect(await link.count()).toBe(1);
          expect(await link.getAttribute("href")).toBe(expectedHref);
          const resp = await page.request.get(new URL(expectedHref, baseUrl).toString());
          expect(resp.status()).toBe(200);
          const body = await resp.body();
          expect(body.length).toBeGreaterThan(200);
          if (/\.(dbc|ldf)$/.test(label)) {
            const golden = path.join(workspaceRoot, "crates/arction-cli/tests/golden", label);
            expect(body.toString()).toBe(fs.readFileSync(golden, "utf8"));
          }
        }

        expect(outboundRequests).toEqual([]);
        expect(pageErrors).toEqual([]);
      },
    );
  });

  it.skipIf(!example3)("shows the TSN camera protection segment from the front ZCU switch to the Ethernet switch in Example 3", async () => {
    await withServedPagesSite({
      browser, cliBin, sourceProjectDir: example3!,
      tmpPrefix: "arction-tsn-zcu-", layoutYaml: "view: communication\nnodes: {}\n",
    }, async ({page, compiled, outboundRequests, pageErrors}) => {
      expect(compiled.summary.errors).toBe(0);
      const camera = compiled.model.interface_routes.find(route => route.id === "route-front-camera-stream");
      expect(camera?.frer).toMatchObject({
        replication_node: "node-zcu-front-switch",
        elimination_node: "node-eth-switch",
      });
      expect(compiled.model.nodes.some(n => n.id === "node-frer-switch")).toBe(false);
      await page.getByRole("button", {name: "TSN", exact: true}).click();
      expect(await page.getByTestId("rf-node-node-zcu-front-switch").textContent()).toContain("Replicate");
      expect(await page.getByTestId("rf-node-node-eth-switch").textContent()).toContain("Eliminate");
      const legend = page.getByTestId("tsn-legend");
      expect(await legend.textContent()).toContain("node-zcu-front-switch → node-eth-switch");
      const line = (id: string) => page.locator(`.react-flow__edge[data-id="${id}"] .react-flow__edge-path`)
        .evaluate(el => ({ style: getComputedStyle(el).strokeDasharray, path: el.getAttribute("d") }));
      const a = await line("link-zcu-front-backbone");
      const b = await line("link-zcu-ring");
      expect(a.style).not.toBe(b.style);
      expect(a.path).not.toBe(b.path);
      expect(outboundRequests).toEqual([]);
      expect(pageErrors).toEqual([]);
    });
  });
  it("shows nested DataElements and inherited PDU ownership in a read-only v2 site", async () => {
    await withServedPagesSite({
      browser, cliBin, sourceProjectDir: zonalVehicle, tmpPrefix: "arction-pdu-",
      layoutYaml: "view: communication\nnodes: {}\n",
    }, async ({page, outboundRequests, pageErrors}) => {
      const row = page.locator('.arction-result-item--nested[data-entity-id="de-motor-torque"]');
      expect(await row.count()).toBe(1);
      await row.click();
      const inspector = page.getByTestId("entity-inspector");
      expect(await inspector.textContent()).toContain("N·m");
      expect(await inspector.textContent()).toContain("logical/powertrain.yaml");
      await page.locator('[data-entity-kind="PDU"][data-entity-id="pdu-camera-video"]').click();
      const video = await inspector.textContent();
      for (const part of ["team-adas", "domain-adas", "variable", "2097152", "if-front-camera-stream", "big_endian"]) {
        expect(video).toContain(part);
      }
      expect(await page.getByTestId("entity-authoring-form").count()).toBe(0);
      expect(outboundRequests).toEqual([]);
      expect(pageErrors).toEqual([]);
    });
  });

  it("navigates a 35-node vehicle with 10 bridged buses, logical chains and power branches", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "arction-vehicle-"));
    const write = (file: string, value: unknown) => {
      const dest = path.join(dir, file);
      fs.mkdirSync(path.dirname(dest), {recursive:true});
      fs.writeFileSync(dest, JSON.stringify(value));
    };
    try {
      for (const file of ["arction.yaml", "teams.yaml"]) {
        fs.copyFileSync(path.join(fixtureRoot,file), path.join(dir,file));
      }
      const nodes = Array.from({length:35}, (_,i) => ({
        id:"hw-"+i, name:"Device "+i, kind:"ecu", domain:"domain-platform",
      }));
      const networks = Array.from({length:10}, (_,i) => ({
        id:"bus-"+i, name:"Chassis "+i, technology:"can_fd", domain:"domain-platform",
      }));
      const tap = (id: string, node: string, network: string) => ({
        id, name:id, from_node:node, network, domain:"domain-platform",
      });
      write("physical/nodes/devices.yaml", {nodes});
      write("physical/networks/buses.yaml", {networks, links:[
        ...networks.map((net,i) => tap("bridge-"+i,"hw-0",net.id)),
        ...nodes.slice(1).map((n,i) => tap("tap-"+i,n.id,networks[i%10].id)),
      ]});
      write("physical/power/rails.yaml", {
        power_rails:[{id:"rail",name:"Main supply",voltage_v:12,domain:"domain-platform"}],
        power_channels:networks.map((_,i) => ({
          id:"ch-"+i, name:"Channel "+i, source:"rail", domain:"domain-platform",
          targets:nodes.filter((_,j) => j%10 === i).map(n => n.id),
        })),
      });
      const functions = nodes.map((_,i) => ({
        id:"fn-"+i, name:"Function "+i, domain:i%2 ? "domain-platform" : "domain-adas",
      }));
      write("logical/functions.yaml", {functions, interfaces:[0,1].map(i => ({
        id:"if-"+i, name:"Stream "+i, producer:functions[i].id, consumers:[functions[i+1].id],
        kind:"service", domain:"domain-adas", avg_mbps:0.01, peak_mbps:0.02,
      }))});
      write("allocations/map.yaml", {function_allocations:functions.map((fn,i) => ({
        id:"alloc-"+i, function:fn.id, node:nodes[i].id, domain:fn.domain,
      }))});
      await withServedPagesSite({
        browser, cliBin, tmpPrefix:"arction-scale-", sourceProjectDir:dir,
        layoutYaml:"view: communication\nnodes: {}\n",
      }, async ({page,compiled,pageErrors}) => {
        page.setDefaultTimeout(5000);
        expect(compiled.summary.errors).toBe(0);
        const button = (name:string) => page.getByRole("button",{name,exact:true});
        const card = (id:string) => page.getByTestId("rf-node-"+id);
        const focus = async (id:string) => {
          await page.locator(".react-flow__minimap").waitFor();
          await card(id).click();
          await button("Focus").click();
          expect(await button("Focus").getAttribute("aria-pressed")).toBe("true");
        };
        expect(await card("hw-1").count()).toBe(0);
        await focus("bus-0");
        await card("hw-1").waitFor();
        await button("Back to Overview").click();
        await card("hw-1").waitFor({state:"detached"});
        await page.getByRole("tab",{name:"Logical Interfaces"}).click();
        expect(await page.getByRole("combobox",{name:"Interface Edges"}).inputValue()).toBe("selected");
        await focus("fn-0");
        await page.locator(".react-flow__edge").nth(1).waitFor({state:"attached",timeout:4000});
        await button("Back to Overview").click();
        await page.getByRole("tab",{name:"Power Topology"}).click();
        await focus("rail");
        await button("Back to Overview").click();
        await button("Collapse Main supply").click();
        await card("hw-1").waitFor({state:"detached"});
        await button("Expand Main supply").click();
        await card("hw-1").waitFor();
        expect(pageErrors).toEqual([]);
      });
    } finally {
      fs.rmSync(dir,{recursive:true,force:true});
    }
  }, 60_000);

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
    "renders zonal-vehicle compiled bundle with Communication Topology, search/filter, Budget dashboard, read-only enforcement, and zero outbound requests",
    async () => {
      await withServedPagesSite(
        {
          browser,
          cliBin,
          tmpPrefix: "arction-pages-zonal-",
          sourceProjectDir: createV1Vehicle(),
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

          expect(await page.getByRole("checkbox", { name: "Show unconnected nodes (2)" }).isChecked()).toBe(false);
          expect(await page.getByTestId("rf-node-node-pdu-primary").count()).toBe(0);
          expect(await page.getByTestId("rf-node-node-pdu-secondary").count()).toBe(0);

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
          const commCrossings = await findSvgEdgeCardCrossings(page, {
            viewTestId: "communication-topology-view",
            cardSelector: "[data-node-id]",
            excludeIntegratedHosts: true,
            endpointPadding: 10,
          });
          expect(commCrossings).toEqual([]);

          const netFilterBar = page.getByTestId("network-filter-bar");
          expect(await page.getByTestId("rf-node-net-eth-backbone").count()).toBe(0);
          await netFilterBar.locator('[data-network-filter-id="net-eth-backbone"]').click();
          const highlightedLinks = page.locator(".react-flow__edge.arction-rf-edge--highlighted");
          const switchPorts = () => ethSwitch.locator('.arction-port-chip[data-highlighted="true"]')
            .evaluateAll(ports => ports.map(port => port.getAttribute("data-port-id")).sort());
          expect(await highlightedLinks.count()).toBe(4);
          const vlan = netFilterBar.getByLabel("VLAN", { exact: true });
          await vlan.selectOption("20");
          expect(await switchPorts()).toEqual(["p0", "p3"]);
          expect(await ccuNode.locator('[data-port-id="eth0"]').getAttribute("data-highlighted")).toBe("true");
          expect(await highlightedLinks.evaluateAll(edges => edges.map(e => e.getAttribute("data-id")).sort()))
            .toEqual(["link-ccu-backbone", "link-ivi-display-backbone"]);
          expect(await page.locator(".react-flow__edge").count()).toBe(compiled.model.links.length);
          await vlan.selectOption("10");
          expect(await switchPorts()).toEqual(["p0", "p1", "p2"]);
          await vlan.selectOption("30");
          await page.getByRole("button", { name: "Focus", exact: true }).click();
          expect(await page.locator(".react-flow__edge").count()).toBe(1);
          expect(await highlightedLinks.getAttribute("data-id")).toBe("link-ccu-backbone");
          expect(await switchPorts()).toEqual(["p0", "p4"]);
          await page.getByRole("button", { name: "Back to Overview" }).click();
          expect(await highlightedLinks.count()).toBe(0);
          expect(await page.locator(".react-flow__edge").count()).toBe(compiled.model.links.length);

          // Multi-select Network filter in Communication Topology retains attached direct P2P links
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
          await powerSection.locator("summary").click();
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
    "verifies all four interactive views, PowerMode switching, N-1 redundancy, nested Allocation bars, inspector drawer, traceability chains, and strict read-only zero-network behavior on zonal-vehicle",
    async () => {
      await withServedPagesSite(
        {
          browser,
          cliBin,
          tmpPrefix: "arction-pages-4views-",
          sourceProjectDir: createV1Vehicle(),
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
          const logicalCrossings = await findSvgEdgeCardCrossings(page, {
            viewTestId: "logical-interfaces-view",
            cardSelector: ".arction-rf-node",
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

          expect(await powerView.getByRole("checkbox", { name: "Show unconnected nodes (1)" }).isChecked()).toBe(false);
          expect(await powerView.getByTestId("rf-node-node-eth-switch").count()).toBe(0);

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

            return {
              cardCount: cards.length,
              misaligned,
              arrowCount,
            };
          });
          const powerCrossings = await findSvgEdgeCardCrossings(page, {
            viewTestId: "power-topology-view",
            cardSelector: ".arction-rf-node",
          });
          expect(powerGeometry.cardCount).toBeGreaterThanOrEqual(30);
          expect(powerGeometry.misaligned).toEqual([]);
          expect(powerGeometry.arrowCount).toBeGreaterThan(0);
          expect(powerCrossings).toEqual([]);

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
          const allocEdgeCrossings = await findSvgEdgeCardCrossings(page, {
            viewTestId: "allocation-load-view",
            cardSelector: "[data-node-id]",
            endpointRole: "logical_function",
            hierarchicalAncestors: true,
            endpointPadding: 10,
            sampleCount: 28,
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

          await explorer.locator('[data-entity-id="if-display-video"] button').click();
          expect(await inspector.textContent()).toContain("Inferred VLAN 20");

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

  it("renders the Socket (UDP/TCP) Matrix tab with dynamic, multicast, TCP metadata, and read-only YAML jump", async () => {
    const tmpProject = fs.mkdtempSync(path.join(os.tmpdir(), "arction-sockets-pages-"));
    try {
      fs.cpSync(zonalVehicle, tmpProject, {
        recursive: true,
        filter: (src) => !src.includes(`${path.sep}.git`),
      });
      const backbonePath = path.join(tmpProject, "physical/networks/backbone.yaml");
      fs.writeFileSync(
        backbonePath,
        fs
          .readFileSync(backbonePath, "utf-8")
          .replace("{id: 10, name: ADAS}", "{id: 10, name: ADAS, subnet: 10.10.0.0/24}"),
      );
      fs.writeFileSync(
        path.join(tmpProject, "communication/sockets.yaml"),
        `socket_connections:
  - id: sock-cam-udp
    name: Camera Stream UDP
    protocol: udp
    network: net-eth-backbone
    vlan_id: 10
    priority: 6
    pdus: [pdu-camera-video]
    provider: {node: node-front-camera, ip: 10.10.0.30, l4_port: dynamic}
    consumers:
      - {node: node-ccu, ip: 239.10.0.1, l4_port: 5000}
  - id: sock-ctrl-tcp
    name: Motion Control TCP
    protocol: tcp
    network: net-eth-backbone
    vlan_id: 10
    pdus: [pdu-motion-request]
    provider: {node: node-ccu, ip: 10.10.0.10, l4_port: 30500}
    consumers:
      - {node: node-zcu-front, ip: 10.10.0.20, l4_port: dynamic}
    tcp:
      role: server
      connection: persistent
`,
      );
      await withServedPagesSite(
        {
          browser,
          cliBin,
          sourceProjectDir: tmpProject,
          tmpPrefix: "arction-sockets-site-",
          layoutYaml: "view: communication\nnodes: {}\n",
        },
        async ({ page, outboundRequests, pageErrors }) => {
          await page.getByRole("tab", { name: "Communication Matrix" }).click();
          await page.getByRole("tab", { name: "Socket (UDP/TCP)" }).click();

          const table = page.getByRole("table", { name: "SocketConnections" });
          await table.waitFor();
          const headers = await table.getByRole("columnheader").allTextContents();
          expect(headers.some((h) => /segment/i.test(h))).toBe(false);

          const udpRow = table.getByRole("row", { name: /Camera Stream UDP/ });
          const udpText = await udpRow.textContent();
          expect(udpText).toContain("UDP");
          expect(udpText).toContain("dynamic");
          expect(udpText).toContain("multicast");
          expect(udpText).toContain("10.10.0.0/24");

          const tcpRow = table.getByRole("row", { name: /Motion Control TCP/ });
          const tcpText = await tcpRow.textContent();
          expect(tcpText).toContain("TCP");
          expect(tcpText).toContain("server");
          expect(tcpText).toContain("persistent");

          await udpRow.click();
          const inspector = page.getByTestId("entity-inspector");
          expect(await inspector.textContent()).toContain("SocketConnection");
          expect(await inspector.textContent()).toContain("communication/sockets.yaml");
          const yamlPane = page.getByTestId("readonly-yaml-pane");
          await yamlPane.waitFor();
          expect(await yamlPane.textContent()).toContain("id: sock-cam-udp");
          expect(await page.getByTestId("entity-authoring-form").count()).toBe(0);
          expect(outboundRequests).toEqual([]);
          expect(pageErrors).toEqual([]);
        },
      );
    } finally {
      fs.rmSync(tmpProject, { recursive: true, force: true });
    }
  });

  it("highlights focused communication paths and separates direct vs transitive traceability in Inspector", async () => {
    const tmpProject = fs.mkdtempSync(path.join(os.tmpdir(), "arction-comm-path-pages-"));
    try {
      fs.cpSync(zonalVehicle, tmpProject, {
        recursive: true,
        filter: (src) => !src.includes(`${path.sep}.git`),
      });
      const backbonePath = path.join(tmpProject, "physical/networks/backbone.yaml");
      fs.writeFileSync(
        backbonePath,
        fs
          .readFileSync(backbonePath, "utf-8")
          .replace("{id: 10, name: ADAS}", "{id: 10, name: ADAS, subnet: 10.10.0.0/24}"),
      );
      fs.writeFileSync(
        path.join(tmpProject, "physical/nodes/lin.yaml"),
        `nodes:
  - id: node-latch
    name: Tailgate Latch
    kind: actuator
    domain: domain-body
    power_draw: {normal: {power_w: 1.0}}
`,
      );
      fs.writeFileSync(
        path.join(tmpProject, "physical/networks/lin.yaml"),
        `networks:
  - id: net-lin-latch
    name: Tailgate LIN
    technology: lin
    topology: bus
    max_bandwidth_mbps: 0.0192
    domain: domain-body
links:
  - id: link-lin-master
    name: Tailgate LIN Master
    from_node: node-rear-body-module
    network: net-lin-latch
    domain: domain-body
  - id: link-lin-latch
    name: Latch LIN Tap
    from_node: node-latch
    network: net-lin-latch
    domain: domain-body
`,
      );
      fs.writeFileSync(
        path.join(tmpProject, "logical/latch.yaml"),
        `functions:
  - id: fn-latch-drive
    name: Latch Drive
    domain: domain-body
interfaces:
  - id: if-latch-cmd
    name: Latch Command
    kind: signal
    domain: domain-body
    producer: fn-rear-access-ctrl
    consumers: [fn-latch-drive]
    payload_bytes: 2
    rate_hz: 50
`,
      );
      fs.writeFileSync(
        path.join(tmpProject, "allocations/latch.yaml"),
        `function_allocations:
  - id: alloc-latch-drive
    function: fn-latch-drive
    node: node-latch
    domain: domain-body
`,
      );
      fs.writeFileSync(
        path.join(tmpProject, "communication/frames-and-sockets.yaml"),
        `pdus:
  - id: pdu-front-radar
    name: Front Radar Tracks PDU
    length_kind: fixed
    length_bytes: 64
    mappings:
      - interface: if-front-radar-tracks
        start_bit: 0
        byte_order: little_endian
  - id: pdu-latch-cmd
    name: Latch Command PDU
    length_kind: fixed
    length_bytes: 2
    mappings:
      - interface: if-latch-cmd
        start_bit: 0
        byte_order: little_endian
frames:
  - id: frame-front-radar
    name: Front Radar Frame
    network: net-canfd-front
    pdu: pdu-front-radar
    can_id: 0x100
    id_format: standard
    fd: true
    brs: true
    length_bytes: 64
    send_type: cyclic
    cycle_ms: 4
    transmitter: node-front-radar
  - id: frame-lin-latch
    name: Latch LIN Frame
    network: net-lin-latch
    pdu: pdu-latch-cmd
    frame_id: 16
    length_bytes: 2
    publisher: node-rear-body-module
schedule_tables:
  - id: schedule-latch
    name: Latch Control Schedule
    network: net-lin-latch
    slots:
      - frame: frame-lin-latch
        delay_ms: 10
socket_connections:
  - id: sock-front-radar-udp
    name: Front Radar Telemetry UDP
    protocol: udp
    network: net-eth-backbone
    vlan_id: 10
    pdus: [pdu-front-radar]
    provider: {node: node-zcu-front, ip: 10.10.0.20, l4_port: dynamic}
    consumers:
      - {node: node-ccu, ip: 10.10.0.10, l4_port: 5010}
service_bindings:
  - id: sb-display-someip
    name: Display Composition SOME/IP
    interface: if-display-video
    protocol: someip
    network: net-eth-backbone
    vlan_id: 20
    provider: {node: node-ccu, ip: 10.20.0.10, l4_port: 30510, l4_protocol: udp}
    consumers:
      - {node: node-ivi-display, ip: 10.20.0.40, l4_port: dynamic, l4_protocol: udp, major_version: 1}
    someip:
      service_id: 0x1001
      instance_id: 1
      major_version: 1
      minor_version: 0
      transport: udp
      sd: {multicast_ip: 224.244.224.245, port: 30490, ttl_s: 3}
      methods: [{id: 0x0001, name: SetDisplayLayout, kind: request_response}]
      events: [{id: 0x8001, name: CompositedFrameStream}]
      eventgroups: [{id: 1, name: DisplayVideoEvents, events: [0x8001], multicast_ip: 239.20.0.1, multicast_port: 30511}]
  - id: sb-body-dds
    name: Body State DDS
    interface: if-vehicle-body-state
    protocol: dds
    network: net-eth-backbone
    vlan_id: 10
    provider: {node: node-zcu-front, ip: 10.10.0.20, l4_port: 7400, l4_protocol: udp}
    consumers:
      - {node: node-ccu, ip: 10.10.0.10, l4_port: dynamic, l4_protocol: udp}
      - {node: node-zcu-rear, ip: 10.10.0.21, l4_port: dynamic, l4_protocol: udp}
    dds:
      domain_id: 0
      topics:
        - name: Vehicle/BodyState
          type_name: BodyStateMsg
          qos: {reliability: reliable, durability: transient_local, history: keep_last, depth: 10, deadline_ms: 50}
          readers:
            - {node: node-ccu, qos: {reliability: reliable, durability: transient_local, deadline_ms: 100}}
            - {node: node-zcu-rear, qos: {reliability: best_effort, durability: volatile, deadline_ms: 200}}
`,
      );

      await withServedPagesSite(
        {
          browser,
          cliBin,
          sourceProjectDir: tmpProject,
          tmpPrefix: "arction-comm-path-site-",
          layoutYaml: "view: communication\nnodes: {}\n",
        },
        async ({ page, outboundRequests, pageErrors }) => {
          await page.waitForSelector(
            '[data-testid="communication-topology-view"][data-layout-ready="true"]',
          );

          // Reveal unconnected power-only nodes (e.g. node-pdu-primary) to assert they stay dimmed
          await page.getByRole("checkbox", { name: /Show unconnected nodes/ }).check();
          await page.getByTestId("rf-node-node-pdu-primary").waitFor();

          const selectExplorer = async (entityId: string) => {
            await page
              .locator(`[data-testid="search-results"] [data-entity-id="${entityId}"] button`)
              .click();
          };
          const edgeClass = async (linkId: string) =>
            page.locator(`.react-flow__edge[data-id="${linkId}"]`).getAttribute("class");

          // 1. Frame selection highlights only its CAN-FD bus, traversed taps, and endpoints
          await selectExplorer("frame-front-radar");
          expect(await page.getByTestId("rf-node-net-canfd-front").getAttribute("data-trace-role")).toBe("related");
          expect(await page.getByTestId("rf-node-node-front-radar").getAttribute("data-trace-role")).toBe("related");
          expect(await page.getByTestId("rf-node-node-zcu-front").getAttribute("data-trace-role")).toBe("related");
          expect(await page.getByTestId("rf-node-net-canfd-rear").getAttribute("data-trace-role")).toBe("dimmed");
          expect(await page.getByTestId("rf-node-net-lin-latch").getAttribute("data-trace-role")).toBe("dimmed");
          expect(await page.getByTestId("rf-node-node-front-lighting").getAttribute("data-trace-role")).toBe("dimmed");
          expect(await page.getByTestId("rf-node-node-ccu").getAttribute("data-trace-role")).toBe("dimmed");
          expect(await page.getByTestId("rf-node-node-pdu-primary").getAttribute("data-trace-role")).toBe("dimmed");
          expect(await edgeClass("link-front-radar-canfd")).toContain("arction-rf-edge--highlighted");
          expect(await edgeClass("link-zcu-front-canfd")).toContain("arction-rf-edge--highlighted");
          expect(await edgeClass("link-front-lighting-canfd")).toContain("arction-rf-edge--trace-dimmed");
          expect(await edgeClass("link-ccu-backbone")).toContain("arction-rf-edge--trace-dimmed");

          // 2. ScheduleTable highlights only its LIN bus, taps, and LIN endpoints + Inspector Direct vs Transitive
          await selectExplorer("schedule-latch");
          expect(await page.getByTestId("rf-node-net-lin-latch").getAttribute("data-trace-role")).toBe("related");
          expect(await page.getByTestId("rf-node-node-rear-body-module").getAttribute("data-trace-role")).toBe("related");
          expect(await page.getByTestId("rf-node-node-latch").getAttribute("data-trace-role")).toBe("related");
          expect(await page.getByTestId("rf-node-net-canfd-front").getAttribute("data-trace-role")).toBe("dimmed");
          expect(await page.getByTestId("rf-node-node-pdu-primary").getAttribute("data-trace-role")).toBe("dimmed");
          expect(await edgeClass("link-lin-master")).toContain("arction-rf-edge--highlighted");
          expect(await edgeClass("link-lin-latch")).toContain("arction-rf-edge--highlighted");
          expect(await edgeClass("link-front-radar-canfd")).toContain("arction-rf-edge--trace-dimmed");

          const inspector = page.getByTestId("entity-inspector");
          const upDirect = inspector.getByTestId("inspector-upstream-direct");
          expect(await upDirect.textContent()).toContain("net-lin-latch");
          const downDirect = inspector.getByTestId("inspector-downstream-direct");
          expect(await downDirect.textContent()).toContain("frame-lin-latch");
          expect(await downDirect.textContent()).not.toContain("fn-latch-drive");
          const downTransitive = inspector.getByTestId("inspector-downstream-transitive");
          expect(await downTransitive.getAttribute("open")).toBeNull();
          await downTransitive.locator("summary").click();
          expect(await downTransitive.getAttribute("open")).not.toBeNull();
          expect(await downTransitive.textContent()).toContain("pdu-latch-cmd");
          expect(await downTransitive.textContent()).toContain("if-latch-cmd");
          expect(await downTransitive.textContent()).toContain("fn-latch-drive");

          // 3. SocketConnection highlights only traversed Ethernet links, switch, and provider/consumer Nodes
          await selectExplorer("sock-front-radar-udp");
          expect(await page.getByTestId("rf-node-node-zcu-front").getAttribute("data-trace-role")).toBe("related");
          expect(await page.getByTestId("rf-node-node-eth-switch").getAttribute("data-trace-role")).toBe("related");
          expect(await page.getByTestId("rf-node-node-ccu").getAttribute("data-trace-role")).toBe("related");
          expect(await page.getByTestId("rf-node-net-canfd-front").getAttribute("data-trace-role")).toBe("dimmed");
          expect(await page.getByTestId("rf-node-node-ivi-display").getAttribute("data-trace-role")).toBe("dimmed");
          expect(await page.getByTestId("rf-node-node-pdu-primary").getAttribute("data-trace-role")).toBe("dimmed");
          expect(await edgeClass("link-zcu-front-backbone")).toContain("arction-rf-edge--highlighted");
          expect(await edgeClass("link-ccu-backbone")).toContain("arction-rf-edge--highlighted");
          expect(await edgeClass("link-ivi-display-backbone")).toContain("arction-rf-edge--trace-dimmed");
          expect(await edgeClass("link-front-radar-canfd")).toContain("arction-rf-edge--trace-dimmed");

          // 4. Gateway PDU highlights union of CAN-FD Frame and Ethernet SocketConnection paths
          await selectExplorer("pdu-front-radar");
          expect(await page.getByTestId("rf-node-net-canfd-front").getAttribute("data-trace-role")).toBe("related");
          expect(await page.getByTestId("rf-node-node-front-radar").getAttribute("data-trace-role")).toBe("related");
          expect(await page.getByTestId("rf-node-node-zcu-front").getAttribute("data-trace-role")).toBe("related");
          expect(await page.getByTestId("rf-node-node-eth-switch").getAttribute("data-trace-role")).toBe("related");
          expect(await page.getByTestId("rf-node-node-ccu").getAttribute("data-trace-role")).toBe("related");
          expect(await page.getByTestId("rf-node-net-canfd-rear").getAttribute("data-trace-role")).toBe("dimmed");
          expect(await page.getByTestId("rf-node-node-pdu-primary").getAttribute("data-trace-role")).toBe("dimmed");
          expect(await edgeClass("link-front-radar-canfd")).toContain("arction-rf-edge--highlighted");
          expect(await edgeClass("link-zcu-front-canfd")).toContain("arction-rf-edge--highlighted");
          expect(await edgeClass("link-zcu-front-backbone")).toContain("arction-rf-edge--highlighted");
          expect(await edgeClass("link-ccu-backbone")).toContain("arction-rf-edge--highlighted");
          expect(await edgeClass("link-front-lighting-canfd")).toContain("arction-rf-edge--trace-dimmed");

          // 5. ServiceBinding selection highlights only its Ethernet links and endpoint Nodes
          await selectExplorer("sb-display-someip");
          expect(await page.getByTestId("rf-node-node-ccu").getAttribute("data-trace-role")).toBe("related");
          expect(await page.getByTestId("rf-node-node-eth-switch").getAttribute("data-trace-role")).toBe("related");
          expect(await page.getByTestId("rf-node-node-ivi-display").getAttribute("data-trace-role")).toBe("related");
          expect(await page.getByTestId("rf-node-net-canfd-front").getAttribute("data-trace-role")).toBe("dimmed");
          expect(await page.getByTestId("rf-node-node-pdu-primary").getAttribute("data-trace-role")).toBe("dimmed");
          expect(await edgeClass("link-ccu-backbone")).toContain("arction-rf-edge--highlighted");
          expect(await edgeClass("link-ivi-display-backbone")).toContain("arction-rf-edge--highlighted");
          expect(await edgeClass("link-zcu-front-backbone")).toContain("arction-rf-edge--trace-dimmed");

          // 6. Interface selection keeps power-only upstream PDU dimmed on Communication Topology
          await selectExplorer("if-front-radar-tracks");
          expect(await page.getByTestId("rf-node-node-pdu-primary").getAttribute("data-trace-role")).toBe("dimmed");
          expect(await page.getByTestId("rf-node-net-canfd-front").getAttribute("data-trace-role")).toBe("upstream");

          // 7. Communication Matrix SOME/IP and DDS tabs render bindings and open Inspector + read-only YAML
          await page.getByRole("tab", { name: "Communication Matrix" }).click();
          await page.getByRole("tab", { name: "SOME/IP" }).click();
          const someipTable = page.getByRole("table", { name: "SOME/IP ServiceBindings" });
          expect(await someipTable.textContent()).toContain("0x1001");
          expect(await someipTable.textContent()).toContain("239.20.0.1:30511");
          await page.getByRole("tab", { name: "DDS" }).click();
          const ddsTable = page.getByRole("table", { name: "DDS ServiceBindings" });
          expect(await ddsTable.textContent()).toContain("Vehicle/BodyState");
          expect(await ddsTable.textContent()).toContain("transient_local");

          expect(outboundRequests).toEqual([]);
          expect(pageErrors).toEqual([]);
        },
      );
    } finally {
      fs.rmSync(tmpProject, { recursive: true, force: true });
    }
  }, 60_000);

  it(
    "renders Diagnostics Matrix tab in read-only Pages with DoIP, CAN-TP derived rows, resolved paths, filters, and YAML jump",
    async () => {
      const tmpProject = fs.mkdtempSync(path.join(os.tmpdir(), "arction-pages-diag-"));
      try {
        fs.cpSync(zonalVehicle, tmpProject, { recursive: true });
        fs.writeFileSync(
          path.join(tmpProject, "physical/nodes/diagnostics.yaml"),
          `nodes:
  - id: node-diag-tester
    name: OBD-II DoIP Tester
    kind: ecu
    domain: domain-platform
    ports:
      - {id: eth0, name: ETH0, technology: ethernet, phy: 100BASE-TX, max_bandwidth_mbps: 100.0}
    diagnostics:
      role: tester
      doip:
        logical_address: 0x0E00
        routing_activation: [default, central_security]
      uds:
        services: ["0x10", "0x22", "0x3E"]
        sessions: [default, extended]
`,
        );
        const backbonePath = path.join(tmpProject, "physical/networks/backbone.yaml");
        fs.appendFileSync(
          backbonePath,
          `  - id: link-diag-tester-backbone
    name: Tester to Switch
    from_node: node-diag-tester
    from_port: eth0
    to_node: node-eth-switch
    to_port: p5
    max_bandwidth_mbps: 100.0
    domain: domain-platform
`,
        );
        const ccuPath = path.join(tmpProject, "physical/nodes/central-compute.yaml");
        fs.writeFileSync(
          ccuPath,
          fs.readFileSync(ccuPath, "utf-8").replace(
            "    description: Dual-fed fail-operational Central Compute Unit",
            `    diagnostics:
      role: gateway
      doip:
        logical_address: 0x0100
        routing_activation: [default, central_security]
      uds:
        services: ["0x10", "0x11", "0x22", "0x27", "0x3E"]
        sessions: [default, extended, programming]
        security_levels: [level_1, programming]
    description: Dual-fed fail-operational Central Compute Unit`,
          ),
        );
        const zonesPath = path.join(tmpProject, "physical/nodes/zones.yaml");
        fs.writeFileSync(
          zonesPath,
          fs.readFileSync(zonesPath, "utf-8").replace(
            "    description: Dual-fed 48V Front Zone Controller",
            `    diagnostics:
      role: edge
      doip:
        logical_address: 0x0200
        routing_activation: [default]
      uds:
        services: ["0x10", "0x22", "0x3E"]
        sessions: [default, extended]
    description: Dual-fed 48V Front Zone Controller`,
          ),
        );
        const adasPath = path.join(tmpProject, "physical/nodes/adas-sensors.yaml");
        fs.writeFileSync(
          adasPath,
          fs.readFileSync(adasPath, "utf-8").replace(
            "    description: Front bumper long-range radar",
            `    diagnostics:
      role: node
      cantp:
        physical_request_id: 0x710
        functional_request_id: 0x7DF
        response_id: 0x718
      uds:
        services: ["0x10", "0x22", "0x2E", "0x3E"]
        sessions: [default, extended]
        security_levels: [level_1]
    description: Front bumper long-range radar`,
          ),
        );
        fs.writeFileSync(
          path.join(tmpProject, "allocations/diagnostics.yaml"),
          `diagnostic_routes:
  - id: droute-front-radar
    tester: node-diag-tester
    target: node-front-radar
    path: [link-diag-tester-backbone, link-zcu-front-backbone, link-zcu-front-canfd, link-front-radar-canfd]
`,
        );

        await withServedPagesSite(
          {
            browser,
            cliBin,
            tmpPrefix: "arction-pages-diag-site-",
            sourceProjectDir: tmpProject,
            layoutYaml: "view: communication\nnodes: {}\n",
          },
          async ({ page, compiled, outboundRequests, pageErrors }) => {
            expect(compiled.summary.errors).toBe(0);
            expect(outboundRequests).toEqual([]);
            expect(pageErrors).toEqual([]);

            await page.getByRole("tab", { name: "Communication Matrix" }).click();
            await page.getByRole("tab", { name: "Diagnostics" }).click();

            const nodesTable = page.getByRole("table", { name: "Diagnostic Nodes" });
            expect(await nodesTable.textContent()).toContain("0x0100");
            expect(await nodesTable.textContent()).toContain("0x0200");
            expect(await nodesTable.textContent()).toContain("0x710");
            expect(await nodesTable.textContent()).toContain("droute-front-radar");

            const canTable = page.getByRole("table", { name: "Derived UDS CAN-TP Rows" });
            expect(await canTable.textContent()).toContain("0x710");
            expect(await canTable.textContent()).toContain("0x7DF");
            expect(await canTable.textContent()).toContain("0x718");

            // Click row -> opens Inspector and read-only YAML pane with zero edit buttons
            await nodesTable.getByRole("row", { name: /Front 77 GHz Long-Range Radar/ }).click();
            expect(await page.getByTestId("entity-inspector").textContent()).toContain("0x710");
            expect(await page.getByTestId("readonly-yaml-pane").textContent()).toContain(
              "node-front-radar",
            );
            expect(
              await page.getByRole("button", { name: /save|edit|delete|add|create/i }).count(),
            ).toBe(0);

            expect(outboundRequests).toEqual([]);
            expect(pageErrors).toEqual([]);
          },
        );
      } finally {
        fs.rmSync(tmpProject, { recursive: true, force: true });
      }
    },
    60_000,
  );

  it(
    "renders Diagnostic Paths overlay and Reprogramming Budget dashboard in read-only Pages with zero outbound requests",
    async () => {
      const tmpProject = fs.mkdtempSync(path.join(os.tmpdir(), "arction-pages-reprog-"));
      try {
        fs.cpSync(zonalVehicle, tmpProject, { recursive: true });
        const manifestPath = path.join(tmpProject, "arction.yaml");
        fs.writeFileSync(
          manifestPath,
          fs.readFileSync(manifestPath, "utf-8").replace(
            "  compute:\n",
            "  reprogramming:\n    efficiency: 0.5\n    warning_pct: 80.0\n    error_pct: 100.0\n  compute:\n",
          ),
        );
        fs.writeFileSync(
          path.join(tmpProject, "physical/nodes/diagnostics.yaml"),
          `nodes:
  - id: node-diag-tester
    name: OBD-II DoIP Tester
    kind: ecu
    domain: domain-platform
    ports:
      - {id: eth0, name: ETH0, technology: ethernet, phy: 100BASE-TX, max_bandwidth_mbps: 100.0}
    diagnostics:
      role: tester
      doip:
        logical_address: 0x0E00
        routing_activation: [default]
`,
        );
        fs.appendFileSync(
          path.join(tmpProject, "physical/networks/backbone.yaml"),
          `  - id: link-diag-tester-backbone
    name: Tester to Switch
    from_node: node-diag-tester
    from_port: eth0
    to_node: node-eth-switch
    to_port: p5
    max_bandwidth_mbps: 100.0
    domain: domain-platform
`,
        );
        const ccuPath = path.join(tmpProject, "physical/nodes/central-compute.yaml");
        fs.writeFileSync(
          ccuPath,
          fs.readFileSync(ccuPath, "utf-8").replace(
            "    description: Dual-fed fail-operational Central Compute Unit",
            `    diagnostics:
      role: gateway
      doip:
        logical_address: 0x0100
        routing_activation: [default]
      reprogramming:
        image_mb: 1500.0
        max_time_min: 10.0
    description: Dual-fed fail-operational Central Compute Unit`,
          ),
        );
        const zonesPath = path.join(tmpProject, "physical/nodes/zones.yaml");
        fs.writeFileSync(
          zonesPath,
          fs.readFileSync(zonesPath, "utf-8").replace(
            "    description: Dual-fed 48V Front Zone Controller",
            `    diagnostics:
      role: edge
      doip:
        logical_address: 0x0200
        routing_activation: [default]
    description: Dual-fed 48V Front Zone Controller`,
          ),
        );
        const adasPath = path.join(tmpProject, "physical/nodes/adas-sensors.yaml");
        fs.writeFileSync(
          adasPath,
          fs.readFileSync(adasPath, "utf-8").replace(
            "    description: Front bumper long-range radar",
            `    diagnostics:
      role: node
      cantp:
        physical_request_id: 0x710
        functional_request_id: 0x7DF
        response_id: 0x718
      reprogramming:
        image_mb: 24.0
        max_time_min: 1.5
    description: Front bumper long-range radar`,
          ),
        );

        await withServedPagesSite(
          {
            browser,
            cliBin,
            tmpPrefix: "arction-pages-reprog-site-",
            sourceProjectDir: tmpProject,
            layoutYaml: "view: communication\nnodes: {}\n",
          },
          async ({ page, compiled, outboundRequests, pageErrors }) => {
            expect(compiled.summary.errors).toBe(0);
            expect(outboundRequests).toEqual([]);
            expect(pageErrors).toEqual([]);

            // Reprogramming Budget section is strictly separate from Problems and shows warning target
            const reprogSection = page.getByTestId("budget-reprogramming-section");
            await reprogSection.waitFor({ state: "visible" });
            const reprogText = await reprogSection.textContent();
            expect(reprogText).toContain("Reprogramming Budget");
            expect(reprogText).toContain("node-front-radar");
            expect(reprogText).toContain("1.28 / 1.50 min");
            expect(reprogText).toContain("net-canfd-front");
            expect(reprogText).toContain("node-ccu");
            expect(reprogText).toContain("4.00 / 10.00 min");
            expect(reprogText).toContain("link-diag-tester-backbone");

            // Toggle Diagnostic Paths overlay ON
            const toggleBtn = page.getByTestId("toggle-diagnostic-paths-overlay");
            await toggleBtn.waitFor({ state: "visible" });
            expect(await toggleBtn.getAttribute("aria-pressed")).toBe("false");
            await toggleBtn.click();
            expect(await toggleBtn.getAttribute("aria-pressed")).toBe("true");

            const testerNode = page.getByTestId("rf-node-node-diag-tester");
            const radarNode = page.getByTestId("rf-node-node-front-radar");
            const zcuFrontNode = page.getByTestId("rf-node-node-zcu-front");
            await testerNode.waitFor({ state: "visible" });
            expect(await testerNode.getAttribute("data-diag-role")).toBe("tester");
            expect(await zcuFrontNode.getAttribute("data-diag-role")).toBe("edge");
            expect(await radarNode.getAttribute("data-status")).toBe("warning");
            expect(await radarNode.getAttribute("data-highlighted")).toBe("true");

            // Click Reprogramming Budget row -> opens Inspector with matching status & reprogramming details
            await reprogSection.locator('[data-entity-id="node-front-radar"] button').click();
            const inspector = page.getByTestId("entity-inspector");
            await inspector.waitFor({ state: "visible" });
            const inspText = await inspector.textContent();
            expect(inspText).toContain("Reprogramming Budget");
            expect(inspText).toContain("1.28 / 1.50 min");
            expect(inspText).toContain("net-canfd-front");

            expect(outboundRequests).toEqual([]);
            expect(pageErrors).toEqual([]);
          },
        );
      } finally {
        fs.rmSync(tmpProject, { recursive: true, force: true });
      }
    },
    60_000,
  );

  it(
    "shows a graceful single-revision notice in Version Comparison when built without --compare and makes zero 404 or external requests",
    async () => {
      await withServedPagesSite(
        {
          browser,
          cliBin,
          tmpPrefix: "arction-pages-single-rev-",
          sourceProjectDir: fixtureRoot,
          layoutYaml: "view: communication\nnodes: {}\n",
        },
        async ({ page, requestedUrls, outboundRequests, pageErrors }) => {
          await page.getByRole("tab", { name: "Version Comparison" }).click();
          const notice = page.getByTestId("version-comparison-empty");
          await notice.waitFor({ state: "visible" });
          const text = await notice.textContent();
          expect(text).toMatch(/single revision/i);
          expect(text).toContain("--compare");

          expect(
            await page.getByRole("button", { name: /save|edit|delete|add|create/i }).count(),
          ).toBe(0);
          expect(requestedUrls.some((u) => u.includes("comparisons/"))).toBe(false);
          expect(requestedUrls.some((u) => u.endsWith(".wasm"))).toBe(false);
          expect(outboundRequests).toEqual([]);
          expect(pageErrors).toEqual([]);
        },
      );
    },
    60_000,
  );

  it(
    "switches precomputed comparison pairs in the built static Pages site and renders entity diffs, Reprogramming Budget deltas, Direct Changes, and Impacted Teams with zero WASM or external requests",
    async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arction-pages-compare-e2e-"));
      let server: StaticServer | null = null;
      let page: Page | null = null;

      const runGit = (cwd: string, args: string[]) => {
        execFileSync("git", args, { cwd, encoding: "utf-8" });
      };
      const writeFile = (root: string, rel: string, content: string) => {
        const target = path.join(root, rel);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content);
      };

      try {
        const repoDir = path.join(tmpDir, "repo");
        fs.mkdirSync(repoDir, { recursive: true });
        runGit(repoDir, ["init", "-b", "main"]);
        runGit(repoDir, ["config", "user.name", "Arction Test"]);
        runGit(repoDir, ["config", "user.email", "test@arction.local"]);

        // Commit 1 (v1.0.0): schema_version 1
        writeFile(
          repoDir,
          "arction.yaml",
          "schema_version: 1\nproject:\n  id: pages-compare\n  name: Pages Compare Demo\n",
        );
        writeFile(
          repoDir,
          "teams.yaml",
          [
            "teams:",
            "  - { id: team-adas, name: ADAS Team, github_team: '@org/adas' }",
            "  - { id: team-body, name: Body Team, github_team: '@org/body' }",
            "  - { id: team-platform, name: Platform Team, github_team: '@org/platform' }",
            "domains:",
            "  - { id: domain-adas, name: ADAS, default_owner: team-adas }",
            "  - { id: domain-body, name: Body, default_owner: team-body }",
            "  - { id: domain-platform, name: Platform, default_owner: team-platform }",
            "",
          ].join("\n"),
        );
        writeFile(
          repoDir,
          "logical/core.yaml",
          [
            "functions:",
            "  - { id: fn-sensor, name: Sensor, domain: domain-adas }",
            "  - { id: fn-zcu, name: ZCU, domain: domain-body }",
            "interfaces:",
            "  - id: if-speed",
            "    name: Speed Signal",
            "    kind: signal",
            "    domain: domain-adas",
            "    producer: fn-sensor",
            "    consumers: [fn-zcu]",
            "    payload_bytes: 8",
            "    rate_hz: 50",
            "",
          ].join("\n"),
        );
        writeFile(
          repoDir,
          "physical/nodes/nodes.yaml",
          [
            "nodes:",
            "  - { id: node-sensor, name: Sensor, kind: sensor, domain: domain-adas }",
            "  - { id: node-zcu, name: Front ZCU, kind: ecu, domain: domain-body }",
            "",
          ].join("\n"),
        );
        writeFile(
          repoDir,
          "physical/networks/nets.yaml",
          [
            "networks:",
            "  - { id: net-canfd, name: Front CAN-FD, technology: can_fd, max_bandwidth_mbps: 5.0, domain: domain-platform }",
            "links:",
            "  - { id: link-s-can, name: Sensor CAN, from_node: node-sensor, network: net-canfd, domain: domain-platform }",
            "  - { id: link-z-can, name: ZCU CAN, from_node: node-zcu, network: net-canfd, domain: domain-platform }",
            "",
          ].join("\n"),
        );
        writeFile(
          repoDir,
          "allocations/alloc.yaml",
          [
            "function_allocations:",
            "  - { id: alloc-s, function: fn-sensor, node: node-sensor, domain: domain-adas }",
            "  - { id: alloc-z, function: fn-zcu, node: node-zcu, domain: domain-body }",
            "",
          ].join("\n"),
        );
        runGit(repoDir, ["add", "-A"]);
        runGit(repoDir, ["-c", "commit.gpgsign=false", "commit", "-m", "v1.0.0"]);
        runGit(repoDir, ["tag", "v1.0.0"]);

        // Commit 2 (v2.0.0): schema_version 2 with PDU, Frame, diagnostics, Reprogramming Budget
        writeFile(
          repoDir,
          "arction.yaml",
          [
            "schema_version: 2",
            "project:",
            "  id: pages-compare",
            "  name: Pages Compare Demo",
            "budgets:",
            "  reprogramming:",
            "    efficiency: 0.5",
            "    warning_pct: 80.0",
            "    error_pct: 100.0",
            "",
          ].join("\n"),
        );
        writeFile(
          repoDir,
          "logical/core.yaml",
          [
            "functions:",
            "  - { id: fn-sensor, name: Sensor, domain: domain-adas }",
            "  - { id: fn-zcu, name: ZCU, domain: domain-body }",
            "interfaces:",
            "  - id: if-speed",
            "    name: Speed Signal",
            "    kind: signal",
            "    domain: domain-adas",
            "    producer: fn-sensor",
            "    consumers: [fn-zcu]",
            "    payload_bytes: 8",
            "    rate_hz: 50",
            "    data_elements:",
            "      - { id: de-speed, name: Speed, type: uint, length_bits: 16 }",
            "",
          ].join("\n"),
        );
        const writeNodesV2 = (imageMb: number) =>
          writeFile(
            repoDir,
            "physical/nodes/nodes.yaml",
            [
              "nodes:",
              "  - id: node-tester",
              "    name: OBD Tester",
              "    kind: ecu",
              "    domain: domain-platform",
              "    diagnostics:",
              "      role: tester",
              "      doip: { logical_address: 0x0E80 }",
              "  - { id: node-sensor, name: Sensor, kind: sensor, domain: domain-adas }",
              "  - id: node-zcu",
              "    name: Front ZCU",
              "    kind: ecu",
              "    domain: domain-body",
              "    diagnostics:",
              "      role: node",
              "      cantp: { physical_request_id: 0x710, response_id: 0x718 }",
              "      reprogramming:",
              `        image_mb: ${imageMb}`,
              "        max_time_min: 10.0",
              "",
            ].join("\n"),
          );
        writeNodesV2(20.0);
        writeFile(
          repoDir,
          "physical/networks/nets.yaml",
          [
            "networks:",
            "  - { id: net-canfd, name: Front CAN-FD, technology: can_fd, max_bandwidth_mbps: 5.0, domain: domain-platform }",
            "links:",
            "  - { id: link-t-can, name: Tester CAN, from_node: node-tester, network: net-canfd, domain: domain-platform }",
            "  - { id: link-s-can, name: Sensor CAN, from_node: node-sensor, network: net-canfd, domain: domain-platform }",
            "  - { id: link-z-can, name: ZCU CAN, from_node: node-zcu, network: net-canfd, domain: domain-platform }",
            "",
          ].join("\n"),
        );
        const writeCommV2 = (canId: string) =>
          writeFile(
            repoDir,
            "communication/comm.yaml",
            [
              "pdus:",
              "  - id: pdu-speed",
              "    name: Speed PDU",
              "    length_kind: fixed",
              "    length_bytes: 8",
              "    mappings:",
              "      - { element: de-speed, start_bit: 0, byte_order: little_endian }",
              "frames:",
              "  - id: frame-speed",
              "    name: Speed Frame",
              "    network: net-canfd",
              "    pdu: pdu-speed",
              "    length_bytes: 8",
              `    can_id: ${canId}`,
              "    id_format: standard",
              "    fd: true",
              "    brs: true",
              "    send_type: cyclic",
              "    cycle_ms: 20",
              "    transmitter: node-sensor",
              "",
            ].join("\n"),
          );
        writeCommV2("0x100");
        runGit(repoDir, ["add", "-A"]);
        runGit(repoDir, ["-c", "commit.gpgsign=false", "commit", "-m", "v2.0.0"]);
        runGit(repoDir, ["tag", "v2.0.0"]);

        // Commit 3: increase reprogramming image_mb (200 MB over 5 Mbps @ 0.5 eff => 10.67 min > 10 min error)
        // and change frame-speed CAN ID (impacts consumer team-body)
        writeNodesV2(200.0);
        writeCommV2("0x140");
        runGit(repoDir, ["add", "-A"]);
        runGit(repoDir, ["-c", "commit.gpgsign=false", "commit", "-m", "v2.1.0"]);

        const siteDir = path.join(tmpDir, "site");
        execFileSync(
          cliBin,
          [
            "build-pages",
            repoDir,
            "--ui-bundle",
            pagesDistDir,
            "--compare",
            "v1.0.0",
            "--compare",
            "v2.0.0",
            "--out",
            siteDir,
          ],
          { cwd: workspaceRoot, encoding: "utf-8" },
        );

        server = await startStaticServer(siteDir);
        page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
        const { requestedUrls, outboundRequests, failedResponses, pageErrors } =
          attachPageRequestMonitor(page, server.baseUrl);

        await page.goto(`${server.baseUrl}/`, { waitUntil: "networkidle" });
        await page.waitForSelector(
          '[data-testid="communication-topology-view"][data-layout-ready="true"]',
        );

        await page.getByRole("tab", { name: "Version Comparison" }).click();
        const view = page.getByTestId("version-comparison-view");
        await view.waitFor({ state: "visible" });
        await page.getByTestId("comparison-entity-changes").waitFor({ state: "visible" });

        // Pair 0: v1.0.0 -> current (cross-schema v1 -> v2)
        const v1Text = await view.textContent();
        expect(v1Text).toContain("Schema v1 → v2");
        expect(v1Text).toContain("Speed Frame");
        expect(v1Text).toContain("Reprogramming Budget");
        expect(v1Text).toContain("node-zcu");

        // Switch to Pair 1: v2.0.0 -> current
        const pairSelect = view.getByLabel("Comparison pair");
        await pairSelect.selectOption("v2.0.0");
        await page.waitForFunction(() => {
          const el = document.querySelector('[data-testid="comparison-budget-deltas"]');
          return !!el && (el.textContent ?? "").includes("introduced error");
        });

        const budgetText = await view.getByTestId("comparison-budget-deltas").textContent();
        expect(budgetText).toContain("Reprogramming Budget");
        expect(budgetText).toContain("node-zcu");
        expect(budgetText).toContain("introduced error");

        const entityText = await view.getByTestId("comparison-entity-changes").textContent();
        expect(entityText).toContain("can_id");
        expect(entityText).toContain("256 → 320");

        const directText = await view.getByTestId("comparison-direct-changes").textContent();
        expect(directText).toContain("Platform Team");
        expect(directText).toContain("Body Team");

        const impactedText = await view.getByTestId("comparison-impacted-teams").textContent();
        expect(impactedText).toContain("ADAS Team");
        expect(impactedText).toContain("frame-speed");

        // Zero WASM, zero 404s, zero outbound requests, strict read-only
        expect(
          await page.getByRole("button", { name: /save|edit|delete|add|create/i }).count(),
        ).toBe(0);
        expect(requestedUrls.some((u) => u.endsWith("/comparisons/index.json"))).toBe(true);
        expect(requestedUrls.some((u) => u.endsWith("/comparisons/v1.0.0/diff.json"))).toBe(true);
        expect(requestedUrls.some((u) => u.endsWith("/comparisons/v2.0.0/diff.json"))).toBe(true);
        expect(requestedUrls.some((u) => u.endsWith(".wasm"))).toBe(false);
        expect(failedResponses).toEqual([]);
        expect(outboundRequests).toEqual([]);
        expect(pageErrors).toEqual([]);
      } finally {
        if (page) {
          await page.close();
        }
        if (server) {
          await server.close();
        }
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
    60_000,
  );
});
