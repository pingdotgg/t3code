import { describe, it } from "@effect/vitest";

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
        HttpAuth.expectRelayConnects(1, { environmentId: host.environmentId }),
        HttpAuth.expectNoRequestsToOrigin(host, PREVIOUS_ORIGIN),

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
    "renews on 401 with origin rotation, skips non-renewable errors, and enforces direct vs relay DPoP 401 matrix",
    () => {
      const relayHost = HttpAuth.host("env-http-relay-401", {
        httpBaseUrl: CURRENT_ORIGIN,
        aliasOrigins: [PREVIOUS_ORIGIN, RENEWED_ORIGIN],
        dpopEnabled: true,
      });
      const directHost = HttpAuth.host("env-http-direct-401", {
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
        name: "dpop-401-renewal-rotation-and-diagnosis-matrix",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [relayHost, directHost],
      })(
        Story.Relay.linkHost(relayHost, { httpBaseUrl: CURRENT_ORIGIN }),
        Story.Client.pair(directHost),
        Story.Client.awaitConnected(directHost, { minGeneration: 1 }),

        // 1. Relay 401 rotates to the renewed origin and replays POST body with fresh DPoP token and proof.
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

        // 2. ThreadSnapshotLoader renews on 401 and returns bounded snapshot plus history metadata.
        HttpAuth.respond(relayHost, "bounded-thread", { kind: "reject-once-then-ok" }),
        HttpAuth.loadThreadSnapshot(relayHost),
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

        // 3. Persistent 401 stops after a single renewal attempt and surfaces credential rejection.
        HttpAuth.respond(relayHost, "pr-diff", { kind: "reject-always" }),
        HttpAuth.fetch(relayHost, "pr-diff"),
        HttpAuth.expectFailure({
          _tag: "PullRequestDiffCredentialRejectedError",
          traceId: "trace-rejected",
        }),
        HttpAuth.expectLastCall({ requestCount: 2, relayConnects: 1 }),

        // 4. Non-renewable 403 insufficient_scope and 401 missing_credential never trigger renewal.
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

        // 5. Direct vs relay DPoP 401 diagnosis matrix: direct skips renewal on revoked/mismatch/missing
        //    and renews on expired; relay renews across revoked and key_mismatch.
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
    },
  );

  it.effect(
    "handles session 200 recovery/rejection, timeouts, cookie/bearer skip, media ticket fallback, and renewal failure",
    () => {
      const host = HttpAuth.host("env-http-session-and-fallbacks", {
        httpBaseUrl: CURRENT_ORIGIN,
        aliasOrigins: [PREVIOUS_ORIGIN],
        dpopEnabled: true,
      });

      return Story.make({
        name: "session-200-timeouts-skip-media-ticket-and-renewal-failure",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [host],
      })(
        Story.Relay.linkHost(host, { httpBaseUrl: CURRENT_ORIGIN }),

        // 1. Cookie and bearer credentials bypass relay renewal and DPoP signing.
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

        // 2. Media WS ticket 404 falls back to legacy /api/auth/websocket-ticket with a distinct DPoP proof.
        HttpAuth.setMediaTicketNotFound(host),
        HttpAuth.resolveDeviceHub(host, { hubBasePath: "/api/preview-stream" }),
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

        // 3. Unauthenticated 200 session renews via relay and succeeds on retry.
        HttpAuth.respond(host, "session", { kind: "unauthenticated-once-then-ok" }),
        HttpAuth.fetch(host, "session"),
        HttpAuth.expectSuccess(SESSION),
        HttpAuth.expectLastCall({
          requestCount: 2,
          relayConnects: 1,
          freshDpopTokenOnRetry: true,
        }),

        // 4. Persistent unauthenticated 200 session fails after one renewal and denies scopes.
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

        // 5. Hung bearer session request aborts on 1s timeout, retries once, and succeeds after 1.5s.
        HttpAuth.respond(host, "session", { kind: "hang-first-gate-second" }),
        HttpAuth.startFetch("slow-session", host, "session", {
          auth: "bearer",
          bearerToken: "bearer-token",
          baseUrl: CURRENT_ORIGIN,
          timeoutMs: 1_000,
        }),
        HttpAuth.awaitRequestReceived(host, "session"),
        Story.advance("1 second"),
        HttpAuth.awaitNextRequestOrSettled("slow-session", host, "session", { expect: "sent" }),
        Story.advance("1500 millis"),
        HttpAuth.releaseGate(host, "session"),
        HttpAuth.awaitPending("slow-session"),
        HttpAuth.expectSuccess(SESSION),
        HttpAuth.expectLastCall({ abortedFlags: [true, false] }),

        // 6. Older thread history page has no premature timeout across a 20s stall.
        HttpAuth.respond(host, "thread-history", { kind: "gate-then-ok" }),
        HttpAuth.startFetch("slow-history", host, "thread-history"),
        HttpAuth.awaitRequestReceived(host, "thread-history"),
        Story.advance("20 seconds"),
        HttpAuth.releaseGate(host, "thread-history"),
        HttpAuth.awaitPending("slow-history"),
        HttpAuth.expectSuccess(THREAD_HISTORY),
        HttpAuth.expectLastCall({ requestCount: 1, abortedFlags: [false] }),
        Story.settle(10),

        // 7. Relay 503 during renewal short-circuits without hitting host or signing host proofs.
        HttpAuth.clearCachedDpopToken(host),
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

  it.effect(
    "enforces checkHttpOrigin discipline and bounds detached EnvironmentRegistry lookups at 5s",
    () => {
      const bearerHost = HttpAuth.host("env-http-origin-bearer", {
        label: "Bearer host",
        httpBaseUrl: CURRENT_ORIGIN,
      });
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
        name: "http-origin-check-discipline-and-registry-lease-bound",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [bearerHost, relayHost, directHost],
      })(
        Story.Client.registerBearer(bearerHost),
        Story.Client.awaitConnected(bearerHost, { minGeneration: 1 }),
        Story.Relay.linkHost(relayHost, { httpBaseUrl: RELAYED_ORIGIN }),
        Story.Client.registerRelay(relayHost),
        Story.Client.awaitConnected(relayHost, { minGeneration: 1 }),
        Story.Client.pair(directHost),
        Story.Client.awaitConnected(directHost, { minGeneration: 1 }),

        // 1. Bearer HTTP 500 never checks origin; a transport network error triggers one origin check.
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

        HttpAuth.clearHandler(bearerHost, "session"),
        HttpAuth.setHttpNetworkError(bearerHost, true),
        HttpAuth.fetch(bearerHost, "session", {
          auth: "current-prepared",
          inRegistry: true,
          timeoutMs: 1_000,
        }),
        HttpAuth.expectFailure({ _tag: "RemoteEnvironmentAuthFetchError" }),
        Story.settle(),
        HttpAuth.setHttpNetworkError(bearerHost, false),
        HttpAuth.expectDescriptorChecks(bearerHost, 1),

        // 2. Stalled relay DPoP renewal times out without origin check, reconnect, or host session call.
        HttpAuth.clearCachedDpopToken(relayHost),
        HttpAuth.stallRelayConnect(relayHost),
        HttpAuth.markDescriptors(relayHost),
        HttpAuth.startConnectedSession("relay-stall", relayHost, { timeoutMs: 1_000 }),
        Story.advance("1 second"),
        HttpAuth.awaitPending("relay-stall"),
        HttpAuth.expectFailure({ _tag: "RemoteEnvironmentAuthTimeoutError" }),
        Story.settle(),
        HttpAuth.expectDescriptorChecks(relayHost, 0, { generation: 1 }),
        HttpAuth.expectLastCall({ requestCount: 0 }),
        HttpAuth.releaseRelayConnectStall(relayHost),

        // 3. Direct DPoP renewal failures (401, network error, 1s stall) never trigger origin check or reconnect.
        HttpAuth.expectDirectDpopPrepared(directHost),
        HttpAuth.expireDirectDpopCredential(directHost),
        HttpAuth.markDescriptors(directHost),

        HttpAuth.setTokenExchange(directHost, { status: 401, reason: "invalid_credential" }),
        HttpAuth.fetchConnectedSession(directHost, { timeoutMs: 1_000 }),
        HttpAuth.expectFailure({
          _tag: "RemoteEnvironmentAuthFetchError",
          cause: { _tag: "ConnectionBlockedError", reason: "authentication" },
        }),
        Story.settle(),
        HttpAuth.expectDescriptorChecks(directHost, 0, { generation: 1 }),

        HttpAuth.setTokenExchange(directHost, { networkError: true }),
        HttpAuth.fetchConnectedSession(directHost, { timeoutMs: 1_000 }),
        HttpAuth.expectFailure({
          _tag: "RemoteEnvironmentAuthFetchError",
          cause: { _tag: "ConnectionTransientError" },
        }),
        Story.settle(),
        HttpAuth.expectDescriptorChecks(directHost, 0, { generation: 1 }),

        HttpAuth.stallTokenExchange(directHost),
        HttpAuth.startConnectedSession("direct-stall", directHost, { timeoutMs: 1_000 }),
        Story.advance("1 second"),
        HttpAuth.awaitPending("direct-stall"),
        HttpAuth.expectFailure({ _tag: "RemoteEnvironmentAuthTimeoutError" }),
        Story.settle(),
        HttpAuth.expectDescriptorChecks(directHost, 0, { generation: 1 }),
        HttpAuth.releaseTokenExchangeStall(directHost),

        // Clear the supervisor's 5s HTTP_ORIGIN_CHECK_COOLDOWN_MS before testing detached lease lookups.
        Story.advance("6 seconds"),

        // 4. Detached HTTP timeout runs checkHttpOrigin when the registry lock releases within 5s.
        HttpAuth.markDescriptors(bearerHost),
        HttpAuth.holdRegistryLock(bearerHost),
        Story.Host.setHttpSilent(bearerHost, true),
        HttpAuth.startDetachedSession("detached-control", bearerHost, { timeoutMs: 1_000 }),
        Story.advance("1 second"),
        HttpAuth.awaitPending("detached-control"),
        HttpAuth.expectFailure({ _tag: "RemoteEnvironmentAuthTimeoutError" }),
        Story.Host.setHttpSilent(bearerHost, false),
        HttpAuth.releaseRegistryLock(),
        Story.settle(8),
        HttpAuth.expectDescriptorChecks(bearerHost, 1),

        // 5. Detached HTTP timeout abandons checkHttpOrigin when the registry lock stays held >= 5s.
        Story.advance("6 seconds"),
        Story.settle(4),
        HttpAuth.markDescriptors(bearerHost),
        HttpAuth.holdRegistryLock(bearerHost),
        Story.Host.setHttpSilent(bearerHost, true),
        HttpAuth.startDetachedSession("detached-bounded", bearerHost, { timeoutMs: 1_000 }),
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
    },
  );
});
