import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
  ProjectId,
  ThreadId,
  type AuthSessionState,
  type OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadBoundedSnapshot,
  OrchestrationV2ThreadDetailSnapshot,
  type OrchestrationV2ThreadHistoryPage,
  OrchestrationV2ThreadTranscript,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { FetchHttpClient, type HttpClient } from "effect/http";
import { AsyncResult } from "effect/reactivity";

import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  DpopConnectionCredential,
} from "../src/connection/catalog.ts";
import {
  BearerConnectionTarget,
  RelayConnectionTarget,
  type PreparedConnection,
  type PreparedHttpAuthorization,
} from "../src/connection/model.ts";
import * as Persistence from "../src/platform/persistence.ts";
import * as ManagedRelay from "../src/relay/managedRelay.ts";
import * as RpcHttp from "../src/rpc/http.ts";
import { type RemoteEnvironmentRequestError } from "../src/rpc/http.ts";
import { fetchEnvironmentBoundedThreadSnapshot } from "../src/state/boundedThreadSnapshotHttp.ts";
import { resolveDeviceHubAccess } from "../src/state/deviceHubAccess.ts";
import {
  executeAuthenticatedEnvironmentHttpRequest,
  executeConnectedEnvironmentHttpRequest,
} from "../src/state/environmentHttpAuth.ts";
import { v2Projection } from "../src/state/orchestrationV2TestFixtures.ts";
import * as PullRequestDiffLoader from "../src/state/pullRequestDiffHttp.ts";
import { fetchEnvironmentSessionState, sessionDeniesScope } from "../src/state/session.ts";
import { fetchEnvironmentShellSnapshot } from "../src/state/shellSnapshotHttp.ts";
import { fetchEnvironmentThreadHistoryPage } from "../src/state/threadHistoryHttp.ts";
import * as ThreadSnapshotLoader from "../src/state/threadSnapshotHttp.ts";
import { fetchEnvironmentThreadTranscript } from "../src/state/threadTranscriptHttp.ts";
import type { FakeHost } from "../testkit/FakeHost.ts";
import * as Story from "../testkit/story/Story.ts";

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

function credentialRejectedResponse(reason = "invalid_credential") {
  return Response.json(
    {
      _tag: "EnvironmentAuthInvalidError",
      code: "auth_invalid",
      reason,
      traceId: "trace-rejected",
    },
    { status: 401 },
  );
}

function makeStaleRelayPrepared(environmentId: EnvironmentId): PreparedConnection {
  const target = new RelayConnectionTarget({ environmentId, label: "Remote environment" });
  return {
    environmentId: target.environmentId,
    label: target.label,
    httpBaseUrl: PREVIOUS_ORIGIN,
    socketUrl: "wss://previous.example.test/ws",
    httpAuthorization: { _tag: "Dpop", accessToken: "expired-token", expiresAtEpochMs: 0 },
    target,
  };
}

function makeRuntimeAuthInput(state: Story.ClientStoryState, prepared: PreparedConnection) {
  return {
    prepared,
    signer: Option.some(Context.get(state.runtimeContext(), ManagedRelay.ManagedRelayDpopSigner)),
    remoteAuthorization: Option.some(state.auth()),
  };
}

function makeObservedFetchLayer(state: Story.ClientStoryState) {
  const fetchCalls: Array<{
    readonly url: string;
    readonly credentials: RequestCredentials | undefined;
  }> = [];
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
}

function extractDpopToken(authorizationHeader: string | undefined): string {
  expect(authorizationHeader?.startsWith("DPoP ")).toBe(true);
  return authorizationHeader!.slice("DPoP ".length);
}

const nextRequestOrSettled = (requests: Queue.Queue<number>, load: Fiber.Fiber<unknown, unknown>) =>
  Effect.raceFirst(
    Queue.take(requests).pipe(Effect.as("sent" as const)),
    Fiber.await(load).pipe(Effect.as("settled" as const)),
  );

const yieldTurns = (turns = 6) =>
  Effect.forEach(Array.from({ length: turns }), () => Effect.yieldNow, { discard: true });

const descriptorCount = (fakeHost: FakeHost) =>
  fakeHost.httpRequests.filter((r) => r.pathname === "/.well-known/t3/environment").length;

const requestsByPath = (fakeHost: FakeHost, pathname: string, fromIndex = 0) =>
  fakeHost.httpRequests.slice(fromIndex).filter((r) => r.pathname === pathname);

type RuntimeHttpInput = ReturnType<typeof makeRuntimeAuthInput>;

const LOADERS: ReadonlyArray<{
  readonly name: string;
  readonly method: string;
  readonly path: string;
  readonly response: unknown;
  readonly expected: unknown;
  readonly load: (
    input: RuntimeHttpInput,
  ) => Effect.Effect<
    unknown,
    RemoteEnvironmentRequestError | PullRequestDiffLoader.PullRequestDiffCredentialRejectedError,
    HttpClient.HttpClient
  >;
}> = [
  {
    name: "PR diff",
    method: "POST",
    path: "/api/pull-requests/diff",
    response: DIFF_RESULT,
    expected: DIFF_RESULT,
    load: (input) =>
      PullRequestDiffLoader.fetchEnvironmentPullRequestDiff({ ...input, diff: DIFF }),
  },
  {
    name: "session permissions",
    method: "GET",
    path: "/api/auth/session",
    response: SESSION,
    expected: SESSION,
    load: fetchEnvironmentSessionState,
  },
  {
    name: "shell snapshot",
    method: "GET",
    path: "/api/orchestration/shell",
    response: SHELL,
    expected: SHELL,
    load: fetchEnvironmentShellSnapshot,
  },
  {
    name: "thread transcript",
    method: "GET",
    path: `/api/orchestration/threads/${TRANSCRIPT.threadId}/transcript`,
    response: encodeThreadTranscript(TRANSCRIPT),
    expected: TRANSCRIPT,
    load: (input) => fetchEnvironmentThreadTranscript({ ...input, threadId: TRANSCRIPT.threadId }),
  },
  {
    name: "bounded thread snapshot",
    method: "GET",
    path: BOUNDED_PATH,
    response: encodeBoundedSnapshot(BOUNDED_THREAD),
    expected: BOUNDED_THREAD,
    load: (input) =>
      fetchEnvironmentBoundedThreadSnapshot({ ...input, threadId: THREAD.projection.thread.id }),
  },
  {
    name: "older thread history",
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
];

describe("Spec: Authenticated Environment HTTP Requests", () => {
  it.effect(
    "authorizes all HTTP loaders and percent-encoded MCP thread IDs via current relay",
    () => {
      const host = Story.Host.define("env-http-loaders", {
        label: "Remote environment",
        httpBaseUrl: CURRENT_ORIGIN,
        aliasOrigins: [PREVIOUS_ORIGIN],
        dpopEnabled: true,
      });
      const stalePrepared = makeStaleRelayPrepared(host.environmentId);

      const story = Story.make({
        name: "relay-http-loaders-and-mcp-encoding",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [host],
      });

      return story(
        Story.Relay.linkHost(host, { httpBaseUrl: CURRENT_ORIGIN }),
        Story.Host.configure(host, "serve all HTTP loader endpoints and MCP bounded route", (h) => {
          for (const loader of LOADERS) {
            h.setHttpHandler(loader.path, () => Effect.succeed(Response.json(loader.response)));
          }
          h.setHttpPatternHandler(
            "bounded-mcp",
            (pathname) => pathname.includes("/mcp%3A") && pathname.endsWith("/bounded"),
            () => Effect.succeed(Response.json(encodeBoundedSnapshot(BOUNDED_THREAD))),
          );
        }),
        Story.do("run all 6 HTTP loaders and MCP bounded snapshot against relay auth", (state) =>
          Effect.gen(function* () {
            const fakeHost = state.host(host);
            const observed = makeObservedFetchLayer(state);

            for (const loader of LOADERS) {
              const result = yield* loader
                .load(makeRuntimeAuthInput(state, stalePrepared))
                .pipe(Effect.provide(observed.httpLayer));

              expect(result).toEqual(loader.expected);
              const targetRequests = requestsByPath(fakeHost, loader.path);
              expect(targetRequests).toHaveLength(1);
              const req = targetRequests[0]!;
              const url = new URL(req.url);
              expect(url.origin).toBe(CURRENT_ORIGIN);
              expect(url.pathname).toBe(loader.path);
              expect(req.method).toBe(loader.method);

              const issuedToken = extractDpopToken(req.headers.authorization);
              expect(issuedToken).not.toBe("expired-token");
              expect(req.headers.dpop).toBeDefined();
              expect(observed.fetchCalls.find((c) => c.url === req.url)).toMatchObject({
                url: req.url,
                credentials: undefined,
              });

              if (loader.path.startsWith("/api/orchestration/")) {
                expect(req.headers[ORCHESTRATION_PROTOCOL_HEADER.toLowerCase()]).toBe(
                  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
                );
              }
              if (loader.name === "older thread history") {
                expect(url.searchParams.get("cursor")).toBe("older-page");
              }

              expect(state.dpopSigner.proofs.filter((p) => p.url === req.url)).toEqual([
                { method: loader.method, url: req.url, accessToken: issuedToken },
              ]);
              expect(stalePrepared.httpAuthorization).toMatchObject({
                accessToken: "expired-token",
              });
            }

            expect(state.relay.connectCalls).toHaveLength(1);
            expect(state.relay.connectCalls[0]?.environmentId).toBe(host.environmentId);
            expect(
              fakeHost.httpRequests.filter((r) => new URL(r.url).origin === PREVIOUS_ORIGIN),
            ).toHaveLength(0);

            yield* fetchEnvironmentBoundedThreadSnapshot({
              ...makeRuntimeAuthInput(state, stalePrepared),
              threadId: MCP_THREAD_ID,
            }).pipe(Effect.provide(state.runtimeLayer()));

            const mcpRequests = fakeHost.httpRequests.filter(
              (r) => r.pathname.includes("/mcp%3A") && r.pathname.endsWith("/bounded"),
            );
            expect(mcpRequests).toHaveLength(1);
            const sent = mcpRequests[0]!.url;
            expect(new URL(sent).pathname).toContain("/mcp%3A3534bc83-");
            const token = extractDpopToken(mcpRequests[0]!.headers.authorization);
            expect(state.dpopSigner.proofs.filter((p) => p.url === sent)).toEqual([
              { method: "GET", url: sent, accessToken: token },
            ]);
          }),
        ),
      );
    },
  );

  it.effect(
    "renews on 401 with origin rotation, skips non-renewable errors, and enforces direct vs relay DPoP 401 matrix",
    () => {
      const relayHost = Story.Host.define("env-http-relay-401", {
        label: "Remote environment",
        httpBaseUrl: CURRENT_ORIGIN,
        aliasOrigins: [PREVIOUS_ORIGIN, RENEWED_ORIGIN],
        dpopEnabled: true,
      });
      const directHost = Story.Host.define("env-http-direct-401", {
        label: "Direct DPoP environment",
        httpBaseUrl: DIRECT_ORIGIN,
        dpopEnabled: true,
      });
      const staleRelayPrepared = makeStaleRelayPrepared(relayHost.environmentId);

      const story = Story.make({
        name: "dpop-401-renewal-rotation-and-diagnosis-matrix",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [relayHost, directHost],
      });

      return story(
        Story.Relay.linkHost(relayHost, { httpBaseUrl: CURRENT_ORIGIN }),
        Story.Client.pair(directHost),
        Story.Client.awaitConnected(directHost, { minGeneration: 1 }),
        Story.do(
          "rotate origin on relay 401, renew ThreadSnapshotLoader, and handle persistent/non-renewable errors",
          (state) =>
            Effect.gen(function* () {
              const fakeRelay = state.host(relayHost);
              const runDiff = () =>
                PullRequestDiffLoader.fetchEnvironmentPullRequestDiff({
                  ...makeRuntimeAuthInput(state, staleRelayPrepared),
                  diff: DIFF,
                }).pipe(Effect.provide(state.runtimeLayer()));

              let diffAttempt = 0;
              fakeRelay.setHttpHandler("/api/pull-requests/diff", () =>
                Effect.sync(() => {
                  diffAttempt += 1;
                  if (diffAttempt === 1) {
                    state.relay.linkHost(fakeRelay, { httpBaseUrl: RENEWED_ORIGIN });
                    return credentialRejectedResponse();
                  }
                  return Response.json(DIFF_RESULT);
                }),
              );

              const diffResult = yield* runDiff();

              expect(diffResult).toEqual(DIFF_RESULT);
              expect(state.relay.connectCalls).toHaveLength(2);
              const rotatedCalls = requestsByPath(fakeRelay, "/api/pull-requests/diff");
              expect(rotatedCalls.map((c) => c.url)).toEqual([
                `${CURRENT_ORIGIN}/api/pull-requests/diff`,
                `${RENEWED_ORIGIN}/api/pull-requests/diff`,
              ]);
              const [firstDiff, secondDiff] = rotatedCalls;
              const secondDiffToken = extractDpopToken(secondDiff!.headers.authorization);
              expect(secondDiffToken).not.toBe(extractDpopToken(firstDiff!.headers.authorization));
              expect(firstDiff!.headers.dpop).toBeDefined();
              expect(secondDiff!.headers.dpop).toBeDefined();
              expect(secondDiff!.headers.dpop).not.toBe(firstDiff!.headers.dpop);
              expect(secondDiff!.body).toEqual(firstDiff!.body);
              expect(
                state.dpopSigner.proofs.filter(
                  (p) => p.url === `${RENEWED_ORIGIN}/api/pull-requests/diff`,
                ),
              ).toEqual([
                {
                  method: "POST",
                  url: `${RENEWED_ORIGIN}/api/pull-requests/diff`,
                  accessToken: secondDiffToken,
                },
              ]);

              let boundedAttempt = 0;
              fakeRelay.setHttpHandler(BOUNDED_PATH, () =>
                Effect.sync(() =>
                  ++boundedAttempt === 1
                    ? credentialRejectedResponse()
                    : Response.json(encodeBoundedSnapshot(BOUNDED_THREAD)),
                ),
              );
              const connectsBeforeLoader = state.relay.connectCalls.length;
              const loaderResult = yield* Context.get(
                state.runtimeContext(),
                ThreadSnapshotLoader.ThreadSnapshotLoader,
              ).load(staleRelayPrepared, THREAD.projection.thread.id);

              expect(loaderResult).toEqual({
                _tag: "present",
                snapshot: {
                  ...THREAD,
                  latestLocalTurnOrdinal: BOUNDED_THREAD.latestLocalTurnOrdinal,
                },
                history: {
                  historyCursor: BOUNDED_THREAD.historyCursor,
                  hasMoreHistory: true,
                  latestLocalTurnOrdinal: BOUNDED_THREAD.latestLocalTurnOrdinal,
                },
              });
              const boundedCalls = requestsByPath(fakeRelay, BOUNDED_PATH);
              expect(boundedCalls).toHaveLength(2);
              expect(state.relay.connectCalls.length - connectsBeforeLoader).toBe(1);
              expect(extractDpopToken(boundedCalls[1]!.headers.authorization)).not.toBe(
                extractDpopToken(boundedCalls[0]!.headers.authorization),
              );

              const diffBeforePersistent = fakeRelay.httpRequests.length;
              const connectsBeforePersistent = state.relay.connectCalls.length;
              fakeRelay.setHttpHandler("/api/pull-requests/diff", () =>
                Effect.succeed(credentialRejectedResponse()),
              );
              const persistentErr = yield* runDiff().pipe(Effect.flip);

              expect(persistentErr).toMatchObject({
                _tag: "PullRequestDiffCredentialRejectedError",
                traceId: "trace-rejected",
              });
              expect(
                requestsByPath(fakeRelay, "/api/pull-requests/diff", diffBeforePersistent),
              ).toHaveLength(2);
              expect(state.relay.connectCalls.length - connectsBeforePersistent).toBe(1);

              const nonRenewable = [
                {
                  reply: () =>
                    Response.json(
                      {
                        _tag: "EnvironmentScopeRequiredError",
                        code: "insufficient_scope",
                        requiredScope: "orchestration:read",
                        traceId: "trace-scope",
                      },
                      { status: 403 },
                    ),
                  errorTag: "EnvironmentScopeRequiredError",
                },
                {
                  reply: () => credentialRejectedResponse("missing_credential"),
                  errorTag: "EnvironmentAuthInvalidError",
                },
              ] as const;

              for (const { reply, errorTag } of nonRenewable) {
                const reqStart = fakeRelay.httpRequests.length;
                const connectStart = state.relay.connectCalls.length;
                fakeRelay.setHttpHandler("/api/pull-requests/diff", () => Effect.sync(reply));

                const err = yield* runDiff().pipe(Effect.flip);

                expect(err._tag).toBe(errorTag);
                expect(requestsByPath(fakeRelay, "/api/pull-requests/diff", reqStart)).toHaveLength(
                  1,
                );
                expect(state.relay.connectCalls.length - connectStart).toBe(0);
              }
            }),
        ),
        Story.do("verify direct vs relay DPoP 401 diagnosis matrix", (state) =>
          Effect.gen(function* () {
            const matrix = [
              {
                direct: true,
                failure: { credentialFailureReason: "session_revoked" },
                retry: false,
              },
              { direct: true, failure: { dpopFailureReason: "key_mismatch" }, retry: false },
              { direct: true, failure: { reason: "missing_credential" }, retry: false },
              {
                direct: true,
                failure: { credentialFailureReason: "session_expired" },
                retry: true,
              },
              {
                direct: false,
                failure: { credentialFailureReason: "session_revoked" },
                retry: true,
              },
              { direct: false, failure: { dpopFailureReason: "key_mismatch" }, retry: true },
            ] as const;

            for (const { direct, failure, retry } of matrix) {
              const fakeHost = state.host(direct ? directHost : relayHost);
              const rejection = {
                _tag: "EnvironmentAuthInvalidError",
                code: "auth_invalid",
                reason: "invalid_credential",
                traceId: "trace-rejected",
                ...failure,
              };
              let attempt = 0;
              fakeHost.setHttpHandler("/api/orchestration/shell", () =>
                Effect.sync(() =>
                  ++attempt === 1
                    ? Response.json(rejection, { status: 401 })
                    : Response.json(SHELL),
                ),
              );
              if (direct) {
                // Fail /oauth/token on non-retried direct errors so a mistaken renewal would overwrite the diagnosis.
                fakeHost.setTokenExchangeBehavior(
                  retry ? null : { status: 401, reason: "invalid_credential" },
                );
              }

              const reqStart = fakeHost.httpRequests.length;
              const connectStart = state.relay.connectCalls.length;
              const prepared = direct
                ? (yield* state.currentPrepared(directHost.environmentId))!
                : staleRelayPrepared;
              if (direct) {
                expect(prepared.httpAuthorization?._tag).toBe("Dpop");
                expect(
                  prepared.httpAuthorization?._tag === "Dpop" &&
                    prepared.httpAuthorization.directConnection !== undefined,
                ).toBe(true);
              }

              const result = yield* fetchEnvironmentShellSnapshot(
                makeRuntimeAuthInput(state, prepared),
              ).pipe(Effect.provide(state.runtimeLayer()), Effect.result);

              expect(result).toMatchObject(
                retry
                  ? { _tag: "Success", success: SHELL }
                  : { _tag: "Failure", failure: rejection },
              );
              const shellCalls = requestsByPath(fakeHost, "/api/orchestration/shell", reqStart);
              expect(shellCalls).toHaveLength(retry ? 2 : 1);
              const tokenExchanges = requestsByPath(fakeHost, "/oauth/token", reqStart).length;
              if (direct) {
                expect(state.relay.connectCalls.length - connectStart).toBe(0);
                expect(tokenExchanges).toBe(retry ? 1 : 0);
              } else {
                expect(state.relay.connectCalls.length - connectStart).toBe(1);
                expect(tokenExchanges).toBe(1);
              }
              if (retry) {
                expect(extractDpopToken(shellCalls[1]!.headers.authorization)).not.toBe(
                  extractDpopToken(shellCalls[0]!.headers.authorization),
                );
              }
            }
          }),
        ),
      );
    },
  );

  it.effect(
    "handles session 200 recovery/rejection, timeouts, cookie/bearer skip, media ticket fallback, and renewal failure",
    () => {
      const host = Story.Host.define("env-http-session-and-fallbacks", {
        label: "Remote environment",
        httpBaseUrl: CURRENT_ORIGIN,
        aliasOrigins: [PREVIOUS_ORIGIN],
        dpopEnabled: true,
      });
      const stalePrepared = makeStaleRelayPrepared(host.environmentId);

      const story = Story.make({
        name: "session-200-timeouts-skip-media-ticket-and-renewal-failure",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [host],
      });

      return story(
        Story.Relay.linkHost(host, { httpBaseUrl: CURRENT_ORIGIN }),
        Story.do("skip relay for cookie/bearer and fall back on media WS ticket 404", (state) =>
          Effect.gen(function* () {
            const fakeHost = state.host(host);
            fakeHost.setHttpHandler("/api/auth/session", () =>
              Effect.succeed(Response.json(UNAUTHENTICATED_SESSION)),
            );

            const nonRelayCases: ReadonlyArray<{
              readonly authorization: PreparedHttpAuthorization | null;
              readonly expectedAuth: string | undefined;
              readonly expectedCredentials: RequestCredentials | undefined;
            }> = [
              { authorization: null, expectedAuth: undefined, expectedCredentials: "include" },
              {
                authorization: { _tag: "Bearer", token: "bearer-token" },
                expectedAuth: "Bearer bearer-token",
                expectedCredentials: undefined,
              },
            ];

            for (const { authorization, expectedAuth, expectedCredentials } of nonRelayCases) {
              const observed = makeObservedFetchLayer(state);
              const reqStart = fakeHost.httpRequests.length;
              const prepared: PreparedConnection = {
                ...stalePrepared,
                httpBaseUrl: CURRENT_ORIGIN,
                httpAuthorization: authorization,
              };
              const res = yield* fetchEnvironmentSessionState({
                prepared,
                signer: Option.none(),
              }).pipe(Effect.provide(observed.httpLayer));

              expect(res).toEqual(UNAUTHENTICATED_SESSION);
              const sessionCalls = requestsByPath(fakeHost, "/api/auth/session", reqStart);
              expect(sessionCalls).toHaveLength(1);
              expect(sessionCalls[0]!.headers.authorization).toBe(expectedAuth);
              expect(observed.fetchCalls).toHaveLength(1);
              expect(observed.fetchCalls[0]!.credentials).toBe(expectedCredentials);
              expect(state.relay.connectCalls).toHaveLength(0);
              expect(state.dpopSigner.proofs).toHaveLength(0);
            }

            fakeHost.setHttpHandler("/api/auth/websocket-ticket/media", () =>
              Effect.succeed(Response.json({ message: "Not Found" }, { status: 404 })),
            );
            const access = yield* resolveDeviceHubAccess({
              prepared: stalePrepared,
              hubBasePath: "/api/preview-stream",
            }).pipe(Effect.provide(state.runtimeLayer()));

            expect(access.query).toEqual({ wsTicket: "ws-ticket-1" });
            const ticketCalls = fakeHost.httpRequests.filter((r) =>
              r.pathname.startsWith("/api/auth/websocket-ticket"),
            );
            expect(ticketCalls.map((c) => c.url)).toEqual([
              `${CURRENT_ORIGIN}/api/auth/websocket-ticket/media`,
              `${CURRENT_ORIGIN}/api/auth/websocket-ticket`,
            ]);
            expect(ticketCalls[0]!.headers.dpop).toBeDefined();
            expect(ticketCalls[1]!.headers.dpop).toBeDefined();
            expect(ticketCalls[1]!.headers.dpop).not.toBe(ticketCalls[0]!.headers.dpop);
            const ticketToken = extractDpopToken(ticketCalls[0]!.headers.authorization);
            expect(
              state.dpopSigner.proofs.filter((p) =>
                p.url.startsWith(`${CURRENT_ORIGIN}/api/auth/websocket-ticket`),
              ),
            ).toEqual([
              {
                method: "POST",
                url: `${CURRENT_ORIGIN}/api/auth/websocket-ticket/media`,
                accessToken: ticketToken,
              },
              {
                method: "POST",
                url: `${CURRENT_ORIGIN}/api/auth/websocket-ticket`,
                accessToken: ticketToken,
              },
            ]);
            expect(state.relay.connectCalls).toHaveLength(1);
          }),
        ),
        Story.do(
          "recover or fail on unauthenticated 200 session, honor timeouts, and short-circuit renewal failure",
          (state) =>
            Effect.gen(function* () {
              const fakeHost = state.host(host);
              const runRelaySession = () =>
                fetchEnvironmentSessionState(makeRuntimeAuthInput(state, stalePrepared)).pipe(
                  Effect.provide(state.runtimeLayer()),
                );

              let recoverAttempt = 0;
              const recoverReqStart = fakeHost.httpRequests.length;
              const recoverConnectStart = state.relay.connectCalls.length;
              fakeHost.setHttpHandler("/api/auth/session", () =>
                Effect.sync(() =>
                  Response.json(++recoverAttempt === 1 ? UNAUTHENTICATED_SESSION : SESSION),
                ),
              );
              const recovered = yield* runRelaySession();

              expect(recovered).toEqual(SESSION);
              const recoverCalls = requestsByPath(fakeHost, "/api/auth/session", recoverReqStart);
              expect(recoverCalls).toHaveLength(2);
              expect(state.relay.connectCalls.length - recoverConnectStart).toBe(1);
              expect(extractDpopToken(recoverCalls[1]!.headers.authorization)).not.toBe(
                extractDpopToken(recoverCalls[0]!.headers.authorization),
              );

              const rejectReqStart = fakeHost.httpRequests.length;
              const rejectConnectStart = state.relay.connectCalls.length;
              fakeHost.setHttpHandler("/api/auth/session", () =>
                Effect.succeed(Response.json(UNAUTHENTICATED_SESSION)),
              );
              const rejectedErr = yield* runRelaySession().pipe(Effect.flip);

              expect(rejectedErr).toMatchObject({
                _tag: "RemoteEnvironmentAuthFetchError",
                message: "The environment rejected the renewed session authorization.",
              });
              expect(requestsByPath(fakeHost, "/api/auth/session", rejectReqStart)).toHaveLength(2);
              expect(state.relay.connectCalls.length - rejectConnectStart).toBe(1);
              expect(
                sessionDeniesScope(
                  AsyncResult.failure<AuthSessionState, typeof rejectedErr>(
                    Cause.fail(rejectedErr),
                  ),
                  "orchestration:read",
                ),
              ).toBe(true);

              const sessionRequests = yield* Queue.unbounded<number>();
              const allowSecondSession = yield* Deferred.make<void>();
              const slowSessionStart = fakeHost.httpRequests.length;
              let slowAttempt = 0;
              fakeHost.setHttpHandler("/api/auth/session", () =>
                Effect.gen(function* () {
                  const current = ++slowAttempt;
                  yield* Queue.offer(sessionRequests, current);
                  if (current === 1) return yield* Effect.never;
                  yield* Deferred.await(allowSecondSession);
                  return Response.json(SESSION);
                }),
              );
              const slowSession = yield* fetchEnvironmentSessionState({
                prepared: {
                  ...stalePrepared,
                  httpBaseUrl: CURRENT_ORIGIN,
                  httpAuthorization: { _tag: "Bearer", token: "bearer-token" },
                },
                signer: Option.none(),
                timeoutMs: 1_000,
              }).pipe(
                Effect.provide(state.runtimeLayer()),
                Effect.forkChild({ startImmediately: true }),
              );

              yield* Queue.take(sessionRequests);
              yield* TestClock.adjust("1 second");
              expect(yield* nextRequestOrSettled(sessionRequests, slowSession)).toBe("sent");
              yield* TestClock.adjust("1500 millis");
              yield* Deferred.succeed(allowSecondSession, undefined);
              expect(yield* Fiber.await(slowSession)).toStrictEqual(Exit.succeed(SESSION));
              expect(
                requestsByPath(fakeHost, "/api/auth/session", slowSessionStart).map(
                  (r) => r.aborted,
                ),
              ).toEqual([true, false]);

              const historyRequests = yield* Queue.unbounded<number>();
              const allowHistory = yield* Deferred.make<void>();
              let historyAttempt = 0;
              fakeHost.setHttpHandler(HISTORY_PATH, () =>
                Effect.gen(function* () {
                  yield* Queue.offer(historyRequests, ++historyAttempt);
                  yield* Deferred.await(allowHistory);
                  return Response.json(THREAD_HISTORY);
                }),
              );
              const slowHistory = yield* fetchEnvironmentThreadHistoryPage({
                ...makeRuntimeAuthInput(state, stalePrepared),
                threadId: THREAD.projection.thread.id,
                cursor: "older-page",
              }).pipe(
                Effect.provide(state.runtimeLayer()),
                Effect.forkChild({ startImmediately: true }),
              );
              yield* Queue.take(historyRequests);
              yield* TestClock.adjust("20 seconds");
              yield* Deferred.succeed(allowHistory, undefined);
              expect(yield* Fiber.await(slowHistory)).toStrictEqual(Exit.succeed(THREAD_HISTORY));
              const historyCalls = requestsByPath(fakeHost, HISTORY_PATH);
              expect(historyCalls).toHaveLength(1);
              expect(historyCalls[0]!.aborted).toBe(false);

              state.storage.dpopTokens.delete(host.environmentId);
              state.relay.environments.get(host.environmentId)!.connectFault = {
                kind: "unavailable",
                status: 503,
              };
              const httpBeforeUnavailable = fakeHost.httpRequests.length;
              const proofsBeforeUnavailable = state.dpopSigner.proofs.length;
              const unavailableErr = yield* runRelaySession().pipe(Effect.flip);

              expect(unavailableErr).toMatchObject({
                _tag: "RemoteEnvironmentAuthFetchError",
                message: "Could not authorize the environment request.",
                cause: { _tag: "ConnectionTransientError" },
              });
              expect(fakeHost.httpRequests.length).toBe(httpBeforeUnavailable);
              expect(
                state.dpopSigner.proofs
                  .slice(proofsBeforeUnavailable)
                  .filter(
                    (proof) =>
                      new URL(proof.url).origin === CURRENT_ORIGIN ||
                      new URL(proof.url).origin === PREVIOUS_ORIGIN,
                  ),
              ).toEqual([]);
              state.relay.environments.get(host.environmentId)!.connectFault = null;
            }),
        ),
      );
    },
  );

  it.effect(
    "enforces checkHttpOrigin discipline and bounds detached EnvironmentRegistry lookups at 5s",
    () => {
      const bearerHost = Story.Host.define("env-http-origin-bearer", {
        label: "Bearer host",
        httpBaseUrl: CURRENT_ORIGIN,
      });
      const relayHost = Story.Host.define("env-http-origin-relay", {
        label: "Relay host",
        httpBaseUrl: RELAYED_ORIGIN,
        dpopEnabled: true,
      });
      const directHost = Story.Host.define("env-http-origin-direct", {
        label: "Direct DPoP host",
        httpBaseUrl: DIRECT_ORIGIN,
        dpopEnabled: true,
      });

      const story = Story.make({
        name: "http-origin-check-discipline-and-registry-lease-bound",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [bearerHost, relayHost, directHost],
      });

      return story(
        Story.Client.registerBearer(bearerHost),
        Story.Client.awaitConnected(bearerHost, { minGeneration: 1 }),
        Story.Relay.linkHost(relayHost, { httpBaseUrl: RELAYED_ORIGIN }),
        Story.Client.registerRelay(relayHost),
        Story.Client.awaitConnected(relayHost, { minGeneration: 1 }),
        Story.Client.pair(directHost),
        Story.Client.awaitConnected(directHost, { minGeneration: 1 }),
        Story.do(
          "check origin on transport error only, never on HTTP 500 or stalled/failed DPoP renewal",
          (state) =>
            Effect.gen(function* () {
              const fakeBearer = state.host(bearerHost);
              const bearerPrepared = (yield* state.currentPrepared(bearerHost.environmentId))!;
              const runBearerSession = () =>
                state
                  .registry()
                  .run(
                    bearerHost.environmentId,
                    fetchEnvironmentSessionState({
                      prepared: bearerPrepared,
                      signer: Option.none(),
                      timeoutMs: 1_000,
                    }),
                  )
                  .pipe(Effect.provide(state.runtimeLayer()), Effect.flip);
              const runConnectedSession = (environmentId: EnvironmentId) =>
                state
                  .registry()
                  .run(
                    environmentId,
                    executeConnectedEnvironmentHttpRequest({
                      method: "GET",
                      url: (urls) => urls.session(),
                      timeoutMs: 1_000,
                      group: "auth",
                      request: ({ client, headers }) => client.session({ headers }),
                    }),
                  )
                  .pipe(Effect.provide(state.runtimeLayer()), Effect.flip);
              const expectNoOriginCheckOrReconnect = Effect.fn("expectNoOriginCheckOrReconnect")(
                function* (ref: Story.HostRef, baselineDescriptors: number) {
                  yield* yieldTurns();
                  expect(descriptorCount(state.host(ref))).toBe(baselineDescriptors);
                  expect((yield* state.currentState(ref.environmentId))?.generation).toBe(1);
                },
              );

              const bearerChecks = descriptorCount(fakeBearer);
              fakeBearer.setHttpHandler("/api/auth/session", () =>
                Effect.succeed(Response.json({ message: "boom" }, { status: 500 })),
              );
              expect((yield* runBearerSession())._tag).toBe(
                "RemoteEnvironmentAuthUndeclaredStatusError",
              );
              yield* yieldTurns();
              expect(descriptorCount(fakeBearer)).toBe(bearerChecks);

              fakeBearer.setHttpHandler("/api/auth/session", undefined);
              fakeBearer.endpointBehavior().httpNetworkError = true;
              expect((yield* runBearerSession())._tag).toBe("RemoteEnvironmentAuthFetchError");
              yield* yieldTurns();
              fakeBearer.endpointBehavior().httpNetworkError = false;
              expect(descriptorCount(fakeBearer)).toBe(bearerChecks + 1);

              const fakeRelay = state.host(relayHost);
              state.storage.dpopTokens.delete(relayHost.environmentId);
              const relayStall = yield* Deferred.make<void>();
              state.relay.environments.get(relayHost.environmentId)!.connectFault = {
                kind: "gate",
                gate: relayStall,
              };
              const relayDescriptors = descriptorCount(fakeRelay);
              const relaySessions = requestsByPath(fakeRelay, "/api/auth/session").length;
              const relayFiber = yield* runConnectedSession(relayHost.environmentId).pipe(
                Effect.forkChild({ startImmediately: true }),
              );
              yield* TestClock.adjust("1 second");
              expect((yield* Fiber.join(relayFiber))._tag).toBe(
                "RemoteEnvironmentAuthTimeoutError",
              );
              yield* expectNoOriginCheckOrReconnect(relayHost, relayDescriptors);
              expect(requestsByPath(fakeRelay, "/api/auth/session").length).toBe(relaySessions);
              state.relay.environments.get(relayHost.environmentId)!.connectFault = null;
              yield* Deferred.succeed(relayStall, undefined);

              const fakeDirect = state.host(directHost);
              const directPrepared = (yield* state.currentPrepared(directHost.environmentId))!;
              expect(directPrepared.httpAuthorization?._tag).toBe("Dpop");
              const directAuth =
                directPrepared.httpAuthorization?._tag === "Dpop"
                  ? directPrepared.httpAuthorization
                  : undefined;
              expect(directAuth?.directConnection).toBeDefined();
              state.storage.credentials.set(
                directAuth!.directConnection!.connectionId,
                new DpopConnectionCredential({
                  accessToken: directAuth!.accessToken,
                  expiresAtEpochMs: 0,
                }),
              );
              const directDescriptors = descriptorCount(fakeDirect);

              fakeDirect.setTokenExchangeBehavior({ status: 401, reason: "invalid_credential" });
              expect(yield* runConnectedSession(directHost.environmentId)).toMatchObject({
                _tag: "RemoteEnvironmentAuthFetchError",
                cause: { _tag: "ConnectionBlockedError", reason: "authentication" },
              });
              yield* expectNoOriginCheckOrReconnect(directHost, directDescriptors);

              fakeDirect.setTokenExchangeBehavior({ networkError: true });
              expect(yield* runConnectedSession(directHost.environmentId)).toMatchObject({
                _tag: "RemoteEnvironmentAuthFetchError",
                cause: { _tag: "ConnectionTransientError" },
              });
              yield* expectNoOriginCheckOrReconnect(directHost, directDescriptors);

              const directStall = yield* Deferred.make<void>();
              fakeDirect.setTokenExchangeBehavior({ gate: directStall });
              const directFiber = yield* runConnectedSession(directHost.environmentId).pipe(
                Effect.forkChild({ startImmediately: true }),
              );
              yield* TestClock.adjust("1 second");
              expect((yield* Fiber.join(directFiber))._tag).toBe(
                "RemoteEnvironmentAuthTimeoutError",
              );
              yield* expectNoOriginCheckOrReconnect(directHost, directDescriptors);
              fakeDirect.setTokenExchangeBehavior(null);
              yield* Deferred.succeed(directStall, undefined);
            }),
        ),
        // Clear the supervisor's 5s HTTP_ORIGIN_CHECK_COOLDOWN_MS before testing detached lease lookups.
        Story.advance("6 seconds"),
        Story.do(
          "bound detached EnvironmentRegistry lease lock at 5s (<5s control vs >=5s timeout)",
          (state) =>
            Effect.gen(function* () {
              const fakeBearer = state.host(bearerHost);
              const prepared = (yield* state.currentPrepared(bearerHost.environmentId))!;

              const holdRealRegistryLock = Effect.fn("holdRealRegistryLock")(function* () {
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
                const connectionId = `bearer:${bearerHost.environmentId}:${CURRENT_ORIGIN}`;
                const holder = yield* state
                  .registry()
                  .register(
                    new BearerConnectionRegistration({
                      target: new BearerConnectionTarget({
                        environmentId: bearerHost.environmentId,
                        label: fakeBearer.descriptor.label,
                        connectionId,
                      }),
                      profile: new BearerConnectionProfile({
                        connectionId,
                        environmentId: bearerHost.environmentId,
                        label: fakeBearer.descriptor.label,
                        httpBaseUrl: CURRENT_ORIGIN,
                        wsBaseUrl: fakeBearer.wsBaseUrl,
                      }),
                      credential: new BearerConnectionCredential({ token: "bearer-token-1" }),
                    }),
                  )
                  .pipe(Effect.exit, Effect.forkChild({ startImmediately: true }));
                yield* Deferred.await(lockEntered);
                return Effect.fn("release")(function* () {
                  state.storage.beforeRegister = undefined;
                  yield* Deferred.succeed(releaseLock, undefined);
                  yield* Fiber.await(holder);
                });
              });

              const triggerBearerTimeout = Effect.fn("triggerBearerTimeout")(function* () {
                fakeBearer.endpointBehavior().httpSilent = true;
                const fiber = yield* executeAuthenticatedEnvironmentHttpRequest({
                  prepared,
                  signer: Option.none(),
                  method: "GET",
                  url: (urls) => urls.session(),
                  timeoutMs: 1_000,
                  group: "auth",
                  request: ({ client, headers }) => client.session({ headers }),
                }).pipe(
                  Effect.provide(state.runtimeLayer()),
                  Effect.flip,
                  Effect.forkChild({ startImmediately: true }),
                );
                yield* TestClock.adjust("1 second");
                expect((yield* Fiber.join(fiber))._tag).toBe("RemoteEnvironmentAuthTimeoutError");
                fakeBearer.endpointBehavior().httpSilent = false;
              });

              const checksBeforeControl = descriptorCount(fakeBearer);
              const releaseControl = yield* holdRealRegistryLock();
              yield* triggerBearerTimeout();
              yield* releaseControl();
              yield* yieldTurns(8);
              expect(descriptorCount(fakeBearer)).toBe(checksBeforeControl + 1);

              yield* TestClock.adjust("6 seconds");
              yield* yieldTurns(4);

              const checksBeforeBounded = descriptorCount(fakeBearer);
              const releaseBounded = yield* holdRealRegistryLock();
              yield* triggerBearerTimeout();
              yield* TestClock.adjust("5 seconds");
              yield* yieldTurns(6);
              yield* releaseBounded();
              yield* yieldTurns(8);
              expect(descriptorCount(fakeBearer)).toBe(checksBeforeBounded);
            }),
        ),
      );
    },
  );
});
