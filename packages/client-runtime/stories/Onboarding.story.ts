import { EnvironmentId, ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts";
import type { RelayClientEnvironmentRecord } from "@t3tools/contracts/relay";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { FetchHttpClient } from "effect/http";
import * as Socket from "effect/socket/Socket";

import * as ConnectionLayer from "../src/connection/layer.ts";
import * as EnvironmentRegistry from "../src/connection/registry.ts";
import * as RelayEnvironmentDiscovery from "../src/relay/discovery.ts";
import * as ManagedRelay from "../src/relay/managedRelay.ts";
import * as RpcHttp from "../src/rpc/http.ts";
import { makeFakePlatform } from "../testkit/FakePlatform.ts";
import { makeFakeDpopSigner } from "../testkit/FakeRelay.ts";
import * as Story from "../testkit/story/Story.ts";

const { Auth, Connection, Onboarding } = Story;

describe("Spec: Onboarding, Pairing, SSH, and Direct Pairing", () => {
  it.effect(
    "negotiates DPoP pairing with restricted scopes, adds multi-route LAN pairing, and normalizes bearer URL updates",
    () => {
      const hostA = Story.Host.define("env-pair-a", {
        label: "Studio Mac",
        httpBaseUrl: "https://studio.example.test",
        aliasOrigins: ["http://192.168.1.40:3773"],
        dpopEnabled: true,
        capabilities: {
          repositoryIdentity: true,
          connectionProbe: true,
          accessTokenRenewal: true,
          sessionKeyPairing: true,
        },
        pairingTokens: {
          "read-only-code": { scopes: ["orchestration:read"] },
        },
      });

      return Story.make({ name: "pairing-dpop-multiroute-and-url-update", hosts: [hostA] })(
        Story.Client.pair(hostA, { pairingCode: "read-only-code" }),
        Story.Client.awaitConnected(hostA, { minGeneration: 1 }),
        Onboarding.expectTokenExchangeRequest(hostA, {
          subjectToken: "read-only-code",
          omitScope: true,
          clientLabel: "Test Client",
          clientDeviceType: "desktop",
          clientOs: "macos",
        }),
        Onboarding.expectStorage(hostA, { credential: { tag: "DpopConnectionCredential" } }),

        // Targeted multi-route pairing adds LAN route.
        Story.Client.pair(hostA, {
          host: "http://192.168.1.40:3773",
          pairingCode: "lan-code",
          expectedEnvironmentId: hostA.environmentId,
        }),
        Onboarding.expectStorage(hostA, { routeCount: 2 }),

        // Pure URL update preserves connectionId, label, environmentId, and existing credential.
        Onboarding.expectBearerUrlUpdate(hostA, {
          httpBaseUrl: "https://moved.example.test/some/path",
          expectedHttpBaseUrl: "https://moved.example.test/",
          expectedWsBaseUrl: "wss://moved.example.test/",
        }),
      );
    },
  );

  it.effect(
    "blocks pairing for protocol-incompatible, hijacked, or 401-rejected hosts while allowing self-updatable outdated hosts",
    () => {
      const hostA = Story.Host.define("env-pair-a", {
        label: "Studio Mac",
        httpBaseUrl: "https://studio.example.test",
        dpopEnabled: true,
      });
      const attacker = Story.Host.define("env-attacker-backing", {
        label: "Attacker",
        httpBaseUrl: "https://attacker.example.test",
      });
      const outdated = Story.Host.define("env-outdated-pair", {
        label: "Future Server",
        httpBaseUrl: "https://future.example.test",
        orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION + 1,
      });
      const selfUpdatable = Story.Host.define("env-self-update", {
        label: "Older Self-Updatable",
        httpBaseUrl: "https://older.example.test",
        orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION - 1,
        capabilities: {
          repositoryIdentity: true,
          connectionProbe: true,
          serverSelfUpdate: "boot-service",
        },
      });

      return Story.make({
        name: "pairing-security-and-compatibility-guards",
        hosts: [hostA, attacker, outdated, selfUpdatable],
      })(
        Story.Client.pair(hostA, { pairingCode: "init-code" }),
        Story.Client.awaitConnected(hostA, { minGeneration: 1 }),

        // Protocol-incompatible host refuses before calling /oauth/token.
        Onboarding.expectPairBlocked(outdated, {
          pairingCode: "unused-code",
          reason: "unsupported",
          expectZeroTokenExchanges: true,
        }),

        // Untargeted hijack: attacker advertising hostA's environmentId is rejected without calling /oauth/token.
        Auth.setIdentity(attacker, hostA.environmentId),
        Onboarding.expectPairBlocked(attacker, {
          pairingCode: "hijack-code",
          reason: "configuration",
          expectZeroTokenExchanges: true,
        }),

        // Failed 401 preserves traceId and leaves disabled entry untouched.
        Story.Client.setEnabled(hostA, false),
        Story.Host.configure(hostA, "401 /oauth/token once", (h) =>
          h.setTokenExchangeBehavior({ status: 401, traceId: "trace-bad-code", once: true }),
        ),
        Onboarding.expectPairBlocked(hostA, {
          pairingCode: "bad-code",
          expectedEnvironmentId: hostA.environmentId,
          reason: "authentication",
          traceId: "trace-bad-code",
        }),
        Connection.expectStorage(hostA, { disabled: true }),

        // Outdated self-updatable host can be paired without unsupported rejection.
        Story.Client.pair(selfUpdatable, { pairingCode: "self-update-code" }),
        Connection.expectEntry(selfUpdatable, { unsupported: false }),
      );
    },
  );

  it.effect(
    "upgrades learned LAN route via pairDirectly and revokes pairing link on wrong-machine impersonation",
    () => {
      const relayHost = Story.Host.define("env-pair-relay", {
        label: "Relay Studio",
        httpBaseUrl: "https://relay-studio.example.test",
        aliasOrigins: ["http://192.168.1.44:3773"],
        dpopEnabled: true,
        capabilities: {
          repositoryIdentity: true,
          connectionProbe: true,
          accessTokenRenewal: true,
          sessionKeyPairing: true,
        },
      });

      return Story.make({
        name: "pair-directly-over-t3-connect",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [relayHost],
      })(
        Story.Relay.linkHost(relayHost, { httpBaseUrl: "https://relay-studio.example.test" }),
        Story.Client.registerRelay(relayHost),
        Story.Client.awaitConnected(relayHost, { minGeneration: 1 }),
        Connection.pushDiscovery(relayHost, {
          directEndpoints: [{ httpBaseUrl: "http://192.168.1.44:3773", kind: "lan" }],
        }),
        Story.settle(12),

        Auth.setIdentity(relayHost, "someone-else", { origin: "http://192.168.1.44:3773" }),
        Onboarding.pairDirectly(relayHost, {
          expectFailure: true,
          expectRevokedPairingLinks: ["link-1"],
        }),

        Auth.setIdentity(relayHost, null, { origin: "http://192.168.1.44:3773" }),
        Onboarding.pairDirectly(relayHost),
        Onboarding.expectRoutes(relayHost, { pairedOverConnect: true }),
      );
    },
  );

  it.effect(
    "rolls back mismatched SSH provision and connects after 4-minute slow prepare rotating bearer token",
    () => {
      const sshHost = Story.Host.define("env-ssh-1", {
        label: "SSH Devbox",
        httpBaseUrl: "http://127.0.0.1:4100",
        acceptedBearerTokens: ["ssh-token-1", "ssh-token-2"],
      });

      return Story.make({ name: "ssh-provision-rollback-and-slow-prepare", hosts: [sshHost] })(
        // Provision mismatch rolls back and calls finishTunnelClaim(false).
        Onboarding.configureSsh(sshHost, {
          provision: {
            environmentId: "wrong-ssh-env",
            label: "Wrong SSH",
            bearerToken: "unused-ssh-token",
          },
        }),
        Onboarding.registerSsh({
          expectedEnvironmentId: sshHost.environmentId,
          expectFailure: true,
        }),
        Onboarding.expectSsh({ tunnelClaims: [false] }),
        Onboarding.expectStorage(sshHost, { routeCount: 0 }),

        // Successful provision retains tunnel claim and connects after 4-minute slow prepare rotating token.
        Onboarding.configureSsh(sshHost, {
          provision: { label: "SSH Devbox", bearerToken: "ssh-token-1" },
          prepare: { firstAttemptDelay: "4 minutes", firstAttemptBearerToken: "ssh-token-2" },
        }),
        Onboarding.registerSsh(),
        Onboarding.expectSsh({ tunnelClaims: [false, true] }),
        Story.advance("4 minutes"),
        Story.advance("1 second"),
        Story.Client.awaitConnected(sshHost, { minGeneration: 1 }),
        Onboarding.expectSsh({ prepareOffer: [0, "ssh-token-1"] }),
        Onboarding.expectStorage(sshHost, { storedBearerToken: "ssh-token-2" }),
      );
    },
  );

  it.effect(
    "revokes PR routing consent atomically on SSH hostname change and cleans up state on removal",
    () => {
      const sshHost = Story.Host.define("env-ssh-pr", {
        label: "SSH Devbox",
        httpBaseUrl: "http://127.0.0.1:4101",
        acceptedBearerTokens: ["ssh-token-1", "ssh-token-2"],
      });

      return Story.make({ name: "ssh-pr-consent-revocation-and-teardown", hosts: [sshHost] })(
        Onboarding.configureSsh(sshHost, {
          provision: { label: "SSH Devbox", bearerToken: "ssh-token-1" },
          prepare: {
            firstAttemptBearerToken: "ssh-token-2",
            renameHostnameAtAttempt: { attempt: 3, hostname: "renamed-devbox.internal" },
          },
        }),
        Onboarding.registerSsh(),
        Story.Client.awaitConnected(sshHost, { minGeneration: 1 }),

        Connection.setPrRoutingPermission(sshHost, "read-write"),
        Connection.expectEntry(sshHost, { prRoutingPermission: "read-write" }),

        // Attempt 2: unchanged hostname preserves read-write permission.
        Onboarding.prepareRoute(sshHost),
        Connection.expectEntry(sshHost, { prRoutingPermission: "read-write" }),
        Onboarding.expectSsh({ prepareOffer: [1, "ssh-token-2"] }),

        // Attempt 3: hostname change while permission store fails rolls back profile and keeps read-write.
        Connection.injectStorageFault({
          hook: "prPermissionWrite",
          message: "permission store locked",
        }),
        Onboarding.prepareRoute(sshHost, { expectFailure: true }),
        Connection.expectEntry(sshHost, { prRoutingPermission: "read-write" }),
        Onboarding.expectStorage(sshHost, { sshProfileHostname: "devbox.internal" }),

        // Attempt 4: recovered permission store revokes consent to "off" and updates profile hostname.
        Connection.injectStorageFault({ hook: "prPermissionWrite", clear: true }),
        Onboarding.prepareRoute(sshHost),
        Connection.expectEntry(sshHost, { prRoutingPermission: "off" }),
        Onboarding.expectStorage(sshHost, { sshProfileHostname: "renamed-devbox.internal" }),

        // Explicit removal deletes profile, credential, DPoP cache, and calls ssh.disconnect.
        Onboarding.seedStaleDpopToken(sshHost),
        Story.Client.remove(sshHost),
        Onboarding.expectStorage(sshHost, { removedCleanly: { expectedSshDisconnects: 1 } }),
      );
    },
  );

  it.effect(
    "falls back to bearer on legacy hosts, clears flags on re-pair, protects platform primary, and rejects duplicate SSH",
    () => {
      const legacyHost = Story.Host.define("env-legacy-no-renew", {
        label: "Legacy No-Renew",
        httpBaseUrl: "https://legacy-norenew.example.test",
        capabilities: {
          repositoryIdentity: true,
          sessionKeyPairing: false,
          accessTokenRenewal: false,
        },
      });
      const primaryHost = Story.Host.define("env-platform-primary", {
        label: "Local Primary",
        httpBaseUrl: "http://127.0.0.1:4100",
      });

      return Story.make({
        name: "onboarding-fallbacks-and-duplicate-guards",
        hosts: [legacyHost, primaryHost],
      })(
        // Older host without accessTokenRenewal falls back to BearerConnectionCredential.
        Story.Client.pair(legacyHost, { pairingCode: "legacy-code" }),
        Onboarding.expectStorage(legacyHost, { someCredentialTag: "BearerConnectionCredential" }),

        // Re-pairing a disabled + unsupported environment re-enables it and clears compatibility flags.
        Story.Client.setEnabled(legacyHost, false),
        Connection.setCompatibility(legacyHost, {
          reason: "unsupported",
          detail: "Update server",
          serverUpdateRequired: true,
        }),
        Story.Client.pair(legacyHost, { pairingCode: "re-pair-code" }),
        Connection.expectEntry(legacyHost, { enabled: true, unsupported: false }),
        Onboarding.expectRoutes(legacyHost, { serverUpdateRequiredCleared: true }),

        // Pairing an ID owned by a platform-managed primary leaves it untouched.
        Story.Client.setPlatformPrimary(primaryHost),
        Story.Client.awaitConnected(primaryHost),
        Story.Client.pair(primaryHost, { pairingCode: "primary-code" }),
        Connection.expectEntry(primaryHost, {
          targetTag: "PrimaryConnectionTarget",
          alternateRouteCount: 0,
        }),

        // Untargeted registerSsh matching an already-saved env blocks without mutating and releases tunnel claim.
        Onboarding.configureSsh(legacyHost, {
          provision: {
            label: "Legacy SSH",
            bearerToken: "ssh-dup-token",
            wsBaseUrl: "wss://legacy-norenew.example.test",
            pairingToken: "ssh-dup-pair",
            tunnelClaim: "claim-dup",
          },
        }),
        Onboarding.registerSsh({ alias: "legacy-ssh", expectFailure: true }),
        Onboarding.expectSsh({ tunnelClaims: [false] }),
      );
    },
  );

  it.effect(
    "refuses pairDirectly without minting pairing tokens when sessionKeyPairing is absent or manual route is active",
    () => {
      const hybridHost = Story.Host.define("env-hybrid", {
        label: "Hybrid Box",
        httpBaseUrl: "https://hybrid-relay.example.test",
        aliasOrigins: ["http://192.168.1.88:3773", "http://192.168.1.98:3773"],
        dpopEnabled: true,
        capabilities: {
          repositoryIdentity: true,
          connectionProbe: true,
          accessTokenRenewal: true,
          sessionKeyPairing: true,
        },
      });

      return Story.make({
        name: "pair-directly-security-boundaries",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [hybridHost],
      })(
        Story.Relay.linkHost(hybridHost, { httpBaseUrl: "https://hybrid-relay.example.test" }),
        Story.Client.registerRelay(hybridHost),
        Story.Client.awaitConnected(hybridHost, { minGeneration: 1 }),
        Connection.pushDiscovery(hybridHost, {
          directEndpoints: [{ httpBaseUrl: "http://192.168.1.88:3773", kind: "lan" }],
        }),
        Story.settle(12),

        // Host without sessionKeyPairing capability refuses pairDirectly without minting a token.
        Story.Host.configure(hybridHost, "disable sessionKeyPairing", (h) => {
          h.descriptor = {
            ...h.descriptor,
            capabilities: { ...h.descriptor.capabilities, sessionKeyPairing: false },
          };
        }),
        Story.advance("7 seconds"),
        Story.Client.reconnect(hybridHost),
        Onboarding.pairDirectly(hybridHost, { expectFailure: true, expectZeroPairingMints: true }),

        // Active manual bearer route also refuses pairDirectly without minting a token.
        Story.Host.configure(hybridHost, "enable sessionKeyPairing", (h) => {
          h.descriptor = {
            ...h.descriptor,
            capabilities: { ...h.descriptor.capabilities, sessionKeyPairing: true },
          };
        }),
        Story.Client.registerBearer(hybridHost, {
          connectionId: `bearer:manual:${hybridHost.environmentId}`,
          httpBaseUrl: "http://192.168.1.98:3773",
          wsBaseUrl: "ws://192.168.1.98:3773",
          bearerToken: "manual-tok",
          label: "Hybrid Box",
        }),
        Story.Client.awaitConnected(hybridHost),
        Onboarding.pairDirectly(hybridHost, { expectFailure: true, expectZeroPairingMints: true }),
      );
    },
  );

  it.effect(
    "preserves manual routes on hybrid sign-out, removes t3-connect paired env, and rejects stale directPairing generations",
    () => {
      const hybridHost = Story.Host.define("env-hybrid", {
        label: "Hybrid Box",
        httpBaseUrl: "https://hybrid-relay.example.test",
        aliasOrigins: ["http://192.168.1.98:3773"],
        dpopEnabled: true,
        capabilities: {
          repositoryIdentity: true,
          connectionProbe: true,
          accessTokenRenewal: true,
          sessionKeyPairing: true,
        },
      });
      const pairedConnectHost = Story.Host.define("env-paired-connect", {
        label: "Paired-Over-Connect",
        httpBaseUrl: "https://paired-connect.example.test",
        aliasOrigins: ["http://192.168.1.89:3773"],
        dpopEnabled: true,
        capabilities: {
          repositoryIdentity: true,
          connectionProbe: true,
          accessTokenRenewal: true,
          sessionKeyPairing: true,
        },
      });

      return Story.make({
        name: "hybrid-signout-and-stale-direct-pairing",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [hybridHost, pairedConnectHost],
      })(
        Story.Relay.linkHost(hybridHost, { httpBaseUrl: "https://hybrid-relay.example.test" }),
        Story.Relay.linkHost(pairedConnectHost, {
          httpBaseUrl: "https://paired-connect.example.test",
        }),
        Story.Client.registerRelay(hybridHost),
        Story.Client.registerBearer(hybridHost, {
          connectionId: `bearer:manual:${hybridHost.environmentId}`,
          httpBaseUrl: "http://192.168.1.98:3773",
          wsBaseUrl: "ws://192.168.1.98:3773",
          bearerToken: "manual-tok",
          label: "Hybrid Box",
        }),
        Story.Client.registerRelay(pairedConnectHost),
        Story.Client.awaitConnected(pairedConnectHost, { minGeneration: 1 }),
        Connection.pushDiscovery(pairedConnectHost, {
          directEndpoints: [{ httpBaseUrl: "http://192.168.1.89:3773", kind: "lan" }],
        }),
        Story.settle(12),
        Onboarding.rememberRelayGeneration(pairedConnectHost, "before-signout"),
        Onboarding.pairDirectly(pairedConnectHost),

        Story.Relay.signOut(),
        Connection.expectEntry(pairedConnectHost, { present: false }),
        Onboarding.expectRoutes(hybridHost, {
          includes: ["BearerConnectionTarget"],
          excludes: ["RelayConnectionTarget"],
        }),

        Story.Relay.signIn("account-1"),
        Story.Client.registerRelay(pairedConnectHost),
        Onboarding.expectStaleDirectPairingRejected(pairedConnectHost, {
          rememberedKey: "before-signout",
          httpBaseUrl: "http://192.168.1.89:3773",
          wsBaseUrl: "ws://192.168.1.89:3773",
        }),
      );
    },
  );

  it.effect(
    "does not re-adopt signed-out account relay environments when refresh and sign-out race ahead of adoption",
    () =>
      Effect.gen(function* () {
        const environmentId = EnvironmentId.make("env-adopt-race-a");
        const record: RelayClientEnvironmentRecord = {
          environmentId,
          label: "Account A Host",
          endpoint: {
            httpBaseUrl: "https://adopt-race-a.example.test",
            wsBaseUrl: "wss://adopt-race-a.example.test",
            providerKind: "cloudflare_tunnel",
          },
          linkedAt: "2026-06-06T00:00:00.000Z",
        };
        const platform = yield* makeFakePlatform({
          initialCloudAccount: { accountId: "account-1" },
        });
        const dpopSigner = makeFakeDpopSigner("thumbprint-adopt-race");
        const fetchFn = () => Promise.resolve(new Response("unused", { status: 404 }));
        let listCalls = 0;
        let onSecondList: Effect.Effect<void> = Effect.void;
        const syncRelayClient = ManagedRelay.ManagedRelayClient.of({
          relayUrl: "https://relay.example.test",
          listEnvironments: Effect.fn("OnboardingStory.listEnvironments")(function* () {
            listCalls += 1;
            if (listCalls === 1) {
              return [];
            }
            yield* onSecondList;
            return [record];
          }),
          getEnvironmentStatus: () =>
            Effect.succeed({
              environmentId,
              endpoint: record.endpoint,
              status: "online",
              checkedAt: "2026-06-06T00:00:00.000Z",
            }),
          listDevices: () => Effect.die("unused"),
          createEnvironmentLinkChallenge: () => Effect.die("unused"),
          linkEnvironment: () => Effect.die("unused"),
          unlinkEnvironment: () => Effect.die("unused"),
          getT3ChatLink: () => Effect.die("unused"),
          createT3ChatLinkRequest: () => Effect.die("unused"),
          unlinkT3Chat: () => Effect.die("unused"),
          listHostRequests: () => Effect.die("unused"),
          approveHostRequest: () => Effect.die("unused"),
          rejectHostRequest: () => Effect.die("unused"),
          connectEnvironment: () => Effect.die("unused"),
          registerDevice: () => Effect.die("unused"),
          unregisterDevice: () => Effect.die("unused"),
          registerLiveActivity: () => Effect.die("unused"),
          getAgentActivitySnapshot: () => Effect.die("unused"),
          resetTokenCache: Effect.void,
        } satisfies ManagedRelay.ManagedRelayClient["Service"]);

        const layer = ConnectionLayer.layerWithOptions({}).pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              platform.makeLayer(),
              RpcHttp.layerRemoteHttpClient(fetchFn),
              Layer.succeed(FetchHttpClient.Fetch, fetchFn),
              Layer.succeed(Socket.WebSocketConstructor, () => {
                throw new Error("unused");
              }),
              dpopSigner.layer,
              Layer.succeed(ManagedRelay.ManagedRelayClient, syncRelayClient),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
          const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
          // Let adoptDiscoveredEnvironments pass the 10s platformApplied wait and subscribe.
          yield* TestClock.adjust("10 seconds");
          for (let i = 0; i < 6; i += 1) {
            yield* Effect.yieldNow;
          }
          const listsBefore = listCalls;
          // Sign out mid-refresh (before listEnvironments returns) and verify the discovered
          // state keeps the pre-sign-out relayGeneration so adoption is rejected.
          onSecondList = Effect.gen(function* () {
            platform.signOutCloud();
            yield* registry.removeRelayEnvironments();
          }).pipe(Effect.orDie);
          yield* discovery.refresh;
          for (let i = 0; i < 20; i += 1) {
            yield* Effect.yieldNow;
          }
          expect(listCalls).toBe(listsBefore + 1);
          expect(yield* registry.relayGeneration).toBe(1);
          expect((yield* SubscriptionRef.get(discovery.state)).relayGeneration).toBe(0);
          expect((yield* SubscriptionRef.get(registry.entries)).has(environmentId)).toBe(false);

          platform.signInCloud("account-2");
          onSecondList = Effect.void;
          yield* discovery.refresh;
          for (let i = 0; i < 20; i += 1) {
            yield* Effect.yieldNow;
          }
          expect((yield* SubscriptionRef.get(discovery.state)).relayGeneration).toBe(1);
          expect((yield* SubscriptionRef.get(registry.entries)).has(environmentId)).toBe(true);
        }).pipe(Effect.provide(layer), Effect.scoped);
      }),
  );
});
