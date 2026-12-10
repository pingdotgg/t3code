// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - Native loopback helper uses a bounded Node listener with AbortController cleanup.
import * as Schema from "effect/Schema";
import * as NodeHttp from "node:http";
import { codexAuthorizationRequest, codexCallbackUrl } from "@t3tools/shared/codexAuthHandoff";
import {
  oauthCallbackUrl,
  parseLoopbackOAuthAuthorizationUrl,
} from "@t3tools/shared/oauthCallback";

export class CodexAuthCallbackError extends Schema.TaggedError<CodexAuthCallbackError>()(
  "CodexAuthCallbackError",
  { detail: Schema.String },
) {
  override get message() {
    return this.detail;
  }
}

interface LoopbackAuthorizationRequest {
  readonly authorizationUrl: string;
  readonly redirectUri: string;
  readonly redirectHost: "127.0.0.1" | "localhost";
  readonly state: string;
  readonly requestedPort: number;
  readonly validateCallback: (value: string, redirectUri: string, state: string) => URL;
}

function parseLoopbackAuthorizationRequest(
  value: string,
  codexOnly: boolean,
): LoopbackAuthorizationRequest {
  if (codexOnly) {
    const request = codexAuthorizationRequest(value);
    return {
      ...request,
      redirectHost: "127.0.0.1",
      requestedPort: Number(new URL(request.redirectUri).port),
      validateCallback: codexCallbackUrl,
    };
  }
  const url = new URL(value);
  if (url.origin === "https://auth.openai.com" && url.pathname === "/api/accounts/authorize") {
    const request = codexAuthorizationRequest(value);
    return {
      ...request,
      redirectHost: "127.0.0.1",
      requestedPort: Number(new URL(request.redirectUri).port),
      validateCallback: codexCallbackUrl,
    };
  }
  const parsed = parseLoopbackOAuthAuthorizationUrl(value);
  return {
    authorizationUrl: parsed.authorizationUrl,
    redirectUri: parsed.redirectUri,
    redirectHost: parsed.redirectHost,
    state: parsed.state,
    requestedPort: parsed.port,
    validateCallback: oauthCallbackUrl,
  };
}

const listeners = new Map<string, AbortController>();

export function cancelCodexAuthCallback(authorizationUrl: string) {
  const { state } = codexAuthorizationRequest(authorizationUrl);
  listeners.get(state)?.abort();
}

export function cancelProviderAuthCallback(authorizationUrl: string) {
  const { state } = parseLoopbackAuthorizationRequest(authorizationUrl, false);
  listeners.get(state)?.abort();
}

async function receiveLoopbackAuthCallback(
  request: LoopbackAuthorizationRequest,
  openBrowser: (url: string) => Promise<boolean>,
  destination?: (callbackUrl: string) => string,
  signal?: AbortSignal,
) {
  if (listeners.has(request.state))
    throw new Error("This sign-in is already open on this computer.");
  const abort = new AbortController();
  const interrupted = () => abort.abort();
  signal?.addEventListener("abort", interrupted, { once: true });
  listeners.set(request.state, abort);
  const callback = Promise.withResolvers<string>();
  // Keep early open/bind failures from leaving an unobserved rejection behind.
  void callback.promise.catch(() => undefined);
  let settled = false;
  const handleRequest: NodeHttp.RequestListener = (incoming, response) => {
    if (settled) {
      response.writeHead(410).end("Sign-in is no longer active.");
      return;
    }
    try {
      if (incoming.method !== "GET") throw new Error("method");
      const url = request
        .validateCallback(
          new URL(incoming.url ?? "/", request.redirectUri).toString(),
          request.redirectUri,
          request.state,
        )
        .toString();
      const returnUrl = destination?.(url);
      settled = true;
      response.setHeader("cache-control", "no-store");
      response.setHeader("referrer-policy", "no-referrer");
      response.setHeader("x-content-type-options", "nosniff");
      if (returnUrl) {
        response.writeHead(303, { location: returnUrl }).end();
      } else {
        response.setHeader(
          "content-security-policy",
          "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
        );
        response
          .writeHead(200, { "content-type": "text/html; charset=utf-8" })
          .end(
            '<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>T3 Code</title><style>body{font-family:system-ui;display:grid;place-items:center;min-height:90vh;margin:0}main{max-width:360px;padding:32px}h1{font-size:24px}p{line-height:1.6;opacity:.7}</style></head><body><main><h1>Return to T3 Code</h1><p>Your sign-in response has been received. T3 Code is finishing the connection. You can close this tab.</p></main></body></html>',
          );
      }
      callback.resolve(url);
    } catch {
      response.writeHead(400).end("This response does not belong to the active sign-in.");
    }
  };
  const bindServer = (host: "127.0.0.1" | "::1") =>
    new Promise<NodeHttp.Server>((resolve, reject) => {
      const listener = NodeHttp.createServer(handleRequest);
      const onError = (error: Error) => reject(error);
      listener.once("error", onError);
      listener.listen(request.requestedPort, host, () => {
        listener.off("error", onError);
        listener.on("error", () => {});
        resolve(listener);
      });
    });
  const cancelled = () => callback.reject(new Error("Sign-in cancelled on this computer."));
  abort.signal.addEventListener("abort", cancelled, { once: true });
  const timer = setTimeout(
    () => callback.reject(new Error("Sign-in expired. Try again.")),
    300_000,
  );
  timer.unref();
  const servers: Array<NodeHttp.Server> = [];
  try {
    if (signal?.aborted) throw new Error("Sign-in cancelled on this computer.");
    try {
      servers.push(await bindServer("127.0.0.1"));
    } catch {
      throw new Error(
        "The sign-in callback port is in use on this computer. Close the other sign-in and try again, or paste the redirect URL in T3 Code.",
      );
    }
    if (request.redirectHost === "localhost") {
      try {
        servers.push(await bindServer("::1"));
      } catch (error) {
        const code =
          error && typeof error === "object" && "code" in error ? String(error.code) : "";
        if (code === "EADDRINUSE") {
          throw new Error(
            "The sign-in callback port is in use on this computer. Close the other sign-in and try again, or paste the redirect URL in T3 Code.",
          );
        }
      }
    }
    if (abort.signal.aborted) throw new Error("Sign-in cancelled on this computer.");
    const opened = await Promise.race([openBrowser(request.authorizationUrl), callback.promise]);
    if (!opened) throw new Error("Could not open your sign-in browser.");
    return await callback.promise;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", interrupted);
    abort.signal.removeEventListener("abort", cancelled);
    listeners.delete(request.state);
    await Promise.all(
      servers.map((server) => {
        server.closeAllConnections();
        return new Promise<void>((resolve) => server.close(() => resolve()));
      }),
    );
  }
}

/** Receive an authorization code locally. Credentials and PKCE stay on the target environment. */
export async function receiveCodexAuthCallback(
  authorizationUrl: string,
  openBrowser: (url: string) => Promise<boolean>,
  destination?: (callbackUrl: string) => string,
  signal?: AbortSignal,
) {
  return receiveLoopbackAuthCallback(
    parseLoopbackAuthorizationRequest(authorizationUrl, true),
    openBrowser,
    destination,
    signal,
  );
}

/** Receive a loopback OAuth callback locally for any supported provider sign-in URL. */
export async function receiveProviderAuthCallback(
  authorizationUrl: string,
  openBrowser: (url: string) => Promise<boolean>,
  destination?: (callbackUrl: string) => string,
  signal?: AbortSignal,
) {
  return receiveLoopbackAuthCallback(
    parseLoopbackAuthorizationRequest(authorizationUrl, false),
    openBrowser,
    destination,
    signal,
  );
}
