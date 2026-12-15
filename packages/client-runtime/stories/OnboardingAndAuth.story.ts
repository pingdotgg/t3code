import {
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_VERSION,
  type DesktopSshEnvironmentTarget,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import * as TokenStore from "../src/authorization/tokenStore.ts";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  DpopConnectionCredential,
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
import * as ManagedRelay from "../src/relay/managedRelay.ts";
import { fetchEnvironmentSessionState } from "../src/state/session.ts";
import * as Story from "../testkit/story/Story.ts";

const SSH_TARGET: DesktopSshEnvironmentTarget = {
  alias: "devbox",
  hostname: "devbox.internal",
  username: "julius",
  port: 22,
};

describe("Spec: Onboarding, SSH, Authorization, and Relay Discovery", () => {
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

      const story = Story.make({
        name: "direct-auth-dpop-and-timeouts",
        hosts: [lan, tailnet],
      });

      return story(
        // 1. Address-class timeouts: silent LAN times out within 3s, while silent tailnet and SSH loopback wait 10s.
        Story.Host.setHttpSilent(lan, true),
        Story.Host.setHttpSilent(tailnet, true),
        Story.do("verify 3s LAN timeout vs 10s tailnet and SSH loopback timeouts", (state) =>
          Effect.gen(function* () {
            const sshLoopback = yield* state.registerHost(
              Story.Host.define("env-ssh-loopback", {
                label: "SSH Loopback",
                httpBaseUrl: "http://127.0.0.1:4010",
              }),
            );
            sshLoopback.endpointBehavior().httpSilent = true;
            const lanFiber = yield* state
              .auth()
              .authorizeBearer({
                expectedEnvironmentId: lan.environmentId,
                httpBaseUrl: lan.options.httpBaseUrl,
                wsBaseUrl: "ws://192.168.1.90:3773",
                bearerToken: "tok",
                connectionMethod: "direct",
              })
              .pipe(Effect.exit, Effect.forkScoped);
            const tailFiber = yield* state
              .auth()
              .authorizeBearer({
                expectedEnvironmentId: tailnet.environmentId,
                httpBaseUrl: tailnet.options.httpBaseUrl,
                wsBaseUrl: "ws://100.101.102.90:3773",
                bearerToken: "tok",
                connectionMethod: "direct",
              })
              .pipe(Effect.exit, Effect.forkScoped);
            const sshFiber = yield* state
              .auth()
              .authorizeBearer({
                expectedEnvironmentId: sshLoopback.environmentId,
                httpBaseUrl: sshLoopback.httpBaseUrl,
                wsBaseUrl: sshLoopback.wsBaseUrl,
                bearerToken: "tok",
                connectionMethod: "ssh",
              })
              .pipe(Effect.exit, Effect.forkScoped);

            yield* TestClock.adjust("3100 millis");
            const lanExit = yield* Fiber.join(lanFiber);
            expect(Exit.isFailure(lanExit)).toBe(true);
            if (Exit.isFailure(lanExit)) {
              const reason = lanExit.cause.reasons[0];
              expect(
                reason?._tag === "Fail" &&
                  reason.error._tag === "ConnectionTransientError" &&
                  reason.error.reason === "timeout",
              ).toBe(true);
            }
            expect(tailFiber.pollUnsafe()).toBeUndefined();
            expect(sshFiber.pollUnsafe()).toBeUndefined();

            yield* TestClock.adjust("7500 millis");
            expect(Exit.isFailure(yield* Fiber.join(tailFiber))).toBe(true);
            expect(Exit.isFailure(yield* Fiber.join(sshFiber))).toBe(true);
          }),
        ),
        Story.Host.setHttpSilent(lan, false),
        // 2. Checked-descriptor cache: single-use, 6s TTL expiry, keepHost=false re-read, and mismatch/none clearing.
        Story.do(
          "verify checked-descriptor cache single-use, 6s TTL, keepHost, and mismatch/none rules",
          (state) =>
            Effect.gen(function* () {
              const descriptorFetches = () =>
                state
                  .host(lan)
                  .httpRequests.filter((r) => r.pathname === "/.well-known/t3/environment").length;
              const beforeCount = descriptorFetches();
              yield* state
                .auth()
                .rememberCheckedDescriptor(
                  lan.options.httpBaseUrl,
                  Option.some(state.host(lan).descriptor),
                  true,
                );
              yield* state.auth().authorizeBearer({
                expectedEnvironmentId: lan.environmentId,
                httpBaseUrl: lan.options.httpBaseUrl,
                wsBaseUrl: "ws://192.168.1.90:3773",
                bearerToken: "tok",
                connectionMethod: "direct",
              });
              expect(descriptorFetches()).toBe(beforeCount);

              // Single-use: next authorize must re-read from network (+1).
              yield* state.auth().authorizeBearer({
                expectedEnvironmentId: lan.environmentId,
                httpBaseUrl: lan.options.httpBaseUrl,
                wsBaseUrl: "ws://192.168.1.90:3773",
                bearerToken: "tok",
                connectionMethod: "direct",
              });
              expect(descriptorFetches()).toBe(beforeCount + 1);

              // 6s TTL expiry drops cache (+1).
              yield* state
                .auth()
                .rememberCheckedDescriptor(
                  lan.options.httpBaseUrl,
                  Option.some(state.host(lan).descriptor),
                  true,
                );
              yield* TestClock.adjust("6100 millis");
              yield* state.auth().authorizeBearer({
                expectedEnvironmentId: lan.environmentId,
                httpBaseUrl: lan.options.httpBaseUrl,
                wsBaseUrl: "ws://192.168.1.90:3773",
                bearerToken: "tok",
                connectionMethod: "direct",
              });
              expect(descriptorFetches()).toBe(beforeCount + 2);

              // Plain LAN with keepHost=false (after network change) refuses cached descriptor and re-reads (+1).
              yield* state
                .auth()
                .rememberCheckedDescriptor(
                  lan.options.httpBaseUrl,
                  Option.some(state.host(lan).descriptor),
                  false,
                );
              yield* state.auth().authorizeBearer({
                expectedEnvironmentId: lan.environmentId,
                httpBaseUrl: lan.options.httpBaseUrl,
                wsBaseUrl: "ws://192.168.1.90:3773",
                bearerToken: "tok",
                connectionMethod: "direct",
              });
              expect(descriptorFetches()).toBe(beforeCount + 3);

              // Cached mismatch or Option.none() forces a fresh read instead of poisoning/blocking (+2).
              yield* state.auth().rememberCheckedDescriptor(
                lan.options.httpBaseUrl,
                Option.some({
                  ...state.host(lan).descriptor,
                  environmentId: EnvironmentId.make("stale-cached-id"),
                }),
                true,
              );
              yield* state.auth().authorizeBearer({
                expectedEnvironmentId: lan.environmentId,
                httpBaseUrl: lan.options.httpBaseUrl,
                wsBaseUrl: "ws://192.168.1.90:3773",
                bearerToken: "tok",
                connectionMethod: "direct",
              });
              expect(descriptorFetches()).toBe(beforeCount + 4);

              yield* state
                .auth()
                .rememberCheckedDescriptor(lan.options.httpBaseUrl, Option.none(), true);
              yield* state.auth().authorizeBearer({
                expectedEnvironmentId: lan.environmentId,
                httpBaseUrl: lan.options.httpBaseUrl,
                wsBaseUrl: "ws://192.168.1.90:3773",
                bearerToken: "tok",
                connectionMethod: "direct",
              });
              expect(descriptorFetches()).toBe(beforeCount + 5);
            }),
        ),
        // 3. Warm identity change blocks with configuration without requesting ws-ticket.
        Story.Host.configure(lan, "swap identity on LAN", (host) => {
          host.descriptor = {
            ...host.descriptor,
            environmentId: EnvironmentId.make("impostor-env"),
          };
        }),
        Story.do("warm identity mismatch blocks before ws-ticket", (state) =>
          Effect.gen(function* () {
            const ticketsBefore = state
              .host(lan)
              .httpRequests.filter((r) => r.pathname === "/api/auth/websocket-ticket/rpc").length;
            const exit = yield* Effect.exit(
              state.auth().authorizeBearer({
                expectedEnvironmentId: lan.environmentId,
                httpBaseUrl: lan.options.httpBaseUrl,
                wsBaseUrl: "ws://192.168.1.90:3773",
                bearerToken: "tok",
                connectionMethod: "direct",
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
              state
                .host(lan)
                .httpRequests.filter((r) => r.pathname === "/api/auth/websocket-ticket/rpc").length,
            ).toBe(ticketsBefore);
          }),
        ),
        // Restore LAN identity for direct DPoP tests.
        Story.Host.configure(lan, "restore LAN identity", (host) => {
          host.descriptor = { ...host.descriptor, environmentId: lan.environmentId };
        }),
        // 4. Direct DPoP: expired token renews via /oauth/token; non-retried 401s preserve failureCause + traceId; session_expired retries once!
        Story.do(
          "direct DPoP renewal, non-retried 401s, and clock-jump session_expired retry",
          (state) =>
            Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis;
              const connectionId = `bearer:${lan.environmentId}:${lan.options.httpBaseUrl}`;
              const expiredCred = new DpopConnectionCredential({
                accessToken: "expired-direct-token",
                expiresAtEpochMs: now - 1_000,
              });
              state.storage.credentials.set(connectionId, expiredCred);

              const prepared = yield* state.auth().authorizeDirectDpop({
                connectionId,
                expectedEnvironmentId: lan.environmentId,
                httpBaseUrl: lan.options.httpBaseUrl,
                wsBaseUrl: "ws://192.168.1.90:3773",
              });
              expect(prepared.httpAuthorization?._tag).toBe("Dpop");
              const renewedCred = state.storage.credentials.get(connectionId);
              expect(renewedCred?._tag).toBe("DpopConnectionCredential");
              if (renewedCred?._tag === "DpopConnectionCredential") {
                expect(renewedCred.accessToken).not.toBe("expired-direct-token");
              }

              // Structured 401s (key_mismatch, session_revoked) do NOT retry /oauth/token and preserve failureCause + traceId.
              const exchangesBefore = state
                .host(lan)
                .httpRequests.filter((r) => r.pathname === "/oauth/token").length;
              for (const fault of [
                { dpopFailureReason: "key_mismatch", expectedCause: "dpop_proof_rejected" },
                { credentialFailureReason: "session_revoked", expectedCause: "session_revoked" },
              ] as const) {
                state.host(lan).setWebSocketTicketFault({
                  status: 401,
                  ...("dpopFailureReason" in fault
                    ? { dpopFailureReason: fault.dpopFailureReason }
                    : { credentialFailureReason: fault.credentialFailureReason }),
                  traceId: `trace-${fault.expectedCause}`,
                  once: true,
                });
                const exit = yield* Effect.exit(
                  state.auth().authorizeDirectDpop({
                    connectionId,
                    expectedEnvironmentId: lan.environmentId,
                    httpBaseUrl: lan.options.httpBaseUrl,
                    wsBaseUrl: "ws://192.168.1.90:3773",
                  }),
                );
                expect(Exit.isFailure(exit)).toBe(true);
                if (Exit.isFailure(exit)) {
                  const reason = exit.cause.reasons[0];
                  expect(reason?._tag === "Fail" && reason.error._tag).toBe(
                    "ConnectionBlockedError",
                  );
                  if (reason?._tag === "Fail" && reason.error._tag === "ConnectionBlockedError") {
                    expect(reason.error.failureCause).toBe(fault.expectedCause);
                    expect(reason.error.traceId).toBe(`trace-${fault.expectedCause}`);
                  }
                }
              }
              expect(
                state.host(lan).httpRequests.filter((r) => r.pathname === "/oauth/token").length,
              ).toBe(exchangesBefore);

              // Clock-jump 401 session_expired retries /oauth/token ONCE and succeeds!
              state.host(lan).setWebSocketTicketFault({
                status: 401,
                credentialFailureReason: "session_expired",
                once: true,
              });
              yield* state.auth().authorizeDirectDpop({
                connectionId,
                expectedEnvironmentId: lan.environmentId,
                httpBaseUrl: lan.options.httpBaseUrl,
                wsBaseUrl: "ws://192.168.1.90:3773",
              });
              expect(
                state.host(lan).httpRequests.filter((r) => r.pathname === "/oauth/token").length,
              ).toBe(exchangesBefore + 1);
            }),
        ),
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

      const story = Story.make({
        name: "relay-auth-coalescing-discovery-signout",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [relayBox, manualBox, discoveredBox],
      });

      return story(
        Story.Relay.linkHost(relayBox),
        Story.Client.registerBearer(manualBox),
        Story.Client.registerRelay(relayBox),
        Story.Client.awaitConnected(manualBox, { minGeneration: 1 }),
        Story.Client.awaitConnected(relayBox, { minGeneration: 1 }),
        // 1. Live WS stays healthy (generation=1, 0 socket closes) when HTTP DPoP token expires and refreshes (and when relay temporarily fails!).
        Story.do("expire cached relay DPoP token and refresh HTTP without churning WS", (state) =>
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            const cached = state.storage.dpopTokens.get(relayBox.environmentId)!;
            expect(cached).toBeDefined();
            state.storage.dpopTokens.set(
              relayBox.environmentId,
              new TokenStore.RemoteDpopAccessToken({
                ...cached,
                accessToken: "expired-relay-http-token",
                expiresAtEpochMs: now - 1_000,
              }),
            );
            const connectsBefore = state.relay.connectCalls.length;
            const socketsBefore = state.host(relayBox).sockets.length;
            const prepared = (yield* state.currentPrepared(relayBox.environmentId))!;
            const signer = yield* ManagedRelay.ManagedRelayDpopSigner.pipe(
              Effect.provide(state.runtimeContext()),
            );
            const sessionState = yield* fetchEnvironmentSessionState({
              prepared,
              signer: Option.some(signer),
              remoteAuthorization: Option.some(state.auth()),
            }).pipe(Effect.provide(state.runtimeContext()));
            expect(sessionState.authenticated).toBe(true);
            expect(state.relay.connectCalls.length).toBe(connectsBefore + 1);
            // Live socket untouched!
            expect(state.host(relayBox).sockets.length).toBe(socketsBefore);
            expect((yield* state.currentState(relayBox.environmentId))?.generation).toBe(1);
          }),
        ),
        // 2. 6-way single-flight coalescing + initiator interruption resilience + stale rejectedAccessToken guard!
        Story.do(
          "6 concurrent authorizeDpopHttp share 1 relay connect even if initiator interrupts",
          (state) =>
            Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis;
              const cached = state.storage.dpopTokens.get(relayBox.environmentId)!;
              state.storage.dpopTokens.set(
                relayBox.environmentId,
                new TokenStore.RemoteDpopAccessToken({
                  ...cached,
                  accessToken: "expired-for-coalesce",
                  expiresAtEpochMs: now - 1_000,
                }),
              );
              const gate = yield* Deferred.make<void>();
              state.relay.environments.get(relayBox.environmentId)!.connectFault = {
                kind: "gate",
                gate,
              };
              const connectsBefore = state.relay.connectCalls.length;
              const fibers = yield* Effect.forEach(Array.from({ length: 6 }), () =>
                state
                  .auth()
                  .authorizeDpopHttp({
                    expectedEnvironmentId: relayBox.environmentId,
                  })
                  .pipe(Effect.forkScoped),
              );
              yield* Effect.yieldNow;
              yield* Effect.yieldNow;
              // Interrupt initiator (fiber 0); remaining 5 waiters still receive the shared renewal!
              yield* Fiber.interrupt(fibers[0]!);
              yield* Deferred.succeed(gate, undefined);
              const results = yield* Effect.forEach(fibers.slice(1), Fiber.join);
              expect(results).toHaveLength(5);
              expect(new Set(results.map((r) => r.httpAuthorization.accessToken)).size).toBe(1);
              expect(state.relay.connectCalls.length).toBe(connectsBefore + 1);
              state.relay.environments.get(relayBox.environmentId)!.connectFault = null;

              // Stale rejectedAccessToken guard: rejecting an old token reuses the newer cached token without re-bootstrapping!
              const afterConnects = state.relay.connectCalls.length;
              const reused = yield* state.auth().authorizeDpopHttp({
                expectedEnvironmentId: relayBox.environmentId,
                rejectedAccessToken: "expired-for-coalesce",
              });
              expect(reused.httpAuthorization.accessToken).toBe(
                results[0]!.httpAuthorization.accessToken,
              );
              expect(state.relay.connectCalls.length).toBe(afterConnects);
            }),
        ),
        // 3. Logout mid-renewal fails with ConnectionBlockedError(authentication) and persists nothing.
        Story.do("logout mid-renewal blocks cleanly with 0 host fetches", (state) =>
          Effect.gen(function* () {
            state.storage.dpopTokens.delete(relayBox.environmentId);
            const gate = yield* Deferred.make<void>();
            state.relay.environments.get(relayBox.environmentId)!.connectFault = {
              kind: "gate",
              gate,
            };
            const hostReqsBefore = state.host(relayBox).httpRequests.length;
            const authFiber = yield* state
              .auth()
              .authorizeDpopHttp({
                expectedEnvironmentId: relayBox.environmentId,
              })
              .pipe(Effect.exit, Effect.forkScoped);
            yield* Effect.yieldNow;
            yield* Effect.yieldNow;
            state.platform.signOutCloud();
            yield* Deferred.succeed(gate, undefined);
            const exit = yield* Fiber.join(authFiber);
            expect(Exit.isFailure(exit)).toBe(true);
            if (Exit.isFailure(exit)) {
              const reason = exit.cause.reasons[0];
              expect(
                reason?._tag === "Fail" &&
                  reason.error._tag === "ConnectionBlockedError" &&
                  reason.error.reason === "authentication",
              ).toBe(true);
            }
            expect(state.host(relayBox).httpRequests.length).toBe(hostReqsBefore);
            expect(state.storage.dpopTokens.has(relayBox.environmentId)).toBe(false);
            state.relay.environments.get(relayBox.environmentId)!.connectFault = null;
          }),
        ),
        // 4. Sign-out cleanup removes relay-only environments while keeping manual bearer environments untouched!
        Story.Relay.signOut(),
        Story.expect("sign-out cleared relayBox but kept manualBox connected", (state) =>
          Effect.gen(function* () {
            const entries = yield* SubscriptionRef.get(state.registry().entries);
            expect(entries.has(relayBox.environmentId)).toBe(false);
            expect(entries.has(manualBox.environmentId)).toBe(true);
            expect((yield* state.currentState(manualBox.environmentId))?.phase).toBe("connected");
          }),
        ),
        // 5. Sign in as account-2 + discovery adoption: newly linked discoveredBox is auto-adopted and connects!
        // Advance past the 10s platform-primary head-start so adoptDiscoveredEnvironments activates cleanly.
        Story.advance("10 seconds"),
        Story.Relay.signIn("account-2"),
        Story.Relay.linkHost(discoveredBox, {
          status: "online",
          checkedAt: "2026-06-06T01:00:00.000Z",
        }),
        Story.Relay.refreshDiscovery(),
        Story.Client.awaitConnected(discoveredBox, { minGeneration: 1 }),
        // Explicit removal records removedEnvs so refreshDiscovery does NOT re-adopt it until sign-out!
        Story.Client.remove(discoveredBox),
        Story.Relay.refreshDiscovery(),
        Story.settle(12),
        Story.expect("removed discoveredBox is not re-adopted before sign-out", (state) =>
          Effect.gen(function* () {
            const entries = yield* SubscriptionRef.get(state.registry().entries);
            expect(entries.has(discoveredBox.environmentId)).toBe(false);
            expect(state.storage.removedEnvs.has(discoveredBox.environmentId)).toBe(true);
          }),
        ),
        // Sign out forgets removedEnvs; signing back in re-adopts discoveredBox cleanly!
        Story.Relay.signOut(),
        Story.expect("sign-out cleared removedEnvs tombstone", (state) => {
          expect(state.storage.removedEnvs.size).toBe(0);
        }),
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

      const story = Story.make({
        name: "dpop-deep-auth-invariants",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [box],
      });

      return story(
        Story.Relay.linkHost(box, { httpBaseUrl: "https://deep-relay.example.test" }),
        Story.Client.registerRelay(box),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),
        // 1. Direct DPoP over learned LAN endpoint reuses cached relay token with 0 relay calls,
        // AND refuses to leak token when LAN IP answers as someone-else!
        Story.do("direct DPoP over learned endpoint reuses token and pins identity", (state) =>
          Effect.gen(function* () {
            const connectsBefore = state.relay.connectCalls.length;
            const prepared = yield* state.auth().authorizeDpop({
              expectedEnvironmentId: box.environmentId,
              directEndpoint: {
                httpBaseUrl: "http://192.168.1.77:3773",
                wsBaseUrl: "ws://192.168.1.77:3773",
              },
            });
            expect(prepared.httpBaseUrl).toBe("http://192.168.1.77:3773");
            expect(state.relay.connectCalls.length).toBe(connectsBefore);

            // Impostor at LAN IP -> 0 ws-ticket calls, cached token preserved!
            const cachedBefore = state.storage.dpopTokens.get(box.environmentId)!.accessToken;
            state.host(box).endpointBehavior("http://192.168.1.77:3773").descriptorOverride = {
              ...state.host(box).descriptor,
              environmentId: EnvironmentId.make("someone-else"),
            };
            const ticketsBefore = state
              .host(box)
              .httpRequests.filter(
                (r) =>
                  r.url.startsWith("http://192.168.1.77:3773") &&
                  r.pathname === "/api/auth/websocket-ticket/rpc",
              ).length;
            const mismatchExit = yield* Effect.exit(
              state.auth().authorizeDpop({
                expectedEnvironmentId: box.environmentId,
                directEndpoint: {
                  httpBaseUrl: "http://192.168.1.77:3773",
                  wsBaseUrl: "ws://192.168.1.77:3773",
                },
              }),
            );
            expect(Exit.isFailure(mismatchExit)).toBe(true);
            expect(
              state
                .host(box)
                .httpRequests.filter(
                  (r) =>
                    r.url.startsWith("http://192.168.1.77:3773") &&
                    r.pathname === "/api/auth/websocket-ticket/rpc",
                ).length,
            ).toBe(ticketsBefore);
            expect(state.storage.dpopTokens.get(box.environmentId)?.accessToken).toBe(cachedBefore);
            state.host(box).endpointBehavior("http://192.168.1.77:3773").descriptorOverride = null;
          }),
        ),
        // 2. Cached relay token 401 eviction + 503 rotated tunnel refresh + wrong-envId relay guard.
        Story.do(
          "handles 401 eviction, 503 rotated tunnel refresh, and relay wrong-envId guard",
          (state) =>
            Effect.gen(function* () {
              const connectsBefore = state.relay.connectCalls.length;
              state.host(box).setWebSocketTicketFault({
                status: 401,
                credentialFailureReason: "session_expired",
                once: true,
              });
              yield* state.auth().authorizeDpop({ expectedEnvironmentId: box.environmentId });
              expect(state.relay.connectCalls.length).toBe(connectsBefore + 1);

              const before503 = state.relay.connectCalls.length;
              state.host(box).setWebSocketTicketFault({ status: 503, once: true });
              const linked = state.relay.environments.get(box.environmentId)!;
              linked.endpoint = {
                ...linked.endpoint,
                httpBaseUrl: "https://deep-relay-v2.example.test",
                wsBaseUrl: "wss://deep-relay-v2.example.test",
              };
              const refreshed = yield* state
                .auth()
                .authorizeDpop({ expectedEnvironmentId: box.environmentId });
              expect(refreshed.httpBaseUrl).toBe("https://deep-relay-v2.example.test");
              expect(state.relay.connectCalls.length).toBe(before503 + 1);

              state.storage.dpopTokens.delete(box.environmentId);
              const hostReqsBefore = state.host(box).httpRequests.length;
              linked.connectEnvironmentIdOverride = EnvironmentId.make("wrong-relay-env");
              const wrongExit = yield* Effect.exit(
                state.auth().authorizeDpop({ expectedEnvironmentId: box.environmentId }),
              );
              expect(Exit.isFailure(wrongExit)).toBe(true);
              if (Exit.isFailure(wrongExit)) {
                const r = wrongExit.cause.reasons[0];
                expect(
                  r?._tag === "Fail" &&
                    r.error._tag === "ConnectionBlockedError" &&
                    r.error.reason === "configuration",
                ).toBe(true);
              }
              expect(state.host(box).httpRequests.length).toBe(hostReqsBefore);
              linked.connectEnvironmentIdOverride = undefined;
            }),
        ),
        // 3. Failing HTTP DPoP refresh leaves live WS intact (gen 1); 6-way failed renewal shares 1 call
        // and evicts failed flight; session-pending is transient; account switch isolates cached tokens.
        Story.do(
          "preserves live WS on failed HTTP refresh, evicts failed single-flight, handles session-pending and account isolation",
          (state) =>
            Effect.gen(function* () {
              state.storage.dpopTokens.delete(box.environmentId);
              const socketsBefore = state.host(box).sockets.length;
              state.relay.environments.get(box.environmentId)!.connectFault = {
                kind: "unavailable",
                status: 503,
              };
              const prepared = (yield* state.currentPrepared(box.environmentId))!;
              const signer = yield* ManagedRelay.ManagedRelayDpopSigner.pipe(
                Effect.provide(state.runtimeContext()),
              );
              const failHttpExit = yield* Effect.exit(
                fetchEnvironmentSessionState({
                  prepared,
                  signer: Option.some(signer),
                  remoteAuthorization: Option.some(state.auth()),
                }).pipe(Effect.provide(state.runtimeContext())),
              );
              expect(Exit.isFailure(failHttpExit)).toBe(true);
              expect(state.host(box).sockets.length).toBe(socketsBefore);
              expect((yield* state.currentState(box.environmentId))?.generation).toBe(1);

              // 6 concurrent authorizeDpopHttp share 1 failed relay attempt AND evict the failed flight so retry succeeds.
              const connectsBeforeFailFlight = state.relay.connectCalls.length;
              const failedExits = yield* Effect.all(
                Array.from({ length: 6 }, () =>
                  state
                    .auth()
                    .authorizeDpopHttp({ expectedEnvironmentId: box.environmentId })
                    .pipe(Effect.exit),
                ),
                { concurrency: "unbounded" },
              );
              expect(failedExits.every(Exit.isFailure)).toBe(true);
              expect(state.relay.connectCalls.length).toBe(connectsBeforeFailFlight + 1);
              state.relay.environments.get(box.environmentId)!.connectFault = null;
              const recovered = yield* state
                .auth()
                .authorizeDpopHttp({ expectedEnvironmentId: box.environmentId });
              expect(recovered.httpAuthorization.accessToken).toBeTruthy();

              // CloudSession Option.none() -> transient session-pending (not blocked), recovers on sign-in!
              state.storage.dpopTokens.delete(box.environmentId);
              state.platform.setCloudPending();
              const pendingExit = yield* Effect.exit(
                state.auth().authorizeDpopHttp({ expectedEnvironmentId: box.environmentId }),
              );
              expect(Exit.isFailure(pendingExit)).toBe(true);
              if (Exit.isFailure(pendingExit)) {
                const r = pendingExit.cause.reasons[0];
                expect(
                  r?._tag === "Fail" &&
                    r.error._tag === "ConnectionTransientError" &&
                    r.error.reason === "session-pending",
                ).toBe(true);
              }
              state.platform.signInCloud("account-1");
              const acct1Token = (yield* state
                .auth()
                .authorizeDpopHttp({ expectedEnvironmentId: box.environmentId })).httpAuthorization
                .accessToken;

              // Switching account without wiping store must NOT reuse account-1's cached token!
              state.platform.signInCloud("account-2");
              const acct2Token = (yield* state
                .auth()
                .authorizeDpopHttp({ expectedEnvironmentId: box.environmentId })).httpAuthorization
                .accessToken;
              expect(acct2Token).not.toBe(acct1Token);
            }),
        ),
        // 4. Proactive DPoP renewal loops (renewDpopBeforeExpiry): relay 60s-before-expiry + 5s retry,
        // and direct DPoP retrying past expiry while authorizeDirectDpopHttp coalesces behind it!
        Story.do(
          "runs proactive renewDpopBeforeExpiry for relay (60s-before + 5s retry) and direct (past-expiry coalesce)",
          (state) =>
            Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis;
              const cached = state.storage.dpopTokens.get(box.environmentId)!;
              const relayExpiresAt = now + 120_000;
              state.storage.dpopTokens.set(
                box.environmentId,
                new TokenStore.RemoteDpopAccessToken({
                  ...cached,
                  expiresAtEpochMs: relayExpiresAt,
                }),
              );
              const connectsAtStart = state.relay.connectCalls.length;
              state.relay.environments.get(box.environmentId)!.connectFault = {
                kind: "unavailable",
                status: 503,
              };
              const relayRenewScope = yield* Scope.make();
              yield* state
                .auth()
                .renewDpopBeforeExpiry({
                  expectedEnvironmentId: box.environmentId,
                  expiresAtEpochMs: relayExpiresAt,
                })
                .pipe(Effect.forkIn(relayRenewScope));
              yield* Effect.yieldNow;
              yield* TestClock.adjust("59 seconds");
              expect(state.relay.connectCalls.length).toBe(connectsAtStart);
              yield* TestClock.adjust("1 second");
              expect(state.relay.connectCalls.length).toBe(connectsAtStart + 1);
              yield* Effect.yieldNow;
              yield* Effect.yieldNow;
              state.relay.environments.get(box.environmentId)!.connectFault = null;
              yield* TestClock.adjust("5 seconds");
              yield* Effect.yieldNow;
              expect(state.relay.connectCalls.length).toBe(connectsAtStart + 2);
              yield* Scope.close(relayRenewScope, Exit.void);

              // Direct DPoP proactive renewal continues retrying past expiry on network failure,
              // and updates stored credential once host recovers!
              const directId = `direct-renew:${box.environmentId}`;
              const t0 = yield* Clock.currentTimeMillis;
              const directExpiresAt = t0 + 90_000;
              state.storage.credentials.set(
                directId,
                new DpopConnectionCredential({
                  accessToken: "direct-expiring-token",
                  expiresAtEpochMs: directExpiresAt,
                }),
              );
              const tokenReqs = () =>
                state.host(box).httpRequests.filter((r) => r.pathname === "/oauth/token").length;
              const beforeDirect = tokenReqs();
              state.host(box).setTokenExchangeBehavior({ networkError: true });
              const directRenewScope = yield* Scope.make();
              yield* state
                .auth()
                .renewDpopBeforeExpiry({
                  expectedEnvironmentId: box.environmentId,
                  expiresAtEpochMs: directExpiresAt,
                  directConnection: {
                    connectionId: directId,
                    httpBaseUrl: box.options.httpBaseUrl,
                  },
                })
                .pipe(Effect.forkIn(directRenewScope));
              yield* Effect.yieldNow;
              yield* TestClock.adjust("30 seconds");
              const afterFirstDirect = tokenReqs();
              expect(afterFirstDirect).toBeGreaterThan(beforeDirect);
              yield* TestClock.adjust("70 seconds");
              expect(tokenReqs()).toBeGreaterThan(afterFirstDirect);
              state.host(box).setTokenExchangeBehavior(null);
              yield* TestClock.adjust("60 seconds");
              const renewed = state.storage.credentials.get(directId);
              expect(renewed?._tag).toBe("DpopConnectionCredential");
              if (renewed?._tag === "DpopConnectionCredential") {
                expect(renewed.accessToken).not.toBe("direct-expiring-token");
              }
              yield* Scope.close(directRenewScope, Exit.void);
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
