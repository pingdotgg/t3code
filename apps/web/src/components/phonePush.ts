import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { readThreadCheckpointSummaries } from "../state/entities";
import { serverEnvironment } from "../state/server";
import { catchUpText, summarizeCatchUp } from "./chat/catchUp.logic";

export const PHONE_PUSH_TITLE = "Biscuit Code";

/** Pushes the thread's catch-up to the phone through the thread's server; its ntfy settings decide whether anything is sent. */
export function pushCatchUpToPhone(input: {
  readonly threadRef: ScopedThreadRef;
  readonly threadTitle: string;
  readonly sinceMs: number;
  readonly pending: boolean;
  readonly dedupeKey: string;
}): void {
  const summary = summarizeCatchUp({
    sinceMs: input.sinceMs,
    checkpoints: readThreadCheckpointSummaries(input.threadRef).map((checkpoint) => ({
      completedAtMs: Date.parse(checkpoint.completedAt),
      files: checkpoint.files,
    })),
    messages: [],
    pending: input.pending,
  }) ?? {
    fileCount: 0,
    additions: 0,
    deletions: 0,
    topPaths: [],
    checkFailures: 0,
    pending: input.pending,
  };
  void runAtomCommand(
    appAtomRegistry,
    serverEnvironment.notifyPhone,
    {
      environmentId: input.threadRef.environmentId,
      input: {
        title: PHONE_PUSH_TITLE,
        body: catchUpText(summary, input.threadTitle),
        dedupeKey: input.dedupeKey,
      },
    },
    { reportFailure: false, reportDefect: false },
  );
}
