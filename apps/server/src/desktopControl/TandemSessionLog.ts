import type { TandemSessionLogEntry } from "@t3tools/contracts/tandemSession";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";

const FILE_NAME = "tandem-session-log.jsonl";

const encodeLine = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      at: Schema.String,
      bubbleId: Schema.String,
      threadId: Schema.NullOr(Schema.String),
      outcome: Schema.Struct({ kind: Schema.String, into: Schema.optionalKey(Schema.String) }),
    }),
  ),
);

/**
 * One line per bubble that left the board: ids, time and the kind of outcome. The goal and the
 * reason are the model's words and can quote what the user said, so neither is written.
 */
export class TandemSessionLog extends Context.Service<
  TandemSessionLog,
  { readonly append: (entry: TandemSessionLogEntry) => Effect.Effect<void> }
>()("t3/desktopControl/TandemSessionLog") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const file = path.join(stateDir, FILE_NAME);
  return TandemSessionLog.of({
    append: Effect.fn("TandemSessionLog.append")(function* ({ at, bubbleId, threadId, outcome }) {
      const { kind } = outcome;
      const left = kind === "merged" ? { kind, into: outcome.into } : { kind };
      yield* encodeLine({ at, bubbleId, threadId, outcome: left }).pipe(
        Effect.flatMap((line) => fs.writeFileString(file, `${line}\n`, { flag: "a" })),
        Effect.catch((cause) =>
          Effect.logWarning("Tandem could not write its session log", {
            bubbleId,
            cause,
          }),
        ),
      );
    }),
  });
});

export const layer = Layer.effect(TandemSessionLog, make);
