// Writes the document the Factory page reads. Install with `factory/workflows/README.md`.
// oxlint-disable effecttsgo/global-date-in-effect -- Clock is not among the globals a workflow file gets.
import * as NodeOS from "node:os";

import { collectStatus, PROBE_EVERY_MS, runIn, writeStatusFile } from "./lib/factory-status.ts";

const { workflow, step, skip, store, every, Tick } = T3;

const status = store.entry("factory.status", Schema.Json);
const probedAt = store.entry("factory.probe.at", Schema.Number);

// Nothing here may fail the step: a failed step pauses the run, and paused runs pile up.
const update = Effect.gen(function* () {
  // The server reports this same folder to clients, which look for the file there.
  const home = yield* Effect.sync(() => NodeOS.homedir());
  const { username } = yield* Effect.sync(() => NodeOS.userInfo());
  const now = yield* Effect.sync(() => Date.now());
  const previous = Option.getOrUndefined(yield* Effect.orElseSucceed(status.get, Option.none));
  const lastProbe = Option.getOrElse(
    yield* Effect.orElseSucceed(probedAt.get, Option.none<number>),
    () => 0,
  );
  const probeDue = now - lastProbe >= PROBE_EVERY_MS;
  // Set before the probe runs, so one that hangs is not started again by the next tick.
  if (probeDue) yield* probedAt.set(now);
  const next = yield* Effect.promise((signal) =>
    collectStatus({ home, now, previous, probeDue, run: runIn(home, username, signal) }),
  );
  yield* status.set(next);
  yield* Effect.promise(() => writeStatusFile(home, next));
  return { written: true };
}).pipe(Effect.catchCause(() => Effect.succeed({ written: false })));

export default workflow(
  "factory-status",
  { version: 1, payload: Tick, triggers: [every("2 minutes")] },
  Effect.fn(function* () {
    const { written } = yield* step(
      "update",
      { returns: Schema.Struct({ written: Schema.Boolean }) },
      update,
    );
    // Skipped runs stay out of the run list, which a run every two minutes would fill.
    return yield* skip(written ? "status written" : "status not written");
  }),
);
