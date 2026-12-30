import { ArctionShell, type PagesModelBundle } from "@arction/ui";
import { useEffect, useState } from "react";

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

function resolveBaseDir(modelUrl: string): string {
  const pathOnly = modelUrl.split(/[?#]/, 1)[0] ?? "";
  const slashIdx = pathOnly.lastIndexOf("/");
  return slashIdx < 0 ? "./" : pathOnly.slice(0, slashIdx + 1);
}

export function App({ modelUrl = "./model.json" }: PagesAppProps) {
  const [model, setModel] = useState<PagesModelBundle | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const matrixExportBaseUrl = resolveBaseDir(modelUrl);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);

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
        if (!controller.signal.aborted) {
          setModel(payload);
          setLoading(false);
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
  }, [modelUrl]);

  return (
    <ArctionShell
      mode="readonly"
      projectName="Arction Pages Viewer"
      model={model}
      loading={loading}
      error={error}
      matrixExportBaseUrl={matrixExportBaseUrl}
    />
  );
}
