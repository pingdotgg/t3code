import * as Schema from "effect/Schema";

import { NonNegativeInt } from "./baseSchemas.ts";
import { LaunchFenceHold, rfc3339Millis } from "./launchFence.ts";

export const LaunchFenceStatus = Schema.Struct({
  okToUpdate: Schema.Boolean,
  readAt: Schema.String.check(
    Schema.makeFilter((value: string) => rfc3339Millis(value) !== undefined, {
      title: "RFC 3339 timestamp",
    }),
  ),
  enforced: Schema.Boolean,
  location: Schema.Struct({ dir: Schema.String, account: Schema.String }),
  hold: Schema.NullOr(LaunchFenceHold),
  protectedWork: Schema.Struct({
    workingThreads: NonNegativeInt,
    runningParts: NonNegativeInt,
    queuedRuns: NonNegativeInt,
    owedWakes: NonNegativeInt,
    scheduledTasksDue: NonNegativeInt,
    pullRequestWatches: NonNegativeInt,
    heldRuns: NonNegativeInt,
    unreadable: Schema.Boolean,
    quiet: Schema.Boolean,
  }),
});
export type LaunchFenceStatus = typeof LaunchFenceStatus.Type;
