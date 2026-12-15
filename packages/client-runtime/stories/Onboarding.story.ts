import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts";
import { describe, it } from "@effect/vitest";

import * as Story from "../testkit/story/Story.ts";

const { Onboarding } = Story;

describe("Spec: Onboarding, Pairing, SSH, and Direct Pairing", () => {
  it.effect(
    "validates pairing, DPoP upgrade negotiation, hijack/protocol/outdated guards, URL updates, and pairDirectly over T3 Connect",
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
        name: "pairing-guards-and-pair-directly",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [hostA, attacker, outdated, selfUpdatable, relayHost],
      })(
        // 1. Standard pairing negotiates DPoP credential when accessTokenRenewal=true and preserves restricted scope grant.
        Story.Client.pair(hostA, { pairingCode: "read-only-code" }),
        Story.Client.awaitConnected(hostA, { minGeneration: 1 }),
        Onboarding.expectTokenExchangeRequest(hostA, {
          subjectToken: "read-only-code",
          omitScope: true,
          clientLabel: "Test Client",
          clientDeviceType: "desktop",
          clientOs: "macos",
        }),
        Onboarding.expectCredential(hostA, { tag: "DpopConnectionCredential" }),

        // 2. Protocol-incompatible host refuses before calling /oauth/token (does not burn one-time pairing code).
        Onboarding.expectPairBlocked(outdated, {
          pairingCode: "unused-code",
          reason: "unsupported",
          expectZeroTokenExchanges: true,
        }),

        // 3. Untargeted pairing hijack: attacker advertising hostA's environmentId is rejected without calling /oauth/token.
        Onboarding.impersonate(attacker, hostA.environmentId),
        Onboarding.expectPairBlocked(attacker, {
          pairingCode: "hijack-code",
          reason: "configuration",
          expectZeroTokenExchanges: true,
        }),

        // 4. Targeted multi-route pairing adds LAN route to hostA.
        Story.Client.pair(hostA, {
          host: "http://192.168.1.40:3773",
          pairingCode: "lan-code",
          expectedEnvironmentId: hostA.environmentId,
        }),
        Onboarding.expectRouteCount(hostA, 2),

        // 5. Failed 401 on /oauth/token preserves traceId and leaves disabled entry untouched.
        Story.Client.setEnabled(hostA, false),
        Onboarding.setTokenExchangeBehavior(hostA, {
          status: 401,
          traceId: "trace-bad-code",
          once: true,
        }),
        Onboarding.expectPairBlocked(hostA, {
          pairingCode: "bad-code",
          expectedEnvironmentId: hostA.environmentId,
          reason: "authentication",
          traceId: "trace-bad-code",
        }),
        Onboarding.expectDisabled(hostA, true),

        // 6. Outdated self-updatable host can be paired without unsupported rejection.
        Story.Client.pair(selfUpdatable, { pairingCode: "self-update-code" }),
        Onboarding.expectEntry(selfUpdatable, { unsupportedReasonCleared: true }),

        // 7. Pure URL update preserves connectionId, label, environmentId, and existing credential.
        Onboarding.expectBearerUrlUpdate(hostA, {
          httpBaseUrl: "https://moved.example.test/some/path",
          expectedHttpBaseUrl: "https://moved.example.test/",
          expectedWsBaseUrl: "wss://moved.example.test/",
        }),

        // 8. pairDirectly over T3 Connect: wrong-machine revokes pairing link; matching machine upgrades route.
        Story.Relay.linkHost(relayHost, { httpBaseUrl: "https://relay-studio.example.test" }),
        Story.Client.registerRelay(relayHost),
        Story.Client.awaitConnected(relayHost, { minGeneration: 1 }),
        Onboarding.advertiseDirectEndpoint(relayHost, "http://192.168.1.44:3773", "lan"),

        Onboarding.impersonateOrigin(relayHost, "http://192.168.1.44:3773", "someone-else"),
        Onboarding.expectPairDirectlyFails(relayHost, { expectRevokedPairingLinks: ["link-1"] }),

        Onboarding.restoreOriginIdentity(relayHost, "http://192.168.1.44:3773"),
        Onboarding.pairDirectly(relayHost),
        Onboarding.expectPairedOverConnect(relayHost),
      );
    },
  );

  it.effect(
    "handles SSH onboarding rollback, bearer rotation, 4-minute slow prep, PR routing consent revocation, and disconnect teardown",
    () => {
      const sshHost = Story.Host.define("env-ssh-1", {
        label: "SSH Devbox",
        httpBaseUrl: "http://127.0.0.1:4100",
        acceptedBearerTokens: ["ssh-token-1", "ssh-token-2"],
      });

      return Story.make({
        name: "ssh-onboarding-prepare-and-teardown",
        hosts: [sshHost],
      })(
        // 1. Provision mismatch rolls back and calls finishTunnelClaim(false).
        Onboarding.configureSshProvision(sshHost, {
          environmentId: "wrong-ssh-env",
          label: "Wrong SSH",
          bearerToken: "unused-ssh-token",
        }),
        Onboarding.expectRegisterSshFails({ expectedEnvironmentId: sshHost.environmentId }),
        Onboarding.expectSshTunnelClaims([false]),
        Onboarding.expectRouteCount(sshHost, 0),

        // 2. Successful SSH provision retains tunnel claim and connects after a 4-minute slow prepare rotating the bearer token.
        Onboarding.configureSshProvision(sshHost, {
          label: "SSH Devbox",
          bearerToken: "ssh-token-1",
        }),
        Onboarding.configureSshPrepare(sshHost, {
          firstAttemptDelay: "4 minutes",
          firstAttemptBearerToken: "ssh-token-2",
          renameHostnameAtAttempt: { attempt: 3, hostname: "renamed-devbox.internal" },
        }),
        Onboarding.registerSsh(),
        Onboarding.expectSshTunnelClaims([false, true]),
        Story.advance("4 minutes"),
        Story.advance("1 second"),
        Story.Client.awaitConnected(sshHost, { minGeneration: 1 }),
        Onboarding.expectSshPrepareOffer(0, "ssh-token-1"),
        Onboarding.expectStoredBearerToken("ssh-token-2"),

        // 3. SSH hostname change during prepare revokes PR routing consent atomically (rolling back if permission write fails).
        Onboarding.setPrRoutingPermission(sshHost, "read-write"),
        Onboarding.expectPrRoutingPermission(sshHost, "read-write"),

        // Attempt 2: unchanged hostname preserves read-write permission.
        Onboarding.prepareRoute(sshHost),
        Onboarding.expectPrRoutingPermission(sshHost, "read-write"),
        Onboarding.expectSshPrepareOffer(1, "ssh-token-2"),

        // Attempt 3: hostname changes while permission store fails -> rolls back profile and keeps read-write.
        Onboarding.failPrPermissionWrites("permission store locked"),
        Onboarding.expectPrepareRouteFails(sshHost),
        Onboarding.expectPrRoutingPermission(sshHost, "read-write"),
        Onboarding.expectSshProfileHostname("devbox.internal"),

        // Attempt 4: permission store recovers -> revokes consent to "off" and updates profile hostname.
        Onboarding.allowPrPermissionWrites(),
        Onboarding.prepareRoute(sshHost),
        Onboarding.expectPrRoutingPermission(sshHost, "off"),
        Onboarding.expectSshProfileHostname("renamed-devbox.internal"),

        // 4. Explicit removal deletes profile, credential, DPoP cache, and calls ssh.disconnect.
        Onboarding.seedStaleDpopToken(sshHost),
        Story.Client.remove(sshHost),
        Onboarding.expectRemovedCleanly(sshHost, { expectedSshDisconnects: 1 }),
      );
    },
  );

  it.effect(
    "enforces pairDirectly security guards, onboarding fallbacks, hybrid sign-out, and stale directPairing generation races",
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
      const primaryHost = Story.Host.define("env-platform-primary", {
        label: "Local Primary",
        httpBaseUrl: "http://127.0.0.1:4100",
      });

      return Story.make({
        name: "onboarding-security-fallbacks-and-hybrid-signout",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [legacyHost, hybridHost, pairedConnectHost, primaryHost],
      })(
        // 1. Pairing against an older host without accessTokenRenewal falls back to BearerConnectionCredential.
        Story.Client.pair(legacyHost, { pairingCode: "legacy-code" }),
        Onboarding.expectSomeCredentialTag("BearerConnectionCredential"),

        // 2. Re-pairing a disabled + unsupported environment re-enables it and clears compatibility flags.
        Story.Client.setEnabled(legacyHost, false),
        Onboarding.markUnsupported(legacyHost, {
          detail: "Update server",
          serverUpdateRequired: true,
        }),
        Story.Client.pair(legacyHost, { pairingCode: "re-pair-code" }),
        Onboarding.expectEntry(legacyHost, {
          enabled: true,
          unsupportedReasonCleared: true,
          serverUpdateRequiredCleared: true,
        }),

        // 3. Pairing an ID owned by a platform-managed primary leaves it untouched,
        // and untargeted registerSsh matching an already-saved env blocks without mutating and releases tunnel claim.
        Story.Client.setPlatformPrimary(primaryHost),
        Story.Client.awaitConnected(primaryHost),
        Story.Client.pair(primaryHost, { pairingCode: "primary-code" }),
        Onboarding.expectEntry(primaryHost, {
          targetTag: "PrimaryConnectionTarget",
          noAlternateRoutes: true,
        }),

        Onboarding.resetSshTunnelClaims(),
        Onboarding.configureSshProvision(legacyHost, {
          label: "Legacy SSH",
          bearerToken: "ssh-dup-token",
          wsBaseUrl: "wss://legacy-norenew.example.test",
          pairingToken: "ssh-dup-pair",
          tunnelClaim: "claim-dup",
        }),
        Onboarding.expectRegisterSshFails({ alias: "legacy-ssh" }),
        Onboarding.expectSshTunnelClaims([false]),

        // 4. pairDirectly security boundaries: mints 0 pairing tokens when host lacks sessionKeyPairing
        // or when the active route is a manual bearer route.
        Story.Relay.linkHost(hybridHost, { httpBaseUrl: "https://hybrid-relay.example.test" }),
        Story.Relay.linkHost(pairedConnectHost, {
          httpBaseUrl: "https://paired-connect.example.test",
        }),
        Story.Client.registerRelay(hybridHost),
        Story.Client.awaitConnected(hybridHost, { minGeneration: 1 }),
        Onboarding.advertiseDirectEndpoint(hybridHost, "http://192.168.1.88:3773", "lan"),

        Onboarding.rememberPairingTokenMints(hybridHost),
        Onboarding.setSessionKeyPairingCapability(hybridHost, false, {
          reconnectAndAwaitPrepared: true,
        }),
        Onboarding.expectPairDirectlyFails(hybridHost),
        Onboarding.expectPairingTokenMintsDelta(hybridHost, 0),

        Onboarding.setSessionKeyPairingCapability(hybridHost, true),
        Story.Client.registerBearer(hybridHost, {
          connectionId: `bearer:manual:${hybridHost.environmentId}`,
          httpBaseUrl: "http://192.168.1.98:3773",
          wsBaseUrl: "ws://192.168.1.98:3773",
          bearerToken: "manual-tok",
          label: "Hybrid Box",
        }),
        Story.Client.awaitConnected(hybridHost),
        Onboarding.expectPairDirectlyFails(hybridHost),
        Onboarding.expectPairingTokenMintsDelta(hybridHost, 0),

        // 5. Hybrid sign-out keeps hybridHost (stripping only Relay route), removes pairedConnectHost
        // (pairedOver: "t3-connect"), and rejects stale directPairing relayGeneration races.
        Story.Client.registerRelay(pairedConnectHost),
        Story.Client.awaitConnected(pairedConnectHost, { minGeneration: 1 }),
        Onboarding.advertiseDirectEndpoint(pairedConnectHost, "http://192.168.1.89:3773", "lan"),
        Onboarding.rememberRelayGeneration(pairedConnectHost, "before-signout"),
        Onboarding.pairDirectly(pairedConnectHost),

        Onboarding.removeRelayEnvironments(),
        Onboarding.expectAbsent(pairedConnectHost),
        Onboarding.expectRouteTags(hybridHost, {
          includes: ["BearerConnectionTarget"],
          excludes: ["RelayConnectionTarget"],
        }),

        Story.Client.registerRelay(pairedConnectHost),
        Onboarding.expectStaleDirectPairingRejected(pairedConnectHost, {
          rememberedKey: "before-signout",
          httpBaseUrl: "http://192.168.1.89:3773",
          wsBaseUrl: "ws://192.168.1.89:3773",
        }),
      );
    },
  );
});
