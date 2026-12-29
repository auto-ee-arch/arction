import type {
  ArctionViewId,
  ComputePartition,
  EntityKind,
  NodeLayout,
} from "@arction/ui";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReloadBannerState } from "./DesktopNoticeBanner";
import {
  formatDesktopError,
  type DesktopBackend,
  type DesktopErrorDisplay,
  type DesktopProjectSnapshot,
  type DesktopReloadEvent,
  type GitStatus,
  type InitProjectRequest,
  type IpcFieldPatch,
  type PackOptions,
  type ReprogrammingBudgetConfigInput,
} from "./ipc";

export interface UseDesktopProjectOptions {
  backend: DesktopBackend;
  onProjectOpened: (snapshot: DesktopProjectSnapshot) => void;
  onProjectInitialized?: (snapshot: DesktopProjectSnapshot) => void;
  onEntityCreated: (entityId: string, kind: EntityKind) => void;
  onEntityDeleted: (entityId: string) => void;
}

export function useDesktopProject({
  backend,
  onProjectOpened,
  onProjectInitialized,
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
    onProjectInitialized,
    onEntityCreated,
    onEntityDeleted,
  });
  useLayoutEffect(() => {
    callbacksRef.current = {
      onProjectOpened,
      onProjectInitialized,
      onEntityCreated,
      onEntityDeleted,
    };
  }, [onProjectOpened, onProjectInitialized, onEntityCreated, onEntityDeleted]);

  const commitProjectSnapshot = useCallback(
    (nextSnapshot: DesktopProjectSnapshot) => {
      activeProjectPathRef.current = nextSnapshot.project_path;
      setSnapshot(nextSnapshot);
      setGitStatus(nextSnapshot.git_status);
      setModelRevision((r) => r + 1);
      setPreviewRevision((r) => r + 1);
    },
    [],
  );

  const applyUpdatedSnapshot = useCallback(
    (nextSnapshot: DesktopProjectSnapshot) => {
      commitProjectSnapshot(nextSnapshot);
      setReloadError(null);
      setAuthoringError(null);
    },
    [commitProjectSnapshot],
  );

  const runAuthoringAction = useCallback(
    async (
      action: () => Promise<void>,
      errorMode: "throw" | "banner",
    ) => {
      setAuthoringBusy(true);
      if (errorMode === "banner") {
        setAuthoringError(null);
      }
      try {
        await action();
      } catch (err: unknown) {
        const message = formatDesktopError(err).message;
        if (errorMode === "throw") {
          throw new Error(message);
        }
        setAuthoringError(message);
      } finally {
        setAuthoringBusy(false);
      }
    },
    [],
  );

  const runProjectTransition = useCallback(
    async (
      loadSnapshot: () => Promise<DesktopProjectSnapshot>,
      options: {
        errorMode: "state" | "throw";
        onCommitted?: (nextSnapshot: DesktopProjectSnapshot) => void;
      },
    ) => {
      const requestId = ++openRequestSeqRef.current;
      setLoading(true);
      setOpenError(null);
      setReloadError(null);
      try {
        const nextSnapshot = await loadSnapshot();
        if (requestId !== openRequestSeqRef.current) {
          return;
        }
        commitProjectSnapshot(nextSnapshot);
        setPathInput(nextSnapshot.project_path);
        setLastChangedPaths([]);
        setAuthoringError(null);
        callbacksRef.current.onProjectOpened(nextSnapshot);
        options.onCommitted?.(nextSnapshot);
      } catch (err: unknown) {
        if (options.errorMode === "throw") {
          throw new Error(formatDesktopError(err).message);
        }
        if (requestId === openRequestSeqRef.current) {
          setOpenError(formatDesktopError(err));
        }
      } finally {
        if (requestId === openRequestSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [commitProjectSnapshot],
  );

  const openProjectAtPath = useCallback(
    async (projectPath: string) => {
      const trimmed = projectPath.trim();
      if (!trimmed) {
        return;
      }
      setPathInput(trimmed);
      await runProjectTransition(() => backend.openProject(trimmed), {
        errorMode: "state",
      });
    },
    [backend, runProjectTransition],
  );

  const handleInitProject = useCallback(
    async (request: InitProjectRequest) => {
      await runProjectTransition(
        async () => (await backend.initProject(request)).snapshot,
        {
          errorMode: "throw",
          onCommitted: (initializedSnapshot) =>
            callbacksRef.current.onProjectInitialized?.(initializedSnapshot),
        },
      );
    },
    [backend, runProjectTransition],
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
      commitProjectSnapshot(nextSnapshot);
    } catch (err: unknown) {
      const formatted = formatDesktopError(err);
      setReloadError({
        message: formatted.message,
        problems: formatted.problems,
        changedPaths: [],
      });
      setPreviewRevision((r) => r + 1);
    }
  }, [backend, snapshot, commitProjectSnapshot]);

  const handlePatchFields = useCallback(
    async (entityId: string, patches: IpcFieldPatch[]) =>
      runAuthoringAction(async () => {
        const res = await backend.patchEntityFields(entityId, patches);
        applyUpdatedSnapshot(res.snapshot);
      }, "throw"),
    [backend, applyUpdatedSnapshot, runAuthoringAction],
  );

  const handleUpdatePartition = useCallback(
    async (nodeId: string, partition: ComputePartition) =>
      runAuthoringAction(async () => {
        const res = await backend.updateComputePartition(nodeId, partition);
        applyUpdatedSnapshot(res.snapshot);
      }, "throw"),
    [backend, applyUpdatedSnapshot, runAuthoringAction],
  );

  const handleSetPartitions = useCallback(
    async (nodeId: string, partitions: ComputePartition[]) =>
      runAuthoringAction(async () => {
        const res = await backend.setNodeComputePartitions(nodeId, partitions);
        applyUpdatedSnapshot(res.snapshot);
      }, "throw"),
    [backend, applyUpdatedSnapshot, runAuthoringAction],
  );

  const handleCreateEntity = useCallback(
    async (kind: EntityKind, data: Record<string, unknown>) =>
      runAuthoringAction(async () => {
        const res = await backend.createEntity(kind, data);
        applyUpdatedSnapshot(res.snapshot);
        callbacksRef.current.onEntityCreated(res.outcome.entity_id, kind);
      }, "throw"),
    [backend, applyUpdatedSnapshot, runAuthoringAction],
  );

  const handleDeleteEntity = useCallback(
    async (entityId: string) =>
      runAuthoringAction(async () => {
        const res = await backend.deleteEntity(entityId);
        applyUpdatedSnapshot(res.snapshot);
        callbacksRef.current.onEntityDeleted(entityId);
      }, "banner"),
    [backend, applyUpdatedSnapshot, runAuthoringAction],
  );

  const handleApplyAutoPack = useCallback(
    async (options: PackOptions, expectedRevision: string) =>
      runAuthoringAction(async () => {
        const res = await backend.applyAutoPack(options, expectedRevision);
        applyUpdatedSnapshot(res.snapshot);
      }, "throw"),
    [backend, applyUpdatedSnapshot, runAuthoringAction],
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
    async (view: ArctionViewId) =>
      runAuthoringAction(async () => {
        const res = await backend.resetViewLayout(view);
        applyUpdatedSnapshot(res.snapshot);
      }, "banner"),
    [backend, applyUpdatedSnapshot, runAuthoringAction],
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

  const handleUpdateReprogrammingBudgetConfig = useCallback(
    async (config: ReprogrammingBudgetConfigInput) =>
      runAuthoringAction(async () => {
        const updated = await backend.updateReprogrammingBudgetConfig(config);
        applyUpdatedSnapshot(updated);
      }, "throw"),
    [backend, applyUpdatedSnapshot, runAuthoringAction],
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
        commitProjectSnapshot(event.snapshot);
        setReloadError(null);
        setOpenError(null);
        setLastChangedPaths(event.changed_paths);
      } else {
        setGitStatus(event.git_status);
        setReloadError({
          message: event.message,
          problems: event.problems,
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
  }, [backend, openProjectAtPath, commitProjectSnapshot]);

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
    handleInitProject,
    handlePickFolder,
    handleManualReload,
    handleSyncCodeowners: () => runAuthoringAction(async () => {
      const result = await backend.syncCodeowners();
      if (result.project_path !== activeProjectPathRef.current) return;
      setSnapshot((prev) => prev?.project_path === result.project_path
        ? { ...prev, codeowners: result.codeowners, git_status: result.git_status }
        : prev);
      setGitStatus(result.git_status);
    }, "banner"),
    handlePatchFields,
    handleUpdatePartition,
    handleSetPartitions,
    handleCreateEntity,
    handleDeleteEntity,
    handleApplyAutoPack,
    handleSaveNodeLayouts,
    handleResetViewLayout,
    handleReadProjectFile,
    handleSaveProjectFile,
    handleUpdateReprogrammingBudgetConfig,
  };
}
