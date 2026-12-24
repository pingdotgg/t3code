import type {
  AgentSessionImportResult,
  AgentSessionSkipCounts,
} from "@t3tools/contracts/agentSessions";
import * as Struct from "effect/Struct";
import { type M, msg, type Msg, mSource, part, plural } from "gt-i18n";

const REASON_MESSAGES: Record<
  Exclude<keyof AgentSessionSkipCounts, "failed">,
  (count: number) => string | Msg
> = {
  limit: (count) =>
    msg`${plural(
      { count },
      {
        one: part`${{ count }} thread was over an import limit.`,
        other: part`${{ count }} threads were over an import limit.`,
      },
    )}`,
  unreadable: (count) =>
    msg`${plural(
      { count },
      {
        one: part`${{ count }} thread could not be read. Try importing it again.`,
        other: part`${{ count }} threads could not be read. Try importing them again.`,
      },
    )}`,
  "outside-project": (count) =>
    msg`${plural(
      { count },
      {
        one: part`${{ count }} thread belongs to a different project folder.`,
        other: part`${{ count }} threads belong to a different project folder.`,
      },
    )}`,
  "nothing-to-import": (count) =>
    msg`${plural(
      { count },
      {
        one: part`${{ count }} thread had no conversation to import.`,
        other: part`${{ count }} threads had no conversation to import.`,
      },
    )}`,
  "thread-diverged": (count) =>
    msg`${plural(
      { count },
      {
        one: part`${{ count }} thread is already in T3 Code with different messages.`,
        other: part`${{ count }} threads are already in T3 Code with different messages.`,
      },
    )}`,
  "thread-deleting": (count) =>
    msg`${plural(
      { count },
      {
        one: part`${{ count }} thread is still being deleted. Try again later.`,
        other: part`${{ count }} threads are still being deleted. Try again later.`,
      },
    )}`,
};

/** Why imports skipped threads, one sentence per reason, or "" when none were skipped. */
export function skippedThreadsMessage(
  results: ReadonlyArray<Pick<AgentSessionImportResult, "skippedCount" | "skippedByReason">>,
  resolve: M = mSource,
): string {
  // Holds failures, reasons this client does not know, and totals from servers that send no reasons.
  let count = results.reduce((total, result) => total + result.skippedCount, 0);
  const sentences: Array<string> = [];
  for (const reason of Struct.keys(REASON_MESSAGES)) {
    const known = results.reduce(
      (total, result) => total + (result.skippedByReason?.[reason] ?? 0),
      0,
    );
    if (known === 0) continue;
    count -= known;
    sentences.push(resolve(REASON_MESSAGES[reason](known)));
  }
  if (count > 0) {
    sentences.push(
      resolve(
        msg`${plural(
          { count },
          {
            one: part`${{ count }} thread could not be imported.`,
            other: part`${{ count }} threads could not be imported.`,
          },
        )}`,
      ),
    );
  }
  return sentences.join(" ");
}
