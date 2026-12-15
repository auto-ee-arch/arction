# Arction 0.4: progressive architecture modeling

Arction 0.4 introduces Schema 1.2 for architecture-level design. Ports, links, switches, power domains and hardware I/O allocations describe the design. Detailed pinouts, connectors and harness manufacturing data belong to the legacy archive, not the active 1.2 model. Static checks do not replace vehicle, electrical or protocol conformance testing.

## Upgrade a legacy project

Prefer a copy for your first upgrade. Close editors that might write to the project, and resolve any pending Studio recovery before applying the migration. Opening a legacy project is not approval to rewrite it.

```bash
# Preview (JSON, no file writes): review changed files, removed fields and warnings.
docker compose run --rm dev arction migrate designs/legacy

# Apply in place after reviewing the preview and confirming at the prompt.
docker compose run --rm dev arction migrate designs/legacy --apply

# Inspect the migrated model and blockers for every declared variant.
docker compose run --rm dev arction architecture-report designs/legacy --all-variants
```

In Studio, choose **Upgrade schema**, review the changes, and select **Back up and upgrade**. Studio disables this action while there are unsaved edits, external changes or recovery to resolve.

The migration handles Schema 1.0 and 1.1. It creates a sibling <project>-backups directory before changing the project. Its timestamped upgrade folder contains the original project, source files with archived electrical data, the migration report and a SHA-256 manifest. The report lists relationships that could not be translated reliably; review these before release. If recovery is required, retain the journal and backup directory rather than rerunning with --yes. Migration is separate from making the design release-ready.

## Read the report before release

```bash
docker compose run --rm dev arction architecture-report designs/vehicle
docker compose run --rm dev arction architecture-report designs/vehicle --variant default
```

The report is an array of per-variant JSON results containing coverage, release blockers and architecture resources. Omit --variant to use the project's default selection; replace default in the explicit example with an ID declared in your project. A successful report command is not a readiness gate: inspect release_blockers, then use Build or Studio Release to enforce the policy.

A coverage result distinguishes checks that passed or failed from checks that could not be assessed, were not applicable or were blocked by prerequisites. For example, a logical Ethernet network may pass logical consistency but still have unassessed physical reachability. Draft editing and saving are separate from releasing. Set a network to the physical stage and complete its topology and port relationships before release. Open Studio Validation for blockers and source details. Requirements trace JSON adds explicit source-linked relationships and separates them from derived deployment and communication impact.

For Schema 1.2, a leaf requirement can be covered by an explicit `req_refs` link from a function, functional chain, or component. A functional chain's `safety_goal_ref` alone does not count. An explicit `architecture_scope` controls release completeness without requiring a legacy `design_scope`. Earlier schemas keep their existing coverage rules.

When Studio reports that files changed externally, review the additions, removals and edits before applying a reload or merge. Preserve unsaved form edits and resolve conflict or recovery prompts before attempting a release. Studio remembers open/create locations and the last successful release parent for each project in its local profile, not in project YAML.

## Build and manually verify a release

```bash
docker compose run --rm dev arction build designs/vehicle --out dist/release
```

In Studio, save the project, resolve release blockers, and choose a destination in **Release**. On the completion screen select **Verify integrity** to compare each listed file with the existing variant SHA-256 manifest. An output is **not verified** until this action is requested. Missing files, mismatches and invalid entries are failures. This verifies consistency against the bundle's own manifest, not authenticity, source traceability, release policy compliance or correct vehicle behavior.

## Analysis boundaries and follow-up

- An Ethernet cable is not a forwarding decision. The model can describe forwarding topology and declared standby behavior, and use that to assess single-link tolerance. Treat FRER path evidence as static architecture information, not an IEEE conformance claim, real-time simulation or proof of recovery time. Time synchronization, scheduled shaping, policing and resource reservation require separate analysis.
- FRER path copies are evaluated in parallel during normal operation. On a required single-link outage, the report counts the configured paths that survive and names streams that cannot deliver, including failures on the source or destination access segment. Generic standby forwarding is reported separately and does not restore FRER reachability.
- Power results are based on declared sources, channels, loads and operating modes. Missing data is not zero. Capacity and single-fault analysis do not model circuit transients, startup, temperature or electrical safety.
- Hardware I/O results describe channel types, direction, capacity and assignments. They do not prove connector mapping, harness routability or hardware availability. Manually confirm editor recommendations against the selected ECU design.

## Verification checklist

Run these checks against the branch being validated. This is a checklist, not a record of results.

```bash
docker compose run --rm dev ruff check src tests
docker compose run --rm dev mypy src
docker compose run --rm dev pytest -v
docker compose run --rm web npm ci
docker compose run --rm web npm run typecheck
docker compose run --rm web npm test
docker compose run --rm -e VITE_BASE_PATH=/arction/ web npm run build
docker run --rm -v "$PWD:/workspace" -w /workspace node:22-slim \
  node --test src/desktop/projects.test.cjs
```

- Open Schema 1.0 and 1.1 projects; confirm preview leaves files unchanged, apply creates a usable archive, and recovery restores originals on a test copy.
- Check zero-link and partial Ethernet models, a complete physical model and a failing single-link scenario. Verify unassessed versus failed states and equivalent CLI/Studio blockers.
- Exercise the mixed topology wizard, the connection matrix, resource reports and trace links using a multi-ECU project with multiple variants.
- Trigger external additions, edits and deletions; exercise conflicting local edits and unreadable development drafts without overwriting either side.
- Release from a saved variant, confirm directory defaults survive restart, and manually verify a valid release plus a copy with a file removed or modified.
- Repeat dialogs, watchers, recovery and release on a native Windows Studio build. Docker and browser tests do not establish native Windows acceptance.
