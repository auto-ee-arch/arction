import type { Diagnostic, PagesModelBundle } from "@arction/ui";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open as openDialog } from "@tauri-apps/plugin-dialog";

export const PROJECT_RELOADED_EVENT = "arction://project-reloaded";

export interface GitStatus {
  is_git_repo: boolean;
  branch: string | null;
  modified_files: number;
  repo_root: string | null;
}

export interface DesktopProjectSnapshot {
  project_path: string;
  bundle: PagesModelBundle;
  git_status: GitStatus;
  loaded_at_ms: number;
}

export type DesktopReloadEvent =
  | {
      kind: "reloaded";
      snapshot: DesktopProjectSnapshot;
      changed_paths: string[];
    }
  | {
      kind: "reload_error";
      project_path: string;
      message: string;
      diagnostics: Diagnostic[];
      git_status: GitStatus;
      changed_paths: string[];
    };

export type DesktopErrorCode =
  | "invalid_project_path"
  | "project_load_failed"
  | "layout_error"
  | "state_lock_error"
  | "no_project_open"
  | "watcher_init_failed"
  | "watcher_start_failed"
  | "watcher_thread_failed"
  | "task_join_error"
  | "tauri_runtime_unavailable";

export interface DesktopCommandError {
  code: DesktopErrorCode;
  message: string;
  diagnostics?: Diagnostic[];
}

export interface DesktopErrorDisplay {
  message: string;
  diagnostics: Diagnostic[];
}

export interface DesktopBackend {
  getInitialProjectPath(): Promise<string | null>;
  pickProjectDirectory(): Promise<string | null>;
  openProject(path: string): Promise<DesktopProjectSnapshot>;
  reloadProject(): Promise<DesktopProjectSnapshot>;
  getGitStatus(path?: string): Promise<GitStatus>;
  closeProject(): Promise<void>;
  onProjectReloaded(
    handler: (event: DesktopReloadEvent) => void,
  ): Promise<() => void>;
}

export function isTauriRuntime(): boolean {
  return (
    typeof window !== "undefined" &&
    "__TAURI_INTERNALS__" in (window as unknown as Record<string, unknown>)
  );
}

function assertTauriRuntime(): void {
  if (!isTauriRuntime()) {
    throw {
      code: "tauri_runtime_unavailable",
      message:
        "Desktop IPC is unavailable outside the Tauri desktop runtime.",
    } satisfies DesktopCommandError;
  }
}

export function formatDesktopError(err: unknown): DesktopErrorDisplay {
  if (err && typeof err === "object") {
    const obj = err as Partial<DesktopCommandError>;
    if (typeof obj.message === "string" && obj.message.trim().length > 0) {
      return {
        message: obj.message,
        diagnostics: Array.isArray(obj.diagnostics) ? obj.diagnostics : [],
      };
    }
  }
  if (err instanceof Error) {
    return { message: err.message, diagnostics: [] };
  }
  if (typeof err === "string" && err.trim().length > 0) {
    return { message: err, diagnostics: [] };
  }
  return { message: "Unexpected desktop IPC error", diagnostics: [] };
}

export function createTauriBackend(): DesktopBackend {
  return {
    async getInitialProjectPath() {
      if (!isTauriRuntime()) {
        return null;
      }
      return invoke<string | null>("get_initial_project_path");
    },

    async pickProjectDirectory() {
      if (!isTauriRuntime()) {
        return null;
      }
      const selected = await openDialog({
        directory: true,
        multiple: false,
        title: "Open Architecture Project Folder",
      });
      if (typeof selected === "string" && selected.length > 0) {
        return selected;
      }
      if (Array.isArray(selected) && typeof selected[0] === "string") {
        return selected[0];
      }
      return null;
    },

    async openProject(path: string) {
      assertTauriRuntime();
      return invoke<DesktopProjectSnapshot>("open_project", { path });
    },

    async reloadProject() {
      assertTauriRuntime();
      return invoke<DesktopProjectSnapshot>("reload_project");
    },

    async getGitStatus(path?: string) {
      if (!isTauriRuntime()) {
        return {
          is_git_repo: false,
          branch: null,
          modified_files: 0,
          repo_root: null,
        };
      }
      return invoke<GitStatus>("get_git_status", { path: path ?? null });
    },

    async closeProject() {
      if (!isTauriRuntime()) {
        return;
      }
      await invoke<void>("close_project");
    },

    async onProjectReloaded(handler) {
      if (!isTauriRuntime()) {
        return () => {};
      }
      const unlisten = await listen<DesktopReloadEvent>(
        PROJECT_RELOADED_EVENT,
        (event) => {
          handler(event.payload);
        },
      );
      return unlisten;
    },
  };
}
