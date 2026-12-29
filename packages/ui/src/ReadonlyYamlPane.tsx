import { useEffect, useRef } from "react";
import type { PagesModelBundle, SourceSpan } from "./types";

export interface ReadonlySourceTarget {
  file: string;
  span: SourceSpan | null;
}

export function resolveReadonlySourceTarget(
  model: PagesModelBundle,
  entityId: string | null,
): ReadonlySourceTarget | null {
  if (!entityId) return null;
  const m = model.model;
  const lists: Array<Array<{ id: string; source_file?: string; source_span?: SourceSpan | null }>> = [
    m.teams,
    m.domains,
    m.functions,
    m.interfaces,
    m.pdus ?? [],
    m.frames ?? [],
    m.schedule_tables ?? [],
    m.socket_connections ?? [],
    m.service_bindings ?? [],
    m.nodes,
    m.networks,
    m.links,
    m.power_rails,
    m.power_channels,
    m.function_allocations,
    m.interface_routes,
    m.diagnostic_routes ?? [],
  ];
  for (const list of lists) {
    const found = list.find((item) => item.id === entityId);
    if (found?.source_file) {
      return { file: found.source_file, span: found.source_span ?? null };
    }
  }
  for (const iface of m.interfaces) {
    if (iface.data_elements?.some((el) => el.id === entityId) && iface.source_file) {
      return {
        file: iface.source_file,
        span: model.data_element_spans?.[entityId] ?? iface.source_span ?? null,
      };
    }
  }
  for (const node of m.nodes) {
    if (node.partitions.some((part) => part.id === entityId) && node.source_file) {
      return {
        file: node.source_file,
        span: model.partition_spans?.[entityId] ?? node.source_span ?? null,
      };
    }
  }
  return null;
}

export interface ReadonlyYamlPaneProps {
  model: PagesModelBundle;
  selectedEntityId: string | null;
  jumpSeq: number;
  onClose: () => void;
}

export function ReadonlyYamlPane({
  model,
  selectedEntityId,
  jumpSeq,
  onClose,
}: ReadonlyYamlPaneProps) {
  const target = resolveReadonlySourceTarget(model, selectedEntityId);
  const content = target ? model.source_files?.[target.file] : undefined;
  const startLineRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    startLineRef.current?.scrollIntoView?.({ block: "center" });
  }, [target?.file, target?.span?.start_line, jumpSeq]);

  if (!target || content === undefined) {
    return null;
  }

  const lines = content.split("\n");
  const start = target.span?.start_line ?? null;
  const end = target.span ? Math.max(target.span.start_line, target.span.end_line) : null;
  const spanLabel =
    start !== null
      ? end !== null && end > start
        ? `:${start}-${end}`
        : `:${start}`
      : "";

  return (
    <section
      className="arction-readonly-yaml"
      data-testid="readonly-yaml-pane"
      aria-label="YAML Source"
    >
      <div className="arction-readonly-yaml__header">
        <span className="arction-mono">
          {target.file}
          {spanLabel}
        </span>
        <span className="arction-muted">Read-Only YAML</span>
        <button
          type="button"
          className="arction-view-tab-btn"
          aria-label="Close YAML"
          onClick={onClose}
        >
          ×
        </button>
      </div>
      <div className="arction-readonly-yaml__body">
        {lines.map((line, index) => {
          const lineNo = index + 1;
          const highlighted = start !== null && end !== null && lineNo >= start && lineNo <= end;
          return (
            <div
              key={lineNo}
              ref={lineNo === start ? startLineRef : undefined}
              data-line={lineNo}
              data-highlighted={highlighted ? "true" : undefined}
              className={
                highlighted
                  ? "arction-readonly-yaml__line arction-readonly-yaml__line--highlighted"
                  : "arction-readonly-yaml__line"
              }
            >
              <span className="arction-readonly-yaml__gutter">{lineNo}</span>
              <code className="arction-readonly-yaml__code">{line || " "}</code>
            </div>
          );
        })}
      </div>
    </section>
  );
}
