import { threadRuntimeCanArchive } from "@t3tools/client-runtime/state/models";
import {
  canSnooze,
  effectiveSnoozed,
  resolveSnoozePreset,
} from "@t3tools/client-runtime/state/thread-settled";
import {
  threadPullSlots,
  type ThreadPullActionId,
  type ThreadPullSettings,
} from "@t3tools/client-runtime/thread-pull-settings";
import type { ScopedThreadRef } from "@t3tools/contracts";
import type { SnoozePresetSetting } from "@t3tools/contracts/settings";
import { msg, type Msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";

import { openNewChatWithDraft } from "../../navigation/rootNavigation.ts";
import { beginNewChat, selectNewChatProject } from "../../state/newChat.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentServerConfigsAtom } from "../../state/threadList.ts";
import { environmentProjects, environmentThreadShells } from "../../state/threads.ts";
import {
  archiveThread,
  pinThread,
  settleThread,
  snoozeThread,
  unpinThread,
} from "../home/threadListActions.ts";

export type ThreadPullTone = "primary" | "success" | "warning" | "neutral";

export interface ThreadPullAction {
  readonly id: ThreadPullActionId;
  readonly icon: string;
  readonly label: string | Msg;
  readonly tone: ThreadPullTone;
}

const SETTLE: ThreadPullAction = {
  id: "settle",
  icon: "checkmark",
  label: msg({ context: "verb, thread action" })`Settle`,
  tone: "success",
};
const NEW_THREAD: ThreadPullAction = {
  id: "new-thread",
  icon: "square.and.pencil",
  label: msg({ context: "short label under a button that starts a new thread" })`New`,
  tone: "primary",
};
const SNOOZE: ThreadPullAction = {
  id: "snooze",
  icon: "clock",
  label: msg({ context: "verb, thread action" })`Snooze`,
  tone: "warning",
};
const ARCHIVE: ThreadPullAction = {
  id: "archive",
  icon: "archivebox",
  label: msg({ context: "verb, thread action" })`Archive`,
  tone: "primary",
};
const PIN: ThreadPullAction = {
  id: "pin",
  icon: "pin",
  label: msg({ context: "verb, thread action" })`Pin`,
  tone: "neutral",
};
const UNPIN: ThreadPullAction = {
  id: "pin",
  icon: "pin.slash",
  label: msg({ context: "verb, thread action" })`Unpin`,
  tone: "neutral",
};
const BACK: ThreadPullAction = {
  id: "back",
  icon: Platform.OS === "android" ? "arrow.left" : "chevron.left",
  label: msg({ context: "short label under a button that goes back to the thread list" })`Back`,
  tone: "neutral",
};

function threadPullAction(id: ThreadPullActionId, pinned: boolean): ThreadPullAction {
  switch (id) {
    case "settle":
      return SETTLE;
    case "new-thread":
      return NEW_THREAD;
    case "snooze":
      return SNOOZE;
    case "archive":
      return ARCHIVE;
    case "pin":
      return pinned ? UNPIN : PIN;
    case "back":
      return BACK;
  }
}

export function threadPullBarActions(
  settings: ThreadPullSettings,
  pinned: boolean,
): ReadonlyArray<ThreadPullAction | null> {
  return threadPullSlots(settings).map((slot) =>
    slot === null ? null : threadPullAction(slot, pinned),
  );
}

function liveThread(threadRef: ScopedThreadRef) {
  return appAtomRegistry.get(environmentThreadShells.threadShellAtom(threadRef));
}

export function threadPullEnabledMask(
  actions: ReadonlyArray<ThreadPullAction | null>,
  threadRef: ScopedThreadRef,
  snooze: SnoozePresetSetting,
  canReturnToList: boolean,
): number {
  const thread = liveThread(threadRef);
  const now = new Date();
  const configLoaded =
    thread !== null && appAtomRegistry.get(environmentServerConfigsAtom).has(thread.environmentId);
  const nowIso = now.toISOString();
  const enabled: Record<ThreadPullActionId, boolean> = {
    settle: configLoaded && thread.settledOverride !== "settled",
    "new-thread": true,
    snooze:
      configLoaded &&
      !effectiveSnoozed(thread, { now: nowIso }) &&
      canSnooze(thread, { now: nowIso }) &&
      resolveSnoozePreset(snooze, now) !== null,
    archive:
      thread !== null && thread.archivedAt === null && threadRuntimeCanArchive(thread.runtime),
    pin: configLoaded && thread.archivedAt === null,
    back: canReturnToList,
  };
  return actions.reduce(
    (mask, action, index) => (action !== null && enabled[action.id] ? mask | (1 << index) : mask),
    0,
  );
}

export function runThreadPullAction(
  id: ThreadPullActionId,
  threadRef: ScopedThreadRef,
  snooze: SnoozePresetSetting,
  onReturnToList: (() => void) | undefined,
): void {
  if (id === "back") {
    onReturnToList?.();
    return;
  }
  const thread = liveThread(threadRef);
  if (thread === null) return;
  switch (id) {
    case "settle":
      void settleThread(thread, onReturnToList);
      return;
    case "snooze": {
      const preset = resolveSnoozePreset(snooze, new Date());
      if (preset !== null) void snoozeThread(thread, preset.snoozedUntil, onReturnToList);
      return;
    }
    case "archive":
      void archiveThread(thread, onReturnToList);
      return;
    case "pin":
      void (thread.pinnedAt == null ? pinThread(thread) : unpinThread(thread));
      return;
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
