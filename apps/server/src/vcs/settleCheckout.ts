import * as NodeWorkerThreads from "node:worker_threads";

import * as Effect from "effect/Effect";

import { rawAsset } from "../rawAsset.ts";

// A hook or filter can leave something running that still writes to the files.
/** Whether a trace2 event log shows that Git finished and started no program but itself. */
export const startedOnlyGit = (trace: string) =>
  trace.includes('"event":"atexit"') && !/"event":"child_start".*"argv":\["(?!git")/.test(trace);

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
  Effect.callback<boolean>((resume) => {
    const source = rawAsset("vcs/settleCheckout.raw.cjs");
    const worker = new NodeWorkerThreads.Worker(source, {
      eval: true,
      workerData: { ...input, source },
    });
    let failure: unknown;
    worker.once("error", (cause) => {
      failure = cause;
    });
    // Only then have all its threads stopped writing.
    worker.once("exit", (code) =>
      resume(
        code === 0
          ? Effect.succeed(true)
          : Effect.logDebug("new worktree files could not be settled", { cause: failure }).pipe(
              Effect.as(false),
            ),
      ),
    );
    return Effect.promise(() => worker.terminate());
  });
