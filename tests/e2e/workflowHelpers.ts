import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect } from "vitest";
import { parse as parseYaml } from "yaml";
import {
  buildIsolatedStepEnv,
  parseGithubOutputs,
  startStaticServer,
  workspaceRoot,
  type StaticServer,
} from "./helpers";

export interface WorkflowStep {
  id?: string;
  name?: string;
  if?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
}

export interface WorkflowJob {
  name?: string;
  "runs-on"?: string;
  uses?: string;
  needs?: string | string[];
  outputs?: Record<string, string>;
  permissions?: Record<string, string>;
  "timeout-minutes"?: number;
  environment?: { name?: string; url?: string };
  strategy?: {
    "fail-fast"?: boolean;
    matrix?: {
      os?: string[];
      include?: Array<Record<string, string>>;
      [key: string]: unknown;
    };
  };
  with?: Record<string, unknown>;
  steps?: WorkflowStep[];
}

export interface ReusableWorkflowInput {
  description?: string;
  required?: boolean;
  default?: unknown;
  type?: string;
}

export interface WorkflowDoc {
  name?: string;
  on?: Record<string, unknown>;
  permissions?: Record<string, string>;
  env?: Record<string, string>;
  concurrency?: { group?: string; "cancel-in-progress"?: boolean | string };
  jobs?: Record<string, WorkflowJob>;
}

export interface BashStepResult {
  status: number | null;
  stdout: string;
  stderr: string;
  outputs: Record<string, string>;
}

export function loadWorkflowYaml<T = WorkflowDoc>(filePath: string): T {
  const fullPath = path.isAbsolute(filePath)
    ? filePath
    : path.join(workspaceRoot, filePath);
  expect(fs.existsSync(fullPath), `missing workflow file ${filePath}`).toBe(true);
  const parsed = parseYaml(fs.readFileSync(fullPath, "utf-8")) as T;
  expect(parsed, `${filePath} must parse to a YAML object`).toBeTruthy();
  return parsed;
}

export function getWorkflowStep(
  workflow: { jobs?: Record<string, { steps?: WorkflowStep[] }> },
  jobId: string,
  stepId: string,
  workflowLabel = "workflow",
): WorkflowStep {
  const step = workflow.jobs?.[jobId]?.steps?.find((s) => s.id === stepId);
  expect(
    step,
    `missing step '${stepId}' in job '${jobId}' of ${workflowLabel}`,
  ).toBeDefined();
  return step!;
}

export function runBashStep(
  script: string,
  env: Record<string, string>,
  cwd = workspaceRoot,
): BashStepResult {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arction-step-out-"));
  const outputFile = path.join(tmpDir, "github_output");
  fs.writeFileSync(outputFile, "");
  try {
    const res = spawnSync("bash", ["-euo", "pipefail", "-c", script], {
      cwd,
      env: buildIsolatedStepEnv(outputFile, env),
      encoding: "utf-8",
    });
    return {
      status: res.status,
      stdout: res.stdout,
      stderr: res.stderr,
      outputs: parseGithubOutputs(outputFile),
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function runBashStepAsync(
  script: string,
  env: Record<string, string>,
  cwd = workspaceRoot,
): Promise<BashStepResult> {
  return new Promise((resolve, reject) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arction-step-out-"));
    const outputFile = path.join(tmpDir, "github_output");
    fs.writeFileSync(outputFile, "");

    const child = spawn("bash", ["-euo", "pipefail", "-c", script], {
      cwd,
      env: buildIsolatedStepEnv(outputFile, env),
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf-8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf-8");
    });
    child.on("error", (err) => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      reject(err);
    });
    child.on("close", (code) => {
      const outputs = parseGithubOutputs(outputFile);
      fs.rmSync(tmpDir, { recursive: true, force: true });
      resolve({ status: code, stdout, stderr, outputs });
    });
  });
}

export function startStaticMirrorServer(rootDir: string): Promise<StaticServer> {
  return startStaticServer(rootDir);
}

/**
 * Resolves the sibling `ee-arch-example2` reference Architecture Project directory.
 * When absent (e.g. standalone `arction` CI runs), explicitly skips the test via `ctx.skip()`.
 */
export function requireExample2Dir(ctx: { skip: () => void }): string | null {
  const candidate =
    process.env.ARCTION_EXAMPLE2_DIR ??
    path.resolve(workspaceRoot, "../ee-arch-example2");
  if (!fs.existsSync(path.join(candidate, "arction.yaml"))) {
    ctx.skip();
    return null;
  }
  return candidate;
}
