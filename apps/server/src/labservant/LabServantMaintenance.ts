import type {
  LabServantError,
  LabServantJobSummary,
  LabServantRoutine,
  LabServantTask,
  LabServantToggleName,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { notImplementedFn } from "./lib/notImplemented.ts";

/**
 * Routines, tests, tasks, artisan and composer, the login link, debug toggles and
 * .env drift. Port of LS Manager's `maintenance.ts` (sync helpers are in LabServantSync).
 * `target` is an environment id or `"source"`.
 */
export class LabServantMaintenance extends Context.Service<
  LabServantMaintenance,
  {
    /** Common commands offered in the UI and CLI. */
    readonly tasks: ReadonlyArray<LabServantTask>;
    readonly routine: (
      target: string,
      routine: LabServantRoutine,
    ) => Effect.Effect<LabServantJobSummary, LabServantError>;
    /** Needs a filter or an existing `tests/…Test.php` path. */
    readonly test: (
      target: string,
      input: { readonly filter?: string; readonly path?: string },
    ) => Effect.Effect<LabServantJobSummary, LabServantError>;
    readonly runTask: (
      target: string,
      taskId: string,
    ) => Effect.Effect<LabServantJobSummary, LabServantError>;
    /** Exact artisan command names only; data-discarding ones need `confirm`. */
    readonly artisan: (
      target: string,
      input: { readonly args: string; readonly confirm?: string },
    ) => Effect.Effect<LabServantJobSummary, LabServantError>;
    /** Project scripts only. */
    readonly composer: (
      target: string,
      input: { readonly script: string; readonly confirm?: string },
    ) => Effect.Effect<LabServantJobSummary, LabServantError>;
    readonly composerScripts: (
      target: string,
    ) => Effect.Effect<ReadonlyArray<string>, LabServantError>;
    /** A one-time login URL for the admin user. */
    readonly loginLink: (environmentId: string) => Effect.Effect<string, LabServantError>;
    readonly toggles: (
      target: string,
    ) => Effect.Effect<
      { readonly telescope: boolean; readonly debugbar: boolean },
      LabServantError
    >;
    readonly setToggle: (
      target: string,
      name: LabServantToggleName,
      enabled: boolean,
    ) => Effect.Effect<void, LabServantError>;
    /** Keys in .env.example missing from the checkout's .env. */
    readonly envDrift: (target: string) => Effect.Effect<ReadonlyArray<string>, LabServantError>;
    /** Adds the missing keys from .env.example. */
    readonly syncEnv: (target: string) => Effect.Effect<void, LabServantError>;
  }
>()("t3/labservant/LabServantMaintenance") {}

// T3 replaces this stub.
export const layer = Layer.succeed(
  LabServantMaintenance,
  LabServantMaintenance.of({
    tasks: [],
    routine: notImplementedFn,
    test: notImplementedFn,
    runTask: notImplementedFn,
    artisan: notImplementedFn,
    composer: notImplementedFn,
    composerScripts: notImplementedFn,
    loginLink: notImplementedFn,
    toggles: notImplementedFn,
    setToggle: notImplementedFn,
    envDrift: notImplementedFn,
    syncEnv: notImplementedFn,
  }),
);
