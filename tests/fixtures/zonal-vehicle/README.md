# Zonal vehicle fixture

This schema v2 project exercises four architecture views, VLANs, redundant power, compute partitions and PDU editing. It has two intentional budget warnings on `net-canfd-front` and `part-adas-soc`.

The sample caller workflows and their documented versions are release test inputs.

- `auto-ee-arch/arction/.github/workflows/pr-review.yml@v2.0.0`
- `auto-ee-arch/arction/.github/workflows/deploy-pages.yml@v2.0.0`

The architecture data and caller workflows are based on `ee-arch-example3` at `4c73114` under the [Apache License 2.0](LICENSE). The manifest has a local project ID and description. Arction generates the schema snapshots.
