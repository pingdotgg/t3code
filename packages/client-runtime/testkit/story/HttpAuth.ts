import * as NodeZlib from "node:zlib";
import { expect } from "@effect/vitest";
import {
  type AuthEnvironmentScope,
  type AuthSessionState,
  type EnvironmentId,
  NoiseHttpPart,
  NoiseHttpRequest,
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
  type OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadBoundedSnapshot,
  type OrchestrationV2ThreadDetailSnapshot,
  type OrchestrationV2ThreadHistoryPage,
  OrchestrationV2ThreadTranscript,
  ProjectId,
  PullRequestOperationError,
  ThreadId,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import { FetchHttpClient, type HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import { DpopConnectionCredential } from "../../src/connection/catalog.ts";
import {
  RelayConnectionTarget,
  type PreparedConnection,
  type PreparedHttpAuthorization,
} from "../../src/connection/model.ts";
import * as Persistence from "../../src/platform/persistence.ts";
import * as ManagedRelay from "../../src/relay/managedRelay.ts";
import * as RpcHttp from "../../src/rpc/http.ts";
import { fetchEnvironmentBoundedThreadSnapshot } from "../../src/state/boundedThreadSnapshotHttp.ts";
import { resolveDeviceHubAccess } from "../../src/state/deviceHubAccess.ts";
import {
  executeAuthenticatedEnvironmentHttpRequest,
  executeConnectedEnvironmentHttpRequest,
} from "../../src/state/environmentHttpAuth.ts";
import { v2Projection } from "../../src/state/orchestrationV2TestFixtures.ts";
import * as PullRequestDiffLoader from "../../src/state/pullRequestDiffHttp.ts";
import { fetchEnvironmentSessionState, sessionDeniesScope } from "../../src/state/session.ts";
import { fetchEnvironmentShellSnapshot } from "../../src/state/shellSnapshotHttp.ts";
import { fetchEnvironmentThreadHistoryPage } from "../../src/state/threadHistoryHttp.ts";
import * as ThreadSnapshotLoader from "../../src/state/threadSnapshotHttp.ts";
import { fetchEnvironmentThreadTranscript } from "../../src/state/threadTranscriptHttp.ts";
import type { FakeHost, FakeHostOptions, RecordedHostHttpRequest } from "../FakeHost.ts";
import type { LinkedRelayEnvironment, RecordedDpopProof } from "../FakeRelay.ts";
import { Client, Host, doStep, expectStep } from "./Actors.ts";
import { createStoryStore, type ClientStoryState, type HostRef, type StoryStep } from "./Runner.ts";

const encodeBoundedSnapshot = Schema.encodeSync(
  Schema.toCodecJson(OrchestrationV2ThreadBoundedSnapshot),
);
const encodeThreadTranscript = Schema.encodeSync(
  Schema.toCodecJson(OrchestrationV2ThreadTranscript),
);
const encodePullRequestOperationError = Schema.encodeSync(PullRequestOperationError);
const encodeJsonString = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const encodeNoiseHttpPart = Schema.encodeSync(Schema.toCodecJson(NoiseHttpPart));
const decodeNoiseHttpRequest = Schema.decodeUnknownSync(Schema.toCodecJson(NoiseHttpRequest));

const AUTH = {
  policy: "remote-reachable",
  bootstrapMethods: ["one-time-token"],
  sessionMethods: ["dpop-access-token"],
  sessionCookieName: "t3_session",
} satisfies AuthSessionState["auth"];
const THREAD = {
  snapshotSequence: 2,
  projection: v2Projection,
} satisfies OrchestrationV2ThreadDetailSnapshot;
const TRANSCRIPT = {
  threadId: v2Projection.thread.id,
  title: v2Projection.thread.title,
  updatedAt: v2Projection.updatedAt,
  items: v2Projection.visibleTurnItems,
} satisfies OrchestrationV2ThreadTranscript;

const FIXTURES = {
  PREVIOUS_ORIGIN: "https://previous.example.test",
  CURRENT_ORIGIN: "https://current.example.test",
  RENEWED_ORIGIN: "https://renewed.example.test",
  RELAYED_ORIGIN: "https://relayed.example.test",
  DIRECT_ORIGIN: "https://direct.example.test",
  DIFF_RESULT: { patch: "diff --git a/file.ts b/file.ts", truncated: false, nextCursor: null },
  SESSION: {
    authenticated: true,
    auth: AUTH,
    scopes: ["orchestration:read", "orchestration:operate"],
    sessionMethod: "dpop-access-token",
  } satisfies AuthSessionState,
  UNAUTHENTICATED_SESSION: { authenticated: false, auth: AUTH } satisfies AuthSessionState,
  SHELL: {
    schemaVersion: 1,
    snapshotSequence: 1,
    projects: [],
    threads: [],
    archivedThreads: [],
  } satisfies OrchestrationV2ShellSnapshot,
  THREAD,
  TRANSCRIPT,
  BOUNDED_THREAD: {
    ...THREAD,
    historyCursor: "older-page",
    hasMoreHistory: true,
    latestLocalTurnOrdinal: 3,
  } satisfies OrchestrationV2ThreadBoundedSnapshot,
  THREAD_HISTORY: {
    snapshotSequence: 2,
    items: [],
    nextCursor: null,
    hasMoreHistory: false,
  } satisfies OrchestrationV2ThreadHistoryPage,
  MCP_THREAD_ID: ThreadId.make("mcp:3534bc83-1c17-4a1e-9118-601c2766d355"),
};

const DIFF = { projectId: ProjectId.make("project-1"), repository: "owner/repository", number: 42 };
const THREAD_ID = THREAD.projection.thread.id;
const BOUNDED_PATH = `/api/orchestration/threads/${THREAD_ID}/bounded`;
const HISTORY_PATH = `/api/orchestration/threads/${THREAD_ID}/history`;

type LoaderKind =
  | "pr-diff"
  | "session"
  | "shell"
  | "thread-transcript"
  | "bounded-thread"
  | "thread-history";
type CallKind =
  | LoaderKind
  | "thread-snapshot"
  | "device-hub"
  | "connected-session"
  | "detached-session";
type RuntimeAuthInput = {
  readonly prepared: PreparedConnection;
  readonly signer: Option.Option<ManagedRelay.ManagedRelayDpopSigner["Service"]>;
  readonly remoteAuthorization?: Option.Option<ReturnType<ClientStoryState["auth"]>>;
};
type LoaderDef = {
  readonly method: string;
  readonly path: string;
  readonly expected: unknown;
  readonly wire?: unknown;
  readonly load: (
    input: RuntimeAuthInput,
    opts?: {
      readonly threadId?: ThreadId;
      readonly timeoutMs?: number;
      readonly diffCursor?: string;
    },
  ) => Effect.Effect<
    unknown,
    | RpcHttp.RemoteEnvironmentRequestError
    | PullRequestDiffLoader.PullRequestDiffCredentialRejectedError,
    HttpClient.HttpClient
  >;
};

const LOADER_BY_KIND: Record<LoaderKind, LoaderDef> = {
  "pr-diff": {
    method: "POST",
    path: "/api/pull-requests/diff",
    expected: FIXTURES.DIFF_RESULT,
    load: (i, o) =>
      PullRequestDiffLoader.fetchEnvironmentPullRequestDiff({
        ...i,
        diff: o?.diffCursor === undefined ? DIFF : { ...DIFF, cursor: o.diffCursor },
      }),
  },
  session: {
    method: "GET",
    path: "/api/auth/session",
    expected: FIXTURES.SESSION,
    load: (i, o) =>
      fetchEnvironmentSessionState({
        ...i,
        ...(o?.timeoutMs === undefined ? {} : { timeoutMs: o.timeoutMs }),
      }),
  },
  shell: {
    method: "GET",
    path: "/api/orchestration/shell",
    expected: FIXTURES.SHELL,
    load: fetchEnvironmentShellSnapshot,
  },
  "thread-transcript": {
    method: "GET",
    path: `/api/orchestration/threads/${TRANSCRIPT.threadId}/transcript`,
    expected: TRANSCRIPT,
    wire: encodeThreadTranscript(TRANSCRIPT),
    load: (i) => fetchEnvironmentThreadTranscript({ ...i, threadId: TRANSCRIPT.threadId }),
  },
  "bounded-thread": {
    method: "GET",
    path: BOUNDED_PATH,
    expected: FIXTURES.BOUNDED_THREAD,
    wire: encodeBoundedSnapshot(FIXTURES.BOUNDED_THREAD),
    load: (i, o) =>
      fetchEnvironmentBoundedThreadSnapshot({ ...i, threadId: o?.threadId ?? THREAD_ID }),
  },
  "thread-history": {
    method: "GET",
    path: HISTORY_PATH,
    expected: FIXTURES.THREAD_HISTORY,
    load: (i) =>
      fetchEnvironmentThreadHistoryPage({ ...i, threadId: THREAD_ID, cursor: "older-page" }),
  },
};

const ALL_LOADERS = Object.keys(LOADER_BY_KIND) as ReadonlyArray<LoaderKind>;

type EndpointResponseMode =
  | { readonly kind: "ok" }
  | {
      readonly kind: "reject-once-then-ok";
      readonly reason?: string;
      readonly rejection?: Record<string, unknown>;
      readonly rotateRelayOriginOnReject?: string;
    }
  | { readonly kind: "reject-always"; readonly reason?: string }
  | { readonly kind: "scope-required"; readonly requiredScope: AuthEnvironmentScope }
  | { readonly kind: "unauthenticated-always" }
  | { readonly kind: "unauthenticated-once-then-ok" }
  | { readonly kind: "hang-first-gate-second" }
  | { readonly kind: "gate-then-ok" }
  | { readonly kind: "status"; readonly status: number; readonly body: unknown };

type FetchOptions = {
  readonly auth?: "stale-relay" | "current-prepared" | "cookie" | "bearer" | "noise-no-client";
  readonly bearerToken?: string;
  readonly baseUrl?: string;
  readonly threadId?: ThreadId;
  readonly diffCursor?: string;
  readonly timeoutMs?: number;
  readonly inRegistry?: boolean;
  readonly hubBasePath?: string;
};
type TokenExchangeArg =
  | Exclude<Parameters<FakeHost["setTokenExchangeBehavior"]>[0], { readonly gate: unknown }>
  | { readonly stall: true };
type RelayConnectFaultArg =
  | null
  | { readonly kind: "stall" }
  | Exclude<NonNullable<LinkedRelayEnvironment["connectFault"]>, { readonly kind: "gate" }>;
type ObservedFetchCall = {
  readonly url: string;
  readonly credentials: RequestCredentials | undefined;
};
type CallStarts = {
  readonly hostReqStart: number;
  readonly relayConnectStart: number;
  readonly proofStart: number;
  readonly fetchCalls: ReadonlyArray<ObservedFetchCall>;
};

const snapshotCall = (
  state: ClientStoryState,
  host: HostRef,
  matchPath: (pathname: string) => boolean,
  outcome: Exit.Exit<unknown, unknown>,
  starts: CallStarts,
) => {
  const allHostRequests = state.host(host).httpRequests.slice(starts.hostReqStart);
  return {
    host,
    outcome,
    allHostRequests,
    targetRequests: allHostRequests.filter((r) => matchPath(r.pathname)),
    tokenExchanges: allHostRequests.filter((r) => r.pathname === "/oauth/token"),
    relayConnects: state.relay.connectCalls.slice(starts.relayConnectStart),
    dpopProofs: state.dpopSigner.proofs.slice(starts.proofStart),
    fetchCalls: starts.fetchCalls,
  };
};

type RecordedCall = ReturnType<typeof snapshotCall>;
type PendingCall = CallStarts & {
  readonly host: HostRef;
  readonly matchPath: (pathname: string) => boolean;
  readonly fiber: Fiber.Fiber<Exit.Exit<unknown, unknown>>;
};

interface RequestGate {
  readonly requests: Queue.Queue<number>;
  readonly gate: Deferred.Deferred<void>;
}

const httpAuthStore = createStoryStore(() => ({
  stalePrepared: new Map<EnvironmentId, PreparedConnection>(),
  capturedPrepared: new Map<EnvironmentId, PreparedConnection>(),
  endpointGates: new Map<string, RequestGate>(),
  pendingCalls: new Map<string, PendingCall>(),
  descriptorBaselines: new Map<EnvironmentId, number>(),
  noiseHttp: new Map<
    EnvironmentId,
    { readonly requests: Array<typeof NoiseHttpRequest.Type>; refused: boolean }
  >(),
  registryLock: undefined as { readonly release: Effect.Effect<void> } | undefined,
  lastCall: undefined as RecordedCall | undefined,
}));

type HttpAuthContext = ReturnType<typeof httpAuthStore.get>;
type StepFn<E = never> = (
  state: ClientStoryState,
  ctx: HttpAuthContext,
) => Effect.Effect<void, E, Scope.Scope> | void;

const step = <E = never>(label: string, fn: StepFn<E>): StoryStep =>
  doStep(label, (state) => fn(state, httpAuthStore.get(state)));
const check = <E = never>(label: string, fn: StepFn<E>): StoryStep =>
  expectStep(label, (state) => fn(state, httpAuthStore.get(state)));

const requireEntry = <K, V>(map: Map<K, V>, key: K, message: string): V => {
  const value = map.get(key);
  if (value === undefined) throw new Error(message);
  return value;
};
const requireLastCall = (ctx: HttpAuthContext): RecordedCall => {
  if (ctx.lastCall === undefined) throw new Error("HttpAuth: no HTTP auth call recorded yet");
  return ctx.lastCall;
};

const updateStallGate = Effect.fn("HttpAuthStory.updateStallGate")(function* (
  ctx: HttpAuthContext,
  key: string,
  stall: boolean,
  apply: (gate: RequestGate | undefined) => void,
) {
  if (stall) {
    const gate = { requests: yield* Queue.unbounded<number>(), gate: yield* Deferred.make<void>() };
    ctx.endpointGates.set(key, gate);
    apply(gate);
    return;
  }
  apply(undefined);
  const existing = ctx.endpointGates.get(key);
  if (existing !== undefined) {
    ctx.endpointGates.delete(key);
    yield* Deferred.succeed(existing.gate, undefined);
  }
});

const credentialRejectedResponse = (reason = "invalid_credential") =>
  Response.json(
    {
      _tag: "EnvironmentAuthInvalidError",
      code: "auth_invalid",
      reason,
      traceId: "trace-rejected",
    },
    { status: 401 },
  );

const getStaleRelayPrepared = (ctx: HttpAuthContext, host: HostRef): PreparedConnection => {
  let prepared = ctx.stalePrepared.get(host.environmentId);
  if (prepared === undefined) {
    const target = new RelayConnectionTarget({
      environmentId: host.environmentId,
      label: "Remote environment",
    });
    prepared = {
      environmentId: target.environmentId,
      label: target.label,
      httpBaseUrl: FIXTURES.PREVIOUS_ORIGIN,
      socketUrl: "wss://previous.example.test/ws",
      httpAuthorization: { _tag: "Dpop", accessToken: "expired-token", expiresAtEpochMs: 0 },
      target,
    };
    ctx.stalePrepared.set(host.environmentId, prepared);
  }
  return prepared;
};

const makeObservedFetchLayer = (state: ClientStoryState) => {
  const fetchCalls: Array<ObservedFetchCall> = [];
  const observedFetch: typeof globalThis.fetch = (input, init) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    fetchCalls.push({ url, credentials: init?.credentials });
    return state.fetchFn(input, init);
  };
  return {
    fetchCalls,
    httpLayer: Layer.merge(
      RpcHttp.layerRemoteHttpClient(observedFetch),
      Layer.succeed(FetchHttpClient.Fetch, observedFetch),
    ),
  };
};

const extractDpopToken = (authorizationHeader: string | undefined) => {
  expect(authorizationHeader?.startsWith("DPoP ")).toBe(true);
  return authorizationHeader!.slice("DPoP ".length);
};

const assertDpopProofs = (
  proofs: ReadonlyArray<RecordedDpopProof>,
  requests: ReadonlyArray<RecordedHostHttpRequest>,
  method: string,
  sameAccessToken = false,
) => {
  const firstToken = sameAccessToken
    ? extractDpopToken(requests[0]?.headers.authorization)
    : undefined;
  const urls = new Set(requests.map((r) => r.url));
  expect(proofs.filter((p) => urls.has(p.url))).toEqual(
    requests.map((req) => ({
      method,
      url: req.url,
      proof: req.headers.dpop,
      accessToken: firstToken ?? extractDpopToken(req.headers.authorization),
    })),
  );
};

const descriptorCount = (fakeHost: FakeHost) =>
  fakeHost.httpRequests.filter((r) => r.pathname === "/.well-known/t3/environment").length;

const buildRuntimeAuthInput = Effect.fn("HttpAuthStory.buildRuntimeAuthInput")(function* (
  state: ClientStoryState,
  ctx: HttpAuthContext,
  host: HostRef,
  options: FetchOptions,
): Effect.fn.Return<RuntimeAuthInput> {
  const signer = Option.some(
    Context.get(state.runtimeContext(), ManagedRelay.ManagedRelayDpopSigner),
  );
  const authMode = options.auth ?? "stale-relay";
  if (authMode === "cookie" || authMode === "bearer") {
    const httpAuthorization: PreparedHttpAuthorization | null =
      authMode === "cookie"
        ? null
        : { _tag: "Bearer", token: options.bearerToken ?? "bearer-token" };
    return {
      prepared: {
        ...getStaleRelayPrepared(ctx, host),
        httpBaseUrl: options.baseUrl ?? FIXTURES.CURRENT_ORIGIN,
        httpAuthorization,
      },
      signer: Option.none(),
    };
  }
  if (authMode === "noise-no-client") {
    return {
      prepared: { ...getStaleRelayPrepared(ctx, host), transport: "noise" },
      signer,
      remoteAuthorization: Option.some(state.auth()),
    };
  }
  if (authMode === "current-prepared") {
    const prepared = yield* state.currentPrepared(host.environmentId);
    if (prepared === undefined) throw new Error(`No currentPrepared for '${host.environmentId}'`);
    return prepared.httpAuthorization?._tag === "Dpop"
      ? { prepared, signer, remoteAuthorization: Option.some(state.auth()) }
      : { prepared, signer: Option.none() };
  }
  return {
    prepared: getStaleRelayPrepared(ctx, host),
    signer,
    remoteAuthorization: Option.some(state.auth()),
  };
});

const buildCallSpec = Effect.fn("HttpAuthStory.buildCallSpec")(function* (
  state: ClientStoryState,
  ctx: HttpAuthContext,
  host: HostRef,
  kind: CallKind,
  options: FetchOptions,
) {
  const observed = makeObservedFetchLayer(state);
  const starts: CallStarts = {
    hostReqStart: state.host(host).httpRequests.length,
    relayConnectStart: state.relay.connectCalls.length,
    proofStart: state.dpopSigner.proofs.length,
    fetchCalls: observed.fetchCalls,
  };
  const runInRuntime = <A, E, R>(
    eff: Effect.Effect<A, E, R>,
  ): Effect.Effect<Exit.Exit<unknown, unknown>> =>
    eff.pipe(Effect.provide(state.runtimeLayer() as Layer.Layer<R>), Effect.exit);

  if (kind === "thread-snapshot") {
    const loader = Context.get(state.runtimeContext(), ThreadSnapshotLoader.ThreadSnapshotLoader);
    return {
      starts,
      matchPath: (p: string) => p === BOUNDED_PATH,
      effect: Effect.exit(loader.load(getStaleRelayPrepared(ctx, host), THREAD_ID)),
    };
  }
  if (kind === "device-hub") {
    return {
      starts,
      matchPath: (p: string) => p.startsWith("/api/auth/websocket-ticket"),
      effect: runInRuntime(
        resolveDeviceHubAccess({
          prepared: getStaleRelayPrepared(ctx, host),
          hubBasePath: options.hubBasePath ?? "/api/preview-stream",
        }),
      ),
    };
  }
  if (kind === "connected-session" || kind === "detached-session") {
    const base = {
      method: "GET" as const,
      url: (urls: { readonly session: () => string }) => urls.session(),
      timeoutMs: options.timeoutMs ?? 1_000,
      group: "auth" as const,
    };
    const prepared =
      kind === "detached-session"
        ? (ctx.capturedPrepared.get(host.environmentId) ??
          (yield* state.currentPrepared(host.environmentId)))
        : undefined;
    if (kind === "detached-session" && prepared === undefined) {
      throw new Error(`No currentPrepared for '${host.environmentId}'`);
    }
    const effect = runInRuntime(
      kind === "connected-session"
        ? state.registry().run(
            host.environmentId,
            executeConnectedEnvironmentHttpRequest({
              ...base,
              request: ({ client, headers }) => client.session({ headers }),
            }),
          )
        : executeAuthenticatedEnvironmentHttpRequest({
            ...base,
            prepared: prepared!,
            signer: Option.none(),
            request: ({ client, headers }) => client.session({ headers }),
          }),
    );
    return { starts, matchPath: (p: string) => p === "/api/auth/session", effect };
  }

  const loader = LOADER_BY_KIND[kind];
  const authInput = yield* buildRuntimeAuthInput(state, ctx, host, options);
  const baseEffect = loader
    .load(authInput, {
      ...(options.threadId === undefined ? {} : { threadId: options.threadId }),
      ...(options.diffCursor === undefined ? {} : { diffCursor: options.diffCursor }),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    })
    .pipe(Effect.provide(observed.httpLayer));
  const effect: Effect.Effect<Exit.Exit<unknown, unknown>> =
    options.inRegistry === true
      ? runInRuntime(state.registry().run(host.environmentId, baseEffect))
      : Effect.exit(baseEffect);
  const expectedPath =
    kind === "bounded-thread" && options.threadId !== undefined
      ? `/api/orchestration/threads/${encodeURIComponent(options.threadId)}/bounded`
      : loader.path;

  return { starts, matchPath: (p: string) => p === expectedPath, effect };
});

type ExpectLastCallOptions = {
  readonly requestCount?: number;
  readonly hostRequestCount?: number;
  readonly relayConnects?: number;
  readonly totalRelayConnects?: number;
  readonly forbiddenOrigin?: string;
  readonly tokenExchanges?: number;
  readonly dpopProofCount?: number;
  readonly urls?: ReadonlyArray<string>;
  readonly pathnameContains?: string;
  readonly authorizationHeader?: string | undefined;
  readonly fetchCredentials?: RequestCredentials | undefined;
  readonly freshDpopTokenOnRetry?: boolean;
  readonly distinctDpopProofs?: boolean;
  readonly preservedBody?: boolean;
  readonly proofForLastUrl?: { readonly method: string };
  readonly proofsForAllUrls?: { readonly method: string; readonly sameAccessToken?: boolean };
  readonly abortedFlags?: ReadonlyArray<boolean>;
  readonly proofOriginsExcluded?: ReadonlyArray<string>;
};

export const HttpAuth = {
  ...FIXTURES,
  ALL_LOADERS,

  host: (
    id: string,
    options: Omit<FakeHostOptions, "environmentId" | "label"> & { readonly label?: string },
  ): HostRef => Host.define(id, { label: options.label ?? "Remote environment", ...options }),

  serveNoiseHttp: (host: HostRef): StoryStep =>
    step(`connect Noise host ${host.environmentId} with Noise HTTP RPC`, (state, ctx) =>
      Effect.gen(function* () {
        const fakeHost = state.host(host);
        const tracker = { requests: [] as Array<typeof NoiseHttpRequest.Type>, refused: false };
        ctx.noiseHttp.set(host.environmentId, tracker);
        fakeHost.setRpcHandler(WS_METHODS.serverNoiseHttp, ({ socket, request }) =>
          Effect.sync(() => {
            const parsed = decodeNoiseHttpRequest(request.payload);
            tracker.requests.push(parsed);
            if (tracker.refused) {
              const errBytes = new TextEncoder().encode(
                encodeJsonString(
                  encodePullRequestOperationError(
                    new PullRequestOperationError({
                      operation: "diff",
                      detail: "Could not reach GitHub at github.com.",
                    }),
                  ),
                ),
              );
              socket.sendChunk(request.id, [
                encodeNoiseHttpPart({ status: 503, contentType: "application/json" }),
                encodeNoiseHttpPart({ data: errBytes }),
              ]);
              socket.sendExitSuccess(request.id, null);
              return;
            }
            const reply =
              parsed.method === "POST" ? FIXTURES.DIFF_RESULT : encodeThreadTranscript(TRANSCRIPT);
            const data = new TextEncoder().encode(encodeJsonString(reply));
            socket.sendChunk(request.id, [
              encodeNoiseHttpPart({ status: 200, contentType: "application/json" }),
              encodeNoiseHttpPart(
                parsed.method === "POST" && parsed.deflate
                  ? { data: NodeZlib.deflateRawSync(data), originalSize: data.length }
                  : { data },
              ),
            ]);
            socket.sendExitSuccess(request.id, null);
          }),
        );
        state.pinNoise(host);
        yield* Client.registerBearer(host).run(state);
        yield* Client.awaitConnected(host, { minGeneration: 1 }).run(state);
      }),
    ),

  setNoiseHttpRefused: (host: HostRef, refused: boolean): StoryStep =>
    step(`set Noise HTTP refused=${String(refused)} on ${host.environmentId}`, (_state, ctx) => {
      requireEntry(ctx.noiseHttp, host.environmentId, "No Noise HTTP tracker").refused = refused;
    }),

  expectNoiseHttpRequests: (
    host: HostRef,
    checkFn: (requests: ReadonlyArray<typeof NoiseHttpRequest.Type>) => void,
  ): StoryStep =>
    check(`Noise HTTP requests on ${host.environmentId}`, (_state, ctx) => {
      checkFn(requireEntry(ctx.noiseHttp, host.environmentId, "No Noise HTTP tracker").requests);
    }),

  serveAllLoaders: (host: HostRef): StoryStep =>
    step(`host ${host.environmentId} serves all HTTP loaders`, (state) => {
      const fakeHost = state.host(host);
      for (const kind of ALL_LOADERS) {
        const loader = LOADER_BY_KIND[kind];
        const body = loader.wire ?? loader.expected;
        fakeHost.setHttpHandler(loader.path, () => Effect.succeed(Response.json(body)));
      }
      fakeHost.setHttpPatternHandler(
        "bounded-mcp",
        (pathname) => pathname.includes("/mcp%3A") && pathname.endsWith("/bounded"),
        () => Effect.succeed(Response.json(encodeBoundedSnapshot(FIXTURES.BOUNDED_THREAD))),
      );
    }),

  respond: (
    host: HostRef,
    target: LoaderKind | "media-ticket",
    mode: EndpointResponseMode | null,
  ): StoryStep =>
    step(`host ${host.environmentId} ${target} -> ${mode?.kind ?? "clear"}`, (state, ctx) =>
      Effect.gen(function* () {
        const fakeHost = state.host(host);
        const path =
          target === "media-ticket"
            ? "/api/auth/websocket-ticket/media"
            : LOADER_BY_KIND[target].path;
        const okResponse =
          target === "media-ticket"
            ? {}
            : (LOADER_BY_KIND[target].wire ?? LOADER_BY_KIND[target].expected);
        if (mode === null) {
          fakeHost.setHttpHandler(path, undefined);
          return;
        }
        if (mode.kind === "hang-first-gate-second" || mode.kind === "gate-then-ok") {
          const requests = yield* Queue.unbounded<number>();
          const gate = yield* Deferred.make<void>();
          ctx.endpointGates.set(`${host.environmentId}:${target}`, { requests, gate });
          let attempt = 0;
          fakeHost.setHttpHandler(path, () =>
            Effect.gen(function* () {
              const current = ++attempt;
              yield* Queue.offer(requests, current);
              if (mode.kind === "hang-first-gate-second" && current === 1) {
                return yield* Effect.never;
              }
              yield* Deferred.await(gate);
              return Response.json(okResponse);
            }),
          );
          return;
        }
        let attempt = 0;
        fakeHost.setHttpHandler(path, () =>
          Effect.sync(() => {
            attempt += 1;
            switch (mode.kind) {
              case "ok":
                return Response.json(okResponse);
              case "reject-always":
                return credentialRejectedResponse(mode.reason);
              case "scope-required":
                return Response.json(
                  {
                    _tag: "EnvironmentScopeRequiredError",
                    code: "insufficient_scope",
                    requiredScope: mode.requiredScope,
                    traceId: "trace-scope",
                  },
                  { status: 403 },
                );
              case "unauthenticated-always":
                return Response.json(FIXTURES.UNAUTHENTICATED_SESSION);
              case "status":
                return Response.json(mode.body, { status: mode.status });
              case "unauthenticated-once-then-ok":
                return Response.json(attempt === 1 ? FIXTURES.UNAUTHENTICATED_SESSION : okResponse);
              case "reject-once-then-ok":
                if (attempt > 1) return Response.json(okResponse);
                if (mode.rotateRelayOriginOnReject !== undefined) {
                  state.relay.linkHost(fakeHost, { httpBaseUrl: mode.rotateRelayOriginOnReject });
                }
                return mode.rejection !== undefined
                  ? Response.json(mode.rejection, { status: 401 })
                  : credentialRejectedResponse(mode.reason);
            }
          }),
        );
      }),
    ),

  setTokenExchange: (host: HostRef, behavior: TokenExchangeArg): StoryStep =>
    step(`host ${host.environmentId} sets /oauth/token behavior`, (state, ctx) =>
      updateStallGate(
        ctx,
        `${host.environmentId}:token`,
        behavior !== null && "stall" in behavior,
        (gate) =>
          state
            .host(host)
            .setTokenExchangeBehavior(
              gate ?? (behavior as Exclude<TokenExchangeArg, { stall: true }>),
            ),
      ),
    ),

  setRelayConnectFault: (host: HostRef, fault: RelayConnectFaultArg): StoryStep =>
    step(`relay connect fault -> ${fault?.kind ?? "none"}`, (state, ctx) => {
      const record = requireEntry(
        state.relay.environments,
        host.environmentId,
        `No linked host '${host.environmentId}'`,
      );
      return updateStallGate(
        ctx,
        `relay:${host.environmentId}`,
        fault?.kind === "stall",
        (gate) => {
          record.connectFault =
            gate !== undefined
              ? { kind: "gate", gate: gate.gate }
              : (fault as Exclude<RelayConnectFaultArg, { readonly kind: "stall" }>);
        },
      );
    }),

  invalidateDpop: (host: HostRef, target: "cached" | "direct"): StoryStep =>
    step(`invalidate ${target} DPoP credential`, (state) =>
      Effect.gen(function* () {
        if (target === "cached") {
          state.storage.dpopTokens.delete(host.environmentId);
          return;
        }
        const auth = (yield* state.currentPrepared(host.environmentId))?.httpAuthorization;
        if (auth?._tag !== "Dpop" || auth.directConnection === undefined) {
          throw new Error(`Expected direct DPoP connection for '${host.environmentId}'`);
        }
        state.storage.credentials.set(
          auth.directConnection.connectionId,
          new DpopConnectionCredential({ accessToken: auth.accessToken, expiresAtEpochMs: 0 }),
        );
      }),
    ),

  fetch: (host: HostRef, kind: CallKind, options: FetchOptions = {}): StoryStep =>
    step(`fetch ${kind} on ${host.environmentId}`, (state, ctx) =>
      Effect.gen(function* () {
        const spec = yield* buildCallSpec(state, ctx, host, kind, options);
        ctx.lastCall = snapshotCall(state, host, spec.matchPath, yield* spec.effect, spec.starts);
      }),
    ),

  startFetch: (
    name: string,
    host: HostRef,
    kind: CallKind,
    options: FetchOptions = {},
  ): StoryStep =>
    step(`start ${kind} fetch '${name}'`, (state, ctx) =>
      Effect.gen(function* () {
        const spec = yield* buildCallSpec(state, ctx, host, kind, options);
        const fiber = yield* Effect.forkScoped(spec.effect, { startImmediately: true });
        ctx.pendingCalls.set(name, { host, matchPath: spec.matchPath, fiber, ...spec.starts });
      }),
    ),

  awaitRequest: (
    host: HostRef,
    kind: LoaderKind | "token",
    options?: {
      readonly racePending?: { readonly name: string; readonly expect: "sent" | "settled" };
    },
  ): StoryStep =>
    step(`await ${kind} request`, (_state, ctx) =>
      Effect.gen(function* () {
        const gate = requireEntry(ctx.endpointGates, `${host.environmentId}:${kind}`, "No gate");
        if (options?.racePending === undefined) {
          yield* Queue.take(gate.requests);
          return;
        }
        const pending = requireEntry(ctx.pendingCalls, options.racePending.name, "No pending call");
        const winner = yield* Effect.raceFirst(
          Queue.take(gate.requests).pipe(Effect.as("sent" as const)),
          Fiber.await(pending.fiber).pipe(Effect.as("settled" as const)),
        );
        expect(winner).toBe(options.racePending.expect);
      }),
    ),

  releaseGate: (host: HostRef, kind: LoaderKind): StoryStep =>
    step(`release ${kind} gate`, (_state, ctx) =>
      Deferred.succeed(
        requireEntry(ctx.endpointGates, `${host.environmentId}:${kind}`, "No gate").gate,
        undefined,
      ).pipe(Effect.asVoid),
    ),

  awaitPending: (name: string): StoryStep =>
    step(`await pending call '${name}'`, (state, ctx) =>
      Effect.gen(function* () {
        const pending = requireEntry(ctx.pendingCalls, name, `No pending call '${name}'`);
        ctx.pendingCalls.delete(name);
        ctx.lastCall = snapshotCall(
          state,
          pending.host,
          pending.matchPath,
          yield* Fiber.join(pending.fiber),
          pending,
        );
      }),
    ),

  holdRegistryLock: (host: HostRef): StoryStep =>
    step(`hold EnvironmentRegistry lock via ${host.environmentId}`, (state, ctx) =>
      Effect.gen(function* () {
        const current = yield* state.currentPrepared(host.environmentId);
        if (current !== undefined) ctx.capturedPrepared.set(host.environmentId, current);
        const lockEntered = yield* Deferred.make<void>();
        const releaseLock = yield* Deferred.make<void>();
        const lockErr = new Persistence.ConnectionPersistenceError({
          operation: "register-connection",
          message: "release test lease lock",
        });
        state.storage.beforeRegister = () =>
          Deferred.succeed(lockEntered, undefined).pipe(
            Effect.andThen(Deferred.await(releaseLock)),
            Effect.andThen(Effect.fail(lockErr)),
          );
        const holder = yield* Client.registerBearer(host)
          .run(state)
          .pipe(Effect.exit, Effect.forkScoped({ startImmediately: true }));
        yield* Deferred.await(lockEntered);
        const release = Effect.gen(function* () {
          if (ctx.registryLock === undefined) return;
          ctx.registryLock = undefined;
          state.storage.beforeRegister = undefined;
          yield* Deferred.succeed(releaseLock, undefined);
          yield* Fiber.await(holder);
        });
        ctx.registryLock = { release };
        yield* Effect.addFinalizer(() => release);
      }),
    ),

  releaseRegistryLock: (): StoryStep =>
    step("release EnvironmentRegistry lock", (_state, ctx) => {
      if (ctx.registryLock === undefined) throw new Error("HttpAuth: no registry lock held");
      return ctx.registryLock.release;
    }),

  markDescriptors: (host: HostRef): StoryStep =>
    step("mark descriptor baseline", (state, ctx) => {
      ctx.descriptorBaselines.set(host.environmentId, descriptorCount(state.host(host)));
    }),

  expectDescriptorChecks: (
    host: HostRef,
    expectedDelta: number,
    options?: { readonly generation?: number },
  ): StoryStep =>
    check(`descriptor checks += ${expectedDelta}`, (state, ctx) =>
      Effect.gen(function* () {
        const baseline = ctx.descriptorBaselines.get(host.environmentId) ?? 0;
        expect(descriptorCount(state.host(host))).toBe(baseline + expectedDelta);
        if (options?.generation !== undefined) {
          expect((yield* state.currentState(host.environmentId))?.generation).toBe(
            options.generation,
          );
        }
      }),
    ),

  expectDirectDpopPrepared: (host: HostRef): StoryStep =>
    check("prepared is direct DPoP", (state) =>
      Effect.gen(function* () {
        const auth = (yield* state.currentPrepared(host.environmentId))?.httpAuthorization;
        expect(auth?._tag === "Dpop" && auth.directConnection !== undefined).toBe(true);
      }),
    ),

  expectLoaderAuthorizedViaRelay: (
    host: HostRef,
    kind: LoaderKind,
    options: { readonly origin: string },
  ): StoryStep =>
    check(`${kind} authorized via relay at ${options.origin}`, (state, ctx) => {
      const call = requireLastCall(ctx);
      const loader = LOADER_BY_KIND[kind];
      expect(Exit.isSuccess(call.outcome)).toBe(true);
      if (Exit.isSuccess(call.outcome)) expect(call.outcome.value).toEqual(loader.expected);
      expect(call.targetRequests).toHaveLength(1);
      const req = call.targetRequests[0]!;
      const url = new URL(req.url);
      expect([url.origin, url.pathname, req.method]).toEqual([
        options.origin,
        loader.path,
        loader.method,
      ]);
      expect(extractDpopToken(req.headers.authorization)).not.toBe("expired-token");
      expect(req.headers.dpop).toBeDefined();
      expect(call.fetchCalls.find((c) => c.url === req.url)).toMatchObject({
        url: req.url,
        credentials: undefined,
      });
      if (loader.path.startsWith("/api/orchestration/")) {
        expect(req.headers[ORCHESTRATION_PROTOCOL_HEADER.toLowerCase()]).toBe(
          ORCHESTRATION_PROTOCOL_VERSION_TEXT,
        );
      }
      if (kind === "thread-history") expect(url.searchParams.get("cursor")).toBe("older-page");
      assertDpopProofs(state.dpopSigner.proofs, [req], loader.method);
      expect(getStaleRelayPrepared(ctx, host).httpAuthorization).toMatchObject({
        accessToken: "expired-token",
      });
    }),

  expectSuccess: (expected: unknown, options?: { readonly match?: boolean }): StoryStep =>
    check("last HTTP auth call succeeded", (_state, ctx) => {
      const { outcome } = requireLastCall(ctx);
      if (!Exit.isSuccess(outcome)) {
        throw new Error(`Expected success, failed with: ${Cause.pretty(outcome.cause)}`);
      }
      if (options?.match === true) {
        expect(outcome.value).toMatchObject(expected as Record<string, unknown>);
      } else {
        expect(outcome.value).toEqual(expected);
      }
    }),

  expectFailure: (
    expected: Record<string, unknown>,
    options?: { readonly deniesScope?: AuthEnvironmentScope; readonly messageContains?: string },
  ): StoryStep =>
    check("last HTTP auth call failed", (_state, ctx) => {
      const { outcome } = requireLastCall(ctx);
      if (!Exit.isFailure(outcome)) {
        throw new Error(`Expected failure, succeeded with: ${JSON.stringify(outcome.value)}`);
      }
      const { cause } = outcome;
      const error = Option.getOrThrowWith(
        Cause.findErrorOption(cause),
        () => new Error(`Expected typed failure, got: ${Cause.pretty(cause)}`),
      );
      expect(error).toMatchObject(expected);
      if (options?.messageContains !== undefined) {
        expect((error as { readonly message?: string }).message).toContain(options.messageContains);
      }
      if (options?.deniesScope !== undefined) {
        expect(
          sessionDeniesScope(
            AsyncResult.failure<AuthSessionState, unknown>(Cause.fail(error)),
            options.deniesScope,
          ),
        ).toBe(true);
      }
    }),

  expectLastCall: (options: ExpectLastCallOptions): StoryStep =>
    check("last HTTP auth call transport and DPoP assertions", (state, ctx) => {
      const call = requireLastCall(ctx);
      const reqs = call.targetRequests;
      const [first, second] = reqs;
      for (const [actual, expected] of [
        [reqs, options.requestCount],
        [call.allHostRequests, options.hostRequestCount],
        [call.relayConnects, options.relayConnects],
        [call.tokenExchanges, options.tokenExchanges],
        [call.dpopProofs, options.dpopProofCount],
      ] as const) {
        if (expected !== undefined) expect(actual).toHaveLength(expected);
      }
      if (options.totalRelayConnects !== undefined) {
        expect(state.relay.connectCalls).toHaveLength(options.totalRelayConnects);
        if (options.totalRelayConnects > 0) {
          expect(state.relay.connectCalls[0]?.environmentId).toBe(call.host.environmentId);
        }
      }
      if (options.forbiddenOrigin !== undefined) {
        const forbidden = state
          .host(call.host)
          .httpRequests.filter((r) => new URL(r.url).origin === options.forbiddenOrigin);
        expect(forbidden).toHaveLength(0);
      }
      if (options.urls !== undefined) expect(reqs.map((r) => r.url)).toEqual(options.urls);
      if (options.pathnameContains !== undefined) {
        expect(reqs).toHaveLength(1);
        expect(new URL(first!.url).pathname).toContain(options.pathnameContains);
      }
      if (Object.hasOwn(options, "authorizationHeader")) {
        expect(reqs).toHaveLength(1);
        expect(first!.headers.authorization).toBe(options.authorizationHeader);
      }
      if (Object.hasOwn(options, "fetchCredentials")) {
        expect(call.fetchCalls).toHaveLength(1);
        expect(call.fetchCalls[0]!.credentials).toBe(options.fetchCredentials);
      }
      if (options.freshDpopTokenOnRetry === true) {
        expect(extractDpopToken(second?.headers.authorization)).not.toBe(
          extractDpopToken(first?.headers.authorization),
        );
      }
      if (options.distinctDpopProofs === true) {
        expect(first?.headers.dpop).toBeDefined();
        expect(second?.headers.dpop).toBeDefined();
        expect(second?.headers.dpop).not.toBe(first?.headers.dpop);
      }
      if (options.preservedBody === true) expect(second?.body).toEqual(first?.body);
      if (options.proofForLastUrl !== undefined) {
        assertDpopProofs(state.dpopSigner.proofs, [reqs.at(-1)!], options.proofForLastUrl.method);
      }
      if (options.proofsForAllUrls !== undefined) {
        assertDpopProofs(
          call.dpopProofs,
          reqs,
          options.proofsForAllUrls.method,
          options.proofsForAllUrls.sameAccessToken === true,
        );
      }
      if (options.abortedFlags !== undefined) {
        expect(reqs.map((r) => r.aborted)).toEqual(options.abortedFlags);
      }
      if (options.proofOriginsExcluded !== undefined) {
        const excluded = new Set(options.proofOriginsExcluded);
        expect(call.dpopProofs.filter((p) => excluded.has(new URL(p.url).origin))).toEqual([]);
      }
    }),
};
