// Publishes this Mac's status to the private `factory-status` branch. Install with
// `factory/workflows/README.md`. One way only: it never reads another Mac's file as an order.
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date-in-effect -- a workflow file runs outside the repo, with Node alone, and Clock is not among its globals.
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { runIn } from "./lib/factory-status.ts";
import { prepareSnapshot, readMacLabel, uploadSnapshot } from "./lib/publish.ts";

const { workflow, step, skip, store, every, Tick } = T3;

const status = store.entry("factory.status", Schema.Json);
const publishedAt = store.entry("factory.publish.at", Schema.Number);

// Nothing here may fail the step: a failed step pauses the run, and paused runs pile up.
const publish = Effect.gen(function* () {
  const home = yield* Effect.sync(() => NodeOS.homedir());
  const { username } = yield* Effect.sync(() => NodeOS.userInfo());
  const stored = Option.getOrUndefined(yield* Effect.orElseSucceed(status.get, Option.none));
  const last = Option.getOrElse(
    yield* Effect.orElseSucceed(publishedAt.get, Option.none<number>),
    () => 0,
  );
  const label = yield* Effect.promise(() => readMacLabel(home));
  if (label === undefined) return { published: false };
  const now = yield* Effect.sync(() => Date.now());
  const prepared = prepareSnapshot({ stored, label, lastPublishedAt: last, now });
  if (!prepared.ok) return { published: false };
  // Recorded before the upload, as the status workflow does with its probe: if saving fails the
  // upload does not happen, and a failed upload waits for the next document instead of repeating.
  yield* publishedAt.set(prepared.capturedAt);
  const result = yield* Effect.promise((signal) =>
    uploadSnapshot({
      run: runIn(home, username, signal),
      label,
      ...prepared,
      folder: NodePath.join(home, ".infinitearch", "factory"),
    }),
  );
  return { published: result.published };
}).pipe(Effect.catchCause(() => Effect.succeed({ published: false })));

export default workflow(
  "factory-publish",
  { version: 1, payload: Tick, triggers: [every("5 minutes")] },
  Effect.fn(function* () {
    const { published } = yield* step(
      "publish",
      { returns: Schema.Struct({ published: Schema.Boolean }) },
      publish,
    );
    return yield* skip(published ? "status published" : "nothing to publish");
  }),
);
