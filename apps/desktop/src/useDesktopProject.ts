import type {
  ArctionViewId,
  ComputePartition,
  EntityKind,
  NodeLayout,
} from "@arction/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ReloadBannerState } from "./DesktopNoticeBanner";
import {
  formatDesktopError,
  type DesktopBackend,
  type DesktopErrorDisplay,
  type DesktopProjectSnapshot,
  type DesktopReloadEvent,
  type GitStatus,
  type IpcFieldPatch,
} from "./ipc";

export interface UseDesktopProjectOptions {
  backend: DesktopBackend;
  onProjectOpened: () => void;
  onEntityCreated: (entityId: string) => void;
  onEntityDeleted: (entityId: string) => void;
}

export function useDesktopProject({
  backend,
  onProjectOpened,
  onEntityCreated,
  onEntityDeleted,
}: UseDesktopProjectOptions) {
  const [snapshot, setSnapshot] = useState<DesktopProjectSnapshot | null>(null);
  const [gitStatus, setGitStatus] = useState<GitStatus | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [openError, setOpenError] = useState<DesktopErrorDisplay | null>(null);
  const [reloadError, setReloadError] = useState<ReloadBannerState | null>(null);
  const [lastChangedPaths, setLastChangedPaths] = useState<string[]>([]);
  const [pathInput, setPathInput] = useState<string>("");
  const [authoringBusy, setAuthoringBusy] = useState<boolean>(false);
  const [authoringError, setAuthoringError] = useState<string | null>(null);
  const [modelRevision, setModelRevision] = useState<number>(0);
  const [previewRevision, setPreviewRevision] = useState<number>(0);

  const activeProjectPathRef = useRef<string | null>(null);
  const openRequestSeqRef = useRef<number>(0);
  const callbacksRef = useRef({
    onProjectOpened,
    onEntityCreated,
    onEntityDeleted,
  });
  callbacksRef.current = {
    onProjectOpened,
    onEntityCreated,
    onEntityDeleted,
  };

  const applyUpdatedSnapshot = useCallback(
    (nextSnapshot: DesktopProjectSnapshot) => {
      activeProjectPathRef.current = nextSnapshot.project_path;
      setSnapshot(nextSnapshot);
      setGitStatus(nextSnapshot.git_status);
      setReloadError(null);
      setAuthoringError(null);
      setModelRevision((r) => r + 1);
      setPreviewRevision((r) => r + 1);
    },
    [],
  );

  const openProjectAtPath = useCallback(
    async (projectPath: string) => {
      const trimmed = projectPath.trim();
      if (!trimmed) {
        return;
      }
      const requestId = ++openRequestSeqRef.current;
      setPathInput(trimmed);
      setLoading(true);
      setOpenError(null);
      setReloadError(null);

      try {
        const nextSnapshot = await backend.openProject(trimmed);
        if (requestId !== openRequestSeqRef.current) {
          return;
        }
        activeProjectPathRef.current = nextSnapshot.project_path;
        setSnapshot(nextSnapshot);
        setGitStatus(nextSnapshot.git_status);
        setPathInput(nextSnapshot.project_path);
        setLastChangedPaths([]);
        setAuthoringError(null);
        callbacksRef.current.onProjectOpened();
        setModelRevision((r) => r + 1);
        setPreviewRevision((r) => r + 1);
      } catch (err: unknown) {
        if (requestId !== openRequestSeqRef.current) {
          return;
        }
        setOpenError(formatDesktopError(err));
      } finally {
        if (requestId === openRequestSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [backend],
  );

  const handlePickFolder = useCallback(async () => {
    try {
      const selected = await backend.pickProjectDirectory();
      if (selected) {
        await openProjectAtPath(selected);
      }
    } catch (err: unknown) {
      setOpenError(formatDesktopError(err));
    }
  }, [backend, openProjectAtPath]);

  const handleManualReload = useCallback(async () => {
    if (!snapshot) {
      return;
    }
    setReloadError(null);
    setOpenError(null);
    try {
      const nextSnapshot = await backend.reloadProject();
      activeProjectPathRef.current = nextSnapshot.project_path;
      setSnapshot(nextSnapshot);
      setGitStatus(nextSnapshot.git_status);
      setModelRevision((r) => r + 1);
      setPreviewRevision((r) => r + 1);
    } catch (err: unknown) {
      const formatted = formatDesktopError(err);
      setReloadError({
        message: formatted.message,
        diagnostics: formatted.diagnostics,
        changedPaths: [],
      });
      setPreviewRevision((r) => r + 1);
    }
  }, [backend, snapshot]);

  const handlePatchFields = useCallback(
    async (entityId: string, patches: IpcFieldPatch[]) => {
      setAuthoringBusy(true);
      try {
        const res = await backend.patchEntityFields(entityId, patches);
        applyUpdatedSnapshot(res.snapshot);
      } catch (err: unknown) {
        throw new Error(formatDesktopError(err).message);
      } finally {
        setAuthoringBusy(false);
      }
    },
    [backend, applyUpdatedSnapshot],
  );

  const handleUpdatePartition = useCallback(
    async (nodeId: string, partition: ComputePartition) => {
      setAuthoringBusy(true);
      try {
        const res = await backend.updateComputePartition(nodeId, partition);
        applyUpdatedSnapshot(res.snapshot);
      } catch (err: unknown) {
        throw new Error(formatDesktopError(err).message);
      } finally {
        setAuthoringBusy(false);
      }
    },
    [backend, applyUpdatedSnapshot],
  );

  const handleCreateEntity = useCallback(
    async (kind: EntityKind, data: Record<string, unknown>) => {
      setAuthoringBusy(true);
      try {
        const res = await backend.createEntity(kind, data);
        applyUpdatedSnapshot(res.snapshot);
        callbacksRef.current.onEntityCreated(res.outcome.entity_id);
      } catch (err: unknown) {
        throw new Error(formatDesktopError(err).message);
      } finally {
        setAuthoringBusy(false);
      }
    },
    [backend, applyUpdatedSnapshot],
  );

  const handleDeleteEntity = useCallback(
    async (entityId: string) => {
      setAuthoringBusy(true);
      setAuthoringError(null);
      try {
        const res = await backend.deleteEntity(entityId);
        applyUpdatedSnapshot(res.snapshot);
        callbacksRef.current.onEntityDeleted(entityId);
      } catch (err: unknown) {
        setAuthoringError(formatDesktopError(err).message);
      } finally {
        setAuthoringBusy(false);
      }
    },
    [backend, applyUpdatedSnapshot],
  );

  const handleSaveNodeLayouts = useCallback(
    async (view: ArctionViewId, updates: Record<string, NodeLayout>) => {
      try {
        const res = await backend.upsertViewLayout(view, updates);
        applyUpdatedSnapshot(res.snapshot);
      } catch (err: unknown) {
        setAuthoringError(formatDesktopError(err).message);
      }
    },
    [backend, applyUpdatedSnapshot],
  );

  const handleResetViewLayout = useCallback(
    async (view: ArctionViewId) => {
      setAuthoringBusy(true);
      setAuthoringError(null);
      try {
        const res = await backend.resetViewLayout(view);
        applyUpdatedSnapshot(res.snapshot);
      } catch (err: unknown) {
        setAuthoringError(formatDesktopError(err).message);
      } finally {
        setAuthoringBusy(false);
      }
    },
    [backend, applyUpdatedSnapshot],
  );

  const handleReadProjectFile = useCallback(
    async (relPath: string) => {
      try {
        const res = await backend.readProjectFile(relPath);
        return res.content;
      } catch (err: unknown) {
        throw new Error(formatDesktopError(err).message);
      }
    },
    [backend],
  );

  const handleSaveProjectFile = useCallback(
    async (relPath: string, content: string) => {
      try {
        const res = await backend.writeProjectFile(relPath, content);
        applyUpdatedSnapshot(res.snapshot);
      } catch (err: unknown) {
        throw new Error(formatDesktopError(err).message);
      }
    },
    [backend, applyUpdatedSnapshot],
  );

  useEffect(() => {
    let active = true;
    let unlisten: (() => void) | null = null;

    const handleReloadEvent = (event: DesktopReloadEvent) => {
      if (!active) {
        return;
      }
      const eventProjectPath =
        event.kind === "reloaded"
          ? event.snapshot.project_path
          : event.project_path;
      if (
        activeProjectPathRef.current === null ||
        eventProjectPath !== activeProjectPathRef.current
      ) {
        return;
      }

      if (event.kind === "reloaded") {
        activeProjectPathRef.current = event.snapshot.project_path;
        setSnapshot(event.snapshot);
        setGitStatus(event.snapshot.git_status);
        setReloadError(null);
        setOpenError(null);
        setLastChangedPaths(event.changed_paths);
        setModelRevision((r) => r + 1);
        setPreviewRevision((r) => r + 1);
      } else {
        setGitStatus(event.git_status);
        setReloadError({
          message: event.message,
          diagnostics: event.diagnostics,
          changedPaths: event.changed_paths,
        });
        setPreviewRevision((r) => r + 1);
      }
    };

    void backend.onProjectReloaded(handleReloadEvent).then((fn) => {
      if (active) {
        unlisten = fn;
      } else {
        fn();
      }
    });

    void backend.getInitialProjectPath().then((initialPath) => {
      if (active && initialPath) {
        void openProjectAtPath(initialPath);
      }
    });

    return () => {
      active = false;
      unlisten?.();
    };
  }, [backend, openProjectAtPath]);

  return {
    snapshot,
    activeGitStatus: gitStatus ?? snapshot?.git_status ?? null,
    loading,
    openError,
    setOpenError,
    reloadError,
    lastChangedPaths,
    pathInput,
    setPathInput,
    authoringBusy,
    authoringError,
    setAuthoringError,
    modelRevision,
    previewRevision,
    openProjectAtPath,
    handlePickFolder,
    handleManualReload,
    handlePatchFields,
    handleUpdatePartition,
    handleCreateEntity,
    handleDeleteEntity,
    handleSaveNodeLayouts,
    handleResetViewLayout,
    handleReadProjectFile,
    handleSaveProjectFile,
  };
}
