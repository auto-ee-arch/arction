import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureBundle } from "../../../packages/ui/tests/fixtureModel";
import { App } from "../src/App";
import type {
  DesktopBackend,
  DesktopProjectSnapshot,
  InitProjectPreview,
  InitProjectRequest,
} from "../src/ipc";

function createWizardTestBackend(options?: {
  previewResult?: InitProjectPreview;
  pickedPath?: string | null;
}) {
  const baseBundle = createFixtureBundle();
  const openedSnapshot: DesktopProjectSnapshot = {
    project_path: "/tmp/projects/ev-2028",
    bundle: {
      ...baseBundle,
      project: {
        id: "ev-2028",
        name: "EV Platform 2028",
        description: "Next-gen EV architecture",
      },
    },
    git_status: {
      is_git_repo: false,
      branch: null,
      modified_files: 0,
      repo_root: null,
    },
    loaded_at_ms: 1735036800000,
  };

  const previewInitProject = vi.fn(
    async (request: InitProjectRequest): Promise<InitProjectPreview> =>
      options?.previewResult ?? {
        target_dir: request.target_dir,
        planned_files: [
          "arction.yaml",
          "teams.yaml",
          "logical/functions.yaml",
          "physical/nodes/nodes.yaml",
          "physical/networks/networks.yaml",
          "physical/power/power_rails.yaml",
          "allocations/function_allocations.yaml",
          ".arction/schemas/arction.schema.json",
          ".vscode/settings.json",
          ".github/CODEOWNERS",
        ],
        status: "ok",
        diagnostics: [],
        conflicts: [],
        can_create: true,
      },
  );

  const initProject = vi.fn(async (request: InitProjectRequest) => ({
    outcome: {
      target_dir: request.target_dir,
      created_files: ["arction.yaml", "teams.yaml"],
      status: "ok" as const,
      diagnostics: [],
    },
    snapshot: {
      ...openedSnapshot,
      project_path: request.target_dir,
      bundle: {
        ...openedSnapshot.bundle,
        project: {
          id: request.project_id ?? "new-project",
          name: request.project_name ?? "New Project",
          description: request.description ?? null,
        },
      },
    },
  }));

  const backend: DesktopBackend = {
    getInitialProjectPath: vi.fn(async () => null),
    pickProjectDirectory: vi.fn(async () => options?.pickedPath ?? null),
    openProject: vi.fn(async () => openedSnapshot),
    previewInitProject,
    initProject,
    reloadProject: vi.fn(async () => openedSnapshot),
    listGitRefs: vi.fn(async () => []),
    previewImpact: vi.fn(),
    getGitStatus: vi.fn(async () => openedSnapshot.git_status),
    closeProject: vi.fn(async () => {}),
    onProjectReloaded: vi.fn(async () => () => {}),
    patchEntityFields: vi.fn(),
    updateComputePartition: vi.fn(),
    createEntity: vi.fn(),
    deleteEntity: vi.fn(),
    upsertViewLayout: vi.fn(),
    resetViewLayout: vi.fn(),
    readProjectFile: vi.fn(),
    writeProjectFile: vi.fn(),
  };

  return { backend, previewInitProject, initProject };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("New Project 5-Step Initialization Wizard", () => {
  it("walks through all 5 steps for a minimal project (presets, thresholds, companions, physical backbone, preview) and opens it on create", async () => {
    const { backend, previewInitProject, initProject } = createWizardTestBackend({
      pickedPath: "/tmp/projects",
    });
    render(<App backend={backend} />);

    // Both header and empty state expose "New Project…"
    const newProjectBtns = screen.getAllByRole("button", { name: /new project/i });
    expect(newProjectBtns.length).toBeGreaterThanOrEqual(2);

    fireEvent.click(newProjectBtns[0]);
    const dialog = screen.getByRole("dialog", { name: /new architecture project/i });

    // Step 1: Basics & Location
    fireEvent.click(within(dialog).getByRole("button", { name: /browse/i }));
    await waitFor(() => {
      expect(
        (within(dialog).getByLabelText("Target Directory") as HTMLInputElement).value,
      ).toBe("/tmp/projects");
    });

    fireEvent.change(within(dialog).getByLabelText(/subfolder name/i), {
      target: { value: "ev-2028" },
    });
    fireEvent.change(within(dialog).getByLabelText("Project Name"), {
      target: { value: "EV Platform 2028" },
    });
    // Slug ID auto-derives from Project Name
    expect(
      (within(dialog).getByLabelText("Project ID") as HTMLInputElement).value,
    ).toBe("ev-platform-2028");
    fireEvent.change(within(dialog).getByLabelText("Project ID"), {
      target: { value: "ev-2028" },
    });
    fireEvent.change(within(dialog).getByLabelText(/description/i), {
      target: { value: "Next-gen EV architecture" },
    });

    fireEvent.click(within(dialog).getByRole("button", { name: /^next$/i }));

    // Step 2: Teams & Domains + vehicle domain presets + visible column headers
    expect(within(dialog).getByText(/step 2 of 5: teams & domains/i)).toBeTruthy();
    expect(within(dialog).getByText("GitHub Team (optional)")).toBeTruthy();
    expect(within(dialog).getByText("Default Owner")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: /\+ adas/i }));
    fireEvent.click(within(dialog).getByRole("button", { name: /\+ cockpit/i }));
    expect(within(dialog).getByDisplayValue("domain-adas")).toBeTruthy();
    expect(within(dialog).getByDisplayValue("domain-cockpit")).toBeTruthy();

    fireEvent.click(within(dialog).getByRole("button", { name: /^next$/i }));

    // Step 3: PowerModes, Budgets & Companion Files
    expect(within(dialog).getByDisplayValue("sleep")).toBeTruthy();
    expect(within(dialog).getByDisplayValue("peak")).toBeTruthy();

    const schemasCheckbox = within(dialog).getByLabelText(
      /json schemas/i,
    ) as HTMLInputElement;
    const codeownersCheckbox = within(dialog).getByLabelText(
      /codeowners/i,
    ) as HTMLInputElement;
    const workflowsCheckbox = within(dialog).getByLabelText(
      /github workflows/i,
    ) as HTMLInputElement;
    const gitignoreCheckbox = within(dialog).getByLabelText(
      /\.gitignore/i,
    ) as HTMLInputElement;
    expect(schemasCheckbox.checked).toBe(true);
    expect(codeownersCheckbox.checked).toBe(true);
    expect(workflowsCheckbox.checked).toBe(false);
    expect(gitignoreCheckbox.checked).toBe(false);

    fireEvent.click(workflowsCheckbox);
    fireEvent.click(gitignoreCheckbox);
    fireEvent.change(within(dialog).getByLabelText("Network Warning (%)"), {
      target: { value: "65" },
    });

    fireEvent.click(within(dialog).getByRole("button", { name: /^next$/i }));

    // Step 4: Initial Physical Backbone (pre-populated for minimal; excludes LogicalFunctions/relations; shows column headers & units)
    expect(within(dialog).getByText("Kind")).toBeTruthy();
    expect(within(dialog).getAllByText("Voltage (V)").length).toBe(2);
    expect(within(dialog).getByText("Technology")).toBeTruthy();
    expect(within(dialog).getByText("Max Bandwidth (Mbps)")).toBeTruthy();
    expect(within(dialog).getByText("Max Current (A)")).toBeTruthy();
    expect(within(dialog).getByDisplayValue("node-ccu")).toBeTruthy();
    expect(within(dialog).getByDisplayValue("net-eth-backbone")).toBeTruthy();
    const netTechSelect = within(dialog).getByLabelText(
      "Network 1 Technology",
    ) as HTMLSelectElement;
    expect(netTechSelect.tagName).toBe("SELECT");
    expect(
      Array.from(netTechSelect.options).map((o) => o.textContent),
    ).toEqual([
      "Ethernet",
      "CAN-FD",
      "CAN",
      "LIN",
      "FlexRay",
      "GMSL SerDes",
      "LVDS",
    ]);
    expect(netTechSelect.value).toBe("ethernet");
    fireEvent.change(netTechSelect, { target: { value: "can_fd" } });
    expect(netTechSelect.value).toBe("can_fd");
    expect(within(dialog).getByDisplayValue("rail-12v")).toBeTruthy();
    expect(within(dialog).queryByText(/logical functions/i)).toBeNull();

    fireEvent.click(within(dialog).getByRole("button", { name: /^next$/i }));

    // Step 5: Review & Create -> calls previewInitProject and lists planned files
    await waitFor(() => {
      expect(previewInitProject).toHaveBeenCalledWith(
        expect.objectContaining({
          target_dir: "/tmp/projects/ev-2028",
          template: "minimal",
          project_id: "ev-2028",
          project_name: "EV Platform 2028",
          description: "Next-gen EV architecture",
          companion_files: expect.objectContaining({
            schemas: true,
            codeowners: true,
            workflows: true,
            gitignore: true,
          }),
        }),
      );
    });

    expect(await within(dialog).findByText("arction.yaml")).toBeTruthy();
    const fileTree = within(dialog).getByRole("tree", { name: /planned files/i });
    expect(within(fileTree).getByText(".github/")).toBeTruthy();
    expect(within(fileTree).getByText("CODEOWNERS")).toBeTruthy();
    expect(within(fileTree).getByText(".arction/")).toBeTruthy();
    expect(within(fileTree).getByText("schemas/")).toBeTruthy();
    expect(within(fileTree).getByText("arction.schema.json")).toBeTruthy();

    // Direct jump back to Step 2 via stepper button and straight back to Step 5
    fireEvent.click(
      within(dialog).getByRole("button", { name: /2\s*teams & domains/i }),
    );
    expect(within(dialog).getByText(/step 2 of 5: teams & domains/i)).toBeTruthy();
    fireEvent.click(
      within(dialog).getByRole("button", { name: /5\s*review & create/i }),
    );
    expect(await within(dialog).findByText("arction.yaml")).toBeTruthy();

    fireEvent.click(
      within(dialog).getByRole("button", { name: /create & open project/i }),
    );

    await waitFor(() => {
      expect(initProject).toHaveBeenCalledTimes(1);
    });

    // Newly created project opens immediately in the desktop workspace
    expect(
      await screen.findByRole("heading", { name: "EV Platform 2028" }),
    ).toBeTruthy();
    expect(
      screen.queryByRole("dialog", { name: /new architecture project/i }),
    ).toBeNull();
  });

  it("leaves Step 4 empty and skippable for blank template and blocks creation when preview reports arction.yaml conflict", async () => {
    const { backend, previewInitProject, initProject } = createWizardTestBackend({
      previewResult: {
        target_dir: "/tmp/existing-repo",
        planned_files: ["arction.yaml", "teams.yaml"],
        status: "ok",
        diagnostics: [],
        conflicts: [
          { path: "arction.yaml", reason: "path already exists" },
        ],
        can_create: false,
      },
    });
    render(<App backend={backend} />);

    fireEvent.click(
      screen.getAllByRole("button", { name: /new project/i })[0],
    );
    const dialog = screen.getByRole("dialog", { name: /new architecture project/i });

    // Step 1: Step buttons 2..5 stay disabled until Target Directory is filled
    expect(
      (
        within(dialog).getByRole("button", {
          name: /5\s*review & create/i,
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);

    // Step 1: Select blank template
    fireEvent.change(within(dialog).getByLabelText("Target Directory"), {
      target: { value: "/tmp/existing-repo" },
    });
    fireEvent.click(within(dialog).getByLabelText(/blank/i));

    // Jump directly to Step 4 via stepper button to confirm blank physical backbone is empty
    fireEvent.click(
      within(dialog).getByRole("button", {
        name: /4\s*initial physical backbone/i,
      }),
    );

    // Step 4 is empty & skippable for blank
    expect(within(dialog).queryByDisplayValue("node-ccu")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: /^next$/i }));

    // Step 5 displays conflict and disables Create & Open Project
    await waitFor(() => {
      expect(previewInitProject).toHaveBeenCalledWith(
        expect.objectContaining({
          target_dir: "/tmp/existing-repo",
          template: "blank",
        }),
      );
    });
    const conflictAlert = await within(dialog).findByRole("alert");
    expect(conflictAlert.textContent).toContain("arction.yaml");
    expect(conflictAlert.textContent).toContain("path already exists");
    const createBtn = within(dialog).getByRole("button", {
      name: /create & open project/i,
    }) as HTMLButtonElement;
    expect(createBtn.disabled).toBe(true);
    expect(initProject).not.toHaveBeenCalled();
  });

  it("does not close on backdrop click or Escape key and only exits when explicitly closed via the close button", () => {
    const { backend } = createWizardTestBackend();
    const { container } = render(<App backend={backend} />);

    fireEvent.click(
      screen.getAllByRole("button", { name: /new project/i })[0],
    );
    const dialog = screen.getByRole("dialog", { name: /new architecture project/i });
    const backdrop = container.querySelector(".arction-modal-backdrop") as HTMLElement;
    expect(backdrop).toBeTruthy();

    // Clicking outside the wizard modal (on the backdrop) must NOT close the wizard
    fireEvent.click(backdrop);
    expect(
      screen.getByRole("dialog", { name: /new architecture project/i }),
    ).toBeTruthy();

    // Pressing Escape must NOT accidentally close the wizard
    fireEvent.keyDown(window, { key: "Escape" });
    expect(
      screen.getByRole("dialog", { name: /new architecture project/i }),
    ).toBeTruthy();

    // Explicitly clicking the × close button exits the wizard
    fireEvent.click(within(dialog).getByRole("button", { name: /close wizard/i }));
    expect(
      screen.queryByRole("dialog", { name: /new architecture project/i }),
    ).toBeNull();
  });
});
