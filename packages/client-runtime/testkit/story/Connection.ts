import {
  type EnvironmentId,
  ORCHESTRATION_PROTOCOL_VERSION,
  type ServerConfigStreamEvent,
} from "@t3tools/contracts";
import { expect } from "@effect/vitest";
import type * as Duration from "effect/Duration";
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
} from "../../src/connection/catalog.ts";
import type * as ConnectionLayer from "../../src/connection/layer.ts";
import {
  BearerConnectionTarget,
  ConnectionBlockedError,
  ConnectionTransientError,
  PrimaryConnectionTarget,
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
import type * as ConnectionWakeups from "../../src/connection/wakeups.ts";
import * as Persistence from "../../src/platform/persistence.ts";
import { FakeWebSocket, type FakeHost } from "../FakeHost.ts";
import type { LinkedRelayEnvironment } from "../FakeRelay.ts";
import { doStep, expectStep } from "./Actors.ts";
import type { ClientStoryState, HostRef, StoryStep } from "./Runner.ts";

type DiscoveryPayload = Extract<
  ServerConfigStreamEvent,
  { readonly type: "discoveryUpdated" }
>["payload"];

type WebSocketTicketFault = Parameters<FakeHost["setWebSocketTicketFault"]>[0];

interface EndpointPatch {
  readonly origin?: string;
  readonly httpDelay?: Duration.Input | null;
  readonly socketOpenDelay?: Duration.Input | null;
  readonly failSocketOpen?: boolean;
  readonly suppressPong?: boolean;
  readonly httpSilent?: boolean;
  readonly socketSilent?: boolean;
}

type OAuthTokenBehavior =
  | "ok"
  | "hang"
  | {
      readonly kind: "approval-pending";
      readonly traceId: string;
    };

type StorageFault =
  | {
      readonly hook: "registrationRemove";
      readonly times?: number;
      readonly message: string;
    }
  | {
      readonly hook: "credentialPut";
      readonly message: string;
    }
  | {
      readonly hook: "credentialPut";
      readonly clear: true;
    }
  | {
      readonly hook: "prPermissionWrite";
      readonly message: string;
    }
  | {
      readonly hook: "prPermissionWrite";
      readonly clear: true;
    };

interface ExpectedConnectionState {
  readonly phase?: SupervisorConnectionState["phase"];
  readonly generation?: number;
  readonly generationUnchanged?: boolean;
  readonly generationIncreased?: boolean;
  readonly confirmedResumes?: number;
  readonly minConfirmedResumes?: number;
  readonly minAttempt?: number;
  readonly refusedRouteIds?: ReadonlyArray<string>;
  readonly minRefusedRoutes?: number;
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
}

interface ExpectedPrepared {
  readonly targetTag?: ConnectionTarget["_tag"];
  readonly httpBaseUrl?: string;
  readonly httpBaseUrlContains?: string;
  readonly bearerToken?: string;
}

interface ExpectedEntry {
  readonly present?: boolean;
  readonly enabled?: boolean;
  readonly pinned?: boolean;
  readonly label?: string;
  readonly targetTag?: ConnectionTarget["_tag"];
  readonly profileHttpBaseUrl?: string;
  readonly unsupported?: boolean;
  readonly alternateRouteCount?: number;
  readonly hasLearnedBearerRoute?: boolean;
}

interface ExpectedStorage {
  readonly disabled?: boolean;
  readonly hasTargets?: boolean;
  readonly hasServerConfigCache?: boolean;
  readonly ownedDataCleared?: boolean;
  readonly bearerCredential?: {
    readonly connectionId: string;
    readonly token: string;
  };
  readonly learnedProfile?: {
    readonly httpBaseUrlPrefix: string;
    readonly network?: string;
  };
}

interface ExpectedTransport {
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
}

interface HostConnectionContext {
  rememberedGeneration: number | undefined;
  rememberedSocketCount: number | undefined;
  rememberedSocket: FakeWebSocket | undefined;
  rememberedHttpCounts: Map<string, number>;
  phaseWatchFiber: Fiber.Fiber<void, EnvironmentNotRegisteredError> | undefined;
  watchedPhases: Array<SupervisorConnectionState["phase"]>;
  followStreamFiber: Fiber.Fiber<void, never> | undefined;
  followedUrls: Queue.Queue<string> | undefined;
}

const storyContexts = new WeakMap<ClientStoryState, Map<EnvironmentId, HostConnectionContext>>();

const getHostContext = (state: ClientStoryState, box: HostRef): HostConnectionContext => {
  let map = storyContexts.get(state);
  if (map === undefined) {
    map = new Map();
    storyContexts.set(state, map);
  }
  let ctx = map.get(box.environmentId);
  if (ctx === undefined) {
    ctx = {
      rememberedGeneration: undefined,
      rememberedSocketCount: undefined,
      rememberedSocket: undefined,
      rememberedHttpCounts: new Map(),
      phaseWatchFiber: undefined,
      watchedPhases: [],
      followStreamFiber: undefined,
      followedUrls: undefined,
    };
    map.set(box.environmentId, ctx);
  }
  return ctx;
};

const countHttpRequests = (host: FakeHost, pathname: string): number =>
  host.httpRequests.filter((request) => request.pathname === pathname).length;

const makePlatformBearerRegistration = (
  host: FakeHost,
  options: {
    readonly token: string;
    readonly httpBaseUrl?: string;
    readonly connectionId?: string;
  },
) => {
  const httpBaseUrl = options.httpBaseUrl ?? host.httpBaseUrl;
  const parsed = new URL(httpBaseUrl);
  const wsBaseUrl = `${parsed.protocol === "https:" ? "wss:" : "ws:"}//${parsed.host}`;
  const connectionId = options.connectionId ?? `platform:${host.environmentId}`;
  return new BearerConnectionRegistration({
    target: new BearerConnectionTarget({
      environmentId: host.environmentId,
      label: host.descriptor.label,
      connectionId,
    }),
    profile: new BearerConnectionProfile({
      connectionId,
      environmentId: host.environmentId,
      label: host.descriptor.label,
      httpBaseUrl,
      wsBaseUrl,
    }),
    credential: new BearerConnectionCredential({ token: options.token }),
  });
};

export const Connection = {
  setEndpoint(box: HostRef, patch: EndpointPatch): StoryStep {
    return doStep(
      `configure endpoint on ${box.environmentId}${patch.origin ? ` (${patch.origin})` : ""}`,
      (state) => {
        const behavior = state.host(box).endpointBehavior(patch.origin);
        if (patch.httpDelay !== undefined) behavior.httpDelay = patch.httpDelay;
        if (patch.socketOpenDelay !== undefined) behavior.socketOpenDelay = patch.socketOpenDelay;
        if (patch.failSocketOpen !== undefined) behavior.failSocketOpen = patch.failSocketOpen;
        if (patch.suppressPong !== undefined) behavior.suppressPong = patch.suppressPong;
        if (patch.httpSilent !== undefined) behavior.httpSilent = patch.httpSilent;
        if (patch.socketSilent !== undefined) behavior.socketSilent = patch.socketSilent;
      },
    );
  },

  setWebSocketTicketFault(box: HostRef, fault: WebSocketTicketFault): StoryStep {
    return doStep(
      `set ws-ticket fault on ${box.environmentId} (${fault === null ? "cleared" : String(fault.status)})`,
      (state) => {
        state.host(box).setWebSocketTicketFault(fault);
      },
    );
  },

  setAcceptedBearerTokens(box: HostRef, tokens: ReadonlyArray<string> | null): StoryStep {
    return doStep(`set accepted bearer tokens on ${box.environmentId}`, (state) => {
      state.host(box).setAcceptedBearerTokens(tokens);
    });
  },

  setOAuthTokenBehavior(box: HostRef, behavior: OAuthTokenBehavior): StoryStep {
    const modeLabel = typeof behavior === "string" ? behavior : behavior.kind;
    return doStep(`set /oauth/token behavior on ${box.environmentId} -> ${modeLabel}`, (state) => {
      const host = state.host(box);
      if (behavior === "ok") {
        host.setHttpHandler("/oauth/token", undefined);
        return;
      }
      if (behavior === "hang") {
        host.setHttpHandler("/oauth/token", () => Effect.never);
        return;
      }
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
    });
  },

  linkRelayWithFault(
    box: HostRef,
    options: {
      readonly httpBaseUrl?: string;
      readonly status?: "online" | "offline";
      readonly checkedAt?: string;
      readonly connectFault: NonNullable<LinkedRelayEnvironment["connectFault"]>;
    },
  ): StoryStep {
    return doStep(
      `link ${box.environmentId} on relay with ${options.connectFault.kind} fault`,
      (state) => {
        const linked = state.relay.linkHost(state.host(box), {
          ...(options.httpBaseUrl === undefined ? {} : { httpBaseUrl: options.httpBaseUrl }),
          ...(options.status === undefined ? {} : { status: options.status }),
          ...(options.checkedAt === undefined ? {} : { checkedAt: options.checkedAt }),
        });
        linked.connectFault = options.connectFault;
      },
    );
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
        if (linked === undefined) {
          throw new Error(`Relay has no linked host '${box.environmentId}'`);
        }
        linked.descriptor = upgraded;
        linked.checkedAt = options.syncRelayCheckedAt;
      }
    });
  },

  renameHost(box: HostRef, label: string): StoryStep {
    return doStep(`rename ${box.environmentId} to "${label}"`, (state) =>
      Effect.gen(function* () {
        const host = state.host(box);
        const renamed = {
          ...host.serverConfig,
          environment: { ...host.descriptor, label },
        };
        host.serverConfig = renamed;
        host.pushServerConfig({ version: 1, type: "snapshot", config: renamed });
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
      }),
    );
  },

  pushDiscovery(box: HostRef, payload: DiscoveryPayload): StoryStep {
    return doStep(`host ${box.environmentId} pushes discoveryUpdated`, (state) => {
      state.host(box).pushServerConfig({
        version: 1,
        type: "discoveryUpdated",
        payload,
      });
    });
  },

  dropSockets(
    box: HostRef,
    options?: { readonly origin?: string; readonly code?: number; readonly reason?: string },
  ): StoryStep {
    return doStep(`drop sockets on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const host = state.host(box);
        const targetOrigin =
          options?.origin === undefined ? undefined : new URL(options.origin).origin;
        const latest =
          targetOrigin === undefined
            ? host.sockets.at(-1)
            : host.sockets.filter((socket) => socket.origin === targetOrigin).at(-1);
        if (latest !== undefined) {
          while (latest.readyState === FakeWebSocket.CONNECTING) {
            yield* Effect.yieldNow;
          }
        }
        host.dropSockets(options);
      }),
    );
  },

  disconnectWithWakeups(
    box: HostRef,
    wakeups: ReadonlyArray<ConnectionWakeups.ConnectionWakeup>,
  ): StoryStep {
    return doStep(
      `disconnect ${box.environmentId} concurrently with wakeups (${wakeups.join(", ")})`,
      (state) =>
        Effect.gen(function* () {
          for (const wakeup of wakeups) {
            yield* state.platform.emitWakeup(wakeup);
          }
          yield* state.registry().setEnabled(box.environmentId, false);
        }),
    );
  },

  restart(options?: ConnectionLayer.ConnectionLayerOptions): StoryStep {
    return doStep(
      `restart client runtime${options?.routeOrder ? ` (routeOrder=${options.routeOrder})` : ""}`,
      (state) => state.restart(options),
    );
  },

  checkHttpOrigin(box: HostRef): StoryStep {
    return doStep(`trigger checkHttpOrigin on ${box.environmentId}`, (state) =>
      state.registry().run(
        box.environmentId,
        Effect.flatMap(
          EnvironmentSupervisor.EnvironmentSupervisor,
          (sup) => sup.checkHttpOrigin ?? Effect.void,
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
        const entry = (yield* SubscriptionRef.get(state.registry().entries)).get(box.environmentId);
        if (entry === undefined) {
          throw new Error(`No registry entry for '${box.environmentId}'`);
        }
        const reversedIds = connectionRoutes(entry)
          .map((route) => connectionRouteId(route.target))
          .reverse();
        yield* state.registry().reorderRoutes(box.environmentId, reversedIds);
      }),
    );
  },

  setCompatibility(
    box: HostRef,
    compatibility: null | {
      readonly reason: ConnectionBlockedReason;
      readonly detail: string;
      readonly serverUpdateRequired?: boolean;
    },
  ): StoryStep {
    return doStep(
      `set compatibility on ${box.environmentId} -> ${compatibility === null ? "compatible" : compatibility.reason}`,
      (state) =>
        state.registry().setCompatibility(
          box.environmentId,
          compatibility === null
            ? null
            : new ConnectionBlockedError({
                reason: compatibility.reason,
                detail: compatibility.detail,
                ...(compatibility.serverUpdateRequired === undefined
                  ? {}
                  : { serverUpdateRequired: compatibility.serverUpdateRequired }),
              }),
        ),
    );
  },

  setPrRoutingPermission(box: HostRef, permission: PullRequestRoutingPermission): StoryStep {
    return doStep(`set PR routing permission on ${box.environmentId} -> ${permission}`, (state) =>
      Effect.gen(function* () {
        const entry = (yield* SubscriptionRef.get(state.registry().entries)).get(box.environmentId);
        if (entry === undefined) {
          throw new Error(`No registry entry for '${box.environmentId}'`);
        }
        const prPerms = yield* PullRequestRoutingPermissions.pipe(
          Effect.provide(state.runtimeContext()),
        );
        yield* prPerms.set(entry, permission);
      }),
    );
  },

  setPlatformPrimary(
    box: HostRef,
    options?: { readonly label?: string; readonly wsBaseUrl?: string },
  ): StoryStep {
    return doStep(`platform publishes primary takeover for ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const host = state.host(box);
        const primaryReg = new PrimaryConnectionRegistration({
          target: new PrimaryConnectionTarget({
            environmentId: host.environmentId,
            label: options?.label ?? host.descriptor.label,
            httpBaseUrl: host.httpBaseUrl,
            wsBaseUrl: options?.wsBaseUrl ?? host.wsBaseUrl,
          }),
        });
        yield* state.platform.setPlatformRegistrations([primaryReg]);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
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
        yield* state.platform.setPlatformRegistrations([
          makePlatformBearerRegistration(host, options),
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

  injectStorageFault(fault: StorageFault): StoryStep {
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
      if (fault.hook === "credentialPut") {
        state.storage.beforeCredentialPut =
          "clear" in fault
            ? undefined
            : () =>
                Effect.fail(
                  new ConnectionTransientError({
                    reason: "remote-unavailable",
                    detail: fault.message,
                  }),
                );
        return;
      }
      state.storage.beforePrPermissionWrite =
        "clear" in fault
          ? undefined
          : () =>
              Effect.fail(
                new ConnectionTransientError({
                  reason: "remote-unavailable",
                  detail: fault.message,
                }),
              );
    });
  },

  remember(box: HostRef): StoryStep {
    return doStep(`remember counters on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = getHostContext(state, box);
        const host = state.host(box);
        const current = yield* state.currentState(box.environmentId);
        ctx.rememberedGeneration = current?.generation;
        ctx.rememberedSocketCount = host.sockets.length;
        ctx.rememberedSocket = host.sockets.at(-1);
        ctx.rememberedHttpCounts.clear();
        for (const request of host.httpRequests) {
          ctx.rememberedHttpCounts.set(
            request.pathname,
            (ctx.rememberedHttpCounts.get(request.pathname) ?? 0) + 1,
          );
        }
      }),
    );
  },

  watchPhases(box: HostRef): StoryStep {
    return doStep(`watch supervisor phases on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = getHostContext(state, box);
        ctx.watchedPhases = [];
        ctx.phaseWatchFiber = yield* state
          .registry()
          .stateChanges(box.environmentId)
          .pipe(
            Stream.runForEach((next) =>
              Effect.sync(() => {
                ctx.watchedPhases.push(next.phase);
              }),
            ),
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
        const ctx = getHostContext(state, box);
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
        const ctx = getHostContext(state, box);
        const observedUrls = yield* Queue.unbounded<string>();
        const fiber = yield* state
          .registry()
          .followStream(
            box.environmentId,
            Stream.unwrap(
              Effect.gen(function* () {
                const sup = yield* EnvironmentSupervisor.EnvironmentSupervisor;
                return SubscriptionRef.changes(sup.prepared).pipe(
                  Stream.filter(Option.isSome),
                  Stream.map((prepared) => prepared.value.httpBaseUrl),
                );
              }),
            ),
          )
          .pipe(
            Stream.runForEach((url) => Queue.offer(observedUrls, url)),
            Effect.forkScoped,
          );
        ctx.followedUrls = observedUrls;
        ctx.followStreamFiber = fiber;
        if (options?.expectInitialUrl !== undefined) {
          expect(yield* Queue.take(observedUrls)).toBe(options.expectInitialUrl);
        }
      }),
    );
  },

  expectFollowStreamObserved(box: HostRef, expectedUrl: string): StoryStep {
    return expectStep(`${box.environmentId} followStream observed ${expectedUrl}`, (state) =>
      Effect.gen(function* () {
        const ctx = getHostContext(state, box);
        const queue = ctx.followedUrls;
        if (queue === undefined) {
          throw new Error(`No active followStream for '${box.environmentId}'`);
        }
        let sawUrl = false;
        for (let i = 0; i < 6; i += 1) {
          const next = yield* Queue.poll(queue);
          if (Option.isSome(next) && next.value === expectedUrl) {
            sawUrl = true;
            break;
          }
          yield* Effect.yieldNow;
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
    return doStep(`step clock until ${box.environmentId} matches target condition`, (state) =>
      Effect.gen(function* () {
        const allowedPhases =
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
          const phaseOk =
            allowedPhases === undefined || (cur !== undefined && allowedPhases.includes(cur.phase));
          const connectedOk = options.connected !== true || cur?.phase === "connected";
          const urlOk =
            options.preparedUrl === undefined || prep?.httpBaseUrl === options.preparedUrl;
          const urlIncludesOk =
            options.preparedUrlIncludes === undefined ||
            (prep?.httpBaseUrl.startsWith(options.preparedUrlIncludes) ?? false);
          if (phaseOk && connectedOk && urlOk && urlIncludesOk) {
            break;
          }
        }
      }),
    );
  },

  awaitHttpRequests(
    box: HostRef,
    pathname: string,
    options: { readonly count: number; readonly maxYields?: number },
  ): StoryStep {
    return doStep(
      `await ${options.count} ${pathname} request(s) on ${box.environmentId}`,
      (state) =>
        Effect.gen(function* () {
          const host = state.host(box);
          const maxYields = options.maxYields ?? 12;
          for (
            let i = 0;
            i < maxYields && countHttpRequests(host, pathname) < options.count;
            i += 1
          ) {
            yield* Effect.yieldNow;
          }
        }),
    );
  },

  retryIfBackedOff(box: HostRef): StoryStep {
    return doStep(`retry ${box.environmentId} if currently backed off`, (state) =>
      Effect.gen(function* () {
        const current = yield* state.currentState(box.environmentId);
        if (current?.phase === "backoff") {
          yield* state.registry().retryNow(box.environmentId);
          yield* state.awaitState(
            box.environmentId,
            (s) => s.phase === "connecting",
            "retry connecting",
          );
        }
      }),
    );
  },

  pollBackoff(
    box: HostRef,
    options: { readonly interval: Duration.Input; readonly times: number },
  ): StoryStep {
    return doStep(
      `poll backoff on ${box.environmentId} ${options.times}x at ${String(options.interval)}`,
      (state) =>
        Effect.gen(function* () {
          for (let i = 0; i < options.times; i += 1) {
            yield* Effect.yieldNow;
            yield* TestClock.adjust(options.interval);
            yield* Effect.yieldNow;
            yield* state.awaitState(
              box.environmentId,
              (s) => s.phase === "backoff",
              `backoff poll ${i + 1}`,
            );
          }
        }),
    );
  },

  awaitConnected(
    box: HostRef,
    options?: { readonly minGeneration?: number; readonly generationIncreased?: boolean },
  ): StoryStep {
    return doStep(`await ${box.environmentId} connected`, (state) =>
      Effect.gen(function* () {
        const ctx = getHostContext(state, box);
        const prevGen = ctx.rememberedGeneration;
        if (options?.generationIncreased === true && prevGen === undefined) {
          throw new Error(
            `Call Connection.remember(${box.environmentId}) before generationIncreased`,
          );
        }
        yield* state.awaitState(
          box.environmentId,
          (s) =>
            s.phase === "connected" &&
            (options?.minGeneration === undefined || s.generation >= options.minGeneration) &&
            (options?.generationIncreased !== true || s.generation > (prevGen ?? 0)),
          "connected",
        );
      }),
    );
  },

  expectState(box: HostRef, expected: ExpectedConnectionState): StoryStep {
    return expectStep(`${box.environmentId} connection state`, (state) =>
      Effect.gen(function* () {
        const ctx = getHostContext(state, box);
        const current = yield* state.currentState(box.environmentId);
        expect(current).toBeDefined();
        if (current === undefined) return;
        if (expected.phase !== undefined) {
          expect(current.phase).toBe(expected.phase);
        }
        if (expected.generation !== undefined) {
          expect(current.generation).toBe(expected.generation);
        }
        if (expected.generationUnchanged === true) {
          expect(current.generation).toBe(ctx.rememberedGeneration);
        }
        if (expected.generationIncreased === true) {
          expect(current.generation).toBeGreaterThan(ctx.rememberedGeneration ?? 0);
        }
        if (expected.confirmedResumes !== undefined) {
          expect(current.confirmedResumes).toBe(expected.confirmedResumes);
        }
        if (expected.minConfirmedResumes !== undefined) {
          expect(current.confirmedResumes).toBeGreaterThanOrEqual(expected.minConfirmedResumes);
        }
        if (expected.minAttempt !== undefined) {
          expect(current.attempt).toBeGreaterThanOrEqual(expected.minAttempt);
        }
        if (expected.refusedRouteIds !== undefined) {
          expect(current.refusedRouteIds).toEqual(expected.refusedRouteIds);
        }
        if (expected.minRefusedRoutes !== undefined) {
          expect(current.refusedRouteIds.length).toBeGreaterThanOrEqual(expected.minRefusedRoutes);
        }
        if (expected.failure === null) {
          expect(current.lastFailure).toBeNull();
        } else if (expected.failure !== undefined) {
          expect(current.lastFailure).not.toBeNull();
          if (expected.failure.tag !== undefined) {
            expect(current.lastFailure?._tag).toBe(expected.failure.tag);
          }
          if (expected.failure.reason !== undefined) {
            expect(current.lastFailure?.reason).toBe(expected.failure.reason);
          }
          if (expected.failure.failureCause !== undefined) {
            expect(current.lastFailure?.failureCause).toBe(expected.failure.failureCause);
          }
          if (expected.failure.traceId !== undefined) {
            expect(current.lastFailure?.traceId).toBe(expected.failure.traceId);
          }
        }
        if (expected.presented !== undefined) {
          const presented = presentConnectionState(current);
          if (expected.presented.phase !== undefined) {
            if (Array.isArray(expected.presented.phase)) {
              expect(expected.presented.phase).toContain(presented.phase);
            } else {
              expect(presented.phase).toBe(expected.presented.phase);
            }
          }
          if (expected.presented.error !== undefined) {
            expect(presented.error).toBe(expected.presented.error);
          }
          if (expected.presented.traceId !== undefined) {
            expect(presented.traceId).toBe(expected.presented.traceId);
          }
        }
      }),
    );
  },

  expectPrepared(box: HostRef, expected: ExpectedPrepared): StoryStep {
    return expectStep(`${box.environmentId} prepared connection`, (state) =>
      Effect.gen(function* () {
        const prepared = yield* state.currentPrepared(box.environmentId);
        expect(prepared).toBeDefined();
        if (expected.targetTag !== undefined) {
          expect(prepared?.target._tag).toBe(expected.targetTag);
        }
        if (expected.httpBaseUrl !== undefined) {
          expect(prepared?.httpBaseUrl).toBe(expected.httpBaseUrl);
        }
        if (expected.httpBaseUrlContains !== undefined) {
          expect(prepared?.httpBaseUrl).toContain(expected.httpBaseUrlContains);
        }
        if (expected.bearerToken !== undefined) {
          expect(prepared?.httpAuthorization).toEqual({
            _tag: "Bearer",
            token: expected.bearerToken,
          });
        }
      }),
    );
  },

  expectEntry(box: HostRef, expected: ExpectedEntry): StoryStep {
    return expectStep(`${box.environmentId} registry entry`, (state) =>
      Effect.gen(function* () {
        const entries = yield* SubscriptionRef.get(state.registry().entries);
        const entry = entries.get(box.environmentId);
        if (expected.present === false) {
          expect(entry).toBeUndefined();
          return;
        }
        expect(entry).toBeDefined();
        if (entry === undefined) return;
        if (expected.enabled !== undefined) {
          expect(entry.enabled).toBe(expected.enabled);
        }
        if (expected.pinned !== undefined) {
          expect(entry.pinned).toBe(expected.pinned);
        }
        if (expected.label !== undefined) {
          expect(entry.target.label).toBe(expected.label);
        }
        if (expected.targetTag !== undefined) {
          expect(entry.target._tag).toBe(expected.targetTag);
        }
        if (expected.profileHttpBaseUrl !== undefined) {
          expect(
            Option.isSome(entry.profile) &&
              entry.profile.value._tag === "BearerConnectionProfile" &&
              entry.profile.value.httpBaseUrl,
          ).toBe(expected.profileHttpBaseUrl);
        }
        if (expected.unsupported !== undefined) {
          expect(entry.unsupportedReason !== undefined).toBe(expected.unsupported);
        }
        if (expected.alternateRouteCount !== undefined) {
          expect(entry.alternateRoutes ?? []).toHaveLength(expected.alternateRouteCount);
        }
        if (expected.hasLearnedBearerRoute !== undefined) {
          const routes = [
            { target: entry.target, profile: entry.profile },
            ...(entry.alternateRoutes ?? []),
          ];
          const hasLearned = routes.some(
            (route) =>
              Option.isSome(route.profile) &&
              route.profile.value._tag === "BearerConnectionProfile" &&
              route.profile.value.learned === true,
          );
          expect(hasLearned).toBe(expected.hasLearnedBearerRoute);
        }
      }),
    );
  },

  expectStorage(box: HostRef, expected: ExpectedStorage): StoryStep {
    return expectStep(`${box.environmentId} persisted storage`, (state) => {
      if (expected.disabled !== undefined) {
        expect(state.storage.disabledEnvs.has(box.environmentId)).toBe(expected.disabled);
      }
      if (expected.hasTargets !== undefined) {
        expect(state.storage.targetsByEnv.has(box.environmentId)).toBe(expected.hasTargets);
      }
      if (expected.hasServerConfigCache !== undefined) {
        expect(state.storage.serverConfigCache.has(box.environmentId)).toBe(
          expected.hasServerConfigCache,
        );
      }
      if (expected.ownedDataCleared === true) {
        expect(state.storage.ownedDataCleared).toContain(box.environmentId);
      }
      if (expected.bearerCredential !== undefined) {
        const stored = state.storage.credentials.get(expected.bearerCredential.connectionId);
        expect(stored).toEqual(
          new BearerConnectionCredential({ token: expected.bearerCredential.token }),
        );
      }
      if (expected.learnedProfile !== undefined) {
        const learned = Array.from(state.storage.profiles.values()).find(
          (profile) =>
            profile._tag === "BearerConnectionProfile" &&
            profile.learned === true &&
            profile.httpBaseUrl.startsWith(expected.learnedProfile!.httpBaseUrlPrefix),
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

  expectTransport(box: HostRef, expected: ExpectedTransport): StoryStep {
    return expectStep(`${box.environmentId} transport counters`, (state) => {
      const ctx = getHostContext(state, box);
      const host = state.host(box);
      if (expected.relayConnectCalls !== undefined) {
        expect(state.relay.connectCalls).toHaveLength(expected.relayConnectCalls);
      }
      if (expected.socketCount !== undefined) {
        expect(host.sockets).toHaveLength(expected.socketCount);
      }
      if (expected.minSocketCount !== undefined) {
        expect(host.sockets.length).toBeGreaterThanOrEqual(expected.minSocketCount);
      }
      if (expected.socketCountUnchanged === true) {
        expect(host.sockets).toHaveLength(ctx.rememberedSocketCount ?? -1);
      }
      if (expected.allSocketsClosed === true) {
        expect(host.sockets.every((socket) => socket.readyState === FakeWebSocket.CLOSED)).toBe(
          true,
        );
      }
      if (expected.httpRequests !== undefined) {
        const current = countHttpRequests(host, expected.httpRequests.pathname);
        const previous = ctx.rememberedHttpCounts.get(expected.httpRequests.pathname) ?? 0;
        if (expected.httpRequests.count !== undefined) {
          expect(current).toBe(expected.httpRequests.count);
        }
        if (expected.httpRequests.increased === true) {
          expect(current).toBeGreaterThan(previous);
        }
        if (expected.httpRequests.minIncrease !== undefined) {
          expect(current - previous).toBeGreaterThanOrEqual(expected.httpRequests.minIncrease);
        }
      }
    });
  },

  expectPrRoutingPermission(box: HostRef, expected: PullRequestRoutingPermission): StoryStep {
    return expectStep(`${box.environmentId} PR routing permission is ${expected}`, (state) =>
      Effect.gen(function* () {
        const entry = (yield* SubscriptionRef.get(state.registry().entries)).get(box.environmentId);
        if (entry === undefined) {
          throw new Error(`No registry entry for '${box.environmentId}'`);
        }
        const prPerms = yield* PullRequestRoutingPermissions.pipe(
          Effect.provide(state.runtimeContext()),
        );
        expect(yield* prPerms.get(entry)).toBe(expected);
      }),
    );
  },

  expectRemoveRejected(box: HostRef, expectedTag: "PlatformEnvironmentRemovalError"): StoryStep {
    return expectStep(`removing ${box.environmentId} fails with ${expectedTag}`, (state) =>
      Effect.gen(function* () {
        const removeExit = yield* Effect.exit(state.registry().remove(box.environmentId));
        expect(Exit.isFailure(removeExit)).toBe(true);
        if (Exit.isFailure(removeExit)) {
          const reason = removeExit.cause.reasons[0];
          expect(reason?._tag === "Fail" && reason.error._tag === expectedTag).toBe(true);
        }
      }),
    );
  },
};
