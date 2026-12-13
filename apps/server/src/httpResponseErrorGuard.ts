// These guards run on the raw Node HTTP server before Effect handles requests.
// oxlint-disable effecttsgo/node-builtin-import
import type * as NodeHttp from "node:http";
import type * as NodeStream from "node:stream";
import type { DatabaseMigrationProgress, ServerStartupStatus } from "@t3tools/contracts";
import {
  browserApiCorsAllowedHeaders,
  browserApiCorsAllowedMethods,
  browserApiCorsExposedHeaders,
  MCP_HTTP_PATH,
} from "./httpCors.ts";

export function guardHttpResponseWriteErrors<T extends NodeHttp.Server>(
  server: T,
  onError?: (error: unknown) => void,
): T {
  server.on("request", (_request, response) => {
    response.on("error", (error) => {
      onError?.(error);
    });
  });
  server.on("upgrade", (_request, socket) => {
    socket.on("error", (error) => {
      onError?.(error);
    });
  });
  return server;
}

// cloudflared and Tailscale serve keep an idle connection to this server for 90
// seconds. Node's 5 second default closes it first, so they can send a request
// into a closed connection, and a slow client reconnects in the middle of a connect.
const HTTP_KEEP_ALIVE_TIMEOUT_MS = 95_000;

export function keepIdleConnections<T extends NodeHttp.Server>(server: T): T {
  server.keepAliveTimeout = HTTP_KEEP_ALIVE_TIMEOUT_MS;
  // `close` drops only the connections idle at that moment. One that finishes
  // its responses later would hold shutdown for the whole keep-alive time.
  // `closeIdleConnections` cannot do this: it destroys a socket whose next
  // pipelined response is ended but still has output to send.
  const responsesInFlight = new WeakMap<object, number>();
  server.on("request", (request, response) => {
    const socket = request.socket;
    responsesInFlight.set(socket, (responsesInFlight.get(socket) ?? 0) + 1);
    response.once("close", () => {
      const left = (responsesInFlight.get(socket) ?? 1) - 1;
      responsesInFlight.set(socket, left);
      // Pipelined requests share the socket, so the last response ends it.
      if (left === 0 && !server.listening) socket.end();
    });
  });
  return server;
}

const UPLOAD_STALL_TIMEOUT_MS = 5 * 60_000;
const longUploadSockets = new WeakSet<object>();

/**
 * Node ends a request whose body is not complete within `requestTimeout`, which a large upload
 * on a slow link exceeds. Node reports that as a `clientError` and closes the socket only when
 * nothing takes the event, so taking it for a socket `allowLongUpload` marked keeps that upload
 * open and leaves the limit on every other request.
 */
export function exemptLongUploadsFromRequestTimeout<T extends NodeHttp.Server>(server: T): T {
  const emit = server.emit.bind(server);
  server.emit = (event: string, ...args: unknown[]) => {
    const [error, socket] = args;
    return event === "clientError" &&
      error instanceof Error &&
      "code" in error &&
      error.code === "ERR_HTTP_REQUEST_TIMEOUT" &&
      typeof socket === "object" &&
      socket !== null &&
      longUploadSockets.has(socket)
      ? true
      : emit(event, ...args);
  };
  return server;
}

/** Call once an upload is accepted. A socket that goes quiet is closed instead. */
export function allowLongUpload(request: {
  readonly socket: NodeStream.Duplex;
  setTimeout(msecs: number): unknown;
  once(event: "close", listener: () => void): unknown;
}): void {
  const { socket } = request;
  longUploadSockets.add(socket);
  request.setTimeout(UPLOAD_STALL_TIMEOUT_MS);
  // A kept-alive socket carries other requests next, which keep the usual limit.
  request.once("close", () => longUploadSockets.delete(socket));
}

/**
 * NodeHttpServer listens before serve() attaches its handlers, so requests in
 * between would hang. Its own pre-listen fallback stays silent while any other
 * request listener exists, so only a listener added after listening takes over.
 */
export function rejectRequestsUntilServing<T extends NodeHttp.Server>(
  server: T,
  migrationProgress: () => DatabaseMigrationProgress | null = () => null,
): T {
  const rejectRequest = (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) => {
    // The hosted web app is another origin: without these it can read neither the status nor
    // the retry hint, and a refused preflight blocks the request that would carry them.
    const path = request.url?.split("?", 1)[0] ?? "";
    const cors: NodeHttp.OutgoingHttpHeaders =
      path === MCP_HTTP_PATH || path.startsWith(`${MCP_HTTP_PATH}/up/`)
        ? {}
        : {
            "access-control-allow-origin": "*",
            "access-control-expose-headers": browserApiCorsExposedHeaders.join(", "),
          };
    if (request.method === "OPTIONS" && "access-control-allow-origin" in cors) {
      response
        .writeHead(204, {
          ...cors,
          "access-control-allow-methods": browserApiCorsAllowedMethods.join(", "),
          "access-control-allow-headers": browserApiCorsAllowedHeaders.join(", "),
          connection: "close",
        })
        .end();
      return;
    }
    const migration = migrationProgress();
    const html = request.headers.accept?.includes("text/html") === true;
    const status: ServerStartupStatus = { status: "starting", migration };
    const message = migration
      ? `Upgrading database (${migration.current} of ${migration.total})`
      : "Starting T3 Code…";
    const body = html
      ? `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="1"><title>Starting T3 Code</title><style>:root{color-scheme:light dark}body{margin:0;min-height:100vh;display:grid;place-content:center;text-align:center;font:16px system-ui}h1{font-size:20px}p{opacity:.7}</style></head><body><h1>${message}</h1><p>The app will open when startup finishes.</p></body></html>`
      : JSON.stringify(status);
    response
      .writeHead(503, {
        ...cors,
        "retry-after": "1",
        connection: "close",
        "cache-control": "no-store",
        "content-type": html ? "text/html; charset=utf-8" : "application/json; charset=utf-8",
        "content-security-policy":
          "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
        "x-content-type-options": "nosniff",
      })
      .end(body);
  };
  const rejectUpgrade = (_request: NodeHttp.IncomingMessage, socket: NodeStream.Duplex) => {
    socket.end(
      "HTTP/1.1 503 Service Unavailable\r\nRetry-After: 1\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
    );
  };
  server.on("request", rejectRequest);
  server.on("upgrade", rejectUpgrade);
  // Node emits newListener before adding the handler, making the handoff synchronous.
  server.on("newListener", function onNewListener(event) {
    if (!server.listening) return;
    if (event === "request") server.off("request", rejectRequest);
    if (event === "upgrade") server.off("upgrade", rejectUpgrade);
    if (
      !server.listeners("request").includes(rejectRequest) &&
      !server.listeners("upgrade").includes(rejectUpgrade)
    ) {
      server.off("newListener", onNewListener);
    }
  });
  return server;
}
