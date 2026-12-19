import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts";

import { BearerConnectionCredential } from "./catalog.ts";
import * as ConnectionCredentialStore from "./credentialStore.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  ConnectionBlockedError,
  ConnectionTransientError,
  NO_REFUSED_ROUTES,
  assertValidSupervisorConnectionState,
  isValidSupervisorConnectionState,
  validateSupervisorConnectionState,
  type SupervisorConnectionState,
} from "./model.ts";
import {
  EMPTY_ENVIRONMENT_THREAD_STATE,
  ThreadSyncError,
  assertValidEnvironmentThreadState,
  createEnvironmentThreadState,
  isValidEnvironmentThreadState,
  validateEnvironmentThreadState,
  type EnvironmentThreadState,
} from "../state/threadState.ts";
import { EMPTY_THREAD_HISTORY_META } from "../state/threadHistoryMerge.ts";

function makeRng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

const TRANSIENT_ERROR = new ConnectionTransientError({
  reason: "transport",
  detail: "temporary network error",
});

const BLOCKED_ERROR = new ConnectionBlockedError({
  reason: "authentication",
  detail: "device revoked",
});

const SAMPLE_PROJECTION = {
  thread: { id: "t1" },
} as unknown as OrchestrationV2ThreadProjection;

describe("SupervisorConnectionState explicit FSM invariants", () => {
  it("accepts every valid phase construction", () => {
    const validStates: ReadonlyArray<SupervisorConnectionState> = [
      AVAILABLE_CONNECTION_STATE,
      {
        desired: true,
        network: "online",
        phase: "connecting",
        stage: "preparing",
        attempt: 1,
        generation: 1,
        lastFailure: null,
        retryAt: null,
        refusedRouteIds: NO_REFUSED_ROUTES,
      },
      {
        desired: true,
        network: "online",
        phase: "connected",
        stage: null,
        attempt: 1,
        generation: 2,
        lastFailure: null,
        retryAt: null,
        refusedRouteIds: ["route-1"],
      },
      {
        desired: true,
        network: "online",
        phase: "backoff",
        stage: null,
        attempt: 2,
        generation: 2,
        lastFailure: TRANSIENT_ERROR,
        retryAt: 1_700_000_005_000,
        refusedRouteIds: NO_REFUSED_ROUTES,
      },
      {
        desired: true,
        network: "offline",
        phase: "offline",
        stage: null,
        attempt: 1,
        generation: 2,
        lastFailure: TRANSIENT_ERROR,
        retryAt: null,
        refusedRouteIds: NO_REFUSED_ROUTES,
      },
      {
        desired: true,
        network: "online",
        phase: "blocked",
        stage: null,
        attempt: 1,
        generation: 2,
        lastFailure: BLOCKED_ERROR,
        retryAt: null,
        refusedRouteIds: NO_REFUSED_ROUTES,
      },
    ];

    for (const state of validStates) {
      expect(validateSupervisorConnectionState(state)).toBeNull();
      expect(assertValidSupervisorConnectionState(state)).toBe(state);
    }
  });

  it("rejects illegal SupervisorConnectionState combinations", () => {
    const illegalStates: ReadonlyArray<SupervisorConnectionState> = [
      // connecting without stage
      { ...AVAILABLE_CONNECTION_STATE, desired: true, phase: "connecting", stage: null },
      // connected carrying stage
      { ...AVAILABLE_CONNECTION_STATE, desired: true, phase: "connected", stage: "opening" },
      // connected carrying lastFailure
      {
        ...AVAILABLE_CONNECTION_STATE,
        desired: true,
        phase: "connected",
        lastFailure: TRANSIENT_ERROR,
      },
      // backoff without retryAt
      {
        ...AVAILABLE_CONNECTION_STATE,
        desired: true,
        phase: "backoff",
        lastFailure: TRANSIENT_ERROR,
        retryAt: null,
      },
      // backoff with non-finite retryAt
      {
        ...AVAILABLE_CONNECTION_STATE,
        desired: true,
        phase: "backoff",
        lastFailure: null,
        retryAt: Number.NaN,
      },
      // blocked without lastFailure
      { ...AVAILABLE_CONNECTION_STATE, desired: true, phase: "blocked", lastFailure: null },
      // non-connected carrying refusedRouteIds
      { ...AVAILABLE_CONNECTION_STATE, refusedRouteIds: ["route-stale"] },
      // available with desired=true
      { ...AVAILABLE_CONNECTION_STATE, desired: true },
      // negative attempt
      { ...AVAILABLE_CONNECTION_STATE, attempt: -1 },
    ];

    for (const illegal of illegalStates) {
      expect(isValidSupervisorConnectionState(illegal)).toBe(false);
      expect(() => assertValidSupervisorConnectionState(illegal)).toThrow(
        /Invalid SupervisorConnectionState/,
      );
    }
  });
});

describe("EnvironmentThreadState explicit FSM invariants", () => {
  it("accepts valid thread states and rejects live-without-data and empty-with-sequence>0", () => {
    expect(validateEnvironmentThreadState(EMPTY_ENVIRONMENT_THREAD_STATE)).toBeNull();
    expect(
      createEnvironmentThreadState({
        data: Option.some(SAMPLE_PROJECTION),
        status: "live",
        error: Option.none(),
        history: EMPTY_THREAD_HISTORY_META,
        sequence: 42,
      }).status,
    ).toBe("live");
    expect(
      isValidEnvironmentThreadState({
        data: Option.none(),
        status: "deleted",
        error: Option.none(),
        history: EMPTY_THREAD_HISTORY_META,
        sequence: 42,
      }),
    ).toBe(true);

    const illegalStates: ReadonlyArray<EnvironmentThreadState> = [
      // live without data
      {
        data: Option.none(),
        status: "live",
        error: Option.none(),
        history: EMPTY_THREAD_HISTORY_META,
        sequence: 1,
      },
      // cached without data
      {
        data: Option.none(),
        status: "cached",
        error: Option.none(),
        history: EMPTY_THREAD_HISTORY_META,
        sequence: 0,
      },
      // empty with sequence > 0
      {
        data: Option.none(),
        status: "empty",
        error: Option.none(),
        history: EMPTY_THREAD_HISTORY_META,
        sequence: 5,
      },
      // empty with data
      {
        data: Option.some(SAMPLE_PROJECTION),
        status: "empty",
        error: Option.none(),
        history: EMPTY_THREAD_HISTORY_META,
        sequence: 0,
      },
      // deleted with data
      {
        data: Option.some(SAMPLE_PROJECTION),
        status: "deleted",
        error: Option.none(),
        history: EMPTY_THREAD_HISTORY_META,
        sequence: 1,
      },
      // deleted with error
      {
        data: Option.none(),
        status: "deleted",
        error: Option.some(new ThreadSyncError({ detail: "stale stream error" })),
        history: EMPTY_THREAD_HISTORY_META,
        sequence: 1,
      },
      // negative sequence
      {
        data: Option.some(SAMPLE_PROJECTION),
        status: "live",
        error: Option.none(),
        history: EMPTY_THREAD_HISTORY_META,
        sequence: -1,
      },
    ];

    for (const illegal of illegalStates) {
      expect(isValidEnvironmentThreadState(illegal)).toBe(false);
      expect(() => assertValidEnvironmentThreadState(illegal)).toThrow(
        /Invalid EnvironmentThreadState/,
      );
    }
  });
});

describe("stale-tab tombstone monotonicity property test", () => {
  it.effect(
    "never resurrects a removed connection credential via interleaved stale-tab renewals",
    () =>
      Effect.gen(function* () {
        for (let seed = 1; seed <= 50; seed += 1) {
          const rand = makeRng(seed * 3571);
          const connectionIds = ["conn-a", "conn-b", "conn-c", "conn-d"];
          const initial: Array<readonly [string, BearerConnectionCredential]> = connectionIds.map(
            (id) => [id, new BearerConnectionCredential({ token: `initial-${id}` })],
          );

          yield* Effect.gen(function* () {
            const store = yield* ConnectionCredentialStore.ConnectionCredentialStore;
            const tombstoned = new Set<string>();

            for (let step = 0; step < 80; step += 1) {
              const id = connectionIds[Math.floor(rand() * connectionIds.length)]!;
              const op = rand();

              if (op < 0.25) {
                // Tab A removes connection (tombstone)
                yield* store.remove(id);
                tombstoned.add(id);
              } else if (op < 0.85) {
                // Stale Tab B attempts DPoP renewal or SSH token write via putIfRegistered
                yield* store.putIfRegistered(
                  id,
                  new BearerConnectionCredential({ token: `renewed-${step}` }),
                );
              } else {
                // Explicit user re-registration (clears tombstone)
                yield* store.put(id, new BearerConnectionCredential({ token: `rereg-${step}` }));
                tombstoned.delete(id);
              }

              // Monotonicity invariant: every tombstoned connection must remain absent
              for (const deadId of tombstoned) {
                const current = yield* store.get(deadId);
                expect(Option.isNone(current)).toBe(true);
              }
            }
          }).pipe(Effect.provide(ConnectionCredentialStore.layerMemory(initial)));
        }
      }),
  );
});
