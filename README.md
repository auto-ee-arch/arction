# Arction

An offline-first **Architecture-as-Code** IDE, CLI, and GitHub governance suite for automotive Electrical/Electronic (E/E) architectures.

Arction models cross-team E/E architecture contracts in modular, diff-friendly YAML—covering logical functions and interfaces, physical communication and power topologies, allocations, and architecture-level **Budgets** (network bandwidth, multi-mode power distribution, compute capacity, and software reprogramming time)—without duplicating ECU-internal design tools.

## Highlights

- **Architecture as Code in Git**: Human-readable, layered YAML with strongly typed unit-suffixed fields, JSON Schema support, and clean PR diffs.
- **Cross-Team PR Governance**: Single Rust engine powering CI validation, semantic diffs, budget deltas, impacted-team detection, and `CODEOWNERS` sync via reusable GitHub Workflows.
- **Shared Interactive Visualization**: One TypeScript/React frontend rendered both as a read-only GitHub Pages static site and inside a local Tauri desktop IDE (Windows and Linux first; macOS planned).
- **Offline-First & Zero Telemetry**: Designed for air-gapped enterprise networks and GitHub Enterprise Server (GHES) with no mandatory cloud dependencies.

## Signal packing in schema v2

The CLI, Desktop and Pages support projects with `schema_version: 1` or `2`. Both `arction-cli init` and the Desktop **New Project** wizard create `schema_version: 2` projects with an empty communication layer in `communication/communication.yaml`. By default they export all eight schemas and map `communication/**/*.y*ml` to `.arction/schemas/communication.schema.json` in VS Code. For existing v1 projects, set `schema_version: 2` before adding DataElements, PDUs, Frames or ScheduleTables, then run `arction-cli export-schema` from the project root. Use `paths.communication` to override the default YAML globs.

For example, given a producer `fn-drive` and a consumer `fn-display` in your project, add this Signal to a file under `logical/`.

```yaml
interfaces:
  - id: if-speed
    name: Vehicle speed
    kind: signal
    domain: domain-motion
    producer: fn-drive
    consumers: [fn-display]
    payload_bytes: 2
    rate_hz: 50
    data_elements:
      - id: de-speed
        name: Speed
        type: uint
        length_bits: 16
        factor: 0.01
        unit: km/h
```

In `communication/motion.yaml`, map those 16 bits into a three-byte PDU. The final eight bits are reserved for protection.

```yaml
pdus:
  - id: pdu-speed
    name: Protected speed
    length_kind: fixed
    length_bytes: 3
    e2e:
      reserved_bits: 8
    mappings:
      - element: de-speed
        start_bit: 0
        byte_order: little_endian
```

Each DataElement needs a globally unique ID and exactly one mapping. Use zero-based, contiguous bit ranges with `little_endian` or `big_endian` byte order. The sum of `e2e.reserved_bits` and `secoc.reserved_bits` reduces the available space at the end of the PDU. The PDU inherits the default Owner of the producer function’s Domain. Set `owner` explicitly when no single producer Domain applies.

For a camera stream, declare a Signal with `avg_mbps` and `peak_mbps`, omit `data_elements`, and map the whole Signal using `interface` at bit 0. Choose `length_kind: variable` with `max_length_bytes` for a bounded PDU.

In Desktop, select a Signal in the Explorer and use **Add DataElement**, then **Save Changes**. Use **Create → PDU** and **Add SignalMapping** to choose a target and start bit. Each save refreshes **Problems**. Select a nested DataElement or PDU and choose **View in YAML** to jump to the declaration. Pages shows the same fields and source line range in read-only mode.

### Edit a PDU bit layout in Desktop

Select a PDU in the Explorer and choose **Bit Layout…** in the Inspector. Save or revert any pending property edits first. Pick a mapped item or an available DataElement or whole Signal, then click the cell where it should start. **Remove mapping** returns an item to the available list. To change a DataElement’s width, edit its **Length (bits)** on the Signal.

Rows and columns start at zero. Each row represents one byte, with bit 0 on the left. Cell numbers show the bit position within the mapped value. For a 16-bit value, the first row starts with bit 0 in little endian and bit 8 in big endian. Both orders occupy the same contiguous range. For large PDUs, use **Go to byte** or page through the grid in groups of 64 bytes.

The grid shows E2E followed by SecOC at the end of the PDU. Red cells mark conflicts. The preview checks the draft against the other PDUs in the project. **Save Layout** writes only the mappings and refreshes Problems and the linked YAML view. As in the property editor, you can save an incomplete layout and resolve remaining Problems later.

If a mapping starts beyond the last byte, select its highlighted entry and click a valid starting cell to move it back. The editor checks the PDU again on disk before writing. If another editor changes, renames or removes it, your draft stays open and the save is blocked. Review the draft before discarding it and reopening the current PDU.

### Bus Frames and the Communication Matrix

For a route from `node-drive` through `node-gateway` to a LIN display, add the following to `communication/motion.yaml`. Declare the CAN-FD and LIN Networks and their Links under `physical/`. The two Frames share the fixed PDU above. Each Frame and ScheduleTable inherits the default Owner of its Network’s Domain.

```yaml
frames:
  - id: frame-speed-can
    name: Speed on CAN-FD
    network: net-motion
    pdu: pdu-speed
    can_id: 0x101
    id_format: standard
    fd: true
    brs: true
    length_bytes: 3
    send_type: cyclic
    cycle_ms: 20
    transmitter: node-drive
  - id: frame-speed-lin
    name: Speed on LIN
    network: net-display
    pdu: pdu-speed
    frame_id: 16
    length_bytes: 3
    publisher: node-gateway

schedule_tables:
  - id: schedule-display
    name: Display refresh
    network: net-display
    slots:
      - frame: frame-speed-lin
        delay_ms: 20
```

Open **Communication Matrix** in Desktop or Pages. Select **CAN/CAN-FD** or **LIN**, then filter by Network, Domain or Team. Bus receivers come from routed Links on that segment. Consumers show the end-to-end logical functions and their hosts. Scroll horizontally for signal layout, scaling and range. Click a Frame or ScheduleTable row to inspect the entity and its source location. Desktop also opens the YAML editor.

#### Per-bus DBC and LDF export

In Desktop, choose **Communication Matrix → Export Matrix…** and select DBC (CAN/CAN-FD) or LDF (LIN). Choose a Network to save one file, or **All matching buses** to select an output directory. Pages offers the same files as static downloads. Only buses with modeled Frames are listed. Both formats are export-only.

With `--out DIRECTORY`, the CLI writes `<network-id>.dbc` or `<network-id>.ldf` for each matching bus. Use `--network ID` to specify a single output file. Without `--out`, exactly one matching bus is required for stdout. Identifiers use normalized model IDs. DBC uses the extended-ID flag, Motorola MSB numbering for big-endian mappings, and per-frame CAN-FD format and BRS attributes. Receivers reflect the routed bus segment.

Both bus exporters recognize `int`, `uint`, `bool`, `enum` and `opaque` mappings. DBC uses signed raw values for `int`. Enum keys must be decimal integers within the raw signal range (up to 64 bits for DBC). A Motorola signal must occupy exactly the model’s continuous bit range. For example, bits 0–1 start at DBC bit 1. A mapping across bits 6–9 cannot follow the Motorola byte boundary and is rejected.

LDF uses a LIN 2.2 master, Network bandwidth in kbps (default 19.2), zero initial values and zero jitter. Each bus needs a nonempty ScheduleTable. The publisher of the first scheduled frame serves as master. The schema lacks slave configuration metadata, so the file assumes static LIN 1.3 slaves with classic checksums. The exporter assigns temporary configured NADs 1–125 in model ID order and omits product information and response error bits. Verify these assumptions against your devices before use.

- ScheduleTable order, repeated frames and delays are preserved. Delays must be positive whole microseconds. The master time base is 1 ms when all delays are whole milliseconds. Otherwise it is the greatest common divisor of all slot delays on the bus.
- Ordinary LIN frames use IDs 0–59. Every signal needs a routed receiver. LDF scalars use 1–16 bits and unsigned raw encoding values starting at the least significant bit. Big-endian mappings must fit within one byte. Wider `opaque` payloads use byte-aligned arrays of 3–8 bytes without scalar encodings.
- CLI and Desktop report unsupported mappings as export errors. Pages warns and skips each affected bus while retaining other bus downloads and the CSV, XLSX and HTML files.


In Desktop use **+ Add Frame**, choose a Network and a fixed PDU, then enter the bus ID and sender. The form flags ID collisions on that Network. For classic CAN, disable both FD and BRS. Standard and extended IDs use 11 and 29 bits respectively. CAN-FD payloads above 8 bytes must be 12, 16, 20, 24, 32, 48 or 64 bytes. LIN IDs run from 0 to 63 and payloads from 1 to 8 bytes. Use **+ Add ScheduleTable** to enter LIN slots in transmission order. Repeated Frames are allowed.

For LIN, set the Network’s `max_bandwidth_mbps` to its wire rate, e.g. `0.0192` for 19.2 kbit/s. A nominal transmission takes `34 + 10 × (length_bytes + 1)` bit times. Each slot needs at least 1.4 times that duration. The largest gap between starts of the same Frame, including wraparound, must meet every mapped Interface’s period. These are deterministic checks without worst-case response-time analysis.

**Budget accounting** charges each shared Frame once per traversed bus or Link. CAN includes framing, CRC, conservative bit stuffing and intermission. Set `can_fd.arbitration_bitrate_kbps` and `can_fd.data_bitrate_kbps` for separate nominal and BRS rates. Without those fields, the budget assumes one rate. Cyclic traffic uses `cycle_ms`. Event and mixed traffic use the higher of the cycle frequency, if supplied, and the fastest mapped Signal rate. Explicit average and peak bandwidth convert to rates using the PDU size. LIN uses nominal wire time and slot frequency, taking each Frame’s highest frequency across tables. Unpacked traffic retains the Interface estimate. Networks mixing both methods report `partially_packed` as a Warning by default. Change its severity in `arction.yaml` with `rules: {partially_packed: error}` or disable it with `off`.

### Ethernet SocketConnections and IP/Subnet Addressing

Model Ethernet PDU transport at the L4 socket level rather than per-hop L2 frames. Add optional CIDR `subnet` declarations to `ethernet.vlans[]` on an Ethernet Network, and declare `socket_connections` in `communication/*.yaml`. A SocketConnection spans the IP-terminating segment between Nodes without splitting at `switch` hops, may carry multiple PDUs, and inherits its Owner from its Ethernet Network’s Domain (if declared) or its first PDU’s producer Domain, overridable via `owner`.

```yaml
# On an Ethernet Network (physical/networks/backbone.yaml)
ethernet:
  vlans:
    - {id: 10, name: ADAS, subnet: 10.10.0.0/24}
---
# In communication/sockets.yaml
socket_connections:
  - id: sock-camera-video
    name: Front Camera Video UDP
    protocol: udp
    network: net-eth-backbone
    vlan_id: 10
    priority: 6
    pdus: [pdu-camera-video]
    provider: {node: node-front-camera, ip: 10.10.0.30, l4_port: dynamic}
    consumers:
      - {node: node-ccu, ip: 10.10.0.10, l4_port: 5000}
  - id: sock-motion-control-tcp
    name: Motion & Power Control TCP
    protocol: tcp
    network: net-eth-backbone
    vlan_id: 10
    pdus: [pdu-motion-request, pdu-power-limit]
    provider: {node: node-ccu, ip: 10.10.0.10, l4_port: 30500}
    consumers:
      - {node: node-zcu-front, ip: 10.10.0.20, l4_port: dynamic}
    tcp:
      role: server
      connection: persistent
```

- **Addressing validation**: Unicast endpoint IPs must lie within the VLAN’s declared CIDR `subnet`, and all unicast endpoints of one Node in one VLAN must share a single IP. Server/listen endpoints (TCP server provider, TCP client-mode consumer, or UDP consumer) require a fixed `l4_port` (`1..65535`), while client/sender endpoints may use `l4_port: dynamic` and are skipped by port-conflict checks. Provider `(ip, l4_port, l4_protocol)` tuples must be unique. UDP multicast addresses (`224.0.0.0/4`) are rejected on TCP and require VLAN reachability rather than subnet membership. Every endpoint Node must lie on the carried Interface’s route. SocketConnection and ServiceBinding priorities must match a configured queue when the resolved Network defines queues, including any VLAN restriction on the queue. DHCP, dynamic addressing, and DNS remain out of scope.
- **UDP & TCP load accounting**: Fixed-length UDP PDUs are charged as `PDU length + 8 B UDP + 20 B IP + Ethernet/VLAN L2 header` (18 B untagged, 22 B with 802.1Q VLAN tag, 64 B minimum frame), adding IPv4 fragment overhead above the 1500 B MTU and emitting a configurable `udp_fragmentation` Warning (`rules: {udp_fragmentation: error|warning|off}`). Fixed-length TCP PDUs use an overhead estimate based on `ceil(len / 1460)` MSS segments plus 1 pure ACK per 2 segments, overridable via `tcp.overhead_factor` (`>= 1.0`), without storing or exporting segment counts. Variable-length streams (`length_kind: variable`) use their Interface’s explicit `avg_mbps`/`peak_mbps` without double-counting. Every traversed Ethernet Network and Link is charged once per `(SocketConnection, PDU)`. A Link carrying its port PVID uses the untagged size. The aggregate Network budget includes tag overhead when a VLAN is selected.
- **Communication Matrix & Desktop authoring**: Open **Communication Matrix → Socket (UDP/TCP)** to browse UDP/TCP sockets with Network, Domain, and Team filters, `dynamic` port and `multicast` badges, TCP role/connection metadata, and click-through to the Inspector and YAML source. In Desktop, edit VLAN `subnet` CIDRs on Ethernet Networks and use **+ Add SocketConnection** for create/edit/delete forms with live IP/subnet/port conflict hints and comment-preserving YAML write-back.

### ServiceBindings (SOME/IP & DDS)

Complete the middleware layer for cross-Node **Service** Interfaces by declaring `service_bindings` in `communication/*.yaml`. Each cross-Node Service Interface takes strictly one `ServiceBinding` typed as `someip` or `dds` (never both, and never `socket` — continuous media streams remain Signals carried in PDUs). A `ServiceBinding` inherits its **Owner** from the producer LogicalFunction’s **Domain** (overridable via explicit `owner`).

```yaml
# In communication/services.yaml
service_bindings:
  - id: sb-display-video-someip
    name: Composited Cockpit Display SOME/IP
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
      methods: [{id: 0x0001, name: SetDisplayLayout, kind: request_response, avg_mbps: 1.0, peak_mbps: 2.0}]
      events: [{id: 0x8001, name: CompositedFrameStream, avg_mbps: 278.0, peak_mbps: 416.0}]
      fields: [{name: BacklightLevel, getter_id: 0x0002, setter_id: 0x0003, notifier_id: 0x8002, avg_mbps: 1.0, peak_mbps: 2.0}]
      eventgroups: [{id: 1, name: DisplayVideoEvents, events: [0x8001, 0x8002], multicast_ip: 239.20.0.1, multicast_port: 30511}]
  - id: sb-vehicle-body-state-dds
    name: Vehicle Body & Comfort State DDS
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
        - name: Vehicle/DoorAndLockState
          type_name: DoorLockStateMsg
          qos: {reliability: reliable, durability: transient_local, history: keep_last, depth: 10, deadline_ms: 50, latency_budget_ms: 10}
          readers:
            - {node: node-ccu, qos: {reliability: reliable, durability: transient_local, history: keep_last, depth: 5, deadline_ms: 100}}
          avg_mbps: 2.5
          peak_mbps: 5.0
```

- **SOME/IP validation**: Enforces global `(service_id, instance_id)` uniqueness, method IDs `< 0x8000` (including field getters/setters), event IDs `≥ 0x8000` (including field notifiers), unique member and eventgroup IDs within a service, valid eventgroup event references, provider/consumer `major_version` equality, transport consistency (`udp`, `tcp`, or `both`), and SD/eventgroup multicast reachability.
- **DDS validation**: Enforces `domain_id` in `0..=232`, valid History/Depth/Deadline QoS fields, and OMG DDS Request-vs-Offered (RxO) compatibility between DataWriter (`qos`) and each DataReader (`readers[]`) for `reliability`, `durability`, and `deadline_ms`.
- **Shared addressing & bandwidth sum**: Reuses the shared IP/subnet/multicast/dynamic-port/provider-uniqueness/route-membership validator jointly with `SocketConnections` (including SOME/IP eventgroup multicast), verifies that optional per-member `avg_mbps`/`peak_mbps` values sum to the parent Interface’s bandwidth, and marks bound Services as packed in Ethernet Network budgets without double-counting.
- **Communication Matrix & Desktop authoring**: Open **Communication Matrix → SOME/IP** or **DDS** to browse services, members, eventgroups, and QoS compatibility with Network, Domain, and Team filters, Problem indicators, and click-through to Inspector, Topology path highlighting, and YAML source. In Desktop, use **+ Add ServiceBinding** for create/edit/delete forms with live ID/version/QoS/endpoint conflict hints and minimal-diff YAML write-back.

### Packing Completeness, Cross-Schema Impact Preview, and Setup Guide

- **`unpacked_interface` completeness rule (`schema_version: 2`)**: Cross-**Node** **Interfaces** must be fully **Packed** by default (`unpacked_interface` defaults to `Error` on v2 projects and is configurable to `warning` or `off` in `arction.yaml`, while `schema_version: 1` projects and intra-**Node** **Interfaces** are unaffected). A cross-Node **Signal** is packed when all declared **DataElements** (or its opaque payload) are mapped to **PDUs** and every **PDU** is covered by a **Frame** on each bus segment and a **SocketConnection** on each IP-terminating Ethernet segment of its route; a cross-Node **Service** is packed when it has a **ServiceBinding**.
- **Communication Semantic Diff & Consumer Impact Analysis**: `arction-core`, `arction-cli diff`, Desktop **Local Impact Preview**, and `.github/workflows/pr-review.yml` cover `DataElement`, `PDU`, `SignalMapping`, `Frame`, `ScheduleTable`, `SocketConnection`, and `ServiceBinding`—including `v1 → v2` cross-schema comparisons where new communication entities appear cleanly as additions without error. Modifying a **Frame** ID, **SignalMapping** bit offset, **SocketConnection** endpoint/VLAN, or **ServiceBinding** ID/version/QoS marks affected consumer **Teams** as **Impacted Teams** with explicit causal reasons.
- **Desktop Setup Guide "Communication Packing" Milestone**: On `schema_version: 2` projects, the in-app **Setup Guide** adds a **"Communication Packing"** milestone under **Modeling Completeness** (kept strictly separate from **Model Validation / Problems**), listing every unpacked cross-**Node** **Interface** with clickable jump links to the **Interface** and **Communication Matrix** even when `unpacked_interface` is lowered to `warning` or turned `off`.

### One-Click Auto-Pack Assistant & `arction-cli pack --suggest`

To lower the authoring friction of default-`Error` `unpacked_interface`, `arction-core` provides a deterministic, offline draft-**Packing** generator (`suggest_pack`, `apply_pack`, `apply_pack_observed`) exposed in both the CLI and Desktop IDE:

- **Deterministic draft generation (not a bus optimizer)**: Skips intra-**Node** and already-**Packed** **Interfaces**, reuses existing **PDUs** for partially packed **Signals**, orders remaining cross-**Node** **Interfaces** by ascending period, assigns next free CAN/CAN-FD IDs, LIN frame IDs (with feasible LIN **ScheduleTables**), UDP L4 ports, VLAN-consistent node IPs, and SOME/IP `(service_id, instance_id)` pairs without colliding with existing entries, and emits valid YAML drafts (`PDU`/`SignalMapping`, **Frame** per bus segment, **SocketConnection** per IP-terminating Ethernet segment, or `ServiceBinding`).
- **CLI preview & opt-in apply**: Run `arction-cli pack [path] --suggest` to print the standalone draft YAML patch (or `--format json` for structured entity, file-patch, and in-memory validation previews) without mutating disk. Add `--apply` to write files atomically with comment-preserving semantics, and optionally scope via `--interface <id>` or `--target-file <rel-path>`.
- **Desktop Auto-pack assistant**: Accessible from three places on `schema_version: 2` projects — the **Communication Matrix** toolbar (`Auto-pack…`), the **Setup Guide** **"Communication Packing"** milestone, and individual `unpacked_interface` **Problems** (pre-scoped to that **Interface** with a toggle to pack all unpacked **Interfaces**). The preview modal lists every planned entity, target file, draft YAML, and conflict/validation status before writing; confirming **Apply Auto-pack** writes atomically with comment preservation, clears the targeted `unpacked_interface` **Problems**, populates **Communication Matrix** tabs, and updates **Modeling Completeness** live.

**Before applying a draft**

- Changing the target file requires **Refresh Preview**. Desktop checks the preview revision against the current project, target and scope. If files changed, refresh and review the new draft before confirming.
- An unresolved route, an exhausted address pool, an infeasible LIN slot, a new validation error (including a Network or Link budget error), or a selected Interface that would remain unpacked blocks the entire write. The CLI exits with a nonzero status on a blocked `--apply`. Review `--suggest --format json` for `conflict_messages`, `preview_problems` and `remaining_unpacked`.
- For a scoped `--interface` draft, unchanged errors elsewhere can still appear in the overall preview status. They do not prevent applying the selected fix.

### Vehicle Diagnostics (`Node.diagnostics{}`, `DiagnosticRoute`, and `Diagnostics` Matrix Tab)

Schema v2 models architecture-level vehicle diagnostics (DoIP, CAN-TP, and UDS capability catalogs) directly on hardware **Nodes** without adding a separate access-point entity, keeping `NodeKind` strictly at its five hardware device kinds and omitting ECU-internal DID/DTC/Routine data:

```yaml
# In physical/nodes/diagnostics.yaml (Tester is an ordinary ecu Node with role: tester)
nodes:
  - id: node-diag-tester
    name: OBD-II / DoIP Diagnostic Tester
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
        services: ["0x10", "0x11", "0x22", "0x27", "0x3E"]
        sessions: [default, extended, programming]
        security_levels: [level_1, programming]
---
# In allocations/diagnostics.yaml (optional explicit path when shortest path is ambiguous)
diagnostic_routes:
  - id: droute-inverter-ecu
    tester: node-diag-tester
    target: node-inverter-ecu
    path: [link-diag-tester-backbone, link-zcu-front-backbone, link-zcu-front-canfd, link-inverter-canfd]
```

- **Capability block & roles**: `Node.diagnostics` declares `role` (`tester` | `gateway` | `edge` | `node`), optional `doip` (`logical_address`, `routing_activation[]`), optional `cantp` (`physical_request_id`, `functional_request_id`, `response_id`), optional `uds` (`services[]`, `sessions[]`, `security_levels[]`), and optional `reprogramming` (`image_mb`, `max_time_min`, disallowed on `tester` Nodes). A **Tester** must have `kind: ecu`.
- **Routing & validation**: Shortest-path inference automatically routes from every `tester` **Node** to every non-`tester` **Node** with `diagnostics{}` unless overridden by an optional `DiagnosticRoute` in `allocations/` (inheriting its **Owner** from the target **Node**’s **Domain** when omitted). Validation emits `Error` **Problems** for duplicate DoIP `logical_address` across the project, derived UDS CAN-TP request/response IDs colliding with authored **Frame** IDs or peer CAN-TP IDs on the same **Network** (while allowing shared functional broadcast IDs such as `0x7DF`), unreachable diagnostic targets, ambiguous paths missing a `DiagnosticRoute`, and protocol-translation hops whose intermediate **Node** does not have **Diagnostic Role** `gateway` or `edge`. Diagnostic traffic is never charged to driving-state network bandwidth **Budgets**.
- **Reprogramming Budget & `Diagnostic Paths` overlay**: Configure project-level transfer `efficiency` (default `0.5`, in `(0, 1]`) and `warning_pct` / `error_pct` thresholds (default `80%` / `100%`) under `budgets.reprogramming` in `arction.yaml` (`schema_version: 2`, with configurable `reprogramming_budget_warning` and `reprogramming_budget_exceeded` rule severities). `arction-core` computes each target **Node**'s estimated reprogramming time as `image_mb × 8 ÷ (nominal path bottleneck capacity × efficiency)` (using nominal Link/Network capacity without subtracting driving-state load and with zero leakage into network bandwidth **Budgets**), reports `Reprogramming Budget` in `arction-cli check` (human & JSON), `build-pages` `model.json`, `arction-cli diff` / `pr-review.yml`, and Desktop **Local Impact Preview**, and displays a dedicated **Reprogramming Budget** section in the **Budget** Dashboard (strictly separate from **Problems**). On **Communication Topology** (both Desktop and Pages), toggle **Diagnostic Paths** to highlight Testers, `gateway`/`edge` translation **Nodes**, targets, and resolved/explicit `DiagnosticRoute` paths with click-to-trace focus and consistent status colors across canvas, Inspector, and dashboard.
- **Semantic diff, Impacted Teams, Matrix & Desktop authoring**: `arction-cli diff` and Desktop **Local Impact Preview** surface changes to `Node.diagnostics{}` and `DiagnosticRoutes` alongside before → after **Reprogramming Budget** deltas and status transitions, and report impacted Tester, downstream target, route, and CAN-bus **Teams**. Open **Communication Matrix → Diagnostics** (in Pages or Desktop) to inspect target **Nodes**, **Diagnostic Role**, DoIP logical addresses & routing activation, derived UDS CAN-TP rows, UDS capability summaries, and resolved Tester→target paths—filterable by **Network**, **Domain**, and **Team**, with row clicks jumping to the Inspector and YAML. In Desktop, edit `Node.diagnostics{}` (including `reprogramming.image_mb` and `reprogramming.max_time_min`) inside the Node Inspector, click **Settings…** in the **Reprogramming Budget** dashboard section to edit `arction.yaml` reprogramming `efficiency`/thresholds, or click **+ Add DiagnosticRoute** in the Matrix toolbar—all with live validation hints and comment-preserving minimal-diff YAML write-back.

### Time-Sensitive Networking (schema v2)

Open **Communication Topology → TSN** in Desktop or Pages to see gPTP domains, grandmasters (GM), port roles and Qbv/Qav indicators. Solid and dashed lines distinguish FRER members. Shared links are orange. When several routes share wiring, use **FRER route** to inspect one stream at a time. The legend flags undeclared shared points. Hover over a path label to see its ordered Links, including implicit Network attachments. In Desktop, select a Problem and choose **View in YAML** to inspect its source.

The [small TSN project](tests/fixtures/tsn) is a complete example. Use the same fields in Desktop or YAML.

| Desktop editor | Declaration |
| --- | --- |
| Ethernet Network | Select a **Grandmaster Node** and a gPTP domain number (0–255) under `ethernet.gptp`. |
| Node → Manage Ports | Set `ethernet.gptp_role` on attached ports. Grandmaster ports use `master`. A peer can be `slave` or `passive`. Edit gates and credit reservations under `ethernet.tsn`. |
| Interface | Enter a **TSN Stream ID** and traffic class (0–7) under `tsn_stream`. Clear the ID to remove the stream. |
| InterfaceRoute | Keep the primary `path`, add ordered replica paths in `redundant_paths`, then list the shared Node and Link IDs in `shared_points`, including common endpoints. |

For example, the following Ethernet port participates in a gPTP domain and shapes two traffic classes.

```yaml
id: eth0
technology: ethernet
max_bandwidth_mbps: 1000
ethernet:
  vlan_network: net-a
  gptp_role: master
  tsn:
    qbv:
      cycle_us: 1000
      gates:
        - {queue: 6, open_us: 0, close_us: 200}
        - {queue: 2, open_us: 200, close_us: 500}
    cbs:
      - {queue: 2, idle_slope_pct: 10}
```

- **gPTP** requires a directed clock path from the grandmaster to each active Node in the Network. Each downstream Node has one upstream slave port and may serve other Nodes through master ports. Passive ports do not forward the clock.
- **Qbv** windows are half-open intervals within a positive cycle. Adjacent windows can touch. For each path, matching egress cycles must divide the longest matching cycle and, when `rate_hz` is available, the stream period.
- **Qav** reserves a percentage of the port rate per queue. The sum must fit both 100% and the bound Link capacity. A 10% reservation on this port consumes 100 Mbps. Missing port rates fall back to Link capacity.
- **Latency** is checked independently for each member against `max_latency_ms`. Inferred routes use the same VLAN-compatible path as the Network Budget. The estimate adds one matching Qbv cycle per egress and, where payload size and positive Link capacity are known, `8 × payload_bytes / capacity_mbps` microseconds per Link. These static checks do not synthesize schedules or guarantee a response time under load.
- **802.1CB FRER** members must connect the same producer and consumer over acyclic Ethernet paths. Desktop filters replica hops to Ethernet paths that can still reach the selected consumer on a common VLAN. The Network Budget counts the stream once per distinct traversed resource. Replicas ending at a different Node report a Problem and add no load. Run `arction-cli check tests/fixtures/tsn` to validate the example.

#### Configuring the FRER protection segment

On a schema v2 **InterfaceRoute**, add at least one **Redundant Path**, then select **Enable FRER recovery**. Choose two Nodes common to every member in producer-to-consumer order. Desktop writes the optional `frer` block below. Existing routes without this block keep their previous path and shared-point checks.

```yaml
frer:
  replication_node: node-zcu-front
  elimination_node: node-zcu-rear
  max_differential_delay_us: 2000
  sequence_recovery:
    algorithm: vector
    history_length: 64
    reset_timeout_ms: 100
```

All six values are required when the block is present. Every member still describes an end-to-end path. Its Links before replication and after elimination must match across members. The protected segments must differ. Include every shared Node and Link in `shared_points`, including the two endpoints of the protected segment. In **Communication Topology → TSN**, **Replicate** and **Eliminate** mark those Nodes. The legend shows the configured delay limit and recovery settings for the selected route.

Arction applies these static consistency checks.

- **Delay** compares the slowest and fastest segment between the two Nodes using the same egress cycles and known serialization times as the latency check. The difference must fit the positive `max_differential_delay_us` limit. The calculation excludes common ingress and egress Links. The Interface latency check still covers the full path.
- **Recovery** requires a positive integer history length and a reset timeout in milliseconds strictly longer than the configured delay limit. **Match** retains one sequence number. If `rate_hz` is known, the delay limit must be shorter than one period for Match.
- **Vector** retains the current sequence number and a window for delayed frames. For periodic traffic Arction assumes one frame per period and requires at least `1 + ceil(max_differential_delay_us × rate_hz / 1,000,000)` entries. Media streams declared only by bandwidth have no known period, so Arction skips rate-dependent checks. Select a window based on actual frame timing and burst behavior.

These checks describe the architecture. They do not configure device firmware or model queueing jitter, loss or recovery under load.

## Upgrading to 1.0.0

Keep `schema_version: 1`. The allowed `NodeKind` values are `ecu`, `switch`, `sensor`, `actuator`, and `pdu`. Change `central_compute`, `zone_controller`, and `gateway` to `ecu` for controllers. Use `switch` for switching hardware. Preserve IDs so allocations and links keep working. Refresh the checked-in schemas with `arction-cli export-schema` from the project root and run `arction-cli check .`.

**Modeling Completeness** and **Model Validation** answer different questions. Minimal Starter has a working Ethernet link and an unattached Front CAN-FD Bus. Click **Unattached** in the Setup Guide to locate it, then create a Link to the bus. A Network with no Links triggers the default warning `unattached_network`. Set `rules: {unattached_network: off}` in `arction.yaml` to silence the warning. Communication remains incomplete until every declared Network has a Link or the unused Network is removed.

### Reviewing a vehicle

- **Communication Topology** arranges branches by wiring. Six or more shared buses start folded. Expand the node count on a bus to inspect its branch, or select one or more shared buses to filter the diagram. **Focus** follows a selection. Use the MiniMap to pan and zoom, then **Back to Overview** to reset the view.
- **Communication Topology** and **Power Topology** hide devices with no Link or PowerChannel in that view. An integrated switch stays inside its host in the communication diagram and appears separately in the power diagram only when it has its own power connection. The count beside **Show unconnected nodes** follows the Domain and Team filters.
- To wire a device in Desktop, turn on **Show unconnected nodes** and drag from a connection handle. Dashed cards appear on the right unless they have saved positions. Selecting a hidden device in **Elements** or creating a device temporarily reveals it in the current view. The device remains visible once connected. These controls affect only the diagram. Budgets, validation and traceability still use the full model.
- **Logical Interfaces** groups functions by Domain. **Interface Edges** defaults to **On Select** from 30 nodes or 25 functions. Choose **All** for a complete edge map. In **Power Topology**, fold a rail or upstream feed to inspect the remaining supply paths.
- **Budget** keeps **Problems** above the scrolling list. The active view determines which budgets open first. Bus access links have a separate summary. Sort by severity and utilization or by ID. Click a row to open its Inspector and locate the entity. Power values follow the selected PowerMode.
- **+ Add InterfaceRoute** prioritizes ambiguous cross-node paths. Check the producer and consumer allocations, select the remote target and review the suggested shortest path. The selector lists up to 32 equal-cost paths. You can also build a custom path. A single shared-bus hop covers all remote consumers. For a specific consumer on a shared bus, the form suggests both attachment Links. An intra-node interface uses zero external hops.

### Highlighting Ethernet wiring

In **Communication Topology**, connect two device ports with a **Link**. If either port already specifies a **VLAN Network**, the Link can inherit it. The canvas draws the physical Link directly between the devices. Ethernet Networks group Links for VLAN configuration, routing and bandwidth budgets. They have no canvas card or connection handle. Shared buses such as CAN-FD and LIN still appear as rails.

1. Select an Ethernet Network in the **Networks** bar or Explorer. Its devices, ports and Links light up while unrelated wiring stays visible. The Inspector shows the Network configuration and Budget retains its utilization.
2. Choose a **VLAN** by VID or name to narrow the highlight within that Network. The counts reflect the devices, ports and Links on the diagram. A provisioned spare port can light up before it has a cable.
3. Choose **Focus** to show only matching Links. **All VLANs** restores the whole Network highlight. **All** clears the Network selection and **Back to Overview** resets the view.

A highlighted Link permits the selected VID under its allowlist and both endpoints' VLAN and tagging settings. Unspecified membership adds no restriction. A configured member port stays highlighted even when a restriction blocks its Link. Highlighting shows configuration. Use Interface routes to check end-to-end paths.

### Protocol and timing declarations

Define VLANs **once per Ethernet Network**. In Communication Topology click **+ Add Network**, choose Ethernet, then use **+ VLAN** to create the catalog. In the switch Inspector, open **Manage Ports…**, choose the **VLAN Network** and select the same **Untagged VLAN (PVID)** for multiple ports. Select additional **Tagged VLANs** for a trunk. The Network Inspector lists members by VID and links back to their Nodes.

For point-to-point Ethernet, bind the actual ports using **From Port** and **To Port**. Leave **Network** on **(inherit: net-backbone)** to follow the port configuration. Existing Links also inherit on load. The editor keeps `Link.network` absent in YAML until you explicitly select a Network.

- If one endpoint declares `ethernet.vlan_network`, or both declare the same Network, the Link and its other endpoint can use that catalog. Inherited Links count toward Network attachment, VLAN highlighting and routed bandwidth.
- If the endpoints disagree, the editor names both ports and Networks and blocks saving. In **Manage Ports…**, align the two catalogs or clear the incorrect assignment. An explicit Link Network must agree with the ports.
- With no catalog at either end, a direct Link can remain independent. A VID alone cannot identify a Network. An unwired port alone leaves the Network unattached. Shared bus taps still require an explicit Network.

CAN-FD bitrates can also be declared on CommunicationPorts. The following snippets illustrate the optional protocol fields.

```yaml
# On a CAN-FD Network
technology: can_fd
can_fd: {arbitration_bitrate_kbps: 500, data_bitrate_kbps: 2000}
---
# On an Ethernet Network
id: net-backbone
technology: ethernet
ethernet:
  vlans: [{id: 10, name: ADAS}, {id: 20, name: Cockpit}]
  queues: [{id: 6, name: Control, vlan_id: 10}]
---
# On a switch Node
id: node-switch
ports:
  - {id: p1, technology: ethernet, ethernet: {vlan_network: net-backbone, pvid: 10}}
  - {id: p2, technology: ethernet, ethernet: {vlan_network: net-backbone, pvid: 10}}
  - {id: uplink, technology: ethernet, ethernet: {vlan_network: net-backbone, pvid: 10, tagged_vlans: [20]}}
  - {id: spare, technology: ethernet, ethernet: {vlan_network: net-backbone, pvid: 10}}
---
# The uplink Link inherits net-backbone from node-switch.uplink
from_node: node-ccu
from_port: eth0
to_node: node-switch
to_port: uplink
ethernet: {allowed_vlans: [10, 20]}
---
# On an Interface
max_latency_ms: 20
vlan_id: 10
priority: 6
```

CAN-FD requires positive arbitration and data rates with data at least as fast as arbitration. Explicit `max_bandwidth_mbps` takes precedence. Without it the CAN-FD Network above has a 2 Mbps budget. Capacity sets the default display unit. It is kbps below 1 Mbps, Mbps below 1000 Mbps and Gbps thereafter. A nonzero load smaller than 0.01 in that unit gets its own smaller unit, down to `bps`. For example, a small stream on a gigabit link reads `2 Mbps / 1 Gbps`. A LIN row at 10% reads `1.92 / 19.2 kbps (10.0%)`.

VLAN IDs range from 1 to 4094. VID uniqueness applies within one Network catalog. Different Networks can reuse a VID. A port can use its Link's resolved Network or specify a catalog in advance.

- `pvid` assigns one untagged VLAN. `tagged_vlans` lists distinct tagged VIDs and excludes the PVID. A tagged-only trunk is valid. Omitting both leaves port membership unspecified.
- **Restrict allowed VLANs** writes `allowed_vlans` on a Link. Omission imposes no extra restriction. An empty list blocks all VLANs. Both configured endpoints of a point-to-point Link must agree on tagging for each routed VID.
- Queues are configured independently of membership. Queue IDs and priorities range from 0 to 7. VLAN and queue names are optional. A queue can reference a Network VLAN. Assigning a queue never adds the port to that VLAN.

**Migration from the v1 preview** — move any port or Link `ethernet.vlans` definitions to their Network, resolving conflicting names. Replace each port list with its untagged and tagged references and each Link list with `allowed_vlans`. Re-export schemas with `arction-cli export-schema` and run `arction-cli check .`. The old lists do not specify tagging, so this migration needs a choice for each port.

### Checking VLAN reachability

Arction checks each cross-node Interface, even with zero bandwidth demand. One VID must work across all Ethernet hops and remote consumers. Each Network catalog, Link allowlist and configured port narrows the choices. On a given wire both configured endpoints must carry that VID in the same mode. A switch may receive a tagged frame and forward it untagged on another Link.

| Configuration | Result |
|---|---|
| Explicit `vlan_id` | Require that VID. A catalog, Link or port that excludes it produces `undeclared_vlan`. |
| No VID and no VLAN constraints | Use ordinary physical routing. |
| One usable VID | Show **Inferred VLAN** in the Inspector and include `vlan_id` in the resolved route. The source YAML stays unchanged. |
| Several usable VIDs on one path | Warn with `ambiguous_vlan`. Set `vlan_id` on the Interface to choose one. |
| No common VID | Report `vlan_unreachable` with the affected Links. |
| Incompatible tagging blocks the VID | Report `vlan_tag_mismatch` with both ports and their tag modes. |

Automatic routing and Desktop's **InterfaceRoute** editor consider only VLAN-compatible paths. A longer working path can win over a blocked shortcut. Equal-cost alternatives still require an explicit path. If no compatible path exists, check the Link allowlists and the ports on both ends. An explicit path stays in the model and budget while you correct it. An unsuccessful automatic route adds no bandwidth.

Every traversed Ethernet Network must declare the Interface VLAN. Where a Network, Link or port lists queues, the Interface priority must match a queue and any VLAN it specifies. Follow the links in **Protocol & Timing Constraints** to inspect routed traffic by VLAN and priority. A positive maximum latency records intent. Signal, frame and service scheduling, worst-case response time analysis and LIN frame schedule tables are deferred to v2.

## Workspace Layout

```text
arction/
├── crates/
│   ├── arction-core/   # Core domain model, YAML loader/editor, validator, budget, layout & diff engine
│   └── arction-cli/    # Standalone CLI for local use and GitHub Actions
├── packages/
│   └── ui/             # Shared TypeScript/React views and dashboard components
├── apps/
│   ├── pages/          # Static read-only web viewer for GitHub Pages
│   └── desktop/        # Tauri v2 desktop application (local authoring & live reload)
├── scripts/
│   └── release/        # CLI, desktop and Pages packaging and SHA-256 scripts
├── tests/              # Cross-component E2E tests and shared YAML fixtures
└── .github/            # CI, release pipelines, and reusable workflows
```

## Quick Start

### Run the CLI

```bash
# Scaffold a new offline Architecture Project (blank or minimal 4-layer baseline)
cargo run -p arction-cli -- init ./my-vehicle-arch --template minimal --with-workflows --with-gitignore
cargo run -p arction-cli -- init ./my-blank-arch --template blank --id my-blank-arch --name "My Vehicle E/E"

# Validate an Architecture Project and report Network, Power, and Compute Budgets
cargo run -p arction-cli -- check tests/fixtures/minimal-project
cargo run -p arction-cli -- check tests/fixtures/minimal-project --format json

# Compare two revisions (local directories or Git refs) for semantic diffs, Budget deltas, and Impacted Teams
cargo run -p arction-cli -- diff --base main --head HEAD --format markdown
cargo run -p arction-cli -- diff --base main --head HEAD --format json
cargo run -p arction-cli -- diff --repo /path/to/arch-repo --base main --head . --format markdown

# Preview or apply deterministic draft Packing for unpacked cross-Node Interfaces (schema v2)
cargo run -p arction-cli -- pack /path/to/ee-arch-example3 --suggest
cargo run -p arction-cli -- pack /path/to/ee-arch-example3 --suggest --format json
cargo run -p arction-cli -- pack /path/to/ee-arch-example3 --suggest --apply

# Export the derived Communication Matrix (export-only, never written back to YAML)
cargo run -p arction-cli -- export-matrix /path/to/ee-arch-example3 --format csv --out communication-matrix.csv
cargo run -p arction-cli -- export-matrix /path/to/ee-arch-example3 --format xlsx --out communication-matrix.xlsx
cargo run -p arction-cli -- export-matrix /path/to/ee-arch-example3 --format html --out communication-matrix.html
cargo run -p arction-cli -- export-matrix /path/to/ee-arch-example3 --format dbc --out exports/
cargo run -p arction-cli -- export-matrix /path/to/ee-arch-example3 --format ldf --out exports/
cargo run -p arction-cli -- export-matrix /path/to/ee-arch-example3 --format dbc --network net-canfd-front --out front.dbc

# Export or verify Draft-07 JSON Schema documents for VS Code YAML IntelliSense & CI validation
cargo run -p arction-cli -- export-schema --out-dir .arction/schemas
cargo run -p arction-cli -- export-schema --out-dir .arction/schemas --check

# Generate or verify .github/CODEOWNERS from resolved file-level entity Owners
cargo run -p arction-cli -- sync-codeowners tests/fixtures/minimal-project
cargo run -p arction-cli -- sync-codeowners tests/fixtures/minimal-project --check

# Compile an Architecture Project (plus optional .arction/views/*.layout.yaml overrides) into model.json
cargo run -p arction-cli -- build-pages tests/fixtures/minimal-project --out apps/pages/public/model.json
cargo run -p arction-cli -- build-pages /path/to/ee-arch-example2 --out dist-pages

# Assemble a complete ready-to-deploy static GitHub Pages directory from a prebuilt arction-pages-ui bundle (dir or .tar.gz), optionally precomputing multi-version diff.json comparisons
cargo run -p arction-cli -- build-pages /path/to/ee-arch-example2 --ui-bundle dist/arction-pages-ui-v2.7.0.tar.gz --out dist-site
cargo run -p arction-cli -- build-pages /path/to/ee-arch-example3 --ui-bundle dist/arction-pages-ui-v2.7.0.tar.gz --compare 7c2202c --compare 5ccb288 --out dist-site
```

Desktop and Pages list validation errors and warnings under **Problems**. Both `check --format json` and the Pages `model.json` expose them in the top-level `problems` array. Update scripts to read this field and rebuild existing Pages sites with matching CLI and viewer versions. There is no compatibility alias. If you track generated schemas, run `arction-cli export-schema --out-dir .arction/schemas` to refresh the threshold descriptions.

`arction-cli check` validates an Architecture Project and reports quantitative **Budgets** (human-readable or JSON) with configurable `Warning` / `Error` thresholds and rule severities in `arction.yaml`:

- **Structure, References & Ownership**: Schema version, globally unique slug IDs (including `ComputePartition` IDs across all `Nodes`), non-empty names, valid `Team.github_team` syntax, cross-file references, port-conflict checks (including cross-network shared-bus port clashes), `Domain` → `Team` owner inheritance, and source file/line locations on semantic and budget **Problems**.
- **Network Budget**: Intra-`Node` zero-load handling, unique shortest multi-hop path inference across gateways/switches, explicit `path` overrides, and per-`Network`/per-`Link` average & peak bandwidth utilization.
- **Multi-Mode Power Budget**: Default (`sleep`, `standby`, `normal`, `peak`) or project-customized `power_modes`, per-mode `power_w` / `current_a` draw, arbitrarily nested cascading `PowerChannel` → `PowerRail` rollup with optional DC-DC `efficiency`, N-1 worst-case 100% sizing by default on multi-fed redundant `Nodes` (or explicit `share_ratio`), per-mode capacity limits (`mode_limits`, e.g., `sleep` dark-current budgets), and **Problems** with `Error` severity for power topology cycles and voltage-domain mismatches.
- **Compute Partition Budget & Orphan Checks**: Single-pool or multi-`ComputePartition` `Nodes` across typed unit-suffixed dimensions (`cpu_cores`, `ram_mb`, `flash_mb`, `npu_tops`), per-`Node` and per-`ComputePartition` utilization reporting against configurable `Warning` / `Error` thresholds, **Problems** with `Error` severity for missing/invalid partition references and duplicate function allocations, and configurable warnings for unallocated `LogicalFunctions` (`unallocated_function`) and orphaned `Interfaces` (`interface_missing_producer`, `interface_no_consumers`).
- **Offline Project Scaffolding (`init <dir>`)**: Choose `--template blank` for a project with zero problems. The `minimal` template places both starter functions on `node-ccu` so their Signal stays local and `link-ccu-zone-front` carries no traffic. The only warning is the unattached **Front CAN-FD Bus**, which you can select directly from the Setup Guide. Both templates use `arction-core` (`InitProjectRequest`, `preview_init_project`, `init_project`) and support metadata flags (`--id`, `--name`, `--description`), default-on `.arction/schemas/*.schema.json` + `.vscode/settings.json` (`--no-schemas` to disable) and `.github/CODEOWNERS` (`--no-codeowners` to disable), and optional `.github/workflows/{pr-review,deploy-pages}.yml` (`--with-workflows`) and `.gitignore` (`--with-gitignore`). Pre-validates in a staging directory before writing, allows empty directories or pre-cloned repositories with non-conflicting files (such as `.git/`, `README.md`, `LICENSE`), refuses to overwrite existing `arction.yaml` or any scheduled file, and never invokes `git init` or modifies `.git/`. Both templates report a conflict for existing `.yaml` or `.yml` files anywhere under `communication/` because v2 loads them automatically. They also reject symbolic links at or below `communication/` to avoid following links during the scan.
- **JSON Schema Export (`export-schema`)**: Emits deterministic Draft-07 JSON Schema documents (`arction.schema.json`, `teams.schema.json`, `logical.schema.json`, `communication.schema.json`, `nodes.schema.json`, `networks.schema.json`, `power.schema.json`, `allocations.schema.json`) enforcing strictly typed unit-suffixed numeric fields so VS Code YAML language servers provide autocomplete and inline validation.
- **`CODEOWNERS` Sync (`sync-codeowners [--check]`)**: Derives deterministic `.github/CODEOWNERS` rules from resolved file-level entity **Owners** using each **Team**'s `github_team` handle, and in `--check` mode exits with code `3` and a line diff whenever `.github/CODEOWNERS` drifts out of date (distinct from exit code `1` on load or ownership errors and exit code `2` on CLI argument errors). Uses semantic-only loading (`load_semantic_project`) so malformed visual `.arction/views/*.layout.yaml` files do not block `CODEOWNERS` verification.
- **Semantic Diff & Impacted Teams (`diff --base <ref|dir> --head <ref|dir>`)**: Compares two **Architecture Project** revisions (local directories, Git refs, or mixed ref-vs-working-tree via `--repo`, including `v1 → v2` cross-schema comparisons) using semantic-only loading (`load_semantic_project`, isolated from visual `.arction/views/*.layout.yaml` errors) to emit deterministic JSON or PR-ready Markdown reports covering entity additions/modifications/deletions across Governance, Logical, Communication (`DataElement`, `PDU`, `SignalMapping`, `Frame`, `ScheduleTable`, `SocketConnection`, `ServiceBinding`), Physical, and Allocation layers, before→after Network/Link, per-**PowerMode** PowerRail/PowerChannel, and Node/ComputePartition **Budget** deltas (highlighting newly introduced or resolved `Warning`/`Error` states), and separated Direct Changes (**Owners**) vs. indirectly Impacted **Teams** (including integrated `switch` ↔ host `Node` relationships and explicit consumer causal explanations for Frame ID, SignalMapping bit offset, SocketConnection endpoint/VLAN, and ServiceBinding ID/version/QoS changes).
- **Communication Matrix Export (`export-matrix [path] --format csv|xlsx|html|dbc|ldf [--out <file|directory>] [--network <id>]`)**: Uses semantic-only loading (`load_semantic_project`, isolated from visual `.arction/views/*.layout.yaml` errors) to derive a single canonical, export-only **Communication Matrix** covering CAN/CAN-FD, LIN (including **ScheduleTables**), Ethernet UDP/TCP (**SocketConnections**, preserving full **DataElement** scaling/range/units/`enum` values and **PDU** `e2e`/`secoc` protection without segment-count columns), SOME/IP, DDS, and derived UDS diagnostics + **Reprogramming Budget** summary. Rejects unknown `--network` IDs, emits deterministic RFC 4180 CSV, multi-sheet XLSX (one sheet per protocol plus `Diagnostics` with numeric budget cells), or fully self-contained HTML with zero external CDN dependencies, and refuses writing into `.yaml`/`.yml` files (including symlinks).
- **Static Pages Bundle Compiler (`build-pages [path] [--ui-bundle <dir|tar.gz>] [--compare <ref>…] --out <file|dir>`)**: Compiles an **Architecture Project** plus any decoupled `.arction/views/*.layout.yaml` coordinate overrides into a deterministic, host-path-free `model.json` bundle containing the project layers, resolved **Owners**, pre-computed Network/Power/Compute/**Reprogramming Budgets** across all **PowerModes**, **Problems**, and upstream/downstream traceability indexes, and bundles static CSV, XLSX, and HTML matrix exports (`exports/communication-matrix.{csv,xlsx,html}`) and per-bus DBC/LDF files alongside `model.json`. Passing one or more repeatable `--compare <ref>` flags precomputes deterministic `comparisons/<id>/diff.json` files and a `comparisons/index.json` manifest (referenced from `model.json`) for each `<ref> → current` pair using `arction-core`'s semantic diff engine—supporting cross-schema (`v1 → v2`) diffs, communication entities, TSN fields, diagnostics, and **Reprogramming Budget** deltas—without shipping WebAssembly or historical full models. When `--ui-bundle <path>` is provided (either an unpacked `apps/pages/dist` directory or a release `arction-pages-ui-<tag>.tar.gz` archive), `build-pages` safely unpacks the UI assets into `--out <dir>`, writes the compiled `model.json`, bundled matrix exports, optional `comparisons/`, and `.nojekyll`, and produces a ready-to-deploy static site that works cleanly under any repository sub-path (e.g., `/<repo-name>/`).
- **Comment-Preserving YAML Edit Engine, Decoupled Layouts & Source Spans (`arction-core`)**: Provides public Rust APIs (`create_entity`, `update_entity`, `patch_entity`, `delete_entity`) that apply format- and comment-preserving partial YAML edits across Governance, Logical, Physical, and **Allocation** files—retaining human comments (inline and block), blank lines, key ordering, and line endings for minimal single-hunk `git diff` while strictly forbidding visual coordinate fields (`x`, `y`, `width`, `height`) in semantic YAML. Decoupled visual layout APIs (`load_view_layouts`, `load_view_layout`, `write_view_layout`, `upsert_view_node_layouts`, `remove_view_node_layouts`, `reset_view_layout`) persist deterministically sorted overrides under `.arction/views/<view>.layout.yaml` and merge them cleanly during both `load_project` and `build-pages`. Every parsed entity also carries exact 1-indexed `SourceSpan` (`start_line..=end_line`) and `EntityLocation` metadata for IDE jump-to-source navigation.

### Static Read-Only Pages Viewer (`packages/ui` & `apps/pages`)

`apps/pages` bundles `@arction/ui` into an offline-safe, zero-CDN static web application (`base: "./"`) that loads `./model.json` and renders in strict read-only mode (no editing, drag-mutating, or save controls):

- **Communication Matrix** displays CAN, CAN-FD and LIN Frames, their mapped Signals, LIN ScheduleTables, Ethernet `SocketConnections` (`Socket (UDP/TCP)` tab with `dynamic` port, `multicast`, and TCP metadata), SOME/IP & DDS `ServiceBindings` (`SOME/IP` and `DDS` tabs with QoS/version Problem indicators), and vehicle diagnostics (`Diagnostics` tab with DoIP logical addresses, routing activation types, derived UDS CAN-TP request/response rows, UDS capability summaries, and resolved Tester→target paths), plus read-only static download links for the bundled CSV, XLSX, and HTML exports (`exports/communication-matrix.{csv,xlsx,html}`) and per-bus DBC/LDF files with zero external network requests.
- **Four interactive diagrams (React Flow + ELKjs)**: Seamless tab switching across **Logical Interfaces** (`LogicalFunctions` and `Signal`/`Service` `Interfaces` with routed budget status), **Communication Topology** (`Nodes`, shared buses and `Links` with Ethernet Network and VLAN highlighting, live bandwidth utilization, integrated switches, `CommunicationPort` PHY/speed badges, and horizontal shared-bus rails), **Power Topology** (cascading `PowerRail → PowerChannel → Node` hierarchies with a synchronized **PowerMode** selector including `sleep` dark current and dual-fed **N-1 Redundant** indicators), and **Allocation & Load** (`Nodes` rendered as containers nesting `ComputePartitions`, integrated switches, and allocated `LogicalFunctions` with multi-dimensional CPU/RAM/Flash/NPU utilization bars). Logical Interfaces, Power Topology, and Allocation & Load apply deterministic ELKjs auto-layout, while Communication Topology applies a deterministic hub-and-bus schematic layout; all four diagrams overlay optional `.arction/views/<view>.layout.yaml` coordinates.
- **Budget Utilization Heatmaps & Traceability Highlighting**: All four diagrams reflect `ok`/`warning`/`error` status colors and badges consistent with `model.json` **Problems**. Clicking any element on the canvas or in the Explorer switches the right panel from **Budget** to the read-only **Inspector** (metadata, budgets, **Problems**, and clickable dependency chips) and highlights its transitive upstream dependency and downstream impact chain across all four diagrams.
- **Global Search & Domain/Team Filtering**: Instant search across all Logical, Physical, and Allocation entities alongside **Domain** and **Team** filters that narrow both the element explorer and active diagram view.
- **Budget Summary Dashboard**: Live Network, multi-mode Power (synchronized with the Power Topology **PowerMode** selector), Compute (including nested **ComputePartitions**), and **Reprogramming Budget** utilization figures, **Problems**, and `Warning`/`Error` counts matching `model.json`.
- **Read-Only Version Comparison View**: When the site is built with `arction-cli build-pages --compare <ref>…` (or `deploy-pages.yml`'s `compare` input), the **Version Comparison** tab lets reviewers pick any precomputed `<ref> → current` pair from `comparisons/index.json` and inspect entity additions/modifications/removals (filterable by change kind and layer, with field-level `before → after` values and jump-to-Inspector), before→after Network/Power/Compute/**Reprogramming Budget** deltas, **Direct Changes**, and **Impacted Teams** with causal reasons—with zero WebAssembly and zero external network requests. Single-revision sites built without `--compare` display a graceful single-revision notice without issuing extra requests. Arbitrary runtime pair comparisons are intentionally out of scope.

### Offline-First Tauri v2 Desktop IDE (`apps/desktop`)

`apps/desktop` wraps `@arction/ui` and `arction-core` in a Tauri v2 desktop application (Linux and Windows first) engineered for 100% offline execution with strict offline CSP (local assets + Tauri IPC only) and zero telemetry:

- **Local Architecture Project Loader & 5-Step New Project Wizard**: Open any local **Architecture Project** directory via the native folder picker, direct path input, a CLI path argument (`arction-desktop /path/to/project` or `--project /path/to/project`), or the `ARCTION_PROJECT_PATH` environment variable over Tauri IPC (`open_project`, `reload_project`, `get_git_status`, `close_project`). Start a new vehicle program completely offline from the empty state or **Project → New Project…** via a 5-step initialization wizard backed by `arction-core` IPC (`preview_init_project`, `init_project`): ① target location (with inline directory-picker errors), metadata, and template (`blank` or `minimal`, prompting `Clear to Blank` vs `Keep Physical Backbone` when switching after customizing Step 4), ② editable `Teams` & `Domains` with vehicle domain presets (ADAS, Cockpit, Body, Powertrain, Platform), soft warnings for placeholder `@org/...` `CODEOWNERS` handles, and inline slug/handle validation, ③ `PowerModes`, Network/Power/Compute thresholds (with inline `warning_pct <= error_pct` validation and a collapsible optional **Per-PowerMode Thresholds** section for `budgets.power.modes`), and companion file toggles (`.arction/schemas` + `.vscode/settings.json`, `.github/CODEOWNERS`, optional GitHub Workflows and `.gitignore`), ④ optional initial top-level physical backbone (`Nodes`, Bus `Networks`, `PowerRails`) with per-row `Domain` selectors and `NodeKind`-aware compute defaults (omitting default compute capacity for `switch`, `pdu`, `sensor`, and `actuator`), and ⑤ schema version, live planned-file preview, **Problems**, and conflict protection (refusing to overwrite existing `arction.yaml` and performing zero Git write operations) before opening the created project with live file watching active.
- **Live In-App Setup Guide**: A collapsible **Setup Guide** checklist computes completion 100% live from `BundleModel` across 7 milestones on v1 projects—and 8 milestones on `schema_version: 2` projects with **Communication Packing** under **Modeling Completeness** (Governance `Teams`/`Domains` → Physical `Nodes` → Communication `Links` & optional shared-bus `Networks` → Power `PowerRails` & `PowerChannels` → Logical `LogicalFunctions` & `Interfaces` → `FunctionAllocations` → Communication Packing on v2, listing unpacked cross-**Node** **Interfaces** with clickable jump links to the **Interface** and **Communication Matrix** even when `unpacked_interface` is lowered or `off` → Model Validation kept strictly separate with the total number of **Problems** and separate error and warning counts). Milestone ③ guides adding a second `Node` or Bus `Network` before `Create Link` when prerequisites are missing, Milestone ⑤ keeps `+ LogicalFunction` primary while fewer than 2 `LogicalFunctions` exist (retaining the `+ Interface` quick action), and clicking Model Validation opens the right **Details** dock (if collapsed), switches to **Budget**, and scrolls to **Problems**. Choose **Collapse** to keep a single line of live progress and the next incomplete step above the canvas. Click that line to expand the checklist. The guide auto-opens for newly initialized projects, switches to the target view and opens the corresponding entity creation modal on click, stores dismissal solely in local WebView `localStorage` keyed by `project_path` (never writing guide files into the Git repository), and can be reopened anytime from the header **Setup Guide** button.
- **Workspace controls** — Use **Project** to create, open, or reload a project. The **+ Create** menu includes **Team** and **Domain** in its **Governance** group, along with all architecture entities and relations (including **Network**, matching the Setup Guide and toolbar labels). Toggle **Explorer** and **Details** to enlarge the canvas. Selecting an entity opens the **Inspector** in **Details**. Switch to **Budget** to check utilization without losing the selection. Drag the divider above **YAML Source** to resize the editor.
- **Bidirectional Inspector Forms & Full Entity/Relation Authoring**: Selecting any entity opens an editable structured inspector form using human-readable unit-suffixed labels alongside accessible YAML field keys (`cpu_cores`, `ram_mb`, `flash_mb`, `npu_tops`, `payload_bytes`, `rate_hz`, `avg_mbps`, `peak_mbps`, `max_bandwidth_mbps`, `voltage_v`, `power_w`, `current_a`, `max_current_a`, `max_power_w`, `efficiency`, `share_ratio`), dynamically displaying the resolved `Owner` inheritance target (e.g., `(inherit: domain-adas → team-adas)`) whenever the selected `Domain` declares a `default_owner`. Forms validate inputs client-side and persist comment-preserving minimal-diff YAML atomically via `arction-core` IPC (`patch_entity_fields`, `update_compute_partition`, `set_node_compute_partitions`, `create_entity`, `delete_entity`). `Node` (`power_draw`) and `PowerRail`/`PowerChannel` (`mode_limits`) creation modals and Inspector forms render an inline compact per-`PowerMode` table covering every mode declared in `arction.yaml` (with a per-row `W`/`A` toggle on `Node` to prevent `power_w` vs `current_a` conflicts by construction and highlighting the currently viewed canvas `PowerMode` without hiding remaining modes). Unsaved form drafts are preserved across `PowerMode` switches and external live reloads (with explicit **Reload from Disk** / **Overwrite Disk** choices), entity creation / **New Project** / **Manage Ports…** / **Manage Partitions…** modals share unified dirty-draft close protection (`Escape` / `×` closes immediately when clean and prompts before discarding unsaved edits), and entity creation modals generate collision-free auto-incremented default IDs (`node-1`, `node-2`, …). Cold-standby `share_ratio: 0` is supported, and existing dangling references stay selectable so unrelated edits can still be saved. Use **+ Create**, view toolbars, the Setup Guide, or drag between connection handles to create both top-level entities (`Node`, `Network` for CAN-FD/CAN/LIN/FlexRay or Ethernet, `PowerRail`, `LogicalFunction`, `Team`, `Domain`) and relations (`Interface`, `Link`, `PowerChannel`, `FunctionAllocation`, `InterfaceRoute` with an ordered path builder over existing `Links` and `Networks`)—allowing a complete 4-layer architecture build-out from a `blank` project without hand-editing YAML. On `Node` Inspector, open **Manage Partitions…** for a wide table modal to add, edit, or remove `ComputePartitions` with live Compute **Budget** recalculation, and **Manage Ports…** for a wide table modal with editable descriptions, batch port generation, standard PHY presets with automatic bandwidth fill, and single-click row duplication. Every top-level entity and relation supports safe removal via **Delete** → **Confirm Delete** with a downstream-reference impact summary before confirmation. Changes trigger re-validation and live **Budget** heatmap recalculation.
- **Decoupled Drag-Layout Persistence**: Dragging nodes on any of the four diagrams saves updated coordinates atomically into `.arction/views/<view>.layout.yaml` (or an existing custom-stemmed/``.layout.yml`` file declaring that view) via `upsert_view_layout` and offers a per-view **Reset Auto-Layout** action (`reset_view_layout`), keeping semantic YAML files completely free of visual coordinates (`x`, `y`, `width`, `height`).
- **Collapsible Linked CodeMirror 6 YAML Source Pane**: A collapsible CodeMirror 6 YAML editor pane highlights and jumps to the exact source file and line span (`start_line..=end_line`) of the selected diagram entity, resolves actual discovered `.arction/views/*.layout.{yaml,yml}` paths from the loaded project snapshot, validates manifest and layout YAML before committing atomic saves (`read_project_file`, `write_project_file`, `Ctrl/Cmd+S`), and stays synchronized with both visual edits and external editors without reload loops (via byte-for-byte self-write suppression in the filesystem watcher).
- **Debounced Live File Reload**: A recursive filesystem watcher monitors `.github/CODEOWNERS`, YAML files (`*.yaml`/`*.yml`), `.arction/views/*.layout.yaml` overrides, and Git metadata (`.git/HEAD`, `.git/index`, `.git/packed-refs`, `.git/refs/**`, including parent repositories and Git worktrees) so edits saved from external editors (such as VS Code) automatically reload the model, **Problems**, and active diagram while preserving the active view and selected entity context whenever the entity still exists.
- **Communication Matrix Export (`Export Matrix…`)**: The Desktop **Communication Matrix** toolbar exposes an **Export Matrix…** modal backed by `arction-core` over Tauri IPC (`export_matrix`) with native save-location selection (`Browse…`), optional **Network** scoping, and deterministic CSV, multi-sheet XLSX, self-contained HTML, and per-bus DBC/LDF export without ever writing matrix files into semantic YAML.
- **Read-Only Git Status Bar**: Displays the current Git branch (including detached `HEAD`) and project-scoped modified file count (for the opened **Architecture Project** directory, even when nested inside a larger Git repository) using read-only `git --no-optional-locks` queries, and degrades gracefully (`Not a Git repository`) when opening a non-Git folder.

#### Authoring connections and allocations

- The **Node** Inspector lists each port’s ID, PHY, speed and occupying Links. Use **Manage Ports…** to edit the list. When both selected ports have speeds, the Link form suggests the slower speed. Enter a manual limit to keep it while changing endpoints. Clear it and select a port to resume automatic calculation. On reopening a Link, the form treats a saved limit as manual if it is below both port speeds or if either speed is unknown. A port speed of zero is valid.
- **Allocation** starts with the first unallocated LogicalFunction. A partitioned target requires a ComputePartition and defaults to its first partition. Dragging directly to a partition selects it.
- Filter and check **targets** or **consumers** to select several entries. Search preserves checked entries. Changing the PowerChannel source removes it from the targets.
- For a Signal, choose **Payload × Rate** with an optional `overhead_factor` of at least 1, or **Explicit Bandwidth**. For a Service, clear `bandwidth_mbps` before entering average and peak rates. Peak must be at least the average.

#### Sync CODEOWNERS offline

Save Team, Domain and Owner edits first. When `.github/CODEOWNERS` is missing or differs from the rules generated from saved YAML, the status bar shows **CODEOWNERS out of date**. Click **Sync** to replace that file with the same rules used by `arction-cli sync-codeowners --check`. The command runs offline, including outside Git, and leaves the Git index and history untouched. Moving the entire `.github` directory in or out also refreshes the status. A layout error leaves the last loaded model and its warning visible while sync runs. Hover over **CODEOWNERS unavailable** to see the cause, such as a missing `github_team` handle or an unreadable file. Sync preserves files that cannot be read as UTF-8.

#### Local Impact Preview

With Git on your PATH, open a project in a Git working tree and choose **Local Impact Preview** in the status bar. It compares `HEAD` with the files saved on disk, including staged and unstaged changes and new project files. Save any pending form or YAML edits first. Pick a local or remote-tracking branch from the **Branch** selector (such as `HEAD`, `main`, or `origin/main`), or enter any Git ref or commit expression and press **Compare** or Enter to change the baseline. The report refreshes on project reload. **Refresh** also reads the current working tree on demand.

Review the entity fields, network, power and compute Budget deltas, direct owners and reasons for indirect Team impacts. To reproduce the report with the CLI, run `arction-cli diff --repo /path/to/project --base origin/main --head . --format json`. The preview shows the full Git ref when available. Both tools resolve a bare name such as `main` to a Git ref first, even when a project directory has the same name. To compare a directory in the CLI, specify `./main` or an absolute path.

A change to validation rules can change the project status even when entity and Budget changes are empty. The preview highlights this transition separately.

Remote-tracking refs use the last locally available version. Desktop blocks Git transports, including automatic downloads in partial clones. Fetch missing objects or refs with your Git client before going offline. The standalone CLI follows your Git configuration and can retrieve missing objects on demand. Arction leaves commits, pushes, branch management and merges to that client. Projects outside Git still support editing and validation.

Run or verify the Tauri desktop backend locally (Linux requires `libwebkit2gtk-4.1-dev`, `libgtk-3-dev`, `libayatana-appindicator3-dev`, `librsvg2-dev`, `libxdo-dev`, and `patchelf`):

```bash
# Build desktop frontend assets and verify the Tauri v2 backend & IPC integration tests
pnpm --filter @arction/desktop build
cargo check --manifest-path apps/desktop/src-tauri/Cargo.toml --all-targets
cargo clippy --manifest-path apps/desktop/src-tauri/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml

# Launch the desktop shell against a local Architecture Project
cargo run --manifest-path apps/desktop/src-tauri/Cargo.toml -- /path/to/ee-arch-example2
```

### Reusable PR Review Workflow (`pr-review.yml`)

Consumer architecture repositories can validate pull requests with zero Rust or Node.js toolchain installation by calling `.github/workflows/pr-review.yml`:

```yaml
name: Architecture PR Review

on:
  pull_request:
    branches:
      - main

permissions:
  contents: read
  pull-requests: write

jobs:
  arction-review:
    uses: auto-ee-arch/arction/.github/workflows/pr-review.yml@v2.7.0
    with:
      version: v2.7.0
      project_path: "."
      check_codeowners: true
      auto_request_reviewers: false
      # Optional: override for GHES or air-gapped internal artifact mirrors
      # release_base_url: "https://artifacts.corp.internal/arction/releases"
```

On each pull request, `pr-review.yml`:
- Downloads and SHA-256 verifies the pinned prebuilt `arction-cli` archive from `<release_base_url>/<version>/` (defaulting to GitHub Releases).
- Runs `arction-cli check`, optional `arction-cli sync-codeowners --check`, and `arction-cli diff`.
- Creates or updates a single sticky PR comment showing validation status, a **Validation Problems** section for warnings and errors, semantic entity diffs, before→after **Budget** deltas, Direct Changes, and indirectly Impacted **Teams** with `@mention` handles (and optionally calls the GitHub Pull Requests API when `auto_request_reviewers: true`).
- Links long comments to the complete workflow run summary. Reviews over 1 MiB are available as a Markdown artifact identified by name in that summary.
- Fails the check on **Problems** with `Error` severity or stale `CODEOWNERS` (when enabled), while passing with highlighted `Warnings`.

### Reusable GitHub Pages Deployment Workflow (`deploy-pages.yml`)

Consumer architecture repositories can publish an interactive, read-only GitHub Pages site with zero Rust or Node.js toolchain installation by calling `.github/workflows/deploy-pages.yml`:

```yaml
name: Deploy Architecture Pages

on:
  push:
    branches:
      - main
  workflow_dispatch:

permissions:
  contents: read
  pages: write
  id-token: write

concurrency:
  group: "pages"
  cancel-in-progress: false

jobs:
  arction-pages:
    uses: auto-ee-arch/arction/.github/workflows/deploy-pages.yml@v2.7.0
    with:
      version: v2.7.0
      project_path: "."
      # Optional: 'auto' (default, up to 5 recent tags excluding HEAD), 'none'/'false' to disable,
      # or whitespace/comma/newline-separated Git refs or base..head commit ranges
      # compare: "auto"
      # Optional: override for GHES or air-gapped internal artifact mirrors
      # release_base_url: "https://artifacts.corp.internal/arction/releases"
```

On each run, `deploy-pages.yml`:
- Checks out full Git history (`fetch-depth: 0`, `fetch-tags: true`) when `compare` is active, or a shallow checkout (`fetch-depth: 1`) when `compare` is disabled (`none`, `false`, `off`, `0`, or empty).
- Downloads and SHA-256 verifies both the pinned `arction-cli` binary and `arction-pages-ui` static web archive from `<release_base_url>/<version>/` (defaulting to GitHub Releases) on Linux `x86_64`/`aarch64` runners.
- Resolves comparison base refs from `compare` (`auto` selects up to 5 recent tags pointing to commits earlier than `HEAD` that contain `arction.yaml`; explicit inputs accept tags, branches, commit SHAs, or `base..head` commit ranges) and assembles the static GitHub Pages directory via `arction-cli build-pages --ui-bundle <archive> [--compare <ref>…] --out <dir>` with relative asset paths so the site loads cleanly under any GitHub Pages repository sub-path (`/<repo-name>/`) with zero external network dependencies.
- Uploads the assembled site artifact (`actions/upload-pages-artifact`) and deploys to GitHub Pages (`actions/deploy-pages`), while leaving the `pages` concurrency group to the caller workflow to avoid caller/callee concurrency conflicts.

### Prebuilt Releases (`release.yml`)

Push a version tag such as `v2.7.0` to build and publish the following assets via `.github/workflows/release.yml` (which uses `contents: read` by default and scopes `contents: write` exclusively to the `publish-release` job). Every release archive and desktop installer bundles `LICENSE` and `COMMERCIAL_LICENSE.md`. Pushes to `main` (versioned as `main-<short-sha>`) and manual runs build and upload the same artifacts to GitHub Actions without publishing a GitHub Release.

- Linux `x86_64` (`arction-cli-<tag>-linux-x86_64.tar.gz`)
- Linux `aarch64` (`arction-cli-<tag>-linux-aarch64.tar.gz`)
- Windows `x86_64` (`arction-cli-<tag>-windows-x86_64.zip`)
- CLI SHA-256 manifest (`arction-cli-<tag>-SHA256SUMS.txt`)
- Static Pages UI bundle (`arction-pages-ui-<tag>.tar.gz`)
- Pages UI SHA-256 manifest (`arction-pages-ui-<tag>-SHA256SUMS.txt`)
- Linux desktop `x86_64` (`arction-desktop-<tag>-linux-x86_64.AppImage` and `.deb`)
- Windows desktop `x86_64` (`arction-desktop-<tag>-windows-x86_64.msi` and `.exe`)
- Desktop SHA-256 manifest (`arction-desktop-<tag>-SHA256SUMS.txt`)

Verify the downloaded installer against the matching manifest before transferring it offline. On Linux, run `sha256sum --ignore-missing -c arction-desktop-<tag>-SHA256SUMS.txt` from the download directory and check that your file reports `OK`. Make the AppImage executable with `chmod +x` before launch. For a disconnected Debian install, pre-stage GTK 3 and WebKitGTK 4.1 runtime dependencies. On Windows, compare `Get-FileHash <installer> -Algorithm SHA256` with the manifest. Both Windows installers include the offline WebView2 installer. Git is a separate prerequisite for Git status and impact preview.

To build native installers after installing development dependencies, run `pnpm exec tauri build --bundles appimage,deb` on Linux or `pnpm exec tauri build --bundles msi,nsis` on Windows from `apps/desktop`. The build may download bundling tools. Outputs are under `src-tauri/target/release/bundle/`. The release matrix selects runners. The `desktop_installers` table in `scripts/release/common.sh` maps each platform to its Tauri targets and asset extensions. Publishing requires every listed installer and uses the verified SHA-256 manifest to select the files. macOS packaging is deferred.

Release filenames keep the original `v*` tag. The internal installer version uses the numeric major, minor and patch components, filling missing components with zero. For example, `v1.2` produces version `1.2.0`. Tags with no numeric version use the version in `tauri.conf.json`. Use a distinct three-part version for each production upgrade because tag suffixes alone do not change the installer version.

### Continuous Integration (`ci.yml`)

Pull requests and pushes to `main` trigger `.github/workflows/ci.yml` with minimal read-only permissions (`contents: read`) and concurrency cancellation for superseded PR runs across four independent jobs:

- **Rust Workspace (`rust`)**: Runs `cargo check --workspace --all-targets`, `cargo clippy --workspace --all-targets -- -D warnings`, and `cargo test --workspace` with Cargo caching (`Swatinem/rust-cache`).
- **Frontend Workspace (`frontend`)**: Installs workspace dependencies with `pnpm install --frozen-lockfile` and `pnpm` store caching, then runs `pnpm typecheck`, `pnpm lint`, `pnpm test`, and `pnpm build`.
- **Cross-Component E2E (`e2e`)**: Builds `arction-cli` and the frontend bundles (`@arction/pages` and `@arction/desktop`), typechecks `tests/tsconfig.json`, installs Playwright Chromium with OS dependencies, and runs `pnpm test:e2e` (CLI integration fixtures, reusable workflow contract tests, CI workflow contract tests, Playwright Pages E2E checks, and Playwright Desktop offline zero-network checks). The desktop authoring suite builds the Rust `ipc_bridge` example and forwards browser requests to the desktop command handlers through Tauri’s mock runtime. It checks files and **Problems** in a temporary Git repository with Chromium offline. On Linux, `strace -f` also follows the Rust bridge and its child processes, including Git. The tests fail on IPv4 or IPv6 socket attempts, including failed connections.
- **Tauri Desktop (`desktop`)**: Runs a Linux (`ubuntu-24.04`) and Windows (`windows-latest`) matrix that installs Tauri v2 system libraries on Linux, builds `@arction/desktop`, and verifies `cargo check --manifest-path apps/desktop/src-tauri/Cargo.toml --all-targets`, `cargo clippy --manifest-path apps/desktop/src-tauri/Cargo.toml --all-targets -- -D warnings`, and `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml`.

### Local Development & Verification

Run natively (requires Rust toolchain and `pnpm@10.6.5`; Linux Tauri builds also require WebKit2GTK/GTK3 dev packages and Linux E2E tests require `strace`):

```bash
# Rust workspace
cargo check --workspace --all-targets
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace

# Frontend & Cross-Component E2E
pnpm install
pnpm exec playwright install chromium
pnpm typecheck
pnpm lint
pnpm test && pnpm build
cargo build --bin arction-cli
pnpm exec tsc -p tests/tsconfig.json
pnpm test:e2e

# Tauri Desktop backend & IPC tests
cargo check --manifest-path apps/desktop/src-tauri/Cargo.toml --all-targets
cargo clippy --manifest-path apps/desktop/src-tauri/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml
```

Rebuild the dev container after changes to `Dockerfile.dev` so it includes `strace`. To verify inside the container, run

```bash
docker compose build dev
docker compose run --rm dev bash -lc "cargo check --workspace --all-targets && cargo clippy --workspace --all-targets -- -D warnings && cargo test --workspace && pnpm install --frozen-lockfile && pnpm typecheck && pnpm lint && pnpm test && pnpm build && pnpm test:e2e && cargo check --manifest-path apps/desktop/src-tauri/Cargo.toml --all-targets && cargo clippy --manifest-path apps/desktop/src-tauri/Cargo.toml --all-targets -- -D warnings && cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml"
```

### Integration test fixtures

Run `pnpm build && pnpm test:e2e` with just this checkout. CI and local runs use the same [fixtures](tests/fixtures). The [budget-warnings](tests/fixtures/budget-warnings) and [zonal-vehicle](tests/fixtures/zonal-vehicle) projects each produce one CAN-FD bandwidth warning and one compute partition warning.

To include the real example in the Desktop, Pages and comparison tests, use a full Git checkout with its history and run `ARCTION_EXAMPLE3_DIR="$PWD/../ee-arch-example3" pnpm test:e2e` after building. In Docker, mount that checkout read-only at `/example` and set `ARCTION_EXAMPLE3_DIR=/example`.

The zonal vehicle covers PDU editing, all four diagrams, VLANs, schema exports, CODEOWNERS and reusable workflow callers. Tests build the schema v1 variant in a temporary directory using [v1 overrides](tests/fixtures/zonal-v1-overrides). Tests that edit YAML or require Git history work in disposable copies.

To run just the PDU editor flows in Docker, use

```bash
docker compose run --rm dev bash -lc 'pnpm build && pnpm test:e2e -t "zonal-vehicle PDU layout"'
```

## License

Arction is source-available software distributed under a dual-licensing model.

### Non-Commercial Use

Arction is licensed under the **PolyForm Noncommercial License 1.0.0** for non-commercial use.

Use, modification, and distribution are permitted subject to the terms and conditions of the license.

See [LICENSE](LICENSE) for the complete license terms.

### Commercial Use

Commercial use not permitted under the PolyForm Noncommercial License 1.0.0 requires a separate commercial license.

This may include:

- Internal commercial engineering and development.
- Commercial product development.
- Paid consulting and professional services.
- Integration into commercial products.
- Commercial hosting and SaaS offerings.

For commercial licensing inquiries, please contact the Project Maintainer.

See [COMMERCIAL_LICENSE.md](COMMERCIAL_LICENSE.md) for further information.

### Third-Party Licenses

Third-party components and dependencies remain subject to their respective license terms.

## Contributing

Contributions to Arction are welcome.

Before submitting a contribution, please review:

- [Contribution Guidelines](CONTRIBUTING.md)
- [Contributor License Agreement](CLA.md)

All contributors must accept the Contributor License Agreement before their contributions can be merged.

## Copyright

Copyright © 2026 Arction contributors.

All rights not expressly granted under the applicable license are reserved.
