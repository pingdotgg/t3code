import { AuthStandardClientScopes, type AuthEnvironmentScope } from "@t3tools/contracts/auth";
import { ClientActivityReportInput } from "@t3tools/contracts/background";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_PROTOCOL_VERSION,
  type ExecutionEnvironmentDescriptor,
} from "@t3tools/contracts/environment";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import {
  ServerConfig,
  ServerConfigStreamEvent,
  type ServerConfig as ServerConfigType,
  type ServerConfigStreamEvent as ServerConfigStreamEventType,
} from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

export class FakeHostNetworkError extends Schema.TaggedError<FakeHostNetworkError>()(
  "FakeHostNetworkError",
  {
    message: Schema.String,
  },
) {}

export type SocketEventType = "open" | "message" | "close" | "error";

export interface FakeSocketEvent {
  readonly code?: number;
  readonly data?: unknown;
  readonly reason?: string;
  readonly type: SocketEventType;
}

type SocketListener = (event: FakeSocketEvent) => void;

const RpcRequest = Schema.TaggedStruct("Request", {
  id: Schema.Union([Schema.String, Schema.Number]),
  payload: Schema.Unknown,
  tag: Schema.String,
  traceId: Schema.optionalKey(Schema.String),
  spanId: Schema.optionalKey(Schema.String),
  sampled: Schema.optionalKey(Schema.Boolean),
});
export type FakeRpcRequestFrame = typeof RpcRequest.Type;

const RpcAck = Schema.TaggedStruct("Ack", {
  requestId: Schema.Union([Schema.String, Schema.Number]),
});
export type FakeRpcAckFrame = typeof RpcAck.Type;

const RpcInterrupt = Schema.TaggedStruct("Interrupt", {
  requestId: Schema.Union([Schema.String, Schema.Number]),
});

const RpcPing = Schema.TaggedStruct("Ping", {});

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const encodeJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const encodeServerConfig = Schema.encodeSync(ServerConfig);
const encodeServerConfigStreamEvent = Schema.encodeSync(ServerConfigStreamEvent);
const encodeDefect = Schema.encodeSync(Schema.Defect());
const decodeActivityReport = Schema.decodeUnknownSync(
  Schema.toCodecJson(ClientActivityReportInput),
);
const isRpcRequest = Schema.is(RpcRequest);
const isRpcAck = Schema.is(RpcAck);
const isRpcInterrupt = Schema.is(RpcInterrupt);
const isRpcPing = Schema.is(RpcPing);
const isLimitSourcesOptIn = Schema.is(Schema.Struct({ usageLimitSources: Schema.Literal(true) }));

export class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readyState = FakeWebSocket.CONNECTING;
  readonly sent: Array<string> = [];
  readonly url: string;
  readonly headers: Readonly<Record<string, string>> | undefined;
  readonly origin: string;
  readonly sentChanges: Queue.Queue<void>;
  private readonly listeners = new Map<SocketEventType, Set<SocketListener>>();
  private readonly onClientSend: (socket: FakeWebSocket, data: string) => void;
  private readonly onClientClose: (socket: FakeWebSocket, code: number, reason: string) => void;

  constructor(options: {
    readonly url: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly sentChanges: Queue.Queue<void>;
    readonly onClientSend: (socket: FakeWebSocket, data: string) => void;
    readonly onClientClose: (socket: FakeWebSocket, code: number, reason: string) => void;
  }) {
    this.url = options.url;
    this.headers = options.headers;
    this.origin = new URL(options.url).origin;
    this.sentChanges = options.sentChanges;
    this.onClientSend = options.onClientSend;
    this.onClientClose = options.onClientClose;
  }

  addEventListener(type: SocketEventType, listener: SocketListener) {
    const listeners = this.listeners.get(type) ?? new Set<SocketListener>();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type: SocketEventType, listener: SocketListener) {
    this.listeners.get(type)?.delete(listener);
  }

  send(data: string) {
    this.sent.push(data);
    Queue.offerUnsafe(this.sentChanges, undefined);
    this.onClientSend(this, data);
  }

  close(code = 1000, reason = "") {
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.readyState = FakeWebSocket.CLOSED;
    this.onClientClose(this, code, reason);
    this.emit("close", { code, reason, type: "close" });
  }

  open() {
    if (this.readyState !== FakeWebSocket.CONNECTING) return;
    this.readyState = FakeWebSocket.OPEN;
    this.emit("open", { type: "open" });
  }

  failHandshake(code = 1006, reason = "handshake failed") {
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.emit("error", { type: "error" });
    this.readyState = FakeWebSocket.CLOSED;
    this.emit("close", { code, reason, type: "close" });
  }

  serverClose(code = 1012, reason = "") {
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.readyState = FakeWebSocket.CLOSED;
    this.emit("close", { code, reason, type: "close" });
  }

  serverMessage(data: string) {
    if (this.readyState !== FakeWebSocket.OPEN) return;
    this.emit("message", { data, type: "message" });
  }

  sendJson(frame: unknown) {
    this.serverMessage(encodeJson(frame));
  }

  sendChunk(requestId: string | number, values: ReadonlyArray<unknown>) {
    this.sendJson({ _tag: "Chunk", requestId, values });
  }

  sendExitSuccess(requestId: string | number, value: unknown = null) {
    this.sendJson({ _tag: "Exit", requestId, exit: { _tag: "Success", value } });
  }

  sendExitFailure(requestId: string | number, cause: unknown) {
    this.sendJson({ _tag: "Exit", requestId, exit: { _tag: "Failure", cause } });
  }

  sendExitFail(requestId: string | number, error: unknown) {
    this.sendExitFailure(requestId, [{ _tag: "Fail", error }]);
  }

  sendExitDie(requestId: string | number, defect: unknown) {
    this.sendExitFailure(requestId, [{ _tag: "Die", defect: encodeDefect(defect) }]);
  }

  sendExitInterrupt(requestId: string | number) {
    this.sendExitFailure(requestId, [{ _tag: "Interrupt", fiberId: 1 }]);
  }

  sendPong() {
    this.sendJson({ _tag: "Pong" });
  }

  decodedSent(): ReadonlyArray<unknown> {
    return this.sent.map((frame) => decodeJson(frame));
  }

  sentRequests(tag?: string): ReadonlyArray<FakeRpcRequestFrame> {
    return this.decodedSent()
      .filter(isRpcRequest)
      .filter((req) => tag === undefined || req.tag === tag);
  }

  sentAcks(requestId?: string | number): ReadonlyArray<FakeRpcAckFrame> {
    return this.decodedSent()
      .filter(isRpcAck)
      .filter((ack) => requestId === undefined || String(ack.requestId) === String(requestId));
  }

  sentPings(): number {
    return this.decodedSent().filter(isRpcPing).length;
  }

  sentInterrupts(requestId?: string | number): number {
    return this.decodedSent()
      .filter(isRpcInterrupt)
      .filter((frame) => requestId === undefined || String(frame.requestId) === String(requestId))
      .length;
  }

  private emit(type: SocketEventType, event: FakeSocketEvent) {
    for (const listener of Array.from(this.listeners.get(type) ?? [])) {
      listener(event);
    }
  }
}

export interface RecordedHostHttpRequest {
  readonly cache: RequestInit["cache"];
  readonly method: string;
  readonly url: string;
  readonly pathname: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string | null;
  /** The body as sent, for binary payloads that `body`'s text decoding would garble. */
  readonly bytes: Uint8Array | null;
  readonly aborted: boolean;
}

export type HostHttpHandler = (request: {
  readonly url: URL;
  readonly method: string;
  readonly headers: Headers;
  readonly body: string | null;
  readonly bytes: Uint8Array | null;
  readonly signal: AbortSignal | undefined;
}) => Effect.Effect<Response, FakeHostNetworkError>;

export type HostRpcHandler = (ctx: {
  readonly socket: FakeWebSocket;
  readonly request: FakeRpcRequestFrame;
  /** Completes when the client sends an `Interrupt` frame for this request or closes the socket. */
  readonly interrupted: Deferred.Deferred<void>;
}) => Effect.Effect<void>;

export interface HostEndpointBehavior {
  /** Silent HTTP: requests hang until aborted by client timeout. */
  httpSilent: boolean;
  /** Artificial HTTP latency applied to every request to this origin. */
  httpDelay: Duration.Input | null;
  /** Reject HTTP requests with a network/DNS error (`TypeError: Failed to fetch`). */
  httpNetworkError: boolean;
  /** Artificial HTTP error status (e.g. 503) for `/.well-known/t3/environment`. */
  descriptorStatus: number | null;
  /** Override descriptor returned by this origin (e.g. wrong machine on a LAN IP). */
  descriptorOverride: ExecutionEnvironmentDescriptor | null;
  /** Fail WebSocket open immediately with a close/error before entering OPEN. */
  failSocketOpen: boolean;
  /**
   * What becomes of sockets that authenticate with upgrade headers, such as behind a proxy that
   * drops them: the handshake fails or is never answered, or the socket opens and then closes or
   * stays silent.
   */
  headerSockets: "ok" | "refused" | "ignored" | "closed" | "silent";
  /** Hold WebSocket open silently (never fires `open`). */
  socketOpenSilent: boolean;
  /** Delay before firing `open` on new sockets. */
  socketOpenDelay: Duration.Input | null;
  /** Half-open silent socket: accepts writes, sends no replies or pongs, does not close. */
  socketSilent: boolean;
  /** Suppress Pong replies to client Ping frames without silencing other traffic. */
  suppressPong: boolean;
  /** Count of aborted HTTP requests on this origin. */
  abortedHttpCount: number;
}

const defaultEndpointBehavior = (): HostEndpointBehavior => ({
  httpSilent: false,
  httpDelay: null,
  httpNetworkError: false,
  descriptorStatus: null,
  descriptorOverride: null,
  failSocketOpen: false,
  headerSockets: "ok",
  socketOpenSilent: false,
  socketOpenDelay: null,
  socketSilent: false,
  suppressPong: false,
  abortedHttpCount: 0,
});

/** A handler that died while answering `request`. */
export interface FakeHostFault {
  readonly request: string;
  readonly defect: string;
}

export interface FakeHostOptions {
  readonly environmentId: EnvironmentId;
  readonly label?: string;
  readonly httpBaseUrl: string;
  readonly wsBaseUrl?: string;
  /** Additional HTTP/WS origins routed to this same host (e.g. LAN, tailnet, tunnel). */
  readonly aliasOrigins?: ReadonlyArray<string>;
  readonly serverVersion?: string;
  readonly orchestrationProtocolVersion?: number;
  readonly alwaysOn?: boolean;
  readonly capabilities?: ExecutionEnvironmentDescriptor["capabilities"];
  readonly serverConfig?: Partial<ServerConfigType>;
  /** Accepted bearer / pairing tokens. When undefined, any non-empty bearer token is accepted. */
  readonly acceptedBearerTokens?: ReadonlyArray<string>;
  /** Accepted pairing tokens -> issued scopes & credential mode. */
  readonly pairingTokens?: Readonly<
    Record<string, { readonly scopes?: ReadonlyArray<AuthEnvironmentScope> }>
  >;
  readonly defaultScopes?: ReadonlyArray<AuthEnvironmentScope>;
  readonly dpopEnabled?: boolean;
}

export interface FakeSessionOverride {
  readonly authenticated: boolean;
  readonly scopes?: ReadonlyArray<AuthEnvironmentScope>;
  readonly permissions?: ReadonlyArray<string> | undefined;
  readonly role?: string;
  readonly sessionMethod?: string;
}

export interface FakeHost {
  readonly environmentId: EnvironmentId;
  readonly httpBaseUrl: string;
  readonly wsBaseUrl: string;
  readonly origins: ReadonlySet<string>;
  readonly httpRequests: Array<RecordedHostHttpRequest>;
  readonly sockets: Array<FakeWebSocket>;
  readonly activityReports: Array<ClientActivityReportInput>;
  readonly revokedPairingLinks: Array<string>;
  /** Requests no handler answered, in arrival order; a test reads them to find a missing answer. */
  readonly unansweredRequests: Array<FakeRpcRequestFrame>;
  /** HTTP requests no route or handler served; they got a 404. */
  readonly unhandledHttpRequests: Array<{
    readonly method: string;
    readonly pathname: string;
    readonly search: string;
    readonly body: string | null;
  }>;
  /**
   * Handlers that died instead of answering, in arrival order. The request was answered as a
   * crashed server answers it (a defect, or a 500) so the client does not wait forever.
   */
  readonly faults: Array<FakeHostFault>;
  descriptor: ExecutionEnvironmentDescriptor;
  serverConfig: ServerConfigType;
  readonly endpointBehavior: (origin?: string) => HostEndpointBehavior;
  /** Override an HTTP pathname (or return undefined to fall through to default behavior). */
  setHttpHandler: (pathname: string, handler: HostHttpHandler | undefined) => void;
  /** Override HTTP pathnames matching a predicate (checked after exact pathname handlers). */
  setHttpPatternHandler: (
    name: string,
    match: (pathname: string) => boolean,
    handler: HostHttpHandler | undefined,
  ) => void;
  /** Hold the initial `subscribeServerConfig` snapshot until `gate` resolves (pass null to clear). */
  setDeferInitialConfig: (gate: Deferred.Deferred<void> | null) => void;
  /** Override a WS RPC method handler (unary or stream). */
  setRpcHandler: (tag: string, handler: HostRpcHandler | undefined) => void;
  /** Configure `server.probe` latency/silence/failure. */
  setProbeBehavior: (
    behavior:
      | { readonly mode: "ok"; readonly delay?: Duration.Input }
      | { readonly mode: "silent" }
      | { readonly mode: "fail"; readonly message?: string },
  ) => void;
  /** Configure `/api/auth/websocket-ticket/rpc` (and `/api/auth/websocket-ticket`) fault. */
  setWebSocketTicketFault: (
    fault:
      | null
      | { readonly status: 503; readonly once?: boolean }
      | { readonly status: "slow"; readonly delay: Duration.Input }
      | {
          readonly status: 401;
          readonly reason?: string;
          readonly dpopFailureReason?: string;
          readonly credentialFailureReason?: string;
          readonly traceId?: string;
          readonly once?: boolean;
        },
  ) => void;
  /** Configure `/oauth/token` fault or pause gate. */
  setTokenExchangeBehavior: (
    behavior:
      | null
      | {
          readonly status: 401 | 400;
          readonly code?: string;
          readonly reason?: string;
          readonly traceId?: string;
          readonly once?: boolean;
        }
      | { readonly networkError: true; readonly once?: boolean }
      | { readonly gate: Deferred.Deferred<void>; readonly requests: Queue.Queue<number> },
  ) => void;
  /** Set accepted bearer tokens (replaces current set; pass null to accept any). */
  setAcceptedBearerTokens: (tokens: ReadonlyArray<string> | null) => void;
  /** Configure granted scopes for issued access tokens & `/api/auth/session`. */
  setGrantedScopes: (scopes: ReadonlyArray<AuthEnvironmentScope>) => void;
  /** Override `/api/auth/session` payload (pass null to restore default authenticated session). */
  setSessionOverride: (override: FakeSessionOverride | null) => void;
  /** Push a live `ServerConfigStreamEvent` to all open `subscribeServerConfig` streams on this host. */
  pushServerConfig: (event: ServerConfigStreamEventType) => void;
  /** Drop all currently open sockets (or only sockets on `origin`). */
  dropSockets: (options?: {
    readonly origin?: string;
    readonly code?: number;
    readonly reason?: string;
  }) => void;
  /** Handle an incoming HTTP fetch for one of this host's origins. */
  handleFetch: (url: URL, init: RequestInit) => Promise<Response>;
  /** Open a `FakeWebSocket` to this host (called by the routed `WebSocketConstructor`). */
  openSocket: (url: string, headers?: Readonly<Record<string, string>>) => FakeWebSocket;
  /** Wait for at least `count` sockets to have been created on this host. */
  awaitSocket: (index?: number) => Effect.Effect<FakeWebSocket>;
}

const readFetchBytes = (body: BodyInit | null | undefined): Uint8Array | null => {
  if (body === null || body === undefined) return null;
  if (typeof body === "string") return new TextEncoder().encode(body);
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  return null;
};

const readFetchBody = (body: BodyInit | null | undefined): string | null => {
  if (body === null || body === undefined) return null;
  if (typeof body === "string") return body;
  if (body instanceof URLSearchParams) return body.toString();
  if (body instanceof Uint8Array) return new TextDecoder().decode(body);
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(body));
  return null;
};

const normalizeOrigin = (url: string): string => {
  const parsed = new URL(url);
  if (parsed.protocol === "ws:") parsed.protocol = "http:";
  if (parsed.protocol === "wss:") parsed.protocol = "https:";
  return parsed.origin;
};

export const makeDefaultServerConfig = (
  descriptor: ExecutionEnvironmentDescriptor,
  overrides: Partial<ServerConfigType> = {},
): ServerConfigType => ({
  environment: descriptor,
  auth: {
    policy: "loopback-browser",
    bootstrapMethods: ["one-time-token"],
    sessionMethods: ["browser-session-cookie", "bearer-access-token"],
    sessionCookieName: "t3_session",
  },
  cwd: "/tmp/workspace",
  keybindingsConfigPath: "/tmp/workspace/keybindings.json",
  keybindings: [],
  issues: [],
  providers: [],
  availableEditors: [],
  observability: {
    logsDirectoryPath: "/tmp/logs",
    localTracingEnabled: false,
    otlpTracesEnabled: false,
    otlpMetricsEnabled: false,
    otlpLogsEnabled: false,
  },
  settings: DEFAULT_SERVER_SETTINGS,
  ...overrides,
});

const runAbortable = <A>(
  services: Context.Context<never>,
  scope: Scope.Scope,
  effect: Effect.Effect<A, FakeHostNetworkError>,
  signal: AbortSignal | undefined,
  onAbort: () => void,
): Promise<A> =>
  new Promise<A>((resolve, reject) => {
    if (signal?.aborted) {
      onAbort();
      reject(new DOMException("The operation was aborted.", "AbortError"));
      return;
    }
    let settled = false;
    let innerFiberRef: Fiber.Fiber<A, FakeHostNetworkError> | undefined;
    const fiber = Effect.runForkWith(services)(effect.pipe(Effect.forkIn(scope)));
    const handleAbort = () => {
      if (settled) return;
      settled = true;
      onAbort();
      Effect.runForkWith(services)(
        innerFiberRef !== undefined ? Fiber.interrupt(innerFiberRef) : Fiber.interrupt(fiber),
      );
      reject(new DOMException("The operation was aborted.", "AbortError"));
    };
    signal?.addEventListener("abort", handleAbort, { once: true });
    fiber.addObserver((outerExit) => {
      if (outerExit._tag === "Failure") {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", handleAbort);
        reject(new Error("Host handler fiber failed to start"));
        return;
      }
      const innerFiber = outerExit.value;
      innerFiberRef = innerFiber;
      if (settled) {
        Effect.runForkWith(services)(Fiber.interrupt(innerFiber));
        return;
      }
      innerFiber.addObserver((exit) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", handleAbort);
        if (exit._tag === "Success") {
          resolve(exit.value);
        } else {
          const squashed = exit.cause.reasons[0];
          if (squashed && squashed._tag === "Fail") {
            reject(new TypeError(squashed.error.message));
          } else {
            reject(new Error("Host request interrupted or failed"));
          }
        }
      });
    });
  });

export const makeFakeHost = Effect.fn("ClientTestkit.makeFakeHost")(function* (
  options: FakeHostOptions,
) {
  const services = yield* Effect.context<never>();
  const scope = yield* Effect.scope;
  const httpUrl = new URL(options.httpBaseUrl);
  const wsBaseUrl =
    options.wsBaseUrl ?? `${httpUrl.protocol === "https:" ? "wss:" : "ws:"}//${httpUrl.host}`;

  const origins = new Set<string>([
    normalizeOrigin(options.httpBaseUrl),
    normalizeOrigin(wsBaseUrl),
    ...(options.aliasOrigins ?? []).map(normalizeOrigin),
  ]);
  const behaviors = new Map<string, HostEndpointBehavior>();
  for (const origin of origins) {
    behaviors.set(origin, defaultEndpointBehavior());
  }
  const getBehavior = (origin?: string): HostEndpointBehavior => {
    const key =
      origin === undefined ? normalizeOrigin(options.httpBaseUrl) : normalizeOrigin(origin);
    let existing = behaviors.get(key);
    if (existing === undefined) {
      existing = defaultEndpointBehavior();
      behaviors.set(key, existing);
      origins.add(key);
    }
    return existing;
  };

  let descriptor: ExecutionEnvironmentDescriptor = {
    environmentId: options.environmentId,
    label: options.label ?? `Host ${options.environmentId}`,
    platform: { os: "darwin", arch: "arm64" },
    serverVersion: options.serverVersion ?? "0.0.0-test",
    orchestrationProtocolVersion:
      options.orchestrationProtocolVersion ?? ORCHESTRATION_PROTOCOL_VERSION,
    ...(options.alwaysOn === undefined ? {} : { alwaysOn: options.alwaysOn }),
    capabilities: {
      repositoryIdentity: true,
      connectionProbe: true,
      ...(options.dpopEnabled === true ? { accessTokenRenewal: true } : {}),
      ...options.capabilities,
    },
  };
  let serverConfig = makeDefaultServerConfig(descriptor, options.serverConfig);

  const httpRequests: Array<RecordedHostHttpRequest> = [];
  const sockets: Array<FakeWebSocket> = [];
  const socketChanges = yield* Queue.unbounded<void>();
  const activityReports: Array<ClientActivityReportInput> = [];
  const revokedPairingLinks: Array<string> = [];
  const unansweredRequests: Array<FakeRpcRequestFrame> = [];
  const unhandledHttpRequests: FakeHost["unhandledHttpRequests"] = [];
  const faults: Array<FakeHostFault> = [];
  const customHttpHandlers = new Map<string, HostHttpHandler>();
  const customHttpPatternHandlers = new Map<
    string,
    { readonly match: (pathname: string) => boolean; readonly handler: HostHttpHandler }
  >();
  const customRpcHandlers = new Map<string, HostRpcHandler>();
  const activeConfigStreams = new Map<FakeWebSocket, Set<string | number>>();
  // As the server: usage-limit sources never ride the snapshot; an opted-in subscriber gets them
  // as the event that follows it.
  const sendConfigSnapshot = (socket: FakeWebSocket, id: string | number, payload: unknown) => {
    const { usageLimitSources: sources, ...config } = serverConfig;
    socket.sendChunk(id, [
      { version: 1, type: "snapshot", config: encodeServerConfig(config) },
      ...(sources !== undefined && isLimitSourcesOptIn(payload)
        ? [
            encodeServerConfigStreamEvent({
              version: 1,
              type: "usageLimitSourcesUpdated",
              payload: { sources },
            }),
          ]
        : []),
    ]);
  };
  const activeRpcRequests = new Map<
    FakeWebSocket,
    Map<
      string,
      {
        readonly interrupted: Deferred.Deferred<void>;
        readonly interruptFiber: () => void;
      }
    >
  >();
  let deferInitialConfigGate: Deferred.Deferred<void> | null = null;

  let acceptedBearerTokens: Set<string> | null =
    options.acceptedBearerTokens === undefined ? null : new Set(options.acceptedBearerTokens);
  let grantedScopes: ReadonlyArray<AuthEnvironmentScope> =
    options.defaultScopes ?? AuthStandardClientScopes;
  let sessionOverride: FakeSessionOverride | null = null;
  let tokenCounter = 0;
  let ticketCounter = 0;
  let pairingLinkCounter = 0;
  const issuedAccessTokens = new Map<
    string,
    { readonly scopes: ReadonlyArray<AuthEnvironmentScope>; readonly tokenType: "DPoP" | "Bearer" }
  >();

  let probeBehavior:
    | { readonly mode: "ok"; readonly delay?: Duration.Input }
    | { readonly mode: "silent" }
    | { readonly mode: "fail"; readonly message?: string } = { mode: "ok" };

  let wsTicketFault: Parameters<FakeHost["setWebSocketTicketFault"]>[0] = null;

  let tokenExchangeBehavior: Parameters<FakeHost["setTokenExchangeBehavior"]>[0] = null;

  const parseBearerOrDpopToken = (headers: Headers): string | null => {
    const auth = headers.get("authorization");
    if (auth === null) return null;
    const match = /^(?:Bearer|DPoP)\s+(.+)$/iu.exec(auth.trim());
    return match?.[1]?.trim() ?? null;
  };

  const defaultHttpEffect = (
    url: URL,
    method: string,
    headers: Headers,
    body: string | null,
    bytes: Uint8Array | null,
    behavior: HostEndpointBehavior,
  ): Effect.Effect<Response, FakeHostNetworkError> =>
    Effect.gen(function* () {
      if (behavior.httpSilent) {
        return yield* Effect.never;
      }
      if (behavior.httpDelay !== null) {
        yield* Effect.sleep(behavior.httpDelay);
      }
      if (behavior.httpNetworkError) {
        return yield* new FakeHostNetworkError({ message: "Failed to fetch" });
      }

      const custom =
        customHttpHandlers.get(url.pathname) ??
        [...customHttpPatternHandlers.values()].find((entry) => entry.match(url.pathname))?.handler;
      if (custom !== undefined) {
        // Suspended, so a handler that throws while building its reply is recorded too.
        return yield* Effect.suspend(() =>
          custom({ url, method, headers, body, bytes, signal: undefined }),
        ).pipe(
          Effect.catchCause((cause) => {
            if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
            faults.push({
              request: `HTTP ${method} ${url.pathname}${url.search}`,
              defect: Cause.pretty(cause),
            });
            return Effect.succeed(
              new Response(`the fake handler for ${url.pathname} died`, { status: 500 }),
            );
          }),
        );
      }

      if (url.pathname === "/.well-known/t3/environment") {
        if (behavior.descriptorStatus !== null) {
          return new Response("service unavailable", { status: behavior.descriptorStatus });
        }
        return Response.json(behavior.descriptorOverride ?? descriptor);
      }

      if (url.pathname === "/oauth/token") {
        if (tokenExchangeBehavior !== null) {
          const current = tokenExchangeBehavior;
          if ("gate" in current) {
            yield* Queue.offer(current.requests, 1);
            yield* Deferred.await(current.gate);
          } else if ("networkError" in current) {
            if (current.once) tokenExchangeBehavior = null;
            return yield* new FakeHostNetworkError({ message: "Failed to fetch" });
          } else {
            if (current.once) tokenExchangeBehavior = null;
            return Response.json(
              {
                _tag:
                  current.status === 401
                    ? "EnvironmentAuthInvalidError"
                    : "EnvironmentRequestInvalidError",
                code: current.code ?? (current.status === 401 ? "auth_invalid" : "invalid_request"),
                reason: current.reason ?? "invalid_credential",
                traceId: current.traceId ?? "trace-oauth-error",
              },
              { status: current.status },
            );
          }
        }
        const form = new URLSearchParams(body ?? "");
        const subjectToken = form.get("subject_token") ?? "";
        const dpopHeader = headers.get("dpop");
        const pairingConfig = options.pairingTokens?.[subjectToken];
        const scopes = pairingConfig?.scopes ?? grantedScopes;
        const tokenType: "DPoP" | "Bearer" = dpopHeader !== null ? "DPoP" : "Bearer";
        const issuedToken = `access-${++tokenCounter}-${options.environmentId}`;
        issuedAccessTokens.set(issuedToken, { scopes, tokenType });
        return Response.json({
          access_token: issuedToken,
          issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
          token_type: tokenType,
          expires_in: 3_600,
          scope: scopes.join(" "),
        });
      }

      if (
        url.pathname === "/api/auth/websocket-ticket/rpc" ||
        url.pathname === "/api/auth/websocket-ticket"
      ) {
        if (wsTicketFault?.status === "slow") {
          yield* Effect.sleep(wsTicketFault.delay);
        } else if (wsTicketFault !== null) {
          const fault = wsTicketFault;
          if (fault.once) wsTicketFault = null;
          if (fault.status === 503) {
            return new Response("unavailable", { status: 503 });
          }
          return Response.json(
            {
              _tag: "EnvironmentAuthInvalidError",
              code: "auth_invalid",
              reason: fault.reason ?? "invalid_credential",
              ...(fault.dpopFailureReason === undefined
                ? {}
                : { dpopFailureReason: fault.dpopFailureReason }),
              ...(fault.credentialFailureReason === undefined
                ? {}
                : { credentialFailureReason: fault.credentialFailureReason }),
              traceId: fault.traceId ?? "trace-ws-ticket-auth-invalid",
            },
            { status: 401 },
          );
        }
        const presented = parseBearerOrDpopToken(headers);
        if (
          acceptedBearerTokens !== null &&
          presented !== null &&
          !acceptedBearerTokens.has(presented) &&
          !issuedAccessTokens.has(presented)
        ) {
          return Response.json(
            {
              _tag: "EnvironmentAuthInvalidError",
              code: "auth_invalid",
              reason: "invalid_credential",
              credentialFailureReason: "session_revoked",
              traceId: "trace-bearer-rejected",
            },
            { status: 401 },
          );
        }
        const now = yield* Clock.currentTimeMillis;
        return Response.json({
          ticket: `ws-ticket-${++ticketCounter}`,
          expiresAt: DateTime.formatIso(DateTime.makeUnsafe(now + 60_000)),
        });
      }

      if (url.pathname === "/api/auth/session") {
        const presented = parseBearerOrDpopToken(headers);
        const issued = presented === null ? undefined : issuedAccessTokens.get(presented);
        if (sessionOverride !== null) {
          return Response.json({
            authenticated: sessionOverride.authenticated,
            auth: serverConfig.auth,
            sessionMethod:
              sessionOverride.sessionMethod ??
              (issued?.tokenType === "DPoP" ? "dpop-access-token" : "bearer-access-token"),
            role: sessionOverride.role ?? "owner",
            ...(sessionOverride.scopes === undefined ? {} : { scopes: sessionOverride.scopes }),
            ...(sessionOverride.permissions === undefined
              ? {}
              : { permissions: sessionOverride.permissions }),
          });
        }
        const scopes = issued?.scopes ?? grantedScopes;
        return Response.json({
          authenticated: true,
          auth: serverConfig.auth,
          sessionMethod: issued?.tokenType === "DPoP" ? "dpop-access-token" : "bearer-access-token",
          role: "owner",
          scopes,
        });
      }

      if (url.pathname === "/api/auth/pairing-token") {
        const now = yield* Clock.currentTimeMillis;
        const id = `link-${++pairingLinkCounter}`;
        return Response.json({
          id,
          credential: `pairing-cred-${id}`,
          expiresAt: DateTime.formatIso(DateTime.makeUnsafe(now + 300_000)),
          label: descriptor.label,
        });
      }

      if (url.pathname === "/api/auth/pairing-links/revoke") {
        const parsed = body === null ? {} : (decodeJson(body) as { readonly id?: string });
        if (typeof parsed.id === "string") {
          revokedPairingLinks.push(parsed.id);
        }
        return Response.json({ revoked: true });
      }

      unhandledHttpRequests.push({ method, pathname: url.pathname, search: url.search, body });
      return new Response(`Unhandled FakeHost path: ${url.pathname}`, { status: 404 });
    });

  const handleFetch = (url: URL, init: RequestInit): Promise<Response> => {
    const behavior = getBehavior(url.origin);
    const headers = new Headers(init.headers);
    const headerRecord: Record<string, string> = {};
    headers.forEach((value, key) => {
      headerRecord[key] = value;
    });
    const body = readFetchBody(init.body);
    const bytes = readFetchBytes(init.body);
    const record = {
      cache: init.cache,
      method: (init.method ?? "GET").toUpperCase(),
      url: url.toString(),
      pathname: url.pathname,
      headers: headerRecord,
      body,
      bytes,
      aborted: false,
    };
    httpRequests.push(record);
    return runAbortable(
      services,
      scope,
      defaultHttpEffect(url, record.method, headers, body, bytes, behavior),
      init.signal ?? undefined,
      () => {
        record.aborted = true;
        behavior.abortedHttpCount += 1;
      },
    );
  };

  const handleRpcFrame = (socket: FakeWebSocket, raw: string) => {
    const behavior = getBehavior(socket.origin);
    if (behavior.socketSilent) return;
    if (behavior.headerSockets !== "ok" && socket.headers !== undefined) return;
    let frame: unknown;
    try {
      frame = decodeJson(raw);
    } catch {
      return;
    }

    if (isRpcPing(frame)) {
      if (!behavior.suppressPong) {
        socket.sendPong();
      }
      return;
    }

    if (isRpcInterrupt(frame)) {
      activeConfigStreams.get(socket)?.delete(frame.requestId);
      const reqKey = String(frame.requestId);
      const active = activeRpcRequests.get(socket)?.get(reqKey);
      if (active !== undefined) {
        activeRpcRequests.get(socket)?.delete(reqKey);
        Effect.runForkWith(services)(Deferred.succeed(active.interrupted, undefined));
        active.interruptFiber();
      }
      return;
    }

    if (!isRpcRequest(frame)) return;

    const custom = customRpcHandlers.get(frame.tag);
    if (custom !== undefined) {
      const interrupted = Deferred.makeUnsafe<void>();
      const reqKey = String(frame.id);
      let socketMap = activeRpcRequests.get(socket);
      if (socketMap === undefined) {
        socketMap = new Map();
        activeRpcRequests.set(socket, socketMap);
      }
      let innerFiber: Fiber.Fiber<void, never> | undefined;
      let interruptedEarly = false;
      const entry = {
        interrupted,
        interruptFiber: () => {
          interruptedEarly = true;
          if (innerFiber !== undefined) {
            Effect.runForkWith(services)(Fiber.interrupt(innerFiber));
          }
        },
      };
      socketMap.set(reqKey, entry);
      const outer = Effect.runForkWith(services)(
        Effect.suspend(() => custom({ socket, request: frame, interrupted })).pipe(
          Effect.catchCause((cause) => {
            if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
            faults.push({
              request: `RPC ${frame.tag} ${JSON.stringify(frame.payload)}`,
              defect: Cause.pretty(cause),
            });
            return Effect.sync(() =>
              socket.sendExitDie(frame.id, `the fake handler for ${frame.tag} died`),
            );
          }),
          Effect.ensuring(
            Effect.sync(() => {
              if (activeRpcRequests.get(socket)?.get(reqKey) === entry) {
                activeRpcRequests.get(socket)?.delete(reqKey);
              }
            }),
          ),
          Effect.forkIn(scope),
        ),
      );
      outer.addObserver((exit) => {
        if (exit._tag === "Success") {
          innerFiber = exit.value;
          if (interruptedEarly) {
            Effect.runForkWith(services)(Fiber.interrupt(innerFiber));
          }
        }
      });
      return;
    }

    if (frame.tag === WS_METHODS.subscribeServerConfig) {
      let streams = activeConfigStreams.get(socket);
      if (streams === undefined) {
        streams = new Set();
        activeConfigStreams.set(socket, streams);
      }
      streams.add(frame.id);
      const gate = deferInitialConfigGate;
      if (gate !== null) {
        Effect.runForkWith(services)(
          Deferred.await(gate).pipe(
            Effect.andThen(
              Effect.sync(() => {
                if (
                  socket.readyState === FakeWebSocket.OPEN &&
                  activeConfigStreams.get(socket)?.has(frame.id) === true
                ) {
                  sendConfigSnapshot(socket, frame.id, frame.payload);
                }
              }),
            ),
            Effect.forkIn(scope),
          ),
        );
        return;
      }
      sendConfigSnapshot(socket, frame.id, frame.payload);
      return;
    }

    if (frame.tag === WS_METHODS.serverProbe) {
      const currentProbe = probeBehavior;
      if (currentProbe.mode === "silent") return;
      Effect.runForkWith(services)(
        Effect.gen(function* () {
          if (currentProbe.mode === "ok" && currentProbe.delay !== undefined) {
            yield* Effect.sleep(currentProbe.delay);
          }
          if (behavior.socketSilent || socket.readyState !== FakeWebSocket.OPEN) return;
          if (currentProbe.mode === "fail") {
            socket.sendExitDie(frame.id, currentProbe.message ?? "probe failed");
            return;
          }
          socket.sendExitSuccess(frame.id, { ok: true });
        }).pipe(Effect.forkIn(scope)),
      );
      return;
    }

    if (frame.tag === WS_METHODS.serverGetConfig) {
      socket.sendExitSuccess(frame.id, encodeServerConfig(serverConfig));
      return;
    }

    if (frame.tag === WS_METHODS.serverReportClientActivity) {
      activityReports.push(decodeActivityReport(frame.payload));
      socket.sendExitSuccess(frame.id, null);
      return;
    }

    unansweredRequests.push(frame);
  };

  const openSocket = (url: string, headers?: Readonly<Record<string, string>>): FakeWebSocket => {
    const behavior = getBehavior(url);
    const sentChanges = Effect.runSyncWith(services)(Queue.unbounded<void>());
    const socket = new FakeWebSocket({
      url,
      ...(headers === undefined ? {} : { headers }),
      sentChanges,
      onClientSend: handleRpcFrame,
      onClientClose: (closed) => {
        activeConfigStreams.delete(closed);
        const pending = activeRpcRequests.get(closed);
        if (pending !== undefined) {
          activeRpcRequests.delete(closed);
          for (const active of pending.values()) {
            Effect.runForkWith(services)(Deferred.succeed(active.interrupted, undefined));
            active.interruptFiber();
          }
        }
      },
    });
    sockets.push(socket);
    Queue.offerUnsafe(socketChanges, undefined);

    const headerSocket = headers === undefined ? "ok" : behavior.headerSockets;
    if (behavior.socketOpenSilent || headerSocket === "ignored") {
      return socket;
    }
    if (behavior.failSocketOpen || headerSocket === "refused") {
      Effect.runForkWith(services)(
        Effect.yieldNow.pipe(
          Effect.andThen(Effect.sync(() => socket.failHandshake())),
          Effect.forkIn(scope),
        ),
      );
      return socket;
    }
    const open = Effect.sync(() => {
      socket.open();
      if (headerSocket === "closed") socket.serverClose(1008, "unauthorized");
    });
    const openEffect = (
      behavior.socketOpenDelay !== null ? Effect.sleep(behavior.socketOpenDelay) : Effect.yieldNow
    ).pipe(Effect.andThen(open));
    Effect.runForkWith(services)(openEffect.pipe(Effect.forkIn(scope)));
    return socket;
  };

  const host: FakeHost = {
    environmentId: options.environmentId,
    httpBaseUrl: options.httpBaseUrl,
    wsBaseUrl,
    origins,
    httpRequests,
    sockets,
    activityReports,
    revokedPairingLinks,
    unansweredRequests,
    unhandledHttpRequests,
    faults,
    get descriptor() {
      return descriptor;
    },
    set descriptor(next) {
      descriptor = next;
      serverConfig = { ...serverConfig, environment: next };
    },
    get serverConfig() {
      return serverConfig;
    },
    set serverConfig(next) {
      serverConfig = next;
      descriptor = next.environment;
    },
    endpointBehavior: getBehavior,
    setHttpHandler: (pathname, handler) => {
      if (handler === undefined) customHttpHandlers.delete(pathname);
      else customHttpHandlers.set(pathname, handler);
    },
    setHttpPatternHandler: (name, match, handler) => {
      if (handler === undefined) customHttpPatternHandlers.delete(name);
      else customHttpPatternHandlers.set(name, { match, handler });
    },
    setDeferInitialConfig: (gate) => {
      deferInitialConfigGate = gate;
    },
    setRpcHandler: (tag, handler) => {
      if (handler === undefined) customRpcHandlers.delete(tag);
      else customRpcHandlers.set(tag, handler);
    },
    setProbeBehavior: (next) => {
      probeBehavior = next;
    },
    setWebSocketTicketFault: (fault) => {
      wsTicketFault = fault;
    },
    setTokenExchangeBehavior: (behavior) => {
      tokenExchangeBehavior = behavior;
    },
    setAcceptedBearerTokens: (tokens) => {
      acceptedBearerTokens = tokens === null ? null : new Set(tokens);
    },
    setGrantedScopes: (scopes) => {
      grantedScopes = scopes;
      for (const [token, entry] of issuedAccessTokens) {
        issuedAccessTokens.set(token, { ...entry, scopes });
      }
    },
    setSessionOverride: (override) => {
      sessionOverride = override;
    },
    pushServerConfig: (event) => {
      const encoded = encodeServerConfigStreamEvent(event);
      for (const [socket, requestIds] of activeConfigStreams) {
        if (socket.readyState !== FakeWebSocket.OPEN) continue;
        for (const requestId of requestIds) {
          socket.sendChunk(requestId, [encoded]);
        }
      }
    },
    dropSockets: (dropOptions) => {
      const targetOrigin =
        dropOptions?.origin === undefined ? undefined : normalizeOrigin(dropOptions.origin);
      for (const socket of sockets) {
        if (socket.readyState === FakeWebSocket.CLOSED) continue;
        if (targetOrigin !== undefined && normalizeOrigin(socket.origin) !== targetOrigin) continue;
        activeConfigStreams.delete(socket);
        const pending = activeRpcRequests.get(socket);
        if (pending !== undefined) {
          activeRpcRequests.delete(socket);
          for (const active of pending.values()) {
            Effect.runForkWith(services)(Deferred.succeed(active.interrupted, undefined));
            active.interruptFiber();
          }
        }
        socket.serverClose(dropOptions?.code ?? 1012, dropOptions?.reason ?? "");
      }
    },
    handleFetch,
    openSocket,
    awaitSocket: Effect.fn("FakeHost.awaitSocket")(function* (index = 0) {
      for (;;) {
        const socket = sockets[index];
        if (socket !== undefined) return socket;
        yield* Queue.take(socketChanges);
      }
    }),
  };

  return host;
});

const clip = (text: string) => (text.length > 400 ? `${text.slice(0, 400)}…` : text);

/**
 * What `host` was asked and never accounted for, one line each, naming the host and the request
 * as it arrived: RPCs and HTTP requests nothing answered, and handlers that died.
 */
export const unaccounted = (host: FakeHost): ReadonlyArray<string> => {
  const at = `${host.environmentId} (${host.httpBaseUrl})`;
  return [
    ...host.unansweredRequests.map(
      (request) =>
        `${at}: unanswered RPC ${request.tag} ${clip(JSON.stringify(request.payload) ?? "")}`,
    ),
    ...host.unhandledHttpRequests.map(
      (request) =>
        `${at}: unhandled HTTP ${request.method} ${request.pathname}${request.search}${
          request.body === null ? "" : ` ${clip(request.body)}`
        }`,
    ),
    ...host.faults.map(
      (fault) =>
        `${at}: ${clip(fault.request)} died:\n    ${fault.defect.split("\n").slice(0, 6).join("\n    ")}`,
    ),
  ];
};
