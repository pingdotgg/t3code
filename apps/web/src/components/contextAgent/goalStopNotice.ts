import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-react";

import { m } from "../../i18n/messages";
import { readLocalApi } from "../../localApi";
import { readEnvironmentProviders } from "../../state/environments";

type GoalThread = Pick<EnvironmentThreadShell, "environmentId" | "providerInstanceId" | "goal">;

/**
 * Whether a person archiving, settling or deleting the thread stops a Goal that has not finished.
 * Only context-agent stops its Goal then (the server's ThreadClosedReactor), so a thread on any
 * other provider is never asked about.
 */
export function stopsGoal(thread: GoalThread): boolean {
  if (thread.goal == null || thread.goal.status === "complete") return false;
  const provider = readEnvironmentProviders(thread.environmentId)?.find(
    (candidate) => candidate.instanceId === thread.providerInstanceId,
  );
  return provider?.driver === "contextAgent";
}

/** The sentence a delete confirmation adds when the delete stops a Goal; none when it stops none. */
export function goalStopDeleteNotice(threads: ReadonlyArray<GoalThread>): ReadonlyArray<string> {
  if (!threads.some(stopsGoal)) return [];
  return [
    threads.length === 1
      ? m(msg("This also stops its Goal."))
      : m(msg("This also stops the Goals running in these threads.")),
  ];
}

const question = (title: string, action: "archive" | "settle" | "delete") => {
  switch (action) {
    case "archive":
      return [
        m(msg('Archive thread "{title}"?', { title })),
        m(
          msg(
            "This also stops its Goal. Unarchiving the thread later brings the thread back, but not its Goal.",
          ),
        ),
      ];
    case "settle":
      return [
        m(msg('Settle thread "{title}"?', { title })),
        m(
          msg(
            "This also stops its Goal. Un-settling the thread later brings the thread back, but not its Goal.",
          ),
        ),
      ];
    case "delete":
      return [m(msg('Delete thread "{title}"?', { title })), m(msg("This also stops its Goal."))];
  }
};

/**
 * Asks before an archive, settle or delete stops the thread's Goal ({@link stopsGoal}). Resolves
 * to null to go ahead, or to the result to return instead: the dialog's failure, or an
 * interruption when the person keeps the thread, which callers take as nothing having happened.
 */
export async function askBeforeStoppingGoal(
  thread: Pick<EnvironmentThreadShell, "title">,
  action: "archive" | "settle" | "delete",
): Promise<AsyncResult.Failure<never, never> | null> {
  const localApi = readLocalApi();
  if (localApi === undefined) return null;
  const answer = await settlePromise(() =>
    localApi.dialogs.confirm(question(thread.title, action).join("\n"), {
      variant: "destructive",
    }),
  );
  if (answer._tag === "Failure") return AsyncResult.failure(answer.cause);
  return answer.value ? null : AsyncResult.failure(Cause.interrupt());
}
