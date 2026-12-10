import { derivePendingBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as DispatchPairState from "./DispatchPairState.ts";

/** What a restart of this server would interrupt. */
export class RestartGuard extends Context.Service<
  RestartGuard,
  {
    readonly workInProgress: Effect.Effect<{
      readonly workingThreads: number;
      readonly runningParts: number;
    }>;
  }
>()("t3/dispatchPair/RestartGuard") {}

export const idle: RestartGuard["Service"] = {
  workInProgress: Effect.succeed({ workingThreads: 0, runningParts: 0 }),
};

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const pairState = yield* DispatchPairState.DispatchPairState;

  // The recovery ids also cover queued runs and pending requests, which a restart keeps.
  const countWorkingThreads = projections.getRecoveryThreadIds("runtime").pipe(
    Effect.flatMap((threadIds) =>
      Effect.forEach(threadIds, (threadId) => projections.getRuntimeRecoveryProjection(threadId)),
    ),
    Effect.map(
      (states) =>
        states.filter(({ runs, providerThreads, turnItems }) => {
          if (
            runs.some(
              (run) =>
                run.status === "preparing" ||
                run.status === "starting" ||
                run.status === "running" ||
                run.status === "waiting",
            )
          ) {
            return true;
          }
          const latestRun = runs.reduce<(typeof runs)[number] | null>(
            (latest, run) => (latest === null || run.ordinal > latest.ordinal ? run : latest),
            null,
          );
          return (
            derivePendingBackgroundWork({ latestRun, runs, providerThreads, turnItems }).length > 0
          );
        }).length,
    ),
    // An unreadable database must not block the update that may repair it.
    Effect.catch((cause) =>
      Effect.logWarning("Could not count working threads before a restart", { cause }).pipe(
        Effect.as(0),
      ),
    ),
  );

  const workInProgress = Effect.gen(function* () {
    const environmentId = yield* environment.getEnvironmentId;
    const pass = yield* pairState.latest;
    const runningParts = (pass?.snapshot.pairs ?? []).reduce(
      (sum, pair) =>
        pair.environmentId === environmentId ? sum + pair.progress.partsRunning : sum,
      0,
    );
    return { workingThreads: yield* countWorkingThreads, runningParts };
  });

  return RestartGuard.of({ workInProgress });
});

export const layer = Layer.effect(RestartGuard, make);
