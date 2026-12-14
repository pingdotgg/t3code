import { useAtomValue } from "@effect/atom-react";
import {
  forkInboxSelection,
  type ThreadPendingUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type RuntimeRequestId,
  type ThreadId,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { useState } from "react";
import * as Dialog from "../components/ui/Dialog";
import { useThreadListNow } from "../features/threads/use-thread-list-now";
import { appAtomRegistry } from "./atom-registry";
import { refreshForkWaiting } from "./fork-inbox";
import { readEnvironmentScope, useEnvironmentScope } from "./session";
import { environmentThreadDetails, threadEnvironment } from "./threads";
import { useAtomCommand } from "./use-atom-command";

type Thread = { readonly environmentId: EnvironmentId; readonly id: ThreadId };
const updating = Atom.family((_key: string) => Atom.make<RuntimeRequestId | null>(null));

function isCurrent(thread: Thread, request: ThreadPendingUserInput) {
  const question = request.questions[0];
  if (!question?.forkRevision) return true;
  const current = appAtomRegistry
    .get(
      environmentThreadDetails.pendingRequestsAtom({
        environmentId: thread.environmentId,
        threadId: thread.id,
      }),
    )
    ?.userInputs.find((r) => r.requestId === request.requestId)?.questions[0];
  return (
    current?.forkRevision === question.forkRevision &&
    current.forkSnoozedUntil === question.forkSnoozedUntil
  );
}

export function useForkQuestionSelection(
  thread: Thread | null,
  requests: readonly ThreadPendingUserInput[],
  first: boolean,
) {
  const gt = useGT();
  const [selected, select] = useState<RuntimeRequestId | null>(null);
  const busy = updating(JSON.stringify([thread?.environmentId, thread?.id]));
  const updatingId = useAtomValue(busy);
  const canOperate = useEnvironmentScope(
    thread?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  const snooze = useAtomCommand(threadEnvironment.snoozeUserInput);
  const now = useThreadListNow(
    requests.map((r) => ({ snoozedUntil: r.questions[0]?.forkSnoozedUntil ?? null })),
  );
  const nowMs = Date.parse(now);
  const snoozed: ThreadPendingUserInput[] = [];
  const available: ThreadPendingUserInput[] = [];
  for (const pending of requests) {
    const q = pending.questions[0];
    if (q?.forkRevision && q.forkSnoozedUntil && Date.parse(q.forkSnoozedUntil) > nowMs)
      snoozed.push(pending);
    else available.push(pending);
  }
  const { choices, active } = forkInboxSelection(
    available,
    first && !available.some((r) => r.requestId === selected)
      ? (available[0]?.requestId ?? null)
      : selected,
  );
  const request = active[0] ?? null;
  const change = async (target: ThreadPendingUserInput, until: string | null) => {
    const revision = target.questions[0]?.forkRevision;
    if (
      !thread ||
      !revision ||
      appAtomRegistry.get(busy) ||
      !readEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope) ||
      !isCurrent(thread, target)
    )
      return;
    const { environmentId, id: threadId } = thread;
    appAtomRegistry.set(busy, target.requestId);
    const result = await snooze({
      environmentId,
      input: { threadId, requestId: target.requestId, revision, snoozedUntil: until },
    }).finally(() => appAtomRegistry.set(busy, null));
    if (result._tag === "Failure") {
      Dialog.alert(gt`An error occurred.`, gt`Try again.`);
      return;
    }
    refreshForkWaiting(environmentId);
    if (until === null) select(target.requestId);
    else select((current) => (current === target.requestId ? null : current));
  };
  return {
    request,
    updatingId,
    canSubmit: () =>
      thread !== null &&
      request !== null &&
      appAtomRegistry.get(busy) !== request.requestId &&
      isCurrent(thread, request),
    inboxBar: {
      choices,
      selected: request?.requestId ?? null,
      select,
      snoozed,
      updatingId,
      ...(canOperate
        ? { onWake: (target: ThreadPendingUserInput) => void change(target, null) }
        : {}),
      onLater: request?.questions[0]?.forkRevision
        ? (until: string) => void change(request, until)
        : undefined,
    },
  };
}
