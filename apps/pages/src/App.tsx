import {
  ArctionShell,
  type ComparisonManifest,
  type ComparisonPairSummary,
  type DiffReport,
  type PagesModelBundle,
} from "@arction/ui";
import { useCallback, useEffect, useState } from "react";

export interface PagesAppProps {
  modelUrl?: string;
}

function isPagesModelBundle(value: unknown): value is PagesModelBundle {
  if (!value || typeof value !== "object") {
    return false;
  }
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.bundle_version === "number" &&
    typeof obj.schema_version === "number" &&
    typeof obj.project === "object" &&
    obj.project !== null &&
    typeof obj.model === "object" &&
    obj.model !== null &&
    typeof obj.budgets === "object" &&
    obj.budgets !== null
  );
}

function isComparisonManifest(value: unknown): value is ComparisonManifest {
  if (!value || typeof value !== "object") {
    return false;
  }
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.manifest_version === "number" &&
    typeof obj.index_path === "string" &&
    Array.isArray(obj.pairs)
  );
}

function isDiffReport(value: unknown): value is DiffReport {
  if (!value || typeof value !== "object") {
    return false;
  }
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.base === "string" &&
    typeof obj.head === "string" &&
    typeof obj.summary === "object" &&
    obj.summary !== null &&
    Array.isArray(obj.entities) &&
    typeof obj.budgets === "object" &&
    obj.budgets !== null &&
    Array.isArray(obj.direct_changes) &&
    Array.isArray(obj.impacted_teams)
  );
}

function resolveBaseDir(modelUrl: string): string {
  const pathOnly = modelUrl.split(/[?#]/, 1)[0] ?? "";
  const slashIdx = pathOnly.lastIndexOf("/");
  return slashIdx < 0 ? "./" : pathOnly.slice(0, slashIdx + 1);
}

function resolveSafeRelativeAssetUrl(baseDir: string, relPath: string): string {
  const trimmed = relPath.trim();
  if (
    !trimmed ||
    trimmed.startsWith("/") ||
    trimmed.includes("://") ||
    trimmed.startsWith("//")
  ) {
    throw new Error(`Unsafe relative asset path: ${relPath}`);
  }
  const cleanRel = trimmed.replace(/^\.\/+/, "");
  const segments = cleanRel.split("/");
  if (segments.some((seg) => !seg || seg === "." || seg === "..")) {
    throw new Error(`Unsafe relative asset path: ${relPath}`);
  }
  const cleanBase = baseDir.endsWith("/") ? baseDir : `${baseDir}/`;
  return `${cleanBase}${cleanRel}`;
}

export function App({ modelUrl = "./model.json" }: PagesAppProps) {
  const [model, setModel] = useState<PagesModelBundle | null>(null);
  const [comparisonManifest, setComparisonManifest] =
    useState<ComparisonManifest | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const assetBaseUrl = resolveBaseDir(modelUrl);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    setComparisonManifest(null);

    fetch(modelUrl, {
      signal: controller.signal,
      headers: { Accept: "application/json" },
    })
      .then(async (response) => {
        if (!response.ok) {
          throw new Error(
            `Failed to load ${modelUrl}: HTTP ${response.status} ${response.statusText}`.trim(),
          );
        }
        const payload: unknown = await response.json();
        if (!isPagesModelBundle(payload)) {
          throw new Error(`Invalid Arction model bundle format in ${modelUrl}`);
        }
        if (controller.signal.aborted) {
          return;
        }
        setModel(payload);
        const embeddedManifest = payload.comparisons ?? null;
        setComparisonManifest(embeddedManifest);
        setLoading(false);

        if (embeddedManifest?.index_path) {
          const indexUrl = resolveSafeRelativeAssetUrl(
            assetBaseUrl,
            embeddedManifest.index_path,
          );
          try {
            const indexRes = await fetch(indexUrl, {
              signal: controller.signal,
              headers: { Accept: "application/json" },
            });
            if (indexRes.ok) {
              const indexPayload: unknown = await indexRes.json();
              if (!controller.signal.aborted && isComparisonManifest(indexPayload)) {
                setComparisonManifest(indexPayload);
              }
            }
          } catch {
            // Retain embedded manifest summary if index fetch is aborted or unavailable
          }
        }
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) {
          return;
        }
        const message =
          err instanceof Error ? err.message : `Failed to load ${modelUrl}`;
        setError(message);
        setLoading(false);
      });

    return () => {
      controller.abort();
    };
  }, [modelUrl, assetBaseUrl]);

  const loadComparisonDiff = useCallback(
    async (pair: ComparisonPairSummary): Promise<DiffReport> => {
      const diffUrl = resolveSafeRelativeAssetUrl(assetBaseUrl, pair.diff_path);
      const response = await fetch(diffUrl, {
        headers: { Accept: "application/json" },
      });
      if (!response.ok) {
        throw new Error(
          `Failed to load ${diffUrl}: HTTP ${response.status} ${response.statusText}`.trim(),
        );
      }
      const payload: unknown = await response.json();
      if (!isDiffReport(payload)) {
        throw new Error(`Invalid Arction diff report format in ${diffUrl}`);
      }
      return payload;
    },
    [assetBaseUrl],
  );

  return (
    <ArctionShell
      mode="readonly"
      projectName="Arction Pages Viewer"
      model={model}
      loading={loading}
      error={error}
      matrixExportBaseUrl={assetBaseUrl}
      comparisonManifest={comparisonManifest}
      loadComparisonDiff={loadComparisonDiff}
    />
  );
}
