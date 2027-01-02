import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Query from "effect/ui/Query";

import { ReadAloud } from "../services/ReadAloud.ts";

export const ReadAloudStateSchema = Schema.Struct({
  id: Schema.NullOr(Schema.String),
  status: Schema.Literals(["idle", "loading", "playing", "paused", "error"]),
  error: Schema.optionalKey(Schema.String),
});

/** What is being read aloud, and how: idle, making speech, playing, paused or failed. */
export class LiveReadAloudState extends Query.StreamService<LiveReadAloudState>()(
  "readAloud/LiveReadAloudState",
  { success: ReadAloudStateSchema },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const readAloud = yield* ReadAloud;
      return () => readAloud.state;
    }),
  );
}

/** Which way the word being read is scrolled out of the timeline's view, if it is. */
export class LiveReadAloudAway extends Query.StreamService<LiveReadAloudAway>()(
  "readAloud/LiveReadAloudAway",
  { success: Schema.NullOr(Schema.Literals(["above", "below"])) },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const readAloud = yield* ReadAloud;
      return () => readAloud.away;
    }),
  );
}
