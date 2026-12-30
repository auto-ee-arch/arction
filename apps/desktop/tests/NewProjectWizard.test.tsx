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
  DesktopProjectSnapshot,
  InitProjectPreview,
  InitProjectRequest,
} from "../src/ipc";
import { createMockDesktopBackend } from "./mockBackend";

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
        schema_version: 2,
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
        problems: [],
        conflicts: [],
        can_create: true,
      },
  );

  const initProject = vi.fn(async (request: InitProjectRequest) => ({
    outcome: {
      target_dir: request.target_dir,
      created_files: ["arction.yaml", "teams.yaml"],
      status: "ok" as const,
      problems: [],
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

  const backend = createMockDesktopBackend({
    pickProjectDirectory: vi.fn(async () => options?.pickedPath ?? null),
    openProject: vi.fn(async () => openedSnapshot),
    previewInitProject,
    initProject,
    reloadProject: vi.fn(async () => openedSnapshot),
    listGitRefs: vi.fn(async () => []),
    getGitStatus: vi.fn(async () => openedSnapshot.git_status),
  });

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

    fireEvent.change(screen.getByLabelText("Project actions"), { target: { value: "new" } });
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
    expect(within(dialog).getByDisplayValue("net-canfd-front")).toBeTruthy();
    const netTechSelect = within(dialog).getByLabelText(
      "Network 1 Technology",
    ) as HTMLSelectElement;
    expect(netTechSelect.tagName).toBe("SELECT");
    expect(
      Array.from(netTechSelect.options).map((o) => o.textContent),
    ).toEqual(["CAN-FD", "CAN", "LIN", "FlexRay"]);
    expect(netTechSelect.value).toBe("can_fd");
    fireEvent.change(netTechSelect, { target: { value: "lin" } });
    expect(netTechSelect.value).toBe("lin");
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
        schema_version: 2,
        planned_files: ["arction.yaml", "teams.yaml"],
        status: "ok",
        problems: [],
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

  it("ignores backdrop clicks, closes immediately on Escape/× when clean, and prompts before discarding unsaved edits", () => {
    const { backend } = createWizardTestBackend();
    const { container } = render(<App backend={backend} />);

    fireEvent.click(
      screen.getAllByRole("button", { name: /new project/i })[0],
    );
    expect(
      screen.getByRole("dialog", { name: /new architecture project/i }),
    ).toBeTruthy();
    const backdrop = container.querySelector(".arction-modal-backdrop") as HTMLElement;
    expect(backdrop).toBeTruthy();

    // Clicking outside the wizard modal (on the backdrop) must NOT close the wizard
    fireEvent.click(backdrop);
    expect(
      screen.getByRole("dialog", { name: /new architecture project/i }),
    ).toBeTruthy();

    // Pressing Escape when clean closes immediately
    fireEvent.keyDown(window, { key: "Escape" });
    expect(
      screen.queryByRole("dialog", { name: /new architecture project/i }),
    ).toBeNull();

    // Reopen, make an edit, then verify Escape and × both prompt before discarding
    fireEvent.click(
      screen.getAllByRole("button", { name: /new project/i })[0],
    );
    const dirtyDialog = screen.getByRole("dialog", {
      name: /new architecture project/i,
    });
    fireEvent.change(within(dirtyDialog).getByLabelText("Target Directory"), {
      target: { value: "/tmp/dirty-wizard" },
    });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(within(dirtyDialog).getByTestId("modal-discard-confirm")).toBeTruthy();
    fireEvent.click(
      within(dirtyDialog).getByRole("button", { name: /keep editing/i }),
    );
    expect(within(dirtyDialog).queryByTestId("modal-discard-confirm")).toBeNull();

    fireEvent.click(
      within(dirtyDialog).getByRole("button", { name: /close wizard/i }),
    );
    fireEvent.click(
      within(dirtyDialog).getByRole("button", { name: /discard changes/i }),
    );
    expect(
      screen.queryByRole("dialog", { name: /new architecture project/i }),
    ).toBeNull();
  });

  it("omits uncustomized template sections for CLI/Desktop parity and requires Target Directory on Step 1", async () => {
    const { backend, previewInitProject } = createWizardTestBackend();
    render(<App backend={backend} />);

    fireEvent.click(screen.getAllByRole("button", { name: /new project/i })[0]);
    const dialog = screen.getByRole("dialog", { name: /new architecture project/i });

    // Filling only Subfolder Name without Target Directory must NOT unlock Next
    fireEvent.change(within(dialog).getByLabelText(/subfolder name/i), {
      target: { value: "only-sub" },
    });
    expect(
      (within(dialog).getByRole("button", { name: /^next$/i }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);

    // Fill Target Directory, then clear Subfolder -> Project ID falls back to Target Directory basename
    fireEvent.change(within(dialog).getByLabelText("Target Directory"), {
      target: { value: "/tmp/my-vehicle-ee" },
    });
    fireEvent.change(within(dialog).getByLabelText(/subfolder name/i), {
      target: { value: "" },
    });
    expect(
      (within(dialog).getByLabelText("Project ID") as HTMLInputElement).value,
    ).toBe("my-vehicle-ee");

    // Jump straight to Step 5 without editing Step 2/4 defaults -> teams/domains/backbone omitted so arction-core owns defaults
    fireEvent.click(
      within(dialog).getByRole("button", { name: /5\s*review & create/i }),
    );
    await waitFor(() => {
      expect(previewInitProject).toHaveBeenCalledTimes(1);
    });
    const req = previewInitProject.mock.calls[0][0];
    expect(req.teams).toBeUndefined();
    expect(req.domains).toBeUndefined();
    expect(req.nodes).toBeUndefined();
    expect(req.networks).toBeUndefined();
    expect(req.power_rails).toBeUndefined();
  });

  it("cascades Step 2 Team/Domain renames and deletions to downstream references and avoids hidden PowerRail defaults", async () => {
    const { backend, previewInitProject } = createWizardTestBackend();
    render(<App backend={backend} />);

    fireEvent.click(screen.getAllByRole("button", { name: /new project/i })[0]);
    const dialog = screen.getByRole("dialog", { name: /new architecture project/i });

    fireEvent.change(within(dialog).getByLabelText("Target Directory"), {
      target: { value: "/tmp/cascade-ev" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: /^next$/i }));

    // Step 2: Rename team-architecture -> team-core; domain default_owner should cascade
    fireEvent.change(within(dialog).getByLabelText("Team 1 ID"), {
      target: { value: "team-core" },
    });
    expect(
      (within(dialog).getByLabelText("Domain 1 Default Owner") as HTMLSelectElement)
        .value,
    ).toBe("team-core");

    // Add ADAS preset, then remove domain-platform -> Step 4 entities must rebind to domain-adas
    fireEvent.click(within(dialog).getByRole("button", { name: /\+ adas/i }));
    const removeButtons = within(dialog).getAllByRole("button", { name: /^remove$/i });
    // removeButtons[0] is Team 1 Remove, removeButtons[1] is Domain 1 (domain-platform) Remove
    fireEvent.click(removeButtons[1]);

    // Remove Team 1 -> remaining domain's default_owner clears cleanly to ""
    fireEvent.click(within(dialog).getAllByRole("button", { name: /^remove$/i })[0]);
    expect(
      (within(dialog).getByLabelText("Domain 1 Default Owner") as HTMLSelectElement)
        .value,
    ).toBe("");

    // Step 4: Customize PowerRail (add 48V / 200A rail, clear voltage on rail 1)
    fireEvent.click(
      within(dialog).getByRole("button", {
        name: /4\s*initial physical backbone/i,
      }),
    );
    fireEvent.click(within(dialog).getByRole("button", { name: /\+ add powerrail/i }));
    fireEvent.change(within(dialog).getByLabelText("PowerRail 2 Voltage (V)"), {
      target: { value: "48" },
    });
    fireEvent.change(within(dialog).getByLabelText("PowerRail 2 Max Current (A)"), {
      target: { value: "200" },
    });
    // Clearing voltage on PowerRail 1 must NOT silently coerce back to 12V
    fireEvent.change(within(dialog).getByLabelText("PowerRail 1 Voltage (V)"), {
      target: { value: "" },
    });

    fireEvent.click(
      within(dialog).getByRole("button", { name: /5\s*review & create/i }),
    );
    await waitFor(() => {
      expect(previewInitProject).toHaveBeenCalled();
    });
    const req = previewInitProject.mock.calls.at(-1)![0];
    expect(req.domains?.[0].default_owner).toBeNull();
    // All backbone entities must reference domain-adas, never deleted domain-platform
    expect(req.nodes?.every((n) => n.domain === "domain-adas")).toBe(true);
    expect(req.networks?.every((n) => n.domain === "domain-adas")).toBe(true);
    expect(req.power_rails?.every((r) => r.domain === "domain-adas")).toBe(true);
    // Custom 48V/200A rail must NOT carry hidden max_power_w: 1200
    expect(req.power_rails?.[1].voltage_v).toBe(48);
    expect(req.power_rails?.[1].max_current_a).toBe(200);
    expect(req.power_rails?.[1].max_power_w).toBeNull();
    // Empty voltage on rail 1 must NOT silently coerce to 12V
    expect(req.power_rails?.[0].voltage_v).toBe(0);
  });

  it("displays Step 1 directory-picker errors inline and confirms Clear to Blank vs Keep Physical Backbone when switching from minimal after customizing Step 4", async () => {
    const { backend, previewInitProject } = createWizardTestBackend();
    backend.pickProjectDirectory = vi.fn(async () => {
      throw new Error("Native folder dialog cancelled by OS policy");
    });
    render(<App backend={backend} />);

    fireEvent.click(screen.getAllByRole("button", { name: /new project/i })[0]);
    const dialog = screen.getByRole("dialog", { name: /new architecture project/i });

    // Directory picker error shows immediately inline on Step 1
    fireEvent.click(within(dialog).getByRole("button", { name: /browse/i }));
    expect(await within(dialog).findByRole("alert")).toBeTruthy();
    expect(within(dialog).getByRole("alert").textContent).toContain(
      "Native folder dialog cancelled by OS policy",
    );

    // Fill Target Directory, customize Step 4, then return to Step 1 and switch minimal -> blank
    fireEvent.change(within(dialog).getByLabelText("Target Directory"), {
      target: { value: "/tmp/switch-template-test" },
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: /4\s*initial physical backbone/i }),
    );
    fireEvent.change(within(dialog).getByLabelText("Node 1 Name"), {
      target: { value: "Custom HPC" },
    });

    // Return to Step 1 and select Blank -> prompts Clear to Blank vs Keep Physical Backbone
    fireEvent.click(
      within(dialog).getByRole("button", { name: /1\s*basics & location/i }),
    );
    fireEvent.click(within(dialog).getByLabelText(/blank/i));

    const confirmBox = within(dialog).getByTestId("wizard-template-switch-confirm");
    expect(within(confirmBox).getByRole("button", { name: /clear to blank/i })).toBeTruthy();
    expect(
      within(confirmBox).getByRole("button", { name: /keep physical backbone/i }),
    ).toBeTruthy();

    // First choose Keep Physical Backbone -> switches to blank while preserving customized node
    fireEvent.click(
      within(confirmBox).getByRole("button", { name: /keep physical backbone/i }),
    );
    fireEvent.click(
      within(dialog).getByRole("button", { name: /4\s*initial physical backbone/i }),
    );
    expect(within(dialog).getByDisplayValue("Custom HPC")).toBeTruthy();

    // Switch back to minimal, then switch to blank and choose Clear to Blank -> clears backbone
    fireEvent.click(
      within(dialog).getByRole("button", { name: /1\s*basics & location/i }),
    );
    fireEvent.click(within(dialog).getByLabelText(/minimal/i));
    fireEvent.click(within(dialog).getByLabelText(/blank/i));
    const confirmBox2 = within(dialog).getByTestId("wizard-template-switch-confirm");
    fireEvent.click(
      within(confirmBox2).getByRole("button", { name: /clear to blank/i }),
    );
    fireEvent.click(
      within(dialog).getByRole("button", { name: /5\s*review & create/i }),
    );
    await waitFor(() => {
      expect(previewInitProject).toHaveBeenCalled();
    });
    const req = previewInitProject.mock.calls.at(-1)![0];
    expect(req.template).toBe("blank");
    expect(req.nodes).toBeUndefined();
  });

  it("warns softly on placeholder @org/ handles, validates slugs/handles/thresholds inline on Steps 2-3, and supports collapsible per-PowerMode thresholds", async () => {
    const { backend, previewInitProject } = createWizardTestBackend();
    render(<App backend={backend} />);

    fireEvent.click(screen.getAllByRole("button", { name: /new project/i })[0]);
    const dialog = screen.getByRole("dialog", { name: /new architecture project/i });
    fireEvent.change(within(dialog).getByLabelText("Target Directory"), {
      target: { value: "/tmp/wizard-validation" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: /^next$/i }));

    // Step 2: soft placeholder warning for default @org/ee-architecture when CODEOWNERS is enabled
    expect(within(dialog).getByRole("status").textContent).toMatch(/@org\//i);

    // Inline validation for invalid slug ID and invalid GitHub handle
    fireEvent.change(within(dialog).getByLabelText("Team 1 ID"), {
      target: { value: "Bad Team!" },
    });
    fireEvent.change(within(dialog).getByLabelText("Team 1 GitHub Team"), {
      target: { value: "bad handle#1" },
    });
    const step2Alert = within(dialog).getByRole("alert");
    expect(step2Alert.textContent).toMatch(/slug/i);
    expect(step2Alert.textContent).toMatch(/github/i);

    // Fix Team 1 with a real org handle -> both error and soft @org/ warning clear
    fireEvent.change(within(dialog).getByLabelText("Team 1 ID"), {
      target: { value: "team-arch" },
    });
    fireEvent.change(within(dialog).getByLabelText("Team 1 GitHub Team"), {
      target: { value: "@acme/ee-arch" },
    });
    expect(within(dialog).queryByRole("alert")).toBeNull();
    expect(within(dialog).queryByRole("status")).toBeNull();

    // Step 3: inline threshold validation (warning_pct <= error_pct) + collapsible Per-PowerMode Thresholds
    fireEvent.click(within(dialog).getByRole("button", { name: /^next$/i }));
    fireEvent.change(within(dialog).getByLabelText("Network Warning (%)"), {
      target: { value: "90" },
    });
    expect(within(dialog).getByRole("alert").textContent).toMatch(/warning.*error|<=|network/i);
    fireEvent.change(within(dialog).getByLabelText("Network Warning (%)"), {
      target: { value: "70" },
    });
    expect(within(dialog).queryByRole("alert")).toBeNull();

    // Expand collapsible Per-PowerMode Thresholds and configure dedicated sleep limits
    const toggleBtn = within(dialog).getByRole("button", {
      name: /per-powermode thresholds/i,
    });
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggleBtn);
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");

    fireEvent.change(within(dialog).getByLabelText("sleep Warning (%)"), {
      target: { value: "75" },
    });
    fireEvent.change(within(dialog).getByLabelText("sleep Error (%)"), {
      target: { value: "60" },
    });
    expect(within(dialog).getByRole("alert").textContent).toMatch(/sleep/i);

    fireEvent.change(within(dialog).getByLabelText("sleep Warning (%)"), {
      target: { value: "50" },
    });
    fireEvent.change(within(dialog).getByLabelText("sleep Error (%)"), {
      target: { value: "75" },
    });
    expect(within(dialog).queryByRole("alert")).toBeNull();

    fireEvent.click(
      within(dialog).getByRole("button", { name: /5\s*review & create/i }),
    );
    await waitFor(() => {
      expect(previewInitProject).toHaveBeenCalled();
    });
    const req = previewInitProject.mock.calls.at(-1)![0];
    expect(req.budgets?.power?.modes).toEqual({
      sleep: { warning_pct: 50, error_pct: 75 },
    });
  });

  it("supports Domain selection per Step 4 entity and omits default compute_capacity for non-compute Node kinds", async () => {
    const { backend, previewInitProject } = createWizardTestBackend();
    render(<App backend={backend} />);

    fireEvent.click(screen.getAllByRole("button", { name: /new project/i })[0]);
    const dialog = screen.getByRole("dialog", { name: /new architecture project/i });
    fireEvent.change(within(dialog).getByLabelText("Target Directory"), {
      target: { value: "/tmp/step4-domains-and-kinds" },
    });

    // Step 2: add ADAS domain alongside Platform
    fireEvent.click(within(dialog).getByRole("button", { name: /^next$/i }));
    fireEvent.click(within(dialog).getByRole("button", { name: /\+ adas/i }));

    // Step 4: assign domain-adas to Node 2, Network 1, PowerRail 1; add a switch Node and a sensor Node
    fireEvent.click(
      within(dialog).getByRole("button", { name: /4\s*initial physical backbone/i }),
    );
    fireEvent.change(within(dialog).getByLabelText("Node 2 Domain"), {
      target: { value: "domain-adas" },
    });
    fireEvent.change(within(dialog).getByLabelText("Network 1 Domain"), {
      target: { value: "domain-adas" },
    });
    fireEvent.change(within(dialog).getByLabelText("PowerRail 1 Domain"), {
      target: { value: "domain-adas" },
    });

    fireEvent.click(within(dialog).getByRole("button", { name: /\+ add node/i }));
    fireEvent.change(within(dialog).getByLabelText("Node 3 Kind"), {
      target: { value: "switch" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: /\+ add node/i }));
    fireEvent.change(within(dialog).getByLabelText("Node 4 Kind"), {
      target: { value: "sensor" },
    });
    fireEvent.change(within(dialog).getByLabelText("Node 4 Domain"), {
      target: { value: "domain-adas" },
    });

    fireEvent.click(
      within(dialog).getByRole("button", { name: /5\s*review & create/i }),
    );
    await waitFor(() => {
      expect(previewInitProject).toHaveBeenCalled();
    });
    const req = previewInitProject.mock.calls.at(-1)![0];
    expect(req.nodes?.[1].domain).toBe("domain-adas");
    expect(req.networks?.[0].domain).toBe("domain-adas");
    expect(req.power_rails?.[0].domain).toBe("domain-adas");
    // Non-compute kinds (switch, sensor) must omit default compute_capacity
    expect(req.nodes?.[2].kind).toBe("switch");
    expect(req.nodes?.[2].compute_capacity).toBeNull();
    expect(req.nodes?.[3].kind).toBe("sensor");
    expect(req.nodes?.[3].compute_capacity).toBeNull();
    // Compute kinds retain their compute_capacity
    expect(req.nodes?.[0].compute_capacity).not.toBeNull();
  });

  it("preserves explicit (none) Domain on Step 4 and preserves PowerMode thresholds when removing a duplicate PowerMode", async () => {
    const { backend, previewInitProject } = createWizardTestBackend();
    render(<App backend={backend} />);

    fireEvent.click(screen.getAllByRole("button", { name: /new project/i })[0]);
    const dialog = screen.getByRole("dialog", { name: /new architecture project/i });
    fireEvent.change(within(dialog).getByLabelText("Target Directory"), {
      target: { value: "/tmp/edge-cases" },
    });

    // Step 3: configure sleep threshold, add a duplicate "sleep" mode, then remove the duplicate -> sleep threshold remains intact
    fireEvent.click(
      within(dialog).getByRole("button", { name: /3\s*powermodes/i }),
    );
    fireEvent.click(
      within(dialog).getByRole("button", { name: /per-powermode thresholds/i }),
    );
    fireEvent.change(within(dialog).getByLabelText("sleep Warning (%)"), {
      target: { value: "40" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: /\+ add powermode/i }));
    fireEvent.change(within(dialog).getByLabelText("PowerMode 5"), {
      target: { value: "sleep" },
    });
    const removeSleepBtns = within(dialog).getAllByRole("button", {
      name: "Remove PowerMode sleep",
    });
    fireEvent.click(removeSleepBtns[1]);
    expect(
      (within(dialog).getByLabelText("sleep Warning (%)") as HTMLInputElement).value,
    ).toBe("40");

    // Step 4: explicitly choose (none) for Node 1 Domain -> serialized as null, not silently overwritten with domain-platform
    fireEvent.click(
      within(dialog).getByRole("button", { name: /4\s*initial physical backbone/i }),
    );
    fireEvent.change(within(dialog).getByLabelText("Node 1 Domain"), {
      target: { value: "" },
    });

    fireEvent.click(
      within(dialog).getByRole("button", { name: /5\s*review & create/i }),
    );
    await waitFor(() => {
      expect(previewInitProject).toHaveBeenCalled();
    });
    const req = previewInitProject.mock.calls.at(-1)![0];
    expect(req.budgets?.power?.modes).toEqual({
      sleep: { warning_pct: 40, error_pct: null },
    });
    expect(req.nodes?.[0].domain).toBeNull();
  });

  it("clears orphaned PowerMode thresholds when a PowerMode input is cleared to empty before renaming", async () => {
    const { backend } = createWizardTestBackend();
    render(<App backend={backend} />);

    fireEvent.click(screen.getAllByRole("button", { name: /new project/i })[0]);
    const dialog = screen.getByRole("dialog", { name: /new architecture project/i });
    fireEvent.change(within(dialog).getByLabelText("Target Directory"), {
      target: { value: "/tmp/orphan-powermode" },
    });

    // Step 3: configure sleep threshold, then clear PowerMode 1 to "" and type deep_sleep
    fireEvent.click(
      within(dialog).getByRole("button", { name: /3\s*powermodes/i }),
    );
    fireEvent.click(
      within(dialog).getByRole("button", { name: /per-powermode thresholds/i }),
    );
    fireEvent.change(within(dialog).getByLabelText("sleep Warning (%)"), {
      target: { value: "50" },
    });

    fireEvent.change(within(dialog).getByLabelText("PowerMode 1"), {
      target: { value: "" },
    });
    fireEvent.change(within(dialog).getByLabelText("PowerMode 1"), {
      target: { value: "deep_sleep" },
    });

    // Leave Step 3 and return -> collapsible section must stay collapsed (no orphaned key in state)
    fireEvent.click(
      within(dialog).getByRole("button", { name: /2\s*teams & domains/i }),
    );
    fireEvent.click(
      within(dialog).getByRole("button", { name: /3\s*powermodes/i }),
    );
    const toggleBtn = within(dialog).getByRole("button", {
      name: /per-powermode thresholds/i,
    });
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");

    // Re-adding a PowerMode named "sleep" must not resurrect the discarded "50" threshold
    fireEvent.click(within(dialog).getByRole("button", { name: /\+ add powermode/i }));
    fireEvent.change(within(dialog).getByLabelText("PowerMode 5"), {
      target: { value: "sleep" },
    });
    fireEvent.click(toggleBtn);
    expect(
      (within(dialog).getByLabelText("sleep Warning (%)") as HTMLInputElement).value,
    ).toBe("");
  });
});
