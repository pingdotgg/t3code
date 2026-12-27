// oxlint-disable effecttsgo/node-builtin-import -- A tiny always-on Node service run by launchd, outside the Effect runtime.
/**
 * Serves the sidebar's GitHub calendar (GET /github-contributions.json) and the frontend switch
 * (GET /frontend, POST /frontend/{toggle,custom,standard}) to the desktop app's pages only. The
 * sidebar's update button reads GET /frontend/update?app=<version on offer> and posts to it.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeHttp from "node:http";

import { createContributionsReader } from "../../vite/githubContributionsData.ts";
import {
  type FrontendMode,
  SERVICE_PORT,
  STATE_DIR,
  refreshStandard,
  status,
  toggle,
  use,
  usesDownloads,
} from "./frontendSwitch.ts";

/** The desktop app's page origins (production and development builds). */
const DESKTOP_ORIGIN = /^t3code(?:-dev)?:\/\/app$/;
/** A rebinding page reaches 127.0.0.1 under its own host name, so only loopback names count. */
const LOOPBACK_HOST = /^(?:127\.0\.0\.1|localhost):\d+$/;

const readContributions = createContributionsReader();

const server = NodeHttp.createServer((req, res) => {
  const origin = req.headers.origin;
  if (process.env.T3CODE_SERVICE_DEBUG) {
    res.on("finish", () =>
      console.log(`[debug] ${req.method} ${req.url} origin=${origin} -> ${res.statusCode}`),
    );
  }
  // Pages on t3code://app send no Origin header. Websites always send theirs, so they stay out.
  const fromDesktop =
    origin === undefined
      ? /\bT3Code/.test(req.headers["user-agent"] ?? "")
      : DESKTOP_ORIGIN.test(origin);
  if (!fromDesktop || !LOOPBACK_HOST.test(req.headers.host ?? "")) {
    res.writeHead(403).end();
    return;
  }
  const headers = { "Access-Control-Allow-Origin": origin ?? "*", Vary: "Origin" };
  const json = (code: number, body: string) => {
    res.writeHead(code, {
      ...headers,
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    });
    res.end(body);
  };
  const path = req.url?.split("?")[0];
  if (req.method === "OPTIONS") {
    res
      .writeHead(204, {
        ...headers,
        "Access-Control-Allow-Methods": "GET, POST",
        "Access-Control-Allow-Private-Network": "true",
      })
      .end();
    return;
  }
  if (req.method === "GET" && path === "/github-contributions.json") {
    readContributions().then(
      (body) => json(200, body),
      (error: unknown) => {
        console.warn(`[github-contributions] ${String(error)}`);
        res.writeHead(503, { ...headers, "Cache-Control": "no-store" }).end();
      },
    );
    return;
  }
  if (req.method === "GET" && path === "/frontend") {
    json(200, JSON.stringify(status()));
    return;
  }
  if (path === "/frontend/update" && (req.method === "GET" || req.method === "POST")) {
    const failed = (error: unknown) => {
      console.warn(`[update] ${String(error)}`);
      json(409, JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    };
    const params = new URL(req.url ?? "", "http://localhost").searchParams;
    const version = params.get("app");
    const next = version !== null && /^\d[\w.-]*$/.test(version) ? version : null;
    if (!usesDownloads()) {
      try {
        const tag = (name: string) => {
          try {
            return NodeFS.readFileSync(NodePath.join(STATE_DIR, name), "utf8")
              .split(" ")[0]
              ?.slice(1);
          } catch {
            return undefined;
          }
        };
        json(
          200,
          JSON.stringify({
            ready: null,
            target: tag("built"),
            app: status().appVersion,
            next: next
              ? {
                  details: null,
                  local: true,
                  downloaded:
                    tag("prepared-for") === next &&
                    NodeFS.existsSync(NodePath.join(STATE_DIR, "prepared/index.html")),
                }
              : null,
          }),
        );
      } catch (error) {
        failed(error);
      }
      return;
    }
    import("./frontendDownload.ts")
      .then(async (downloads) => {
        if (req.method === "POST") {
          const auto = params.get("auto");
          if (auto === "on" || auto === "off") downloads.setAutoUpdate(auto === "on");
          else await downloads.installNow();
          return { ok: true };
        }
        return {
          ...(await downloads.updateStatus(next)),
          auto: downloads.autoUpdate(),
          target: downloads.readInstalled()?.appVersion,
          app: status().appVersion,
        };
      })
      .then((body) => json(200, JSON.stringify(body)), failed);
    return;
  }
  const action =
    req.method === "POST"
      ? /^\/frontend\/(toggle|custom|standard)$/.exec(path ?? "")?.[1]
      : undefined;
  if (action) {
    try {
      const mode = action === "toggle" ? toggle() : use(action as FrontendMode);
      json(200, JSON.stringify({ mode }));
    } catch (error) {
      console.warn(`[frontend] ${String(error)}`);
      json(409, JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    }
    return;
  }
  res.writeHead(404, headers).end();
});

// `--check` proves a downloaded copy of this service loads before it replaces the running one.
if (process.argv.includes("--check")) {
  await import("./frontendDownload.ts");
  process.exit(0);
}

server.listen(SERVICE_PORT, "127.0.0.1", () => {
  console.log(`[custom-frontend] http://127.0.0.1:${SERVICE_PORT}`);
  // Keep a standard copy ready, so the first ⇧⌘F switches instantly.
  try {
    refreshStandard();
  } catch (error) {
    console.warn(`[frontend] ${String(error)}`);
  }
  // Loaded on demand: checkouts installed by an older update.sh don't copy this file.
  if (usesDownloads()) {
    import("./frontendDownload.ts").then(
      ({ watchForUpdates }) => watchForUpdates(),
      (error: unknown) => console.warn(`[update] ${String(error)}`),
    );
  }
});
