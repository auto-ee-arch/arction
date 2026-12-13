# Arction Studio

Studio opens one existing architecture at a time. Use **Open project folder** or **Select arction.yaml**. The Windows x64 installer includes Electron, the offline UI and a frozen Python engine. No Docker service, network connection or external interpreter is required.

## Editing

1. Choose **All variants · Edit source**. Select a node, edge or object in Explorer. Use the toolbox to click or drag a new object onto a diagram. **Add any object** also covers requirements, feature flags, diagnostic records, sequences, timing constraints and FMEA ratings.
2. Enter properties, including the full namespace in an ID (for example `ecu:front_zone`). The destination for a new object is a project-relative YAML path under its assigned layer. Existing objects stay in their original file. Expand nested sections to edit connectors, channels, ports and other lists. Dictionary fields use JSON objects.
3. Choose **Apply** to update the working copy. Review the affected variants and findings. Undo and redo operate on applied commands. Changes are shared across variants according to the source expressions. Select a variant for read-only inspection. Matrix, Timing and Safety use the selected or default variant.
4. **Rename ID** previews structured references. **Rename child ID** handles connectors, fuses, splices, inline connectors and wires. Names in descriptions, arbitrary expressions such as state guards, external ALM records and artifacts are never rewritten. Disconnect incoming references before deletion.
5. Press **Ctrl+S** and review the unified diff. Schema and graph errors block saving. Built-in DRC errors require explicit acceptance. External Python rules and ALM synchronization are disabled in Studio. Run your normal CLI or CI checks before release.

## Canvas connections

Drag the right handle of the source to the left handle of the target. Complete the proposed properties and choose **Apply**. To remove a connection, select the edge and press **Delete**. Edit ownership relationships such as component ports in the parent's properties.

| View | Connect |
| --- | --- |
| Topology | ECU to a bus |
| Deployment | Component to ECU |
| Functions | Output to matching input, choosing a new or existing chain |
| Network | Signal to frame, frame or service to bus, source bus to destination bus for gateway routing |
| Power | Fuse to ECU for primary or redundant feed |
| Pinout | ECU pin to a bus or component port |
| Harness | Two physical endpoints, choosing a new or existing harness |
| States | Two states within a single state machine |

Move nodes to adjust local layout. **Auto layout** resets the current view. Coordinates live in the Electron user profile, keyed by project, view and variant. They are never added to YAML.

## File integrity

The editor validates the full source and each slice. It compares all input file contents before committing, replaces changed files individually and verifies the resulting project. A private recovery journal in `%LOCALAPPDATA%/ArctionStudio/recovery` contains the original and proposed text until verification succeeds. Opening an interrupted project attempts rollback. Conflicting external changes stop recovery for manual reconciliation. Review the diff before reopening an externally changed project. Unapplied changes are not persisted across crashes.

Use regular UTF-8 YAML files. Linked layers and source paths are rejected. The round-trip emitter preserves comments and common scalar styles but may normalize indentation or wrapping in an edited document. Keep projects under version control. The editor expects parseable input with identifiable objects.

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

The GitHub Actions workflow **Arction Studio Windows** builds the unsigned NSIS installer in `src/desktop/release` on demand, on matching pull requests and on `studio-v*` tags. The smoke test edits a temporary copy of the headlight example. Run `python -m pytest`, `npm test --prefix src/web-explorer` and `npm run typecheck --prefix src/web-explorer` to check the engine and renderer.
