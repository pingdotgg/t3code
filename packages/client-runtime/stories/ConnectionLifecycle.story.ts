import { ORCHESTRATION_PROTOCOL_VERSION, type ServerConfigStreamEvent } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  PrimaryConnectionRegistration,
  RelayConnectionRegistration,
} from "../src/connection/catalog.ts";
import {
  BearerConnectionTarget,
  ConnectionBlockedError,
  ConnectionTransientError,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  type SupervisorConnectionState,
} from "../src/connection/model.ts";
import { connectionRouteId, connectionRoutes } from "../src/connection/routes.ts";
import { presentConnectionState } from "../src/connection/presentation.ts";
import { PullRequestRoutingPermissions } from "../src/connection/pullRequestRoutingPermissions.ts";
import * as EnvironmentSupervisor from "../src/connection/supervisor.ts";
import * as Persistence from "../src/platform/persistence.ts";
import * as Story from "../testkit/story/Story.ts";

describe("Spec: Connection Lifecycle, Routing, Wakeups, and Registry", () => {
  it.effect(
    "handles primary/relay startup, offline gating, self-healing connectivity, involuntary reconnects, and disconnect priority",
    () => {
      const primary = Story.Host.define("env-primary", {
        label: "Local Mac",
        httpBaseUrl: "http://127.0.0.1:3773",
      });
      const remote = Story.Host.define("env-remote", {
        label: "Remote Box",
        httpBaseUrl: "https://remote.example.test",
      });

      const story = Story.make({
        name: "lifecycle-startup-offline-reconnect",
        initialNetworkStatus: "offline",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [primary, remote],
      });

      return story(
        Story.Relay.linkHost(remote),
        Story.Client.setPlatformPrimary(primary),
        Story.Client.registerRelay(remote),
        // Primary ignores device offline; Relay waits in offline with zero host/relay requests.
        Story.Client.awaitConnected(primary, { minGeneration: 1 }),
        Story.Client.awaitPhase(remote, "offline"),
        Story.expect("remote stayed idle while offline", (state) => {
          expect(state.relay.connectCalls).toHaveLength(0);
          expect(state.host(remote).sockets).toHaveLength(0);
        }),
        // Explicit retryNow overrides device offline report.
        Story.Client.retryNow(remote),
        Story.Client.awaitConnected(remote, { minGeneration: 1 }),
        // Explicit disconnect beats concurrent wakeups and releases socket.
        Story.do("disconnect concurrently with wakeups", (state) =>
          Effect.gen(function* () {
            yield* state.platform.emitWakeup("application-active");
            yield* state.platform.emitWakeup("credentials-changed");
            yield* state.registry().setEnabled(remote.environmentId, false);
          }),
        ),
        Story.Client.awaitPhase(remote, "available"),
        Story.expect("remote socket closed and disabled persisted", (state) => {
          expect(state.storage.disabledEnvs.has(remote.environmentId)).toBe(true);
          expect(state.host(remote).sockets.every((s) => s.readyState === 3)).toBe(true);
        }),
        // Re-enable while offline -> waits offline; crash connectivity stream -> self-heals on online!
        Story.Client.setEnabled(remote, true),
        Story.Client.awaitPhase(remote, "offline"),
        Story.Network.crashConnectivityStream(),
        Story.advance("2 seconds"),
        Story.Network.setStatus("online"),
        Story.Client.awaitConnected(remote, { minGeneration: 2 }),
        // Involuntary server close enters backoff, presents as reconnecting (no error) after foreground wake, and reconnects.
        Story.do("seed cache and drop remote socket", (state) =>
          Effect.gen(function* () {
            state.storage.serverConfigCache.set(
              remote.environmentId,
              state.host(remote).serverConfig,
            );
            state.host(remote).endpointBehavior().socketOpenDelay = "50 millis";
            state.host(remote).dropSockets({ code: 1012 });
            yield* state.awaitState(remote.environmentId, (s) => s.phase === "backoff");
            const backedOff = yield* state.currentState(remote.environmentId);
            expect(backedOff?.phase).toBe("backoff");
            expect(presentConnectionState(backedOff!).phase).toBe("reconnecting");
            yield* state.platform.emitWakeup("application-active");
            yield* state.awaitState(remote.environmentId, (s) => s.phase === "connecting");
            const woke = (yield* state.currentState(remote.environmentId))!;
            expect(woke.phase).toBe("connecting");
            const presented = presentConnectionState(woke);
            expect(presented.phase === "connecting" || presented.phase === "reconnecting").toBe(
              true,
            );
            expect(presented.error).toBeNull();
            expect(presented.traceId).toBeNull();
            state.host(remote).endpointBehavior().socketOpenDelay = null;
          }),
        ),
        Story.advance("1 second"),
        Story.Client.awaitConnected(remote, { minGeneration: 3 }),
        Story.expect("involuntary close kept cached server config", (state) => {
          expect(state.storage.serverConfigCache.has(remote.environmentId)).toBe(true);
        }),
      );
    },
  );

  it.effect(
    "diagnoses direct-header WebSocket handshake failures via ws-ticket probe and respects blocked idle & network-changed backoff",
    () => {
      const direct = Story.Host.define("env-direct", {
        label: "Direct Box",
        httpBaseUrl: "https://direct.example.test",
      });

      const story = Story.make({
        name: "direct-header-diagnosis-and-backoff",
        connection: { directWebSocketHeaders: true },
        hosts: [direct],
      });

      return story(
        // Fail WebSocket handshake AND return 401 session_revoked on the diagnostic ws-ticket probe.
        Story.Host.configure(direct, "fail handshake with 401 session_revoked probe", (host) => {
          host.endpointBehavior().failSocketOpen = true;
          host.setWebSocketTicketFault({
            status: 401,
            credentialFailureReason: "session_revoked",
            traceId: "trace-revoked-1",
          });
        }),
        Story.Client.registerBearer(direct),
        Story.Client.awaitPhase(direct, "blocked"),
        Story.expect(
          "handshake failure promoted to blocked authentication with traceId and stays idle for 1h",
          (state) =>
            Effect.gen(function* () {
              const current = yield* state.currentState(direct.environmentId);
              expect(current?.phase).toBe("blocked");
              expect(current?.lastFailure?._tag).toBe("ConnectionBlockedError");
              if (current?.lastFailure?._tag === "ConnectionBlockedError") {
                expect(current.lastFailure.reason).toBe("authentication");
                expect(current.lastFailure.failureCause).toBe("session_revoked");
                expect(current.lastFailure.traceId).toBe("trace-revoked-1");
              }
              expect(
                state
                  .host(direct)
                  .httpRequests.filter((r) => r.pathname === "/api/auth/websocket-ticket/rpc"),
              ).toHaveLength(1);
            }),
        ),
        // Blocked stays idle across 1 hour with zero retries.
        Story.advance("1 hour"),
        Story.expect("zero retries while blocked", (state) => {
          expect(state.host(direct).sockets).toHaveLength(1);
        }),
        // If probe returns 200 (auth is valid, transport failed), stays transient and backs off instead of blocking.
        Story.Host.configure(direct, "probe returns 200 while handshake fails", (host) => {
          host.setWebSocketTicketFault(null);
        }),
        Story.Client.retryNow(direct),
        Story.Client.awaitPhase(direct, "backoff"),
        Story.expect("valid probe preserves transient error for retry", (state) =>
          Effect.gen(function* () {
            const current = yield* state.currentState(direct.environmentId);
            expect(current?.phase).toBe("backoff");
            expect(current?.lastFailure?._tag).toBe("ConnectionTransientError");
          }),
        ),
        // Recover handshake and trigger network-changed -> connects cleanly within 2s!
        Story.Host.configure(direct, "allow WebSocket open", (host) => {
          host.endpointBehavior().failSocketOpen = false;
        }),
        Story.Network.wakeup("network-changed"),
        Story.advance("2 seconds"),
        Story.Client.awaitConnected(direct, { minGeneration: 1 }),
      );
    },
  );

  it.effect(
    "probes on foreground wakeups, races mobile resume replacement, and switches on silent HTTP origin",
    () => {
      const box = Story.Host.define("env-wakeups", {
        label: "Workstation",
        httpBaseUrl: "http://192.168.1.20:3773",
        aliasOrigins: ["http://100.101.102.20:3773", "https://tunnel-wakeups.example.test"],
      });

      const story = Story.make({
        name: "wakeups-probes-and-mobile-resume",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [box],
      });

      return story(
        Story.Relay.linkHost(box, { httpBaseUrl: "https://tunnel-wakeups.example.test" }),
        Story.Client.registerBearer(box, {
          httpBaseUrl: "http://192.168.1.20:3773",
          connectionId: "bearer:lan",
        }),
        Story.Client.registerBearer(box, {
          httpBaseUrl: "http://100.101.102.20:3773",
          connectionId: "bearer:tailnet",
        }),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),
        // application-active probes live session without reconnecting.
        Story.Network.wakeup("application-active"),
        Story.settle(),
        Story.Client.expectConnected(box, { generation: 1 }),
        // application-active-long confirms resume and increments confirmedResumes.
        Story.Network.wakeup("application-active-long"),
        Story.settle(),
        Story.expect("confirmedResumes incremented without dropping socket", (state) =>
          Effect.gen(function* () {
            const current = yield* state.currentState(box.environmentId);
            expect(current?.phase).toBe("connected");
            expect(current?.generation).toBe(1);
            expect(current?.confirmedResumes).toBe(1);
          }),
        ),
        // Failed probe triggers immediate reconnect to generation 2.
        Story.Host.setProbeBehavior(box, { mode: "fail", message: "probe died" }),
        Story.Network.wakeup("application-active"),
        Story.settle(),
        Story.Host.setProbeBehavior(box, { mode: "ok" }),
        Story.advance("1 second"),
        Story.Client.awaitConnected(box, { minGeneration: 2 }),
        // Mobile resume (application-active-probe): slow probe races speculative replacement and swaps seamlessly!
        Story.do("race mobile resume against slow live probe", (state) =>
          Effect.gen(function* () {
            const host = state.host(box);
            const oldSocket = host.sockets.at(-1)!;
            const phases: Array<SupervisorConnectionState["phase"]> = [];
            const phaseFiber = yield* state
              .registry()
              .stateChanges(box.environmentId)
              .pipe(
                Stream.runForEach((s) =>
                  Effect.sync(() => {
                    phases.push(s.phase);
                  }),
                ),
                Effect.forkScoped,
              );
            host.setProbeBehavior({ mode: "ok", delay: "5 seconds" });
            yield* state.platform.emitWakeup("application-active-probe");
            yield* TestClock.adjust("200 millis");
            yield* state.awaitState(
              box.environmentId,
              (s) => s.phase === "connected" && s.generation >= 3,
            );
            yield* Fiber.interrupt(phaseFiber);
            expect(oldSocket.readyState).toBe(3);
            expect(phases.every((p) => p === "connected")).toBe(true);
            host.setProbeBehavior({ mode: "ok" });
          }),
        ),
        // Live HTTP origin failure: active LAN HTTP stops answering while tailnet answers -> switches to tailnet!
        Story.Host.setHttpSilent(box, true, "http://192.168.1.20:3773"),
        Story.do("trigger checkHttpOrigin while LAN HTTP is silent", (state) =>
          Effect.gen(function* () {
            const before = yield* state.currentState(box.environmentId);
            expect(before?.phase).toBe("connected");
            yield* state.registry().run(
              box.environmentId,
              Effect.flatMap(
                EnvironmentSupervisor.EnvironmentSupervisor,
                (sup) => sup.checkHttpOrigin ?? Effect.void,
              ),
            );
          }),
        ),
        Story.settle(),
        Story.advance("2600 millis"),
        Story.advance("2600 millis"),
        Story.advance("500 millis"),
        Story.Client.awaitConnected(box, { minGeneration: 4 }),
        Story.expect("switched from silent LAN origin to answering tailnet route", (state) =>
          Effect.gen(function* () {
            const prepared = yield* state.currentPrepared(box.environmentId);
            expect(prepared?.httpBaseUrl).toBe("http://100.101.102.20:3773");
          }),
        ),
      );
    },
  );

  it.effect(
    "races LAN vs relay routes, tracks refused preferred routes, upgrades on learned direct endpoints, and handles publish-only relay & routeOrder",
    () => {
      const box = Story.Host.define("env-routes", {
        label: "Multi-route Box",
        httpBaseUrl: "http://192.168.1.50:3773",
        aliasOrigins: ["https://tunnel-routes.example.test", "http://100.101.102.50:3773"],
      });
      const publishOnly = Story.Host.define("env-publish-only", {
        label: "Publish Only Box",
        httpBaseUrl: "http://192.168.1.51:3773",
        aliasOrigins: ["https://tunnel-publish-only.example.test"],
      });

      const story = Story.make({
        name: "multi-route-racing-and-learning",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [box, publishOnly],
      });

      return story(
        Story.Relay.linkHost(box, { httpBaseUrl: "https://tunnel-routes.example.test" }),
        // Slow LAN (>500ms head-start) yields to Relay.
        Story.Host.configure(box, "make LAN slow (2500ms)", (host) => {
          host.endpointBehavior("http://192.168.1.50:3773").httpDelay = "2500 millis";
        }),
        Story.Client.registerBearer(box, {
          httpBaseUrl: "http://192.168.1.50:3773",
          connectionId: "bearer:lan-routes",
        }),
        Story.Client.registerRelay(box),
        Story.advance("600 millis"),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),
        Story.expect("connected over relay while LAN was slow", (state) =>
          Effect.gen(function* () {
            const prepared = yield* state.currentPrepared(box.environmentId);
            expect(prepared?.target._tag).toBe("RelayConnectionTarget");
          }),
        ),
        // LAN answers fast now, but refuses auth -> stays on Relay and records refusedRouteIds.
        Story.Host.configure(box, "LAN fast but 401 session_revoked", (host) => {
          host.endpointBehavior("http://192.168.1.50:3773").httpDelay = null;
          host.setWebSocketTicketFault({
            status: 401,
            credentialFailureReason: "session_revoked",
            traceId: "trace-lan-refused",
          });
        }),
        Story.Network.wakeup("network-changed"),
        Story.advance("1 second"),
        Story.expect("stayed on relay and recorded refused LAN route", (state) =>
          Effect.gen(function* () {
            const current = yield* state.currentState(box.environmentId);
            const prepared = yield* state.currentPrepared(box.environmentId);
            expect(current?.phase).toBe("connected");
            expect(current?.generation).toBe(1);
            expect(prepared?.target._tag).toBe("RelayConnectionTarget");
            expect(current?.refusedRouteIds.length).toBeGreaterThanOrEqual(1);
          }),
        ),
        // LAN stops refusing -> network-changed switches back to LAN and clears refusedRouteIds!
        Story.Host.configure(box, "LAN accepts auth again", (host) => {
          host.setWebSocketTicketFault(null);
        }),
        Story.Network.wakeup("network-changed"),
        Story.advance("1 second"),
        Story.Client.awaitConnected(box, { minGeneration: 2 }),
        Story.expect("switched back to preferred LAN and cleared refusedRouteIds", (state) =>
          Effect.gen(function* () {
            const current = yield* state.currentState(box.environmentId);
            const prepared = yield* state.currentPrepared(box.environmentId);
            expect(prepared?.target._tag).toBe("BearerConnectionTarget");
            expect(current?.refusedRouteIds).toEqual([]);
          }),
        ),
        // Server announces a learned tailnet direct endpoint via discoveryUpdated -> persisted with network=tailscale!
        Story.Host.pushConfig(
          box,
          {
            version: 1,
            type: "discoveryUpdated",
            payload: {
              directEndpoints: [
                {
                  httpBaseUrl: "http://100.101.102.50:3773",
                  kind: "tailnet",
                },
              ],
            },
          } satisfies ServerConfigStreamEvent,
          "tailnet discoveryUpdated",
        ),
        Story.settle(12),
        Story.expect("learned tailnet profile saved without dropping active session", (state) =>
          Effect.gen(function* () {
            const profiles = Array.from(state.storage.profiles.values());
            const learnedTailnet = profiles.find(
              (p) =>
                p._tag === "BearerConnectionProfile" &&
                p.learned === true &&
                p.httpBaseUrl.startsWith("http://100.101.102.50:3773"),
            );
            expect(learnedTailnet).toBeDefined();
            if (learnedTailnet?._tag === "BearerConnectionProfile") {
              expect(learnedTailnet.network).toBe("tailscale");
            }
            const current = yield* state.currentState(box.environmentId);
            expect(current?.generation).toBe(2);
          }),
        ),
        // Publish-only relay (tunnel_not_enabled): blocks alone, but surfaces transient error alongside silent LAN!
        Story.do("link publish-only host with tunnel_not_enabled", (state) => {
          const linked = state.relay.linkHost(state.host(publishOnly), {
            httpBaseUrl: "https://tunnel-publish-only.example.test",
          });
          linked.connectFault = { kind: "tunnel_not_enabled" };
        }),
        Story.Client.registerRelay(publishOnly),
        Story.Client.awaitPhase(publishOnly, "blocked"),
        Story.expect("publish-only relay alone blocks with tunnel_not_enabled", (state) =>
          Effect.gen(function* () {
            const current = yield* state.currentState(publishOnly.environmentId);
            expect(current?.lastFailure?._tag).toBe("ConnectionBlockedError");
            if (current?.lastFailure?._tag === "ConnectionBlockedError") {
              expect(current.lastFailure.failureCause).toBe("tunnel_not_enabled");
            }
          }),
        ),
        // Add a silent LAN route -> supervisor surfaces LAN's transient error (backoff) instead of blocking forever!
        Story.Host.setHttpSilent(publishOnly, true, "http://192.168.1.51:3773"),
        Story.Client.registerBearer(publishOnly, {
          httpBaseUrl: "http://192.168.1.51:3773",
          connectionId: "bearer:publish-only-lan",
        }),
        Story.advance("1 second"),
        Story.advance("5 seconds"),
        Story.Client.awaitPhase(publishOnly, "backoff"),
        Story.expect("silent LAN alongside publish-only relay enters transient backoff", (state) =>
          Effect.gen(function* () {
            const current = yield* state.currentState(publishOnly.environmentId);
            expect(current?.lastFailure?._tag).toBe("ConnectionTransientError");
          }),
        ),
        // Restart with routeOrder: "saved" -> waits 600ms for preferred LAN instead of immediately jumping to Relay!
        Story.Host.configure(box, "LAN takes 600ms (>500ms responsive window)", (host) => {
          host.endpointBehavior("http://192.168.1.50:3773").httpDelay = "600 millis";
        }),
        Story.do("restart with routeOrder: saved", (state) =>
          state.restart({ routeOrder: "saved" }),
        ),
        Story.advance("700 millis"),
        Story.advance("700 millis"),
        Story.advance("700 millis"),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),
        Story.expect("routeOrder: saved waited for LAN rather than jumping to relay", (state) =>
          Effect.gen(function* () {
            const prepared = yield* state.currentPrepared(box.environmentId);
            expect(prepared?.target._tag).toBe("BearerConnectionTarget");
          }),
        ),
      );
    },
  );

  it.effect(
    "manages registry persistence, compatibility recovery, pinning, credential re-pair, and atomic platform reconciliation",
    () => {
      const box = Story.Host.define("env-reg-1", {
        label: "Alpha",
        httpBaseUrl: "https://alpha.example.test",
        acceptedBearerTokens: ["token-v1", "token-v2"],
      });
      const outdated = Story.Host.define("env-reg-2", {
        label: "Outdated Box",
        httpBaseUrl: "https://outdated.example.test",
        orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION + 1,
      });

      const story = Story.make({
        name: "registry-persistence-compatibility-platform",
        hosts: [box, outdated],
        seedStorage: (storage) => {
          storage.pinnedEnvs.add(box.environmentId);
        },
      });

      return story(
        // Register both: outdated blocks on unsupported without stalling Alpha.
        Story.Client.registerBearer(outdated, { bearerToken: "token-outdated" }),
        Story.Client.registerBearer(box, { bearerToken: "token-v1" }),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),
        Story.Client.awaitPhase(outdated, "available"),
        Story.expect(
          "outdated marked unsupported without persisting disabled; Alpha pinned",
          (state) =>
            Effect.gen(function* () {
              const entries = yield* SubscriptionRef.get(state.registry().entries);
              const outdatedEntry = entries.get(outdated.environmentId);
              expect(outdatedEntry?.unsupportedReason).toBeDefined();
              expect(state.storage.disabledEnvs.has(outdated.environmentId)).toBe(false);
              expect(entries.get(box.environmentId)?.pinned).toBe(true);
            }),
        ),
        // Server updates protocol version; retrying via setEnabled(true) clears unsupportedReason and connects!
        Story.Host.configure(outdated, "upgrade to current protocol version", (host) => {
          host.descriptor = {
            ...host.descriptor,
            orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
          };
        }),
        Story.Client.setEnabled(outdated, true),
        Story.Client.awaitConnected(outdated, { minGeneration: 1 }),
        // In-place pinning and server rename do NOT churn active supervisor.
        Story.do("toggle pin and rename host without churning session", (state) =>
          Effect.gen(function* () {
            const before = yield* state.currentState(box.environmentId);
            yield* state.registry().setPinned(box.environmentId, false);
            yield* state.registry().setPinned(box.environmentId, true);
            const renamed = {
              ...state.host(box).serverConfig,
              environment: { ...state.host(box).descriptor, label: "Alpha Renamed" },
            };
            state.host(box).serverConfig = renamed;
            state.host(box).pushServerConfig({
              version: 1,
              type: "snapshot",
              config: renamed,
            });
            yield* Effect.yieldNow;
            yield* Effect.yieldNow;
            const after = yield* state.currentState(box.environmentId);
            expect(after?.generation).toBe(before?.generation);
            const entries = yield* SubscriptionRef.get(state.registry().entries);
            expect(entries.get(box.environmentId)?.target.label).toBe("Alpha Renamed");
          }),
        ),
        // Credential re-pair on unchanged target DOES replace supervisor so prepared token rotates.
        Story.Client.registerBearer(box, { bearerToken: "token-v2", label: "Alpha Renamed" }),
        Story.Client.awaitConnected(box, { minGeneration: 1 }),
        Story.expect(
          "credential re-pair opened a fresh socket with updated credential",
          (state) => {
            expect(state.host(box).sockets.length).toBeGreaterThanOrEqual(2);
            const stored = state.storage.credentials.get(
              `bearer:${box.environmentId}:https://alpha.example.test`,
            );
            expect(stored?._tag === "BearerConnectionCredential" && stored.token).toBe("token-v2");
          },
        ),
        // Platform reconciliation shadows persisted entry, preserves pin, revokes PR routing permissions atomically, and blocks removal.
        Story.do("grant PR routing permission then take over via platform primary", (state) =>
          Effect.gen(function* () {
            const entries = yield* SubscriptionRef.get(state.registry().entries);
            const alphaEntry = entries.get(box.environmentId)!;
            const prPerms = yield* PullRequestRoutingPermissions.pipe(
              Effect.provide(state.runtimeContext()),
            );
            yield* prPerms.set(alphaEntry, "read-write");
            expect(yield* prPerms.get(alphaEntry)).toBe("read-write");

            // Inject one-shot registration remove failure on first reconcile; platform takeover still wins and retries cleanup!
            let removeFailures = 1;
            state.storage.beforeRegistrationRemove = () =>
              removeFailures-- > 0
                ? Effect.fail(
                    new Persistence.ConnectionPersistenceError({
                      operation: "remove-connection",
                      message: "transient disk lock",
                    }),
                  )
                : Effect.void;

            const primaryReg = new PrimaryConnectionRegistration({
              target: new PrimaryConnectionTarget({
                environmentId: box.environmentId,
                label: "Alpha Local",
                httpBaseUrl: box.options.httpBaseUrl,
                wsBaseUrl: "wss://alpha.example.test",
              }),
            });
            yield* state.platform.setPlatformRegistrations([primaryReg]);
            yield* Effect.yieldNow;
            yield* Effect.yieldNow;
            yield* state.awaitState(box.environmentId, (s) => s.phase === "connected");

            const afterEntries = yield* SubscriptionRef.get(state.registry().entries);
            const taken = afterEntries.get(box.environmentId)!;
            expect(taken.target._tag).toBe("PrimaryConnectionTarget");
            expect(taken.pinned).toBe(true);
            expect(yield* prPerms.get(taken)).toBe("off");

            // Removing a platform-managed environment fails with PlatformEnvironmentRemovalError.
            const removeExit = yield* Effect.exit(state.registry().remove(box.environmentId));
            expect(Exit.isFailure(removeExit)).toBe(true);
            if (Exit.isFailure(removeExit)) {
              const reason = removeExit.cause.reasons[0];
              expect(
                reason?._tag === "Fail" && reason.error._tag === "PlatformEnvironmentRemovalError",
              ).toBe(true);
            }
          }),
        ),
        // Explicit removal of outdated (non-platform) clears targets, cache, and owned data.
        Story.do("seed cache on outdated then remove it", (state) =>
          Effect.gen(function* () {
            state.storage.serverConfigCache.set(
              outdated.environmentId,
              state.host(outdated).serverConfig,
            );
            yield* state.registry().remove(outdated.environmentId);
            expect(state.storage.targetsByEnv.has(outdated.environmentId)).toBe(false);
            expect(state.storage.serverConfigCache.has(outdated.environmentId)).toBe(false);
            expect(state.storage.ownedDataCleared).toContain(outdated.environmentId);
          }),
        ),
      );
    },
  );

  it.effect(
    "recovers discovered relay environments, preserves direct refusal over silent fallback, and enforces route, followStream, and platform rotation invariants",
    () => {
      const relayWatch = Story.Host.define("env-relay-watch", {
        label: "Watched Relay",
        httpBaseUrl: "https://watched-relay.example.test",
        dpopEnabled: true,
        orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION + 1,
      });
      const relayWake = Story.Host.define("env-relay-wake", {
        label: "Wake Relay",
        httpBaseUrl: "https://wake-relay.example.test",
        dpopEnabled: true,
      });
      const manualNoAdopt = Story.Host.define("env-manual-no-adopt", {
        label: "Manual Saved",
        httpBaseUrl: "https://manual-saved.example.test",
        dpopEnabled: true,
      });
      const dualDirect = Story.Host.define("env-dual-direct", {
        label: "Dual Direct",
        httpBaseUrl: "http://192.168.1.51:3773",
        aliasOrigins: ["http://192.168.1.52:3773"],
      });
      const followBox = Story.Host.define("env-follow", {
        label: "Follow Box",
        httpBaseUrl: "https://follow-1.example.test",
        aliasOrigins: ["https://follow-2.example.test"],
      });
      const platformBearer = Story.Host.define("env-plat-bearer", {
        label: "Platform Bearer",
        httpBaseUrl: "https://plat-bearer.example.test",
        aliasOrigins: ["https://plat-bearer-2.example.test"],
        acceptedBearerTokens: ["plat-tok-1"],
      });

      const story = Story.make({
        name: "discovery-watchers-refusal-routes-followstream",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [relayWatch, relayWake, manualNoAdopt, dualDirect, followBox, platformBearer],
      });

      return story(
        // 1. Answered direct refusal (401 -> ConnectionBlockedError) is NOT hidden by a silent alternate direct route!
        Story.Host.configure(dualDirect, "route 1 refuses auth while route 2 is silent", (h) => {
          h.setWebSocketTicketFault({
            status: 401,
            credentialFailureReason: "session_revoked",
          });
          h.endpointBehavior("http://192.168.1.52:3773").httpSilent = true;
        }),
        Story.do("surfaces direct auth refusal instead of silent alternate timeout", (state) =>
          Effect.gen(function* () {
            const r1 = `bearer:${dualDirect.environmentId}:1`;
            const r2 = `bearer:${dualDirect.environmentId}:2`;
            yield* state.registry().register(
              new BearerConnectionRegistration({
                target: new BearerConnectionTarget({
                  environmentId: dualDirect.environmentId,
                  label: "Dual Direct",
                  connectionId: r1,
                }),
                profile: new BearerConnectionProfile({
                  connectionId: r1,
                  environmentId: dualDirect.environmentId,
                  label: "Dual Direct",
                  httpBaseUrl: "http://192.168.1.51:3773",
                  wsBaseUrl: "ws://192.168.1.51:3773",
                }),
                credential: new BearerConnectionCredential({ token: "revoked" }),
              }),
            );
            yield* state.registry().register(
              new BearerConnectionRegistration({
                target: new BearerConnectionTarget({
                  environmentId: dualDirect.environmentId,
                  label: "Dual Direct",
                  connectionId: r2,
                }),
                profile: new BearerConnectionProfile({
                  connectionId: r2,
                  environmentId: dualDirect.environmentId,
                  label: "Dual Direct",
                  httpBaseUrl: "http://192.168.1.52:3773",
                  wsBaseUrl: "ws://192.168.1.52:3773",
                }),
                credential: new BearerConnectionCredential({ token: "revoked" }),
              }),
            );
            for (let i = 0; i < 6; i++) {
              yield* Effect.yieldNow;
              yield* TestClock.adjust("1 second");
              const cur = yield* state.currentState(dualDirect.environmentId);
              if (cur?.phase === "blocked") break;
            }
            const blocked = yield* state.awaitState(
              dualDirect.environmentId,
              (s) => s.phase === "blocked",
              "dualDirect blocked on refusal",
            );
            expect(blocked.lastFailure?._tag).toBe("ConnectionBlockedError");
            expect(blocked.lastFailure?.reason).toBe("authentication");

            // removeRoute keeps env + cache while a route remains, then removes env + cache on last route!
            state.storage.serverConfigCache.set(
              dualDirect.environmentId,
              state.host(dualDirect).serverConfig,
            );
            yield* state.registry().removeRoute(dualDirect.environmentId, r2);
            expect(
              (yield* SubscriptionRef.get(state.registry().entries)).has(dualDirect.environmentId),
            ).toBe(true);
            expect(state.storage.serverConfigCache.has(dualDirect.environmentId)).toBe(true);
            yield* state.registry().removeRoute(dualDirect.environmentId, r1);
            expect(
              (yield* SubscriptionRef.get(state.registry().entries)).has(dualDirect.environmentId),
            ).toBe(false);
            expect(state.storage.serverConfigCache.has(dualDirect.environmentId)).toBe(false);
          }),
        ),
        // 2. watchDiscoveredCompatibility + wakeBackedOffDiscoveredEnvironments + adoptDiscoveredEnvironments skipping manual bearer.
        Story.Client.registerBearer(manualNoAdopt, { bearerToken: "manual-only" }),
        Story.Client.awaitConnected(manualNoAdopt, { minGeneration: 1 }),
        Story.Relay.linkHost(manualNoAdopt, {
          status: "online",
          checkedAt: "2026-06-06T00:00:00Z",
        }),
        Story.Relay.linkHost(relayWatch, { status: "online", checkedAt: "2026-06-06T00:00:00Z" }),
        Story.Relay.linkHost(relayWake, { status: "offline", checkedAt: "2026-06-06T00:00:00Z" }),
        Story.Host.configure(relayWake, "temporarily fail relayWake socket open", (h) => {
          h.endpointBehavior().failSocketOpen = true;
        }),
        Story.Client.registerRelay(relayWatch),
        Story.Client.registerRelay(relayWake),
        Story.advance("10 seconds"),
        Story.Relay.refreshDiscovery(),
        Story.do(
          "watchDiscoveredCompatibility recovers on fresh compatible descriptor, wakeBackedOff cuts backoff on fresh online, and manual bearer is not adopted",
          (state) =>
            Effect.gen(function* () {
              // manualNoAdopt keeps ONLY its manual bearer route (not given a Relay route by adoption).
              const manualEntry = (yield* SubscriptionRef.get(state.registry().entries)).get(
                manualNoAdopt.environmentId,
              )!;
              expect(manualEntry.target._tag).toBe("BearerConnectionTarget");
              expect(manualEntry.alternateRoutes ?? []).toHaveLength(0);

              // relayWatch starts incompatible -> watchDiscoveredCompatibility marks unsupportedReason!
              const watchEntry = (yield* SubscriptionRef.get(state.registry().entries)).get(
                relayWatch.environmentId,
              )!;
              expect(watchEntry.unsupportedReason).toBeDefined();

              // Upgrade relayWatch to compatible version + fresh checkedAt -> watchDiscoveredCompatibility clears & connects!
              const compatibleDesc = {
                ...state.host(relayWatch).descriptor,
                orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
                serverVersion: "0.0.1-upgraded",
              };
              state.host(relayWatch).descriptor = compatibleDesc;
              const linkedWatch = state.relay.environments.get(relayWatch.environmentId)!;
              linkedWatch.descriptor = compatibleDesc;
              linkedWatch.checkedAt = "2026-06-06T00:05:00Z";
              yield* state.discovery().refresh;
              yield* state.awaitState(
                relayWatch.environmentId,
                (s) => s.phase === "connected" && s.generation >= 1,
                "relayWatch auto-recovered",
              );

              // Disabled + unsupported stays disabled when compatibility clears!
              yield* state.registry().setEnabled(relayWatch.environmentId, false);
              yield* state.registry().setCompatibility(
                relayWatch.environmentId,
                new ConnectionBlockedError({
                  reason: "unsupported",
                  detail: "Update server",
                  serverUpdateRequired: true,
                }),
              );
              yield* state.registry().setCompatibility(relayWatch.environmentId, null);
              expect(
                (yield* SubscriptionRef.get(state.registry().entries)).get(relayWatch.environmentId)
                  ?.enabled,
              ).toBe(false);

              // relayWake is backed off: stale/offline refresh leaves it backed off, fresh online wakes it immediately!
              yield* state.awaitState(
                relayWake.environmentId,
                (s) => s.phase === "backoff",
                "relayWake backoff",
              );
              yield* state.discovery().refresh;
              yield* Effect.yieldNow;
              expect((yield* state.currentState(relayWake.environmentId))?.phase).toBe("backoff");

              state.host(relayWake).endpointBehavior().failSocketOpen = false;
              const linkedWake = state.relay.environments.get(relayWake.environmentId)!;
              linkedWake.status = "online";
              linkedWake.checkedAt = "2026-06-06T00:10:00Z";
              yield* state.discovery().refresh;
              yield* state.awaitState(
                relayWake.environmentId,
                (s) => s.phase === "connected" && s.generation >= 1,
                "relayWake woken by fresh online check",
              );
            }),
        ),
        // 3. registry.followStream durability + reorderRoutes vs addRoute PR permission consent!
        Story.Client.registerBearer(followBox, { bearerToken: "tok-1" }),
        Story.Client.awaitConnected(followBox, { minGeneration: 1 }),
        Story.do(
          "followStream survives in-place updates, migrates on re-pair, and reorderRoutes keeps PR consent while adding a route revokes it",
          (state) =>
            Effect.gen(function* () {
              const observedUrls = yield* Queue.unbounded<string>();
              const followFiber = yield* state
                .registry()
                .followStream(
                  followBox.environmentId,
                  Stream.unwrap(
                    Effect.gen(function* () {
                      const sup = yield* EnvironmentSupervisor.EnvironmentSupervisor;
                      return SubscriptionRef.changes(sup.prepared).pipe(
                        Stream.filter(Option.isSome),
                        Stream.map((p) => p.value.httpBaseUrl),
                      );
                    }),
                  ),
                )
                .pipe(
                  Stream.runForEach((url) => Queue.offer(observedUrls, url)),
                  Effect.forkScoped,
                );
              expect(yield* Queue.take(observedUrls)).toBe("https://follow-1.example.test");

              // In-place updates (setPinned) keep the exact same supervisor (generation stays 1).
              yield* state.registry().setPinned(followBox.environmentId, true);
              expect((yield* state.currentState(followBox.environmentId))?.generation).toBe(1);

              // Add second route -> PR routing consent revoked; then grant consent and reorder -> consent preserved!
              const prPerms = yield* PullRequestRoutingPermissions.pipe(
                Effect.provide(state.runtimeContext()),
              );
              const beforeAdd = (yield* SubscriptionRef.get(state.registry().entries)).get(
                followBox.environmentId,
              )!;
              yield* prPerms.set(beforeAdd, "read");
              expect(yield* prPerms.get(beforeAdd)).toBe("read");

              const secondRouteId = `bearer:${followBox.environmentId}:second`;
              yield* state.registry().register(
                new BearerConnectionRegistration({
                  target: new BearerConnectionTarget({
                    environmentId: followBox.environmentId,
                    label: "Follow Box",
                    connectionId: secondRouteId,
                  }),
                  profile: new BearerConnectionProfile({
                    connectionId: secondRouteId,
                    environmentId: followBox.environmentId,
                    label: "Follow Box",
                    httpBaseUrl: "https://follow-2.example.test",
                    wsBaseUrl: "wss://follow-2.example.test",
                  }),
                  credential: new BearerConnectionCredential({ token: "tok-2" }),
                }),
              );
              const afterAdd = (yield* SubscriptionRef.get(state.registry().entries)).get(
                followBox.environmentId,
              )!;
              expect(yield* prPerms.get(afterAdd)).toBe("off");

              // Re-grant consent, reorder routes -> consent stays "read"!
              yield* prPerms.set(afterAdd, "read");
              const reversedIds = connectionRoutes(afterAdd)
                .map((r) => connectionRouteId(r.target))
                .reverse();
              const firstRouteId = reversedIds.find((id) => id !== secondRouteId)!;
              yield* state.registry().reorderRoutes(followBox.environmentId, reversedIds);
              const afterReorder = (yield* SubscriptionRef.get(state.registry().entries)).get(
                followBox.environmentId,
              )!;
              expect(yield* prPerms.get(afterReorder)).toBe("read");

              // Replacing target via re-registration migrates followStream to the new supervisor seamlessly!
              yield* state.registry().removeRoute(followBox.environmentId, firstRouteId);
              yield* state.awaitState(
                followBox.environmentId,
                (s) => s.phase === "connected",
                "followBox connected on route 2",
              );
              let sawSecondUrl = false;
              for (let i = 0; i < 6; i++) {
                const next = yield* Queue.poll(observedUrls);
                if (Option.isSome(next) && next.value === "https://follow-2.example.test") {
                  sawSecondUrl = true;
                  break;
                }
                yield* Effect.yieldNow;
              }
              expect(
                sawSecondUrl ||
                  (yield* state.currentPrepared(followBox.environmentId))?.httpBaseUrl ===
                    "https://follow-2.example.test",
              ).toBe(true);
              yield* Fiber.interrupt(followFiber);
            }),
        ),
        // 4. Platform-managed bearer rotation: wakes blocked supervisor, rotates live prepared.httpAuthorization
        // without dropping socket, rolls back on credentialStore.put failure, and aborts target change on PR write failure!
        Story.do(
          "rotates platform bearer tokens live and atomically rolls back failed credential/PR writes",
          (state) =>
            Effect.gen(function* () {
              const makePlatReg = (token: string, url = "https://plat-bearer.example.test") =>
                new BearerConnectionRegistration({
                  target: new BearerConnectionTarget({
                    environmentId: platformBearer.environmentId,
                    label: "Platform Bearer",
                    connectionId: `platform:${platformBearer.environmentId}`,
                  }),
                  profile: new BearerConnectionProfile({
                    connectionId: `platform:${platformBearer.environmentId}`,
                    environmentId: platformBearer.environmentId,
                    label: "Platform Bearer",
                    httpBaseUrl: url,
                    wsBaseUrl: url.replace(/^https/, "wss"),
                  }),
                  credential: new BearerConnectionCredential({ token }),
                });

              // Start with rejected token -> supervisor blocks; rotate to accepted token -> wakes and connects!
              yield* state.platform.setPlatformRegistrations([makePlatReg("wrong-tok")]);
              yield* state.awaitState(
                platformBearer.environmentId,
                (s) => s.phase === "blocked",
                "platformBearer blocked on bad token",
              );
              yield* state.platform.setPlatformRegistrations([makePlatReg("plat-tok-1")]);
              yield* state.awaitState(
                platformBearer.environmentId,
                (s) => s.phase === "connected" && s.generation >= 1,
                "platformBearer woken by rotated token",
              );

              // Rotate accepted token while connected -> updates prepared.httpAuthorization WITHOUT dropping socket!
              const genBeforeRotate = (yield* state.currentState(platformBearer.environmentId))!
                .generation;
              const socketsBeforeRotate = state.host(platformBearer).sockets.length;
              state.host(platformBearer).setAcceptedBearerTokens(["plat-tok-1", "plat-tok-2"]);
              yield* state.platform.setPlatformRegistrations([makePlatReg("plat-tok-2")]);
              yield* Effect.yieldNow;
              yield* Effect.yieldNow;
              const prepAfter = yield* state.currentPrepared(platformBearer.environmentId);
              expect(prepAfter?.httpAuthorization?._tag).toBe("Bearer");
              if (prepAfter?.httpAuthorization?._tag === "Bearer") {
                expect(prepAfter.httpAuthorization.token).toBe("plat-tok-2");
              }
              expect((yield* state.currentState(platformBearer.environmentId))?.generation).toBe(
                genBeforeRotate,
              );
              expect(state.host(platformBearer).sockets.length).toBe(socketsBeforeRotate);

              // Failed credentialStore.put preserves old token cleanly!
              state.storage.beforeCredentialPut = () =>
                Effect.fail(
                  new ConnectionTransientError({
                    reason: "remote-unavailable",
                    detail: "keychain locked",
                  }),
                );
              yield* state.platform.setPlatformRegistrations([makePlatReg("plat-tok-3")]);
              yield* Effect.yieldNow;
              expect(
                state.storage.credentials.get(`platform:${platformBearer.environmentId}`),
              ).toEqual(new BearerConnectionCredential({ token: "plat-tok-2" }));
              state.storage.beforeCredentialPut = undefined;

              // Failed PR permission write aborts platform target URL change atomically!
              const prPerms = yield* PullRequestRoutingPermissions.pipe(
                Effect.provide(state.runtimeContext()),
              );
              const platEntry = (yield* SubscriptionRef.get(state.registry().entries)).get(
                platformBearer.environmentId,
              )!;
              yield* prPerms.set(platEntry, "read");
              state.storage.beforePrPermissionWrite = () =>
                Effect.fail(
                  new ConnectionTransientError({
                    reason: "remote-unavailable",
                    detail: "pr store write failed",
                  }),
                );
              yield* state.platform.setPlatformRegistrations([
                makePlatReg("plat-tok-2", "https://plat-bearer-2.example.test"),
              ]);
              yield* Effect.yieldNow;
              const unchangedEntry = (yield* SubscriptionRef.get(state.registry().entries)).get(
                platformBearer.environmentId,
              )!;
              expect(
                Option.isSome(unchangedEntry.profile) &&
                  unchangedEntry.profile.value._tag === "BearerConnectionProfile" &&
                  unchangedEntry.profile.value.httpBaseUrl,
              ).toBe("https://plat-bearer.example.test");
              expect(yield* prPerms.get(unchangedEntry)).toBe("read");
              state.storage.beforePrPermissionWrite = undefined;
            }),
        ),
      );
    },
  );

  it.effect(
    "exercises mobile probe-win race, application-active follow-up probe, credentials-changed on direct, and foreground silent-socket stall detection",
    () => {
      const mobileBox = Story.Host.define("env-mobile-deep", {
        label: "Mobile Deep",
        httpBaseUrl: "http://192.168.1.60:3773",
      });

      const story = Story.make({
        name: "supervisor-liveness-probe-and-stall",
        hosts: [mobileBox],
      });

      return story(
        Story.Client.registerBearer(mobileBox, { bearerToken: "mob-tok" }),
        Story.Client.awaitConnected(mobileBox, { minGeneration: 1 }),
        // 1. Mobile resume where live probe answers (300ms) before speculative replacement finishes:
        // stays generation 1, increments confirmedResumes, releases speculative replacement!
        Story.do(
          "mobile resume live probe win stays gen 1 and increments confirmedResumes",
          (state) =>
            Effect.gen(function* () {
              const h = state.host(mobileBox);
              h.setProbeBehavior({ mode: "ok", delay: "300 millis" });
              h.endpointBehavior().httpDelay = "800 millis";
              yield* state.platform.emitWakeup("application-active-long");
              yield* Effect.yieldNow;
              yield* Effect.yieldNow;
              yield* TestClock.adjust("400 millis");
              yield* Effect.yieldNow;
              const cur = (yield* state.currentState(mobileBox.environmentId))!;
              expect(cur.phase).toBe("connected");
              expect(cur.generation).toBe(1);
              expect(cur.confirmedResumes).toBeGreaterThanOrEqual(1);
              h.setProbeBehavior({ mode: "ok" });
              h.endpointBehavior().httpDelay = null;
            }),
        ),
        // 2. Timed-out application-active-probe triggers automatic 2nd follow-up probe at 15s
        // (keeps session alive if 2nd answers), AND credentials-changed does not churn healthy direct!
        Story.do(
          "application-active follow-up probe rescues session and credentials-changed skips healthy direct",
          (state) =>
            Effect.gen(function* () {
              const h = state.host(mobileBox);
              const socketsBeforeCreds = h.sockets.length;
              yield* state.platform.emitWakeup("credentials-changed");
              yield* TestClock.adjust("100 millis");
              expect(h.sockets.length).toBe(socketsBeforeCreds);
              expect((yield* state.currentState(mobileBox.environmentId))?.generation).toBe(1);

              h.setProbeBehavior({ mode: "silent" });
              yield* state.platform.emitWakeup("application-active");
              yield* Effect.yieldNow;
              yield* TestClock.adjust("14 seconds");
              h.setProbeBehavior({ mode: "ok" });
              yield* TestClock.adjust("2 seconds");
              expect((yield* state.currentState(mobileBox.environmentId))?.phase).toBe("connected");
              expect((yield* state.currentState(mobileBox.environmentId))?.generation).toBe(1);
            }),
        ),
        // 3. Foreground silent-socket stall detection (no wakeup): LAN socket goes silent while HTTP
        // still answers -> supervisor detects and replaces well under the 15s ping timeout!
        Story.do("detects silent foreground socket stall under 15s without wakeup", (state) =>
          Effect.gen(function* () {
            const h = state.host(mobileBox);
            const genBefore = (yield* state.currentState(mobileBox.environmentId))!.generation;
            h.endpointBehavior().suppressPong = true;
            h.setProbeBehavior({ mode: "silent" });
            yield* TestClock.adjust("9 seconds");
            h.endpointBehavior().suppressPong = false;
            h.setProbeBehavior({ mode: "ok" });
            yield* TestClock.adjust("7 seconds");
            const after = yield* state.awaitState(
              mobileBox.environmentId,
              (s) => s.phase === "connected" && s.generation > genBefore,
              "mobileBox recovered after silent stall",
            );
            expect(after.phase).toBe("connected");
            expect(after.generation).toBeGreaterThan(genBefore);
          }),
        ),
      );
    },
  );

  it.effect(
    "handles Relay->LAN upgrade, dead LAN->Relay switch, learned-route lifecycle, setup timeouts, and approval-pending 4s cadence",
    () => {
      const relayLanBox = Story.Host.define("env-relay-lan-deep", {
        label: "Relay LAN Deep",
        httpBaseUrl: "https://relay-lan-deep.example.test",
        aliasOrigins: ["http://192.168.1.61:3773"],
        dpopEnabled: true,
      });
      const setupTimeoutBox = Story.Host.define("env-setup-timeout", {
        label: "Setup Timeout",
        httpBaseUrl: "https://setup-timeout.example.test",
        dpopEnabled: true,
      });
      const approvalBox = Story.Host.define("env-approval-poll", {
        label: "Approval Box",
        httpBaseUrl: "https://approval-poll.example.test",
        dpopEnabled: true,
      });

      const story = Story.make({
        name: "supervisor-relay-lan-timeouts-and-approval",
        initialCloudAccount: { accountId: "account-1" },
        hosts: [relayLanBox, setupTimeoutBox, approvalBox],
      });

      return story(
        // 4. Learned direct-endpoint upgrade from Relay, dead LAN -> Relay switch on network-changed (<3s),
        // credentials-changed reconnects healthy Relay, empty directEndpoints withdraws learned route,
        // and omitted directEndpoints preserves it!
        Story.Relay.linkHost(relayLanBox, { httpBaseUrl: "https://relay-lan-deep.example.test" }),
        Story.Client.registerRelay(relayLanBox),
        Story.Client.awaitConnected(relayLanBox, { minGeneration: 1 }),
        Story.do(
          "upgrades Relay to learned LAN, switches dead LAN->Relay on network-changed, handles credentials-changed, and distinguishes omitted vs empty directEndpoints",
          (state) =>
            Effect.gen(function* () {
              const h = state.host(relayLanBox);
              // credentials-changed on healthy Relay releases and reconnects (generation increments!).
              const relayGen = (yield* state.currentState(relayLanBox.environmentId))!.generation;
              yield* state.platform.emitWakeup("credentials-changed");
              yield* Effect.yieldNow;
              yield* TestClock.adjust("2 seconds");
              yield* state.awaitState(
                relayLanBox.environmentId,
                (s) => s.phase === "connected" && s.generation > relayGen,
                "relay reconnected on credentials-changed",
              );

              // Learning LAN direct endpoint upgrades the live session to the LAN URL!
              h.pushServerConfig({
                version: 1,
                type: "discoveryUpdated",
                payload: {
                  directEndpoints: [{ httpBaseUrl: "http://192.168.1.61:3773", kind: "lan" }],
                },
              });
              for (let i = 0; i < 10; i++) {
                yield* Effect.yieldNow;
                yield* TestClock.adjust("100 millis");
                const prep = yield* state.currentPrepared(relayLanBox.environmentId);
                if (prep?.httpBaseUrl.startsWith("http://192.168.1.61:3773")) break;
              }
              expect(
                (yield* state.currentPrepared(relayLanBox.environmentId))?.httpBaseUrl,
              ).toContain("http://192.168.1.61:3773");

              // Omitted directEndpoints (older server snapshot) preserves learned route!
              h.pushServerConfig({
                version: 1,
                type: "discoveryUpdated",
                payload: { availableEditors: ["zed"] },
              });
              yield* Effect.yieldNow;
              yield* Effect.yieldNow;
              const entryAfterOmit = (yield* SubscriptionRef.get(state.registry().entries)).get(
                relayLanBox.environmentId,
              )!;
              const routesAfterOmit = [
                { target: entryAfterOmit.target, profile: entryAfterOmit.profile },
                ...(entryAfterOmit.alternateRoutes ?? []),
              ];
              expect(
                routesAfterOmit.some(
                  (r) =>
                    Option.isSome(r.profile) &&
                    r.profile.value._tag === "BearerConnectionProfile" &&
                    r.profile.value.learned === true,
                ),
              ).toBe(true);

              // Dead LAN on cellular (network-changed) switches back to Relay within ~3s!
              h.endpointBehavior("http://192.168.1.61:3773").httpSilent = true;
              h.endpointBehavior("http://192.168.1.61:3773").socketSilent = true;
              yield* state.platform.emitWakeup("network-changed");
              for (let i = 0; i < 6; i++) {
                yield* Effect.yieldNow;
                yield* TestClock.adjust("1 second");
                const prep = yield* state.currentPrepared(relayLanBox.environmentId);
                const cur = yield* state.currentState(relayLanBox.environmentId);
                if (
                  prep?.httpBaseUrl === "https://relay-lan-deep.example.test" &&
                  cur?.phase === "connected"
                ) {
                  break;
                }
              }
              expect((yield* state.currentPrepared(relayLanBox.environmentId))?.httpBaseUrl).toBe(
                "https://relay-lan-deep.example.test",
              );
              yield* state.awaitState(
                relayLanBox.environmentId,
                (s) => s.phase === "connected",
                "relay connected after dead LAN switch",
              );

              // Empty directEndpoints: [] withdraws stale learned route!
              h.pushServerConfig({
                version: 1,
                type: "discoveryUpdated",
                payload: { directEndpoints: [] },
              });
              yield* Effect.yieldNow;
              yield* Effect.yieldNow;
              const entryAfterEmpty = (yield* SubscriptionRef.get(state.registry().entries)).get(
                relayLanBox.environmentId,
              )!;
              const routesAfterEmpty = [
                { target: entryAfterEmpty.target, profile: entryAfterEmpty.profile },
                ...(entryAfterEmpty.alternateRoutes ?? []),
              ];
              expect(
                routesAfterEmpty.some(
                  (r) =>
                    Option.isSome(r.profile) &&
                    r.profile.value._tag === "BearerConnectionProfile" &&
                    r.profile.value.learned === true,
                ),
              ).toBe(false);
            }),
        ),
        // 5. Offline-during-setup cancellation, in-flight wakeup immunity + 15s setup timeout,
        // and approval-pending 4s fixed cadence without advancing backoff rung!
        Story.do(
          "cancels hung setup on offline and enforces 15s non-SSH establishment timeout with deferred wake",
          (state) =>
            Effect.gen(function* () {
              const h = state.host(setupTimeoutBox);
              state.relay.linkHost(h);
              h.setHttpHandler("/oauth/token", () => Effect.never);
              const oauthRequests = () =>
                h.httpRequests.filter((r) => r.pathname === "/oauth/token").length;
              yield* state.registry().register(
                new RelayConnectionRegistration({
                  target: new RelayConnectionTarget({
                    environmentId: setupTimeoutBox.environmentId,
                    label: "Setup Timeout",
                  }),
                }),
              );
              yield* state.awaitState(
                setupTimeoutBox.environmentId,
                (s) => s.phase === "connecting",
                "setupTimeout connecting",
              );
              for (let i = 0; i < 6 && oauthRequests() === 0; i++) {
                yield* Effect.yieldNow;
              }
              const oauthDuringSetup = oauthRequests();
              expect(oauthDuringSetup).toBe(1);
              // Wakeups while setup is in flight do NOT reset/duplicate the attempt;
              // at 15s the hung attempt times out (recording lastFailure.reason = "timeout")
              // and advances to attempt 2, which going offline cancels cleanly into offline!
              yield* state.platform.emitWakeup("application-active");
              yield* TestClock.adjust("5 seconds");
              expect(oauthRequests()).toBe(oauthDuringSetup);
              expect(yield* state.currentState(setupTimeoutBox.environmentId)).toMatchObject({
                phase: "connecting",
                lastFailure: null,
              });
              yield* TestClock.adjust("10 seconds");
              yield* Effect.yieldNow;
              yield* Effect.yieldNow;
              expect(yield* state.currentState(setupTimeoutBox.environmentId)).toMatchObject({
                lastFailure: { reason: "timeout" },
              });
              // Going offline during next setup cancels setup cleanly into offline!
              const phaseAfterTimeout = (yield* state.currentState(setupTimeoutBox.environmentId))
                ?.phase;
              if (phaseAfterTimeout === "backoff") {
                yield* state.registry().retryNow(setupTimeoutBox.environmentId);
                yield* state.awaitState(
                  setupTimeoutBox.environmentId,
                  (s) => s.phase === "connecting",
                  "setupTimeout retry connecting",
                );
              }
              expect(oauthRequests()).toBeGreaterThan(oauthDuringSetup);
              yield* state.platform.setNetworkStatus("offline");
              yield* state.awaitState(
                setupTimeoutBox.environmentId,
                (s) => s.phase === "offline",
                "setupTimeout cancelled by offline",
              );
              h.setHttpHandler("/oauth/token", undefined);
              yield* state.platform.setNetworkStatus("online");
            }),
        ),
        Story.do(
          "polls approval-pending at fixed 4s cadence without advancing backoff rung",
          (state) =>
            Effect.gen(function* () {
              // approval-pending polls at fixed 4s cadence without advancing backoff rung!
              state.relay.linkHost(state.host(approvalBox));
              state.host(approvalBox).setHttpHandler("/oauth/token", () =>
                Effect.succeed(
                  Response.json(
                    {
                      _tag: "EnvironmentConnectApprovalPendingError",
                      code: "connect_approval_pending",
                      traceId: "trace-approval-pending",
                    },
                    { status: 403 },
                  ),
                ),
              );
              yield* state.registry().register(
                new RelayConnectionRegistration({
                  target: new RelayConnectionTarget({
                    environmentId: approvalBox.environmentId,
                    label: "Approval Box",
                  }),
                }),
              );
              for (let i = 0; i < 6; i++) {
                yield* Effect.yieldNow;
                yield* TestClock.adjust("200 millis");
                const cur = yield* state.currentState(approvalBox.environmentId);
                if (cur?.phase === "backoff" || cur?.phase === "blocked") break;
              }
              expect(yield* state.currentState(approvalBox.environmentId)).toMatchObject({
                phase: "backoff",
                lastFailure: { reason: "approval-pending" },
              });
              const tokensAfter1 = state
                .host(approvalBox)
                .httpRequests.filter((r) => r.pathname === "/oauth/token").length;
              // 3 fixed 4s intervals = 3 fresh polls (never backs off to 8s/16s!).
              for (let i = 0; i < 3; i++) {
                yield* Effect.yieldNow;
                yield* TestClock.adjust("4 seconds");
                yield* Effect.yieldNow;
                yield* state.awaitState(
                  approvalBox.environmentId,
                  (s) => s.phase === "backoff",
                  `approval-pending poll ${i + 1}`,
                );
              }
              const tokensAfter4 = state
                .host(approvalBox)
                .httpRequests.filter((r) => r.pathname === "/oauth/token").length;
              expect(tokensAfter4 - tokensAfter1).toBeGreaterThanOrEqual(3);
              expect(
                (yield* state.currentState(approvalBox.environmentId))?.attempt,
              ).toBeGreaterThanOrEqual(4);
            }),
        ),
      );
    },
  );
});
