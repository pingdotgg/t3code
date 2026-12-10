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

/** The part of a `ws` client socket a gateway socket needs. */
export interface GatewayUpstreamSocket {
  readonly protocol: string;
  on(event: "open", listener: () => void): unknown;
  on(event: "message", listener: (data: unknown, isBinary: boolean) => void): unknown;
  on(event: "close", listener: (code: number, reason: Uint8Array) => void): unknown;
  on(event: "error", listener: () => void): unknown;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
  pause(): void;
  resume(): void;
}

export type ConnectGatewaySocket = (
  url: string,
  protocols: ReadonlyArray<string>,
  headers: Readonly<Record<string, string>>,
) => GatewayUpstreamSocket;

type Profiles = Pick<GatewayProfiles["Service"], "use">;

// How much may be on its way to the window and not yet taken by it. Past this the response
// body is not read and the socket is paused, so a slow window holds the sender back.
const HTTP_CHUNK_WINDOW = 16;
const SOCKET_MESSAGE_WINDOW = 64;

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

/** Answers one native load from the app window through the profile its path names. */
export async function serveGatewayNativeLoad(
  request: Request,
  profiles: Pick<GatewayProfiles["Service"], "use" | "originOf">,
): Promise<Response> {
  const url = new URL(request.url);
  const [profileId = "", ...path] = url.pathname.slice(GATEWAY_NATIVE_PATH.length).split("/");
  const origin = profiles.originOf(profileId);
  const use =
    origin === undefined || !HTTP_METHODS.has(request.method)
      ? undefined
      : profiles.use(profileId, `${origin}/${path.join("/")}${url.search}`);
  if (use === undefined) return new Response(null, { status: 404 });
  const abort = new AbortController();
  request.signal.addEventListener("abort", () => abort.abort(), { once: true });
  const stopWaitingForDiscard = use.onDiscard(() => abort.abort());
  try {
    const response = await use.fetch({
      method: request.method,
      headers: [...request.headers].filter(([name]) => !isWithheldNativeHeader(name)),
      ...(request.method === "GET" || request.method === "HEAD"
        ? {}
        : { body: new Uint8Array(await request.arrayBuffer()) }),
      redirect: "manual",
      signal: abort.signal,
    });
    // The gateway asking for its login. An image that followed it would load the login page
    // outside the profile, so the load fails here and the route's own check reports it.
    if (response.status >= 300 && response.status < 400) {
      return new Response(null, { status: 401 });
    }
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: responseHeaders(response),
    });
  } catch {
    return new Response(null, { status: 502 });
  } finally {
    stopWaitingForDiscard();
  }
}

const socketData = (data: unknown, isBinary: boolean): string | Uint8Array => {
  const bytes = Array.isArray(data)
    ? Buffer.concat(data)
    : data instanceof ArrayBuffer
      ? Buffer.from(data)
      : (data as Buffer);
  return isBinary ? new Uint8Array(bytes) : bytes.toString("utf8");
};

/** Opens one socket for the app window through its profile and relays it both ways. */
export async function serveGatewaySocket(
  port: GatewayPort<DesktopGatewaySocketEvent>,
  request: unknown,
  profiles: Profiles,
  connect: ConnectGatewaySocket,
): Promise<void> {
  const use = isSocketRequest(request) ? profiles.use(request.profileId, request.url) : undefined;
  if (!isSocketRequest(request) || use === undefined) {
    port.post({ t: "close", code: 1006, reason: "" });
    port.close();
    return;
  }
  const cookie = await use.cookieHeader().catch(() => undefined);
  const address = new URL(use.url);
  address.protocol = "wss:";
  const upstream = connect(address.href, request.protocols, cookie === undefined ? {} : { cookie });
  let unacknowledged = 0;
  let finished = false;
  const finish = (code: number, reason: string) => {
    if (finished) return;
    finished = true;
    stopWaitingForDiscard();
    port.post({ t: "close", code, reason });
    port.close();
  };
  const stopWaitingForDiscard = use.onDiscard(() => upstream.terminate());
  upstream.on("open", () => port.post({ t: "open", protocol: upstream.protocol }));
  upstream.on("message", (data, isBinary) => {
    port.post({ t: "message", data: socketData(data, isBinary) });
    unacknowledged += 1;
    if (unacknowledged === SOCKET_MESSAGE_WINDOW) upstream.pause();
  });
  // A refused upgrade, such as the gateway's redirect to its login, surfaces as an error.
  upstream.on("error", () => finish(1006, ""));
  upstream.on("close", (code, reason) => finish(code, Buffer.from(reason).toString("utf8")));
  port.onMessage((message) => {
    const command = commandOf(message);
    if (command === "ack") {
      if (unacknowledged === SOCKET_MESSAGE_WINDOW) upstream.resume();
      unacknowledged = Math.max(0, unacknowledged - 1);
    } else if (command === "send" && isSocketSend(message)) {
      upstream.send(message.data);
    } else if (command === "close" && isSocketClose(message)) {
      upstream.close(message.code, message.reason);
    }
  });
  // The window went away without closing the socket.
  port.onClose(() => {
    if (!finished) upstream.terminate();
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
