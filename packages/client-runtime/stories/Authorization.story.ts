import { describe, expect, it } from "@effect/vitest";

import * as Story from "../testkit/story/Story.ts";

const { Auth } = Story;

describe("Spec: Authorization, DPoP Renewal, and Relay Auth", () => {
  for (const fault of ["strip", "silent"] as const) {
    it.effect(
      `remembers a proxy that interferes with DPoP upgrades until restart (${fault})`,
      () => {
        const box = Story.Host.define("proxy", {
          label: "Laptop",
          httpBaseUrl: "https://proxy.example.test",
          dpopEnabled: true,
        });
        return Story.make({
          name: `upgrade-proxy-${fault}`,
          hosts: [box],
          connection: { dpopWebSocketHeaders: true },
        })(
          Story.Client.pair(box),
          Story.Client.awaitConnected(box),
          Story.Connection.seedServerConfigCache(box),
          Story.Host.configure(box, "block authenticated upgrades", (host) => {
            host.endpointBehavior().dpopUpgradeFault = fault;
          }),
          Auth.rememberCounts(box),
          Story.Client.restart(),
          Story.settle(),
          ...(fault === "silent"
            ? [
                Story.advance("14 seconds"),
                Story.Client.expectPhase(box, "connecting"),
                Auth.expectCounts(box, { wsTicketFetchesDelta: 0 }),
                Story.advance("3 seconds"),
              ]
            : []),
          Story.Client.awaitConnected(box),
          Auth.expectCounts(box, { descriptorFetchesDelta: 1, wsTicketFetchesDelta: 1 }),
          Story.Client.reconnect(box),
          Auth.expectCounts(box, { descriptorFetchesDelta: 2, wsTicketFetchesDelta: 2 }),
          Story.Host.configure(box, "only the first connect pays for a failed dial", (host) => {
            expect(host.sockets.slice(1).map((socket) => Boolean(socket.headers?.dpop))).toEqual([
              true,
              false,
              false,
            ]);
            delete host.endpointBehavior().dpopUpgradeFault;
          }),
          Story.Client.restart(),
          Story.Client.awaitConnected(box),
          Story.Rpc.expectSocket(box, "tries the upgrade again", (socket) => {
            expect(socket.headers?.dpop).toBeTruthy();
          }),
        );
      },
    );
  }

  it.effect(
    "uses a bound token only at its paired HTTPS origin and diagnoses rejected upgrades",
    () => {
      const box = Story.Host.define("env-native-upgrade", {
        label: "Laptop",
        httpBaseUrl: "https://paired.example.test",
        dpopEnabled: true,
      });
      const other = Story.Host.define("env-other", {
        label: "Other host",
        httpBaseUrl: "https://other.example.test",
      });
      return Story.make({
        name: "native-upgrade",
        hosts: [box, other],
        connection: { dpopWebSocketHeaders: true },
      })(
        Story.Client.pair(box),
        Story.Client.awaitConnected(box),
        Story.Connection.seedServerConfigCache(box),
        Auth.rememberCounts(box),
        Story.Client.restart(),
        Story.Client.awaitConnected(box),
        Auth.expectCounts(box, { descriptorFetchesDelta: 0, wsTicketFetchesDelta: 0 }),
        Story.do("check the upgrade and edit the saved address", (state) => {
          const socket = state.host(box).sockets.at(-1)!;
          expect(socket.headers?.authorization).toMatch(/^DPoP /);
          expect(socket.headers?.dpop).toBeTruthy();
          expect(socket.url).not.toContain(socket.headers!.authorization!.slice(5));
          return state.onboarding().updateBearer({
            environmentId: box.environmentId,
            httpBaseUrl: state.host(other).httpBaseUrl,
          });
        }),
        Story.Client.awaitPhase(box, "blocked"),
        Story.do("only the public descriptor reached the new host", (state) => {
          const host = state.host(other);
          expect(host.sockets).toHaveLength(0);
          expect(host.httpRequests.map((request) => request.pathname)).toEqual([
            "/.well-known/t3/environment",
          ]);
        }),
        Story.Connection.setEndpoint(box, { failSocketOpen: true }),
        Auth.setHostFault(box, {
          wsTicket: { status: 401, credentialFailureReason: "session_revoked" },
        }),
        Story.do("return to the revoked pairing", (state) =>
          state.onboarding().updateBearer({
            environmentId: box.environmentId,
            httpBaseUrl: state.host(box).httpBaseUrl,
          }),
        ),
        Story.Client.awaitPhase(box, "blocked"),
        Story.Connection.expectState(box, {
          failure: { reason: "authentication", failureCause: "session_revoked" },
        }),
        Auth.expectCounts(box, { descriptorFetchesDelta: 1, wsTicketFetchesDelta: 1 }),
      );
    },
  );

  it.effect("enforces address-class authorization timeouts (3s LAN vs 10s tailnet and SSH)", () => {
    const lan = Story.Host.define("env-auth-lan", {
      label: "LAN Auth Box",
      httpBaseUrl: "http://192.168.1.90:3773",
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
      name: "address-class-auth-timeouts",
      hosts: [lan, tailnet, sshLoopback],
    })(
      Story.Host.setHttpSilent(lan, true),
      Story.Host.setHttpSilent(tailnet, true),
      Story.Host.setHttpSilent(sshLoopback, true),
      Auth.startAttempt(lan, { as: "lan", kind: "bearer", connectionMethod: "direct" }),
      Auth.startAttempt(tailnet, { as: "tailnet", kind: "bearer", connectionMethod: "direct" }),
      Auth.startAttempt(sshLoopback, { as: "ssh", kind: "bearer", connectionMethod: "ssh" }),
      Story.advance("3100 millis"),
      Auth.expectAttempt("lan", {
        failed: { tag: "ConnectionTransientError", reason: "timeout" },
      }),
      Auth.expectAttempt("tailnet", "pending"),
      Auth.expectAttempt("ssh", "pending"),
      Story.advance("7500 millis"),
      Auth.expectAttempt("tailnet", { failed: {} }),
      Auth.expectAttempt("ssh", { failed: {} }),
    );
  });

  it.effect(
    "enforces checked-descriptor cache rules and blocks warm identity impersonation without fetching ws-ticket",
    () => {
      const lan = Story.Host.define("env-auth-lan", {
        label: "LAN Auth Box",
        httpBaseUrl: "http://192.168.1.90:3773",
      });

      return Story.make({ name: "checked-descriptor-cache-and-pinning", hosts: [lan] })(
        // Single-use cache hit (0 fetches), then next authorize re-reads (+1).
        Auth.rememberCounts(lan),
        Auth.rememberCheckedDescriptor(lan, { keepHost: true }),
        Auth.authorize(lan, { mode: "bearer" }),
        Auth.expectCounts(lan, { descriptorFetchesDelta: 0 }),
        Auth.authorize(lan, { mode: "bearer" }),
        Auth.expectCounts(lan, { descriptorFetchesDelta: 1 }),

        // 6s TTL expiry drops cache (+1).
        Auth.rememberCheckedDescriptor(lan, { keepHost: true }),
        Story.advance("6100 millis"),
        Auth.authorize(lan, { mode: "bearer" }),
        Auth.expectCounts(lan, { descriptorFetchesDelta: 2 }),

        // Plain LAN with keepHost=false refuses cached descriptor and re-reads (+1).
        Auth.rememberCheckedDescriptor(lan, { keepHost: false }),
        Auth.authorize(lan, { mode: "bearer" }),
        Auth.expectCounts(lan, { descriptorFetchesDelta: 3 }),

        // Cached mismatch or Option.none() forces a fresh read instead of poisoning/blocking (+2).
        Auth.rememberCheckedDescriptor(lan, { keepHost: true, environmentId: "stale-cached-id" }),
        Auth.authorize(lan, { mode: "bearer" }),
        Auth.expectCounts(lan, { descriptorFetchesDelta: 4 }),
        Auth.rememberCheckedDescriptor(lan, { keepHost: true, none: true }),
        Auth.authorize(lan, { mode: "bearer" }),
        Auth.expectCounts(lan, { descriptorFetchesDelta: 5 }),

        // Warm identity change blocks with configuration without requesting ws-ticket.
        Auth.setIdentity(lan, "impostor-env"),
        Auth.rememberCounts(lan),
        Auth.authorize(lan, {
          mode: "bearer",
          expectFailure: { tag: "ConnectionBlockedError", reason: "configuration" },
        }),
        Auth.expectCounts(lan, { wsTicketFetchesDelta: 0 }),
        Auth.setIdentity(lan, null),
      );
    },
  );

  it.effect(
    "renews expired direct DPoP tokens, preserves structured 401 failureCause/traceId, and retries session_expired once",
    () => {
      const lan = Story.Host.define("env-auth-lan", {
        label: "LAN Auth Box",
        httpBaseUrl: "http://192.168.1.90:3773",
        dpopEnabled: true,
      });

      return Story.make({ name: "direct-dpop-renewal-and-401s", hosts: [lan] })(
        Auth.seedDirectDpop(lan, { accessToken: "expired-direct-token", expiresInMs: -1_000 }),
        Auth.authorize(lan, {
          mode: "direct-dpop",
          expectHttpAuthTag: "Dpop",
          expectRenewedFrom: "expired-direct-token",
        }),
        Auth.rememberCounts(lan),

        Auth.setHostFault(lan, {
          wsTicket: {
            status: 401,
            dpopFailureReason: "key_mismatch",
            traceId: "trace-dpop_proof_rejected",
            once: true,
          },
        }),
        Auth.authorize(lan, {
          mode: "direct-dpop",
          expectFailure: {
            tag: "ConnectionBlockedError",
            failureCause: "dpop_proof_rejected",
            traceId: "trace-dpop_proof_rejected",
          },
        }),

        Auth.setHostFault(lan, {
          wsTicket: {
            status: 401,
            credentialFailureReason: "session_revoked",
            traceId: "trace-session_revoked",
            once: true,
          },
        }),
        Auth.authorize(lan, {
          mode: "direct-dpop",
          expectFailure: {
            tag: "ConnectionBlockedError",
            failureCause: "session_revoked",
            traceId: "trace-session_revoked",
          },
        }),
        Auth.expectCounts(lan, { tokenExchangesDelta: 0 }),

        Auth.setHostFault(lan, {
          wsTicket: { status: 401, credentialFailureReason: "session_expired", once: true },
        }),
        Auth.authorize(lan, { mode: "direct-dpop" }),
        Auth.expectCounts(lan, { tokenExchangesDelta: 1 }),
      );
    },
  );

  it.effect(
    "preserves live WS across HTTP DPoP refresh and coalesces 6-way renewal despite initiator interruption",
    () => {
      const relayBox = Story.Host.define("env-relay-auth", {
        label: "Cloud Box",
        httpBaseUrl: "https://cloud-box.example.test",
        dpopEnabled: true,
      });

      return Story.make({
        name: "relay-dpop-refresh-and-coalescing",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [relayBox],
      })(
        Story.Relay.linkHost(relayBox),
        Story.Client.registerRelay(relayBox),
        Story.Client.awaitConnected(relayBox, { minGeneration: 1 }),

        // Live WS stays healthy (gen 1, 0 new sockets) when HTTP DPoP token expires and refreshes.
        Auth.setRelayDpop(relayBox, {
          accessToken: "expired-relay-http-token",
          expiresInMs: -1_000,
        }),
        Auth.rememberCounts(relayBox),
        Auth.fetchSessionState(relayBox, { expectAuthenticated: true }),
        Auth.expectCounts(relayBox, { relayConnectsDelta: 1, socketsDelta: 0 }),
        Story.Client.expectConnected(relayBox, { generation: 1 }),

        // 6-way single-flight coalescing survives initiator interruption and guards stale rejectedAccessToken.
        Auth.setRelayDpop(relayBox, { accessToken: "expired-for-coalesce", expiresInMs: -1_000 }),
        Auth.setRelay(relayBox, { gate: "hold" }),
        Auth.rememberCounts(relayBox),
        Auth.startAttempt(relayBox, { as: "coalesce", kind: "dpop-http", count: 6 }),
        Auth.interruptFirst("coalesce"),
        Auth.setRelay(relayBox, { gate: "release" }),
        Auth.expectAttempt("coalesce", { sharedToken: { count: 5, saveAs: "coalesced" } }),
        Auth.expectCounts(relayBox, { relayConnectsDelta: 1 }),

        Auth.rememberCounts(relayBox),
        Auth.authorize(relayBox, {
          mode: "dpop-http",
          rejectedAccessToken: "expired-for-coalesce",
          expectSameTokenAs: "coalesced",
        }),
        Auth.expectCounts(relayBox, { relayConnectsDelta: 0 }),
      );
    },
  );

  it.effect(
    "blocks mid-flight logout renewal without persistence and preserves manual bearer envs on sign-out",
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

      return Story.make({
        name: "relay-logout-midflight-and-signout-cleanup",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [relayBox, manualBox],
      })(
        Story.Relay.linkHost(relayBox),
        Story.Client.registerBearer(manualBox),
        Story.Client.registerRelay(relayBox),
        Story.Client.awaitConnected(manualBox, { minGeneration: 1 }),
        Story.Client.awaitConnected(relayBox, { minGeneration: 1 }),

        Auth.setRelayDpop(relayBox, null),
        Auth.setRelay(relayBox, { gate: "hold" }),
        Auth.rememberCounts(relayBox),
        Auth.startAttempt(relayBox, { as: "mid-logout", kind: "dpop-http" }),
        Auth.setCloudState("signed-out"),
        Auth.setRelay(relayBox, { gate: "release" }),
        Auth.expectAttempt("mid-logout", {
          failed: { tag: "ConnectionBlockedError", reason: "authentication" },
        }),
        Auth.expectCounts(relayBox, { hostHttpRequestsDelta: 0 }),
        Auth.expectDpopCache(relayBox, { relayAbsent: true }),

        Story.Relay.signOut(),
        Auth.expectRegistryState({ absent: [relayBox], present: [manualBox] }),
        Story.Client.expectConnected(manualBox),
      );
    },
  );

  it.effect(
    "adopts discovered relay environments, respects removal tombstones, and resets tombstones on sign-out",
    () => {
      const discoveredBox = Story.Host.define("env-discovered", {
        label: "Discovered Box",
        httpBaseUrl: "https://discovered.example.test",
        dpopEnabled: true,
      });

      return Story.make({
        name: "relay-discovery-adoption-and-tombstones",
        hosts: [discoveredBox],
      })(
        Story.advance("10 seconds"),
        Story.Relay.signIn("account-2"),
        Story.Relay.linkHost(discoveredBox, {
          status: "online",
          checkedAt: "2026-06-06T01:00:00.000Z",
        }),
        Story.Relay.refreshDiscovery(),
        Story.Client.awaitConnected(discoveredBox, { minGeneration: 1 }),

        Story.Client.remove(discoveredBox),
        Story.Relay.refreshDiscovery(),
        Story.settle(12),
        Auth.expectRegistryState({ absent: [discoveredBox], removedTombstones: [discoveredBox] }),

        Story.Relay.signOut(),
        Auth.expectRegistryState({ removedTombstonesEmpty: true }),
        Story.Relay.signIn("account-2"),
        Story.Relay.refreshDiscovery(),
        Story.Client.awaitConnected(discoveredBox, { minGeneration: 1 }),
      );
    },
  );

  it.effect(
    "reuses cached relay DPoP over learned LAN and refuses token leak on impersonated LAN origin",
    () => {
      const box = Story.Host.define("env-dpop-lan", {
        label: "LAN DPoP Box",
        httpBaseUrl: "https://deep-relay.example.test",
        aliasOrigins: ["http://192.168.1.77:3773"],
        dpopEnabled: true,
      });
      const lanEndpoint = {
        httpBaseUrl: "http://192.168.1.77:3773",
        wsBaseUrl: "ws://192.168.1.77:3773",
      };

      return Story.make({
        name: "learned-lan-dpop-reuse-and-pinning",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [box],
      })(
        Story.Relay.linkHost(box, { httpBaseUrl: "https://deep-relay.example.test" }),
        Story.Client.registerRelay(box),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),

        Auth.rememberCounts(box),
        Auth.authorize(box, {
          mode: "dpop",
          directEndpoint: lanEndpoint,
          expectHttpBaseUrl: lanEndpoint.httpBaseUrl,
        }),
        Auth.expectCounts(box, { relayConnectsDelta: 0 }),

        Auth.saveRelayToken(box, "before-impostor"),
        Auth.setIdentity(box, "someone-else", { origin: lanEndpoint.httpBaseUrl }),
        Auth.rememberCounts(box, { origin: lanEndpoint.httpBaseUrl }),
        Auth.authorize(box, { mode: "dpop", directEndpoint: lanEndpoint, expectFailure: {} }),
        Auth.expectCounts(box, { wsTicketFetchesDelta: 0, origin: lanEndpoint.httpBaseUrl }),
        Auth.expectDpopCache(box, { relaySameAs: "before-impostor" }),
        Auth.setIdentity(box, null, { origin: lanEndpoint.httpBaseUrl }),
      );
    },
  );

  it.effect("retries a slow unchanged tunnel in the same attempt with its original token", () => {
    const box = Story.Host.define("slow-tunnel", {
      label: "Laptop",
      httpBaseUrl: "https://slow.example.test",
      dpopEnabled: true,
    });
    return Story.make({
      name: "slow-cached-tunnel",
      initialCloudAccount: { accountId: "account-1" },
      hosts: [box],
    })(
      Story.Relay.linkHost(box),
      Story.Client.registerRelay(box),
      Story.Client.awaitConnected(box),
      Auth.saveRelayToken(box, "original"),
      Auth.rememberCounts(box),
      Story.Connection.setEndpoint(box, { httpDelay: "3200 millis" }),
      Auth.startAttempt(box, { as: "slow", kind: "dpop" }),
      Story.advance("3100 millis"),
      Auth.expectAttempt("slow", "pending"),
      Story.advance("3300 millis"),
      Auth.expectAttempt("slow", { sharedToken: { count: 1 } }),
      Auth.expectDpopCache(box, { relaySameAs: "original" }),
      Auth.expectCounts(box, { relayConnectsDelta: 1, tokenExchangesDelta: 0 }),

      // A revoked session may first answer on the retry, while discovery is on cooldown.
      Auth.setHostFault(box, {
        wsTicket: { status: 401, credentialFailureReason: "session_revoked", once: true },
      }),
      Auth.startAttempt(box, { as: "revoked", kind: "dpop" }),
      Story.advance("3100 millis"),
      Story.Connection.setEndpoint(box, { httpDelay: null }),
      Story.advance("3300 millis"),
      Auth.expectAttempt("revoked", { sharedToken: { count: 1 } }),
      Auth.expectCounts(box, { relayConnectsDelta: 2, tokenExchangesDelta: 1 }),
    );
  });

  it.effect("finds a moved T3 Connect host when the saved tunnel no longer answers", () => {
    const box = Story.Host.define("env-moved-relay", {
      label: "Laptop",
      httpBaseUrl: "https://old.example.test",
      aliasOrigins: ["https://new.example.test"],
      dpopEnabled: true,
    });
    return Story.make({
      name: "relay-moved-while-away",
      initialCloudAccount: { accountId: "account-1" },
      hosts: [box],
      connection: { dpopWebSocketHeaders: true },
    })(
      Story.Relay.linkHost(box),
      Story.Client.registerRelay(box),
      Story.Client.awaitConnected(box),
      Story.Connection.seedServerConfigCache(box),
      Auth.rememberCounts(box),
      Story.Host.configure(box, "close the old tunnel", (host) => {
        host.endpointBehavior().failSocketOpen = true;
        host.endpointBehavior().httpNetworkError = true;
      }),
      Auth.setRelay(box, {
        endpoint: { httpBaseUrl: "https://new.example.test", wsBaseUrl: "wss://new.example.test" },
      }),
      Story.Client.restart(),
      Story.Client.awaitConnected(box),
      Story.Connection.expectState(box, {
        phase: "connected",
        prepared: { httpBaseUrl: "https://new.example.test" },
      }),
      Auth.expectCounts(box, { relayConnectsDelta: 1 }),
    );
  });

  it.effect(
    "recovers from cached relay 401 eviction and 503 rotated tunnel refresh, and blocks wrong-envId relay connect",
    () => {
      const box = Story.Host.define("env-dpop-relay-recovery", {
        label: "Relay Recovery Box",
        httpBaseUrl: "https://deep-relay.example.test",
        aliasOrigins: ["https://deep-relay-v2.example.test"],
        dpopEnabled: true,
      });

      return Story.make({
        name: "relay-dpop-401-503-and-envid-guard",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [box],
      })(
        Story.Relay.linkHost(box, { httpBaseUrl: "https://deep-relay.example.test" }),
        Story.Client.registerRelay(box),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),

        Auth.saveRelayToken(box, "before-silence"),
        Story.Host.setHttpSilent(box, true),
        Auth.startAttempt(box, { as: "silent", kind: "dpop" }),
        Story.advance("3100 millis"),
        Story.advance("10100 millis"),
        Auth.expectAttempt("silent", { failed: { reason: "timeout" } }),
        Auth.expectDpopCache(box, { relaySameAs: "before-silence" }),
        Story.Host.setHttpSilent(box, false),

        // 401 session_expired evicts cached relay token and re-connects once.
        Auth.rememberCounts(box),
        Auth.setHostFault(box, {
          wsTicket: { status: 401, credentialFailureReason: "session_expired", once: true },
        }),
        Auth.authorize(box, { mode: "dpop" }),
        Auth.expectCounts(box, { relayConnectsDelta: 1 }),

        // 503 triggers rotated tunnel refresh via relay /connect.
        Auth.rememberCounts(box),
        Auth.setHostFault(box, { wsTicket: { status: 503, once: true } }),
        Auth.setRelay(box, {
          endpoint: {
            httpBaseUrl: "https://deep-relay-v2.example.test",
            wsBaseUrl: "wss://deep-relay-v2.example.test",
          },
        }),
        Auth.authorize(box, {
          mode: "dpop",
          expectHttpBaseUrl: "https://deep-relay-v2.example.test",
        }),
        Auth.expectCounts(box, { relayConnectsDelta: 1 }),

        // Wrong environmentId from relay /connect blocks with configuration without touching host.
        Auth.setRelayDpop(box, null),
        Auth.rememberCounts(box),
        Auth.setRelay(box, { environmentIdOverride: "wrong-relay-env" }),
        Auth.authorize(box, {
          mode: "dpop",
          expectFailure: { tag: "ConnectionBlockedError", reason: "configuration" },
        }),
        Auth.expectCounts(box, { hostHttpRequestsDelta: 0 }),
        Auth.setRelay(box, { environmentIdOverride: null }),
      );
    },
  );

  it.effect(
    "preserves live WS on failed HTTP DPoP refresh, evicts failed coalesced flights, handles session-pending, and isolates cloud accounts",
    () => {
      const box = Story.Host.define("env-dpop-faults", {
        label: "Fault DPoP Box",
        httpBaseUrl: "https://deep-relay.example.test",
        dpopEnabled: true,
      });

      return Story.make({
        name: "relay-dpop-failure-isolation-and-accounts",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [box],
      })(
        Story.Relay.linkHost(box, { httpBaseUrl: "https://deep-relay.example.test" }),
        Story.Client.registerRelay(box),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),

        // Failing HTTP DPoP refresh leaves live WS intact (gen 1, 0 new sockets).
        Auth.setRelayDpop(box, null),
        Auth.rememberCounts(box),
        Auth.setRelay(box, { connectFault: { kind: "unavailable", status: 503 } }),
        Auth.fetchSessionState(box, { expectFailure: true }),
        Auth.expectCounts(box, { socketsDelta: 0 }),
        Story.Client.expectConnected(box, { generation: 1 }),

        // 6-way failed renewal shares 1 relay call and evicts the failed flight so recovery succeeds.
        Auth.rememberCounts(box),
        Auth.startAttempt(box, { as: "fail-batch", kind: "dpop-http", count: 6 }),
        Auth.expectAttempt("fail-batch", { failed: {} }),
        Auth.expectCounts(box, { relayConnectsDelta: 1 }),
        Auth.setRelay(box, { connectFault: null }),
        Auth.authorize(box, { mode: "dpop-http", expectTruthyToken: true }),

        // Pending cloud session surfaces transient session-pending; account switch isolates tokens.
        Auth.setRelayDpop(box, null),
        Auth.setCloudState("pending"),
        Auth.authorize(box, {
          mode: "dpop-http",
          expectFailure: { tag: "ConnectionTransientError", reason: "session-pending" },
        }),
        Story.Relay.signIn("account-1"),
        Auth.authorize(box, { mode: "dpop-http", saveTokenAs: "acct-1" }),
        Story.Relay.signIn("account-2"),
        Auth.authorize(box, { mode: "dpop-http", expectDifferentTokenFrom: "acct-1" }),
      );
    },
  );

  it.effect(
    "runs proactive relay DPoP renewal 60s before expiry and retries after 5s on 503",
    () => {
      const box = Story.Host.define("env-dpop-proactive-relay", {
        label: "Proactive Relay Box",
        httpBaseUrl: "https://deep-relay.example.test",
        dpopEnabled: true,
      });

      return Story.make({
        name: "proactive-relay-dpop-renewal",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [box],
      })(
        Story.Relay.linkHost(box, { httpBaseUrl: "https://deep-relay.example.test" }),
        Story.Client.registerRelay(box),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),

        Auth.setRelayDpop(box, { expiresInMs: 120_000 }),
        Auth.rememberCounts(box),
        Auth.setRelay(box, { connectFault: { kind: "unavailable", status: 503 } }),
        Auth.startProactiveRenewal(box, { mode: "relay" }),
        Story.advance("59 seconds"),
        Auth.expectCounts(box, { relayConnectsDelta: 0 }),
        Story.advance("1 second"),
        Auth.expectCounts(box, { relayConnectsDelta: 1 }),
        Auth.setRelay(box, { connectFault: null }),
        Story.advance("5 seconds"),
        Auth.expectCounts(box, { relayConnectsDelta: 2 }),
      );
    },
  );

  it.effect(
    "runs proactive direct DPoP renewal and keeps retrying past expiry until host recovers",
    () => {
      const box = Story.Host.define("env-dpop-proactive-direct", {
        label: "Proactive Direct Box",
        httpBaseUrl: "https://deep-direct.example.test",
        dpopEnabled: true,
      });
      const directRenewId = `direct-renew:${box.environmentId}`;

      return Story.make({ name: "proactive-direct-dpop-renewal", hosts: [box] })(
        Auth.seedDirectDpop(box, {
          connectionId: directRenewId,
          accessToken: "direct-expiring-token",
          expiresInMs: 90_000,
        }),
        Auth.rememberCounts(box),
        Auth.setHostFault(box, { tokenExchange: { networkError: true } }),
        Auth.startProactiveRenewal(box, { mode: "direct", connectionId: directRenewId }),
        Story.advance("30 seconds"),
        Auth.expectCounts(box, { tokenExchangesGreaterThan: 0 }),
        Auth.rememberCounts(box),
        Story.advance("70 seconds"),
        Auth.expectCounts(box, { tokenExchangesGreaterThan: 0 }),
        Auth.setHostFault(box, { tokenExchange: null }),
        Story.advance("60 seconds"),
        Auth.expectDpopCache(box, {
          connectionId: directRenewId,
          directRenewedFrom: "direct-expiring-token",
        }),
      );
    },
  );
});
