# Arction Studio

Studio creates and edits one local architecture at a time. Use **Open project folder** or **Select arction.yaml**. The Windows x64 installer includes Electron, the offline UI and a frozen Python engine. No Docker service, network connection or external interpreter is required.

## Create a project

Choose **New Architecture**, enter a project name and select its parent folder. Select a scope, enter one or more variant names and choose **Decide later** for a blank design. Alternatively, generate a controller group and one shared bus. Review the project before creating it. Studio lists the last five successfully opened projects in the local profile.

From the repository root, Docker users can start the interactive initializer with `docker compose run --rm dev arction init` or specify options directly.

```bash
docker compose run --rm dev arction init designs/lighting --scope feature --variant Base --variant Premium
docker compose run --rm dev arction init designs/platform --architecture zonal --zones 4 --central 1 --network CAN_FD
```

The target must be new or empty. The first variant is the default. New projects include a design scope, which enables additional completeness checks. An empty design reports a missing requirement and remains editable. Older projects without a scope keep their existing validation rules.

## Walkthrough · automatic headlights

You can visit any stage in any order. For each wizard, choose **Preview** and expand individual changes to check their properties. **Back** preserves the input, **Cancel** leaves the project untouched and **Apply changes** records one undoable command.

1. In **Requirements**, choose **Add requirements** and enter `Vehicle lighting`. Use **Add child** twice to add `Headlights` and then `Automatic beam`. Choose a built-in type or type a custom one. Batch entry accepts one name per line.
2. Save, reopen the project and click the missing implementation in **Issues**. With the leaf requirement selected, choose **Create or link function** and enter `Control lights`. You can also link an existing function.
3. Choose **Add subfunction**. Enter `Sense light` and `Decide beam` on separate lines. Double-click a function to explore its children. The breadcrumb returns to its ancestors. Select each leaf and choose **Implement function** to create a component or select an existing one.
4. In **Interfaces**, choose **Connect components**. Select the sensing and decision components as producer and consumer. Enter `Ambient light`, choose `uint16` and enter `lux`. This creates the signal, the two ports and the functional chain. No network is needed yet.
5. In **Topology**, generate a distributed layout with two controllers on CAN FD. In **Deployment**, deploy each component to a different ECU.
6. In **Network**, bind the ambient light signal to the bus. Choose the sensing ECU as sender and the decision ECU as receiver. The assistant generates an eight-byte frame and binding for CAN, CAN FD or LIN. Use the toolbox and property editor for custom packing and Ethernet services.
7. In **Variants**, create a Premium trim. Use **Add feature** for a boolean option and choose the trims that enable it. Assign applicability carefully. Every referenced object must exist in the relevant trim.
8. Select the vehicle requirement in **Traceability**. Inspect upstream and downstream links or limit the view to direct neighbors. These links come from the working copy and remain available while compilation fails.
9. Choose **Validate**. Resolve errors and review warnings. Save and choose **Release**. Select the variants and parent directory. Studio builds each selected bundle under a new `release-*` directory. Each bundle contains `manifest.sha256`. Existing output folders are preserved.

## Validation and release

- A scoped project needs a requirement. Leaf requirements need a function or component link. Functions can inherit requirements. Leaf functions need a component. Components need a requirement or implementing function and an ECU allocation.
- Save accepts design errors, including invalid properties, missing or duplicate IDs, broken references and DRC errors. Reopening recomputes findings. Select an issue to inspect the object and, where available, the field. Earlier errors can prevent later checks from running until repaired.
- Release checks saved inputs, the whole graph, concrete variants and built-in DRC. Errors block publication. Warnings are advisory. A stale snapshot cannot be published. Studio does not execute external Python rules or synchronize with ALM. Use a trusted CLI environment for projects configured with rule plugins.
- To verify the same design outside Studio, run `docker compose run --rm dev arction check designs/lighting --all-variants` and `docker compose run --rm dev arction build designs/lighting --all-variants --out dist/lighting`. Use a dedicated output folder for CLI builds, which replace existing bundle contents.

## Editing

1. Choose **All variants · Edit source**. Select a node, edge or object in Explorer. Use the toolbox to click or drag a new object onto a diagram. **Add any object** also covers requirements, feature flags, diagnostic records, sequences, timing constraints and FMEA ratings.
2. Enter a name or title to propose an ID. Expand **Advanced** to review the ID and project-relative destination file. Existing objects stay in their original file. Expand nested sections to edit connectors, channels, ports and other lists. Use **Add entry** to edit dictionary fields.
3. Choose **Apply** to update the working copy. Review the affected variants and findings. Undo and redo operate on applied commands. Changes are shared across variants according to the source expressions. Select a variant for read-only inspection. Matrix, Timing and Safety use the selected or default variant.
4. **Rename ID** previews structured references. **Rename child ID** handles connectors, fuses, splices, inline connectors and wires. Names in descriptions, arbitrary expressions such as state guards, external ALM records and artifacts are never rewritten. Disconnect incoming references before deletion.
5. Press **Ctrl+S** and review the unified diff. Choose **Save files** to persist the working copy including any outstanding design errors.

## Canvas connections

Drag the right handle of the source to the left handle of the target. Complete the proposed properties and choose **Apply**. To remove a connection, select the edge and press **Delete**. Edit ownership relationships such as component ports in the parent's properties.

| View | Connect |
| --- | --- |
| Topology | ECU to a bus |
| Deployment | Component to ECU |
| Functions | Parent to child function, or function to component |
| Interfaces | Output to matching input, choosing a new or existing chain |
| Network | Signal to frame, frame or service to bus, source bus to destination bus for gateway routing |
| Power | Fuse to ECU for primary or redundant feed |
| Pinout | ECU pin to a bus or component port |
| Harness | Two physical endpoints, choosing a new or existing harness |
| States | Two states within a single state machine |

Move nodes to adjust local layout. **Auto layout** resets the current view. Coordinates live in the Electron user profile, keyed by project, view and variant. They are never added to YAML.

## File integrity

Applied edits are checkpointed in a local `.draft` snapshot under `%LOCALAPPDATA%/ArctionStudio/recovery`. This includes changes from undo and redo. On reopening, restore the edits or discard the snapshot. If the saved files have changed, Studio preserves the recovery copy and refuses to overwrite the changed files. **Back** leaves the copy intact. Explicit save or discard clears it.

The editor validates the full source and each slice. It compares all input file contents before committing, replaces changed files individually and verifies the resulting project. A private recovery journal in `%LOCALAPPDATA%/ArctionStudio/recovery` contains the original and proposed text until verification succeeds. Opening an interrupted project attempts rollback. Conflicting external changes stop recovery for manual reconciliation. Review the diff before reopening an externally changed project. Unapplied changes are not persisted across crashes.

Use regular UTF-8 YAML files. Linked layers and source paths are rejected. The round-trip emitter preserves comments and common scalar styles but may normalize indentation or wrapping in an edited document. Keep projects under version control. The editor expects parseable YAML mappings. Missing and duplicate identifiers receive temporary editing handles. These handles stay out of the source files.

## Docker verification

Run these commands from the repository root in a Linux checkout. Use separate working directories for Linux and Windows dependencies because Electron binaries are platform-specific.

```bash
docker compose build dev web
docker compose run --rm dev sh -c "ruff check src tests && mypy src && pytest -q"
docker compose run --rm web sh -c "npm ci && npm run typecheck && npm test && npm run studio"
docker compose run --rm web sh -c "cd ../desktop && npm ci && npm test && node -p \"require('electron')\""
docker compose run --rm dev sh scripts/studio-smoke.sh
```

The smoke test uses a virtual display and temporary project folders. It checks creation, local recovery, saving and reopening an incomplete design, blocked release, successful multi-variant delivery and editing a legacy project. Only the native folder picker is mocked. The Docker smoke test installs display libraries inside the disposable container.

## Development

From the repository root with Python 3.12 and Node 22 on PATH, run the following in PowerShell.

```powershell
python -m pip install -e ".[dev]" pyinstaller
npm ci --prefix src/web-explorer
npm ci --prefix src/desktop
npm run studio --prefix src/web-explorer
npm start --prefix src/desktop
```

The desktop renderer has a separate Vite entry point. The existing portal stays static and read-only. In development the main process launches Python from PATH unless a Windows engine has already been built.

## Windows x64 build

```powershell
python -m PyInstaller --onedir --noconfirm --name engine --distpath src/desktop/build --specpath build --paths src src/arction/editor/rpc.py
Rename-Item src/desktop/build/engine/engine.exe arction-engine.exe
npm run smoke --prefix src/desktop
npm run package --prefix src/desktop
```

The GitHub Actions workflow **Arction Studio Windows** builds the unsigned NSIS installer in `src/desktop/release` on demand, on matching pull requests and on `studio-v*` tags. The smoke test creates a new architecture and edits a temporary copy of the headlight example. Run `python -m pytest`, `npm test --prefix src/web-explorer` and `npm run typecheck --prefix src/web-explorer` to check the engine and renderer.
