import { readDesktopPrimaryBearerToken } from "../environments/primary/desktopAuth";
import { resolvePrimaryEnvironmentHttpUrl } from "../environments/primary/target";
import {
  authorizeWorkspaceMcpRequest,
  hasPrimaryEnvironment,
  readWorkspaceMcpEnvironmentId,
} from "./workspaceMcpEnvironment";

const EVENTS_PATH = "/api/workspace-mcp-apps/events";
const EVENTS_RETRY_MS = 2_000;

function workspaceMcpUrl(path: string): string {
  return new URL(path, resolvePrimaryEnvironmentHttpUrl("/")).toString();
}

function withHeaders(init: RequestInit, extra: Readonly<Record<string, string>>): Headers {
  const headers = new Headers(init.headers);
  for (const [name, value] of Object.entries(extra)) headers.set(name, value);
  return headers;
}

/**
 * With a primary: desktop sends its bearer token without cookies, a browser its session cookie.
 * Without one, as in the hosted app, the connected environment answers on its own origin.
 * Null means the caller should use `EventSource`, which sends cookies but no headers.
 */
async function send(
  path: string,
  init: RequestInit,
  cookieTransport: "fetch" | "event-source",
): Promise<Response | null> {
  const environmentId = readWorkspaceMcpEnvironmentId();
  if (environmentId === null) {
    const bearerToken = await readDesktopPrimaryBearerToken();
    if (bearerToken) {
      return fetch(workspaceMcpUrl(path), {
        ...init,
        headers: withHeaders(init, { authorization: `Bearer ${bearerToken}` }),
        credentials: "omit",
      });
    }
    if (cookieTransport === "event-source") return null;
    return fetch(workspaceMcpUrl(path), { ...init, credentials: "include" });
  }
  const method = (init.method ?? "GET").toUpperCase() as "GET" | "POST";
  let rejectedAccessToken: string | undefined;
  for (;;) {
    const authorized = await authorizeWorkspaceMcpRequest(environmentId, {
      method,
      path,
      ...(rejectedAccessToken === undefined ? {} : { rejectedAccessToken }),
    });
    const res = await fetch(authorized.url, {
      ...init,
      headers: withHeaders(init, { ...authorized.headers }),
      credentials: authorized.sendsCookies ? "include" : "omit",
    });
    // A token the environment refuses before its expiry renews once, as the other calls do.
    if (
      res.status !== 401 ||
      authorized.accessToken === undefined ||
      rejectedAccessToken !== undefined
    ) {
      return res;
    }
    rejectedAccessToken = authorized.accessToken;
  }
}

export async function workspaceMcpFetch(path: string, init: RequestInit = {}): Promise<Response> {
  return (await send(path, init, "fetch"))!;
}

async function readEventData(body: ReadableStream<Uint8Array>, onData: (data: string) => void) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buffer += decoder.decode(value, { stream: true });
    const complete = buffer.split("\n");
    buffer = complete.pop() ?? "";
    for (const line of complete) {
      if (line.startsWith("data:")) onData(line.slice(5).trim());
    }
  }
}

/**
 * Delivers each event's data. `EventSource` cannot send an authorization header, so desktop and
 * a connected environment read the stream with `fetch` and reconnect themselves; a browser on
 * the server's own origin keeps `EventSource`.
 */
export function subscribeWorkspaceMcpEvents(
  onData: (data: string) => void,
  onError: () => void,
): void {
  void (async () => {
    for (;;) {
      try {
        const res = await send(EVENTS_PATH, {}, "event-source");
        if (res === null) {
          // No primary and nothing connected yet: wait for the environment rather than
          // open a stream on the page's own origin, which serves only assets.
          if (!hasPrimaryEnvironment()) throw new Error("no environment connected");
          const source = new EventSource(workspaceMcpUrl(EVENTS_PATH), { withCredentials: true });
          source.addEventListener("message", (event) => onData(String(event.data)));
          source.addEventListener("error", onError);
          return;
        }
        if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
        await readEventData(res.body, onData);
      } catch {
        // Reconnects below, as EventSource would.
      }
      onError();
      await new Promise((resolve) => setTimeout(resolve, EVENTS_RETRY_MS));
    }
  })();
}
