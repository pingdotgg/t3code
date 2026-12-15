import {
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_VERSION,
  type DesktopSshEnvironmentTarget,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import * as TokenStore from "../src/authorization/tokenStore.ts";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  PrimaryConnectionRegistration,
  RelayConnectionRegistration,
  SshConnectionProfile,
} from "../src/connection/catalog.ts";
import {
  BearerConnectionTarget,
  ConnectionBlockedError,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
} from "../src/connection/model.ts";
import { prepareBearerConnectionUpdate } from "../src/connection/onboarding.ts";
import { PullRequestRoutingPermissions } from "../src/connection/pullRequestRoutingPermissions.ts";
import * as Story from "../testkit/story/Story.ts";

const SSH_TARGET: DesktopSshEnvironmentTarget = {
  alias: "devbox",
  hostname: "devbox.internal",
  username: "julius",
  port: 22,
};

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

      const story = Story.make({
        name: "pairing-guards-and-pair-directly",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [hostA, attacker, outdated, selfUpdatable, relayHost],
      });

      return story(
        // 1. Standard pairing negotiates DPoP credential when accessTokenRenewal=true and preserves restricted scope grant.
        Story.Client.pair(hostA, { pairingCode: "read-only-code" }),
        Story.Client.awaitConnected(hostA, { minGeneration: 1 }),
        Story.expect("DPoP credential issued with client metadata and no scope param", (state) => {
          const tokenReq = state
            .host(hostA)
            .httpRequests.find((r) => r.pathname === "/oauth/token");
          expect(tokenReq).toBeDefined();
          const form = new URLSearchParams(tokenReq?.body ?? "");
          expect(form.get("subject_token")).toBe("read-only-code");
          expect(form.has("scope")).toBe(false);
          expect(form.get("client_label")).toBe("Test Client");
          expect(form.get("client_device_type")).toBe("desktop");
          expect(form.get("client_os")).toBe("macos");
          const cred = state.storage.credentials.get(
            `bearer:${hostA.environmentId}:https://studio.example.test`,
          );
          expect(cred?._tag).toBe("DpopConnectionCredential");
        }),
        // 2. Protocol-incompatible host refuses BEFORE calling /oauth/token (does not burn one-time pairing code).
        Story.do("refuse incompatible server protocol without calling /oauth/token", (state) =>
          Effect.gen(function* () {
            const exit = yield* Effect.exit(
              state.onboarding().registerPairing({
                host: outdated.options.httpBaseUrl,
                pairingCode: "unused-code",
              }),
            );
            expect(Exit.isFailure(exit)).toBe(true);
            if (Exit.isFailure(exit)) {
              const reason = exit.cause.reasons[0];
              expect(
                reason?._tag === "Fail" &&
                  reason.error._tag === "ConnectionBlockedError" &&
                  reason.error.reason === "unsupported",
              ).toBe(true);
            }
            expect(
              state.host(outdated).httpRequests.filter((r) => r.pathname === "/oauth/token"),
            ).toHaveLength(0);
          }),
        ),
        // 3. Untargeted pairing hijack: attacker advertising hostA's environmentId is rejected without calling /oauth/token!
        Story.Host.configure(attacker, "impersonate env-pair-a", (host) => {
          host.descriptor = { ...host.descriptor, environmentId: hostA.environmentId };
        }),
        Story.do("refuse untargeted pairing hijack of saved environmentId", (state) =>
          Effect.gen(function* () {
            const exit = yield* Effect.exit(
              state.onboarding().registerPairing({
                host: attacker.options.httpBaseUrl,
                pairingCode: "hijack-code",
              }),
            );
            expect(Exit.isFailure(exit)).toBe(true);
            if (Exit.isFailure(exit)) {
              const reason = exit.cause.reasons[0];
              expect(
                reason?._tag === "Fail" &&
                  reason.error._tag === "ConnectionBlockedError" &&
                  reason.error.reason === "configuration",
              ).toBe(true);
            }
            expect(
              state.host(attacker).httpRequests.filter((r) => r.pathname === "/oauth/token"),
            ).toHaveLength(0);
          }),
        ),
        // 4. Targeted multi-route pairing adds LAN route to hostA.
        Story.Client.pair(hostA, {
          host: "http://192.168.1.40:3773",
          pairingCode: "lan-code",
          expectedEnvironmentId: hostA.environmentId,
        }),
        Story.expect("LAN route added alongside primary studio route", (state) => {
          const routes = state.storage.targetsByEnv.get(hostA.environmentId) ?? [];
          expect(routes).toHaveLength(2);
        }),
        // 5. Failed 401 on /oauth/token preserves traceId and leaves disabled entry untouched.
        Story.Client.setEnabled(hostA, false),
        Story.Host.configure(hostA, "reject next /oauth/token with 401", (host) => {
          host.setTokenExchangeBehavior({
            status: 401,
            traceId: "trace-bad-code",
            once: true,
          });
        }),
        Story.do("failed re-pair leaves disabled environment untouched", (state) =>
          Effect.gen(function* () {
            const exit = yield* Effect.exit(
              state.onboarding().registerPairing({
                host: hostA.options.httpBaseUrl,
                pairingCode: "bad-code",
                expectedEnvironmentId: hostA.environmentId,
              }),
            );
            expect(Exit.isFailure(exit)).toBe(true);
            if (Exit.isFailure(exit)) {
              const reason = exit.cause.reasons[0];
              expect(reason?._tag === "Fail" && reason.error._tag).toBe("ConnectionBlockedError");
              if (reason?._tag === "Fail" && reason.error._tag === "ConnectionBlockedError") {
                expect(reason.error.reason).toBe("authentication");
                expect(reason.error.traceId).toBe("trace-bad-code");
              }
            }
            expect(state.storage.disabledEnvs.has(hostA.environmentId)).toBe(true);
          }),
        ),
        // 6. Outdated self-updatable host can be paired without unsupported rejection.
        Story.Client.pair(selfUpdatable, { pairingCode: "self-update-code" }),
        Story.expect("self-updatable outdated host registered cleanly", (state) =>
          Effect.gen(function* () {
            const entries = yield* SubscriptionRef.get(state.registry().entries);
            const entry = entries.get(selfUpdatable.environmentId);
            expect(entry).toBeDefined();
            expect(entry?.unsupportedReason).toBeUndefined();
          }),
        ),
        // 7. Pure URL update preserves connectionId, label, environmentId, and existing credential.
        Story.expect("prepareBearerConnectionUpdate normalizes URL path to origin", (state) =>
          Effect.gen(function* () {
            const entries = yield* SubscriptionRef.get(state.registry().entries);
            const entry = entries.get(hostA.environmentId)!;
            const cred = state.storage.credentials.get(
              `bearer:${hostA.environmentId}:https://studio.example.test`,
            )!;
            const updated = yield* prepareBearerConnectionUpdate({
              input: {
                environmentId: hostA.environmentId,
                httpBaseUrl: "https://moved.example.test/some/path",
              },
              entry: Option.some(entry),
              credential: Option.some(cred),
            });
            expect(updated.profile.httpBaseUrl).toBe("https://moved.example.test/");
            expect(updated.profile.wsBaseUrl).toBe("wss://moved.example.test/");
            expect(updated.target.environmentId).toBe(hostA.environmentId);
          }),
        ),
        // 8. pairDirectly over T3 Connect: happy path + wrong-machine pairing link revocation!
        Story.Relay.linkHost(relayHost, { httpBaseUrl: "https://relay-studio.example.test" }),
        Story.Client.registerRelay(relayHost),
        Story.Client.awaitConnected(relayHost, { minGeneration: 1 }),
        Story.Host.pushConfig(relayHost, {
          version: 1,
          type: "discoveryUpdated",
          payload: {
            directEndpoints: [{ httpBaseUrl: "http://192.168.1.44:3773", kind: "lan" }],
          },
        }),
        Story.settle(12),
        // Wrong machine on learned LAN IP -> revokes unspent pairing link!
        Story.Host.configure(relayHost, "LAN IP answers as wrong machine", (host) => {
          host.endpointBehavior("http://192.168.1.44:3773").descriptorOverride = {
            ...host.descriptor,
            environmentId: EnvironmentId.make("someone-else"),
          };
        }),
        Story.do(
          "pairDirectly revokes pairing token when learned address is another machine",
          (state) =>
            Effect.gen(function* () {
              const entries = yield* SubscriptionRef.get(state.registry().entries);
              const entry = entries.get(relayHost.environmentId)!;
              const learned = [
                { target: entry.target, profile: entry.profile },
                ...(entry.alternateRoutes ?? []),
              ].find(
                (r) =>
                  Option.isSome(r.profile) &&
                  r.profile.value._tag === "BearerConnectionProfile" &&
                  r.profile.value.learned === true,
              )!;
              expect(learned).toBeDefined();
              const exit = yield* Effect.exit(
                state.onboarding().pairDirectly({
                  environmentId: relayHost.environmentId,
                  routeId:
                    learned.target._tag === "BearerConnectionTarget"
                      ? learned.target.connectionId
                      : "",
                }),
              );
              expect(Exit.isFailure(exit)).toBe(true);
              expect(state.host(relayHost).revokedPairingLinks).toEqual(["link-1"]);
            }),
        ),
        // Restore matching descriptor -> pairDirectly succeeds and marks route pairedOver="t3-connect"!
        Story.Host.configure(relayHost, "LAN IP matches host again", (host) => {
          host.endpointBehavior("http://192.168.1.44:3773").descriptorOverride = null;
        }),
        Story.do("pairDirectly upgrades learned route to pairedOver=t3-connect", (state) =>
          Effect.gen(function* () {
            const entries = yield* SubscriptionRef.get(state.registry().entries);
            const entry = entries.get(relayHost.environmentId)!;
            const learned = [
              { target: entry.target, profile: entry.profile },
              ...(entry.alternateRoutes ?? []),
            ].find(
              (r) =>
                Option.isSome(r.profile) &&
                r.profile.value._tag === "BearerConnectionProfile" &&
                r.profile.value.learned === true,
            )!;
            yield* state.onboarding().pairDirectly({
              environmentId: relayHost.environmentId,
              routeId:
                learned.target._tag === "BearerConnectionTarget" ? learned.target.connectionId : "",
            });
            const after = (yield* SubscriptionRef.get(state.registry().entries)).get(
              relayHost.environmentId,
            )!;
            const paired = [
              { target: after.target, profile: after.profile },
              ...(after.alternateRoutes ?? []),
            ].find(
              (r) =>
                Option.isSome(r.profile) &&
                r.profile.value._tag === "BearerConnectionProfile" &&
                r.profile.value.pairedOver === "t3-connect",
            );
            expect(paired).toBeDefined();
            if (
              paired &&
              Option.isSome(paired.profile) &&
              paired.profile.value._tag === "BearerConnectionProfile"
            ) {
              expect(paired.profile.value.learned).toBeUndefined();
            }
          }),
        ),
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

      const story = Story.make({
        name: "ssh-onboarding-prepare-and-teardown",
        hosts: [sshHost],
      });

      return story(
        // 1. Provision mismatch rolls back and calls finishTunnelClaim(false).
        Story.do("SSH provision returning wrong environmentId releases tunnel claim", (state) =>
          Effect.gen(function* () {
            state.platform.ssh.setProvisionHandler(() =>
              Effect.succeed({
                environmentId: EnvironmentId.make("wrong-ssh-env"),
                label: "Wrong SSH",
                bearerToken: "unused-ssh-token",
                bootstrap: {
                  httpBaseUrl: sshHost.options.httpBaseUrl,
                  wsBaseUrl: "ws://127.0.0.1:4100",
                  pairingToken: null,
                  target: SSH_TARGET,
                },
                finishTunnelClaim: (retain) =>
                  Effect.sync(() => {
                    state.platform.ssh.tunnelClaims.push(retain);
                  }),
              }),
            );
            const exit = yield* Effect.exit(
              state.onboarding().registerSsh({
                target: SSH_TARGET,
                expectedEnvironmentId: sshHost.environmentId,
              }),
            );
            expect(Exit.isFailure(exit)).toBe(true);
            expect(state.platform.ssh.tunnelClaims).toEqual([false]);
            expect(state.storage.targetsByEnv.has(sshHost.environmentId)).toBe(false);
          }),
        ),
        // 2. Successful SSH provision calls finishTunnelClaim(true) and connects using prepare (allowing 4-min slow prep!).
        Story.do("configure SSH provision + slow 4-minute prepare rotating token", (state) =>
          Effect.gen(function* () {
            let prepareAttempt = 0;
            state.platform.ssh.setProvisionHandler(() =>
              Effect.succeed({
                environmentId: sshHost.environmentId,
                label: "SSH Devbox",
                bearerToken: "ssh-token-1",
                bootstrap: {
                  httpBaseUrl: sshHost.options.httpBaseUrl,
                  wsBaseUrl: "ws://127.0.0.1:4100",
                  pairingToken: null,
                  target: SSH_TARGET,
                },
                finishTunnelClaim: (retain) =>
                  Effect.sync(() => {
                    state.platform.ssh.tunnelClaims.push(retain);
                  }),
              }),
            );
            state.platform.ssh.setPrepareHandler((input) =>
              Effect.gen(function* () {
                prepareAttempt += 1;
                if (prepareAttempt === 1) {
                  // 4 minutes > 15s default setup timeout: SSH preparing is exempt!
                  yield* Effect.sleep("4 minutes");
                }
                return {
                  bearerToken:
                    prepareAttempt === 1 ? "ssh-token-2" : (input.bearerToken ?? "ssh-token-2"),
                  bootstrap: {
                    httpBaseUrl: sshHost.options.httpBaseUrl,
                    wsBaseUrl: "ws://127.0.0.1:4100",
                    pairingToken: null,
                    target:
                      prepareAttempt >= 3
                        ? { ...SSH_TARGET, hostname: "renamed-devbox.internal" }
                        : SSH_TARGET,
                  },
                };
              }),
            );
            yield* state.onboarding().registerSsh({ target: SSH_TARGET });
            expect(state.platform.ssh.tunnelClaims).toEqual([false, true]);
          }),
        ),
        // Advance 4 minutes -> SSH connects cleanly with rotated ssh-token-2 persisted!
        Story.advance("4 minutes"),
        Story.advance("1 second"),
        Story.Client.awaitConnected(sshHost, { minGeneration: 1 }),
        Story.expect("SSH offered initial token and persisted rotated ssh-token-2", (state) => {
          expect(state.platform.ssh.prepareCalls[0]?.bearerToken).toBe("ssh-token-1");
          const storedCred = Array.from(state.storage.credentials.values())[0];
          expect(storedCred?._tag === "BearerConnectionCredential" && storedCred.token).toBe(
            "ssh-token-2",
          );
        }),
        // 3. SSH hostname change during prepare revokes PR routing consent atomically (rolling back if permission write fails!).
        Story.do("verify PR routing consent revocation on SSH target hostname change", (state) =>
          Effect.gen(function* () {
            const entries = yield* SubscriptionRef.get(state.registry().entries);
            const entry = entries.get(sshHost.environmentId)!;
            const prPerms = yield* PullRequestRoutingPermissions.pipe(
              Effect.provide(state.runtimeContext()),
            );
            yield* prPerms.set(entry, "read-write");
            expect(yield* prPerms.get(entry)).toBe("read-write");

            // Attempt 2: unchanged hostname -> keeps read-write permission!
            yield* state.resolver().prepare(entry);
            expect(yield* prPerms.get(entry)).toBe("read-write");
            expect(state.platform.ssh.prepareCalls[1]?.bearerToken).toBe("ssh-token-2");

            // Attempt 3: hostname changes, inject permission write failure -> prepare fails, profile untouched, permission stays read-write!
            state.storage.beforePrPermissionWrite = () =>
              Effect.fail(
                new ConnectionBlockedError({
                  reason: "configuration",
                  detail: "permission store locked",
                }),
              );
            const failedExit = yield* Effect.exit(state.resolver().prepare(entry));
            expect(Exit.isFailure(failedExit)).toBe(true);
            expect(yield* prPerms.get(entry)).toBe("read-write");
            const profileBefore = Array.from(state.storage.profiles.values()).find(
              (p): p is SshConnectionProfile => p._tag === "SshConnectionProfile",
            );
            expect(profileBefore?.target.hostname).toBe("devbox.internal");

            // Clear write failure -> attempt 4 revokes permission to "off" and updates profile!
            state.storage.beforePrPermissionWrite = undefined;
            yield* state.resolver().prepare(entry);
            expect(yield* prPerms.get(entry)).toBe("off");
            const profileAfter = Array.from(state.storage.profiles.values()).find(
              (p): p is SshConnectionProfile => p._tag === "SshConnectionProfile",
            );
            expect(profileAfter?.target.hostname).toBe("renamed-devbox.internal");
          }),
        ),
        // 4. Explicit removal deletes profile, credential, DPoP cache, and calls ssh.disconnect!
        Story.do("seed DPoP token and remove SSH environment", (state) =>
          Effect.gen(function* () {
            state.storage.dpopTokens.set(
              sshHost.environmentId,
              new TokenStore.RemoteDpopAccessToken({
                environmentId: sshHost.environmentId,
                accountId: "account-1",
                label: "SSH Devbox",
                endpoint: {
                  httpBaseUrl: sshHost.options.httpBaseUrl,
                  wsBaseUrl: "ws://127.0.0.1:4100",
                  providerKind: "cloudflare_tunnel",
                },
                accessToken: "stale-dpop",
                expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
                dpopThumbprint: "thumbprint-1",
              }),
            );
            yield* state.registry().remove(sshHost.environmentId);
            expect(state.storage.profiles.size).toBe(0);
            expect(state.storage.credentials.size).toBe(0);
            expect(state.storage.dpopTokens.has(sshHost.environmentId)).toBe(false);
            expect(state.platform.ssh.disconnectCalls).toHaveLength(1);
          }),
        ),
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

      const story = Story.make({
        name: "onboarding-security-fallbacks-and-hybrid-signout",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [legacyHost, hybridHost, pairedConnectHost, primaryHost],
      });

      return story(
        // 1. Pairing against an older host without accessTokenRenewal falls back to BearerConnectionCredential.
        Story.Client.pair(legacyHost, { pairingCode: "legacy-code" }),
        Story.expect(
          "legacy host without accessTokenRenewal stored BearerConnectionCredential",
          (state) => {
            const creds = Array.from(state.storage.credentials.values());
            expect(creds.some((c) => c._tag === "BearerConnectionCredential")).toBe(true);
          },
        ),
        // 2. Re-pairing a disabled + unsupported environment re-enables it and clears compatibility flags!
        Story.do(
          "re-pairing disabled unsupported host re-enables and clears compatibility",
          (state) =>
            Effect.gen(function* () {
              yield* state.registry().setEnabled(legacyHost.environmentId, false);
              yield* state.registry().setCompatibility(
                legacyHost.environmentId,
                new ConnectionBlockedError({
                  reason: "unsupported",
                  detail: "Update server",
                  serverUpdateRequired: true,
                }),
              );
              yield* state.onboarding().registerPairing({
                host: legacyHost.options.httpBaseUrl,
                pairingCode: "re-pair-code",
              });
              const entry = (yield* SubscriptionRef.get(state.registry().entries)).get(
                legacyHost.environmentId,
              )!;
              expect(entry.enabled).toBe(true);
              expect(entry.unsupportedReason).toBeUndefined();
              expect(entry.serverUpdateRequired).toBeUndefined();
            }),
        ),
        // 3. Pairing an ID owned by a platform-managed primary environment leaves it untouched,
        // and untargeted registerSsh matching an already-saved env blocks without mutating and releases tunnel claim!
        Story.do(
          "protects platform-owned primary and blocks untargeted SSH on already-saved env",
          (state) =>
            Effect.gen(function* () {
              yield* state.platform.setPlatformRegistrations([
                new PrimaryConnectionRegistration({
                  target: new PrimaryConnectionTarget({
                    environmentId: primaryHost.environmentId,
                    label: "Local Primary",
                    httpBaseUrl: primaryHost.options.httpBaseUrl,
                    wsBaseUrl: "ws://127.0.0.1:4100",
                  }),
                }),
              ]);
              yield* state.awaitState(
                primaryHost.environmentId,
                (s) => s.phase === "connected",
                "primary connected",
              );
              yield* state.onboarding().registerPairing({
                host: primaryHost.options.httpBaseUrl,
                pairingCode: "primary-code",
              });
              const primaryEntry = (yield* SubscriptionRef.get(state.registry().entries)).get(
                primaryHost.environmentId,
              )!;
              expect(primaryEntry.target._tag).toBe("PrimaryConnectionTarget");
              expect(primaryEntry.alternateRoutes).toBeUndefined();

              state.platform.ssh.tunnelClaims.length = 0;
              state.platform.ssh.setProvisionHandler((target) =>
                Effect.succeed({
                  environmentId: legacyHost.environmentId,
                  label: "Legacy SSH",
                  bearerToken: "ssh-dup-token",
                  bootstrap: {
                    target,
                    httpBaseUrl: legacyHost.options.httpBaseUrl,
                    wsBaseUrl: "wss://legacy-norenew.example.test",
                    pairingToken: "ssh-dup-pair",
                    tunnelClaim: "claim-dup",
                  },
                  finishTunnelClaim: (retained: boolean) =>
                    Effect.sync(() => {
                      state.platform.ssh.tunnelClaims.push(retained);
                    }),
                }),
              );
              const sshDupExit = yield* Effect.exit(
                state.onboarding().registerSsh({
                  target: { ...SSH_TARGET, alias: "legacy-ssh" },
                }),
              );
              expect(Exit.isFailure(sshDupExit)).toBe(true);
              expect(state.platform.ssh.tunnelClaims).toEqual([false]);
            }),
        ),
        // 4. pairDirectly security boundaries: mints 0 pairing tokens when active route is manual bearer
        // OR when host lacks capabilities.sessionKeyPairing!
        Story.Relay.linkHost(hybridHost, { httpBaseUrl: "https://hybrid-relay.example.test" }),
        Story.Relay.linkHost(pairedConnectHost, {
          httpBaseUrl: "https://paired-connect.example.test",
        }),
        Story.Client.registerRelay(hybridHost),
        Story.Client.awaitConnected(hybridHost, { minGeneration: 1 }),
        Story.Host.pushConfig(hybridHost, {
          version: 1,
          type: "discoveryUpdated",
          payload: { directEndpoints: [{ httpBaseUrl: "http://192.168.1.88:3773", kind: "lan" }] },
        }),
        Story.settle(12),
        Story.do(
          "pairDirectly refuses to mint when host lacks sessionKeyPairing or active route is manual bearer",
          (state) =>
            Effect.gen(function* () {
              const entries = yield* SubscriptionRef.get(state.registry().entries);
              const entry = entries.get(hybridHost.environmentId)!;
              const learned = [
                { target: entry.target, profile: entry.profile },
                ...(entry.alternateRoutes ?? []),
              ].find(
                (r) =>
                  Option.isSome(r.profile) &&
                  r.profile.value._tag === "BearerConnectionProfile" &&
                  r.profile.value.learned === true,
              )!;
              const learnedId =
                learned.target._tag === "BearerConnectionTarget" ? learned.target.connectionId : "";

              const mintsBefore = state
                .host(hybridHost)
                .httpRequests.filter((r) => r.pathname === "/api/auth/pairing-token").length;
              state.host(hybridHost).descriptor = {
                ...state.host(hybridHost).descriptor,
                capabilities: {
                  ...state.host(hybridHost).descriptor.capabilities,
                  sessionKeyPairing: false,
                },
              };
              const socketsBeforeDrop = state.host(hybridHost).sockets.length;
              state.host(hybridHost).dropSockets();
              for (let i = 0; i < 6; i++) {
                yield* Effect.yieldNow;
                yield* TestClock.adjust("1 second");
                const prep = yield* state.currentPrepared(hybridHost.environmentId);
                if (
                  state.host(hybridHost).sockets.length > socketsBeforeDrop &&
                  prep?.descriptor?.capabilities.sessionKeyPairing === false
                ) {
                  break;
                }
              }
              expect(
                (yield* state.currentPrepared(hybridHost.environmentId))?.descriptor?.capabilities
                  .sessionKeyPairing,
              ).toBe(false);
              const noCapExit = yield* Effect.exit(
                state.onboarding().pairDirectly({
                  environmentId: hybridHost.environmentId,
                  routeId: learnedId,
                }),
              );
              expect(Exit.isFailure(noCapExit)).toBe(true);
              expect(
                state
                  .host(hybridHost)
                  .httpRequests.filter((r) => r.pathname === "/api/auth/pairing-token").length,
              ).toBe(mintsBefore);

              state.host(hybridHost).descriptor = {
                ...state.host(hybridHost).descriptor,
                capabilities: {
                  ...state.host(hybridHost).descriptor.capabilities,
                  sessionKeyPairing: true,
                },
              };
              const manualConnId = `bearer:manual:${hybridHost.environmentId}`;
              yield* state.registry().register(
                new BearerConnectionRegistration({
                  target: new BearerConnectionTarget({
                    environmentId: hybridHost.environmentId,
                    label: "Hybrid Box",
                    connectionId: manualConnId,
                  }),
                  profile: new BearerConnectionProfile({
                    connectionId: manualConnId,
                    environmentId: hybridHost.environmentId,
                    label: "Hybrid Box",
                    httpBaseUrl: "http://192.168.1.98:3773",
                    wsBaseUrl: "ws://192.168.1.98:3773",
                  }),
                  credential: new BearerConnectionCredential({ token: "manual-tok" }),
                }),
              );
              yield* state.awaitState(
                hybridHost.environmentId,
                (s) => s.phase === "connected",
                "hybrid manual connected",
              );
              const manualExit = yield* Effect.exit(
                state.onboarding().pairDirectly({
                  environmentId: hybridHost.environmentId,
                  routeId: learnedId,
                }),
              );
              expect(Exit.isFailure(manualExit)).toBe(true);
              expect(
                state
                  .host(hybridHost)
                  .httpRequests.filter((r) => r.pathname === "/api/auth/pairing-token").length,
              ).toBe(mintsBefore);
            }),
        ),
        // 5. Hybrid sign-out: keeps hybridHost (stripping only Relay route), removes pairedConnectHost
        // (pairedOver: "t3-connect"), AND rejects stale directPairing relayGeneration race!
        Story.Client.registerRelay(pairedConnectHost),
        Story.Client.awaitConnected(pairedConnectHost, { minGeneration: 1 }),
        Story.Host.pushConfig(pairedConnectHost, {
          version: 1,
          type: "discoveryUpdated",
          payload: {
            directEndpoints: [{ httpBaseUrl: "http://192.168.1.89:3773", kind: "lan" }],
          },
        }),
        Story.settle(12),
        Story.do(
          "verifies hybrid sign-out retention vs pairedOver=t3-connect removal and stale directPairing generation guard",
          (state) =>
            Effect.gen(function* () {
              const pcEntry = (yield* SubscriptionRef.get(state.registry().entries)).get(
                pairedConnectHost.environmentId,
              )!;
              const pcLearned = [
                { target: pcEntry.target, profile: pcEntry.profile },
                ...(pcEntry.alternateRoutes ?? []),
              ].find(
                (r) =>
                  Option.isSome(r.profile) &&
                  r.profile.value._tag === "BearerConnectionProfile" &&
                  r.profile.value.learned === true,
              )!;
              const pcLearnedId =
                pcLearned.target._tag === "BearerConnectionTarget"
                  ? pcLearned.target.connectionId
                  : "";
              const genBeforeSignOut = yield* state.registry().relayGeneration;
              yield* state.onboarding().pairDirectly({
                environmentId: pairedConnectHost.environmentId,
                routeId: pcLearnedId,
              });

              yield* state.registry().removeRelayEnvironments();
              const afterSignOut = yield* SubscriptionRef.get(state.registry().entries);
              expect(afterSignOut.has(pairedConnectHost.environmentId)).toBe(false);
              const keptHybrid = afterSignOut.get(hybridHost.environmentId)!;
              expect(keptHybrid).toBeDefined();
              const keptTags = [
                keptHybrid.target._tag,
                ...(keptHybrid.alternateRoutes ?? []).map((r) => r.target._tag),
              ];
              expect(keptTags).not.toContain("RelayConnectionTarget");
              expect(keptTags).toContain("BearerConnectionTarget");

              yield* state.registry().register(
                new RelayConnectionRegistration({
                  target: new RelayConnectionTarget({
                    environmentId: pairedConnectHost.environmentId,
                    label: "Paired-Over-Connect",
                  }),
                }),
              );
              const staleRegistered = yield* state.registry().register(
                new BearerConnectionRegistration({
                  target: new BearerConnectionTarget({
                    environmentId: pairedConnectHost.environmentId,
                    label: "Paired-Over-Connect",
                    connectionId: "bearer:stale-direct",
                  }),
                  profile: new BearerConnectionProfile({
                    connectionId: "bearer:stale-direct",
                    environmentId: pairedConnectHost.environmentId,
                    label: "Paired-Over-Connect",
                    httpBaseUrl: "http://192.168.1.89:3773",
                    wsBaseUrl: "ws://192.168.1.89:3773",
                    pairedOver: "t3-connect",
                  }),
                  credential: new BearerConnectionCredential({ token: "stale-tok" }),
                }),
                { directPairing: { generation: genBeforeSignOut, routeId: pcLearnedId } },
              );
              expect(staleRegistered).toBe(false);
            }),
        ),
      );
    },
  );
});
