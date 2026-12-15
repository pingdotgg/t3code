import { describe, it } from "@effect/vitest";

import * as Story from "../testkit/story/Story.ts";

const { Auth } = Story;

describe("Spec: Authorization, DPoP Renewal, and Relay Auth", () => {
  it.effect(
    "enforces identity pinning, checked-descriptor cache, address-class timeouts, direct DPoP renewal, and structured 401s",
    () => {
      const lan = Story.Host.define("env-auth-lan", {
        label: "LAN Auth Box",
        httpBaseUrl: "http://192.168.1.90:3773",
        dpopEnabled: true,
      });
      const tailnet = Story.Host.define("env-auth-tail", {
        label: "Tailnet Auth Box",
        httpBaseUrl: "http://100.101.102.90:3773",
      });
      const sshLoopback = Story.Host.define("env-ssh-loopback", {
        label: "SSH Loopback",
        httpBaseUrl: "http://127.0.0.1:4010",
      });

      return Story.make({
        name: "direct-auth-dpop-and-timeouts",
        hosts: [lan, tailnet, sshLoopback],
      })(
        // 1. Address-class timeouts: silent LAN times out within 3s, while silent tailnet and SSH loopback wait 10s.
        Story.Host.setHttpSilent(lan, true),
        Story.Host.setHttpSilent(tailnet, true),
        Story.Host.setHttpSilent(sshLoopback, true),
        Auth.startBearerAttempt(lan, { as: "lan", connectionMethod: "direct" }),
        Auth.startBearerAttempt(tailnet, { as: "tailnet", connectionMethod: "direct" }),
        Auth.startBearerAttempt(sshLoopback, { as: "ssh", connectionMethod: "ssh" }),
        Story.advance("3100 millis"),
        Auth.expectAttemptFailed("lan", { tag: "ConnectionTransientError", reason: "timeout" }),
        Auth.expectAttemptPending("tailnet"),
        Auth.expectAttemptPending("ssh"),
        Story.advance("7500 millis"),
        Auth.expectAttemptFailed("tailnet"),
        Auth.expectAttemptFailed("ssh"),
        Story.Host.setHttpSilent(lan, false),

        // 2. Checked-descriptor cache: single-use, 6s TTL expiry, keepHost=false re-read, and mismatch/none clearing.
        Auth.rememberCounts(lan),
        Auth.rememberCheckedDescriptor(lan, { keepHost: true }),
        Auth.authorizeBearer(lan),
        Auth.expectCounts(lan, { descriptorFetchesDelta: 0 }),

        // Single-use: next authorize must re-read from network (+1).
        Auth.authorizeBearer(lan),
        Auth.expectCounts(lan, { descriptorFetchesDelta: 1 }),

        // 6s TTL expiry drops cache (+1).
        Auth.rememberCheckedDescriptor(lan, { keepHost: true }),
        Story.advance("6100 millis"),
        Auth.authorizeBearer(lan),
        Auth.expectCounts(lan, { descriptorFetchesDelta: 2 }),

        // Plain LAN with keepHost=false (after network change) refuses cached descriptor and re-reads (+1).
        Auth.rememberCheckedDescriptor(lan, { keepHost: false }),
        Auth.authorizeBearer(lan),
        Auth.expectCounts(lan, { descriptorFetchesDelta: 3 }),

        // Cached mismatch or Option.none() forces a fresh read instead of poisoning/blocking (+2).
        Auth.rememberCheckedDescriptor(lan, { keepHost: true, environmentId: "stale-cached-id" }),
        Auth.authorizeBearer(lan),
        Auth.expectCounts(lan, { descriptorFetchesDelta: 4 }),

        Auth.rememberCheckedDescriptor(lan, { keepHost: true, none: true }),
        Auth.authorizeBearer(lan),
        Auth.expectCounts(lan, { descriptorFetchesDelta: 5 }),

        // 3. Warm identity change blocks with configuration without requesting ws-ticket.
        Auth.impersonate(lan, "impostor-env"),
        Auth.rememberCounts(lan),
        Auth.expectBearerBlocked(lan, { reason: "configuration" }),
        Auth.expectCounts(lan, { wsTicketFetchesDelta: 0 }),
        Auth.restoreIdentity(lan),

        // 4. Direct DPoP: expired token renews via /oauth/token; non-retried 401s preserve failureCause + traceId; session_expired retries once.
        Auth.seedDirectDpop(lan, { accessToken: "expired-direct-token", expiresInMs: -1_000 }),
        Auth.authorizeDirectDpop(lan, {
          expectHttpAuthTag: "Dpop",
          expectRenewedFrom: "expired-direct-token",
        }),
        Auth.rememberCounts(lan),

        Auth.setWsTicketFault(lan, {
          status: 401,
          dpopFailureReason: "key_mismatch",
          traceId: "trace-dpop_proof_rejected",
          once: true,
        }),
        Auth.expectDirectDpopBlocked(lan, {
          failureCause: "dpop_proof_rejected",
          traceId: "trace-dpop_proof_rejected",
        }),

        Auth.setWsTicketFault(lan, {
          status: 401,
          credentialFailureReason: "session_revoked",
          traceId: "trace-session_revoked",
          once: true,
        }),
        Auth.expectDirectDpopBlocked(lan, {
          failureCause: "session_revoked",
          traceId: "trace-session_revoked",
        }),
        Auth.expectCounts(lan, { tokenExchangesDelta: 0 }),

        Auth.setWsTicketFault(lan, {
          status: 401,
          credentialFailureReason: "session_expired",
          once: true,
        }),
        Auth.authorizeDirectDpop(lan),
        Auth.expectCounts(lan, { tokenExchangesDelta: 1 }),
      );
    },
  );

  it.effect(
    "coalesces relay DPoP renewals, preserves healthy WS across HTTP refresh, switches cloud accounts, and drives discovery/sign-out",
    () => {
      const relayBox = Story.Host.define("env-relay-auth", {
        label: "Cloud Box",
        httpBaseUrl: "https://cloud-box.example.test",
        dpopEnabled: true,
      });
      const manualBox = Story.Host.define("env-manual-keep", {
        label: "Manual Box",
        httpBaseUrl: "https://manual-box.example.test",
      });
      const discoveredBox = Story.Host.define("env-discovered", {
        label: "Discovered Box",
        httpBaseUrl: "https://discovered.example.test",
        dpopEnabled: true,
      });

      return Story.make({
        name: "relay-auth-coalescing-discovery-signout",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [relayBox, manualBox, discoveredBox],
      })(
        Story.Relay.linkHost(relayBox),
        Story.Client.registerBearer(manualBox),
        Story.Client.registerRelay(relayBox),
        Story.Client.awaitConnected(manualBox, { minGeneration: 1 }),
        Story.Client.awaitConnected(relayBox, { minGeneration: 1 }),

        // 1. Live WS stays healthy (generation=1, 0 socket closes) when HTTP DPoP token expires and refreshes.
        Auth.expireRelayDpop(relayBox, { accessToken: "expired-relay-http-token" }),
        Auth.rememberCounts(relayBox),
        Auth.fetchSessionState(relayBox, { expectAuthenticated: true }),
        Auth.expectCounts(relayBox, { relayConnectsDelta: 1, socketsDelta: 0 }),
        Story.Client.expectConnected(relayBox, { generation: 1 }),

        // 2. 6-way single-flight coalescing + initiator interruption resilience + stale rejectedAccessToken guard.
        Auth.expireRelayDpop(relayBox, { accessToken: "expired-for-coalesce" }),
        Auth.gateRelayConnect(relayBox),
        Auth.rememberCounts(relayBox),
        Auth.startConcurrentDpopHttp(relayBox, { as: "coalesce", count: 6 }),
        Auth.interruptConcurrentInitiator("coalesce"),
        Auth.releaseRelayConnect(relayBox),
        Auth.expectConcurrentDpopHttpSharedToken("coalesce", {
          expectedCount: 5,
          saveTokenAs: "coalesced",
        }),
        Auth.expectCounts(relayBox, { relayConnectsDelta: 1 }),

        Auth.rememberCounts(relayBox),
        Auth.authorizeDpopHttp(relayBox, {
          rejectedAccessToken: "expired-for-coalesce",
          expectSameTokenAs: "coalesced",
        }),
        Auth.expectCounts(relayBox, { relayConnectsDelta: 0 }),

        // 3. Logout mid-renewal fails with ConnectionBlockedError(authentication) and persists nothing.
        Auth.clearRelayDpop(relayBox),
        Auth.gateRelayConnect(relayBox),
        Auth.rememberCounts(relayBox),
        Auth.startDpopHttpAttempt(relayBox, { as: "mid-logout" }),
        Auth.signOutCloudOnly(),
        Auth.releaseRelayConnect(relayBox),
        Auth.expectAttemptFailed("mid-logout", {
          tag: "ConnectionBlockedError",
          reason: "authentication",
        }),
        Auth.expectCounts(relayBox, { hostHttpRequestsDelta: 0 }),
        Auth.expectNoRelayDpop(relayBox),

        // 4. Sign-out cleanup removes relay-only environments while keeping manual bearer environments untouched.
        Story.Relay.signOut(),
        Auth.expectRegistryState({ absent: [relayBox], present: [manualBox] }),
        Story.Client.expectConnected(manualBox),

        // 5. Sign in as account-2 + discovery adoption: newly linked discoveredBox is auto-adopted and connects.
        Story.advance("10 seconds"),
        Story.Relay.signIn("account-2"),
        Story.Relay.linkHost(discoveredBox, {
          status: "online",
          checkedAt: "2026-06-06T01:00:00.000Z",
        }),
        Story.Relay.refreshDiscovery(),
        Story.Client.awaitConnected(discoveredBox, { minGeneration: 1 }),

        // Explicit removal records removedEnvs so refreshDiscovery does not re-adopt until sign-out.
        Story.Client.remove(discoveredBox),
        Story.Relay.refreshDiscovery(),
        Story.settle(12),
        Auth.expectRegistryState({ absent: [discoveredBox], removedTombstones: [discoveredBox] }),

        // Sign out forgets removedEnvs; signing back in re-adopts discoveredBox cleanly.
        Story.Relay.signOut(),
        Auth.expectRegistryState({ removedTombstonesEmpty: true }),
        Story.Relay.signIn("account-2"),
        Story.Relay.refreshDiscovery(),
        Story.Client.awaitConnected(discoveredBox, { minGeneration: 1 }),
      );
    },
  );

  it.effect(
    "covers learned direct DPoP pinning, proactive renewal loops, 401/503/wrong-envId relay recovery, session-pending, account isolation, and failed-flight eviction",
    () => {
      const box = Story.Host.define("env-dpop-deep", {
        label: "Deep DPoP Box",
        httpBaseUrl: "https://deep-relay.example.test",
        aliasOrigins: ["http://192.168.1.77:3773", "https://deep-relay-v2.example.test"],
        dpopEnabled: true,
      });

      const lanEndpoint = {
        httpBaseUrl: "http://192.168.1.77:3773",
        wsBaseUrl: "ws://192.168.1.77:3773",
      };
      const directRenewId = `direct-renew:${box.environmentId}`;

      return Story.make({
        name: "dpop-deep-auth-invariants",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [box],
      })(
        Story.Relay.linkHost(box, { httpBaseUrl: "https://deep-relay.example.test" }),
        Story.Client.registerRelay(box),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),

        // 1. Direct DPoP over learned LAN endpoint reuses cached relay token with 0 relay calls,
        // and refuses to leak token when LAN IP answers as someone-else.
        Auth.rememberCounts(box),
        Auth.authorizeDpop(box, {
          directEndpoint: lanEndpoint,
          expectHttpBaseUrl: lanEndpoint.httpBaseUrl,
        }),
        Auth.expectCounts(box, { relayConnectsDelta: 0 }),

        Auth.rememberRelayDpopToken(box, "before-impostor"),
        Auth.impersonateOrigin(box, lanEndpoint.httpBaseUrl, "someone-else"),
        Auth.rememberCounts(box, { origin: lanEndpoint.httpBaseUrl }),
        Auth.expectAuthorizeDpopFailed(box, { directEndpoint: lanEndpoint }),
        Auth.expectCounts(box, { wsTicketFetchesDelta: 0, origin: lanEndpoint.httpBaseUrl }),
        Auth.expectRelayDpopToken(box, { sameAs: "before-impostor" }),
        Auth.restoreOriginIdentity(box, lanEndpoint.httpBaseUrl),

        // 2. Cached relay token 401 eviction + 503 rotated tunnel refresh + wrong-envId relay guard.
        Auth.rememberCounts(box),
        Auth.setWsTicketFault(box, {
          status: 401,
          credentialFailureReason: "session_expired",
          once: true,
        }),
        Auth.authorizeDpop(box),
        Auth.expectCounts(box, { relayConnectsDelta: 1 }),

        Auth.rememberCounts(box),
        Auth.setWsTicketFault(box, { status: 503, once: true }),
        Auth.rotateRelayEndpoint(box, {
          httpBaseUrl: "https://deep-relay-v2.example.test",
          wsBaseUrl: "wss://deep-relay-v2.example.test",
        }),
        Auth.authorizeDpop(box, { expectHttpBaseUrl: "https://deep-relay-v2.example.test" }),
        Auth.expectCounts(box, { relayConnectsDelta: 1 }),

        Auth.clearRelayDpop(box),
        Auth.rememberCounts(box),
        Auth.setRelayConnectEnvironmentIdOverride(box, "wrong-relay-env"),
        Auth.expectAuthorizeDpopFailed(box, {
          tag: "ConnectionBlockedError",
          reason: "configuration",
        }),
        Auth.expectCounts(box, { hostHttpRequestsDelta: 0 }),
        Auth.setRelayConnectEnvironmentIdOverride(box, undefined),

        // 3. Failing HTTP DPoP refresh leaves live WS intact (gen 1); 6-way failed renewal shares 1 call
        // and evicts failed flight; session-pending is transient; account switch isolates cached tokens.
        Auth.clearRelayDpop(box),
        Auth.rememberCounts(box),
        Auth.setRelayConnectFault(box, { kind: "unavailable", status: 503 }),
        Auth.fetchSessionState(box, { expectFailure: true }),
        Auth.expectCounts(box, { socketsDelta: 0 }),
        Story.Client.expectConnected(box, { generation: 1 }),

        Auth.rememberCounts(box),
        Auth.expectConcurrentDpopHttpAllFail(box, { count: 6 }),
        Auth.expectCounts(box, { relayConnectsDelta: 1 }),
        Auth.setRelayConnectFault(box, null),
        Auth.authorizeDpopHttp(box, { expectTruthyToken: true }),

        Auth.clearRelayDpop(box),
        Auth.setCloudPending(),
        Auth.expectAuthorizeDpopHttpFailed(box, {
          tag: "ConnectionTransientError",
          reason: "session-pending",
        }),
        Story.Relay.signIn("account-1"),
        Auth.authorizeDpopHttp(box, { saveTokenAs: "acct-1" }),
        Story.Relay.signIn("account-2"),
        Auth.authorizeDpopHttp(box, { expectDifferentTokenFrom: "acct-1" }),

        // 4. Proactive DPoP renewal loops: relay 60s-before-expiry + 5s retry,
        // and direct DPoP retrying past expiry until host recovers.
        Auth.setRelayDpopExpiry(box, { expiresInMs: 120_000 }),
        Auth.rememberCounts(box),
        Auth.setRelayConnectFault(box, { kind: "unavailable", status: 503 }),
        Auth.startProactiveRelayRenewal(box, { as: "relay-renew" }),
        Story.advance("59 seconds"),
        Auth.expectCounts(box, { relayConnectsDelta: 0 }),
        Story.advance("1 second"),
        Auth.expectCounts(box, { relayConnectsDelta: 1 }),
        Auth.setRelayConnectFault(box, null),
        Story.advance("5 seconds"),
        Auth.expectCounts(box, { relayConnectsDelta: 2 }),
        Auth.stopProactiveRenewal("relay-renew"),

        Auth.seedDirectDpop(box, {
          connectionId: directRenewId,
          accessToken: "direct-expiring-token",
          expiresInMs: 90_000,
        }),
        Auth.rememberCounts(box),
        Auth.setTokenExchangeBehavior(box, { networkError: true }),
        Auth.startProactiveDirectRenewal(box, { as: "direct-renew", connectionId: directRenewId }),
        Story.advance("30 seconds"),
        Auth.expectCounts(box, { tokenExchangesGreaterThan: 0 }),
        Auth.rememberCounts(box),
        Story.advance("70 seconds"),
        Auth.expectCounts(box, { tokenExchangesGreaterThan: 0 }),
        Auth.setTokenExchangeBehavior(box, null),
        Story.advance("60 seconds"),
        Auth.expectDirectDpopRenewed(box, {
          connectionId: directRenewId,
          previousToken: "direct-expiring-token",
        }),
        Auth.stopProactiveRenewal("direct-renew"),
      );
    },
  );
});
