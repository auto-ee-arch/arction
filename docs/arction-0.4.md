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

## Repair a 1.2 project containing legacy wiring

When a 1.2 manifest points to older topology or deployment files, open **Repair legacy wiring**. The preview groups fields across this one project by kind. Expand the groups to review source paths, connectors, pins, terminals, harnesses and other data leaving the active model. Check proposed I/O allocations and warnings. **Cancel** leaves the files untouched.

Choose **Back up and repair** to verify an external backup before applying the reviewed changes. Studio reopens the project and recomputes findings. Existing allocations and network stages are preserved, including omitted stages. Only unambiguous pin assignments with a matching port, deployment, ECU and hardware channel can become new I/O allocations. Resolve the remaining assignments manually using the archive. A changed source snapshot, pending recovery or remaining schema errors prevent application.

The CLI uses the same planner. Run `arction migrate designs/vehicle` to preview and add `--apply` to confirm at the prompt. A clean project needs no changes. The sibling directory `<project>-backups/pre-wiring-repair-*` contains `original-project/` (excluding Git metadata), `electrical-data/` with the original affected files, `migration-report.json` and `manifest.sha256`. Keep this backup for recovery and wiring reference.

## Read the report before release

```bash
docker compose run --rm dev arction architecture-report designs/vehicle
docker compose run --rm dev arction architecture-report designs/vehicle --variant default
```

The report is an array of per-variant JSON results containing coverage, release blockers and architecture resources. Omit --variant to use the project's default selection; replace default in the explicit example with an ID declared in your project. A successful report command is not a readiness gate: inspect release_blockers, then use Build or Studio Release to enforce the policy.

A coverage result distinguishes checks that passed or failed from checks that could not be assessed, were not applicable or were blocked by prerequisites. For example, a logical Ethernet network may pass logical consistency but still have unassessed physical reachability. Draft editing and saving are separate from releasing. Set a network to the physical stage and complete its topology and port relationships before release. Open Studio Validation for blockers and source details. Requirements trace JSON adds explicit source-linked relationships and separates them from derived deployment and communication impact.

When Studio reports that files changed externally, review the additions, removals and edits before applying a reload or merge. Preserve unsaved form edits and resolve conflict or recovery prompts before attempting a release. Studio remembers open/create locations and the last successful release parent for each project in its local profile, not in project YAML.

### Resolve Ethernet blockers across variants

**Overview** separates rule errors, distinct unassessed networks and release blockers per variant. Three required Ethernet networks shared by two variants can show **0** errors, **3** unassessed networks and **6** blockers. A project requirement for physical networking sets the release policy. Each Schema 1.2 network needs its own explicit `modeling_stage: physical` to enable reachability checks.

1. Select **All variants · Edit source** and choose **Edit network stages** in **Overview** or **Network Analysis**.
2. Select the networks and target stage. Choose **Preview** to check each source file, old and new stage and affected variants. **Back** revises the selection. **Cancel** discards it.
3. Choose **Apply changes** to update the working copy. Ports, links and memberships stay intact. Review normal operation and failure scenarios in **Network Analysis** for each variant. Physical checks can reveal disconnected members or configuration errors.
4. Undo or redo the whole batch in one step. Review the diff and save before release.

### Review hardware inputs and timing

In `examples/zonal_ev_1_2`, the thermal sampler reads `sig:thermal_adc` through `alloc:io_thermal_adc` on channel `ai_temp_1`. A valid local input supplies that port in that variant. Other consumers still need a software source and route where applicable. A missing channel produces a hardware error. Follow a **DRC-NET-003** finding to the signal or use **I/O allocation** to inspect the channel.

Studio **Timing** and Web Explorer **Behavior & Timing** show the active snapshot's over-budget count and minimum finite slack before the diagrams. Negative slack means a chain exceeds its budget. The summary flags unbounded results, incomplete data and unschedulable frames separately. Choose **View WCRT** to inspect worst-case response times.

## Build and manually verify a release

```bash
docker compose run --rm dev arction build designs/vehicle --out dist/release
```

In Studio, save the project and open **Release**. Select the variants to deliver. The dialog keeps project-wide problems visible and groups equivalent findings with their affected variants. Select a finding to inspect its source object. Resolve blocking issues and choose a destination.

The completion screen starts at **Not verified**. Select **Verify integrity** to compare each listed file with its variant's SHA-256 manifest. Failed variants expand with missing, mismatched or invalid entries first. Expand **Show digests** for a mismatch. **Verify again** starts a fresh check and clears the previous result. This check covers file integrity only. Authentication, release policy and vehicle behavior require separate checks.

## Analysis boundaries and follow-up

- An Ethernet cable is not a forwarding decision. The model can describe forwarding topology and declared standby behavior, and use that to assess single-link tolerance. Treat FRER path evidence as static architecture information, not an IEEE conformance claim, real-time simulation or proof of recovery time. Time synchronization, scheduled shaping, policing and resource reservation require separate analysis.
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
