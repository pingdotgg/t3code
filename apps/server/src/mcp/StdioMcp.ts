import type { McpStdioTransport } from "@t3tools/contracts";
import { signalProcessGroup } from "@t3tools/provider-core/server/processGroup";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpServerResponse } from "effect/http";

import type * as SpawnWorker from "../process/SpawnWorker.ts";
import type * as LaunchedChild from "../process/launchedChild.ts";

const fields = Schema.Record(Schema.String, Schema.Unknown);
const Message = Schema.StructWithRest(
  Schema.Struct({
    method: Schema.optionalKey(Schema.String),
    id: Schema.optionalKey(Schema.Union([Schema.String, Schema.Number])),
    params: Schema.optionalKey(fields),
    result: Schema.optionalKey(fields),
    error: Schema.optionalKey(fields),
  }),
  [fields],
);
type Message = typeof Message.Type;
const parse = Schema.decodeUnknownOption(Schema.fromJsonString(Message));
const initialized = { jsonrpc: "2.0", method: "notifications/initialized" };
const cancelled = (requestId: Message["id"]) => ({
  jsonrpc: "2.0",
  method: "notifications/cancelled",
  params: { requestId },
});
const lists = {
  "tools/list": "tools",
  "prompts/list": "prompts",
  "resources/list": "resources",
  "resources/templates/list": "resourceTemplates",
};
export const Catalog = Schema.Struct({
  handshake: Schema.StructWithRest(Schema.Struct({ capabilities: fields }), [fields]),
  stateless: Schema.Boolean,
  pages: Schema.Record(Schema.String, fields),
});
const validateCatalog = Schema.decodeUnknownSync(Catalog);
type Catalog = typeof Catalog.Type;
const pageKey = (message: Message) => JSON.stringify([message.method, message.params?.cursor]);

export function connectStdio(
  child: ReturnType<LaunchedChild.Spawn | typeof SpawnWorker.spawnPiped>,
  push: (message: Message) => void,
) {
  const pending = new Map<Message["id"], ReturnType<typeof Promise.withResolvers<Message>>>();
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    for (const request of pending.values()) request.reject(new Error("MCP server stopped"));
    pending.clear();
    child.stdin?.end();
    // npx can exit before its children. Give the whole group time to clean up after SIGINT.
    const signal = (name: NodeJS.Signals) => {
      try {
        // A Windows tree kill is always forced. Give stdin EOF a chance first.
        if ("killsTree" in child) {
          if (name === "SIGKILL") child.kill(name);
        } else if (child.pid) signalProcessGroup(child.pid, name);
        else child.kill(name);
        return true;
      } catch {
        return false;
      }
    };
    if (signal("SIGINT"))
      Effect.runFork(
        Effect.delay(
          Effect.sync(() => signal("SIGKILL")),
          "2 seconds",
        ),
      );
  };
  child.once("error", close).once("exit", close);
  child.stdin!.on("error", close);
  // Only LF frames MCP messages. JSON strings can contain literal U+2028 and U+2029.
  let partial = "";
  child
    .stdout!.setEncoding("utf8")
    .on("error", close)
    .on("data", (chunk: string) => {
      const lines = chunk.split("\n");
      lines[0] = partial + lines[0];
      partial = lines.pop()!;
      for (const line of lines) {
        const message = Option.getOrUndefined(parse(line));
        if (!message) continue;
        if (message.method !== undefined) push(message);
        else {
          pending.get(message.id)?.resolve(message);
          pending.delete(message.id);
        }
      }
    })
    .on("end", close)
    .on("close", close);
  const send = (message: Message) => {
    if (!closed) child.stdin!.write(JSON.stringify(message) + "\n");
  };
  const ask = async (message: Message, signal?: AbortSignal) => {
    if (closed || pending.has(message.id)) throw new Error("MCP request unavailable");
    const reply = Promise.withResolvers<Message>();
    pending.set(message.id, reply);
    send(message);
    signal?.addEventListener(
      "abort",
      () => {
        if (pending.delete(message.id)) send(cancelled(message.id));
      },
      { once: true },
    );
    return reply.promise;
  };
  const initialize = async (message: Message) => {
    const reply = await ask(message);
    if (!reply.result) throw new Error("MCP initialization failed");
    send(initialized);
    return reply.result;
  };
  return {
    send,
    ask,
    initialize,
    close,
    get closed() {
      return closed;
    },
  };
}

type Connect = (push: (message: Message) => void) => ReturnType<typeof connectStdio>;

export async function discoverStdio(
  connect: Connect,
  offer: Message,
  cwd: string,
  signal: AbortSignal,
) {
  const server = connect((message) => {
    if (message.id === undefined) return;
    server.send({
      jsonrpc: "2.0",
      id: message.id,
      ...(message.method === "roots/list"
        ? { result: { roots: [{ uri: cwd }] } }
        : { error: { code: -32601, message: "Unavailable during discovery" } }),
    });
  });
  signal.addEventListener("abort", server.close, { once: true });
  try {
    const meta = Predicate.isReadonlyObject(offer.params?._meta) ? offer.params._meta : {};
    const discovery =
      offer.method === "server/discover" ? (await server.ask(offer)).result : undefined;
    const stateless =
      Array.isArray(discovery?.supportedVersions) &&
      discovery.supportedVersions.includes(meta["io.modelcontextprotocol/protocolVersion"]);
    // A failed server/discover falls back to Claude's last stateful protocol.
    const handshake = stateless
      ? discovery!
      : await server.initialize(
          offer.method === "initialize"
            ? offer
            : {
                jsonrpc: "2.0",
                id: 0,
                method: "initialize",
                params: {
                  protocolVersion: "2025-11-25",
                  capabilities: meta["io.modelcontextprotocol/clientCapabilities"],
                  clientInfo: meta["io.modelcontextprotocol/clientInfo"],
                },
              },
        );
    const pages: Record<string, unknown> = {};
    let id = 1;
    for (const [method, key] of Object.entries(lists)) {
      if (!Object.hasOwn(handshake.capabilities ?? {}, method.split("/")[0]!)) continue;
      let cursor: unknown;
      do {
        const message = {
          jsonrpc: "2.0",
          id: id++,
          method,
          params: {
            ...(stateless ? { _meta: meta } : {}),
            ...(cursor === undefined ? {} : { cursor }),
          },
        };
        if (Object.hasOwn(pages, pageKey(message))) throw new Error("Repeated MCP cursor");
        const { result, error } = await server.ask(message);
        if (error ? error.code !== -32601 : !Array.isArray(result?.[key]))
          throw new Error("Incomplete MCP catalog");
        pages[pageKey(message)] = error ? { error } : { result };
        cursor = result?.nextCursor;
      } while (typeof cursor === "string" && cursor.length > 0);
    }
    return validateCatalog({ handshake, stateless, pages });
  } finally {
    server.close();
  }
}

export interface StdioServer {
  name: string;
  transport: McpStdioTransport;
  fromClaude: boolean;
}

export class StdioRoutes extends Map<string, StdioRoute> {
  readonly discoveries = new Map<StdioServer, Deferred.Deferred<void>>();
  #revoked = false;
  offer?: Message;

  registerDiscovery(server: StdioServer) {
    // Preparation may still be reading a catalog when the binding is revoked.
    if (this.#revoked) return;
    const revoked = Deferred.makeUnsafe<void>();
    this.discoveries.set(server, revoked);
    return revoked;
  }

  revoke() {
    this.#revoked = true;
    this.closeWhere(() => true);
  }

  closeWhere(drop: (server: StdioServer) => boolean) {
    for (const [server, revoked] of this.discoveries) {
      if (!drop(server)) continue;
      Deferred.doneUnsafe(revoked, Effect.void);
      this.discoveries.delete(server);
    }
    for (const [id, route] of this) {
      if (!drop(route)) continue;
      route.close();
      this.delete(id);
    }
  }

  capture(body: string) {
    if (this.offer) return;
    const message = Option.getOrUndefined(parse(body));
    if (message?.method === "server/discover" || message?.method === "initialize")
      this.offer = message;
  }
}

export type StdioRoute = Effect.Success<ReturnType<typeof makeStdioRoute>>;

export const makeStdioRoute = Effect.fn("McpGateway.makeStdioRoute")(function* (
  server: StdioServer,
  connect: Connect,
  catalog: Catalog,
  session: string,
  forget: Effect.Effect<void>,
  startupMs = 30_000,
) {
  const events = yield* Queue.unbounded<Uint8Array, Cause.Done>();
  const progress = new Map<unknown, typeof events>();
  const encode = (message: object) =>
    new TextEncoder().encode(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
  let hello: Message | undefined;
  let subscription: Message | undefined;
  let live: ReturnType<typeof connectStdio> | undefined;
  let ready: Promise<typeof live> | undefined;
  let closed = false;
  const close = () => {
    closed = true;
    live?.close();
    Queue.endUnsafe(events);
  };
  const push = (event: Message) => {
    if (event.method === "notifications/subscriptions/acknowledged") return;
    if (catalog.stateless && event.method === "notifications/progress") {
      const queue = progress.get(event.params?.progressToken);
      if (queue) Queue.offerUnsafe(queue, encode(event));
    } else if (!catalog.stateless || subscription) Queue.offerUnsafe(events, encode(event));
  };
  // All concurrent requests share one bounded handshake. The caller owns the tool deadline.
  const start = (init: Message) => {
    let connection: ReturnType<Connect> | undefined;
    return Effect.tryPromise({
      try: async () => {
        connection = connect(push);
        live = connection;
        if (catalog.stateless) {
          if (!(await connection.ask(init)).result) throw new Error("MCP discovery failed");
          if (subscription) connection.send(subscription);
        } else await connection.initialize(init);
        return connection;
      },
      catch: () => "start" as const,
    }).pipe(
      Effect.timeout(startupMs),
      Effect.catch(() =>
        Effect.gen(function* () {
          connection?.close();
          if (!closed) yield* forget;
          return undefined;
        }),
      ),
    );
  };
  const headers = {
    "cache-control": "no-store, no-transform",
    ...(catalog.stateless ? {} : { "mcp-session-id": session }),
  };
  const streamEvents = (stream: Stream.Stream<Uint8Array>) =>
    HttpServerResponse.stream(stream, { headers, contentType: "text/event-stream" });
  const expired = HttpServerResponse.empty({ status: 404 });
  const handle = Effect.fn("McpGateway.stdioRequest")(function* (
    method: string,
    id: string | undefined,
    body: Uint8Array | undefined,
  ) {
    if (closed || (id !== undefined && id !== session)) return expired;
    if (method === "GET" && id === session) return streamEvents(Stream.fromQueue(events));
    if (method === "DELETE" && id === session) {
      close();
      return HttpServerResponse.empty({ status: 204 });
    }
    if (!body) return expired;
    const message = Option.getOrUndefined(parse(new TextDecoder().decode(body)));
    if (!message) return HttpServerResponse.empty({ status: 400 });
    const reply = (payload: object) =>
      HttpServerResponse.jsonUnsafe({ jsonrpc: "2.0", id: message.id, ...payload }, { headers });
    if (
      catalog.stateless
        ? message.method === "server/discover"
        : message.method === "initialize" && !hello
    ) {
      hello = message;
      return reply({ result: catalog.handshake });
    }
    if (message.method === "server/discover")
      return HttpServerResponse.jsonUnsafe({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32601, message: "Use initialize" },
      });
    if (!hello || (!catalog.stateless && id !== session)) return expired;
    // Replies to server requests and cancellation must get through even during initialization.
    if (!message.method || message.id === undefined) {
      if (message.method !== initialized.method) live?.send(message);
      return HttpServerResponse.empty({ status: 202 });
    }
    if (message.method === "ping") return reply({ result: {} });
    // Claude subscribes to list changes while idle. Attach its listener to stdio on first use.
    if (catalog.stateless && message.method === "subscriptions/listen") {
      subscription = message;
      live?.send(message);
      Queue.offerUnsafe(
        events,
        encode({
          jsonrpc: "2.0",
          method: "notifications/subscriptions/acknowledged",
          params: {
            notifications: message.params?.notifications,
            _meta: { "io.modelcontextprotocol/subscriptionId": message.id },
          },
        }),
      );
      return streamEvents(
        Stream.fromQueue(events).pipe(
          Stream.ensuring(
            Effect.sync(() => {
              if (subscription !== message) return;
              subscription = undefined;
              live?.send(cancelled(message.id));
            }),
          ),
        ),
      );
    }
    const page = catalog.pages[pageKey(message)];
    if ((!live || live.closed) && page) return reply(page);
    const init = hello;
    const failure = (messageText: string) => ({
      jsonrpc: "2.0",
      id: message.id,
      error: { code: -32000, message: messageText },
    });
    const result = Effect.gen(function* () {
      if (closed) return failure("MCP session ended.");
      if (!ready || live?.closed) {
        ready = Effect.runPromiseWith(yield* Effect.context<never>())(start(init));
      }
      const started = ready;
      const connection = yield* Effect.promise(() => started);
      if (!connection) {
        if (ready === started) ready = undefined;
        return failure(
          "MCP server failed to start or timed out during initialization. Retry to restart it.",
        );
      }
      return yield* Effect.tryPromise({
        try: (signal) => connection.ask(message, signal),
        catch: () => "call" as const,
      }).pipe(
        Effect.orElseSucceed(() =>
          failure("MCP server stopped during the call. The next call starts it again."),
        ),
      );
    });
    // Stateless clients have no GET stream. Send progress on the POST that asked for it.
    const meta = message.params?._meta;
    if (catalog.stateless && Predicate.isReadonlyObject(meta) && meta.progressToken !== undefined) {
      const stream = Stream.callback<Uint8Array>((queue) =>
        Effect.gen(function* () {
          progress.set(meta.progressToken, queue);
          yield* Effect.addFinalizer(() => Effect.sync(() => progress.delete(meta.progressToken)));
          Queue.offerUnsafe(queue, encode(yield* result));
          Queue.endUnsafe(queue);
        }),
      );
      return streamEvents(stream);
    }
    return HttpServerResponse.jsonUnsafe(yield* result, { headers });
  });
  return { ...server, handle, close };
});
