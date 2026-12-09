import type { AgentControlActivity, AgentControlTarget } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

/** An approval nobody has used for this long ends, so it stops holding the indicator open. */
const GRANT_IDLE_MS = 10 * 60_000;
const SWEEP_INTERVAL = "1 minute";
/** After a stop, new actions fail too for a moment, so an agent's next queued call cannot undo it. */
const STOP_COOLDOWN_MS = 3_000;

interface Grant {
  readonly name: string;
  readonly lastUsed: number;
}

interface State {
  readonly inFlight: ReadonlyMap<number, AgentControlTarget>;
  /** Session → app key → grant. */
  readonly grants: ReadonlyMap<string, ReadonlyMap<string, Grant>>;
}

/**
 * What agents drive on this host: actions in flight and the apps sessions may use, so the
 * desktop can show it and the user can stop all of it at once.
 */
export class AgentControl extends Context.Service<
  AgentControl,
  {
    /** Runs `effect` as a visible action that a stop ends, or just after one refuses, with `stopped`. */
    readonly track: <A, E, R>(
      target: AgentControlTarget,
      effect: Effect.Effect<A, E, R>,
      stopped: E,
    ) => Effect.Effect<A, E, R>;
    readonly isGranted: (session: string, key: string) => Effect.Effect<boolean>;
    readonly grant: (session: string, key: string, name: string) => Effect.Effect<void>;
    /** Ends every tracked action and forgets every session approval. */
    readonly stop: Effect.Effect<void>;
    /** Emits on each stop, so controllers that hold their own work (such as a helper) end it too. */
    readonly stopped: Stream.Stream<void>;
    readonly activity: Stream.Stream<AgentControlActivity>;
  }
>()("t3/agentControl/AgentControl") {}

const unique = <A>(values: Iterable<A>, key: (value: A) => string) => {
  const seen = new Map<string, A>();
  for (const value of values) if (!seen.has(key(value))) seen.set(key(value), value);
  return [...seen.values()];
};

const activityOf = (state: State): AgentControlActivity => ({
  controlling: unique(state.inFlight.values(), (target) => `${target.kind}\u0000${target.name}`),
  approved: unique(
    [...state.grants.values()].flatMap((apps) => [...apps.values()].map((grant) => grant.name)),
    (name) => name,
  ).sort(),
});

const sameActivity = (left: AgentControlActivity, right: AgentControlActivity) =>
  JSON.stringify(left) === JSON.stringify(right);

const make = Effect.gen(function* () {
  const state = yield* SubscriptionRef.make<State>({ inFlight: new Map(), grants: new Map() });
  const stopGate = yield* Ref.make(yield* Deferred.make<void>());
  const stoppedAt = yield* Ref.make(Number.NEGATIVE_INFINITY);
  const stops = yield* PubSub.unbounded<void>();
  let sequence = 0;

  const prune = (now: number) =>
    SubscriptionRef.update(state, (current) => {
      let changed = false;
      const grants = new Map<string, ReadonlyMap<string, Grant>>();
      for (const [session, apps] of current.grants) {
        const live = new Map([...apps].filter(([, grant]) => now - grant.lastUsed < GRANT_IDLE_MS));
        if (live.size !== apps.size) changed = true;
        if (live.size > 0) grants.set(session, live);
      }
      return changed ? { ...current, grants } : current;
    });

  yield* Clock.currentTimeMillis.pipe(
    Effect.flatMap(prune),
    Effect.repeat(Schedule.spaced(SWEEP_INTERVAL)),
    Effect.forkScoped,
  );

  const track = Effect.fn("AgentControl.track")(function* <A, E, R>(
    target: AgentControlTarget,
    effect: Effect.Effect<A, E, R>,
    stopped: E,
  ): Effect.fn.Return<A, E, R> {
    if ((yield* Clock.currentTimeMillis) - (yield* Ref.get(stoppedAt)) < STOP_COOLDOWN_MS) {
      return yield* Effect.fail(stopped);
    }
    const gate = yield* Ref.get(stopGate);
    const id = ++sequence;
    return yield* Effect.acquireUseRelease(
      SubscriptionRef.update(state, (current) => ({
        ...current,
        inFlight: new Map(current.inFlight).set(id, target),
      })),
      () =>
        Effect.raceFirst(effect, Deferred.await(gate).pipe(Effect.andThen(Effect.fail(stopped)))),
      () =>
        SubscriptionRef.update(state, (current) => {
          const inFlight = new Map(current.inFlight);
          inFlight.delete(id);
          return { ...current, inFlight };
        }),
    );
  });

  const isGranted = Effect.fn("AgentControl.isGranted")(function* (session: string, key: string) {
    const now = yield* Clock.currentTimeMillis;
    yield* prune(now);
    const grant = (yield* SubscriptionRef.get(state)).grants.get(session)?.get(key);
    if (grant === undefined) return false;
    yield* SubscriptionRef.update(state, (current) => ({
      ...current,
      grants: new Map(current.grants).set(
        session,
        new Map(current.grants.get(session)).set(key, { ...grant, lastUsed: now }),
      ),
    }));
    return true;
  });

  const grant = (session: string, key: string, name: string) =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap((now) =>
        SubscriptionRef.update(state, (current) => ({
          ...current,
          grants: new Map(current.grants).set(
            session,
            new Map(current.grants.get(session)).set(key, { name, lastUsed: now }),
          ),
        })),
      ),
    );

  const stop = Effect.gen(function* () {
    yield* Ref.set(stoppedAt, yield* Clock.currentTimeMillis);
    const next = yield* Deferred.make<void>();
    yield* Deferred.succeed(yield* Ref.getAndSet(stopGate, next), undefined);
    yield* SubscriptionRef.update(state, (current) => ({ ...current, grants: new Map() }));
    yield* PubSub.publish(stops, undefined);
    yield* Effect.logInfo("Agents stopped by the user");
  }).pipe(Effect.withSpan("AgentControl.stop"));

  const activity = SubscriptionRef.changes(state).pipe(
    Stream.map(activityOf),
    Stream.changesWith(sameActivity),
  );

  return AgentControl.of({
    track,
    isGranted,
    grant,
    stop,
    stopped: Stream.fromPubSub(stops),
    activity,
  });
});

export const layer = Layer.effect(AgentControl, make);
