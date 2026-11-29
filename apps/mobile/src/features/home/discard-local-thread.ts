import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";

import type { QueuedThreadMessage } from "../../state/thread-outbox-model";

export interface LocalThreadDiscardDependencies {
  /** The thread rows the server sent; a thread missing here was never created there. */
  readonly serverThreads: () => ReadonlyArray<EnvironmentThreadShell>;
  readonly queuedMessages: () => Readonly<Record<string, ReadonlyArray<QueuedThreadMessage>>>;
  readonly removeMessage: (message: QueuedThreadMessage) => Promise<boolean>;
  readonly discardVoice: (voiceId: string) => Promise<void>;
}

/**
 * A chat started on this phone and still queued in the outbox (e.g. waiting for a transcript that
 * never comes) is unknown to the server, so it is deleted here, with the recording it waits for.
 * Null: not local only, the server deletes it; else whether the outbox let go of every message.
 */
export async function discardLocalThread(
  thread: Pick<EnvironmentThreadShell, "environmentId" | "id">,
  dependencies: LocalThreadDiscardDependencies,
): Promise<boolean | null> {
  const onServer = dependencies
    .serverThreads()
    .some((row) => row.id === thread.id && row.environmentId === thread.environmentId);
  if (onServer) return null;
  const queue =
    dependencies.queuedMessages()[
      threadKey({ environmentId: thread.environmentId, threadId: thread.id })
    ] ?? [];
  if (!queue.some((message) => message.creation !== undefined)) return null;
  let removedAll = true;
  for (const message of queue) {
    if (!(await dependencies.removeMessage(message))) removedAll = false;
    else if (message.awaitingVoiceId) await dependencies.discardVoice(message.awaitingVoiceId);
  }
  return removedAll;
}
