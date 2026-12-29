# Architecture test fixtures

- [minimal-project](minimal-project) provides a small schema v1 project for authoring and validation tests.
- [budget-warnings](budget-warnings) isolates the CAN-FD and compute budget warnings.
- [zonal-vehicle](zonal-vehicle) covers schema v2 communication packing, the four interactive views and workflow callers.
- [zonal-v1-overrides](zonal-v1-overrides) supplies the schema v1 differences for the same vehicle.

The E2E helper `createV1Vehicle()` copies the zonal vehicle to a temporary directory, omits the v2 communication layer and overlays the v1 files. The camera stream is a Service in v1 and the other Signals have no DataElements. The v1 manifest, logical declarations and CODEOWNERS come from revision `50fcaf9` of `ee-arch-example3` under the [Apache License 2.0](zonal-vehicle/LICENSE). The manifest uses a local project ID and description.

Keep schema snapshots and CODEOWNERS checked in so the tests detect drift. After an intentional model change, rebuild the CLI and refresh the v2 files from the repository root.

```bash
cargo build --bin arction-cli
target/debug/arction-cli export-schema --out-dir tests/fixtures/zonal-vehicle/.arction/schemas
target/debug/arction-cli sync-codeowners tests/fixtures/zonal-vehicle
```

When changing the release version, update both sample workflows in `zonal-vehicle/.github/workflows/` and their references in `zonal-vehicle/README.md`.

## Auto-pack

Overlay [auto-pack-overrides](auto-pack-overrides) on a disposable copy of
[zonal-vehicle](zonal-vehicle). The replacement YAML files are from
`ee-arch-example3` revision `a204797` under the [Apache License 2.0](zonal-vehicle/LICENSE).
The additional `logical/e2e-unpacked.yaml` supplies CAN-FD, LIN, UDP, Service
and intra-Node examples. Core, CLI and Desktop always test this same input.
Set `ARCTION_EXAMPLE3_DIR` to run a second Desktop E2E case against a temporary
copy of a local checkout with the same additional Interfaces.
