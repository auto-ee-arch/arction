import { formatDesktopError } from "./ipc";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Annotation,
  EditorState,
  RangeSetBuilder,
  StateEffect,
  StateField,
} from "@codemirror/state";
import {
  Decoration,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  type DecorationSet,
} from "@codemirror/view";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { yaml } from "@codemirror/lang-yaml";
import { tags } from "@lezer/highlight";
import { allEntityLists, findEntity } from "./entitySources";
import type { PagesModelBundle, SourceSpan } from "@arction/ui";

export interface EntitySourceTarget {
  file: string;
  span: SourceSpan | null;
}

export interface YamlSourcePaneProps {
  model: PagesModelBundle;
  layoutFiles?: Record<string, string>;
  modelRevision: number;
  selectedEntityId: string | null;
  expanded: boolean;
  jumpRequest?: number;
  onToggleExpanded: () => void;
  onReadFile: (relPath: string) => Promise<string>;
  onSaveFile: (relPath: string, content: string, expectedContent: string, overwrite: boolean) => Promise<void>;
}

const ProgrammaticSync = Annotation.define<boolean>();
const setHighlightSpanEffect = StateEffect.define<SourceSpan | null>();

const entityLineDecoration = Decoration.line({
  class: "arction-cm-entity-line",
});

const entitySpanHighlightField = StateField.define<DecorationSet>({
  create() {
    return Decoration.none;
  },
  update(decorations, tr) {
    let next = decorations.map(tr.changes);
    for (const effect of tr.effects) {
      if (effect.is(setHighlightSpanEffect)) {
        const span = effect.value;
        if (!span || tr.state.doc.lines === 0) {
          next = Decoration.none;
        } else {
          const start = Math.max(1, Math.min(span.start_line, tr.state.doc.lines));
          const end = Math.max(start, Math.min(span.end_line, tr.state.doc.lines));
          const builder = new RangeSetBuilder<Decoration>();
          for (let lineNo = start; lineNo <= end; lineNo += 1) {
            const line = tr.state.doc.line(lineNo);
            builder.add(line.from, line.from, entityLineDecoration);
          }
          next = builder.finish();
        }
      }
    }
    return next;
  },
  provide: (field) => EditorView.decorations.from(field),
});

const arctionYamlHighlightStyle = HighlightStyle.define([
  { tag: tags.propertyName, color: "#38bdf8" },
  { tag: tags.string, color: "#a7f3d0" },
  { tag: tags.number, color: "#fde68a" },
  { tag: tags.bool, color: "#f9a8d4" },
  { tag: tags.null, color: "#94a3b8" },
  { tag: tags.comment, color: "#64748b", fontStyle: "italic" },
  { tag: tags.keyword, color: "#c084fc" },
  { tag: tags.punctuation, color: "#94a3b8" },
]);

const arctionEditorTheme = EditorView.theme(
  {
    "&": {
      backgroundColor: "#0b1220",
      color: "#f1f5f9",
      fontFamily: "var(--arction-font-mono)",
      fontSize: "12.5px",
      height: "100%",
    },
    ".cm-scroller": {
      overflow: "auto",
      fontFamily: "var(--arction-font-mono)",
    },
    ".cm-content": {
      caretColor: "#38bdf8",
      padding: "6px 0",
    },
    ".cm-gutters": {
      backgroundColor: "#111a2c",
      color: "#64748b",
      borderRight: "1px solid #334155",
    },
    ".cm-activeLine": {
      backgroundColor: "rgba(56, 189, 248, 0.08)",
    },
    ".cm-activeLineGutter": {
      backgroundColor: "rgba(56, 189, 248, 0.14)",
      color: "#38bdf8",
    },
    ".arction-cm-entity-line": {
      backgroundColor: "rgba(56, 189, 248, 0.18)",
      boxShadow: "inset 3px 0 0 #38bdf8",
    },
    "&.cm-focused .cm-cursor": {
      borderLeftColor: "#38bdf8",
    },
    "&.cm-focused .cm-selectionBackground, ::selection": {
      backgroundColor: "rgba(56, 189, 248, 0.28)",
    },
  },
  { dark: true },
);

export function resolveEntitySourceTarget(
  model: PagesModelBundle,
  entityId: string | null,
): EntitySourceTarget | null {
  if (!entityId) return null;

  const entity = findEntity(model, entityId);
  if (!entity) return null;
  if (entity.kind === "DataElement") {
    return { file: entity.signal.source_file, span: model.data_element_spans?.[entityId] ?? null };
  }
  if (entity.kind === "ComputePartition") {
    return { file: entity.node.source_file, span: model.partition_spans?.[entityId] ?? null };
  }
  return { file: entity.item.source_file, span: entity.item.source_span ?? null };
}

export function collectProjectYamlFiles(
  model: PagesModelBundle,
  layoutFiles?: Record<string, string>,
): string[] {
  const files = new Set<string>(["arction.yaml"]);
  for (const { items } of allEntityLists(model)) {
    for (const item of items) {
      if (item.source_file) files.add(item.source_file);
    }
  }
  for (const view of Object.keys(model.layouts)) {
    const discovered = layoutFiles?.[view];
    files.add(discovered && discovered.length > 0 ? discovered : `.arction/views/${view}.layout.yaml`);
  }
  if (layoutFiles) {
    for (const relPath of Object.values(layoutFiles)) {
      if (relPath) files.add(relPath);
    }
  }
  return Array.from(files).sort();
}

export function YamlSourcePane({
  model,
  layoutFiles,
  modelRevision,
  selectedEntityId,
  expanded,
  jumpRequest,
  onToggleExpanded,
  onReadFile,
  onSaveFile,
}: YamlSourcePaneProps) {
  const [paneHeight, setPaneHeight] = useState<number>();
  const availableFiles = useMemo(
    () => collectProjectYamlFiles(model, layoutFiles),
    [model, layoutFiles],
  );
  const selectedTarget = useMemo(
    () => resolveEntitySourceTarget(model, selectedEntityId),
    [model, selectedEntityId],
  );

  const [activeFile, setActiveFile] = useState<string>(
    () => selectedTarget?.file ?? availableFiles[0] ?? "arction.yaml",
  );
  const highlightSpan = selectedTarget?.file === activeFile ? selectedTarget.span : null;
  const highlightRef = useRef(highlightSpan);
  const draftRef = useRef<string | null>(null);
  const [isDirty, setIsDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [loadingFile, setLoadingFile] = useState(false);
  const [diskChangedNotice, setDiskChangedNotice] = useState(false);
  const [switchWarning, setSwitchWarning] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const editorHostRef = useRef<HTMLDivElement | null>(null);
  const editorViewRef = useRef<EditorView | null>(null);
  const savedContentRef = useRef<string>("");
  const sourceText = useCallback((state: EditorState) => {
    const separator = savedContentRef.current.includes("\r\n") ? "\r\n" : "\n";
    return state.doc.sliceString(0, state.doc.length, separator);
  }, []);
  const loadedFileRef = useRef<string | null>(null);
  const isDirtyRef = useRef<boolean>(false);
  const activeFileRef = useRef<string>(activeFile);
  const loadSeqRef = useRef(0);
  const invalidateRead = useCallback(() => {
    loadSeqRef.current += 1;
  }, []);

  useEffect(() => {
    isDirtyRef.current = isDirty;
  }, [isDirty]);

  useEffect(() => {
    activeFileRef.current = activeFile;
  }, [activeFile]);

  const applyHighlightAndScroll = useCallback((span: SourceSpan | null) => {
    const view = editorViewRef.current;
    if (!view) return;
    if (!span || view.state.doc.lines === 0) {
      view.dispatch({
        effects: setHighlightSpanEffect.of(null),
        annotations: ProgrammaticSync.of(true),
      });
      return;
    }
    const lineNo = Math.max(1, Math.min(span.start_line, view.state.doc.lines));
    const line = view.state.doc.line(lineNo);
    view.dispatch({
      effects: setHighlightSpanEffect.of(span),
      selection: { anchor: line.from },
      scrollIntoView: true,
      annotations: ProgrammaticSync.of(true),
    });
  }, []);

  const createEditorState = useCallback((doc: string) => EditorState.create({
    doc,
    extensions: [
      lineNumbers(),
      highlightActiveLineGutter(),
      highlightActiveLine(),
      history(),
      yaml(),
      syntaxHighlighting(arctionYamlHighlightStyle),
      arctionEditorTheme,
      entitySpanHighlightField,
      keymap.of([
        {
          key: "Mod-s",
          run: () => {
            void handleSaveRef.current();
            return true;
          },
        },
        ...defaultKeymap,
        ...historyKeymap,
      ]),
      EditorView.updateListener.of((update) => {
        if (!update.docChanged) return;
        if (
          update.transactions.every((tr) => tr.annotation(ProgrammaticSync))
        ) {
          return;
        }
        const nextText = sourceText(update.state);
        const dirty = nextText !== savedContentRef.current;
        isDirtyRef.current = dirty;
        setIsDirty(dirty);
        setStatusMessage(null);
      }),
    ],
  }), [sourceText]);

  const loadFileIntoEditor = useCallback(
    async (relPath: string) => {
      const seq = ++loadSeqRef.current;
      setLoadingFile(true);
      setErrorMessage(null);
      setSwitchWarning(null);
      try {
        const content = await onReadFile(relPath);
        if (seq !== loadSeqRef.current) return;
        if (isDirtyRef.current) {
          setDiskChangedNotice(content !== savedContentRef.current);
          return;
        }
        setDiskChangedNotice(false);
        draftRef.current = null;
        savedContentRef.current = content;
        loadedFileRef.current = relPath;
        setIsDirty(false);
        const view = editorViewRef.current;
        if (view) {
          view.setState(createEditorState(content));
          applyHighlightAndScroll(highlightRef.current);
        }
      } catch (err: unknown) {
        if (seq !== loadSeqRef.current) return;
        setErrorMessage(err instanceof Error ? err.message : String(err));
      } finally {
        if (seq === loadSeqRef.current) {
          setLoadingFile(false);
        }
      }
    },
    [onReadFile, applyHighlightAndScroll, createEditorState],
  );

  const handleSave = useCallback(async (overwrite = false) => {
    if (diskChangedNotice && !overwrite) return;
    const view = editorViewRef.current;
    if (!view || saving || !isDirtyRef.current || loadedFileRef.current !== activeFileRef.current) return;
    const fileToSave = activeFileRef.current;
    const content = sourceText(view.state);
    setSaving(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      await onSaveFile(fileToSave, content, savedContentRef.current, overwrite);
      savedContentRef.current = content;
      isDirtyRef.current = (editorViewRef.current ? sourceText(editorViewRef.current.state) : draftRef.current ?? content) !== content;
      setIsDirty(isDirtyRef.current);
      setDiskChangedNotice(false);
      setSwitchWarning(null);
      setStatusMessage(`Saved ${fileToSave}`);
    } catch (err: unknown) {
      if (err && typeof err === "object" && "code" in err && err.code === "file_conflict") {
        setDiskChangedNotice(true);
      } else {
        setErrorMessage(formatDesktopError(err).message);
      }
    } finally {
      setSaving(false);
    }
  }, [onSaveFile, saving, sourceText, diskChangedNotice]);

  const handleSaveRef = useRef(handleSave);
  useEffect(() => {
    handleSaveRef.current = handleSave;
  }, [handleSave]);

  // Mount CodeMirror 6 when expanded; destroy cleanly when collapsed
  useEffect(() => {
    if (!expanded || !editorHostRef.current) {
      return;
    }

    const view = new EditorView({
      state: createEditorState(draftRef.current ?? savedContentRef.current),
      parent: editorHostRef.current,
    });

    editorViewRef.current = view;
    return () => {
      draftRef.current = isDirtyRef.current ? sourceText(view.state) : null;
      view.destroy();
      editorViewRef.current = null;
    };
  }, [expanded, createEditorState, sourceText]);

  // A jump is an intent, never a cached copy of the pre-save source span.
  const selectedFile = selectedTarget?.file;
  useEffect(() => {
    if (!selectedFile || activeFileRef.current === selectedFile) return;
    if (isDirtyRef.current) {
      setSwitchWarning(`Unsaved changes in ${activeFileRef.current}. Save or Discard to jump to ${selectedFile}.`);
      return;
    }
    setActiveFile(selectedFile);
  }, [selectedEntityId, selectedFile, jumpRequest]);

  useEffect(() => {
    highlightRef.current = highlightSpan;
    if (expanded && loadedFileRef.current === activeFile && !isDirtyRef.current) {
      applyHighlightAndScroll(highlightSpan);
    }
  }, [highlightSpan, activeFile, expanded, jumpRequest, applyHighlightAndScroll]);

  const prevRevisionRef = useRef(modelRevision);
  useEffect(() => {
    if (!expanded) return;
    const revised = prevRevisionRef.current !== modelRevision;
    prevRevisionRef.current = modelRevision;
    if (isDirtyRef.current) {
      if (!revised) return;
    }
    void loadFileIntoEditor(activeFile);
    return invalidateRead;
  }, [activeFile, modelRevision, expanded, loadFileIntoEditor, invalidateRead]);

  const handleSelectFile = (nextFile: string) => {
    if (isDirtyRef.current) {
      setSwitchWarning(`Unsaved changes in ${activeFile}. Save or Discard before switching to ${nextFile}.`);
      return;
    }
    setActiveFile(nextFile);
  };

  const handleDiscard = () => {
    const view = editorViewRef.current;
    if (view) {
      view.setState(createEditorState(savedContentRef.current));
      applyHighlightAndScroll(highlightRef.current);
    }
    isDirtyRef.current = false;
    setIsDirty(false);
    setSwitchWarning(null);
    setErrorMessage(null);
  };

  const spanBadge = highlightSpan
    ? highlightSpan.start_line === highlightSpan.end_line
      ? `L${highlightSpan.start_line}`
      : `L${highlightSpan.start_line}–L${highlightSpan.end_line}`
    : null;

  return (
    <section
      className={`arction-yaml-pane${
        expanded ? " arction-yaml-pane--expanded" : " arction-yaml-pane--collapsed"
      }`}
      style={expanded ? { height: paneHeight } : undefined}
      data-testid="yaml-source-pane"
      aria-label="YAML Source Editor"
    >
      {expanded && (
        <div
          className="arction-yaml-resizer"
          role="separator"
          aria-label="Resize YAML editor"
          tabIndex={0}
          onPointerDown={(event) => event.currentTarget.setPointerCapture(event.pointerId)}
          onPointerMove={(event) => {
            if (event.currentTarget.hasPointerCapture(event.pointerId)) {
              setPaneHeight(event.currentTarget.parentElement!.getBoundingClientRect().bottom - event.clientY);
            }
          }}
          onKeyDown={(event) => {
            if (event.key === "ArrowUp" || event.key === "ArrowDown") {
              event.preventDefault();
              setPaneHeight(event.currentTarget.parentElement!.offsetHeight + (event.key === "ArrowUp" ? 20 : -20));
            }
          }}
          onDoubleClick={() => setPaneHeight(undefined)}
        />
      )}
      <div className="arction-yaml-pane__header">
        <div className="arction-yaml-pane__left">
          <button
            type="button"
            className="arction-yaml-pane__toggle"
            aria-expanded={expanded}
            onClick={onToggleExpanded}
          >
            <span aria-hidden="true">{expanded ? "▾" : "▸"}</span>
            <span>YAML Source</span>
          </button>

          {expanded && (
            <>
              <select
                aria-label="YAML File"
                className="arction-yaml-pane__file-select arction-mono"
                value={activeFile}
                onChange={(e) => handleSelectFile(e.target.value)}
              >
                {!availableFiles.includes(activeFile) && (
                  <option value={activeFile}>{activeFile}</option>
                )}
                {availableFiles.map((file) => (
                  <option key={file} value={file}>
                    {file}
                  </option>
                ))}
              </select>
              {spanBadge && (
                <span
                  className="arction-yaml-pane__span arction-mono"
                  data-testid="yaml-active-span"
                >
                  {selectedEntityId ? `${selectedEntityId} · ` : ""}
                  {spanBadge}
                </span>
              )}
              {isDirty && (
                <span
                  className="arction-yaml-pane__dirty"
                  data-testid="yaml-dirty-indicator"
                >
                  Unsaved
                </span>
              )}
              {loadingFile && (
                <span className="arction-muted">Loading…</span>
              )}
              {statusMessage && (
                <span className="arction-yaml-pane__status" role="status">
                  {statusMessage}
                </span>
              )}
            </>
          )}
        </div>

        {expanded && (
          <div className="arction-yaml-pane__actions">
            {diskChangedNotice && (
              <button
                type="button"
                className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
                onClick={() => { handleDiscard(); void loadFileIntoEditor(activeFile); }}
              >
                Reload from Disk
              </button>
            )}
            {diskChangedNotice && isDirty && (
              <button type="button" className="arction-desktop-btn arction-desktop-btn--sm"
                disabled={saving} onClick={() => void handleSave(true)}>
                Overwrite Disk
              </button>
            )}
            {isDirty && (
              <button
                type="button"
                className="arction-desktop-btn arction-desktop-btn--secondary arction-desktop-btn--sm"
                disabled={saving}
                onClick={handleDiscard}
              >
                Discard
              </button>
            )}
            <button
              type="button"
              className="arction-desktop-btn arction-desktop-btn--sm"
              disabled={saving || !isDirty || diskChangedNotice}
              onClick={() => void handleSave()}
            >
              {saving ? "Saving…" : "Save YAML"}
            </button>
          </div>
        )}
      </div>

      {expanded && (errorMessage || switchWarning || diskChangedNotice) && (
        <div className="arction-yaml-pane__notices">
          {errorMessage && (
            <div className="arction-authoring-error" role="alert">
              {errorMessage}
            </div>
          )}
          {switchWarning && (
            <div className="arction-authoring-error" role="status">
              {switchWarning}
            </div>
          )}
          {diskChangedNotice && (
            <div className="arction-authoring-error" role="status">
              {activeFile} changed on disk while you have unsaved YAML edits.
            </div>
          )}
        </div>
      )}

      {expanded && (
        <div
          ref={editorHostRef}
          className="arction-yaml-pane__editor"
          data-testid="yaml-editor-surface"
        />
      )}
    </section>
  );
}
