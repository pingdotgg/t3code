import { readDesktopPrimaryBearerToken } from "../environments/primary/desktopAuth";
import { resolvePrimaryEnvironmentHttpUrl } from "../environments/primary/target";

const EVENTS_PATH = "/api/workspace-mcp-apps/events";
const EVENTS_RETRY_MS = 2_000;

function workspaceMcpUrl(path: string): string {
  return new URL(path, resolvePrimaryEnvironmentHttpUrl("/")).toString();
}

/**
 * Calls the primary server the way upstream's HTTP layer does: desktop sends its bearer token
 * without cookies, because the page origin only serves assets; a browser sends its session cookie.
 */
export async function workspaceMcpFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const url = workspaceMcpUrl(path);
  const bearerToken = await readDesktopPrimaryBearerToken();
  if (!bearerToken) return fetch(url, { ...init, credentials: "include" });
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${bearerToken}`);
  return fetch(url, { ...init, headers, credentials: "omit" });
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
 * Delivers each event's data. `EventSource` cannot send a bearer token, so desktop reads the
 * stream with `fetch` and reconnects itself; a browser keeps `EventSource`.
 */
export function subscribeWorkspaceMcpEvents(
  onData: (data: string) => void,
  onError: () => void,
): void {
  void (async () => {
    for (;;) {
      try {
        const bearerToken = await readDesktopPrimaryBearerToken();
        if (!bearerToken) {
          const source = new EventSource(workspaceMcpUrl(EVENTS_PATH), { withCredentials: true });
          source.addEventListener("message", (event) => onData(String(event.data)));
          source.addEventListener("error", onError);
          return;
        }
        const res = await fetch(workspaceMcpUrl(EVENTS_PATH), {
          headers: { authorization: `Bearer ${bearerToken}` },
          credentials: "omit",
        });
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
