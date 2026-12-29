import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { DesktopProblemSpool } from "./DesktopProblemSpool.ts";

/** A spool that keeps nothing, for tests of code that only reports into it. */
export const inertProblemSpool = DesktopProblemSpool.of({
  record: Effect.fn("DesktopProblemSpool.record")(() => Effect.die("inertProblemSpool.record")),
  pending: Effect.succeed([]),
  dismiss: Effect.fn("DesktopProblemSpool.dismiss")(() => Effect.void),
  detected: Stream.never,
  startSession: Effect.succeed([]),
  endSession: Effect.void,
});
