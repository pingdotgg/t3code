import type { ThreadPendingUserInput } from "@t3tools/client-runtime/state/thread-requests";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope, type ScopedThreadRef } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { readEnvironmentScope } from "../../state/server.ts";
import { useThreadListNow } from "../../state/threadList.ts";
import { whileResponding } from "../../state/threadRequests.ts";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { chooseCustomSnooze } from "../home/threadListActions.ts";

export function useSleepingQuestions(choices: readonly ThreadPendingUserInput[]) {
  const times = choices.map(({ questions }) => ({
    snoozedUntil: questions[0]?.forkSnoozedUntil ?? null,
  }));
  const now = Date.parse(useThreadListNow(times));
  const sleeping = new Set<string>();
  for (const request of choices) {
    const q = request.questions[0];
    if (q?.forkRevision !== undefined && q.forkSnoozedUntil && Date.parse(q.forkSnoozedUntil) > now)
      sleeping.add(request.requestId);
  }
  return sleeping;
}

export function setQuestionSnooze(
  ref: ScopedThreadRef,
  request: ThreadPendingUserInput,
  snoozedUntil: string | null,
) {
  const original = request.questions[0];
  const revision = original?.forkRevision;
  if (
    revision === undefined ||
    !readEnvironmentScope(ref.environmentId, AuthOrchestrationOperateScope)
  )
    return;
  // The native date chooser can remain open across edits or an answer on another device.
  const latest = appAtomRegistry
    .get(environmentThreadDetails.pendingRequestsAtom(ref))
    ?.userInputs.find((r) => r.requestId === request.requestId)?.questions[0];
  if (latest?.forkRevision !== revision || latest.forkSnoozedUntil !== original?.forkSnoozedUntil)
    return;
  return whileResponding(request.requestId, () =>
    runAtomCommand(appAtomRegistry, threadEnvironment.snoozeUserInput, {
      environmentId: ref.environmentId,
      input: { threadId: ref.threadId, requestId: request.requestId, revision, snoozedUntil },
    }),
  );
}

export function ForkQuestionLater(props: {
  readonly threadRef: ScopedThreadRef;
  readonly request: ThreadPendingUserInput;
  readonly disabled: boolean;
  readonly onBack?: (() => void) | undefined;
}) {
  const m = useMessages();
  const later = async () => {
    const until = await chooseCustomSnooze();
    if (!until) return;
    const result = await setQuestionSnooze(props.threadRef, props.request, until);
    if (result?._tag === "Success") props.onBack?.();
  };
  return (
    <Button
      compact
      tone="text"
      label={m(msg("Later"))}
      disabled={props.disabled}
      onPress={() => void later()}
    />
  );
}
