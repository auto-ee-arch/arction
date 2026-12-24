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
import type { PagesModelBundle, SourceSpan } from "@arction/ui";

export interface EntitySourceTarget {
  file: string;
  span: SourceSpan | null;
}

export interface YamlSourcePaneProps {
  model: PagesModelBundle;
  modelRevision: number;
  selectedEntityId: string | null;
  expanded: boolean;
  jumpRequest?: { file: string; span: SourceSpan | null; seq: number } | null;
  onToggleExpanded: () => void;
  onReadFile: (relPath: string) => Promise<string>;
  onSaveFile: (relPath: string, content: string) => Promise<void>;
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

  const lists: Array<
    Array<{ id: string; source_file: string; source_span?: SourceSpan | null }>
  > = [
    model.model.teams,
    model.model.domains,
    model.model.functions,
    model.model.interfaces,
    model.model.nodes,
    model.model.networks,
    model.model.links,
    model.model.power_rails,
    model.model.power_channels,
    model.model.function_allocations,
    model.model.interface_routes,
  ];

  for (const list of lists) {
    const found = list.find((item) => item.id === entityId);
    if (found) {
      return {
        file: found.source_file,
        span: found.source_span ?? null,
      };
    }
  }

  for (const node of model.model.nodes) {
    if (node.partitions.some((p) => p.id === entityId)) {
      return {
        file: node.source_file,
        span: node.source_span ?? null,
      };
    }
  }

  return null;
}

export function collectProjectYamlFiles(model: PagesModelBundle): string[] {
  const files = new Set<string>(["arction.yaml"]);
  const lists: Array<Array<{ source_file: string }>> = [
    model.model.teams,
    model.model.domains,
    model.model.functions,
    model.model.interfaces,
    model.model.nodes,
    model.model.networks,
    model.model.links,
    model.model.power_rails,
    model.model.power_channels,
    model.model.function_allocations,
    model.model.interface_routes,
  ];
  for (const list of lists) {
    for (const item of list) {
      if (item.source_file) {
        files.add(item.source_file);
      }
    }
  }
  for (const view of Object.keys(model.layouts)) {
    files.add(`.arction/views/${view}.layout.yaml`);
  }
  return Array.from(files).sort();
}

export function YamlSourcePane({
  model,
  modelRevision,
  selectedEntityId,
  expanded,
  jumpRequest,
  onToggleExpanded,
  onReadFile,
  onSaveFile,
}: YamlSourcePaneProps) {
  const availableFiles = useMemo(() => collectProjectYamlFiles(model), [model]);
  const selectedTarget = useMemo(
    () => resolveEntitySourceTarget(model, selectedEntityId),
    [model, selectedEntityId],
  );

  const [activeFile, setActiveFile] = useState<string>(
    () => selectedTarget?.file ?? availableFiles[0] ?? "arction.yaml",
  );
  const [highlightSpan, setHighlightSpan] = useState<SourceSpan | null>(
    () => selectedTarget?.span ?? null,
  );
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
  const loadedFileRef = useRef<string | null>(null);
  const isDirtyRef = useRef<boolean>(false);
  const activeFileRef = useRef<string>(activeFile);
  const loadSeqRef = useRef<number>(0);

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

  const loadFileIntoEditor = useCallback(
    async (relPath: string, spanToHighlight: SourceSpan | null) => {
      const seq = ++loadSeqRef.current;
      setLoadingFile(true);
      setErrorMessage(null);
      setDiskChangedNotice(false);
      setSwitchWarning(null);
      try {
        const content = await onReadFile(relPath);
        if (seq !== loadSeqRef.current) return;
        savedContentRef.current = content;
        loadedFileRef.current = relPath;
        setIsDirty(false);
        const view = editorViewRef.current;
        if (view) {
          const currentDoc = view.state.doc.toString();
          if (currentDoc !== content) {
            view.dispatch({
              changes: { from: 0, to: currentDoc.length, insert: content },
              annotations: ProgrammaticSync.of(true),
            });
          }
          applyHighlightAndScroll(spanToHighlight);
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
    [onReadFile, applyHighlightAndScroll],
  );

  const handleSave = useCallback(async () => {
    const view = editorViewRef.current;
    if (!view || saving) return;
    const fileToSave = activeFileRef.current;
    const content = view.state.doc.toString();
    setSaving(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      await onSaveFile(fileToSave, content);
      savedContentRef.current = content;
      setIsDirty(false);
      setDiskChangedNotice(false);
      setSwitchWarning(null);
      setStatusMessage(`Saved ${fileToSave}`);
    } catch (err: unknown) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }, [onSaveFile, saving]);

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
      state: EditorState.create({
        doc: savedContentRef.current,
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
            const nextText = update.state.doc.toString();
            const dirty = nextText !== savedContentRef.current;
            setIsDirty(dirty);
            setStatusMessage(null);
          }),
        ],
      }),
      parent: editorHostRef.current,
    });

    editorViewRef.current = view;
    void loadFileIntoEditor(activeFileRef.current, highlightSpan);

    return () => {
      view.destroy();
      editorViewRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [expanded]);

  // Sync active file & highlight when selected entity changes
  useEffect(() => {
    if (!selectedTarget) {
      setHighlightSpan(null);
      if (expanded) {
        applyHighlightAndScroll(null);
      }
      return;
    }

    if (selectedTarget.file === activeFileRef.current) {
      setHighlightSpan(selectedTarget.span);
      if (expanded) {
        applyHighlightAndScroll(selectedTarget.span);
      }
      return;
    }

    if (isDirtyRef.current) {
      setSwitchWarning(
        `Unsaved changes in ${activeFileRef.current}. Save or Discard to jump to ${selectedTarget.file}.`,
      );
      return;
    }

    setActiveFile(selectedTarget.file);
    setHighlightSpan(selectedTarget.span);
    if (expanded) {
      void loadFileIntoEditor(selectedTarget.file, selectedTarget.span);
    }
  }, [selectedTarget, expanded, loadFileIntoEditor, applyHighlightAndScroll]);

  // Handle explicit jump requests (e.g., "View in YAML" button in inspector)
  useEffect(() => {
    if (!jumpRequest) return;
    if (jumpRequest.file !== activeFileRef.current && isDirtyRef.current) {
      setSwitchWarning(
        `Unsaved changes in ${activeFileRef.current}. Save or Discard to jump to ${jumpRequest.file}.`,
      );
      return;
    }
    setActiveFile(jumpRequest.file);
    setHighlightSpan(jumpRequest.span);
    if (expanded) {
      if (loadedFileRef.current === jumpRequest.file) {
        applyHighlightAndScroll(jumpRequest.span);
      } else {
        void loadFileIntoEditor(jumpRequest.file, jumpRequest.span);
      }
    }
  }, [jumpRequest, expanded, loadFileIntoEditor, applyHighlightAndScroll]);

  // Refresh open file cleanly when the model reloads from external edits or form saves
  const prevRevisionRef = useRef<number>(modelRevision);
  useEffect(() => {
    if (prevRevisionRef.current === modelRevision) {
      return;
    }
    prevRevisionRef.current = modelRevision;
    if (!expanded) {
      return;
    }
    if (isDirtyRef.current) {
      setDiskChangedNotice(true);
      return;
    }
    void loadFileIntoEditor(activeFileRef.current, highlightSpan);
  }, [modelRevision, expanded, highlightSpan, loadFileIntoEditor]);

  const handleSelectFile = (nextFile: string) => {
    if (nextFile === activeFile) return;
    if (isDirtyRef.current) {
      setSwitchWarning(
        `Unsaved changes in ${activeFile}. Save or Discard before switching to ${nextFile}.`,
      );
      return;
    }
    setActiveFile(nextFile);
    const nextSpan =
      selectedTarget && selectedTarget.file === nextFile
        ? selectedTarget.span
        : null;
    setHighlightSpan(nextSpan);
    if (expanded) {
      void loadFileIntoEditor(nextFile, nextSpan);
    }
  };

  const handleDiscard = () => {
    const view = editorViewRef.current;
    if (view) {
      const currentDoc = view.state.doc.toString();
      view.dispatch({
        changes: { from: 0, to: currentDoc.length, insert: savedContentRef.current },
        annotations: ProgrammaticSync.of(true),
      });
    }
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
      data-testid="yaml-source-pane"
      aria-label="YAML Source Editor"
    >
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
                onClick={() => void loadFileIntoEditor(activeFile, highlightSpan)}
              >
                Reload from Disk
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
              disabled={saving || !isDirty}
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
