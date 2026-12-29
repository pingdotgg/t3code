import { describe, expect, it } from "@effect/vitest";

import { BearerConnectionTarget, RelayConnectionTarget } from "../src/connection/model.ts";
import { fakeClerkToken } from "../testkit/FakePlatform.ts";
import type { StoryStep } from "../testkit/story/Runner.ts";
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

  it.effect(
    "drops the T3 Connect routes of a machine the account no longer lists, and no data",
    () => {
      const connectOnly = Story.Host.define("env-connect-only", {
        label: "Connect Only",
        httpBaseUrl: "https://connect-only.example.test",
        dpopEnabled: true,
      });
      const paired = Story.Host.define("env-also-paired", {
        label: "Also Paired",
        httpBaseUrl: "https://paired.example.test",
        dpopEnabled: true,
      });
      const both = [connectOnly, paired];
      const relist = [Story.Relay.refreshDiscovery(), Story.settle(12)];
      const routes = (expected: ReadonlyArray<ReadonlyArray<string>>) =>
        Story.do(`saved routes ${JSON.stringify(expected)}`, (state) => {
          expect(
            both.map(({ environmentId }) =>
              (state.storage.targetsByEnv.get(environmentId) ?? []).map((target) => target._tag),
            ),
          ).toEqual(expected);
        });
      const kept = [["RelayConnectionTarget"], ["BearerConnectionTarget", "RelayConnectionTarget"]];
      const cachedRow = `${connectOnly.environmentId}::usage`;

      return Story.make({ name: "relay-discovery-drops-unlisted", hosts: both })(
        Story.advance("10 seconds"),
        Story.Relay.signIn("account-1"),
        ...both.map((box) => Story.Relay.linkHost(box)),
        Story.Relay.refreshDiscovery(),
        ...both.map((box) => Story.Client.awaitConnected(box, { minGeneration: 1 })),
        Story.Client.registerBearer(paired),
        Story.Client.setEnabled(connectOnly, false),
        routes(kept),

        // Neither a failed listing nor another account's removes anything.
        Story.do("the account removes both, and its list does not load", (state) => {
          for (const box of both) state.relay.unlinkHost(box.environmentId);
          state.relay.listFails = true;
          state.storage.queryCache.set(cachedRow, "cached");
        }),
        ...relist,
        routes(kept),
        Story.do("the list loads again", (state) => {
          state.relay.listFails = false;
        }),
        Story.Relay.signIn("account-1", fakeClerkToken("account-2")),
        ...relist,
        routes(kept),

        Story.Relay.signIn("account-1"),
        ...relist,
        routes([[], ["BearerConnectionTarget"]]),
        Auth.expectRegistryState({
          absent: [connectOnly],
          present: [paired],
          removedTombstonesEmpty: true,
        }),
        Story.do("cached data stays", (state) => {
          expect(state.storage.ownedDataCleared).toEqual([]);
          expect(state.storage.queryCache.has(cachedRow)).toBe(true);
        }),

        // Linked again, it comes back as a new machine, switched on after a restart too.
        Story.Relay.linkHost(connectOnly),
        ...relist,
        routes([["RelayConnectionTarget"], ["BearerConnectionTarget"]]),
        Story.do("switched on", (state) => {
          expect(state.storage.disabledEnvs.size).toBe(0);
        }),

        // Data kept for a dropped machine goes with the account, like that of a listed one.
        Story.do("the account removes it again", (state) => {
          state.relay.unlinkHost(connectOnly.environmentId);
        }),
        ...relist,
        Story.Client.restart(),
        Story.Relay.signOut(),
        Story.do("cached data is gone", (state) => {
          expect(state.storage.ownedDataCleared).toEqual([connectOnly.environmentId]);
          expect(state.storage.queryCache.has(cachedRow)).toBe(false);
        }),
        Auth.expectRegistryState({ present: [paired], removedTombstonesEmpty: true }),

        // Another tab saved it first, with a direct pairing. This one uses it as it is.
        Story.advance("10 seconds"),
        Story.Relay.signIn("account-1"),
        Story.do("another tab saves it", (state) => {
          const { environmentId } = connectOnly;
          state.storage.targetsByEnv.set(environmentId, [
            new BearerConnectionTarget({ environmentId, label: "Paired", connectionId: "tab-2" }),
            new RelayConnectionTarget({ environmentId, label: "Paired" }),
          ]);
        }),
        Story.Relay.linkHost(connectOnly),
        ...relist,
        routes([["BearerConnectionTarget", "RelayConnectionTarget"], ["BearerConnectionTarget"]]),
        Auth.expectRegistryState({ present: [connectOnly, paired] }),
        Story.Relay.signOut(),
        routes([["BearerConnectionTarget"], ["BearerConnectionTarget"]]),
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

  it.effect("does not sign in where T3 Connect does not recognize who answered", () =>
    learnedLan("learned-lan-impostor")(
      Story.Relay.linkHost(lanBox, { withoutTunnel: true }),
      Story.do("another host signs the answer", (state) => {
        state.relay.environments.get(lanBox.environmentId)!.rejectGrantAnswer = true;
      }),
      Auth.rememberCounts(lanBox),
      Auth.authorize(lanBox, {
        mode: "dpop",
        directEndpoint: lanEndpoint,
        expectFailure: { failureCause: "invalid_response" },
      }),
      // The credential is never spent on the impostor.
      Auth.expectCounts(lanBox, { tokenExchangesDelta: 0, wsTicketFetchesDelta: 0 }),
      Auth.expectDpopCache(lanBox, { relayAbsent: true }),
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

  it.effect("signs in to a machine without a tunnel at the address its account lists", () => {
    const tailnet = "http://100.64.0.9:3773";
    const box = Story.Host.define("env-no-tunnel", {
      label: "No Tunnel Box",
      httpBaseUrl: tailnet,
      dpopEnabled: true,
    });
    return Story.make({ name: "tunnelless-first-sign-in", hosts: [box] })(
      Story.advance("10 seconds"),
      Story.Relay.signIn("account-1"),
      Story.Relay.linkHost(box, {
        withoutTunnel: true,
        routes: [{ kind: "tailnet", httpBaseUrl: tailnet }],
      }),
      Story.Relay.refreshDiscovery(),
      Story.Client.awaitConnected(box, { minGeneration: 1 }),
      Story.do("nothing asked the relay to reach the machine", (state) => {
        expect(state.relay.statusCalls).toEqual([]);
        expect(state.relay.bootstrapCredentials).toEqual([]);
      }),
      Story.Relay.signOut(),
      Auth.expectRegistryState({ absent: [box] }),
    );
  });

  it.effect("finds a machine without a tunnel again after it moved to another network", () => {
    const moved = "http://192.168.7.20:3773";
    const box = Story.Host.define("env-moved", {
      label: "Laptop",
      httpBaseUrl: moved,
      dpopEnabled: true,
    });
    return Story.make({ name: "tunnelless-moved", hosts: [box] })(
      Story.advance("10 seconds"),
      Story.Relay.signIn("account-1"),
      Story.Relay.linkHost(box, {
        withoutTunnel: true,
        routes: [{ kind: "lan", httpBaseUrl: "http://192.168.1.20:3773" }],
      }),
      Story.Relay.refreshDiscovery(),
      Story.Client.awaitPhase(box, "backoff"),
      Story.do("the laptop reports its new address", (state) => {
        state.relay.environments.get(box.environmentId)!.routes = [
          { kind: "lan", httpBaseUrl: moved },
        ];
      }),
      Story.advance("30 seconds"),
      Story.Client.awaitConnected(box, { minGeneration: 1 }),
      Story.do("the account was not asked on every retry", (state) => {
        expect(state.relay.listCalls.length).toBeLessThanOrEqual(5);
      }),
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
