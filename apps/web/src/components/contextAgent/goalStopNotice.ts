import {
  goalStopDeleteSentence,
  goalStopQuestion,
  goalStopsWithThread,
} from "@t3tools/client-runtime/context-agent-board-presentation";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";

import { m } from "../../i18n/messages";
import { readLocalApi } from "../../localApi";
import { readEnvironmentProviders } from "../../state/environments";

type GoalThread = Pick<EnvironmentThreadShell, "environmentId" | "providerInstanceId" | "goal">;

/** Whether a person archiving, settling or deleting the thread stops a Goal that has not finished. */
export function stopsGoal(thread: GoalThread): boolean {
  return goalStopsWithThread(
    thread,
    () =>
      readEnvironmentProviders(thread.environmentId)?.find(
        (candidate) => candidate.instanceId === thread.providerInstanceId,
      )?.driver,
  );
}

/** The sentence a delete confirmation adds when the delete stops a Goal; none when it stops none. */
export function goalStopDeleteNotice(threads: ReadonlyArray<GoalThread>): ReadonlyArray<string> {
  if (!threads.some(stopsGoal)) return [];
  return [goalStopDeleteSentence(threads.length, m)];
}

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
  const question = goalStopQuestion(thread.title, action, m);
  const answer = await settlePromise(() =>
    localApi.dialogs.confirm(`${question.title}\n${question.message}`, {
      variant: "destructive",
    }),
  );
  if (answer._tag === "Failure") return AsyncResult.failure(answer.cause);
  return answer.value ? null : AsyncResult.failure(Cause.interrupt());
}
