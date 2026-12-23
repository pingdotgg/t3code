import type { ServerScheduledUpdate } from "@t3tools/contracts/server";
import { type M, type Msg, mSource, msg, part, plural } from "gt-i18n";

function scheduledUpdateMessage({
  threads,
  needsInput,
}: Pick<ServerScheduledUpdate, "threads" | "needsInput">): string | Msg {
  if (threads === 0) return msg("Restarting soon");
  if (needsInput === 0) {
    return msg`${plural(
      { threads },
      {
        one: part`Restarts when ${{ threads }} thread finishes`,
        other: part`Restarts when ${{ threads }} threads finish`,
      },
    )}`;
  }
  if (needsInput === threads) {
    return msg`${plural(
      { threads },
      {
        one: part`Restarts when ${{ threads }} thread gets your input and finishes`,
        other: part`Restarts when ${{ threads }} threads get your input and finish`,
      },
    )}`;
  }
  return msg`${plural(
    { needsInput },
    {
      one: part`Restarts when ${{ threads }} threads finish. ${{ needsInput }} needs your input.`,
      other: part`Restarts when ${{ threads }} threads finish. ${{ needsInput }} need your input.`,
    },
  )}`;
}

/** What a scheduled update waits for, or why its restart failed. */
export function scheduledUpdateText(update: ServerScheduledUpdate, resolve: M = mSource): string {
  return update.failure ?? resolve(scheduledUpdateMessage(update));
}
