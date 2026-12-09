# Arction

**Automotive E/E Architecture as Code (AaC)** — a compiler-driven validation, Design Rule Check (DRC), semantic diffing, and deterministic artifact generation toolchain for modern vehicle electrical/electronic architectures.

## Core Principles

1. **YAML as Authoring Source (SSOT); Industry Formats as Compiled Outputs:** Engineers author modular, strongly typed YAML files in Git; exchange artifacts (`.dbc`, Markdown ICDs, and in Phase 2 `.arxml`, C headers, Wireshark dissectors) are deterministically compiled and never edited by hand.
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

# Stage 4: Build immutable SHA-256 checksummed release bundles (DBC, ICD, Mermaid) for all trims
docker compose run --rm dev arction build examples/auto_headlight_poc --all-variants --out dist/release

# Generate an isolated Tier-1 supplier bundle (DBC, ICD, manifest.sha256) for a single ECU
docker compose run --rm dev arction slice examples/auto_headlight_poc --ecu ecu:zonal_front --variant flagship_ev --out dist/slices/zonal_front

# Semantically diff two Git refs or directories (per-variant bus loads, breaking changes, safety impact)
docker compose run --rm dev arction diff HEAD~1 HEAD --repo examples/auto_headlight_poc --format markdown

# Import a legacy DBC database into scaffolded Arction YAML files
docker compose run --rm dev arction import dbc path/to/legacy.dbc --bus bus:body_can --out imported_arch

# Export per-layer JSON Schemas for IDE YAML autocomplete & linting
docker compose run --rm dev arction schema --out-dir examples/auto_headlight_poc/schema
```

To build and run the standalone packaged CLI image:

```bash
docker compose build arction
docker compose run --rm arction check examples/auto_headlight_poc --all-variants
```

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
│   ├── ci.yml                    # Tooling repo CI (ruff, mypy, pytest, example checks)
│   └── arction-pr-check.yml      # Reusable 4-stage PR review & release workflow
├── src/arction/
│   ├── cli.py                    # Typer CLI (check, drc, export, diagram, build, slice, diff, import, schema)
│   ├── schema/                   # Strict Pydantic v2 models for all 6 YAML layers
│   ├── core/                     # Loader, variant_expr AST, ArchitectureGraph, slicer, semantic diff
│   ├── drc/                      # Pluggable DRC engine (11 rules: NET, HW, PWR, SAF)
│   ├── exporters/                # Deterministic DBC, Markdown ICD, Mermaid diagrams, checksummed bundles
│   └── importers/                # Legacy DBC -> Arction YAML scaffolder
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
