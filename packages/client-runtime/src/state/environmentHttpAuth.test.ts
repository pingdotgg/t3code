import * as NodeZlib from "node:zlib";
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
  ProjectId,
  PullRequestOperationError,
  ThreadId,
  WS_METHODS,
  type NoiseHttpRequest,
  type AuthSessionState,
  type OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadDetailSnapshot,
  OrchestrationV2ThreadBoundedSnapshot,
  OrchestrationV2ThreadTranscript,
  type OrchestrationV2ThreadHistoryPage,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import type { HttpClient } from "effect/http";
import { AsyncResult } from "effect/reactivity";

import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  ConnectionBlockedError,
  ConnectionTransientError,
  RelayConnectionTarget,
  type PreparedConnection,
  type PreparedHttpAuthorization,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type * as RpcSession from "../rpc/session.ts";
import {
  executeAuthenticatedEnvironmentHttpRequest,
  executeConnectedEnvironmentHttpRequest,
} from "./environmentHttpAuth.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import { type RemoteEnvironmentRequestError } from "../rpc/http.ts";
import * as RpcHttp from "../rpc/http.ts";
import { makeNoiseHttpClient } from "../rpc/noiseHttp.ts";
import { resolveDeviceHubAccess } from "./deviceHubAccess.ts";
import * as PullRequestDiffLoader from "./pullRequestDiffHttp.ts";
import { fetchEnvironmentSessionState, sessionDeniesScope } from "./session.ts";
import { fetchEnvironmentShellSnapshot } from "./shellSnapshotHttp.ts";
import * as ThreadSnapshotLoader from "./threadSnapshotHttp.ts";
import { fetchEnvironmentThreadTranscript } from "./threadTranscriptHttp.ts";
import { fetchEnvironmentBoundedThreadSnapshot } from "./boundedThreadSnapshotHttp.ts";
import * as BoundedThreadSnapshotHttp from "./boundedThreadSnapshotHttp.ts";
import { fetchEnvironmentThreadHistoryPage } from "./threadHistoryHttp.ts";
import { v2Projection } from "./orchestrationV2TestFixtures.ts";

const encodeBoundedSnapshot = Schema.encodeSync(OrchestrationV2ThreadBoundedSnapshot);
const encodeThreadTranscript = Schema.encodeSync(OrchestrationV2ThreadTranscript);
const encodePullRequestOperationError = Schema.encodeSync(PullRequestOperationError);

const TARGET = new RelayConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Remote environment",
});
const PREPARED: PreparedConnection = {
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  httpBaseUrl: "https://previous.example.test",
  socketUrl: "wss://previous.example.test/ws",
  httpAuthorization: { _tag: "Dpop", accessToken: "expired-token", expiresAtEpochMs: 0 },
  target: TARGET,
};
const preparedAuthorizationRequest = {
  expectedEnvironmentId: TARGET.environmentId,
  preparedEndpoint: {
    httpBaseUrl: PREPARED.httpBaseUrl,
    httpAuthorization: PREPARED.httpAuthorization,
  },
};
const CURRENT_ORIGIN = "https://current.example.test";
const RENEWED_ORIGIN = "https://renewed.example.test";
const DIFF = {
  projectId: ProjectId.make("project-1"),
  repository: "owner/repository",
  number: 42,
};
const DIFF_RESULT = { patch: "diff --git a/file.ts b/file.ts", truncated: false, nextCursor: null };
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

function makeHarness(reply: (requestNumber: number) => Response | Promise<Response>) {
  const calls: Array<{ readonly url: string; readonly init: RequestInit }> = [];
  const authorizations: Array<
    Parameters<
      RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization["Service"]["authorizeDpopHttp"]
    >[0]
  > = [];
  const proofs: Array<ManagedRelay.ManagedRelayDpopProofInput> = [];
  const remoteAuthorization = RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization.of({
    authorizeBearer: () => Effect.die("Unexpected bearer connection preparation."),
    authorizeDpop: () => Effect.die("HTTP requests must not prepare a WebSocket connection."),
    authorizeDirectDpop: () => Effect.die("HTTP requests must not prepare a WebSocket connection."),
    authorizeDirectDpopHttp: () => Effect.die("Unexpected direct DPoP authorization."),
    authorizeDpopHttp: (input) =>
      Effect.sync(() => {
        authorizations.push(input);
        const rejected = input.rejectedAccessToken !== undefined;
        return {
          environmentId: TARGET.environmentId,
          label: TARGET.label,
          httpBaseUrl: rejected ? RENEWED_ORIGIN : CURRENT_ORIGIN,
          httpAuthorization: {
            _tag: "Dpop" as const,
            accessToken: rejected ? "renewed-token" : "current-token",
            expiresAtEpochMs: 3_600_000,
          },
        };
      }),
    rememberCheckedDescriptor: () => Effect.void,
    renewDpopBeforeExpiry: () => Effect.die("HTTP requests must not renew a socket's token."),
  });
  const signer = ManagedRelay.ManagedRelayDpopSigner.of({
    thumbprint: Effect.succeed("test-thumbprint"),
    createProof: (input) =>
      Effect.sync(() => {
        proofs.push(input);
        return `proof-${proofs.length}`;
      }),
  });
  const fetchFn: typeof fetch = async (request, init) => {
    calls.push({ url: String(request), init: init ?? {} });
    return reply(calls.length);
  };
  return {
    calls,
    authorizations,
    proofs,
    remoteAuthorization,
    input: {
      prepared: PREPARED,
      signer: Option.some(signer),
      remoteAuthorization: Option.some(remoteAuthorization),
    },
    httpLayer: RpcHttp.layerRemoteHttpClient(fetchFn),
  };
}

// Resolves "settled" instead of hanging when the load finishes without sending another request.
function nextRequestOrSettled(requests: Queue.Queue<number>, load: Fiber.Fiber<unknown, unknown>) {
  return Effect.raceFirst(
    Queue.take(requests).pipe(Effect.as("sent" as const)),
    Fiber.await(load).pipe(Effect.as("settled" as const)),
  );
}

type HttpInput = ReturnType<typeof makeHarness>["input"];
const LOADERS: ReadonlyArray<{
  readonly name: string;
  readonly method: string;
  readonly path: string;
  readonly response: unknown;
  readonly expected: unknown;
  readonly load: (
    input: HttpInput,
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
    load: (input: HttpInput) =>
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
    load: (input: HttpInput) =>
      fetchEnvironmentThreadTranscript({ ...input, threadId: TRANSCRIPT.threadId }),
  },
  {
    name: "bounded thread snapshot",
    method: "GET",
    path: `/api/orchestration/threads/${THREAD.projection.thread.id}/bounded`,
    response: encodeBoundedSnapshot(BOUNDED_THREAD),
    expected: BOUNDED_THREAD,
    load: (input: HttpInput) =>
      fetchEnvironmentBoundedThreadSnapshot({ ...input, threadId: THREAD.projection.thread.id }),
  },
  {
    name: "older thread history",
    method: "GET",
    path: `/api/orchestration/threads/${THREAD.projection.thread.id}/history`,
    response: THREAD_HISTORY,
    expected: THREAD_HISTORY,
    load: (input: HttpInput) =>
      fetchEnvironmentThreadHistoryPage({
        ...input,
        threadId: THREAD.projection.thread.id,
        cursor: "older-page",
      }),
  },
];

describe("authenticated environment HTTP requests", () => {
  it.effect(
    "loads the next PR patch page and complete handoff transcript over the approved socket",
    () =>
      Effect.gen(function* () {
        const direct = makeHarness(() => {
          throw new Error("Unexpected cleartext request");
        });
        const requests: Array<typeof NoiseHttpRequest.Type> = [];
        let refused = false;
        const noiseHttpClient = makeNoiseHttpClient({
          [WS_METHODS.serverNoiseHttpUpload]: () => Effect.die("Unexpected upload"),
          [WS_METHODS.serverNoiseHttp]: (request) => {
            requests.push(request);
            if (refused) {
              return Stream.make(
                { status: 503, contentType: "application/json" },
                {
                  data: new TextEncoder().encode(
                    JSON.stringify(
                      encodePullRequestOperationError(
                        new PullRequestOperationError({
                          operation: "diff",
                          detail: "Could not reach GitHub at github.com.",
                        }),
                      ),
                    ),
                  ),
                },
              );
            }
            const reply =
              request.method === "POST" ? DIFF_RESULT : encodeThreadTranscript(TRANSCRIPT);
            const data = new TextEncoder().encode(JSON.stringify(reply));
            return Stream.make(
              { status: 200, contentType: "application/json" },
              request.method === "POST" && request.deflate
                ? { data: NodeZlib.deflateRawSync(data), originalSize: data.length }
                : { data },
            );
          },
        });
        const input = {
          ...direct.input,
          prepared: { ...PREPARED, transport: "noise" as const, noiseHttpClient },
        };
        const diff = { ...DIFF, cursor: "second-page" };
        expect(
          yield* PullRequestDiffLoader.fetchEnvironmentPullRequestDiff({ ...input, diff }).pipe(
            Effect.provide(direct.httpLayer),
          ),
        ).toEqual(DIFF_RESULT);
        expect(
          yield* fetchEnvironmentThreadTranscript({ ...input, threadId: TRANSCRIPT.threadId }).pipe(
            Effect.provide(direct.httpLayer),
          ),
        ).toEqual(TRANSCRIPT);
        expect(JSON.parse(new TextDecoder().decode(requests[0]?.body))).toEqual(diff);
        expect(requests.map((request) => request.path)).toEqual([
          "/api/pull-requests/diff",
          `/api/orchestration/threads/${TRANSCRIPT.threadId}/transcript`,
        ]);
        expect(requests[1]?.protocol).toBe(ORCHESTRATION_PROTOCOL_VERSION_TEXT);
        refused = true;
        const failure = yield* PullRequestDiffLoader.fetchEnvironmentPullRequestDiff({
          ...input,
          diff,
        }).pipe(Effect.provide(direct.httpLayer), Effect.flip);
        expect(failure._tag).toBe("RemoteEnvironmentAuthFetchError");
        expect(failure.message).toContain("Could not reach GitHub at github.com.");
        expect(requests).toHaveLength(3);
        expect(direct.calls).toEqual([]);
        expect(direct.authorizations).toEqual([]);
        expect(direct.proofs).toEqual([]);
      }),
  );
  it.effect.each(LOADERS)("never sends $name over HTTP for a Noise connection", (loader) =>
    Effect.gen(function* () {
      const harness = makeHarness(() => Response.json(loader.response));
      const result = yield* loader
        .load({
          ...harness.input,
          prepared: { ...PREPARED, transport: "noise" },
        })
        .pipe(Effect.provide(harness.httpLayer), Effect.result);
      expect(result._tag).toBe("Failure");
      expect(harness.calls).toHaveLength(0);
      expect(harness.authorizations).toHaveLength(0);
      expect(harness.proofs).toHaveLength(0);
    }),
  );

  it.effect.each(LOADERS)("rejects an invalid $name response", (loader) =>
    Effect.gen(function* () {
      const harness = makeHarness(() => Response.json({}));
      const result = yield* loader
        .load(harness.input)
        .pipe(Effect.provide(harness.httpLayer), Effect.asVoid, Effect.flip);
      expect(result._tag).toBe("RemoteEnvironmentAuthInvalidJsonError");
      expect(harness.calls).toHaveLength(1);
    }),
  );

  it.effect("keeps the status of a shell snapshot error that is not a declared error", () =>
    Effect.gen(function* () {
      const harness = makeHarness(() => Response.json({ error: "bad_gateway" }, { status: 502 }));
      const error = yield* fetchEnvironmentShellSnapshot(harness.input).pipe(
        Effect.provide(harness.httpLayer),
        Effect.flip,
      );
      expect(error).toMatchObject({
        _tag: "RemoteEnvironmentAuthUndeclaredStatusError",
        status: 502,
      });
    }),
  );

  it.effect.each(LOADERS)("uses current relay authorization and endpoint for $name", (loader) =>
    Effect.gen(function* () {
      const harness = makeHarness(() => Response.json(loader.response));
      const result = yield* loader.load(harness.input).pipe(Effect.provide(harness.httpLayer));

      expect(result).toEqual(loader.expected);
      expect(harness.calls).toHaveLength(1);
      const call = harness.calls[0]!;
      const url = new URL(call.url);
      expect(url.origin).toBe(CURRENT_ORIGIN);
      expect(url.pathname).toBe(loader.path);
      expect(call.init.method).toBe(loader.method);
      expect(new Headers(call.init.headers).get("authorization")).toBe("DPoP current-token");
      expect(new Headers(call.init.headers).get("dpop")).toBe("proof-1");
      expect(call.init.credentials).toBeUndefined();
      if (loader.path.startsWith("/api/orchestration/")) {
        expect(new Headers(call.init.headers).get(ORCHESTRATION_PROTOCOL_HEADER)).toBe(
          ORCHESTRATION_PROTOCOL_VERSION_TEXT,
        );
      }
      expect(harness.authorizations).toEqual([preparedAuthorizationRequest]);
      // The proof signs exactly the URL sent; signers drop the query for `htu`.
      expect(harness.proofs).toEqual([
        { method: loader.method, url: call.url, accessToken: "current-token" },
      ]);
      if (loader.name === "older thread history") {
        expect(url.searchParams.get("cursor")).toBe("older-page");
      }
      expect(PREPARED.httpAuthorization).toMatchObject({ accessToken: "expired-token" });
    }),
  );

  // MCP-created thread ids contain ":", which the request path percent-encodes.
  // The DPoP proof must sign the URL that is actually sent, or the environment
  // rejects it as a URL mismatch.
  const MCP_THREAD_ID = ThreadId.make("mcp:3534bc83-1c17-4a1e-9118-601c2766d355");
  const MCP_THREAD_LOADERS: ReadonlyArray<
    Pick<(typeof LOADERS)[number], "name" | "response" | "load">
  > = [
    {
      name: "bounded thread snapshot",
      response: encodeBoundedSnapshot(BOUNDED_THREAD),
      load: (input: HttpInput) =>
        fetchEnvironmentBoundedThreadSnapshot({ ...input, threadId: MCP_THREAD_ID }),
    },
  ];
  it.effect.each(MCP_THREAD_LOADERS)(
    "signs the sent URL for a $name of a thread id that needs encoding",
    (loader) =>
      Effect.gen(function* () {
        const harness = makeHarness(() => Response.json(loader.response));
        yield* loader.load(harness.input).pipe(Effect.provide(harness.httpLayer));

        const sent = harness.calls[0]!.url;
        expect(new URL(sent).pathname).toContain("/mcp%3A3534bc83-");
        expect(harness.proofs.map((proof) => proof.url)).toEqual([sent]);
      }),
  );

  it.effect("retries a rejected diff once with a new token, endpoint, and proof", () =>
    Effect.gen(function* () {
      const harness = makeHarness((requestNumber) =>
        requestNumber === 1 ? credentialRejectedResponse() : Response.json(DIFF_RESULT),
      );
      const result = yield* PullRequestDiffLoader.fetchEnvironmentPullRequestDiff({
        ...harness.input,
        diff: DIFF,
      }).pipe(Effect.provide(harness.httpLayer));

      expect(result).toEqual(DIFF_RESULT);
      expect(harness.authorizations).toEqual([
        preparedAuthorizationRequest,
        { expectedEnvironmentId: TARGET.environmentId, rejectedAccessToken: "current-token" },
      ]);
      expect(harness.calls.map((call) => call.url)).toEqual([
        `${CURRENT_ORIGIN}/api/pull-requests/diff`,
        `${RENEWED_ORIGIN}/api/pull-requests/diff`,
      ]);
      expect(
        harness.calls.map((call) => new Headers(call.init.headers).get("authorization")),
      ).toEqual(["DPoP current-token", "DPoP renewed-token"]);
      expect(harness.calls.map((call) => new Headers(call.init.headers).get("dpop"))).toEqual([
        "proof-1",
        "proof-2",
      ]);
      expect(harness.proofs[1]).toEqual({
        method: "POST",
        url: `${RENEWED_ORIGIN}/api/pull-requests/diff`,
        accessToken: "renewed-token",
      });
      expect(harness.calls[1]!.init.body).toEqual(harness.calls[0]!.init.body);
    }),
  );

  it.effect("renews credentials captured by the bounded snapshot loader", () =>
    Effect.gen(function* () {
      const harness = makeHarness((requestNumber) =>
        requestNumber === 1
          ? credentialRejectedResponse()
          : Response.json(encodeBoundedSnapshot(BOUNDED_THREAD)),
      );
      const layerLoader = BoundedThreadSnapshotHttp.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            harness.httpLayer,
            Layer.succeed(
              ManagedRelay.ManagedRelayDpopSigner,
              Option.getOrThrow(harness.input.signer),
            ),
            Layer.succeed(
              RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
              harness.remoteAuthorization,
            ),
          ),
        ),
      );
      const loader = yield* ThreadSnapshotLoader.ThreadSnapshotLoader.pipe(
        Effect.provide(layerLoader),
      );
      const result = yield* loader.load(PREPARED, THREAD.projection.thread.id);
      expect(result).toEqual({
        _tag: "present",
        snapshot: { ...THREAD, latestLocalTurnOrdinal: BOUNDED_THREAD.latestLocalTurnOrdinal },
        history: {
          historyCursor: BOUNDED_THREAD.historyCursor,
          hasMoreHistory: true,
          latestLocalTurnOrdinal: BOUNDED_THREAD.latestLocalTurnOrdinal,
        },
      });
      expect(harness.calls).toHaveLength(2);
      expect(new Headers(harness.calls[1]!.init.headers).get("authorization")).toBe(
        "DPoP renewed-token",
      );
    }),
  );

  it.effect("preserves the credential rejection after the one recovery attempt fails", () =>
    Effect.gen(function* () {
      const harness = makeHarness(() => credentialRejectedResponse());
      const error = yield* PullRequestDiffLoader.fetchEnvironmentPullRequestDiff({
        ...harness.input,
        diff: DIFF,
      }).pipe(Effect.provide(harness.httpLayer), Effect.flip);

      expect(error).toMatchObject({
        _tag: "PullRequestDiffCredentialRejectedError",
        traceId: "trace-rejected",
      });
      expect(harness.calls).toHaveLength(2);
      expect(harness.authorizations).toHaveLength(2);
    }),
  );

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
  ])("does not renew or retry on $name", ({ reply, errorTag }) =>
    Effect.gen(function* () {
      const harness = makeHarness(reply);
      const error = yield* PullRequestDiffLoader.fetchEnvironmentPullRequestDiff({
        ...harness.input,
        diff: DIFF,
      }).pipe(Effect.provide(harness.httpLayer), Effect.flip);

      expect(error._tag).toBe(errorTag);
      expect(harness.calls).toHaveLength(1);
      expect(harness.authorizations).toEqual([preparedAuthorizationRequest]);
    }),
  );

  it.effect.each([
    { direct: true, failure: { credentialFailureReason: "session_revoked" }, retry: false },
    { direct: true, failure: { dpopFailureReason: "key_mismatch" }, retry: false },
    { direct: true, failure: { reason: "missing_credential" }, retry: false },
    { direct: true, failure: { credentialFailureReason: "session_expired" }, retry: true },
    { direct: false, failure: { credentialFailureReason: "session_revoked" }, retry: true },
    { direct: false, failure: { dpopFailureReason: "key_mismatch" }, retry: true },
  ] as const)(
    "preserves HTTP auth diagnosis or renews once: direct=$direct, failure=$failure",
    ({ direct, failure, retry }) =>
      Effect.gen(function* () {
        const rejection = {
          _tag: "EnvironmentAuthInvalidError",
          code: "auth_invalid",
          reason: "invalid_credential",
          traceId: "trace-rejected",
          ...failure,
        };
        const harness = makeHarness((requestNumber) =>
          requestNumber === 1 ? Response.json(rejection, { status: 401 }) : Response.json(SHELL),
        );
        const connection = { connectionId: "dpop:direct-1", httpBaseUrl: PREPARED.httpBaseUrl };
        const directAuthorizations: Array<string | undefined> = [];
        const remoteAuthorization =
          RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization.of({
            ...harness.remoteAuthorization,
            authorizeDirectDpopHttp: (input, rejectedAccessToken) =>
              Effect.gen(function* () {
                directAuthorizations.push(rejectedAccessToken);
                if (rejectedAccessToken !== undefined && !retry) {
                  return yield* new ConnectionBlockedError({
                    reason: "authentication",
                    detail: "The environment credential is invalid.",
                    hop: "server",
                    via: "direct",
                  });
                }
                return {
                  _tag: "Dpop" as const,
                  accessToken:
                    rejectedAccessToken === undefined ? "current-token" : "renewed-token",
                  expiresAtEpochMs: 3_600_000,
                  directConnection: input,
                };
              }),
          });
        const result = yield* fetchEnvironmentShellSnapshot({
          ...harness.input,
          prepared: direct
            ? {
                ...PREPARED,
                httpAuthorization: {
                  _tag: "Dpop",
                  accessToken: "expired-direct-token",
                  expiresAtEpochMs: 0,
                  directConnection: connection,
                },
              }
            : PREPARED,
          remoteAuthorization: Option.some(remoteAuthorization),
        }).pipe(Effect.provide(harness.httpLayer), Effect.result);

        expect(result).toMatchObject(
          retry ? { _tag: "Success", success: SHELL } : { _tag: "Failure", failure: rejection },
        );
        expect(harness.calls).toHaveLength(retry ? 2 : 1);
        expect(directAuthorizations).toEqual(
          direct ? (retry ? [undefined, "current-token"] : [undefined]) : [],
        );
        if (retry) {
          expect(new Headers(harness.calls[1]!.init.headers).get("authorization")).toBe(
            "DPoP renewed-token",
          );
        }
      }),
  );

  it.effect("recovers a session's unauthenticated 200 response before checking permissions", () =>
    Effect.gen(function* () {
      const harness = makeHarness((requestNumber) =>
        Response.json(requestNumber === 1 ? UNAUTHENTICATED_SESSION : SESSION),
      );
      const result = yield* fetchEnvironmentSessionState(harness.input).pipe(
        Effect.provide(harness.httpLayer),
      );

      expect(result).toEqual(SESSION);
      expect(harness.authorizations[1]).toEqual({
        expectedEnvironmentId: TARGET.environmentId,
        rejectedAccessToken: "current-token",
      });
      expect(harness.calls).toHaveLength(2);
    }),
  );

  it.effect(
    "waits longer for session permissions after the environment is too slow to answer",
    () =>
      Effect.gen(function* () {
        const requests = yield* Queue.unbounded<number>();
        let answer: () => void = () => {};
        const answered = new Promise<void>((resolve) => {
          answer = resolve;
        });
        const harness = makeHarness((requestNumber) => {
          Queue.offerUnsafe(requests, requestNumber);
          return requestNumber === 1
            ? new Promise<Response>(() => {})
            : answered.then(() => Response.json(SESSION));
        });
        const load = yield* fetchEnvironmentSessionState({
          prepared: { ...PREPARED, httpAuthorization: { _tag: "Bearer", token: "bearer-token" } },
          signer: Option.none(),
          timeoutMs: 1_000,
        }).pipe(Effect.provide(harness.httpLayer), Effect.forkChild({ startImmediately: true }));

        yield* Queue.take(requests);
        yield* TestClock.adjust("1 second");
        expect(yield* nextRequestOrSettled(requests, load)).toBe("sent");
        yield* TestClock.adjust("1500 millis");
        answer();

        expect(yield* Fiber.await(load)).toStrictEqual(Exit.succeed(SESSION));
        expect(harness.calls).toHaveLength(2);
      }),
  );

  it.effect("waits for an older history page that takes longer than a few seconds to arrive", () =>
    Effect.gen(function* () {
      const requests = yield* Queue.unbounded<number>();
      let answer: () => void = () => {};
      const answered = new Promise<void>((resolve) => {
        answer = resolve;
      });
      const harness = makeHarness((requestNumber) => {
        Queue.offerUnsafe(requests, requestNumber);
        return answered.then(() => Response.json(THREAD_HISTORY));
      });
      const load = yield* fetchEnvironmentThreadHistoryPage({
        ...harness.input,
        threadId: THREAD.projection.thread.id,
        cursor: "older-page",
      }).pipe(Effect.provide(harness.httpLayer), Effect.forkChild({ startImmediately: true }));

      yield* Queue.take(requests);
      yield* TestClock.adjust("20 seconds");
      answer();

      expect(yield* Fiber.await(load)).toStrictEqual(Exit.succeed(THREAD_HISTORY));
      expect(harness.calls).toHaveLength(1);
    }),
  );

  it.effect("reports persistent session rejection instead of showing missing permissions", () =>
    Effect.gen(function* () {
      const harness = makeHarness(() => Response.json(UNAUTHENTICATED_SESSION));
      const error = yield* fetchEnvironmentSessionState(harness.input).pipe(
        Effect.provide(harness.httpLayer),
        Effect.flip,
      );

      expect(error).toMatchObject({
        _tag: "RemoteEnvironmentAuthFetchError",
        message: "The environment rejected the renewed session authorization.",
      });
      expect(harness.calls).toHaveLength(2);
      const rejectedLookup = AsyncResult.failure<AuthSessionState, typeof error>(Cause.fail(error));
      expect(sessionDeniesScope(rejectedLookup, "orchestration:read")).toBe(true);
    }),
  );

  it.effect.each([
    { name: "cookie", authorization: null },
    { name: "bearer", authorization: { _tag: "Bearer", token: "bearer-token" } },
  ] satisfies ReadonlyArray<{ name: string; authorization: PreparedHttpAuthorization | null }>)(
    "leaves $name sessions unchanged without relay services",
    ({ authorization }) =>
      Effect.gen(function* () {
        const harness = makeHarness(() => Response.json(UNAUTHENTICATED_SESSION));
        const result = yield* fetchEnvironmentSessionState({
          prepared: { ...PREPARED, httpAuthorization: authorization },
          signer: Option.none(),
        }).pipe(Effect.provide(harness.httpLayer));

        expect(result).toEqual(UNAUTHENTICATED_SESSION);
        expect(harness.calls).toHaveLength(1);
        expect(harness.authorizations).toEqual([]);
        expect(new Headers(harness.calls[0]!.init.headers).get("authorization")).toBe(
          authorization === null ? null : "Bearer bearer-token",
        );
        expect(harness.calls[0]!.init.credentials).toBe(
          authorization === null ? "include" : undefined,
        );
      }),
  );

  // Hosts from before the `/:use` ticket route answer 404 there but still issue bare tickets.
  it.effect.each([
    {
      name: "relay",
      authorization: { _tag: "Dpop", accessToken: "expired-token", expiresAtEpochMs: 0 },
      origin: CURRENT_ORIGIN,
    },
  ] satisfies ReadonlyArray<{
    name: string;
    authorization: PreparedHttpAuthorization;
    origin: string;
  }>)(
    "falls back to the bare ticket path for $name media streams on a host without the audience route",
    ({ authorization, origin }) =>
      Effect.gen(function* () {
        const harness = makeHarness((requestNumber) =>
          requestNumber === 1
            ? Response.json({ message: "Not Found" }, { status: 404 })
            : Response.json({ ticket: "bare-ticket", expiresAt: "2026-05-01T12:05:00.000Z" }),
        );
        const access = yield* resolveDeviceHubAccess({
          prepared: { ...PREPARED, httpAuthorization: authorization },
          hubBasePath: "/api/preview-stream",
        }).pipe(
          Effect.provide(harness.httpLayer),
          Effect.provideService(
            ManagedRelay.ManagedRelayDpopSigner,
            Option.getOrThrow(harness.input.signer),
          ),
          Effect.provideService(
            RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
            harness.remoteAuthorization,
          ),
        );

        expect(access.query).toEqual({ wsTicket: "bare-ticket" });
        expect(harness.calls.map((call) => call.url)).toEqual([
          `${origin}/api/auth/websocket-ticket/media`,
          `${origin}/api/auth/websocket-ticket`,
        ]);
        expect(harness.calls.map((call) => new Headers(call.init.headers).get("dpop"))).toEqual(
          authorization._tag === "Dpop" ? ["proof-1", "proof-2"] : [null, null],
        );
        expect(harness.proofs.map((proof) => proof.url)).toEqual(
          authorization._tag === "Dpop" ? harness.calls.map((call) => call.url) : [],
        );
      }),
  );

  it.effect("reports renewal failure without sending the expired prepared token", () =>
    Effect.gen(function* () {
      const harness = makeHarness(() => Response.json(SESSION));
      const failure = new ConnectionTransientError({
        reason: "transport",
        detail: "Relay unavailable",
      });
      const remoteAuthorization = RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization.of({
        ...harness.remoteAuthorization,
        authorizeDpopHttp: () => Effect.fail(failure),
      });
      const error = yield* fetchEnvironmentSessionState({
        ...harness.input,
        remoteAuthorization: Option.some(remoteAuthorization),
      }).pipe(Effect.provide(harness.httpLayer), Effect.flip);

      expect(error).toMatchObject({
        _tag: "RemoteEnvironmentAuthFetchError",
        message: "Could not authorize the environment request.",
        cause: failure,
      });
      expect(harness.calls).toEqual([]);
      expect(harness.proofs).toEqual([]);
    }),
  );

  it.effect(
    "checks the HTTP origin when a request cannot reach it, not on HTTP status responses or failed credential renewal",
    () =>
      Effect.gen(function* () {
        const checks = yield* Ref.make(0);
        const prepared: PreparedConnection = {
          ...PREPARED,
          httpAuthorization: { _tag: "Bearer", token: "bearer-token" },
        };
        const preparedRef = yield* SubscriptionRef.make(Option.some(prepared));
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: PREPARED.target,
          state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
          session: yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(Option.none()),
          prepared: preparedRef,
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
          checkHttpOrigin: Ref.update(checks, (count) => count + 1),
        });
        const runSession = (respond: () => Response | Promise<Response>) =>
          fetchEnvironmentSessionState({
            prepared,
            signer: Option.none(),
            timeoutMs: 1_000,
          }).pipe(
            Effect.provide(RpcHttp.layerRemoteHttpClient(async () => respond())),
            Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
            Effect.flip,
          );

        // An HTTP 500 proves the origin answered: do not trigger failover.
        yield* runSession(() => Response.json({ message: "boom" }, { status: 500 }));
        expect(yield* Ref.get(checks)).toBe(0);

        // A network/DNS transport failure on a direct caller triggers an HTTP origin check.
        yield* runSession(() => Promise.reject(new TypeError("Failed to fetch")));
        expect(yield* Ref.get(checks)).toBe(1);

        // A stalled DPoP renewal hitting the outer timeout never reached the environment origin.
        const renewalHarness = makeHarness(() => Response.json(SESSION));
        const stalledAuthorization =
          RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization.of({
            ...renewalHarness.remoteAuthorization,
            authorizeDpopHttp: () => Effect.never,
          });
        const dpopPreparedRef = yield* SubscriptionRef.make(Option.some(PREPARED));
        const dpopSupervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          ...supervisor,
          prepared: dpopPreparedRef,
        });
        const renewalFiber = yield* executeConnectedEnvironmentHttpRequest({
          method: "GET",
          url: (urls) => urls.session(),
          timeoutMs: 1_000,
          group: "auth",
          request: ({ client, headers }) => client.session({ headers }),
        }).pipe(
          Effect.provide(renewalHarness.httpLayer),
          Effect.provideService(
            ManagedRelay.ManagedRelayDpopSigner,
            Option.getOrThrow(renewalHarness.input.signer),
          ),
          Effect.provideService(
            RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
            stalledAuthorization,
          ),
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, dpopSupervisor),
          Effect.flip,
          Effect.forkChild,
        );
        yield* TestClock.adjust("1 second");
        const renewalTimeout = yield* Fiber.join(renewalFiber);
        expect(renewalTimeout._tag).toBe("RemoteEnvironmentAuthTimeoutError");
        expect(renewalHarness.calls).toEqual([]);
        expect(yield* Ref.get(checks)).toBe(1);

        // A failed credential renewal belongs to the HTTP operation and must never replace the socket.
        const directPrepared: PreparedConnection = {
          ...PREPARED,
          httpAuthorization: {
            _tag: "Dpop",
            accessToken: "expired-direct-token",
            expiresAtEpochMs: 0,
            directConnection: {
              connectionId: "dpop:direct-1",
              httpBaseUrl: PREPARED.httpBaseUrl,
            },
          },
        };
        const directPreparedRef = yield* SubscriptionRef.make(Option.some(directPrepared));
        const directSupervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          ...supervisor,
          prepared: directPreparedRef,
        });
        const runDirectRenewal = (
          authorizeDirectDpopHttp: RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization["Service"]["authorizeDirectDpopHttp"],
        ) =>
          executeConnectedEnvironmentHttpRequest({
            method: "GET",
            url: (urls) => urls.session(),
            timeoutMs: 1_000,
            group: "auth",
            request: ({ client, headers }) => client.session({ headers }),
          }).pipe(
            Effect.provide(renewalHarness.httpLayer),
            Effect.provideService(
              ManagedRelay.ManagedRelayDpopSigner,
              Option.getOrThrow(renewalHarness.input.signer),
            ),
            Effect.provideService(
              RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
              RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization.of({
                ...renewalHarness.remoteAuthorization,
                authorizeDirectDpopHttp,
              }),
            ),
            Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, directSupervisor),
            Effect.flip,
          );

        yield* runDirectRenewal(() =>
          Effect.fail(
            new ConnectionBlockedError({
              reason: "authentication",
              detail: "The environment credential is invalid.",
              hop: "server",
              via: "direct",
            }),
          ),
        );
        expect(yield* Ref.get(checks)).toBe(1);

        yield* runDirectRenewal(() =>
          Effect.fail(
            new ConnectionTransientError({
              reason: "network",
              detail: "Could not resolve host.",
              hop: "server",
              via: "direct",
            }),
          ),
        );
        expect(yield* Ref.get(checks)).toBe(1);

        const directTimeoutFiber = yield* runDirectRenewal(() => Effect.never).pipe(
          Effect.forkChild,
        );
        yield* TestClock.adjust("1 second");
        const directTimeout = yield* Fiber.join(directTimeoutFiber);
        expect(directTimeout._tag).toBe("RemoteEnvironmentAuthTimeoutError");
        expect(yield* Ref.get(checks)).toBe(1);

        // A blocked registry lease lock must not delay the caller's timeout, and the detached lookup is bounded.
        const lookupStarted = yield* Deferred.make<void>();
        const lookupInterrupted = yield* Deferred.make<void>();
        const blockedRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
          run: () =>
            Deferred.succeed(lookupStarted, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() => Deferred.succeed(lookupInterrupted, undefined)),
            ),
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
        const blockedTimeoutFiber = yield* executeAuthenticatedEnvironmentHttpRequest({
          prepared,
          signer: Option.none(),
          method: "GET",
          url: (urls) => urls.session(),
          timeoutMs: 1_000,
          group: "auth",
          request: ({ client, headers }) => client.session({ headers }),
        }).pipe(
          Effect.provide(RpcHttp.layerRemoteHttpClient(() => new Promise<Response>(() => {}))),
          Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, blockedRegistry),
          Effect.flip,
          Effect.forkChild,
        );
        yield* TestClock.adjust("1 second");
        const blockedTimeout = yield* Fiber.join(blockedTimeoutFiber);
        expect(blockedTimeout._tag).toBe("RemoteEnvironmentAuthTimeoutError");
        yield* Deferred.await(lookupStarted);
        yield* TestClock.adjust("5 seconds");
        yield* Deferred.await(lookupInterrupted);
      }).pipe(Effect.provide(TestClock.layer())),
  );
});
