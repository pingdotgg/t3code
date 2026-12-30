import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { teamRelayFailure } from "@t3tools/client-runtime/state/team-relay";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ContextMenuSource } from "@t3tools/contracts/ipc";
import { msg, useMessages } from "gt-react";

import type { ContextMenuIcon } from "~/contextMenuFallback";
import { readLocalApi } from "~/localApi";
import { teamRelayEnvironment } from "~/state/teamRelay";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  buildSplitContextMenuItems,
  isSplitContextAction,
  runSplitContextMenuAction,
} from "../split/openInSplit";
import { joinMenuGroups } from "../threadActionMenu.logic";
import { stackedThreadToast, toastManager } from "../ui/toast";

/**
 * The menu of a thread someone shared, from its row and its header. Pin, Settle, Rename and the
 * rest act on the owner's thread, so only what this person can do to their own copy is here.
 */
export function useSharedThreadMenu(environmentId: EnvironmentId) {
  const m = useMessages();
  const runChatAction = useAtomCommand(teamRelayEnvironment.chatAction, {
    label: "Leave shared thread",
    reportFailure: false,
  });

  const openMenu = async (
    thread: { readonly groupId: string; readonly title: string; readonly canLeave: boolean },
    position: { readonly x: number; readonly y: number },
    source?: ContextMenuSource,
  ) => {
    const api = readLocalApi();
    if (!api) return;
    const target = { kind: "shared-thread", environmentId, groupId: thread.groupId } as const;
    const items = joinMenuGroups([
      buildSplitContextMenuItems(target, m),
      thread.canLeave
        ? [
            {
              id: "leave" as const,
              label: m(msg("Leave shared thread…")),
              icon: "log-out" satisfies ContextMenuIcon,
              destructive: true,
            },
          ]
        : [],
    ]);
    if (items.length === 0) return;
    const picked = await api.contextMenu.show(items, position, source);
    if (picked === null) return;
    if (isSplitContextAction(picked)) {
      runSplitContextMenuAction(picked, target, thread.title);
      return;
    }
    const confirmed = await api.dialogs.confirm(
      [
        m(msg`Leave shared thread "${{ title: thread.title }}"?`),
        m(msg("It leaves your Threads list. Its owner can share it with you again.")),
      ].join("\n"),
      { variant: "destructive" },
    );
    if (!confirmed) return;
    const result = await runChatAction({
      environmentId,
      input: { _tag: "leaveThread", groupId: thread.groupId },
    });
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: m(msg("Failed to leave shared thread")),
        description:
          teamRelayFailure(squashAtomCommandFailure(result)) ?? m(msg("The request failed.")),
      }),
    );
  };

  return { openMenu };
}
