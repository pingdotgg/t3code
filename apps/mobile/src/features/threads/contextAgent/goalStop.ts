import {
  goalStopDeleteSentence,
  goalStopQuestion,
  goalStopsWithThread,
} from "@t3tools/client-runtime/context-agent-board-presentation";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { msg } from "gt-react-native";

import * as Dialog from "../../../components/ui/Dialog";
import { m } from "../../../i18n/messages";
import { appAtomRegistry } from "../../../state/atom-registry";
import { environmentPresentations } from "../../../state/presentation";

type GoalThread = Pick<EnvironmentThreadShell, "environmentId" | "providerInstanceId" | "goal">;

/** Whether a person archiving, settling or deleting the thread stops a Goal that has not finished. */
export function stopsGoal(thread: GoalThread): boolean {
  return goalStopsWithThread(
    thread,
    () =>
      appAtomRegistry
        .get(environmentPresentations.providersByEnvironmentAtom)
        .get(thread.environmentId)
        ?.find((candidate) => candidate.instanceId === thread.providerInstanceId)?.driver,
  );
}

/** Asks before an archive or settle stops the thread's Goal ({@link stopsGoal}); true to go ahead. */
export function askBeforeStoppingGoal(
  thread: Pick<EnvironmentThreadShell, "title">,
  action: "archive" | "settle",
): Promise<boolean> {
  const question = goalStopQuestion(thread.title, action, m);
  return new Promise((resolve) =>
    Dialog.confirm({
      title: question.title,
      message: question.message,
      confirmText:
        action === "archive"
          ? m(msg("Archive", { $context: "verb, thread action" }))
          : m(msg("Settle", { $context: "verb, thread action" })),
      destructive: true,
      onConfirm: () => resolve(true),
      onCancel: () => resolve(false),
    }),
  );
}

/** The sentence a delete confirmation adds when the delete stops the thread's Goal. */
export function goalStopDeleteNotice(thread: GoalThread): string | null {
  return stopsGoal(thread) ? goalStopDeleteSentence(1, m) : null;
}
