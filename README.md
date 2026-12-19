# Arction

**Automotive E/E Architecture as Code (AaC)** — a compiler-driven validation, Design Rule Check (DRC), semantic diffing, and deterministic artifact generation toolchain for modern vehicle electrical/electronic architectures.

## Arction Studio for Windows

[Arction Studio](src/desktop/README.md) creates new projects and opens existing local folders or `arction.yaml` for offline editing. Start with requirements, decompose functions and preview generated interfaces, topology, deployment and variants. Save incomplete designs and resolve errors before releasing. Use the canvas or schema-driven forms to change the source model, preview variants, review the YAML diff and save to the original files. The static Web Explorer remains read-only.

## Core Principles

1. **YAML as Authoring Source (SSOT); Industry Formats as Compiled Outputs:** Engineers author modular, strongly typed YAML files in Git; exchange artifacts (`.dbc`, AUTOSAR `.arxml`, C99 pack/unpack headers, Wireshark Lua dissectors, Markdown ICDs, and normalized `graph.json`) are deterministically compiled and never edited by hand.
2. **Text as SSOT, Compiled Diagrams as Read-Only Views:** All Mermaid diagrams (topology, functional chains, and 2-hop PR diff subgraphs) are generated deterministically from the validated `ArchitectureGraph`—no layout coordinates or graphical round-tripping in source files.
3. **MBSE Ontology from Day 1:** Strict separation across layered directories (`requirements/`, `functional/` [+ `behavior/`], `interfaces/`, `topology/` [+ `harness/`], `deployment/`, `variants/`, `safety/`, and `security/`), enforced by the loader and per-layer JSON Schemas.
4. **Graph Integrity & Automotive Physics First:** Cross-file references, strict requirement traceability (`req_refs`), 150% $\rightarrow$ 100% variant expressions, unique IDs/CAN IDs/pins, and 34 built-in DRC rules run before any export or merge.

## Quick Start (Docker)

All dependencies and tooling run inside Docker (`python:3.12-slim`) with no local Python setup required.

```bash
# Build the development container
docker compose build dev

# Create an editable architecture and open designs/vehicle in Studio
docker compose run --rm dev arction init designs/vehicle --scope vehicle --variant Base --variant Premium

# Stage 1-2: Validate schema, references, uniqueness, and variant expressions across all trims
docker compose run --rm dev arction check examples/auto_headlight_poc --all-variants

# Stage 3: Run the built-in DRC suite across all modeling domains
docker compose run --rm dev arction drc examples/auto_headlight_poc --strict --all-variants

# Phase 3 MBSE & Digital Thread commands
docker compose run --rm dev arction analyze latency examples/auto_headlight_poc --variant flagship_ev
docker compose run --rm dev arction safety fmea examples/auto_headlight_poc --out dist/safety
docker compose run --rm dev arction safety impact examples/auto_headlight_poc pwr:pdc_main.efuse_04 --min-asil ASIL_B
docker compose run --rm dev arction export examples/auto_headlight_poc --format sysmlv2 --out dist/sysmlv2
docker compose run --rm dev arction export examples/auto_headlight_poc --format harness --out dist/harness
docker compose run --rm dev arction alm verify examples/auto_headlight_poc --strict
docker compose run --rm dev arction trace examples/auto_headlight_poc --bundle dist/release/flagship_ev

# Stage 4: Build immutable SHA-256 checksummed release bundles (DBC, ARXML, C99, Lua, ICD, Mermaid, graph.json)
docker compose run --rm dev arction build examples/auto_headlight_poc --all-variants --out dist/release

# Generate an isolated Tier-1 supplier bundle (DBC, ARXML, C99, Lua, icd.md, manifest.sha256) for a single ECU
docker compose run --rm dev arction slice examples/auto_headlight_poc --ecu ecu:zonal_front --variant flagship_ev --out dist/slices/zonal_front

# Export individual Phase 2 formats (--format dbc|ldf|icd|icd-html|arxml|c-headers|wireshark|graph-json)
docker compose run --rm dev arction export examples/auto_headlight_poc --format arxml --autosar-version r22-11 --all-variants --out dist/arxml
docker compose run --rm dev arction export examples/auto_headlight_poc --format c-headers --variant flagship_ev --out dist/c_headers
docker compose run --rm dev arction export examples/auto_headlight_poc --format wireshark --variant flagship_ev --out dist/wireshark
docker compose run --rm dev arction export examples/auto_headlight_poc --format graph-json --all-variants --out dist/graph-json
docker compose run --rm dev arction diagram examples/auto_headlight_poc --format d2 --variant flagship_ev --out dist/diagrams

# Generate Web Explorer portal dataset (main + recent v* tags + 52-ECU scale benchmark)
docker compose run --rm dev arction portal-data examples/auto_headlight_poc --out src/web-explorer/public/data --include-scale

# Semantically diff two Git refs or directories (per-variant bus loads, breaking changes, safety impact)
docker compose run --rm dev arction diff HEAD~1 HEAD --repo examples/auto_headlight_poc --format markdown

# Import a legacy DBC, AUTOSAR ARXML, or local OMG ReqIF 1.2 file into Arction YAML
docker compose run --rm dev arction import dbc path/to/legacy.dbc --bus bus:body_can --out imported_arch
docker compose run --rm dev arction import arxml path/to/system_extract.arxml --out imported_arch
docker compose run --rm dev arction import reqif path/to/requirements.reqif --project designs/vehicle --preview
docker compose run --rm dev arction export designs/vehicle --format reqif --out dist/requirements.reqif

# GitHub-native CI validation, PR review summary, local Python SDK batch, and Pareto optimization (v0.9 / Schema 1.6)
docker compose run --rm dev arction ci-validate designs/vehicle --all-variants --policy architecture --format sarif --out results.sarif
docker compose run --rm dev arction pr-summary --base origin/main --head HEAD --repo designs/vehicle --out pr-summary.md
docker compose run --rm dev arction batch ops.json --project designs/vehicle
docker compose run --rm dev arction optimize designs/vehicle --objective min_max_latency_ms --objective min_known_cost --max-bus-load 70

# Export per-layer JSON Schemas for IDE YAML autocomplete & linting
docker compose run --rm dev arction schema --out-dir examples/auto_headlight_poc/schema
```

To build and run the standalone packaged CLI image:

```bash
docker compose build arction
docker compose run --rm arction check examples/auto_headlight_poc --all-variants
```

## Generate a physical network

In Studio, open **New Architecture → Configuration** and choose an architecture, or select **Generate topology** in an existing project. Choose CAN, CAN FD or LIN for a shared bus with named controllers. Choose Ethernet to configure point-to-point links, embedded switches and optional local buses. Review the settings before creating the project. In an open project, **Preview** lists the proposed objects. **Apply changes** adds the whole group as one undoable edit.

The CLI uses the same generator. Run `docker compose run --rm dev arction init` for interactive setup or supply the options directly. Add `--preview` to print the topology as JSON without creating any files.

```bash
# Preview a single cable between two ECUs
docker compose run --rm dev arction init --preview \
  --architecture distributed --zones 2 --network AUTOMOTIVE_ETHERNET --ethernet-layout direct

# Create a star with four zone controllers and two spare switch ports
docker compose run --rm dev arction init designs/star \
  --architecture zonal --zones 4 --network AUTOMOTIVE_ETHERNET \
  --ethernet-layout star --switch-ports 6 --speed-mbps 1000 --vlan 12

# Create a cascade with one CAN FD and one LIN bus per zone
docker compose run --rm dev arction init designs/mixed \
  --architecture zonal --zones 4 --network AUTOMOTIVE_ETHERNET \
  --ethernet-layout cascade --local-bus CAN_FD --local-bus LIN
```

| Studio setting | CLI option | Meaning |
| --- | --- | --- |
| Architecture | `--architecture` | Choose `distributed`, `centralized`, `domain` or `zonal`. Omit to start without a topology. |
| Controllers | `--zones` | Generate 1–64 controllers. For `centralized`, this counts central computers. |
| Central computers | `--central` | Add 1–16 central computers to domain or zonal designs. Defaults to one. |
| Network | `--network` | Choose `CAN`, `CAN_FD` (default), `LIN` or `AUTOMOTIVE_ETHERNET`. |
| Ethernet layout | `--ethernet-layout` | `direct` joins exactly two ECUs. `star` needs at least three, with the switch in the first ECU. `cascade` needs at least four, with a switch in every intermediate ECU. Automatic selection uses direct for two ECUs and star for larger groups. |
| Link speed (Mbit/s) | `--speed-mbps` | Choose 100 (default) or 1000 for all links and matching T1 ports. |
| VLAN | `--vlan` | Assign VLAN 1–4094 to the logical Ethernet domain, ports and switches. Defaults to 1. |
| Switch ports | `--switch-ports` | Total ports per embedded switch, up to 128. Omit to create only connected ports. |
| Local CAN, CAN FD, LIN | `--local-bus` | Repeat `CAN`, `CAN_FD` or `LIN` up to eight times each. Every controller gets that mix of local buses. Additional central computers in zonal and domain designs are excluded. |

The mixed example creates five Ethernet ECUs, four cables, three embedded switches and eight local buses. Each local bus includes one editable sensor ECU. Review the ports, link assignments and peripherals against your hardware. Detailed wiring is not generated for Schema 1.2. Generated projects still require requirements and implementations before release.

## Phase 2–3 Exporters, MBSE Analysis, ALM & Release Bundles

- **Exporters (`arction export --format ...`):** Supports `dbc`, `ldf`, `icd`, `icd-html`, `arxml` (AUTOSAR `r20-11` through `r26-11`, default `--autosar-version r22-11`), `c-headers`, `wireshark`, `graph-json` (schema **v2.1**), `sysmlv2` (API JSON with deterministic UUIDv5 IDs + valid OMG SysML v2 textual `.sysml`), and `harness` (neutral CSV wire list + VDA KBL 2.4 XML subset). `arction diagram` supports `--view topology|functional|behavior|all` in Mermaid and D2.
- **Behavioral Modeling & WCRT Latency (`arction analyze latency`):** State machines (`SYSTEM_POWER`, `SYSTEM_MODE`, `COMPONENT`), sequence interactions, timing constraints, and exact ISO 11898-1:2015 classical CAN & CAN-FD priority-queuing RTA + Davare E2E chain WCRT analysis.
- **Automated ISO 26262 Safety Analysis (`arction safety fmea|fta|impact`):** Auto-scaffolds FMEA tables (`fmea.md`/`.csv`/`.json`) merged with optional `safety/fmea_ratings.yaml`, builds compact deduplicated DAG Fault Trees with bounded MOCUS minimal cut sets & single-point-fault detection, and distinguishes `LOST` vs `DEGRADED` redundancy impact.
- **ALM Bidirectional Traceability (`arction alm verify|pull|push`, `arction trace`):** Pluggable providers for **Jira Cloud** (`/rest/api/3/search/jql`) & **Jira DC** (`/rest/api/2/search`), **Codebeamer REST v3**, **Polarion REST v1**, and an offline **`file`** provider. Release tags (`v*`) trigger `.github/workflows/release-traceability.yml` to publish GitHub Releases and synchronize baseline tags, commit SHAs, and SHA-256 artifact trace links back to ALM.
- **SysML v2 REST Push (`arction sysml push`):** Commits deterministic elements into an OMG Systems Modeling API server.
- **Importers (`arction import`):** Scaffolds modular Arction YAML layers from legacy `.dbc` (`arction import dbc`) and AUTOSAR 3.x/4.x `.arxml` (`arction import arxml`) system extracts.
- **Full Vehicle Release Bundle (`arction build`):** Compiles a deterministic, byte-identical, SHA-256 checksummed directory per variant containing `dbc/`, `ldf/`, `arxml/`, `c_headers/`, `wireshark/`, `icd/`, `diagrams/`, `timing/`, `safety/`, `sysmlv2/`, `harness/`, `traceability/`, `graph.json` (v2.1), and `manifest.sha256`.
- **Tier-1 Supplier ECU Slice (`arction slice --ecu <ecu_id>`):** Isolates only the buses, frames, signals, services, pinouts, power feeds, harness wires, and requirements relevant to one target ECU.

## Interactive Web Architecture Explorer (`src/web-explorer/`)

The `src/web-explorer/` frontend is a zero-backend React + TypeScript + Vite + React Flow + `elkjs` (Web Worker) single-page application for exploring multi-viewpoint graphs: **Functional**, **Network & Signal Matrix**, **Physical & Power** (including harnesses and redundant power feeds), **Behavior & Timing** (state machines, sequence diagrams, CAN RTA & timing constraints), **Safety (FMEA/FTA)**, **ASPICE Traceability Matrix**, and **Variant/Release Diff**.

### Local Docker Preview & Verification

```bash
# 1. Generate static portal data (manifest.json, main + release tags + 52-ECU benchmark)
docker compose run --rm dev arction portal-data examples/auto_headlight_poc --out src/web-explorer/public/data --include-scale

# 2. Install frontend dependencies and start the Vite dev server on http://localhost:5173/arction/
docker compose run --rm web npm ci
docker compose run --rm -p 5173:5173 web npm run dev -- --host

# 3. Run TypeScript check, Vitest unit tests, and production static build
docker compose run --rm web npm run typecheck
docker compose run --rm web npm test
docker compose run --rm -e VITE_BASE_PATH=/arction/ web npm run build
```

### GitHub Pages Deployment

- **Repository Setting:** In `auto-ee-arch/arction`, enable **Settings -> Pages -> Source: GitHub Actions**.
- **Strict Workflow Separation:**
  - `.github/workflows/ci.yml` (`web-explorer-verify`) and `.github/workflows/arction-pr-check.yml` (`verify_web_explorer: true`) validate `portal-data` export, TypeScript, tests, and `vite build` on Pull Requests **without deploying** (uploading `web-explorer-preview-dist` as a temporary PR artifact in `ci.yml`).
  - `.github/workflows/deploy-pages.yml` deploys exclusively on `push` to `main`, `v*` release tags, or manual `workflow_dispatch`, publishing the static portal to `https://auto-ee-arch.github.io/arction/`.
- **Reusable Deployment for Other Architecture Repositories (ADR 0029):**
  - `.github/workflows/publish-pages-image.yml` publishes an all-in-one container image (`ghcr.io/auto-ee-arch/arction-pages`, built from the `pages` Dockerfile target with `VITE_BASE_PATH=./`) on `v*` release tags or manual `workflow_dispatch`.
  - Other repositories in the organization can deploy their own GitHub Pages portal without vendoring `arction` or installing Node.js by calling `.github/workflows/reusable-deploy-pages.yml`:

    ```yaml
    name: Deploy Architecture Explorer to GitHub Pages

    on:
      push:
        branches: [main]
        tags: ["v*"]
      workflow_dispatch:

    permissions:
      contents: read
      pages: write
      id-token: write
      actions: read
      packages: read

    concurrency:
      group: pages
      cancel-in-progress: false

    jobs:
      pages:
        uses: auto-ee-arch/arction/.github/workflows/reusable-deploy-pages.yml@main
        with:
          project_path: .
          max_tags: 5
          image_tag: latest
    ```

  - Ensure the caller repository enables **Settings -> Pages -> Source: GitHub Actions** and allows `main` and `v*` in **Settings -> Environments -> `github-pages`**.

## Built-In Automotive DRC Suite

| Rule ID | Category | Check |
| :--- | :--- | :--- |
| `DRC-NET-001` | Network | Signal bit overlap & DLC bounds (Intel and Vector sawtooth Motorola) |
| `DRC-NET-002` | Network | CAN / CAN-FD / LIN bus load (1.2x stuffing; WARN > 50%, ERROR > 70%) |
| `DRC-NET-003` | Network | Orphan signals and unrouted cross-ECU signals |
| `DRC-NET-004` | Network | Ethernet / SOME/IP VLAN, ECU IP, multicast, UDP/TCP port, and ISO/SAE 21434 `security_zone` cross-zone isolation |
| `DRC-NET-005` | Network | Unused Ethernet ports, incomplete pin and harness mappings, and VLAN reachability for services on mapped domains |
| `DRC-NET-006` | Network | Controller and transceiver port compatibility, capacity and shared groups |
| `DRC-NET-007` | Network | LIN membership, schedule, load and polling |
| `DRC-NET-008` | Network | Routing reachability, loops, conversions and duplicate senders |
| `DRC-NET-009` | Network | Per-mode PDU bus load, event debounce burst, short `rx_timeout_ms`, and Sleep-mode active frame leaks |
| `DRC-NET-010` | Network | SOA multi-instance version alignment, colliding `(service_id, instance_id)`, and missing eventgroups |
| `DRC-NET-011` | Network | Ethernet cross-VLAN forwarding breakpoints, OTA burst queue overloads, and unassessed time-sync/TSN inputs |
| `DRC-DIAG-001` | Diagnostics | Strictly offline UDS missing return paths, address conflicts, missing sessions, and unauthorized DTC clear (`0x14`) |
| `DRC-SEC-001` | Security | ISO/SAE 21434 unpolicied cross-zone flows, conflicting access rules, IDPS receiver/upload gaps, and E2E != auth |
| `DRC-SEC-002` | Security | Offline OTA orchestration dependency cycles, flashing interlock guards (park/consent/diag busy), and power-loss rollback recovery |
| `DRC-HW-001` | Hardware | Pin electrical role capability, bus compatibility, and current limits |
| `DRC-HW-002` | Hardware | Standby-active FunctionalChain wakeup path consistency (`active_in_standby` + `SYSTEM_POWER` states) |
| `DRC-HW-003` | Hardware | Explicit harness wire pin-role compatibility, ISO 6722 ampacity vs fuse rating, splice/twist checks |
| `DRC-PWR-001` | Power | Downstream ECU current vs. derated `FuseChannel` rating (default 0.8x; primary & redundant) |
| `DRC-RES-001` | Resources | Operating-mode power budgets, redundant supply and hardware I/O allocations |
| `DRC-SAF-001` | Safety | ISO 26262 ASIL capability (`component.asil <= partition_asil <= ecu.asil_capability`) |
| `DRC-SAF-002` | Safety | E2E protection profile + packed CRC & Alive Counter signals on safety frames |
| `DRC-SAF-003` | Safety | Mixed-ASIL Freedom from Interference (FFI) distinct partition isolation |
| `DRC-SAF-004` | Safety | End-to-end FunctionalChain WCRT latency budget (ISO 11898-1 CAN/CAN-FD RTA + WCET + gateway/RPC) |
| `DRC-SAF-005` | Safety | Redundancy independence (dual power feeds, redundant allocations & chain paths; common-cause SPF) |
| `DRC-SAF-006` | Safety | ASIL capability, decomposition and independence evidence |
| `DRC-SAF-007` | Safety | Valid evidence for verified safety mechanisms |
| `DRC-SAF-008` | Safety | Dependent failures and common causes |
| `DRC-SAF-009` | Safety | Missing and inconsistent FMEDA inputs |
| `DRC-SAF-010` | Safety | Reopened FMEA reviews after evidence expiry |
| `DRC-SAF-011` | Safety | HARA approvals with missing or stale input hashes |
| `DRC-VAR-001` | Variants | Feature constraints and trim consistency |
| `DRC-BEH-001` | Behavior | State machine reachability, dead-end states, determinism, and `SYSTEM_POWER` uniqueness |
| `DRC-BEH-002` | Behavior | Behavioral sequence consistency with referenced FunctionalChain steps |
| `DRC-TIM-001` | Timing | Explicit E2E/reaction WCRT, jitter, and mode-transition timing constraints |

Custom OEM DRC rules can be registered via `arction.yaml` (`drc.plugins: ["my_pkg.rules:CustomRule"]`) or the `arction.drc_rules` Python entry point group.

## Key Modeling Conventions

- **Recursive Layer Discovery:** Any `*.yaml` / `*.yml` under a layer directory (`requirements/`, `functional/`, `interfaces/`, `topology/`, `deployment/`, `variants/`) is loaded recursively—supporting per-ECU subdirectories such as `deployment/ecus/zf/` for `CODEOWNERS` governance—while strictly rejecting cross-layer top-level keys.
- **Motorola Bit Numbering:** `FrameSignalMapping.start_bit` for `byte_order: motorola` uses the native **Vector DBC sawtooth MSB** convention (bit `0` = byte 0 LSB, bit `7` = byte 0 MSB), matching `cantools` and Vector CANdb++.
- **Single-Source Pin Bindings:** Physical pins under `topology/` declare hardware capabilities only (`pin`, `role`, `max_current_a`); all bus-to-pin and logical-port-to-pin bindings live exclusively in `deployment/` (`pinout_mappings`).
- **Strict Traceability:** Every `req_refs` entry must resolve to a requirement stub declared under `requirements/`.
- **150% $\rightarrow$ 100% Variant Expressions:** Supports both safe boolean/enum expressions (`"headlight_type == 'MATRIX_LED' && !region_na"`, `in [...]`) and validated shorthand lists (`["all"]`, `["flagship_ev"]`) on top-level entities and child `FrameSignalMapping`, `FunctionalChainStep`, and `Port` items.

## Repository Structure

```text
arction/
├── Dockerfile                    # Multi-stage python:3.12-slim (dev, runtime, pages) & node:22-slim (web, web-builder)
├── docker-compose.yml            # Bind-mounted dev, CLI runtime, and web-explorer services
├── pyproject.toml                # PEP 621 package metadata, ruff, mypy, pytest config
├── .github/workflows/
│   ├── ci.yml                    # Tooling repo CI (ruff, mypy, pytest, example & web-explorer checks)
│   ├── deploy-pages.yml          # GitHub Pages deployment for arction itself (main, v* tags, workflow_dispatch only)
│   ├── publish-pages-image.yml   # Publishes all-in-one ghcr.io/auto-ee-arch/arction-pages image on v* tags (ADR 0029)
│   ├── reusable-deploy-pages.yml # Reusable GitHub Pages workflow for downstream architecture repos (ADR 0029)
│   ├── release-traceability.yml  # Tag release bundles, Tier-1 slices & ALM baseline trace push
│   └── arction-pr-check.yml      # Reusable 4-stage PR review, optional web build check & release workflow
├── src/
│   ├── arction/
│   │   ├── cli.py                    # Typer CLI (check, drc, ci-validate, pr-summary, batch, optimize, export, diagram, build, slice, diff, import, portal-data, schema, analyze, safety, sysml, alm, trace)
│   │   ├── cli_commands/             # Modular CLI subcommands (analyze, safety, sysml, alm, trace, ci, migration, alternatives)
│   │   ├── sdk/                      # Local zero-server Python SDK (`arction.sdk.ArctionWorkspace`, API_VERSION 1.0)
│   │   ├── schema/                   # Strict Pydantic v2 models for Schema 1.0–1.6 layers (including ReqIF metadata, BOM catalog, offline OTA)
│   │   ├── core/                     # Loader, variant_expr AST, ArchitectureGraph, slicer, semantic diff, ci_validate, pr_summary
│   │   ├── analysis/                 # WCRT latency, FMEA/FTA MOCUS safety, BOM cost, Pareto multi-objective optimizer, offline OTA, traceability
│   │   ├── connectors/               # SysML v2 REST push client & ALM providers (Jira, Codebeamer, Polarion, file)
│   │   ├── benchmarks/               # Lazy-loaded 52-ECU / 1,050+ signal scale generator
│   │   ├── drc/                      # Pluggable DRC engine (34 rules across NET, DIAG, SEC, HW, PWR, RES, SAF, BEH, TIM and VAR)
│   │   ├── exporters/                # DBC, LDF, ARXML, ReqIF 1.2, C99 headers, Wireshark Lua, ICD (MD/HTML), Mermaid/D2, Graph JSON v2.1, SysML v2, ECAD harness (CSV/KBL), bundles
│   │   └── importers/                # Legacy DBC, LDF, AUTOSAR ARXML & local OMG ReqIF 1.2 importers
│   └── web-explorer/                 # Static React Flow + ELK Web Architecture Explorer v2.6.0 & Studio UI
├── docs/github-actions/              # Reusable GitHub PR review & CI gate template (`arction-pr-review.yml`)
├── scripts/                          # Scale benchmark & utility scripts
├── examples/
│   └── auto_headlight_poc/       # Multi-ECU, 2-CAN, 1-Ethernet, 2-trim, Phase 3 MBSE sample monorepo
└── tests/                        # Unit, Hypothesis property, Git diff, Phase 3, and CLI E2E tests
```

## Development & Verification

```bash
docker compose run --rm dev ruff check src tests
docker compose run --rm dev mypy src
docker compose run --rm dev pytest -v
```

## License

Apache License 2.0 — see [LICENSE](./LICENSE).
