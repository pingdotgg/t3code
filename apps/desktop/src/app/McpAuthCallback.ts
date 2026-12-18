// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Native loopback helper uses a bounded Node listener with AbortController cleanup.
import type { McpAuthCallbackResult } from "@t3tools/contracts";
import {
  oauthCallbackUrl,
  parseMcpLoopbackAuthorizationRequest,
} from "@t3tools/shared/oauthCallback";
import { getLocale, msg } from "gt-i18n";
import * as NodeHttp from "node:http";

import { m } from "../i18n/messages.ts";

const CALLBACK_TIMEOUT_MS = 10 * 60_000;
const HTML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};
const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch] ?? ch);

const callbackHtml = () =>
  `<!doctype html><html lang="${escapeHtml(getLocale())}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>T3 Code</title><style>body{font-family:system-ui;display:grid;place-items:center;min-height:90vh;margin:0}main{max-width:360px;padding:32px}h1{font-size:24px}p{line-height:1.6;opacity:.7}</style></head><body><main><h1>${escapeHtml(m(msg("Return to T3 Code")))}</h1><p>${escapeHtml(m(msg("Your sign-in response has been received. T3 Code is finishing the connection. You can close this tab.")))}</p></main></body></html>`;

const listeners = new Map<string, AbortController>();

export function cancelMcpAuthCallback(authorizationUrl: string): void {
  const request = parseMcpLoopbackAuthorizationRequest(authorizationUrl);
  if (request) listeners.get(request.state)?.abort();
}

/**
 * Listens on the MCP OAuth loopback redirect port so the browser finishes sign-in without a manual
 * URL copy-paste. Returns `{ status: "unavailable" }` when the URL does not use a loopback redirect
 * or the port is already occupied.
 */
export async function receiveMcpAuthCallback(
  authorizationUrl: string,
  signal?: AbortSignal,
  options?: { readonly timeoutMs?: number; readonly onListening?: () => void },
): Promise<McpAuthCallbackResult> {
  const request = parseMcpLoopbackAuthorizationRequest(authorizationUrl);
  if (!request || listeners.has(request.state)) return { status: "unavailable" };
  if (signal?.aborted) return { status: "cancelled" };

  const abort = new AbortController();
  const interrupted = () => abort.abort();
  signal?.addEventListener("abort", interrupted, { once: true });
  listeners.set(request.state, abort);

  const callback = Promise.withResolvers<McpAuthCallbackResult>();
  const servers: Array<NodeHttp.Server> = [];
  let settled = false;

  const handleRequest: NodeHttp.RequestListener = (incoming, response) => {
    if (settled) {
      response.writeHead(400, { "cache-control": "no-store" }).end();
      return;
    }
    try {
      if (
        incoming.method !== "GET" ||
        (incoming.headers.host ?? "").toLowerCase() !== request.host.toLowerCase() ||
        typeof incoming.url !== "string" ||
        !incoming.url.startsWith("/") ||
        incoming.url.startsWith("//")
      ) {
        throw new Error("invalid");
      }
      const callbackUrl = oauthCallbackUrl(
        new URL(incoming.url, request.redirectUri).toString(),
        request.redirectUri,
        request.state,
      ).toString();
      settled = true;
      response.writeHead(200, {
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
        "content-security-policy":
          "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
        "content-type": "text/html; charset=utf-8",
      });
      const finish = () => callback.resolve({ status: "received", callbackUrl });
      // Resolve once flushed so closeAllConnections cannot truncate the response.
      response.once("close", finish);
      response.end(callbackHtml(), finish);
    } catch {
      response
        .writeHead(400, {
          "cache-control": "no-store",
          "content-type": "text/plain; charset=utf-8",
        })
        .end(m(msg("This response does not belong to the active sign-in.")));
    }
  };

  const cancelled = () => callback.resolve({ status: "cancelled" });
  abort.signal.addEventListener("abort", cancelled, { once: true });
  const timer = setTimeout(
    () => callback.resolve({ status: "expired" }),
    options?.timeoutMs ?? CALLBACK_TIMEOUT_MS,
  );
  timer.unref();

  const bindings: ReadonlyArray<readonly [host: string, optional: boolean]> =
    request.hostname === "localhost"
      ? [
          ["127.0.0.1", false],
          ["::1", true],
        ]
      : [[request.hostname === "[::1]" ? "::1" : "127.0.0.1", false]];

  try {
    try {
      for (const [host, optional] of bindings) {
        const server = NodeHttp.createServer(handleRequest);
        try {
          await new Promise<void>((resolve, reject) => {
            server.once("error", reject).once("listening", () => {
              server.off("error", reject);
              resolve();
            });
            server.listen(request.port, host);
          });
          servers.push(server);
        } catch (error) {
          server.closeAllConnections();
          server.close();
          const code = (error as NodeJS.ErrnoException | undefined)?.code;
          if (optional && (code === "EADDRNOTAVAIL" || code === "EAFNOSUPPORT")) continue;
          throw error;
        }
      }
    } catch {
      return { status: "unavailable" };
    }
    if (abort.signal.aborted) return { status: "cancelled" };
    options?.onListening?.();
    return await callback.promise;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", interrupted);
    abort.signal.removeEventListener("abort", cancelled);
    if (listeners.get(request.state) === abort) listeners.delete(request.state);
    await Promise.all(
      servers.map(
        (server) =>
          new Promise<void>((resolve) => {
            server.closeAllConnections();
            server.close(() => resolve());
          }),
      ),
    );
  }
}
