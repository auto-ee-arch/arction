import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { onTestFinished } from "vitest";

export const workspaceRoot = path.resolve(import.meta.dirname, "../..");
const fixtures = path.join(workspaceRoot, "tests/fixtures");
export const fixtureRoot = path.join(fixtures, "minimal-project");
export const zonalVehicle = path.join(fixtures, "zonal-vehicle");
export const cliBinary = path.join(
  workspaceRoot,
  "target/debug",
  process.platform === "win32" ? "arction-cli.exe" : "arction-cli",
);

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

export function serveStaticFile(
  rootDir: string,
  relPath: string,
  res: http.ServerResponse,
  extraHeaders?: Record<string, string>,
): void {
  const resolvedRoot = path.resolve(rootDir);
  const targetPath = path.resolve(resolvedRoot, relPath || "index.html");

  if (!targetPath.startsWith(resolvedRoot)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }

  const filePath =
    fs.existsSync(targetPath) && fs.statSync(targetPath).isDirectory()
      ? path.join(targetPath, "index.html")
      : targetPath;

  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    res.writeHead(404);
    res.end("Not Found");
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, {
    "content-type": MIME_TYPES[ext] ?? "application/octet-stream",
    ...extraHeaders,
  });
  fs.createReadStream(filePath).pipe(res);
}

export interface StaticServer {
  baseUrl: string;
  close: () => Promise<void>;
}

export async function startStaticServer(
  rootDir: string,
  extraHeaders?: Record<string, string>,
): Promise<StaticServer> {
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const relPath = decodeURIComponent(reqUrl.pathname).replace(/^\/+/, "");
    serveStaticFile(rootDir, relPath, res, extraHeaders);
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

let built = false;

export function buildCli(): string {
  if (process.env.ARCTION_E2E_CLI_PREBUILT === "1" && fs.existsSync(cliBinary)) {
    built = true;
  }
  if (!built) {
    execFileSync("cargo", ["build", "--bin", "arction-cli"], {
      cwd: workspaceRoot,
      stdio: "inherit",
    });
    built = true;
  }
  return cliBinary;
}

export const AMBIENT_GITHUB_ENV_VARS = [
  "GITHUB_STEP_SUMMARY",
  "GITHUB_ENV",
  "GITHUB_PATH",
] as const;

// Only the manifest, three Signal declarations and ownership rules differ.
// Keep the shared vehicle and schema snapshots immutable for parallel runs.
export function createV1Vehicle(): string {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "arction-zonal-v1-"));
  onTestFinished(() => fs.rmSync(project, { recursive: true, force: true }));
  fs.cpSync(zonalVehicle, project, {
    recursive: true,
    filter: file => file !== path.join(zonalVehicle, "communication"),
  });
  fs.cpSync(path.join(fixtures, "zonal-v1-overrides"), project, { recursive: true });
  return project;
}

export const budgetWarningProjects = [
  { name: "budget-warnings", project: path.join(fixtures, "budget-warnings") },
  { name: "zonal-vehicle", project: zonalVehicle },
];

export function parseGithubOutputs(outputFile: string): Record<string, string> {
  if (!fs.existsSync(outputFile)) {
    return {};
  }
  const outputs: Record<string, string> = {};
  for (const line of fs.readFileSync(outputFile, "utf-8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    const eq = line.indexOf("=");
    if (eq > 0) {
      outputs[line.slice(0, eq)] = line.slice(eq + 1);
    }
  }
  return outputs;
}

export function buildIsolatedStepEnv(
  outputFile: string,
  env: Record<string, string>,
): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const key of AMBIENT_GITHUB_ENV_VARS) {
    delete childEnv[key];
  }
  return {
    ...childEnv,
    GITHUB_OUTPUT: outputFile,
    ...env,
  };
}

export function stageReleaseFixture(
  targetDir: string,
  options: { omitFiles?: string[] } = {},
): void {
  const omit = new Set(options.omitFiles ?? []);
  fs.cpSync(
    path.join(workspaceRoot, "scripts/release"),
    path.join(targetDir, "scripts/release"),
    { recursive: true },
  );
  for (const doc of ["LICENSE", "COMMERCIAL_LICENSE.md"]) {
    if (!omit.has(doc)) {
      fs.copyFileSync(path.join(workspaceRoot, doc), path.join(targetDir, doc));
    }
  }
  if (!omit.has("apps/desktop/src-tauri/tauri.conf.json")) {
    fs.mkdirSync(path.join(targetDir, "apps/desktop/src-tauri"), { recursive: true });
    fs.copyFileSync(
      path.join(workspaceRoot, "apps/desktop/src-tauri/tauri.conf.json"),
      path.join(targetDir, "apps/desktop/src-tauri/tauri.conf.json"),
    );
  }
}
