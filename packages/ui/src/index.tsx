export type ArctionShellMode = "readonly" | "desktop";

export interface ArctionShellProps {
  mode: ArctionShellMode;
  projectName?: string;
}

export function ArctionShell({
  mode,
  projectName = "Architecture Project",
}: ArctionShellProps) {
  return (
    <main data-arction-mode={mode}>
      <h1>{projectName}</h1>
      <p>Mode: {mode === "readonly" ? "Read-Only Viewer" : "Desktop IDE"}</p>
    </main>
  );
}
