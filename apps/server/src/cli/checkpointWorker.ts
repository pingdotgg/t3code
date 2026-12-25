import * as Effect from "effect/Effect";
import * as Command from "effect/cli/Command";

/** Single-executable builds lack Node, so they use this subcommand instead of checkpoint-worker.mjs. */
export const checkpointWorkerCommand = Command.make("__checkpoint-worker").pipe(
  Command.unlisted,
  Command.withHandler(() =>
    Effect.promise(() => import("../checkpointing/checkpointWorkerProcess.ts")).pipe(
      Effect.flatMap(({ runCheckpointWorker }) => runCheckpointWorker),
    ),
  ),
);
