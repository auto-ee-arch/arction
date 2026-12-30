import { vi } from "vitest";
import type { DesktopBackend } from "../src/ipc";

export function createMockDesktopBackend(
  overrides: Partial<DesktopBackend> = {},
): DesktopBackend {
  return {
    getInitialProjectPath: vi.fn(async () => null),
    pickProjectDirectory: vi.fn(async () => null),
    openProject: vi.fn(),
    previewInitProject: vi.fn(),
    initProject: vi.fn(),
    syncCodeowners: vi.fn(),
    reloadProject: vi.fn(),
    listGitRefs: vi.fn(async () => ["HEAD"]),
    previewImpact: vi.fn(),
    getGitStatus: vi.fn(),
    closeProject: vi.fn(async () => {}),
    onProjectReloaded: vi.fn(async () => () => {}),
    previewAutoPack: vi.fn(),
    applyAutoPack: vi.fn(),
    previewPduLayout: vi.fn(async () => []),
    patchEntityFields: vi.fn(),
    updateComputePartition: vi.fn(),
    setNodeComputePartitions: vi.fn(),
    createEntity: vi.fn(),
    deleteEntity: vi.fn(),
    upsertViewLayout: vi.fn(),
    resetViewLayout: vi.fn(),
    readProjectFile: vi.fn(),
    writeProjectFile: vi.fn(),
    updateReprogrammingBudgetConfig: vi.fn(),
    pickMatrixExportPath: vi.fn(async () => null),
    exportMatrix: vi.fn(),
    ...overrides,
  };
}
