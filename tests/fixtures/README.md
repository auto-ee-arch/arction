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
