import { EnvironmentId } from "@t3tools/contracts";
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
import { DpopConnectionCredential } from "../src/connection/catalog.ts";
import * as ManagedRelay from "../src/relay/managedRelay.ts";
import { fetchEnvironmentSessionState } from "../src/state/session.ts";
import * as Story from "../testkit/story/Story.ts";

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
});
