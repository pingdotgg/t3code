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
  const target = new RelayConnectionTarget({
    environmentId,
    label: "Remote environment",
  });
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
  const httpLayer = Layer.merge(
    RpcHttp.layerRemoteHttpClient(observedFetch),
    Layer.succeed(FetchHttpClient.Fetch, observedFetch),
  );
  return { fetchCalls, httpLayer };
}

function extractDpopToken(authorizationHeader: string | undefined): string {
  expect(authorizationHeader).toBeDefined();
  expect(authorizationHeader?.startsWith("DPoP ")).toBe(true);
  return authorizationHeader!.slice("DPoP ".length);
}

function nextRequestOrSettled(requests: Queue.Queue<number>, load: Fiber.Fiber<unknown, unknown>) {
  return Effect.raceFirst(
    Queue.take(requests).pipe(Effect.as("sent" as const)),
    Fiber.await(load).pipe(Effect.as("settled" as const)),
  );
}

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
    path: `/api/orchestration/threads/${THREAD.projection.thread.id}/bounded`,
    response: encodeBoundedSnapshot(BOUNDED_THREAD),
    expected: BOUNDED_THREAD,
    load: (input) =>
      fetchEnvironmentBoundedThreadSnapshot({ ...input, threadId: THREAD.projection.thread.id }),
  },
  {
    name: "older thread history",
    method: "GET",
    path: `/api/orchestration/threads/${THREAD.projection.thread.id}/history`,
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
  it.effect.each(LOADERS)("uses current relay authorization and endpoint for $name", (loader) => {
    const host = Story.Host.define("env-http-loader", {
      label: "Remote environment",
      httpBaseUrl: CURRENT_ORIGIN,
      aliasOrigins: [PREVIOUS_ORIGIN],
      dpopEnabled: true,
    });
    const stalePrepared = makeStaleRelayPrepared(host.environmentId);

    const story = Story.make({
      name: `relay-http-loader-${loader.name}`,
      initialCloudAccount: { accountId: "account-1" },
      hosts: [host],
    });

    return story(
      Story.Relay.linkHost(host, { httpBaseUrl: CURRENT_ORIGIN }),
      Story.Host.configure(host, `serve ${loader.path}`, (fakeHost) => {
        fakeHost.setHttpHandler(loader.path, () => Effect.succeed(Response.json(loader.response)));
      }),
      Story.do(`load ${loader.name} through real relay authorization`, (state) =>
        Effect.gen(function* () {
          const observed = makeObservedFetchLayer(state);
          const result = yield* loader
            .load(makeRuntimeAuthInput(state, stalePrepared))
            .pipe(Effect.provide(observed.httpLayer));

          expect(result).toEqual(loader.expected);

          const targetRequests = state
            .host(host)
            .httpRequests.filter((request) => request.pathname === loader.path);
          expect(targetRequests).toHaveLength(1);
          const req = targetRequests[0]!;
          const url = new URL(req.url);
          expect(url.origin).toBe(CURRENT_ORIGIN);
          expect(url.pathname).toBe(loader.path);
          expect(req.method).toBe(loader.method);

          const issuedToken = extractDpopToken(req.headers.authorization);
          expect(issuedToken).not.toBe("expired-token");
          expect(req.headers.dpop).toBeDefined();

          const matchingFetch = observed.fetchCalls.find((call) => call.url === req.url);
          expect(matchingFetch).toBeDefined();
          expect(matchingFetch?.credentials).toBeUndefined();

          if (loader.path.startsWith("/api/orchestration/")) {
            expect(req.headers[ORCHESTRATION_PROTOCOL_HEADER.toLowerCase()]).toBe(
              ORCHESTRATION_PROTOCOL_VERSION_TEXT,
            );
          }

          expect(state.relay.connectCalls).toHaveLength(1);
          expect(state.relay.connectCalls[0]?.environmentId).toBe(host.environmentId);
          expect(
            state.host(host).httpRequests.filter((r) => new URL(r.url).origin === PREVIOUS_ORIGIN),
          ).toHaveLength(0);

          const matchingProofs = state.dpopSigner.proofs.filter((proof) => proof.url === req.url);
          expect(matchingProofs).toEqual([
            { method: loader.method, url: req.url, accessToken: issuedToken },
          ]);

          if (loader.name === "older thread history") {
            expect(url.searchParams.get("cursor")).toBe("older-page");
          }
          expect(stalePrepared.httpAuthorization).toMatchObject({ accessToken: "expired-token" });
        }),
      ),
    );
  });

  it.effect(
    "signs the sent URL for a bounded thread snapshot of a thread id that needs encoding",
    () => {
      const host = Story.Host.define("env-http-mcp-id", {
        label: "Remote environment",
        httpBaseUrl: CURRENT_ORIGIN,
        aliasOrigins: [PREVIOUS_ORIGIN],
        dpopEnabled: true,
      });
      const stalePrepared = makeStaleRelayPrepared(host.environmentId);

      const story = Story.make({
        name: "dpop-signs-encoded-mcp-thread-url",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [host],
      });

      return story(
        Story.Relay.linkHost(host, { httpBaseUrl: CURRENT_ORIGIN }),
        Story.Host.configure(
          host,
          "serve bounded snapshot for percent-encoded MCP thread id",
          (h) => {
            h.setHttpPatternHandler(
              "bounded-mcp",
              (pathname) => pathname.endsWith("/bounded"),
              () => Effect.succeed(Response.json(encodeBoundedSnapshot(BOUNDED_THREAD))),
            );
          },
        ),
        Story.do("fetch bounded snapshot for MCP thread id and inspect DPoP htu", (state) =>
          Effect.gen(function* () {
            yield* fetchEnvironmentBoundedThreadSnapshot({
              ...makeRuntimeAuthInput(state, stalePrepared),
              threadId: MCP_THREAD_ID,
            }).pipe(Effect.provide(state.runtimeLayer()));

            const boundedRequests = state
              .host(host)
              .httpRequests.filter((r) => r.pathname.endsWith("/bounded"));
            expect(boundedRequests).toHaveLength(1);
            const sent = boundedRequests[0]!.url;
            expect(new URL(sent).pathname).toContain("/mcp%3A3534bc83-");
            const token = extractDpopToken(boundedRequests[0]!.headers.authorization);
            const boundedProofs = state.dpopSigner.proofs.filter((p) => p.url === sent);
            expect(boundedProofs).toEqual([{ method: "GET", url: sent, accessToken: token }]);
          }),
        ),
      );
    },
  );

  it.effect("retries a rejected diff once with a new token, endpoint, and proof", () => {
    const host = Story.Host.define("env-http-diff-retry", {
      label: "Remote environment",
      httpBaseUrl: CURRENT_ORIGIN,
      aliasOrigins: [PREVIOUS_ORIGIN, RENEWED_ORIGIN],
      dpopEnabled: true,
    });
    const stalePrepared = makeStaleRelayPrepared(host.environmentId);

    const story = Story.make({
      name: "diff-401-retries-with-rotated-origin",
      initialCloudAccount: { accountId: "account-1" },
      hosts: [host],
    });

    return story(
      Story.Relay.linkHost(host, { httpBaseUrl: CURRENT_ORIGIN }),
      Story.do("reject first diff and rotate relay origin before retry", (state) =>
        Effect.gen(function* () {
          let diffAttempt = 0;
          const fakeHost = state.host(host);
          fakeHost.setHttpHandler("/api/pull-requests/diff", () =>
            Effect.sync(() => {
              diffAttempt += 1;
              if (diffAttempt === 1) {
                state.relay.linkHost(fakeHost, { httpBaseUrl: RENEWED_ORIGIN });
                return credentialRejectedResponse();
              }
              return Response.json(DIFF_RESULT);
            }),
          );

          const result = yield* PullRequestDiffLoader.fetchEnvironmentPullRequestDiff({
            ...makeRuntimeAuthInput(state, stalePrepared),
            diff: DIFF,
          }).pipe(Effect.provide(state.runtimeLayer()));

          expect(result).toEqual(DIFF_RESULT);
          expect(state.relay.connectCalls).toHaveLength(2);

          const diffCalls = fakeHost.httpRequests.filter(
            (r) => r.pathname === "/api/pull-requests/diff",
          );
          expect(diffCalls.map((call) => call.url)).toEqual([
            `${CURRENT_ORIGIN}/api/pull-requests/diff`,
            `${RENEWED_ORIGIN}/api/pull-requests/diff`,
          ]);

          const firstToken = extractDpopToken(diffCalls[0]!.headers.authorization);
          const secondToken = extractDpopToken(diffCalls[1]!.headers.authorization);
          expect(secondToken).not.toBe(firstToken);
          expect(diffCalls[0]!.headers.dpop).toBeDefined();
          expect(diffCalls[1]!.headers.dpop).toBeDefined();
          expect(diffCalls[1]!.headers.dpop).not.toBe(diffCalls[0]!.headers.dpop);

          const renewedDiffProofs = state.dpopSigner.proofs.filter(
            (p) => p.url === `${RENEWED_ORIGIN}/api/pull-requests/diff`,
          );
          expect(renewedDiffProofs).toEqual([
            {
              method: "POST",
              url: `${RENEWED_ORIGIN}/api/pull-requests/diff`,
              accessToken: secondToken,
            },
          ]);
          expect(diffCalls[1]!.body).toEqual(diffCalls[0]!.body);
        }),
      ),
    );
  });

  it.effect("renews credentials captured by the bounded snapshot loader", () => {
    const host = Story.Host.define("env-http-bounded-loader", {
      label: "Remote environment",
      httpBaseUrl: CURRENT_ORIGIN,
      aliasOrigins: [PREVIOUS_ORIGIN],
      dpopEnabled: true,
    });
    const stalePrepared = makeStaleRelayPrepared(host.environmentId);

    const story = Story.make({
      name: "bounded-snapshot-loader-renews-on-401",
      initialCloudAccount: { accountId: "account-1" },
      hosts: [host],
    });

    return story(
      Story.Relay.linkHost(host, { httpBaseUrl: CURRENT_ORIGIN }),
      Story.Host.configure(host, "reject first bounded snapshot with 401 then succeed", (h) => {
        let attempt = 0;
        h.setHttpHandler(`/api/orchestration/threads/${THREAD.projection.thread.id}/bounded`, () =>
          Effect.sync(() => {
            attempt += 1;
            return attempt === 1
              ? credentialRejectedResponse()
              : Response.json(encodeBoundedSnapshot(BOUNDED_THREAD));
          }),
        );
      }),
      Story.do("load via real BoundedThreadSnapshotHttp ThreadSnapshotLoader service", (state) =>
        Effect.gen(function* () {
          const loader = Context.get(
            state.runtimeContext(),
            ThreadSnapshotLoader.ThreadSnapshotLoader,
          );
          const result = yield* loader.load(stalePrepared, THREAD.projection.thread.id);

          expect(result).toEqual({
            _tag: "present",
            snapshot: { ...THREAD, latestLocalTurnOrdinal: BOUNDED_THREAD.latestLocalTurnOrdinal },
            history: {
              historyCursor: BOUNDED_THREAD.historyCursor,
              hasMoreHistory: true,
              latestLocalTurnOrdinal: BOUNDED_THREAD.latestLocalTurnOrdinal,
            },
          });

          const boundedCalls = state
            .host(host)
            .httpRequests.filter((r) => r.pathname.endsWith("/bounded"));
          expect(boundedCalls).toHaveLength(2);
          expect(state.relay.connectCalls).toHaveLength(2);
          const firstToken = extractDpopToken(boundedCalls[0]!.headers.authorization);
          const secondToken = extractDpopToken(boundedCalls[1]!.headers.authorization);
          expect(secondToken).not.toBe(firstToken);
        }),
      ),
    );
  });

  it.effect("preserves the credential rejection after the one recovery attempt fails", () => {
    const host = Story.Host.define("env-http-diff-persistent-401", {
      label: "Remote environment",
      httpBaseUrl: CURRENT_ORIGIN,
      aliasOrigins: [PREVIOUS_ORIGIN],
      dpopEnabled: true,
    });
    const stalePrepared = makeStaleRelayPrepared(host.environmentId);

    const story = Story.make({
      name: "diff-persistent-401-surfaces-credential-rejected",
      initialCloudAccount: { accountId: "account-1" },
      hosts: [host],
    });

    return story(
      Story.Relay.linkHost(host, { httpBaseUrl: CURRENT_ORIGIN }),
      Story.Host.configure(host, "always reject diff credentials with 401", (h) => {
        h.setHttpHandler("/api/pull-requests/diff", () =>
          Effect.succeed(credentialRejectedResponse()),
        );
      }),
      Story.do("attempt PR diff and assert persistent rejection after single retry", (state) =>
        Effect.gen(function* () {
          const error = yield* PullRequestDiffLoader.fetchEnvironmentPullRequestDiff({
            ...makeRuntimeAuthInput(state, stalePrepared),
            diff: DIFF,
          }).pipe(Effect.provide(state.runtimeLayer()), Effect.flip);

          expect(error).toMatchObject({
            _tag: "PullRequestDiffCredentialRejectedError",
            traceId: "trace-rejected",
          });
          expect(
            state.host(host).httpRequests.filter((r) => r.pathname === "/api/pull-requests/diff"),
          ).toHaveLength(2);
          expect(state.relay.connectCalls).toHaveLength(2);
        }),
      ),
    );
  });

  it.effect.each([
    {
      name: "insufficient scope",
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
      name: "missing credential",
      reply: () => credentialRejectedResponse("missing_credential"),
      errorTag: "EnvironmentAuthInvalidError",
    },
  ])("does not renew or retry on $name", ({ name, reply, errorTag }) => {
    const host = Story.Host.define("env-http-no-retry", {
      label: "Remote environment",
      httpBaseUrl: CURRENT_ORIGIN,
      aliasOrigins: [PREVIOUS_ORIGIN],
      dpopEnabled: true,
    });
    const stalePrepared = makeStaleRelayPrepared(host.environmentId);

    const story = Story.make({
      name: `no-retry-on-${name}`,
      initialCloudAccount: { accountId: "account-1" },
      hosts: [host],
    });

    return story(
      Story.Relay.linkHost(host, { httpBaseUrl: CURRENT_ORIGIN }),
      Story.Host.configure(host, `return ${name} on PR diff`, (h) => {
        h.setHttpHandler("/api/pull-requests/diff", () => Effect.sync(reply));
      }),
      Story.do(`verify immediate failure without renewal for ${name}`, (state) =>
        Effect.gen(function* () {
          const error = yield* PullRequestDiffLoader.fetchEnvironmentPullRequestDiff({
            ...makeRuntimeAuthInput(state, stalePrepared),
            diff: DIFF,
          }).pipe(Effect.provide(state.runtimeLayer()), Effect.flip);

          expect(error._tag).toBe(errorTag);
          expect(
            state.host(host).httpRequests.filter((r) => r.pathname === "/api/pull-requests/diff"),
          ).toHaveLength(1);
          expect(state.relay.connectCalls).toHaveLength(1);
        }),
      ),
    );
  });

  it.effect.each([
    { direct: true, failure: { credentialFailureReason: "session_revoked" }, retry: false },
    { direct: true, failure: { dpopFailureReason: "key_mismatch" }, retry: false },
    { direct: true, failure: { reason: "missing_credential" }, retry: false },
    { direct: true, failure: { credentialFailureReason: "session_expired" }, retry: true },
    { direct: false, failure: { credentialFailureReason: "session_revoked" }, retry: true },
    { direct: false, failure: { dpopFailureReason: "key_mismatch" }, retry: true },
  ] as const)(
    "preserves HTTP auth diagnosis or renews once: direct=$direct, failure=$failure",
    ({ direct, failure, retry }) => {
      const host = Story.Host.define("env-http-dpop-matrix", {
        label: "Remote environment",
        httpBaseUrl: CURRENT_ORIGIN,
        aliasOrigins: [PREVIOUS_ORIGIN],
        dpopEnabled: true,
      });

      const rejection = {
        _tag: "EnvironmentAuthInvalidError",
        code: "auth_invalid",
        reason: "invalid_credential",
        traceId: "trace-rejected",
        ...failure,
      };

      const story = Story.make({
        name: `dpop-401-matrix-direct-${String(direct)}`,
        initialCloudAccount: { accountId: "account-1" },
        hosts: [host],
      });

      return story(
        direct
          ? Story.Client.pair(host)
          : Story.Relay.linkHost(host, { httpBaseUrl: CURRENT_ORIGIN }),
        direct ? Story.Client.awaitConnected(host, { minGeneration: 1 }) : false,
        Story.do("run shell snapshot under real direct or relay DPoP auth", (state) =>
          Effect.gen(function* () {
            const fakeHost = state.host(host);
            let shellAttempt = 0;
            fakeHost.setHttpHandler("/api/orchestration/shell", () =>
              Effect.sync(() => {
                shellAttempt += 1;
                return shellAttempt === 1
                  ? Response.json(rejection, { status: 401 })
                  : Response.json(SHELL);
              }),
            );
            if (direct && !retry) {
              // If the runtime mistakenly attempted direct renewal, /oauth/token would overwrite the diagnosis.
              fakeHost.setTokenExchangeBehavior({ status: 401, reason: "invalid_credential" });
            }

            const tokenExchangesBefore = fakeHost.httpRequests.filter(
              (r) => r.pathname === "/oauth/token",
            ).length;
            const prepared = direct
              ? (yield* state.currentPrepared(host.environmentId))!
              : makeStaleRelayPrepared(host.environmentId);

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
              retry ? { _tag: "Success", success: SHELL } : { _tag: "Failure", failure: rejection },
            );

            const shellCalls = fakeHost.httpRequests.filter(
              (r) => r.pathname === "/api/orchestration/shell",
            );
            expect(shellCalls).toHaveLength(retry ? 2 : 1);

            const tokenExchangesAfter =
              fakeHost.httpRequests.filter((r) => r.pathname === "/oauth/token").length -
              tokenExchangesBefore;
            if (direct) {
              expect(state.relay.connectCalls).toHaveLength(0);
              expect(tokenExchangesAfter).toBe(retry ? 1 : 0);
            } else {
              expect(state.relay.connectCalls).toHaveLength(2);
              expect(tokenExchangesAfter).toBe(2);
            }

            if (retry) {
              const firstToken = extractDpopToken(shellCalls[0]!.headers.authorization);
              const secondToken = extractDpopToken(shellCalls[1]!.headers.authorization);
              expect(secondToken).not.toBe(firstToken);
            }
          }),
        ),
      );
    },
  );

  it.effect("recovers a session's unauthenticated 200 response before checking permissions", () => {
    const host = Story.Host.define("env-http-session-recover", {
      label: "Remote environment",
      httpBaseUrl: CURRENT_ORIGIN,
      aliasOrigins: [PREVIOUS_ORIGIN],
      dpopEnabled: true,
    });
    const stalePrepared = makeStaleRelayPrepared(host.environmentId);

    const story = Story.make({
      name: "session-unauthenticated-200-recovers",
      initialCloudAccount: { accountId: "account-1" },
      hosts: [host],
    });

    return story(
      Story.Relay.linkHost(host, { httpBaseUrl: CURRENT_ORIGIN }),
      Story.Host.configure(host, "return unauthenticated 200 first then authenticated", (h) => {
        let attempt = 0;
        h.setHttpHandler("/api/auth/session", () =>
          Effect.sync(() => {
            attempt += 1;
            return Response.json(attempt === 1 ? UNAUTHENTICATED_SESSION : SESSION);
          }),
        );
      }),
      Story.do("fetch session state and verify DPoP renewal on unauthenticated 200", (state) =>
        Effect.gen(function* () {
          const result = yield* fetchEnvironmentSessionState(
            makeRuntimeAuthInput(state, stalePrepared),
          ).pipe(Effect.provide(state.runtimeLayer()));

          expect(result).toEqual(SESSION);
          expect(state.relay.connectCalls).toHaveLength(2);

          const sessionCalls = state
            .host(host)
            .httpRequests.filter((r) => r.pathname === "/api/auth/session");
          expect(sessionCalls).toHaveLength(2);
          const firstToken = extractDpopToken(sessionCalls[0]!.headers.authorization);
          const secondToken = extractDpopToken(sessionCalls[1]!.headers.authorization);
          expect(secondToken).not.toBe(firstToken);
        }),
      ),
    );
  });

  it.effect(
    "waits longer for session permissions after the environment is too slow to answer",
    () => {
      const host = Story.Host.define("env-http-session-slow", {
        label: "Remote environment",
        httpBaseUrl: CURRENT_ORIGIN,
      });

      const story = Story.make({
        name: "session-timeout-doubles-and-retries",
        hosts: [host],
      });

      return story(
        Story.do("stall first session attempt and answer second after 1500ms", (state) =>
          Effect.gen(function* () {
            const requests = yield* Queue.unbounded<number>();
            const allowSecondReply = yield* Deferred.make<void>();
            let attempt = 0;
            state.host(host).setHttpHandler("/api/auth/session", () =>
              Effect.gen(function* () {
                const current = ++attempt;
                yield* Queue.offer(requests, current);
                if (current === 1) {
                  return yield* Effect.never;
                }
                yield* Deferred.await(allowSecondReply);
                return Response.json(SESSION);
              }),
            );

            const bearerPrepared: PreparedConnection = {
              ...makeStaleRelayPrepared(host.environmentId),
              httpBaseUrl: CURRENT_ORIGIN,
              httpAuthorization: { _tag: "Bearer", token: "bearer-token" },
            };

            const load = yield* fetchEnvironmentSessionState({
              prepared: bearerPrepared,
              signer: Option.none(),
              timeoutMs: 1_000,
            }).pipe(
              Effect.provide(state.runtimeLayer()),
              Effect.forkChild({ startImmediately: true }),
            );

            yield* Queue.take(requests);
            yield* TestClock.adjust("1 second");
            expect(yield* nextRequestOrSettled(requests, load)).toBe("sent");
            yield* TestClock.adjust("1500 millis");
            yield* Deferred.succeed(allowSecondReply, undefined);

            expect(yield* Fiber.await(load)).toStrictEqual(Exit.succeed(SESSION));
            const sessionCalls = state
              .host(host)
              .httpRequests.filter((r) => r.pathname === "/api/auth/session");
            expect(sessionCalls).toHaveLength(2);
            expect(sessionCalls[0]!.aborted).toBe(true);
            expect(sessionCalls[1]!.aborted).toBe(false);
          }),
        ),
      );
    },
  );

  it.effect(
    "waits for an older history page that takes longer than a few seconds to arrive",
    () => {
      const host = Story.Host.define("env-http-history-slow", {
        label: "Remote environment",
        httpBaseUrl: CURRENT_ORIGIN,
        aliasOrigins: [PREVIOUS_ORIGIN],
        dpopEnabled: true,
      });
      const stalePrepared = makeStaleRelayPrepared(host.environmentId);

      const story = Story.make({
        name: "older-history-page-waits-over-20s",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [host],
      });

      return story(
        Story.Relay.linkHost(host, { httpBaseUrl: CURRENT_ORIGIN }),
        Story.do("delay history page past 20s and assert it completes without timeout", (state) =>
          Effect.gen(function* () {
            const requests = yield* Queue.unbounded<number>();
            const allowReply = yield* Deferred.make<void>();
            let attempt = 0;
            state
              .host(host)
              .setHttpHandler(
                `/api/orchestration/threads/${THREAD.projection.thread.id}/history`,
                () =>
                  Effect.gen(function* () {
                    yield* Queue.offer(requests, ++attempt);
                    yield* Deferred.await(allowReply);
                    return Response.json(THREAD_HISTORY);
                  }),
              );

            const load = yield* fetchEnvironmentThreadHistoryPage({
              ...makeRuntimeAuthInput(state, stalePrepared),
              threadId: THREAD.projection.thread.id,
              cursor: "older-page",
            }).pipe(
              Effect.provide(state.runtimeLayer()),
              Effect.forkChild({ startImmediately: true }),
            );

            yield* Queue.take(requests);
            yield* TestClock.adjust("20 seconds");
            yield* Deferred.succeed(allowReply, undefined);

            expect(yield* Fiber.await(load)).toStrictEqual(Exit.succeed(THREAD_HISTORY));
            const historyCalls = state
              .host(host)
              .httpRequests.filter((r) => r.pathname.endsWith("/history"));
            expect(historyCalls).toHaveLength(1);
            expect(historyCalls[0]!.aborted).toBe(false);
          }),
        ),
      );
    },
  );

  it.effect("reports persistent session rejection instead of showing missing permissions", () => {
    const host = Story.Host.define("env-http-session-reject", {
      label: "Remote environment",
      httpBaseUrl: CURRENT_ORIGIN,
      aliasOrigins: [PREVIOUS_ORIGIN],
      dpopEnabled: true,
    });
    const stalePrepared = makeStaleRelayPrepared(host.environmentId);

    const story = Story.make({
      name: "session-persistent-unauthenticated-200",
      initialCloudAccount: { accountId: "account-1" },
      hosts: [host],
    });

    return story(
      Story.Relay.linkHost(host, { httpBaseUrl: CURRENT_ORIGIN }),
      Story.Host.configure(host, "always answer unauthenticated 200 on session", (h) => {
        h.setHttpHandler("/api/auth/session", () =>
          Effect.succeed(Response.json(UNAUTHENTICATED_SESSION)),
        );
      }),
      Story.do("fetch session state and assert persistent rejection", (state) =>
        Effect.gen(function* () {
          const error = yield* fetchEnvironmentSessionState(
            makeRuntimeAuthInput(state, stalePrepared),
          ).pipe(Effect.provide(state.runtimeLayer()), Effect.flip);

          expect(error).toMatchObject({
            _tag: "RemoteEnvironmentAuthFetchError",
            message: "The environment rejected the renewed session authorization.",
          });
          expect(
            state.host(host).httpRequests.filter((r) => r.pathname === "/api/auth/session"),
          ).toHaveLength(2);
          expect(state.relay.connectCalls).toHaveLength(2);

          const rejectedLookup = AsyncResult.failure<AuthSessionState, typeof error>(
            Cause.fail(error),
          );
          expect(sessionDeniesScope(rejectedLookup, "orchestration:read")).toBe(true);
        }),
      ),
    );
  });

  it.effect.each([
    { name: "cookie", authorization: null },
    { name: "bearer", authorization: { _tag: "Bearer", token: "bearer-token" } },
  ] satisfies ReadonlyArray<{ name: string; authorization: PreparedHttpAuthorization | null }>)(
    "leaves $name sessions unchanged without relay services",
    ({ name, authorization }) => {
      const host = Story.Host.define("env-http-non-relay", {
        label: "Remote environment",
        httpBaseUrl: CURRENT_ORIGIN,
      });

      const story = Story.make({
        name: `non-relay-session-${name}`,
        hosts: [host],
      });

      return story(
        Story.Host.configure(host, "return unauthenticated session payload", (h) => {
          h.setHttpHandler("/api/auth/session", () =>
            Effect.succeed(Response.json(UNAUTHENTICATED_SESSION)),
          );
        }),
        Story.do(`verify ${name} session sends expected credentials and skips relay`, (state) =>
          Effect.gen(function* () {
            const observed = makeObservedFetchLayer(state);
            const prepared: PreparedConnection = {
              ...makeStaleRelayPrepared(host.environmentId),
              httpBaseUrl: CURRENT_ORIGIN,
              httpAuthorization: authorization,
            };

            const result = yield* fetchEnvironmentSessionState({
              prepared,
              signer: Option.none(),
            }).pipe(Effect.provide(observed.httpLayer));

            expect(result).toEqual(UNAUTHENTICATED_SESSION);
            const sessionCalls = state
              .host(host)
              .httpRequests.filter((r) => r.pathname === "/api/auth/session");
            expect(sessionCalls).toHaveLength(1);
            expect(state.relay.connectCalls).toHaveLength(0);
            expect(state.dpopSigner.proofs).toHaveLength(0);
            expect(sessionCalls[0]!.headers.authorization).toBe(
              authorization === null ? undefined : "Bearer bearer-token",
            );
            expect(observed.fetchCalls).toHaveLength(1);
            expect(observed.fetchCalls[0]!.credentials).toBe(
              authorization === null ? "include" : undefined,
            );
          }),
        ),
      );
    },
  );

  it.effect(
    "falls back to the bare ticket path for relay media streams on a host without the audience route",
    () => {
      const host = Story.Host.define("env-http-media-ticket", {
        label: "Remote environment",
        httpBaseUrl: CURRENT_ORIGIN,
        aliasOrigins: [PREVIOUS_ORIGIN],
        dpopEnabled: true,
      });
      const stalePrepared = makeStaleRelayPrepared(host.environmentId);

      const story = Story.make({
        name: "media-ws-ticket-audience-fallback",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [host],
      });

      return story(
        Story.Relay.linkHost(host, { httpBaseUrl: CURRENT_ORIGIN }),
        Story.Host.configure(host, "answer 404 on /websocket-ticket/media", (h) => {
          h.setHttpHandler("/api/auth/websocket-ticket/media", () =>
            Effect.succeed(Response.json({ message: "Not Found" }, { status: 404 })),
          );
        }),
        Story.do("resolveDeviceHubAccess falls back with fresh DPoP proof", (state) =>
          Effect.gen(function* () {
            const access = yield* resolveDeviceHubAccess({
              prepared: stalePrepared,
              hubBasePath: "/api/preview-stream",
            }).pipe(Effect.provide(state.runtimeLayer()));

            expect(access.query).toEqual({ wsTicket: "ws-ticket-1" });
            const ticketCalls = state
              .host(host)
              .httpRequests.filter((r) => r.pathname.startsWith("/api/auth/websocket-ticket"));
            expect(ticketCalls.map((call) => call.url)).toEqual([
              `${CURRENT_ORIGIN}/api/auth/websocket-ticket/media`,
              `${CURRENT_ORIGIN}/api/auth/websocket-ticket`,
            ]);
            expect(ticketCalls[0]!.headers.dpop).toBeDefined();
            expect(ticketCalls[1]!.headers.dpop).toBeDefined();
            expect(ticketCalls[1]!.headers.dpop).not.toBe(ticketCalls[0]!.headers.dpop);

            const token = extractDpopToken(ticketCalls[0]!.headers.authorization);
            const ticketProofs = state.dpopSigner.proofs.filter((proof) =>
              proof.url.startsWith(`${CURRENT_ORIGIN}/api/auth/websocket-ticket`),
            );
            expect(ticketProofs).toEqual([
              {
                method: "POST",
                url: `${CURRENT_ORIGIN}/api/auth/websocket-ticket/media`,
                accessToken: token,
              },
              {
                method: "POST",
                url: `${CURRENT_ORIGIN}/api/auth/websocket-ticket`,
                accessToken: token,
              },
            ]);
            expect(state.relay.connectCalls).toHaveLength(1);
          }),
        ),
      );
    },
  );

  it.effect("reports renewal failure without sending the expired prepared token", () => {
    const host = Story.Host.define("env-http-relay-unavailable", {
      label: "Remote environment",
      httpBaseUrl: CURRENT_ORIGIN,
      aliasOrigins: [PREVIOUS_ORIGIN],
      dpopEnabled: true,
    });
    const stalePrepared = makeStaleRelayPrepared(host.environmentId);

    const story = Story.make({
      name: "relay-renewal-failure-short-circuits",
      initialCloudAccount: { accountId: "account-1" },
      hosts: [host],
    });

    return story(
      Story.Relay.linkHost(host, { httpBaseUrl: CURRENT_ORIGIN }),
      Story.do("fail relay connect with 503 and verify zero requests reach host", (state) =>
        Effect.gen(function* () {
          state.relay.environments.get(host.environmentId)!.connectFault = {
            kind: "unavailable",
            status: 503,
          };

          const error = yield* fetchEnvironmentSessionState(
            makeRuntimeAuthInput(state, stalePrepared),
          ).pipe(Effect.provide(state.runtimeLayer()), Effect.flip);

          expect(error).toMatchObject({
            _tag: "RemoteEnvironmentAuthFetchError",
            message: "Could not authorize the environment request.",
            cause: {
              _tag: "ConnectionTransientError",
            },
          });
          expect(state.host(host).httpRequests).toEqual([]);
          expect(
            state.dpopSigner.proofs.filter(
              (proof) =>
                new URL(proof.url).origin === CURRENT_ORIGIN ||
                new URL(proof.url).origin === PREVIOUS_ORIGIN,
            ),
          ).toEqual([]);
        }),
      ),
    );
  });

  it.effect(
    "checks the HTTP origin on transport failure, not on HTTP 500, and bounds detached registry lookups",
    () => {
      const host = Story.Host.define("env-http-origin-bearer", {
        label: "Bearer host",
        httpBaseUrl: CURRENT_ORIGIN,
      });

      const story = Story.make({
        name: "http-origin-check-bearer-and-registry-bound",
        hosts: [host],
      });

      return story(
        Story.Client.registerBearer(host),
        Story.Client.awaitConnected(host, { minGeneration: 1 }),
        Story.do("HTTP 500 does not trigger checkHttpOrigin; transport failure does", (state) =>
          Effect.gen(function* () {
            const fakeHost = state.host(host);
            const prepared = (yield* state.currentPrepared(host.environmentId))!;
            const descriptorCount = () =>
              fakeHost.httpRequests.filter((r) => r.pathname === "/.well-known/t3/environment")
                .length;

            const baselineChecks = descriptorCount();

            fakeHost.setHttpHandler("/api/auth/session", () =>
              Effect.succeed(Response.json({ message: "boom" }, { status: 500 })),
            );
            const err500 = yield* state
              .registry()
              .run(
                host.environmentId,
                fetchEnvironmentSessionState({
                  prepared,
                  signer: Option.none(),
                  timeoutMs: 1_000,
                }),
              )
              .pipe(Effect.provide(state.runtimeLayer()), Effect.flip);
            expect(err500._tag).toBe("RemoteEnvironmentAuthUndeclaredStatusError");
            for (let i = 0; i < 6; i += 1) yield* Effect.yieldNow;
            expect(descriptorCount()).toBe(baselineChecks);

            fakeHost.setHttpHandler("/api/auth/session", undefined);
            fakeHost.endpointBehavior().httpNetworkError = true;
            const errNet = yield* state
              .registry()
              .run(
                host.environmentId,
                fetchEnvironmentSessionState({
                  prepared,
                  signer: Option.none(),
                  timeoutMs: 1_000,
                }),
              )
              .pipe(Effect.provide(state.runtimeLayer()), Effect.flip);
            expect(errNet._tag).toBe("RemoteEnvironmentAuthFetchError");
            for (let i = 0; i < 6; i += 1) yield* Effect.yieldNow;
            fakeHost.endpointBehavior().httpNetworkError = false;
            expect(descriptorCount()).toBe(baselineChecks + 1);
          }),
        ),
        // Move past supervisor's 5s HTTP_ORIGIN_CHECK_COOLDOWN_MS before testing detached registry lookups.
        Story.advance("6 seconds"),
        Story.do(
          "blocked real EnvironmentRegistry lease lock does not delay timeout and bounds detached lookup at 5s",
          (state) =>
            Effect.gen(function* () {
              const fakeHost = state.host(host);
              const prepared = (yield* state.currentPrepared(host.environmentId))!;
              const descriptorCount = () =>
                fakeHost.httpRequests.filter((r) => r.pathname === "/.well-known/t3/environment")
                  .length;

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

                const connectionId = `bearer:${host.environmentId}:${CURRENT_ORIGIN}`;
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
                        httpBaseUrl: CURRENT_ORIGIN,
                        wsBaseUrl: fakeHost.wsBaseUrl,
                      }),
                      credential: new BearerConnectionCredential({ token: "bearer-token-1" }),
                    }),
                  )
                  .pipe(Effect.exit, Effect.forkChild({ startImmediately: true }));

                yield* Deferred.await(lockEntered);
                const release = Effect.fn("release")(function* () {
                  state.storage.beforeRegister = undefined;
                  yield* Deferred.succeed(releaseLock, undefined);
                  yield* Fiber.await(holder);
                });
                return { release };
              });

              // 1. Control: releasing the lease lock before 5s lets the detached lookup reach checkHttpOrigin.
              const checksBeforeControl = descriptorCount();
              const controlLock = yield* holdRealRegistryLock();
              fakeHost.endpointBehavior().httpSilent = true;
              const controlTimeoutFiber = yield* executeAuthenticatedEnvironmentHttpRequest({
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
              const controlTimeout = yield* Fiber.join(controlTimeoutFiber);
              expect(controlTimeout._tag).toBe("RemoteEnvironmentAuthTimeoutError");
              fakeHost.endpointBehavior().httpSilent = false;
              yield* controlLock.release();
              for (let i = 0; i < 8; i += 1) yield* Effect.yieldNow;
              expect(descriptorCount()).toBe(checksBeforeControl + 1);

              // Advance past the 5s supervisor cooldown before verifying the bounded timeout.
              yield* TestClock.adjust("6 seconds");
              for (let i = 0; i < 4; i += 1) yield* Effect.yieldNow;

              // 2. Bounded: holding the lease lock past 5s interrupts the detached lookup before release.
              const checksBeforeBounded = descriptorCount();
              const boundedLock = yield* holdRealRegistryLock();
              fakeHost.endpointBehavior().httpSilent = true;
              const boundedTimeoutFiber = yield* executeAuthenticatedEnvironmentHttpRequest({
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
              const boundedTimeout = yield* Fiber.join(boundedTimeoutFiber);
              expect(boundedTimeout._tag).toBe("RemoteEnvironmentAuthTimeoutError");
              fakeHost.endpointBehavior().httpSilent = false;

              yield* TestClock.adjust("5 seconds");
              for (let i = 0; i < 6; i += 1) yield* Effect.yieldNow;
              yield* boundedLock.release();
              for (let i = 0; i < 8; i += 1) yield* Effect.yieldNow;
              expect(descriptorCount()).toBe(checksBeforeBounded);
            }),
        ),
      );
    },
  );

  it.effect(
    "does not check the HTTP origin when a stalled relay DPoP renewal hits the outer timeout",
    () => {
      const host = Story.Host.define("env-http-origin-relay-stalled", {
        label: "Relay host",
        httpBaseUrl: CURRENT_ORIGIN,
        dpopEnabled: true,
      });

      const story = Story.make({
        name: "stalled-relay-renewal-skips-origin-check",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [host],
      });

      return story(
        Story.Relay.linkHost(host, { httpBaseUrl: CURRENT_ORIGIN }),
        Story.Client.registerRelay(host),
        Story.Client.awaitConnected(host, { minGeneration: 1 }),
        Story.do("stall relay renewal and verify outer timeout never checks origin", (state) =>
          Effect.gen(function* () {
            const fakeHost = state.host(host);
            const descriptorCount = () =>
              fakeHost.httpRequests.filter((r) => r.pathname === "/.well-known/t3/environment")
                .length;
            const sessionCount = () =>
              fakeHost.httpRequests.filter((r) => r.pathname === "/api/auth/session").length;

            // Expire cached relay token so authorizeDpopHttp must contact the stalled relay.
            state.storage.dpopTokens.delete(host.environmentId);
            const stallGate = yield* Deferred.make<void>();
            state.relay.environments.get(host.environmentId)!.connectFault = {
              kind: "gate",
              gate: stallGate,
            };

            const baselineDescriptors = descriptorCount();
            const baselineSessions = sessionCount();

            const renewalFiber = yield* state
              .registry()
              .run(
                host.environmentId,
                executeConnectedEnvironmentHttpRequest({
                  method: "GET",
                  url: (urls) => urls.session(),
                  timeoutMs: 1_000,
                  group: "auth",
                  request: ({ client, headers }) => client.session({ headers }),
                }),
              )
              .pipe(
                Effect.provide(state.runtimeLayer()),
                Effect.flip,
                Effect.forkChild({ startImmediately: true }),
              );

            yield* TestClock.adjust("1 second");
            const renewalTimeout = yield* Fiber.join(renewalFiber);
            expect(renewalTimeout._tag).toBe("RemoteEnvironmentAuthTimeoutError");

            for (let i = 0; i < 6; i += 1) yield* Effect.yieldNow;
            expect(sessionCount()).toBe(baselineSessions);
            expect(descriptorCount()).toBe(baselineDescriptors);
            expect((yield* state.currentState(host.environmentId))?.generation).toBe(1);

            state.relay.environments.get(host.environmentId)!.connectFault = null;
            yield* Deferred.succeed(stallGate, undefined);
          }),
        ),
      );
    },
  );

  it.effect(
    "does not check the HTTP origin or replace the socket when direct DPoP renewal fails",
    () => {
      const host = Story.Host.define("env-http-origin-direct-renewal", {
        label: "Direct DPoP host",
        httpBaseUrl: CURRENT_ORIGIN,
        dpopEnabled: true,
      });

      const story = Story.make({
        name: "direct-dpop-renewal-failures-skip-origin-check",
        hosts: [host],
      });

      return story(
        Story.Client.pair(host),
        Story.Client.awaitConnected(host, { minGeneration: 1 }),
        Story.do(
          "direct DPoP renewal auth block, network failure, and timeout never trigger checkHttpOrigin",
          (state) =>
            Effect.gen(function* () {
              const fakeHost = state.host(host);
              const prepared = (yield* state.currentPrepared(host.environmentId))!;
              expect(prepared.httpAuthorization?._tag).toBe("Dpop");
              const directConnection =
                prepared.httpAuthorization?._tag === "Dpop"
                  ? prepared.httpAuthorization.directConnection
                  : undefined;
              expect(directConnection).toBeDefined();

              // Force authorizeDirectDpopHttp to renew against /oauth/token.
              state.storage.credentials.set(
                directConnection!.connectionId,
                new DpopConnectionCredential({
                  accessToken:
                    prepared.httpAuthorization?._tag === "Dpop"
                      ? prepared.httpAuthorization.accessToken
                      : "expired-direct-token",
                  expiresAtEpochMs: 0,
                }),
              );

              const descriptorCount = () =>
                fakeHost.httpRequests.filter((r) => r.pathname === "/.well-known/t3/environment")
                  .length;
              const baselineDescriptors = descriptorCount();

              const runSession = () =>
                state
                  .registry()
                  .run(
                    host.environmentId,
                    executeConnectedEnvironmentHttpRequest({
                      method: "GET",
                      url: (urls) => urls.session(),
                      timeoutMs: 1_000,
                      group: "auth",
                      request: ({ client, headers }) => client.session({ headers }),
                    }),
                  )
                  .pipe(Effect.provide(state.runtimeLayer()), Effect.flip);

              // 1. Direct renewal blocked with 401.
              fakeHost.setTokenExchangeBehavior({ status: 401, reason: "invalid_credential" });
              const blockedErr = yield* runSession();
              expect(blockedErr).toMatchObject({
                _tag: "RemoteEnvironmentAuthFetchError",
                cause: { _tag: "ConnectionBlockedError", reason: "authentication" },
              });
              for (let i = 0; i < 6; i += 1) yield* Effect.yieldNow;
              expect(descriptorCount()).toBe(baselineDescriptors);
              expect((yield* state.currentState(host.environmentId))?.generation).toBe(1);

              // 2. Direct renewal fails with transient network error.
              fakeHost.setTokenExchangeBehavior({ networkError: true });
              const networkErr = yield* runSession();
              expect(networkErr).toMatchObject({
                _tag: "RemoteEnvironmentAuthFetchError",
                cause: { _tag: "ConnectionTransientError" },
              });
              for (let i = 0; i < 6; i += 1) yield* Effect.yieldNow;
              expect(descriptorCount()).toBe(baselineDescriptors);
              expect((yield* state.currentState(host.environmentId))?.generation).toBe(1);

              // 3. Direct renewal stalls until outer timeout.
              const stallGate = yield* Deferred.make<void>();
              fakeHost.setTokenExchangeBehavior({ gate: stallGate });
              const timeoutFiber = yield* runSession().pipe(
                Effect.forkChild({ startImmediately: true }),
              );
              yield* TestClock.adjust("1 second");
              const timeoutErr = yield* Fiber.join(timeoutFiber);
              expect(timeoutErr._tag).toBe("RemoteEnvironmentAuthTimeoutError");
              for (let i = 0; i < 6; i += 1) yield* Effect.yieldNow;
              expect(descriptorCount()).toBe(baselineDescriptors);
              expect((yield* state.currentState(host.environmentId))?.generation).toBe(1);

              fakeHost.setTokenExchangeBehavior(null);
              yield* Deferred.succeed(stallGate, undefined);
            }),
        ),
      );
    },
  );
});
