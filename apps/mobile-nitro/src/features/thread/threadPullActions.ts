import {
  canSnooze,
  effectiveSnoozed,
  resolveSnoozePreset,
} from "@t3tools/client-runtime/state/thread-settled";
import type { ScopedThreadRef } from "@t3tools/contracts";
import type { SnoozePresetSetting } from "@t3tools/contracts/settings";
import { msg } from "gt-i18n";

import { openNewChatWithDraft } from "../../navigation/rootNavigation.ts";
import { beginNewChat, selectNewChatProject } from "../../state/newChat.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentServerConfigsAtom } from "../../state/threadList.ts";
import { environmentProjects, environmentThreadShells } from "../../state/threads.ts";
import { settleThread, snoozeThread } from "../home/threadListActions.ts";

/** apps/mobile's useThreadPullActions: lean left to settle, straight up for a new thread, right to snooze. */
export const THREAD_PULL_ACTIONS = [
  {
    id: "settle",
    icon: "checkmark",
    label: msg({ context: "verb, thread action" })`Settle`,
    tone: "success",
  },
  {
    id: "new-thread",
    icon: "square.and.pencil",
    label: msg({ context: "short label under a button that starts a new thread" })`New`,
    tone: "primary",
  },
  {
    id: "snooze",
    icon: "clock",
    label: msg({ context: "verb, thread action" })`Snooze`,
    tone: "warning",
  },
] as const;

export type ThreadPullAction = (typeof THREAD_PULL_ACTIONS)[number];

export const THREAD_PULL_DEFAULT_ACTION = 1;
export const THREAD_PULL_SNOOZE: SnoozePresetSetting = {
  kind: "at",
  day: "tomorrow",
  time: "09:00",
};

function liveThread(threadRef: ScopedThreadRef) {
  return appAtomRegistry.get(environmentThreadShells.threadShellAtom(threadRef));
}

/** Which of THREAD_PULL_ACTIONS can run now, as a bit per action. */
export function threadPullEnabledMask(
  threadRef: ScopedThreadRef,
  snooze: SnoozePresetSetting,
): number {
  const thread = liveThread(threadRef);
  const now = new Date();
  const configLoaded =
    thread !== null && appAtomRegistry.get(environmentServerConfigsAtom).has(thread.environmentId);
  const nowIso = now.toISOString();
  const enabled = {
    settle: configLoaded && thread.settledOverride !== "settled",
    "new-thread": true,
    snooze:
      configLoaded &&
      !effectiveSnoozed(thread, { now: nowIso }) &&
      canSnooze(thread, { now: nowIso }) &&
      resolveSnoozePreset(snooze, now) !== null,
  };
  return THREAD_PULL_ACTIONS.reduce(
    (mask, action, index) => (enabled[action.id] ? mask | (1 << index) : mask),
    0,
  );
}

/** Runs a pulled action; settle and snooze call `onReturnToList` once they start. */
export function runThreadPullAction(
  action: ThreadPullAction,
  threadRef: ScopedThreadRef,
  snooze: SnoozePresetSetting,
  onReturnToList: (() => void) | undefined,
): void {
  const thread = liveThread(threadRef);
  if (thread === null) return;
  switch (action.id) {
    case "settle":
      void settleThread(thread, onReturnToList);
      return;
    case "snooze": {
      const preset = resolveSnoozePreset(snooze, new Date());
      if (preset !== null) void snoozeThread(thread, preset.snoozedUntil, onReturnToList);
      return;
    }
    case "new-thread": {
      const project = appAtomRegistry.get(
        environmentProjects.projectAtom({
          environmentId: thread.environmentId,
          projectId: thread.projectId,
        }),
      );
      beginNewChat();
      if (project !== null && project.archivedAt == null) {
        selectNewChatProject(thread.environmentId, thread.projectId);
      }
      openNewChatWithDraft();
      return;
    }
  }
}
