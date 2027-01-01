import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { onTestFinished } from "vitest";

export const workspaceRoot = path.resolve(import.meta.dirname, "../..");
const fixtures = path.join(workspaceRoot, "tests/fixtures");
export const fixtureRoot = path.join(fixtures, "minimal-project");
const siblingExample = path.resolve(workspaceRoot, "../ee-arch-example3");
export const example3Dir = process.env.ARCTION_EXAMPLE3_DIR ??
  (fs.existsSync(path.join(siblingExample, "arction.yaml")) ? siblingExample : undefined);
export const zonalVehicle = path.join(fixtures, "zonal-vehicle");
export const cliBinary = path.join(
  workspaceRoot,
  "target/debug",
  process.platform === "win32" ? "arction-cli.exe" : "arction-cli",
);

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

export function serveStaticFile(
  rootDir: string,
  relPath: string,
  res: http.ServerResponse,
  extraHeaders?: Record<string, string>,
): void {
  const resolvedRoot = path.resolve(rootDir);
  const targetPath = path.resolve(resolvedRoot, relPath || "index.html");

  if (!targetPath.startsWith(resolvedRoot)) {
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
    ...extraHeaders,
  });
  fs.createReadStream(filePath).pipe(res);
}

export interface StaticServer {
  baseUrl: string;
  close: () => Promise<void>;
}

export async function startStaticServer(
  rootDir: string,
  extraHeaders?: Record<string, string>,
): Promise<StaticServer> {
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const relPath = decodeURIComponent(reqUrl.pathname).replace(/^\/+/, "");
    serveStaticFile(rootDir, relPath, res, extraHeaders);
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

let built = false;

export function buildCli(): string {
  if (process.env.ARCTION_E2E_CLI_PREBUILT === "1" && fs.existsSync(cliBinary)) {
    built = true;
  }
  if (!built) {
    execFileSync("cargo", ["build", "--bin", "arction-cli"], {
      cwd: workspaceRoot,
      stdio: "inherit",
    });
    built = true;
  }
  return cliBinary;
}

export const AMBIENT_GITHUB_ENV_VARS = [
  "GITHUB_STEP_SUMMARY",
  "GITHUB_ENV",
  "GITHUB_PATH",
] as const;

// Only the manifest, three Signal declarations and ownership rules differ.
// Keep the shared vehicle and schema snapshots immutable for parallel runs.
export function createV1Vehicle(): string {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "arction-zonal-v1-"));
  onTestFinished(() => fs.rmSync(project, { recursive: true, force: true }));
  fs.cpSync(zonalVehicle, project, {
    recursive: true,
    filter: file => file !== path.join(zonalVehicle, "communication"),
  });
  fs.cpSync(path.join(fixtures, "zonal-v1-overrides"), project, { recursive: true });
  return project;
}

export const budgetWarningProjects = [
  { name: "budget-warnings", project: path.join(fixtures, "budget-warnings") },
  { name: "zonal-vehicle", project: zonalVehicle },
];

export function parseGithubOutputs(outputFile: string): Record<string, string> {
  if (!fs.existsSync(outputFile)) {
    return {};
  }
  const outputs: Record<string, string> = {};
  for (const line of fs.readFileSync(outputFile, "utf-8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    const eq = line.indexOf("=");
    if (eq > 0) {
      outputs[line.slice(0, eq)] = line.slice(eq + 1);
    }
  }
  return outputs;
}

export function buildIsolatedStepEnv(
  outputFile: string,
  env: Record<string, string>,
): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const key of AMBIENT_GITHUB_ENV_VARS) {
    delete childEnv[key];
  }
  return {
    ...childEnv,
    GITHUB_OUTPUT: outputFile,
    ...env,
  };
}

export function stageReleaseFixture(
  targetDir: string,
  options: { omitFiles?: string[] } = {},
): void {
  const omit = new Set(options.omitFiles ?? []);
  fs.cpSync(
    path.join(workspaceRoot, "scripts/release"),
    path.join(targetDir, "scripts/release"),
    { recursive: true },
  );
  for (const doc of ["LICENSE", "COMMERCIAL_LICENSE.md"]) {
    if (!omit.has(doc)) {
      fs.copyFileSync(path.join(workspaceRoot, doc), path.join(targetDir, doc));
    }
  }
  if (!omit.has("apps/desktop/src-tauri/tauri.conf.json")) {
    fs.mkdirSync(path.join(targetDir, "apps/desktop/src-tauri"), { recursive: true });
    fs.copyFileSync(
      path.join(workspaceRoot, "apps/desktop/src-tauri/tauri.conf.json"),
      path.join(targetDir, "apps/desktop/src-tauri/tauri.conf.json"),
    );
  }
}

export interface PackingProjectOptions {
  projectId: string;
  projectName: string;
  schemaVersion: 1 | 2;
  rulesYaml?: string;
  includePower?: boolean;
  includeServiceBinding?: boolean;
}

export function writeProjectFile(rootDir: string, rel: string, content: string): void {
  const target = path.join(rootDir, rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

export function writePackingProject(rootDir: string, options: PackingProjectOptions): void {
  const isV2 = options.schemaVersion >= 2;
  const manifestLines = [
    `schema_version: ${options.schemaVersion}`,
    "project:",
    `  id: ${options.projectId}`,
    `  name: ${options.projectName}`,
  ];
  if (options.rulesYaml) {
    manifestLines.push(options.rulesYaml.trimEnd());
  }
  writeProjectFile(rootDir, "arction.yaml", `${manifestLines.join("\n")}\n`);

  writeProjectFile(
    rootDir,
    "teams.yaml",
    [
      "teams:",
      "  - {id: team-adas, name: ADAS Team, github_team: '@auto-ee/adas'}",
      "  - {id: team-body, name: Body Team, github_team: '@auto-ee/body'}",
      "  - {id: team-platform, name: Platform Team, github_team: '@auto-ee/platform'}",
      "domains:",
      "  - {id: domain-adas, name: ADAS, default_owner: team-adas}",
      "  - {id: domain-body, name: Body, default_owner: team-body}",
      "  - {id: domain-platform, name: Platform, default_owner: team-platform}",
      "",
    ].join("\n"),
  );

  const logicalLines = [
    "functions:",
    "  - {id: fn-sensor, name: Sensor, domain: domain-adas}",
    "  - {id: fn-zcu, name: ZCU, domain: domain-body}",
    "  - {id: fn-ccu, name: CCU, domain: domain-platform}",
    "interfaces:",
    "  - id: if-speed",
    "    name: Speed Signal",
    "    kind: signal",
    "    domain: domain-adas",
    "    producer: fn-sensor",
    "    consumers: [fn-zcu]",
    "    payload_bytes: 8",
    "    rate_hz: 50",
  ];
  if (isV2) {
    logicalLines.push(
      "    data_elements:",
      "      - {id: de-speed, name: Speed, type: uint, length_bits: 16}",
    );
  }
  logicalLines.push(
    "  - id: if-body-svc",
    "    name: Body Service",
    "    kind: service",
    "    domain: domain-body",
    "    producer: fn-zcu",
    "    consumers: [fn-ccu]",
    "    avg_mbps: 2.0",
    "    peak_mbps: 4.0",
    "    vlan_id: 10",
    "",
  );
  writeProjectFile(rootDir, "logical/core.yaml", logicalLines.join("\n"));

  writeProjectFile(
    rootDir,
    "physical/nodes/nodes.yaml",
    [
      "nodes:",
      "  - {id: node-sensor, name: Sensor, kind: sensor, domain: domain-adas}",
      "  - id: node-zcu",
      "    name: ZCU",
      "    kind: ecu",
      "    domain: domain-body",
      "    ports:",
      "      - {id: eth0, technology: ethernet, max_bandwidth_mbps: 1000, ethernet: {vlan_network: net-eth, tagged_vlans: [10]}}",
      "  - id: node-ccu",
      "    name: CCU",
      "    kind: ecu",
      "    domain: domain-platform",
      "    ports:",
      "      - {id: eth0, technology: ethernet, max_bandwidth_mbps: 1000, ethernet: {vlan_network: net-eth, tagged_vlans: [10]}}",
      "",
    ].join("\n"),
  );

  const vlanEntry = isV2
    ? "        - {id: 10, name: Main, subnet: 10.10.0.0/24}"
    : "        - {id: 10, name: Main}";
  writeProjectFile(
    rootDir,
    "physical/networks/nets.yaml",
    [
      "networks:",
      "  - {id: net-canfd, name: Front CAN-FD, technology: can_fd, max_bandwidth_mbps: 5.0, domain: domain-platform}",
      "  - id: net-eth",
      "    name: Ethernet Backbone",
      "    technology: ethernet",
      "    max_bandwidth_mbps: 1000.0",
      "    domain: domain-platform",
      "    ethernet:",
      "      vlans:",
      vlanEntry,
      "links:",
      "  - {id: link-s-can, name: Sensor CAN, from_node: node-sensor, network: net-canfd, domain: domain-platform}",
      "  - {id: link-z-can, name: ZCU CAN, from_node: node-zcu, network: net-canfd, domain: domain-platform}",
      "  - {id: link-z-c-eth, name: ZCU CCU Eth, from_node: node-zcu, from_port: eth0, to_node: node-ccu, to_port: eth0, max_bandwidth_mbps: 1000.0, domain: domain-platform}",
      "",
    ].join("\n"),
  );

  if (options.includePower) {
    writeProjectFile(
      rootDir,
      "physical/power/power.yaml",
      [
        "power_rails:",
        "  - {id: rail-12v, name: 12V Rail, voltage_v: 12.0, max_power_w: 500.0, domain: domain-platform}",
        "power_channels:",
        "  - {id: ch-main, name: Main Feed, source: rail-12v, targets: [node-ccu, node-zcu, node-sensor], max_power_w: 300.0, domain: domain-platform}",
        "",
      ].join("\n"),
    );
  }

  writeProjectFile(
    rootDir,
    "allocations/alloc.yaml",
    [
      "function_allocations:",
      "  - {id: alloc-s, function: fn-sensor, node: node-sensor, domain: domain-adas}",
      "  - {id: alloc-z, function: fn-zcu, node: node-zcu, domain: domain-body}",
      "  - {id: alloc-c, function: fn-ccu, node: node-ccu, domain: domain-platform}",
      "",
    ].join("\n"),
  );

  if (isV2) {
    const commLines = [
      "pdus:",
      "  - id: pdu-speed",
      "    name: Speed PDU",
      "    length_kind: fixed",
      "    length_bytes: 8",
      "    mappings:",
      "      - {element: de-speed, start_bit: 0, byte_order: little_endian}",
      "frames:",
      "  - id: frame-speed",
      "    name: Speed Frame",
      "    network: net-canfd",
      "    pdu: pdu-speed",
      "    length_bytes: 8",
      "    can_id: 0x100",
      "    id_format: standard",
      "    fd: true",
      "    brs: true",
      "    send_type: cyclic",
      "    cycle_ms: 20",
      "    transmitter: node-sensor",
    ];
    if (options.includeServiceBinding !== false) {
      commLines.push(
        "service_bindings:",
        "  - id: sb-body",
        "    name: Body SOME/IP",
        "    interface: if-body-svc",
        "    protocol: someip",
        "    network: net-eth",
        "    vlan_id: 10",
        "    provider: {node: node-zcu, ip: 10.10.0.20, l4_port: 30500, l4_protocol: udp}",
        "    consumers:",
        "      - {node: node-ccu, ip: 10.10.0.10, l4_port: dynamic, l4_protocol: udp, major_version: 1}",
        "    someip:",
        "      service_id: 0x1001",
        "      instance_id: 1",
        "      major_version: 1",
        "      minor_version: 0",
        "      transport: udp",
      );
    }
    commLines.push("");
    writeProjectFile(rootDir, "communication/comm.yaml", commLines.join("\n"));
  }
}
