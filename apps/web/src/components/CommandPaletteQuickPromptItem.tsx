import { isHomeThreadId, isListedThreadLineage } from "@t3tools/contracts";
import {
  threadRuntimeIsActive,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import { useGT } from "gt-react";
import { MessagesSquareIcon } from "lucide-react";

import { useClientSettings } from "../hooks/useSettings";
import { newMessageId } from "../lib/utils";
import { readLocalApi } from "../localApi";
import { useVisibleThreadShells } from "../state/entities";
import { threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { ITEM_ICON_CLASS, type CommandPaletteActionItem } from "./CommandPalette.logic";
import { toastManager } from "./ui/toast";

type BroadcastCandidate = Pick<
  EnvironmentThreadShell,
  | "id"
  | "connectionPhase"
  | "runtime"
  | "lineage"
  | "delegatedFrom"
  | "archivedAt"
  | "deletedAt"
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "pendingSubagentRequest"
  | "snoozedUntil"
  | "snoozedAt"
  | "latestUserMessageAt"
  | "pendingUserInputAt"
>;

/**
 * Top-level chats with a turn in flight. Chats waiting on the user are left out: a message there
 * would read as the answer to their request.
 */
function quickPromptBroadcastTargets<Thread extends BroadcastCandidate>(
  threads: ReadonlyArray<Thread>,
  now: string,
): Thread[] {
  return threads.filter(
    (thread) =>
      (thread.connectionPhase === undefined || thread.connectionPhase === "connected") &&
      threadRuntimeIsActive(thread.runtime) &&
      thread.lineage.parentThreadId === null &&
      isListedThreadLineage(thread.lineage) &&
      thread.delegatedFrom === null &&
      !isHomeThreadId(thread.id) &&
      thread.archivedAt === null &&
      thread.deletedAt === null &&
      !thread.hasPendingApprovals &&
      !thread.hasPendingUserInput &&
      thread.pendingSubagentRequest == null &&
      !effectiveSnoozed(thread, { now }),
  );
}

/** Sends the saved quick prompt to every working chat, as Tab then Enter would in each. */
export function useCommandPaletteQuickPromptItem(): CommandPaletteActionItem | null {
  const gt = useGT();
  const quickPrompt = useClientSettings((settings) => settings.quickPrompt);
  const followUpBehavior = useClientSettings((settings) => settings.followUpBehavior);
  const threads = useVisibleThreadShells();
  const startThreadTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });
  const text = quickPrompt.trim();
  if (text.length === 0) return null;

  return {
    kind: "action",
    value: "action:broadcast-quick-prompt",
    searchTerms: ["quick prompt", "send", "all", "broadcast", "working", "running", "status"],
    title: gt("Send quick prompt to working chats"),
    description: text,
    icon: <MessagesSquareIcon className={ITEM_ICON_CLASS} />,
    run: async () => {
      const targets = quickPromptBroadcastTargets(threads, new Date().toISOString());
      if (targets.length === 0) {
        toastManager.add({ type: "info", title: gt("No chats are working right now") });
        return;
      }
      const confirmed = await readLocalApi()?.dialogs.confirm(
        gt(
          'Send "{prompt}" to {count, plural, one {{count} working chat} other {{count} working chats}}?',
          {
            prompt: text,
            count: targets.length,
          },
        ),
      );
      if (!confirmed) return;
      const results = await Promise.all(
        targets.map((thread) =>
          startThreadTurn({
            environmentId: thread.environmentId,
            input: {
              threadId: thread.id,
              message: { messageId: newMessageId(), role: "user", text, attachments: [] },
              runtimeMode: thread.runtimeMode,
              interactionMode: thread.interactionMode,
              dispatchMode: followUpBehavior,
            },
          }),
        ),
      );
      const failed = targets.filter((_, index) => results[index]!._tag === "Failure");
      if (failed.length === 0) {
        toastManager.add({
          type: "success",
          title: gt("Sent to {count, plural, one {{count} chat} other {{count} chats}}", {
            count: targets.length,
          }),
        });
        return;
      }
      toastManager.add({
        type: "error",
        title: gt("Sent to {sent} of {total} chats", {
          sent: targets.length - failed.length,
          total: targets.length,
        }),
        description: failed.map((thread) => thread.title).join(", "),
      });
    },
  };
}
