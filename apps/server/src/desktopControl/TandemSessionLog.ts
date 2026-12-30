import { TandemSessionLogEntry } from "@t3tools/contracts/tandemSession";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";

const FILE_NAME = "tandem-session-log.jsonl";

const encodeEntry = Schema.encodeEffect(Schema.fromJsonString(TandemSessionLogEntry));

/** One line per bubble that left the board: ids, time, goal and outcome, never what was said. */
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
    append: Effect.fn("TandemSessionLog.append")(function* (entry) {
      yield* encodeEntry(entry).pipe(
        Effect.flatMap((line) => fs.writeFileString(file, `${line}\n`, { flag: "a" })),
        Effect.catch((cause) =>
          Effect.logWarning("Tandem could not write its session log", {
            bubbleId: entry.bubbleId,
            cause,
          }),
        ),
      );
    }),
  });
});

export const layer = Layer.effect(TandemSessionLog, make);
