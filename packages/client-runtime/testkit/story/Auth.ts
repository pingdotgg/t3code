import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { expect } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { DpopConnectionCredential } from "../../src/connection/catalog.ts";
import type {
  ConnectionAttemptError,
  ConnectionBlockedError,
  ConnectionTransientError,
} from "../../src/connection/model.ts";
import * as DpopSigner from "../../src/authorization/dpopSigner.ts";
import { fetchEnvironmentSessionState } from "../../src/state/session.ts";
import type { FakeHost } from "../FakeHost.ts";
import { doStep, expectStep } from "./Actors.ts";
import { createStoryStore, type ClientStoryState, type HostRef, type StoryStep } from "./Runner.ts";

interface CountSnapshot {
  readonly descriptorFetches: number;
  readonly wsTicketFetches: number;
  readonly tokenExchanges: number;
  readonly hostHttpRequests: number;
  readonly sockets: number;
}

interface FailureExpectation {
  readonly tag?: ConnectionAttemptError["_tag"];
  readonly reason?: ConnectionBlockedError["reason"] | ConnectionTransientError["reason"];
  readonly failureCause?: string;
  readonly traceId?: string;
}

type AuthorizeOptions = (
  | {
      readonly mode: "bearer";
      readonly bearerToken?: string;
      readonly connectionMethod?: "direct" | "ssh";
    }
  | {
      readonly mode: "direct-dpop";
      readonly connectionId?: string;
      readonly expectHttpAuthTag?: "Dpop" | "Bearer";
      readonly expectRenewedFrom?: string;
    }
  | {
      readonly mode: "dpop-http";
      readonly rejectedAccessToken?: string;
      readonly saveTokenAs?: string;
      readonly expectSameTokenAs?: string;
      readonly expectDifferentTokenFrom?: string;
      readonly expectTruthyToken?: boolean;
    }
) & { readonly expectFailure?: FailureExpectation };

const authStore = createStoryStore(() => ({
  attempts: new Map<string, Array<Fiber.Fiber<Exit.Exit<unknown, ConnectionAttemptError>>>>(),
  tokenExchangeGates: new Map<EnvironmentId, Deferred.Deferred<void>>(),
  savedTokens: new Map<string, string>(),
  countBaselines: new Map<EnvironmentId, CountSnapshot>(),
  originWsTicketBaselines: new Map<string, number>(),
}));

const defaultConnectionId = (ref: HostRef): string =>
  `bearer:${ref.environmentId}:${ref.options.httpBaseUrl}`;

const directConnection = (state: ClientStoryState, ref: HostRef) => ({
  connectionId: defaultConnectionId(ref),
  httpBaseUrl: state.host(ref).httpBaseUrl,
});

const takeCountSnapshot = (state: ClientStoryState, ref: HostRef): CountSnapshot => {
  const host = state.host(ref);
  const byPath = (path: string) => host.httpRequests.filter((r) => r.pathname === path).length;
  return {
    descriptorFetches: byPath("/.well-known/t3/environment"),
    wsTicketFetches: byPath("/api/auth/websocket-ticket/rpc"),
    tokenExchanges: byPath("/oauth/token"),
    hostHttpRequests: host.httpRequests.length,
    sockets: host.sockets.length,
  };
};

const originWsTicketCount = (state: ClientStoryState, ref: HostRef, origin: string): number =>
  state
    .host(ref)
    .httpRequests.filter(
      (r) => r.url.startsWith(origin) && r.pathname === "/api/auth/websocket-ticket/rpc",
    ).length;

const requireKey = <K, V>(map: Map<K, V>, key: K, label: string): V => {
  const value = map.get(key);
  if (value === undefined) throw new Error(`${label} '${String(key)}' not found`);
  return value;
};

const assertFailureExit = (
  exit: Exit.Exit<unknown, ConnectionAttemptError>,
  expected?: FailureExpectation,
): void => {
  expect(Exit.isFailure(exit)).toBe(true);
  if (!Exit.isFailure(exit) || expected === undefined) return;
  const reason = exit.cause.reasons[0];
  expect(reason?._tag).toBe("Fail");
  if (reason?._tag !== "Fail") return;
  const { tag, ...rest } = expected;
  const match: Record<string, unknown> = { ...rest };
  if (tag !== undefined) match._tag = tag;
  if (Object.keys(match).length > 0) expect(reason.error).toMatchObject(match);
};

const assertDirectDpopRenewed = (
  state: ClientStoryState,
  connectionId: string,
  previousToken: string,
): void => {
  const cred = state.storage.credentials.get(connectionId);
  expect(cred?._tag).toBe("DpopConnectionCredential");
  if (cred?._tag === "DpopConnectionCredential") expect(cred.accessToken).not.toBe(previousToken);
};

const runAuthCall = <A>(
  effect: Effect.Effect<A, ConnectionAttemptError>,
  expectFailure?: FailureExpectation,
  onSuccess?: (value: A) => void,
): Effect.Effect<void, ConnectionAttemptError> =>
  expectFailure !== undefined
    ? Effect.exit(effect).pipe(Effect.map((exit) => assertFailureExit(exit, expectFailure)))
    : effect.pipe(Effect.map((value) => onSuccess?.(value)));

const COUNT_KEYS = [
  ["descriptorFetches", "descriptorFetchesDelta"],
  ["tokenExchanges", "tokenExchangesDelta"],
  ["hostHttpRequests", "hostHttpRequestsDelta"],
  ["sockets", "socketsDelta"],
] as const;

export const Auth = {
  setIdentity(
    ref: HostRef,
    environmentId: EnvironmentId | string | null,
    options?: { readonly origin?: string },
  ): StoryStep {
    return doStep(
      `set identity for ${options?.origin ?? ref.environmentId} -> ${environmentId ?? "original"}`,
      (state) => {
        const host = state.host(ref);
        const nextId =
          environmentId === null
            ? ref.environmentId
            : typeof environmentId === "string"
              ? EnvironmentId.make(environmentId)
              : environmentId;
        if (options?.origin !== undefined) {
          host.endpointBehavior(options.origin).descriptorOverride =
            environmentId === null ? null : { ...host.descriptor, environmentId: nextId };
        } else {
          host.descriptor = { ...host.descriptor, environmentId: nextId };
        }
      },
    );
  },

  setHostFault(
    ref: HostRef,
    patch: {
      readonly wsTicket?: Parameters<FakeHost["setWebSocketTicketFault"]>[0];
      readonly tokenExchange?: Parameters<FakeHost["setTokenExchangeBehavior"]>[0];
    },
  ): StoryStep {
    return doStep(`configure host auth fault on ${ref.environmentId}`, (state) => {
      const host = state.host(ref);
      if (patch.wsTicket !== undefined) host.setWebSocketTicketFault(patch.wsTicket);
      if (patch.tokenExchange !== undefined) host.setTokenExchangeBehavior(patch.tokenExchange);
    });
  },

  gateTokenExchange(ref: HostRef, gate: "hold" | "release"): StoryStep {
    return doStep(`${gate} /oauth/token on ${ref.environmentId}`, (state) =>
      Effect.gen(function* () {
        const gates = authStore.get(state).tokenExchangeGates;
        if (gate === "hold") {
          const held = yield* Deferred.make<void>();
          gates.set(ref.environmentId, held);
          state.host(ref).setTokenExchangeBehavior({
            gate: held,
            requests: yield* Queue.unbounded<number>(),
          });
          return;
        }
        const held = requireKey(gates, ref.environmentId, "Token exchange gate");
        gates.delete(ref.environmentId);
        state.host(ref).setTokenExchangeBehavior(null);
        yield* Deferred.succeed(held, undefined);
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
                : { ...host.descriptor, environmentId: EnvironmentId.make(options.environmentId) },
            );
      return state.auth().rememberCheckedDescriptor(host.httpBaseUrl, descriptor, options.keepHost);
    });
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
      Effect.map(Clock.currentTimeMillis, (now) => {
        state.storage.credentials.set(
          options.connectionId ?? defaultConnectionId(ref),
          new DpopConnectionCredential({
            accessToken: options.accessToken,
            expiresAtEpochMs: now + options.expiresInMs,
          }),
        );
      }),
    );
  },

  expectDpopCache(
    ref: HostRef,
    expected: {
      readonly directRenewedFrom?: string;
      readonly connectionId?: string;
    },
  ): StoryStep {
    return expectStep(`verify cached DPoP state for ${ref.environmentId}`, (state) => {
      if (expected.directRenewedFrom !== undefined) {
        assertDirectDpopRenewed(
          state,
          expected.connectionId ?? defaultConnectionId(ref),
          expected.directRenewedFrom,
        );
      }
    });
  },

  authorize(ref: HostRef, options: AuthorizeOptions): StoryStep {
    return doStep(`authorize (${options.mode}) on ${ref.environmentId}`, (state) => {
      const host = state.host(ref);
      switch (options.mode) {
        case "bearer":
          return runAuthCall(
            state.auth().authorizeBearer({
              expectedEnvironmentId: ref.environmentId,
              httpBaseUrl: host.httpBaseUrl,
              wsBaseUrl: host.wsBaseUrl,
              bearerToken: options.bearerToken ?? "tok",
              connectionMethod: options.connectionMethod ?? "direct",
            }),
            options.expectFailure,
          );
        case "direct-dpop": {
          const connectionId = options.connectionId ?? defaultConnectionId(ref);
          return runAuthCall(
            state.auth().authorizeDirectDpop({
              connectionId,
              expectedEnvironmentId: ref.environmentId,
              httpBaseUrl: host.httpBaseUrl,
              wsBaseUrl: host.wsBaseUrl,
            }),
            options.expectFailure,
            (prepared) => {
              if (options.expectHttpAuthTag !== undefined) {
                expect(prepared.httpAuthorization?._tag).toBe(options.expectHttpAuthTag);
              }
              if (options.expectRenewedFrom !== undefined) {
                assertDirectDpopRenewed(state, connectionId, options.expectRenewedFrom);
              }
            },
          );
        }
        case "dpop-http":
          return runAuthCall(
            state
              .auth()
              .authorizeDirectDpopHttp(directConnection(state, ref), options.rejectedAccessToken),
            options.expectFailure,
            (result) => {
              const token = result.accessToken;
              const saved = authStore.get(state).savedTokens;
              if (options.expectTruthyToken === true) expect(token).toBeTruthy();
              if (options.expectSameTokenAs !== undefined) {
                expect(token).toBe(requireKey(saved, options.expectSameTokenAs, "Saved token"));
              }
              if (options.expectDifferentTokenFrom !== undefined) {
                expect(token).not.toBe(
                  requireKey(saved, options.expectDifferentTokenFrom, "Saved token"),
                );
              }
              if (options.saveTokenAs !== undefined) saved.set(options.saveTokenAs, token);
            },
          );
      }
    });
  },

  fetchSessionState(
    ref: HostRef,
    options: { readonly expectAuthenticated?: boolean; readonly expectFailure?: boolean },
  ): StoryStep {
    return doStep(`fetch HTTP session state on ${ref.environmentId}`, (state) =>
      Effect.gen(function* () {
        const prepared = yield* state.currentPrepared(ref.environmentId);
        if (prepared === undefined)
          throw new Error(`No prepared connection for '${ref.environmentId}'`);
        const signer = yield* DpopSigner.DpopSigner.pipe(Effect.provide(state.runtimeContext()));
        const call = fetchEnvironmentSessionState({
          prepared,
          signer: Option.some(signer),
          remoteAuthorization: Option.some(state.auth()),
        }).pipe(Effect.provide(state.runtimeContext()));
        if (options.expectFailure === true) {
          expect(Exit.isFailure(yield* Effect.exit(call))).toBe(true);
          return;
        }
        const sessionState = yield* call;
        if (options.expectAuthenticated !== undefined) {
          expect(sessionState.authenticated).toBe(options.expectAuthenticated);
        }
      }),
    );
  },

  startAttempt(
    ref: HostRef,
    options: {
      readonly as: string;
      readonly count?: number;
    } & (
      | {
          readonly kind: "bearer";
          readonly bearerToken?: string;
          readonly connectionMethod?: "direct" | "ssh";
        }
      | { readonly kind: "dpop-http" }
    ),
  ): StoryStep {
    return doStep(`start ${options.kind} auth '${options.as}' on ${ref.environmentId}`, (state) =>
      Effect.gen(function* () {
        const host = state.host(ref);
        const call: Effect.Effect<unknown, ConnectionAttemptError> =
          options.kind === "bearer"
            ? state.auth().authorizeBearer({
                expectedEnvironmentId: ref.environmentId,
                httpBaseUrl: host.httpBaseUrl,
                wsBaseUrl: host.wsBaseUrl,
                bearerToken: options.bearerToken ?? "tok",
                connectionMethod: options.connectionMethod ?? "direct",
              })
            : state.auth().authorizeDirectDpopHttp(directConnection(state, ref));
        const fibers = yield* Effect.forEach(Array.from({ length: options.count ?? 1 }), () =>
          call.pipe(Effect.exit, Effect.forkScoped),
        );
        authStore.get(state).attempts.set(options.as, fibers);
        if (options.kind === "dpop-http") {
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
        }
      }),
    );
  },

  interruptFirst(name: string): StoryStep {
    return doStep(`interrupt initiator of attempt '${name}'`, (state) =>
      Effect.gen(function* () {
        const attempts = authStore.get(state).attempts;
        const fibers = requireKey(attempts, name, "Auth attempt");
        const initiator = fibers[0];
        if (initiator === undefined) throw new Error(`Empty auth attempt '${name}'`);
        attempts.set(name, fibers.slice(1));
        yield* Fiber.interrupt(initiator);
      }),
    );
  },

  expectAttempt(
    name: string,
    expected:
      | "pending"
      | { readonly failed: FailureExpectation }
      | { readonly sharedToken: { readonly count: number; readonly saveAs?: string } },
  ): StoryStep {
    return expectStep(`verify auth attempt '${name}'`, (state) =>
      Effect.gen(function* () {
        const fibers = requireKey(authStore.get(state).attempts, name, "Auth attempt");
        if (expected === "pending") {
          for (const fiber of fibers) expect(fiber.pollUnsafe()).toBeUndefined();
          return;
        }
        const exits = yield* Effect.forEach(fibers, Fiber.join);
        if ("failed" in expected) {
          for (const exit of exits) assertFailureExit(exit, expected.failed);
          return;
        }
        expect(exits).toHaveLength(expected.sharedToken.count);
        const tokens = exits.map((exit) => {
          expect(Exit.isSuccess(exit)).toBe(true);
          return Exit.isSuccess(exit)
            ? (exit.value as { readonly accessToken: string }).accessToken
            : "";
        });
        expect(new Set(tokens).size).toBe(1);
        if (expected.sharedToken.saveAs !== undefined && tokens[0] !== undefined) {
          authStore.get(state).savedTokens.set(expected.sharedToken.saveAs, tokens[0]);
        }
      }),
    );
  },

  startProactiveRenewal(ref: HostRef, options: { readonly connectionId?: string }): StoryStep {
    return doStep(`start proactive DPoP renewal on ${ref.environmentId}`, (state) =>
      Effect.gen(function* () {
        const connectionId = options.connectionId ?? defaultConnectionId(ref);
        const cred = state.storage.credentials.get(connectionId);
        const expiresAtEpochMs =
          cred?._tag === "DpopConnectionCredential" ? cred.expiresAtEpochMs : undefined;
        if (expiresAtEpochMs === undefined) {
          throw new Error(`No saved DPoP token for '${ref.environmentId}'`);
        }
        yield* state
          .auth()
          .renewDpopBeforeExpiry({
            expiresAtEpochMs,
            directConnection: { connectionId, httpBaseUrl: state.host(ref).httpBaseUrl },
          })
          .pipe(Effect.forkScoped);
        yield* Effect.yieldNow;
      }),
    );
  },

  rememberCounts(ref: HostRef, options?: { readonly origin?: string }): StoryStep {
    return doStep(`remember request counts for ${ref.environmentId}`, (state) => {
      const ctx = authStore.get(state);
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
      readonly socketsDelta?: number;
      readonly origin?: string;
    },
  ): StoryStep {
    return expectStep(`verify request counts for ${ref.environmentId}`, (state) => {
      const ctx = authStore.get(state);
      const baseline = requireKey(ctx.countBaselines, ref.environmentId, "Count baseline");
      const current = takeCountSnapshot(state, ref);
      for (const [snapshotKey, expectedKey] of COUNT_KEYS) {
        const delta = expected[expectedKey];
        if (delta !== undefined) expect(current[snapshotKey] - baseline[snapshotKey]).toBe(delta);
      }
      if (expected.wsTicketFetchesDelta !== undefined) {
        const actual =
          expected.origin !== undefined
            ? originWsTicketCount(state, ref, expected.origin) -
              (ctx.originWsTicketBaselines.get(`${ref.environmentId}::${expected.origin}`) ?? 0)
            : current.wsTicketFetches - baseline.wsTicketFetches;
        expect(actual).toBe(expected.wsTicketFetchesDelta);
      }
      if (expected.tokenExchangesGreaterThan !== undefined) {
        expect(current.tokenExchanges - baseline.tokenExchanges).toBeGreaterThan(
          expected.tokenExchangesGreaterThan,
        );
      }
    });
  },

  expectRegistryState(expected: {
    readonly present?: ReadonlyArray<HostRef>;
    readonly absent?: ReadonlyArray<HostRef>;
  }): StoryStep {
    return expectStep("verify registry entries", (state) =>
      Effect.gen(function* () {
        const entries = yield* SubscriptionRef.get(state.registry().entries);
        for (const ref of expected.present ?? []) expect(entries.has(ref.environmentId)).toBe(true);
        for (const ref of expected.absent ?? []) expect(entries.has(ref.environmentId)).toBe(false);
      }),
    );
  },
};
