import { ORCHESTRATION_PROTOCOL_VERSION_TEXT, ProjectId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import * as Story from "../testkit/story/Story.ts";

const { HttpAuth } = Story;

const {
  ALL_LOADERS,
  BOUNDED_THREAD,
  CURRENT_ORIGIN,
  DIFF_RESULT,
  DIRECT_ORIGIN,
  MCP_THREAD_ID,
  PREVIOUS_ORIGIN,
  RELAYED_ORIGIN,
  RENEWED_ORIGIN,
  SESSION,
  SHELL,
  THREAD,
  THREAD_HISTORY,
  TRANSCRIPT,
  UNAUTHENTICATED_SESSION,
} = HttpAuth;

describe("Spec: Authenticated Environment HTTP Requests", () => {
  it.effect(
    "authorizes all HTTP loaders and percent-encoded MCP thread IDs via current relay",
    () => {
      const host = HttpAuth.host("env-http-loaders", {
        httpBaseUrl: CURRENT_ORIGIN,
        aliasOrigins: [PREVIOUS_ORIGIN],
        dpopEnabled: true,
      });

      return Story.make({
        name: "relay-http-loaders-and-mcp-encoding",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [host],
      })(
        Story.Relay.linkHost(host, { httpBaseUrl: CURRENT_ORIGIN }),
        HttpAuth.serveAllLoaders(host),

        // All 6 HTTP loaders authorize via the current relay origin and reuse a single relay /connect.
        ...ALL_LOADERS.flatMap((loader) => [
          HttpAuth.fetch(host, loader),
          HttpAuth.expectLoaderAuthorizedViaRelay(host, loader, { origin: CURRENT_ORIGIN }),
        ]),
        HttpAuth.expectLastCall({ totalRelayConnects: 1, forbiddenOrigin: PREVIOUS_ORIGIN }),

        // Percent-encoded MCP thread IDs preserve exact encoding across both request URL and DPoP proof.
        HttpAuth.fetch(host, "bounded-thread", { threadId: MCP_THREAD_ID }),
        HttpAuth.expectSuccess(BOUNDED_THREAD),
        HttpAuth.expectLastCall({
          requestCount: 1,
          pathnameContains: "/mcp%3A3534bc83-",
          proofForLastUrl: { method: "GET" },
        }),
      );
    },
  );

  it.effect(
    "renews on 401 with origin rotation, replays POST body, and renews ThreadSnapshotLoader",
    () => {
      const relayHost = HttpAuth.host("env-http-relay-rotate", {
        httpBaseUrl: CURRENT_ORIGIN,
        aliasOrigins: [PREVIOUS_ORIGIN, RENEWED_ORIGIN],
        dpopEnabled: true,
      });

      return Story.make({
        name: "dpop-401-renewal-origin-rotation",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [relayHost],
      })(
        Story.Relay.linkHost(relayHost, { httpBaseUrl: CURRENT_ORIGIN }),

        HttpAuth.respond(relayHost, "pr-diff", {
          kind: "reject-once-then-ok",
          rotateRelayOriginOnReject: RENEWED_ORIGIN,
        }),
        HttpAuth.fetch(relayHost, "pr-diff"),
        HttpAuth.expectSuccess(DIFF_RESULT),
        HttpAuth.expectLastCall({
          relayConnects: 2,
          urls: [
            `${CURRENT_ORIGIN}/api/pull-requests/diff`,
            `${RENEWED_ORIGIN}/api/pull-requests/diff`,
          ],
          freshDpopTokenOnRetry: true,
          distinctDpopProofs: true,
          preservedBody: true,
          proofForLastUrl: { method: "POST" },
        }),

        HttpAuth.respond(relayHost, "bounded-thread", { kind: "reject-once-then-ok" }),
        HttpAuth.fetch(relayHost, "thread-snapshot"),
        HttpAuth.expectSuccess({
          _tag: "present",
          snapshot: { ...THREAD, latestLocalTurnOrdinal: BOUNDED_THREAD.latestLocalTurnOrdinal },
          history: {
            historyCursor: BOUNDED_THREAD.historyCursor,
            hasMoreHistory: true,
            latestLocalTurnOrdinal: BOUNDED_THREAD.latestLocalTurnOrdinal,
          },
        }),
        HttpAuth.expectLastCall({
          requestCount: 2,
          relayConnects: 1,
          freshDpopTokenOnRetry: true,
        }),
      );
    },
  );

  it.effect(
    "stops after one renewal on persistent 401 and skips renewal on non-renewable 403/401 errors",
    () => {
      const relayHost = HttpAuth.host("env-http-non-renewable", {
        httpBaseUrl: CURRENT_ORIGIN,
        aliasOrigins: [PREVIOUS_ORIGIN],
        dpopEnabled: true,
      });

      return Story.make({
        name: "dpop-persistent-401-and-non-renewable",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [relayHost],
      })(
        Story.Relay.linkHost(relayHost, { httpBaseUrl: CURRENT_ORIGIN }),
        HttpAuth.respond(relayHost, "pr-diff", { kind: "ok" }),
        HttpAuth.fetch(relayHost, "pr-diff"),

        HttpAuth.respond(relayHost, "pr-diff", { kind: "reject-always" }),
        HttpAuth.fetch(relayHost, "pr-diff"),
        HttpAuth.expectFailure({
          _tag: "PullRequestDiffCredentialRejectedError",
          traceId: "trace-rejected",
        }),
        HttpAuth.expectLastCall({ requestCount: 2, relayConnects: 1 }),

        HttpAuth.respond(relayHost, "pr-diff", {
          kind: "scope-required",
          requiredScope: "orchestration:read",
        }),
        HttpAuth.fetch(relayHost, "pr-diff"),
        HttpAuth.expectFailure({ _tag: "EnvironmentScopeRequiredError" }),
        HttpAuth.expectLastCall({ requestCount: 1, relayConnects: 0 }),

        HttpAuth.respond(relayHost, "pr-diff", {
          kind: "reject-always",
          reason: "missing_credential",
        }),
        HttpAuth.fetch(relayHost, "pr-diff"),
        HttpAuth.expectFailure({ _tag: "EnvironmentAuthInvalidError" }),
        HttpAuth.expectLastCall({ requestCount: 1, relayConnects: 0 }),
      );
    },
  );

  it.effect("enforces direct vs relay DPoP 401 diagnosis renewal matrix", () => {
    const relayHost = HttpAuth.host("env-http-relay-matrix", {
      httpBaseUrl: CURRENT_ORIGIN,
      aliasOrigins: [PREVIOUS_ORIGIN],
      dpopEnabled: true,
    });
    const directHost = HttpAuth.host("env-http-direct-matrix", {
      label: "Direct DPoP environment",
      httpBaseUrl: DIRECT_ORIGIN,
      dpopEnabled: true,
    });

    const dpop401Matrix = [
      { direct: true, failure: { credentialFailureReason: "session_revoked" }, retry: false },
      { direct: true, failure: { dpopFailureReason: "key_mismatch" }, retry: false },
      { direct: true, failure: { reason: "missing_credential" }, retry: false },
      { direct: true, failure: { credentialFailureReason: "session_expired" }, retry: true },
      { direct: false, failure: { credentialFailureReason: "session_revoked" }, retry: true },
      { direct: false, failure: { dpopFailureReason: "key_mismatch" }, retry: true },
    ] as const;

    return Story.make({
      name: "dpop-401-diagnosis-matrix",
      initialCloudAccount: { accountId: "account-1" },
      hosts: [relayHost, directHost],
    })(
      Story.Relay.linkHost(relayHost, { httpBaseUrl: CURRENT_ORIGIN }),
      HttpAuth.respond(relayHost, "shell", { kind: "ok" }),
      HttpAuth.fetch(relayHost, "shell"),
      Story.Client.pair(directHost),
      Story.Client.awaitConnected(directHost, { minGeneration: 1 }),

      ...dpop401Matrix.flatMap(({ direct, failure, retry }) => {
        const target = direct ? directHost : relayHost;
        const rejection = {
          _tag: "EnvironmentAuthInvalidError",
          code: "auth_invalid",
          reason: "invalid_credential",
          traceId: "trace-rejected",
          ...failure,
        };
        return [
          HttpAuth.respond(target, "shell", { kind: "reject-once-then-ok", rejection }),
          direct &&
            // Fail /oauth/token on non-retried direct errors so a mistaken renewal would overwrite the diagnosis.
            HttpAuth.setTokenExchange(
              directHost,
              retry ? null : { status: 401, reason: "invalid_credential" },
            ),
          direct && HttpAuth.expectDirectDpopPrepared(directHost),
          HttpAuth.fetch(target, "shell", {
            auth: direct ? "current-prepared" : "stale-relay",
          }),
          retry ? HttpAuth.expectSuccess(SHELL) : HttpAuth.expectFailure(rejection),
          HttpAuth.expectLastCall({
            requestCount: retry ? 2 : 1,
            relayConnects: direct ? 0 : 1,
            tokenExchanges: direct ? (retry ? 1 : 0) : 1,
            freshDpopTokenOnRetry: retry,
          }),
        ];
      }),
    );
  });

  it.effect("bypasses relay renewal and DPoP signing for cookie and bearer credentials", () => {
    const host = HttpAuth.host("env-http-cookie-bearer", {
      httpBaseUrl: CURRENT_ORIGIN,
      aliasOrigins: [PREVIOUS_ORIGIN],
      dpopEnabled: true,
    });

    return Story.make({
      name: "cookie-and-bearer-bypass-dpop",
      initialCloudAccount: { accountId: "account-1" },
      hosts: [host],
    })(
      Story.Relay.linkHost(host, { httpBaseUrl: CURRENT_ORIGIN }),
      HttpAuth.respond(host, "session", { kind: "unauthenticated-always" }),

      HttpAuth.fetch(host, "session", { auth: "cookie", baseUrl: CURRENT_ORIGIN }),
      HttpAuth.expectSuccess(UNAUTHENTICATED_SESSION),
      HttpAuth.expectLastCall({
        requestCount: 1,
        authorizationHeader: undefined,
        fetchCredentials: "include",
        relayConnects: 0,
        dpopProofCount: 0,
      }),

      HttpAuth.fetch(host, "session", {
        auth: "bearer",
        bearerToken: "bearer-token",
        baseUrl: CURRENT_ORIGIN,
      }),
      HttpAuth.expectSuccess(UNAUTHENTICATED_SESSION),
      HttpAuth.expectLastCall({
        requestCount: 1,
        authorizationHeader: "Bearer bearer-token",
        fetchCredentials: undefined,
        relayConnects: 0,
        dpopProofCount: 0,
      }),
    );
  });

  it.effect(
    "falls back from 404 media WS ticket to legacy websocket-ticket with a distinct DPoP proof",
    () => {
      const host = HttpAuth.host("env-http-media-ticket", {
        httpBaseUrl: CURRENT_ORIGIN,
        aliasOrigins: [PREVIOUS_ORIGIN],
        dpopEnabled: true,
      });

      return Story.make({
        name: "media-ws-ticket-404-fallback",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [host],
      })(
        Story.Relay.linkHost(host, { httpBaseUrl: CURRENT_ORIGIN }),
        HttpAuth.respond(host, "media-ticket", {
          kind: "status",
          status: 404,
          body: { message: "Not Found" },
        }),
        HttpAuth.fetch(host, "device-hub", { hubBasePath: "/api/preview-stream" }),
        HttpAuth.expectSuccess({ query: { wsTicket: "ws-ticket-1" } }, { match: true }),
        HttpAuth.expectLastCall({
          urls: [
            `${CURRENT_ORIGIN}/api/auth/websocket-ticket/media`,
            `${CURRENT_ORIGIN}/api/auth/websocket-ticket`,
          ],
          distinctDpopProofs: true,
          proofsForAllUrls: { method: "POST", sameAccessToken: true },
          relayConnects: 1,
        }),
      );
    },
  );

  it.effect(
    "renews on unauthenticated 200 session and denies scopes when persistent after renewal",
    () => {
      const host = HttpAuth.host("env-http-session-200", {
        httpBaseUrl: CURRENT_ORIGIN,
        aliasOrigins: [PREVIOUS_ORIGIN],
        dpopEnabled: true,
      });

      return Story.make({
        name: "session-200-unauthenticated-renewal",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [host],
      })(
        Story.Relay.linkHost(host, { httpBaseUrl: CURRENT_ORIGIN }),
        HttpAuth.respond(host, "session", { kind: "ok" }),
        HttpAuth.fetch(host, "session"),

        HttpAuth.respond(host, "session", { kind: "unauthenticated-once-then-ok" }),
        HttpAuth.fetch(host, "session"),
        HttpAuth.expectSuccess(SESSION),
        HttpAuth.expectLastCall({
          requestCount: 2,
          relayConnects: 1,
          freshDpopTokenOnRetry: true,
        }),

        HttpAuth.respond(host, "session", { kind: "unauthenticated-always" }),
        HttpAuth.fetch(host, "session"),
        HttpAuth.expectFailure(
          {
            _tag: "RemoteEnvironmentAuthFetchError",
            message: "The environment rejected the renewed session authorization.",
          },
          { deniesScope: "orchestration:read" },
        ),
        HttpAuth.expectLastCall({ requestCount: 2, relayConnects: 1 }),
      );
    },
  );

  it.effect(
    "aborts hung session requests at 1s timeout while allowing 20s stalls on thread history pages",
    () => {
      const host = HttpAuth.host("env-http-timeouts", {
        httpBaseUrl: CURRENT_ORIGIN,
        aliasOrigins: [PREVIOUS_ORIGIN],
        dpopEnabled: true,
      });

      return Story.make({
        name: "session-timeout-and-history-stall",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [host],
      })(
        Story.Relay.linkHost(host, { httpBaseUrl: CURRENT_ORIGIN }),

        // Hung bearer session request aborts on 1s timeout, retries once, and succeeds after 1.5s.
        HttpAuth.respond(host, "session", { kind: "hang-first-gate-second" }),
        HttpAuth.startFetch("slow-session", host, "session", {
          auth: "bearer",
          bearerToken: "bearer-token",
          baseUrl: CURRENT_ORIGIN,
          timeoutMs: 1_000,
        }),
        HttpAuth.awaitRequest(host, "session"),
        Story.advance("1 second"),
        HttpAuth.awaitRequest(host, "session", {
          racePending: { name: "slow-session", expect: "sent" },
        }),
        Story.advance("1500 millis"),
        HttpAuth.releaseGate(host, "session"),
        HttpAuth.awaitPending("slow-session"),
        HttpAuth.expectSuccess(SESSION),
        HttpAuth.expectLastCall({ abortedFlags: [true, false] }),

        // Older thread history page has no premature timeout across a 20s stall.
        HttpAuth.respond(host, "thread-history", { kind: "gate-then-ok" }),
        HttpAuth.startFetch("slow-history", host, "thread-history"),
        HttpAuth.awaitRequest(host, "thread-history"),
        Story.advance("20 seconds"),
        HttpAuth.releaseGate(host, "thread-history"),
        HttpAuth.awaitPending("slow-history"),
        HttpAuth.expectSuccess(THREAD_HISTORY),
        HttpAuth.expectLastCall({ requestCount: 1, abortedFlags: [false] }),
        Story.settle(10),
      );
    },
  );

  it.effect(
    "short-circuits on relay 503 during renewal without hitting host or signing host proofs",
    () => {
      const host = HttpAuth.host("env-http-relay-503", {
        httpBaseUrl: CURRENT_ORIGIN,
        aliasOrigins: [PREVIOUS_ORIGIN],
        dpopEnabled: true,
      });

      return Story.make({
        name: "relay-503-renewal-short-circuit",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [host],
      })(
        Story.Relay.linkHost(host, { httpBaseUrl: CURRENT_ORIGIN }),
        HttpAuth.invalidateDpop(host, "cached"),
        HttpAuth.setRelayConnectFault(host, { kind: "unavailable", status: 503 }),
        HttpAuth.fetch(host, "session"),
        HttpAuth.expectFailure({
          _tag: "RemoteEnvironmentAuthFetchError",
          message: "Could not authorize the environment request.",
          cause: { _tag: "ConnectionTransientError" },
        }),
        HttpAuth.expectLastCall({
          hostRequestCount: 0,
          proofOriginsExcluded: [CURRENT_ORIGIN, PREVIOUS_ORIGIN],
        }),
        HttpAuth.setRelayConnectFault(host, null),
      );
    },
  );

  it.effect("triggers checkHttpOrigin on bearer network error but not on HTTP 500", () => {
    const bearerHost = HttpAuth.host("env-http-origin-bearer", {
      label: "Bearer host",
      httpBaseUrl: CURRENT_ORIGIN,
    });

    return Story.make({ name: "http-origin-check-bearer", hosts: [bearerHost] })(
      Story.Client.registerBearer(bearerHost),
      Story.Client.awaitConnected(bearerHost, { minGeneration: 1 }),

      HttpAuth.markDescriptors(bearerHost),
      HttpAuth.respond(bearerHost, "session", {
        kind: "status",
        status: 500,
        body: { message: "boom" },
      }),
      HttpAuth.fetch(bearerHost, "session", {
        auth: "current-prepared",
        inRegistry: true,
        timeoutMs: 1_000,
      }),
      HttpAuth.expectFailure({ _tag: "RemoteEnvironmentAuthUndeclaredStatusError" }),
      Story.settle(),
      HttpAuth.expectDescriptorChecks(bearerHost, 0),

      HttpAuth.respond(bearerHost, "session", null),
      Story.Host.configure(bearerHost, "enable httpNetworkError", (h) => {
        h.endpointBehavior().httpNetworkError = true;
      }),
      HttpAuth.fetch(bearerHost, "session", {
        auth: "current-prepared",
        inRegistry: true,
        timeoutMs: 1_000,
      }),
      HttpAuth.expectFailure({ _tag: "RemoteEnvironmentAuthFetchError" }),
      Story.settle(),
      Story.Host.configure(bearerHost, "disable httpNetworkError", (h) => {
        h.endpointBehavior().httpNetworkError = false;
      }),
      HttpAuth.expectDescriptorChecks(bearerHost, 1),
    );
  });

  it.effect(
    "skips checkHttpOrigin and reconnect on stalled relay and failed or stalled direct DPoP renewals",
    () => {
      const relayHost = HttpAuth.host("env-http-origin-relay", {
        label: "Relay host",
        httpBaseUrl: RELAYED_ORIGIN,
        dpopEnabled: true,
      });
      const directHost = HttpAuth.host("env-http-origin-direct", {
        label: "Direct DPoP host",
        httpBaseUrl: DIRECT_ORIGIN,
        dpopEnabled: true,
      });

      return Story.make({
        name: "http-origin-check-dpop-renewal-failures",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [relayHost, directHost],
      })(
        Story.Relay.linkHost(relayHost, { httpBaseUrl: RELAYED_ORIGIN }),
        Story.Client.registerRelay(relayHost),
        Story.Client.awaitConnected(relayHost, { minGeneration: 1 }),
        Story.Client.pair(directHost),
        Story.Client.awaitConnected(directHost, { minGeneration: 1 }),

        // Stalled relay DPoP renewal times out without origin check, reconnect, or host session call.
        HttpAuth.invalidateDpop(relayHost, "cached"),
        HttpAuth.setRelayConnectFault(relayHost, { kind: "stall" }),
        HttpAuth.markDescriptors(relayHost),
        HttpAuth.startFetch("relay-stall", relayHost, "connected-session", { timeoutMs: 1_000 }),
        Story.advance("1 second"),
        HttpAuth.awaitPending("relay-stall"),
        HttpAuth.expectFailure({ _tag: "RemoteEnvironmentAuthTimeoutError" }),
        Story.settle(),
        HttpAuth.expectDescriptorChecks(relayHost, 0, { generation: 1 }),
        HttpAuth.expectLastCall({ requestCount: 0 }),
        HttpAuth.setRelayConnectFault(relayHost, null),

        // Direct DPoP renewal failures (401, network error, 1s stall) never trigger origin check or reconnect.
        HttpAuth.expectDirectDpopPrepared(directHost),
        HttpAuth.invalidateDpop(directHost, "direct"),
        HttpAuth.markDescriptors(directHost),

        HttpAuth.setTokenExchange(directHost, { status: 401, reason: "invalid_credential" }),
        HttpAuth.fetch(directHost, "connected-session", { timeoutMs: 1_000 }),
        HttpAuth.expectFailure({
          _tag: "RemoteEnvironmentAuthFetchError",
          cause: { _tag: "ConnectionBlockedError", reason: "authentication" },
        }),
        Story.settle(),
        HttpAuth.expectDescriptorChecks(directHost, 0, { generation: 1 }),

        HttpAuth.setTokenExchange(directHost, { networkError: true }),
        HttpAuth.fetch(directHost, "connected-session", { timeoutMs: 1_000 }),
        HttpAuth.expectFailure({
          _tag: "RemoteEnvironmentAuthFetchError",
          cause: { _tag: "ConnectionTransientError" },
        }),
        Story.settle(),
        HttpAuth.expectDescriptorChecks(directHost, 0, { generation: 1 }),

        HttpAuth.setTokenExchange(directHost, { stall: true }),
        HttpAuth.startFetch("direct-stall", directHost, "connected-session", { timeoutMs: 1_000 }),
        Story.advance("1 second"),
        HttpAuth.awaitPending("direct-stall"),
        HttpAuth.expectFailure({ _tag: "RemoteEnvironmentAuthTimeoutError" }),
        Story.settle(),
        HttpAuth.expectDescriptorChecks(directHost, 0, { generation: 1 }),
        HttpAuth.setTokenExchange(directHost, null),
      );
    },
  );

  it.effect("bounds detached checkHttpOrigin EnvironmentRegistry lease lookups at 5s", () => {
    const bearerHost = HttpAuth.host("env-http-detached-lease", {
      label: "Bearer host",
      httpBaseUrl: CURRENT_ORIGIN,
    });

    return Story.make({ name: "http-detached-registry-lease-bound", hosts: [bearerHost] })(
      Story.Client.registerBearer(bearerHost),
      Story.Client.awaitConnected(bearerHost, { minGeneration: 1 }),

      // Control: detached HTTP timeout runs checkHttpOrigin when registry lock releases within 5s.
      HttpAuth.markDescriptors(bearerHost),
      HttpAuth.holdRegistryLock(bearerHost),
      Story.Host.setHttpSilent(bearerHost, true),
      HttpAuth.startFetch("detached-control", bearerHost, "detached-session", { timeoutMs: 1_000 }),
      Story.advance("1 second"),
      HttpAuth.awaitPending("detached-control"),
      HttpAuth.expectFailure({ _tag: "RemoteEnvironmentAuthTimeoutError" }),
      Story.Host.setHttpSilent(bearerHost, false),
      HttpAuth.releaseRegistryLock(),
      Story.settle(8),
      HttpAuth.expectDescriptorChecks(bearerHost, 1),

      // Clear the supervisor's 5s HTTP_ORIGIN_CHECK_COOLDOWN_MS before verifying the 5s lease bound.
      Story.advance("6 seconds"),
      Story.settle(4),
      HttpAuth.markDescriptors(bearerHost),
      HttpAuth.holdRegistryLock(bearerHost),
      Story.Host.setHttpSilent(bearerHost, true),
      HttpAuth.startFetch("detached-bounded", bearerHost, "detached-session", { timeoutMs: 1_000 }),
      Story.advance("1 second"),
      HttpAuth.awaitPending("detached-bounded"),
      HttpAuth.expectFailure({ _tag: "RemoteEnvironmentAuthTimeoutError" }),
      Story.Host.setHttpSilent(bearerHost, false),
      Story.advance("5 seconds"),
      Story.settle(6),
      HttpAuth.releaseRegistryLock(),
      Story.settle(8),
      HttpAuth.expectDescriptorChecks(bearerHost, 0),
    );
  });

  it.effect(
    "loads PR diff pages and handoff transcripts over Noise HTTP without cleartext requests or DPoP proofs",
    () => {
      const noiseHost = HttpAuth.host("env-http-noise-rpc", {
        httpBaseUrl: CURRENT_ORIGIN,
      });

      return Story.make({
        name: "noise-http-pr-diff-and-transcript",
        hosts: [noiseHost],
      })(
        HttpAuth.serveNoiseHttp(noiseHost),

        HttpAuth.fetch(noiseHost, "pr-diff", {
          auth: "current-prepared",
          diffCursor: "second-page",
        }),
        HttpAuth.expectSuccess(DIFF_RESULT),
        HttpAuth.expectLastCall({ hostRequestCount: 0, relayConnects: 0, dpopProofCount: 0 }),

        HttpAuth.fetch(noiseHost, "thread-transcript", { auth: "current-prepared" }),
        HttpAuth.expectSuccess(TRANSCRIPT),
        HttpAuth.expectLastCall({ hostRequestCount: 0, relayConnects: 0, dpopProofCount: 0 }),

        HttpAuth.setNoiseHttpRefused(noiseHost, true),
        HttpAuth.fetch(noiseHost, "pr-diff", {
          auth: "current-prepared",
          diffCursor: "second-page",
        }),
        HttpAuth.expectFailure(
          { _tag: "RemoteEnvironmentAuthFetchError" },
          { messageContains: "Could not reach GitHub at github.com." },
        ),
        HttpAuth.expectLastCall({ hostRequestCount: 0, relayConnects: 0, dpopProofCount: 0 }),

        HttpAuth.expectNoiseHttpRequests(noiseHost, (requests) => {
          expect(requests).toHaveLength(3);
          expect(JSON.parse(new TextDecoder().decode(requests[0]?.body))).toEqual({
            projectId: ProjectId.make("project-1"),
            repository: "owner/repository",
            number: 42,
            cursor: "second-page",
          });
          expect(requests.slice(0, 2).map((request) => request.path)).toEqual([
            "/api/pull-requests/diff",
            `/api/orchestration/threads/${TRANSCRIPT.threadId}/transcript`,
          ]);
          expect(requests[1]?.protocol).toBe(ORCHESTRATION_PROTOCOL_VERSION_TEXT);
        }),
      );
    },
  );

  it.effect(
    "refuses cleartext fallback on Noise without noiseHttpClient, rejects invalid JSON, and preserves undeclared 502 status",
    () => {
      const host = HttpAuth.host("env-http-noise-and-errors", {
        httpBaseUrl: CURRENT_ORIGIN,
        aliasOrigins: [PREVIOUS_ORIGIN],
        dpopEnabled: true,
      });

      return Story.make({
        name: "noise-no-client-invalid-json-and-502",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [host],
      })(
        Story.Relay.linkHost(host, { httpBaseUrl: CURRENT_ORIGIN }),
        HttpAuth.serveAllLoaders(host),

        // Noise connection without noiseHttpClient never touches HTTP, relay, or DPoP signer.
        ...ALL_LOADERS.flatMap((loader) => [
          HttpAuth.fetch(host, loader, { auth: "noise-no-client" }),
          HttpAuth.expectFailure({}),
          HttpAuth.expectLastCall({ hostRequestCount: 0, relayConnects: 0, dpopProofCount: 0 }),
        ]),

        // Invalid empty JSON response fails every loader with RemoteEnvironmentAuthInvalidJsonError.
        ...ALL_LOADERS.flatMap((loader) => [
          HttpAuth.respond(host, loader, { kind: "status", status: 200, body: {} }),
          HttpAuth.fetch(host, loader),
          HttpAuth.expectFailure({ _tag: "RemoteEnvironmentAuthInvalidJsonError" }),
          HttpAuth.expectLastCall({ requestCount: 1 }),
        ]),

        // Undeclared 502 status on shell snapshot preserves numeric status code.
        HttpAuth.respond(host, "shell", {
          kind: "status",
          status: 502,
          body: { error: "bad_gateway" },
        }),
        HttpAuth.fetch(host, "shell"),
        HttpAuth.expectFailure({
          _tag: "RemoteEnvironmentAuthUndeclaredStatusError",
          status: 502,
        }),
      );
    },
  );
});
