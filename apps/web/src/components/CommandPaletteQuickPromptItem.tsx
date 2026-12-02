import { isHomeThreadId, isListedThreadLineage } from "@t3tools/contracts";
import { type EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import { part, plural, useGT } from "gt-react";
import { MessagesSquareIcon } from "lucide-react";

import { useClientSettings } from "../hooks/useSettings";
import { newMessageId } from "../lib/utils";
import { readLocalApi } from "../localApi";
import { useVisibleThreadShells } from "../state/entities";
import { threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { ITEM_ICON_CLASS, type CommandPaletteActionItem } from "./CommandPalette.logic";
import { toastManager } from "./ui/toast";

type BroadcastCandidate = Parameters<typeof isThreadWorking>[0] &
  Pick<
    EnvironmentThreadShell,
    | "id"
    | "connectionPhase"
    | "lineage"
    | "delegatedFrom"
    | "archivedAt"
    | "deletedAt"
    | "snoozedUntil"
    | "snoozedAt"
    | "latestUserMessageAt"
    | "pendingUserInputAt"
  >;

/**
 * Top-level chats the sidebar shows as working, including those whose turn ended while their
 * subagents still run. Done chats and chats waiting on the user sit in the list instead: a
 * message there would read as the answer to their request.
 */
export function quickPromptBroadcastTargets<Thread extends BroadcastCandidate>(
  threads: ReadonlyArray<Thread>,
  now: string,
): Thread[] {
  return threads.filter(
    (thread) =>
      (thread.connectionPhase === undefined || thread.connectionPhase === "connected") &&
      isThreadWorking(thread) &&
      thread.lineage.parentThreadId === null &&
      isListedThreadLineage(thread.lineage) &&
      thread.delegatedFrom === null &&
      !isHomeThreadId(thread.id) &&
      thread.archivedAt === null &&
      thread.deletedAt === null &&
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
    title: gt`Send quick prompt to working chats`,
    description: text,
    icon: <MessagesSquareIcon className={ITEM_ICON_CLASS} />,
    run: async () => {
      const targets = quickPromptBroadcastTargets(threads, new Date().toISOString());
      if (targets.length === 0) {
        toastManager.add({ type: "info", title: gt`No chats are working right now` });
        return;
      }
      const confirmed = await readLocalApi()?.dialogs.confirm(
        gt`Send "${{ prompt: text }}" to ${plural(
          { count: targets.length },
          {
            one: part`${{ count: targets.length }} working chat`,
            other: part`${{ count: targets.length }} working chats`,
          },
        )}?`,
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
          title: gt`Sent to ${plural(
            { count: targets.length },
            {
              one: part`${{ count: targets.length }} chat`,
              other: part`${{ count: targets.length }} chats`,
            },
          )}`,
        });
        return;
      }
      toastManager.add({
        type: "error",
        title: gt`Sent to ${{ sent: targets.length - failed.length }} of ${{ total: targets.length }} chats`,
        description: failed.map((thread) => thread.title).join(", "),
      });
    },
  };
}
