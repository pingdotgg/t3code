import {
  ORCHESTRATION_PROTOCOL_VERSION,
  type DesktopSshEnvironmentTarget,
  type ServerConfigStreamEvent,
} from "@t3tools/contracts";
import { expect } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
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
  SshConnectionProfile,
  SshConnectionRegistration,
} from "../../src/connection/catalog.ts";
import {
  BearerConnectionTarget,
  ConnectionBlockedError,
  ConnectionTransientError,
  SshConnectionTarget,
  type ConnectionBlockedReason,
  type ConnectionFailureCause,
  type ConnectionTarget,
  type ConnectionTransientReason,
  type SupervisorConnectionState,
} from "../../src/connection/model.ts";
import {
  presentConnectionState,
  type EnvironmentConnectionPhase,
} from "../../src/connection/presentation.ts";
import {
  PullRequestRoutingPermissions,
  type PullRequestRoutingPermission,
} from "../../src/connection/pullRequestRoutingPermissions.ts";
import type { EnvironmentNotRegisteredError } from "../../src/connection/registry.ts";
import { connectionRouteId, connectionRoutes } from "../../src/connection/routes.ts";
import * as EnvironmentSupervisor from "../../src/connection/supervisor.ts";
import * as Persistence from "../../src/platform/persistence.ts";
import { nudgeReconnectDuringUpdateRestart } from "../../src/state/server.ts";
import { FakeWebSocket, type FakeHost } from "../FakeHost.ts";
import { doStep, expectStep } from "./Actors.ts";
import { createHostStore, type ClientStoryState, type HostRef, type StoryStep } from "./Runner.ts";

type DiscoveryPayload = Extract<
  ServerConfigStreamEvent,
  { readonly type: "discoveryUpdated" }
>["payload"];

type OAuthTokenBehavior =
  | "ok"
  | "hang"
  | { readonly kind: "approval-pending"; readonly traceId: string };

interface HostConnectionContext {
  rememberedSocketCount: number | undefined;
  rememberedSocket: FakeWebSocket | undefined;
  rememberedHttpCounts: Map<string, number>;
  phaseWatchFiber: Fiber.Fiber<void, EnvironmentNotRegisteredError> | undefined;
  watchedPhases: Array<SupervisorConnectionState["phase"]>;
  followStreamFiber: Fiber.Fiber<void, never> | undefined;
  followedUrls: Queue.Queue<string> | undefined;
}

const hostStore = createHostStore<HostConnectionContext>("ConnectionHostContext", () =>
  Effect.sync(() => ({
    rememberedSocketCount: undefined,
    rememberedSocket: undefined,
    rememberedHttpCounts: new Map(),
    phaseWatchFiber: undefined,
    watchedPhases: [],
    followStreamFiber: undefined,
    followedUrls: undefined,
  })),
);

const countHttpRequests = (host: FakeHost, pathname: string): number =>
  host.httpRequests.filter((r) => r.pathname === pathname).length;

const requireEntry = Effect.fn("ConnectionStory.requireEntry")(function* (
  state: ClientStoryState,
  box: HostRef,
) {
  const entry = (yield* SubscriptionRef.get(state.registry().entries)).get(box.environmentId);
  if (entry === undefined) throw new Error(`No registry entry for '${box.environmentId}'`);
  return entry;
});

const withPrPermissions = Effect.fn("ConnectionStory.withPrPermissions")(function* (
  state: ClientStoryState,
  box: HostRef,
) {
  const entry = yield* requireEntry(state, box);
  const service = yield* PullRequestRoutingPermissions.pipe(Effect.provide(state.runtimeContext()));
  return { entry, service };
});

export const Connection = {
  setEndpoint(
    box: HostRef,
    patch: {
      readonly origin?: string;
      readonly httpDelay?: Duration.Input | null;
      readonly socketOpenDelay?: Duration.Input | null;
      readonly failSocketOpen?: boolean;
      readonly suppressPong?: boolean;
      readonly httpSilent?: boolean;
      readonly socketSilent?: boolean;
    },
  ): StoryStep {
    return doStep(
      `configure endpoint on ${box.environmentId}${patch.origin ? ` (${patch.origin})` : ""}`,
      (state) => {
        const behavior = state.host(box).endpointBehavior(patch.origin);
        for (const [k, v] of Object.entries(patch)) {
          if (k !== "origin" && v !== undefined) Object.assign(behavior, { [k]: v });
        }
      },
    );
  },

  setOAuthTokenBehavior(box: HostRef, behavior: OAuthTokenBehavior): StoryStep {
    return doStep(`set /oauth/token behavior on ${box.environmentId}`, (state) => {
      const host = state.host(box);
      if (behavior === "ok") host.setHttpHandler("/oauth/token", undefined);
      else if (behavior === "hang") host.setHttpHandler("/oauth/token", () => Effect.never);
      else {
        host.setHttpHandler("/oauth/token", () =>
          Effect.succeed(
            Response.json(
              {
                _tag: "EnvironmentConnectApprovalPendingError",
                code: "connect_approval_pending",
                traceId: behavior.traceId,
              },
              { status: 403 },
            ),
          ),
        );
      }
    });
  },

  upgradeProtocol(
    box: HostRef,
    options?: {
      readonly protocolVersion?: number;
      readonly serverVersion?: string;
      readonly syncRelayCheckedAt?: string;
    },
  ): StoryStep {
    return doStep(`upgrade protocol descriptor on ${box.environmentId}`, (state) => {
      const host = state.host(box);
      const upgraded = {
        ...host.descriptor,
        orchestrationProtocolVersion: options?.protocolVersion ?? ORCHESTRATION_PROTOCOL_VERSION,
        ...(options?.serverVersion === undefined ? {} : { serverVersion: options.serverVersion }),
      };
      host.descriptor = upgraded;
      if (options?.syncRelayCheckedAt !== undefined) {
        const linked = state.relay.environments.get(box.environmentId);
        if (linked === undefined)
          throw new Error(`Relay has no linked host '${box.environmentId}'`);
        linked.descriptor = upgraded;
        linked.checkedAt = options.syncRelayCheckedAt;
      }
    });
  },

  pushDiscovery(box: HostRef, payload: DiscoveryPayload): StoryStep {
    return doStep(`host ${box.environmentId} pushes discoveryUpdated`, (state) => {
      state.host(box).pushServerConfig({ version: 1, type: "discoveryUpdated", payload });
    });
  },

  checkHttpOrigin(box: HostRef): StoryStep {
    return doStep(`trigger checkHttpOrigin on ${box.environmentId}`, (state) =>
      state.registry().run(
        box.environmentId,
        Effect.flatMap(
          EnvironmentSupervisor.EnvironmentSupervisor,
          (s) => s.checkHttpOrigin ?? Effect.void,
        ),
      ),
    );
  },

  setPinned(box: HostRef, pinned: boolean): StoryStep {
    return doStep(`${pinned ? "pin" : "unpin"} ${box.environmentId}`, (state) =>
      state.registry().setPinned(box.environmentId, pinned),
    );
  },

  removeRoute(box: HostRef, connectionId: string): StoryStep {
    return doStep(`remove route ${connectionId} from ${box.environmentId}`, (state) =>
      state.registry().removeRoute(box.environmentId, connectionId),
    );
  },

  reverseRoutes(box: HostRef): StoryStep {
    return doStep(`reverse route order on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const entry = yield* requireEntry(state, box);
        yield* state.registry().reorderRoutes(
          box.environmentId,
          connectionRoutes(entry)
            .map((r) => connectionRouteId(r.target))
            .reverse(),
        );
      }),
    );
  },

  expectIncompleteReorderRejected(
    box: HostRef,
    incompleteRouteIds: ReadonlyArray<string>,
  ): StoryStep {
    return expectStep(`reorderRoutes rejects incomplete order on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const error = yield* state
          .registry()
          .reorderRoutes(box.environmentId, incompleteRouteIds)
          .pipe(Effect.flip);
        expect(error._tag).toBe("ConnectionBlockedError");
      }),
    );
  },

  expectSocketUrlContains(box: HostRef, substring: string): StoryStep {
    return expectStep(
      `latest socket URL on ${box.environmentId} includes '${substring}'`,
      (state) => {
        const socket = state.host(box).sockets.at(-1);
        expect(socket?.url).toContain(substring);
      },
    );
  },

  registerSsh(
    box: HostRef,
    options?: { readonly connectionId?: string; readonly bearerToken?: string },
  ): StoryStep {
    return doStep(`register SSH route for ${box.environmentId}`, (state) => {
      const host = state.host(box);
      const connectionId = options?.connectionId ?? `ssh:${box.environmentId}`;
      const sshTarget: DesktopSshEnvironmentTarget = {
        alias: "devbox",
        hostname: "devbox.internal",
        username: "dev",
        port: 22,
      };
      return state.registry().register(
        new SshConnectionRegistration({
          target: new SshConnectionTarget({
            environmentId: box.environmentId,
            label: host.descriptor.label,
            connectionId,
          }),
          profile: new SshConnectionProfile({
            connectionId,
            environmentId: box.environmentId,
            label: host.descriptor.label,
            target: sshTarget,
          }),
          credential: new BearerConnectionCredential({
            token: options?.bearerToken ?? "ssh-token-1",
          }),
        }),
      );
    });
  },

  nudgeUpdateRestart(box: HostRef): StoryStep {
    return doStep(`nudge update restart retry on ${box.environmentId}`, (state) =>
      nudgeReconnectDuringUpdateRestart({
        stateChanges: Stream.make({ phase: "backoff" }),
        retryNow: state.registry().retryNow(box.environmentId).pipe(Effect.ignore),
        interval: Duration.zero,
      }),
    );
  },

  configureSshPrepareGate(
    box: HostRef,
    options: {
      readonly failFirst?: boolean;
      readonly holdConfig?: boolean;
      readonly recordBypassQueue?: Queue.Queue<boolean>;
      readonly failAlways?: boolean;
      readonly started?: Deferred.Deferred<void>;
      readonly release?: Deferred.Deferred<void>;
    },
  ): StoryStep {
    return doStep(`configure SSH prepare gate for ${box.environmentId}`, (state) => {
      const host = state.host(box);
      let calls = 0;
      if (options.holdConfig === true) {
        host.setDeferInitialConfig(Deferred.makeUnsafe<void>());
      }
      state.platform.ssh.setPrepareHandler((input) =>
        Effect.gen(function* () {
          calls += 1;
          if (options.recordBypassQueue !== undefined) {
            Queue.offerUnsafe(options.recordBypassQueue, input.bypassUnreachableBackoff === true);
          }
          if (options.failAlways === true) {
            return yield* new ConnectionTransientError({
              reason: "remote-unavailable",
              detail: "SSH host unreachable",
            });
          }
          if (options.failFirst === true && calls === 1) {
            return yield* new ConnectionTransientError({
              reason: "transport",
              detail: "Lost.",
            });
          }
          if (options.started !== undefined) {
            yield* Deferred.succeed(options.started, undefined);
          }
          if (options.release !== undefined) {
            yield* Deferred.await(options.release);
          }
          return {
            bearerToken: input.bearerToken ?? "ssh-token-1",
            bootstrap: {
              httpBaseUrl: host.httpBaseUrl,
              wsBaseUrl: host.wsBaseUrl,
              pairingToken: null,
              target: input.target,
            },
          };
        }),
      );
    });
  },

  setCompatibility(
    box: HostRef,
    compatibility: null | {
      readonly reason: ConnectionBlockedReason;
      readonly detail: string;
      readonly serverUpdateRequired?: boolean;
    },
  ): StoryStep {
    return doStep(`set compatibility on ${box.environmentId}`, (state) =>
      state
        .registry()
        .setCompatibility(
          box.environmentId,
          compatibility === null ? null : new ConnectionBlockedError(compatibility),
        ),
    );
  },

  setPrRoutingPermission(box: HostRef, permission: PullRequestRoutingPermission): StoryStep {
    return doStep(`set PR routing permission on ${box.environmentId} -> ${permission}`, (state) =>
      Effect.gen(function* () {
        const { entry, service } = yield* withPrPermissions(state, box);
        yield* service.set(entry, permission);
      }),
    );
  },

  setPlatformBearer(
    box: HostRef,
    options: {
      readonly token: string;
      readonly httpBaseUrl?: string;
      readonly connectionId?: string;
    },
  ): StoryStep {
    return doStep(`platform publishes bearer registration for ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const host = state.host(box);
        const httpBaseUrl = options.httpBaseUrl ?? host.httpBaseUrl;
        const parsed = new URL(httpBaseUrl);
        const wsBaseUrl = `${parsed.protocol === "https:" ? "wss:" : "ws:"}//${parsed.host}`;
        const connectionId = options.connectionId ?? `platform:${host.environmentId}`;
        const label = host.descriptor.label;
        yield* state.platform.setPlatformRegistrations([
          new BearerConnectionRegistration({
            target: new BearerConnectionTarget({
              environmentId: host.environmentId,
              label,
              connectionId,
            }),
            profile: new BearerConnectionProfile({
              connectionId,
              environmentId: host.environmentId,
              label,
              httpBaseUrl,
              wsBaseUrl,
            }),
            credential: new BearerConnectionCredential({ token: options.token }),
          }),
        ]);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
      }),
    );
  },

  seedServerConfigCache(box: HostRef): StoryStep {
    return doStep(`seed serverConfig cache for ${box.environmentId}`, (state) => {
      state.storage.serverConfigCache.set(box.environmentId, state.host(box).serverConfig);
    });
  },

  injectStorageFault(
    fault:
      | { readonly hook: "registrationRemove"; readonly times?: number; readonly message: string }
      | { readonly hook: "credentialPut" | "prPermissionWrite"; readonly message: string }
      | { readonly hook: "credentialPut" | "prPermissionWrite"; readonly clear: true },
  ): StoryStep {
    return doStep(`configure storage fault (${fault.hook})`, (state) => {
      if (fault.hook === "registrationRemove") {
        let remaining = fault.times ?? 1;
        state.storage.beforeRegistrationRemove = () =>
          remaining-- > 0
            ? Effect.fail(
                new Persistence.ConnectionPersistenceError({
                  operation: "remove-connection",
                  message: fault.message,
                }),
              )
            : Effect.void;
        return;
      }
      const hook =
        "clear" in fault
          ? undefined
          : () =>
              Effect.fail(
                new ConnectionTransientError({
                  reason: "remote-unavailable",
                  detail: fault.message,
                }),
              );
      if (fault.hook === "credentialPut") state.storage.beforeCredentialPut = hook;
      else state.storage.beforePrPermissionWrite = hook;
    });
  },

  remember(box: HostRef): StoryStep {
    return doStep(`remember counters on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = yield* hostStore.getOrCreate(state, box);
        const host = state.host(box);
        ctx.rememberedSocketCount = host.sockets.length;
        ctx.rememberedSocket = host.sockets.at(-1);
        ctx.rememberedHttpCounts.clear();
        for (const req of host.httpRequests) {
          ctx.rememberedHttpCounts.set(
            req.pathname,
            (ctx.rememberedHttpCounts.get(req.pathname) ?? 0) + 1,
          );
        }
      }),
    );
  },

  watchPhases(box: HostRef): StoryStep {
    return doStep(`watch supervisor phases on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = yield* hostStore.getOrCreate(state, box);
        ctx.watchedPhases = [];
        ctx.phaseWatchFiber = yield* state
          .registry()
          .stateChanges(box.environmentId)
          .pipe(
            Stream.runForEach((next) => Effect.sync(() => void ctx.watchedPhases.push(next.phase))),
            Effect.forkScoped,
          );
      }),
    );
  },

  expectWatchedPhases(
    box: HostRef,
    expected: {
      readonly all: SupervisorConnectionState["phase"];
      readonly previousSocketClosed?: boolean;
    },
  ): StoryStep {
    return expectStep(`${box.environmentId} watched phases remained ${expected.all}`, (state) =>
      Effect.gen(function* () {
        const ctx = hostStore.require(state, box);
        if (ctx.phaseWatchFiber !== undefined) {
          const fiber = ctx.phaseWatchFiber;
          ctx.phaseWatchFiber = undefined;
          yield* Fiber.interrupt(fiber);
        }
        if (expected.previousSocketClosed === true) {
          expect(ctx.rememberedSocket?.readyState).toBe(FakeWebSocket.CLOSED);
        }
        expect(ctx.watchedPhases.every((phase) => phase === expected.all)).toBe(true);
      }),
    );
  },

  startFollowStream(box: HostRef, options?: { readonly expectInitialUrl?: string }): StoryStep {
    return doStep(`start followStream on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = yield* hostStore.getOrCreate(state, box);
        const observedUrls = yield* Queue.unbounded<string>();
        ctx.followedUrls = observedUrls;
        ctx.followStreamFiber = yield* state
          .registry()
          .followStream(
            box.environmentId,
            Stream.unwrap(
              Effect.map(EnvironmentSupervisor.EnvironmentSupervisor, (sup) =>
                SubscriptionRef.changes(sup.prepared).pipe(
                  Stream.filter(Option.isSome),
                  Stream.map((p) => p.value.httpBaseUrl),
                ),
              ),
            ),
          )
          .pipe(
            Stream.runForEach((url) => Queue.offer(observedUrls, url)),
            Effect.forkScoped,
          );
        if (options?.expectInitialUrl !== undefined) {
          expect(yield* Queue.take(observedUrls)).toBe(options.expectInitialUrl);
        }
      }),
    );
  },

  expectFollowStreamObserved(box: HostRef, expectedUrl: string): StoryStep {
    return expectStep(`${box.environmentId} followStream observed ${expectedUrl}`, (state) =>
      Effect.gen(function* () {
        const ctx = hostStore.require(state, box);
        if (ctx.followedUrls === undefined)
          throw new Error(`No active followStream for '${box.environmentId}'`);
        let sawUrl = false;
        for (let i = 0; i < 6 && !sawUrl; i += 1) {
          const next = yield* Queue.poll(ctx.followedUrls);
          if (Option.isSome(next) && next.value === expectedUrl) sawUrl = true;
          else yield* Effect.yieldNow;
        }
        expect(
          sawUrl || (yield* state.currentPrepared(box.environmentId))?.httpBaseUrl === expectedUrl,
        ).toBe(true);
        if (ctx.followStreamFiber !== undefined) {
          const fiber = ctx.followStreamFiber;
          ctx.followStreamFiber = undefined;
          yield* Fiber.interrupt(fiber);
        }
      }),
    );
  },

  stepUntil(
    box: HostRef,
    options: {
      readonly step: Duration.Input;
      readonly maxSteps: number;
      readonly phase?:
        | SupervisorConnectionState["phase"]
        | ReadonlyArray<SupervisorConnectionState["phase"]>;
      readonly preparedUrl?: string;
      readonly preparedUrlIncludes?: string;
      readonly connected?: boolean;
    },
  ): StoryStep {
    return doStep(`step clock until ${box.environmentId} matches condition`, (state) =>
      Effect.gen(function* () {
        const allowed =
          options.phase === undefined
            ? undefined
            : Array.isArray(options.phase)
              ? options.phase
              : [options.phase];
        for (let i = 0; i < options.maxSteps; i += 1) {
          yield* Effect.yieldNow;
          yield* TestClock.adjust(options.step);
          const cur = yield* state.currentState(box.environmentId);
          const prep = yield* state.currentPrepared(box.environmentId);
          if (
            (allowed === undefined || (cur !== undefined && allowed.includes(cur.phase))) &&
            (options.connected !== true || cur?.phase === "connected") &&
            (options.preparedUrl === undefined || prep?.httpBaseUrl === options.preparedUrl) &&
            (options.preparedUrlIncludes === undefined ||
              (prep?.httpBaseUrl.startsWith(options.preparedUrlIncludes) ?? false))
          ) {
            break;
          }
        }
      }),
    );
  },

  expectState(
    box: HostRef,
    expected: {
      readonly phase?: SupervisorConnectionState["phase"];
      readonly generation?: number;
      readonly minConfirmedResumes?: number;
      readonly minAttempt?: number;
      readonly hasRefusedRoutes?: boolean;
      readonly failure?: null | {
        readonly tag?: "ConnectionBlockedError" | "ConnectionTransientError";
        readonly reason?: ConnectionBlockedReason | ConnectionTransientReason;
        readonly failureCause?: ConnectionFailureCause;
        readonly traceId?: string;
      };
      readonly presented?: {
        readonly phase?: EnvironmentConnectionPhase | ReadonlyArray<EnvironmentConnectionPhase>;
        readonly error?: string | null;
        readonly traceId?: string | null;
      };
      readonly prepared?: {
        readonly targetTag?: ConnectionTarget["_tag"];
        readonly httpBaseUrl?: string;
        readonly httpBaseUrlContains?: string;
        readonly bearerToken?: string;
      };
    },
  ): StoryStep {
    return expectStep(`${box.environmentId} connection state`, (state) =>
      Effect.gen(function* () {
        const current = yield* state.currentState(box.environmentId);
        expect(current).toBeDefined();
        if (current === undefined) return;
        if (expected.phase !== undefined) expect(current.phase).toBe(expected.phase);
        if (expected.generation !== undefined) expect(current.generation).toBe(expected.generation);
        if (expected.minConfirmedResumes !== undefined) {
          expect(current.confirmedResumes).toBeGreaterThanOrEqual(expected.minConfirmedResumes);
        }
        if (expected.minAttempt !== undefined)
          expect(current.attempt).toBeGreaterThanOrEqual(expected.minAttempt);
        if (expected.hasRefusedRoutes !== undefined) {
          expect(current.refusedRouteIds.length > 0).toBe(expected.hasRefusedRoutes);
        }
        if (expected.failure === null) {
          expect(current.lastFailure).toBeNull();
        } else if (expected.failure !== undefined) {
          const { tag, ...rest } = expected.failure;
          expect(current.lastFailure).toMatchObject({ ...(tag ? { _tag: tag } : {}), ...rest });
        }
        if (expected.presented !== undefined) {
          const presented = presentConnectionState(current);
          const { phase, ...rest } = expected.presented;
          if (phase !== undefined) {
            if (Array.isArray(phase)) expect(phase).toContain(presented.phase);
            else expect(presented.phase).toBe(phase);
          }
          if (Object.keys(rest).length > 0) expect(presented).toMatchObject(rest);
        }
        if (expected.prepared !== undefined) {
          const prepared = yield* state.currentPrepared(box.environmentId);
          expect(prepared).toBeDefined();
          if (expected.prepared.targetTag !== undefined)
            expect(prepared?.target._tag).toBe(expected.prepared.targetTag);
          if (expected.prepared.httpBaseUrl !== undefined)
            expect(prepared?.httpBaseUrl).toBe(expected.prepared.httpBaseUrl);
          if (expected.prepared.httpBaseUrlContains !== undefined) {
            expect(prepared?.httpBaseUrl).toContain(expected.prepared.httpBaseUrlContains);
          }
          if (expected.prepared.bearerToken !== undefined) {
            expect(prepared?.httpAuthorization).toEqual({
              _tag: "Bearer",
              token: expected.prepared.bearerToken,
            });
          }
        }
      }),
    );
  },

  expectEntry(
    box: HostRef,
    expected: {
      readonly present?: boolean;
      readonly enabled?: boolean;
      readonly pinned?: boolean;
      readonly label?: string;
      readonly targetTag?: ConnectionTarget["_tag"];
      readonly profileHttpBaseUrl?: string;
      readonly unsupported?: boolean;
      readonly alternateRouteCount?: number;
      readonly hasLearnedBearerRoute?: boolean;
      readonly prRoutingPermission?: PullRequestRoutingPermission;
    },
  ): StoryStep {
    return expectStep(`${box.environmentId} registry entry`, (state) =>
      Effect.gen(function* () {
        const entry = (yield* SubscriptionRef.get(state.registry().entries)).get(box.environmentId);
        if (expected.present === false) {
          expect(entry).toBeUndefined();
          return;
        }
        expect(entry).toBeDefined();
        if (entry === undefined) return;
        if (expected.enabled !== undefined) expect(entry.enabled).toBe(expected.enabled);
        if (expected.pinned !== undefined) expect(entry.pinned).toBe(expected.pinned);
        if (expected.label !== undefined) expect(entry.target.label).toBe(expected.label);
        if (expected.targetTag !== undefined) expect(entry.target._tag).toBe(expected.targetTag);
        if (expected.profileHttpBaseUrl !== undefined) {
          expect(
            Option.isSome(entry.profile) &&
              entry.profile.value._tag === "BearerConnectionProfile" &&
              entry.profile.value.httpBaseUrl,
          ).toBe(expected.profileHttpBaseUrl);
        }
        if (expected.unsupported !== undefined)
          expect(entry.unsupportedReason !== undefined).toBe(expected.unsupported);
        if (expected.alternateRouteCount !== undefined) {
          expect(entry.alternateRoutes ?? []).toHaveLength(expected.alternateRouteCount);
        }
        if (expected.hasLearnedBearerRoute !== undefined) {
          const routes = [
            { target: entry.target, profile: entry.profile },
            ...(entry.alternateRoutes ?? []),
          ];
          expect(
            routes.some(
              (r) =>
                Option.isSome(r.profile) &&
                r.profile.value._tag === "BearerConnectionProfile" &&
                r.profile.value.learned === true,
            ),
          ).toBe(expected.hasLearnedBearerRoute);
        }
        if (expected.prRoutingPermission !== undefined) {
          const { service } = yield* withPrPermissions(state, box);
          expect(yield* service.get(entry)).toBe(expected.prRoutingPermission);
        }
      }),
    );
  },

  expectStorage(
    box: HostRef,
    expected: {
      readonly disabled?: boolean;
      readonly hasTargets?: boolean;
      readonly hasServerConfigCache?: boolean;
      readonly ownedDataCleared?: boolean;
      readonly bearerCredential?: { readonly connectionId: string; readonly token: string };
      readonly learnedProfile?: { readonly httpBaseUrlPrefix: string; readonly network?: string };
    },
  ): StoryStep {
    return expectStep(`${box.environmentId} persisted storage`, (state) => {
      if (expected.disabled !== undefined)
        expect(state.storage.disabledEnvs.has(box.environmentId)).toBe(expected.disabled);
      if (expected.hasTargets !== undefined)
        expect(state.storage.targetsByEnv.has(box.environmentId)).toBe(expected.hasTargets);
      if (expected.hasServerConfigCache !== undefined) {
        expect(state.storage.serverConfigCache.has(box.environmentId)).toBe(
          expected.hasServerConfigCache,
        );
      }
      if (expected.ownedDataCleared === true)
        expect(state.storage.ownedDataCleared).toContain(box.environmentId);
      if (expected.bearerCredential !== undefined) {
        expect(state.storage.credentials.get(expected.bearerCredential.connectionId)).toEqual(
          new BearerConnectionCredential({ token: expected.bearerCredential.token }),
        );
      }
      if (expected.learnedProfile !== undefined) {
        const learned = Array.from(state.storage.profiles.values()).find(
          (p) =>
            p._tag === "BearerConnectionProfile" &&
            p.learned === true &&
            p.httpBaseUrl.startsWith(expected.learnedProfile!.httpBaseUrlPrefix),
        );
        expect(learned).toBeDefined();
        if (
          expected.learnedProfile.network !== undefined &&
          learned?._tag === "BearerConnectionProfile"
        ) {
          expect(learned.network).toBe(expected.learnedProfile.network);
        }
      }
    });
  },

  expectTransport(
    box: HostRef,
    expected: {
      readonly relayConnectCalls?: number;
      readonly socketCount?: number;
      readonly minSocketCount?: number;
      readonly socketCountUnchanged?: boolean;
      readonly allSocketsClosed?: boolean;
      readonly httpRequests?: {
        readonly pathname: string;
        readonly count?: number;
        readonly increased?: boolean;
        readonly minIncrease?: number;
      };
    },
  ): StoryStep {
    return expectStep(`${box.environmentId} transport counters`, (state) => {
      const host = state.host(box);
      if (expected.relayConnectCalls !== undefined)
        expect(state.relay.connectCalls).toHaveLength(expected.relayConnectCalls);
      if (expected.socketCount !== undefined)
        expect(host.sockets).toHaveLength(expected.socketCount);
      if (expected.minSocketCount !== undefined)
        expect(host.sockets.length).toBeGreaterThanOrEqual(expected.minSocketCount);
      if (expected.socketCountUnchanged === true) {
        expect(host.sockets).toHaveLength(
          hostStore.require(state, box).rememberedSocketCount ?? -1,
        );
      }
      if (expected.allSocketsClosed === true) {
        expect(host.sockets.every((s) => s.readyState === FakeWebSocket.CLOSED)).toBe(true);
      }
      if (expected.httpRequests !== undefined) {
        const current = countHttpRequests(host, expected.httpRequests.pathname);
        if (expected.httpRequests.count !== undefined)
          expect(current).toBe(expected.httpRequests.count);
        if (
          expected.httpRequests.increased === true ||
          expected.httpRequests.minIncrease !== undefined
        ) {
          const prev =
            hostStore
              .require(state, box)
              .rememberedHttpCounts.get(expected.httpRequests.pathname) ?? 0;
          if (expected.httpRequests.increased === true) expect(current).toBeGreaterThan(prev);
          if (expected.httpRequests.minIncrease !== undefined) {
            expect(current - prev).toBeGreaterThanOrEqual(expected.httpRequests.minIncrease);
          }
        }
      }
    });
  },

  sendPendingRpc(box: HostRef): StoryStep {
    return doStep(`send unanswered RPC on ${box.environmentId}`, (state) =>
      state.registry().run(
        box.environmentId,
        Effect.gen(function* () {
          const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
          const session = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session));
          yield* session.probe.pipe(Effect.ignore, Effect.forkScoped({ startImmediately: true }));
        }),
      ),
    );
  },

  expectRemoveRejected(box: HostRef, expectedTag: "PlatformEnvironmentRemovalError"): StoryStep {
    return expectStep(`removing ${box.environmentId} fails with ${expectedTag}`, (state) =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit(state.registry().remove(box.environmentId));
        expect(Exit.isFailure(exit)).toBe(true);
        const fail = Exit.isFailure(exit) ? exit.cause.reasons[0] : undefined;
        expect(fail?._tag === "Fail" && fail.error._tag === expectedTag).toBe(true);
      }),
    );
  },
};
