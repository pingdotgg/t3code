import { describe, expect, it, vi } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, AtomRegistry } from "effect/reactivity";

import {
  AVAILABLE_CONNECTION_STATE,
  ConnectionTransientError,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type * as RpcSession from "../rpc/session.ts";
import { createEnvironmentCatalogAtoms } from "./connections.ts";
import { coalesceEnvironmentAtom } from "./environmentBatch.ts";

const ENVIRONMENT_ID = EnvironmentId.make("catalog-environment");

const connectionState = (
  overrides: Partial<SupervisorConnectionState>,
): SupervisorConnectionState => ({
  ...AVAILABLE_CONNECTION_STATE,
  desired: true,
  network: "online",
  ...overrides,
});

const makeCatalogHarness = Effect.fn("TestCatalog.makeHarness")(function* () {
  const state = yield* SubscriptionRef.make(
    connectionState({ phase: "connected", attempt: 1, generation: 1 }),
  );
  const session = yield* SubscriptionRef.make(Option.some({} as RpcSession.RpcSession));
  const supervisor = {
    state,
    session,
  } as unknown as EnvironmentSupervisor.EnvironmentSupervisor["Service"];
  const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
    _environmentId,
    stream,
  ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
  const registry = EnvironmentRegistry.EnvironmentRegistry.of({
    followStream,
  } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
  const catalog = createEnvironmentCatalogAtoms(
    Atom.runtime(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry)),
  );
  const atom = catalog.sessionGenerationAtom(ENVIRONMENT_ID);
  const atoms = AtomRegistry.make();
  const unmount = atoms.mount(atom);
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      unmount();
      atoms.dispose();
    }),
  );
  yield* Effect.yieldNow;
  /** Moves the supervisor to `next`, with a new session object when one is established. */
  const generationAfter = (
    next: SupervisorConnectionState,
    nextSession: Option.Option<RpcSession.RpcSession> = Option.none(),
  ) =>
    SubscriptionRef.set(session, nextSession).pipe(
      Effect.andThen(SubscriptionRef.set(state, next)),
      Effect.andThen(Effect.yieldNow),
      Effect.map(() => atoms.get(atom)),
    );
  return { generation: () => atoms.get(atom), generationAfter };
});

const lastFailure = new ConnectionTransientError({ reason: "transport", detail: "Down." });
const newSession = () => Option.some({} as RpcSession.RpcSession);

describe("environment catalog atoms", () => {
  it.effect("changes the session generation only when a new session comes up", () =>
    Effect.gen(function* () {
      const { generation, generationAfter } = yield* makeCatalogHarness();
      const first = generation();
      // A retry reports the generation it is attempting before it is established.
      expect(
        yield* generationAfter(
          connectionState({ phase: "connecting", stage: "opening", generation: 2, lastFailure }),
        ),
      ).toBe(first);
      expect(
        yield* generationAfter(
          connectionState({ phase: "backoff", generation: 1, lastFailure, retryAt: 1 }),
        ),
      ).toBe(first);
      expect(
        yield* generationAfter(
          connectionState({ phase: "connected", attempt: 2, generation: 2 }),
          newSession(),
        ),
      ).not.toBe(first);
    }),
  );

  it("batches multi-environment syncing updates without stalling arrived environments", () => {
    vi.useFakeTimers();
    try {
      const registry = AtomRegistry.make();
      const sourceA = Atom.make({ syncing: false, rev: 0 });
      const sourceB = Atom.make({ syncing: false, rev: 0 });
      const atomA = coalesceEnvironmentAtom(EnvironmentId.make("a"), sourceA, (v) => v.syncing);
      const atomB = coalesceEnvironmentAtom(EnvironmentId.make("b"), sourceB, (v) => v.syncing);
      const seen: Array<string> = [];
      const cancel = registry.subscribe(
        Atom.make((get) => `${get(atomA).rev}:${get(atomB).rev}`),
        (value) => seen.push(value),
      );

      // Concurrent syncing updates coalesce into one batch when both settle.
      registry.set(sourceA, { syncing: true, rev: 1 });
      registry.set(sourceB, { syncing: true, rev: 1 });
      registry.set(sourceA, { syncing: false, rev: 2 });
      expect(seen).toEqual([]);
      registry.set(sourceB, { syncing: false, rev: 2 });
      expect(seen).toEqual(["2:2"]);

      // Settled updates pass through synchronously; a stuck peer cannot hold an arrived update past the window.
      registry.set(sourceA, { syncing: false, rev: 3 });
      expect(seen).toEqual(["2:2", "3:2"]);
      registry.set(sourceB, { syncing: true, rev: 3 });
      registry.set(sourceA, { syncing: false, rev: 4 });
      expect(seen).toEqual(["2:2", "3:2"]);
      vi.advanceTimersByTime(100);
      expect(seen).toEqual(["2:2", "3:2", "4:3"]);
      cancel();
    } finally {
      vi.useRealTimers();
    }
  });
});
