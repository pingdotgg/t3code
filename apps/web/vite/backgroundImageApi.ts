// oxlint-disable effecttsgo/node-builtin-import -- Vite's Connect middleware runs outside the Effect runtime.
import * as NodeFS from "node:fs";
import type * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { Plugin } from "vite-plus";

const API_PREFIX = "/__t3_background";

const IMAGE_MIME_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".avif": "image/avif",
  ".svg": "image/svg+xml",
};

interface ActiveBackground {
  filename: string;
  filePath: string;
  mimeType: string;
  updatedAt: number;
}

function defaultBackgroundDir(): string {
  const t3Home = process.env.T3CODE_HOME?.trim() || NodePath.join(NodeOS.homedir(), ".t3");
  return NodePath.join(t3Home, "background");
}

function ensureFolder(dir: string): void {
  NodeFS.mkdirSync(dir, { recursive: true });
  const readmePath = NodePath.join(dir, "README.txt");
  if (!NodeFS.existsSync(readmePath)) {
    NodeFS.writeFileSync(
      readmePath,
      [
        "Drop or replace any image file in this folder to set your T3 Code background.",
        "Supported formats: .png, .jpg, .jpeg, .webp, .gif, .avif, .svg",
        "If multiple images are present, the most recently modified image is used.",
        "Delete all image files here to restore the default background.",
      ].join("\n") + "\n",
      "utf8",
    );
  }
}

function findActiveBackground(dir: string): ActiveBackground | null {
  try {
    const entries = NodeFS.readdirSync(dir, { withFileTypes: true });
    let best: ActiveBackground | null = null;
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const ext = NodePath.extname(entry.name).toLowerCase();
      const mimeType = IMAGE_MIME_TYPES[ext];
      if (!mimeType) continue;
      const filePath = NodePath.join(dir, entry.name);
      const stat = NodeFS.statSync(filePath);
      if (!best || stat.mtimeMs > best.updatedAt) {
        best = {
          filename: entry.name,
          filePath,
          mimeType,
          updatedAt: stat.mtimeMs,
        };
      }
    }
    return best;
  } catch {
    return null;
  }
}

function serializeState(dir: string): string {
  const active = findActiveBackground(dir);
  return JSON.stringify({
    url: active ? `${API_PREFIX}/image?v=${Math.floor(active.updatedAt)}` : null,
    filename: active?.filename ?? null,
    updatedAt: active?.updatedAt ?? null,
    folder: dir,
  });
}

function setCorsHeaders(res: NodeHttp.ServerResponse): void {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Cache-Control", "no-store");
}

export function backgroundImageApiPlugin(dir = defaultBackgroundDir()): Plugin {
  return {
    name: "t3code:background-image-api",
    apply: "serve",
    configureServer(server) {
      const clients = new Set<NodeHttp.ServerResponse>();
      let lastSerialized = "";

      ensureFolder(dir);
      lastSerialized = serializeState(dir);

      let debounceTimer: ReturnType<typeof setTimeout> | undefined;
      const notify = () => {
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          const next = serializeState(dir);
          if (next === lastSerialized) return;
          lastSerialized = next;
          const frame = `event: background\ndata: ${next}\n\n`;
          for (const client of clients) {
            client.write(frame);
          }
        }, 120);
      };

      let watcher: NodeFS.FSWatcher | undefined;
      try {
        watcher = NodeFS.watch(dir, () => notify());
      } catch {
        // File watching is best-effort.
      }

      server.httpServer?.once("close", () => {
        if (debounceTimer) clearTimeout(debounceTimer);
        watcher?.close();
        for (const client of clients) {
          client.end();
        }
        clients.clear();
      });

      server.middlewares.use((req, res, next) => {
        const rawUrl = req.url ?? "/";
        if (!rawUrl.startsWith(API_PREFIX)) {
          next();
          return;
        }
        const parsedUrl = new URL(rawUrl, "http://127.0.0.1");
        const pathOnly = parsedUrl.pathname.slice(API_PREFIX.length) || "/";
        const method = req.method ?? "GET";

        if (method === "OPTIONS") {
          setCorsHeaders(res);
          res.writeHead(204);
          res.end();
          return;
        }

        if (method === "GET" && pathOnly === "/events") {
          setCorsHeaders(res);
          res.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            Connection: "keep-alive",
            "Cache-Control": "no-store, no-transform",
          });
          lastSerialized = serializeState(dir);
          res.write(`event: background\ndata: ${lastSerialized}\n\n`);
          clients.add(res);
          const heartbeat = setInterval(() => {
            res.write(": ping\n\n");
          }, 15_000);
          req.on("close", () => {
            clearInterval(heartbeat);
            clients.delete(res);
          });
          return;
        }

        if (method === "GET" && pathOnly === "/current") {
          setCorsHeaders(res);
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(serializeState(dir));
          return;
        }

        if (method === "GET" && pathOnly === "/image") {
          const active = findActiveBackground(dir);
          if (!active) {
            setCorsHeaders(res);
            res.writeHead(404);
            res.end();
            return;
          }
          setCorsHeaders(res);
          res.writeHead(200, { "Content-Type": active.mimeType });
          NodeFS.createReadStream(active.filePath).pipe(res);
          return;
        }

        setCorsHeaders(res);
        res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Not found" }));
      });
    },
  };
}
