import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium, type Locator, type Page, type Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  desktopDistDir,
  ensureIpcBridgeBuilt,
  openOfflineDesktopSession as openOfflineSession,
  startIpcBridge as startSharedIpcBridge,
} from "./desktopHelpers";
import {
  budgetWarningProjects,
  buildCli,
  fixtureRoot,
  createV1Vehicle,
  writePackingProject,
  writeProjectFile,
  zonalVehicle,
  workspaceRoot,
  type StaticServer,
} from "./helpers";

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf-8",
  });
}

function runCliDiff(cliBin: string, repo: string, base: string) {
  return JSON.parse(
    execFileSync(cliBin, [
      "diff",
      "--repo",
      repo,
      "--base",
      base,
      "--head",
      ".",
      "--format",
      "json",
    ], { encoding: "utf8" }),
  );
}

function commitBaseline(repo: string) {
  runGit(repo, ["init", "-b", "main"]);
  runGit(repo, ["config", "user.email", "architect@example.com"]);
  runGit(repo, ["config", "user.name", "E/E Architect"]);
  runGit(repo, ["add", "."]);
  runGit(repo, ["commit", "-m", "Remote baseline"]);
  runGit(repo, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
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

function startIpcBridge() {
  return startSharedIpcBridge({ tracePrefix: "arction-net-", expectGitExec: true });
}

async function connect(page: Page, source: Locator, target: Locator) {
  // Wait for React Flow to finish measuring and fitting the nodes before pressing.
  await target.hover({ trial: true });
  await source.hover();
  await page.mouse.down();
  const to = (await target.boundingBox())!;
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 15 });
  await page.mouse.up();
}

function openOfflineDesktopSession(
  browser: Browser,
  bridge: ReturnType<typeof startIpcBridge>,
) {
  return openOfflineSession(browser, bridge, { defaultTimeoutMs: 8000 });
}

describe("Arction Desktop bidirectional authoring E2E against a real temporary Git repository", () => {
  let browser: Browser;
  let cliBin: string;

  beforeAll(async () => {
    cliBin = buildCli();
    await ensureIpcBridgeBuilt();
    expect(
      fs.existsSync(path.join(desktopDistDir, "index.html")),
      "apps/desktop/dist must be built before running desktop authoring E2E tests",
    ).toBe(true);
    browser = await chromium.launch({ headless: true });
  }, 600_000);

  afterAll(async () => {
    if (browser) {
      await browser.close();
    }
  });

  async function withLayoutProject(
    test: (page: Page, repo: string) => Promise<void>,
    prepare?: (repo: string) => void,
    source = zonalVehicle,
  ) {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "arction-layout-"));
    fs.cpSync(source, repo, { recursive: true });
    prepare?.(repo);
    commitBaseline(repo);
    const bridge = startIpcBridge();
    const session = await openOfflineDesktopSession(browser, bridge);
    try {
      const { page } = session;
      await page.getByLabel("Architecture Project Path").fill(repo);
      await page.getByText("Open Path").click();
      await test(page, repo);
      session.assertCleanOffline();
    } finally {
      await session.context.close();
      await session.server.close();
      await bridge.closeAndCheckOffline();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  }

  async function openLayout(page: Page, id: string) {
    await page.getByTestId("search-results").locator(`[data-entity-id="${id}"]`).click();
    await page.getByRole("button", { name: "Bit Layout…" }).click();
    return page.getByRole("dialog", { name: "Bit Layout" });
  }

  it("configures and clears TSN FRER recovery through Desktop IPC", async () => {
    await withLayoutProject(async (page, repo) => {
      const select = (id: string) => page.getByTestId("search-results").locator(`[data-entity-id="${id}"]`).click();
      const form = page.getByTestId("entity-authoring-form");
      const save = async () => {
        await form.getByRole("button", {name: "Save Changes"}).click();
        await form.getByText("Saved minimal YAML diff.").waitFor();
      };
      const read = () => fs.readFileSync(path.join(repo, "allocations/a.yaml"), "utf8");
      const before = read();
      await select("route-a");
      const enable = form.getByLabel("Enable FRER recovery");
      expect(await enable.count()).toBe(1);
      await enable.check();
      const settings = form.getByRole("group", {name: "IEEE 802.1CB"});
      expect(await settings.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      const controls = await settings.locator("select, input[type=number]").evaluateAll(elements =>
        elements.map(el => el.getBoundingClientRect()));
      expect(controls).toHaveLength(6);
      expect(controls.slice(1).every((box, i) => box.top >= controls[i].bottom)).toBe(true);
      const replication = form.getByLabel("Replication node");
      expect(await replication.locator('option[value="node-s"]').count()).toBe(0);
      await replication.selectOption("node-a");
      await form.getByLabel("Elimination node").selectOption("node-b");
      await form.getByLabel("Maximum differential delay (µs)").fill("1500");
      await form.getByLabel("Recovery algorithm").selectOption("vector");
      await form.getByLabel("History length").fill("32");
      await form.getByLabel("Reset timeout (ms)").fill("50");
      await save();
      const problem = page.getByTestId("problems-section").getByText("frer_differential_delay_exceeded");
      await page.getByRole("button", {name: "Close inspector"}).click();
      await problem.waitFor();
      await select("if-a");
      await select("route-a");
      expect(await form.getByLabel("History length").inputValue()).toBe("32");
      await form.getByLabel("Maximum differential delay (µs)").fill("2000");
      await save();
      await problem.waitFor({state:"detached"});
      for (const part of ["replication_node: node-a", "elimination_node: node-b", "max_differential_delay_us: 2000",
        "algorithm: vector", "history_length: 32", "reset_timeout_ms: 50", "# primary"]) expect(read()).toContain(part);
      execFileSync(cliBin, ["check",repo]);
      await enable.uncheck();
      await save();
      expect(read()).toBe(before);
    }, repo => {
      const file = path.join(repo, "physical/nodes/a.yaml");
      fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("name: Sender", "name: Front Zone Controller (ZCU-F) for camera frame replication"));
    }, path.join(workspaceRoot, "tests/fixtures/tsn"));
  }, 60000);

  it("edits TSN constraints through Desktop IPC without rewriting unrelated YAML", async () => {
    await withLayoutProject(async (page, repo) => {
      const select = (id: string) => page.getByTestId("search-results").locator(`[data-entity-id="${id}"]`).click();
      const form = page.getByTestId("entity-authoring-form");
      const save = async () => {
        await form.getByRole("button", { name: "Save Changes" }).click();
        await form.getByText("Saved minimal YAML diff.").waitFor();
      };
      const read = (file: string) => fs.readFileSync(path.join(repo, file), "utf8");
      await select("net-a");
      expect(await form.getByLabel("Grandmaster Node").count()).toBe(1);
      await form.getByLabel("gPTP Domain", {exact:true}).fill("3");
      await save();
      const network = read("physical/networks/a.yaml");
      expect(network).toContain("domain: 3");
      expect(network).toContain("# backbone clock");
      await select("route-a");
      const add = form.getByRole("button",{name:"Add Redundant Path"});
      expect(await add.count()).toBe(1);
      await add.click();
      const replica = form.getByRole("group",{name:"Redundant Path 2"});
      const candidates = replica.getByLabel("Add path hop");
      const choices = () => candidates.locator("option").evaluateAll(options =>
        options.map(option => option.getAttribute("value")).filter(Boolean));
      expect(await choices()).toEqual(["link-a", "link-c"]);
      await candidates.selectOption("link-a");
      await replica.getByText("+ Add Hop").click();
      expect(await choices()).toEqual(["link-b"]);
      await replica.getByLabel("Remove hop 1").click();
      await candidates.selectOption("link-c");
      await replica.getByText("+ Add Hop").click();
      expect(await choices()).toEqual([]);
      await form.getByRole("checkbox",{name:/node-a/}).check();
      await save();
      const problems = page.getByTestId("problems-section");
      await page.getByRole("button",{name:"Close inspector"}).click();
      await problems.getByText("undeclared_shared_node").click();
      await page.getByRole("button",{name:"View in YAML"}).click();
      await page.getByTestId("yaml-source-pane").getByText(/id: route-a/).first().waitFor();
      await form.getByRole("checkbox",{name:/node-b/}).check();
      await save();
      await problems.getByText("undeclared_shared_node").waitFor({state:"detached"});
      expect(read("allocations/a.yaml")).toContain("path: [link-a, link-b] # primary");
      await select("if-a");
      expect(await form.getByLabel("TSN Stream ID").count()).toBe(1);
      await form.getByLabel("TSN Stream ID").fill("video-new");
      await form.getByLabel("Traffic class").selectOption("5");
      await save();
      expect(read("logical/a.yaml")).toContain("stream_id: video-new");
      expect(read("logical/a.yaml")).toContain("traffic_class: 5");
      await select("node-a");
      await page.getByRole("button",{name:/Manage Ports/}).click();
      expect(await page.getByLabel("a gPTP role", {exact:true}).count()).toBe(1);
      await page.getByLabel("a Qbv cycle (µs)").fill("2000");
      await page.getByLabel("a Gate 1 close (µs)").fill("190");
      await page.getByLabel("a CBS 1 idle slope (%)").fill("8");
      await page.getByRole("button",{name:"Save Ports"}).click();
      await page.getByRole("dialog",{name:/Manage Communication Ports/}).waitFor({state:"detached"});
      const nodes = read("physical/nodes/a.yaml");
      for (const part of ["cycle_us: 2000", "close_us: 190", "idle_slope_pct: 8", "# preserve port membership"]) expect(nodes).toContain(part);
      execFileSync(cliBin, ["check",repo]);
    }, repo => {
      const file = path.join(repo, "allocations/a.yaml");
      fs.writeFileSync(file, fs.readFileSync(file,"utf8").split("    redundant_paths:")[0]);
      const nodes = path.join(repo, "physical/nodes/a.yaml");
      fs.writeFileSync(nodes, fs.readFileSync(nodes,"utf8").replace(/ {6}- \{id: ([cd]), technology: ethernet\}/g,
        (row, id) => row + "\n      - {id: can, technology: can}\n" +
          "      - {id: other, technology: ethernet, ethernet: {vlan_network: net-a, gptp_role: " +
          (id === "c" ? "master" : "passive") + "}}"));
      const network = path.join(repo, "physical/networks/a.yaml");
      fs.writeFileSync(network, fs.readFileSync(network,"utf8")
        .replace("      gptp:", "      vlans: [{id: 10}, {id: 20}]\n      gptp:") +
        "  - {id: link-can, name: CAN, domain: domain-a, from_node: node-a, from_port: can, to_node: node-b, to_port: can}\n" +
        "  - {id: link-other, name: Other, domain: domain-a, from_node: node-a, from_port: other, to_node: node-b, to_port: other, ethernet: {allowed_vlans: [20]}}\n");
      const logical = path.join(repo, "logical/a.yaml");
      fs.writeFileSync(logical, fs.readFileSync(logical,"utf8").replace("    tsn_stream:", "    vlan_id: 10\n    tsn_stream:"));
    }, path.join(workspaceRoot, "tests/fixtures/tsn"));
  }, 60000);

  it("matrix authoring detects CAN conflicts, refreshes the budget and jumps to editable YAML", async () => {
    await withLayoutProject(async page => {
      await page.getByRole("tab",{name:"Communication Matrix"}).click();
      await page.getByRole("button",{name:"+ Add Frame"}).click();
      const dialog=page.getByRole("dialog",{name:"Create Frame"});
      await dialog.getByLabel("Name",{exact:true}).fill("Telemetry");
      await dialog.getByLabel("Network",{exact:true}).selectOption("net-canfd-front");
      await dialog.locator('[data-yaml-key="pdu"] select').selectOption("pdu-inverter-status");
      await dialog.getByLabel(/Transmitter/).selectOption("node-inverter-ecu");
      await dialog.getByLabel(/CAN ID/).fill("8");
      await dialog.getByRole("alert").filter({hasText:"frame-existing"}).waitFor();
      await dialog.getByLabel(/CAN ID/).fill("257");
      await dialog.getByLabel(/Cycle/).fill("1");
      await dialog.getByRole("button",{name:"Create",exact:true}).click();
      const row=page.getByRole("row",{name:/0x101.*Actual Motor Torque/});
      await row.click();
      await page.getByTestId("yaml-source-pane").getByText(/can_id: 257/).first().waitFor();
      const form=page.getByTestId("entity-authoring-form");
      await form.getByLabel(/CAN ID/).fill("258");
      await form.getByText("Save Changes").click();
      await page.getByRole("row",{name:/0x102.*Actual Motor Torque/}).waitFor();
      await page.getByRole("button",{name:"Budget",exact:true}).click();
      await page.getByTestId("budget-network-section").getByText(/85.7%/).first().waitFor();
      await page.getByRole("row",{name:/0x102.*Actual Motor Torque/}).click();
      await page.getByRole("button",{name:"Delete",exact:true}).click();
      await page.getByText("Confirm Delete").click();
      await page.getByRole("row",{name:/0x102/}).first().waitFor({state:"detached"});
    }, repo => {
      fs.writeFileSync(path.join(repo,"communication/frames.yaml"),`frames:
  - id: frame-existing
    name: Existing
    network: net-canfd-front
    pdu: pdu-rear-access
    can_id: 8
    id_format: standard
    fd: true
    brs: true
    length_bytes: 32
    send_type: cyclic
    cycle_ms: 2
    transmitter: node-zcu-front
`);
    });
  });

  it("matrix authoring checks LIN IDs and saves a repeating schedule offline", async () => {
    await withLayoutProject(async page => {
      await page.getByRole("tab",{name:"Communication Matrix"}).click();
      await page.getByRole("tab",{name:"LIN",exact:true}).click();
      await page.getByRole("button",{name:"+ Add Frame"}).click();
      const dialog=page.getByRole("dialog",{name:"Create Frame"});
      await dialog.getByLabel("Name",{exact:true}).fill("Latch");
      await dialog.getByLabel("Network",{exact:true}).selectOption("lin");
      await dialog.locator('[data-yaml-key="pdu"] select').selectOption("reading");
      await dialog.getByLabel(/Publisher/).selectOption("node-rear-body-module");
      await dialog.getByLabel(/LIN ID/).fill("0");
      await dialog.getByRole("alert").filter({hasText:"heartbeat"}).waitFor();
      await dialog.getByLabel(/LIN ID/).fill("16");
      await dialog.getByRole("button",{name:"Create",exact:true}).click();
      await page.getByRole("row",{name:/16.*Latch/}).waitFor();
      await page.getByRole("button",{name:"+ Add ScheduleTable"}).click();
      const schedule=page.getByRole("dialog",{name:"Create ScheduleTable"});
      await schedule.getByLabel("Name",{exact:true}).fill("Polling");
      for (const [index,id] of ["frame-1","heartbeat","frame-1"].entries()) {
        await schedule.getByRole("button",{name:"Add slot"}).click();
        await schedule.getByLabel("Slot frame").nth(index).selectOption(id);
        await schedule.getByLabel("Delay (ms)").nth(index).fill("10");
      }
      await schedule.getByRole("button",{name:"Create",exact:true}).click();
      const rows=page.getByRole("row",{name:/Polling.*30 ms/});
      await rows.first().click();
      expect(await rows.count()).toBe(3);
      const form=page.getByTestId("entity-authoring-form");
      await form.getByLabel("Delay (ms)").first().fill("11");
      await form.getByText("Save Changes").click();
      await page.getByRole("row",{name:/Polling.*31 ms.*11 ms/}).waitFor();
      await page.getByRole("row",{name:/16.*Latch/}).click();
      await page.getByRole("button",{name:"Delete",exact:true}).click();
      expect(await page.getByRole("alertdialog").textContent()).toContain("1 ScheduleTable");
      await page.getByRole("alertdialog").getByText("Cancel").click();
      await page.getByRole("row",{name:/Polling.*31 ms.*11 ms/}).click();
      await page.getByRole("button",{name:"Delete",exact:true}).click();
      await page.getByText("Confirm Delete").click();
      await page.getByRole("row",{name:/Polling/}).first().waitFor({state:"detached"});
    }, repo => {
      fs.writeFileSync(path.join(repo,"physical/networks/lin.yaml"),`networks:
  - {id: lin, name: LIN, technology: lin, domain: domain-body, max_bandwidth_mbps: 0.02}
links:
  - {id: tap, name: Tap, from_node: node-rear-body-module, network: lin, domain: domain-body}
`);
      fs.writeFileSync(path.join(repo,"communication/lin.yaml"),`pdus:
  - {id: reading, name: Reading, length_kind: fixed, length_bytes: 2, domain: domain-body}
  - {id: pulse, name: Pulse, length_kind: fixed, length_bytes: 1, domain: domain-body}
frames:
  - id: heartbeat
    name: Alive
    network: lin
    pdu: pulse
    frame_id: 0
    length_bytes: 1
    publisher: node-rear-body-module
`);
    });
  });

  describe("zonal-vehicle PDU layout", () => {
    it("shows payload and trailing protection bits on the byte grid", async () => {
      await withLayoutProject(async page => {
        const grid = await openLayout(page, "pdu-inverter-status");
        expect(await grid.getByRole("button", { name: /^Byte \d+, bit / }).count()).toBe(512);
        await grid.getByLabel("Byte 0, bit 0 · de-motor-torque").waitFor();
        await grid.getByLabel("Byte 59, bit 7 · Free").waitFor();
        await grid.getByLabel("Byte 60, bit 0 · E2E").waitFor();
        await grid.getByRole("button", { name: "Cancel" }).click();
        const rear = await openLayout(page, "pdu-rear-access");
        await rear.getByLabel("Byte 22, bit 0 · E2E").waitFor();
        await rear.getByLabel("Byte 24, bit 0 · SecOC").waitFor();
      });
    });

    it("marks byte grid conflicts and previews core Problems before saving", async () => {
      await withLayoutProject(async (page, repo) => {
        const grid = await openLayout(page, "pdu-inverter-status");
        await grid.getByRole("button", { name: /Inverter Temperature/ }).click();
        await grid.getByLabel("Byte 1, bit 7 · de-motor-torque").click();
        await grid.getByLabel(/Byte 1, bit 7 .*Overlap/).waitFor();
        await grid.getByText("mapping_overlap", { exact: true }).waitFor();
        await grid.getByLabel("Byte 59, bit 7 · Free").click();
        await grid.getByLabel(/Byte 60, bit 0 .*E2E.*Collision/).waitFor();
        await grid.getByText("mapping_out_of_bounds", { exact: true }).waitFor();
        await grid.getByLabel("Byte 63, bit 7 · E2E").click();
        await grid.getByLabel(/Byte 63, bit 7 .*Overflow/).waitFor();
        await grid.getByRole("button", { name: "Remove mapping" }).click();
        await grid.getByText("missing_element_mapping", { exact: true }).waitFor();
        expect(runGit(repo, ["diff"])).toBe("");
      });
    });

    it("saves byte grid changes as a minimal Git diff and refreshes Problems and YAML", async () => {
      await withLayoutProject(async (page, repo) => {
        const file = path.join(repo, "communication/powertrain.yaml");
        const original = fs.readFileSync(file, "utf8");
        const grid = await openLayout(page, "pdu-inverter-status");
        const save = grid.getByRole("button", { name: "Save Layout" });
        await grid.getByRole("button", { name: /Actual Motor Torque/ }).click();
        await grid.getByRole("button", { name: "Remove mapping" }).click();
        await grid.getByLabel("Byte 0, bit 0 · Free").click();
        expect(await save.isDisabled()).toBe(true);
        await grid.getByRole("button", { name: /Inverter Temperature/ }).click();
        await grid.getByLabel("Byte 3, bit 0 · Free").click();
        await save.click();
        await grid.waitFor({ state: "detached" });
        expect(runGit(repo, ["diff", "--numstat"]).trim()).toBe("1\t1\tcommunication/powertrain.yaml");
        expect(fs.readFileSync(file, "utf8")).toBe(original.replace("start_bit: 16", "start_bit: 24"));
        await page.getByRole("button", { name: "View in YAML" }).click();
        const yaml = page.getByTestId("yaml-source-pane");
        await yaml.getByText(/start_bit: 24/).first().waitFor();
        await page.getByRole("button", { name: "Bit Layout…" }).click();
        await grid.getByRole("button", { name: /Inverter Temperature/ }).click();
        await grid.getByRole("button", { name: "Remove mapping" }).click();
        await save.click();
        await grid.waitFor({ state: "detached" });
        await page.getByTestId("problems-section").getByText("missing_element_mapping").waitFor({ state: "attached" });
        await yaml.getByText(/start_bit: 24/).first().waitFor({ state: "detached" });
        expect(fs.readFileSync(file, "utf8")).not.toContain("de-inverter-temperature");
      });
    });

    it("keeps the surviving Signal comment when deleting one copy and moving another", async () => {
      const first = "      - {interface: if-status, start_bit: 32, byte_order: little_endian} # first copy\n";
      const second = "      - {interface: if-status, start_bit: 40, byte_order: little_endian} # second copy\n";
      await withLayoutProject(async (page, repo) => {
        const file = path.join(repo, "communication/powertrain.yaml");
        const original = fs.readFileSync(file, "utf8");
        const grid = await openLayout(page, "pdu-inverter-status");
        await grid.getByRole("button", { name: /Status Byte.*@32/ }).click();
        await grid.getByRole("button", { name: "Remove mapping" }).click();
        await grid.getByLabel("Byte 6, bit 0 · Free").click();
        await grid.getByRole("button", { name: "Save Layout" }).click();
        await grid.waitFor({ state: "detached" });
        expect(fs.readFileSync(file, "utf8")).toBe(
          original.replace(first, "").replace(second, second.replace("bit: 40", "bit: 48")),
        );
      }, repo => {
        fs.appendFileSync(path.join(repo, "logical/body.yaml"), `  - id: if-status
    name: Status Byte
    kind: signal
    payload_bytes: 1
    rate_hz: 10
`);
        fs.appendFileSync(path.join(repo, "communication/powertrain.yaml"), first + second);
      });
    });

    it("navigates the variable byte grid and discards an opaque Signal draft", async () => {
      await withLayoutProject(async (page, repo) => {
        const grid = await openLayout(page, "pdu-camera-video");
        expect(await grid.getByLabel("Byte 0, bit 0 · if-front-camera-stream").textContent()).toBe("16777208");
        await grid.getByRole("button", { name: "Remove mapping" }).click();
        await grid.getByRole("button", { name: /Front Camera Video Stream.*Whole Signal/ }).click();
        await grid.getByLabel("Byte 0, bit 0 · Free").click();
        await grid.getByLabel("Byte order").selectOption("little_endian");
        await grid.getByLabel("Go to byte").fill("2097151");
        await grid.getByLabel("Go to byte").press("Enter");
        expect(await grid.getByLabel("Byte 2097151, bit 7 · if-front-camera-stream").textContent()).toBe("16777215");
        expect(await grid.getByRole("button", { name: /^Byte \d+, bit / }).count()).toBeLessThanOrEqual(512);
        await page.keyboard.press("Escape");
        await grid.getByRole("button", { name: "Discard Changes" }).click();
        await grid.waitFor({ state: "detached" });
        expect(runGit(repo, ["diff"])).toBe("");
      });
    });
  });

  it("authors DataElements and SignalMappings with live layout Problems and YAML navigation", async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "arction-packing-"));
    fs.cpSync(fixtureRoot, repo, {recursive:true});
    fs.writeFileSync(path.join(repo,"arction.yaml"),"schema_version: 2\n");
    const file = path.join(repo, "logical/adas.yaml");
    fs.appendFileSync(file, `  - id: speed
    name: Speed
    kind: signal
    producer: fn-perception
    consumers: [fn-planning]
    domain: domain-adas
    payload_bytes: 2 # preserve this
    rate_hz: 10
`);
    const bridge = startIpcBridge();
    const session = await openOfflineDesktopSession(browser, bridge);
    try {
      const {page} = session;
      await page.getByLabel("Architecture Project Path").fill(repo);
      await page.getByText("Open Path").click();
      const explorer = page.getByTestId("search-results");
      const select = (id: string) => explorer.locator(`[data-entity-id="${id}"]`).click();
      await select("speed");
      const form = page.getByTestId("entity-authoring-form");
      const save = async () => {
        await form.getByText("Save Changes").click();
        await form.getByText("Saved minimal YAML diff.").waitFor();
      };
      await form.getByRole("button", {name: "Add DataElement"}).click();
      await form.getByLabel("DataElement ID").fill("velocity");
      await form.getByLabel("DataElement name").fill("Velocity");
      await form.getByLabel("Length (bits)").fill("16");
      await save();
      await page.getByRole("button", {name: "Close inspector"}).click();
      await page.getByTestId("problems-section").getByText("missing_element_mapping").waitFor();
      await page.getByLabel("Create entity").selectOption("pdu");
      const dialog = page.getByRole("dialog",{name:"Create PDU"});
      await dialog.locator('[data-yaml-key="name"] input').fill("Speed PDU");
      await dialog.locator('[data-yaml-key="length_bytes"] input').fill("2");
      await dialog.getByText("Add SignalMapping").click();
      await dialog.getByLabel("Mapping target").selectOption("velocity");
      await dialog.getByLabel("Start bit").fill("1");
      await dialog.getByRole("button",{name:"Create",exact:true}).click();
      const problems = page.getByTestId("problems-section");
      await problems.getByText("mapping_out_of_bounds").waitFor({state:"attached"});
      if (!(await form.getByLabel("Start bit").count())) await select("pdu-1");
      await form.getByLabel("Start bit").fill("0");
      await save();
      await problems.getByText("mapping_out_of_bounds").waitFor({state:"detached"});
      expect(fs.readFileSync(file,"utf8")).toContain("payload_bytes: 2 # preserve this");
      await select("velocity");
      await form.getByLabel("Unit", {exact: true}).fill("km/h");
      await save();
      expect(fs.readFileSync(file, "utf8")).toContain("unit: km/h");
      await page.getByRole("button",{name:"View in YAML"}).click();
      await page.getByTestId("yaml-source-pane").getByText(/id: velocity/).first().waitFor();
      await form.getByText("Remove DataElement").click();
      await form.getByText("Save Changes").click();
      await explorer.locator('[data-entity-id="velocity"]').waitFor({state: "detached"});
      expect(fs.readFileSync(file, "utf8")).not.toContain("id: velocity");
      await select("pdu-1");
      await form.getByText("Remove SignalMapping").click();
      await save();
      await page.getByRole("button",{name:"Delete",exact:true}).click();
      await page.getByText("Confirm Delete").click();
      await explorer.locator('[data-entity-id="pdu-1"]').waitFor({state: "detached"});
      session.assertCleanOffline();
    } finally {
      await session.context.close();
      await session.server.close();
      await bridge.closeAndCheckOffline();
      fs.rmSync(repo,{recursive:true,force:true});
    }
  });

  const budgetCodes = ["compute_partition_budget_warning", "network_budget_warning"];
  const example3 = process.env.ARCTION_EXAMPLE3_DIR;
  it.each([
    ...budgetWarningProjects.map(project => ({ ...project, codes: budgetCodes })),
    ...(example3 ? [{
      name: "ee-arch-example3",
      project: example3,
      codes: [...budgetCodes, "reprogramming_budget_warning"],
    }] : []),
  ])("shows budget warnings as Problems in $name offline", async ({ project, codes }) => {
    const bridge = startIpcBridge();
    const session = await openOfflineDesktopSession(browser, bridge);
    try {
      const { page } = session;
      await page.getByLabel("Architecture Project Path").fill(project);
      await page.getByText("Open Path").click();
      const problems = page.getByTestId("problems-section");
      await problems.getByRole("heading", { name: `Problems (${codes.length})` }).waitFor();
      for (const code of codes) {
        await problems.getByText(code).waitFor();
      }
      await problems.getByText("network_budget_warning").click();
      const inspector = page.getByTestId("entity-inspector");
      await inspector.getByRole("heading", { name: "Problems (1)" }).waitFor();
      expect(await inspector.textContent()).toContain("net-canfd-front");
      session.assertCleanOffline();
    } finally {
      await session.context.close();
      await session.server.close();
      await bridge.closeAndCheckOffline();
    }
  });

  it("saves a shared VLAN membership on a spare switch port in the v1 zonal vehicle", async () => {
    const repo = createV1Vehicle();
    const bridge = startIpcBridge();
    let server: StaticServer | null = null;
    try {
      commitBaseline(repo);
      const session = await openOfflineDesktopSession(browser, bridge);
      server = session.server;
      const {page, context} = session;
      page.setDefaultTimeout(6000);
      await page.getByLabel("Architecture Project Path").fill(repo);
      await page.getByText("Open Path").click();
      const explorer = page.getByTestId("search-results");
      const inheritedLink = explorer.getByText("link-zcu-front-backbone", { exact: true });
      await inheritedLink.click();
      const network = page.getByTestId("entity-authoring-form").getByLabel("Network", { exact: true });
      expect(await network.locator("option:checked").textContent()).toBe("(inherit: net-eth-backbone)");
      expect(await page.getByLabel("Allow 10 · ADAS").isChecked()).toBe(true);
      await explorer.getByText("node-eth-switch",{exact:true}).click();
      const manage = page.getByRole("button",{name:/Manage Ports/});
      await manage.click();
      expect(await page.getByLabel("p1 Untagged VLAN (PVID)").inputValue()).toBe("10");
      expect(await page.getByLabel("p2 Untagged VLAN (PVID)").inputValue()).toBe("10");
      expect(await page.getByLabel("p0 Tagged 20 · Cockpit").isChecked()).toBe(true);
      await page.getByLabel("p5 VLAN Network").selectOption("net-eth-backbone");
      await page.getByLabel("p5 Untagged VLAN (PVID)").selectOption("10");
      await page.getByRole("button",{name:"Save Ports"}).click();
      await page.getByRole("dialog",{name:/Manage Communication Ports/}).waitFor({state:"detached"});
      expect(runGit(repo,["diff","--name-only"]).trim()).toBe("physical/nodes/central-compute.yaml");
      expect(runGit(repo,["diff"])).toContain("vlan_network: net-eth-backbone");
      execFileSync(cliBin, ["check",repo]);
      await manage.click();
      expect(await page.getByLabel("p5 Untagged VLAN (PVID)").inputValue()).toBe("10");
      await page.getByRole("button", { name: "Close port manager" }).click();
      await inheritedLink.click();
      expect(await network.locator("option:checked").textContent()).toBe("(inherit: net-eth-backbone)");
      await page.locator('[data-network-filter-id="net-eth-backbone"]').click();
      await page.getByTestId("network-filter-bar").getByLabel("VLAN").selectOption("10");
      await page.locator('.react-flow__edge.arction-rf-edge--highlighted[data-id="link-zcu-front-backbone"]').waitFor();
      session.assertCleanOffline();
      await context.close();
    } finally {
      await bridge.closeAndCheckOffline();
      await server?.close();
    }
  }, 60_000);

  it("fits laptop toolbars and inspector labels and repairs saved Owner drift offline with CLI parity", async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "arction-owners-"));
    const bridge = startIpcBridge();
    let server: StaticServer | null = null;
    try {
      copyDirRecursive(fixtureRoot, repo);
      fs.mkdirSync(path.join(repo, ".arction/views"), { recursive: true });
      fs.writeFileSync(path.join(repo, ".arction/views/communication.layout.yaml"),
        "view: communication\nnodes:\n  node-ccu: { x: 120, y: 220 }\n");
      commitBaseline(repo);
      const session = await openOfflineDesktopSession(browser, bridge);
      server = session.server;
      const { page, context } = session;
      await page.getByLabel("Architecture Project Path").fill(repo);
      await page.getByText("Open Path").click();
      const sync = page.getByRole("button", { name: "Sync CODEOWNERS" });
      await sync.waitFor();
      await page.getByLabel("Search architecture").fill("adas");
      for (const width of [1280, 1440]) {
        await page.setViewportSize({ width, height: 800 });
        for (const tab of await page.getByRole("tablist", { name: "Architecture Views" }).getByRole("tab").all()) {
          await tab.click();
          const overflow = await page.locator(".arction-topbar, .arction-topbar h1, .arction-view-bar, .arction-subbar").evaluateAll(
            bars => bars.filter(bar => bar.scrollWidth > bar.clientWidth || bar.getBoundingClientRect().right > innerWidth)
              .map(bar => [bar.className, bar.scrollWidth, bar.clientWidth]),
          );
          expect(overflow, `Toolbar overflow at ${width}px`).toEqual([]);
        }
      }
      await page.getByText("Reset Filters").click();
      const link = page.getByTestId("search-results").getByText("link-ccu-eth", { exact: true });
      await link.click();
      const bandwidth = page.getByTestId("entity-authoring-form").locator('[data-yaml-key="max_bandwidth_mbps"]');
      const layout = await bandwidth.evaluate(field => {
        const lines = (selector: string) => {
          const range = document.createRange();
          range.selectNodeContents(field.querySelector(selector)!);
          return range.getClientRects().length;
        };
        return {
          labelLines: lines("label span"),
          keyLines: lines("label code"),
          fits: field.scrollWidth <= field.clientWidth,
        };
      });
      expect(layout).toEqual({ labelLines: 1, keyLines: 1, fits: true });
      await link.click();
      await sync.click();
      await page.getByText("CODEOWNERS current").waitFor();
      await page.getByTestId("search-results").getByRole("button", { name: /^ADAS Team team-adas/ }).click();
      const form = page.getByTestId("entity-authoring-form");
      await form.getByLabel("github_team").fill("@auto-ee-arch/vision");
      await form.getByText("Save Changes").click();
      await sync.waitFor();
      fs.writeFileSync(path.join(repo, ".arction/views/communication.layout.yaml"), "nodes: [");
      await page.getByLabel("Project actions").selectOption("reload");
      const layoutError = page.getByTestId("desktop-reload-error-banner");
      await layoutError.waitFor();
      await sync.click();
      await page.getByText("CODEOWNERS current").waitFor();
      expect(await layoutError.isVisible()).toBe(true);
      expect(fs.readFileSync(path.join(repo, ".github/CODEOWNERS"), "utf8")).toContain("@auto-ee-arch/vision");
      execFileSync(cliBin, ["sync-codeowners", repo, "--check"]);
      expect(runGit(repo, ["diff", "--cached"])).toBe("");
      session.assertCleanOffline();
      await context.close();
    } finally {
      await bridge.closeAndCheckOffline();
      await server?.close();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it("matches CLI diff for HEAD and local tracking refs without changing the index or worktree", async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "arction-impact-"));
    const bridge = startIpcBridge();
    try {
      copyDirRecursive(fixtureRoot, repo);
      const file = path.join(repo, "logical/adas.yaml");
      const baseline = fs.readFileSync(file, "utf8").replace(
        "name: Perception", "name: Perception\n    compute_demand: { cpu_cores: 1 }",
      );
      fs.writeFileSync(file, baseline);
      fs.appendFileSync(path.join(repo, "physical/nodes/compute.yaml"),
        "        compute_capacity: { cpu_cores: 8 }\n");
      commitBaseline(repo);
      runGit(repo, ["switch", "-c", "experiment"]);
      fs.writeFileSync(file, baseline.replace("cpu_cores: 1", "cpu_cores: 2"));
      runGit(repo, ["commit", "-am", "Increase demand"]);
      await bridge.invoke("open_project", { path: repo });
      fs.writeFileSync(file, baseline.replace("cpu_cores: 1", "cpu_cores: 3"));
      runGit(repo, ["add", "."]);
      fs.writeFileSync(file, baseline.replace("cpu_cores: 1", "cpu_cores: 5"));
      const gitState = () => ["status --porcelain -b", "diff", "diff --cached", "show-ref"]
        .map(cmd => runGit(repo, cmd.split(" ")));
      const before = gitState();
      for (const [base, fullName] of [
        ["HEAD", "refs/heads/experiment"],
        ["main", "refs/heads/main"],
        ["origin/main", "refs/remotes/origin/main"],
      ]) {
        const expected = runCliDiff(cliBin, repo, base);
        expect(expected.budgets.compute.length).toBeGreaterThan(0);
        expect(expected.impacted_teams.length).toBeGreaterThan(0);
        const { full_ref, ...report } = await bridge.invoke(
          "preview_impact",
          base === "HEAD" ? {} : { base },
        );
        expect(report).toEqual(expected);
        expect(full_ref).toBe(fullName);
      }
      expect(await bridge.invoke("list_git_refs")).toEqual([
        "HEAD",
        "experiment",
        "main",
        "origin/main",
      ]);
      expect(gitState()).toEqual(before);
    } finally {
      await bridge.closeAndCheckOffline();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it("uses the same Git base in both clients when main is also a project directory", async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "arction-ref-"));
    const bridge = startIpcBridge();
    try {
      copyDirRecursive(fixtureRoot, repo);
      commitBaseline(repo);
      const other = path.join(repo, "main");
      copyDirRecursive(fixtureRoot, other);
      const file = path.join(other, "logical/adas.yaml");
      fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("name: Perception", "name: Other"));
      await bridge.invoke("open_project", { path: repo });
      for (const base of ["main", "refs/heads/main"]) {
        const { full_ref, ...preview } = await bridge.invoke("preview_impact", { base });
        expect(full_ref).toBe("refs/heads/main");
        expect(preview.entities).toEqual([]);
        expect(runCliDiff(cliBin, repo, base)).toEqual(preview);
      }
      expect(runCliDiff(cliBin, repo, "./main").entities[0].id).toBe("fn-perception");
    } finally {
      await bridge.closeAndCheckOffline();
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it("keeps partial clone previews offline while CLI diff can retrieve missing blobs", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "arction-promisor-"));
    const repo = path.join(tmp, "project");
    const bridge = startIpcBridge();
    try {
      copyDirRecursive(fixtureRoot, repo);
      commitBaseline(repo);
      // A local remote makes a forbidden lazy fetch observable without using the network.
      const remote = path.join(tmp, "origin.git");
      runGit(repo, ["clone", "--bare", "--no-local", ".", remote]);
      runGit(repo, ["remote", "add", "origin", remote]);
      runGit(repo, ["config", "remote.origin.promisor", "true"]);
      const oid = runGit(repo, ["rev-parse", "HEAD:teams.yaml"]).trim();
      const blob = path.join(repo, ".git/objects", oid.slice(0, 2), oid.slice(2));
      fs.unlinkSync(blob);
      await bridge.invoke("open_project", { path: repo });
      await expect(bridge.invoke("preview_impact")).rejects.toThrow(/missing|blob|offline/i);
      const report = runCliDiff(cliBin, repo, "HEAD");
      expect(report.entities).toEqual([]);
      const { full_ref, ...preview } = await bridge.invoke("preview_impact");
      expect(full_ref).toBe("refs/heads/main");
      expect(preview).toEqual(report);
    } finally {
      await bridge.closeAndCheckOffline();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("verifies Local Impact Preview UI (branch selector, budget deltas, rules-only transitions, and error handling) offline", async () => {
    const tmpRepo = fs.mkdtempSync(
      path.join(os.tmpdir(), "arction-impact-ui-e2e-"),
    );
    const bridge = startIpcBridge();
    let server: StaticServer | null = null;

    try {
      copyDirRecursive(fixtureRoot, tmpRepo);
      const adasPath = path.join(tmpRepo, "logical/adas.yaml");
      const baseAdas = [
        "# ADAS logical contracts",
        "functions:",
        "  - id: fn-perception",
        "    name: Perception",
        "    compute_demand: { cpu_cores: 5 }",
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
      fs.writeFileSync(adasPath, baseAdas.replace("cpu_cores: 5", "cpu_cores: 2"));
      const manifestPath = path.join(tmpRepo, "arction.yaml");
      const manifest = fs.readFileSync(manifestPath, "utf8") + "\nrules:\n  unallocated_function: off\n";
      fs.writeFileSync(manifestPath, manifest);
      fs.writeFileSync(
        path.join(tmpRepo, "logical/spare.yaml"),
        "functions:\n  - id: fn-spare\n    name: Spare function\n    domain: domain-adas\n",
      );
      commitBaseline(tmpRepo);
      fs.writeFileSync(adasPath, baseAdas);
      runGit(tmpRepo, ["commit", "-am", "Local baseline"]);

      const session = await openOfflineDesktopSession(browser, bridge);
      server = session.server;
      const { page, context } = session;

      await page.getByLabel("Architecture Project Path").fill(tmpRepo);
      await page.getByText("Open Path").click();
      await page.getByRole("heading", { name: "Minimal Zonal E/E Fixture" }).waitFor();

      // Rules-only edit transitions validation status without touching entities or budgets.
      const reload = () => page.getByLabel("Project actions").selectOption("reload");
      const problems = page.getByTestId("problems-section");
      await problems.getByText("No validation errors or warnings.").waitFor();
      fs.writeFileSync(manifestPath, manifest.replace("function: off", "function: error"));
      await reload();
      await problems.getByText("unallocated_function").waitFor();
      expect(await page.getByTestId("summary-error-count").textContent()).toBe("1");
      await page.getByRole("button", { name: "Local Impact Preview" }).click();
      const rulesPreview = page.getByRole("dialog", { name: "Local Impact Preview" });
      await rulesPreview.getByText(/Working tree .error./).waitFor();
      expect(await rulesPreview.textContent()).toContain("No entity or budget changes.");
      await rulesPreview.getByRole("button", { name: "Close" }).click();
      fs.writeFileSync(manifestPath, manifest);
      await reload();
      await problems.getByText("No validation errors or warnings.").waitFor();
      expect(await page.getByTestId("summary-error-count").textContent()).toBe("0");

      // Modify an interface via the form and inspect Local Impact Preview across branches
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

      await page.getByRole("button", { name: "Local Impact Preview" }).click();
      const preview = page.getByRole("dialog", { name: "Local Impact Preview" });
      const branchSelect = preview.getByLabel("Choose Git branch");
      await expect
        .poll(async () =>
          branchSelect.locator("option").evaluateAll((opts) => opts.map((o) => o.textContent)),
        )
        .toEqual(["HEAD", "main", "origin/main"]);

      const base = preview.getByLabel("Git base ref");
      expect(await base.inputValue()).toBe("HEAD");
      await preview.getByText("peak_mbps").waitFor();
      await preview.getByText("20 → 36.5").waitFor();
      await preview.getByRole("heading", { name: "Direct Changes" }).waitFor();
      await preview.getByText("ADAS Team", { exact: true }).waitFor();

      // Select origin/main from the branch dropdown
      await branchSelect.selectOption("origin/main");
      expect(await base.inputValue()).toBe("origin/main");
      await preview.getByRole("heading", { name: "Budget deltas" }).waitFor();
      await preview.getByText("Demand 2 → 5 (+3)").first().waitFor();
      expect(await preview.textContent()).toContain("refs/remotes/origin/main");
      await preview.getByRole("heading", { name: "Impacted Teams" }).waitFor();
      await preview.getByText("Platform Team", { exact: true }).waitFor();
      await preview.getByText(/hosts modified LogicalFunction 'fn-perception'/).waitFor();

      // Entering an unknown ref shows an accurate ref-only error and clears stale report
      await base.fill("unknown-ref");
      await base.press("Enter");
      const alert = preview.getByRole("alert").filter({ hasText: "unknown-ref" });
      await alert.waitFor();
      expect(await alert.textContent()).not.toContain("neither an existing directory");
      expect(await preview.getByText("peak_mbps").count()).toBe(0);

      await page.keyboard.press("Escape");
      await preview.waitFor({ state: "detached" });

      session.assertCleanOffline();
      await context.close();
    } finally {
      await bridge.closeAndCheckOffline();
      if (server) {
        await server.close();
      }
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  it("verifies round-trip form edits, canvas drag layout save/reset, relation creation, CodeMirror 6 YAML editing, zero visual coords in semantic YAML, and clean minimal git diff", async () => {
    const tmpRepo = fs.mkdtempSync(
      path.join(os.tmpdir(), "arction-authoring-git-e2e-"),
    );
    const bridge = startIpcBridge();
    let server: StaticServer | null = null;

    try {
      copyDirRecursive(fixtureRoot, tmpRepo);
      const nodesPath = path.join(tmpRepo, "physical/nodes/compute.yaml");
      fs.appendFileSync(nodesPath, `
    ports:
      - id: eth0
        technology: ethernet
      - id: eth1
        phy: 100BASE-T1 # existing port order
        technology: ethernet
        max_bandwidth_mbps: 100
  - id: node-spare
    name: Spare ECU
    kind: ecu
    domain: domain-platform
    ports:
      - id: port-a
        technology: ethernet
        max_bandwidth_mbps: 1000
`);
      const adasPath = path.join(tmpRepo, "logical/adas.yaml");
      const commentedAdas = [
        "# ADAS logical contracts (must be preserved)",
        "functions:",
        "  # Perception pipeline",
        "  - id: fn-perception",
        "    name: Perception",
        "    compute_demand: { cpu_cores: 5 }",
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
      fs.writeFileSync(adasPath, commentedAdas);
      commitBaseline(tmpRepo);

      const session = await openOfflineDesktopSession(browser, bridge);
      server = session.server;
      const { page, context } = session;

      const welcome = (await page.locator(".arction-desktop-empty").boundingBox())!;
      expect(welcome.x + welcome.width / 2).toBeCloseTo(720);
      expect(Math.abs(welcome.y + welcome.height / 2 - 450)).toBeLessThan(30);
      const footer = (await page.getByTestId("desktop-status-bar").boundingBox())!;
      expect(footer.y + footer.height).toBeCloseTo(900);
      await page.getByLabel("Architecture Project Path").fill(tmpRepo);
      await page.getByText("Open Path").click();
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
      expect(afterFormYaml).toBe(commentedAdas.replace("peak_mbps: 20.0", "peak_mbps: 36.5"));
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
      const resetLayout = page.getByTestId("reset-layout-logical");
      await resetLayout.click();
      // The button is also disabled while the reset IPC is still in flight.
      await perceptionNode.and(page.locator('[data-layout-source="auto"]')).waitFor();
      expect(await resetLayout.isDisabled()).toBe(true);
      expect(fs.existsSync(logicalLayoutPath)).toBe(false);

      // 3) Create a new Interface relation directly in the UI
      await connect(page,
        page.getByTestId("rf-node-fn-planning").locator(".source").first(),
        perceptionNode.locator(".target").first(),
      );
      const dialog = page.getByRole("dialog", { name: "Create Interface" });
      await dialog.waitFor();
      const modal = await dialog.boundingBox();
      expect(modal!.y).toBeGreaterThanOrEqual(0);
      expect(modal!.y + modal!.height).toBeLessThanOrEqual(900);
      await dialog.getByLabel("ID", { exact: true }).fill("if-trajectory");
      await dialog.getByLabel("Name", { exact: true }).fill("Planned Trajectory");
      expect(await dialog.getByLabel("Producer", { exact: true }).inputValue()).toBe("fn-planning");
      expect(await dialog.getByRole("checkbox", { name: /fn-perception/ }).isChecked()).toBe(true);
      await dialog.getByLabel("kind").selectOption("signal");
      await dialog.getByLabel("overhead_factor").fill("0.5");
      await dialog.getByRole("button", { name: "Create" }).click();
      await dialog.getByRole("alert").filter({ hasText: "overhead_factor" }).waitFor();
      await dialog.getByLabel("Explicit Bandwidth").check();
      expect(await dialog.getByLabel("payload_bytes").count()).toBe(0);
      await dialog.getByLabel("kind").selectOption("service");
      await dialog.getByLabel("avg_mbps").fill("4");
      await dialog.getByLabel("peak_mbps").fill("3");
      await dialog.getByRole("button", { name: "Create" }).click();
      await dialog.getByRole("alert").filter({ hasText: "peak_mbps" }).waitFor();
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
      await page.setViewportSize({ width: 1024, height: 640 });
      const canvas = await page.locator(".react-flow").boundingBox();
      expect(canvas!.height).toBeGreaterThan(180);
      expect(canvas!.width).toBeGreaterThan(430);
      expect(canvas!.y + canvas!.height).toBeLessThanOrEqual((await yamlPane.boundingBox())!.y + 1);
      const resize = (await page.getByRole("separator", { name: "Resize YAML editor" }).boundingBox())!;
      await page.mouse.move(400, resize.y + 2);
      await page.mouse.down();
      await page.mouse.move(400, resize.y - 35, { steps: 4 });
      await page.mouse.up();
      expect((await page.locator(".react-flow").boundingBox())!.height).toBeLessThan(canvas!.height - 20);
      await page.getByRole("button", { name: "Explorer", exact: true }).click();
      expect((await page.locator(".react-flow").boundingBox())!.width).toBeGreaterThan(canvas!.width);
      await page.getByRole("button", { name: "Explorer", exact: true }).click();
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
      await page.getByTestId("search-results").getByRole("button", { name: /Application SoC/ }).click();
      await page.getByText("part-soc · L8–L9").waitFor();
      await page.locator(".arction-cm-entity-line").filter({ hasText: "part-soc" }).waitFor();
      await page.getByTestId("yaml-source-pane").getByRole("button", { name: "YAML Source" }).click();
      await page.setViewportSize({ width: 1440, height: 900 });

      // Appending a port follows the adjacent port's field order, including custom layouts.
      const beforePort = fs.readFileSync(nodesPath, "utf-8");
      await page.getByTestId("search-results").getByRole("button", { name: /Central Compute Unit/ }).click();
      const summary = form.getByRole("group", { name: "Communication ports" });
      expect(await summary.textContent()).toMatch(/eth1.*100BASE-T1.*100 Mbps.*free/);
      await summary.getByRole("button", { name: "Manage Ports…" }).click();
      const ports = page.getByRole("dialog", { name: /Manage Communication Ports/ });
      await ports.getByText("+ Add Single Port").click();
      await ports.getByLabel("Port 3 Name").fill("");
      expect(await ports.getByLabel("Port 3 Max Bandwidth (Mbps)").inputValue()).toBe("1000");
      await ports.getByText("Save Ports").click();
      await form.getByText("Saved minimal YAML diff.").waitFor();
      expect(fs.readFileSync(nodesPath, "utf-8")).toBe(beforePort.replace(
        "  - id: node-spare",
        "      - id: eth2\n        phy: 1000BASE-T1\n        technology: ethernet\n        max_bandwidth_mbps: 1000\n  - id: node-spare",
      ));

      const node = (id: string) => page.getByTestId(`rf-node-${id}`);
      const modalFor = (name: string) => page.getByRole("dialog", { name: `Create ${name}` });
      const field = (name: string) =>
        page.getByRole("dialog").getByLabel(new RegExp(`\\b${name}\\b`, "i"));
      const submit = async (id: string, name?: string) => {
        await field("id").fill(id);
        if (name) await field("name").fill(name);
        await page.getByRole("dialog").getByText("Create", { exact: true }).click();
        await page.getByRole("dialog").waitFor({ state: "detached" });
        await page.getByTestId("entity-inspector").getByText(id, { exact: true }).first().waitFor();
      };
      await page.getByRole("tab", { name: "Communication Topology" }).click();
      const revealSpare = async () => {
        await node("node-ccu").waitFor();
        expect(await node("node-spare").count()).toBe(0);
        await page.getByRole("checkbox", { name: /Show unconnected nodes/ }).check();
        const card = node("node-spare");
        await card.waitFor();
        expect(await card.evaluate(el => getComputedStyle(el).borderTopStyle)).toBe("dashed");
      };
      await revealSpare();
      const spare = node("node-spare").locator('[data-handleid="port-port-a"]');
      expect(await node("net-eth-backbone").count()).toBe(0);
      const ccuSpare = node("node-ccu").locator('[data-handleid="port-eth1"]');
      await connect(page, spare, ccuSpare);
      await modalFor("Link").waitFor();
      expect(await field("to_node").inputValue()).toBe("node-ccu");
      expect(await field("from_node").inputValue()).toBe("node-spare");
      expect(await field("from_port").inputValue()).toBe("port-a");
      await page.keyboard.press("Escape");
      await modalFor("Link").waitFor({ state: "detached" });
      await connect(page, ccuSpare, spare);
      await field("network").selectOption("net-eth-backbone");
      expect(await field("from_port").inputValue()).toBe("eth1");
      expect(await field("to_port").inputValue()).toBe("port-a");
      expect(await field("max_bandwidth_mbps").inputValue()).toBe("100");
      await submit("link-spare", "Spare Link");
      expect(await form.getByLabel("to_port").textContent()).toContain("used by link-spare");
      await page.locator('[data-network-filter-id="net-eth-backbone"]').click();
      await page.locator('.react-flow__edge.arction-rf-edge--highlighted[data-id="link-spare"]').waitFor();
      expect(await node("node-spare").locator('[data-port-id="port-a"]').getAttribute("data-highlighted")).toBe("true");

      await page.getByRole("tab", { name: "Power Topology" }).click();
      await revealSpare();
      await connect(page, node("node-ccu").locator(".source").first(), node("node-spare").locator(".target").first());
      expect(await field("source").inputValue()).toBe("node-ccu");
      expect(await modalFor("PowerChannel").getByRole("checkbox", { name: /node-spare/ }).isChecked()).toBe(true);
      expect(await modalFor("PowerChannel").getByRole("checkbox", { name: /node-ccu/ }).count()).toBe(0);
      await submit("ch-spare", "Spare Feed");

      // Free the original allocation before reconnecting this function.
      await page.getByTestId("search-results").getByRole("button", { name: /alloc-planning/ }).click();
      await page.getByRole("button", { name: "Delete", exact: true }).click();
      await page.getByRole("button", { name: "Confirm Delete" }).click();
      await page.getByTestId("entity-inspector").waitFor({ state: "detached" });
      await page.getByRole("tab", { name: "Allocation & Load" }).click();
      await connect(page, node("fn-planning").locator(".source"), node("part-soc").locator(".target"));
      expect(await field("LogicalFunction").inputValue()).toBe("fn-planning");
      expect(await field("ComputePartition").inputValue()).toBe("part-soc");
      await submit("alloc-spare");
      const changes = runGit(tmpRepo, ["diff"]);
      expect(changes).toContain("from_port: eth1");
      expect(changes).toContain("to_port: port-a");
      expect(changes).toContain("source: node-ccu");
      expect(changes).toContain("id: alloc-spare");
      expect(changes).not.toMatch(/^\+\s*(x|y|width|height):/m);
      const finalCheck = JSON.parse(execFileSync(cliBin, ["check", tmpRepo, "--format", "json"], {
        encoding: "utf-8",
      }));
      expect(finalCheck.summary.errors).toBe(0);
      session.assertCleanOffline();

      await context.close();
    } finally {
      await bridge.closeAndCheckOffline();
      if (server) {
        await server.close();
      }
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  it("verifies authoring safety, power_w<->current_a preservation, cold-standby share_ratio: 0, dangling refs, custom .layout.yml paths, nested Git status, BudgetDashboard parity, and IntegratedHostContainer external ports", async () => {
    const parentRepo = fs.mkdtempSync(path.join(os.tmpdir(), "arction-safety-e2e-"));
    const nestedProject = path.join(parentRepo, "arch-project");
    const bridge = startIpcBridge();
    let server: StaticServer | null = null;

    try {
      copyDirRecursive(fixtureRoot, nestedProject);
      fs.writeFileSync(path.join(parentRepo, "README.md"), "# Monorepo root\n");

      // Configure node-ccu with commented single-mode power_draw, external side port + integrated switch
      const nodesPath = path.join(nestedProject, "physical/nodes/compute.yaml");
      const nodesYaml = [
        "nodes:",
        "  - id: node-ccu",
        "    name: Central Compute Unit",
        "    kind: ecu",
        "    domain: domain-platform",
        "    voltage_v: 12.0",
        "    # Power budget draw",
        "    power_draw: # draw inline comment",
        "      normal: # normal inline comment",
        "        power_w: 60.0",
        "    description: Primary compute host",
        "    ports:",
        "      - id: host0",
        "        name: HOST0",
        "        technology: ethernet",
        "        phy: 10GBASE-KR",
        "        max_bandwidth_mbps: 10000",
        "      - id: diag0",
        "        name: DIAG0",
        "        technology: ethernet",
        "        phy: 100BASE-TX",
        "        max_bandwidth_mbps: 100",
        "    partitions:",
        "      - id: part-soc",
        "        name: Application SoC",
        "        compute_capacity:",
        "          cpu_cores: 8",
        "  - id: node-int-sw",
        "    name: Integrated Switch",
        "    kind: switch",
        "    parent_node: node-ccu",
        "    domain: domain-platform",
        "    ports:",
        "      - id: p0",
        "        name: HOST",
        "        technology: ethernet",
        "        phy: 10GBASE-KR",
        "        max_bandwidth_mbps: 10000",
        "",
      ].join("\n");
      fs.writeFileSync(nodesPath, nodesYaml);

      // Connect host0 -> integrated switch p0 so node-ccu renders as IntegratedHostContainer
      const netPath = path.join(nestedProject, "physical/networks/backbone.yaml");
      fs.writeFileSync(
        netPath,
        [
          "networks:",
          "  - id: net-eth-backbone",
          "    name: Ethernet Backbone",
          "    technology: ethernet",
          "    topology: switched",
          "    max_bandwidth_mbps: 10000",
          "    domain: domain-platform",
          "links:",
          "  - id: link-ccu-int-sw",
          "    name: CCU Internal Switch Link",
          "    from_node: node-ccu",
          "    from_port: host0",
          "    to_node: node-int-sw",
          "    to_port: p0",
          "    network: net-eth-backbone",
          "    max_bandwidth_mbps: 10000",
          "    domain: domain-platform",
          "",
        ].join("\n"),
      );

      // Add a PowerChannel with voltage_domain_mismatch (24V channel on 12V rail) + a healthy standby channel
      const powerPath = path.join(nestedProject, "physical/power/rails.yaml");
      fs.writeFileSync(
        powerPath,
        [
          "power_rails:",
          "  - id: rail-12v-main",
          "    name: 12V Main Rail",
          "    voltage_v: 12.0",
          "    max_current_a: 100.0",
          "    domain: domain-platform",
          "power_channels:",
          "  - id: ch-ccu-main",
          "    name: CCU Primary Feed",
          "    source: rail-12v-main",
          "    targets:",
          "      - node-ccu",
          "    max_current_a: 25.0",
          "    domain: domain-platform",
          "  - id: ch-ccu-mismatch",
          "    name: CCU Mismatched Feed",
          "    source: rail-12v-main",
          "    targets:",
          "      - node-ccu",
          "    voltage_v: 24.0",
          "    max_current_a: 25.0",
          "    domain: domain-platform",
          "",
        ].join("\n"),
      );

      // Add an Interface with a dangling producer reference
      const adasPath = path.join(nestedProject, "logical/adas.yaml");
      const adasOrig = fs.readFileSync(adasPath, "utf-8").replace(
        "producer: fn-perception",
        "producer: fn-missing-producer",
      );
      fs.writeFileSync(adasPath, adasOrig);

      // Custom-stemmed .layout.yml layout file
      const viewsDir = path.join(nestedProject, ".arction/views");
      fs.mkdirSync(viewsDir, { recursive: true });
      const customLayoutPath = path.join(viewsDir, "custom-logical.layout.yml");
      fs.writeFileSync(
        customLayoutPath,
        "view: logical\nnodes:\n  fn-perception:\n    x: 120\n    y: 220\n",
      );

      commitBaseline(parentRepo);
      // Modify a file OUTSIDE the nested Architecture Project
      fs.writeFileSync(path.join(parentRepo, "README.md"), "# Modified outside project\n");

      const session = await openOfflineDesktopSession(browser, bridge);
      server = session.server;
      const { page, context } = session;

      await page.getByLabel("Architecture Project Path").fill(nestedProject);
      await page.getByText("Open Path").click();
      await page.getByRole("heading", { name: "Minimal Zonal E/E Fixture" }).waitFor();

      // 1) Nested Git status ignores outside-project modifications
      expect(await page.getByTestId("status-git").textContent()).toContain("Git: main · clean");

      // 2) IntegratedHostContainer renders labeled PortChip badge (including PHY) for externalSidePorts
      const ccuCanvasNode = page.getByTestId("rf-node-node-ccu");
      await ccuCanvasNode.waitFor();
      const diagChip = ccuCanvasNode.locator('.arction-port-chip[data-port-id="diag0"]');
      await diagChip.waitFor();
      expect(await diagChip.textContent()).toContain("DIAG0");
      expect(await diagChip.textContent()).toContain("100BASE-TX");

      // 3) BudgetDashboard merges non-threshold problems (voltage_domain_mismatch -> error)
      const dashboard = page.getByTestId("budget-dashboard");
      await dashboard.getByTestId("budget-power-section").locator("summary").click();
      const mismatchRow = dashboard.locator('[data-entity-id="ch-ccu-mismatch"]');
      await mismatchRow.waitFor();
      expect(await mismatchRow.getAttribute("data-status")).toBe("error");

      // 4) Switching power_w -> current_a via W/A toggle on single-mode Node preserves comments, parent keys, and key order
      await page
        .getByTestId("search-results")
        .getByRole("button", { name: /Central Compute Unit/i })
        .click();
      const form = page.getByTestId("entity-authoring-form");
      await form.getByRole("button", { name: "A unit (normal)" }).click();
      await form.getByLabel("current_a (normal)").fill("5");
      await form.getByRole("button", { name: "Save Changes" }).click();
      await form.getByText("Saved minimal YAML diff.").waitFor();

      const afterPowerSwitch = fs.readFileSync(nodesPath, "utf-8");
      expect(afterPowerSwitch).toBe(nodesYaml.replace("power_w: 60.0", "current_a: 5"));
      expect(afterPowerSwitch).toContain("# Power budget draw");
      expect(afterPowerSwitch).toContain("power_draw: # draw inline comment");
      expect(afterPowerSwitch).toContain("normal: # normal inline comment");
      const powerDiff = runGit(parentRepo, ["diff", "--unified=0", "--", "arch-project/physical/nodes/compute.yaml"]);
      expect(powerDiff.match(/^@@ /gm)?.length).toBe(1);

      // 5) Unsaved form draft survives PowerMode switch & external reload with explicit disk-changed banner
      await form.getByLabel("Name", { exact: true }).fill("CCU Unsaved Draft");
      await page.getByRole("tab", { name: "Power Topology" }).click();
      await page.locator(".arction-subbar select").selectOption("sleep");
      expect(await form.getByLabel("Name", { exact: true }).inputValue()).toBe("CCU Unsaved Draft");
      fs.writeFileSync(
        nodesPath,
        afterPowerSwitch.replace("Central Compute Unit", "CCU External Edit"),
      );
      await page.getByLabel("Project actions").selectOption("reload");
      const diskNotice = form.getByTestId("authoring-disk-changed-notice");
      await diskNotice.waitFor();
      expect(await form.getByLabel("Name", { exact: true }).inputValue()).toBe("CCU Unsaved Draft");
      await diskNotice.getByRole("button", { name: "Reload from Disk" }).click();
      expect(await form.getByLabel("Name", { exact: true }).inputValue()).toBe("CCU External Edit");

      // 6) Cold-standby share_ratio: 0 saves cleanly on PowerChannel
      await page
        .getByTestId("search-results")
        .getByRole("button", { name: /CCU Primary Feed/i })
        .click();
      await form.getByLabel("share_ratio").fill("0");
      await form.getByRole("button", { name: "Save Changes" }).click();
      await form.getByText("Saved minimal YAML diff.").waitFor();
      expect(fs.readFileSync(powerPath, "utf-8")).toContain("share_ratio: 0");

      // 7) Entity with dangling producer reference can still save an unrelated name edit
      await page
        .getByTestId("search-results")
        .getByRole("button", { name: /Object List/i })
        .click();
      expect(await form.getByLabel("Producer", { exact: true }).inputValue()).toBe("fn-missing-producer");
      await form.getByLabel("Name", { exact: true }).fill("Object List Renamed");
      await form.getByRole("button", { name: "Save Changes" }).click();
      await form.getByText("Saved minimal YAML diff.").waitFor();
      const updatedAdas = fs.readFileSync(adasPath, "utf-8");
      expect(updatedAdas).toContain("name: Object List Renamed");
      expect(updatedAdas).toContain("producer: fn-missing-producer");

      // 8) YamlSourcePane resolves actual discovered custom-stemmed .layout.yml path and saves cleanly
      const yamlPane = page.getByTestId("yaml-source-pane");
      await yamlPane.getByRole("button", { name: /YAML Source/i }).click();
      const fileSelect = yamlPane.getByLabel("YAML File");
      const options = await fileSelect.locator("option").evaluateAll((els) => els.map((e) => (e as HTMLOptionElement).value));
      expect(options).toContain(".arction/views/custom-logical.layout.yml");
      expect(options).not.toContain(".arction/views/logical.layout.yaml");
      await fileSelect.selectOption(".arction/views/custom-logical.layout.yml");
      await yamlPane.locator(".cm-content").filter({ hasText: "x: 120" }).waitFor();
      await yamlPane.locator(".cm-content").click();
      await page.keyboard.press("End");
      await page.keyboard.type(" # saved-custom-yml");
      await yamlPane.getByRole("button", { name: "Save YAML" }).click();
      await page.waitForFunction(() => !document.querySelector('[data-testid="yaml-dirty-indicator"]'));
      expect(fs.readFileSync(customLayoutPath, "utf-8")).toContain("# saved-custom-yml");

      session.assertCleanOffline();
      await context.close();
    } finally {
      await bridge.closeAndCheckOffline();
      if (server) {
        await server.close();
      }
      fs.rmSync(parentRepo, { recursive: true, force: true });
    }
  });

  it("verifies Manage Partitions modal, InterfaceRoute ordered path builder, top-level entity deletion with impact warning, and inline multi-PowerMode authoring offline", async () => {
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "arction-crud-e2e-"));
    const bridge = startIpcBridge();
    let server: StaticServer | null = null;

    try {
      copyDirRecursive(fixtureRoot, tmpRepo);

      const nodesPath = path.join(tmpRepo, "physical/nodes/compute.yaml");
      fs.writeFileSync(
        nodesPath,
        [
          "# Compute hardware inventory comment",
          "nodes:",
          "  - id: node-ccu",
          "    name: Central Compute Unit",
          "    kind: ecu",
          "    domain: domain-platform",
          "    voltage_v: 12.0",
          "    # CCU power draw comment",
          "    power_draw:",
          "      normal:",
          "        power_w: 60.0",
          "    partitions:",
          "      # Primary Linux SoC comment",
          "      - id: part-soc",
          "        name: Application SoC",
          "        compute_capacity:",
          "          cpu_cores: 8",
          "  - id: node-ecu-b",
          "    name: Secondary ECU",
          "    kind: ecu",
          "    domain: domain-platform",
          "    voltage_v: 12.0",
          "    power_draw:",
          "      normal:",
          "        power_w: 12.0",
          "",
        ].join("\n"),
      );

      // Two parallel links between node-ccu and node-ecu-b -> ambiguous_network_path
      const netPath = path.join(tmpRepo, "physical/networks/backbone.yaml");
      fs.writeFileSync(
        netPath,
        [
          "# Redundant network comment",
          "networks:",
          "  - id: net-eth-backbone",
          "    name: Ethernet Backbone",
          "    technology: ethernet",
          "    max_bandwidth_mbps: 1000",
          "    domain: domain-platform",
          "links:",
          "  - id: link-path-a",
          "    name: Primary Link A",
          "    from_node: node-ccu",
          "    to_node: node-ecu-b",
          "    max_bandwidth_mbps: 1000",
          "    domain: domain-platform",
          "  - id: link-path-b",
          "    name: Redundant Link B",
          "    from_node: node-ccu",
          "    to_node: node-ecu-b",
          "    max_bandwidth_mbps: 1000",
          "    domain: domain-platform",
          "",
        ].join("\n"),
      );

      const powerPath = path.join(tmpRepo, "physical/power/rails.yaml");
      fs.writeFileSync(
        powerPath,
        [
          "# Power rail comment",
          "power_rails:",
          "  - id: rail-12v-main",
          "    name: 12V Main Rail",
          "    voltage_v: 12.0",
          "    max_current_a: 100.0",
          "    domain: domain-platform",
          "power_channels:",
          "  - id: ch-ccu-main",
          "    name: CCU Main Feed",
          "    source: rail-12v-main",
          "    targets:",
          "      - node-ccu",
          "      - node-ecu-b",
          "    max_current_a: 25.0",
          "    domain: domain-platform",
          "",
        ].join("\n"),
      );

      const allocPath = path.join(tmpRepo, "allocations/compute.yaml");
      const allocOrig = fs
        .readFileSync(allocPath, "utf-8")
        .replace(/\r\n/g, "\n");
      const allocUpdated = `# Allocations comment\n${allocOrig.replace(
        "id: alloc-planning\n    function: fn-planning\n    node: node-ccu\n    partition: part-soc",
        "id: alloc-planning\n    function: fn-planning\n    node: node-ecu-b",
      )}`;
      expect(allocUpdated).toContain("node: node-ecu-b");
      fs.writeFileSync(allocPath, allocUpdated);

      commitBaseline(tmpRepo);

      const session = await openOfflineDesktopSession(browser, bridge);
      server = session.server;
      const { page, context } = session;

      await page.getByLabel("Architecture Project Path").fill(tmpRepo);
      await page.getByText("Open Path").click();
      await page.getByRole("heading", { name: "Minimal Zonal E/E Fixture" }).waitFor();

      // Confirm ambiguous_network_path problem is present initially
      const problems = page.getByTestId("problems-section");
      await problems.getByText("ambiguous_network_path").waitFor();

      // 1) Resolve ambiguous_network_path via Allocation & Load -> + Add InterfaceRoute ordered path selector
      await page.getByRole("tab", { name: "Allocation & Load" }).click();
      await page.getByRole("button", { name: "+ Add InterfaceRoute" }).click();
      const routeDialog = page.getByRole("dialog", { name: "Create InterfaceRoute" });
      await routeDialog.getByLabel("ID", { exact: true }).fill("route-obj-primary");
      const alternatives = routeDialog.getByLabel("Equal shortest paths");
      expect(await alternatives.locator("option:enabled").count()).toBe(2);
      await alternatives.selectOption({ label: "link-path-a" });
      expect(await routeDialog.getByRole("list").textContent()).toContain("link-path-a");
      await routeDialog.getByRole("button", { name: "Create", exact: true }).click();
      await routeDialog.waitFor({ state: "detached" });

      // Validate repository with arction-cli check -> 0 errors (ambiguous_network_path resolved!)
      const checkAfterRoute = JSON.parse(
        execFileSync(cliBin, ["check", tmpRepo, "--format", "json"], { encoding: "utf-8" }),
      );
      expect(checkAfterRoute.summary.errors).toBe(0);
      expect(fs.readFileSync(allocPath, "utf-8")).toContain("# Allocations comment");

      // Delete the InterfaceRoute via Inspector Delete -> Confirm Delete
      const inspector = page.getByTestId("entity-inspector");
      await inspector.getByRole("button", { name: "Delete", exact: true }).click();
      await inspector.getByTestId("delete-confirmation").waitFor();
      await inspector.getByRole("button", { name: "Confirm Delete" }).click();
      await inspector.waitFor({ state: "detached" });
      expect(fs.readFileSync(allocPath, "utf-8")).not.toContain("route-obj-primary");

      // 2) Manage ComputePartitions modal on node-ccu: add and remove a partition preserving comments
      await page
        .getByTestId("search-results")
        .getByRole("button", { name: /Central Compute Unit/i })
        .click();
      const form = page.getByTestId("entity-authoring-form");
      await form.getByRole("button", { name: "Manage Partitions…" }).click();
      const partDialog = page.getByRole("dialog", { name: "Manage Compute Partitions" });
      await partDialog.getByRole("button", { name: "+ Add Partition" }).click();
      await partDialog.getByLabel("Partition 2 ID").fill("part-safety-mcu");
      await partDialog.getByLabel("Partition 2 Name").fill("Safety MCU");
      await partDialog.getByLabel("Partition 2 CPU (cores)").fill("4");
      await partDialog.getByLabel("Partition 2 RAM (MB)").fill("64");
      await partDialog.getByLabel("Partition 2 Flash (MB)").fill("32");
      await partDialog.getByLabel("Partition 2 Description").fill("ASIL-D island");
      await partDialog.getByRole("button", { name: "Save Partitions" }).click();
      await partDialog.waitFor({ state: "detached" });

      await page
        .getByTestId("search-results")
        .getByRole("button", { name: /Safety MCU/i })
        .waitFor();
      const yamlAfterAddPart = fs.readFileSync(nodesPath, "utf-8");
      expect(yamlAfterAddPart).toContain("# Compute hardware inventory comment");
      expect(yamlAfterAddPart).toContain("# Primary Linux SoC comment");
      expect(yamlAfterAddPart).toContain("id: part-safety-mcu");

      // Remove part-safety-mcu via Manage Partitions…
      await form.getByRole("button", { name: "Manage Partitions…" }).click();
      const partDialog2 = page.getByRole("dialog", { name: "Manage Compute Partitions" });
      await partDialog2.getByRole("button", { name: "Remove" }).last().click();
      await partDialog2.getByRole("button", { name: "Save Partitions" }).click();
      await partDialog2.waitFor({ state: "detached" });
      expect(fs.readFileSync(nodesPath, "utf-8")).not.toContain("part-safety-mcu");
      expect(fs.readFileSync(nodesPath, "utf-8")).toContain("# Primary Linux SoC comment");

      // 3) Inline per-PowerMode table on Node: edit sleep, standby, normal (W->A), peak in ONE save
      const powerTable = form.getByTestId("power-mode-table");
      await powerTable.getByRole("button", { name: "A unit (sleep)" }).click();
      await powerTable.getByLabel("current_a (sleep)").fill("0.02");
      await powerTable.getByLabel("power_w (standby)").fill("8.5");
      await powerTable.getByRole("button", { name: "A unit (normal)" }).click();
      await powerTable.getByLabel("current_a (normal)").fill("5");
      await powerTable.getByLabel("power_w (peak)").fill("95");
      await form.getByRole("button", { name: "Save Changes" }).click();
      await form.getByText("Saved minimal YAML diff.").waitFor();

      const yamlAfterPower = fs.readFileSync(nodesPath, "utf-8");
      expect(yamlAfterPower).toContain("# CCU power draw comment");
      expect(yamlAfterPower).toContain("current_a: 0.02");
      expect(yamlAfterPower).toContain("power_w: 8.5");
      expect(yamlAfterPower).toContain("current_a: 5");
      expect(yamlAfterPower).not.toContain("power_w: 60.0");
      expect(yamlAfterPower).toContain("power_w: 95");

      // Inline per-PowerMode table on PowerRail: edit sleep & peak in ONE save
      await page
        .getByTestId("search-results")
        .getByRole("button", { name: /12V Main Rail/i })
        .click();
      const railTable = form.getByTestId("power-mode-table");
      await railTable.getByLabel("max_current_a (sleep)").fill("0.5");
      await railTable.getByLabel("max_power_w (peak)").fill("1500");
      await form.getByRole("button", { name: "Save Changes" }).click();
      await form.getByText("Saved minimal YAML diff.").waitFor();
      const yamlAfterRail = fs.readFileSync(powerPath, "utf-8");
      expect(yamlAfterRail).toContain("# Power rail comment");
      expect(yamlAfterRail).toContain("max_current_a: 0.5");
      expect(yamlAfterRail).toContain("max_power_w: 1500");

      // 4) Delete top-level entity (node-ecu-b) with downstream reference impact warning
      await page
        .getByTestId("search-results")
        .getByRole("button", { name: /Secondary ECU/i })
        .click();
      await inspector.getByRole("button", { name: "Delete", exact: true }).click();
      const confirmBox = inspector.getByTestId("delete-confirmation");
      await confirmBox.waitFor();
      const confirmText = await confirmBox.textContent();
      expect(confirmText).toMatch(/2 Links/i);
      expect(confirmText).toMatch(/1 PowerChannel/i);
      expect(confirmText).toMatch(/1 Allocation/i);
      await confirmBox.getByRole("button", { name: "Confirm Delete" }).click();
      await inspector.waitFor({ state: "detached" });

      const finalNodesYaml = fs.readFileSync(nodesPath, "utf-8");
      expect(finalNodesYaml).not.toContain("node-ecu-b");
      expect(finalNodesYaml).toContain("# Compute hardware inventory comment");
      expect(finalNodesYaml).not.toMatch(/^\s*(x|y|width|height):/m);

      session.assertCleanOffline();
      await context.close();
    } finally {
      await bridge.closeAndCheckOffline();
      if (server) {
        await server.close();
      }
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  it("authors Ethernet VLAN subnets and SocketConnections with live conflict hints and minimal-diff YAML write-back", async () => {
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "arction-sockets-e2e-"));
    const bridge = startIpcBridge();
    let server: StaticServer | null = null;

    try {
      copyDirRecursive(fixtureRoot, tmpRepo);
      fs.writeFileSync(
        path.join(tmpRepo, "arction.yaml"),
        "schema_version: 2\nproject:\n  id: minimal-zonal-v2\n  name: Minimal Zonal v2\n",
      );
      fs.writeFileSync(
        path.join(tmpRepo, "logical/adas.yaml"),
        [
          "functions:",
          "  - id: fn-perception",
          "    name: Perception",
          "    domain: domain-adas",
          "  - id: fn-planning",
          "    name: Planning",
          "    domain: domain-adas",
          "interfaces:",
          "  - id: if-objects",
          "    name: Detected Objects",
          "    kind: signal",
          "    domain: domain-adas",
          "    producer: fn-perception",
          "    consumers: [fn-planning]",
          "    vlan_id: 10",
          "    payload_bytes: 64",
          "    rate_hz: 10.0",
          "",
        ].join("\n"),
      );
      fs.writeFileSync(
        path.join(tmpRepo, "physical/nodes/compute.yaml"),
        [
          "nodes:",
          "  - id: node-ccu",
          "    name: Central Compute Unit",
          "    kind: ecu",
          "    domain: domain-platform",
          "    voltage_v: 12.0",
          "    partitions:",
          "      - id: part-soc",
          "        name: Application SoC",
          "  - id: node-front-radar",
          "    name: Front Radar",
          "    kind: sensor",
          "    domain: domain-adas",
          "    voltage_v: 12.0",
          "",
        ].join("\n"),
      );
      fs.writeFileSync(
        path.join(tmpRepo, "allocations/compute.yaml"),
        [
          "function_allocations:",
          "  - id: alloc-perception",
          "    function: fn-perception",
          "    node: node-front-radar",
          "    domain: domain-adas",
          "  - id: alloc-planning",
          "    function: fn-planning",
          "    node: node-ccu",
          "    partition: part-soc",
          "    domain: domain-adas",
          "",
        ].join("\n"),
      );
      const netPath = path.join(tmpRepo, "physical/networks/backbone.yaml");
      fs.writeFileSync(
        netPath,
        [
          "# Ethernet backbone comment",
          "networks:",
          "  - id: net-eth-backbone",
          "    name: Ethernet Backbone",
          "    technology: ethernet",
          "    topology: switched",
          "    max_bandwidth_mbps: 1000",
          "    domain: domain-platform",
          "    ethernet:",
          "      vlans:",
          "        - id: 10",
          "          name: ADAS # keep vlan comment",
          "links:",
          "  - id: link-ccu-eth",
          "    name: CCU Ethernet Link",
          "    from_node: node-ccu",
          "    network: net-eth-backbone",
          "    max_bandwidth_mbps: 1000",
          "    domain: domain-platform",
          "  - id: link-radar-eth",
          "    name: Radar Ethernet Link",
          "    from_node: node-front-radar",
          "    network: net-eth-backbone",
          "    max_bandwidth_mbps: 1000",
          "    domain: domain-platform",
          "",
        ].join("\n"),
      );
      fs.mkdirSync(path.join(tmpRepo, "communication"), { recursive: true });
      fs.writeFileSync(
        path.join(tmpRepo, "communication/sockets.yaml"),
        [
          "pdus:",
          "  - id: pdu-objects",
          "    name: Detected Objects PDU",
          "    length_kind: fixed",
          "    length_bytes: 64",
          "    mappings:",
          "      - {interface: if-objects, start_bit: 0, byte_order: little_endian}",
          "",
        ].join("\n"),
      );
      commitBaseline(tmpRepo);

      const session = await openOfflineDesktopSession(browser, bridge);
      server = session.server;
      const { page, context } = session;

      await page.getByLabel("Architecture Project Path").fill(tmpRepo);
      await page.getByText("Open Path").click();
      await page.getByRole("heading", { name: "Minimal Zonal v2" }).waitFor();

      // 1) Edit ethernet.vlans[].subnet with minimal-diff comment preservation
      await page
        .getByTestId("search-results")
        .getByRole("button", { name: /Ethernet Backbone/i })
        .click();
      const form = page.getByTestId("entity-authoring-form");
      await form.getByLabel("VLAN 1 Subnet (CIDR)").fill("10.10.0.0/24");
      await form.getByRole("button", { name: "Save Changes" }).click();
      await form.getByText("Saved minimal YAML diff.").waitFor();
      const updatedNetYaml = fs.readFileSync(netPath, "utf-8");
      expect(updatedNetYaml).toContain("# Ethernet backbone comment");
      expect(updatedNetYaml).toContain("# keep vlan comment");
      expect(updatedNetYaml).toContain("subnet: 10.10.0.0/24");
      expect(updatedNetYaml).not.toContain("queues: []");

      // 2) Author SocketConnection with live subnet violation hint, then fix and save
      await page.getByRole("tab", { name: "Communication Matrix" }).click();
      await page.getByRole("button", { name: "+ Add SocketConnection" }).click();
      const dialog = page.getByRole("dialog", { name: "Create SocketConnection" });
      await dialog.getByLabel("ID", { exact: true }).fill("sock-objects-udp");
      await dialog.getByLabel("Name", { exact: true }).fill("Objects UDP");
      await dialog.getByLabel("Provider Node").selectOption("node-front-radar");
      await dialog.getByLabel("Provider IP").fill("10.99.0.20");
      await dialog.getByRole("alert").filter({ hasText: /outside VLAN 10 subnet/i }).waitFor();

      await dialog.getByLabel("Provider IP").fill("10.10.0.20");
      await dialog.getByLabel("Consumer 1 Node").selectOption("node-ccu");
      await dialog.getByLabel("Consumer 1 IP").fill("10.10.0.10");
      await dialog.getByLabel("Consumer 1 Port").fill("5000");
      await dialog.getByRole("button", { name: "Create", exact: true }).click();
      await dialog.waitFor({ state: "detached" });

      // Verify Socket (UDP/TCP) tab displays the new SocketConnection and arction-cli check passes
      await page.getByRole("tab", { name: "Socket (UDP/TCP)" }).click();
      const table = page.getByRole("table", { name: "SocketConnections" });
      await table.getByRole("row", { name: /Objects UDP/ }).waitFor();

      // 3) Author SOME/IP ServiceBinding with a Field, then switch to DDS and verify major_version cleanup
      const logicalPath = path.join(tmpRepo, "logical/adas.yaml");
      fs.appendFileSync(
        logicalPath,
        [
          "  - id: if-display-svc",
          "    name: Display Video Service",
          "    kind: service",
          "    domain: domain-adas",
          "    producer: fn-perception",
          "    consumers: [fn-planning]",
          "    vlan_id: 10",
          "    avg_mbps: 10.0",
          "    peak_mbps: 20.0",
          "",
        ].join("\n"),
      );
      await page.getByLabel("Project actions").selectOption("reload");
      await page.getByRole("button", { name: "+ Add ServiceBinding" }).click();
      const sbDialog = page.getByRole("dialog", { name: "Create ServiceBinding" });
      await sbDialog.getByLabel("ID", { exact: true }).fill("sb-display-svc");
      await sbDialog.getByLabel("Name", { exact: true }).fill("Display Service SOME/IP");
      await sbDialog.getByLabel("Service Interface").selectOption("if-display-svc");
      await sbDialog.getByLabel("Provider Node").selectOption("node-front-radar");
      await sbDialog.getByLabel("Provider IP").fill("10.10.0.20");
      await sbDialog.getByLabel("Provider Port").fill("30510");
      await sbDialog.getByLabel("Consumer 1 Node").selectOption("node-ccu");
      await sbDialog.getByLabel("Consumer 1 IP").fill("10.10.0.10");
      await sbDialog.getByLabel("Consumer 1 Major Ver").fill("1");
      await sbDialog.getByRole("button", { name: "+ Add Field" }).click();
      await sbDialog.getByLabel("Field 1 Name").fill("Backlight");
      await sbDialog.getByLabel("Field 1 Getter ID").fill("0x0001");
      await sbDialog.getByLabel("Field 1 Notifier ID").fill("0x8001");
      await sbDialog.getByLabel("Field 1 Avg Mbps").fill("10");
      await sbDialog.getByLabel("Field 1 Peak Mbps").fill("20");
      await sbDialog.getByRole("button", { name: "Create", exact: true }).click();
      await sbDialog.waitFor({ state: "detached" });

      await page.getByRole("tab", { name: "SOME/IP" }).click();
      const someipTable = page.getByRole("table", { name: "SOME/IP ServiceBindings" });
      const sbRow = someipTable.getByRole("row", { name: /Display Service SOME\/IP/ });
      await sbRow.waitFor();
      await sbRow.click();

      // Switch existing SOME/IP binding (with consumer major_version: 1) to DDS -> must clean up major_version
      const sbEdit = page.getByTestId("entity-authoring-form");
      await sbEdit.getByLabel("Middleware Protocol").selectOption("dds");
      await sbEdit.getByRole("button", { name: "+ Add DDS Topic" }).click();
      await sbEdit.getByLabel("Topic 1 Name").fill("Vehicle/Display");
      await sbEdit.getByLabel("Topic 1 Type").fill("DisplayMsg");
      await sbEdit.getByRole("button", { name: "Save Changes" }).click();
      await sbEdit.getByText("Saved minimal YAML diff.").waitFor();

      const checkReport = JSON.parse(
        execFileSync(cliBin, ["check", tmpRepo, "--format", "json"], { encoding: "utf-8" }),
      ) as { summary: { errors: number } };
      expect(checkReport.summary.errors).toBe(0);

      session.assertCleanOffline();
      await context.close();
    } finally {
      await bridge.closeAndCheckOffline();
      if (server) {
        await server.close();
      }
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  it("verifies v2 Setup Guide Communication Packing milestone (even with unpacked_interface off) and v2 Local Impact Preview parity offline", async () => {
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "arction-packing-guide-e2e-"));
    const bridge = startIpcBridge();
    let server: StaticServer | null = null;

    try {
      writePackingProject(tmpRepo, {
        projectId: "packing-e2e",
        projectName: "Packing E2E Vehicle",
        schemaVersion: 2,
        rulesYaml: "rules:\n  unpacked_interface: off",
        includePower: true,
        includeServiceBinding: false,
      });
      commitBaseline(tmpRepo);

      // Modify PDU SignalMapping bit offset & Frame CAN ID in working tree for Local Impact Preview
      writeProjectFile(
        tmpRepo,
        "communication/comm.yaml",
        fs
          .readFileSync(path.join(tmpRepo, "communication/comm.yaml"), "utf-8")
          .replace("start_bit: 0", "start_bit: 16")
          .replace("can_id: 0x100", "can_id: 0x120"),
      );

      const session = await openOfflineDesktopSession(browser, bridge);
      server = session.server;
      const { page, context } = session;

      await page.getByLabel("Architecture Project Path").fill(tmpRepo);
      await page.getByText("Open Path").click();
      await page.getByRole("heading", { name: "Packing E2E Vehicle" }).waitFor();

      // 1) Open Setup Guide: Model Validation has 0 Errors (unpacked_interface is off),
      //    while Communication Packing lists unpacked if-body-svc with jump links!
      await page.getByRole("button", { name: "Setup Guide" }).click();
      const guide = page.getByTestId("setup-guide");
      await guide.getByTestId("setup-step-validation").waitFor();
      expect(await guide.getByTestId("setup-step-validation").textContent()).toContain("0 Errors");
      expect(await guide.getByTestId("setup-step-packing").textContent()).toContain("Communication Packing");
      expect(await guide.getByTestId("setup-step-packing").textContent()).not.toContain("✓");

      await guide.getByRole("button", { name: /Unpacked · Body Service/i }).click();
      expect(await page.getByRole("tab", { name: "Logical Interfaces" }).getAttribute("aria-selected")).toBe("true");
      expect(await page.getByTestId("entity-inspector").textContent()).toContain("if-body-svc");

      await guide.getByRole("button", { name: /Communication Matrix/i }).click();
      expect(await page.getByRole("tab", { name: "Communication Matrix" }).getAttribute("aria-selected")).toBe("true");

      // 2) Open Local Impact Preview: verifies PDU bit offset & Frame ID diffs + consumer impact reasons
      await page.getByRole("button", { name: "Local Impact Preview" }).click();
      const preview = page.getByRole("dialog", { name: "Local Impact Preview" });
      await preview.getByText("mappings[de-speed].start_bit", { exact: true }).waitFor();
      await preview.getByText(/Communication \/ PDU · pdu-speed/).waitFor();
      await preview.getByText(/Communication \/ Frame · frame-speed/).waitFor();
      await preview.getByText(/SignalMapping bit offset changed/).first().waitFor();
      await preview.getByText(/Frame ID changed/).first().waitFor();
      await preview.getByText("Body Team", { exact: true }).waitFor();
      await preview.getByRole("button", { name: "Close" }).click();

      session.assertCleanOffline();
      await context.close();
    } finally {
      await bridge.closeAndCheckOffline();
      if (server) {
        await server.close();
      }
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  const overrides = path.join(workspaceRoot, "tests/fixtures/auto-pack-overrides");
  const examples = [{ source: "pinned fixture", externalDir: "" }];
  if (process.env.ARCTION_EXAMPLE3_DIR) {
    examples.push({ source: "external checkout", externalDir: process.env.ARCTION_EXAMPLE3_DIR });
  }
  it.each(examples)("verifies CLI pack --suggest and Desktop Auto-pack against ee-arch-example3 ($source)", async ({ externalDir }) => {
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "arction-autopack-e2e-"));
    const bridge = startIpcBridge();
    let server: StaticServer | null = null;

    try {
      if (externalDir) {
        fs.cpSync(externalDir, tmpRepo, {
          recursive: true,
          filter: (src) => path.basename(src) !== ".git",
        });
        fs.copyFileSync(path.join(overrides, "logical/e2e-unpacked.yaml"), path.join(tmpRepo, "logical/e2e-unpacked.yaml"));
      } else {
        copyDirRecursive(zonalVehicle, tmpRepo);
        copyDirRecursive(overrides, tmpRepo);
      }
      // Pre-seed communication/auto-pack.yaml with a comment to prove comment-preserving atomic write.
      writeProjectFile(
        tmpRepo,
        "communication/auto-pack.yaml",
        "# Preserved header comment for Auto-pack\npdus: []\n",
      );
      commitBaseline(tmpRepo);

      // 1) Verify CLI pack --suggest previews without mutating disk.
      const cliDraft = execFileSync(cliBin, ["pack", tmpRepo, "--suggest"], {
        encoding: "utf-8",
      });
      const preview = JSON.parse(
        execFileSync(cliBin, ["pack", tmpRepo, "--suggest", "--format", "json"], { encoding: "utf-8" }),
      ) as { conflict_messages: string[] };
      expect(preview.conflict_messages).toEqual([]);
      expect(cliDraft).toContain("pdu-e2e-canfd");
      expect(cliDraft).toContain("frame-e2e-lin");
      expect(cliDraft).toContain("sock-e2e-udp");
      expect(cliDraft).toContain("sb-e2e-service-someip");
      expect(cliDraft).not.toContain("if-e2e-intra");
      expect(fs.readFileSync(path.join(tmpRepo, "communication/auto-pack.yaml"), "utf-8")).toBe(
        "# Preserved header comment for Auto-pack\npdus: []\n",
      );

      // 2) Open temp project in offline Desktop and verify all 3 Auto-pack triggers + live updates.
      const session = await openOfflineDesktopSession(browser, bridge);
      server = session.server;
      const { page, context } = session;

      await page.getByLabel("Architecture Project Path").fill(tmpRepo);
      await page.getByText("Open Path").click();
      await page.getByTestId("problems-section").waitFor();

      // Trigger A: unpacked_interface Problem button opens scoped preview without mutating disk.
      await page.getByTestId("problem-auto-pack-if-e2e-canfd").click();
      const scopedDialog = page.getByRole("dialog", { name: "Auto-pack Assistant" });
      await scopedDialog.getByRole("cell", { name: "pdu-e2e-canfd", exact: true }).waitFor();
      await scopedDialog.getByRole("cell", { name: "frame-e2e-canfd", exact: true }).waitFor();
      await scopedDialog.getByText("No conflicts").waitFor();
      await scopedDialog.getByRole("button", { name: "Cancel" }).click();
      await scopedDialog.waitFor({ state: "detached" });

      // Trigger B: Setup Guide "Communication Packing" milestone shows Auto-pack…
      await page.getByRole("button", { name: "Setup Guide" }).click();
      const guide = page.getByTestId("setup-guide");
      await guide.getByTestId("setup-guide-auto-pack-btn").waitFor();

      // Trigger C: Communication Matrix toolbar Auto-pack… previews ALL unpacked interfaces and applies atomically.
      await page.getByRole("tab", { name: "Communication Matrix" }).click();
      await page.getByTestId("matrix-auto-pack-btn").click();
      const modal = page.getByRole("dialog", { name: "Auto-pack Assistant" });
      await modal.getByRole("cell", { name: "pdu-e2e-canfd", exact: true }).waitFor();
      await modal.getByRole("cell", { name: "frame-e2e-lin", exact: true }).waitFor();
      await modal.getByRole("cell", { name: "sock-e2e-udp", exact: true }).waitFor();
      await modal.getByRole("cell", { name: "sb-e2e-service-someip", exact: true }).waitFor();
      await modal.getByText("No conflicts").waitFor();
      await modal.getByTestId("auto-pack-confirm-btn").click();
      await modal.waitFor({ state: "detached" });

      // Verify live updates: unpacked_interface Problems cleared, Setup Guide milestone complete, Matrix populated!
      await page.waitForFunction(
        () =>
          !document
            .querySelector('[data-testid="problems-section"]')
            ?.textContent?.includes("unpacked_interface"),
      );
      expect(await guide.getByTestId("setup-step-packing").textContent()).toContain("✓");

      // Check populated Communication Matrix tabs (CAN/CAN-FD, LIN, Socket, SOME/IP)
      await page.getByRole("tab", { name: "CAN/CAN-FD" }).click();
      await page.getByText("E2E CAN-FD Wheel Speed").first().waitFor();
      await page.getByRole("tab", { name: "LIN" }).click();
      await page.getByText("E2E LIN Latch Status").first().waitFor();
      await page.getByRole("tab", { name: "Socket (UDP/TCP)" }).click();
      await page.getByText("E2E Camera Telemetry UDP").first().waitFor();
      await page.getByRole("tab", { name: "SOME/IP" }).click();
      await page.getByText("E2E Cockpit Audio Service SOME/IP").first().waitFor();

      // Verify comment-preserving write on disk and 0 CLI errors on real ee-arch-example3 temp copy.
      const writtenYaml = fs.readFileSync(
        path.join(tmpRepo, "communication/auto-pack.yaml"),
        "utf-8",
      );
      expect(writtenYaml).toContain("# Preserved header comment for Auto-pack");
      expect(writtenYaml).toContain("pdu-e2e-canfd");
      expect(writtenYaml).toContain("sb-e2e-service-someip");

      const checkAfter = JSON.parse(
        execFileSync(cliBin, ["check", tmpRepo, "--format", "json"], { encoding: "utf-8" }),
      ) as { summary: { errors: number } };
      expect(checkAfter.summary.errors).toBe(0);

      session.assertCleanOffline();
      await context.close();
    } finally {
      await bridge.closeAndCheckOffline();
      if (server) {
        await server.close();
      }
      fs.rmSync(tmpRepo, { recursive: true, force: true });
    }
  });

  it("exports Communication Matrix to CSV, XLSX, HTML, DBC and LDF via Desktop toolbar IPC without modifying project YAML", async () => {
    const goldenFixture = path.join(workspaceRoot, "crates/arction-cli/tests/golden/matrix-fixture");
    const tmpProject = fs.mkdtempSync(path.join(os.tmpdir(), "arction-desktop-export-proj-"));
    const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), "arction-desktop-export-out-"));
    copyDirRecursive(goldenFixture, tmpProject);
    const bridge = startSharedIpcBridge({ tracePrefix: "arction-export-net-", expectGitExec: false });
    let server: StaticServer | null = null;
    try {
      const yamlBefore = fs.readFileSync(path.join(tmpProject, "communication/matrix.yaml"), "utf-8");
      const session = await openOfflineDesktopSession(browser, bridge);
      server = session.server;
      const { page, context } = session;

      await page.getByLabel("Architecture Project Path").fill(tmpProject);
      await page.getByText("Open Path").click();
      await page.getByRole("tab", { name: "Communication Matrix" }).waitFor();

      await page.getByRole("tab", { name: "Communication Matrix" }).click();
      await page.getByTestId("matrix-export-btn").click();
      const dialog = page.getByRole("dialog", { name: "Export Communication Matrix" });

      for (const [format, filename] of [
        ["csv", "matrix.csv"],
        ["xlsx", "matrix.xlsx"],
        ["html", "matrix.html"],
      ] as const) {
        const dest = path.join(tmpOut, filename);
        await dialog.getByLabel("Format").selectOption(format);
        await dialog.getByLabel("Save Path").fill(dest);
        await dialog.getByRole("button", { name: "Export", exact: true }).click();
        await dialog.getByTestId("export-matrix-success").waitFor();
        expect(fs.existsSync(dest)).toBe(true);

        const cliBytes = execFileSync(cliBin, ["export-matrix", tmpProject, "--format", format]);
        expect(fs.readFileSync(dest).equals(cliBytes)).toBe(true);
      }

      for (const [format, network] of [["dbc", "net-canfd"], ["ldf", "net-lin"]]) {
        expect(await dialog.getByLabel("Format").locator(`option[value="${format}"]`).count()).toBe(1);
        await dialog.getByLabel("Format").selectOption(format);
        const scope = dialog.getByLabel("Network Scope");
        expect(await scope.locator("option").allTextContents()).toHaveLength(2);
        await dialog.getByLabel("Output Directory").fill(tmpOut);
        await dialog.getByRole("button", { name: "Export", exact: true }).click();
        await dialog.getByTestId("export-matrix-success").waitFor();
        const all = fs.readFileSync(path.join(tmpOut, `${network}.${format}`));
        await scope.selectOption(network);
        const dest = path.join(tmpOut, `single.${format}`);
        await dialog.getByLabel("Save Path").fill(dest);
        await dialog.getByRole("button", { name: "Export", exact: true }).click();
        await dialog.getByTestId("export-matrix-success").waitFor();
        expect(fs.readFileSync(dest).equals(all)).toBe(true);
      }

      // Semantic YAML remains completely untouched
      expect(fs.readFileSync(path.join(tmpProject, "communication/matrix.yaml"), "utf-8")).toBe(
        yamlBefore,
      );

      session.assertCleanOffline();
      await context.close();
    } finally {
      await bridge.closeAndCheckOffline();
      if (server) {
        await server.close();
      }
      fs.rmSync(tmpProject, { recursive: true, force: true });
      fs.rmSync(tmpOut, { recursive: true, force: true });
    }
  });
});
