import type { LabServantError, LabServantOutputEvent } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { notImplemented, notImplementedFn } from "./lib/notImplemented.ts";

export interface ExternalProcess {
  readonly pid: number;
  readonly command: string;
  readonly cwd: string;
}

/**
 * `php artisan dev` per environment through `LabServantExec.spawn`, with a 60 KB
 * output ring and the processes others started in a checkout. Port of `runtime.ts`
 * and `development.ts`. Writes `dev` state to LabServantObservations; stacks stop
 * when the service's scope closes.
 */
export class LabServantDevStacks extends Context.Service<
  LabServantDevStacks,
  {
    readonly start: (environmentId: string) => Effect.Effect<void, LabServantError>;
    readonly stop: (environmentId: string) => Effect.Effect<void, LabServantError>;
    readonly restart: (environmentId: string) => Effect.Effect<void, LabServantError>;
    readonly running: (environmentId: string) => Effect.Effect<boolean>;
    /** Processes started outside LabServant in each checkout, by environment id. */
    readonly external: Effect.Effect<
      Readonly<Record<string, ReadonlyArray<ExternalProcess>>>,
      LabServantError
    >;
    readonly stopExternal: (
      environmentId: string,
      pid: number,
    ) => Effect.Effect<void, LabServantError>;
    /** The stack's output: the ring's tail, then appends. */
    readonly output: (
      environmentId: string,
    ) => Stream.Stream<LabServantOutputEvent, LabServantError>;
  }
>()("t3/labservant/LabServantDevStacks") {}

// T5 replaces this stub.
export const layer = Layer.succeed(
  LabServantDevStacks,
  LabServantDevStacks.of({
    start: notImplementedFn,
    stop: notImplementedFn,
    restart: notImplementedFn,
    running: Effect.fn("LabServantDevStacks.running")(function* (_environmentId: string) {
      return yield* Effect.succeed(false);
    }),
    external: notImplemented,
    stopExternal: notImplementedFn,
    output: () => Stream.fromEffect(notImplemented),
  }),
);
