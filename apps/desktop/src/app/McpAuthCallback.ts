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

const escapeHtml = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (char) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] ?? char,
  );

const callbackHtml = () =>
  `<!doctype html><html lang="${escapeHtml(getLocale())}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>T3 Code</title><style>body{font-family:system-ui;display:grid;place-items:center;min-height:90vh;margin:0}main{max-width:360px;padding:32px}h1{font-size:24px}p{line-height:1.6;opacity:.7}</style></head><body><main><h1>${escapeHtml(m(msg("Return to T3 Code")))}</h1><p>${escapeHtml(m(msg("Your sign-in response has been received. T3 Code is finishing the connection. You can close this tab.")))}</p></main></body></html>`;

const listeners = new Map<string, AbortController>();

export function cancelMcpAuthCallback(authorizationUrl: string): void {
  const request = parseMcpLoopbackAuthorizationRequest(authorizationUrl);
  if (request === undefined) return;
  listeners.get(request.state)?.abort();
}

const listenOn = (server: NodeHttp.Server, port: number, host: string) =>
  new Promise<void>((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });

/**
 * Listens on the MCP OAuth loopback redirect port so the browser finishes sign-in without a manual
 * URL copy-paste. Returns `{ status: "unavailable" }` when the URL does not use a loopback redirect
 * or the port is already occupied (for example by a local provider CLI's own listener).
 */
export async function receiveMcpAuthCallback(
  authorizationUrl: string,
  signal?: AbortSignal,
  options?: {
    readonly timeoutMs?: number;
    readonly onListening?: () => void;
  },
): Promise<McpAuthCallbackResult> {
  const request = parseMcpLoopbackAuthorizationRequest(authorizationUrl);
  if (request === undefined || listeners.has(request.state)) {
    return { status: "unavailable" };
  }
  if (signal?.aborted) {
    return { status: "cancelled" };
  }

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
      response.setHeader("cache-control", "no-store");
      response.setHeader("referrer-policy", "no-referrer");
      response.setHeader("x-content-type-options", "nosniff");
      response.setHeader(
        "content-security-policy",
        "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      );
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      const finish = () => callback.resolve({ status: "received", callbackUrl });
      // Resolve once the response finishes flushing so closeAllConnections cannot truncate it.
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

  const bindHost = async (host: string, optionalIpv6 = false) => {
    const server = NodeHttp.createServer(handleRequest);
    try {
      await listenOn(server, request.port, host);
      servers.push(server);
    } catch (error) {
      server.closeAllConnections();
      server.close();
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (optionalIpv6 && (code === "EADDRNOTAVAIL" || code === "EAFNOSUPPORT")) {
        return;
      }
      throw error;
    }
  };

  const cancelled = () => callback.resolve({ status: "cancelled" });
  abort.signal.addEventListener("abort", cancelled, { once: true });
  const timer = setTimeout(
    () => callback.resolve({ status: "expired" }),
    options?.timeoutMs ?? CALLBACK_TIMEOUT_MS,
  );
  timer.unref();

  try {
    try {
      if (request.hostname === "localhost") {
        await bindHost("127.0.0.1");
        await bindHost("::1", true);
      } else if (request.hostname === "[::1]") {
        await bindHost("::1");
      } else {
        await bindHost("127.0.0.1");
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
