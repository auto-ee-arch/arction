import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";

export const workspaceRoot = path.resolve(import.meta.dirname, "../..");
export const fixtureRoot = path.join(workspaceRoot, "tests/fixtures/minimal-project");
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

export function requireExample3Dir(ctx: { skip: () => void }): string {
  const configured = process.env.ARCTION_EXAMPLE3_DIR;
  const project = path.resolve(workspaceRoot, configured ?? "../ee-arch-example3");
  if (!fs.existsSync(path.join(project, "arction.yaml"))) {
    if (configured !== undefined) {
      throw new Error(`ARCTION_EXAMPLE3_DIR has no arction.yaml: ${project}`);
    }
    ctx.skip();
  }
  return project;
}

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
