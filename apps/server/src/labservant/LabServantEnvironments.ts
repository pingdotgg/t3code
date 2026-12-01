import type {
  LabServantCloneProfile,
  LabServantError,
  LabServantJobSummary,
  LabServantRecovery,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { notImplemented, notImplementedFn } from "./lib/notImplemented.ts";
import type { StoredEnvironment } from "./LabServantStore.ts";

/**
 * Creating, resuming, removing and re-pointing environments, plus their repairs.
 * Port of LS Manager's `environments.ts`. Destructive calls arrive already confirmed
 * and authorized by the facade; they still check the confirmation themselves.
 */
export class LabServantEnvironments extends Context.Service<
  LabServantEnvironments,
  {
    readonly create: (input: {
      readonly name: string;
      readonly client: string;
      readonly branch?: string;
      readonly profile?: LabServantCloneProfile;
      readonly start?: boolean;
    }) => Effect.Effect<LabServantJobSummary, LabServantError>;
    readonly resume: (
      environmentId: string,
    ) => Effect.Effect<LabServantJobSummary, LabServantError>;
    readonly remove: (
      environmentId: string,
      confirm: string,
    ) => Effect.Effect<LabServantJobSummary, LabServantError>;
    readonly resetTests: (
      environmentId: string,
      confirm: string,
    ) => Effect.Effect<LabServantJobSummary, LabServantError>;
    readonly switchClient: (
      environmentId: string,
      input: {
        readonly client: string;
        readonly profile?: LabServantCloneProfile;
        readonly confirm: string;
      },
    ) => Effect.Effect<LabServantJobSummary, LabServantError>;
    /** Moves a suffixed database to the stable name (stopping and restarting the dev stack). */
    readonly stableDatabase: (
      environmentId: string,
    ) => Effect.Effect<LabServantJobSummary, LabServantError>;
    /** What a failed environment needs, for the snapshot; undefined when nothing is known. */
    readonly recovery: (env: StoredEnvironment) => Effect.Effect<LabServantRecovery | undefined>;
    /** Repair pass: rolls back a client switch's interrupted database swap. */
    readonly repairPendingDatabase: (
      env: StoredEnvironment,
    ) => Effect.Effect<void, LabServantError>;
    /** Repair pass: finishes an interrupted move to the stable database name. */
    readonly repairMovingFrom: (env: StoredEnvironment) => Effect.Effect<void, LabServantError>;
    /** Drops leftover `labservant_isolated_test_*` schemas; returns their names. */
    readonly sweepIsolatedTestDatabases: Effect.Effect<ReadonlyArray<string>, LabServantError>;
  }
>()("t3/labservant/LabServantEnvironments") {}

// T1 replaces this stub.
export const layer = Layer.succeed(
  LabServantEnvironments,
  LabServantEnvironments.of({
    create: notImplementedFn,
    resume: notImplementedFn,
    remove: notImplementedFn,
    resetTests: notImplementedFn,
    switchClient: notImplementedFn,
    stableDatabase: notImplementedFn,
    recovery: Effect.fn("LabServantEnvironments.recovery")(function* (_env: StoredEnvironment) {
      return yield* Effect.undefined;
    }),
    repairPendingDatabase: notImplementedFn,
    repairMovingFrom: notImplementedFn,
    sweepIsolatedTestDatabases: notImplemented,
  }),
);
