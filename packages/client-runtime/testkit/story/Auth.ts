import { EnvironmentId, type ClientConnectionMethod } from "@t3tools/contracts";
import { expect } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as SubscriptionRef from "effect/SubscriptionRef";

import type { AuthorizedRemoteHttpEnvironment } from "../../src/authorization/service.ts";
import * as TokenStore from "../../src/authorization/tokenStore.ts";
import { DpopConnectionCredential } from "../../src/connection/catalog.ts";
import type {
  ConnectionAttemptError,
  ConnectionBlockedError,
  ConnectionTransientError,
} from "../../src/connection/model.ts";
import * as ManagedRelay from "../../src/relay/managedRelay.ts";
import { fetchEnvironmentSessionState } from "../../src/state/session.ts";
import type { FakeHost } from "../FakeHost.ts";
import type { LinkedRelayEnvironment } from "../FakeRelay.ts";
import { doStep, expectStep } from "./Actors.ts";
import type { ClientStoryState, HostRef, StoryStep } from "./Runner.ts";

interface CountSnapshot {
  readonly descriptorFetches: number;
  readonly wsTicketFetches: number;
  readonly tokenExchanges: number;
  readonly hostHttpRequests: number;
  readonly relayConnects: number;
  readonly sockets: number;
}

interface FailureExpectation {
  readonly tag?: ConnectionAttemptError["_tag"];
  readonly reason?: ConnectionBlockedError["reason"] | ConnectionTransientError["reason"];
  readonly failureCause?: string;
  readonly traceId?: string;
}

interface AuthStoryContext {
  readonly attempts: Map<string, Fiber.Fiber<Exit.Exit<unknown, ConnectionAttemptError>>>;
  readonly concurrentBatches: Map<
    string,
    Array<Fiber.Fiber<AuthorizedRemoteHttpEnvironment, ConnectionAttemptError>>
  >;
  readonly relayConnectGates: Map<EnvironmentId, Deferred.Deferred<void>>;
  readonly renewalScopes: Map<string, Scope.Closeable>;
  readonly savedTokens: Map<string, string>;
  readonly countBaselines: Map<EnvironmentId, CountSnapshot>;
  readonly originWsTicketBaselines: Map<string, number>;
}

const storyAuthContexts = new WeakMap<ClientStoryState, AuthStoryContext>();

const getAuthContext = (state: ClientStoryState): AuthStoryContext => {
  let ctx = storyAuthContexts.get(state);
  if (ctx === undefined) {
    ctx = {
      attempts: new Map(),
      concurrentBatches: new Map(),
      relayConnectGates: new Map(),
      renewalScopes: new Map(),
      savedTokens: new Map(),
      countBaselines: new Map(),
      originWsTicketBaselines: new Map(),
    };
    storyAuthContexts.set(state, ctx);
  }
  return ctx;
};

const defaultConnectionId = (ref: HostRef): string =>
  `bearer:${ref.environmentId}:${ref.options.httpBaseUrl}`;

const takeCountSnapshot = (state: ClientStoryState, ref: HostRef): CountSnapshot => {
  const host = state.host(ref);
  return {
    descriptorFetches: host.httpRequests.filter((r) => r.pathname === "/.well-known/t3/environment")
      .length,
    wsTicketFetches: host.httpRequests.filter(
      (r) => r.pathname === "/api/auth/websocket-ticket/rpc",
    ).length,
    tokenExchanges: host.httpRequests.filter((r) => r.pathname === "/oauth/token").length,
    hostHttpRequests: host.httpRequests.length,
    relayConnects: state.relay.connectCalls.length,
    sockets: host.sockets.length,
  };
};

const originWsTicketCount = (state: ClientStoryState, ref: HostRef, origin: string): number =>
  state
    .host(ref)
    .httpRequests.filter(
      (r) => r.url.startsWith(origin) && r.pathname === "/api/auth/websocket-ticket/rpc",
    ).length;

const assertFailureExit = (
  exit: Exit.Exit<unknown, ConnectionAttemptError>,
  expected?: FailureExpectation,
): void => {
  expect(Exit.isFailure(exit)).toBe(true);
  if (!Exit.isFailure(exit) || expected === undefined) return;
  const reason = exit.cause.reasons[0];
  expect(reason?._tag).toBe("Fail");
  if (reason?._tag !== "Fail") return;
  const err = reason.error;
  if (expected.tag !== undefined) {
    expect(err._tag).toBe(expected.tag);
  }
  if (expected.reason !== undefined) {
    expect(err.reason).toBe(expected.reason);
  }
  if (expected.failureCause !== undefined) {
    expect(err._tag).toBe("ConnectionBlockedError");
    if (err._tag === "ConnectionBlockedError") {
      expect(err.failureCause).toBe(expected.failureCause);
    }
  }
  if (expected.traceId !== undefined) {
    expect(err._tag).toBe("ConnectionBlockedError");
    if (err._tag === "ConnectionBlockedError") {
      expect(err.traceId).toBe(expected.traceId);
    }
  }
};

const requireLinkedRelayEnv = (state: ClientStoryState, ref: HostRef): LinkedRelayEnvironment => {
  const linked = state.relay.environments.get(ref.environmentId);
  if (linked === undefined) {
    throw new Error(`Relay has no linked host '${ref.environmentId}'`);
  }
  return linked;
};

const requireAttemptFiber = (state: ClientStoryState, name: string) => {
  const fiber = getAuthContext(state).attempts.get(name);
  if (fiber === undefined) {
    throw new Error(`No auth attempt fiber named '${name}'`);
  }
  return fiber;
};

const requireSavedToken = (state: ClientStoryState, key: string): string => {
  const token = getAuthContext(state).savedTokens.get(key);
  if (token === undefined) {
    throw new Error(`No saved auth token named '${key}'`);
  }
  return token;
};

const createTrackedRenewalScope = Effect.fn("AuthStory.createTrackedRenewalScope")(function* (
  ctx: AuthStoryContext,
  name: string,
) {
  const existing = ctx.renewalScopes.get(name);
  if (existing !== undefined) {
    ctx.renewalScopes.delete(name);
    yield* Scope.close(existing, Exit.void);
  }
  const scope = yield* Scope.make();
  ctx.renewalScopes.set(name, scope);
  yield* Effect.addFinalizer(() =>
    Effect.suspend(() => {
      if (ctx.renewalScopes.get(name) !== scope) return Effect.void;
      ctx.renewalScopes.delete(name);
      return Scope.close(scope, Exit.void);
    }),
  );
  return scope;
});

export const Auth = {
  startBearerAttempt(
    ref: HostRef,
    options: {
      readonly as: string;
      readonly bearerToken?: string;
      readonly connectionMethod?: ClientConnectionMethod;
    },
  ): StoryStep {
    return doStep(`start bearer auth '${options.as}' against ${ref.environmentId}`, (state) =>
      Effect.gen(function* () {
        const host = state.host(ref);
        const fiber = yield* state
          .auth()
          .authorizeBearer({
            expectedEnvironmentId: ref.environmentId,
            httpBaseUrl: host.httpBaseUrl,
            wsBaseUrl: host.wsBaseUrl,
            bearerToken: options.bearerToken ?? "tok",
            connectionMethod: options.connectionMethod ?? "direct",
          })
          .pipe(Effect.exit, Effect.forkScoped);
        getAuthContext(state).attempts.set(options.as, fiber);
      }),
    );
  },

  startDpopHttpAttempt(ref: HostRef, options: { readonly as: string }): StoryStep {
    return doStep(`start DPoP HTTP auth '${options.as}' against ${ref.environmentId}`, (state) =>
      Effect.gen(function* () {
        const fiber = yield* state
          .auth()
          .authorizeDpopHttp({ expectedEnvironmentId: ref.environmentId })
          .pipe(Effect.exit, Effect.forkScoped);
        getAuthContext(state).attempts.set(options.as, fiber);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
      }),
    );
  },

  expectAttemptPending(name: string): StoryStep {
    return expectStep(`auth attempt '${name}' is still pending`, (state) => {
      expect(requireAttemptFiber(state, name).pollUnsafe()).toBeUndefined();
    });
  },

  expectAttemptFailed(name: string, expected?: FailureExpectation): StoryStep {
    return expectStep(`auth attempt '${name}' failed`, (state) =>
      Effect.gen(function* () {
        const exit = yield* Fiber.join(requireAttemptFiber(state, name));
        assertFailureExit(exit, expected);
      }),
    );
  },

  authorizeBearer(
    ref: HostRef,
    options?: {
      readonly bearerToken?: string;
      readonly connectionMethod?: ClientConnectionMethod;
    },
  ): StoryStep {
    return doStep(`authorize bearer on ${ref.environmentId}`, (state) =>
      Effect.gen(function* () {
        const host = state.host(ref);
        yield* state.auth().authorizeBearer({
          expectedEnvironmentId: ref.environmentId,
          httpBaseUrl: host.httpBaseUrl,
          wsBaseUrl: host.wsBaseUrl,
          bearerToken: options?.bearerToken ?? "tok",
          connectionMethod: options?.connectionMethod ?? "direct",
        });
      }),
    );
  },

  expectBearerBlocked(
    ref: HostRef,
    expected: {
      readonly reason: ConnectionBlockedError["reason"];
      readonly bearerToken?: string;
      readonly connectionMethod?: ClientConnectionMethod;
    },
  ): StoryStep {
    return expectStep(`bearer auth on ${ref.environmentId} blocked (${expected.reason})`, (state) =>
      Effect.gen(function* () {
        const host = state.host(ref);
        const exit = yield* Effect.exit(
          state.auth().authorizeBearer({
            expectedEnvironmentId: ref.environmentId,
            httpBaseUrl: host.httpBaseUrl,
            wsBaseUrl: host.wsBaseUrl,
            bearerToken: expected.bearerToken ?? "tok",
            connectionMethod: expected.connectionMethod ?? "direct",
          }),
        );
        assertFailureExit(exit, { tag: "ConnectionBlockedError", reason: expected.reason });
      }),
    );
  },

  rememberCheckedDescriptor(
    ref: HostRef,
    options: {
      readonly keepHost: boolean;
      readonly environmentId?: string;
      readonly none?: boolean;
    },
  ): StoryStep {
    return doStep(`remember checked descriptor for ${ref.environmentId}`, (state) => {
      const host = state.host(ref);
      const descriptor =
        options.none === true
          ? Option.none()
          : Option.some(
              options.environmentId === undefined
                ? host.descriptor
                : {
                    ...host.descriptor,
                    environmentId: EnvironmentId.make(options.environmentId),
                  },
            );
      return state.auth().rememberCheckedDescriptor(host.httpBaseUrl, descriptor, options.keepHost);
    });
  },

  impersonate(ref: HostRef, environmentId: string): StoryStep {
    return doStep(`host ${ref.environmentId} advertises identity '${environmentId}'`, (state) => {
      const host = state.host(ref);
      host.descriptor = {
        ...host.descriptor,
        environmentId: EnvironmentId.make(environmentId),
      };
    });
  },

  restoreIdentity(ref: HostRef): StoryStep {
    return doStep(`restore host ${ref.environmentId} identity`, (state) => {
      const host = state.host(ref);
      host.descriptor = {
        ...host.descriptor,
        environmentId: ref.environmentId,
      };
    });
  },

  impersonateOrigin(ref: HostRef, origin: string, environmentId: string): StoryStep {
    return doStep(`origin ${origin} advertises identity '${environmentId}'`, (state) => {
      const host = state.host(ref);
      host.endpointBehavior(origin).descriptorOverride = {
        ...host.descriptor,
        environmentId: EnvironmentId.make(environmentId),
      };
    });
  },

  restoreOriginIdentity(ref: HostRef, origin: string): StoryStep {
    return doStep(`restore origin ${origin} identity`, (state) => {
      state.host(ref).endpointBehavior(origin).descriptorOverride = null;
    });
  },

  setWsTicketFault(
    ref: HostRef,
    fault: Parameters<FakeHost["setWebSocketTicketFault"]>[0],
  ): StoryStep {
    return doStep(
      `configure WS ticket fault on ${ref.environmentId} (${fault === null ? "clear" : String(fault.status)})`,
      (state) => {
        state.host(ref).setWebSocketTicketFault(fault);
      },
    );
  },

  setTokenExchangeBehavior(
    ref: HostRef,
    behavior: Parameters<FakeHost["setTokenExchangeBehavior"]>[0],
  ): StoryStep {
    return doStep(
      `configure /oauth/token behavior on ${ref.environmentId} (${behavior === null ? "clear" : "fault"})`,
      (state) => {
        state.host(ref).setTokenExchangeBehavior(behavior);
      },
    );
  },

  seedDirectDpop(
    ref: HostRef,
    options: {
      readonly connectionId?: string;
      readonly accessToken: string;
      readonly expiresInMs: number;
    },
  ): StoryStep {
    return doStep(`seed direct DPoP credential for ${ref.environmentId}`, (state) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const connectionId = options.connectionId ?? defaultConnectionId(ref);
        state.storage.credentials.set(
          connectionId,
          new DpopConnectionCredential({
            accessToken: options.accessToken,
            expiresAtEpochMs: now + options.expiresInMs,
          }),
        );
      }),
    );
  },

  authorizeDirectDpop(
    ref: HostRef,
    options?: {
      readonly connectionId?: string;
      readonly expectHttpAuthTag?: "Dpop" | "Bearer";
      readonly expectRenewedFrom?: string;
    },
  ): StoryStep {
    return doStep(`authorize direct DPoP on ${ref.environmentId}`, (state) =>
      Effect.gen(function* () {
        const host = state.host(ref);
        const connectionId = options?.connectionId ?? defaultConnectionId(ref);
        const prepared = yield* state.auth().authorizeDirectDpop({
          connectionId,
          expectedEnvironmentId: ref.environmentId,
          httpBaseUrl: host.httpBaseUrl,
          wsBaseUrl: host.wsBaseUrl,
        });
        if (options?.expectHttpAuthTag !== undefined) {
          expect(prepared.httpAuthorization?._tag).toBe(options.expectHttpAuthTag);
        }
        if (options?.expectRenewedFrom !== undefined) {
          const renewedCred = state.storage.credentials.get(connectionId);
          expect(renewedCred?._tag).toBe("DpopConnectionCredential");
          if (renewedCred?._tag === "DpopConnectionCredential") {
            expect(renewedCred.accessToken).not.toBe(options.expectRenewedFrom);
          }
        }
      }),
    );
  },

  expectDirectDpopBlocked(
    ref: HostRef,
    expected: {
      readonly connectionId?: string;
      readonly reason?: ConnectionBlockedError["reason"];
      readonly failureCause?: string;
      readonly traceId?: string;
    },
  ): StoryStep {
    return expectStep(
      `direct DPoP on ${ref.environmentId} blocked (${expected.failureCause ?? expected.reason ?? "blocked"})`,
      (state) =>
        Effect.gen(function* () {
          const host = state.host(ref);
          const connectionId = expected.connectionId ?? defaultConnectionId(ref);
          const exit = yield* Effect.exit(
            state.auth().authorizeDirectDpop({
              connectionId,
              expectedEnvironmentId: ref.environmentId,
              httpBaseUrl: host.httpBaseUrl,
              wsBaseUrl: host.wsBaseUrl,
            }),
          );
          assertFailureExit(exit, {
            tag: "ConnectionBlockedError",
            ...(expected.reason === undefined ? {} : { reason: expected.reason }),
            ...(expected.failureCause === undefined ? {} : { failureCause: expected.failureCause }),
            ...(expected.traceId === undefined ? {} : { traceId: expected.traceId }),
          });
        }),
    );
  },

  expectDirectDpopRenewed(
    ref: HostRef,
    options: { readonly connectionId?: string; readonly previousToken: string },
  ): StoryStep {
    return expectStep(`direct DPoP credential renewed for ${ref.environmentId}`, (state) => {
      const connectionId = options.connectionId ?? defaultConnectionId(ref);
      const renewed = state.storage.credentials.get(connectionId);
      expect(renewed?._tag).toBe("DpopConnectionCredential");
      if (renewed?._tag === "DpopConnectionCredential") {
        expect(renewed.accessToken).not.toBe(options.previousToken);
      }
    });
  },

  expireRelayDpop(ref: HostRef, options: { readonly accessToken: string }): StoryStep {
    return doStep(`expire cached relay DPoP token for ${ref.environmentId}`, (state) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const cached = state.storage.dpopTokens.get(ref.environmentId);
        expect(cached).toBeDefined();
        if (cached === undefined) return;
        state.storage.dpopTokens.set(
          ref.environmentId,
          new TokenStore.RemoteDpopAccessToken({
            ...cached,
            accessToken: options.accessToken,
            expiresAtEpochMs: now - 1_000,
          }),
        );
      }),
    );
  },

  setRelayDpopExpiry(ref: HostRef, options: { readonly expiresInMs: number }): StoryStep {
    return doStep(`set relay DPoP expiry for ${ref.environmentId}`, (state) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const cached = state.storage.dpopTokens.get(ref.environmentId);
        expect(cached).toBeDefined();
        if (cached === undefined) return;
        state.storage.dpopTokens.set(
          ref.environmentId,
          new TokenStore.RemoteDpopAccessToken({
            ...cached,
            expiresAtEpochMs: now + options.expiresInMs,
          }),
        );
      }),
    );
  },

  clearRelayDpop(ref: HostRef): StoryStep {
    return doStep(`clear cached relay DPoP token for ${ref.environmentId}`, (state) => {
      state.storage.dpopTokens.delete(ref.environmentId);
    });
  },

  rememberRelayDpopToken(ref: HostRef, as: string): StoryStep {
    return doStep(`remember relay DPoP token '${as}' for ${ref.environmentId}`, (state) => {
      const token = state.storage.dpopTokens.get(ref.environmentId)?.accessToken;
      if (token === undefined) {
        throw new Error(`No cached relay DPoP token for '${ref.environmentId}'`);
      }
      getAuthContext(state).savedTokens.set(as, token);
    });
  },

  expectRelayDpopToken(ref: HostRef, options: { readonly sameAs: string }): StoryStep {
    return expectStep(`relay DPoP token matches '${options.sameAs}'`, (state) => {
      expect(state.storage.dpopTokens.get(ref.environmentId)?.accessToken).toBe(
        requireSavedToken(state, options.sameAs),
      );
    });
  },

  expectNoRelayDpop(ref: HostRef): StoryStep {
    return expectStep(`no relay DPoP token cached for ${ref.environmentId}`, (state) => {
      expect(state.storage.dpopTokens.has(ref.environmentId)).toBe(false);
    });
  },

  fetchSessionState(
    ref: HostRef,
    options: { readonly expectAuthenticated?: boolean; readonly expectFailure?: boolean },
  ): StoryStep {
    return doStep(`fetch HTTP session state on ${ref.environmentId}`, (state) =>
      Effect.gen(function* () {
        const prepared = yield* state.currentPrepared(ref.environmentId);
        if (prepared === undefined) {
          throw new Error(`No prepared connection for '${ref.environmentId}'`);
        }
        const signer = yield* ManagedRelay.ManagedRelayDpopSigner.pipe(
          Effect.provide(state.runtimeContext()),
        );
        const call = fetchEnvironmentSessionState({
          prepared,
          signer: Option.some(signer),
          remoteAuthorization: Option.some(state.auth()),
        }).pipe(Effect.provide(state.runtimeContext()));

        if (options.expectFailure === true) {
          const exit = yield* Effect.exit(call);
          expect(Exit.isFailure(exit)).toBe(true);
          return;
        }
        const sessionState = yield* call;
        if (options.expectAuthenticated !== undefined) {
          expect(sessionState.authenticated).toBe(options.expectAuthenticated);
        }
      }),
    );
  },

  authorizeDpop(
    ref: HostRef,
    options?: {
      readonly directEndpoint?: { readonly httpBaseUrl: string; readonly wsBaseUrl: string };
      readonly expectHttpBaseUrl?: string;
    },
  ): StoryStep {
    return doStep(`authorize DPoP on ${ref.environmentId}`, (state) =>
      Effect.gen(function* () {
        const prepared = yield* state.auth().authorizeDpop({
          expectedEnvironmentId: ref.environmentId,
          ...(options?.directEndpoint === undefined
            ? {}
            : { directEndpoint: options.directEndpoint }),
        });
        if (options?.expectHttpBaseUrl !== undefined) {
          expect(prepared.httpBaseUrl).toBe(options.expectHttpBaseUrl);
        }
      }),
    );
  },

  expectAuthorizeDpopFailed(
    ref: HostRef,
    options?: FailureExpectation & {
      readonly directEndpoint?: { readonly httpBaseUrl: string; readonly wsBaseUrl: string };
    },
  ): StoryStep {
    return expectStep(`authorize DPoP fails on ${ref.environmentId}`, (state) =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit(
          state.auth().authorizeDpop({
            expectedEnvironmentId: ref.environmentId,
            ...(options?.directEndpoint === undefined
              ? {}
              : { directEndpoint: options.directEndpoint }),
          }),
        );
        assertFailureExit(exit, options);
      }),
    );
  },

  authorizeDpopHttp(
    ref: HostRef,
    options?: {
      readonly rejectedAccessToken?: string;
      readonly saveTokenAs?: string;
      readonly expectSameTokenAs?: string;
      readonly expectDifferentTokenFrom?: string;
      readonly expectTruthyToken?: boolean;
    },
  ): StoryStep {
    return doStep(`authorize DPoP HTTP on ${ref.environmentId}`, (state) =>
      Effect.gen(function* () {
        const result = yield* state.auth().authorizeDpopHttp({
          expectedEnvironmentId: ref.environmentId,
          ...(options?.rejectedAccessToken === undefined
            ? {}
            : { rejectedAccessToken: options.rejectedAccessToken }),
        });
        const token = result.httpAuthorization.accessToken;
        if (options?.expectTruthyToken === true) {
          expect(token).toBeTruthy();
        }
        if (options?.expectSameTokenAs !== undefined) {
          expect(token).toBe(requireSavedToken(state, options.expectSameTokenAs));
        }
        if (options?.expectDifferentTokenFrom !== undefined) {
          expect(token).not.toBe(requireSavedToken(state, options.expectDifferentTokenFrom));
        }
        if (options?.saveTokenAs !== undefined) {
          getAuthContext(state).savedTokens.set(options.saveTokenAs, token);
        }
      }),
    );
  },

  expectAuthorizeDpopHttpFailed(ref: HostRef, expected?: FailureExpectation): StoryStep {
    return expectStep(`authorize DPoP HTTP fails on ${ref.environmentId}`, (state) =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit(
          state.auth().authorizeDpopHttp({ expectedEnvironmentId: ref.environmentId }),
        );
        assertFailureExit(exit, expected);
      }),
    );
  },

  startConcurrentDpopHttp(
    ref: HostRef,
    options: { readonly as: string; readonly count: number },
  ): StoryStep {
    return doStep(
      `start ${options.count} concurrent DPoP HTTP requests '${options.as}' on ${ref.environmentId}`,
      (state) =>
        Effect.gen(function* () {
          const fibers = yield* Effect.forEach(Array.from({ length: options.count }), () =>
            state
              .auth()
              .authorizeDpopHttp({ expectedEnvironmentId: ref.environmentId })
              .pipe(Effect.forkScoped),
          );
          getAuthContext(state).concurrentBatches.set(options.as, fibers);
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
        }),
    );
  },

  interruptConcurrentInitiator(name: string): StoryStep {
    return doStep(`interrupt initiator of concurrent batch '${name}'`, (state) =>
      Effect.gen(function* () {
        const fibers = getAuthContext(state).concurrentBatches.get(name);
        if (fibers === undefined || fibers.length === 0) {
          throw new Error(`No concurrent DPoP HTTP batch named '${name}'`);
        }
        const initiator = fibers[0]!;
        getAuthContext(state).concurrentBatches.set(name, fibers.slice(1));
        yield* Fiber.interrupt(initiator);
      }),
    );
  },

  expectConcurrentDpopHttpSharedToken(
    name: string,
    options: { readonly expectedCount: number; readonly saveTokenAs?: string },
  ): StoryStep {
    return expectStep(
      `concurrent batch '${name}' (${options.expectedCount} waiters) shares one token`,
      (state) =>
        Effect.gen(function* () {
          const fibers = getAuthContext(state).concurrentBatches.get(name);
          if (fibers === undefined) {
            throw new Error(`No concurrent DPoP HTTP batch named '${name}'`);
          }
          const results = yield* Effect.forEach(fibers, Fiber.join);
          expect(results).toHaveLength(options.expectedCount);
          const tokens = results.map((r) => r.httpAuthorization.accessToken);
          expect(new Set(tokens).size).toBe(1);
          if (options.saveTokenAs !== undefined && tokens[0] !== undefined) {
            getAuthContext(state).savedTokens.set(options.saveTokenAs, tokens[0]);
          }
        }),
    );
  },

  expectConcurrentDpopHttpAllFail(ref: HostRef, options: { readonly count: number }): StoryStep {
    return expectStep(
      `${options.count} concurrent DPoP HTTP requests all fail on ${ref.environmentId}`,
      (state) =>
        Effect.gen(function* () {
          const exits = yield* Effect.all(
            Array.from({ length: options.count }, () =>
              state
                .auth()
                .authorizeDpopHttp({ expectedEnvironmentId: ref.environmentId })
                .pipe(Effect.exit),
            ),
            { concurrency: "unbounded" },
          );
          expect(exits.every(Exit.isFailure)).toBe(true);
        }),
    );
  },

  gateRelayConnect(ref: HostRef): StoryStep {
    return doStep(`gate relay /connect for ${ref.environmentId}`, (state) =>
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>();
        requireLinkedRelayEnv(state, ref).connectFault = { kind: "gate", gate };
        getAuthContext(state).relayConnectGates.set(ref.environmentId, gate);
      }),
    );
  },

  releaseRelayConnect(ref: HostRef): StoryStep {
    return doStep(`release relay /connect gate for ${ref.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = getAuthContext(state);
        const gate = ctx.relayConnectGates.get(ref.environmentId);
        if (gate === undefined) {
          throw new Error(`No relay /connect gate active for '${ref.environmentId}'`);
        }
        ctx.relayConnectGates.delete(ref.environmentId);
        requireLinkedRelayEnv(state, ref).connectFault = null;
        yield* Deferred.succeed(gate, undefined);
      }),
    );
  },

  setRelayConnectFault(
    ref: HostRef,
    fault: Exclude<LinkedRelayEnvironment["connectFault"], undefined>,
  ): StoryStep {
    return doStep(
      `set relay /connect fault on ${ref.environmentId} (${fault === null ? "clear" : fault.kind})`,
      (state) => {
        requireLinkedRelayEnv(state, ref).connectFault = fault;
      },
    );
  },

  rotateRelayEndpoint(
    ref: HostRef,
    endpoint: { readonly httpBaseUrl: string; readonly wsBaseUrl: string },
  ): StoryStep {
    return doStep(
      `rotate relay endpoint for ${ref.environmentId} to ${endpoint.httpBaseUrl}`,
      (state) => {
        const linked = requireLinkedRelayEnv(state, ref);
        linked.endpoint = {
          ...linked.endpoint,
          httpBaseUrl: endpoint.httpBaseUrl,
          wsBaseUrl: endpoint.wsBaseUrl,
        };
      },
    );
  },

  setRelayConnectEnvironmentIdOverride(ref: HostRef, environmentId: string | undefined): StoryStep {
    return doStep(
      `set relay /connect environmentId override on ${ref.environmentId} (${environmentId ?? "clear"})`,
      (state) => {
        requireLinkedRelayEnv(state, ref).connectEnvironmentIdOverride =
          environmentId === undefined ? undefined : EnvironmentId.make(environmentId);
      },
    );
  },

  signOutCloudOnly(): StoryStep {
    return doStep("sign out cloud account (mid-flight)", (state) => {
      state.platform.signOutCloud();
    });
  },

  setCloudPending(): StoryStep {
    return doStep("set cloud session to pending", (state) => {
      state.platform.setCloudPending();
    });
  },

  startProactiveRelayRenewal(ref: HostRef, options: { readonly as: string }): StoryStep {
    return doStep(`start proactive relay DPoP renewal '${options.as}'`, (state) =>
      Effect.gen(function* () {
        const cached = state.storage.dpopTokens.get(ref.environmentId);
        if (cached === undefined) {
          throw new Error(`No cached relay DPoP token for '${ref.environmentId}'`);
        }
        const ctx = getAuthContext(state);
        const scope = yield* createTrackedRenewalScope(ctx, options.as);
        yield* state
          .auth()
          .renewDpopBeforeExpiry({
            expectedEnvironmentId: ref.environmentId,
            expiresAtEpochMs: cached.expiresAtEpochMs,
          })
          .pipe(Effect.forkIn(scope));
        yield* Effect.yieldNow;
      }),
    );
  },

  startProactiveDirectRenewal(
    ref: HostRef,
    options: { readonly as: string; readonly connectionId?: string },
  ): StoryStep {
    return doStep(`start proactive direct DPoP renewal '${options.as}'`, (state) =>
      Effect.gen(function* () {
        const connectionId = options.connectionId ?? defaultConnectionId(ref);
        const cred = state.storage.credentials.get(connectionId);
        if (cred?._tag !== "DpopConnectionCredential") {
          throw new Error(`No direct DPoP credential seeded for '${connectionId}'`);
        }
        const ctx = getAuthContext(state);
        const scope = yield* createTrackedRenewalScope(ctx, options.as);
        yield* state
          .auth()
          .renewDpopBeforeExpiry({
            expectedEnvironmentId: ref.environmentId,
            expiresAtEpochMs: cred.expiresAtEpochMs,
            directConnection: {
              connectionId,
              httpBaseUrl: state.host(ref).httpBaseUrl,
            },
          })
          .pipe(Effect.forkIn(scope));
        yield* Effect.yieldNow;
      }),
    );
  },

  stopProactiveRenewal(name: string): StoryStep {
    return doStep(`stop proactive renewal '${name}'`, (state) =>
      Effect.gen(function* () {
        const ctx = getAuthContext(state);
        const scope = ctx.renewalScopes.get(name);
        if (scope === undefined) return;
        ctx.renewalScopes.delete(name);
        yield* Scope.close(scope, Exit.void);
      }),
    );
  },

  rememberCounts(ref: HostRef, options?: { readonly origin?: string }): StoryStep {
    return doStep(`remember request counts for ${ref.environmentId}`, (state) => {
      const ctx = getAuthContext(state);
      ctx.countBaselines.set(ref.environmentId, takeCountSnapshot(state, ref));
      if (options?.origin !== undefined) {
        ctx.originWsTicketBaselines.set(
          `${ref.environmentId}::${options.origin}`,
          originWsTicketCount(state, ref, options.origin),
        );
      }
    });
  },

  expectCounts(
    ref: HostRef,
    expected: {
      readonly descriptorFetchesDelta?: number;
      readonly wsTicketFetchesDelta?: number;
      readonly tokenExchangesDelta?: number;
      readonly tokenExchangesGreaterThan?: number;
      readonly hostHttpRequestsDelta?: number;
      readonly relayConnectsDelta?: number;
      readonly socketsDelta?: number;
      readonly origin?: string;
    },
  ): StoryStep {
    return expectStep(`verify request counts for ${ref.environmentId}`, (state) => {
      const ctx = getAuthContext(state);
      const baseline = ctx.countBaselines.get(ref.environmentId);
      if (baseline === undefined) {
        throw new Error(`Call Auth.rememberCounts(${ref.environmentId}) first`);
      }
      const current = takeCountSnapshot(state, ref);
      if (expected.descriptorFetchesDelta !== undefined) {
        expect(current.descriptorFetches - baseline.descriptorFetches).toBe(
          expected.descriptorFetchesDelta,
        );
      }
      if (expected.wsTicketFetchesDelta !== undefined) {
        if (expected.origin !== undefined) {
          const originBaseline =
            ctx.originWsTicketBaselines.get(`${ref.environmentId}::${expected.origin}`) ?? 0;
          expect(originWsTicketCount(state, ref, expected.origin) - originBaseline).toBe(
            expected.wsTicketFetchesDelta,
          );
        } else {
          expect(current.wsTicketFetches - baseline.wsTicketFetches).toBe(
            expected.wsTicketFetchesDelta,
          );
        }
      }
      if (expected.tokenExchangesDelta !== undefined) {
        expect(current.tokenExchanges - baseline.tokenExchanges).toBe(expected.tokenExchangesDelta);
      }
      if (expected.tokenExchangesGreaterThan !== undefined) {
        expect(current.tokenExchanges - baseline.tokenExchanges).toBeGreaterThan(
          expected.tokenExchangesGreaterThan,
        );
      }
      if (expected.hostHttpRequestsDelta !== undefined) {
        expect(current.hostHttpRequests - baseline.hostHttpRequests).toBe(
          expected.hostHttpRequestsDelta,
        );
      }
      if (expected.relayConnectsDelta !== undefined) {
        expect(current.relayConnects - baseline.relayConnects).toBe(expected.relayConnectsDelta);
      }
      if (expected.socketsDelta !== undefined) {
        expect(current.sockets - baseline.sockets).toBe(expected.socketsDelta);
      }
    });
  },

  expectRegistryState(expected: {
    readonly present?: ReadonlyArray<HostRef>;
    readonly absent?: ReadonlyArray<HostRef>;
    readonly removedTombstones?: ReadonlyArray<HostRef>;
    readonly removedTombstonesEmpty?: boolean;
  }): StoryStep {
    return expectStep("verify registry entries and removal tombstones", (state) =>
      Effect.gen(function* () {
        const entries = yield* SubscriptionRef.get(state.registry().entries);
        for (const ref of expected.present ?? []) {
          expect(entries.has(ref.environmentId)).toBe(true);
        }
        for (const ref of expected.absent ?? []) {
          expect(entries.has(ref.environmentId)).toBe(false);
        }
        for (const ref of expected.removedTombstones ?? []) {
          expect(state.storage.removedEnvs.has(ref.environmentId)).toBe(true);
        }
        if (expected.removedTombstonesEmpty === true) {
          expect(state.storage.removedEnvs.size).toBe(0);
        }
      }),
    );
  },
};
