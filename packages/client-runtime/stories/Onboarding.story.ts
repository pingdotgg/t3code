import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts/environment";
import { formatIrohUrl, irohOrigin, parseIrohUrl } from "@t3tools/shared/irohUrl";
import { buildPairingAppLink } from "@t3tools/shared/remote";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { BearerConnectionCredential } from "../src/connection/catalog.ts";
import { ConnectionBlockedError } from "../src/connection/model.ts";
import { prepareBearerConnectionUpdate } from "../src/connection/onboarding.ts";
import { isDirectUploadConnection, routeHttpBaseUrl } from "../src/connection/routes.ts";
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
        Story.do("an iroh address cannot replace a saved URL without pairing", (state) =>
          Effect.gen(function* () {
            const exit = yield* Effect.exit(
              prepareBearerConnectionUpdate({
                input: {
                  environmentId: hostA.environmentId,
                  httpBaseUrl: formatIrohUrl({ endpointId: "9c".repeat(32) }),
                },
                entry: Option.fromUndefinedOr(
                  (yield* SubscriptionRef.get(state.registry().entries)).get(hostA.environmentId),
                ),
                credential: Option.some(new BearerConnectionCredential({ token: "unused" })),
              }),
            );
            expect(Exit.isFailure(exit)).toBe(true);
            const reason = Exit.isFailure(exit) ? exit.cause.reasons[0] : undefined;
            expect(reason?._tag === "Fail" ? reason.error.message : undefined).toBe(
              "Pair with that machine again to use this address.",
            );
          }),
        ),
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

  it.effect("tries T3 Connect when SSH preparation used the entire setup budget", () => {
    const host = Story.Host.define("env-ssh-fallback", {
      label: "Devbox",
      httpBaseUrl: "https://devbox.example.test",
      dpopEnabled: true,
      acceptedBearerTokens: ["ssh-token"],
    });

    const expectFallback = () => [
      Story.advance("30 seconds"),
      Connection.expectState(host, { failure: { reason: "timeout" } }),
      // Keep SSH stalled for the retry too.
      Onboarding.configureSsh(host, { prepare: { firstAttemptDelay: "4 minutes" } }),
      Connection.stepUntil(host, { step: "1 second", maxSteps: 15, connected: true }),
      Connection.expectState(host, {
        phase: "connected",
        prepared: { targetTag: "RelayConnectionTarget" },
      }),
    ];

    return Story.make({
      name: "ssh-prepare-timeout-fallback",
      initialCloudAccount: { accountId: "account-1" },
      hosts: [host],
    })(
      Story.Relay.linkHost(host),
      Story.Client.registerRelay(host),
      Story.Client.awaitConnected(host),
      Onboarding.configureSsh(host, {
        provision: { label: "Devbox", bearerToken: "ssh-token" },
        prepare: { firstAttemptDelay: "4 minutes" },
      }),
      Onboarding.registerSsh({ expectedEnvironmentId: host.environmentId }),
      Connection.expectEntry(host, { targetTag: "SshConnectionTarget", alternateRouteCount: 1 }),
      Story.Client.awaitPhase(host, "connecting"),
      ...expectFallback(),
      // Even a relay cooling down from a brief drop must get another turn.
      Story.Host.dropSockets(host),
      Connection.stepUntil(host, { step: "1 second", maxSteps: 5, phase: "connecting" }),
      ...expectFallback(),
    );
  });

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
    "pairs two iroh hosts via bare and app links, signs DPoP for loopback, and reaches",
    () => {
      const idA = "1a".repeat(32);
      const idB = "2b".repeat(32);
      const relayUrl = "https://relay.iroh.example/";
      const savedUrlA = formatIrohUrl({ endpointId: idA, relayUrl });
      const savedUrlB = formatIrohUrl({ endpointId: idB, relayUrl });
      const loopbackA = "http://127.0.0.1:42101";
      const loopbackB = "http://127.0.0.1:42102";
      const hostA = Story.Host.define("env-iroh-a", {
        label: "Iroh Mac",
        httpBaseUrl: loopbackA,
        dpopEnabled: true,
        capabilities: {
          repositoryIdentity: true,
          connectionProbe: true,
          accessTokenRenewal: true,
        },
      });
      const hostB = Story.Host.define("env-iroh-b", {
        label: "Iroh Linux",
        httpBaseUrl: loopbackB,
        dpopEnabled: true,
        capabilities: {
          repositoryIdentity: true,
          connectionProbe: true,
          accessTokenRenewal: true,
        },
      });
      const resolvedCalls: Array<string> = [];
      const irohGateway = {
        resolve: (irohUrl: string) => {
          resolvedCalls.push(irohUrl);
          const parsed = parseIrohUrl(irohUrl);
          if (parsed?.endpointId === idA) {
            return Effect.succeed({
              httpBaseUrl: `${loopbackA}/`,
              wsBaseUrl: "ws://127.0.0.1:42101/",
            });
          }
          if (parsed?.endpointId === idB) {
            return Effect.succeed({
              httpBaseUrl: `${loopbackB}/`,
              wsBaseUrl: "ws://127.0.0.1:42102/",
            });
          }
          return Effect.fail(
            new ConnectionBlockedError({ reason: "configuration", detail: "unknown iroh host" }),
          );
        },
      };

      const bareLinkA = `iroh://${idA}/pair?relay=${encodeURIComponent(relayUrl)}#token=code-a`;
      const appLinkB = buildPairingAppLink(
        `iroh://${idB}/pair?relay=${encodeURIComponent(relayUrl)}#token=code-b`,
      );

      return Story.make({
        name: "iroh-pairing-two-hosts-and-reaches",
        hosts: [hostA, hostB],
        irohGateway,
      })(
        Story.Client.pair(hostA, { pairingUrl: bareLinkA }),
        Story.Client.awaitConnected(hostA, { minGeneration: 1 }),
        Story.Client.pair(hostB, { pairingUrl: appLinkB }),
        Story.Client.awaitConnected(hostB, { minGeneration: 1 }),

        Story.do("saved profiles store canonical iroh URLs and distinct origins", (state) =>
          Effect.gen(function* () {
            const entries = yield* SubscriptionRef.get(state.registry().entries);
            const entryA = entries.get(hostA.environmentId)!;
            const entryB = entries.get(hostB.environmentId)!;
            expect(entryA.target._tag).toBe("BearerConnectionTarget");
            expect(entryB.target._tag).toBe("BearerConnectionTarget");
            if (
              entryA.target._tag === "BearerConnectionTarget" &&
              entryB.target._tag === "BearerConnectionTarget"
            ) {
              expect(entryA.target.connectionId).toBe(
                `bearer:${hostA.environmentId}:${irohOrigin({ endpointId: idA })}`,
              );
              expect(entryB.target.connectionId).toBe(
                `bearer:${hostB.environmentId}:${irohOrigin({ endpointId: idB })}`,
              );
              expect(entryA.target.connectionId).not.toBe(entryB.target.connectionId);
            }
            expect(routeHttpBaseUrl({ target: entryA.target, profile: entryA.profile })).toBe(
              savedUrlA,
            );
            expect(routeHttpBaseUrl({ target: entryB.target, profile: entryB.profile })).toBe(
              savedUrlB,
            );
            const tokenProofUrls = state.dpopSigner.proofs
              .filter((p) => p.url.endsWith("/oauth/token"))
              .map((p) => p.url);
            expect(tokenProofUrls).toContain(`${loopbackA}/oauth/token`);
            expect(tokenProofUrls).toContain(`${loopbackB}/oauth/token`);
            expect(state.dpopSigner.proofs.some((p) => p.url.startsWith("iroh:"))).toBe(false);

            const preparedA = yield* state.currentPrepared(hostA.environmentId);
            expect(preparedA?.httpBaseUrl).toBe(`${loopbackA}/`);
            expect(preparedA?.routeKind).toBe("iroh");
            expect(isDirectUploadConnection(preparedA ?? null)).toBe(false);

            expect(
              yield* state.onboarding().reaches({
                host: savedUrlA,
                environmentId: hostA.environmentId,
              }),
            ).toBe(true);
            expect(
              yield* state.onboarding().reaches({
                host: savedUrlA,
                environmentId: hostB.environmentId,
              }),
            ).toBe(false);
            expect(resolvedCalls.every((url) => url.startsWith("iroh://"))).toBe(true);
          }),
        ),
      );
    },
  );

  it.effect("rejects iroh pairing with unsupported when no gateway is available", () => {
    const id = "3c".repeat(32);
    const host = Story.Host.define("env-iroh-nogw", {
      label: "Iroh Box",
      httpBaseUrl: "http://127.0.0.1:42103",
    });
    const link = `iroh://${id}/pair?relay=${encodeURIComponent("https://r.example/")}#token=code-x`;

    return Story.make({
      name: "iroh-pairing-without-gateway",
      hosts: [host],
    })(
      Story.do("pairing fails with unsupported and reaches returns false", (state) =>
        Effect.gen(function* () {
          const exit = yield* Effect.exit(state.onboarding().registerPairing({ pairingUrl: link }));
          expect(Exit.isFailure(exit)).toBe(true);
          const reason = Exit.isFailure(exit) ? exit.cause.reasons[0] : undefined;
          expect(reason?._tag).toBe("Fail");
          if (reason?._tag === "Fail") {
            expect(reason.error).toMatchObject({
              _tag: "ConnectionBlockedError",
              reason: "unsupported",
            });
            expect(reason.error.message.toLowerCase()).toContain("not available in this client");
          }
          expect(state.host(host).httpRequests).toHaveLength(0);
          expect(
            yield* state.onboarding().reaches({
              host: `iroh://${id}/`,
              environmentId: host.environmentId,
            }),
          ).toBe(false);
          expect(yield* state.currentPrepared(host.environmentId)).toBeUndefined();
        }),
      ),
    );
  });
});
