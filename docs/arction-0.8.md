# Arction 0.8 and Schema 1.5

Studio edits project YAML and manages local architecture alternatives. Web Explorer 2.5.0 reads exported snapshots and never submits changes. Both share the same `analysis.relatedObjects` filtering contract and v0.8 analysis views.

## Start or upgrade a project

New projects default to Schema `1.5`. Existing Schema `1.2`, `1.3`, and `1.4` projects remain editable, validatable, and releasable without forced migration. Choose **Upgrade to 1.5** in Studio or run `arction migrate` to perform an explicit, backed-up, rollback-verified, idempotent upgrade. Projects with `schema_version > "1.5"` open in protected read-only mode (`LOAD-FUTURE-SCHEMA`) with zero bytes written on disk.

```sh
docker compose run --rm dev arction migrate designs/vehicle --target 1.5
docker compose run --rm dev arction migrate designs/vehicle --target 1.5 --apply
```

## Architecture alternatives and multi-dimension trade-offs (`ALT01`, `ALT02`)

Candidate alternatives live in isolated local snapshots under `.arction/alternatives/<alt_id>/` (independent of Git branches). Multiple candidates (`A`, `B`, `C`) coexist without affecting each other or the primary model.

```sh
docker compose run --rm dev arction alternative create "Option C MotionCANFD" --project designs/vehicle
docker compose run --rm dev arction alternative list --project designs/vehicle
docker compose run --rm dev arction compare-alternatives designs/vehicle alt_a alt_b --variant default --mode normal --format markdown
```

- **Locked-scope comparison:** Evaluates 2..N alternatives or baselines under identical `variant`, `operating_mode`, and ruleset across 8 dimensions (bus load/frame deltas, WCRT, scope-aware safety SPF, power, ECU port usage, optional cost, harness/zone impact, affected requirements).
- **Explicit unknown cost:** Missing cost inputs are marked `"unknown"` and excluded from deterministic ranking.
- **Selective adoption:** Preview three-way baseline-drift conflicts before adopting selected entities or files in a single undoable `project.batch` step with recorded parent provenance.

## Advanced communications, diagnostics, and cybersecurity (`NET05`, `NET08`–`NET10`, `SEC01`)

| Domain | CLI / Studio entry | Key checks & DRC rule |
| --- | --- | --- |
| PDUs & NM (`NET05`) | `arction analyze pdu-nm` / **Comm & QoS -> PDUs & NM** | Per-mode PDU loads, event burst `min_debounce_ms`, short `rx_timeout_ms`, Sleep-mode active frame leak (`DRC-NET-009`) |
| SOA Instances (`NET08`) | `arction analyze soa` / **Comm & QoS -> SOA Instances** | Multi-instance endpoints per `svc:*`, version/ID/eventgroup checks (`DRC-NET-010`), provider migration preserving `svc:*` |
| Ethernet QoS & TSN (`NET09`) | `arction analyze ethernet-qos` / **Comm & QoS -> Ethernet QoS** | Cross-VLAN missing router breakpoints, OTA burst vs. baseline port/queue loads, explicit `not_assessed` for missing sync/TSN, split reachability vs. recovery latency (`DRC-NET-011`) |
| Offline UDS Diagnostics (`NET10`) | `arction analyze diagnostics` / **Diagnostics** | Strictly offline local + remote paths, distinct request/response hops, missing return/address conflict/missing session/unauthorized DTC clear `0x14` (`DRC-DIAG-001`) |
| Cybersecurity & IDPS (`SEC01`) | `arction analyze cybersecurity` / **Cybersecurity** | Eighth layer `security/` (`CAL1–CAL4`/`QM_CYBER`) strictly separated from ISO 26262 `safety/`, 4-source IDPS traceability, upload-disconnect impact, E2E != authentication (`DRC-SEC-001`) |

## Cross-view Function Scope Filter (`UX08`)

A persistent `FunctionFilterBar` is available across **Functions**, **Interfaces**, and **Logical Network** (plus **Deployment** and **Topology**), and mirrored read-only in Web Explorer 2.5.0:

- Filter by any function (`fn:*`) or functional chain (`fc:*`) with searchable selection, **Follow selection**, **Direct + Indirect** / **Direct only** depth switching, live node/edge counts, and one-click **Reset**.
- In **Logical Network**, Function Scope Filtering stacks with `NetworkBar`'s **Protocol** and **Network** selectors via set intersection.
- Filtered views trigger compact subgraph re-layout and `fitView` automatically; clearing the filter restores the original full-graph layout.

## Reproduce the acceptance run

```sh
docker compose run --rm web npm run typecheck
docker compose run --rm web npm test
docker compose run --rm web npm run studio
docker compose run --rm web npm run build
docker compose run --rm --workdir /workspace/src/desktop web node --test projects.test.cjs
docker compose run --rm -v "$PWD/../ee-arch-example1:/ee-arch-example1:ro" dev bash -c "ruff check src/ tests/ && mypy src/arction && pytest -q"
docker compose run --rm -v "$PWD/../ee-arch-example1:/ee-arch-example1:ro" -v "$EVIDENCE:/screenshots" -e ARCTION_SCREENSHOTS=/screenshots dev sh scripts/v08-review.sh
```
