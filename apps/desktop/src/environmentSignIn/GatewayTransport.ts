// Carries the app window's requests and sockets to a machine behind a company gateway. They
// run here, on the sign-in profile's own network state, and stream to the window over one
// message port each. The window never holds a cookie: none is sent to it and it can send none.
import {
  type DesktopGatewayHttpEvent,
  DesktopGatewayHttpRequest,
  type DesktopGatewaySocketEvent,
  DesktopGatewaySocketRequest,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import type { GatewayProfiles } from "./GatewayProfiles.ts";

/** One end of a message channel to the app window. */
export interface GatewayPort<Event> {
  readonly post: (event: Event) => void;
  readonly onMessage: (listener: (message: unknown) => void) => void;
  readonly onClose: (listener: () => void) => void;
  readonly close: () => void;
}

type Profiles = Pick<GatewayProfiles["Service"], "use">;

// How much may be on its way to the window and not yet taken by it. Past this a response
// body is not read, so a slow window holds the sender back. A socket on Chromium's stack
// cannot be told to stop reading: what the window has not taken waits here, and a window
// that falls this far behind loses the socket and connects again.
const HTTP_CHUNK_WINDOW = 16;
const SOCKET_MESSAGE_WINDOW = 64;
const SOCKET_BACKLOG_BYTES = 32 * 1024 * 1024;
const SOCKET_BACKLOG_MESSAGES = 4096;

const HTTP_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
// What the window may not set, and what it is never shown.
const WITHHELD_REQUEST_HEADERS = new Set(["cookie", "host"]);
const WITHHELD_RESPONSE_HEADERS = new Set(["set-cookie", "set-cookie2"]);

const isHttpRequest = Schema.is(DesktopGatewayHttpRequest);
const isSocketRequest = Schema.is(DesktopGatewaySocketRequest);
const commandOf = (message: unknown) =>
  typeof message === "object" && message !== null && "t" in message ? message.t : undefined;

const responseHeaders = (response: Response): Array<[string, string]> => {
  // The profile's stack has already decoded the body, so its coding and coded length are gone.
  const decoded = response.headers.has("content-encoding");
  return [...response.headers].filter(
    ([name]) =>
      !WITHHELD_RESPONSE_HEADERS.has(name) &&
      !(decoded && (name === "content-encoding" || name === "content-length")),
  );
};

/** Answers one request from the app window through its profile. Settles when the port is done. */
export async function serveGatewayHttp(
  port: GatewayPort<DesktopGatewayHttpEvent>,
  request: unknown,
  profiles: Profiles,
): Promise<void> {
  const use =
    isHttpRequest(request) && HTTP_METHODS.has(request.method)
      ? profiles.use(request.profileId, request.url)
      : undefined;
  if (!isHttpRequest(request) || use === undefined || use.url.protocol !== "https:") {
    port.post({ t: "error" });
    port.close();
    return;
  }
  const abort = new AbortController();
  let credit = HTTP_CHUNK_WINDOW;
  let wake: (() => void) | undefined;
  port.onMessage((message) => {
    const command = commandOf(message);
    if (command === "cancel") abort.abort();
    if (command !== "ack") return;
    credit += 1;
    wake?.();
  });
  port.onClose(() => abort.abort());
  abort.signal.addEventListener("abort", () => wake?.());
  const stopWaitingForDiscard = use.onDiscard(() => abort.abort());
  try {
    const response = await use.fetch({
      method: request.method,
      headers: request.headers.flatMap(([name, value]): Array<[string, string]> =>
        WITHHELD_REQUEST_HEADERS.has(name.toLowerCase()) ? [] : [[name, value]],
      ),
      ...(request.body === undefined ? {} : { body: new Uint8Array(request.body) }),
      // A login is the person's to start, in the sign-in window. Nothing here follows one.
      redirect: "manual",
      signal: abort.signal,
    });
    port.post({
      t: "head",
      status: response.status,
      statusText: response.statusText,
      headers: responseHeaders(response),
    });
    const reader = response.body?.getReader();
    while (reader !== undefined) {
      while (credit === 0 && !abort.signal.aborted) {
        await new Promise<void>((resolve) => (wake = resolve));
      }
      if (abort.signal.aborted) {
        await reader.cancel().catch(() => undefined);
        throw abort.signal.reason;
      }
      const { done, value } = await reader.read();
      if (done) break;
      credit -= 1;
      port.post({ t: "chunk", data: value });
    }
    port.post({ t: "end" });
  } catch {
    port.post({ t: "error" });
  } finally {
    stopWaitingForDiscard();
    port.close();
  }
}

/**
 * Where the app window loads what takes only an address: an image or media element, a
 * download, an upload that reports progress. `/.gateway/<profile>/<path>` on the app's own
 * origin is `<path>` on the profile's origin.
 */
export const GATEWAY_NATIVE_PATH = "/.gateway/";

// The app's own origin and what its page says about itself are not the machine's to know.
const isWithheldNativeHeader = (name: string) =>
  WITHHELD_REQUEST_HEADERS.has(name) ||
  name === "origin" ||
  name === "referer" ||
  name === "connection" ||
  name === "content-length" ||
  name === "accept-encoding" ||
  name === "upgrade-insecure-requests" ||
  name.startsWith("sec-fetch-");

// Only what carries a signed ticket of its own in its address may be loaded this way. A
// request here names nobody: Electron hands a scheme handler no Origin or Referer, and a frame
// the app only displays reaches it too. So knowing a profile's id must never be enough to act
// as the person signed in to it.
const NATIVE_LOADS: ReadonlyArray<readonly [prefix: string, methods: ReadonlySet<string>]> = [
  ["/api/assets/", new Set(["GET", "HEAD"])],
  ["/api/attachments/upload/", new Set(["POST"])],
];
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** Answers one native load from the app window through the profile its path names. */
export async function serveGatewayNativeLoad(
  request: Request,
  profiles: Pick<GatewayProfiles["Service"], "use" | "originOf">,
): Promise<Response> {
  const url = new URL(request.url);
  const [profileId = "", ...path] = url.pathname.slice(GATEWAY_NATIVE_PATH.length).split("/");
  const origin = profiles.originOf(profileId);
  const use =
    origin === undefined
      ? undefined
      : profiles.use(profileId, `${origin}/${path.join("/")}${url.search}`);
  // Checked on the address as the profile will request it, after any `..` has been resolved.
  const allowed =
    use !== undefined &&
    NATIVE_LOADS.some(
      ([prefix, methods]) => use.url.pathname.startsWith(prefix) && methods.has(request.method),
    );
  if (use === undefined || !allowed) return new Response(null, { status: 404 });
  const abort = new AbortController();
  request.signal.addEventListener("abort", () => abort.abort(), { once: true });
  const stopWaitingForDiscard = use.onDiscard(() => abort.abort());
  try {
    const response = await use.fetch({
      method: request.method,
      headers: [...request.headers].filter(([name]) => !isWithheldNativeHeader(name)),
      ...(request.method === "POST" ? { body: new Uint8Array(await request.arrayBuffer()) } : {}),
      redirect: "manual",
      signal: abort.signal,
    });
    // The gateway asking for its login. An image that followed it would load the login page
    // outside the profile, so the load fails here and the route's own check reports it.
    if (REDIRECT_STATUSES.has(response.status)) {
      await response.body?.cancel().catch(() => undefined);
      stopWaitingForDiscard();
      return new Response(null, { status: 401 });
    }
    // A dropped profile ends a download still on its way, so the wait lasts as long as the body.
    const reader = response.body?.getReader();
    if (reader === undefined) stopWaitingForDiscard();
    const body =
      reader === undefined
        ? null
        : new ReadableStream<Uint8Array>({
            pull: async (controller) => {
              const next = await reader.read().catch((cause: unknown) => {
                controller.error(cause);
                return undefined;
              });
              if (next === undefined || next.done) stopWaitingForDiscard();
              if (next?.done === true) controller.close();
              else if (next !== undefined) controller.enqueue(next.value);
            },
            cancel: (reason) => {
              stopWaitingForDiscard();
              return reader.cancel(reason);
            },
          });
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: responseHeaders(response),
    });
  } catch {
    stopWaitingForDiscard();
    return new Response(null, { status: 502 });
  }
}

/** Opens one socket for the app window through its profile and relays it both ways. */
export function serveGatewaySocket(
  port: GatewayPort<DesktopGatewaySocketEvent>,
  request: unknown,
  profiles: Profiles,
): void {
  const use = isSocketRequest(request) ? profiles.use(request.profileId, request.url) : undefined;
  if (!isSocketRequest(request) || use === undefined) {
    port.post({ t: "close", code: 1006, reason: "" });
    port.close();
    return;
  }
  // Posted and not yet taken by the window, then what waits behind that.
  let unacknowledged = 0;
  const backlog: Array<string | Uint8Array> = [];
  let backlogBytes = 0;
  let finished = false;
  // The machine closed with messages still waiting for the window. They are read first.
  let closeAfterBacklog: (() => void) | undefined;
  let stopWaitingForDiscard = () => {};
  const finish = (code: number, reason: string) => {
    if (finished) return;
    finished = true;
    stopWaitingForDiscard();
    port.post({ t: "close", code, reason });
    port.close();
  };
  const deliver = (data: string | Uint8Array) => {
    unacknowledged += 1;
    port.post({ t: "message", data });
  };
  let opened = false;
  const upstream = use.openSocket(request.protocols, {
    onOpen: (protocol) => {
      opened = true;
      port.post({ t: "open", protocol });
    },
    onMessage: (data) => {
      if (finished) return;
      if (unacknowledged < SOCKET_MESSAGE_WINDOW) return deliver(data);
      backlog.push(data);
      backlogBytes += data.length;
      // Counted as well as weighed: an empty message weighs nothing and still takes room.
      if (backlogBytes <= SOCKET_BACKLOG_BYTES && backlog.length <= SOCKET_BACKLOG_MESSAGES) {
        return;
      }
      upstream.close();
      finish(1013, "");
    },
    onClose: (code, reason) => {
      if (backlog.length === 0) finish(code, reason);
      else closeAfterBacklog = () => finish(code, reason);
    },
  });
  // Nothing was awaited, so a discard or a closed window always finds these in place.
  stopWaitingForDiscard = use.onDiscard(() => {
    upstream.close();
    finish(1006, "");
  });
  port.onMessage((message) => {
    const command = commandOf(message);
    if (command === "ack") {
      unacknowledged = Math.max(0, unacknowledged - 1);
      const next = backlog.shift();
      if (next === undefined) return;
      backlogBytes -= next.length;
      deliver(next);
      if (backlog.length === 0) closeAfterBacklog?.();
    } else if (command === "send" && isSocketSend(message)) {
      // A socket still connecting throws on a send. Nothing is owed to one sent that early.
      if (opened) upstream.send(message.data);
    } else if (command === "close" && isSocketClose(message)) {
      upstream.close(message.code, message.reason);
    }
  });
  // The window went away without closing the socket. Nobody is left to take what waits.
  port.onClose(() => {
    if (finished) return;
    upstream.close();
    backlog.length = 0;
    finish(1006, "");
  });
}

const isSocketSend = Schema.is(
  Schema.Struct({
    t: Schema.Literal("send"),
    data: Schema.Union([Schema.String, Schema.Uint8Array]),
  }),
);
const isSocketClose = Schema.is(
  Schema.Struct({
    t: Schema.Literal("close"),
    code: Schema.optionalKey(Schema.Number),
    reason: Schema.optionalKey(Schema.String),
  }),
);
