import { expect } from "@effect/vitest";
import {
  type AuthEnvironmentScope,
  type AuthSessionState,
  type EnvironmentId,
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
  type OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadBoundedSnapshot,
  type OrchestrationV2ThreadDetailSnapshot,
  type OrchestrationV2ThreadHistoryPage,
  OrchestrationV2ThreadTranscript,
  ProjectId,
  ThreadId,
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

import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  DpopConnectionCredential,
} from "../../src/connection/catalog.ts";
import {
  BearerConnectionTarget,
  RelayConnectionTarget,
  type PreparedConnection,
  type PreparedHttpAuthorization,
} from "../../src/connection/model.ts";
import * as Persistence from "../../src/platform/persistence.ts";
import * as ManagedRelay from "../../src/relay/managedRelay.ts";
import * as RpcHttp from "../../src/rpc/http.ts";
import { type RemoteEnvironmentRequestError } from "../../src/rpc/http.ts";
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
import { Host, doStep, expectStep } from "./Actors.ts";
import type { ClientStoryState, HostRef, StoryStep } from "./Runner.ts";

const encodeBoundedSnapshot = Schema.encodeSync(
  Schema.toCodecJson(OrchestrationV2ThreadBoundedSnapshot),
);
const encodeThreadTranscript = Schema.encodeSync(
  Schema.toCodecJson(OrchestrationV2ThreadTranscript),
);

const PREVIOUS_ORIGIN = "https://previous.example.test";
const CURRENT_ORIGIN = "https://current.example.test";
const RENEWED_ORIGIN = "https://renewed.example.test";
const RELAYED_ORIGIN = "https://relayed.example.test";
const DIRECT_ORIGIN = "https://direct.example.test";

const DIFF = {
  projectId: ProjectId.make("project-1"),
  repository: "owner/repository",
  number: 42,
};
const DIFF_RESULT = {
  patch: "diff --git a/file.ts b/file.ts",
  truncated: false,
  nextCursor: null,
};
const AUTH = {
  policy: "remote-reachable",
  bootstrapMethods: ["one-time-token"],
  sessionMethods: ["dpop-access-token"],
  sessionCookieName: "t3_session",
} satisfies AuthSessionState["auth"];
const SESSION = {
  authenticated: true,
  auth: AUTH,
  scopes: ["orchestration:read", "orchestration:operate"],
  sessionMethod: "dpop-access-token",
} satisfies AuthSessionState;
const UNAUTHENTICATED_SESSION = { authenticated: false, auth: AUTH } satisfies AuthSessionState;
const SHELL = {
  schemaVersion: 1,
  snapshotSequence: 1,
  projects: [],
  threads: [],
  archivedThreads: [],
} satisfies OrchestrationV2ShellSnapshot;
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
const BOUNDED_THREAD = {
  ...THREAD,
  historyCursor: "older-page",
  hasMoreHistory: true,
  latestLocalTurnOrdinal: 3,
} satisfies OrchestrationV2ThreadBoundedSnapshot;
const THREAD_HISTORY = {
  snapshotSequence: 2,
  items: [],
  nextCursor: null,
  hasMoreHistory: false,
} satisfies OrchestrationV2ThreadHistoryPage;
const MCP_THREAD_ID = ThreadId.make("mcp:3534bc83-1c17-4a1e-9118-601c2766d355");
const BOUNDED_PATH = `/api/orchestration/threads/${THREAD.projection.thread.id}/bounded`;
const HISTORY_PATH = `/api/orchestration/threads/${THREAD.projection.thread.id}/history`;

type LoaderKind =
  | "pr-diff"
  | "session"
  | "shell"
  | "thread-transcript"
  | "bounded-thread"
  | "thread-history";

const ALL_LOADERS: ReadonlyArray<LoaderKind> = [
  "pr-diff",
  "session",
  "shell",
  "thread-transcript",
  "bounded-thread",
  "thread-history",
];

interface RuntimeAuthInput {
  readonly prepared: PreparedConnection;
  readonly signer: Option.Option<ManagedRelay.ManagedRelayDpopSigner["Service"]>;
  readonly remoteAuthorization?: Option.Option<ReturnType<ClientStoryState["auth"]>>;
}

interface LoaderDefinition {
  readonly kind: LoaderKind;
  readonly method: string;
  readonly path: string;
  readonly response: unknown;
  readonly expected: unknown;
  readonly load: (
    input: RuntimeAuthInput,
    options?: { readonly threadId?: ThreadId; readonly timeoutMs?: number },
  ) => Effect.Effect<
    unknown,
    RemoteEnvironmentRequestError | PullRequestDiffLoader.PullRequestDiffCredentialRejectedError,
    HttpClient.HttpClient
  >;
}

const LOADER_BY_KIND: Record<LoaderKind, LoaderDefinition> = {
  "pr-diff": {
    kind: "pr-diff",
    method: "POST",
    path: "/api/pull-requests/diff",
    response: DIFF_RESULT,
    expected: DIFF_RESULT,
    load: (input) =>
      PullRequestDiffLoader.fetchEnvironmentPullRequestDiff({ ...input, diff: DIFF }),
  },
  session: {
    kind: "session",
    method: "GET",
    path: "/api/auth/session",
    response: SESSION,
    expected: SESSION,
    load: (input, options) =>
      fetchEnvironmentSessionState({
        ...input,
        ...(options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      }),
  },
  shell: {
    kind: "shell",
    method: "GET",
    path: "/api/orchestration/shell",
    response: SHELL,
    expected: SHELL,
    load: fetchEnvironmentShellSnapshot,
  },
  "thread-transcript": {
    kind: "thread-transcript",
    method: "GET",
    path: `/api/orchestration/threads/${TRANSCRIPT.threadId}/transcript`,
    response: encodeThreadTranscript(TRANSCRIPT),
    expected: TRANSCRIPT,
    load: (input) => fetchEnvironmentThreadTranscript({ ...input, threadId: TRANSCRIPT.threadId }),
  },
  "bounded-thread": {
    kind: "bounded-thread",
    method: "GET",
    path: BOUNDED_PATH,
    response: encodeBoundedSnapshot(BOUNDED_THREAD),
    expected: BOUNDED_THREAD,
    load: (input, options) =>
      fetchEnvironmentBoundedThreadSnapshot({
        ...input,
        threadId: options?.threadId ?? THREAD.projection.thread.id,
      }),
  },
  "thread-history": {
    kind: "thread-history",
    method: "GET",
    path: HISTORY_PATH,
    response: THREAD_HISTORY,
    expected: THREAD_HISTORY,
    load: (input) =>
      fetchEnvironmentThreadHistoryPage({
        ...input,
        threadId: THREAD.projection.thread.id,
        cursor: "older-page",
      }),
  },
};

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

interface FetchOptions {
  readonly auth?: "stale-relay" | "current-prepared" | "cookie" | "bearer";
  readonly bearerToken?: string;
  readonly baseUrl?: string;
  readonly threadId?: ThreadId;
  readonly timeoutMs?: number;
  readonly inRegistry?: boolean;
}

interface ObservedFetchCall {
  readonly url: string;
  readonly credentials: RequestCredentials | undefined;
}

interface RecordedCall {
  readonly host: HostRef;
  readonly outcome: Exit.Exit<unknown, unknown>;
  readonly allHostRequests: ReadonlyArray<RecordedHostHttpRequest>;
  readonly targetRequests: ReadonlyArray<RecordedHostHttpRequest>;
  readonly tokenExchanges: ReadonlyArray<RecordedHostHttpRequest>;
  readonly relayConnects: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly count: number;
  }>;
  readonly dpopProofs: ReadonlyArray<RecordedDpopProof>;
  readonly fetchCalls: ReadonlyArray<ObservedFetchCall>;
}

interface EndpointGate {
  readonly requests: Queue.Queue<number>;
  readonly gate: Deferred.Deferred<void>;
}

interface PendingCall {
  readonly host: HostRef;
  readonly matchPath: (pathname: string) => boolean;
  readonly fiber: Fiber.Fiber<unknown, unknown>;
  readonly hostReqStart: number;
  readonly relayConnectStart: number;
  readonly proofStart: number;
  readonly fetchCalls: Array<ObservedFetchCall>;
}

interface HttpAuthContext {
  readonly stalePrepared: Map<EnvironmentId, PreparedConnection>;
  readonly capturedPrepared: Map<EnvironmentId, PreparedConnection>;
  readonly endpointGates: Map<string, EndpointGate>;
  readonly pendingCalls: Map<string, PendingCall>;
  readonly descriptorBaselines: Map<EnvironmentId, number>;
  readonly relayStallGates: Map<EnvironmentId, Deferred.Deferred<void>>;
  readonly tokenExchangeGates: Map<EnvironmentId, Deferred.Deferred<void>>;
  registryLock:
    | {
        readonly release: Effect.Effect<void>;
      }
    | undefined;
  lastCall: RecordedCall | undefined;
}

const storyContexts = new WeakMap<ClientStoryState, HttpAuthContext>();

const getContext = (state: ClientStoryState): HttpAuthContext => {
  let ctx = storyContexts.get(state);
  if (ctx === undefined) {
    ctx = {
      stalePrepared: new Map(),
      capturedPrepared: new Map(),
      endpointGates: new Map(),
      pendingCalls: new Map(),
      descriptorBaselines: new Map(),
      relayStallGates: new Map(),
      tokenExchangeGates: new Map(),
      registryLock: undefined,
      lastCall: undefined,
    };
    storyContexts.set(state, ctx);
  }
  return ctx;
};

const requireLastCall = (state: ClientStoryState): RecordedCall => {
  const call = getContext(state).lastCall;
  if (call === undefined) {
    throw new Error("HttpAuth: no HTTP auth call has been recorded yet in this story");
  }
  return call;
};

const gateKey = (host: HostRef, kind: LoaderKind): string => `${host.environmentId}:${kind}`;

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
      httpBaseUrl: PREVIOUS_ORIGIN,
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

const extractDpopToken = (authorizationHeader: string | undefined): string => {
  expect(authorizationHeader?.startsWith("DPoP ")).toBe(true);
  return authorizationHeader!.slice("DPoP ".length);
};

const descriptorCount = (fakeHost: FakeHost): number =>
  fakeHost.httpRequests.filter((r) => r.pathname === "/.well-known/t3/environment").length;

const buildRuntimeAuthInput = Effect.fn("HttpAuthStory.buildRuntimeAuthInput")(function* (
  state: ClientStoryState,
  host: HostRef,
  options: FetchOptions,
): Effect.fn.Return<RuntimeAuthInput> {
  const ctx = getContext(state);
  const authMode = options.auth ?? "stale-relay";

  if (authMode === "cookie" || authMode === "bearer") {
    const base = getStaleRelayPrepared(ctx, host);
    const authorization: PreparedHttpAuthorization | null =
      authMode === "cookie"
        ? null
        : { _tag: "Bearer", token: options.bearerToken ?? "bearer-token" };
    return {
      prepared: {
        ...base,
        httpBaseUrl: options.baseUrl ?? CURRENT_ORIGIN,
        httpAuthorization: authorization,
      },
      signer: Option.none(),
    };
  }

  if (authMode === "current-prepared") {
    const prepared = yield* state.currentPrepared(host.environmentId);
    if (prepared === undefined) {
      throw new Error(`HttpAuth: no currentPrepared connection for '${host.environmentId}'`);
    }
    if (prepared.httpAuthorization?._tag === "Dpop") {
      return {
        prepared,
        signer: Option.some(
          Context.get(state.runtimeContext(), ManagedRelay.ManagedRelayDpopSigner),
        ),
        remoteAuthorization: Option.some(state.auth()),
      };
    }
    return { prepared, signer: Option.none() };
  }

  return {
    prepared: getStaleRelayPrepared(ctx, host),
    signer: Option.some(Context.get(state.runtimeContext(), ManagedRelay.ManagedRelayDpopSigner)),
    remoteAuthorization: Option.some(state.auth()),
  };
});

const buildLoaderEffect = Effect.fn("HttpAuthStory.buildLoaderEffect")(function* (
  state: ClientStoryState,
  host: HostRef,
  kind: LoaderKind,
  options: FetchOptions,
  observedHttpLayer: ReturnType<typeof makeObservedFetchLayer>["httpLayer"],
) {
  const loader = LOADER_BY_KIND[kind];
  const authInput = yield* buildRuntimeAuthInput(state, host, options);
  const loaderOptions = {
    ...(options.threadId === undefined ? {} : { threadId: options.threadId }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  };
  const baseEffect = loader.load(authInput, loaderOptions);
  if (options.inRegistry === true) {
    return state
      .registry()
      .run(host.environmentId, baseEffect.pipe(Effect.provide(observedHttpLayer)))
      .pipe(Effect.provide(state.runtimeLayer()));
  }
  return baseEffect.pipe(Effect.provide(observedHttpLayer));
});

const buildTargetPathMatcher = (
  kind: LoaderKind,
  options: FetchOptions,
): ((pathname: string) => boolean) => {
  if (kind === "bounded-thread" && options.threadId !== undefined) {
    const expectedPath = `/api/orchestration/threads/${encodeURIComponent(options.threadId)}/bounded`;
    return (pathname) => pathname === expectedPath;
  }
  const path = LOADER_BY_KIND[kind].path;
  return (pathname) => pathname === path;
};

const snapshotCall = (
  state: ClientStoryState,
  host: HostRef,
  matchPath: (pathname: string) => boolean,
  outcome: Exit.Exit<unknown, unknown>,
  starts: {
    readonly hostReqStart: number;
    readonly relayConnectStart: number;
    readonly proofStart: number;
    readonly fetchCalls: ReadonlyArray<ObservedFetchCall>;
  },
): RecordedCall => {
  const fakeHost = state.host(host);
  const allHostRequests = fakeHost.httpRequests.slice(starts.hostReqStart);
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

interface ExpectLastCallOptions {
  readonly requestCount?: number;
  readonly hostRequestCount?: number;
  readonly relayConnects?: number;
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
}

export const HttpAuth = {
  PREVIOUS_ORIGIN,
  CURRENT_ORIGIN,
  RENEWED_ORIGIN,
  RELAYED_ORIGIN,
  DIRECT_ORIGIN,
  DIFF_RESULT,
  SESSION,
  UNAUTHENTICATED_SESSION,
  SHELL,
  THREAD,
  BOUNDED_THREAD,
  THREAD_HISTORY,
  MCP_THREAD_ID,
  ALL_LOADERS,

  host(
    id: string,
    options: Omit<FakeHostOptions, "environmentId" | "label"> & { readonly label?: string },
  ): HostRef {
    return Host.define(id, {
      label: options.label ?? "Remote environment",
      ...options,
    });
  },

  serveAllLoaders(host: HostRef): StoryStep {
    return doStep(
      `host ${host.environmentId} serves all HTTP loaders and MCP bounded route`,
      (state) => {
        const fakeHost = state.host(host);
        for (const kind of ALL_LOADERS) {
          const loader = LOADER_BY_KIND[kind];
          fakeHost.setHttpHandler(loader.path, () =>
            Effect.succeed(Response.json(loader.response)),
          );
        }
        fakeHost.setHttpPatternHandler(
          "bounded-mcp",
          (pathname) => pathname.includes("/mcp%3A") && pathname.endsWith("/bounded"),
          () => Effect.succeed(Response.json(encodeBoundedSnapshot(BOUNDED_THREAD))),
        );
      },
    );
  },

  respond(host: HostRef, kind: LoaderKind, mode: EndpointResponseMode): StoryStep {
    return doStep(`host ${host.environmentId} ${kind} responds (${mode.kind})`, (state) =>
      Effect.gen(function* () {
        const ctx = getContext(state);
        const fakeHost = state.host(host);
        const loader = LOADER_BY_KIND[kind];

        if (mode.kind === "ok") {
          fakeHost.setHttpHandler(loader.path, () =>
            Effect.succeed(Response.json(loader.response)),
          );
          return;
        }
        if (mode.kind === "reject-once-then-ok") {
          let attempt = 0;
          fakeHost.setHttpHandler(loader.path, () =>
            Effect.sync(() => {
              attempt += 1;
              if (attempt === 1) {
                if (mode.rotateRelayOriginOnReject !== undefined) {
                  state.relay.linkHost(fakeHost, { httpBaseUrl: mode.rotateRelayOriginOnReject });
                }
                return mode.rejection !== undefined
                  ? Response.json(mode.rejection, { status: 401 })
                  : credentialRejectedResponse(mode.reason);
              }
              return Response.json(loader.response);
            }),
          );
          return;
        }
        if (mode.kind === "reject-always") {
          fakeHost.setHttpHandler(loader.path, () =>
            Effect.succeed(credentialRejectedResponse(mode.reason)),
          );
          return;
        }
        if (mode.kind === "scope-required") {
          fakeHost.setHttpHandler(loader.path, () =>
            Effect.succeed(
              Response.json(
                {
                  _tag: "EnvironmentScopeRequiredError",
                  code: "insufficient_scope",
                  requiredScope: mode.requiredScope,
                  traceId: "trace-scope",
                },
                { status: 403 },
              ),
            ),
          );
          return;
        }
        if (mode.kind === "unauthenticated-always") {
          fakeHost.setHttpHandler(loader.path, () =>
            Effect.succeed(Response.json(UNAUTHENTICATED_SESSION)),
          );
          return;
        }
        if (mode.kind === "unauthenticated-once-then-ok") {
          let attempt = 0;
          fakeHost.setHttpHandler(loader.path, () =>
            Effect.sync(() =>
              Response.json(++attempt === 1 ? UNAUTHENTICATED_SESSION : loader.response),
            ),
          );
          return;
        }
        if (mode.kind === "status") {
          fakeHost.setHttpHandler(loader.path, () =>
            Effect.succeed(Response.json(mode.body, { status: mode.status })),
          );
          return;
        }

        const requests = yield* Queue.unbounded<number>();
        const gate = yield* Deferred.make<void>();
        ctx.endpointGates.set(gateKey(host, kind), { requests, gate });
        let attempt = 0;
        if (mode.kind === "hang-first-gate-second") {
          fakeHost.setHttpHandler(loader.path, () =>
            Effect.gen(function* () {
              const current = ++attempt;
              yield* Queue.offer(requests, current);
              if (current === 1) return yield* Effect.never;
              yield* Deferred.await(gate);
              return Response.json(loader.response);
            }),
          );
          return;
        }

        fakeHost.setHttpHandler(loader.path, () =>
          Effect.gen(function* () {
            yield* Queue.offer(requests, ++attempt);
            yield* Deferred.await(gate);
            return Response.json(loader.response);
          }),
        );
      }),
    );
  },

  clearHandler(host: HostRef, kind: LoaderKind): StoryStep {
    return doStep(`host ${host.environmentId} clears ${kind} handler`, (state) => {
      state.host(host).setHttpHandler(LOADER_BY_KIND[kind].path, undefined);
    });
  },

  setMediaTicketNotFound(host: HostRef): StoryStep {
    return doStep(`host ${host.environmentId} returns 404 for media WS ticket`, (state) => {
      state
        .host(host)
        .setHttpHandler("/api/auth/websocket-ticket/media", () =>
          Effect.succeed(Response.json({ message: "Not Found" }, { status: 404 })),
        );
    });
  },

  setTokenExchange(
    host: HostRef,
    behavior:
      | null
      | {
          readonly status: 401 | 400;
          readonly code?: string;
          readonly reason?: string;
          readonly traceId?: string;
          readonly once?: boolean;
        }
      | { readonly networkError: true; readonly once?: boolean },
  ): StoryStep {
    return doStep(`host ${host.environmentId} sets /oauth/token behavior`, (state) => {
      state.host(host).setTokenExchangeBehavior(behavior);
    });
  },

  stallTokenExchange(host: HostRef): StoryStep {
    return doStep(`host ${host.environmentId} stalls /oauth/token`, (state) =>
      Effect.gen(function* () {
        const ctx = getContext(state);
        const gate = yield* Deferred.make<void>();
        ctx.tokenExchangeGates.set(host.environmentId, gate);
        state.host(host).setTokenExchangeBehavior({ gate });
      }),
    );
  },

  releaseTokenExchangeStall(host: HostRef): StoryStep {
    return doStep(`host ${host.environmentId} releases /oauth/token stall`, (state) =>
      Effect.gen(function* () {
        const ctx = getContext(state);
        state.host(host).setTokenExchangeBehavior(null);
        const gate = ctx.tokenExchangeGates.get(host.environmentId);
        if (gate !== undefined) {
          ctx.tokenExchangeGates.delete(host.environmentId);
          yield* Deferred.succeed(gate, undefined);
        }
      }),
    );
  },

  setHttpNetworkError(host: HostRef, enabled: boolean): StoryStep {
    return doStep(`host ${host.environmentId} httpNetworkError -> ${enabled}`, (state) => {
      state.host(host).endpointBehavior().httpNetworkError = enabled;
    });
  },

  clearCachedDpopToken(host: HostRef): StoryStep {
    return doStep(`clear cached DPoP token for ${host.environmentId}`, (state) => {
      state.storage.dpopTokens.delete(host.environmentId);
    });
  },

  setRelayConnectFault(
    host: HostRef,
    fault: Exclude<
      NonNullable<LinkedRelayEnvironment["connectFault"]>,
      { readonly kind: "gate" }
    > | null,
  ): StoryStep {
    return doStep(
      `relay connect fault for ${host.environmentId} -> ${fault?.kind ?? "none"}`,
      (state) => {
        const record = state.relay.environments.get(host.environmentId);
        if (record === undefined) {
          throw new Error(`HttpAuth: relay has no linked host '${host.environmentId}'`);
        }
        record.connectFault = fault;
      },
    );
  },

  stallRelayConnect(host: HostRef): StoryStep {
    return doStep(`relay stalls /connect for ${host.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = getContext(state);
        const record = state.relay.environments.get(host.environmentId);
        if (record === undefined) {
          throw new Error(`HttpAuth: relay has no linked host '${host.environmentId}'`);
        }
        const gate = yield* Deferred.make<void>();
        ctx.relayStallGates.set(host.environmentId, gate);
        record.connectFault = { kind: "gate", gate };
      }),
    );
  },

  releaseRelayConnectStall(host: HostRef): StoryStep {
    return doStep(`relay releases /connect stall for ${host.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = getContext(state);
        const record = state.relay.environments.get(host.environmentId);
        if (record !== undefined) {
          record.connectFault = null;
        }
        const gate = ctx.relayStallGates.get(host.environmentId);
        if (gate !== undefined) {
          ctx.relayStallGates.delete(host.environmentId);
          yield* Deferred.succeed(gate, undefined);
        }
      }),
    );
  },

  expireDirectDpopCredential(host: HostRef): StoryStep {
    return doStep(`expire stored direct DPoP credential for ${host.environmentId}`, (state) =>
      Effect.gen(function* () {
        const prepared = yield* state.currentPrepared(host.environmentId);
        const auth =
          prepared?.httpAuthorization?._tag === "Dpop" ? prepared.httpAuthorization : undefined;
        if (auth?.directConnection === undefined) {
          throw new Error(
            `HttpAuth: expected direct DPoP prepared connection for '${host.environmentId}'`,
          );
        }
        state.storage.credentials.set(
          auth.directConnection.connectionId,
          new DpopConnectionCredential({
            accessToken: auth.accessToken,
            expiresAtEpochMs: 0,
          }),
        );
      }),
    );
  },

  fetch(host: HostRef, kind: LoaderKind, options: FetchOptions = {}): StoryStep {
    return doStep(`fetch ${kind} on ${host.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = getContext(state);
        const fakeHost = state.host(host);
        const observed = makeObservedFetchLayer(state);
        const starts = {
          hostReqStart: fakeHost.httpRequests.length,
          relayConnectStart: state.relay.connectCalls.length,
          proofStart: state.dpopSigner.proofs.length,
          fetchCalls: observed.fetchCalls,
        };
        const effect = yield* buildLoaderEffect(state, host, kind, options, observed.httpLayer);
        const outcome = yield* Effect.exit(effect);
        ctx.lastCall = snapshotCall(
          state,
          host,
          buildTargetPathMatcher(kind, options),
          outcome,
          starts,
        );
      }),
    );
  },

  startFetch(name: string, host: HostRef, kind: LoaderKind, options: FetchOptions = {}): StoryStep {
    return doStep(`start ${kind} fetch '${name}' on ${host.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = getContext(state);
        const fakeHost = state.host(host);
        const observed = makeObservedFetchLayer(state);
        const hostReqStart = fakeHost.httpRequests.length;
        const relayConnectStart = state.relay.connectCalls.length;
        const proofStart = state.dpopSigner.proofs.length;
        const effect = yield* buildLoaderEffect(state, host, kind, options, observed.httpLayer);
        const fiber = yield* Effect.forkScoped(effect, { startImmediately: true });
        ctx.pendingCalls.set(name, {
          host,
          matchPath: buildTargetPathMatcher(kind, options),
          fiber,
          hostReqStart,
          relayConnectStart,
          proofStart,
          fetchCalls: observed.fetchCalls,
        });
      }),
    );
  },

  loadThreadSnapshot(host: HostRef): StoryStep {
    return doStep(`ThreadSnapshotLoader.load on ${host.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = getContext(state);
        const fakeHost = state.host(host);
        const starts = {
          hostReqStart: fakeHost.httpRequests.length,
          relayConnectStart: state.relay.connectCalls.length,
          proofStart: state.dpopSigner.proofs.length,
          fetchCalls: [] as ReadonlyArray<ObservedFetchCall>,
        };
        const loader = Context.get(
          state.runtimeContext(),
          ThreadSnapshotLoader.ThreadSnapshotLoader,
        );
        const outcome = yield* Effect.exit(
          loader.load(getStaleRelayPrepared(ctx, host), THREAD.projection.thread.id),
        );
        ctx.lastCall = snapshotCall(
          state,
          host,
          (pathname) => pathname === BOUNDED_PATH,
          outcome,
          starts,
        );
      }),
    );
  },

  resolveDeviceHub(host: HostRef, options: { readonly hubBasePath: string }): StoryStep {
    return doStep(`resolveDeviceHubAccess on ${host.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = getContext(state);
        const fakeHost = state.host(host);
        const starts = {
          hostReqStart: fakeHost.httpRequests.length,
          relayConnectStart: state.relay.connectCalls.length,
          proofStart: state.dpopSigner.proofs.length,
          fetchCalls: [] as ReadonlyArray<ObservedFetchCall>,
        };
        const outcome = yield* resolveDeviceHubAccess({
          prepared: getStaleRelayPrepared(ctx, host),
          hubBasePath: options.hubBasePath,
        }).pipe(Effect.provide(state.runtimeLayer()), Effect.exit);
        ctx.lastCall = snapshotCall(
          state,
          host,
          (pathname) => pathname.startsWith("/api/auth/websocket-ticket"),
          outcome,
          starts,
        );
      }),
    );
  },

  fetchConnectedSession(host: HostRef, options: { readonly timeoutMs: number }): StoryStep {
    return doStep(
      `executeConnectedEnvironmentHttpRequest(session) on ${host.environmentId}`,
      (state) =>
        Effect.gen(function* () {
          const ctx = getContext(state);
          const fakeHost = state.host(host);
          const starts = {
            hostReqStart: fakeHost.httpRequests.length,
            relayConnectStart: state.relay.connectCalls.length,
            proofStart: state.dpopSigner.proofs.length,
            fetchCalls: [] as ReadonlyArray<ObservedFetchCall>,
          };
          const outcome = yield* state
            .registry()
            .run(
              host.environmentId,
              executeConnectedEnvironmentHttpRequest({
                method: "GET",
                url: (urls) => urls.session(),
                timeoutMs: options.timeoutMs,
                group: "auth",
                request: ({ client, headers }) => client.session({ headers }),
              }),
            )
            .pipe(Effect.provide(state.runtimeLayer()), Effect.exit);
          ctx.lastCall = snapshotCall(
            state,
            host,
            (pathname) => pathname === "/api/auth/session",
            outcome,
            starts,
          );
        }),
    );
  },

  startConnectedSession(
    name: string,
    host: HostRef,
    options: { readonly timeoutMs: number },
  ): StoryStep {
    return doStep(`start connected session '${name}' on ${host.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = getContext(state);
        const fakeHost = state.host(host);
        const hostReqStart = fakeHost.httpRequests.length;
        const relayConnectStart = state.relay.connectCalls.length;
        const proofStart = state.dpopSigner.proofs.length;
        const effect = state
          .registry()
          .run(
            host.environmentId,
            executeConnectedEnvironmentHttpRequest({
              method: "GET",
              url: (urls) => urls.session(),
              timeoutMs: options.timeoutMs,
              group: "auth",
              request: ({ client, headers }) => client.session({ headers }),
            }),
          )
          .pipe(Effect.provide(state.runtimeLayer()));
        const fiber = yield* Effect.forkScoped(effect, { startImmediately: true });
        ctx.pendingCalls.set(name, {
          host,
          matchPath: (pathname) => pathname === "/api/auth/session",
          fiber,
          hostReqStart,
          relayConnectStart,
          proofStart,
          fetchCalls: [],
        });
      }),
    );
  },

  startDetachedSession(
    name: string,
    host: HostRef,
    options: { readonly timeoutMs: number },
  ): StoryStep {
    return doStep(`start detached session '${name}' on ${host.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = getContext(state);
        const fakeHost = state.host(host);
        const prepared =
          ctx.capturedPrepared.get(host.environmentId) ??
          (yield* state.currentPrepared(host.environmentId));
        if (prepared === undefined) {
          throw new Error(`HttpAuth: no currentPrepared connection for '${host.environmentId}'`);
        }
        const hostReqStart = fakeHost.httpRequests.length;
        const relayConnectStart = state.relay.connectCalls.length;
        const proofStart = state.dpopSigner.proofs.length;
        const effect = executeAuthenticatedEnvironmentHttpRequest({
          prepared,
          signer: Option.none(),
          method: "GET",
          url: (urls) => urls.session(),
          timeoutMs: options.timeoutMs,
          group: "auth",
          request: ({ client, headers }) => client.session({ headers }),
        }).pipe(Effect.provide(state.runtimeLayer()));
        const fiber = yield* Effect.forkScoped(effect, { startImmediately: true });
        ctx.pendingCalls.set(name, {
          host,
          matchPath: (pathname) => pathname === "/api/auth/session",
          fiber,
          hostReqStart,
          relayConnectStart,
          proofStart,
          fetchCalls: [],
        });
      }),
    );
  },

  awaitRequestReceived(host: HostRef, kind: LoaderKind): StoryStep {
    return doStep(`await ${kind} request on ${host.environmentId}`, (state) =>
      Effect.gen(function* () {
        const gate = getContext(state).endpointGates.get(gateKey(host, kind));
        if (gate === undefined) {
          throw new Error(`HttpAuth: no gated handler for ${kind} on '${host.environmentId}'`);
        }
        yield* Queue.take(gate.requests);
      }),
    );
  },

  awaitNextRequestOrSettled(
    name: string,
    host: HostRef,
    kind: LoaderKind,
    options: { readonly expect: "sent" | "settled" },
  ): StoryStep {
    return expectStep(`'${name}' next ${kind} request or settled is ${options.expect}`, (state) =>
      Effect.gen(function* () {
        const ctx = getContext(state);
        const pending = ctx.pendingCalls.get(name);
        if (pending === undefined) {
          throw new Error(`HttpAuth: no pending call '${name}'`);
        }
        const gate = ctx.endpointGates.get(gateKey(host, kind));
        if (gate === undefined) {
          throw new Error(`HttpAuth: no gated handler for ${kind} on '${host.environmentId}'`);
        }
        const result = yield* Effect.raceFirst(
          Queue.take(gate.requests).pipe(Effect.as("sent" as const)),
          Fiber.await(pending.fiber).pipe(Effect.as("settled" as const)),
        );
        expect(result).toBe(options.expect);
      }),
    );
  },

  releaseGate(host: HostRef, kind: LoaderKind): StoryStep {
    return doStep(`release ${kind} gate on ${host.environmentId}`, (state) =>
      Effect.gen(function* () {
        const gate = getContext(state).endpointGates.get(gateKey(host, kind));
        if (gate === undefined) {
          throw new Error(`HttpAuth: no gated handler for ${kind} on '${host.environmentId}'`);
        }
        yield* Deferred.succeed(gate.gate, undefined);
      }),
    );
  },

  awaitPending(name: string): StoryStep {
    return doStep(`await pending call '${name}'`, (state) =>
      Effect.gen(function* () {
        const ctx = getContext(state);
        const pending = ctx.pendingCalls.get(name);
        if (pending === undefined) {
          throw new Error(`HttpAuth: no pending call '${name}'`);
        }
        ctx.pendingCalls.delete(name);
        const outcome = yield* Fiber.await(pending.fiber);
        ctx.lastCall = snapshotCall(state, pending.host, pending.matchPath, outcome, {
          hostReqStart: pending.hostReqStart,
          relayConnectStart: pending.relayConnectStart,
          proofStart: pending.proofStart,
          fetchCalls: pending.fetchCalls,
        });
      }),
    );
  },

  holdRegistryLock(host: HostRef): StoryStep {
    return doStep(`hold real EnvironmentRegistry lock via ${host.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = getContext(state);
        const fakeHost = state.host(host);
        const current = yield* state.currentPrepared(host.environmentId);
        if (current !== undefined) {
          ctx.capturedPrepared.set(host.environmentId, current);
        }
        const lockEntered = yield* Deferred.make<void>();
        const releaseLock = yield* Deferred.make<void>();
        state.storage.beforeRegister = () =>
          Deferred.succeed(lockEntered, undefined).pipe(
            Effect.andThen(Deferred.await(releaseLock)),
            Effect.andThen(
              Effect.fail(
                new Persistence.ConnectionPersistenceError({
                  operation: "register-connection",
                  message: "release test lease lock",
                }),
              ),
            ),
          );
        const connectionId = `bearer:${host.environmentId}:${fakeHost.httpBaseUrl}`;
        const holder = yield* state
          .registry()
          .register(
            new BearerConnectionRegistration({
              target: new BearerConnectionTarget({
                environmentId: host.environmentId,
                label: fakeHost.descriptor.label,
                connectionId,
              }),
              profile: new BearerConnectionProfile({
                connectionId,
                environmentId: host.environmentId,
                label: fakeHost.descriptor.label,
                httpBaseUrl: fakeHost.httpBaseUrl,
                wsBaseUrl: fakeHost.wsBaseUrl,
              }),
              credential: new BearerConnectionCredential({ token: "bearer-token-1" }),
            }),
          )
          .pipe(Effect.exit, Effect.forkScoped({ startImmediately: true }));
        yield* Deferred.await(lockEntered);
        ctx.registryLock = {
          release: Effect.gen(function* () {
            state.storage.beforeRegister = undefined;
            yield* Deferred.succeed(releaseLock, undefined);
            yield* Fiber.await(holder);
          }),
        };
        yield* Effect.addFinalizer(() =>
          Effect.suspend(() => {
            if (ctx.registryLock === undefined) return Effect.void;
            const current = ctx.registryLock;
            ctx.registryLock = undefined;
            return current.release;
          }),
        );
      }),
    );
  },

  releaseRegistryLock(): StoryStep {
    return doStep("release EnvironmentRegistry lock", (state) =>
      Effect.gen(function* () {
        const ctx = getContext(state);
        const lock = ctx.registryLock;
        if (lock === undefined) {
          throw new Error("HttpAuth: no registry lock is currently held");
        }
        ctx.registryLock = undefined;
        yield* lock.release;
      }),
    );
  },

  markDescriptors(host: HostRef): StoryStep {
    return doStep(`record descriptor check baseline on ${host.environmentId}`, (state) => {
      getContext(state).descriptorBaselines.set(
        host.environmentId,
        descriptorCount(state.host(host)),
      );
    });
  },

  expectDescriptorChecks(
    host: HostRef,
    expectedDelta: number,
    options?: { readonly generation?: number },
  ): StoryStep {
    return expectStep(
      `${host.environmentId} performed ${expectedDelta} origin descriptor check(s)`,
      (state) =>
        Effect.gen(function* () {
          const baseline = getContext(state).descriptorBaselines.get(host.environmentId) ?? 0;
          expect(descriptorCount(state.host(host))).toBe(baseline + expectedDelta);
          if (options?.generation !== undefined) {
            expect((yield* state.currentState(host.environmentId))?.generation).toBe(
              options.generation,
            );
          }
        }),
    );
  },

  expectDirectDpopPrepared(host: HostRef): StoryStep {
    return expectStep(`${host.environmentId} prepared connection is direct DPoP`, (state) =>
      Effect.gen(function* () {
        const prepared = yield* state.currentPrepared(host.environmentId);
        expect(prepared?.httpAuthorization?._tag).toBe("Dpop");
        expect(
          prepared?.httpAuthorization?._tag === "Dpop" &&
            prepared.httpAuthorization.directConnection !== undefined,
        ).toBe(true);
      }),
    );
  },

  expectLoaderAuthorizedViaRelay(
    host: HostRef,
    kind: LoaderKind,
    options: { readonly origin: string },
  ): StoryStep {
    return expectStep(`${kind} authorized via relay at ${options.origin}`, (state) => {
      const ctx = getContext(state);
      const call = requireLastCall(state);
      const loader = LOADER_BY_KIND[kind];

      expect(Exit.isSuccess(call.outcome)).toBe(true);
      if (Exit.isSuccess(call.outcome)) {
        expect(call.outcome.value).toEqual(loader.expected);
      }

      expect(call.targetRequests).toHaveLength(1);
      const req = call.targetRequests[0]!;
      const url = new URL(req.url);
      expect(url.origin).toBe(options.origin);
      expect(url.pathname).toBe(loader.path);
      expect(req.method).toBe(loader.method);

      const issuedToken = extractDpopToken(req.headers.authorization);
      expect(issuedToken).not.toBe("expired-token");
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
      if (kind === "thread-history") {
        expect(url.searchParams.get("cursor")).toBe("older-page");
      }

      expect(state.dpopSigner.proofs.filter((p) => p.url === req.url)).toEqual([
        { method: loader.method, url: req.url, accessToken: issuedToken },
      ]);
      expect(getStaleRelayPrepared(ctx, host).httpAuthorization).toMatchObject({
        accessToken: "expired-token",
      });
    });
  },

  expectRelayConnects(
    expectedTotal: number,
    options?: { readonly environmentId?: EnvironmentId },
  ): StoryStep {
    return expectStep(`relay /connect called ${expectedTotal} time(s) in total`, (state) => {
      expect(state.relay.connectCalls).toHaveLength(expectedTotal);
      if (options?.environmentId !== undefined) {
        expect(state.relay.connectCalls[0]?.environmentId).toBe(options.environmentId);
      }
    });
  },

  expectNoRequestsToOrigin(host: HostRef, forbiddenOrigin: string): StoryStep {
    return expectStep(`no requests sent to ${forbiddenOrigin}`, (state) => {
      expect(
        state.host(host).httpRequests.filter((r) => new URL(r.url).origin === forbiddenOrigin),
      ).toHaveLength(0);
    });
  },

  expectSuccess(expected: unknown, options?: { readonly match?: boolean }): StoryStep {
    return expectStep("last HTTP auth call succeeded", (state) => {
      const call = requireLastCall(state);
      if (!Exit.isSuccess(call.outcome)) {
        throw new Error(
          `Expected HTTP auth call to succeed, but failed with: ${Cause.pretty(call.outcome.cause)}`,
        );
      }
      if (options?.match === true) {
        expect(call.outcome.value).toMatchObject(expected as Record<string, unknown>);
      } else {
        expect(call.outcome.value).toEqual(expected);
      }
    });
  },

  expectFailure(
    expected: Record<string, unknown>,
    options?: { readonly deniesScope?: AuthEnvironmentScope },
  ): StoryStep {
    return expectStep(
      `last HTTP auth call failed${typeof expected._tag === "string" ? ` with ${expected._tag}` : ""}`,
      (state) => {
        const call = requireLastCall(state);
        if (!Exit.isFailure(call.outcome)) {
          throw new Error(
            `Expected HTTP auth call to fail, but succeeded with: ${JSON.stringify(call.outcome.value)}`,
          );
        }
        const errorOpt = Cause.findErrorOption(call.outcome.cause);
        if (Option.isNone(errorOpt)) {
          throw new Error(
            `Expected typed failure, got defect/interrupt: ${Cause.pretty(call.outcome.cause)}`,
          );
        }
        const error = errorOpt.value;
        expect(error).toMatchObject(expected);
        if (options?.deniesScope !== undefined) {
          expect(
            sessionDeniesScope(
              AsyncResult.failure<AuthSessionState, unknown>(Cause.fail(error)),
              options.deniesScope,
            ),
          ).toBe(true);
        }
      },
    );
  },

  expectLastCall(options: ExpectLastCallOptions): StoryStep {
    return expectStep("last HTTP auth call transport and DPoP assertions", (state) => {
      const call = requireLastCall(state);

      if (options.requestCount !== undefined) {
        expect(call.targetRequests).toHaveLength(options.requestCount);
      }
      if (options.hostRequestCount !== undefined) {
        expect(call.allHostRequests).toHaveLength(options.hostRequestCount);
      }
      if (options.relayConnects !== undefined) {
        expect(call.relayConnects).toHaveLength(options.relayConnects);
      }
      if (options.tokenExchanges !== undefined) {
        expect(call.tokenExchanges).toHaveLength(options.tokenExchanges);
      }
      if (options.dpopProofCount !== undefined) {
        expect(call.dpopProofs).toHaveLength(options.dpopProofCount);
      }
      if (options.urls !== undefined) {
        expect(call.targetRequests.map((r) => r.url)).toEqual(options.urls);
      }
      if (options.pathnameContains !== undefined) {
        expect(call.targetRequests).toHaveLength(1);
        expect(new URL(call.targetRequests[0]!.url).pathname).toContain(options.pathnameContains);
      }
      if (Object.hasOwn(options, "authorizationHeader")) {
        expect(call.targetRequests).toHaveLength(1);
        expect(call.targetRequests[0]!.headers.authorization).toBe(options.authorizationHeader);
      }
      if (Object.hasOwn(options, "fetchCredentials")) {
        expect(call.fetchCalls).toHaveLength(1);
        expect(call.fetchCalls[0]!.credentials).toBe(options.fetchCredentials);
      }
      if (options.freshDpopTokenOnRetry === true) {
        const [first, second] = call.targetRequests;
        expect(extractDpopToken(second?.headers.authorization)).not.toBe(
          extractDpopToken(first?.headers.authorization),
        );
      }
      if (options.distinctDpopProofs === true) {
        const [first, second] = call.targetRequests;
        expect(first?.headers.dpop).toBeDefined();
        expect(second?.headers.dpop).toBeDefined();
        expect(second?.headers.dpop).not.toBe(first?.headers.dpop);
      }
      if (options.preservedBody === true) {
        const [first, second] = call.targetRequests;
        expect(second?.body).toEqual(first?.body);
      }
      if (options.proofForLastUrl !== undefined) {
        const lastReq = call.targetRequests.at(-1)!;
        const token = extractDpopToken(lastReq.headers.authorization);
        expect(state.dpopSigner.proofs.filter((p) => p.url === lastReq.url)).toEqual([
          { method: options.proofForLastUrl.method, url: lastReq.url, accessToken: token },
        ]);
      }
      if (options.proofsForAllUrls !== undefined) {
        const firstToken =
          options.proofsForAllUrls.sameAccessToken === true
            ? extractDpopToken(call.targetRequests[0]?.headers.authorization)
            : undefined;
        const expectedProofs = call.targetRequests.map((req) => ({
          method: options.proofsForAllUrls!.method,
          url: req.url,
          accessToken: firstToken ?? extractDpopToken(req.headers.authorization),
        }));
        const targetUrls = new Set(call.targetRequests.map((r) => r.url));
        expect(call.dpopProofs.filter((p) => targetUrls.has(p.url))).toEqual(expectedProofs);
      }
      if (options.abortedFlags !== undefined) {
        expect(call.targetRequests.map((r) => r.aborted)).toEqual(options.abortedFlags);
      }
      if (options.proofOriginsExcluded !== undefined) {
        const excluded = new Set(options.proofOriginsExcluded);
        expect(call.dpopProofs.filter((proof) => excluded.has(new URL(proof.url).origin))).toEqual(
          [],
        );
      }
    });
  },
};
