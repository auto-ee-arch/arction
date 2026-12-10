# Arction

**Automotive E/E Architecture as Code (AaC)** — a compiler-driven validation, Design Rule Check (DRC), semantic diffing, and deterministic artifact generation toolchain for modern vehicle electrical/electronic architectures.

## Core Principles

1. **YAML as Authoring Source (SSOT); Industry Formats as Compiled Outputs:** Engineers author modular, strongly typed YAML files in Git; exchange artifacts (`.dbc`, AUTOSAR `.arxml`, C99 pack/unpack headers, Wireshark Lua dissectors, Markdown ICDs, and normalized `graph.json`) are deterministically compiled and never edited by hand.
2. **Text as SSOT, Diagrams as Read-Only Views:** All Mermaid diagrams (topology, functional chains, and 2-hop PR diff subgraphs) are generated deterministically from the validated `ArchitectureGraph`—no layout coordinates or graphical round-tripping in source files.
3. **MBSE Ontology from Day 1:** Strict separation across six layered directories (`requirements/`, `functional/`, `interfaces/`, `topology/`, `deployment/`, `variants/`), enforced by the loader and per-layer JSON Schemas.
4. **Graph Integrity & Automotive Physics First:** Cross-file references, strict requirement traceability (`req_refs`), 150% $\rightarrow$ 100% variant expressions, unique IDs/CAN IDs/pins, and 11 automotive DRC rules run before any export or merge.

## Quick Start (Docker)

All dependencies and tooling run inside Docker (`python:3.12-slim`) with no local Python setup required.

```bash
# Build the development container
docker compose build dev

# Stage 1-2: Validate schema, references, uniqueness, and variant expressions across all trims
docker compose run --rm dev arction check examples/auto_headlight_poc --all-variants

# Stage 3: Run all 11 automotive DRC rules (Network, Hardware/Power, ISO 26262 Safety)
docker compose run --rm dev arction drc examples/auto_headlight_poc --strict --all-variants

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

# Import a legacy DBC or AUTOSAR ARXML database into scaffolded Arction YAML files
docker compose run --rm dev arction import dbc path/to/legacy.dbc --bus bus:body_can --out imported_arch
docker compose run --rm dev arction import arxml path/to/system_extract.arxml --out imported_arch

# Export per-layer JSON Schemas for IDE YAML autocomplete & linting
docker compose run --rm dev arction schema --out-dir examples/auto_headlight_poc/schema
```

To build and run the standalone packaged CLI image:

```bash
docker compose build arction
docker compose run --rm arction check examples/auto_headlight_poc --all-variants
```

## Phase 2 Exporters, Importers & Release Bundles

- **Exporters (`arction export --format ...`):** Supports `dbc`, `ldf`, `icd`, `icd-html`, `arxml` (AUTOSAR `r20-11` through `r26-11`, default `--autosar-version r22-11`), `c-headers` (C99 signal pack/unpack headers with E2E metadata), `wireshark` (SOME/IP Lua dissectors), and `graph-json` (schema v2.0 normalized graph + frame bit layouts). `arction diagram` supports both `--format mermaid` and `--format d2`.
- **Importers (`arction import`):** Scaffolds modular Arction YAML layers from legacy `.dbc` (`arction import dbc`) and AUTOSAR 3.x/4.x `.arxml` (`arction import arxml`) system extracts.
- **Full Vehicle Release Bundle (`arction build`):** Compiles a deterministic, SHA-256 checksummed directory per variant containing:
  - `dbc/` — CAN / CAN-FD DBC databases per bus
  - `ldf/` — LIN 2.1 Description Files per LIN bus (when LIN buses are present)
  - `arxml/` — AUTOSAR System Extract & Communication Matrix ARXML (`r22-11` by default)
  - `c_headers/` — Deterministic C99 pack/unpack headers and service definitions
  - `wireshark/` — SOME/IP Wireshark Lua dissector scripts (when services are present)
  - `icd/` — Markdown & standalone HTML Interface Control Documents (`icd/icd.md`, `icd/icd.html`)
  - `diagrams/` — Read-only Mermaid (`.mmd`) and D2 (`.d2`) topology and functional chain diagrams
  - `graph.json` — Normalized Graph JSON v2.0 snapshot
  - `manifest.sha256` — Sorted POSIX-path SHA-256 checksums for all bundle files
- **Tier-1 Supplier ECU Slice (`arction slice --ecu <ecu_id>`):** Isolates only the buses, frames, signals, services, pinouts, power feeds, and requirements relevant to one target ECU, outputting `dbc/`, `arxml/`, `c_headers/`, `wireshark/` (if applicable), `icd.md`, and `manifest.sha256`.

## Interactive Web Architecture Explorer (`src/web-explorer/`)

The `src/web-explorer/` frontend is a zero-backend React + TypeScript + Vite + React Flow + `elkjs` single-page application for exploring multi-viewpoint graphs (Functional, Network & Signal Matrix, Physical & Power, and Variant/Release Diff).

### Local Docker Preview & Verification

```bash
# 1. Generate static portal data (manifest.json, main + release tags + 52-ECU benchmark)
docker compose run --rm dev arction portal-data examples/auto_headlight_poc --out src/web-explorer/public/data --include-scale

# 2. Install frontend dependencies and start the Vite dev server on http://localhost:5173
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

## Built-In Automotive DRC Suite

| Rule ID | Category | Check |
| :--- | :--- | :--- |
| `DRC-NET-001` | Network | Signal bit overlap & DLC bounds (Intel and Vector sawtooth Motorola) |
| `DRC-NET-002` | Network | CAN / CAN-FD / LIN bus load (1.2x stuffing; WARN > 50%, ERROR > 70%) |
| `DRC-NET-003` | Network | Orphan signals and unrouted cross-ECU signals |
| `DRC-NET-004` | Network | Ethernet / SOME/IP VLAN, ECU IP, multicast, and UDP/TCP port isolation |
| `DRC-HW-001` | Hardware | Pin electrical role capability, bus compatibility, and current limits |
| `DRC-HW-002` | Hardware | Standby-active FunctionalChain wakeup path consistency |
| `DRC-PWR-001` | Power | Downstream ECU current vs. derated `FuseChannel` rating (default 0.8x) |
| `DRC-SAF-001` | Safety | ISO 26262 ASIL capability (`component.asil <= partition_asil <= ecu.asil_capability`) |
| `DRC-SAF-002` | Safety | E2E protection profile + packed CRC & Alive Counter signals on safety frames |
| `DRC-SAF-003` | Safety | Mixed-ASIL Freedom from Interference (FFI) distinct partition isolation |
| `DRC-SAF-004` | Safety | End-to-end FunctionalChain latency budget (components + CAN/SOME/IP + gateway hops) |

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
├── Dockerfile                    # Multi-stage python:3.12-slim (dev & runtime)
├── docker-compose.yml            # Bind-mounted dev environment & CLI runner
├── pyproject.toml                # PEP 621 package metadata, ruff, mypy, pytest config
├── .github/workflows/
│   ├── ci.yml                    # Tooling repo CI (ruff, mypy, pytest, example & web-explorer checks)
│   ├── deploy-pages.yml          # GitHub Pages deployment (main, v* tags, workflow_dispatch only)
│   └── arction-pr-check.yml      # Reusable 4-stage PR review, optional web build check & release workflow
├── src/
│   ├── arction/
│   │   ├── cli.py                    # Typer CLI (check, drc, export, diagram, build, slice, diff, import, portal-data, schema)
│   │   ├── schema/                   # Strict Pydantic v2 models for all 6 YAML layers (+ UDS diagnostics)
│   │   ├── core/                     # Loader, variant_expr AST, ArchitectureGraph, slicer, semantic diff
│   │   ├── benchmarks/               # Lazy-loaded 52-ECU / 1,050+ signal scale generator
│   │   ├── drc/                      # Pluggable DRC engine (11 rules: NET, HW, PWR, SAF)
│   │   ├── exporters/                # DBC, LDF, ARXML, C99 headers, Wireshark Lua, ICD (MD/HTML), Mermaid/D2, Graph JSON, bundles
│   │   └── importers/                # Legacy DBC & AUTOSAR ARXML -> Arction YAML scaffolders
│   └── web-explorer/                 # Static React Flow + ELK Web Architecture Explorer (GitHub Pages)
├── scripts/                          # Scale benchmark & utility scripts
├── examples/
│   └── auto_headlight_poc/       # Multi-ECU, 2-CAN, 1-Ethernet, 2-trim sample monorepo
└── tests/                        # Unit, Hypothesis property, Git diff, and CLI E2E tests
```

## Development & Verification

```bash
docker compose run --rm dev ruff check src tests
docker compose run --rm dev mypy src
docker compose run --rm dev pytest -v
```

## License

Apache License 2.0 — see [LICENSE](./LICENSE).
