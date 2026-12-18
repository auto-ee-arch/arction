# Arction 0.7 and Schema 1.4

Studio edits project YAML. Web Explorer 2.4.0 reads exported snapshots and never submits changes. Both use the same analysis results. For a first review, open **Safety**, **Requirements**, **Functions** or **Variants**.

## Start or upgrade a project

New projects use Schema 1.4. Existing 1.2 and 1.3 projects can continue using their current schemas. Choose **Upgrade to 1.4** in Studio, review the file diff, then **Back up and upgrade**. Resolve any legacy wiring repair first. The backup is external to the project. Verify the backup before restoring a project. Repeating an upgrade leaves an already upgraded project unchanged. A future schema opens read-only.

From the implementation repository, use the dev service for CLI operations. Substitute your project path for `designs/vehicle`.

```sh
docker compose run --rm dev arction migrate designs/vehicle --target 1.4
docker compose run --rm dev arction migrate designs/vehicle --target 1.4 --apply
docker compose run --rm dev arction variants validate-all designs/vehicle --format json
docker compose run --rm dev arction variants compare low_trim high_trim designs/vehicle
```

Save incomplete designs as drafts. Review errors and warnings on reopen. A release must pass release validation. Use the source view to edit and variant preview to inspect resolved content. Each reviewed batch is one undo step.

## Safety evidence

| Safety tab | Review workflow |
| --- | --- |
| Overview & SPF | Filter single-point fault records by scope, chain, element or failure mode. Keep record counts separate from unique modes and diagnostic coverage. |
| HARA & Goals | Preview **Migrate HARA drafts**. Review the retained text, references and S/E/C inputs before approval. A missing input leaves the ASIL undetermined. Record a rationale for a different rating. Approve referenced events before approving the goal. Reconcile stale approvals after external edits. |
| ASIL Propagation | Enter a goal, requirement or chain ID, select a proposed ASIL and analyze impact. Review paths, locks and capability gaps. Check only the changes to accept and review the preview before applying. |
| Safety Mechanisms | Import project descriptions, Markdown or CSV. Review matches and missing codes. Edit project instances independently of templates. Attach valid verification evidence before changing status to verified. |
| DFA & Independence | Review shared dependencies, pending decisions and explicit evidence for redundant branches. A lack of modeled common causes cannot establish independence. |
| FMEDA Metrics | Import the supplier inputs and inspect provenance, per-mode FIT, formula version, intermediate values and gaps. Unknown inputs can block the calculation. PMHF uses a first-order estimate. |
| Fault Scenarios | Import an offline JSON or CSV trajectory, check duplicate actuation and compare the result against the approved FTTI. Keep simulation and bench/HIL runs separate. An absent approved FTTI leaves the timing verdict undetermined. |
| FMEA Actions | Filter by affected chain and expand the failure mode. Record S/O/D ratings, residual risk, owner, dates and evidence. A single action appears on every affected chain. Missing scores leave RPN unset. Inspect reopen reasons and reconcile expired evidence. |

The calculated views support engineering review. Approval, independence and vehicle-level validation remain human responsibilities. The export evaluates evidence validity on its reference date. Re-export to reflect subsequently expired evidence.

## Requirements and function focus

1. Select the parent in **Requirements**, choose **Batch add children** and enter one title per line. Pair each child with a function or leave it unlinked for later. Preview the changes and resolve any parent cycle before applying.
2. Use **Review requirement changes** to see downstream reviews before changing a title, description, acceptance criteria or ASIL. The **Suspect** filter lists affected descendants. After reviewing an item, choose **Mark reviewed**. Use **Review external changes** for detected content hash drift.
3. Filter orphans and end-to-end breakpoints separately. A direct requirement link can survive a missing deployment. In **Traceability**, select the requirement and follow the reported missing hop.
4. In **Functions**, double-click a function to enter its scope. Use the breadcrumb to return. Local positions are keyed by project, view, variant and function scope. Drag a component output to an input. Inspect the proposed interface and optional chain step. Reuse an existing compatible interface. Reversed connections and incompatible types are blocked before commit.
5. Choose **Show related objects** or **Focus on selected function**. Filter the list by name, ID or kind. A Shared badge identifies objects reached by at least two functions. Other-variant links and missing relationships are separate from active links. Switch to another diagram and choose **Exit focus** to restore the prior filters.

## Variant example

This example adds a derived trim to a project with an existing `default` variant. Merge the entries into `variants/variants.yaml`, keeping each ID unique.

```yaml
features:
  - {id: hud, type: bool, default: true}
  - {id: adas, type: bool, default: false}
variants:
  - {id: default, name: Default}
  - {id: low_trim, name: Low trim, extends: default, features: {hud: false}}
  - {id: high_trim, name: High trim, extends: default, features: {adas: true}}
constraints:
  - id: fcon:adas_requires_hud
    kind: requires
    when: adas
    target: hud
    reason: Driver assistance requires a navigation display.
```

Use the **Variants** overview to review inheritance and overrides. Preview derived variants and constraints before applying. Choose **Validate all** and expand a failing variant for the constraint reason or affected object. Compare the two trims to check chain and deployment differences. Inspect `variant_verification` in each release's `release_metadata.json`.

A literal variant ID matches only that trim. Scope related requirements, functions, signals, bindings, allocations and receivers consistently with the feature. Explicitly decide which hardware I/O allocations apply to derived trims.

## Snapshots and historical releases

Graph schema 2.1 adds `safety_evidence`, `safety_quant`, `architecture_views` and `variants`. Large lists may be capped. Use the reported counts and truncation flags. Static FMEA action details include authored records only. Studio can retrieve the full backlog. Cross-variant related IDs are excluded from single-variant release bundles. Baseline comparison reads the complete `safety/fmea.json` report where available.

## Reproduce the acceptance run

Run from the implementation repository. The example folder, SPF report and historical release root are read-only input mounts. Set `RELEASES` to the directory containing `release-0660cd352329` and `release-8e2e8e4a4858`. Use a writable directory for `EVIDENCE`. The two JavaScript projects require their locked dependencies installed through Compose.

```sh
docker compose run --rm web npm run typecheck
docker compose run --rm web npm test
docker compose run --rm web npm run studio
docker compose run --rm web npm run build
docker compose run --rm web node --test ../desktop/projects.test.cjs
docker compose run --rm dev ruff check
docker compose run --rm dev mypy --strict
docker compose run --rm \
  -v "$PWD/../ee-arch-example1:/ee-arch-example1:ro" \
  -v "$PWD/../ee-arch-example1-SPF-8e2e8e4a4858.md:/ee-arch-example1-SPF.md:ro" \
  -v "$RELEASES:/historical:ro" dev pytest -q
docker compose run --rm \
  -v "$PWD/../ee-arch-example1:/ee-arch-example1:ro" \
  -v "$EVIDENCE:/evidence" -e ARCTION_SCREENSHOTS=/evidence dev sh scripts/v07-review.sh
```

The UI script uses Xvfb, Electron and Chromium. It prepares a migrated B2 copy with explicit HUD feature scoping, applicable hardware allocations, three reference FMEDA mechanisms and one recorded bench trajectory. The subsequent 76 imported mechanisms bring the catalog to 79. The three-hop wiring exercise uses a separate minimal model. The script removes its temporary project and browser data on completion.

| Acceptance scope | Reproducible checks |
| --- | --- |
| REG-003, ARC01–03 | `tests/test_v07_architecture.py`, Studio catalog and canvas tests, function focus tests and both Electron exercises |
| REG-011, SAF05–08 | `tests/test_v07_safety_quant.py` and `tests/fixtures/v07_quant/` |
| REG-014 and schema coexistence | `tests/test_v07_phase_a.py` and Studio schema guard tests |
| SAF01–03 | `tests/test_v07_safety_hara.py`, the SPF Markdown input and the shared safety view tests |
| ARC06 | `tests/test_v07_variants.py` and Studio variant tests |
| Exports and archives | `tests/test_v07_export.py`, `tests/test_v07_historical.py` and the static browser exercise |
