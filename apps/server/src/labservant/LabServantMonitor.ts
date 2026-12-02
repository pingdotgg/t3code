import { LABSERVANT_SOURCE_TARGET } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";

import * as LabServantDevStacks from "./LabServantDevStacks.ts";
import * as LabServantEnvironments from "./LabServantEnvironments.ts";
import * as LabServantGit from "./LabServantGit.ts";
import * as LabServantHealth from "./LabServantHealth.ts";
import * as LabServantInventory from "./LabServantInventory.ts";
import * as LabServantObservations from "./LabServantObservations.ts";
import * as LabServantStore from "./LabServantStore.ts";

/** LS Manager's cadence: first run after `delay`, then every `every`. */
const LOOPS = {
  git: { delay: "500 millis", every: "20 seconds" },
  inventory: { delay: "200 millis", every: "45 seconds" },
  health: { delay: "1500 millis", every: "60 seconds" },
  external: { delay: "2500 millis", every: "15 seconds" },
  sweep: { delay: "10 seconds", every: "1 hour" },
} as const satisfies Record<string, { delay: Duration.Input; every: Duration.Input }>;

export class LabServantMonitor extends Context.Service<
  LabServantMonitor,
  {
    /** The background loops; runs until interrupted (LabServant turned off). */
    readonly run: Effect.Effect<never>;
    /** Git and health for one target, as after a job ends. */
    readonly refreshTarget: (target: string) => Effect.Effect<void>;
    /** Health for the source and every ready environment, now. */
    readonly refreshAll: Effect.Effect<void>;
  }
>()("t3/labservant/LabServantMonitor") {}

/**
 * Outside process counts to publish: every target found, plus zero for targets that had
 * some last time, so a count goes away when its processes end.
 */
export function outsideProcessCounts(
  found: Readonly<Record<string, ReadonlyArray<unknown>>>,
  previous: ReadonlySet<string>,
): {
  readonly counts: Readonly<Record<string, number>>;
  readonly withOutside: ReadonlySet<string>;
} {
  const counts: Record<string, number> = {};
  for (const id of previous) counts[id] = 0;
  for (const [id, processes] of Object.entries(found)) counts[id] = processes.length;
  return {
    counts,
    withOutside: new Set(Object.keys(counts).filter((id) => (counts[id] ?? 0) > 0)),
  };
}

const make = Effect.gen(function* () {
  const store = yield* LabServantStore.LabServantStore;
  const observations = yield* LabServantObservations.LabServantObservations;
  const git = yield* LabServantGit.LabServantGit;
  const health = yield* LabServantHealth.LabServantHealth;
  const inventory = yield* LabServantInventory.LabServantInventory;
  const devStacks = yield* LabServantDevStacks.LabServantDevStacks;
  const environments = yield* LabServantEnvironments.LabServantEnvironments;

  // Background checks fail often and harmlessly (a stub, a missing tool); they never stop a loop.
  const quietly = <A, E>(name: string, effect: Effect.Effect<A, E>) =>
    effect.pipe(
      Effect.catchCause((cause) => Effect.logDebug(`LabServant ${name} check failed`, cause)),
      Effect.asVoid,
    );

  const readyTargets = store.read.pipe(
    Effect.map((state) => [
      "source",
      ...state.environments.filter((env) => env.status === "ready").map((env) => env.id),
    ]),
    Effect.orElseSucceed((): ReadonlyArray<string> => []),
  );

  const refreshGit = git
    .snapshot()
    .pipe(
      Effect.flatMap((snapshot) =>
        Effect.all(
          [
            observations.set("source", { git: snapshot.source }),
            ...Object.entries(snapshot.environments).map(([id, summary]) =>
              observations.set(id, { git: summary }),
            ),
          ],
          { discard: true },
        ),
      ),
    );

  const refreshHealth = Effect.fn("LabServantMonitor.refreshHealth")(function* (target: string) {
    const summary = yield* health.check(target);
    if (target === LABSERVANT_SOURCE_TARGET) {
      const siteUrl = yield* health.sourceSiteUrl;
      yield* observations.set(target, { health: summary, siteUrl });
    } else {
      yield* observations.set(target, { health: summary });
    }
  });

  const refreshAllHealth = readyTargets.pipe(
    Effect.flatMap((targets) =>
      Effect.forEach(targets, (target) => quietly("health", refreshHealth(target)), {
        discard: true,
      }),
    ),
  );

  let withOutside: ReadonlySet<string> = new Set();
  const refreshExternal = devStacks.external.pipe(
    Effect.flatMap((found) => {
      const next = outsideProcessCounts(found, withOutside);
      withOutside = next.withOutside;
      return Effect.forEach(
        Object.entries(next.counts),
        ([id, count]) =>
          observations.get(id).pipe(
            Effect.flatMap((current) =>
              observations.set(id, {
                dev: { status: current.dev?.status ?? "stopped", externalProcesses: count },
              }),
            ),
          ),
        { discard: true },
      );
    }),
  );

  const loop = <A, E>(name: keyof typeof LOOPS, effect: Effect.Effect<A, E>): Effect.Effect<void> =>
    Effect.sleep(LOOPS[name].delay).pipe(
      Effect.andThen(quietly(name, effect).pipe(Effect.repeat(Schedule.spaced(LOOPS[name].every)))),
      Effect.asVoid,
    );

  const run = Effect.all(
    [
      loop("git", refreshGit),
      loop("inventory", inventory.collect(true)),
      loop("health", refreshAllHealth),
      loop("external", refreshExternal),
      loop("sweep", environments.sweepIsolatedTestDatabases),
    ],
    { concurrency: "unbounded", discard: true },
  ).pipe(Effect.andThen(Effect.never), Effect.withSpan("LabServantMonitor.run"));

  const refreshTarget = Effect.fn("LabServantMonitor.refreshTarget")(function* (target: string) {
    yield* quietly("git", refreshGit);
    yield* quietly("health", refreshHealth(target));
  });

  return LabServantMonitor.of({ run, refreshTarget, refreshAll: refreshAllHealth });
});

export const layer = Layer.effect(LabServantMonitor, make);
