import { describe, expect, it } from "@effect/vitest";
import * as Base64Url from "effect/encoding/Base64Url";

import type { HostRef, StoryStep } from "../testkit/story/Runner.ts";
import * as Story from "../testkit/story/Story.ts";

const { Auth } = Story;

describe("Spec: Authorization, DPoP Renewal, and Relay Auth", () => {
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

  const lanEndpoint = {
    httpBaseUrl: "http://192.168.1.77:3773",
    wsBaseUrl: "ws://192.168.1.77:3773",
  };
  const rotatedRelay = "https://deep-relay-v2.example.test";
  const lanBox = Story.Host.define("env-dpop-lan", {
    label: "LAN DPoP Box",
    httpBaseUrl: "https://deep-relay.example.test",
    aliasOrigins: [lanEndpoint.httpBaseUrl, rotatedRelay],
    dpopEnabled: true,
  });
  const learnedLan = (name: string) =>
    Story.make({
      name,
      initialCloudAccount: { accountId: "account-1" },
      hosts: [lanBox],
    });
  const connectRelay = () => [
    Story.Relay.linkHost(lanBox),
    Story.Client.registerRelay(lanBox),
    Story.Client.awaitConnected(lanBox, { minGeneration: 1 }),
  ];
  const uncachedRelay = () => [...connectRelay(), Auth.setRelayDpop(lanBox, null)];
  const expectLanMint = (...steps: Array<StoryStep>) => {
    let previousToken: string | undefined;
    let requestStart: number;
    let proofStart: number;
    let bootstrapStart: number;
    return [
      Story.do("mark the start of the LAN mint", (state) => {
        previousToken = state.storage.dpopTokens.get(lanBox.environmentId)?.accessToken;
        requestStart = state.host(lanBox).httpRequests.length;
        proofStart = state.dpopSigner.proofs.length;
        bootstrapStart = state.relay.bootstrapCredentials.length;
      }),
      ...steps,
      Story.do("verify the LAN mint and saved relay endpoint", (state) => {
        const url = `${lanEndpoint.httpBaseUrl}/oauth/token`;
        const requests = state.host(lanBox).httpRequests.slice(requestStart);
        const proofs = state.dpopSigner.proofs
          .slice(proofStart)
          .filter((p) => p.url.endsWith("/oauth/token"));
        const credentials = state.relay.bootstrapCredentials.slice(bootstrapStart);
        expect(credentials).toHaveLength(1);
        expect(proofs).toMatchObject([{ method: "POST", url }]);
        const exchange = requests.findIndex((r) => r.pathname === "/oauth/token");
        expect(requests[exchange]).toMatchObject({
          method: "POST",
          url,
          headers: { dpop: proofs[0]!.proof },
        });
        expect(new URLSearchParams(requests[exchange]!.body ?? "").get("subject_token")).toBe(
          credentials[0],
        );
        expect(requests[exchange - 1]).toMatchObject({
          method: "GET",
          url: `${lanEndpoint.httpBaseUrl}/.well-known/t3/environment`,
          cache: "no-store",
        });
        const cached = state.storage.dpopTokens.get(lanBox.environmentId);
        expect(cached?.endpoint.httpBaseUrl).toBe(lanBox.options.httpBaseUrl);
        expect(cached?.accessToken).not.toBe(previousToken);
      }),
    ];
  };

  it.effect(
    "reuses cached relay DPoP over learned LAN and refuses token leak on impersonated LAN origin",
    () => {
      const box = lanBox;
      return learnedLan("learned-lan-dpop-reuse-and-pinning")(
        ...connectRelay(),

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

  it.effect("mints a learned LAN connection token at the LAN address after cloud bootstrap", () =>
    learnedLan("learned-lan-mint")(
      ...uncachedRelay(),
      Auth.rememberCounts(lanBox),
      ...expectLanMint(Auth.authorize(lanBox, { mode: "dpop", directEndpoint: lanEndpoint })),
      Auth.expectCounts(lanBox, {
        relayConnectsDelta: 1,
        descriptorFetchesDelta: 2,
        tokenExchangesDelta: 1,
      }),
      Auth.setHostFault(lanBox, {
        wsTicket: { status: 401, credentialFailureReason: "session_expired", once: true },
      }),
      ...expectLanMint(Auth.authorize(lanBox, { mode: "dpop", directEndpoint: lanEndpoint })),
      Auth.expectCounts(lanBox, { relayConnectsDelta: 2, tokenExchangesDelta: 2 }),
    ),
  );

  it.effect("withholds the bootstrap credential when the LAN host changes during bootstrap", () =>
    learnedLan("learned-lan-changed-host")(
      Story.Relay.linkHost(lanBox),
      Auth.setRelay(lanBox, { gate: "hold" }),
      Auth.rememberCounts(lanBox),
      Auth.startAttempt(lanBox, { as: "lan", kind: "dpop", directEndpoint: lanEndpoint }),
      Story.settle(),
      Auth.expectCounts(lanBox, { relayConnectsDelta: 1, descriptorFetchesDelta: 1 }),
      Auth.setIdentity(lanBox, "someone-else", { origin: lanEndpoint.httpBaseUrl }),
      Auth.setRelay(lanBox, { gate: "release" }),
      Auth.expectAttempt("lan", { failed: { reason: "configuration" } }),
      Auth.expectCounts(lanBox, { tokenExchangesDelta: 0, wsTicketFetchesDelta: 0 }),
      Story.do("no token proof for a mismatched host", (state) => {
        expect(state.dpopSigner.proofs.some((proof) => proof.url.endsWith("/oauth/token"))).toBe(
          false,
        );
      }),
    ),
  );

  it.effect("keeps the rotated relay endpoint when an older LAN mint finishes last", () =>
    learnedLan("learned-lan-relay-rotation")(
      ...uncachedRelay(),
      Story.HttpAuth.setTokenExchange(lanBox, { stall: true }),
      Auth.startAttempt(lanBox, { as: "lan", kind: "dpop", directEndpoint: lanEndpoint }),
      Story.HttpAuth.awaitRequest(lanBox, "token"),
      Auth.setHostFault(lanBox, { tokenExchange: null }),
      Story.Relay.linkHost(lanBox, { httpBaseUrl: rotatedRelay }),
      Auth.authorize(lanBox, { mode: "dpop-http", saveTokenAs: "rotated" }),
      Auth.expectAttempt("lan", "pending"),
      Story.HttpAuth.setTokenExchange(lanBox, null),
      Auth.expectAttempt("lan", { sharedToken: { count: 1 } }),
      Auth.expectDpopCache(lanBox, { relaySameAs: "rotated" }),
      Story.HttpAuth.respond(lanBox, "session", { kind: "ok" }),
      Story.HttpAuth.fetch(lanBox, "session"),
      Story.HttpAuth.expectSuccess(Story.HttpAuth.SESSION),
      Story.HttpAuth.expectLastCall({
        urls: [`${rotatedRelay}/api/auth/session`],
        relayConnects: 0,
      }),
    ),
  );

  const connectLan = () => [
    ...connectRelay(),
    Auth.setRelayDpop(lanBox, { expiresInMs: 120_000 }),
    Story.Connection.pushDiscovery(lanBox, {
      directEndpoints: [{ httpBaseUrl: lanEndpoint.httpBaseUrl, kind: "lan" }],
    }),
    Story.Client.awaitConnected(lanBox, { minGeneration: 2 }),
    Story.Connection.expectState(lanBox, {
      prepared: { httpBaseUrlContains: lanEndpoint.httpBaseUrl },
    }),
    Auth.rememberCounts(lanBox),
  ];

  it.effect("renews a rejected HTTP token at the learned LAN address", () =>
    learnedLan("learned-lan-http")(
      ...connectLan(),
      Story.HttpAuth.respond(lanBox, "session", { kind: "unauthenticated-once-then-ok" }),
      ...expectLanMint(Story.HttpAuth.fetch(lanBox, "session", { auth: "current-prepared" })),
      Story.HttpAuth.expectSuccess(Story.HttpAuth.SESSION),
      Story.HttpAuth.expectLastCall({
        urls: [
          `${lanEndpoint.httpBaseUrl}/api/auth/session`,
          `${lanEndpoint.httpBaseUrl}/api/auth/session`,
        ],
        relayConnects: 1,
        freshDpopTokenOnRetry: true,
      }),
    ),
  );

  it.effect("renews a live socket at the learned LAN address before expiry", () =>
    learnedLan("learned-lan-live-renewal")(
      ...connectLan(),
      ...expectLanMint(Story.advance("60 seconds")),
      Auth.expectCounts(lanBox, { relayConnectsDelta: 1, tokenExchangesDelta: 1, socketsDelta: 0 }),
    ),
  );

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
        Story.advance("30 seconds"),
        Auth.authorize(box, {
          mode: "dpop-http",
          expectFailure: {
            tag: "ConnectionTransientError",
            reason: "session-pending",
            failureCause: "sign_in_missing",
          },
        }),
        Story.Relay.signIn("account-1"),
        Auth.authorize(box, { mode: "dpop-http", saveTokenAs: "acct-1" }),
        Story.Relay.signIn("account-2"),
        Auth.authorize(box, { mode: "dpop-http", expectDifferentTokenFrom: "acct-1" }),
      );
    },
  );

  const storedToken = (box: HostRef) => {
    let before: string | undefined;
    return {
      remember: Story.do(`remember the token stored for ${box.environmentId}`, (state) => {
        before = state.storage.dpopTokens.get(box.environmentId)?.accessToken;
        expect(before).toBeDefined();
      }),
      expectRenewed: Story.do(`a new token is stored for ${box.environmentId}`, (state) => {
        const token = state.storage.dpopTokens.get(box.environmentId)?.accessToken;
        expect(token).toBeDefined();
        expect(token).not.toBe(before);
      }),
    };
  };

  it.effect("hosts connected at the same moment renew minutes apart, without a reconnect", () => {
    const boxes = [1, 2, 3, 4].map((index) =>
      Story.Host.define(`env-renewal-spread-${index}`, {
        label: `Box ${index}`,
        httpBaseUrl: `https://spread-${index}.example.test`,
        dpopEnabled: true,
      }),
    );
    const stored = boxes.map(storedToken);
    const connects: Array<number> = [];
    return Story.make({
      name: "relay-dpop-renewal-spread",
      initialCloudAccount: { accountId: "account-1" },
      hosts: boxes,
    })(
      ...boxes.flatMap((box) => [
        Story.Relay.linkHost(box),
        Story.Client.registerRelay(box),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),
      ]),
      ...boxes.map((box) => Auth.rememberCounts(box)),
      ...stored.map((token) => token.remember),
      Story.advance("50 minutes"),
      ...boxes.map((box) => Auth.expectCounts(box, { tokenExchangesDelta: 0 })),
      // The last moment is still a minute before the hour is over.
      ...Array.from({ length: 9 }).flatMap(() => [
        Story.advance("1 minute"),
        Story.do("count renewals", (state) => {
          connects.push(state.relay.connectCalls.length);
        }),
      ]),
      ...boxes.map((box) => Auth.expectCounts(box, { tokenExchangesDelta: 1, socketsDelta: 0 })),
      ...stored.map((token) => token.expectRenewed),
      Story.do("no minute has them all", () => {
        const perMinute = connects.map((count, index) => count - (connects[index - 1] ?? 4));
        expect(Math.max(...perMinute)).toBeLessThan(boxes.length);
      }),
    );
  });

  const renewalBox = Story.Host.define("env-renewal", {
    label: "Renewal Box",
    httpBaseUrl: "https://renewal.example.test",
    dpopEnabled: true,
  });
  /** Seconds before the token's expiry at which each renewal try reached the relay. */
  const recordTries = (box: HostRef) => {
    let expiresAt = 0;
    return {
      start: Story.do("record renewal tries from here", (state) => {
        expiresAt = state.storage.dpopTokens.get(box.environmentId)!.expiresAtEpochMs;
        state.relay.connectCalls.length = 0;
      }),
      expect: (verify: (secondsBeforeExpiry: ReadonlyArray<number>) => void) =>
        Story.do("verify when renewals were tried", (state) =>
          verify(
            state.relay.connectCalls
              .filter((call) => call.environmentId === box.environmentId)
              .map((call) => Math.round((expiresAt - call.atMillis) / 1_000)),
          ),
        ),
    };
  };
  const connectedRenewalBox = (name: string, accessToken?: string) => [
    Story.Relay.linkHost(renewalBox),
    ...(accessToken === undefined
      ? []
      : [
          Auth.authorize(renewalBox, { mode: "dpop" }),
          Auth.setRelayDpop(renewalBox, { accessToken, expiresInMs: 3_600_000 }),
        ]),
    Story.Client.registerRelay(renewalBox),
    Story.Client.awaitConnected(renewalBox, { minGeneration: 1 }),
    Auth.saveRelayToken(renewalBox, name),
    Auth.rememberCounts(renewalBox),
  ];
  // Requests share one relay token, and queue for it, only when the account is readable.
  const clerkToken = ['{"alg":"RS256"}', '{"sub":"account-1"}', "signature"]
    .map((part) => Base64Url.encode(part))
    .join(".");
  const renewalStory = (name: string) =>
    Story.make({
      name,
      initialCloudAccount: { accountId: "account-1", clerkToken },
      hosts: [renewalBox],
    });

  it.effect(
    "a relay that keeps failing costs one early try, and the last minute is as before",
    () => {
      const tries = recordTries(renewalBox);
      return renewalStory("early-renewal-503")(
        ...connectedRenewalBox("current"),
        tries.start,
        Auth.setRelay(renewalBox, { connectFault: { kind: "unavailable", status: 503 } }),
        Story.advance("3535 seconds"),
        ...Array.from({ length: 12 }, () => Story.advance("5 seconds")),
        tries.expect(([early, ...lastMinute]) => {
          expect(early).toBeGreaterThan(60);
          expect(early).toBeLessThanOrEqual(600);
          expect(lastMinute).toEqual([60, 55, 50, 45, 40, 35, 30, 25, 20, 15, 10, 5]);
        }),
      );
    },
  );

  it.effect("an early try that hangs does not hold up the last minute or a late recovery", () => {
    const tries = recordTries(renewalBox);
    const stored = storedToken(renewalBox);
    return renewalStory("early-renewal-hangs")(
      // This token's moment comes a few seconds before its last minute.
      ...connectedRenewalBox("current", "late-moment-93"),
      stored.remember,
      tries.start,
      Auth.setRelay(renewalBox, { connectFault: { kind: "silent" } }),
      Story.advance("3584 seconds"),
      Auth.setRelay(renewalBox, { connectFault: { kind: "delay", delay: "9 seconds" } }),
      Story.advance("11 seconds"),
      tries.expect(([early, ...lastMinute]) => {
        expect(early).toBeGreaterThan(60);
        expect(early).toBeLessThan(70);
        expect(lastMinute).toEqual([60, 45, 30, 15]);
      }),
      stored.expectRenewed,
      Auth.expectCounts(renewalBox, { tokenExchangesDelta: 1, socketsDelta: 0 }),
    );
  });

  it.effect("the last minute does not queue behind an early try stuck on the relay's token", () => {
    const tries = recordTries(renewalBox);
    const setHangs = (hangs: boolean) =>
      Story.do(`relay token exchange hangs: ${hangs}`, (state) => {
        state.relay.tokenExchangeHangs = hangs;
      });
    return renewalStory("early-renewal-holds-relay-token")(
      ...connectedRenewalBox("current", "late-moment-93"),
      tries.start,
      setHangs(true),
      Story.advance("3536 seconds"),
      // The early try is on its way. Only requests sent from here on get an answer.
      setHangs(false),
      Story.advance("6 seconds"),
      tries.expect((seconds) => expect(seconds).toEqual([60])),
      Auth.expectCounts(renewalBox, { tokenExchangesDelta: 1, socketsDelta: 0 }),
    );
  });

  it.effect.each([
    {
      by: "relay",
      refuse: Auth.setRelay(renewalBox, { connectFault: { kind: "not_authorized" } }),
      allow: Auth.setRelay(renewalBox, { connectFault: null }),
    },
    {
      by: "host",
      refuse: Auth.setHostFault(renewalBox, { tokenExchange: { status: 401 } }),
      allow: Auth.setHostFault(renewalBox, { tokenExchange: null }),
    },
  ])(
    "an early try the $by refuses changes nothing until the last minute",
    ({ by, refuse, allow }) => {
      const tries = recordTries(renewalBox);
      return renewalStory(`early-renewal-refused-by-${by}`)(
        ...connectedRenewalBox("current"),
        tries.start,
        refuse,
        Story.advance("3530 seconds"),
        tries.expect((seconds) => expect(seconds).toHaveLength(1)),
        // The refused login still works, without asking anyone for a new one.
        Auth.authorize(renewalBox, { mode: "dpop-http", expectSameTokenAs: "current" }),
        Story.Client.expectConnected(renewalBox, { generation: 1 }),
        allow,
        Story.advance("20 seconds"),
        tries.expect((seconds) => expect(seconds.slice(1)).toEqual([60])),
        Auth.authorize(renewalBox, { mode: "dpop-http", expectDifferentTokenFrom: "current" }),
        Story.Client.expectConnected(renewalBox, { generation: 1 }),
        Auth.expectCounts(renewalBox, { socketsDelta: 0 }),
      );
    },
  );

  it.effect("a connection that keeps dropping tries early once, at the same moment", () => {
    const tries = recordTries(renewalBox);
    let moment = 0;
    const reconnect = (generation: number) => [
      Story.Host.dropSockets(renewalBox),
      Story.Client.awaitPhase(renewalBox, "backoff"),
      Story.advance("2 seconds"),
      Story.Client.awaitConnected(renewalBox, { minGeneration: generation }),
    ];
    return renewalStory("early-renewal-flapping")(
      ...connectedRenewalBox("current", "same-token"),
      tries.start,
      Auth.setRelay(renewalBox, { connectFault: { kind: "unavailable", status: 503 } }),
      Story.advance("3530 seconds"),
      tries.expect((seconds) => {
        expect(seconds).toHaveLength(1);
        moment = seconds[0]!;
      }),

      // The same token once more, on a connection that drops every minute.
      Auth.setRelayDpop(renewalBox, { accessToken: "same-token", expiresInMs: 3_600_000 }),
      ...reconnect(2),
      tries.start,
      Story.advance("48 minutes"),
      ...Array.from({ length: 10 }).flatMap((_, index) => [
        ...reconnect(index + 3),
        Story.advance("58 seconds"),
      ]),
      tries.expect((seconds) => {
        expect(seconds).toHaveLength(1);
        // The story clock runs on while a request settles, so a try is recorded seconds late.
        expect(Math.abs(seconds[0]! - moment)).toBeLessThan(5);
      }),
    );
  });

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
