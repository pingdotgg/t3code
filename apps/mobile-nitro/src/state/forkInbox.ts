import { useAtomValue } from "@effect/atom-react";
import { createForkInboxAtoms, forkInboxTasks } from "@t3tools/client-runtime/state/fork-bots";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  isForkBotItemSnoozed,
  AuthOrchestrationOperateScope,
  MessageId,
  type ScopedThreadRef,
  type EnvironmentId,
} from "@t3tools/contracts";
import { useMemo } from "react";
import { connectionAtomRuntime } from "../connection/runtime.ts";
import { useThreadListNow } from "./threadList.ts";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { randomUUID } from "../platform/native.ts";
import { readEnvironmentScope } from "./server.ts";
import { environmentThreadDetails, threadEnvironment, environmentThreadShells } from "./threads.ts";
import { appAtomRegistry } from "./registry.ts";

export const forkInbox = createForkInboxAtoms(
  connectionAtomRuntime,
  environmentThreadShells.threadShellsAtom,
);
type Task = ReturnType<typeof forkInboxTasks>[number];
type Target = { readonly environmentId: string; readonly threadId: string };
const key = (entry: Target) => JSON.stringify([entry.environmentId, entry.threadId]);

export function markSubmitted(entry: Task, report: string) {
  forkInbox.markSubmitted(appAtomRegistry, entry, report);
}

export function useForkInbox() {
  const inbox = useAtomValue(forkInbox.inboxAtom);
  const now = useThreadListNow(inbox.items.map(({ item }) => item));
  return useMemo(() => {
    const nowMs = Date.parse(now);
    const tasks = forkInboxTasks(inbox, nowMs);
    const sleeping = inbox.items.filter(({ item }) => isForkBotItemSnoozed(item, nowMs));
    const external = new Set([...inbox.drafts, ...inbox.secretThreads].map(key));
    const pending = (thread: EnvironmentThreadShell) =>
      tasks.filter(
        (entry) => entry.environmentId === thread.environmentId && entry.threadId === thread.id,
      );
    return { pending, sleeping, external };
  }, [inbox, now]);
}

export function useForkWaitingThreads(threads: readonly EnvironmentThreadShell[]) {
  const { pending, external } = useForkInbox();
  return useMemo(
    () =>
      threads.filter(
        (thread) =>
          thread.archivedAt === null &&
          (thread.hasPendingUserInput ||
            external.has(key({ environmentId: thread.environmentId, threadId: thread.id })) ||
            (thread.botId && pending(thread).length > 0)),
      ),
    [threads, pending, external],
  );
}

export function refreshInbox(environmentId: EnvironmentId) {
  appAtomRegistry.refresh(forkInbox.questions({ environmentId, input: {} }));
}

export async function sendInboxMessage(ref: ScopedThreadRef, text: string) {
  const source = appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(ref))?.projection
    .thread;
  if (!source || !readEnvironmentScope(ref.environmentId, AuthOrchestrationOperateScope))
    return false;
  const result = await runAtomCommand(appAtomRegistry, threadEnvironment.startTurn, {
    environmentId: ref.environmentId,
    input: {
      threadId: ref.threadId,
      message: { messageId: MessageId.make(randomUUID()), role: "user", text, attachments: [] },
      runtimeMode: source.runtimeMode,
      interactionMode: source.interactionMode,
      dispatchMode: "auto",
    },
  });
  return result._tag === "Success";
}
