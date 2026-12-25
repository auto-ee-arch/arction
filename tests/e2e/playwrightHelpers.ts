import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type { Page } from "playwright";
import { workspaceRoot } from "./helpers";

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

let pagesBuilt = false;

export function ensurePagesBuilt(): void {
  if (!pagesBuilt) {
    execFileSync("pnpm", ["--filter", "@arction/pages", "build"], {
      cwd: workspaceRoot,
      stdio: "inherit",
    });
    pagesBuilt = true;
  }
}

export interface SubPathStaticServer {
  origin: string;
  siteUrl: string;
  close: () => Promise<void>;
}

export async function startSubPathStaticServer(
  rootDir: string,
  mountSubPath: string,
): Promise<SubPathStaticServer> {
  const normalizedPrefix = `/${mountSubPath.replace(/^\/+|\/+$/g, "")}`;
  const resolvedRoot = path.resolve(rootDir);

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = decodeURIComponent(reqUrl.pathname);

    if (pathname === normalizedPrefix) {
      res.writeHead(301, { location: `${normalizedPrefix}/` });
      res.end();
      return;
    }

    if (!pathname.startsWith(`${normalizedPrefix}/`)) {
      res.writeHead(404);
      res.end("Not Found (outside repository sub-path)");
      return;
    }

    const relPath = pathname.slice(normalizedPrefix.length + 1);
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
    });
    fs.createReadStream(filePath).pipe(res);
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${addr.port}`;
  return {
    origin,
    siteUrl: `${origin}${normalizedPrefix}/`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

export interface PageTelemetry {
  requestedUrls: string[];
  outboundRequests: string[];
  failedResponses: string[];
  pageErrors: string[];
}

export function attachPageTelemetry(
  page: Page,
  allowedOrigin: string,
): PageTelemetry {
  const requestedUrls: string[] = [];
  const outboundRequests: string[] = [];
  const failedResponses: string[] = [];
  const pageErrors: string[] = [];

  page.on("request", (req) => {
    const url = req.url();
    requestedUrls.push(url);
    if (
      !url.startsWith(allowedOrigin) &&
      !url.startsWith("data:") &&
      !url.startsWith("blob:")
    ) {
      outboundRequests.push(url);
    }
  });
  page.on("response", (res) => {
    if (res.status() >= 400) {
      failedResponses.push(`${res.status()} ${res.url()}`);
    }
  });
  page.on("pageerror", (err) => pageErrors.push(err.message));

  return { requestedUrls, outboundRequests, failedResponses, pageErrors };
}

export interface SvgEdgeCrossingCheckOptions {
  viewTestId: string;
  cardSelector: string;
  excludeIntegratedHosts?: boolean;
  endpointPadding?: number;
  sampleCount?: number;
  hierarchicalAncestors?: boolean;
  endpointRole?: string;
}

export async function findSvgEdgeCardCrossings(
  page: Page,
  options: SvgEdgeCrossingCheckOptions,
): Promise<string[]> {
  return page.evaluate((opts) => {
    const view = document.querySelector(`[data-testid="${opts.viewTestId}"]`);
    if (!view) return ["missing-view"];

    const elements = Array.from(view.querySelectorAll(opts.cardSelector))
      .filter(
        (el) =>
          !opts.excludeIntegratedHosts ||
          el.getAttribute("data-integrated-host") !== "true",
      )
      .map((el) => ({
        id: el.getAttribute("data-node-id") ?? "",
        parentId: el.getAttribute("data-parent-id") ?? "",
        role: el.getAttribute("data-node-role") ?? "",
        rect: el.getBoundingClientRect(),
      }));

    const byId = new Map(elements.map((e) => [e.id, e]));
    const ancestorsOf = (id: string): Set<string> => {
      const out = new Set<string>([id]);
      let curr = byId.get(id)?.parentId ?? "";
      while (curr) {
        out.add(curr);
        curr = byId.get(curr)?.parentId ?? "";
      }
      return out;
    };

    const endpointCandidates = opts.endpointRole
      ? elements.filter((e) => e.role === opts.endpointRole)
      : elements;
    const pad = opts.endpointPadding ?? 8;
    const samples = opts.sampleCount ?? 24;
    const edges = Array.from(view.querySelectorAll(".react-flow__edge"));
    const hits: string[] = [];

    for (const edge of edges) {
      const svgPath = edge.querySelector(
        ".react-flow__edge-path",
      ) as SVGPathElement | null;
      if (!svgPath) continue;
      const len = svgPath.getTotalLength();
      if (!Number.isFinite(len) || len < 10) continue;
      const ctm = svgPath.getScreenCTM();
      if (!ctm) continue;

      const toScreen = (pt: DOMPoint) => ({
        x: pt.x * ctm.a + pt.y * ctm.c + ctm.e,
        y: pt.x * ctm.b + pt.y * ctm.d + ctm.f,
      });
      const sScr = toScreen(svgPath.getPointAtLength(0));
      const eScr = toScreen(svgPath.getPointAtLength(len));

      const excluded = new Set<string>();
      for (const candidate of endpointCandidates) {
        const nearStart =
          sScr.x >= candidate.rect.left - pad &&
          sScr.x <= candidate.rect.right + pad &&
          sScr.y >= candidate.rect.top - pad &&
          sScr.y <= candidate.rect.bottom + pad;
        const nearEnd =
          eScr.x >= candidate.rect.left - pad &&
          eScr.x <= candidate.rect.right + pad &&
          eScr.y >= candidate.rect.top - pad &&
          eScr.y <= candidate.rect.bottom + pad;
        if (nearStart || nearEnd) {
          if (opts.hierarchicalAncestors) {
            for (const anc of ancestorsOf(candidate.id)) {
              excluded.add(anc);
            }
          } else {
            excluded.add(candidate.id);
          }
        }
      }

      for (let i = 2; i < samples - 1; i += 1) {
        const pt = toScreen(svgPath.getPointAtLength((len * i) / samples));
        for (const box of elements) {
          if (excluded.has(box.id)) continue;
          if (
            pt.x > box.rect.left + 4 &&
            pt.x < box.rect.right - 4 &&
            pt.y > box.rect.top + 4 &&
            pt.y < box.rect.bottom - 4
          ) {
            hits.push(`${edge.getAttribute("data-id") ?? "?"}->${box.id}`);
            break;
          }
        }
      }
    }

    return [...new Set(hits)];
  }, options);
}
