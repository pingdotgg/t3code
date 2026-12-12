import type { ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { snapshotReplyImages } from "./AssetAccess.ts";

/** Keeps the images a finished reply embeds, so the reply outlives the files. Never fails. */
export class ReplyImageSnapshots extends Context.Reference<{
  readonly capture: (input: {
    readonly threadId: ThreadId;
    readonly text: string;
  }) => Effect.Effect<void>;
}>("t3/assets/ReplyImageSnapshots", {
  defaultValue: () => ({ capture: () => Effect.void }),
}) {}

export const layer = Layer.effect(
  ReplyImageSnapshots,
  Effect.gen(function* () {
    const context =
      yield* Effect.context<Effect.Services<ReturnType<typeof snapshotReplyImages>>>();
    return {
      capture: Effect.fn("ReplyImageSnapshots.capture")(function (input) {
        return snapshotReplyImages(input).pipe(Effect.provideContext(context));
      }),
    };
  }),
);
