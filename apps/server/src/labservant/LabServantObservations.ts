import type {
  LabServantDevSummary,
  LabServantGitSummary,
  LabServantHealthSummary,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

/** What the background checks last saw for one target (an environment id or `"source"`). */
export interface Observation {
  readonly git?: LabServantGitSummary;
  readonly health?: LabServantHealthSummary;
  readonly dev?: LabServantDevSummary;
  readonly siteUrl?: string | null;
}

/**
 * The latest Git, health and dev-stack state per target, kept in memory. Feature
 * services and the monitor write here; live updates read it and follow its changes.
 */
export class LabServantObservations extends Context.Service<
  LabServantObservations,
  {
    readonly get: (target: string) => Effect.Effect<Observation>;
    readonly all: Effect.Effect<ReadonlyMap<string, Observation>>;
    readonly set: (target: string, patch: Observation) => Effect.Effect<void>;
    readonly remove: (target: string) => Effect.Effect<void>;
    readonly clear: Effect.Effect<void>;
    /** Subscribes now; each element names the targets that changed. */
    readonly subscribeChanges: Effect.Effect<
      Stream.Stream<ReadonlyArray<string>>,
      never,
      Scope.Scope
    >;
  }
>()("t3/labservant/LabServantObservations") {}

// Observations are small plain records; comparing their JSON is exact enough.
const sameObservation = (a: Observation, b: Observation) => JSON.stringify(a) === JSON.stringify(b);

const make = Effect.gen(function* () {
  const observations = new Map<string, Observation>();
  const changes = yield* PubSub.unbounded<ReadonlyArray<string>>();

  const get = Effect.fn("LabServantObservations.get")(function* (target: string) {
    return yield* Effect.sync((): Observation => observations.get(target) ?? {});
  });

  const set = Effect.fn("LabServantObservations.set")(function* (
    target: string,
    patch: Observation,
  ) {
    const previous = observations.get(target) ?? {};
    const next = { ...previous, ...patch };
    if (sameObservation(previous, next)) return;
    observations.set(target, next);
    yield* PubSub.publish(changes, [target]);
  });

  const remove = Effect.fn("LabServantObservations.remove")(function* (target: string) {
    if (observations.delete(target)) yield* PubSub.publish(changes, [target]);
  });

  return LabServantObservations.of({
    get,
    all: Effect.sync(() => new Map(observations)),
    set,
    remove,
    clear: Effect.suspend(() => {
      const targets = [...observations.keys()];
      observations.clear();
      return targets.length === 0 ? Effect.void : PubSub.publish(changes, targets);
    }),
    subscribeChanges: PubSub.subscribe(changes).pipe(Effect.map(Stream.fromSubscription)),
  });
});

export const layer = Layer.effect(LabServantObservations, make);
