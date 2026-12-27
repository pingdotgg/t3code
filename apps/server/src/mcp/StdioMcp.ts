import type { McpStdioTransport } from "@t3tools/contracts/agentTools";
import { signalProcessGroup } from "@t3tools/provider-core/server/processGroup";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import type * as SpawnWorker from "../process/SpawnWorker.ts";
import type * as LaunchedChild from "../process/launchedChild.ts";
import { windowsKillJob, type WindowsKillJob } from "../process/windowsJob.ts";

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
const lists = new Map([
  ["tools/list", "tools"],
  ["prompts/list", "prompts"],
  ["resources/list", "resources"],
  ["resources/templates/list", "resourceTemplates"],
]);
export const Catalog = Schema.Struct({
  handshake: Schema.StructWithRest(Schema.Struct({ capabilities: fields }), [fields]),
  stateless: Schema.Boolean,
  pages: Schema.Record(Schema.String, fields),
  requestFingerprint: Schema.optionalKey(Schema.String),
});
const parseCatalog = Schema.decodeUnknownOption(Catalog);
type Catalog = typeof Catalog.Type;
const pageKey = (message: Message) => JSON.stringify([message.method, message.params?.cursor]);

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (Predicate.isReadonlyObject(value)) {
    const keys = Object.keys(value).toSorted();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function handshakeRequestFingerprint(message: Message): string {
  const params = Predicate.isReadonlyObject(message.params) ? message.params : {};
  return canonicalJson({
    protocolVersion: params.protocolVersion ?? null,
    capabilities: params.capabilities ?? null,
  });
}

function catalogMatchesHandshake(catalog: Catalog, message: Message): boolean {
  if (message.method !== "initialize") return true;
  if (catalog.requestFingerprint !== undefined) {
    return catalog.requestFingerprint === handshakeRequestFingerprint(message);
  }
  const requested = message.params?.protocolVersion;
  const cached = catalog.handshake.protocolVersion;
  if (typeof requested === "string" && typeof cached === "string") {
    return requested === cached;
  }
  return requested === undefined;
}

export function connectStdio(
  child: ReturnType<LaunchedChild.Spawn | typeof SpawnWorker.spawnPiped>,
  push: (message: Message) => void,
) {
  const pending = new Map<Message["id"], ReturnType<typeof Promise.withResolvers<Message>>>();
  let closed = false;
  let job: WindowsKillJob | undefined;
  if ("killsTree" in child) {
    child.once("spawn", () => {
      if (child.pid) job = windowsKillJob(child.pid);
      if (closed) job?.stop();
    });
  }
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
          if (name === "SIGKILL") {
            if (job) job.stop();
            else child.kill(name);
          }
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
  // Allow a buffered final reply to drain, but a helper may keep stdout open after a crash.
  child.once("exit", () => {
    if (!closed) Effect.runFork(Effect.delay(Effect.sync(close), "2 seconds"));
  });
  child.once("error", close).once("close", close);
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
    if (message.method === "notifications/cancelled") {
      const id = message.params?.requestId;
      if (typeof id === "number" || typeof id === "string") {
        pending.get(id)?.resolve({
          jsonrpc: "2.0",
          id,
          error: { code: -32800, message: "MCP request cancelled." },
        });
        pending.delete(id);
      }
    }
    if (!closed) child.stdin!.write(JSON.stringify(message) + "\n");
  };
  const ask = async (message: Message, signal?: AbortSignal) => {
    if (signal?.aborted || closed || pending.has(message.id))
      throw new Error("MCP request unavailable");
    const reply = Promise.withResolvers<Message>();
    pending.set(message.id, reply);
    send(message);
    signal?.addEventListener(
      "abort",
      () => {
        if (pending.get(message.id) === reply) send(cancelled(message.id));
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

type Connection = ReturnType<typeof connectStdio>;
export type Connect = (push: (message: Message) => void) => Connection | Promise<Connection>;

export interface StdioServer {
  name: string;
  transport: McpStdioTransport;
}

export class StdioRoutes extends Map<string, StdioRoute | SharedStdioRoute> {
  closeWhere(drop: (route: StdioRoute | SharedStdioRoute) => boolean) {
    for (const [id, route] of this) {
      if (!drop(route)) continue;
      route.close();
      this.delete(id);
    }
  }
}

function filters(capabilities: typeof fields.Type, requested: unknown) {
  const accepted: Record<string, unknown> = {};
  if (!Predicate.isReadonlyObject(requested)) return accepted;
  for (const name of ["tools", "resources", "prompts"]) {
    const feature = capabilities[name];
    const key = name + "ListChanged";
    if (!Predicate.isReadonlyObject(feature)) continue;
    if (feature.listChanged === true && requested[key] === true) accepted[key] = true;
    if (
      name === "resources" &&
      feature.subscribe === true &&
      Array.isArray(requested.resourceSubscriptions)
    )
      accepted.resourceSubscriptions = requested.resourceSubscriptions;
  }
  return accepted;
}

export type StdioRoute = Effect.Success<ReturnType<typeof makeStdioRoute>>;

export const makeStdioRoute = Effect.fn("McpGateway.makeStdioRoute")(function* <E>(
  server: StdioServer,
  connect: Connect,
  initial: Catalog | undefined,
  nextSession: () => string,
  forget: Effect.Effect<void>,
  startupMs = 30_000,
  save?: (catalog: Catalog, complete: boolean) => Effect.Effect<void, E>,
  refresh = true,
) {
  const expired = HttpServerResponse.empty({ status: 404 });
  let disposed = false;
  let latest = initial;
  const open = Effect.gen(function* () {
    let catalog = latest;
    const session = nextSession();
    const events = yield* Queue.dropping<Uint8Array, Cause.Done>(256);
    const notices = new Map<string, Uint8Array>();
    const listen = Stream.fromQueue(events).pipe(
      Stream.mapArray((batch) => {
        if (!notices.size) return batch;
        const messages = [...batch, ...notices.values()] as const;
        notices.clear();
        return messages;
      }),
    );
    const waiting = new Map<unknown, Message>();
    const progress = new Map<unknown, typeof events>();
    const encode = (message: object) =>
      new TextEncoder().encode(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
    let hello: Message | undefined;
    let attempted: "server/discover" | "initialize" | undefined;
    let dropped: Connection | undefined;
    let stateless = catalog?.stateless ?? false;
    let handshake: Message["result"];
    let lastHandshake: Message["result"] = catalog?.handshake;
    const pages: Record<string, unknown> = { ...catalog?.pages };
    // Partial updates must not extend the lifetime of the untouched lists.
    let unrefreshed = new Set(Object.keys(pages));
    // Publish a refresh only after every requested list has a replacement.
    // A change notification invalidates the previous request until Claude asks again.
    const pending = new Map<string, Message | undefined>();
    let calls = 0;
    let closed = false;
    const writes = yield* Semaphore.make(1);
    let learning = save;
    const offers = (method: string) => {
      const capabilities = handshake?.capabilities;
      return (
        Predicate.isReadonlyObject(capabilities) &&
        !!capabilities[method.slice(0, method.indexOf("/"))]
      );
    };
    const snapshot = Effect.gen(function* () {
      if (closed || pending.size || !learning) return;
      const requestFingerprint =
        hello?.method === "initialize" ? handshakeRequestFingerprint(hello) : undefined;
      const value = Option.getOrUndefined(
        parseCatalog({
          handshake,
          stateless,
          pages,
          ...(requestFingerprint !== undefined ? { requestFingerprint } : {}),
        }),
      );
      if (!value) return yield* forget;
      const complete = unrefreshed.size === 0;
      const saved = yield* Effect.isSuccess(learning(value, complete));
      if (saved && complete) unrefreshed = new Set(Object.keys(pages));
      if (saved && !closed && !pending.size) latest = value;
    });
    // Claude can request templates without requesting resources, or skip advertised lists.
    // Serialize the snapshots so a slow earlier write cannot replace a later one.
    const record = Effect.fn("McpGateway.recordPage")(
      (message: Message, reply: Pick<Message, "result" | "error">) => {
        const { method } = message;
        const key = method && lists.get(method);
        if (!learning || !handshake || !method || !key || closed) return Effect.void;
        // A change notice can arrive before an older request has finished.
        if (pending.get(method) !== message) return Effect.void;
        const { result, error } = reply;
        // Cursors are specific to the process that issued them.
        const paged = message.params?.cursor || result?.nextCursor;
        if (paged || (error ? error.code !== -32601 : !Array.isArray(result?.[key]))) {
          if (catalog && !paged) return Effect.void;
          latest = undefined;
          learning = undefined;
          return forget;
        }
        // With no tool to call, a later session could never trigger a refresh.
        if (method === "tools/list" && Array.isArray(result?.tools) && !result.tools.length) {
          latest = undefined;
          pending.set(method, undefined);
          return forget;
        }
        pending.delete(method);
        unrefreshed.delete(pageKey(message));
        pages[pageKey(message)] = error ? { error } : { result };
        return snapshot;
      },
      writes.withPermits(1),
    );
    let subscription: Message | undefined;
    let live: ReturnType<typeof connectStdio> | undefined;
    let ready: Promise<typeof live> | undefined;
    let listeners = 0;
    let listened = false;
    let rests = 0;
    const spawn = async (signal: AbortSignal) => {
      if (closed || disposed) throw new Error("MCP session ended");
      const seen = rests;
      const child = await connect(push);
      if (closed || disposed || signal.aborted || seen !== rests) child.close();
      return child;
    };
    const close = () => {
      closed = true;
      live?.close();
      Queue.endUnsafe(events);
    };
    const push = (event: Message) => {
      if (closed) return;
      const list =
        event.method?.startsWith("notifications/") && event.method.endsWith("/list_changed")
          ? event.method.slice("notifications/".length, -"_changed".length)
          : undefined;
      if (list && lists.has(list)) {
        latest = undefined;
        pending.set(list, undefined);
        if ((!stateless || subscription) && event.id === undefined) {
          const notice = encode(event);
          if (notices.has(list) || !Queue.offerUnsafe(events, notice)) notices.set(list, notice);
          return;
        }
      }
      if (stateless && event.method === "notifications/progress") {
        const queue = progress.get(event.params?.progressToken);
        if (queue) Queue.offerUnsafe(queue, encode(event));
        return;
      }
      if ((!stateless || subscription) && Queue.offerUnsafe(events, encode(event))) return;
      if (event.id !== undefined)
        live?.send({
          jsonrpc: "2.0",
          id: event.id,
          error: { code: -32000, message: "MCP client event stream unavailable." },
        });
    };
    // All concurrent requests share one bounded handshake. The caller owns the tool deadline.
    const start = (init: Message) => {
      let connection: Connection | undefined;
      const seen = rests;
      return Effect.tryPromise({
        try: async (signal) => {
          handshake = undefined;
          connection = await spawn(signal);
          live = connection;
          if (stateless) {
            const result = (await connection.ask(init)).result;
            if (!result) throw new Error("MCP discovery failed");
            handshake = result;
            lastHandshake = result;
            if (subscription) connection.send(subscription);
          } else handshake = await connection.initialize(init);
          return connection;
        },
        catch: () => "start" as const,
      }).pipe(
        Effect.timeout(startupMs),
        Effect.tap((child) =>
          Effect.gen(function* () {
            // A full refresh replaces only lists Claude still requests. Don't renew skipped pages.
            const refreshing = catalog && refresh && pending.size > 0;
            let removed = false;
            for (const method of lists.keys()) {
              if (offers(method) && (!refreshing || pending.has(method))) continue;
              pending.delete(method);
              const key = pageKey({ method });
              if (!Object.hasOwn(pages, key)) continue;
              unrefreshed.delete(key);
              delete pages[key];
              removed = true;
            }
            for (const [method, request] of pending) {
              if (!request) continue;
              calls++;
              yield* Effect.tryPromise({
                try: () => child.ask({ ...request, id: `refresh:${session}:${method}` }),
                catch: () => "refresh" as const,
              }).pipe(
                Effect.flatMap((response) => record(request, response)),
                Effect.ignore,
                Effect.ensuring(
                  Effect.sync(() => {
                    calls--;
                  }),
                ),
                Effect.forkDetach,
              );
            }
            if (removed && !pending.size) yield* writes.withPermits(1)(snapshot);
          }),
        ),
        Effect.catch(() =>
          Effect.gen(function* () {
            connection?.close();
            live = undefined;
            // Stopped on purpose, so the next call may try again.
            if (seen !== rests) {
              ready = undefined;
              return undefined;
            }
            learning = undefined;
            if (!closed) {
              latest = undefined;
              yield* forget;
            }
            return undefined;
          }),
        ),
      );
    };
    const headers = () => ({
      "cache-control": "no-store, no-transform",
      ...(stateless ? {} : { "mcp-session-id": session }),
    });
    const streamEvents = (stream: Stream.Stream<Uint8Array>) =>
      HttpServerResponse.stream(stream, { headers: headers(), contentType: "text/event-stream" });
    const attached = Stream.unwrap(
      Effect.sync(() => {
        listeners++;
        listened = true;
        return listen.pipe(
          Stream.ensuring(
            Effect.sync(() => {
              listeners--;
            }),
          ),
        );
      }),
    );
    const post = Effect.fn("McpGateway.stdioPost")(function* (
      id: string | undefined,
      message: Message,
    ) {
      const reply = (payload: object) =>
        HttpServerResponse.jsonUnsafe(
          { jsonrpc: "2.0", id: message.id, ...payload },
          { headers: headers() },
        );
      if (message.method === "server/discover" || message.method === "initialize") {
        const discover = message.method === "server/discover";
        if (catalog && !discover && !catalogMatchesHandshake(catalog, message)) {
          // Persisted handshake was negotiated for a different protocol version or capability set;
          // negotiate live without reusing or clobbering the incompatible cached catalog.
          catalog = undefined;
          lastHandshake = undefined;
          stateless = false;
          learning = undefined;
        }
        if (catalog || (discover && hello)) {
          if (discover !== stateless)
            return HttpServerResponse.jsonUnsafe({
              jsonrpc: "2.0",
              id: message.id,
              error: { code: -32601, message: "Unsupported handshake" },
            });
          hello = message;
          return reply({ result: lastHandshake });
        }
        // Claude retries HTTP connections in the background. Direct stdio tries discovery
        // once, then initialize (on the same child unless the probe exited).
        if (attempted && (discover || attempted === "initialize"))
          return HttpServerResponse.empty({ status: 502 });
        attempted = message.method;
        let attempt = live;
        const response = yield* Effect.tryPromise({
          try: async (signal) => {
            if (!attempt || attempt.closed) live = attempt = await spawn(signal);
            // Claude may reuse the cancelled probe's id for initialize on the same child.
            if (!discover) {
              const answer = await attempt.ask(message, signal);
              if (!answer.error || attempt !== dropped || signal.aborted) return answer;
              // The server read the dropped probe once it had started. If it speaks that newer
              // protocol, it refuses initialize on the same connection.
              attempt.close();
              live = attempt = await spawn(signal);
              return attempt.ask(message, signal);
            }
            const probe = await attempt.ask({ ...message, id: `probe:${session}` }, signal);
            return { ...probe, id: message.id };
          },
          catch: () => "start" as const,
        }).pipe(
          Effect.timeout(startupMs),
          Effect.onError((cause) =>
            Effect.sync(() => {
              // Claude cancels a slow discovery probe before falling back to initialize.
              if (discover && Cause.hasInterruptsOnly(cause)) {
                dropped = attempt;
                return;
              }
              if (attempt && !attempt.closed) attempted = "initialize";
              attempt?.close();
              if (live === attempt) live = undefined;
            }),
          ),
          Effect.orElseSucceed(() => undefined),
        );
        if (!response || closed || !live || live !== attempt) {
          return HttpServerResponse.empty({ status: 502 });
        }
        if (!response.result || (discover && !Array.isArray(response.result.supportedVersions))) {
          if (!discover) live.close();
          return HttpServerResponse.jsonUnsafe(response);
        }
        hello = message;
        stateless = discover;
        ready = Promise.resolve(live);
        handshake = response.result;
        lastHandshake = handshake;
        if (learning && !Array.from(lists.keys()).some(offers)) yield* snapshot;
        return reply(response);
      }
      if (!hello || (!stateless && id !== session)) return expired;
      // Replies to server requests and cancellation must get through even during initialization.
      if (!message.method || message.id === undefined) {
        if (
          message.method === "notifications/cancelled" &&
          waiting.delete(message.params?.requestId)
        )
          return HttpServerResponse.empty({ status: 202 });
        if (message.method !== initialized.method || !catalog) live?.send(message);
        return HttpServerResponse.empty({ status: 202 });
      }
      if (message.method === "ping") return reply({ result: {} });
      // Claude subscribes to list changes while idle. Attach its listener to stdio on first use.
      if (stateless && message.method === "subscriptions/listen") {
        subscription = message;
        if (live && !live.closed && handshake) live.send(message);
        else if (catalog)
          Queue.offerUnsafe(
            events,
            encode({
              jsonrpc: "2.0",
              method: "notifications/subscriptions/acknowledged",
              params: {
                notifications: filters(
                  catalog.handshake.capabilities,
                  message.params?.notifications,
                ),
                _meta: { "io.modelcontextprotocol/subscriptionId": message.id },
              },
            }),
          );
        return streamEvents(
          listen.pipe(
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
      const page = catalog ? latest?.pages[pageKey(message)] : undefined;
      if (page && (!live || live.closed)) {
        if (refresh && learning) pending.set(message.method, message);
        return reply(page);
      }
      const init = hello;
      const failure = (messageText: string) => ({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32000, message: messageText },
      });
      const result = Effect.gen(function* () {
        calls++;
        waiting.set(message.id, message);
        if (closed) return failure("MCP session ended.");
        // A connected server may exit between calls. A failed handshake stays failed until reconnect.
        if (!ready || (handshake && live?.closed)) {
          ready = Effect.runPromiseWith(yield* Effect.context<never>())(start(init));
        }
        const started = ready;
        const response = yield* Effect.tryPromise({
          try: async (signal) => {
            const connection = await started;
            // Check both HTTP disconnects and MCP cancellation immediately before dispatch.
            if (signal.aborted || closed || waiting.get(message.id) !== message)
              return failure("MCP request cancelled.");
            waiting.delete(message.id);
            if (!connection)
              return failure(
                "MCP server failed to start or timed out. Choose “Restart agent session” in the command palette or start a new thread.",
              );
            if (connection.closed)
              return failure(
                "MCP server stopped before dispatch. The next call starts a new process.",
              );
            if (message.method && lists.has(message.method)) pending.set(message.method, message);
            return connection.ask(message, signal);
          },
          catch: () => "call" as const,
        }).pipe(
          Effect.orElseSucceed(() =>
            failure("MCP server stopped during the call. The next call starts a new process."),
          ),
        );
        if (learning) yield* record(message, response);
        return response;
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            calls--;
            if (waiting.get(message.id) === message) waiting.delete(message.id);
          }),
        ),
      );
      // Stateless clients have no GET stream. Send progress on the POST that asked for it.
      const meta = message.params?._meta;
      if (stateless && Predicate.isReadonlyObject(meta) && meta.progressToken !== undefined) {
        const stream = Stream.callback<Uint8Array>((queue) =>
          Effect.gen(function* () {
            progress.set(meta.progressToken, queue);
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => progress.delete(meta.progressToken)),
            );
            Queue.offerUnsafe(queue, encode(yield* result));
            Queue.endUnsafe(queue);
          }),
        );
        return streamEvents(stream);
      }
      return HttpServerResponse.jsonUnsafe(yield* result, { headers: headers() });
    });
    return {
      session,
      post,
      close,
      initialized: () => !!hello,
      failed: () => ready !== undefined && live === undefined,
      busy: () => calls > 0,
      listening: () => listeners > 0,
      listened: () => listened,
      /** Stops the process. The next call starts another, as after one that exited. */
      rest: () => {
        rests++;
        live?.close();
      },
      listen: () => streamEvents(attached),
    };
  });
  let current = yield* open;
  const reset = Effect.gen(function* () {
    current.close();
    current = yield* open;
  });
  const handle = Effect.fn("McpGateway.stdioRequest")(function* (
    method: string,
    id: string | undefined,
    body: Uint8Array | undefined,
  ) {
    if (disposed || (id !== undefined && id !== current.session)) return expired;
    if (method === "GET" && id === current.session && current.initialized())
      return current.listen();
    if (method === "DELETE" && id === current.session) {
      yield* reset;
      return HttpServerResponse.empty({ status: 204 });
    }
    if (!body) return expired;
    const message = Option.getOrUndefined(parse(new TextDecoder().decode(body)));
    if (!message) return HttpServerResponse.empty({ status: 400 });
    if (
      (message.method === "initialize" ||
        (message.method === "server/discover" && !current.busy())) &&
      current.initialized()
    ) {
      yield* reset;
    }
    return yield* current.post(id, message);
  });
  return {
    ...server,
    shared: false,
    handle,
    failed: () => current.failed(),
    busy: () => current.busy(),
    listening: () => current.listening(),
    listened: () => current.listened(),
    rest: () => current.rest(),
    reset,
    // Explicit reconnects must discover changes even when the previous list is fresh.
    reconnect: Effect.gen(function* () {
      latest = undefined;
      yield* reset;
      yield* forget;
    }),
    close: () => {
      disposed = true;
      current.close();
    },
  };
});

export type SharedStdioRoute = Effect.Success<ReturnType<typeof makeSharedStdioRoute>>;

const CLIENT_CHECK = "30 seconds";
/** Ten minutes. */
const CLIENT_IDLE_CHECKS = 20;

/**
 * One address several clients connect to, each with a route of its own: an agent's
 * subagents, or a client it makes for every turn. Claude has one client, which `makeStdioRoute`
 * serves alone.
 */
export const makeSharedStdioRoute = Effect.fn("McpGateway.makeSharedStdioRoute")(function* (
  server: StdioServer,
  open: Effect.Effect<StdioRoute>,
) {
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  const expired = HttpServerResponse.empty({ status: 404 });
  const clients = new Map<string, { readonly route: StdioRoute; uses: number }>();
  let disposed = false;
  let newest: string | undefined;
  // Without a saved list the first request starts the server, before its client has a session.
  const opening = new Set<StdioRoute>();
  let stops = 0;
  const stopOpening = () => {
    stops++;
    for (const route of opening) route.close();
  };
  // Clients keep their sessions: many never open another after losing one.
  const rest = Effect.sync(() => {
    stopOpening();
    for (const { route } of clients.values()) route.rest();
  });
  // Many clients disconnect without ending their session, so a server would outlive the turn that
  // used it. One that never listened may only be quiet, so its server waits longer, and for a newer
  // client.
  const restWhenAbandoned = Effect.fn("McpGateway.restWhenAbandoned")(function* (id: string) {
    let idle = 0;
    for (let client = clients.get(id); client; client = clients.get(id)) {
      const { route, uses } = client;
      yield* Effect.sleep(CLIENT_CHECK);
      idle = uses !== client.uses || route.busy() || route.listening() ? 0 : idle + 1;
      // Two checks, so a client that is only reconnecting its stream keeps its server.
      if (idle > 1 && (route.listened() || (idle >= CLIENT_IDLE_CHECKS && newest !== id)))
        route.rest();
    }
  });
  const handle = Effect.fn("McpGateway.sharedStdioRequest")(function* (
    method: string,
    id: string | undefined,
    body: Uint8Array | undefined,
  ) {
    if (disposed) return expired;
    if (id !== undefined) {
      const client = clients.get(id);
      if (!client) return expired;
      client.uses++;
      if (method !== "DELETE") return yield* client.route.handle(method, id, body);
      clients.delete(id);
      client.route.close();
      return HttpServerResponse.empty({ status: 204 });
    }
    const message = body && Option.getOrUndefined(parse(new TextDecoder().decode(body)));
    if (!message) return HttpServerResponse.empty({ status: 400 });
    // Without a session id nothing tells two clients apart. A refused probe falls back to one.
    if (message.method === "server/discover")
      return HttpServerResponse.jsonUnsafe({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32601, message: "Unsupported handshake" },
      });
    if (message.method !== "initialize") return expired;
    const seen = stops;
    const route = yield* open;
    if (seen !== stops) {
      route.close();
      return expired;
    }
    opening.add(route);
    const response = yield* route.handle(method, undefined, body).pipe(
      Effect.onInterrupt(() => Effect.sync(route.close)),
      Effect.ensuring(Effect.sync(() => opening.delete(route))),
    );
    const session = response.headers["mcp-session-id"];
    if (disposed || session === undefined) {
      route.close();
      return disposed ? expired : response;
    }
    clients.set(session, { route, uses: 0 });
    newest = session;
    runFork(restWhenAbandoned(session));
    return response;
  });
  return {
    ...server,
    shared: true,
    handle,
    failed: () => Array.from(clients.values()).some(({ route }) => route.failed()),
    reset: rest,
    reconnect: rest,
    close: () => {
      disposed = true;
      stopOpening();
      for (const { route } of clients.values()) route.close();
      clients.clear();
    },
  };
});
