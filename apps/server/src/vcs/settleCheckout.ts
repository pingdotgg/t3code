import * as NodeWorkerThreads from "node:worker_threads";

import * as Effect from "effect/Effect";

import { rawAsset } from "../rawAsset.ts";

// Git re-reads a file stamped in its index's own second or later, as an edit in that second can
// keep the size and time. This dates a new checkout's files the second before and writes an index
// that says so to `copyPath`, so any later edit shows. Nothing else may write to the files. False
// when Git has to re-read them, which is right however far this got: their times then differ.
export const settleCheckout = (input: {
  readonly root: string;
  readonly indexPath: string;
  readonly indexSecond: number;
  readonly copyPath: string;
}) =>
  Effect.callback<"settled" | "unneeded" | false>((resume) => {
    const source = rawAsset("vcs/settleCheckout.raw.cjs");
    const worker = new NodeWorkerThreads.Worker(source, {
      eval: true,
      workerData: { ...input, source },
    });
    worker.once("message", (result: "settled" | "unneeded") => resume(Effect.succeed(result)));
    worker.once("error", (cause) =>
      resume(
        Effect.logDebug("new worktree files could not be settled", { cause }).pipe(
          Effect.as(false as const),
        ),
      ),
    );
    worker.once("exit", () => resume(Effect.succeed(false)));
    return Effect.sync(() => void worker.terminate());
  });
