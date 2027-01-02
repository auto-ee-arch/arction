import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { ArctionShell, parseCidr, parseIp } from "../src/index";
import { createFixtureBundle } from "./fixtureModel";

afterEach(cleanup);

const source = {
  source_file: "communication/body.yaml",
  source_span: { start_line: 20, end_line: 30 },
  resolved_owner: "team-platform",
};

function vehicle() {
  const bundle = createFixtureBundle();
  bundle.schema_version = 2;
  const m = bundle.model;
  m.interfaces = [
    {
      id: "travel",
      name: "Travel",
      kind: "signal",
      producer: "fn-perception",
      consumers: ["fn-planning"],
      source_file: "logical/body.yaml",
      data_elements: [
        {
          id: "target",
          name: "Target travel",
          type: "uint",
          length_bits: 10,
          factor: 0.1,
          min: 0,
          max: 100,
          unit: "%",
        },
      ],
    },
  ];
  m.pdus = [
    {
      ...source,
      id: "data",
      name: "Request",
      length_kind: "fixed",
      length_bytes: 2,
      mappings: [{ element: "target", start_bit: 3, byte_order: "little_endian" }],
    },
  ];
  m.frames = [
    {
      ...source,
      id: "tx",
      name: "Travel request",
      network: "net-canfd-front",
      pdu: "data",
      length_bytes: 2,
      can_id: 257,
      id_format: "standard",
      fd: true,
      brs: true,
      transmitter: "node-ccu",
      cycle_ms: 20,
      send_type: "cyclic",
    },
  ];
  return bundle;
}

it("browses CAN-FD bit layout and receiver, filters by bus ownership and opens the source in the read-only Inspector", () => {
  render(<ArctionShell mode="readonly" model={vehicle()} />);
  fireEvent.click(screen.getByRole("tab", { name: "Communication Matrix" }));
  expect(screen.getByRole("tab", { name: "CAN/CAN-FD" }).getAttribute("aria-selected")).toBe("true");
  const row = screen.getByRole("row", { name: /0x101/ });
  for (const text of [
    "Target travel",
    "3",
    "10",
    "little_endian",
    "0.1",
    "100",
    "fn-planning",
    "node-ccu",
    "20 ms",
    "cyclic",
    "BRS",
  ]) {
    expect(row.textContent).toContain(text);
  }
  fireEvent.click(row);
  expect(screen.getByTestId("entity-inspector").textContent).toContain("communication/body.yaml:20");
  for (const [label, value] of [
    ["Domain Filter", "domain-adas"],
    ["Team Filter", "team-adas"],
  ]) {
    const filter = screen.getByLabelText(label);
    fireEvent.change(filter, { target: { value } });
    expect(screen.queryByRole("row", { name: /0x101/ })).toBeNull();
    fireEvent.change(filter, { target: { value: "" } });
  }
  expect(
    within(screen.getByTestId("entity-inspector")).queryByRole("button", { name: /save|edit|delete/i }),
  ).toBeNull();
});

it("filters LIN frames and ordered slots together and selects their ScheduleTable without edit controls", () => {
  const bundle = vehicle();
  const m = bundle.model;
  for (const id of ["rear", "front"]) {
    m.networks.push({ ...source, id, name: id, technology: "lin", domain: "domain-platform" });
    m.frames?.push({
      ...source,
      id: "rx-" + id,
      name: "Request " + id,
      network: id,
      pdu: "data",
      length_bytes: 2,
      frame_id: 16,
      publisher: "node-ccu",
    });
  }
  m.schedule_tables = [
    {
      ...source,
      id: "cycle",
      name: "Rear loop",
      network: "rear",
      slots: [{ frame: "rx-rear", delay_ms: 20.126 }],
    },
  ];
  render(<ArctionShell mode="readonly" model={bundle} initialView="matrix" />);
  fireEvent.click(screen.getByRole("tab", { name: "LIN" }));
  const filter = screen.getByLabelText("Matrix Network");
  fireEvent.change(filter, { target: { value: "front" } });
  expect(screen.queryByRole("row", { name: /Rear loop/ })).toBeNull();
  fireEvent.change(filter, { target: { value: "rear" } });
  expect(screen.queryByRole("row", { name: /Request front/ })).toBeNull();
  expect(screen.getByRole("row", { name: /Request rear/ }).textContent).toContain("node-ccu");
  const loop = screen.getByRole("row", { name: /Rear loop/ });
  expect(within(loop).getAllByRole("cell")[2].textContent).toBe("20.13 ms");
  fireEvent.click(loop);
  expect(screen.getByTestId("entity-inspector").textContent).toContain("ScheduleTable");
  expect(screen.queryByRole("button", { name: /add |delete|save /i })).toBeNull();
  fireEvent.click(screen.getByRole("tab", { name: "CAN/CAN-FD" }));
  expect(screen.getByRole("row", { name: /0x101/ })).toBeTruthy();
});

it("shows the gateway on this bus separately from end-to-end consumers", () => {
  const bundle = vehicle();
  bundle.model.links.push({
    ...source, id: "tap", name: "Gateway tap", from_node: "node-bridge", network: "net-canfd-front",
  });
  bundle.budgets.network.routes.travel = {
    interface_id: "travel", avg_mbps: 0.001, peak_mbps: 0.001, kind: "inferred",
    traversed_networks: ["net-canfd-front", "rear"], traversed_links: ["tap", "rear-tap"],
  };
  render(<ArctionShell mode="readonly" model={bundle} initialView="matrix" />);
  const row = screen.getByRole("row", { name: /0x101/ });
  expect(within(row).getByRole("cell", { name: "node-bridge" })).toBeTruthy();
  expect(row.textContent).toContain("fn-planning");
});

it("jumps to highlighted YAML lines in readonly Pages mode when clicking a Matrix row or Inspector source link", () => {
  const bundle = vehicle();
  const yamlLines = Array.from({ length: 32 }, (_, i) =>
    i + 1 === 20 ? "  - id: tx" : i + 1 === 21 ? "    can_id: 0x101" : `# line ${i + 1}`,
  ).join("\n");
  bundle.source_files = { "communication/body.yaml": yamlLines };

  render(<ArctionShell mode="readonly" model={bundle} initialView="matrix" />);
  fireEvent.click(screen.getByRole("row", { name: /0x101/ }));

  const yamlPane = screen.getByTestId("readonly-yaml-pane");
  expect(yamlPane.textContent).toContain("communication/body.yaml");
  expect(yamlPane.textContent).toContain("- id: tx");
  expect(yamlPane.textContent).toContain("can_id: 0x101");
  expect(
    yamlPane.querySelector('[data-line="20"]')?.getAttribute("data-highlighted"),
  ).toBe("true");
  expect(
    yamlPane.querySelector('[data-line="19"]')?.getAttribute("data-highlighted"),
  ).toBeNull();
  expect(within(yamlPane).queryByRole("button", { name: /save|edit|delete/i })).toBeNull();

  // Closing the pane and clicking the Inspector's "View in YAML" button reopens it.
  fireEvent.click(within(yamlPane).getByRole("button", { name: /close yaml/i }));
  expect(screen.queryByTestId("readonly-yaml-pane")).toBeNull();
  fireEvent.click(
    within(screen.getByTestId("entity-inspector")).getByRole("button", {
      name: /view in yaml/i,
    }),
  );
  expect(screen.getByTestId("readonly-yaml-pane")).toBeTruthy();
});

it("renders the Socket (UDP/TCP) tab with dynamic, multicast, TCP metadata, filters, zero segment columns, and budget fragmentation warning", () => {
  const bundle = vehicle();
  const m = bundle.model;
  m.networks.push({
    ...source,
    id: "net-eth-2",
    name: "Secondary Ethernet",
    technology: "ethernet",
    domain: "domain-adas",
    ethernet: { vlans: [{ id: 30, name: "Diag", subnet: "10.30.0.0/24" }], queues: [] },
  });
  const backbone = m.networks.find((n) => n.id === "net-eth-backbone")!;
  backbone.ethernet = {
    vlans: [{ id: 10, name: "ADAS", subnet: "10.10.0.0/24" }],
    queues: [{ id: 6, name: "Camera", vlan_id: 10 }],
  };
  m.interfaces.push({
    id: "if-cam",
    name: "Camera Stream",
    kind: "signal",
    producer: "fn-perception",
    consumers: ["fn-planning"],
    domain: "domain-adas",
    avg_mbps: 320,
    peak_mbps: 450,
    source_file: "logical/adas.yaml",
  });
  m.pdus?.push({
    ...source,
    id: "pdu-cam",
    name: "Camera Video",
    domain: "domain-adas",
    length_kind: "variable",
    max_length_bytes: 2097152,
    mappings: [{ interface: "if-cam", start_bit: 0, byte_order: "big_endian" }],
  });
  m.socket_connections = [
    {
      ...source,
      id: "sock-cam-mcast",
      name: "Camera Multicast UDP",
      protocol: "udp",
      network: "net-eth-backbone",
      vlan_id: 10,
      priority: 6,
      pdus: ["pdu-cam"],
      provider: { node: "node-ccu", ip: "10.10.0.10", l4_port: "dynamic" },
      consumers: [{ node: "node-zcu-front", ip: "239.10.0.1", l4_port: 5000 }],
      source_file: "communication/sockets.yaml",
      source_span: { start_line: 3, end_line: 12 },
      resolved_owner: "team-platform",
    },
    {
      ...source,
      id: "sock-ctrl-tcp",
      name: "Control TCP",
      protocol: "tcp",
      network: "net-eth-2",
      vlan_id: 30,
      pdus: ["data"],
      provider: { node: "node-ccu", ip: "10.30.0.10", l4_port: 30500 },
      consumers: [{ node: "node-zcu-front", ip: "10.30.0.20", l4_port: "dynamic" }],
      tcp: { role: "server", connection: "persistent", overhead_factor: 1.15 },
      source_file: "communication/sockets.yaml",
      source_span: { start_line: 14, end_line: 24 },
      resolved_owner: "team-adas",
    },
  ];
  bundle.problems.push({
    code: "udp_fragmentation",
    severity: "warning",
    message: "SocketConnection 'sock-cam-mcast' UDP PDU exceeds 1500 B MTU",
    entity_id: "sock-cam-mcast",
    file: "communication/sockets.yaml",
    line: 3,
  });
  bundle.summary.warnings += 1;
  bundle.source_files = {
    "communication/sockets.yaml": Array.from({ length: 25 }, (_, i) =>
      i + 1 === 3 ? "  - id: sock-cam-mcast" : `# line ${i + 1}`,
    ).join("\n"),
  };

  render(<ArctionShell mode="readonly" model={bundle} initialView="matrix" />);
  // Clicking a SocketConnection Problem in Budget Dashboard auto-switches to the Socket (UDP/TCP) tab.
  const problemBtn = within(screen.getByTestId("problems-section")).getByRole("button", {
    name: /udp_fragmentation/i,
  });
  fireEvent.click(problemBtn);
  expect(screen.getByRole("tab", { name: "Socket (UDP/TCP)" }).getAttribute("aria-selected")).toBe("true");

  const table = screen.getByRole("table", { name: "SocketConnections" });
  const headers = within(table)
    .getAllByRole("columnheader")
    .map((h) => h.textContent ?? "");
  expect(headers.some((h) => /segment/i.test(h))).toBe(false);

  const udpRow = within(table).getByRole("row", { name: /Camera Multicast UDP/ });
  expect(udpRow.textContent).toContain("UDP");
  expect(udpRow.textContent).toContain("dynamic");
  expect(udpRow.textContent).toContain("multicast");
  expect(udpRow.textContent).toContain("239.10.0.1:5000");
  expect(udpRow.textContent).toContain("10.10.0.0/24");

  const tcpRow = within(table).getByRole("row", { name: /Control TCP/ });
  expect(tcpRow.textContent).toContain("TCP");
  expect(tcpRow.textContent).toContain("server");
  expect(tcpRow.textContent).toContain("persistent");
  expect(tcpRow.textContent).toContain("1.15");

  // Network, Domain, and Team filters narrow SocketConnection rows
  const netFilter = screen.getByLabelText("Matrix Network");
  fireEvent.change(netFilter, { target: { value: "net-eth-2" } });
  expect(within(table).queryByRole("row", { name: /Camera Multicast UDP/ })).toBeNull();
  expect(within(table).getByRole("row", { name: /Control TCP/ })).toBeTruthy();
  fireEvent.change(netFilter, { target: { value: "" } });

  const domainFilter = screen.getByLabelText("Domain Filter");
  fireEvent.change(domainFilter, { target: { value: "domain-adas" } });
  expect(within(table).queryByRole("row", { name: /Camera Multicast UDP/ })).toBeNull();
  expect(within(table).getByRole("row", { name: /Control TCP/ })).toBeTruthy();
  fireEvent.change(domainFilter, { target: { value: "" } });

  const teamFilter = screen.getByLabelText("Team Filter");
  fireEvent.change(teamFilter, { target: { value: "team-platform" } });
  expect(within(table).getByRole("row", { name: /Camera Multicast UDP/ })).toBeTruthy();
  expect(within(table).queryByRole("row", { name: /Control TCP/ })).toBeNull();
  fireEvent.change(teamFilter, { target: { value: "" } });

  // Budget dashboard surfaces udp_fragmentation warning
  expect(screen.getByTestId("problems-section").textContent).toContain("udp_fragmentation");

  // Clicking a socket row opens Inspector and Read-Only YAML pane
  fireEvent.click(within(table).getByRole("row", { name: /Camera Multicast UDP/ }));
  const inspector = screen.getByTestId("entity-inspector");
  expect(inspector.textContent).toContain("SocketConnection");
  expect(inspector.textContent).toContain("communication/sockets.yaml:3");
  expect(within(inspector).queryByRole("button", { name: /save|edit|delete/i })).toBeNull();
  const yamlPane = screen.getByTestId("readonly-yaml-pane");
  expect(yamlPane.textContent).toContain("- id: sock-cam-mcast");
  expect(yamlPane.querySelector('[data-line="3"]')?.getAttribute("data-highlighted")).toBe("true");

  // IPv4-only addressing helper parity with arction-core
  expect(parseIp("10.10.0.10")?.normalized).toBe("10.10.0.10");
  expect(parseIp("fd00::1")).toBeNull();
  expect(parseCidr("fd00::/64")).toBeNull();
});

it("clears a stale Matrix Network filter when selecting a SocketConnection that omits network", () => {
  const bundle = createFixtureBundle();
  bundle.schema_version = 2;
  bundle.model.networks.push(
    {
      id: "net-eth-1",
      name: "Eth 1",
      technology: "automotive_ethernet_1000",
      topology: "switched",
      max_bandwidth_mbps: 1000,
      domain: "domain-platform",
      ethernet: { vlans: [{ id: 10, name: "ADAS", subnet: "10.10.0.0/24" }], queues: [] },
      source_file: "physical/networks.yaml",
      source_span: { start_line: 1, end_line: 4 },
    },
    {
      id: "net-eth-2",
      name: "Eth 2",
      technology: "automotive_ethernet_1000",
      topology: "switched",
      max_bandwidth_mbps: 1000,
      domain: "domain-adas",
      ethernet: { vlans: [{ id: 20, name: "Control", subnet: "10.20.0.0/24" }], queues: [] },
      source_file: "physical/networks.yaml",
      source_span: { start_line: 5, end_line: 8 },
    },
  );
  bundle.model.pdus = [
    {
      id: "pdu-cam",
      name: "Cam PDU",
      length_kind: "fixed",
      length_bytes: 100,
      mappings: [{ interface: "if-objects", start_bit: 0, byte_order: "little_endian" }],
      source_file: "communication/sockets.yaml",
      source_span: { start_line: 1, end_line: 2 },
    },
  ];
  bundle.budgets.network.routes["if-objects"] = {
    interface_id: "if-objects",
    avg_mbps: 1,
    peak_mbps: 1,
    kind: "inferred",
    vlan_id: 10,
    traversed_networks: ["net-eth-1"],
    traversed_links: [],
  };
  bundle.model.socket_connections = [
    {
      id: "sock-no-net",
      name: "Omitted Network UDP",
      protocol: "udp",
      pdus: ["pdu-cam"],
      provider: { node: "node-zcu-front", ip: "10.10.0.20", l4_port: "dynamic" },
      consumers: [{ node: "node-ccu", ip: "10.10.0.10", l4_port: 5000 }],
      source_file: "communication/sockets.yaml",
      source_span: { start_line: 3, end_line: 10 },
      resolved_owner: "team-platform",
    },
  ];
  bundle.problems.push({
    code: "udp_fragmentation",
    severity: "warning",
    message: "SocketConnection 'sock-no-net' fragments",
    entity_id: "sock-no-net",
    file: "communication/sockets.yaml",
    line: 3,
  });
  bundle.summary.warnings += 1;

  render(<ArctionShell mode="readonly" model={bundle} initialView="matrix" />);
  fireEvent.click(screen.getByRole("tab", { name: "Socket (UDP/TCP)" }));
  const table = screen.getByRole("table", { name: "SocketConnections" });
  expect(within(table).getByRole("row", { name: /Omitted Network UDP/ }).textContent).toContain("VLAN 10");

  fireEvent.change(screen.getByLabelText("Matrix Network"), { target: { value: "net-eth-2" } });
  expect(within(table).queryByRole("row", { name: /Omitted Network UDP/ })).toBeNull();

  // Selecting sock-no-net in ElementExplorer keeps CommunicationMatrix mounted and MUST clear the stale net-eth-2 filter
  fireEvent.click(within(screen.getByTestId("search-results")).getByText("Omitted Network UDP"));
  expect((screen.getByLabelText("Matrix Network") as HTMLSelectElement).value).toBe("");
  expect(within(screen.getByRole("table", { name: "SocketConnections" })).getByRole("row", { name: /Omitted Network UDP/ })).toBeTruthy();
});


it("renders SOME/IP and DDS Matrix tabs with filters, QoS/version Problem badges, Inspector, and read-only YAML", () => {
  const bundle = createFixtureBundle();
  bundle.schema_version = 2;
  const m = bundle.model;
  m.networks.push(
    {
      ...source,
      id: "net-eth-backbone",
      name: "Ethernet Backbone",
      technology: "automotive_ethernet_10g",
      topology: "switched",
      max_bandwidth_mbps: 10000,
      domain: "domain-platform",
      ethernet: {
        vlans: [
          { id: 10, name: "ADAS", subnet: "10.10.0.0/24" },
          { id: 20, name: "Cockpit", subnet: "10.20.0.0/24" },
        ],
        queues: [],
      },
    },
    {
      ...source,
      id: "net-eth-aux",
      name: "Ethernet Aux",
      technology: "ethernet",
      topology: "switched",
      max_bandwidth_mbps: 1000,
      domain: "domain-adas",
      ethernet: { vlans: [{ id: 30, name: "Aux", subnet: "10.30.0.0/24" }], queues: [] },
    },
  );
  m.functions.push({
    ...source,
    id: "fn-hmi",
    name: "Cluster HMI",
    domain: "domain-adas",
    resolved_owner: "team-adas",
  });
  m.interfaces.push(
    {
      ...source,
      id: "if-display-svc",
      name: "Display Video Service",
      kind: "service",
      domain: "domain-adas",
      producer: "fn-hmi",
      consumers: ["fn-perception"],
      avg_mbps: 100,
      peak_mbps: 200,
      resolved_owner: "team-adas",
    },
    {
      ...source,
      id: "if-body-svc",
      name: "Body State Service",
      kind: "service",
      domain: "domain-platform",
      producer: "fn-sensor-fusion",
      consumers: ["fn-hmi"],
      avg_mbps: 2.5,
      peak_mbps: 5.0,
      resolved_owner: "team-platform",
    },
  );
  m.service_bindings = [
    {
      ...source,
      id: "sb-display-someip",
      name: "Display Composition SOME/IP",
      interface: "if-display-svc",
      protocol: "someip",
      network: "net-eth-backbone",
      vlan_id: 20,
      provider: { node: "node-ccu", ip: "10.20.0.10", l4_port: 30510, l4_protocol: "udp" },
      consumers: [{ node: "node-zcu-front", ip: "10.20.0.20", l4_port: "dynamic", l4_protocol: "udp", major_version: 2 }],
      someip: {
        service_id: 0x1001,
        instance_id: 1,
        major_version: 1,
        minor_version: 0,
        transport: "udp",
        sd: { multicast_ip: "224.244.224.245", port: 30490, ttl_s: 3 },
        methods: [{ id: 0x0001, name: "SetLayout", kind: "request_response", avg_mbps: 10, peak_mbps: 20 }],
        events: [{ id: 0x8001, name: "FrameReady", avg_mbps: 90, peak_mbps: 180 }],
        eventgroups: [{ id: 1, name: "DisplayEvents", events: [0x8001], multicast_ip: "239.20.0.1", multicast_port: 30511 }],
      },
      source_file: "communication/services.yaml",
      source_span: { start_line: 4, end_line: 18 },
      resolved_owner: "team-adas",
    },
    {
      ...source,
      id: "sb-body-dds",
      name: "Body State DDS",
      interface: "if-body-svc",
      protocol: "dds",
      network: "net-eth-aux",
      vlan_id: 30,
      provider: { node: "node-zcu-front", ip: "10.30.0.20", l4_port: 7400, l4_protocol: "udp" },
      consumers: [{ node: "node-ccu", ip: "10.30.0.10", l4_port: "dynamic", l4_protocol: "udp" }],
      dds: {
        domain_id: 7,
        topics: [
          {
            name: "Vehicle/BodyState",
            type_name: "BodyStateMsg",
            qos: { reliability: "best_effort", durability: "volatile", history: "keep_last", depth: 10, deadline_ms: 100 },
            readers: [
              { node: "node-ccu", qos: { reliability: "reliable", durability: "transient_local", deadline_ms: 50 } },
            ],
            avg_mbps: 2.5,
            peak_mbps: 5.0,
          },
        ],
      },
      source_file: "communication/services.yaml",
      source_span: { start_line: 20, end_line: 36 },
      resolved_owner: "team-platform",
    },
  ];
  bundle.problems.push(
    {
      code: "someip_major_version_mismatch",
      severity: "error",
      message: "ServiceBinding 'sb-display-someip': consumer major_version (2) != provider (1)",
      entity_id: "sb-display-someip",
      file: "communication/services.yaml",
      line: 4,
    },
    {
      code: "dds_rxo_reliability_incompatible",
      severity: "error",
      message: "ServiceBinding 'sb-body-dds': DataWriter offers best_effort, incompatible with reliable",
      entity_id: "sb-body-dds",
      file: "communication/services.yaml",
      line: 20,
    },
  );
  bundle.summary.errors += 2;
  bundle.source_files = {
    "communication/services.yaml": Array.from({ length: 40 }, (_, i) =>
      i + 1 === 4 ? "  - id: sb-display-someip" : i + 1 === 20 ? "  - id: sb-body-dds" : `# line ${i + 1}`,
    ).join("\n"),
  };

  render(<ArctionShell mode="readonly" model={bundle} initialView="matrix" />);

  // Clicking SOME/IP Problem auto-switches to SOME/IP tab
  const someipProblemBtn = within(screen.getByTestId("problems-section")).getByRole("button", {
    name: /someip_major_version_mismatch/i,
  });
  fireEvent.click(someipProblemBtn);
  expect(screen.getByRole("tab", { name: "SOME/IP" }).getAttribute("aria-selected")).toBe("true");

  const someipTable = screen.getByRole("table", { name: "SOME/IP ServiceBindings" });
  const someipText = someipTable.textContent ?? "";
  expect(someipText).toContain("0x1001");
  expect(someipText).toContain("SetLayout");
  expect(someipText).toContain("FrameReady");
  expect(someipText).toContain("239.20.0.1:30511");
  expect(someipText).toContain("someip_major_version_mismatch");

  // Method row must NOT display Eventgroups; only matching Event/Field rows do
  const methodRow = within(someipTable).getByRole("row", { name: /SetLayout/ });
  expect(methodRow.textContent).not.toContain("DisplayEvents");
  expect(methodRow.textContent).not.toContain("239.20.0.1:30511");
  const eventRow = within(someipTable).getByRole("row", { name: /FrameReady/ });
  expect(eventRow.textContent).toContain("DisplayEvents");
  expect(eventRow.textContent).toContain("239.20.0.1:30511");

  // Network filter narrows SOME/IP table
  const netFilter = screen.getByLabelText("Matrix Network");
  fireEvent.change(netFilter, { target: { value: "net-eth-aux" } });
  expect(within(someipTable).queryByRole("row", { name: /Display Composition SOME\/IP/ })).toBeNull();
  fireEvent.change(netFilter, { target: { value: "" } });

  // Switch to DDS tab and check QoS + RxO Problem indicator
  fireEvent.click(screen.getByRole("tab", { name: "DDS" }));
  const ddsTable = screen.getByRole("table", { name: "DDS ServiceBindings" });
  const ddsRow = within(ddsTable).getByRole("row", { name: /Body State DDS/ });
  expect(ddsRow.textContent).toContain("Domain 7");
  expect(ddsRow.textContent).toContain("Vehicle/BodyState");
  expect(ddsRow.textContent).toContain("BodyStateMsg");
  expect(ddsRow.textContent).toContain("best_effort");
  expect(ddsRow.textContent).toContain("reliable");
  expect(ddsRow.textContent).toContain("dds_rxo_reliability_incompatible");

  // Team filter narrows DDS rows
  const teamFilter = screen.getByLabelText("Team Filter");
  fireEvent.change(teamFilter, { target: { value: "team-adas" } });
  expect(within(ddsTable).queryByRole("row", { name: /Body State DDS/ })).toBeNull();
  fireEvent.change(teamFilter, { target: { value: "" } });

  // Click DDS row -> Inspector + Read-Only YAML pane
  fireEvent.click(within(ddsTable).getByRole("row", { name: /Body State DDS/ }));
  const inspector = screen.getByTestId("entity-inspector");
  expect(inspector.textContent).toContain("ServiceBinding");
  expect(inspector.textContent).toContain("communication/services.yaml:20");
  const yamlPane = screen.getByTestId("readonly-yaml-pane");
  expect(yamlPane.textContent).toContain("- id: sb-body-dds");
  expect(yamlPane.querySelector('[data-line="20"]')?.getAttribute("data-highlighted")).toBe("true");
});

it("renders the Diagnostics tab with DoIP, CAN-TP derived rows, UDS summary, resolved paths, filters, and Inspector/YAML jump", () => {
  const bundle = vehicle();
  const m = bundle.model;
  m.nodes.push(
    {
      id: "node-tester",
      name: "OBD-II DoIP Tester",
      kind: "ecu",
      domain: "domain-platform",
      power_draw: {},
      partitions: [],
      diagnostics: {
        role: "tester",
        doip: { logical_address: 0x0e00, routing_activation: ["default", "central_security"] },
        uds: { services: ["0x10", "0x22", "0x3E"], sessions: ["default", "extended"] },
      },
      source_file: "physical/nodes/diagnostics.yaml",
      source_span: { start_line: 2, end_line: 12 },
      resolved_owner: "team-platform",
    },
    {
      id: "node-radar-diag",
      name: "Front Radar ECU",
      kind: "sensor",
      domain: "domain-adas",
      power_draw: {},
      partitions: [],
      diagnostics: {
        role: "node",
        cantp: {
          physical_request_id: 0x710,
          functional_request_id: 0x7df,
          response_id: 0x718,
        },
        uds: {
          services: ["0x10", "0x22", "0x2E", "0x3E"],
          sessions: ["default", "extended"],
          security_levels: ["level_1"],
        },
      },
      source_file: "physical/nodes/adas.yaml",
      source_span: { start_line: 4, end_line: 18 },
      resolved_owner: "team-adas",
    },
  );
  const ccu = m.nodes.find((n) => n.id === "node-ccu")!;
  ccu.diagnostics = {
    role: "gateway",
    doip: { logical_address: 0x0100, routing_activation: ["default"] },
    uds: {
      services: ["0x10", "0x11", "0x22", "0x27"],
      sessions: ["default", "extended", "programming"],
      security_levels: ["level_1", "programming"],
    },
  };
  m.diagnostic_routes = [
    {
      id: "droute-radar",
      tester: "node-tester",
      target: "node-radar-diag",
      path: ["link-ccu-eth", "net-canfd-front"],
      source_file: "allocations/diag.yaml",
      source_span: { start_line: 2, end_line: 7 },
      resolved_owner: "team-adas",
    },
  ];
  bundle.resolved_diagnostic_routes = [
    {
      tester: "node-tester",
      target: "node-ccu",
      kind: "inferred",
      traversed_nodes: ["node-tester", "node-ccu"],
      traversed_networks: ["net-eth-backbone"],
      traversed_links: ["link-ccu-eth"],
      translation_nodes: [],
    },
    {
      tester: "node-tester",
      target: "node-radar-diag",
      kind: "explicit",
      route_id: "droute-radar",
      traversed_nodes: ["node-tester", "node-ccu", "node-radar-diag"],
      traversed_networks: ["net-eth-backbone", "net-canfd-front"],
      traversed_links: ["link-ccu-eth", "link-radar-can"],
      translation_nodes: ["node-ccu"],
    },
  ];
  bundle.derived_diagnostic_can_rows = [
    { node_id: "node-radar-diag", network_id: "net-canfd-front", kind: "physical_request", can_id: 0x710 },
    { node_id: "node-radar-diag", network_id: "net-canfd-front", kind: "functional_request", can_id: 0x7df },
    { node_id: "node-radar-diag", network_id: "net-canfd-front", kind: "response", can_id: 0x718 },
  ];
  bundle.source_files = {
    "physical/nodes/adas.yaml": Array.from({ length: 20 }, (_, i) =>
      i + 1 === 4 ? "  - id: node-radar-diag" : `# line ${i + 1}`,
    ).join("\n"),
    "allocations/diag.yaml": Array.from({ length: 10 }, (_, i) =>
      i + 1 === 2 ? "  - id: droute-radar" : `# line ${i + 1}`,
    ).join("\n"),
  };

  render(<ArctionShell mode="readonly" model={bundle} initialView="matrix" />);
  fireEvent.click(screen.getByRole("tab", { name: "Diagnostics" }));
  expect(screen.getByRole("tab", { name: "Diagnostics" }).getAttribute("aria-selected")).toBe("true");

  const nodesTable = screen.getByRole("table", { name: "Diagnostic Nodes" });
  const ccuRow = within(nodesTable).getByRole("row", { name: /Central Compute Unit/ });
  expect(ccuRow.textContent).toContain("gateway");
  expect(ccuRow.textContent).toContain("0x0100");
  expect(ccuRow.textContent).toContain("default");
  expect(ccuRow.textContent).toContain("node-tester → node-ccu");

  const radarRow = within(nodesTable).getByRole("row", { name: /Front Radar ECU/ });
  expect(radarRow.textContent).toContain("0x710");
  expect(radarRow.textContent).toContain("0x7DF");
  expect(radarRow.textContent).toContain("0x718");
  expect(radarRow.textContent).toContain("0x2E");
  expect(radarRow.textContent).toContain("level_1");
  expect(radarRow.textContent).toContain("droute-radar");

  const canTable = screen.getByRole("table", { name: "Derived UDS CAN-TP Rows" });
  expect(within(canTable).getByRole("row", { name: /0x710/ }).textContent).toContain("net-canfd-front");
  expect(within(canTable).getByRole("row", { name: /0x7DF/ }).textContent).toContain("Functional Request");
  expect(within(canTable).getByRole("row", { name: /0x718/ }).textContent).toContain("Response");

  expect(nodesTable.textContent).toContain("Initiator (2 targets)");
  // Network filter narrows down to CAN-FD bus
  fireEvent.change(screen.getByLabelText("Matrix Network"), { target: { value: "net-canfd-front" } });
  expect(nodesTable.textContent).toContain("Initiator (1 target)");
  expect(within(nodesTable).queryByRole("row", { name: /Central Compute Unit/ })).toBeNull();
  expect(within(nodesTable).getByRole("row", { name: /Front Radar ECU/ })).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Matrix Network"), { target: { value: "" } });

  // Domain & Team filters hide non-matching targets
  fireEvent.change(screen.getByLabelText("Domain Filter"), { target: { value: "domain-adas" } });
  expect(within(nodesTable).queryByRole("row", { name: /Central Compute Unit/ })).toBeNull();
  expect(within(nodesTable).getByRole("row", { name: /Front Radar ECU/ })).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Domain Filter"), { target: { value: "" } });

  fireEvent.change(screen.getByLabelText("Team Filter"), { target: { value: "team-adas" } });
  expect(within(nodesTable).queryByRole("row", { name: /Central Compute Unit/ })).toBeNull();
  expect(within(nodesTable).getByRole("row", { name: /Front Radar ECU/ })).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Team Filter"), { target: { value: "" } });

  // Row click jumps to Inspector and highlighted read-only YAML
  fireEvent.click(within(nodesTable).getByRole("row", { name: /Front Radar ECU/ }));
  expect(screen.getByTestId("entity-inspector").textContent).toContain("0x710");
  expect(screen.getByTestId("readonly-yaml-pane").textContent).toContain("- id: node-radar-diag");
  expect(within(screen.getByTestId("entity-inspector")).queryByRole("button", { name: /edit|delete/i })).toBeNull();

  // Clicking explicit DiagnosticRoute button jumps to DiagnosticRoute in Inspector & YAML
  fireEvent.click(within(nodesTable).getByRole("button", { name: /droute-radar/ }));
  expect(screen.getByTestId("entity-inspector").textContent).toContain("DiagnosticRoute");
  expect(screen.getByTestId("readonly-yaml-pane").textContent).toContain("- id: droute-radar");
});

it("renders read-only static CSV, XLSX, and HTML download links in readonly mode when matrix_exports are bundled, and hides them in desktop mode", () => {
  const bundle = vehicle();
  bundle.matrix_exports = {
    csv: "exports/communication-matrix.csv",
    xlsx: "exports/communication-matrix.xlsx",
    html: "exports/communication-matrix.html",
  };

  const { unmount } = render(
    <ArctionShell mode="readonly" model={bundle} initialView="matrix" />,
  );

  const downloads = screen.getByTestId("matrix-export-downloads");
  const csvLink = within(downloads).getByRole("link", { name: "CSV" });
  const xlsxLink = within(downloads).getByRole("link", { name: "XLSX" });
  const htmlLink = within(downloads).getByRole("link", { name: "HTML" });

  expect(csvLink.getAttribute("href")).toBe("./exports/communication-matrix.csv");
  expect(csvLink.getAttribute("download")).toBe("communication-matrix.csv");
  expect(xlsxLink.getAttribute("href")).toBe("./exports/communication-matrix.xlsx");
  expect(xlsxLink.getAttribute("download")).toBe("communication-matrix.xlsx");
  expect(htmlLink.getAttribute("href")).toBe("./exports/communication-matrix.html");
  expect(htmlLink.getAttribute("download")).toBe("communication-matrix.html");
  expect(screen.queryByRole("button", { name: /save|edit|delete|add|create/i })).toBeNull();

  unmount();

  render(<ArctionShell mode="desktop" model={bundle} initialView="matrix" />);
  expect(screen.queryByTestId("matrix-export-downloads")).toBeNull();
});

it("clears incompatible Network filter on diagnostic selection, surfaces route override owners/broken routes, and scopes status pills accurately", () => {
  const bundle = vehicle();
  const m = bundle.model;
  m.networks.push({
    ...source,
    id: "net-canfd-rear",
    name: "Rear CAN-FD Bus",
    technology: "can_fd",
    topology: "bus",
    max_bandwidth_mbps: 5,
    domain: "domain-platform",
  });
  m.nodes.push(
    {
      id: "node-tester",
      name: "OBD-II DoIP Tester",
      kind: "ecu",
      domain: "domain-platform",
      power_draw: {},
      partitions: [],
      diagnostics: {
        role: "tester",
        doip: { logical_address: 0x0e00, routing_activation: ["default"] },
      },
      source_file: "physical/nodes/diagnostics.yaml",
      resolved_owner: "team-platform",
    },
    {
      id: "node-radar-diag",
      name: "Front Radar ECU",
      kind: "sensor",
      domain: "domain-adas",
      power_draw: {},
      partitions: [],
      diagnostics: {
        role: "node",
        cantp: {
          physical_request_id: 0x710,
          response_id: 0x718,
        },
      },
      source_file: "physical/nodes/adas.yaml",
      resolved_owner: "team-adas",
    },
    {
      id: "node-low-id",
      name: "Low CAN ID ECU",
      kind: "ecu",
      domain: "domain-adas",
      power_draw: {},
      partitions: [],
      diagnostics: {
        role: "node",
        cantp: {
          physical_request_id: 0x71,
          response_id: 0x79,
        },
      },
      source_file: "physical/nodes/adas.yaml",
      resolved_owner: "team-adas",
    },
  );
  const ccu = m.nodes.find((n) => n.id === "node-ccu")!;
  ccu.diagnostics = {
    role: "gateway",
    doip: { logical_address: 0x0100, routing_activation: ["default"] },
  };
  // Explicit DiagnosticRoute owned by team-platform (override) targeting team-adas node-radar-diag,
  // plus a broken duplicate/dangling DiagnosticRoute omitted from resolved_diagnostic_routes.
  m.diagnostic_routes = [
    {
      id: "droute-radar-override",
      tester: "node-tester",
      target: "node-radar-diag",
      path: ["link-ccu-eth", "net-canfd-front"],
      owner: "team-platform",
      source_file: "allocations/diag.yaml",
      resolved_owner: "team-platform",
    },
    {
      id: "droute-broken-dup",
      tester: "node-tester",
      target: "node-radar-diag",
      path: ["link-missing"],
      owner: "team-platform",
      source_file: "allocations/diag.yaml",
      resolved_owner: "team-platform",
    },
  ];
  bundle.resolved_diagnostic_routes = [
    {
      tester: "node-tester",
      target: "node-ccu",
      kind: "inferred",
      traversed_nodes: ["node-tester", "node-ccu"],
      traversed_networks: ["net-eth-backbone"],
      traversed_links: ["link-ccu-eth"],
      translation_nodes: [],
    },
    {
      tester: "node-tester",
      target: "node-radar-diag",
      kind: "explicit",
      route_id: "droute-radar-override",
      traversed_nodes: ["node-tester", "node-ccu", "node-radar-diag"],
      traversed_networks: ["net-eth-backbone", "net-canfd-front"],
      traversed_links: ["link-ccu-eth", "link-radar-can"],
      translation_nodes: ["node-ccu"],
    },
  ];
  bundle.derived_diagnostic_can_rows = [
    // node-low-id has 0x71 on both net-canfd-front and net-canfd-rear;
    // collision exists ONLY for 0x710 on net-canfd-front and for 0x71 on net-canfd-front (NOT net-canfd-rear).
    { node_id: "node-low-id", network_id: "net-canfd-front", kind: "physical_request", can_id: 0x71 },
    { node_id: "node-low-id", network_id: "net-canfd-rear", kind: "physical_request", can_id: 0x71 },
    { node_id: "node-low-id", network_id: "net-canfd-front", kind: "response", can_id: 0x79 },
    { node_id: "node-radar-diag", network_id: "net-canfd-front", kind: "physical_request", can_id: 0x710 },
  ];
  bundle.problems.push(
    // Gateway-level DoIP collision on node-ccu must NOT leak onto downstream target node-radar-diag
    {
      code: "duplicate_doip_logical_address",
      severity: "error",
      message: "Node 'node-ccu' duplicates DoIP logical_address 0x0100",
      entity_id: "node-ccu",
    },
    // Non-"diagnostic" code Problem on explicit DiagnosticRoute must NOT be dropped
    {
      code: "dangling_reference",
      severity: "error",
      message: "DiagnosticRoute 'droute-broken-dup' references unknown Link 'link-missing'",
      entity_id: "droute-broken-dup",
    },
    // Collision on 0x710 on net-canfd-front on node-low-id (hypothetical message test for substring trap 0x71 vs 0x710)
    {
      code: "diagnostic_can_id_collision",
      severity: "error",
      message: "Node 'node-low-id' derived UDS CAN-TP response_id (0x710) on Network 'net-canfd-front' collides with authored Frame 'f-710'",
      entity_id: "node-low-id",
    },
    // Collision on 0x79 on net-canfd-front (must flag ONLY net-canfd-front 0x79, not net-canfd-rear 0x71)
    {
      code: "diagnostic_can_id_collision",
      severity: "error",
      message: "Node 'node-low-id' derived UDS CAN-TP response_id (0x79) on Network 'net-canfd-front' collides with authored Frame 'f-79'",
      entity_id: "node-low-id",
    },
  );

  render(<ArctionShell mode="readonly" model={bundle} initialView="matrix" />);
  fireEvent.click(screen.getByRole("tab", { name: "Diagnostics" }));

  // 1) Selecting a diagnostic Node while an incompatible Network filter is active clears the Network filter
  const netFilter = screen.getByLabelText("Matrix Network") as HTMLSelectElement;
  fireEvent.change(netFilter, { target: { value: "net-canfd-rear" } });
  expect(netFilter.value).toBe("net-canfd-rear");
  fireEvent.click(within(screen.getByTestId("search-results")).getByText("Central Compute Unit"));
  expect(netFilter.value).toBe("");
  expect(
    within(screen.getByRole("table", { name: "Diagnostic Nodes" })).getByRole("row", {
      name: /Central Compute Unit/,
    }),
  ).toBeTruthy();

  // Also verify selecting a DiagnosticRoute clears an incompatible Network filter
  fireEvent.change(netFilter, { target: { value: "net-canfd-rear" } });
  fireEvent.click(within(screen.getByTestId("search-results")).getByText("droute-radar-override"));
  expect(netFilter.value).toBe("");

  // 2) Gateway duplicate_doip_logical_address must NOT leak onto downstream CAN-TP target node-radar-diag;
  //    explicit DiagnosticRoute dangling_reference MUST be displayed (not dropped)
  const nodesTable = screen.getByRole("table", { name: "Diagnostic Nodes" });
  const radarRow = within(nodesTable).getByRole("row", { name: /Front Radar ECU/ });
  expect(radarRow.textContent).not.toContain("duplicate_doip_logical_address");
  expect(radarRow.textContent).toContain("droute-broken-dup");
  expect(radarRow.textContent).toContain("dangling_reference");

  // 3) Filtering by explicit DiagnosticRoute override owner (team-platform) keeps target node-radar-diag & route visible
  const teamFilter = screen.getByLabelText("Team Filter");
  fireEvent.change(teamFilter, { target: { value: "team-platform" } });
  expect(within(nodesTable).getByRole("row", { name: /Front Radar ECU/ }).textContent).toContain(
    "droute-radar-override",
  );
  fireEvent.change(teamFilter, { target: { value: "" } });

  // 4) Derived CAN-TP row 0x71 must NOT inherit collision for 0x710, and collision on net-canfd-front
  //    must NOT flag net-canfd-rear
  const canTable = screen.getByRole("table", { name: "Derived UDS CAN-TP Rows" });
  const canRows = within(canTable).getAllByRole("row");
  const lowFront71 = canRows.find(
    (r) => r.textContent?.includes("0x71") && !r.textContent?.includes("0x710") && r.textContent?.includes("net-canfd-front"),
  )!;
  expect(lowFront71.textContent).toContain("OK");
  expect(lowFront71.textContent).not.toContain("diagnostic_can_id_collision");

  const lowRear71 = canRows.find(
    (r) => r.textContent?.includes("0x71") && !r.textContent?.includes("0x710") && r.textContent?.includes("net-canfd-rear"),
  )!;
  expect(lowRear71.textContent).toContain("OK");

  const lowFront79 = canRows.find(
    (r) => r.textContent?.includes("0x79") && r.textContent?.includes("net-canfd-front"),
  )!;
  expect(lowFront79.textContent).toContain("diagnostic_can_id_collision");
});

it("uses Core-derived usable bit width for E2E-protected opaque Signals and scopes SocketConnections to actual carrier networks (S6/F5, F8)", () => {
  const bundle = vehicle();
  bundle.model.networks.push(
    {
      ...source,
      id: "net-eth-a",
      name: "Eth Segment A",
      technology: "ethernet",
      topology: "switched",
      max_bandwidth_mbps: 1000,
      domain: "domain-platform",
    },
    {
      ...source,
      id: "net-eth-b",
      name: "Eth Segment B",
      technology: "ethernet",
      topology: "switched",
      max_bandwidth_mbps: 1000,
      domain: "domain-platform",
    },
  );
  bundle.model.interfaces.push({
    ...source,
    id: "if-headlamp-opaque",
    name: "Headlamp Opaque",
    kind: "signal",
    domain: "domain-adas",
    producer: "fn-perception",
    consumers: ["fn-sensor-fusion"],
    bandwidth_mbps: 0.01,
    resolved_owner: "team-adas",
  });
  bundle.model.pdus = [
    ...(bundle.model.pdus ?? []),
    {
      ...source,
      id: "pdu-headlamp-e2e",
      name: "Headlamp Protected PDU",
      length_kind: "fixed",
      length_bytes: 8,
      e2e: { reserved_bits: 8 },
      mappings: [{ interface: "if-headlamp-opaque", start_bit: 0, byte_order: "little_endian" }],
    },
  ];
  bundle.pdu_mapping_bits = {
    ...(bundle.pdu_mapping_bits ?? {}),
    "pdu-headlamp-e2e": [56],
  };
  bundle.model.frames = [
    ...(bundle.model.frames ?? []),
    {
      ...source,
      id: "frame-headlamp-e2e",
      name: "Headlamp Protected Frame",
      network: "net-canfd-front",
      pdu: "pdu-headlamp-e2e",
      length_bytes: 8,
      can_id: 0x255,
      id_format: "standard",
      fd: true,
      brs: true,
      send_type: "cyclic",
      cycle_ms: 50,
      transmitter: "node-front-radar",
      resolved_owner: "team-adas",
    },
  ];
  bundle.budgets.network.routes["if-headlamp-opaque"] = {
    interface_id: "if-headlamp-opaque",
    avg_mbps: 0.01,
    peak_mbps: 0.01,
    kind: "inferred",
    traversed_networks: ["net-canfd-front", "net-eth-a", "net-eth-b"],
    traversed_links: [],
  };
  bundle.model.socket_connections = [
    ...(bundle.model.socket_connections ?? []),
    {
      ...source,
      id: "sock-carrier-a",
      name: "Carrier A Socket",
      protocol: "udp",
      pdus: ["pdu-headlamp-e2e"],
      provider: { node: "node-zcu-front", ip: "10.1.0.1", l4_port: "dynamic" },
      consumers: [{ node: "node-ccu", ip: "10.1.0.2", l4_port: 5001 }],
      resolved_owner: "team-platform",
    },
  ];
  bundle.socket_carrier_networks = {
    ...(bundle.socket_carrier_networks ?? {}),
    "sock-carrier-a": ["net-eth-a"],
  };

  render(<ArctionShell mode="readonly" model={bundle} initialView="matrix" />);

  // S6/F5: CAN tab must display 56 bits (not 64 bits) for E2E-protected opaque Signal
  const canTable = screen.getByRole("table", { name: "Frames" });
  const headlampRow = within(canTable).getByRole("row", { name: /Headlamp Protected Frame/ });
  expect(headlampRow.textContent).toContain("0 / 56 bits");
  expect(headlampRow.textContent).not.toContain("0 / 64 bits");

  // F8: Socket tab filtered to net-eth-b must NOT include sock-carrier-a, while net-eth-a MUST include it
  fireEvent.click(screen.getByRole("tab", { name: "Socket (UDP/TCP)" }));
  const sockTable = screen.getByRole("table", { name: "SocketConnections" });
  fireEvent.change(screen.getByLabelText("Matrix Network"), { target: { value: "net-eth-b" } });
  expect(within(sockTable).queryByRole("row", { name: /Carrier A Socket/ })).toBeNull();
  fireEvent.change(screen.getByLabelText("Matrix Network"), { target: { value: "net-eth-a" } });
  expect(within(sockTable).getByRole("row", { name: /Carrier A Socket/ })).toBeTruthy();
});

it("shows a standalone SD port in both the matrix and inspector", () => {
  const bundle = vehicle();
  bundle.model.service_bindings = [{
    ...source, id: "sb-port", name: "Port only", protocol: "someip", interface: "display",
    provider: { node: "node-ccu", ip: "10.20.0.10", l4_port: 30510, l4_protocol: "udp" },
    consumers: [],
    someip: {
      service_id: 1, instance_id: 1, major_version: 1, minor_version: 0,
      transport: "udp", sd: { port: 30490 },
    },
  }];
  render(<ArctionShell mode="readonly" model={bundle} initialView="matrix" />);
  fireEvent.click(screen.getByRole("tab", { name: "SOME/IP" }));
  const table = screen.getByRole("table", { name: "SOME/IP ServiceBindings" });
  expect(table.textContent).toContain("30490");
  fireEvent.click(within(screen.getByTestId("search-results")).getByText("sb-port"));
  expect(screen.getByTestId("entity-inspector").textContent).toContain("30490");
});

it("excludes physical attachment alone from the diagnostic network filter", () => {
  const bundle = vehicle();
  bundle.model.nodes.find(n => n.id === "node-ccu")!.diagnostics = {
    role: "gateway", doip: { logical_address: 0x100 },
  };
  render(<ArctionShell mode="readonly" model={bundle} initialView="matrix" />);
  fireEvent.click(screen.getByRole("tab", { name: "Diagnostics" }));
  const table = screen.getByRole("table", { name: "Diagnostic Nodes" });
  expect(table.textContent).toContain("Central Compute Unit");
  fireEvent.change(screen.getByLabelText("Matrix Network"), { target: { value: "net-eth-backbone" } });
  expect(table.textContent).not.toContain("Central Compute Unit");
});
