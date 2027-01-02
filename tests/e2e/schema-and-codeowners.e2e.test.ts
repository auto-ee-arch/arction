import Ajv from "ajv";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { buildCli, fixtureRoot, createV1Vehicle, workspaceRoot, zonalVehicle } from "./helpers";

function collectYamlFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) {
    return [];
  }
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectYamlFiles(full));
    } else if (entry.isFile() && /\.ya?ml$/i.test(entry.name)) {
      results.push(full);
    }
  }
  return results.sort();
}

function loadValidators(schemasDir: string): Record<string, ReturnType<Ajv["compile"]>> {
  const ajv = new Ajv({ strict: true, allErrors: true });
  const names = [
    "arction.schema.json",
    "teams.schema.json",
    "logical.schema.json",
    "communication.schema.json",
    "nodes.schema.json",
    "networks.schema.json",
    "power.schema.json",
    "allocations.schema.json",
  ];
  const validators: Record<string, ReturnType<Ajv["compile"]>> = {};
  for (const name of names) {
    const schema = JSON.parse(fs.readFileSync(path.join(schemasDir, name), "utf-8")) as object;
    validators[name] = ajv.compile(schema);
  }
  return validators;
}

function validateProjectWithSchemas(
  projectRoot: string,
  validators: Record<string, ReturnType<Ajv["compile"]>>,
): number {
  const mappings: Array<[string, string[]]> = [
    ["arction.schema.json", [path.join(projectRoot, "arction.yaml")]],
    ["teams.schema.json", [path.join(projectRoot, "teams.yaml")]],
    ["logical.schema.json", collectYamlFiles(path.join(projectRoot, "logical"))],
    ["communication.schema.json", collectYamlFiles(path.join(projectRoot, "communication"))],
    ["nodes.schema.json", collectYamlFiles(path.join(projectRoot, "physical/nodes"))],
    ["networks.schema.json", collectYamlFiles(path.join(projectRoot, "physical/networks"))],
    ["power.schema.json", collectYamlFiles(path.join(projectRoot, "physical/power"))],
    ["allocations.schema.json", collectYamlFiles(path.join(projectRoot, "allocations"))],
  ];

  let count = 0;
  for (const [schemaName, files] of mappings) {
    const validate = validators[schemaName];
    for (const file of files) {
      const parsed: unknown = parseYaml(fs.readFileSync(file, "utf-8"));
      const valid = validate(parsed);
      expect(
        valid,
        `${path.relative(projectRoot, file)} failed ${schemaName}: ${JSON.stringify(validate.errors)}`,
      ).toBe(true);
      count += 1;
    }
  }
  return count;
}

function writeProjectFile(root: string, relPath: string, content: string): void {
  const dest = path.join(root, relPath);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, content);
}

describe("arction-cli export-schema & sync-codeowners E2E", () => {
  let bin: string;

  beforeAll(() => {
    bin = buildCli();
  });

  it("exports valid Draft-07 JSON Schemas that accept valid YAML and reject typed/unit violations", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arction-schema-e2e-"));
    try {
      const schemasDir = path.join(tmpDir, "schemas");
      execFileSync(bin, ["export-schema", "--out-dir", schemasDir], {
        cwd: workspaceRoot,
        encoding: "utf-8",
      });

      const validators = loadValidators(schemasDir);
      const communication = validators["communication.schema.json"];
      const lin = { id: "reading", name: "Reading", network: "doors", pdu: "data", frame_id: 0, publisher: "ecu", length_bytes: 2 };
      const can = { id: "status", name: "Status", network: "front", pdu: "data", can_id: 256, id_format: "standard",
        transmitter: "ecu", length_bytes: 12, fd: true, brs: true, send_type: "cyclic", cycle_ms: 20 };
      const table = { id: "poll", name: "Cycle", network: "doors", slots: [{frame: "reading", delay_ms: 20}] };
      const sockUdp = {
        id: "sock-cam",
        name: "Camera UDP",
        protocol: "udp",
        network: "net-eth",
        vlan_id: 10,
        priority: 6,
        pdus: ["data"],
        provider: { node: "node-a", ip: "10.10.0.10", l4_port: "dynamic" },
        consumers: [{ node: "node-b", ip: "239.10.0.1", l4_port: 5000 }],
      };
      const sockTcp = {
        id: "sock-ctrl",
        name: "Control TCP",
        protocol: "tcp",
        vlan_id: 10,
        pdus: ["data"],
        provider: { node: "node-a", ip: "10.10.0.10", l4_port: 30500 },
        consumers: [{ node: "node-b", ip: "10.10.0.20", l4_port: "dynamic" }],
        tcp: { role: "server", connection: "persistent", overhead_factor: 1.15 },
      };
      expect(communication({frames: [lin, can], schedule_tables: [table], socket_connections: [sockUdp, sockTcp]})).toBe(true);
      expect(communication({socket_connections: [{...sockUdp, tcp: {role: "server"}}]})).toBe(false);
      expect(communication({socket_connections: [{...sockTcp, tcp: {overhead_factor: 0.9}}]})).toBe(false);
      expect(communication({socket_connections: [{...sockUdp, pdus: []}]})).toBe(false);

      for (const tcp of [undefined, {}, { role: "server" }]) {
        expect(communication({ socket_connections: [{ ...sockTcp, tcp, provider: sockUdp.provider }] })).toBe(false);
      }
      const client = { ...sockTcp, tcp: { role: "client" }, provider: sockUdp.provider };
      expect(communication({ socket_connections: [client] })).toBe(false);
      expect(communication({ socket_connections: [{ ...client, consumers: sockUdp.consumers }] })).toBe(true);
      expect(communication({ socket_connections: [{ ...sockUdp, consumers: sockTcp.consumers }] })).toBe(false);

      const sbSomeip = {
        id: "sb-display",
        name: "Display SOME/IP",
        interface: "if-display",
        protocol: "someip",
        network: "net-eth",
        vlan_id: 20,
        provider: { node: "node-a", ip: "10.20.0.10", l4_port: 30510, l4_protocol: "udp", major_version: 1 },
        consumers: [{ node: "node-b", ip: "10.20.0.20", l4_port: "dynamic", l4_protocol: "udp", major_version: 1 }],
        someip: {
          service_id: 0x1001,
          instance_id: 1,
          major_version: 1,
          minor_version: 0,
          transport: "udp",
          methods: [{ id: 0x0001, name: "SetLayout" }],
          events: [{ id: 0x8001, name: "FrameReady" }],
          eventgroups: [{ id: 1, name: "DisplayEvents", events: [0x8001] }],
        },
      };
      expect(communication({ service_bindings: [{
        ...sbSomeip, provider: { ...sbSomeip.provider, l4_port: "dynamic" },
      }] })).toBe(false);
      const sbDds = {
        id: "sb-body",
        name: "Body DDS",
        interface: "if-body",
        protocol: "dds",
        network: "net-eth",
        vlan_id: 10,
        provider: { node: "node-a", ip: "10.10.0.10", l4_port: 7400, l4_protocol: "udp" },
        consumers: [{ node: "node-b", ip: "10.10.0.20", l4_port: "dynamic", l4_protocol: "udp" }],
        dds: {
          domain_id: 0,
          topics: [
            {
              name: "Vehicle/BodyState",
              type_name: "BodyStateMsg",
              // Omitting `history` while setting `depth` is valid under Draft-07 & Rust validator
              qos: { reliability: "reliable", durability: "volatile", depth: 10 },
            },
          ],
        },
      };
      expect(communication({ service_bindings: [sbSomeip, sbDds] })).toBe(true);
      // `keep_all` + `depth` must still be rejected
      expect(
        communication({
          service_bindings: [
            {
              ...sbDds,
              dds: {
                domain_id: 0,
                topics: [{ name: "T", type_name: "M", qos: { reliability: "reliable", durability: "volatile", history: "keep_all", depth: 5 } }],
              },
            },
          ],
        }),
      ).toBe(false);
      // DDS endpoints must not declare `major_version`
      expect(
        communication({
          service_bindings: [{ ...sbDds, provider: { ...sbDds.provider, major_version: 1 } }],
        }),
      ).toBe(false);
      expect(
        communication({
          service_bindings: [{ ...sbDds, consumers: [{ ...sbDds.consumers[0], major_version: 1 }] }],
        }),
      ).toBe(false);
      // No `socket` protocol variant on ServiceBinding
      expect(communication({ service_bindings: [{ ...sbSomeip, protocol: "socket" }] })).toBe(false);
      expect(
        validators["networks.schema.json"]({
          networks: [{ id: "net-eth", name: "Eth", technology: "ethernet", ethernet: { vlans: [{ id: 10, name: "ADAS", subnet: "10.10.0.0/24" }] } }],
        }),
      ).toBe(true);
      expect(validators["arction.schema.json"]({ schema_version: 2, rules: { udp_fragmentation: "error" } })).toBe(true);
      const manifest = validators["arction.schema.json"];
      expect(manifest({ schema_version: 1, rules: { unpacked_interface: "off" } })).toBe(false);
      expect(manifest({ schema_version: 1, budgets: { reprogramming: {} } })).toBe(false);
      expect(manifest({ schema_version: 1, rules: { unowned_element: "off" } })).toBe(true);
      for (const invalid of [{...lin, frame_id: 64}, {...lin, can_id: 5}, {...can, length_bytes: 9}, {...can, fd: false}]) {
        expect(communication({frames: [invalid]})).toBe(false);
      }
      expect(communication({schedule_tables: [{...table, slots: []}]})).toBe(false);

      // Every YAML file in minimal-project passes strict Draft-07 validation
      const validated = validateProjectWithSchemas(fixtureRoot, validators);
      expect(validated).toBe(7);

      // Reject unit-string violations per ADR 0008 and schema constraints
      expect(
        validators["networks.schema.json"]({
          networks: [{ id: "net-bad", name: "Bad", max_bandwidth_mbps: "1 Gbps" }],
        }),
      ).toBe(false);

      expect(
        validators["nodes.schema.json"]({
          nodes: [
            {
              id: "node-bad",
              name: "Bad",
              kind: "ecu",
              power_draw: { normal: { power_w: "45 W" } },
            },
          ],
        }),
      ).toBe(false);

      // Reject PowerDraw specifying both power_w and current_a
      expect(
        validators["nodes.schema.json"]({
          nodes: [
            {
              id: "node-both",
              name: "Both",
              kind: "ecu",
              power_draw: { normal: { power_w: 12.0, current_a: 1.0 } },
            },
          ],
        }),
      ).toBe(false);

      // Reject unknown fields and unsupported schema_version
      expect(validators["arction.schema.json"]({ schema_version: 2 })).toBe(true);
      expect(validators["arction.schema.json"]({ schema_version: 3 })).toBe(false);
      expect(validators["arction.schema.json"]({ schema_version: 1, unexpected: true })).toBe(
        false,
      );

      // Reject Link missing both to_node and network
      expect(
        validators["networks.schema.json"]({
          links: [{ id: "link-dangling", name: "Dangling", from_node: "node-a" }],
        }),
      ).toBe(false);

      // Reject invalid slug IDs, negative compute demands, overhead_factor < 1.0, empty route path, and whitespace in github_team
      expect(
        validators["logical.schema.json"]({
          functions: [
            { id: "Invalid_Slug!", name: "Bad Slug", compute_demand: { cpu_cores: -1 } },
          ],
        }),
      ).toBe(false);

      expect(
        validators["logical.schema.json"]({
          interfaces: [
            {
              id: "if-bad-overhead",
              name: "Bad Overhead",
              kind: "signal",
              payload_bytes: 64,
              rate_hz: 100,
              overhead_factor: 0.5,
            },
          ],
        }),
      ).toBe(false);

      expect(
        validators["allocations.schema.json"]({
          interface_routes: [{ id: "route-empty", interface: "if-a", path: [] }],
        }),
      ).toBe(false);

      // Node.diagnostics and DiagnosticRoute Draft-07 rules (Issue 09 scope)
      expect(
        validators["nodes.schema.json"]({
          nodes: [
            {
              id: "node-tester",
              name: "OBD-II Tester",
              kind: "ecu",
              diagnostics: {
                role: "tester",
                doip: { logical_address: 0x0e00, routing_activation: ["default"] },
                uds: { services: ["0x10", "0x22"], sessions: ["default", "extended"] },
              },
            },
            {
              id: "node-radar",
              name: "Radar",
              kind: "sensor",
              diagnostics: {
                role: "node",
                cantp: {
                  physical_request_id: 0x710,
                  functional_request_id: 0x7df,
                  response_id: 0x718,
                },
                uds: { security_levels: ["level_1"] },
              },
            },
          ],
        }),
      ).toBe(true);

      // Non-ecu tester must be rejected by nodes.schema.json
      expect(
        validators["nodes.schema.json"]({
          nodes: [
            {
              id: "node-bad-tester",
              name: "Bad Sensor Tester",
              kind: "sensor",
              diagnostics: { role: "tester" },
            },
          ],
        }),
      ).toBe(false);

      // Non-tester Node declaring cantp must include both physical_request_id and response_id,
      // while a tester Node may declare a single CAN-TP ID (e.g., functional_request_id).
      expect(
        validators["nodes.schema.json"]({
          nodes: [
            {
              id: "node-cantp-missing-resp",
              name: "Missing Resp",
              kind: "ecu",
              diagnostics: {
                role: "node",
                cantp: { physical_request_id: 0x710 },
              },
            },
          ],
        }),
      ).toBe(false);
      expect(
        validators["nodes.schema.json"]({
          nodes: [
            {
              id: "node-cantp-missing-phys",
              name: "Missing Phys",
              kind: "ecu",
              diagnostics: {
                role: "edge",
                cantp: { response_id: 0x718 },
              },
            },
          ],
        }),
      ).toBe(false);
      expect(
        validators["nodes.schema.json"]({
          nodes: [
            {
              id: "node-cantp-tester",
              name: "CAN Tester",
              kind: "ecu",
              diagnostics: {
                role: "tester",
                cantp: { functional_request_id: 0x7df },
              },
            },
          ],
        }),
      ).toBe(true);

      // Issue 10 reprogramming is valid on non-tester Nodes, while ECU-internal DID/DTC fields remain rejected
      expect(
        validators["nodes.schema.json"]({
          nodes: [
            {
              id: "node-reprog",
              name: "Reprog",
              kind: "ecu",
              diagnostics: {
                role: "node",
                reprogramming: { image_mb: 10, max_time_min: 5 },
              },
            },
          ],
        }),
      ).toBe(true);
      expect(
        validators["nodes.schema.json"]({
          nodes: [
            {
              id: "node-did-bad",
              name: "Bad DID",
              kind: "ecu",
              diagnostics: {
                role: "node",
                uds: { services: ["0x22"], dids: ["0xF190"] },
              },
            },
          ],
        }),
      ).toBe(false);

      expect(
        validators["allocations.schema.json"]({
          diagnostic_routes: [
            {
              id: "droute-radar",
              tester: "node-tester",
              target: "node-radar",
              path: ["link-a", "net-can"],
            },
          ],
        }),
      ).toBe(true);

      expect(
        validators["allocations.schema.json"]({
          diagnostic_routes: [
            {
              id: "droute-empty",
              tester: "node-tester",
              target: "node-radar",
              path: [],
            },
          ],
        }),
      ).toBe(false);

      expect(
        validators["teams.schema.json"]({
          teams: [{ id: "team-ws", name: "WS", github_team: "@org/has space" }],
        }),
      ).toBe(false);

      // Reject whitespace-only name, Link.to_port without to_node, malformed github_team, and mixed signal/service fields
      expect(
        validators["teams.schema.json"]({
          teams: [{ id: "team-blank", name: "   ", github_team: "@org/ok" }],
        }),
      ).toBe(false);

      for (const badHandle of ["@", "@org/", "@org//team", "/team", "user@localhost"]) {
        expect(
          validators["teams.schema.json"]({
            teams: [{ id: "team-bad", name: "Bad", github_team: badHandle }],
          }),
          `expected github_team '${badHandle}' to fail schema`,
        ).toBe(false);
      }

      expect(
        validators["networks.schema.json"]({
          links: [
            {
              id: "link-bad-toport",
              name: "Bad To Port",
              from_node: "node-a",
              to_port: "p1",
              network: "net-can",
            },
          ],
        }),
      ).toBe(false);

      expect(
        validators["logical.schema.json"]({
          interfaces: [
            {
              id: "if-sig-mixed",
              name: "Mixed Signal",
              kind: "signal",
              bandwidth_mbps: 5.0,
              payload_bytes: 64,
              rate_hz: 100,
            },
          ],
        }),
      ).toBe(false);

      expect(
        validators["logical.schema.json"]({
          interfaces: [
            {
              id: "if-sig-avg",
              name: "Signal Avg",
              kind: "signal",
              avg_mbps: 2.0,
            },
          ],
        }),
      ).toBe(false);

      expect(
        validators["logical.schema.json"]({
          interfaces: [
            {
              id: "if-svc-mixed",
              name: "Mixed Service",
              kind: "service",
              avg_mbps: 10.0,
              payload_bytes: 64,
              rate_hz: 100,
            },
          ],
        }),
      ).toBe(false);

      expect(
        validators["logical.schema.json"]({
          interfaces: [
            {
              id: "if-svc-bw-and-avg",
              name: "Service BW + Avg",
              kind: "service",
              avg_mbps: 10.0,
              bandwidth_mbps: 12.0,
            },
          ],
        }),
      ).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("keeps model.rs and exported JSON Schemas in sync across all supported fields", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arction-drift-e2e-"));
    try {
      const schemasDir = path.join(tmpDir, "schemas");
      const projectDir = path.join(tmpDir, "full-fields-project");
      execFileSync(bin, ["export-schema", "--out-dir", schemasDir], {
        cwd: workspaceRoot,
        encoding: "utf-8",
      });

      writeProjectFile(
        projectDir,
        "arction.yaml",
        `schema_version: 1
project:
  id: full-coverage
  name: Full Field Coverage Project
  description: Exercises every model field across both Rust serde and JSON Schema.
paths:
  teams: "teams.yaml"
  logical:
    - "logical/**/*.yaml"
  nodes: "physical/nodes/**/*.yaml"
  networks: "physical/networks/**/*.yaml"
  power: "physical/power/**/*.yaml"
  allocations: "allocations/**/*.yaml"
power_modes:
  - sleep
  - normal
budgets:
  network:
    warning_pct: 70.0
    error_pct: 85.0
  power:
    warning_pct: 80.0
    error_pct: 95.0
    modes:
      sleep:
        warning_pct: 75.0
        error_pct: 90.0
  compute:
    warning_pct: 80.0
    error_pct: 95.0
rules:
  unowned_element: error
  unallocated_function: warning
  interface_no_consumers: off
`,
      );
      writeProjectFile(
        projectDir,
        "teams.yaml",
        `teams:
  - id: team-core
    name: Core Team
    github_team: "@org/core"
    email: core@example.invalid
    description: Core E/E team
domains:
  - id: domain-core
    name: Core Domain
    default_owner: team-core
    description: Core vehicle domain
`,
      );
      writeProjectFile(
        projectDir,
        "logical/core.yaml",
        `functions:
  - id: fn-prod
    name: Producer Function
    domain: domain-core
    owner: team-core
    compute_demand:
      cpu_cores: 1.0
      ram_mb: 128.0
      flash_mb: 64.0
      npu_tops: 2.0
    description: Producer
  - id: fn-cons
    name: Consumer Function
    domain: domain-core
    compute_demand:
      cpu_cores: 1.0
      ram_mb: 64.0
      flash_mb: 32.0
interfaces:
  - id: if-sig
    name: Periodic Signal
    kind: signal
    producer: fn-prod
    consumers:
      - fn-cons
    domain: domain-core
    owner: team-core
    payload_bytes: 64
    rate_hz: 100.0
    overhead_factor: 1.2
    description: Signal contract
  - id: if-sig-bw
    name: Explicit Bandwidth Signal
    kind: signal
    producer: fn-prod
    consumers:
      - fn-cons
    domain: domain-core
    bandwidth_mbps: 0.5
  - id: if-svc
    name: Service Stream
    kind: service
    producer: fn-prod
    consumers:
      - fn-cons
    domain: domain-core
    avg_mbps: 10.0
    peak_mbps: 20.0
    description: Service contract
`,
      );
      writeProjectFile(
        projectDir,
        "physical/nodes/nodes.yaml",
        `nodes:
  - id: node-a
    name: Central Node
    kind: ecu
    domain: domain-core
    owner: team-core
    voltage_v: 12.0
    power_draw:
      sleep:
        current_a: 0.01
      normal:
        power_w: 24.0
    compute_capacity:
      cpu_cores: 8.0
      ram_mb: 1024.0
      flash_mb: 512.0
      npu_tops: 16.0
    partitions:
      - id: part-a
        name: Partition A
        compute_capacity:
          cpu_cores: 4.0
          ram_mb: 512.0
          flash_mb: 256.0
          npu_tops: 8.0
        description: Partition description
    description: Central node description
  - id: node-b
    name: Zone Node
    kind: ecu
    domain: domain-core
    voltage_v: 12.0
    power_draw:
      sleep:
        current_a: 0.01
      normal:
        power_w: 12.0
    compute_capacity:
      cpu_cores: 4.0
      ram_mb: 256.0
      flash_mb: 128.0
`,
      );
      writeProjectFile(
        projectDir,
        "physical/networks/nets.yaml",
        `networks:
  - id: net-eth
    name: Ethernet
    technology: ethernet
    max_bandwidth_mbps: 1000.0
    domain: domain-core
    owner: team-core
    description: Backbone network
links:
  - id: link-a-b
    name: Direct Link
    from_node: node-a
    to_node: node-b
    network: net-eth
    max_bandwidth_mbps: 1000.0
    domain: domain-core
    owner: team-core
    description: Point-to-point link
`,
      );
      writeProjectFile(
        projectDir,
        "physical/power/power.yaml",
        `power_rails:
  - id: rail-12v
    name: 12V Rail
    voltage_v: 12.0
    max_current_a: 100.0
    max_power_w: 1200.0
    mode_limits:
      sleep:
        max_current_a: 0.5
        max_power_w: 6.0
    domain: domain-core
    owner: team-core
    description: Main rail
power_channels:
  - id: ch-a
    name: Channel A
    source: rail-12v
    targets:
      - node-a
    voltage_v: 12.0
    max_current_a: 20.0
    max_power_w: 240.0
    mode_limits:
      sleep:
        max_current_a: 0.1
        max_power_w: 1.2
    efficiency: 0.95
    share_ratio: 1.0
    domain: domain-core
    owner: team-core
    description: Supply A
  - id: ch-b
    name: Channel B
    source: rail-12v
    targets:
      - node-b
    max_current_a: 20.0
    domain: domain-core
`,
      );
      writeProjectFile(
        projectDir,
        "allocations/alloc.yaml",
        `function_allocations:
  - id: alloc-prod
    function: fn-prod
    node: node-a
    partition: part-a
    domain: domain-core
    owner: team-core
  - id: alloc-cons
    function: fn-cons
    node: node-b
    domain: domain-core
interface_routes:
  - id: route-svc
    interface: if-svc
    path:
      - link-a-b
    domain: domain-core
    owner: team-core
`,
      );

      // Must pass BOTH ajv strict Draft-07 schema validation AND arction-cli check with 0 errors/warnings
      const validators = loadValidators(schemasDir);
      expect(validateProjectWithSchemas(projectDir, validators)).toBe(7);

      const checkOut = execFileSync(bin, ["check", projectDir, "--format", "json"], {
        cwd: workspaceRoot,
        encoding: "utf-8",
      });
      const report = JSON.parse(checkOut) as {
        status: string;
        summary: { errors: number; warnings: number };
      };
      expect(report.status).toBe("ok");
      expect(report.summary.errors).toBe(0);
      expect(report.summary.warnings).toBe(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("generates and checks .github/CODEOWNERS on an Architecture Project", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arction-codeowners-e2e-"));
    try {
      const projectCopy = path.join(tmpDir, "project");
      fs.cpSync(fixtureRoot, projectCopy, { recursive: true });

      execFileSync(bin, ["sync-codeowners", projectCopy], {
        cwd: workspaceRoot,
        encoding: "utf-8",
      });

      const checkOk = spawnSync(bin, ["sync-codeowners", projectCopy, "--check"], {
        cwd: workspaceRoot,
        encoding: "utf-8",
      });
      expect(checkOk.status).toBe(0);

      const codeownersPath = path.join(projectCopy, ".github/CODEOWNERS");
      const original = fs.readFileSync(codeownersPath, "utf-8");
      expect(original).toContain("/logical/adas.yaml @auto-ee-arch/adas");
      expect(original).toContain("/physical/nodes/compute.yaml @auto-ee-arch/platform");

      // Corrupt CODEOWNERS and verify --check fails with a diff
      fs.writeFileSync(codeownersPath, "# stale\n");
      const checkStale = spawnSync(bin, ["sync-codeowners", projectCopy, "--check"], {
        cwd: workspaceRoot,
        encoding: "utf-8",
      });
      expect(checkStale.status).not.toBe(0);
      expect(checkStale.stderr).toContain("+/logical/adas.yaml @auto-ee-arch/adas");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("accepts v2 TSN declarations and rejects invalid queue indices", () => {
    const validators = loadValidators(path.join(zonalVehicle, ".arction/schemas"));
    const node = (queue: number) => ({nodes: [{id:"node-a", name:"A", kind:"ecu", ports:[
      {id:"eth0", technology:"ethernet", ethernet:{gptp_role:"slave", tsn:{
        qbv:{cycle_us:1000, gates:[{queue, open_us:0, close_us:300}]},
        cbs:[{queue:2, idle_slope_pct:10}],
      }}},
    ]}]});
    expect(validators["nodes.schema.json"](node(6))).toBe(true);
    expect(validators["nodes.schema.json"](node(8))).toBe(false);
    expect(validators["networks.schema.json"]({networks:[{id:"net-a",name:"A",technology:"ethernet",
      ethernet:{gptp:{domain:1,grandmaster_node:"node-a"}}}]})).toBe(true);
    expect(validators["logical.schema.json"]({interfaces:[{id:"if-a",name:"A",kind:"signal",
      tsn_stream:{stream_id:"camera",traffic_class:6}}]})).toBe(true);
    expect(validators["allocations.schema.json"]({interface_routes:[{id:"route-a",interface:"if-a",
      path:["link-a"], redundant_paths:[["link-b"]], shared_points:["node-a"]}]})).toBe(true);
  });

  it("validates v2 zonal vehicle packing and exported schemas", () => {
    const project = zonalVehicle;
    const dir = path.join(project, ".arction/schemas");
    execFileSync(bin, ["export-schema", "--out-dir", dir, "--check"]);
    validateProjectWithSchemas(project, loadValidators(dir));
    execFileSync(bin, ["sync-codeowners", project, "--check"]);
    const manifest = parseYaml(fs.readFileSync(path.join(project, "arction.yaml"), "utf8"));
    expect(manifest).toMatchObject({ schema_version: 2, project: { id: "zonal-vehicle" } });
  });

  it("validates the v1 zonal vehicle against check, exported schema snapshots and CODEOWNERS", () => {
    const candidate = createV1Vehicle();
    const manifest = parseYaml(fs.readFileSync(path.join(candidate, "arction.yaml"), "utf8"));
    expect(manifest.schema_version).toBe(1);

    const schemasDir = path.join(candidate, ".arction/schemas");
    const schemaCheck = spawnSync(bin, ["export-schema", "--out-dir", schemasDir, "--check"], {
      cwd: workspaceRoot,
      encoding: "utf-8",
    });
    expect(schemaCheck.status, schemaCheck.stderr).toBe(0);

    const validators = loadValidators(schemasDir);
    const validated = validateProjectWithSchemas(candidate, validators);
    expect(validated).toBeGreaterThanOrEqual(20);

    const checkOut = execFileSync(bin, ["check", candidate, "--format", "json"], {
      cwd: workspaceRoot,
      encoding: "utf-8",
    });
    const report = JSON.parse(checkOut) as {
      status: string;
      summary: { errors: number; warnings: number };
      problems: Array<{ code: string; severity: string; entity_id?: string }>;
    };
    expect(report.status).toBe("warning");
    expect(report.summary.errors).toBe(0);
    expect(report.summary.warnings).toBe(2);
    expect(report.problems.map((d) => `${d.code}:${d.entity_id ?? ""}`).sort()).toEqual([
      "compute_partition_budget_warning:part-adas-soc",
      "network_budget_warning:net-canfd-front",
    ]);

    const syncCheck = spawnSync(bin, ["sync-codeowners", candidate, "--check"], {
      cwd: workspaceRoot,
      encoding: "utf-8",
    });
    expect(syncCheck.status).toBe(0);
  });

  it("strictly validates Node.diagnostics.reprogramming and manifest budgets.reprogramming via AJV Draft-07", () => {
    const schemasDir = path.join(zonalVehicle, ".arction/schemas");
    const validators = loadValidators(schemasDir);

    // Valid manifest budgets.reprogramming
    expect(
      validators["arction.schema.json"]({
        schema_version: 2,
        budgets: {
          reprogramming: { efficiency: 0.5, warning_pct: 80, error_pct: 100 },
        },
        rules: {
          reprogramming_budget_warning: "warning",
          reprogramming_budget_exceeded: "error",
        },
      }),
    ).toBe(true);

    // Invalid efficiency (0 and > 1) rejected
    expect(
      validators["arction.schema.json"]({
        schema_version: 2,
        budgets: { reprogramming: { efficiency: 0 } },
      }),
    ).toBe(false);
    expect(
      validators["arction.schema.json"]({
        schema_version: 2,
        budgets: { reprogramming: { efficiency: 1.2 } },
      }),
    ).toBe(false);

    // Valid target Node with reprogramming accepted
    expect(
      validators["nodes.schema.json"]({
        nodes: [
          {
            id: "node-ecu-target",
            name: "Target ECU",
            kind: "ecu",
            diagnostics: {
              role: "node",
              reprogramming: { image_mb: 32, max_time_min: 2.5 },
            },
          },
        ],
      }),
    ).toBe(true);

    // Tester Node declaring reprogramming rejected by allOf if/then
    expect(
      validators["nodes.schema.json"]({
        nodes: [
          {
            id: "node-tester",
            name: "OBD-II Tester",
            kind: "ecu",
            diagnostics: {
              role: "tester",
              reprogramming: { image_mb: 32, max_time_min: 2.5 },
            },
          },
        ],
      }),
    ).toBe(false);

    // Non-positive image_mb rejected
    expect(
      validators["nodes.schema.json"]({
        nodes: [
          {
            id: "node-ecu-bad",
            name: "Bad ECU",
            kind: "ecu",
            diagnostics: {
              role: "node",
              reprogramming: { image_mb: 0, max_time_min: 2.5 },
            },
          },
        ],
      }),
    ).toBe(false);
  });

  it("enforces cross-component CAN-FD DLC contract, u32 schema upper bounds, and Frame/ScheduleTable owner overrides (S5, S7, F9)", async () => {
    const { CAN_CLASSIC_MAX_LENGTH_BYTES, CAN_FD_DLC_LENGTHS } = await import(
      "../../packages/ui/src/busProtocol"
    );
    const schemasDir = path.join(zonalVehicle, ".arction/schemas");
    const commSchema = JSON.parse(
      fs.readFileSync(path.join(schemasDir, "communication.schema.json"), "utf-8"),
    );
    const validators = loadValidators(schemasDir);

    // S7: Frontend CAN_FD_DLC_LENGTHS and CAN_CLASSIC_MAX_LENGTH_BYTES match Core JSON Schema exactly
    expect(commSchema.definitions.CanFrame.properties.length_bytes.enum).toEqual([
      ...CAN_FD_DLC_LENGTHS,
    ]);
    const classicRule = commSchema.definitions.CanFrame.allOf.find(
      (r: { if?: { properties?: { fd?: { const?: boolean } } } }) =>
        r.if?.properties?.fd?.const === false,
    );
    expect(classicRule.then.properties.length_bytes.maximum).toBe(CAN_CLASSIC_MAX_LENGTH_BYTES);

    // S5: SOME/IP SD ttl_s and DDS depth enforce u32 max (4294967295 accepted, 4294967296 rejected)
    const makeSomeIp = (ttl_s: number) => ({
      service_bindings: [
        {
          id: "sb-ttl",
          name: "TTL Test",
          interface: "if-svc",
          protocol: "someip",
          provider: { node: "node-a", ip: "10.0.0.1", l4_port: 30500, l4_protocol: "udp" },
          consumers: [{ node: "node-b", ip: "10.0.0.2", l4_port: "dynamic", l4_protocol: "udp" }],
          someip: {
            service_id: 1,
            instance_id: 1,
            major_version: 1,
            minor_version: 0,
            transport: "udp",
            sd: { ttl_s },
          },
        },
      ],
    });
    expect(validators["communication.schema.json"](makeSomeIp(4294967295))).toBe(true);
    expect(validators["communication.schema.json"](makeSomeIp(4294967296))).toBe(false);

    const makeDds = (depth: number) => ({
      service_bindings: [
        {
          id: "sb-depth",
          name: "Depth Test",
          interface: "if-svc",
          protocol: "dds",
          provider: { node: "node-a", ip: "10.0.0.1", l4_port: 7400, l4_protocol: "udp" },
          consumers: [{ node: "node-b", ip: "10.0.0.2", l4_port: "dynamic", l4_protocol: "udp" }],
          dds: {
            domain_id: 0,
            topics: [
              {
                name: "Topic/A",
                type_name: "MsgA",
                qos: {
                  reliability: "reliable",
                  durability: "volatile",
                  history: "keep_last",
                  depth,
                },
              },
            ],
          },
        },
      ],
    });
    expect(validators["communication.schema.json"](makeDds(4294967295))).toBe(true);
    expect(validators["communication.schema.json"](makeDds(4294967296))).toBe(false);

    // F9: CanFrame, LinFrame, and ScheduleTable accept explicit owner SlugId
    expect(
      validators["communication.schema.json"]({
        frames: [
          {
            id: "frame-can-owned",
            name: "Owned CAN",
            network: "net-can",
            pdu: "pdu-a",
            length_bytes: 8,
            can_id: 256,
            id_format: "standard",
            fd: true,
            brs: true,
            send_type: "cyclic",
            cycle_ms: 20,
            transmitter: "node-a",
            owner: "team-adas",
          },
          {
            id: "frame-lin-owned",
            name: "Owned LIN",
            network: "net-lin",
            pdu: "pdu-b",
            length_bytes: 4,
            frame_id: 10,
            publisher: "node-a",
            owner: "team-body",
          },
        ],
        schedule_tables: [
          {
            id: "sched-owned",
            name: "Owned Schedule",
            network: "net-lin",
            owner: "team-body",
            slots: [{ frame: "frame-lin-owned", delay_ms: 10 }],
          },
        ],
      }),
    ).toBe(true);
  });
});
